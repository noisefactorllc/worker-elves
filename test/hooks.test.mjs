import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, handleHook, hasRunningWatch, resolveProfile, runCheck, runGuard, validateGuardOutput } from '../elf-hooks.mjs'

const hooksBin = fileURLToPath(new URL('../elf-hooks.mjs', import.meta.url))

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'elves-hooks-'))
  const home = join(root, 'home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, home }
}

function makeStubClient(dir, logFile, scriptBody) {
  const clientPath = join(dir, 'stub-elf.mjs')
  writeFileSync(clientPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const stdinText = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin: stdinText, pid: process.pid }) + '\\n')
${scriptBody}
`, { mode: 0o700 })
  return clientPath
}

function runCli(args, { input = '', env = {}, timeout = 5000 } = {}) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.WORKER_ELVES_PROFILE
  delete cleanEnv.WORKER_ELVES_CLIENT
  delete cleanEnv.WORKER_ELVES_HOME
  return spawnSync(process.execPath, [hooksBin, ...args], {
    input,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    env: { ...cleanEnv, ...env },
  })
}

function readCalls(logFile) {
  try {
    return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return []
  }
}

test('opt-in session map isolation, env override, boundary profiles, and zero fallthrough on invalid inputs', t => {
  const { root, home } = makeEnv(t)
  const logFile = join(root, 'calls.jsonl')
  const client = makeStubClient(root, logFile, `
    process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'read' }] }) + '\\n')
    process.exit(2)
  `)
  const baseEnv = { WORKER_ELVES_HOME: home }

  // Bind session A -> river and session B -> bay privately (0700 dir, 0600 map).
  const bindA = runCli(['bind', 'sess-A', 'river'], { env: baseEnv })
  assert.equal(bindA.status, 0)
  assert.deepEqual(JSON.parse(bindA.stdout), { bound: true, sessionId: 'sess-A', profile: 'river' })
  const bindB = runCli(['bind', 'sess-B', 'bay'], { env: baseEnv })
  assert.equal(bindB.status, 0)
  assert.equal(statSync(home).mode & 0o077, 0)
  assert.equal(statSync(join(home, 'hook-sessions.json')).mode & 0o077, 0)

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

  // Non-private (0644) or symlinked hook-sessions.json refuses to load and spawns nothing.
  const mapPath = join(home, 'hook-sessions.json')
  chmodSync(mapPath, 0o644)
  const nonPriv = runCli(['hook', 'Stop', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-A' }),
    env: baseEnv,
  })
  assert.equal(nonPriv.status, 0)
  assert.equal(nonPriv.stdout, '')
  assert.equal(readCalls(logFile).length, beforeInvalid)

  const linkHome = join(root, 'link-home')
  runCli(['bind', 'sess-L', 'river'], { env: { WORKER_ELVES_HOME: linkHome } })
  const realTarget = join(root, 'outside.json')
  writeFileSync(realTarget, JSON.stringify({ 'sess-L': 'river' }), { mode: 0o600 })
  rmSync(join(linkHome, 'hook-sessions.json'))
  symlinkSync(realTarget, join(linkHome, 'hook-sessions.json'))
  const symRes = runCli(['hook', 'Stop', '--client', client], {
    input: JSON.stringify({ session_id: 'sess-L' }),
    env: { WORKER_ELVES_HOME: linkHome },
  })
  assert.equal(symRes.status, 0)
  assert.equal(symRes.stdout, '')
  assert.equal(readCalls(logFile).length, beforeInvalid)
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

  // Oversized stdout or stderr (> 8 KiB) fails open silently.
  const cBigErr = makeStubClient(root, join(root, 'cBigErr.log'), `
    process.stderr.write('x'.repeat(16384))
    process.exit(2)
  `)
  assert.equal(runCli(['hook', 'Stop', '--client', cBigErr], { input: '{}', env: baseEnv }).stdout, '')

  const cBigOut = makeStubClient(root, join(root, 'cBigOut.log'), `
    process.stdout.write('y'.repeat(16384))
    process.stderr.write(JSON.stringify({ clear: false, issues: [{ action: 'read' }] }))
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

test('all 10 guard actions, ID boundary lengths 1 and 128, and canary leakage prevention', () => {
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

test('bind/unbind, print-config, and offline check subcommands', t => {
  const { root, home } = makeEnv(t)
  const client = makeStubClient(root, join(root, 'noop.log'), 'process.exit(0)')
  const env = { WORKER_ELVES_HOME: home }

  // bind + unbind
  assert.deepEqual(JSON.parse(runCli(['bind', 'sess-1', 'river'], { env }).stdout), { bound: true, sessionId: 'sess-1', profile: 'river' })
  assert.deepEqual(JSON.parse(runCli(['unbind', 'sess-1'], { env }).stdout), { unbound: true, sessionId: 'sess-1' })
  assert.deepEqual(JSON.parse(runCli(['unbind', 'sess-1'], { env }).stdout), { unbound: false, sessionId: 'sess-1' })

  // print-config for both harnesses
  for (const harness of ['claude', 'codex']) {
    const cfg = buildConfig({ harness, clientPath: client, hooksPath: hooksBin })
    assert.deepEqual(Object.keys(cfg.hooks), ['SessionStart', 'PreCompact', 'Stop'])
    for (const ev of ['SessionStart', 'PreCompact', 'Stop']) {
      assert.equal(cfg.hooks[ev][0].hooks[0].type, 'command')
      assert.equal(cfg.hooks[ev][0].hooks[0].timeout, 5)
      assert.ok(cfg.hooks[ev][0].hooks[0].command.includes(`hook ${ev} --harness ${harness}`))
    }
    const cliCfg = runCli(['print-config', '--harness', harness, '--client', client])
    assert.equal(cliCfg.status, 0)
    assert.equal(JSON.parse(cliCfg.stdout).hooks.Stop[0].hooks[0].timeout, 5)
  }

  // check passes offline on healthy setup; fails open without --strict and exits 1 with --strict on 0644 map.
  const okCheck = runCheck({ clientPath: client, env, home })
  assert.equal(okCheck.ok, true)
  const cliOk = runCli(['check', '--strict', '--json', '--client', client], { env })
  assert.equal(cliOk.status, 0)
  assert.equal(JSON.parse(cliOk.stdout).ok, true)

  chmodSync(join(home, 'hook-sessions.json'), 0o644)
  const failOpen = runCli(['check', '--client', client], { env })
  assert.equal(failOpen.status, 0)
  assert.match(failOpen.stdout, /fail session-map/)
  const failStrict = runCli(['check', '--strict', '--client', client], { env })
  assert.equal(failStrict.status, 1)
})
