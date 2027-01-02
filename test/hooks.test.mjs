import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, formatReminder, handleHook, hasRunningWatch, isMainEntry, isPrivatePath, resolveProfile, runCheck, runGuard, validateGuardOutput } from '../elf-hooks.mjs'

const hooksBin = fileURLToPath(new URL('../elf-hooks.mjs', import.meta.url))

test('pool delivery hooks show one validated action and reject a substituted reason', () => {
  const issue = { action: 'dispatch', step: 'resume', reason: 'STARTED', cardId: 'card-a' }
  const validate = item => validateGuardOutput({ clear: false, issues: [item] })
  assert.deepEqual(validate({ ...issue, instruction: 'untrusted' }), [issue])
  assert.equal(validate({ ...issue, reason: 'untrusted' }), null)
  assert.equal(validate({ ...issue, step: 'start' }), null)
  assert.equal(validate({ ...issue, cardId: '../other' }), null)
  assert.equal(validate({ ...issue, cardId: undefined }), null)
  const ready = { action: 'dispatch', step: 'ready', reason: 'MISSED_START' }
  assert.deepEqual(validate(ready), [ready])
  assert.match(formatReminder('default', [ready]), /dispatch.*missed/i)
  const text = formatReminder('default', [issue])
  assert.match(text, /resume.*card-a/i)
  assert.doesNotMatch(text, /coordinator|request an open card/i)
  const wait = { action: 'watch', reason: 'PROVIDER_UNAVAILABLE' }
  assert.deepEqual(validate(wait), [wait])
  assert.match(formatReminder('default', [wait]), /unavailable/i)
  assert.equal(validate({ action: 'watch', reason: 'untrusted' }), null)
})

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'elves-hooks-'))
  const home = join(root, 'home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, home }
}

function sessionFile(home, sessionId) {
  return join(home, 'hook-sessions', createHash('sha256').update(sessionId).digest('hex') + '.json')
}

