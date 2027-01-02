#!/usr/bin/env node
// Standalone fail-open harness hooks for Worker Elves (Claude Code and Codex).
// Node 24+, zero external dependencies. Never executes state --brief, read, or mutating commands.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const SESSION_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const MAX_STDIN_BYTES = 1024 * 1024
const MAX_SESSION_FILE_BYTES = 4096
const MAX_GUARD_BYTES = 1024 * 1024
const MAX_ISSUES = 1024
const MAX_DISPLAYED_ISSUES = 12
const ISSUE_PRIORITY = {
  reply: 0, askToResend: 1, read: 2, resend: 3, reviewSkill: 4, workCard: 4,
  requestCard: 5, checkIn: 6, restartWatch: 7, assign: 8, watch: 9,
}
const DEFAULT_TIMEOUT_MS = 2000
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 5000
const EVENTS = new Set(['SessionStart', 'PreCompact', 'Stop'])
const HARNESSES = new Set(['claude', 'codex'])

const help = `Worker Elves Hooks — node elf-hooks.mjs COMMAND [OPTIONS]
  hook SessionStart|PreCompact|Stop [--harness claude|codex] [--client PATH] [--timeout MS]
                                        Run one fail-open harness hook reading JSON on stdin (always exits 0)
  bind SESSION_ID PROFILE               Bind one harness session_id to a Worker Elves profile (private 0600 file)
  unbind SESSION_ID                     Remove a harness session_id binding
  print-config --harness claude|codex [--client PATH] [--hooks PATH] [--node PATH]
                                        Print paste-ready hook configuration JSON (never modifies settings files)
  check [--strict] [--json] [--client PATH]
                                        Offline preflight check of Node, client path, guard support, and private storage

Environment:
  WORKER_ELVES_HOME                     Private directory for profiles and hook-sessions/ (default ~/.worker-elves)
  WORKER_ELVES_PROFILE                  Optional explicit per-launch profile override (never falls through if invalid)
  WORKER_ELVES_CLIENT                   Optional absolute path to verified elf.mjs
`

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const validProfile = value => typeof value === 'string' && PROFILE_RE.test(value)
const validSession = value => typeof value === 'string' && SESSION_RE.test(value)
const validId = value => typeof value === 'string' && ID_RE.test(value)
const positiveInt = value => Number.isSafeInteger(value) && value > 0
const nonNegInt = value => Number.isSafeInteger(value) && value >= 0

function defaultHome(env = process.env) {
  return env.WORKER_ELVES_HOME || join(homedir(), '.worker-elves')
}

function defaultClientPath() {
  return join(dirname(fileURLToPath(import.meta.url)), 'elf.mjs')
}

function sessionsDir(home) {
  return join(home, 'hook-sessions')
}

function sessionFilePath(home, sessionId) {
  const key = createHash('sha256').update(sessionId).digest('hex')
  return join(sessionsDir(home), key + '.json')
}

export function isPrivatePath(path, directory = false, lstat = lstatSync) {
  try {
    if (!isAbsolute(path)) return false
    const stat = lstat(path)
    if (directory ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1)) return false
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) return false
    return true
  } catch {
    return false
  }
}

function isRegularAbsoluteFile(path) {
  try {
    return typeof path === 'string' && isAbsolute(path) && lstatSync(path).isFile()
  } catch {
    return false
  }
}

function readSessionBinding(home, sessionId) {
  if (!isPrivatePath(home, true)) return null
  const dir = sessionsDir(home)
  if (!isPrivatePath(dir, true)) return null
  const file = sessionFilePath(home, sessionId)
  if (!isPrivatePath(file, false)) return null
  try {
    const stat = lstatSync(file)
    if (stat.size > MAX_SESSION_FILE_BYTES) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(parsed) || parsed.sessionId !== sessionId || !validProfile(parsed.profile)) return null
    return parsed.profile
  } catch {
    return null
  }
}

export function resolveProfile({ payload, env = process.env, home = defaultHome(env) } = {}) {
  if (Object.prototype.hasOwnProperty.call(env, 'WORKER_ELVES_PROFILE')) {
    const explicit = env.WORKER_ELVES_PROFILE
    return validProfile(explicit) ? explicit : null
  }
  const sessionId = isPlainObject(payload) ? payload.session_id : null
  if (!validSession(sessionId)) return null
  return readSessionBinding(home, sessionId)
}

