// Finite State Machine (FSM) enforcing that active workers cannot enter "idle"
// while any workable card remains on the board, and cannot enter "working" without a card.

export const WORKER_STATES = Object.freeze({
  WORKING: 'working',
  REVIEWING: 'reviewing',
  BLOCKED: 'blocked',
  COORDINATING: 'coordinating',
  CLAIMING: 'claiming',
  DRAINED: 'drained',
  PAUSED: 'paused',
  IDLE: 'idle',
})

const VALID_STATES = new Set(Object.values(WORKER_STATES))
export const MAX_RECOVERY_MS = 60_000

export function recoveryTimedOut(since, now) {
  return Number.isFinite(since) && now - since > MAX_RECOVERY_MS
}

// Explicit transition table: every state's legal successor states.
// Entering IDLE from any state is additionally guarded by canEnterIdle(ctx),
// making it impossible to enter IDLE when any workable card remains.
export const ALLOWED_TRANSITIONS = Object.freeze({
  [WORKER_STATES.WORKING]: new Set([
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.REVIEWING]: new Set([
    WORKER_STATES.REVIEWING,
    WORKER_STATES.WORKING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.BLOCKED]: new Set([
    WORKER_STATES.BLOCKED,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.COORDINATING]: new Set([
    WORKER_STATES.COORDINATING,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
  ]),
  [WORKER_STATES.CLAIMING]: new Set([
    WORKER_STATES.CLAIMING,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.DRAINED]: new Set([
    WORKER_STATES.DRAINED,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.PAUSED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.PAUSED]: new Set([
    WORKER_STATES.PAUSED,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.IDLE,
  ]),
  [WORKER_STATES.IDLE]: new Set([
    WORKER_STATES.IDLE,
    WORKER_STATES.CLAIMING,
    WORKER_STATES.WORKING,
    WORKER_STATES.REVIEWING,
    WORKER_STATES.BLOCKED,
    WORKER_STATES.COORDINATING,
    WORKER_STATES.DRAINED,
    WORKER_STATES.PAUSED,
  ]),
})

export class WorkerFsmError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorkerFsmError'
    this.code = code
  }
}

function hasCardId(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * Pure guard: returns true ONLY when zero workable cards or duties remain for this worker.
 */
export function canEnterIdle(ctx = {}) {
  if (ctx.draining || ctx.paused) return false
  if (ctx.role === 'coordinator') return false
  if (hasCardId(ctx.workingCardId)) return false
  if (hasCardId(ctx.blockedCardId)) return false
  if (hasCardId(ctx.reviewCardId)) return false
  if (hasCardId(ctx.nextCardId)) return false
  if (ctx.hasWorkableCards === true) return false
  if (Number.isInteger(ctx.workableCardCount) && ctx.workableCardCount > 0) return false
  return true
}

/**
 * Validates that entering `state` under `ctx` satisfies every FSM invariant.
 * Throws WorkerFsmError on any forbidden transition (including any attempt to enter
 * idle while workable cards remain, or working without a card).
 */
export function assertWorkerStateAllowed(state, ctx = {}) {
  if (state === 'recovering') {
    throw new WorkerFsmError('FSM_RECOVERING_FORBIDDEN', 'Resolve the worker from its current duties and available work.')
  }
  const normalized = state === 'critical_idle' ? WORKER_STATES.IDLE : state
  if (!VALID_STATES.has(normalized)) {
    throw new WorkerFsmError('FSM_INVALID_STATE', `Unknown worker FSM state: ${String(state)}`)
  }
  if (normalized === WORKER_STATES.IDLE && !canEnterIdle(ctx)) {
    throw new WorkerFsmError(
      'FSM_IDLE_FORBIDDEN',
      'Worker FSM invariant violated: cannot enter idle state while workable cards or duties remain.'
    )
  }
  if (normalized === WORKER_STATES.WORKING && !hasCardId(ctx.workingCardId)) {
    throw new WorkerFsmError(
      'FSM_WORKING_REQUIRES_CARD',
      'Worker FSM invariant violated: cannot enter working state without an assigned working card.'
    )
  }
  if (normalized === WORKER_STATES.REVIEWING && !hasCardId(ctx.reviewCardId)) {
    throw new WorkerFsmError(
      'FSM_REVIEW_REQUIRES_CARD',
      'Worker FSM invariant violated: cannot enter reviewing state without a review or rework card.'
    )
  }
  if (normalized === WORKER_STATES.BLOCKED && !hasCardId(ctx.blockedCardId)) {
    throw new WorkerFsmError(
      'FSM_BLOCKED_REQUIRES_CARD',
      'Worker FSM invariant violated: cannot enter blocked state without a blocked card.'
    )
  }
  if (normalized === WORKER_STATES.CLAIMING &&
      !hasCardId(ctx.nextCardId) &&
      ctx.hasWorkableCards !== true &&
      !(Number.isInteger(ctx.workableCardCount) && ctx.workableCardCount > 0)) {
    throw new WorkerFsmError(
      'FSM_CLAIMING_REQUIRES_WORKABLE_CARD',
      'Worker FSM invariant violated: claiming state requires at least one workable card.'
    )
  }
  return normalized
}

/**
 * Computes the unique valid FSM state for a worker given its live context.
 * Guarantees that if workable cards remain, the worker enters WORKING/BLOCKED/REVIEWING
 * or CLAIMING (with forceGrab: true), NEVER IDLE.
 */
export function resolveWorkerState(ctx = {}) {
  let result
  if (ctx.draining) {
    result = { state: WORKER_STATES.DRAINED }
  } else if (ctx.paused) {
    result = { state: WORKER_STATES.PAUSED }
  } else if (hasCardId(ctx.workingCardId)) {
    result = { state: WORKER_STATES.WORKING, cardId: ctx.workingCardId }
  } else if (ctx.role === 'coordinator') {
    result = { state: WORKER_STATES.COORDINATING }
  } else if (hasCardId(ctx.blockedCardId)) {
    result = { state: WORKER_STATES.BLOCKED, cardId: ctx.blockedCardId }
  } else if (hasCardId(ctx.reviewCardId)) {
    result = { state: WORKER_STATES.REVIEWING, cardId: ctx.reviewCardId }
  } else if (hasCardId(ctx.nextCardId) || ctx.hasWorkableCards === true ||
      (Number.isInteger(ctx.workableCardCount) && ctx.workableCardCount > 0)) {
    result = {
      state: WORKER_STATES.CLAIMING,
      ...(hasCardId(ctx.nextCardId) ? { cardId: ctx.nextCardId } : {}),
      forceGrab: true,
    }
  } else {
    result = { state: WORKER_STATES.IDLE }
  }
  assertWorkerStateAllowed(result.state, ctx)
  return result
}

/**
 * Executes a guarded FSM state transition from `fromState`.
 * - If `requestedState` is explicitly provided with `strict: true`, throws on any forbidden target
 *   (e.g., requesting 'idle' while workable cards remain throws FSM_IDLE_FORBIDDEN).
 * - Otherwise, any forbidden 'idle' request is intercepted and redirected into the mandatory
 *   non-idle state (CLAIMING with forceGrab: true, or WORKING/REVIEWING/BLOCKED).
 */
export function transitionWorkerState(fromState, ctx = {}, { requestedState = null, strict = false } = {}) {
  if (fromState === 'recovering' || requestedState === 'recovering') assertWorkerStateAllowed('recovering')
  if (fromState !== null && fromState !== undefined) {
    if (!VALID_STATES.has(fromState)) {
      throw new WorkerFsmError('FSM_INVALID_STATE', `Unknown source worker FSM state: ${String(fromState)}`)
    }
  }
  if (requestedState !== null && requestedState !== undefined) {
    const normalized = requestedState === 'critical_idle' ? WORKER_STATES.IDLE : requestedState
    if (strict) {
      assertWorkerStateAllowed(normalized, ctx)
      if (fromState && !ALLOWED_TRANSITIONS[fromState].has(normalized)) {
        throw new WorkerFsmError('FSM_INVALID_TRANSITION', `Transition ${fromState} -> ${normalized} is not allowed.`)
      }
      const cardId = normalized === WORKER_STATES.WORKING ? ctx.workingCardId
        : normalized === WORKER_STATES.REVIEWING ? ctx.reviewCardId
        : normalized === WORKER_STATES.BLOCKED ? ctx.blockedCardId
        : normalized === WORKER_STATES.CLAIMING ? ctx.nextCardId
        : null
      return {
        state: normalized,
        ...(hasCardId(cardId) ? { cardId } : {}),
        ...(normalized === WORKER_STATES.CLAIMING ? { forceGrab: true } : {}),
      }
    }
  }
  const next = resolveWorkerState(ctx)
  if (fromState && !ALLOWED_TRANSITIONS[fromState].has(next.state)) {
    throw new WorkerFsmError('FSM_INVALID_TRANSITION', `Transition ${fromState} -> ${next.state} is not allowed.`)
  }
  return next
}

// The dispatcher supplies one server snapshot to selection and claim validation.
// A lost acknowledgement invalidates the readiness signal, not the recovery history.
export function poolRecovery(previous, event) {
  if (event.type === 'missedAcknowledgement') return { ...previous, ready: false }
  if (event.type === 'ready') return { ...previous, ready: true }
  if (event.type === 'stalled' && event.acknowledgedAt > 0) return { ...previous, directStartRequired: true }
  if (event.type === 'started' && event.reserved === true && event.direct === true) {
    return { ...previous, directStartRequired: false }
  }
  return previous
}

export function sameHostScope(authorHost, reviewerHost) {
  return Boolean(authorHost && reviewerHost && authorHost === reviewerHost)
}

function poolResult(state, reason, wakeAt = null) {
  return { state, reason, wakeAt }
}

function validPoolPaths(scope, inputKey) {
  return scope?.inputKey === inputKey && Array.isArray(scope.declaredPaths) && scope.declaredPaths.length > 0 &&
    scope.declaredPaths.every(path => typeof path === 'string' && path.trim() === path &&
      !/[\\:\x00-\x1f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'))
}

const incompatible = reason => poolResult('incompatible', reason)
const unavailable = (reason, at) => poolResult('unavailable', reason, at)
const occupied = (reason, at) => poolResult('occupied', reason, at)

// Count pending reservations until the server releases them. Passing a deadline
// alone cannot prove that a previous writer has stopped.
function sessionExclusion(task, slot, slots) {
  if (task.workspace !== slot.workspace) return incompatible('WORKSPACE')
  if (!['member', 'cloud'].includes(slot.role)) return incompatible('ROLE')
  if (slot.version !== 1 || slot.generation !== task.generation) return incompatible('PROTOCOL')
  if (!slot.incarnation || !slot.workerId || slots.filter(other => other.workspace === task.workspace &&
      other.workerId === slot.workerId).length !== 1) return unavailable('SESSION')
}

function atCapacity(claims, resource, key, limit, requested) {
  const same = claims.filter(c => c[resource] === key)
  return (requested != null && same.length >= requested) ||
    same.some(c => c[limit] != null && same.length >= c[limit])
}

function workerExclusion(slot, claims, now, direct) {
  if (slot.draining || slot.paused) return unavailable(slot.draining ? 'DRAINED' : 'PAUSED')
  if (!Number.isSafeInteger(slot.contactUntil) || slot.contactUntil <= now) return unavailable('STALE')
  if (slot.busy || claims.some(c => c.workerId === slot.workerId)) return occupied('OCCUPIED')
  if (slot.ready !== true) return unavailable('NOT_READY')
  if (slot.directStartRequired && !direct) return unavailable('DIRECT_START_REQUIRED')
  if ((slot.hostLimit != null && !slot.host) || atCapacity(claims, 'host', slot.host, 'hostLimit', slot.hostLimit)) {
    return occupied('HOST_LIMIT')
  }
}

function quotaExclusion(slot, now, observedOnly = false) {
  const exhausted = value => (!observedOnly || Number.isFinite(value)) && value <= 0
  if (exhausted(slot.budget) || exhausted(slot.quota)) {
    return unavailable('QUOTA_EXHAUSTED', slot.refillAt > now ? slot.refillAt : null)
  }
}

// A free worker keeps its place even when no current task fits its capabilities.
export function poolWorkerFree(scope, slot, slots, claims, now) {
  return !sessionExclusion(scope, slot, slots) && !workerExclusion(slot, claims, now, false) && !quotaExclusion(slot, now)
}

function requirementExclusion(task, slot) {
  if (!slot.capabilities?.includes(task.phase)) return incompatible('CAPABILITY')
  if (task.hardware && !slot.hardware?.includes(task.hardware)) return incompatible('HARDWARE')
  if (task.sourceVersion && !slot.sourceVersions?.includes(task.sourceVersion)) return incompatible('SOURCE_VERSION')
  if (task.repository && !slot.sources?.some(s => s.repository === task.repository &&
      s.branch === task.branch)) return incompatible('UNSUPPORTED_SOURCE')
}

// The writer already occupies the slot. Missing observations can prevent
// a new grant, but only a current, explicit loss can release this one.
export function currentWriterExclusion(task, slot, now) {
  if (!task.input || !Number.isSafeInteger(slot.contactUntil) || slot.contactUntil <= now) return null
  if (!Array.isArray(slot.capabilities) || (task.hardware && !Array.isArray(slot.hardware)) ||
      (task.sourceVersion && !Array.isArray(slot.sourceVersions)) ||
      (task.repository && !Array.isArray(slot.sources))) return null
  return requirementExclusion(task, slot) ?? quotaExclusion(slot, now, true) ?? null
}

function slotAvailability(task, slot, slots, claims, now, direct) {
  const session = sessionExclusion(task, slot, slots)
  if (session) return session
  const requirement = requirementExclusion(task, slot)
  if (requirement) return requirement
  if (task.phase === 'delivery' && (!task.repository || !task.branch || !task.operation ||
      !slot.authority?.some(a => a.repository === task.repository && a.branch === task.branch &&
        a.operation === task.operation))) return incompatible('MISSING_AUTHORITY')
  const worker = workerExclusion(slot, claims, now, direct)
  if (worker) return worker
  if (atCapacity(claims, 'repository', task.repository, 'repoLimit', task.repoLimit)) {
    return occupied('REPOSITORY_LIMIT')
  }
  const quota = quotaExclusion(slot, now)
  if (quota) return quota
  if (slot.role === 'cloud' || (slot.memberReview && task.phase === 'review')) {
    const result = slot.hosted?.[task.phase]
    if (!result || !['free', 'occupied', 'incompatible', 'unavailable'].includes(result.state)) return unavailable('UNAVAILABLE')
    if (result.state !== 'free') return result
  }
  return poolResult('free', '')
}

// Pending writers count even before they acknowledge their assignments. A busy
// independent reviewer can finish unrelated work before this result is ready.
export function evaluatePoolSlot({ task, slot, slots, claims, now, direct = false }) {
  if (!task || !slot || !Number.isSafeInteger(now) || !task.inputKey || !task.taskKey ||
      !task.workspace || !Array.isArray(slots) || !slots.includes(slot)) return incompatible('INVALID_SNAPSHOT')
  if (!['execute', 'review', 'rework', 'delivery'].includes(task.phase)) return incompatible('PHASE')
  const active = claims.filter(c => c.workspace === task.workspace)
  if (!task.runnable) return unavailable('DEPENDENCY')
  if (task.held || task.takenBack || (task.ownerAssigned && !task.assignee)) return unavailable('OWNER_CONTROL')
  if (task.kind === 'code' && !validPoolPaths(task.input, task.inputKey)) return incompatible('DECLARED_PATHS')
  if (task.retryAt > now) return unavailable('RETRY_PENDING', task.retryAt)
  if (task.phase === 'execute' || task.phase === 'rework') {
    if (task.assignee === 'cloud' ? slot.role !== 'cloud' : task.assignee && task.assignee !== slot.workerId) {
      return incompatible('ASSIGNEE')
    }
  }
  if (active.some(c => c.taskKey === task.taskKey || (c.attempt != null && c.cardId === task.cardId))) {
    return occupied('TASK_CLAIMED')
  }
  const result = slotAvailability(task, slot, slots, active, now, direct)
  if (result.state !== 'free') return result
  const authors = new Set(task.authors)
  for (const c of active) {
    if (c.cardId === task.cardId && c.inputKey === task.inputKey &&
        (c.phase === 'execute' || c.phase === 'rework')) authors.add(c.workerId)
  }
  if (task.phase === 'review') {
    if (authors.has(slot.workerId)) return incompatible('AUTHOR')
    if (!slot.canReview) return incompatible('REVIEW_SCOPE')
  } else if (task.reviewRequired && ['execute', 'rework'].includes(task.phase)) {
    const review = { ...task, phase: 'review' }
    let lastReviewer = false
    let delayed = false
    let wakeAt = null
    for (const other of slots) {
      if (!other.canReview || authors.has(other.workerId)) continue
      if (slot.role === 'member' && other.role === 'member' &&
          !sameHostScope(slot.reviewHost ?? slot.host, other.reviewHost ?? other.host)) continue
      const future = slotAvailability(review, { ...other, busy: false }, slots, [], now, false)
      const busy = future.state === 'occupied' && other.role === 'cloud' &&
        ['OCCUPIED', 'PACK_FULL'].includes(future.reason)
      if (future.state === 'free' || busy) {
        if (other.workerId !== slot.workerId) return result
        lastReviewer = true
      } else if (future.state === 'unavailable' && other.workerId !== slot.workerId) {
        delayed = true
        if (future.wakeAt > now && (wakeAt === null || future.wakeAt < wakeAt)) wakeAt = future.wakeAt
      }
    }
    if (delayed) return unavailable('REVIEWER_UNAVAILABLE', wakeAt)
    return incompatible(lastReviewer ? 'LAST_INDEPENDENT_REVIEWER' : 'NO_INDEPENDENT_REVIEWER')
  }
  return result
}

// Select proposals from one generation. Only provisional pairs can move.
export function matchPoolTasks({ tasks, workers, claims, now, evaluate }) {
  const rank = phase => phase === 'rework' ? 0 : phase === 'review' ? 1 : 2
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
  const queue = tasks.toSorted((a, b) => rank(a.phase) - rank(b.phase) || a.readySequence - b.readySequence ||
    compare(a.cardId, b.cardId) || compare(a.phase, b.phase) || compare(a.taskKey, b.taskKey))
  const roster = workers.toSorted((a, b) => a.freeSequence - b.freeSequence ||
    compare(a.workerId, b.workerId) || compare(a.incarnation, b.incarnation))
  const pair = ({ cardId, taskKey, inputKey, phase }, { workerId, incarnation }) =>
    ({ cardId, taskKey, inputKey, phase, workerId, incarnation })
  const choices = new Map()
  const selectedKeys = new Set()
  const skipped = []
  const selected = new Map()

  // Check every participant against the other proposed starts. A later
  // candidate can share a host or repository with a stricter earlier one.
  function conflict(proposal) {
    const starts = [...proposal].map(([task, worker]) => ({
      ...pair(task, worker), workspace: task.workspace, host: worker.host, repository: task.repository,
    }))
    for (const [task, worker] of proposal) {
      const others = claims.concat(starts.filter(c => c.taskKey !== task.taskKey))
      const result = evaluate(task, worker, others, now)
      if (result.state !== 'free') return result.reason
    }
  }

  const index = new Map(roster.map((worker, i) => [worker, i]))
  let alternativesLeft = roster.length ** 2
  // Even ignoring skills, adding k workers to a host requires k slots
  // whose limits all allow the resulting occupancy.
  function hostCapacity(workspace) {
    const limits = new Map()
    for (const worker of new Set([...choices.values()].flat())) {
      if (!limits.has(worker.host)) limits.set(worker.host, [])
      limits.get(worker.host).push(worker.hostLimit ?? Infinity)
    }
    let capacity = 0
    for (const [host, available] of limits) {
      const occupied = claims.filter(c => c.workspace === workspace && c.host === host)
      const ceiling = occupied.reduce((n, c) => Math.min(n, c.hostLimit ?? Infinity), Infinity)
      available.sort((a, b) => b - a)
      for (const [i, limit] of available.entries()) {
        if (occupied.length + i + 1 > Math.min(limit, ceiling)) break
        capacity++
      }
    }
    return capacity
  }

  function assign(task) {
    if (selectedKeys.has(task.taskKey)) return 'TASK_CLAIMED'
    if (selected.size && selected.size === roster.length) return 'OCCUPIED'
    const eligible = []
    let exclusion
    for (const worker of roster) {
      const result = evaluate(task, worker, claims, now)
      if (result.state === 'free') eligible.push(worker)
      else if (!exclusion || result.reason === 'MISSING_AUTHORITY' ||
          (exclusion.state === 'incompatible' && result.state !== 'incompatible')) exclusion = result
    }
    if (!eligible.length) return exclusion?.reason ?? 'NO_WORKERS'
    choices.set(task, eligible)
    // Search each displacement before alternate placements can crowd out
    // a longer chain. All tasks share the budget for alternate paths.
    const order = [...selected.keys(), task]
    const paths = [{ item: task, proposal: selected, moved: new Set() }]
    const alternatives = []
    const visited = new Map()
    const proposals = new Set()
    let reason = 'OCCUPIED'
    let nextPath = 0, nextAlternative = 0
    while (nextPath < paths.length || (alternativesLeft && nextAlternative < alternatives.length)) {
      const primary = nextPath < paths.length
      if (!primary) alternativesLeft--
      const { item, proposal, moved } = primary ? paths[nextPath++] : alternatives[nextAlternative++]
      const fixed = claims.filter(c => c.workspace === task.workspace)
      for (const placed of moved) fixed.push(proposal.get(placed))
      const owners = new Map([...proposal].map(([other, slot]) => [slot, other]))
      for (const worker of choices.get(item)) {
        function displace(other) {
          if (moved.has(other)) return
          if (!visited.has(other)) visited.set(other, new Set())
          const repeat = visited.get(other).has(worker)
          if (repeat && alternatives.length - nextAlternative >= alternativesLeft) return
          // A placement fixed on this path cannot move again. Discard an
          // impossible move before it hides a valid path to the same slot.
          if (atCapacity(fixed, 'host', worker.host, 'hostLimit', worker.hostLimit)) return
          const next = new Map(proposal)
          next.delete(other)
          next.set(item, worker)
          const key = order.map(t => index.get(next.get(t))).join(',')
          if (proposals.has(key)) return
          proposals.add(key)
          visited.get(other).add(worker)
          const queue = repeat ? alternatives : paths
          queue.push({ item: other, proposal: next, moved: new Set(moved).add(item) })
        }
        const owner = owners.get(worker)
        if (owner) {
          displace(owner)
          continue
        }
        const candidate = new Map(proposal).set(item, worker)
        const blocked = conflict(candidate)
        if (!blocked) {
          // Keep the original task order even when the chosen slot changes.
          selected.set(task, worker)
          for (const [other, slot] of candidate) selected.set(other, slot)
          selectedKeys.add(task.taskKey)
          return
        }
        // Moving a task between workers cannot change its repository.
        if (blocked === 'REPOSITORY_LIMIT') return blocked
        if (blocked === 'HOST_LIMIT') {
          for (const [other, slot] of proposal) if (slot.host === worker.host) displace(other)
        }
        reason = blocked
      }
      if (item === task && paths.length > 1 && hostCapacity(task.workspace) < order.length) break
    }
    return reason
  }

  for (const task of queue) {
    const reason = assign(task)
    if (reason) {
      choices.delete(task)
      skipped.push({ cardId: task.cardId, taskKey: task.taskKey, phase: task.phase, reason })
    }
  }
  return { pairs: [...selected].map(([task, worker]) => pair(task, worker)), skipped }
}