function makeStubClient(dir, logFile, scriptBody) {
  const clientPath = join(dir, 'stub-elf.mjs')
  writeFileSync(clientPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
if (process.argv[2] === 'help') {
  process.stdout.write('  guard  Check before ending a turn\\n')
  process.exit(0)
}
const stdinText = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin: stdinText, pid: process.pid }) + '\\n')
${scriptBody}
`, { mode: 0o700 })
  return clientPath
}

function runCli(args, { input = '', env = {}, timeout = 5000, bin = hooksBin } = {}) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.WORKER_ELVES_PROFILE
  delete cleanEnv.WORKER_ELVES_CLIENT
  delete cleanEnv.WORKER_ELVES_HOME
  return spawnSync(process.execPath, [bin, ...args], {
    input,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    env: { ...cleanEnv, ...env },
  })
}

function runCliAsync(args, { env = {} } = {}) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.WORKER_ELVES_PROFILE
  delete cleanEnv.WORKER_ELVES_CLIENT
  delete cleanEnv.WORKER_ELVES_HOME
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [hooksBin, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...cleanEnv, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', status => resolvePromise({ status, stdout, stderr }))
  })
}

function readCalls(logFile) {
  try {
    return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return []
  }
}

test('opt-in per-session isolation, concurrent bind safety, env override, boundary profiles, and zero fallthrough', async t => {
  const { root, home } = makeEnv(t)
  const logFile = join(root, 'calls.jsonl')
  const client = makeStubClient(root, logFile, `
    process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'read' }] }) + '\\n')
    process.exit(2)
  `)
  const baseEnv = { WORKER_ELVES_HOME: home }

  // 6 concurrent bind invocations must preserve all 6 bindings (regression for shared-map lost writes).
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    runCliAsync(['bind', `sess-${i}`, `prof_${i}`], { env: baseEnv })))
  for (const r of results) {
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).bound, true)
  }
  assert.equal(statSync(home).mode & 0o077, 0)
  assert.equal(statSync(join(home, 'hook-sessions')).mode & 0o077, 0)
  for (let i = 0; i < 6; i++) {
    assert.equal(statSync(sessionFile(home, `sess-${i}`)).mode & 0o077, 0)
    assert.equal(resolveProfile({ payload: { session_id: `sess-${i}` }, env: {}, home }), `prof_${i}`)
  }

  // Bind session A -> river and session B -> bay privately.
  const bindA = runCli(['bind', 'sess-A', 'river'], { env: baseEnv })
  assert.equal(bindA.status, 0)
  assert.deepEqual(JSON.parse(bindA.stdout), { bound: true, sessionId: 'sess-A', profile: 'river' })
  assert.equal(runCli(['bind', 'sess-B', 'bay'], { env: baseEnv }).status, 0)

  // Session A and B resolve independently; per-launch override on A leaves B untouched.
  const outA = runCli(['hook', 'Stop', '--harness', 'claude', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-A' }),
    env: baseEnv,
  })
  assert.equal(outA.status, 0)
  assert.match(JSON.parse(outA.stdout).reason, /\(river\)/)

  const outAOverride = runCli(['hook', 'Stop', '--harness', 'claude', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-A' }),
    env: { ...baseEnv, WORKER_ELVES_PROFILE: 'pine' },
  })
  assert.equal(outAOverride.status, 0)
  assert.match(JSON.parse(outAOverride.stdout).reason, /\(pine\)/)

  const outB = runCli(['hook', 'Stop', '--harness', 'claude', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-B' }),
    env: baseEnv,
  })
  assert.equal(outB.status, 0)
  assert.match(JSON.parse(outB.stdout).reason, /\(bay\)/)

  // Verify exact argv [guard, --profile, NAME], empty stdin, and no state/read/watch calls.
  const calls = readCalls(logFile)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(c => c.argv), [
    ['guard', '--profile', 'river'],
    ['guard', '--profile', 'pine'],
    ['guard', '--profile', 'bay'],
  ])
  assert.ok(calls.every(c => c.stdin === ''))

  // Boundary profile lengths 1 and 48 succeed.
  const p1 = 'a'
  const p48 = 'A' + 'b1_-'.repeat(11) + 'xyz'
  assert.equal(p48.length, 48)
  assert.equal(resolveProfile({ payload: {}, env: { WORKER_ELVES_PROFILE: p1 }, home }), p1)
  assert.equal(resolveProfile({ payload: {}, env: { WORKER_ELVES_PROFILE: p48 }, home }), p48)

  // Unmapped, missing, malformed session, invalid/empty overrides, unknown event -> zero spawns, silent exit 0.
  const beforeInvalid = readCalls(logFile).length
  const badCases = [
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'unmapped' }), env: baseEnv },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({}), env: baseEnv },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'bad/id' }), env: baseEnv },
    { args: ['hook', 'Stop', '--client', client], input: 'not-json', env: baseEnv },
    { args: ['hook', 'UnknownEvent', '--client', client], input: JSON.stringify({ session_id: 'sess-A' }), env: baseEnv },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'sess-A' }), env: { ...baseEnv, WORKER_ELVES_PROFILE: '' } },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'sess-A' }), env: { ...baseEnv, WORKER_ELVES_PROFILE: '../name' } },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'sess-A' }), env: { ...baseEnv, WORKER_ELVES_PROFILE: '-dash' } },
    { args: ['hook', 'Stop', '--client', client], input: JSON.stringify({ session_id: 'sess-A' }), env: { ...baseEnv, WORKER_ELVES_PROFILE: 'a'.repeat(49) } },
  ]
  for (const c of badCases) {
    const res = runCli(c.args, { input: c.input, env: c.env })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, '')
    assert.equal(res.stderr, '')
  }
  assert.equal(readCalls(logFile).length, beforeInvalid, 'invalid opt-in must never spawn guard')

  // Non-private (0644) or non-regular/multi-link session binding refuses to load and spawns nothing.
  chmodSync(sessionFile(home, 'sess-A'), 0o644)
  const nonPriv = runCli(['hook', 'Stop', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-A' }),
    env: baseEnv,
  })
  assert.equal(nonPriv.status, 0)
  assert.equal(nonPriv.stdout, '')
  assert.equal(readCalls(logFile).length, beforeInvalid)

  const uid = process.getuid ? process.getuid() : 0
  assert.equal(isPrivatePath('/abs/fake', false, () => ({ isFile: () => false, isDirectory: () => false, nlink: 1, uid, mode: 0o600 })), false)
  assert.equal(isPrivatePath('/abs/fake', false, () => ({ isFile: () => true, isDirectory: () => false, nlink: 2, uid, mode: 0o600 })), false)
  assert.equal(isPrivatePath('/abs/fake', false, () => ({ isFile: () => true, isDirectory: () => false, nlink: 1, uid, mode: 0o644 })), false)
  assert.equal(isPrivatePath('/abs/fake', false, () => ({ isFile: () => true, isDirectory: () => false, nlink: 1, uid, mode: 0o600 })), true)
})

test('busy-board >8 KiB guard stderr, >64 KiB Stop stdin, >64 issues prioritization, and realpath entry match', t => {
  const { root, home } = makeEnv(t)
  const logFile = join(root, 'busy.log')
  // Regression for Required 1: busy board with 250 unassigned Ready card IDs (>10 KiB stderr) and 80 KiB Stop stdin.
  const manyIds = Array.from({ length: 250 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const busyClient = makeStubClient(root, logFile, `
    process.stderr.write(JSON.stringify({
      clear: false,
      issues: [{ action: 'reply', memberId: 'M1', messageId: 99, waitingSeconds: 12 }],
      unassignedReady: ${JSON.stringify(manyIds)}
    }) + '\\n')
    process.exit(2)
  `)
  const bigStopPayload = JSON.stringify({ session_id: 'sess-busy', last_assistant_message: 'x'.repeat(80_000) })
  assert.ok(Buffer.byteLength(bigStopPayload) > 70_000)
  const outBusy = runCli(['hook', 'Stop', '--harness', 'claude', '--client', busyClient], {
    input: bigStopPayload,
    env: { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' },
  })
  assert.equal(outBusy.status, 0)
  const parsedBusy = JSON.parse(outBusy.stdout)
  assert.equal(parsedBusy.decision, 'block')
  assert.match(parsedBusy.reason, /reply to M1 \(message 99\)/)

  // Large cohort (>64 issues): 65 valid replies, reply after 65 checkIns, mixed assign/reply, and >1024 overflow.
  const replies65 = Array.from({ length: 65 }, (_, i) => ({ action: 'reply', memberId: `M${i}`, messageId: i + 1, waitingSeconds: i }))
  const c65 = makeStubClient(root, join(root, 'c65.log'), `
    process.stderr.write(JSON.stringify({ clear: false, issues: ${JSON.stringify(replies65)} }) + '\\n')
    process.exit(2)
  `)
  const out65Stop = runCli(['hook', 'Stop', '--harness', 'claude', '--client', c65], {
    input: '{}',
    env: { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' },
  })
  assert.equal(out65Stop.status, 0)
  const parsed65 = JSON.parse(out65Stop.stdout)
  assert.equal(parsed65.decision, 'block')
  assert.match(parsed65.reason, /reply to M0 \(message 1\)/)
  assert.match(parsed65.reason, /\(\+53 more\)\. Run elf\.mjs guard --profile river/)

  const out65Start = runCli(['hook', 'SessionStart', '--harness', 'codex', '--client', c65], {
    input: JSON.stringify({ source: 'startup' }),
    env: { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' },
  })
  assert.equal(out65Start.status, 0)
  assert.match(JSON.parse(out65Start.stdout).hookSpecificOutput.additionalContext, /\(\+53 more\)/)

  // A reply placed AFTER 65 checkIns and assigns is prioritized first in the reminder.
  const mixedLarge = [
    ...Array.from({ length: 40 }, (_, i) => ({ action: 'checkIn', memberId: `C${i}` })),
    ...Array.from({ length: 25 }, (_, i) => ({ action: 'assign', memberId: `A${i}` })),
    { action: 'reply', memberId: 'URGENT_MEM', messageId: 777, waitingSeconds: 5 },
  ]
  const outMixed = handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {},
    env: { WORKER_ELVES_PROFILE: 'river' },
    guardRunner: () => ({ ok: true, clear: false, issues: validateGuardOutput({ clear: false, issues: mixedLarge }) }),
  })
  const reasonMixed = JSON.parse(outMixed).reason
  assert.ok(reasonMixed.indexOf('reply to URGENT_MEM (message 777)') > 0)
  assert.ok(reasonMixed.indexOf('reply to URGENT_MEM') < reasonMixed.indexOf('check in with C0'))
  assert.match(reasonMixed, /\(\+54 more\)/)

  // Overflow >1024 issues is rejected as malformed (fail-open silent).
  const overflow = Array.from({ length: 1025 }, (_, i) => ({ action: 'checkIn', memberId: `O${i}` }))
  assert.equal(validateGuardOutput({ clear: false, issues: overflow }), null)

  // Realpath comparison works across aliased directory paths (e.g. macOS /tmp -> /private/tmp) without creating symlinks.
  assert.equal(
    isMainEntry('file:///private/tmp/demo/elf-hooks.mjs', '/tmp/demo/elf-hooks.mjs', p => p.replace(/^\/tmp\//, '/private/tmp/')),
    true
  )
  assert.equal(
    isMainEntry('file:///private/tmp/demo/elf-hooks.mjs', '/tmp/other/elf-hooks.mjs', p => p.replace(/^\/tmp\//, '/private/tmp/')),
    false
  )
  // Running a copied elf-hooks.mjs from os.tmpdir() (which traverses /tmp on macOS) works end-to-end.
  const copiedBin = join(root, 'elf-hooks.mjs')
  copyFileSync(hooksBin, copiedBin)
  const checkCopy = runCli(['check', '--json', '--client', busyClient], {
    env: { WORKER_ELVES_HOME: home },
    bin: copiedBin,
  })
  assert.equal(checkCopy.status, 0)
  assert.equal(JSON.parse(checkCopy.stdout).ok, true)
})

test('fail-open silent behavior across exit 0, exit 1, SIGTERM-ignoring hang, oversized streams, and malformed exit-2 stderr', t => {
  const { root, home } = makeEnv(t)
  const baseEnv = { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' }

  // Exit 0 with plausible stderr still stays silent.
  const c0 = makeStubClient(root, join(root, 'c0.log'), `
    process.stdout.write(JSON.stringify({ clear: true, inReview: ['C1'] }) + '\\n')
    process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'read' }] }) + '\\n')
    process.exit(0)
  `)
  const r0 = runCli(['hook', 'Stop', '--harness', 'claude', '--client', c0], { input: '{}', env: baseEnv })
  assert.equal(r0.status, 0)
  assert.equal(r0.stdout, '')
  const r0Codex = runCli(['hook', 'Stop', '--harness', 'codex', '--client', c0], { input: '{}', env: baseEnv })
  assert.equal(r0Codex.status, 0)
  assert.equal(r0Codex.stdout, '{}\n')

  // Exit 1 (unreachable/missing profile) -> silent fail-open exit 0.
  const c1 = makeStubClient(root, join(root, 'c1.log'), `
    process.stderr.write(JSON.stringify({ error: 'CANARY_ERROR_TEXT' }) + '\\n')
    process.exit(1)
  `)
  const r1 = runCli(['hook', 'Stop', '--harness', 'claude', '--client', c1], { input: '{}', env: baseEnv })
  assert.equal(r1.status, 0)
  assert.equal(r1.stdout, '')
  assert.equal(r1.stderr, '')

  // Missing client file -> zero crash, silent exit 0.
  const rMissing = runCli(['hook', 'Stop', '--harness', 'codex', '--client', join(root, 'missing.mjs')], { input: '{}', env: baseEnv })
  assert.equal(rMissing.status, 0)
  assert.equal(rMissing.stdout, '{}\n')

  // Child that traps and ignores SIGTERM must be killed by SIGKILL at timeout without surviving.
  const pidFile = join(root, 'hung.pid')
  const cHang = makeStubClient(root, join(root, 'cHang.log'), `
    import { writeFileSync } from 'node:fs'
    process.on('SIGTERM', () => {})
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
    setInterval(() => {}, 1000)
  `)
  const start = Date.now()
  const guardTimeout = runGuard({ clientPath: cHang, profile: 'river', timeoutMs: 250, env: baseEnv })
  const elapsed = Date.now() - start
  assert.equal(guardTimeout.ok, false)
  assert.equal(guardTimeout.kind, 'timeout')
  assert.ok(elapsed < 1500, `hung SIGTERM-ignoring child took ${elapsed}ms`)
  const hungPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.throws(() => process.kill(hungPid, 0), { code: 'ESRCH' })

  const rHangCli = runCli(['hook', 'Stop', '--harness', 'claude', '--client', cHang, '--timeout', '250'], { input: '{}', env: baseEnv })
  assert.equal(rHangCli.status, 0)
  assert.equal(rHangCli.stdout, '')

  // Oversized stdout or stderr (> 1 MiB) fails open silently.
  const cBigErr = makeStubClient(root, join(root, 'cBigErr.log'), `
    import { writeSync } from 'node:fs'
    writeSync(2, 'x'.repeat(1_200_000))
    process.exit(2)
  `)
  assert.equal(runCli(['hook', 'Stop', '--client', cBigErr], { input: '{}', env: baseEnv }).stdout, '')

  const cBigOut = makeStubClient(root, join(root, 'cBigOut.log'), `
    import { writeSync } from 'node:fs'
    writeSync(1, 'y'.repeat(1_200_000))
    writeSync(2, JSON.stringify({ clear: false, issues: [{ action: 'read' }] }))
    process.exit(2)
  `)
  assert.equal(runCli(['hook', 'Stop', '--client', cBigOut], { input: '{}', env: baseEnv }).stdout, '')

  // Exit 2 with JSON solely on stdout (stderr empty) -> silent.
  const cStdoutOnly = makeStubClient(root, join(root, 'cStdoutOnly.log'), `
    process.stdout.write(JSON.stringify({ clear: false, issues: [{ action: 'read' }] }) + '\\n')
    process.exit(2)
  `)
  assert.equal(runCli(['hook', 'Stop', '--client', cStdoutOnly], { input: '{}', env: baseEnv }).stdout, '')

  // Malformed, trailing, truncated, or schema-invalid exit-2 stderr cases -> all rejected silently.
  const badStderrs = [
    '',
    'not-json',
    '{"clear":false,"issues":[{"action":"read"}]} trailing',
    '{"clear":false,"issues":[{"action":"re',
    JSON.stringify({ clear: true, issues: [{ action: 'read' }] }),
    JSON.stringify({ clear: false, issues: [] }),
    JSON.stringify({ clear: false, issues: [{ action: 'read' }, { action: 'injectedAction' }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1' }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: 0 }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: Number.MAX_SAFE_INTEGER + 1 }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: 7, waitingSeconds: -1 }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'workCard', cardId: 'a'.repeat(129) }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'workCard', cardId: 'bad id' }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'workCard', cardId: '../card' }] }),
    JSON.stringify({ clear: false, issues: [{ action: 'assign', memberId: 'M1', revision: 'not-hex64' }] }),
  ]
  for (const payload of badStderrs) {
    const c = makeStubClient(root, join(root, 'bad.log'), `
      process.stderr.write(${JSON.stringify(payload)})
      process.exit(2)
    `)
    const r = runCli(['hook', 'Stop', '--client', c], { input: '{}', env: baseEnv })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '', `expected silent for stderr=${payload}`)
    assert.equal(r.stderr, '')
  }
})

test('skill review reminder includes only a validated change ID',()=>{
  const issues=changeId=>validateGuardOutput({clear:false,issues:[{action:'reviewSkill',changeId,body:'private'}]})
  assert.equal(issues('invalid id'),null)
  const reminder=formatReminder('river',issues('skill-a'))
  assert.match(reminder,/skills change skill-a.*skills review skill-a/)
  assert.doesNotMatch(reminder,/private/)
})

test('guard actions, ID boundary lengths 1 and 128, and canary leakage prevention', () => {
  const id1 = 'M'
  const id128 = 'A'.repeat(128)
  const rev64 = 'a'.repeat(64)
  const cases = [
    { action: 'reply', memberId: id1, messageId: 7, waitingSeconds: 0, extra: 'CANARY_EXTRA' },
    { action: 'askToResend', memberId: id128, messageId: 8, waitingSeconds: 12 },
    { action: 'checkIn', memberId: 'mem_1-2' },
    { action: 'restartWatch', memberId: 'mem_3' },
    { action: 'assign', memberId: 'mem_4' },
    { action: 'assign', memberId: 'mem_5', revision: rev64, next: true },
    { action: 'read' },
    { action: 'resend', coordinatorId: 'lead_1' },
    { action: 'workCard', cardId: id128 },
    { action: 'requestCard', coordinatorId: 'lead_1', cardId: 'card_9' },
    { action: 'requestCard', coordinatorId: 'lead_1' },
    { action: 'watch' },
  ]
  const validated = validateGuardOutput({ clear: false, issues: cases, extraTop: 'CANARY_TOP' })
  assert.equal(validated.length, cases.length)
  assert.match(formatReminder('river', validated), /start or continue card .* now/)

  const out = handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {
      session_id: 's1',
      prompt: 'CANARY_STDIN',
      background_tasks: [{ status: 'running', description: 'CANARY_DESC', command: 'echo CANARY_CMD' }],
    },
    env: { WORKER_ELVES_PROFILE: 'river' },
    guardRunner: () => ({ ok: true, clear: false, issues: validated }),
  })
  const parsed = JSON.parse(out)
  assert.equal(parsed.decision, 'block')
  assert.equal(parsed.continue, undefined)
  assert.ok(parsed.reason.includes(id1))
  assert.ok(parsed.reason.includes(id128))
  for (const canary of ['CANARY_EXTRA', 'CANARY_TOP', 'CANARY_STDIN', 'CANARY_DESC', 'CANARY_CMD']) {
    assert.ok(!out.includes(canary), `leaked ${canary}`)
  }
})

test('Stop hook stop_hook_active, watch-only non-looping, Claude background_tasks detection, and Codex silent format', () => {
  const env = { WORKER_ELVES_PROFILE: 'river' }
  let guardCalls = 0
  const countingGuard = issues => () => { guardCalls++; return { ok: true, clear: false, issues } }

  // Actionable Stop returns single JSON decision:block.
  const blocked = handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: { stop_hook_active: false },
    env,
    guardRunner: countingGuard([{ action: 'reply', memberId: 'M1', messageId: 9 }]),
  })
  assert.equal(guardCalls, 1)
  assert.deepEqual(Object.keys(JSON.parse(blocked)), ['decision', 'reason'])
  assert.equal(JSON.parse(blocked).decision, 'block')

  // Replay with stop_hook_active:true stays silent without spawning guard.
  const replayedClaude = handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: { stop_hook_active: true },
    env,
    guardRunner: countingGuard([{ action: 'reply', memberId: 'M1', messageId: 9 }]),
  })
  assert.equal(replayedClaude, '')
  assert.equal(guardCalls, 1)

  const replayedCodex = handleHook({
    event: 'Stop',
    harness: 'codex',
    payload: { stop_hook_active: true },
    env,
    guardRunner: countingGuard([{ action: 'reply', memberId: 'M1', messageId: 9 }]),
  })
  assert.equal(replayedCodex, '{}\n')
  assert.equal(guardCalls, 1)

  // Watch alone NEVER blocks Stop on either harness.
  assert.equal(handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {},
    env,
    guardRunner: countingGuard([{ action: 'watch' }]),
  }), '')
  assert.equal(handleHook({
    event: 'Stop',
    harness: 'codex',
    payload: {},
    env,
    guardRunner: countingGuard([{ action: 'watch' }]),
  }), '{}\n')

  // Claude background_tasks matching edge cases.
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river' }] }, 'river'), true)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile bay' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river-2' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'completed', command: 'node /abs/elf.mjs watch 300 --profile river' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', description: 'node elf.mjs watch 300 --profile river', command: 'npm test' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', description: 'watch --profile river' }] }, 'river'), false)

  // Running watch + real reply STILL blocks Stop for reply (without watch reminder).
  const watchPlusReply = handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river' }],
    },
    env,
    guardRunner: countingGuard([{ action: 'reply', memberId: 'M1', messageId: 42 }, { action: 'watch' }]),
  })
  const parsedWR = JSON.parse(watchPlusReply)
  assert.equal(parsedWR.decision, 'block')
  assert.match(parsedWR.reason, /reply to M1 \(message 42\)/)
  assert.doesNotMatch(parsedWR.reason, /keep watch 300 running/)
})

test('SessionStart startup/resume/compact and PreCompact contracts across Claude Code and Codex', () => {
  const env = { WORKER_ELVES_PROFILE: 'river' }

  // SessionStart with pending reply emits hookSpecificOutput JSON only (no Stop decision).
  for (const source of ['startup', 'resume', 'compact', 'fork']) {
    const out = handleHook({
      event: 'SessionStart',
      harness: 'claude',
      payload: { source },
      env,
      guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'reply', memberId: 'M2', messageId: 11 }] }),
    })
    const parsed = JSON.parse(out)
    assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput'])
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart')
    assert.match(parsed.hookSpecificOutput.additionalContext, /reply to M2 \(message 11\)/)
  }

  // SessionStart compact with clear guard still emits portable post-compaction reminder on both harnesses.
  for (const harness of ['claude', 'codex']) {
    const out = handleHook({
      event: 'SessionStart',
      harness,
      payload: { source: 'compact' },
      env,
      guardRunner: () => ({ ok: true, clear: true, issues: [] }),
    })
    const parsed = JSON.parse(out)
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart')
    assert.match(parsed.hookSpecificOutput.additionalContext, /resumed after compaction/)
  }

  // PreCompact never spawns guard: plain fixed reminder on Claude, silent on Codex.
  let called = false
  const claudePre = handleHook({
    event: 'PreCompact',
    harness: 'claude',
    payload: { trigger: 'auto' },
    env,
    guardRunner: () => { called = true; return { ok: true, clear: true, issues: [] } },
  })
  assert.equal(called, false)
  assert.match(claudePre, /^Preserve active Worker Elves profile river/)
  assert.equal(handleHook({
    event: 'PreCompact',
    harness: 'codex',
    payload: { trigger: 'manual' },
    env,
    guardRunner: () => { called = true; return { ok: true, clear: true, issues: [] } },
  }), '')
  assert.equal(called, false)
})

test('bind/unbind, print-config with --node, offline check, and guide local settings path', async t => {
  const { root, home } = makeEnv(t)
  const client = makeStubClient(root, join(root, 'noop.log'), 'process.exit(0)')
  const env = { WORKER_ELVES_HOME: home }

  // bind + unbind
  assert.deepEqual(JSON.parse(runCli(['bind', 'sess-1', 'river'], { env }).stdout), { bound: true, sessionId: 'sess-1', profile: 'river' })
  assert.deepEqual(JSON.parse(runCli(['unbind', 'sess-1'], { env }).stdout), { unbound: true, sessionId: 'sess-1' })
  assert.deepEqual(JSON.parse(runCli(['unbind', 'sess-1'], { env }).stdout), { unbound: false, sessionId: 'sess-1' })

  // print-config for both harnesses + --node override
  for (const harness of ['claude', 'codex']) {
    const cfg = buildConfig({ harness, clientPath: client, hooksPath: hooksBin, nodePath: '/usr/local/bin/node' })
    assert.deepEqual(Object.keys(cfg.hooks), ['SessionStart', 'PreCompact', 'Stop'])
    for (const ev of ['SessionStart', 'PreCompact', 'Stop']) {
      assert.equal(cfg.hooks[ev][0].hooks[0].type, 'command')
      assert.equal(cfg.hooks[ev][0].hooks[0].timeout, 5)
      assert.ok(cfg.hooks[ev][0].hooks[0].command.startsWith("'/usr/local/bin/node' "))
      assert.ok(cfg.hooks[ev][0].hooks[0].command.includes(`hook ${ev} --harness ${harness}`))
    }
    const cliCfg = runCli(['print-config', '--harness', harness, '--client', client, '--node', '/usr/local/bin/node'])
    assert.equal(cliCfg.status, 0)
    assert.ok(JSON.parse(cliCfg.stdout).hooks.Stop[0].hooks[0].command.startsWith("'/usr/local/bin/node' "))
  }

  // check passes offline on healthy setup; fails open without --strict and exits 1 with --strict on 0644 binding or old client.
  assert.equal(runCli(['bind', 'sess-chk', 'river'], { env }).status, 0)
  const okCheck = runCheck({ clientPath: client, env, home })
  assert.equal(okCheck.ok, true)
  const cliOk = runCli(['check', '--strict', '--json', '--client', client], { env })
  assert.equal(cliOk.status, 0)
  assert.equal(JSON.parse(cliOk.stdout).ok, true)

  const oldClient = join(root, 'old-elf.mjs')
  writeFileSync(oldClient, '#!/usr/bin/env node\nprocess.stdout.write("old help without subcommand\\n")\n', { mode: 0o700 })
  assert.equal(runCli(['check', '--strict', '--client', oldClient], { env }).status, 1)

  chmodSync(sessionFile(home, 'sess-chk'), 0o644)
  const failOpen = runCli(['check', '--client', client], { env })
  assert.equal(failOpen.status, 0)
  assert.match(failOpen.stdout, /fail session-bindings/)
  const failStrict = runCli(['check', '--strict', '--client', client], { env })
  assert.equal(failStrict.status, 1)

  // Regression for Required 4: guide names local/user Claude settings, never committable .claude/settings.json.
  const { guide } = await import('../guide.mjs')
  const text = guide('https://example.org/elves')
  assert.ok(text.includes('.claude/settings.local.json'))
  assert.ok(text.includes('~/.claude/settings.json'))
  assert.doesNotMatch(text, /(?:^|[^~\/])\.claude\/settings\.json\b/)
  assert.match(text, /stop_hook_active is false/)
})

test('f81a1e14: strict workshop-only watch argv matching and bounded Stop watch enforcement', async t => {
  const env = { WORKER_ELVES_PROFILE: 'river' }

  // Negative cases: never treat channel watch, wrappers, unrelated scripts, bad flags/durations, or broken quotes as workshop watch.
  const invalidTasks = [
    { status: 'running', command: 'node elf.mjs channel watch 300 --profile river' },
    { status: 'running', command: 'node /abs/elf.mjs channel watch --profile river' },
    { status: 'running', command: 'echo watch --profile river' },
    { status: 'running', command: 'node /abs/other.mjs watch 300 --profile river' },
    { status: 'running', command: 'node /abs/elf-hooks.mjs watch 300 --profile river' },
    { status: 'running', command: 'node /abs/elf-.mjs watch 300 --profile river' },
    { status: 'running', command: 'node elf.mjs watch 300 --profile river --profile river' },
    { status: 'running', command: 'node elf.mjs watch 300' },
    { status: 'running', command: 'node elf.mjs watch 300 --profile=river' },
    { status: 'running', command: 'node elf.mjs watch 0 --profile river' },
    { status: 'running', command: 'node elf.mjs watch 301 --profile river' },
    { status: 'running', command: 'node elf.mjs watch 30.5 --profile river' },
    { status: 'running', command: 'node "/abs/elf.mjs watch 300 --profile river' },
    { status: 'running', command: 'node "" elf.mjs watch 300 --profile river' },
    { status: 'running', command: 'node elf.mjs watch 300 --profile river && echo hi' },
    { status: 'running', command: 'bash -c "node elf.mjs watch 300 --profile river"' },
    { status: 'running', command: 'node elf.mjs watch 300 --profile river...' },
    { status: 'running', type: 'agent', command: 'node elf.mjs watch 300 --profile river' },
    { status: 'completed', type: 'shell', command: 'node elf.mjs watch 300 --profile river' },
  ]
  for (const task of invalidTasks) {
    assert.equal(hasRunningWatch({ background_tasks: [task] }, 'river'), false, `must reject: ${JSON.stringify(task)}`)
  }

  // Positive cases: quoted absolute paths (POSIX/Windows), shell/monitor type, --profile before or after watch, default or valid seconds.
  const validTasks = [
    { status: 'running', command: '"/opt/homebrew/bin/node" "/Users/me/My Files/elf.mjs" watch 300 --profile river' },
    { status: 'running', type: 'shell', command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\elf.mjs" --profile river watch 300' },
    { status: 'running', type: 'monitor', command: "node '/abs/path/elf.mjs' watch --profile river" },
    { status: 'running', command: 'node /abs/elf.mjs watch --profile river 60' },
    { status: 'running', command: '/opt/homebrew/bin/node "$HOME/.worker-elves/elf-39471f3d.mjs" watch 300 --profile river' },
    { status: 'running', command: 'node /Users/me/.worker-elves/elf-1ee3368d.mjs watch 300 --profile river' },
  ]
  for (const task of validTasks) {
    assert.equal(hasRunningWatch({ background_tasks: [task] }, 'river'), true, `must accept: ${JSON.stringify(task)}`)
  }

  // SessionStart with channel watch only MUST retain the workshop watch reminder.
  const sessionChannelOnly = JSON.parse(handleHook({
    event: 'SessionStart',
    harness: 'claude',
    payload: {
      source: 'startup',
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs channel watch 300 --profile river' }],
    },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }] }),
  }))
  assert.match(sessionChannelOnly.hookSpecificOutput.additionalContext, /keep watch 300 running/)

  // Both harnesses: explicit stop_hook_active:false + watch-only + unconfirmed task -> single bounded block; replay true -> silent & 0 guard calls.
  for (const harness of ['claude', 'codex']) {
    let calls = 0
    const runner = () => { calls++; return { ok: true, clear: false, issues: [{ action: 'watch' }] } }
    const first = handleHook({ event: 'Stop', harness, payload: { stop_hook_active: false }, env, guardRunner: runner })
    assert.equal(calls, 1)
    const parsed = JSON.parse(first)
    assert.equal(parsed.decision, 'block')
    assert.match(parsed.reason, /watch 300 --profile river/)
    assert.match(parsed.reason, /never start a duplicate watch/)
    assert.match(parsed.reason, /explicit user stop/)

    const replay = handleHook({ event: 'Stop', harness, payload: { stop_hook_active: true }, env, guardRunner: runner })
    assert.equal(replay, harness === 'codex' ? '{}\n' : '')
    assert.equal(calls, 1, 'replay must not invoke guard again')
  }

  // Claude with real workshop watch + explicit stop_hook_active:false stays silent; channel-only watch blocks once.
  assert.equal(handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {
      stop_hook_active: false,
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river' }],
    },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }] }),
  }), '')
  const channelStop = JSON.parse(handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {
      stop_hook_active: false,
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs channel watch 300 --profile river' }],
    },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }] }),
  }))
  assert.equal(channelStop.decision, 'block')

  // Claude real workshop watch + real reply still blocks for reply (without watch text).
  const watchAndReply = JSON.parse(handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: {
      stop_hook_active: false,
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river' }],
    },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'reply', memberId: 'M9', messageId: 77 }, { action: 'watch' }] }),
  }))
  assert.equal(watchAndReply.decision, 'block')
  assert.match(watchAndReply.reason, /reply to M9 \(message 77\)/)
  assert.doesNotMatch(watchAndReply.reason, /keep watch 300 running/)

  // Recovery after transient 503 and hung GET preserves pending reply ID and creates no cursor files.
  const { home } = makeEnv(t)
  const { createServer } = await import('node:http')
  const { writeFileSync: writeF, existsSync, mkdirSync: mkdirS } = await import('node:fs')
  const { dirname: dirOf } = await import('node:path')
  const { spawn } = await import('node:child_process')
  mkdirS(home, { recursive: true, mode: 0o700 })
  let mode = '503'
  const hung = []
  const srv = createServer((req, res) => {
    if (mode === '503') { res.writeHead(503).end('{}'); return }
    if (mode === 'hang') { hung.push(res); return }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      id: 'lead-1', role: 'coordinator',
      members: [{ id: 'lead-1', role: 'coordinator' }, { id: 'm-1', role: 'member' }],
      guard: { issues: [{ memberId: 'm-1', action: 'reply', messageId: 99, waitingSeconds: 5 }] },
    }))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => { for (const r of hung) r.destroy(); srv.close() })
  const port = srv.address().port
  writeF(join(home, 'river.json'), JSON.stringify({
    root: `http://127.0.0.1:${port}/elves`, id: 'lead-1', token: 'tok_12345678901234567890', name: 'Lead',
  }), { mode: 0o600 })
  const liveEnv = { ...process.env, WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' }
  const realElf = join(dirOf(hooksBin), 'elf.mjs')
  const runStopAsync = timeout => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hooksBin, 'hook', 'Stop', '--harness', 'claude', '--client', realElf, '--timeout', String(timeout)], { env: liveEnv })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout }))
    child.stdin.end(JSON.stringify({ stop_hook_active: false }))
  })
  const r503 = await runStopAsync(1000)
  assert.equal(r503.code, 0)
  assert.equal(r503.stdout, '')
  mode = 'hang'
  const rHang = await runStopAsync(200)
  assert.equal(rHang.code, 0)
  assert.equal(rHang.stdout, '')
  mode = 'ok'
  const rOk = await runStopAsync(2000)
  assert.equal(rOk.code, 0)
  const recovered = JSON.parse(rOk.stdout)
  assert.equal(recovered.decision, 'block')
  assert.match(recovered.reason, /reply to m-1 \(message 99\)/)
  assert.equal(existsSync(join(home, 'river.json.cursor')), false, 'guard hook must never write cursor files')
})