function tokenizeCommand(command) {
  if (typeof command !== 'string' || !command || command.length > 4096 || /[\r\n\0]/.test(command)) return null
  const tokens = []
  let current = ''
  let hasToken = false
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = ''
      else current += ch
    } else if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '`' || (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{'))) return null
      else current += ch
    } else if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        if (!current) return null
        tokens.push(current)
        current = ''
        hasToken = false
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
    } else if ('&|;<>`$(){}'.includes(ch)) {
      return null
    } else {
      current += ch
      hasToken = true
    }
  }
  if (quote) return null
  if (hasToken) {
    if (!current) return null
    tokens.push(current)
  }
  return tokens
}

export function hasRunningWatch(payload, profile, clientPath = null) {
  if (!validProfile(profile) || !isPlainObject(payload) || !Array.isArray(payload.background_tasks)) return false
  const configuredClient = typeof clientPath === 'string' && isAbsolute(clientPath) &&
    clientPath.split(/[\\/]/).pop() !== 'elf-hooks.mjs' ? clientPath : null
  for (const task of payload.background_tasks) {
    if (!isPlainObject(task) || task.status !== 'running') continue
    if (task.type !== undefined && task.type !== 'shell' && task.type !== 'monitor') continue
    if (typeof task.command !== 'string' || !task.command || task.command.length > 4096) continue
    const tokens = tokenizeCommand(task.command)
    if (!tokens || tokens.length < 5 || tokens.length > 6) continue
    if (tokens.some(t => t.includes('…') || t.endsWith('...'))) continue
    const execBase = tokens[0].split(/[\\/]/).pop()
    const scriptBase = tokens[1].split(/[\\/]/).pop()
    if (execBase !== 'node' && execBase !== 'node.exe') continue
    if (scriptBase === 'elf-hooks.mjs') continue
    const isClientScript = scriptBase === 'elf.mjs' ||
      /^elf-[0-9a-fA-F]{7,64}\.mjs$/.test(scriptBase) ||
      (configuredClient !== null && tokens[1] === configuredClient)
    if (!isClientScript) continue
    const rest = tokens.slice(2)
    const profileIndices = []
    let badProfileFlag = false
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--profile') profileIndices.push(i)
      else if (rest[i].startsWith('--profile=')) badProfileFlag = true
    }
    if (badProfileFlag || profileIndices.length !== 1) continue
    const pIdx = profileIndices[0]
    if (pIdx + 1 >= rest.length || rest[pIdx + 1] !== profile) continue
    const remaining = rest.slice(0, pIdx).concat(rest.slice(pIdx + 2))
    if (remaining[0] !== 'watch') continue
    if (remaining.length === 1) return true
    if (remaining.length === 2 && /^[1-9][0-9]{0,2}$/.test(remaining[1]) && Number(remaining[1]) <= 300) return true
  }
  return false
}

const dispatchReasons = {
  NOT_READY: ['ready', 'capacity has not been signalled'],
  MISSED_START: ['ready', 'the previous start was missed'],
  RESERVED: ['start', 'an assignment needs acknowledgement'],
  DIRECT_START_REQUIRED: ['direct', 'the worker must start directly'],
  STARTED: ['resume', 'the current assignment has already started'],
  PROTOCOL: ['upgrade', 'the client must be upgraded before starting work'],
  UNAVAILABLE: ['watch', 'the worker is unavailable'],
  NO_SLOT: ['watch', 'no compatible worker slot is available'],
  SESSION_CHANGED: ['watch', 'the worker session changed'],
  READY: ['watch', 'the worker is ready for an assignment'],
  PROVIDER_UNAVAILABLE: ['watch', 'the dispatcher is unavailable'],
}

