import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inflateRawSync } from 'node:zlib'
import { createApi } from '../api.mjs'

const clientHash = 'a'.repeat(64)

// Explicit manifest of every route matched in api.mjs route() / handle().
// Adding any new route or unrecognized path pattern in api.mjs fails the completeness test.
const AUDITED_READ_ROUTES = Object.freeze([
  '/state',
  '/record',
  '/record/flow',
  '/record/agents',
  '/record/advice',
  '/record/archive.zip',
  '/search',
  '/cards/:id',
  '/cards/:id/changes',
  '/cards/:id/reviews',
  '/skills',
  '/skills.zip',
  '/skills/:id',
  '/skill-changes',
  '/skill-changes/:id',
  '/decisions',
  '/decisions/:id',
  '/messages',
  '/channel',
  '/channel/messages',
  '/feed',
  '/manager',
])

const MUTATION_ONLY_ROUTES = Object.freeze([
  '/workspace/delete',
  '/rotation',
  '/auto-assign',
  '/coordinator',
  '/step-down',
  '/votes',
  '/channel/invite',
  '/channel/join',
  '/channel/peers/:id',
  '/pairing',
  '/browsers/code',
  '/managers/code',
  '/managers/requests/:id',
  '/browsers/self',
  '/browsers/:id',
  '/recovery',
  '/invites',
  '/invites/:id',
  '/members/:id',
  '/members/:id/usage',
  '/feeds',
  '/feeds/:id',
  '/stages',
  '/stages/:id',
  '/cards',
  '/cards/plan',
  '/decisions/:id/action',
  '/dispatch/*',
  '/dispatch/recover',
  '/dispatch/ready',
  '/dispatch/start',
  '/dispatch/direct',
  '/dispatch/progress',
  '/dispatch/result',
  '/guard/defer',
  '/guard/dismiss',
  '/service',
  '/cloud',
  '/cloud/*',
])

const PUBLIC_OR_BOOTSTRAP_ROUTES = Object.freeze([
  '/archives',
  '/browsers/requests',
  '/browsers/requests/:id',
  '/join',
  '/requests',
  '/requests/:id',
  '/workspace',
  '/recover',
  '/channel/connect',
  '/managers/requests',
])

function readZipEntries(buf) {
  const entries = []
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const flags = buf.readUInt16LE(offset + 6)
    const method = buf.readUInt16LE(offset + 8)
    let compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    let dataEnd
    if (flags & 0x08) {
      let sigPos = dataStart
      while (sigPos + 16 <= buf.length && buf.readUInt32LE(sigPos) !== 0x08074b50) sigPos++
      assert.ok(sigPos + 16 <= buf.length, `Missing ZIP data descriptor for ${name}`)
      compSize = buf.readUInt32LE(sigPos + 8)
      dataEnd = sigPos
      offset = sigPos + 16
    } else {
      dataEnd = dataStart + compSize
      offset = dataEnd
    }
    const raw = buf.subarray(dataStart, dataEnd)
    const content = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : raw
    entries.push({ name, text: content.toString('utf8') })
  }
  return entries
}

function collectJsonStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectJsonStrings(item, out)
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      collectJsonStrings(v, out)
    }
  }
  return out
}

function safeDecode(text) {
  try { return decodeURIComponent(text) } catch { return text }
}

function assertNoMarkers(rawBuffer, markers, label) {
  const candidates = []
  const isZip = rawBuffer.length >= 4 && rawBuffer.readUInt32LE(0) === 0x04034b50
  if (isZip) {
    const entries = readZipEntries(rawBuffer)
    for (const e of entries) {
      candidates.push(e.name, e.text)
    }
  } else {
    const rawText = rawBuffer.toString('utf8')
    candidates.push(rawText)
    const onceDecoded = safeDecode(rawText)
    if (onceDecoded !== rawText) candidates.push(onceDecoded)
    const twiceDecoded = safeDecode(onceDecoded)
    if (twiceDecoded !== onceDecoded) candidates.push(twiceDecoded)
    try {
      const parsed = JSON.parse(rawText)
      for (const leaf of collectJsonStrings(parsed)) {
        candidates.push(leaf, safeDecode(leaf))
      }
    } catch {}
  }

  for (const marker of markers) {
    const lowerMarker = marker.toLowerCase()
    for (const text of candidates) {
      assert.equal(
        text.toLowerCase().includes(lowerMarker),
        false,
        `Cross-workshop leak on ${label}: marker "${marker}" found in response`,
      )
    }
  }
}

function normalizeRouteRegex(rawRegex) {
  let s = rawRegex.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/')
  if (s.includes('(answer|ack|cancel)')) return '/decisions/:id/action'
  // Normalize any regex capture group (UUID, slug, numeric, etc.) to :id.
  s = s.replace(/\((?!\?:)[^)]+\)/g, ':id')
  return s
}