test('cfd9e07b: watchRequired propagation with actionable issues, >12 truncation preservation, and strict client basename matcher', async t => {
  const { root, home } = makeEnv(t)
  const logFile = join(root, 'calls.jsonl')
  const env = { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' }

  // Strict matcher: accept elf.mjs, 7-64 hex hash clients, and exact configured clientPath; reject elf-report.mjs / arbitrary words / unconfigured custom paths.
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf-report.mjs watch 300 --profile river' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf-123456.mjs watch 300 --profile river' }] }, 'river'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf-ABCDEF12.mjs watch 300 --profile river' }] }, 'river'), true)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf-' + 'a'.repeat(64) + '.mjs watch 300 --profile river' }] }, 'river'), true)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /custom/my-client.mjs watch 300 --profile river' }] }, 'river', '/custom/my-client.mjs'), true)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /other/my-client.mjs watch 300 --profile river' }] }, 'river', '/custom/my-client.mjs'), false)
  assert.equal(hasRunningWatch({ background_tasks: [{ status: 'running', command: 'node /abs/elf-hooks.mjs watch 300 --profile river' }] }, 'river', '/abs/elf-hooks.mjs'), false)

  // Real stub subprocess: runGuard preserves watchRequired:true strictly and rejects non-boolean watchRequired.
  const stubGood = makeStubClient(root, logFile, `
    process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: 9, historyPruned: true }], watchRequired: true }) + '\\n')
    process.exit(2)
  `)
  const goodRes = runGuard({ clientPath: stubGood, profile: 'river', env })
  assert.equal(goodRes.ok, true)
  assert.equal(goodRes.watchRequired, true)
  assert.equal(goodRes.issues[0].historyPruned, true)

  const badClient = join(root, 'bad-elf.mjs')
  writeFileSync(badClient, `#!/usr/bin/env node
process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: 9 }], watchRequired: 'yes' }) + '\\n')
process.exit(2)
`, { mode: 0o700 })
  assert.equal(runGuard({ clientPath: badClient, profile: 'river', env }).kind, 'malformed')

  // First Stop (stop_hook_active:false) with channel-only watch + reply + watchRequired:true -> blocks once with BOTH reply and watch reminder!
  const mixedStop = JSON.parse(handleHook({
    event: 'Stop',
    harness: 'claude',
    clientPath: stubGood,
    payload: {
      stop_hook_active: false,
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs channel watch 300 --profile river' }],
    },
    env,
  }))
  assert.equal(mixedStop.decision, 'block')
  assert.match(mixedStop.reason, /reply to M1 \(message 9, earlier messages pruned\)/)
  assert.match(mixedStop.reason, /verify a workshop watch is running for river/)

  // Confirmed Claude workshop watch suppresses the watch reminder (reply only).
  const confirmedStop = JSON.parse(handleHook({
    event: 'Stop',
    harness: 'claude',
    clientPath: stubGood,
    payload: {
      stop_hook_active: false,
      background_tasks: [{ status: 'running', command: 'node /abs/elf-39471f3d.mjs watch 300 --profile river' }],
    },
    env,
  }))
  assert.match(confirmedStop.reason, /reply to M1/)
  assert.doesNotMatch(confirmedStop.reason, /verify a workshop watch/)

  // >12 issues: watch reminder STILL appears outside the truncated list (and on Codex)!
  const manyIssues = Array.from({ length: 15 }, (_, i) => ({ action: 'reply', memberId: `M${i}`, messageId: 100 + i }))
  for (const harness of ['claude', 'codex']) {
    const out = JSON.parse(handleHook({
      event: 'Stop',
      harness,
      payload: { stop_hook_active: false },
      env,
      guardRunner: () => ({ ok: true, clear: false, issues: manyIssues, watchRequired: true }),
    }))
    assert.match(out.reason, /\(\+3 more\)/)
    assert.match(out.reason, /verify a workshop watch is running for river/)
  }

  // guide.mjs wording alignment (41d256ae + 98ac0b9e)
  const { guide } = await import('../guide.mjs')
  const gText = guide('https://example.org/elves')
  assert.doesNotMatch(gText, /Then a turn cannot end/)
  assert.match(gText, /Raw CLI guard exits 2/)
  assert.match(gText, /Keep the role-appropriate guard running/)
  assert.match(gText, /Every watch return ends that invocation, including review-only wakes and timeouts/)
  assert.match(gText, /never infer watch liveness from Watching in state, a channel watch, or a prior task ID/i)
})

