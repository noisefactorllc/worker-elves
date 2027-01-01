import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WORKER_STATES,
  evaluatePoolSlot,
  poolRecovery,
  ALLOWED_TRANSITIONS,
  WorkerFsmError,
  MAX_RECOVERY_MS,
  recoveryTimedOut,
  canEnterIdle,
  assertWorkerStateAllowed,
  resolveWorkerState,
  transitionWorkerState,
} from '../worker-fsm.mjs'

test('FSM rejects recovery as a state and detects overdue recovery attempts', () => {
  assert.equal(MAX_RECOVERY_MS, 60_000)
  assert.equal(recoveryTimedOut(undefined, 70_000), false)
  assert.equal(recoveryTimedOut(10_000, 70_000), false)
  assert.equal(recoveryTimedOut(10_000, 70_001), true)
  const error = { code: 'FSM_RECOVERING_FORBIDDEN' }
  assert.throws(() => assertWorkerStateAllowed('recovering'), error)
  assert.throws(() => transitionWorkerState('recovering'), error)
  assert.throws(() => transitionWorkerState('idle', {}, { requestedState: 'recovering' }), error)
})

test('FSM makes it impossible to enter idle state from any state while workable cards or duties remain', () => {
  const contextsWithWork = [
    { role: 'member', hasWorkableCards: true, nextCardId: 'card-ready-1' },
    { role: 'member', hasWorkableCards: true },
    { role: 'member', workableCardCount: 1 },
    { role: 'member', nextCardId: 'card-open-2' },
    { role: 'member', workingCardId: 'card-work-1' },
    { role: 'member', reviewCardId: 'card-rev-1' },
    { role: 'member', blockedCardId: 'card-blk-1' },
  ]

  for (const ctx of contextsWithWork) {
    assert.equal(canEnterIdle(ctx), false, `canEnterIdle must be false for ${JSON.stringify(ctx)}`)
    assert.throws(
      () => assertWorkerStateAllowed(WORKER_STATES.IDLE, ctx),
      err => err instanceof WorkerFsmError && err.code === 'FSM_IDLE_FORBIDDEN'
    )
    assert.throws(
      () => assertWorkerStateAllowed('critical_idle', ctx),
      err => err instanceof WorkerFsmError && err.code === 'FSM_IDLE_FORBIDDEN'
    )
    for (const fromState of Object.values(WORKER_STATES)) {
      // Strict idle request always throws FSM_IDLE_FORBIDDEN.
      assert.throws(
        () => transitionWorkerState(fromState, ctx, { requestedState: WORKER_STATES.IDLE, strict: true }),
        err => err instanceof WorkerFsmError && err.code === 'FSM_IDLE_FORBIDDEN'
      )
      // Non-strict idle request is intercepted and forced into a non-idle active/claiming state.
      const resolved = transitionWorkerState(fromState, ctx, { requestedState: WORKER_STATES.IDLE })
      assert.notEqual(resolved.state, WORKER_STATES.IDLE)
      assert.notEqual(resolved.state, 'critical_idle')
    }
  }
})

test('FSM resolves claiming with forceGrab when workable cards exist and only permits idle when zero workable cards remain', () => {
  const claiming = resolveWorkerState({
    role: 'member',
    draining: false,
    workingCardId: null,
    blockedCardId: null,
    reviewCardId: null,
    nextCardId: 'card-next',
    hasWorkableCards: true,
  })
  assert.deepEqual(claiming, { state: WORKER_STATES.CLAIMING, cardId: 'card-next', forceGrab: true })

  // Transition claiming -> working requires the claimed workingCardId.
  const working = transitionWorkerState(WORKER_STATES.CLAIMING, {
    role: 'member',
    draining: false,
    workingCardId: 'card-next',
    hasWorkableCards: false,
  })
  assert.deepEqual(working, { state: WORKER_STATES.WORKING, cardId: 'card-next' })

  // Empty board (zero workable cards, zero duties) is the ONLY condition permitting idle.
  const emptyCtx = {
    role: 'member',
    draining: false,
    paused: false,
    workingCardId: null,
    blockedCardId: null,
    reviewCardId: null,
    nextCardId: null,
    hasWorkableCards: false,
    workableCardCount: 0,
  }
  assert.equal(canEnterIdle(emptyCtx), true)
  assert.deepEqual(resolveWorkerState(emptyCtx), { state: WORKER_STATES.IDLE })
  assert.deepEqual(
    transitionWorkerState(WORKER_STATES.WORKING, emptyCtx, { requestedState: WORKER_STATES.IDLE, strict: true }),
    { state: WORKER_STATES.IDLE }
  )
})