export function validateGuardOutput(parsed) {
  if (!isPlainObject(parsed) || parsed.clear !== false) return null
  if (parsed.watchRequired !== undefined && typeof parsed.watchRequired !== 'boolean') return null
  if (!Array.isArray(parsed.issues) || parsed.issues.length === 0 || parsed.issues.length > MAX_ISSUES) return null
  const validated = []
  for (const item of parsed.issues) {
    if (!isPlainObject(item) || typeof item.action !== 'string') return null
    switch (item.action) {
      case 'reply':
        if (!validId(item.memberId) || !positiveInt(item.messageId)) return null
        if (item.waitingSeconds !== undefined && !nonNegInt(item.waitingSeconds)) return null
        if (item.historyPruned !== undefined && typeof item.historyPruned !== 'boolean') return null
        validated.push({ action: 'reply', memberId: item.memberId, messageId: item.messageId, ...(item.historyPruned === true ? { historyPruned: true } : {}) })
        break
      case 'askToResend':
        if (!validId(item.memberId)) return null
        if (item.messageId !== undefined && !positiveInt(item.messageId)) return null
        if (item.waitingSeconds !== undefined && !nonNegInt(item.waitingSeconds)) return null
        validated.push({ action: 'askToResend', memberId: item.memberId })
        break
      case 'checkIn':
      case 'restartWatch':
        if (!validId(item.memberId)) return null
        validated.push({ action: item.action, memberId: item.memberId })
        break
      case 'assign':
        if (!validId(item.memberId)) return null
        if (item.revision !== undefined && (typeof item.revision !== 'string' || !HEX64_RE.test(item.revision))) return null
        if (item.next !== undefined && typeof item.next !== 'boolean') return null
        validated.push({ action: 'assign', memberId: item.memberId, ...(item.next === true ? { next: true } : {}) })
        break
      case 'dispatch': {
        if (!Object.hasOwn(dispatchReasons, item.reason) || dispatchReasons[item.reason][0] !== item.step ||
            item.step === 'watch') return null
        const assigned = item.step === 'start' || item.step === 'resume'
        if (assigned ? !validId(item.cardId) : item.cardId !== undefined) return null
        validated.push({ action: 'dispatch', step: item.step, reason: item.reason, ...(assigned ? { cardId: item.cardId } : {}) })
        break
      }
      case 'watch':
        if (item.reason !== undefined) {
          if (!Object.hasOwn(dispatchReasons, item.reason) || dispatchReasons[item.reason][0] !== 'watch') return null
          validated.push({ action: 'watch', reason: item.reason })
          break
        }
      case 'read':
        validated.push({ action: item.action })
        break
      case 'resend':
        if (!validId(item.coordinatorId)) return null
        validated.push({ action: 'resend', coordinatorId: item.coordinatorId })
        break
      case 'reviewSkill':
        if (!validId(item.changeId)) return null
        validated.push({ action: 'reviewSkill', changeId: item.changeId })
        break
      case 'workCard':
        if (!validId(item.cardId)) return null
        if (item.remedy !== undefined && !['review','verify','correct','unblock','escalate'].includes(item.remedy)) return null
        validated.push({ action: 'workCard', cardId: item.cardId, ...(item.remedy ? {remedy:item.remedy} : {}) })
        break
      case 'requestCard':
        if (!validId(item.coordinatorId)) return null
        if (item.cardId !== undefined && !validId(item.cardId)) return null
        validated.push({ action: 'requestCard', coordinatorId: item.coordinatorId, ...(item.cardId ? { cardId: item.cardId } : {}) })
        break
      default:
        return null
    }
  }
  return validated
}