test('98ac0b9e: compact SessionStart guard handles watch-only, mixed, clear/drained neutral fallback, confirmed watch, unavailable, and Stop replay', t => {
  const { home } = makeEnv(t)
  const env = { WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'river' }

  // 1. Compact clear/drained guard -> neutral fallback (does NOT order drained agent to keep watch running!).
  const clearCompact = JSON.parse(handleHook({
    event: 'SessionStart',
    harness: 'claude',
    payload: { source: 'compact' },
    env,
    guardRunner: () => ({ ok: true, clear: true, issues: [] }),
  }))
  assert.match(clearCompact.hookSpecificOutput.additionalContext, /resumed after compaction/)
  assert.match(clearCompact.hookSpecificOutput.additionalContext, /Verify your current role, active card, and guard/)
  assert.doesNotMatch(clearCompact.hookSpecificOutput.additionalContext, /Keep watch running/i)

  // 2. Compact watch-only guard -> prompts verify before ending and before more work after wake/compaction, re-arm only if absent.
  const watchOnlyCompact = JSON.parse(handleHook({
    event: 'SessionStart',
    harness: 'codex',
    payload: { source: 'compact' },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }], watchRequired: true }),
  }))
  assert.match(watchOnlyCompact.hookSpecificOutput.additionalContext, /verify before ending, and before more work after a wake or compaction, re-arm only if absent/)

  // 3. Compact mixed guard (reply + watchRequired:true) -> includes reply AND verify-before-ending suffix once.
  const mixedCompact = JSON.parse(handleHook({
    event: 'SessionStart',
    harness: 'codex',
    payload: { source: 'compact' },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'reply', memberId: 'M1', messageId: 42 }], watchRequired: true }),
  }))
  assert.match(mixedCompact.hookSpecificOutput.additionalContext, /reply to M1 \(message 42\)/)
  assert.match(mixedCompact.hookSpecificOutput.additionalContext, /before ending, and before more work after a wake or compaction \(re-arm "node elf\.mjs watch 300 --profile river" only if absent\)/)

  // 4. Compact with confirmed Claude workshop watch -> suppresses watch issue and falls back neutrally when clear.
  const confirmedCompact = JSON.parse(handleHook({
    event: 'SessionStart',
    harness: 'claude',
    payload: {
      source: 'compact',
      background_tasks: [{ status: 'running', command: 'node /abs/elf.mjs watch 300 --profile river' }],
    },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }], watchRequired: true }),
  }))
  assert.match(confirmedCompact.hookSpecificOutput.additionalContext, /Verify your current role, active card, and guard/)
  assert.doesNotMatch(confirmedCompact.hookSpecificOutput.additionalContext, /keep watch 300 running/i)

  // 5. Compact unavailable guard -> fail-open silent.
  assert.equal(handleHook({
    event: 'SessionStart',
    harness: 'claude',
    payload: { source: 'compact' },
    env,
    guardRunner: () => ({ ok: false, kind: 'unavailable' }),
  }), '')

  // 6. Stop replay (stop_hook_active: true) stays silent; PreCompact Codex stays silent.
  assert.equal(handleHook({
    event: 'Stop',
    harness: 'claude',
    payload: { stop_hook_active: true },
    env,
    guardRunner: () => ({ ok: true, clear: false, issues: [{ action: 'watch' }], watchRequired: true }),
  }), '')
  assert.equal(handleHook({
    event: 'PreCompact',
    harness: 'codex',
    payload: {},
    env,
  }), '')
})