test('FSM forbids working without a card, reviewing without a card, blocked without a card, and claiming without workable cards', () => {
  const empty = { role: 'member' }
  assert.throws(
    () => assertWorkerStateAllowed(WORKER_STATES.WORKING, empty),
    err => err instanceof WorkerFsmError && err.code === 'FSM_WORKING_REQUIRES_CARD'
  )
  assert.throws(
    () => assertWorkerStateAllowed(WORKER_STATES.REVIEWING, empty),
    err => err instanceof WorkerFsmError && err.code === 'FSM_REVIEW_REQUIRES_CARD'
  )
  assert.throws(
    () => assertWorkerStateAllowed(WORKER_STATES.BLOCKED, empty),
    err => err instanceof WorkerFsmError && err.code === 'FSM_BLOCKED_REQUIRES_CARD'
  )
  assert.throws(
    () => assertWorkerStateAllowed(WORKER_STATES.CLAIMING, empty),
    err => err instanceof WorkerFsmError && err.code === 'FSM_CLAIMING_REQUIRES_WORKABLE_CARD'
  )
  assert.throws(
    () => assertWorkerStateAllowed('bogus_state', empty),
    err => err instanceof WorkerFsmError && err.code === 'FSM_INVALID_STATE'
  )
  assert.equal(ALLOWED_TRANSITIONS[WORKER_STATES.COORDINATING].has(WORKER_STATES.IDLE), false)
  assert.deepEqual(resolveWorkerState({ role: 'coordinator' }), { state: WORKER_STATES.COORDINATING })
  assert.deepEqual(resolveWorkerState({ role: 'coordinator', workingCardId: 'c1' }), { state: WORKER_STATES.WORKING, cardId: 'c1' })
  assert.deepEqual(resolveWorkerState({ role: 'member', draining: true, hasWorkableCards: true, nextCardId: 'c1' }), { state: WORKER_STATES.DRAINED })
  assert.deepEqual(resolveWorkerState({ role: 'member', paused: true, hasWorkableCards: true, nextCardId: 'c1' }), { state: WORKER_STATES.PAUSED })
})

function poolFixture() {
  const task = { workspace: 'sample', generation: 1, cardId: 'card', phase: 'execute',
    inputKey: 'input', taskKey: 'execute-input', runnable: true, authors: [] }
  const slot = { workspace: task.workspace, role: 'member', workerId: 'first', incarnation: 'a',
    generation: 1, version: 1, ready: true, capabilities: ['execute','review','rework','delivery'],
    contactUntil: 200, host: 'desk', canReview: true }
  const second = { ...slot, workerId: 'second', incarnation: 'b' }
  const context = { task, slot, slots: [slot, second], claims: [], now: 100 }
  const check = (state, reason = '', wakeAt = null) => {
    assert.deepEqual(evaluatePoolSlot(context), { state, reason, wakeAt })
  }
  return { task, slot, second, context, check }
}

test('pool eligibility requires an individual ready signal and the current session', () => {
  const { slot, second, context, check } = poolFixture()
  check('free')
  second.workerId = slot.workerId
  check('unavailable', 'SESSION')
  second.workerId = 'second'
  for (const [attrs, state, reason] of [
    [{ workspace: 'other' }, 'incompatible', 'WORKSPACE'],
    [{ role: 'coordinator' }, 'incompatible', 'ROLE'],
    [{ version: 0 }, 'incompatible', 'PROTOCOL'],
    [{ generation: 0 }, 'incompatible', 'PROTOCOL'],
    [{ contactUntil: 100, watching: true }, 'unavailable', 'STALE'],
    [{ ready: false, watching: true }, 'unavailable', 'NOT_READY'],
    [{ draining: true }, 'unavailable', 'DRAINED'],
    [{ paused: true }, 'unavailable', 'PAUSED'],
    [{ budget: 0 }, 'unavailable', 'QUOTA_EXHAUSTED'],
    [{ hardware: [], capabilities: [] }, 'incompatible', 'CAPABILITY'],
  ]) {
    context.slots[0] = context.slot = { ...slot, ...attrs }
    check(state, reason)
  }
})