export function formatReminder(profile, issues, compact = false, { watchReminder = false } = {}) {
  const ordered = [...issues].sort((a, b) => (ISSUE_PRIORITY[a.action] ?? 99) - (ISSUE_PRIORITY[b.action] ?? 99))
  const shown = ordered.slice(0, MAX_DISPLAYED_ISSUES)
  const omitted = ordered.length - shown.length
  const parts = []
  let hasWatchInParts = false
  for (const item of shown) {
    switch (item.action) {
      case 'reply': parts.push(item.historyPruned ? `reply to ${item.memberId} (message ${item.messageId}, earlier messages pruned)` : `reply to ${item.memberId} (message ${item.messageId})`); break
      case 'askToResend': parts.push(`ask ${item.memberId} to resend`); break
      case 'checkIn': parts.push(`check in with ${item.memberId}`); break
      case 'restartWatch': parts.push(`ask ${item.memberId} to restart watch`); break
      case 'assign': parts.push(item.next ? `queue next card for ${item.memberId}` : `assign a card to ${item.memberId}`); break
      case 'read': parts.push('run read for unread messages'); break
      case 'resend': parts.push(`resend unanswered request to coordinator ${item.coordinatorId}`); break
      case 'reviewSkill': parts.push(`check skills change ${item.changeId} against its evidence and record skills review ${item.changeId}`); break
      case 'workCard': {
        const command = verb => `node elf.mjs ${verb} ${item.cardId} --profile ${profile}`
        if (item.remedy === 'review') parts.push(`run ${command('reviews')}, independently verify and record checks with ${command('review')}`)
        else if (item.remedy === 'verify') parts.push(`run ${command('reviews')}, verify delivery before closing with ${command('update')}`)
        else if (item.remedy === 'escalate') parts.push(`run ${command('reviews')} and obtain an independent verdict now`)
        else if (item.remedy) parts.push(`run ${command('card')}, ${item.remedy} or escalate and record progress with ${command('update')}`)
        else parts.push(`start or continue card ${item.cardId} now`)
        break
      }
      case 'requestCard': parts.push(item.cardId ? `request card ${item.cardId} from coordinator ${item.coordinatorId}` : `request an open card from coordinator ${item.coordinatorId}`); break
      case 'dispatch':
        if (item.step === 'upgrade') parts.push('upgrade the client before accepting work')
        else parts.push(`run elf.mjs dispatch --profile ${profile} to ${item.step === 'resume' ? 'resume' : 'reconcile'}${item.cardId ? ' card ' + item.cardId : ''} because ${dispatchReasons[item.reason][1]}`)
        break
      case 'watch':
        parts.push((item.reason ? dispatchReasons[item.reason][1] + ', ' : '') +
          'keep watch 300 running (verify before ending, and before more work after a wake or compaction, re-arm only if absent)')
        hasWatchInParts = true
        break
    }
  }
  const prefix = compact
    ? `Worker Elves (${profile}) resumed after compaction.`
    : `Worker Elves guard (${profile}) requires action:`
  const tail = omitted > 0 ? ` (+${omitted} more)` : ''
  const watchSuffix = watchReminder && !hasWatchInParts
    ? ` Also verify a workshop watch is running for ${profile} before ending, and before more work after a wake or compaction (re-arm "node elf.mjs watch 300 --profile ${profile}" only if absent).`
    : ''
  return parts.length
    ? `${prefix} ${parts.join('; ')}${tail}. Run elf.mjs guard --profile ${profile} after resolving.${watchSuffix}`
    : `${prefix} Verify your current role, active card, and guard before continuing.`
}

export function runGuard({ clientPath, profile, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, nodePath = process.execPath } = {}) {
  if (!validProfile(profile) || !isRegularAbsoluteFile(clientPath)) {
    return { ok: false, kind: 'invalid' }
  }
  const boundedTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number.isSafeInteger(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS))
  let res
  try {
    res = spawnSync(nodePath, [clientPath, 'guard', '--profile', profile], {
      input: '',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: boundedTimeout,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_GUARD_BYTES,
      shell: false,
      encoding: 'utf8',
      env,
    })
  } catch {
    return { ok: false, kind: 'spawn' }
  }
  if (res.error) {
    return { ok: false, kind: res.error.code === 'ETIMEDOUT' ? 'timeout' : 'error' }
  }
  if (res.signal) {
    return { ok: false, kind: 'signal' }
  }
  if (res.status === 0) {
    const stdout = typeof res.stdout === 'string' ? res.stdout.trim() : ''
    if (!stdout || Buffer.byteLength(stdout) > MAX_GUARD_BYTES) return { ok: false, kind: 'malformed' }
    try {
      const parsed = JSON.parse(stdout)
      if (!isPlainObject(parsed) || parsed.clear !== true) return { ok: false, kind: 'malformed' }
      return { ok: true, clear: true, issues: [] }
    } catch {
      return { ok: false, kind: 'malformed' }
    }
  }
  if (res.status === 2) {
    const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : ''
    if (!stderr || Buffer.byteLength(stderr) > MAX_GUARD_BYTES) return { ok: false, kind: 'malformed' }
    try {
      const parsed = JSON.parse(stderr)
      const issues = validateGuardOutput(parsed)
      if (!issues) return { ok: false, kind: 'malformed' }
      return { ok: true, clear: false, issues, watchRequired: parsed.watchRequired === true }
    } catch {
      return { ok: false, kind: 'malformed' }
    }
  }
  return { ok: false, kind: 'unavailable' }
}