test('Stop hook with real elf.mjs blocks turn-end while active service request is pending and clears after reply', async t => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { mkdirSync } = await import('node:fs')
  const { createApi } = await import('../api.mjs')
  const { root, home } = makeEnv(t)
  let hostCtx = null
  const active = new Set()
  let api
  const server = createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://127.0.0.1').pathname.slice('/elves/api'.length)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  api = createApi({
    dbPath: join(root, 'store.db'),
    origin,
    basePath: '/elves',
    clientHash: 'a'.repeat(64),
    cloudFactory(ctx) {
      hostCtx = ctx
      return {
        state: ws => ({ active: active.has(ws) }),
        serviceParticipant: {
          id: 'helper',
          name: 'Helper',
          active: ws => active.has(ws),
          onMessage: () => {},
        },
      }
    },
  })
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    api.close()
  })
  const baseUrl = `${origin}/elves`
  const req = async (method, path, { body, cookie, token, cohort } = {}) => {
    const headers = {}
    if (token) headers.authorization = 'Bearer ' + token
    if (cookie) headers.cookie = cookie
    if (cohort) headers['x-cohort-id'] = cohort
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (!token && method !== 'GET') headers.origin = origin
    const res = await fetch(baseUrl + '/api' + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] ?? null }
  }
  const ws = await req('POST', '/workspace', { body: { name: 'HookSvc' } })
  const wsId = ws.data.workspaceId
  const inv = await req('POST', '/invites', { cookie: ws.cookie, cohort: wsId, body: { role: 'coordinator' } })
  const lead = (await req('POST', '/join', { token: inv.data.token, body: { host: 'studio-2', harness: 'Terminal', name: 'Lead' } })).data
  active.add(wsId)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, 'lead.json'), JSON.stringify({ root: baseUrl, id: lead.id, token: lead.token, name: lead.name }), { mode: 0o600 })

  hostCtx.db.exec('BEGIN IMMEDIATE')
  const msg = hostCtx.postServiceMessage(wsId, lead.id, 'Are we ready to ship?')
  hostCtx.db.exec('COMMIT')

  const realClient = new URL('../elf.mjs', import.meta.url).pathname
  const env = { ...process.env, WORKER_ELVES_HOME: home, WORKER_ELVES_PROFILE: 'lead' }
  const runHookAsync = async (args, input) => {
    const proc = spawn(process.execPath, [hooksBin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    proc.stdout.on('data', c => { stdout += c })
    proc.stderr.on('data', c => { stderr += c })
    proc.stdin.end(input)
    const [status] = await once(proc, 'close')
    return { status, stdout, stderr }
  }
  const blocked = await runHookAsync(['hook', 'Stop', '--harness', 'claude', '--client', realClient], JSON.stringify({ stop_hook_active: false }))
  assert.equal(blocked.status, 0)
  const parsed = JSON.parse(blocked.stdout)
  assert.equal(parsed.decision, 'block')
  assert.match(parsed.reason, new RegExp(`reply to helper \\(message ${msg.id}\\)`))

  // Read + reply clears Stop hook cleanly.
  assert.equal((await req('GET', '/messages', { token: lead.token })).status, 200)
  assert.equal((await req('POST', '/messages', { token: lead.token, body: { to: 'helper', body: 'Ready.', replyTo: msg.id } })).status, 201)
  const cleared = await runHookAsync(['hook', 'Stop', '--harness', 'claude', '--client', realClient], JSON.stringify({ stop_hook_active: false }))
  assert.equal(cleared.status, 0)
  assert.equal(cleared.stdout.trim(), '')
})

test('critical guard blocks Stop with validated review and remediation commands', t => {
  const {home} = makeEnv(t)
  const issue = remedy => ({action:'workCard',cardId:'card-1',remedy})
  assert.equal(validateGuardOutput({clear:false,issues:[issue('review && anything')]}),null)
  for (const [remedy,command] of [['review','review'],['verify','update'],['correct','card'],['unblock','update'],['escalate','reviews']]) {
    const issues = validateGuardOutput({clear:false,issues:[issue(remedy)]})
    const reply = JSON.parse(handleHook({
      event:'Stop',harness:'codex',payload:{stop_hook_active:false},
      env:{WORKER_ELVES_HOME:home,WORKER_ELVES_PROFILE:'river'},
      guardRunner:()=>({ok:true,clear:false,issues}),
    }))
    assert.equal(reply.decision,'block')
    assert.ok(reply.reason.includes(`node elf.mjs ${command} card-1 --profile river`))
  }
})