test('pool eligibility accounts for pending reservations, host and repository limits and retry time', () => {
  const { context, task, slot, check } = poolFixture()
  task.retryAt = 110
  check('unavailable', 'RETRY_PENDING', 110)
  context.now = 110
  check('free')
  const pending = { workspace: task.workspace, taskKey: task.taskKey, workerId: 'second',
    host: slot.host, repository: 'example/sample', acknowledgedAt: null }
  context.claims.push(pending)
  check('occupied', 'TASK_CLAIMED')
  pending.taskKey = 'other'
  slot.hostLimit = 1
  check('occupied', 'HOST_LIMIT')
  slot.hostLimit = 2
  task.repository = pending.repository
  task.branch = 'main'
  check('incompatible', 'UNSUPPORTED_SOURCE')
  slot.sources = [{ repository: task.repository, branch: task.branch }]
  task.repoLimit = 1
  check('occupied', 'REPOSITORY_LIMIT')
  pending.repository = 'example/other'
  check('free')
  pending.workerId = slot.workerId
  check('occupied', 'OCCUPIED')
  pending.workspace = 'other'
  check('free')
})

test('pool eligibility preserves independent review across proposed and pending writers', () => {
  const { context, task, slot, second, check } = poolFixture()
  task.reviewRequired = true
  second.busy = true
  check('free')
  context.claims.push({ ...task, taskKey: 'other-step', workerId: second.workerId })
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  task.authors.push(slot.workerId)
  check('incompatible', 'NO_INDEPENDENT_REVIEWER')
  context.claims[0].inputKey = 'old'
  check('free')
  task.phase = 'review'
  check('incompatible', 'AUTHOR')
  context.direct = true
  check('incompatible', 'AUTHOR')
  task.authors = [second.workerId]
  check('free')
  slot.canReview = false
  check('incompatible', 'REVIEW_SCOPE')
  task.phase = 'execute'
  task.reviewRequired = false
  check('free')
})

test('pool eligibility protects the last qualified reviewer when proposed writers race', () => {
  const { task, slot, second, context, check } = poolFixture()
  task.reviewRequired = true
  task.authors.push('a', 'b', 'c')
  context.slots.push(...task.authors.map(workerId => ({ ...slot, workerId, incarnation: workerId })))
  check('free')
  context.slot = second
  check('free')
  context.claims.push({ ...task, taskKey: 'pending-writer', workerId: slot.workerId })
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  context.slot = context.slots[2]
  check('free')
  context.slot = second
  task.phase = 'review'
  check('free')
  task.phase = 'execute'
  task.cardId = 'unrelated'
  task.inputKey = 'other'
  check('free')
})

test('pool eligibility counts a busy hosted reviewer only with remaining quota and budget', () => {
  const { task, second, context, check } = poolFixture()
  task.reviewRequired = true
  second.role = 'cloud'
  second.hosted = { review: { state: 'occupied', reason: 'OCCUPIED', wakeAt: 110 } }
  check('free')
  second.quota = 0
  check('unavailable', 'REVIEWER_UNAVAILABLE')
  second.quota = 1
  second.budget = 0
  check('unavailable', 'REVIEWER_UNAVAILABLE')
  second.budget = 1
  second.hosted.review = { state: 'occupied', reason: 'UNKNOWN' }
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  second.hosted.review = { state: 'incompatible', reason: 'UNSUPPORTED_SOURCE' }
  context.direct = true
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  second.hosted.review = { state: 'free', reason: '' }
  second.paused = true
  check('unavailable', 'REVIEWER_UNAVAILABLE')
})

test('pool eligibility returns the earliest known independent reviewer wake time', () => {
  const { task, slot, second, context, check } = poolFixture()
  task.reviewRequired = true
  second.quota = 0
  second.refillAt = 5000
  check('unavailable', 'REVIEWER_UNAVAILABLE', 5000)
  const third = { ...second, workerId: 'third', incarnation: 'c', refillAt: 3000 }
  context.slots.push(third)
  check('unavailable', 'REVIEWER_UNAVAILABLE', 3000)
  context.slots.reverse()
  check('unavailable', 'REVIEWER_UNAVAILABLE', 3000)
  third.draining = true
  check('unavailable', 'REVIEWER_UNAVAILABLE', 5000)
  second.quota = 1
  check('free')
  task.authors.push(second.workerId)
  check('unavailable', 'REVIEWER_UNAVAILABLE')
  third.capabilities = ['execute']
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  slot.canReview = false
  check('incompatible', 'NO_INDEPENDENT_REVIEWER')
})