export function handleHook({
  event,
  harness = 'claude',
  payload = {},
  env = process.env,
  home = defaultHome(env),
  clientPath = env.WORKER_ELVES_CLIENT || defaultClientPath(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  guardRunner = runGuard,
} = {}) {
  const silent = event === 'Stop' && harness === 'codex' ? '{}\n' : ''
  try {
    if (!EVENTS.has(event) || !HARNESSES.has(harness)) return ''
    if (!isPlainObject(payload)) return silent
    const profile = resolveProfile({ payload, env, home })
    if (!profile) return silent

    if (event === 'PreCompact') {
      if (harness === 'codex') return ''
      return `Preserve active Worker Elves profile ${profile}, current card ID, and continuous watch requirement in the compaction summary.\n`
    }

    if (event === 'Stop') {
      if (payload.stop_hook_active === true) return silent
      const guard = guardRunner({ clientPath, profile, timeoutMs, env })
      if (!guard || !guard.ok || guard.clear) return silent
      const watchActive = harness === 'claude' && hasRunningWatch(payload, profile, clientPath)
      const actionable = guard.issues.filter(item => item.action !== 'watch')
      if (!actionable.length) {
        if (watchActive || payload.stop_hook_active !== false) return silent
        return JSON.stringify({
          decision: 'block',
          reason: `Worker Elves guard (${profile}) reports watch required and this Stop payload did not confirm a running workshop watch for ${profile}. Check whether your existing workshop watch for ${profile} is still running; re-arm "node elf.mjs watch 300 --profile ${profile}" only if absent, never start a duplicate watch, and respect an explicit user stop.`,
        }) + '\n'
      }
      const watchReminder = !watchActive && guard.watchRequired === true &&
        (harness === 'codex' || payload.stop_hook_active === false)
      const toReport = watchActive ? actionable : guard.issues
      return JSON.stringify({ decision: 'block', reason: formatReminder(profile, toReport, false, { watchReminder }) }) + '\n'
    }

    if (event === 'SessionStart') {
      const compact = payload.source === 'compact'
      const guard = guardRunner({ clientPath, profile, timeoutMs, env })
      if (!guard || !guard.ok) return ''
      if (guard.clear) {
        if (!compact) return ''
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: formatReminder(profile, [], true),
          },
        }) + '\n'
      }
      const watchActive = harness === 'claude' && hasRunningWatch(payload, profile, clientPath)
      const issues = watchActive ? guard.issues.filter(item => item.action !== 'watch') : guard.issues
      if (!issues.length && !compact) return ''
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: formatReminder(profile, issues, compact, { watchReminder: !watchActive && guard.watchRequired === true }),
        },
      }) + '\n'
    }
    return silent
  } catch {
    return silent
  }
}

function bindSession(sessionId, profile, home) {
  if (!validSession(sessionId)) throw new Error('Invalid session_id.')
  if (!validProfile(profile)) throw new Error('Invalid profile name.')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!isPrivatePath(home, true)) throw new Error('Profile directory must be private (0700) and owned by you.')
  const dir = sessionsDir(home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!isPrivatePath(dir, true)) throw new Error('Hook sessions directory must be private (0700) and owned by you.')
  const file = sessionFilePath(home, sessionId)
  const temp = file + '.' + randomBytes(12).toString('hex')
  const encoded = JSON.stringify({ sessionId, profile }) + '\n'
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, encoded)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
  } catch (error) {
    try { if (fd !== undefined) closeSync(fd) } catch {}
    try { unlinkSync(temp) } catch {}
    throw error
  }
  return { bound: true, sessionId, profile }
}

function unbindSession(sessionId, home) {
  if (!validSession(sessionId)) throw new Error('Invalid session_id.')
  const dir = sessionsDir(home)
  let dirExists = false
  try { lstatSync(dir); dirExists = true } catch {}
  if (!dirExists) return { unbound: false, sessionId }
  if (!isPrivatePath(home, true) || !isPrivatePath(dir, true)) {
    throw new Error('Hook sessions directory must be private (0700) and owned by you.')
  }
  const file = sessionFilePath(home, sessionId)
  try {
    if (!isPrivatePath(file, false)) {
      let exists = false
      try { lstatSync(file); exists = true } catch {}
      if (!exists) return { unbound: false, sessionId }
      throw new Error('Session binding file is not a private regular file (0600).')
    }
    unlinkSync(file)
    return { unbound: true, sessionId }
  } catch (error) {
    if (error?.code === 'ENOENT') return { unbound: false, sessionId }
    throw error
  }
}

