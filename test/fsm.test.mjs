import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WORKER_STATES,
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
