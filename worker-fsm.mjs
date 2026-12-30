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