function quoteShell(arg) {
  return "'" + String(arg).replaceAll("'", "'\\''") + "'"
}

export function buildConfig({ harness, clientPath = defaultClientPath(), hooksPath = fileURLToPath(import.meta.url), nodePath = process.execPath } = {}) {
  if (!HARNESSES.has(harness)) throw new Error('Choose --harness claude or --harness codex.')
  if (!isAbsolute(clientPath) || !isAbsolute(hooksPath) || !isAbsolute(nodePath)) throw new Error('Paths must be absolute.')
  const cmd = event => `${quoteShell(nodePath)} ${quoteShell(hooksPath)} hook ${event} --harness ${harness} --client ${quoteShell(clientPath)}`
  const entry = event => [{
    matcher: '',
    hooks: [{ type: 'command', command: cmd(event), timeout: 5 }],
  }]
  return {
    hooks: {
      SessionStart: entry('SessionStart'),
      PreCompact: entry('PreCompact'),
      Stop: entry('Stop'),
    },
  }
}

export function runCheck({ clientPath = defaultClientPath(), env = process.env, home = defaultHome(env), nodePath = process.execPath } = {}) {
  const checks = []
  const major = Number(process.versions.node.split('.')[0])
  checks.push({
    name: 'node-version',
    status: major >= 24 ? 'ok' : 'fail',
    detail: `Node ${process.versions.node}`,
  })
  const clientOk = isRegularAbsoluteFile(clientPath)
  checks.push({
    name: 'client-file',
    status: clientOk ? 'ok' : 'fail',
    detail: clientOk ? 'regular file found' : 'missing or non-regular client path',
  })
  if (clientOk) {
    const helpRes = spawnSync(nodePath, [clientPath, 'help'], {
      input: '',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: DEFAULT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 65_536,
      shell: false,
      encoding: 'utf8',
      env,
    })
    const supportsGuard = !helpRes.error && !helpRes.signal && helpRes.status === 0 &&
      typeof helpRes.stdout === 'string' && /\bguard\b/.test(helpRes.stdout)
    checks.push({
      name: 'client-guard',
      status: supportsGuard ? 'ok' : 'fail',
      detail: supportsGuard ? 'client supports guard subcommand' : 'client help missing guard subcommand or failed offline',
    })
  }
  let homeExists = false
  try { lstatSync(home); homeExists = true } catch {}
  if (!homeExists) {
    checks.push({ name: 'home-dir', status: 'warn', detail: 'profile directory does not exist yet' })
  } else {
    checks.push({
      name: 'home-dir',
      status: isPrivatePath(home, true) ? 'ok' : 'fail',
      detail: isPrivatePath(home, true) ? 'private directory (0700)' : 'directory must be 0700 owned by you',
    })
  }
  const dir = sessionsDir(home)
  let dirExists = false
  try { lstatSync(dir); dirExists = true } catch {}
  if (!dirExists) {
    checks.push({ name: 'session-bindings', status: 'skip', detail: 'hook-sessions directory not created yet' })
  } else if (!isPrivatePath(dir, true)) {
    checks.push({ name: 'session-bindings', status: 'fail', detail: 'hook-sessions directory must be 0700 owned by you' })
  } else {
    try {
      const files = readdirSync(dir).filter(name => name.endsWith('.json'))
      let bad = false
      for (const name of files) {
        const full = join(dir, name)
        if (!isPrivatePath(full, false)) { bad = true; break }
        const stat = lstatSync(full)
        if (stat.size > MAX_SESSION_FILE_BYTES) { bad = true; break }
        const parsed = JSON.parse(readFileSync(full, 'utf8'))
        if (!isPlainObject(parsed) || !validSession(parsed.sessionId) || !validProfile(parsed.profile)) {
          bad = true
          break
        }
      }
      checks.push({
        name: 'session-bindings',
        status: bad ? 'fail' : 'ok',
        detail: bad ? 'unreadable, malformed, or non-private (0600) session binding' : 'valid private session bindings',
      })
    } catch {
      checks.push({ name: 'session-bindings', status: 'fail', detail: 'failed to inspect hook-sessions directory' })
    }
  }
  const failed = checks.some(c => c.status === 'fail')
  return { ok: !failed, checks }
}