test('pool eligibility applies host limits to a busy hosted reviewer', () => {
  const { task, second, check } = poolFixture()
  task.reviewRequired = true
  second.role = 'cloud'
  second.hosted = { review: { state: 'occupied', reason: 'PACK_FULL', wakeAt: 110 } }
  second.hostLimit = 0
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  second.hostLimit = 1
  check('free')
  second.host = ''
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
})

test('pool eligibility checks the proposed author host and review source even on a direct start', () => {
  const { task, slot, second, context, check } = poolFixture()
  task.reviewRequired = true
  task.repository = 'example/sample'
  task.branch = 'main'
  slot.sources = [{ repository: task.repository, branch: task.branch }]
  context.direct = true
  second.sources = [{ repository: task.repository, branch: 'other' }]
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  second.sources = slot.sources
  second.host = 'other'
  check('incompatible', 'LAST_INDEPENDENT_REVIEWER')
  second.host = slot.host
  second.directStartRequired = true
  check('unavailable', 'REVIEWER_UNAVAILABLE')
  second.directStartRequired = false
  check('free')
})

test('pool eligibility requires versioned code scope and exact delivery authority', () => {
  const { task, slot, check } = poolFixture()
  task.kind = 'code'
  for (const declaredPaths of [null, [], [''], ['a//b'], ['/abs'], ['a/../b'], ['foo\\bar'], ['C:/file']]) {
    task.input = { inputKey: task.inputKey, declaredPaths }
    check('incompatible', 'DECLARED_PATHS')
  }
  task.input = { inputKey: 'old', declaredPaths: ['src/render.js'] }
  check('incompatible', 'DECLARED_PATHS')
  task.input.inputKey = task.inputKey
  check('free')
  task.phase = 'delivery'
  task.repository = 'example/sample'
  task.branch = 'main'
  task.operation = 'push'
  slot.sources = [{ repository: task.repository, branch: task.branch }]
  const exact = { ...slot.sources[0], operation: 'push' }
  for (const diff of [{ branch: 'other' }, { operation: 'commit' }, { repository: 'example/other' }]) {
    slot.authority = [{ ...exact, ...diff }]
    check('incompatible', 'MISSING_AUTHORITY')
  }
  slot.authority = [exact]
  check('free')
})

test('pool recovery distinguishes missed acknowledgement from stalled progress', () => {
  const { slot, context, check } = poolFixture()
  function update(event) { Object.assign(slot, poolRecovery(slot, event)) }
  update({ type: 'missedAcknowledgement' })
  check('unavailable', 'NOT_READY')
  update({ type: 'ready' })
  update({ type: 'stalled', acknowledgedAt: null })
  check('free')
  update({ type: 'stalled', acknowledgedAt: 50 })
  update({ type: 'missedAcknowledgement' })
  update({ type: 'ready' })
  update({ type: 'started', reserved: false, direct: true })
  check('unavailable', 'DIRECT_START_REQUIRED')
  context.direct = true
  check('free')
  context.direct = false
  update({ type: 'started', reserved: true, direct: true })
  check('free')
})

test('pool eligibility honors hosted exclusions and owner limits without selecting another task', () => {
  const { context, task, slot, check } = poolFixture()
  slot.role = 'cloud'
  slot.hosted = { execute: { state: 'unavailable', reason: 'QUOTA_EXHAUSTED', wakeAt: 120 } }
  task.assignee = 'cloud'
  check('unavailable', 'QUOTA_EXHAUSTED', 120)
  slot.hosted.execute = { state: 'free', reason: '', wakeAt: null }
  check('free')
  task.assignee = 'second'
  check('incompatible', 'ASSIGNEE')
  task.assignee = slot.workerId
  check('free')
  task.assignee = ''
  check('free')
  task.takenBack = true
  context.direct = true
  check('unavailable', 'OWNER_CONTROL')
  task.takenBack = false
  task.held = true
  check('unavailable', 'OWNER_CONTROL')
  task.held = false
  task.runnable = false
  check('unavailable', 'DEPENDENCY')
  task.runnable = true
  task.hardware = 'graphics'
  check('incompatible', 'HARDWARE')
  slot.hardware = ['graphics']
  task.sourceVersion = 'v2'
  check('incompatible', 'SOURCE_VERSION')
  slot.sourceVersions = ['v2']
  check('free')
})
