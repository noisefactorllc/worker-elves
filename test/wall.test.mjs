import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inflateRawSync } from 'node:zlib'
import { createApi } from '../api.mjs'

const clientHash = 'a'.repeat(64)

// Explicit manifest of every route matched in api.mjs.
// Adding any new route in api.mjs without auditing it here fails the completeness test.
const AUDITED_READ_ROUTES = Object.freeze([
  '/state',
  '/record',
  '/record/flow',
  '/record/archive.zip',
  '/search',
  '/cards/:id',
  '/cards/:id/changes',
  '/cards/:id/reviews',
  '/skills',
  '/skills.zip',
  '/skills/:id',
  '/decisions',
  '/decisions/:id',
  '/messages',
  '/channel',
  '/channel/messages',
  '/feed',
])

const MUTATION_ONLY_ROUTES = Object.freeze([
  '/workspace/delete',
  '/rotation',
  '/coordinator',
  '/step-down',
  '/votes',
  '/channel/invite',
  '/channel/join',
  '/channel/peers/:id',
  '/pairing',
  '/browsers/code',
  '/browsers/self',
  '/browsers/:id',
  '/recovery',
  '/invites',
  '/invites/:id',
  '/members/:id',
  '/feeds',
  '/feeds/:id',
  '/stages',
  '/stages/:id',
  '/cards',
  '/decisions/:id/action',
  '/guard/defer',
  '/guard/idle',
  '/guard/dismiss',
  '/service',
  '/cloud',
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
      // Streaming entry with data descriptor (signature 0x08074b50).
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
  s = s.replace(/\(\[a-f0-9-\]\+\)/g, ':id')
  return s
}

function extractApiRoutes(sourceText) {
  const found = new Set()
  for (const m of sourceText.matchAll(/\bpath\s*===\s*'(\/[^']+)'/g)) {
    found.add(m[1])
  }
  for (const m of sourceText.matchAll(/\bpath\.match\(\/([^/]+(?:\\\/[^/]+)*)\/\)/g)) {
    found.add(normalizeRouteRegex(m[1]))
  }
  return found
}

async function setupWall(t) {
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
  const api = createApi({ dbPath, origin: local, basePath, clientHash })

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
    const coord = await req('POST', '/join', { token: invC.json.token, body: { name: coordName } })
    assert.equal(coord.status, 201)

    const invM = await req('POST', '/invites', { cookie, cohort: wsId, body: { role: 'member' } })
    assert.equal(invM.status, 201)
    const member = await req('POST', '/join', { token: invM.json.token, body: { name: memberName } })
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

  return { req, createWorkshop }
}

test('Epic 1 Card 1: api.mjs route table has zero undocumented routes outside the wall test manifest', () => {
  const apiSource = readFileSync(new URL('../api.mjs', import.meta.url), 'utf8')
  const discovered = extractApiRoutes(apiSource)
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
  // Also fail if a manifest entry no longer exists in api.mjs so the list never goes stale.
  const stale = [...known].filter(route => !discovered.has(route)).sort()
  assert.deepEqual(stale, [], `Stale route(s) in wall manifest no longer in api.mjs: ${stale.join(', ')}`)
})

test('Epic 1 Card 1: cross-workshop isolation wall blocks every GET route, search, archive, watch, and cross-write across separate workshops', async t => {
  const { req, createWorkshop } = await setupWall(t)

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

  // Seed Workshop A with one baseline card, skill, decision, message, feed entry, and Backchannel room.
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

  // Seed Workshop B with unique marker strings across every entity and route.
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

  const msgB = await req('POST', '/messages', {
    token: wsB.member.token,
    body: { to: wsB.coord.id, body: 'WSB_MARK_MSG_719' },
  })
  assert.equal(msgB.status, 201)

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
    'WSB_MARK_FEEDKEY_720',
    'WSB_MARK_FEEDTITLE_721',
    'WSB_MARK_CHAN_722',
    wsB.id,
    cardB.json.id,
    doneCardB.json.id,
    skillB.json.id,
    decB.json.id,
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
    { route: '/record/archive.zip', path: '/record/archive.zip', ok: [200, 403] },
    { route: '/search', path: '/search?q=WSB_MARK&type=all', ok: [200] },
    { route: '/search', path: '/search?q=WSB_MARK_CARD_705&type=cards', ok: [200] },
    { route: '/search', path: '/search?q=wsb-mark-skill-712&type=skills', ok: [200] },
    { route: '/cards/:id', path: `/cards/${cardB.json.id}`, ok: [404] },
    { route: '/cards/:id/changes', path: `/cards/${cardB.json.id}/changes`, ok: [404] },
    { route: '/cards/:id/reviews', path: `/cards/${cardB.json.id}/reviews`, ok: [404] },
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

  // Verify every declared audited read route in the manifest was actually exercised above!
  for (const r of AUDITED_READ_ROUTES) {
    assert.ok(exercised.has(r), `Audited read route ${r} was not exercised by wall test`)
  }

  // 3. Spoofed X-Cohort-Id pointing to Workshop B using Owner A's cookie fails closed with zero B markers.
  for (const spoofPath of ['/state', '/search?q=WSB_MARK&type=all', '/record/archive.zip', '/skills.zip']) {
    const spoofed = await req('GET', spoofPath, { cookie: wsA.cookie, cohort: wsB.id })
    assert.ok([401, 403, 404].includes(spoofed.status), `Spoofed GET ${spoofPath} returned ${spoofed.status}`)
    assertNoMarkers(spoofed.buf, markersB, `ownerA spoofed cohort B GET ${spoofPath}`)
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

  const editSkillB = await req('PATCH', `/skills/${skillB.json.id}`, {
    token: wsA.coord.token,
    body: { revision: skillB.json.revision, body: 'Hijack' },
  })
  assert.equal(editSkillB.status, 404)

  const answerDecB = await req('POST', `/decisions/${decB.json.id}/answer`, {
    cookie: wsA.cookie,
    cohort: wsA.id,
    body: { revision: decB.json.revision, choice: 0 },
  })
  assert.equal(answerDecB.status, 404)

  // 5. Verify ZIP archive & skills.zip actually contained valid Workshop A entries (proving ZIP scan ran on real archives).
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