function readStdinSyncBounded(limit = MAX_STDIN_BYTES) {
  try {
    const buf = readFileSync(0)
    if (buf.length > limit) return null
    const text = buf.toString('utf8').trim()
    if (!text) return {}
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function takeFlag(args, name) {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  if (i + 1 >= args.length) return null
  return args.splice(i, 2)[1]
}

function main(argv) {
  const args = [...argv]
  const command = args.shift()
  if (!command || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(help)
    return 0
  }
  const home = defaultHome(process.env)
  if (command === 'hook') {
    const event = args.shift()
    const harness = takeFlag(args, '--harness') ?? 'claude'
    const clientFlag = takeFlag(args, '--client')
    const timeoutFlag = takeFlag(args, '--timeout')
    const silent = event === 'Stop' && harness === 'codex' ? '{}\n' : ''
    if (!EVENTS.has(event) || !HARNESSES.has(harness) || clientFlag === null || timeoutFlag === null || args.length) {
      if (silent) process.stdout.write(silent)
      return 0
    }
    const timeoutMs = timeoutFlag === undefined ? DEFAULT_TIMEOUT_MS
      : (/^\d+$/.test(timeoutFlag) ? Number(timeoutFlag) : DEFAULT_TIMEOUT_MS)
    const payload = readStdinSyncBounded(MAX_STDIN_BYTES)
    if (payload === null) {
      if (silent) process.stdout.write(silent)
      return 0
    }
    const output = handleHook({
      event,
      harness,
      payload,
      env: process.env,
      home,
      clientPath: clientFlag || process.env.WORKER_ELVES_CLIENT || defaultClientPath(),
      timeoutMs,
    })
    if (output) process.stdout.write(output)
    return 0
  }
  if (command === 'bind') {
    if (args.length !== 2) throw new Error('Usage: bind SESSION_ID PROFILE')
    process.stdout.write(JSON.stringify(bindSession(args[0], args[1], home)) + '\n')
    return 0
  }
  if (command === 'unbind') {
    if (args.length !== 1) throw new Error('Usage: unbind SESSION_ID')
    process.stdout.write(JSON.stringify(unbindSession(args[0], home)) + '\n')
    return 0
  }
  if (command === 'print-config') {
    const harness = takeFlag(args, '--harness')
    const clientPath = takeFlag(args, '--client') || process.env.WORKER_ELVES_CLIENT || defaultClientPath()
    const hooksPath = takeFlag(args, '--hooks') || fileURLToPath(import.meta.url)
    const nodePath = takeFlag(args, '--node') || process.execPath
    if (!harness || args.length) throw new Error('Usage: print-config --harness claude|codex [--client PATH] [--hooks PATH] [--node PATH]')
    const config = buildConfig({ harness, clientPath, hooksPath, nodePath })
    process.stdout.write(JSON.stringify(config, null, 2) + '\n')
    return 0
  }
  if (command === 'check') {
    const strict = args.includes('--strict')
    const json = args.includes('--json')
    const filtered = args.filter(a => a !== '--strict' && a !== '--json')
    const clientPath = takeFlag(filtered, '--client') || process.env.WORKER_ELVES_CLIENT || defaultClientPath()
    if (filtered.length) throw new Error('Usage: check [--strict] [--json] [--client PATH]')
    const result = runCheck({ clientPath, env: process.env, home })
    if (json) {
      process.stdout.write(JSON.stringify(result) + '\n')
    } else {
      for (const item of result.checks) {
        process.stdout.write(`${item.status} ${item.name} ${item.detail}\n`)
      }
    }
    return strict && !result.ok ? 1 : 0
  }
  throw new Error('Unknown command. Run node elf-hooks.mjs help.')
}

export function isMainEntry(metaUrl = import.meta.url, argv1 = process.argv[1], resolveReal = realpathSync) {
  if (!argv1) return false
  try {
    return resolveReal(fileURLToPath(metaUrl)) === resolveReal(resolve(argv1))
  } catch {
    return fileURLToPath(metaUrl) === resolve(argv1)
  }
}

if (isMainEntry()) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    if (process.argv[2] === 'hook') {
      process.exitCode = 0
    } else {
      process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : 'Hook command failed.' }) + '\n')
      process.exitCode = 1
    }
  }
}