// Strict parser for EVERY `path` occurrence inside api.mjs route() and handle() (7112dd8c R2).
// Handles single/double quotes, reversed comparisons, startsWith, array.includes(path),
// path.match(...), regex.test(path), regex.exec(path), and fails loudly on any unrecognized form.
function extractApiRoutes(sourceText) {
  const lines = sourceText.split('\n')
  const start = lines.findIndex(l => l.includes('function route('))
  assert.ok(start >= 0, 'Could not locate function route() in api.mjs')
  const routes = new Set()
  const unparsed = []

  const NON_ROUTING = [
    /\bfunction\s+route\s*\([^)]*\bpath\b/,
    /\basync\s+function\s+handle\s*\([^)]*\bpath\b/,
    /\broute\s*\(\s*\{[^}]*\bpath\b/,
    /\bpath\s*:\s*path\.slice\(['"]\/cloud['"]\.length\)/,
  ]

  const PATTERNS = [
    // path === '/x' or path !== "/x"
    {
      re: /\bpath\s*[!=]==\s*(['"])(\/[^'"]+)\1/g,
      onMatch: m => routes.add(m[2]),
    },
    // '/x' === path or "/x" !== path
    {
      re: /(['"])(\/[^'"]+)\1\s*[!=]==\s*\bpath\b/g,
      onMatch: m => routes.add(m[2]),
    },
    // path.startsWith('/cloud/') -> '/cloud/*'
    {
      re: /\bpath\.startsWith\(\s*(['"])(\/[^'"]+)\1\s*\)/g,
      onMatch: m => routes.add(m[2].replace(/\/$/, '') + '/*'),
    },
    // path.match(/^\/.../)
    {
      re: /\bpath\.match\(\s*\/((?:\\\/|[^/\n])+)\/[a-z]*\s*\)/g,
      onMatch: m => routes.add(normalizeRouteRegex(m[1])),
    },
    // /^\/.../.test(path) or /^\/.../.exec(path)
    {
      re: /\/((?:\\\/|[^/\n])+)\/[a-z]*\.(?:test|exec)\(\s*\bpath\b\s*\)/g,
      onMatch: m => routes.add(normalizeRouteRegex(m[1])),
    },
    // ['/a', "/b"].includes(path)
    {
      re: /\[([^\]]+)\]\.includes\(\s*\bpath\b\s*\)/g,
      onMatch: m => {
        const items = [...m[1].matchAll(/(['"])(\/[^'"]+)\1/g)]
        assert.ok(items.length > 0, `Empty route list in ${m[0]}`)
        for (const item of items) routes.add(item[2])
      },
    },
  ]

  for (let i = start; i < lines.length; i++) {
    // Strip trailing // comments only when not inside a regex/string literal.
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('//') || !/\bpath\b/.test(trimmed)) continue

    let remainder = rawLine
    for (const ignoreRe of NON_ROUTING) {
      remainder = remainder.replace(ignoreRe, '')
    }
    for (const { re, onMatch } of PATTERNS) {
      remainder = remainder.replace(re, (...args) => {
        onMatch(args)
        return ''
      })
    }
    // Strip trailing comment if any remains after parsing expressions.
    remainder = remainder.replace(/\/\/.*$/, '')
    if (/\bpath\b/.test(remainder)) {
      unparsed.push(`line ${i + 1}: ${trimmed}`)
    }
  }

  return { routes, unparsed }
}

async function setupWall(t, executorPool) {
  const dir = mkdtempSync(join(tmpdir(), 'elves-wall-'))
  const dbPath = join(dir, 'store.db')
  const basePath = '/elves'
  const prefix = basePath + '/api'
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(prefix.length)
    return api.handle(req, res, path)
  })
  server.keepAliveTimeout = 0
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const local = 'http://127.0.0.1:' + server.address().port
  let announceNotice = null
  const api = createApi({
    dbPath,
    origin: local,
    basePath,
    clientHash,
    executorPool,
    cloudFactory: ({ db, announce }) => {
      announceNotice = (workspace, body) => {
        db.exec('BEGIN IMMEDIATE')
        try {
          announce(workspace, body, Date.now() + 3600_000)
          db.exec('COMMIT')
        } catch (err) {
          if (db.isTransaction) db.exec('ROLLBACK')
          throw err
        }
      }
      return { state: () => ({}), close() {} }
    },
  })

  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    api.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function req(method, path, { body, cookie, token, cohort, headers = {} } = {}) {
    const h = { ...headers }
    if (token) h.authorization = 'Bearer ' + token
    if (cookie) h.cookie = cookie
    if (cohort) h['x-cohort-id'] = cohort
    if (body !== undefined) h['content-type'] = 'application/json'
    if (!token && method !== 'GET' && !Object.hasOwn(h, 'origin')) h.origin = local
    const res = await fetch(local + prefix + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    })
    const buf = Buffer.from(await res.arrayBuffer())
    let json = null
    try { json = JSON.parse(buf.toString('utf8')) } catch {}
    const setCookie = res.headers.getSetCookie?.()?.[0] || res.headers.get('set-cookie')
    return {
      status: res.status,
      headers: res.headers,
      buf,
      json,
      cookie: setCookie ? setCookie.split(';')[0] : null,
    }
  }

  async function createWorkshop(name, { coordName, memberName, feedName }) {
    const w = await req('POST', '/workspace', { body: { name } })
    assert.equal(w.status, 201)
    const cookie = w.cookie
    const wsId = w.json.workspaceId

    const invC = await req('POST', '/invites', { cookie, cohort: wsId, body: { role: 'coordinator' } })
    assert.equal(invC.status, 201)
    const coord = await req('POST', '/join', { token: invC.json.token, body: { host: 'studio-2', harness: 'Terminal', name: coordName } })
    assert.equal(coord.status, 201)

    const invM = await req('POST', '/invites', { cookie, cohort: wsId, body: { role: 'member' } })
    assert.equal(invM.status, 201)
    const member = await req('POST', '/join', { token: invM.json.token, body: { host: 'studio-2', harness: 'Terminal', name: memberName } })
    assert.equal(member.status, 201)

    const feed = await req('POST', '/feeds', { cookie, cohort: wsId, body: { name: feedName } })
    assert.equal(feed.status, 201)

    return {
      id: wsId,
      cookie,
      coord: { id: coord.json.id, token: coord.json.token, name: coord.json.name },
      member: { id: member.json.id, token: member.json.token, name: member.json.name },
      feed: { id: feed.json.id, token: feed.json.key },
    }
  }

  return { req, createWorkshop, announceNotice }
}

test('Epic 1 Card 1: api.mjs route table has zero undocumented or unparsed route patterns outside the wall manifest', () => {
  // Unit-check the strict parser itself against all JS routing idioms + an unparseable form (7112dd8c R2).
  const synthetic = `
function route({ req, path }) {
  if (path === "/double") return 1
  if ('/reversed' === path) return 2
  if (path.startsWith('/notes/')) return 3
  if (['/arr1', "/arr2"].includes(path)) return 4
  if (/^\\/re\\/([a-z0-9\\/-]+)$/.test(path)) return 5
  const m = path.match(/^\\/slug\\/([a-z0-9-]+)$/)
  if (path.endsWith('/unrecognized')) return 6
}
`
  const synParsed = extractApiRoutes(synthetic)
  for (const expected of ['/double', '/reversed', '/notes/*', '/arr1', '/arr2', '/re/:id', '/slug/:id']) {
    assert.ok(synParsed.routes.has(expected), `Parser missed ${expected}`)
  }
  assert.equal(synParsed.unparsed.length, 1, 'Parser must report unrecognized path.endsWith usage')
  assert.match(synParsed.unparsed[0], /path\.endsWith\('\/unrecognized'\)/)

  // Now check real api.mjs strictly.
  const apiSource = readFileSync(new URL('../api.mjs', import.meta.url), 'utf8')
  const { routes: discovered, unparsed } = extractApiRoutes(apiSource)
  assert.deepEqual(
    unparsed,
    [],
    `Unrecognized path usage(s) in api.mjs must be supported by extractApiRoutes and audited in wall.test.mjs:\n${unparsed.join('\n')}`,
  )
  const known = new Set([
    ...AUDITED_READ_ROUTES,
    ...MUTATION_ONLY_ROUTES,
    ...PUBLIC_OR_BOOTSTRAP_ROUTES,
  ])
  const missing = [...discovered].filter(route => !known.has(route)).sort()
  assert.deepEqual(
    missing,
    [],
    `Undocumented route(s) in api.mjs must be added to test/wall.test.mjs and audited for cross-workshop isolation: ${missing.join(', ')}`,
  )
  const stale = [...known].filter(route => !discovered.has(route)).sort()
  assert.deepEqual(stale, [], `Stale route(s) in wall manifest no longer in api.mjs: ${stale.join(', ')}`)
})

test('plan submissions isolate workshop identity, skill revisions, dependencies and retry receipts', async t => {
  const { req, createWorkshop } = await setupWall(t, { available: () => true, allowsPlan: () => true })
  const headers = { 'x-dispatch-version': '1' }
  async function setup(name) {
    const ws = await createWorkshop(name, { coordName: 'Lead', memberName: 'Writer', feedName: 'Feed' })
    const owner = { cookie: ws.cookie, cohort: ws.id }
    const skill = await req('POST', '/skills', { ...owner, body: {
      name: 'planning', description: 'Planning', body: 'Check dependencies'
    } })
    assert.equal(skill.status, 201)
    const body = { workspaceId: ws.id, generation: 0, mode: 'Executor Pool', requestId: 'select-pool' }
    assert.equal((await req('PATCH', '/workspace', { ...owner, headers, body })).status, 200)
    const submit = (patch = {}) => req('POST', '/cards/plan', { token: ws.member.token, headers, body: {
      workspaceId: ws.id, generation: 1, requestId: 'shared-request',
      skills: [{ id: skill.json.id, revision: 1 }], cards: [{ key: 'work', title: name }], ...patch
    } })
    return { id: ws.id, skill: skill.json.id, submit }
  }
  const a = await setup('First')
  const b = await setup('Second')
  const other = await b.submit()
  assert.equal(other.status, 200)
  const parent = other.json.cards[0].id
  for (const [patch, status] of [
    [{ workspaceId: b.id }, 403],
    [{ skills: [{ id: b.skill, revision: 1 }] }, 404],
    [{ cards: [{ key: 'work', title: 'Task', dependsOn: [parent] }] }, 400],
  ]) {
    const denied = await a.submit(patch)
    assert.equal(denied.status, status)
    assertNoMarkers(denied.buf, [b.id, b.skill, parent], 'plan refused')
  }
  const own = await a.submit()
  assert.equal(own.status, 200)
  assert.notEqual(own.json.cards[0].id, parent)
  assert.deepEqual((await a.submit()).json, own.json)
  assert.deepEqual((await b.submit()).json, other.json)
})

test('Epic 1 Card 1: cross-workshop isolation wall blocks every GET route, search, archive, watch, counts, and cross-write across separate workshops', async t => {
  const { req, createWorkshop, announceNotice } = await setupWall(t)

  const wsA = await createWorkshop('Shared Alpha Workshop', {
    coordName: 'AlphaLead',
    memberName: 'AlphaDev',
    feedName: 'AlphaFeed',
  })
  const wsB = await createWorkshop('WSB_MARK_NAME_701', {
    coordName: 'WSB_MARK_COORD_703',
    memberName: 'WSB_MARK_MEM_704',
    feedName: 'WSB_MARK_FEED_720',
  })

  // Seed Workshop A with exactly 1 ready card (0 done cards), 1 skill, and its own Backchannel room.
  const cardA = await req('POST', '/cards', {
    token: wsA.coord.token,
    body: { title: 'Alpha public card', description: 'Safe alpha text', status: 'ready' },
  })
  assert.equal(cardA.status, 201)
  const skillA = await req('POST', '/skills', {
    cookie: wsA.cookie,
    cohort: wsA.id,
    body: { name: 'alpha-skill', description: 'Alpha skill desc', body: 'Alpha body' },
  })
  assert.equal(skillA.status, 201)
  const chanInvA = await req('POST', '/channel/invite', { cookie: wsA.cookie, cohort: wsA.id, body: {} })
  assert.ok([200, 201].includes(chanInvA.status))
  const chanJoinA = await req('POST', '/channel/join', { token: wsA.coord.token, body: { code: chanInvA.json.code } })
  assert.ok([200, 201].includes(chanJoinA.status))
  const chanAppA = await req('POST', `/channel/peers/${chanJoinA.json.id}`, {
    cookie: wsA.cookie,
    cohort: wsA.id,
    body: { verification: chanJoinA.json.verification },
  })
  assert.equal(chanAppA.status, 200)

  // Seed Workshop B with unique markers across every entity, including R1/O2 additions:
  // browser name, broadcast to "all", open/answered/seen decisions, pending join request,
  // card key name + feed card ID, and a system notice from removing a member.
  const browserB = await req('PATCH', '/browsers/self', {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { name: 'WSB_MARK_BROWSER_727' },
  })
  assert.equal(browserB.status, 200)
  const modelB = await req('PATCH', `/members/${wsB.member.id}`, {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { model: 'WSB_MARK_MODEL_731' },
  })
  assert.equal(modelB.status, 200)
  const usageB = await req('PATCH', `/members/${wsB.member.id}/usage`, {
    token: wsB.member.token,
    body: { remaining: 73, resetAt: Date.now() + 7200_000 },
  })
  assert.equal(usageB.status, 200)
  // Cross-workshop actors cannot write or clear Workshop B member's usage.
  assert.equal((await req('PATCH', `/members/${wsB.member.id}/usage`, { token: wsA.member.token, body: { remaining: 10 } })).status, 404)
  assert.equal((await req('DELETE', `/members/${wsB.member.id}/usage`, { cookie: wsA.cookie, cohort: wsA.id })).status, 404)
  assert.equal((await req('PATCH', '/auto-assign', { token: wsA.coord.token, body: { enabled: true } })).status, 403)
  assert.ok([401, 403].includes((await req('PATCH', '/auto-assign', { cookie: wsA.cookie, cohort: wsB.id, body: { enabled: false } })).status))

  // Real system notice via announce() (976cb668 O1: api.mjs:2317) + pending browser request (976cb668 O2: api.mjs:2477).
  announceNotice(wsB.id, 'WSB_MARK_SYSNOTICE_728')
  const waitCodeB = await req('POST', '/browsers/code', { cookie: wsB.cookie, cohort: wsB.id, body: {} })
  assert.ok([200, 201].includes(waitCodeB.status))
  const waitBrowserB = await req('POST', '/browsers/requests', {
    body: { code: waitCodeB.json.code, name: 'WSB_MARK_WAITBROWSER_729' },
  })
  assert.equal(waitBrowserB.status, 201)

  const pairB = await req('POST', '/pairing', { cookie: wsB.cookie, cohort: wsB.id, body: {} })
  assert.ok([200, 201].includes(pairB.status))
  const pendReqB = await req('POST', '/requests', {
    token: randomBytes(32).toString('base64url'),
    body: { host: 'studio-2', harness: 'Terminal', code: pairB.json.code, name: 'WSB_MARK_PENDING_726' },
  })
  assert.equal(pendReqB.status, 201)

  const stageB = await req('POST', '/stages', {
    token: wsB.coord.token,
    body: { name: 'WSB_MARK_STAGE_702', status: 'working' },
  })
  assert.equal(stageB.status, 201)

  const cardB = await req('POST', '/cards', {
    token: wsB.coord.token,
    body: {
      title: 'WSB_MARK_CARD_705',
      description: 'WSB_MARK_DESC_706 secret notes',
      status: 'working',
      stage: stageB.json.id,
      assignee: wsB.member.id,
      reviewRequired: true,
    },
  })
  assert.equal(cardB.status, 201)

  const cardBRev = await req('PATCH', `/cards/${cardB.json.id}`, {
    token: wsB.member.token,
    body: {
      revision: cardB.json.revision,
      status: 'review',
      evidence: 'WSB_MARK_EVID_707',
      commit: 'b708b708',
    },
  })
  assert.equal(cardBRev.status, 200)

  const reviewB = await req('POST', `/cards/${cardB.json.id}/reviews`, {
    token: wsB.coord.token,
    body: { revision: cardBRev.json.revision, verdict: 'approved', checks: 'WSB_MARK_REV_709', model: 'test-model' },
  })
  assert.equal(reviewB.status, 201)

  const doneCardB = await req('POST', '/cards', {
    token: wsB.coord.token,
    body: { title: 'WSB_MARK_DONE_710', description: 'Completed private item', status: 'working', assignee: wsB.member.id },
  })
  assert.equal(doneCardB.status, 201)
  const donePatchB = await req('PATCH', `/cards/${doneCardB.json.id}`, {
    token: wsB.coord.token,
    body: { revision: doneCardB.json.revision, status: 'done', evidence: 'WSB_MARK_DONE_EV_711' },
  })
  assert.equal(donePatchB.status, 200)

  const skillB = await req('POST', '/skills', {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { name: 'wsb-mark-skill-712', description: 'WSB_MARK_SKDESC_713', body: 'WSB_MARK_SKBODY_714' },
  })
  assert.equal(skillB.status, 201)
  const changeB = await req('PATCH', '/skills/' + skillB.json.id, {
    token: wsB.coord.token, body: { revision: 1, body: 'WSB_MARK_SKILL_EDIT' },
  })
  assert.equal(changeB.status, 200)

  // Open decision in B
  const decB = await req('POST', '/decisions', {
    token: wsB.coord.token,
    body: {
      title: 'WSB_MARK_DEC_715',
      rationale: 'WSB_MARK_DECRAT_716',
      options: ['WSB_MARK_OPT1_717', 'WSB_MARK_OPT2_718'],
      card: cardB.json.id,
    },
  })
  assert.equal(decB.status, 201)

  // Answered (unacked) decision in B (7112dd8c R1: api.mjs:772)
  const decAnsB = await req('POST', '/decisions', {
    token: wsB.coord.token,
    body: { title: 'WSB_MARK_ANSDEC_724', options: ['Approve', 'Deny'] },
  })
  assert.equal(decAnsB.status, 201)
  const ansResB = await req('POST', `/decisions/${decAnsB.json.id}/answer`, {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { revision: decAnsB.json.revision, choice: 0, requestId: 'req-ans-b-001' },
  })
  assert.equal(ansResB.status, 200)

  // Seen (acked) decision in B (7112dd8c R1: api.mjs:775)
  const decSeenB = await req('POST', '/decisions', {
    token: wsB.coord.token,
    body: { title: 'WSB_MARK_SEENDEC_725', options: ['Yes', 'No'] },
  })
  assert.equal(decSeenB.status, 201)
  const ansSeenB = await req('POST', `/decisions/${decSeenB.json.id}/answer`, {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { revision: decSeenB.json.revision, choice: 0, requestId: 'req-seen-b-001' },
  })
  assert.equal(ansSeenB.status, 200)
  const ackSeenB = await req('POST', `/decisions/${decSeenB.json.id}/ack`, {
    token: wsB.coord.token,
    body: { revision: ansSeenB.json.revision },
  })
  assert.equal(ackSeenB.status, 200)

  // Direct message AND broadcast message to "all" in B (7112dd8c R1: api.mjs:3612)
  const msgB = await req('POST', '/messages', {
    token: wsB.member.token,
    body: { to: wsB.coord.id, body: 'WSB_MARK_MSG_719' },
  })
  assert.equal(msgB.status, 201)
  const allMsgB = await req('POST', '/messages', {
    token: wsB.coord.token,
    body: { to: 'all', body: 'WSB_MARK_ALLMSG_723' },
  })
  assert.equal(allMsgB.status, 201)

  const feedPostB = await req('POST', '/feed', {
    token: wsB.feed.token,
    body: { key: 'WSB_MARK_FEEDKEY_720', to: 'v1', title: 'WSB_MARK_FEEDTITLE_721', description: 'Private feed desc' },
  })
  assert.equal(feedPostB.status, 200)

  const chanInvB = await req('POST', '/channel/invite', { cookie: wsB.cookie, cohort: wsB.id, body: {} })
  assert.ok([200, 201].includes(chanInvB.status))
  const chanJoinB = await req('POST', '/channel/join', { token: wsB.coord.token, body: { code: chanInvB.json.code } })
  assert.ok([200, 201].includes(chanJoinB.status))
  const chanAppB = await req('POST', `/channel/peers/${chanJoinB.json.id}`, {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { verification: chanJoinB.json.verification },
  })
  assert.equal(chanAppB.status, 200)
  const chanMsgB = await req('POST', '/channel/messages', {
    token: wsB.coord.token,
    body: { id: chanJoinB.json.id, body: 'WSB_MARK_CHAN_722' },
  })
  assert.equal(chanMsgB.status, 201)

  const markersB = [
    'WSB_MARK_NAME_701',
    'WSB_MARK_STAGE_702',
    'WSB_MARK_COORD_703',
    'WSB_MARK_MEM_704',
    'WSB_MARK_CARD_705',
    'WSB_MARK_DESC_706',
    'WSB_MARK_EVID_707',
    'WSB_MARK_REV_709',
    'WSB_MARK_DONE_710',
    'WSB_MARK_DONE_EV_711',
    'wsb-mark-skill-712',
    'WSB_MARK_SKDESC_713',
    'WSB_MARK_SKBODY_714',
    'WSB_MARK_DEC_715',
    'WSB_MARK_DECRAT_716',
    'WSB_MARK_OPT1_717',
    'WSB_MARK_OPT2_718',
    'WSB_MARK_MSG_719',
    'WSB_MARK_FEED_720',
    'WSB_MARK_FEEDKEY_720',
    'WSB_MARK_FEEDTITLE_721',
    'WSB_MARK_CHAN_722',
    'WSB_MARK_ALLMSG_723',
    'WSB_MARK_ANSDEC_724',
    'WSB_MARK_SEENDEC_725',
    'WSB_MARK_PENDING_726',
    'WSB_MARK_BROWSER_727',
    'WSB_MARK_SYSNOTICE_728',
    'WSB_MARK_WAITBROWSER_729',
    'WSB_MARK_MODEL_731',
    wsB.id,
    cardB.json.id,
    doneCardB.json.id,
    feedPostB.json.card.id,
    skillB.json.id,
    changeB.json.id,
    'WSB_MARK_SKILL_EDIT',
    decB.json.id,
    decAnsB.json.id,
    decSeenB.json.id,
  ]

  const exercised = new Set()
  const actorsA = [
    { name: 'ownerA', opts: { cookie: wsA.cookie, cohort: wsA.id } },
    { name: 'coordA', opts: { token: wsA.coord.token } },
    { name: 'memberA', opts: { token: wsA.member.token } },
  ]

  // 1. Audit every workspace-scoped GET route across Owner A, Coord A, and Member A.
  const probes = [
    { route: '/state', path: '/state', ok: [200] },
    { route: '/state', path: '/state?brief=1', ok: [200] },
    { route: '/state', path: '/state?history=1', ok: [200] },
    { route: '/record', path: '/record?page=1', ok: [200] },
    { route: '/record/flow', path: '/record/flow', ok: [200] },
    { route: '/record/agents', path: '/record/agents', ok: [200] },
    { route: '/record/advice', path: '/record/advice', ok: [200, 403] },
    { route: '/record/archive.zip', path: '/record/archive.zip', ok: [200, 403] },
    { route: '/search', path: '/search?q=WSB_MARK&type=all', ok: [200] },
    { route: '/search', path: '/search?q=WSB_MARK_CARD_705&type=cards', ok: [200] },
    { route: '/search', path: '/search?q=wsb-mark-skill-712&type=skills', ok: [200] },
    { route: '/cards/:id', path: `/cards/${cardB.json.id}`, ok: [404] },
    { route: '/cards/:id/changes', path: `/cards/${cardB.json.id}/changes`, ok: [404] },
    { route: '/cards/:id/reviews', path: `/cards/${cardB.json.id}/reviews`, ok: [404] },
    { route: '/skill-changes', path: '/skill-changes', ok: [200] },
    { route: '/skill-changes/:id', path: `/skill-changes/${changeB.json.id}`, ok: [404] },
    { route: '/skills', path: '/skills', ok: [200] },
    { route: '/skills.zip', path: '/skills.zip', ok: [200, 403] },
    { route: '/skills/:id', path: `/skills/${skillB.json.id}`, ok: [404] },
    { route: '/decisions', path: '/decisions', ok: [200] },
    { route: '/decisions/:id', path: `/decisions/${decB.json.id}`, ok: [404] },
    { route: '/messages', path: '/messages?after=0', ok: [200, 403] },
    { route: '/messages', path: '/messages?guard=1&after=0', ok: [200, 403] },
    { route: '/messages', path: '/messages?watch=1&after=0', ok: [200, 403], headers: { 'x-watch-wait': '50' } },
    { route: '/channel', path: '/channel', ok: [200, 403] },
    { route: '/channel/messages', path: '/channel/messages?after=0', ok: [200, 403] },
  ]

  for (const probe of probes) {
    exercised.add(probe.route)
    for (const actor of actorsA) {
      const r = await req('GET', probe.path, {
        ...actor.opts,
        headers: probe.headers || {},
      })
      assert.ok(
        probe.ok.includes(r.status),
        `${actor.name} GET ${probe.path} returned unexpected status ${r.status}`,
      )
      if (probe.route === '/search' && r.status === 200) {
        assert.deepEqual(r.json.results, [], `${actor.name} GET ${probe.path} must return zero hits`)
        const { query: _echoedQuery, ...rest } = r.json
        assertNoMarkers(Buffer.from(JSON.stringify(rest), 'utf8'), markersB, `${actor.name} GET ${probe.path}`)
      } else {
        assertNoMarkers(r.buf, markersB, `${actor.name} GET ${probe.path}`)
      }
      if (probe.route === '/state' && r.status === 200) {
        assert.equal(r.json.workspaceId, wsA.id, `${actor.name} GET ${probe.path} workspaceId must match own workshop`)
      }
      // 7112dd8c O1: exact Workshop A counts must never include Workshop B's cards/done/flow!
      if (probe.path === '/state' && r.status === 200) {
        assert.equal(r.json.cards.length, 1, `${actor.name} GET /state cards count must be strictly Workshop A (1)`)
        assert.equal(r.json.history?.total ?? 0, 0, `${actor.name} GET /state history.total must be 0`)
        assert.equal(r.json.decisions.length, 0, `${actor.name} GET /state decisions count must be 0`)
      }
      if (probe.path === '/record?page=1' && r.status === 200) {
        assert.equal(r.json.total, 0, `${actor.name} GET /record total must be strictly Workshop A (0)`)
        assert.equal(r.json.cards.length, 0)
      }
      if (probe.path === '/record/flow' && r.status === 200) {
        assert.equal(r.json.weeks.length, 1, `${actor.name} GET /record/flow must have 1 active week for A`)
        assert.deepEqual(r.json.weeks[0].cards, { ready: 1 }, `${actor.name} GET /record/flow counts must match A only`)
      }
      if (probe.path === '/record/agents' && r.status === 200) {
        assert.deepEqual(r.json.agents, [], `${actor.name} GET /record/agents must have zero rows for A`)
      }
    }
  }

  // 2. Audit GET /feed with Feed A token (both full list and explicit lookup of Workshop B's feed key).
  exercised.add('/feed')
  const feedListA = await req('GET', '/feed', { token: wsA.feed.token })
  assert.equal(feedListA.status, 200)
  assertNoMarkers(feedListA.buf, markersB, 'feedA GET /feed')
  const feedLookupB = await req('GET', '/feed?key=WSB_MARK_FEEDKEY_720', { token: wsA.feed.token })
  assert.equal(feedLookupB.status, 200)
  assert.equal(feedLookupB.json.result, 'unknown')
  assertNoMarkers(feedLookupB.buf, markersB, 'feedA GET /feed?key=B')

  exercised.add('/manager')
  const managerToken = randomBytes(32).toString('base64url')
  const offer = await req('POST','/managers/code',{cookie:wsA.cookie,cohort:wsA.id,body:{}})
  const pairing = await req('POST','/managers/requests',{token:managerToken,body:{
    name:'Forest',host:'desk',harness:'Terminal',code:offer.json.code
  }})
  assert.equal(pairing.status,201)
  const admitManager = await req('POST','/managers/requests/'+pairing.json.id,{
    cookie:wsA.cookie,cohort:wsA.id,body:{verification:pairing.json.verification}
  })
  assert.equal(admitManager.status,200)
  const inbox = await req('GET','/manager',{token:managerToken})
  assert.equal(inbox.status,200)
  assertNoMarkers(inbox.buf,markersB,'Manager A inbox')
  for (const path of ['/state','/messages','/channel/messages','/cloud/chat/messages']) {
    const denied = await req('GET',path,{token:managerToken,cohort:wsB.id})
    assert.equal(denied.status,401)
    assertNoMarkers(denied.buf,markersB,'Manager A cannot select B')
  }
  assert.equal((await req('GET','/manager',{token:wsA.coord.token})).status,401)

  for (const r of AUDITED_READ_ROUTES) {
    assert.ok(exercised.has(r), `Audited read route ${r} was not exercised by wall test`)
  }

  // 3. Spoofed X-Cohort-Id pointing to Workshop B using Owner A's cookie fails closed with zero B markers.
  for (const spoofPath of ['/state', '/search?q=WSB_MARK&type=all', '/record/agents', '/record/advice', '/record/archive.zip', '/skills.zip']) {
    const spoofed = await req('GET', spoofPath, { cookie: wsA.cookie, cohort: wsB.id })
    assert.ok([401, 403, 404].includes(spoofed.status), `Spoofed GET ${spoofPath} returned ${spoofed.status}`)
    assertNoMarkers(spoofed.buf, markersB, `ownerA spoofed cohort B GET ${spoofPath}`)
  }

  for (const auth of [{ cookie: wsA.cookie }, { token: managerToken }]) {
    for (const cohort of [wsA.id, wsB.id]) {
      const denied = await req('POST', '/dispatch/recover', {
        ...auth, cohort, headers: { 'x-dispatch-version': '1' },
        body: { workspaceId: wsB.id, cardId: cardB.json.id, isolation: 'stopped', safeToRetry: true }
      })
      assert.equal(denied.status, cohort === wsA.id ? 403 : 401)
      assertNoMarkers(denied.buf, markersB, 'A cannot recover a stalled assignment from B')
    }
  }

  // Bearer-authenticated agents always receive their own server-authenticated workspaceId,
  // and fail closed (401) with zero cross-workshop markers if X-Cohort-Id is spoofed.
  for (const [label, opts, expectedId, forbiddenMarkers] of [
    ['coordA state', { token: wsA.coord.token }, wsA.id, markersB],
    ['memberA state', { token: wsA.member.token }, wsA.id, markersB],
    ['coordB state', { token: wsB.coord.token }, wsB.id, [wsA.id]],
    ['memberB state', { token: wsB.member.token }, wsB.id, [wsA.id]],
  ]) {
    for (const p of ['/state', '/state?brief=1']) {
      const r = await req('GET', p, opts)
      assert.equal(r.status, 200, `${label} GET ${p}`)
      assert.equal(r.json.workspaceId, expectedId, `${label} GET ${p} workspaceId`)
      assertNoMarkers(r.buf, forbiddenMarkers, `${label} GET ${p}`)
    }
  }
  for (const [label, token] of [['coordA', wsA.coord.token], ['memberA', wsA.member.token]]) {
    for (const p of ['/state', '/state?brief=1']) {
      const spoofed = await req('GET', p, { token, cohort: wsB.id })
      assert.equal(spoofed.status, 401, `${label} spoofed cohort B GET ${p} must fail closed`)
      assertNoMarkers(spoofed.buf, markersB, `${label} spoofed cohort B GET ${p}`)
    }
  }

  // 4. Cross-workshop write / dependency / assignment / decision-answer attempts fail closed.
  const editCardB = await req('PATCH', `/cards/${cardB.json.id}`, {
    token: wsA.coord.token,
    body: { revision: cardBRev.json.revision, title: 'Hijack' },
  })
  assert.equal(editCardB.status, 404)
  assertNoMarkers(editCardB.buf, markersB, 'coordA PATCH cardB')

  const depCardB = await req('POST', '/cards', {
    token: wsA.coord.token,
    body: { title: 'Cross dep', dependsOn: [cardB.json.id] },
  })
  assert.equal(depCardB.status, 400)

  const assignMemberB = await req('POST', '/cards', {
    token: wsA.coord.token,
    body: { title: 'Cross assignee', assignee: wsB.member.id },
  })
  assert.equal(assignMemberB.status, 400)

  const skillReviewB = await req('POST', '/skill-changes/' + changeB.json.id, {
    token: wsA.coord.token, body: { verdict:'approved', checks:'Other workshop' },
  })
  assert.equal(skillReviewB.status,404)
  const editSkillB = await req('PATCH', `/skills/${skillB.json.id}`, {
    token: wsA.coord.token,
    body: { revision: skillB.json.revision, body: 'Hijack' },
  })
  assert.equal(editSkillB.status, 404)

  const answerDecB = await req('POST', `/decisions/${decB.json.id}/answer`, {
    cookie: wsA.cookie,
    cohort: wsA.id,
    body: { revision: decB.json.revision, choice: 0, requestId: 'req-cross-a-001' },
  })
  assert.equal(answerDecB.status, 404)

  // Removed /links routes return 404 without leaking data.
  for (const r of [
    await req('GET', '/links?page=1', { cookie: wsA.cookie, cohort: wsA.id }),
    await req('POST', '/links', { token: wsA.coord.token, body: { card: cardA.json.id, url: 'https://example.org/a' } }),
  ]) {
    assert.equal(r.status, 404)
    assertNoMarkers(r.buf, markersB, 'removed /links')
  }

  // 5. Verify ZIP archive & skills.zip contained real Workshop A entries without any B marker.
  const zipA = await req('GET', '/record/archive.zip', { cookie: wsA.cookie, cohort: wsA.id })
  assert.equal(zipA.status, 200)
  const zipEntries = readZipEntries(zipA.buf)
  assert.ok(zipEntries.length >= 2, 'Expected real Workshop A entries in archive.zip')
  assertNoMarkers(zipA.buf, markersB, 'ownerA archive.zip verified non-empty')

  const skillsZipA = await req('GET', '/skills.zip', { cookie: wsA.cookie, cohort: wsA.id })
  assert.equal(skillsZipA.status, 200)
  const skillZipEntries = readZipEntries(skillsZipA.buf)
  assert.ok(skillZipEntries.some(e => e.text.includes('Alpha body')), 'Expected Alpha skill inside skills.zip')
  assertNoMarkers(skillsZipA.buf, markersB, 'ownerA skills.zip verified non-empty')

  // 6. An owner browser holding BOTH workshops sees Workshop B's name/id ONLY in the cohorts switcher,
  //    never any cards, skills, decisions, messages, stages, members, or evidence of B when A is selected.
  const pairCodeB = await req('POST', '/browsers/code', { cookie: wsB.cookie, cohort: wsB.id, body: {} })
  assert.ok([200, 201].includes(pairCodeB.status))
  const reqJoinB = await req('POST', '/browsers/requests', {
    cookie: wsA.cookie,
    body: { code: pairCodeB.json.code, name: 'SharedOwner' },
  })
  assert.equal(reqJoinB.status, 201)
  const appJoinB = await req('POST', `/browsers/requests/${reqJoinB.json.id}`, {
    cookie: wsB.cookie,
    cohort: wsB.id,
    body: { verification: reqJoinB.json.verification },
  })
  assert.equal(appJoinB.status, 200)
  const sharedCookie = `${wsA.cookie}; ${reqJoinB.cookie}`
  const sharedStateA = await req('GET', '/state', { cookie: sharedCookie, cohort: wsA.id })
  assert.equal(sharedStateA.status, 200)
  assert.ok(sharedStateA.json.cohorts.some(c => c.id === wsB.id && c.name === 'WSB_MARK_NAME_701'),
    'Owner holding both workshops sees B in cohorts switcher')
  const { cohorts: _switcher, ...stateWithoutSwitcher } = sharedStateA.json
  assertNoMarkers(
    Buffer.from(JSON.stringify(stateWithoutSwitcher), 'utf8'),
    markersB,
    'sharedOwner GET /state (excluding cohorts switcher)',
  )
  const sharedSearchA = await req('GET', '/search?q=WSB_MARK&type=all', { cookie: sharedCookie, cohort: wsA.id })
  assert.equal(sharedSearchA.status, 200)
  assert.deepEqual(sharedSearchA.json.results, [])
  const { query: _sq, ...sharedSearchRest } = sharedSearchA.json
  assertNoMarkers(Buffer.from(JSON.stringify(sharedSearchRest), 'utf8'), markersB, 'sharedOwner GET /search selected=A')
})

test('service_coordination: private service messages and dismissal reasons never leak across workshops or into board/record/search/archive', async t => {
  let hostCtx = null
  const active = new Set()
  const dir = mkdtempSync(join(tmpdir(), 'elves-wall-svc-'))
  let api
  const server = createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://127.0.0.1').pathname.slice('/elves/api'.length)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  api = createApi({
    dbPath: join(dir, 'store.db'),
    origin,
    basePath: '/elves',
    clientHash,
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
  const base = `${origin}/elves/api`
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    api.close()
    rmSync(dir, { recursive: true })
  })
  const req = async (method, path, { body, cookie, token, cohort } = {}) => {
    const headers = {}
    if (token) headers.authorization = 'Bearer ' + token
    if (cookie) headers.cookie = cookie
    if (cohort) headers['x-cohort-id'] = cohort
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (!token && method !== 'GET') headers.origin = origin
    const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
    const buf = Buffer.from(await res.arrayBuffer())
    let json = null
    try { json = JSON.parse(buf.toString('utf8')) } catch {}
    return { status: res.status, buf, json, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? null }
  }
  const mkWs = async name => {
    const w = await req('POST', '/workspace', { body: { name } })
    const inv = await req('POST', '/invites', { cookie: w.cookie, cohort: w.json.workspaceId, body: { role: 'coordinator' } })
    const c = await req('POST', '/join', { token: inv.json.token, body: { host: 'studio-2', harness: 'Terminal', name: name + 'Lead' } })
    return { id: w.json.workspaceId, cookie: w.cookie, lead: c.json }
  }
  const wsA = await mkWs('AlphaSvc')
  const wsB = await mkWs('BetaSvc')
  active.add(wsA.id)
  active.add(wsB.id)

  const secretBodyB = 'WSB_SVC_MSG_SECRET_901'
  const secretReasonB = 'WSB_SVC_DISMISS_REASON_902'
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const msgB = hostCtx.postServiceMessage(wsB.id, wsB.lead.id, secretBodyB)
  hostCtx.db.exec('COMMIT')

  // Workshop A sees zero markers or serviceIssues from Workshop B.
  for (const [label, res] of [
    ['leadA state', await req('GET', '/state', { token: wsA.lead.token })],
    ['leadA guard read', await req('GET', '/messages?guard=1', { token: wsA.lead.token })],
    ['leadA watch', await req('GET', '/messages?watch=1&after=0', { token: wsA.lead.token })],
  ]) {
    assert.equal(res.status, 200)
    assertNoMarkers(res.buf, [secretBodyB, secretReasonB], label)
    assert.equal(res.json.guard?.serviceIssues, undefined)
    assert.equal(res.json.replyRequired, undefined)
  }

  // Workshop B reads and dismisses with a private reason -> reason & body never leak into B's state, record, flow, search, or archive.zip.
  assert.equal((await req('GET', '/messages', { token: wsB.lead.token })).status, 200)
  assert.equal((await req('POST', '/guard/dismiss', { token: wsB.lead.token, body: { memberId: 'helper', messageId: msgB.id, reason: secretReasonB } })).status, 200)
  for (const [label, res] of [
    ['leadB state', await req('GET', '/state', { token: wsB.lead.token })],
    ['ownerB state', await req('GET', '/state', { cookie: wsB.cookie, cohort: wsB.id })],
    ['leadB record', await req('GET', '/record', { token: wsB.lead.token })],
    ['leadB flow', await req('GET', '/record/flow', { token: wsB.lead.token })],
    ['leadB agents', await req('GET', '/record/agents', { token: wsB.lead.token })],
    ['leadB advice', await req('GET', '/record/advice', { token: wsB.lead.token })],
    ['leadB search', await req('GET', '/search?q=WSB_SVC&type=all', { token: wsB.lead.token })],
    ['ownerB archive', await req('GET', '/record/archive.zip', { cookie: wsB.cookie, cohort: wsB.id })],
  ]) {
    assert.equal(res.status, 200, label)
    assertNoMarkers(res.buf, [secretBodyB, secretReasonB], label)
  }
})
