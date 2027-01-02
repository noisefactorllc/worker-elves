import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { createApi, adviseAgentsForCard, wilsonLower95, projectPoolGraph, orderedPoolTasks } from '../api.mjs'

const clientHash = 'a'.repeat(64)
const realSetTimeout = setTimeout
const fresh = () => randomBytes(32).toString('base64url')
const connection = { host: 'studio-2', harness: 'Terminal', hint: 'pid-72' }
const shortCode = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/

async function setup(t, { secure = false, trustProxy = false, cloudFactory, executorPool, maxWatchWaiters, maxMemberWatchWaiters } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'channel-api-'))
  const dbPath = join(dir, 'store.db')
  const basePath = '/elves'
  const prefix = basePath + '/api'
  let api
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(prefix.length)
    return api.handle(req, res, path)
  })
  // A test that fills the database blocks this process. Keep idle connections through it.
  server.keepAliveTimeout = 0
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const local = 'http://127.0.0.1:' + server.address().port
  const origin = secure ? 'https://channel.example' : local
  function reopen(beforeOpen) {
    api?.close()
    beforeOpen?.()
    api = createApi({
      dbPath, origin, basePath, trustProxy, clientHash, cloudFactory, executorPool,
      ...(maxWatchWaiters !== undefined ? { maxWatchWaiters } : {}),
      ...(maxMemberWatchWaiters !== undefined ? { maxMemberWatchWaiters } : {})
    })
  }
  reopen()
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    api.close()
    rmSync(dir, { recursive: true })
  })
  async function send(method, path, { body, cookie, token, headers = {}, raw, signal } = {}) {
    const requestHeaders = { ...headers }
    // Keep HTTP keep-alive timers off the monitor's mock clock.
    if (setTimeout !== realSetTimeout) requestHeaders.connection = 'close'
    if (token) requestHeaders.authorization = 'Bearer ' + token
    if (cookie) requestHeaders.cookie = cookie
    if (body !== undefined) requestHeaders['content-type'] = 'application/json'
    if (!token && method !== 'GET' && !Object.hasOwn(headers, 'origin')) requestHeaders.origin = origin
    if (!requestHeaders.origin) delete requestHeaders.origin
    const r = await fetch(local + prefix + path, {
      method, headers: requestHeaders, body: body !== undefined ? JSON.stringify(body) : raw, signal
    })
    assert.match(r.headers.get('cache-control'), /no-store/)
    if (r.headers.get('content-type') === 'application/zip') {
      const disposition = r.headers.get('content-disposition')
      assert.match(disposition, /^attachment; filename="(?:skills|workshop-archive)\.zip"$/)
      return { status:r.status, archive:Buffer.from(await r.arrayBuffer()), disposition }
    }
    const data = await r.json()
    const setCookie = r.headers.get('set-cookie')
    return { status: r.status, data, setCookie, cookie: setCookie?.split(';')[0] }
  }
  async function workspace() {
    const r = await send('POST', '/workspace', { body: {} })
    assert.equal(r.status, 201)
    assert.equal(r.data.role, 'owner')
    return r.cookie
  }
  async function invite(cookie, role = 'member') {
    const r = await send('POST', '/invites', { body: { role }, cookie })
    assert.equal(r.status, 201)
    return r.data
  }
  async function enroll(cookie, name, role = 'member') {
    const { token } = await invite(cookie, role)
    const r = await send('POST', '/join', { body: { ...connection, name, role }, token })
    assert.equal(r.status, 201)
    assert.equal(r.data.role, role)
    return r.data
  }
  async function pairing(cookie) {
    const r = await send('POST', '/pairing', { cookie, body: {} })
    assert.equal(r.status, 200)
    assert.match(r.data.code, shortCode)
    assert.equal(r.data.clientHash, clientHash)
    return r.data
  }
  async function request(code, name, token = fresh()) {
    const r = await send('POST', '/requests', { token, body: { ...connection, code, name } })
    assert.equal(r.status, 201)
    assert.equal(r.setCookie, null)
    assert.match(r.data.verification, shortCode)
    assert.notEqual(r.data.verification, code)
    assert.match(r.data.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const { id, verification, expiresAt } = r.data
    assert.deepEqual(r.data, { pending: true, id, verification, expiresAt })
    return { token, pending: r.data, row: { id, verification, expiresAt, name, identity: connection } }
  }
  const approve = (cookie, { id, verification }, role) =>
    send('POST', '/requests/' + id, { cookie, body: { role, verification } })
  async function browserCode(cookie) {
    const r = await send('POST', '/browsers/code', { cookie, body: {} })
    assert.equal(r.status, 200)
    assert.match(r.data.code, shortCode)
    assert.deepEqual(Object.keys(r.data), ['code', 'expiresAt'])
    return r.data
  }
  // The new browser keeps the cookie it receives. That cookie grants nothing until the owner approves.
  async function signIn(code, name, cookie) {
    const r = await send('POST', '/browsers/requests', { cookie, body: { code, name } })
    assert.equal(r.status, 201)
    const { id, verification, expiresAt } = r.data
    assert.deepEqual(r.data, { pending: true, id, verification, expiresAt })
    assert.match(verification, shortCode)
    assert.notEqual(verification, code)
    return { cookie: r.cookie, setCookie: r.setCookie, row: { id, name, verification, expiresAt } }
  }
  const admit = (cookie, { id, verification }) =>
    send('POST', '/browsers/requests/' + id, { cookie, body: { verification } })
  async function addBrowser(cookie, name) {
    const browser = await signIn((await browserCode(cookie)).code, name)
    assert.equal((await admit(cookie, browser.row)).status, 200)
    return browser
  }
  return { send, workspace, invite, enroll, reopen, dbPath, pairing, request, approve, browserCode, signIn, admit, addBrowser,
    handle: (...args) => api.handle(...args), drain: () => api.drain(), local, prefix }
}
test('pool planning accepts linked work once from a member without a coordinator', async t => {
  let tasks, grants = 0
  const { workspace, enroll, send, reopen } = await setup(t, {
    executorPool: { available: () => true, allowsPlan: (scope, id, plan) => {
      assert.equal(scope, workspaceId)
      assert.equal(id, author.id)
      assert.equal(plan.generation, 1)
      grants++
      return true
    } },
    cloudFactory: ({ poolTasks }) => { tasks = poolTasks }
  })
  const cookie = await workspace()
  const author = await enroll(cookie, 'Planner')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const body = { workspaceId, generation: 1, requestId: fresh(), cards: [
    { key: 'finish', title: 'Compare results', dependsOn: ['@first'] },
    { key: 'first', title: 'Collect data', kind: 'research' }
  ] }
  const submit = (patch = {}, auth = author) => send('POST', '/cards/plan', {
    ...auth, headers: auth.cookie ? headers : { 'x-dispatch-version': '1' }, body: { ...body, ...patch }
  })
  assert.equal((await submit()).status, 409)
  assert.equal((await send('PATCH', '/workspace', { cookie, headers, body: {
    workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh()
  } })).status, 200)
  assert.equal((await submit({ workspaceId: fresh() })).status, 403)
  assert.equal((await submit({ generation: 2 })).status, 409)
  assert.equal((await submit({}, { cookie })).status, 403)
  assert.equal((await send('POST', '/cards', { ...author, body: { title: 'Bypass' } })).status, 403)
  for (const field of ['status', 'assignee', 'commit', 'priority', 'budget', 'reviewRequired', 'locked', 'grant']) {
    assert.equal((await submit({ cards: [{ ...body.cards[1], [field]: 'override' }] })).status, 400)
  }
  const link = dependsOn => submit({ cards: [body.cards[0], { ...body.cards[1], dependsOn }] })
  assert.equal((await link(['@finish'])).status, 409)
  assert.equal((await link(['@missing'])).status, 400)
  assert.equal((await link([fresh()])).status, 400)
  assert.deepEqual(tasks(workspaceId), [])
  const [a, b] = await Promise.all([submit(), submit()])
  assert.equal(a.status, 200, JSON.stringify(a.data))
  assert.deepEqual(b.data, a.data)
  assert.equal(grants, 1)
  const ids = Object.fromEntries(a.data.cards.map(({ key, id }) => [key, id]))
  assert.deepEqual(tasks(workspaceId).map(task => task.cardId), [ids.first])
  const state = (await send('GET', '/state', { cookie })).data
  assert.equal(state.cards.length, 2)
  assert.ok(state.cards.every(card => !card.assignee && card.status === 'ready' && card.reviewRequired))
  assert.deepEqual(state.cards.find(c => c.id === ids.finish).dependsOn, [ids.first])
  assert.equal((await submit({ cards: [body.cards[1]] })).status, 409)
  reopen()
  assert.deepEqual((await submit()).data, a.data)
  assert.equal(grants, 1)
  const held = await send('PATCH', '/cards/' + ids.first, { cookie, headers, body: { revision: 1, status: 'blocked' } })
  assert.equal(held.status, 200)
  const requestId = fresh()
  const concurrent = title => submit({ requestId, cards: [{ key: 'after', title, dependsOn: [ids.first] }] })
  const results = await Promise.all([concurrent('Check input'), concurrent('Check output')])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  assert.deepEqual(tasks(workspaceId), [])
  assert.equal((await send('GET', '/cards/' + ids.first, author)).data.status, 'blocked')
  assert.equal((await submit()).status, 200)
  assert.deepEqual(tasks(workspaceId), [])
  const batch = size => submit({ requestId: fresh(), cards: Array.from({ length: size }, (_, i) => ({
    key: 'item' + i, title: 'Item ' + i, dependsOn: i ? ['@item' + (i - 1)] : []
  })) })
  assert.equal((await batch(17)).status, 400)
  assert.equal((await batch(16)).data.cards.length, 16)
})

test('pool planning rechecks skills and authority at the owner decision and keeps receipts immutable', async t => {
  const { workspace, enroll, send, reopen } = await setup(t, { executorPool: { available: () => true } })
  const cookie = await workspace()
  const author = await enroll(cookie, 'Planner')
  const peer = await enroll(cookie, 'Reader')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-dispatch-version': '1' }
  const owner = { cookie, headers: { ...headers, 'x-cohort-id': workspaceId } }
  const mode = (mode, generation) => send('PATCH', '/workspace', { ...owner, body: { workspaceId, mode, generation, requestId: fresh() } })
  assert.equal((await mode('Executor Pool', 0)).status, 200)
  const skill = (await send('POST', '/skills', { ...owner, body: {
    name: 'plan-work', description: 'Split a task', body: 'Identify prerequisites.'
  } })).data
  assert.equal(skill.revision, 1)
  const body = { workspaceId, generation: 1, requestId: fresh(), skills: [{ id: skill.id, revision: 1 }],
    cards: [{ key: 'draft', title: 'Draft outline 📝', kind: 'text', description: 'Check the text.\nCompare with the original.' }] }
  const submit = (patch = {}, auth = author) => send('POST', '/cards/plan', { ...auth, headers, body: { ...body, ...patch } })
  for (const field of ['title', 'description']) {
    for (const control of ['\u{e0020}', '\u{e007f}', '\u202e', '\u2066', '\u2069']) {
      assert.equal((await submit({ cards: [{ ...body.cards[0], [field]: 'Draft' + control }] })).status, 400)
    }
  }
  const pending = (await submit()).data
  assert.ok(pending.decisionId, JSON.stringify(pending))
  assert.deepEqual(pending.cards, [])
  assert.deepEqual((await submit()).data, pending)
  assert.equal((await submit({}, peer)).status, 409)
  const state = async () => (await send('GET', '/state', owner)).data
  assert.equal((await state()).cards.length, 0)
  assert.equal((await state()).decisions.length, 1)
  assert.equal((await state()).decisions[0].title, 'Add 1 card to the workshop?')
  assert.equal((await state()).decisions[0].rationale,
    'draft · Draft outline 📝\ntext\nCheck the text.\nCompare with the original.')
  const answer = (id, choice, who = owner) => send('POST', '/decisions/' + id + '/answer', {
    ...who, body: { revision: 1, requestId: fresh(), choice }
  })
  assert.equal((await answer(pending.decisionId, 0, author)).status, 403)
  const denied = (await submit({ requestId: fresh() })).data
  assert.equal((await answer(denied.decisionId, 1)).status, 200)
  assert.deepEqual((await submit({ requestId: denied.requestId })).data, denied)
  const stale = (await submit({ requestId: fresh() })).data
  reopen()
  assert.equal((await answer(pending.decisionId, 0)).status, 200)
  const receipt = (await submit()).data
  assert.equal(receipt.cards.length, 1)
  const card = (await state()).cards[0]
  assert.deepEqual(receipt.cards, [{ key: 'draft', id: card.id }])
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: {
    revision: 1, body: 'Identify prerequisites and deliverables.'
  } })).status, 200)
  assert.equal((await answer(stale.decisionId, 0)).status, 409)
  assert.equal((await submit({ requestId: fresh() })).status, 409)
  assert.deepEqual((await submit()).data, receipt)
  assert.equal((await state()).cards.length, 1)
  assert.equal((await send('DELETE', '/cards/' + card.id + '?revision=' + card.revision, owner)).status, 200)
  assert.deepEqual((await submit()).data, receipt)
  assert.equal((await state()).cards.length, 0)
  assert.equal((await mode('Ad Hoc', 1)).status, 200)
  assert.equal((await submit({ requestId: fresh() })).status, 409)
})

test('pool planning fences cloud proposals to the live assignment and rolls back partial batches', async t => {
  let host, failSecond = true, authorized = true
  const { workspace, send } = await setup(t, {
    executorPool: { available: () => true, allowsPlan: () => authorized },
    cloudFactory(ctx) {
      host = ctx
      return {
        state() {}, close() {},
        beforeCardChange(scope, actor, method, prior, input, options) {
          if (actor.role === 'cloud') assert.equal(options.plan, true)
        },
        noteCardChange(scope, actor, card) {
          if (failSecond && card.title === 'Second') throw new Error('Interrupted write')
        }
      }
    }
  })
  const cookie = await workspace()
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const skill = async name => (await send('POST', '/skills', { cookie, headers,
    body: { name, description: 'Check a report', body: 'Check the inputs.' } })).data
  const selected = await skill('plan-work')
  const other = await skill('chart-review')
  const source = (await send('POST', '/cards', { cookie, headers, body: {
    title: 'Plan work', kind: 'plan', description: 'Skills: plan-work'
  } })).data
  const { db, poolPlans } = host
  const worker = 'ceda1'
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,'Fern','cloud',?,?)")
    .run(worker, workspaceId, Date.now(), fresh())
  db.prepare("UPDATE cards SET assignee=?,status='working' WHERE id=?").run(worker, source.id)
  const context = () => poolPlans.context(workspaceId, worker, source)
  assert.equal(context(), null)
  assert.equal((await send('PATCH', '/workspace', { cookie, headers, body: {
    workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh()
  } })).status, 200)
  const input = { ...context(), cards: [{ key: 'a', title: 'First' }, { key: 'b', title: 'Second', dependsOn: ['@a'] }] }
  assert.equal(input.generation, 1)
  assert.deepEqual(input.skills, [{ id: selected.id, revision: 1 }])
  assert.equal((await send('PATCH', '/skills/' + other.id, { cookie, headers, body: {
    revision: 1, body: 'Compare the labels and legend.'
  } })).status, 200)
  assert.equal(poolPlans.context(fresh(), worker, source), null)
  assert.equal(poolPlans.context(workspaceId, worker, { ...source, revision: source.revision + 1 }), null)
  function finish(patch = {}) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = poolPlans.submit(workspaceId, worker, source, { ...input, ...patch })
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  assert.throws(() => finish({ generation: 2 }), /current planning assignment/)
  assert.throws(() => finish({ skills: [{ id: fresh(), revision: 1 }] }), /current planning assignment/)
  assert.throws(() => finish({ assignee: worker }), /Unexpected field/)
  assert.throws(() => finish(), /Interrupted write/)
  assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM pool_plans').get().n, 0)
  failSecond = false
  const result = finish()
  assert.equal(result.cards.length, 2)
  assert.deepEqual(finish(), result)
  assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 3)
  db.prepare("UPDATE cards SET status='review' WHERE id=?").run(source.id)
  assert.throws(() => finish(), /current planning assignment/)
  authorized = false
  const pending = () => {
    source.revision++
    db.prepare("UPDATE cards SET status='working',revision=? WHERE id=?").run(source.revision, source.id)
    const { decisionId } = finish()
    assert.equal(db.prepare('SELECT card FROM decisions WHERE id=?').get(decisionId).card, source.id)
    db.prepare("UPDATE cards SET status='review' WHERE id=?").run(source.id)
    return () => send('POST', '/decisions/' + decisionId + '/answer', {
      cookie, headers, body: { requestId: fresh(), revision: 1, choice: 0 }
    })
  }
  const acceptReviewed = pending()
  assert.equal((await acceptReviewed()).status, 200)
  const approve = pending()
  db.prepare('INSERT INTO card_holds VALUES(?,?)').run(source.id, Date.now())
  assert.equal((await approve()).status, 409)
  db.prepare('DELETE FROM cards WHERE id=?').run(source.id)
  assert.equal((await approve()).status, 409)
  assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 4)
})

test('dispatch contract defaults to Ad Hoc and cannot be enabled by a client', async t => {
  const { workspace, send } = await setup(t)
  const cookie = await workspace()
  const expected = { mode: 'Ad Hoc', generation: 0, version: null }
  const { workspaceId, dispatch } = (await send('GET', '/state', { cookie })).data
  assert.deepEqual(dispatch, expected)
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  assert.deepEqual((await send('GET', '/state', { cookie, headers })).data.dispatch, expected)
  const change = body => send('PATCH', '/workspace', { cookie, headers, body })
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await change(body)).status, 409)
  assert.equal((await change({ ...body, available: true })).status, 400)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.dispatch, expected)
})

test('dispatch contract upgrades a populated workshop and preserves legacy reads, writes and watch events', async t => {
  let snapshot
  const { workspace, enroll, send, reopen, dbPath } = await setup(t, { executorPool: {
    available: () => true,
    attempt: (scope, id, generation) => scope === workspaceId && id === worker.id && generation === 1 ? snapshot : null
  } })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Task', assignee: worker.id } })).data
  const state = async auth => (await send('GET', '/state', auth)).data
  const { workspaceId, autoAssign, leadership } = await state({ cookie })
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.exec('DROP TABLE IF EXISTS workspace_dispatch; DROP TABLE IF EXISTS watch_event_cursors')
    db.close()
  })
  const old = await state({ cookie })
  assert.deepEqual(old.dispatch, { mode: 'Ad Hoc', generation: 0, version: null })
  assert.deepEqual(old.autoAssign, autoAssign)
  assert.equal(old.leadership.coordinatorId, leadership.coordinatorId)
  assert.equal(old.cards[0].assignee, worker.id)
  const headers = { 'x-dispatch-version': '1' }
  const { cursor } = (await state({ ...worker, headers })).dispatch
  const watch = after => send('GET', '/messages?watch=1&afterEvent=' + after, worker)
  assert.equal((await watch(0)).data.events[0].id, cursor)
  assert.equal((await watch(cursor)).data.events, undefined)
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  const change = () => send('PATCH', '/workspace', { cookie, headers: { ...headers, 'x-cohort-id': workspaceId }, body })
  const expected = { mode: body.mode, generation: 1 }
  assert.deepEqual((await change()).data, expected)
  assert.equal((await send('PATCH', '/workspace', { cookie, body: { name: 'Studio' } })).status, 200)
  reopen()
  assert.deepEqual((await change()).data, expected)
  const legacy = await state(worker)
  assert.equal(legacy.name, 'Studio')
  assert.equal(legacy.cards[0].id, card.id)
  assert.deepEqual(legacy.dispatch, { ...expected, version: null })
  assert.deepEqual((await state({ ...worker, headers: { 'x-dispatch-version': '99' } })).dispatch, legacy.dispatch)
  snapshot = { workerId: worker.id, incarnation: fresh(), taskKey: card.id, attempt: 1, generation: 1,
    acknowledgedAt: 10, progressAt: 12, outcome: 'submitted' }
  assert.deepEqual((await state({ ...worker, headers })).dispatch, { ...expected, version: 1, cursor, attempt: snapshot })
  assert.equal((await state({ cookie, headers })).dispatch.attempt, null)
  assert.equal((await state({ ...lead, headers })).dispatch.attempt, null)
  for (const bad of [{ workerId: lead.id }, { generation: 2 }, { progressAt: 9 }, { outcome: 'unknown' }]) {
    const valid = snapshot
    snapshot = { ...valid, ...bad }
    assert.equal((await state({ ...worker, headers })).dispatch.attempt, null)
    snapshot = valid
  }
  assert.equal((await state({ cookie: await workspace(), headers })).dispatch.cursor, 0)
})

test('dispatch contract scopes changes to the selected owner or Manager and rejects conflicts', async t => {
  const { workspace, enroll, send } = await setup(t, { executorPool: { available: () => true } })
  const cookie = await workspace()
  const other = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const state = async cookie => (await send('GET', '/state', { cookie })).data
  const { workspaceId } = await state(cookie)
  const outside = (await state(other)).workspaceId
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const { code } = (await send('POST', '/managers/code', { cookie, headers, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { cookie, headers, body: { verification } })).status, 200)
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  const change = (patch, auth = { cookie, headers }) => send('PATCH', '/workspace', { ...auth, body: { ...body, ...patch } })
  for (const invalid of [{ mode: 'pool' }, { generation: -1 }, { generation: '0' }, { requestId: '' }, { name: 'Mixed' }]) {
    assert.equal((await change(invalid)).status, 400)
  }
  assert.equal((await change({}, { cookie, headers: { 'x-cohort-id': workspaceId } })).status, 409)
  assert.equal((await change({}, { ...lead, headers: { 'x-dispatch-version': '1' } })).status, 403)
  assert.equal((await change({ workspaceId: outside })).status, 403)
  assert.equal((await change({}, { token })).status, 403)
  assert.equal((await change({ workspaceId: outside }, { token, headers: { ...headers, 'x-cohort-id': outside } })).status, 401)
  assert.deepEqual((await change({}, { token, headers })).data, { mode: body.mode, generation: 1 })
  assert.equal((await change({ requestId: fresh() })).status, 409)
  assert.equal((await change({ generation: 1, mode: 'Ad Hoc' })).status, 409)
  assert.deepEqual((await change({ generation: 1, mode: 'Ad Hoc', requestId: fresh() })).data, { mode: 'Ad Hoc', generation: 2 })
  assert.equal((await change({})).status, 409)
  assert.equal((await change({ generation: 2 })).status, 409)
  assert.deepEqual((await state(other)).dispatch, { mode: 'Ad Hoc', generation: 0, version: null })
  assert.deepEqual((await change({ workspaceId: outside }, { cookie: other, headers: { ...headers, 'x-cohort-id': outside } })).data,
    { mode: body.mode, generation: 1 })
  assert.equal((await state(cookie)).dispatch.generation, 2)
})

test('pool graph releases a diamond on verified outputs and replays every completion in any row order', () => {
  const root = id => ({ id, title: id, description: '', status: 'ready', dependsOn: [], commit: '', evidence: '' })
  const child = (id,...dependsOn) => ({ ...root(id), dependsOn })
  const cards = [
    root('slow'), root('base'), child('left','base'), child('right','base'),
    child('join','left','right'), child('missing','gone'), { ...root('held'), held: true }
  ]
  let graph
  const checkTasks = (...ids) => {
    const rebuilt = projectPoolGraph('team', [...cards].reverse())
    graph = projectPoolGraph('team', cards, graph)
    assert.deepEqual(orderedPoolTasks(graph), orderedPoolTasks(rebuilt))
    assert.deepEqual(orderedPoolTasks(graph).map(task => task.cardId), ids)
  }
  checkTasks('base','slow')
  cards.push({ ...root('gone'), workspace: 'other', status: 'done', commit: '1000000', finishedAt: 10 })
  checkTasks('base','slow')
  const base = cards[1]
  for (const status of ['working','blocked','canceled','done']) {
    base.status = status
    checkTasks('slow')
  }
  Object.assign(base, { evidence: 'Complete', finishedAt: 20, reviewRequired: true, review: { state: 'stale' } })
  checkTasks('slow')
  base.review.state = 'approved'
  checkTasks('left','right','slow')
  const adjacency = graph.successors
  Object.assign(cards[2], { status: 'done', commit: '1234abc', finishedAt: 40 })
  checkTasks('right','slow')
  assert.equal(graph.successors, adjacency)
  Object.assign(cards[3], { status: 'done', commit: '1234def', finishedAt: 80 })
  checkTasks('join','slow')
  const original = orderedPoolTasks(graph)[0]
  base.status = 'blocked'
  checkTasks('slow')
  Object.assign(base, { status: 'done', evidence: 'Second result', finishedAt: 100 })
  checkTasks('join','slow')
  assert.notEqual(orderedPoolTasks(graph)[0].inputKey, original.inputKey)
  cards[4].dependsOn.push('slow')
  checkTasks('slow')
  cards[4].dependsOn = ['right','left']
  checkTasks('join','slow')
  const before = orderedPoolTasks(graph)
  cards[4].dependsOn.reverse()
  checkTasks('join','slow')
  assert.deepEqual(orderedPoolTasks(graph), before)
})

test('pool graph binds phases to immutable inputs and review targets and measures rebuild separately', t => {
  const source = { id: 'task', title: 'Build', description: 'Check', dependsOn: [], status: 'ready',
    commit: '', evidence: '', repository: 'source', branch: 'main', revision: 1 }
  const task = (patch, workspace = 'team') => orderedPoolTasks(projectPoolGraph(workspace, [{...source,...patch}]))[0]
  const execute = task({})
  assert.equal(execute.phase, 'execute')
  assert.deepEqual(task({ assignee: 'builder', activity: 'started', revision: 4, evidence: 'progress' }), execute)
  assert.notEqual(task({},'another').inputKey, execute.inputKey)
  for (const change of [{ title: 'Check' }, { description: 'New criteria' }, { repository: 'other' },
    { branch: 'release' }, { reviewRequired: true }]) assert.notEqual(task(change).inputKey, execute.inputKey)
  const result = { status: 'review', commit: 'c001bee', evidence: 'Ready' }
  const review = task(result)
  assert.equal(review.phase, 'review')
  assert.equal(review.inputKey, execute.inputKey)
  assert.notEqual(review.taskKey, execute.taskKey)
  assert.deepEqual(task({ ...result, evidence: 'Latest note' }), review)
  assert.notEqual(task({ ...result, commit: 'c001ffa' }).taskKey, review.taskKey)
  assert.notEqual(task({ ...result, commit: '' }).taskKey, task({ ...result, commit: '', evidence: 'New result' }).taskKey)
  for (const [state, phase] of [['changes_requested','rework'],['approved','delivery'],['stale','review']]) {
    const next = task({ ...result, review: { state } })
    assert.equal(next.phase, phase)
    assert.equal(next.inputKey, execute.inputKey)
    if (phase !== 'review') assert.notEqual(next.taskKey, review.taskKey)
  }
  const cards = Array.from({length: 1024}, (_,i) => ({...source, id: String(i)}))
  const start = performance.now()
  const graph = projectPoolGraph('team', cards)
  const built = performance.now()
  const ordered = orderedPoolTasks(graph)
  const end = performance.now()
  assert.equal(ordered.length, cards.length)
  assert.deepEqual(ordered.map(t=>t.cardId), cards.map(c=>c.id).sort())
  t.diagnostic(`Pool graph for ${cards.length} roots, rebuild ${(built-start).toFixed(2)} ms, ordering ${(end-built).toFixed(2)} ms`)
})

test('pool graph serializes opposite edits, protects active inputs, and rebuilds the workshop after restart', async t => {
  let host
  const { workspace, send, enroll, reopen } = await setup(t, {
    executorPool: { available: () => true },
    cloudFactory(ctx) { host = ctx }
  })
  const cookie = await workspace()
  const other = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const { workspaceId } = (await send('GET','/state',{cookie})).data
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await send('PATCH','/workspace',{ cookie, headers, body })).status, 200)
  const create = async (title, patch = {}, auth = cookie) => {
    const r = await send('POST','/cards',{cookie: auth, body: { title, ...patch }})
    assert.equal(r.status, 201)
    return r.data
  }
  const update = (card, patch) => send('PATCH','/cards/'+card.id,{ cookie, body: { revision: card.revision, ...patch } })
  const tasks = () => host.poolTasks(workspaceId)
  const outside = await create('Other',{},other)
  const first = await create('First'), second = await create('Second')
  assert.equal(tasks().length, 2)
  for (const [id,status] of [[outside.id,400],['unknown',400],[first.id,409]]) {
    const failed = await update(first, { dependsOn: [id] })
    assert.equal(failed.status, status)
    assert.ok(failed.data.error.includes(first.id) && failed.data.error.includes(id))
  }
  const race = await Promise.all([update(first,{dependsOn:[second.id]}),update(second,{dependsOn:[first.id]})])
  assert.deepEqual(race.map(r=>r.status).sort(), [200,409])
  const cycle = race.find(r=>r.status===409).data.error
  assert.ok(cycle.includes(first.id) && cycle.includes(second.id))
  const child = race.find(r=>r.status===200).data
  const parent = first.id===child.id ? second : first
  const [parentTask] = tasks()
  assert.equal(parentTask.cardId, parent.id)
  const active = (await update(parent,{ status:'working',assignee:lead.id })).data
  for (const input of [{ description:'different' }, { title:'different' }, { reviewRequired:true }]) {
    assert.equal((await update(active,input)).status,409)
  }
  assert.equal((await send('DELETE','/cards/'+active.id+'?revision='+active.revision,{cookie})).status,409)
  assert.deepEqual(tasks(),[])
  const done = (await update(active,{status:'done',evidence:'Verified'})).data
  const [next] = tasks()
  assert.equal(next.cardId,child.id)
  assert.deepEqual(tasks(),[next])
  reopen()
  assert.deepEqual(tasks(),[next])
  const activeChild = (await update(child,{assignee:lead.id,status:'working'})).data
  assert.equal((await update(activeChild,{dependsOn:[]})).status,409)
  assert.equal((await update(done,{status:'ready'})).status,409)
  assert.equal((await update(done,{evidence:'Replacement'})).status,409)
  const waiting = (await update(activeChild,{status:'ready'})).data
  assert.equal(waiting.status,'ready')
  assert.deepEqual(tasks(),[next])
  const reopened = (await update(done,{status:'ready'})).data
  assert.deepEqual(tasks(),[parentTask])
  assert.equal((await update(waiting,{status:'working'})).status,409)
  assert.equal((await update(reopened,{status:'blocked'})).status,200)
  assert.deepEqual(tasks(),[])
})

test('pool graph consumes stored sources, holds, review events and verified results in the current transaction', async t => {
  let host
  const { workspace, send, enroll } = await setup(t, {
    executorPool: { available: () => true },
    cloudFactory(ctx) {
      host = ctx
      ctx.db.exec('CREATE TABLE card_sources(card TEXT PRIMARY KEY, repository TEXT); CREATE TABLE card_branches(card TEXT PRIMARY KEY, branch TEXT)')
      return { state() {}, selectProject(workspace, card, source) {
        ctx.db.prepare('INSERT OR REPLACE INTO card_sources VALUES(?,?)').run(card.id,source)
      } }
    }
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const { workspaceId } = (await send('GET','/state',{cookie})).data
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await send('PATCH','/workspace',{ cookie, headers, body })).status,200)
  const tasks = () => host.poolTasks(workspaceId)
  const source = (await send('POST','/cards',{...lead, body: {
    title:'Source', project:'initial', assignee:lead.id, reviewRequired:true
  }})).data
  const [start] = tasks()
  const path = '/cards/'+source.id
  const change = (card, patch) => send('PATCH',path,{...lead,body:{revision:card.revision,...patch}})
  const updated = (await change(source,{project:'second'})).data
  const [selected] = tasks()
  assert.notEqual(selected.inputKey,start.inputKey)
  host.db.exec('BEGIN IMMEDIATE')
  host.db.prepare('INSERT INTO card_branches VALUES(?,?)').run(source.id,'stable')
  assert.notEqual(tasks()[0].inputKey,selected.inputKey)
  host.db.prepare('INSERT INTO card_holds VALUES(?,?)').run(source.id,Date.now())
  assert.deepEqual(tasks(),[])
  host.db.exec('ROLLBACK')
  assert.deepEqual(tasks(),[selected])
  const active = (await change(updated,{status:'working'})).data
  assert.equal((await change(active,{project:'other'})).status,409)
  const submitted = (await change(active,{status:'review',commit:'1000000'})).data
  const reviewer = await enroll(cookie,'Reviewer')
  const review = verdict => send('POST',path+'/reviews',{...reviewer,body:{revision:submitted.revision,verdict}})
  assert.equal(tasks()[0].phase,'review')
  assert.equal((await review('changes_requested')).status,201)
  assert.equal(tasks()[0].phase,'rework')
  assert.equal((await review('approved')).status,201)
  assert.equal(tasks()[0].phase,'delivery')
  assert.equal((await change(submitted,{title:'Different task'})).status,409)
  assert.equal((await change(submitted,{status:'done'})).status,200)
  const next = (await send('POST','/cards',{cookie,body:{title:'Next',dependsOn:[source.id],assignee:lead.id}})).data
  assert.equal(tasks()[0].cardId,next.id)
  host.db.prepare("UPDATE cards SET description='New criteria',finishedAt=NULL WHERE id=?").run(source.id)
  assert.deepEqual(tasks(),[])
  assert.equal((await send('PATCH','/cards/'+next.id,{cookie,body:{revision:next.revision,status:'working'}})).status,409)
  host.db.prepare("UPDATE cards SET description='' WHERE id=?").run(source.id)
  assert.equal(tasks()[0].cardId,next.id)
})

test('pool graph leaves Ad Hoc authorizations, transitions and side effects unchanged across upgrade', async t => {
  let host
  const { workspace, send, enroll, reopen, dbPath } = await setup(t, {
    cloudFactory(ctx) { host = ctx }, executorPool: { available: () => true }
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Planner', 'coordinator')
  const member = await enroll(cookie, 'Maker')
  const { workspaceId } = (await send('GET','/state',{cookie})).data
  const replay = async title => {
    const parent = (await send('POST','/cards',{ ...lead, body: {title, status:'done'} })).data
    const child = (await send('POST','/cards',{ ...lead, body: {title:title+' child',dependsOn:[parent.id],assignee:member.id} })).data
    const edit = (revision, patch, actor = lead) => send('PATCH','/cards/'+child.id,{...actor,body:{revision,...patch}})
    const denied = await edit(1,{description:'denied'},member)
    const start = await edit(1,{status:'working'},member)
    const allowed = await edit(2,{description:'allowed',dependsOn:[]})
    const done = await edit(3,{status:'done'},member)
    const changes = host.db.prepare('SELECT revision,status,assignee FROM card_changes WHERE card=? ORDER BY id').all(child.id)
    return [denied.status,start.status,allowed.status,done.status,changes]
  }
  const before = await replay('Original')
  assert.deepEqual(before.slice(0,4), [400,200,200,200])
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.exec('DROP TABLE workspace_dispatch')
    db.close()
  })
  assert.deepEqual(await replay('Later'), before)
  assert.deepEqual(host.poolTasks(workspaceId), [])
})

test('agent identity is required on new connections and visible to the owner and agent after approval', async t => {
  const { workspace, pairing, send, approve, invite, reopen } = await setup(t)
  const cookie = await workspace()
  const { code } = await pairing(cookie)
  const identity = { host: 'studio-3', harness: 'Terminal', model: 'Example 2.1', hint: 'window-1' }
  const token = fresh()
  const ask = fields => send('POST', '/requests', { token, body: { name: 'River', code, ...fields } })
  for (const invalid of [{}, { ...identity, harness: '' }, { ...identity, host: 'a.b' },
    { ...identity, host: 'name@example.com' }, { ...identity, host: '1234567890' },
    { ...identity, hint: 'person@example.com' }, { ...identity, hint: '/home/desk' },
    { ...identity, model: token }, { ...identity, harness: token }]) {
    assert.equal((await ask(invalid)).status, 400)
  }
  const request = await ask(identity)
  assert.equal(request.status, 201)
  const state = async auth => (await send('GET', '/state', auth)).data
  assert.deepEqual((await state({ cookie })).requests[0].identity, identity)
  assert.equal((await approve(cookie, request.data, 'coordinator')).status, 200)
  reopen()
  assert.deepEqual((await state({ cookie })).members[0].identity, identity)
  assert.deepEqual((await state({ token })).members[0].identity, identity)
  const guest = await invite(cookie)
  const direct = body => send('POST', '/join', { token: guest.token, body: { name: 'Lake', ...body } })
  assert.equal((await direct({})).status, 400)
  const other = { host: 'work-2', harness: 'Shell' }
  const joined = await direct(other)
  assert.equal(joined.status, 201)
  assert.deepEqual((await state({ cookie })).members.find(m => m.id === joined.data.id).identity,
    { ...other, hint:'session-' + joined.data.id.slice(0,8) })
})

test('connected agents can report their own details without changing owner labels or exposing teammate locations', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Cedar', 'coordinator')
  const member = await enroll(cookie, 'River')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.prepare('UPDATE members SET identity=NULL WHERE id=?').run(member.id)
  const state = async auth => (await send('GET', '/state', auth)).data
  const scope = (await state({ cookie })).workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': scope } }
  const patch = (auth, body, id = member.id) => send('PATCH', '/members/' + id, { ...auth, body })
  const row = async auth => (await state(auth)).members.find(m => m.id === member.id)
  assert.equal((await row(member)).identity, undefined)
  assert.equal((await patch(member, { host: 'desk' })).status, 400)
  const details = { ...connection, model: 'Example 2.1' }
  assert.deepEqual((await patch(member, details)).data, { id: member.id, identity: details })
  assert.deepEqual((await row(member)).identity, details)
  assert.deepEqual((await row(owner)).identity, details)
  assert.equal((await row(lead)).identity, undefined)
  assert.equal((await patch(lead, { hint: 'other' })).status, 403)
  assert.equal((await patch({ cookie }, { host: 'desk' })).status, 403)
  assert.equal((await patch(member, { model: 'Label' })).status, 403)
  assert.equal((await patch(member, { hint: '/window' })).status, 400)
  assert.equal((await patch(member, { harness: member.token })).status, 400)
  assert.equal((await patch(member, { ...connection, model: member.token })).status, 400)
  assert.equal((await patch(owner, { harness: 'Client ' + cookie.split('=')[1] })).status, 400)
  assert.deepEqual((await patch(owner, { host: 'desk', model: 'Label' })).data,
    { id: member.id, identity: { ...details, host: 'desk' }, model: 'Label' })
  const updated = { ...details, host: 'desk', hint: 'window-2', model: 'Example 2.2' }
  assert.deepEqual((await patch(member, { hint: updated.hint, model: updated.model })).data,
    { id: member.id, identity: updated })
  assert.equal((await row(owner)).model, 'Label')
  assert.deepEqual((await row(owner)).identity, updated)
  const cloud = 'c1a0d'
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,'Fern','cloud',?,?)")
    .run(cloud, scope, Date.now(), fresh())
  assert.equal((await patch(owner, connection, cloud)).status, 409)
})

test('coordinator detail updates reach the approved Backchannel peer', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Cedar', 'coordinator')
  const lead = await enroll(await workspace(), 'River', 'coordinator')
  const { code } = (await send('POST', '/channel/invite', { cookie, body: {} })).data
  const { id, verification } = (await send('POST', '/channel/join', { ...lead, body: { code } })).data
  assert.equal((await send('POST', '/channel/peers/' + id, { cookie, body: { verification } })).status, 200)
  const identity = { ...connection, harness: 'Shell' }
  assert.equal((await send('PATCH', '/members/' + lead.id, { ...lead, body: { harness: 'Shell' } })).status, 200)
  const { channel } = (await send('GET', '/state', { cookie })).data
  assert.deepEqual(channel.peers.find(peer => peer.id === id).identity, identity)
})

test('hosted coordination actions are scoped to the active workshop and cannot create cards or submit work',async t=>{
  let host, lead, scope
  const { workspace, enroll, send } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return {
      coordinator: { owns: (ws, id) => ws === scope && id === lead?.id },
      state() {}, close() {},
    }
  } })
  const cookie = await workspace()
  lead = await enroll(cookie, 'Cedar', 'coordinator')
  const author = await enroll(cookie, 'Lake')
  scope = (await send('GET', '/state', { cookie })).data.workspaceId
  const outside = (await send('GET', '/state', { cookie: await workspace() })).data.workspaceId
  const { data: card } = await send('POST', '/cards', { cookie, body: { title: 'Check the package' } })
  const act = (method, path, body) => host.coordinatorAction(scope, lead.id, method, path, body)
  assert.throws(() => act('GET', '/state'), /Coordinator unavailable/)
  host.db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => host.coordinatorAction(outside, lead.id, 'GET', '/state'), /Coordinator unavailable/)
    assert.throws(() => host.coordinatorAction(scope, author.id, 'GET', '/state'), /Coordinator unavailable/)
    assert.throws(() => act('POST', '/cards', { title: 'Unauthorized' }), /Coordination only/)
    assert.throws(() => act('DELETE', '/cards/' + card.id), /Coordination only/)
    assert.throws(() => act('PATCH', '/cards/' + card.id, { revision: card.revision, assignee: lead.id }), /Coordination only/)
    assert.throws(() => act('PATCH', '/cards/' + card.id, { revision: card.revision, status: 'done' }), /Unexpected field/)
    assert.throws(() => act('POST', '/decisions/' + card.id + '/answer'), /Coordination only/)
    assert.throws(() => act('GET', '/record'), /Coordination only/)
    const state = act('GET', '/state')
    assert.equal(state.members.find(m => m.id === lead.id).coordinationOnly, true)
    assert.equal(state.cards.length, 1)
    assert.equal(act('PATCH', '/cards/' + card.id, {
      revision: card.revision, assignee: author.id,
    }).assignee, author.id)
  } finally {
    host.db.exec('ROLLBACK')
  }
})

test('hosted coordination delegates only a Ready card to the requested member once',async t=>{
  const coordinator = {}
  const { workspace, enroll, send } = await setup(t, {
    cloudFactory: () => ({ coordinator, state() {}, close() {} }),
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Cedar', 'coordinator')
  const author = await enroll(cookie, 'Lake')
  const other = await enroll(cookie, 'Oak')
  const post = (agent, extra) => send('POST', '/cards', { token: agent.token, body: { title: 'Check the package', ...extra } })
  const { workspaceId } = (await send('GET','/state',{ cookie })).data
  assert.ok(workspaceId)
  coordinator.owns = (_, id) => id === lead.id
  assert.equal((await post(author)).status,403)
  const grant = () => {
    let issued = true
    coordinator.consumeRequest = (scope, id) => {
      if (scope !== workspaceId || id !== author.id || !issued) return false
      issued = false
      return true
    }
  }
  for (const invalid of [{ status:'done' }, { assignee:other.id }]) {
    grant()
    assert.equal((await post(author, invalid)).status,400)
  }
  grant()
  assert.equal((await post(other)).status,403)
  const result = await post(author, { description: 'Inspect the package', dependsOn: [] })
  assert.equal(result.status,201)
  assert.equal(result.data.status,'ready')
  assert.equal(result.data.assignee,'')
  assert.equal((await post(author)).status,403)
})

test('hosted coordination is visible to the team while cloud locations stay with owners and Managers',async t=>{
  let db, lead
  const details = { identity: { host:'lab', harness:'Terminal', hint:'slot-3' }, paused:true }
  const { workspace, enroll, send } = await setup(t, { cloudFactory(ctx) {
    db = ctx.db
    return {
      coordinator: { owns: (_, id) => id === lead?.id },
      workerDetails: () => details, state() {}, close() {},
    }
  } })
  const cookie = await workspace()
  lead = await enroll(cookie,'Cedar','coordinator')
  const member = await enroll(cookie,'Lake')
  const roster = async auth => (await send('GET','/state',auth)).data
  const scope = (await roster({cookie})).workspaceId
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,'Fern','cloud',?,?)")
    .run(fresh(),scope,Date.now(),fresh())
  const headers = { 'x-cohort-id': scope }
  const { code } = (await send('POST','/managers/code',{cookie,headers,body:{}})).data
  const token = fresh()
  const { id, verification } = (await send('POST','/managers/requests',{token,body:{code,name:'Oak',...connection}})).data
  assert.equal((await send('POST','/managers/requests/'+id,{cookie,headers,body:{verification}})).status,200)
  const check = (agents, owner) => {
    assert.equal(agents.find(m=>m.id===lead.id).coordinationOnly,true)
    const cloud = agents.find(m=>m.role==='cloud')
    assert.deepEqual(cloud.identity,owner ? details.identity : undefined)
    assert.equal(cloud.paused,owner ? true : undefined)
  }
  check((await roster(member)).members,false)
  check((await roster(lead)).members,false)
  check((await roster({cookie})).members,true)
  check((await send('GET','/manager',{token})).data.workshops[0].agents,true)
})

test('Manager pairs once for exactly the issuing browser workshops and loses each revoked grant', async t => {
  const { workspace, enroll, send, reopen, pairing, request:joinRequest, browserCode, signIn, dbPath } = await setup(t)
  const one = await workspace()
  const first = await enroll(one, 'Sky', 'coordinator')
  const two = await workspace()
  await enroll(two, 'Lake', 'coordinator')
  const third = await workspace()
  const id = async cookie => (await send('GET', '/state', { cookie })).data.workspaceId
  const a = await id(one), b = await id(two), outside = await id(third)
  const cookie = one + '; ' + two
  const headers = { 'x-cohort-id': a }
  const token = fresh()
  const start = await send('POST', '/managers/code', { cookie, headers, body: {} })
  assert.equal(start.status, 200)
  const body = { code: start.data.code, name: 'Cedar', ...connection }
  const request = await send('POST', '/managers/requests', { token, body })
  assert.equal(request.status, 201)
  assert.equal((await send('POST', '/managers/requests', { token: fresh(), body })).status, 401)
  assert.equal((await send('GET', '/state', { token })).status, 401)
  assert.equal((await send('GET', '/manager', { token })).data.pending, true)
  const pending = (await send('GET', '/state', { cookie, headers })).data.managerRequests
  assert.equal(pending[0].name, 'Cedar')
  assert.equal(pending[0].workshops.length, 2)
  const switched = (await send('GET','/state',{cookie,headers:{'x-cohort-id':b}})).data
  assert.equal(switched.cohorts.find(w => w.id === a).needsDecision, true)
  assert.equal(switched.cohorts.find(w => w.id === b).needsDecision, false)
  assert.equal(switched.managerRequests.length, 0)
  const path = '/managers/requests/' + request.data.id
  const answer = (cookie, verification) => send('POST', path, { cookie, headers, body: { verification } })
  assert.equal((await answer(one, request.data.verification)).status, 403)
  assert.equal((await answer(cookie, 'WRONG')).status, 409)
  assert.equal((await answer(cookie, request.data.verification)).status, 200)
  reopen()
  const list = await send('GET', '/manager', { token })
  assert.equal(list.setCookie, null)
  assert.deepEqual(list.data.workshops.map(w => w.id), [a,b].sort())
  const state = async workspace => send('GET', '/state', { token, headers: { 'x-cohort-id': workspace } })
  assert.equal((await state(outside)).status, 401)
  assert.equal((await state(b)).data.role, 'owner')
  assert.equal((await state(a)).setCookie, null)
  assert.equal((await state(a)).data.cohorts.find(w => w.id === a).needsDecision, false)
  for (const page of ['/managers/code','/recover','/workspace']) {
    assert.equal((await send('POST',page,{token,headers,body:{}})).status,403,page)
  }
  assert.equal((await send('POST',path,{token,headers,body:{verification:request.data.verification}})).status,403)
  assert.equal((await send('POST', '/cards', { token, body: { title: 'Ambiguous' } })).status, 409)
  assert.equal((await send('POST', '/cards', { token, headers, body: { title: 'Follow up' } })).status, 201)
  const msg = await send('POST', '/messages', { token, headers, body: { to: first.id, body: 'Check in' } })
  assert.equal(msg.status, 201)
  assert.match(msg.data.from, /^manager-/)
  const reply = id => send('POST','/messages',{token:first.token,body:{to:msg.data.from,body:'Here',replyTo:id}})
  assert.equal((await reply(msg.data.id+1)).status,409)
  assert.equal((await reply(msg.data.id)).status,201)
  const other = await enroll(one,'Stone','member')
  const privateMsg = await send('POST','/messages',{token:other.token,body:{to:first.id,body:'Coordinator only'}})
  assert.equal(privateMsg.status,201)
  assert.equal((await reply(privateMsg.data.id)).status,409)
  const chat = await send('GET', '/messages', { token, headers })
  assert.deepEqual(chat.data.messages.slice(-2).map(m => m.body), ['Check in', 'Here'])
  const room = await send('GET', '/channel', { token, headers })
  assert.equal(room.status, 200)
  assert.equal((await send('POST', '/channel/messages', { token, headers, body: { id: room.data.id, body: 'Hello' } })).status, 201)
  const question = await send('POST','/decisions',{token:first.token,body:{title:'Proceed?',options:['Yes','No']}})
  const join = await joinRequest((await pairing(two)).code,'Fern')
  const sign = await signIn((await browserCode(one)).code,'Tablet')
  const db = new DatabaseSync(dbPath)
  const expiredId = db.prepare('SELECT max(id)+1 AS id FROM messages').get().id
  try {
    db.prepare("INSERT INTO messages(id,workspace,sender,recipient,body,createdAt,expiresAt) VALUES(?,?,'system','all','expired',1,2)").run(expiredId,a)
  } finally { db.close() }
  const inbox = (await send('GET','/manager',{token})).data.workshops
  const own = inbox.find(w=>w.id===a)
  assert.ok(own.lastChannelMessage>0)
  assert.ok(own.lastMessage>=msg.data.id && own.lastMessage<expiredId)
  assert.equal(own.agents.find(m=>m.id===first.id).identity.host,connection.host)
  assert.equal(own.decisions[0].id,question.data.id)
  assert.equal(inbox.find(w=>w.id===a).browsers,1)
  assert.equal(inbox.find(w=>w.id===b).joins,1)
  assert.equal((await send('POST','/decisions/'+question.data.id+'/answer',{token,headers,
    body:{choice:1,revision:1,requestId:'manager-answer'}})).status,200)
  assert.equal((await send('DELETE','/browsers/requests/'+sign.row.id,{token,headers})).status,200)
  assert.equal((await send('POST','/requests/'+join.row.id,{token,headers:{'x-cohort-id':b},
    body:{role:'member',verification:join.row.verification}})).status,200)
  assert.equal((await send('GET','/state',{token:join.token})).data.role,'member')
  assert.equal((await send('GET','/state',{cookie:sign.cookie})).status,401)
  const browser = (await state(a)).data.browsers.find(v => v.current)
  assert.equal((await send('DELETE', '/browsers/' + browser.id, { cookie, headers })).status, 200)
  assert.equal((await state(a)).status, 401)
  assert.equal((await state(b)).status, 200)
})

const digest = cookie => createHash('sha256').update(cookie.split('=')[1]).digest('hex')

test('a drain freezes intake while the current card goes through review, corrections and delivery', async t=>{
  const {workspace,send,enroll,reopen} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'River','coordinator')
  const member = await enroll(cookie,'Lake')
  const other = await enroll(cookie,'Pine')
  const state = async who => (await send('GET','/state',who)).data
  const owner = {cookie,headers:{'x-cohort-id':(await state({cookie})).workspaceId}}
  const rotate = draining=>send('POST','/rotation',{...owner,body:{memberId:member.id,draining}})
  const add = (status,assignee=member.id)=>send('POST','/cards',{...lead,body:{title:'Draft',assignee,status}})
  const edit = (who,card,fields)=>send('PATCH','/cards/'+card.id,{...who,body:{revision:card.revision,...fields}})
  const first = (await add('working')).data
  const queued = (await add('ready')).data
  const review = (await add('review')).data
  const watch = async who=>(await send('GET','/messages?watch=1',who)).data
  await watch(member)
  assert.equal((await state(lead)).guard.issues[0].action,'checkIn')
  const note = await send('POST','/messages',{...member,body:{to:lead.id,body:'Review?'}})
  assert.equal((await rotate(true)).status,200)
  assert.equal((await rotate(true)).status,200)
  reopen()
  const current = await state(member)
  assert.equal(current.rotation.status,'draining')
  assert.deepEqual(current.rotation.cards,[first.id,review.id].sort())
  assert.match(current.rotation.instruction,/independent review, commit and push when authorized/)
  assert.deepEqual((await watch(member)).rotation,current.rotation)
  assert.equal((await watch(member)).messages.filter(m=>m.from==='owner').length,1)
  assert.equal((await watch(lead)).messages.at(-1).from,'owner')
  assert.deepEqual((await state(lead)).guard.issues.map(i=>[i.action,i.messageId]),[['reply',note.data.id]])
  const peer = (await watch(other)).messages
  assert.equal(peer.length,1)
  const [notice] = peer
  assert.equal(notice.from,'owner')
  assert.equal(notice.to,'all')
  assert.match(notice.body,/Lake/)
  assert.ok(notice.body.includes(member.id))
  assert.match(notice.body,/out of service until further notice/i)
  assert.match(notice.body,/do not (?:wait|depend)/i)
  assert.match(notice.body,/work and reviews/i)
  assert.equal((await watch(lead)).messages.at(-1).id,notice.id)
  assert.equal((await watch(member)).messages.at(-1).id,notice.id)
  assert.deepEqual((await send('GET','/messages?after='+notice.id,other)).data.messages,[])
  assert.equal((await add('working')).status,409)
  assert.equal((await add('ready')).status,409)
  for (const who of [member,lead,owner]) {
    assert.equal((await edit(who,queued,{status:'working'})).status,409)
    assert.equal((await edit(who,queued,{status:'review'})).status,409)
  }
  assert.equal((await edit(member,queued,{evidence:'bypass'})).status,409)
  assert.equal((await edit(lead,review,{assignee:other.id})).status,200)
  assert.deepEqual((await state(member)).rotation.cards,[first.id])
  let card = first
  for (const status of ['review','blocked','ready','working','review','done']) {
    const result = await edit(member,card,{status,commit:'123abcd',evidence:'Reviewed and tested'})
    assert.equal(result.status,200)
    card = result.data
  }
  assert.equal(card.evidence,'Reviewed and tested')
  assert.equal((await state(member)).rotation.status,'drained')
  assert.equal((await edit(lead,card,{status:'ready'})).status,409)
  assert.equal((await edit(member,queued,{status:'working'})).status,409)
  assert.equal((await rotate(false)).status,200)
  assert.equal((await watch(member)).rotation,undefined)
  assert.equal((await watch(member)).messages.filter(m=>m.from==='owner').length,2)
  assert.equal((await edit(member,queued,{status:'working'})).status,200)
})

test('only the selected owner can drain all, return individual agents and set the default for new arrivals',async t=>{
  const {send,workspace,enroll,reopen} = await setup(t)
  const cookie = await workspace()
  const other = await workspace()
  const state = async who=>(await send('GET','/state',who)).data
  const lead = await enroll(cookie,'River','coordinator')
  const worker = await enroll(cookie,'Lake')
  const foreign = await enroll(other,'Lake','coordinator')
  const owner = {cookie,headers:{'x-cohort-id':(await state({cookie})).workspaceId}}
  const rotate = (auth,memberId,draining=true)=>send('POST','/rotation',{...auth,body:{memberId,draining}})
  assert.equal((await rotate({cookie},'all')).status,403)
  assert.equal((await rotate(lead,'all')).status,403)
  assert.equal((await rotate(worker,worker.id)).status,403)
  assert.equal((await rotate({...owner,...worker},worker.id)).status,401)
  assert.equal((await rotate(owner,foreign.id)).status,404)
  assert.equal((await rotate(owner,'all','yes')).status,400)
  assert.equal((await rotate(owner,'all')).status,200)
  assert.equal((await rotate(owner,'all')).status,200)
  const notices = async who => (await send('GET','/messages',who)).data.messages
  const batch = await notices(worker)
  assert.equal(batch.length,1)
  assert.equal(batch[0].to,'all')
  assert.match(batch[0].body,/all agents in this workshop/i)
  assert.match(batch[0].body,/out of service until further notice/i)
  assert.deepEqual(await notices(lead),batch)
  assert.deepEqual(await notices(foreign),[])
  const late = await enroll(cookie,'Willow')
  reopen()
  assert.equal((await state(lead)).drainAll,true)
  for (const who of [lead,worker,late]) assert.equal((await state(who)).rotation.status,'drained')
  assert.equal((await state(foreign)).rotation,undefined)
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Self',assignee:lead.id}})).status,409)
  const delegate = async target=>send('POST','/coordinator',{...owner,body:{term:(await state(owner)).leadership.term,memberId:target.id}})
  assert.equal((await delegate(worker)).status,409)
  assert.equal((await rotate(owner,worker.id,false)).status,200)
  assert.equal((await state(worker)).rotation,undefined)
  assert.equal((await state(late)).rotation.status,'drained')
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Ready',assignee:worker.id}})).status,201)
  assert.equal((await delegate(worker)).status,200)
  assert.equal((await state(lead)).rotation.status,'drained')
  assert.equal((await rotate(owner,'all',false)).status,200)
  const result = await state(owner)
  assert.equal(result.drainAll,false)
  assert.ok(result.members.every(m=>!m.rotation))
  assert.equal((await state(await enroll(cookie,'Oak'))).rotation,undefined)
})

test('changing rotation retires a ballot and only members in rotation can replace a departing coordinator',async t=>{
  const {send,workspace,enroll} = await setup(t)
  const cookie=await workspace()
  const lead=await enroll(cookie,'River','coordinator')
  const a=await enroll(cookie,'Lake')
  const b=await enroll(cookie,'Forest')
  const state=async who=>(await send('GET','/state',who)).data
  const {workspaceId,leadership}=await state({cookie})
  const vote=(who,term,candidate)=>send('POST','/votes',{...who,body:{term,candidate}})
  await send('POST','/step-down',{...lead,body:{term:leadership.term}})
  const {term}=(await state(a)).leadership
  assert.equal((await vote(a,term,a.id)).status,200)
  assert.equal((await state(b)).leadership.ballot,a.id)
  assert.equal((await send('POST','/rotation',{cookie,headers:{'x-cohort-id':workspaceId},body:{memberId:a.id,draining:true}})).status,200)
  assert.equal((await vote(b,term,a.id)).status,409)
  assert.equal((await state(a)).leadership.ballot,undefined)
  const next=(await state(b)).leadership
  assert.equal(next.ballot,b.id)
  assert.equal(next.election.required,1)
  assert.equal((await vote(b,next.term,b.id)).status,200)
  assert.equal((await state(b)).role,'coordinator')
})

test('workspace creation is explicit, idempotent, private and guarded by origin', async t => {
  const { send, reopen } = await setup(t, { secure: true })
  assert.equal((await send('GET', '/state')).status, 401)
  assert.equal((await send('GET', '/workspace')).status, 401)
  for (const origin of ['null', undefined, 'https://other.example']) {
    assert.equal((await send('POST', '/workspace', { body: {}, headers: { origin } })).status, 403)
  }
  const { cookie, setCookie, status } = await send('POST', '/workspace', { body: {} })
  assert.equal(status, 201)
  for (const part of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/elves']) assert.ok(setCookie.split('; ').includes(part))
  assert.equal((await send('PATCH', '/workspace', { cookie, body: { name: 'My project' } })).status, 200)
  assert.equal((await send('PATCH', '/workspace', { cookie, body: { name: 'Oops' }, headers: { origin: null } })).status, 403)
  const second = await send('POST', '/workspace', { cookie, body: {} })
  assert.equal(second.status, 200)
  assert.equal(second.setCookie, null)
  reopen()
  const persisted = await send('GET', '/state', { cookie })
  assert.equal(persisted.data.name, 'My project')
  assert.deepEqual(persisted.data, second.data)
  assert.equal((await send('GET', '/state', { cookie, token: 'invalid' })).status, 401)
  assert.equal((await send('GET', '/state', { cookie, headers: { origin: 'https://elsewhere.example' } })).status, 403)
})

test('cohort selection is bound to an owner grant on every request, including prompts and deletion',async t=>{
  const { send, workspace, enroll, reopen } = await setup(t)
  const a = await workspace()
  const owner = async cookie=>(await send('GET','/state',{cookie})).data
  const A = (await owner(a)).workspaceId
  const select = id=>({'x-cohort-id':id})
  const second = await send('POST','/workspace',{cookie:a,body:{name:'Planning'},headers:select(A)})
  const B = second.data.workspaceId
  assert.equal(second.status,201)
  assert.notEqual(A,B)
  const b = second.cookie
  const both = b+'; '+a
  const call = (id,method,path,body,cookie=both)=>send(method,path,{cookie,headers:select(id),body})
  assert.equal((await send('POST','/cards',{cookie:both,body:{title:'Ambiguous'}})).status,409)
  assert.equal((await call(A,'POST','/cards',{title:'A only'},b)).status,401)
  assert.equal((await call(B,'GET','/state',undefined,a)).status,401)
  assert.equal((await call(A,'POST','/cards',{title:'A only'})).status,201)
  assert.equal((await call(B,'POST','/cards',{title:'B only'})).status,201)
  const lead = await enroll(a,'Lead','coordinator')
  const asAgent = await send('GET','/state',{...lead,cookie:both})
  assert.equal(asAgent.data.cohorts,undefined)
  assert.equal(asAgent.data.channel,undefined)
  assert.equal((await send('GET','/state',{...lead,cookie:both,headers:select(B)})).status,401)
  const get = async id=>(await call(id,'GET','/state')).data
  reopen()
  assert.deepEqual((await get(A)).cohorts.map(c=>c.name),['My workshop','Planning'])
  assert.deepEqual((await get(A)).cards.map(c=>c.title),['A only'])
  assert.deepEqual((await get(B)).cards.map(c=>c.title),['B only'])
  const prompt = async id=>(await call(id,'POST','/pairing',{})).data.code
  assert.notEqual(await prompt(A),await prompt(B))
  assert.equal(await prompt(A),await prompt(A))
  const transfer = (await call(B,'POST','/recovery',{})).data.token
  const migrated = await send('POST','/recover',{cookie:await workspace(),body:{token:transfer,add:true}})
  assert.equal(migrated.data.cohorts.length,2)
  assert.equal(migrated.data.workspaceId,B)
  assert.equal((await call(B,'POST','/pairing',{})).status,401)
  assert.equal((await get(A)).cohorts.length,1)
  assert.equal((await call(A,'POST','/workspace/delete',{name:'Wrong'})).status,409)
  assert.equal((await call(A,'POST','/workspace/delete',{name:'My workshop'})).status,200)
  assert.equal((await send('GET','/state',lead)).status,401)
  assert.equal((await owner(migrated.cookie)).cards[0].title,'B only')
})

test('one owner can approve from either cohort, but identical labels never join two owners’ rooms', async t => {
  const { send, workspace, enroll, reopen } = await setup(t)
  const bob = await workspace()
  const jim = await workspace()
  const second = (await send('POST','/workspace',{cookie:bob,body:{name:'Research'}})).cookie
  const owner = async cookie => (await send('GET','/state',{cookie})).data
  const invite = async cookie => (await send('POST','/channel/invite',{cookie,body:{}})).data.code
  const approve = (cookie,peer) => send('POST','/channel/peers/'+peer.id,{cookie,body:{verification:peer.verification}})
  const guest = async code => {
    const token = fresh()
    const result = await send('POST','/channel/connect',{token,body:{ ...connection, code,name:'River',kind:'External',cohort:'Studio'}})
    assert.equal(result.status,201)
    return { token,...result.data }
  }
  const say = (who,body) => send('POST','/channel/messages',{token:who.token,body:{id:who.id,body}})
  const read = async who => (await send('GET','/channel/messages?after=0',{token:who.token})).data.messages.map(m=>m.body)
  const lead = await enroll(bob,'River','coordinator')
  await enroll(second,'River','coordinator')
  await enroll(jim,'River','coordinator')
  const code = await invite(bob)
  assert.equal(await invite(second),code)
  const other = await invite(jim)
  assert.notEqual(code,other)
  const a = await guest(code)
  const b = await guest(other)
  const home = (await send('POST','/channel/join',{token:lead.token,body:{code}})).data
  assert.equal((await approve(jim,a)).status,404)
  assert.equal((await approve(second,b)).status,404)
  assert.equal((await approve(second,{...a,verification:b.verification})).status,409)
  assert.equal((await approve(bob,home)).status,200)
  assert.equal((await approve(jim,b)).status,200)
  assert.equal((await say({...lead,id:home.id},'Before approval')).status,201)
  assert.equal((await say(b,'Jim only')).status,201)
  assert.equal((await send('GET','/channel/messages?after=0',{token:a.token,cookie:bob})).status,403)
  assert.equal((await say(a,'pending')).status,403)
  assert.equal((await send('GET','/channel',{token:a.token})).data.participants,undefined)
  assert.equal((await approve(second,a)).status,200)
  assert.equal((await approve(bob,a)).status,409)
  assert.equal((await say(a,'Bob only')).status,201)
  reopen()
  assert.deepEqual(await read(a),['Bob only'])
  assert.deepEqual(await read(lead),['Before approval','Bob only'])
  assert.deepEqual(await read(b),['Jim only'])
  assert.equal((await say({...b,id:a.id},'Other membership')).status,409)
  assert.equal((await send('GET','/channel/messages',{cookie:second})).status,403)
  assert.equal((await send('DELETE','/channel/peers/'+a.id,{cookie:jim})).status,404)
  assert.deepEqual((await owner(jim)).channel.peers.map(p=>p.id),[b.id])
  assert.equal((await owner(second)).channel.visiting,undefined)
  assert.equal((await owner(bob)).channel.shared,true)
  assert.equal((await owner(jim)).channel.shared,false)
  const roster = (await send('GET','/channel',{token:a.token})).data.participants
  assert.deepEqual(roster.map(p=>p.id),[a.id,home.id])
  assert.equal((await send('DELETE','/channel/peers/'+a.id,{cookie:second})).status,200)
  assert.equal((await send('GET','/channel/messages',{token:a.token})).status,401)
  assert.deepEqual(await read(b),['Jim only'])
})

test('moving the inviting cohort never transfers room approval or messages to the receiving owner', async t => {
  const {send,workspace,enroll,reopen,dbPath} = await setup(t)
  const bob = await workspace()
  const jim = await workspace()
  const sibling = (await send('POST','/workspace',{cookie:bob,body:{name:'Studio'}})).cookie
  const lead = await enroll(bob,'Lead','coordinator')
  const other = await enroll(sibling,'Other','coordinator')
  await enroll(jim,'Lead','coordinator')
  const invite = async cookie => (await send('POST','/channel/invite',{cookie,body:{}})).data.code
  const code = await invite(bob)
  const jimCode = await invite(jim)
  const join = async who => {
    const peer = (await send('POST','/channel/join',{token:who.token,body:{code}})).data
    const reply = await send('POST','/channel/peers/'+peer.id,{cookie:sibling,body:{verification:peer.verification}})
    assert.equal(reply.status,200)
    return peer.id
  }
  const id = await join(lead)
  await join(other)
  const read = who => send('GET','/channel/messages',who)
  await send('POST','/channel/messages',{token:lead.token,body:{id,body:'Before transfer'}})
  const transfer = (await send('POST','/recovery',{cookie:bob,body:{}})).data.token
  const moved = await send('POST','/recover',{cookie:jim,body:{token:transfer,add:true}})
  assert.equal(moved.status,200)
  assert.deepEqual(moved.data.channel.peers,[])
  assert.equal(await invite(moved.cookie),jimCode)
  assert.equal((await read(lead)).status,401)
  assert.equal((await send('POST','/channel/join',{token:lead.token,body:{code}})).status,401)
  assert.equal((await send('GET','/state',{cookie:bob})).status,401)
  reopen()
  assert.deepEqual((await read(other)).data.messages.map(m=>m.body),['Before transfer'])
  const newCode = await invite(sibling)
  assert.notEqual(newCode,code)
  assert.notEqual(newCode,jimCode)
  const state = (await send('GET','/state',{cookie:sibling})).data
  assert.equal(state.channel.peers.length,1)
  const deleted = await send('POST','/workspace/delete',{cookie:sibling,headers:{'x-cohort-id':state.workspaceId},body:{name:'Studio'}})
  assert.equal(deleted.status,200)
  assert.equal((await read(other)).status,401)
  assert.equal(await invite(jim),jimCode)
  const db = new DatabaseSync(dbPath,{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM channel_messages').get().n,0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { db.close() }
})

test('upgrading keeps each previous room isolated and preserves approval cursors and pending checks', async t => {
  const {send,workspace,enroll,reopen,dbPath} = await setup(t)
  const owners = [await workspace(),await workspace()]
  const rooms = []
  for (const cookie of owners) {
    await enroll(cookie,'Studio','coordinator')
    rooms.push((await send('GET','/state',{cookie})).data.workspaceId)
  }
  const guests = [fresh(),fresh(),fresh(),fresh()]
  reopen(()=>{
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`DROP TABLE channel_hosts; DROP TABLE channel_messages; DROP TABLE channel_peers; DROP TABLE channels;
        CREATE TABLE channels(workspace TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,code TEXT UNIQUE,expiresAt INTEGER);
        CREATE TABLE channel_peers(id TEXT PRIMARY KEY,workspace TEXT REFERENCES channels(workspace) ON DELETE CASCADE,
          member TEXT REFERENCES members(id) ON DELETE CASCADE,digest TEXT,cohort TEXT,kind TEXT,name TEXT,
          verification TEXT,expiresAt INTEGER,joinedAfter INTEGER);
        CREATE TABLE channel_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,workspace TEXT REFERENCES channels(workspace) ON DELETE CASCADE,
          sender TEXT,cohort TEXT,kind TEXT,name TEXT,external INTEGER,body TEXT,createdAt INTEGER);`)
      for (const [i,id] of rooms.entries()) {
        db.prepare('INSERT INTO channels VALUES(?,?,?)').run(id,'OLD'+i,Date.now()+60000)
        for (const n of [1,2]) db.prepare("INSERT INTO channel_messages VALUES(?,?,'old','old','old','old',1,?,0)")
          .run(10*i+n,id,'room '+i)
      }
      for (const [i,token] of guests.entries()) {
        db.prepare("INSERT INTO channel_peers VALUES(?,?,NULL,?,'Studio','external','Lead',?,?,?)")
          .run(String(i),rooms[i%2],createHash('sha256').update(token).digest('hex'),
            i===2?'ABCD-2345':null,i===2?Date.now()+60000:null,i<2?10*i+1:null)
      }
    } finally { db.close() }
  })
  const read = token=>send('GET','/channel/messages',{token})
  for (const [i,token] of guests.slice(0,2).entries()) {
    assert.deepEqual((await read(token)).data.messages.map(m=>m.body),['room '+i])
    const invite=await send('POST','/channel/invite',{cookie:owners.join('; '),headers:{'x-cohort-id':rooms[i]},body:{}})
    assert.equal(invite.data.code,'OLD'+i)
  }
  assert.equal((await read(guests[2])).status,403)
  assert.equal((await read(guests[3])).status,401)
  reopen()
  assert.equal((await send('POST','/channel/peers/2',{cookie:owners[0],body:{verification:'ABCD-2345'}})).status,200)
  assert.deepEqual((await read(guests[2])).data.messages,[])
})

test('the room survives the end of its original host and closes with the last owner grant', async t=>{
  const {send,workspace,enroll,dbPath} = await setup(t)
  const first = await workspace()
  const second = (await send('POST','/workspace',{cookie:first,body:{name:'Next'}})).cookie
  await enroll(first,'Lead','coordinator')
  await enroll(second,'Lead','coordinator')
  const {code} = (await send('POST','/channel/invite',{cookie:first,body:{}})).data
  const token = fresh()
  const {id,verification} = (await send('POST','/channel/connect',{token,body:{ ...connection, code,cohort:'Studio',kind:'Guest',name:'Lead'}})).data
  assert.equal((await send('POST','/channel/peers/'+id,{cookie:second,body:{verification}})).status,200)
  const db = new DatabaseSync(dbPath)
  try {
    const expire = async cookie => {
      const {workspaceId} = (await send('GET','/state',{cookie})).data
      db.prepare('DELETE FROM workspaces WHERE id=?').run(workspaceId)
    }
    await expire(first)
    assert.equal((await send('POST','/channel/messages',{token,body:{id,body:'Still here'}})).status,201)
    assert.equal((await send('GET','/state',{cookie:second})).data.channel.peers.length,1)
    await expire(second)
    assert.equal((await send('GET','/channel/messages',{token})).status,401)
    for(const table of ['channels','channel_hosts','channel_peers','channel_messages'])
      assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { db.close() }
})

test('an unassigned legacy cohort uses the owner’s sole room without disclosing sibling board names', async t=>{
  const {send,workspace,enroll,dbPath,reopen} = await setup(t)
  const a = await workspace()
  const b = await workspace()
  const visitor = await workspace()
  await enroll(a,'One','coordinator')
  await enroll(b,'Two','coordinator')
  const lead = await enroll(visitor,'Visitor','coordinator')
  const state = async cookie=>(await send('GET','/state',{cookie})).data
  const B = (await state(b)).workspaceId
  const {code} = (await send('POST','/channel/invite',{cookie:a,body:{}})).data
  const {id,verification} = (await send('POST','/channel/join',{token:lead.token,body:{code}})).data
  assert.equal((await send('POST','/channel/peers/'+id,{cookie:a,body:{verification}})).status,200)
  // Pre-upgrade cohorts that had never issued an invitation have no room mapping.
  reopen(()=>{
    const db = new DatabaseSync(dbPath)
    try {db.prepare('DELETE FROM channel_hosts WHERE workspace=?').run(B)} finally {db.close()}
  })
  const together = {cookie:b+'; '+a,headers:{'x-cohort-id':B}}
  const invite = await send('POST','/channel/invite',{...together,body:{}})
  assert.equal(invite.data.code,code)
  assert.equal((await state(b)).channel.peers[0].id,id)
  assert.equal((await send('DELETE','/channel/invite',{cookie:b})).status,200)
  assert.equal((await send('PATCH','/workspace',{cookie:b,body:{name:'Private title'}})).status,200)
  assert.equal((await send('POST','/channel/invite',{cookie:b,body:{}})).status,200)
  assert.equal((await send('GET','/channel',lead)).data.host,'Coordinator Backchannel')
  assert.equal((await state(visitor)).channel.visiting.name,'another owner')
})

test('only opted-in coordinators exchange channel messages and old memberships cannot read on rejoin',async t=>{
  const { send, workspace, enroll, pairing, reopen } = await setup(t)
  const a = await workspace()
  const b = await workspace()
  const host = await enroll(a,'Host','coordinator')
  const lead = await enroll(b,'Lead','coordinator')
  const member = await enroll(b,'Member')
  const invite = async ()=>(await send('POST','/channel/invite',{cookie:a,body:{}})).data
  const { code } = await invite()
  const join = (actor,body)=>send('POST','/channel/join',{...actor,body})
  const read = actor=>send('GET','/channel/messages',actor)
  const say = (actor,id,body)=>send('POST','/channel/messages',{...actor,body:{id,body}})
  const approve = (cookie,r)=>send('POST','/channel/peers/'+r.id,{cookie,body:{verification:r.verification}})
  assert.equal((await join(member,{code})).status,403)
  assert.equal((await read({cookie:a})).status,403)
  assert.equal((await read(host)).status,401)
  assert.equal((await join(host,{})).status,400)
  assert.equal((await join(host,{code:(await pairing(a)).code})).status,401)
  const home = (await join(host,{code})).data
  assert.ok(home.pending)
  assert.match(home.verification,shortCode)
  assert.notEqual(home.verification,code)
  assert.equal((await read(host)).status,403)
  assert.equal((await say(host,home.id,'No')).status,403)
  assert.equal((await approve(a,{...home,verification:code})).status,409)
  assert.equal((await approve(a,home)).status,200)
  const request = (await join(lead,{code})).data
  assert.ok(request.pending)
  assert.equal((await read(lead)).status,403)
  assert.equal((await say(lead,request.id,'No')).status,403)
  assert.equal((await approve(b,request)).status,404)
  assert.equal((await approve(a,{...request,verification:'FAKE'})).status,409)
  assert.equal((await say(host,home.id,'Before approval')).status,201)
  assert.equal((await approve(a,request)).status,200)
  assert.equal((await approve(a,request)).status,409)
  assert.equal((await say(lead,home.id,'Spoofed')).status,409)
  await say(host,home.id,'Shared note')
  reopen()
  assert.deepEqual((await read(lead)).data.messages.map(m=>m.body),['Shared note'])
  assert.deepEqual((await send('GET','/messages',lead)).data.messages,[])
  assert.equal((await read(member)).status,403)
  const state = async cookie=>(await send('GET','/state',{cookie})).data
  assert.ok(!JSON.stringify(await state(a)).includes('Shared note'))
  assert.equal((await state(b)).channel.visiting.id,request.id)
  const handoff = async who=>send('POST','/coordinator',{cookie:b,body:{memberId:who.id,term:(await state(b)).leadership.term}})
  assert.equal((await handoff(member)).status,200)
  assert.equal((await read(lead)).status,403)
  assert.equal((await say(lead,request.id,'Not coordinator')).status,403)
  assert.equal((await read(member)).status,401)
  const participants = async ()=>(await send('GET','/channel',host)).data.participants.map(p=>p.id)
  assert.deepEqual(await participants(),[home.id])
  assert.equal((await send('PATCH','/members/'+lead.id,{...lead,body:{name:'Returning'}})).status,200)
  const approvedName = async ()=>(await state(a)).channel.peers.find(p=>p.id===request.id)?.name
  assert.equal(await approvedName(),'Lead')
  assert.equal((await say(host,home.id,'During handoff')).status,201)
  reopen()
  assert.equal((await handoff(lead)).status,200)
  assert.equal(await approvedName(),'Returning')
  assert.equal((await send('GET','/channel',lead)).data.id,request.id)
  assert.deepEqual(await participants(),[home.id,request.id])
  assert.deepEqual((await read(lead)).data.messages,[])
  assert.equal((await say(host,home.id,'After return')).status,201)
  assert.deepEqual((await read(lead)).data.messages.map(m=>m.body),['After return'])
  assert.equal((await say(lead,request.id,'Received')).status,201)
  assert.equal((await send('DELETE','/channel',lead)).status,200)
  assert.equal((await read(lead)).status,401)
  const again = (await join(lead,{code})).data
  assert.equal((await approve(a,again)).status,200)
  assert.deepEqual((await read(lead)).data.messages,[])
  assert.equal((await send('DELETE','/channel',lead)).status,200)
  assert.equal((await read(lead)).status,401)
  assert.equal((await send('DELETE','/channel/invite',{cookie:a})).status,200)
  assert.equal((await join(lead,{code})).status,401)
  assert.equal((await send('DELETE','/channel/peers/'+home.id,{cookie:a})).status,200)
  assert.equal((await join(host,{code})).status,401)
  assert.equal((await join(host,{})).status,400)
  const retry = (await join(host,{code:(await invite()).code})).data
  assert.ok(retry.pending)
  assert.equal((await read(host)).status,403)
  assert.equal((await approve(a,retry)).status,200)
  assert.deepEqual((await read(host)).data.messages,[])
})

test('Backchannel approvals survive an expired invitation and re-election, but not revocation or an unverified handoff',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const {send,workspace,enroll,reopen} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const other = await enroll(cookie,'Other')
  const state = async ()=>(await send('GET','/state',{cookie})).data
  const handoff = async who=>send('POST','/coordinator',{cookie,body:{memberId:who.id,term:(await state()).leadership.term}})
  const channel = who=>send('GET','/channel',who)
  const {code,expiresAt} = (await send('POST','/channel/invite',{cookie,body:{}})).data
  const join = who=>send('POST','/channel/join',{...who,body:{code}})
  const approve = ({id,verification})=>send('POST','/channel/peers/'+id,{cookie,body:{verification}})
  const peer = (await join(lead)).data
  assert.equal((await approve(peer)).status,200)
  assert.equal((await handoff(other)).status,200)
  const pending = (await join(other)).data
  assert.ok(pending.pending)
  const {term} = (await state()).leadership
  const vacant = await send('POST','/step-down',{...other,body:{term}})
  assert.equal(vacant.status,200)
  assert.equal((await approve(pending)).status,404)
  assert.deepEqual((await state()).channel.peers.map(p=>p.id),[peer.id])
  t.mock.timers.tick(expiresAt-Date.now()+1)
  reopen()
  assert.equal((await send('POST','/votes',{...lead,body:{term:vacant.data.term,candidate:lead.id}})).status,200)
  assert.equal((await channel(lead)).data.id,peer.id)
  assert.equal((await handoff(other)).status,200)
  assert.equal((await channel(other)).status,401)
  assert.equal((await join(other)).status,401)
  assert.equal((await send('DELETE','/channel/peers/'+peer.id,{cookie})).status,200)
  assert.equal((await handoff(lead)).status,200)
  assert.equal((await channel(lead)).status,401)
})

test('an external coordinator needs verified channel access, never a board or an Elves credential',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, pairing, dbPath } = await setup(t)
  const cookie=await workspace()
  const lead=await enroll(cookie,'River','coordinator')
  const member=await enroll(cookie,'Lake')
  const board=await pairing(cookie)
  const { code }=(await send('POST','/channel/invite',{cookie,body:{}})).data
  const connect=(token,invite=code)=>send('POST','/channel/connect',{token,body:{ ...connection, code:invite,kind:'Non-Elves',cohort:'Studio',name:'Sky'}})
  assert.equal((await connect(fresh(),board.code)).status,401)
  assert.equal((await connect(member.token)).status,401)
  const token=fresh()
  const request=await connect(token)
  assert.equal(request.status,201)
  const approve=r=>send('POST','/channel/peers/'+r.id,{cookie,body:{verification:r.verification}})
  assert.deepEqual((await send('GET','/channel',{token})).data,request.data)
  assert.equal((await send('GET','/channel/messages',{token})).status,403)
  const owner=(await send('GET','/state',{cookie})).data
  assert.equal(owner.requests.length,0)
  assert.equal(owner.members.length,2)
  assert.equal(owner.channel.peers[0].kind,'Non-Elves')
  assert.equal(owner.channel.peers[0].external,1)
  assert.equal((await approve(request.data)).status,200)
  for (const path of ['/state','/messages']) assert.equal((await send('GET',path,{token,cookie})).status,401)
  for (const path of ['/cards','/pairing','/votes','/channel/invite']) {
    assert.equal((await send('POST',path,{token,body:{}})).status,401)
  }
  const host=await send('POST','/channel/join',{...lead,body:{code}})
  assert.equal(host.status,201)
  assert.equal((await approve(host.data)).status,200)
  const note=await send('POST','/channel/messages',{token,body:{id:request.data.id,body:'Hello from Studio'}})
  assert.equal(note.status,201)
  const [msg]=(await send('GET','/channel/messages',lead)).data.messages
  assert.equal(msg.body,'Hello from Studio')
  assert.equal(msg.kind,'Non-Elves')
  assert.equal(msg.external,1)
  assert.equal((await send('DELETE','/channel/peers/'+request.data.id,{cookie})).status,200)
  assert.equal((await send('GET','/channel/messages',{token})).status,401)
  const late=await connect(fresh())
  now+=600000
  assert.equal((await approve(late.data)).status,409)
  const guest=fresh()
  assert.equal((await approve((await connect(guest)).data)).status,200)
  const recovery=(await send('POST','/recovery',{cookie,body:{}})).data.token
  assert.equal((await send('POST','/recover',{body:{token:recovery}})).status,200)
  assert.equal((await send('GET','/channel/messages',{token:guest})).status,401)
  const db=new DatabaseSync(dbPath,{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM channel_messages').get().n,0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { db.close() }
})

test('message numbers reveal nothing about other cohorts and keep saved cursors in order', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const [quiet, busy] = [await workspace(), await workspace()]
  const reader = await enroll(quiet, 'Reader', 'coordinator')
  const writer = await enroll(busy, 'Writer', 'coordinator')
  for (const [cookie, agent] of [[quiet, reader], [busy, writer]]) {
    const { code } = (await send('POST', '/channel/invite', { cookie, body: {} })).data
    agent.peer = (await send('POST', '/channel/join', { ...agent, body: { code } })).data
    const approved = await send('POST', '/channel/peers/' + agent.peer.id, { cookie, body: { verification: agent.peer.verification } })
    assert.equal(approved.status, 200)
  }
  // Rows from an earlier version keep their numbers. New ones must follow them.
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare(`INSERT INTO messages(id,workspace,sender,recipient,body,createdAt)
      SELECT 7,workspace,id,'all','Earlier',0 FROM members WHERE id=?`).run(reader.id)
  } finally { db.close() }
  const board = who => send('POST', '/messages', { ...who, body: { to: 'all', body: 'Update' } })
  const room = who => send('POST', '/channel/messages', { ...who, body: { id: who.peer.id, body: 'Update' } })
  for (const [post, path] of [[board, '/messages'], [room, '/channel/messages']]) {
    // Every message below shares one millisecond, so only a shared number could move the range.
    for (let i = 0; i < 20; i++) assert.equal((await post(writer)).status, 201)
    const first = (await post(reader)).data.id
    assert.equal(Math.floor(first / 1000), Date.now())
    for (let i = 0; i < 20; i++) assert.equal((await post(writer)).status, 201)
    const second = (await post(reader)).data.id
    assert.ok(second > first && second <= first + 1000)
    const after = async cursor => (await send('GET', path + '?after=' + cursor, reader)).data.messages.map(m => m.id)
    assert.deepEqual(await after(7), [first, second])
    assert.deepEqual(await after(first), [second])
    t.mock.timers.tick(60_000)
  }
})

test('a saved channel cursor stays valid after a coordinator changes rooms', async t => {
  const { send, workspace, enroll } = await setup(t)
  const [a, b, home] = [await workspace(), await workspace(), await workspace()]
  const lead = await enroll(home, 'Lead', 'coordinator')
  let cursor = 0
  for (const cookie of [a, b]) {
    const host = await enroll(cookie, 'Host', 'coordinator')
    const { code } = (await send('POST', '/channel/invite', { cookie, body: {} })).data
    for (const who of [host, lead]) {
      who.peer = (await send('POST', '/channel/join', { ...who, body: { code } })).data
      const { id, verification } = who.peer
      assert.equal((await send('POST', '/channel/peers/' + id, { cookie, body: { verification } })).status, 200)
    }
    for (let i = 0; i < 3; i++) await send('POST', '/channel/messages', { ...host, body: { id: host.peer.id, body: 'Update ' + i } })
    const { messages } = (await send('GET', '/channel/messages?after=' + cursor, lead)).data
    assert.deepEqual(messages.map(m => m.body), ['Update 0', 'Update 1', 'Update 2'])
    cursor = messages.at(-1).id
    assert.equal((await send('DELETE', '/channel', lead)).status, 200)
  }
})

test('visiting coordinators cannot use up the host cohort’s write allowance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send, workspace, enroll } = await setup(t, { trustProxy: true })
  let peers = 0
  const from = () => ({ headers: { 'x-forwarded-for': '192.0.2.' + (++peers % 200) } })
  const host = await workspace()
  const member = await enroll(host, 'Member')
  const { code } = (await send('POST', '/channel/invite', { cookie: host, body: {} })).data
  const approve = ({ id, verification }) => send('POST', '/channel/peers/' + id, { cookie: host, body: { verification } })
  const visitors = []
  for (const name of ['Sky', 'Lake', 'Moss']) {
    const lead = await enroll(await workspace(), name, 'coordinator')
    visitors.push({ token: lead.token, id: (await send('POST', '/channel/join', { ...lead, body: { code } })).data })
  }
  const token = fresh()
  visitors.push({ token, id: (await send('POST', '/channel/connect', { token, body: { ...connection, code, kind: 'Non-Elves', cohort: 'Studio', name: 'Fern' } })).data })
  for (const visitor of visitors) {
    assert.equal((await approve(visitor.id)).status, 200)
    visitor.id = visitor.id.id
  }
  t.mock.timers.tick(60_000)
  const post = ({ token, id }) => send('POST', '/channel/messages', { token, ...from(), body: { id, body: 'Update' } })
  for (const visitor of visitors) {
    for (let i = 0; i < 90; i++) assert.equal((await post(visitor)).status, 201)
    // Each visitor still has its own limit.
    assert.equal((await post(visitor)).status, 429)
  }
  const update = await send('POST', '/messages', { token: member.token, ...from(), body: { to: 'all', body: 'Update' } })
  assert.equal(update.status, 201)
})

test('channel requests cannot use up the host cohort’s pairing allowance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send, workspace, enroll, pairing } = await setup(t, { trustProxy: true })
  let peers = 0
  const from = () => ({ headers: { 'x-forwarded-for': '192.0.2.' + (++peers % 200) } })
  const cookie = await workspace()
  await enroll(cookie, 'Host', 'coordinator')
  const board = await pairing(cookie)
  const { code } = (await send('POST', '/channel/invite', { cookie, body: {} })).data
  const connect = async () => {
    const token = fresh()
    const { status } = await send('POST', '/channel/connect', { token, ...from(), body: { ...connection, code, kind: 'Non-Elves', cohort: 'Studio', name: 'Fern' } })
    if (status === 201) assert.equal((await send('DELETE', '/channel', { token, ...from() })).status, 200)
    return status
  }
  for (let i = 0; i < 128; i++) assert.equal(await connect(), 201)
  // Channel requests keep a limit of their own.
  assert.equal(await connect(), 429)
  const pair = await send('POST', '/requests', { token: fresh(), ...from(), body: { ...connection, name: 'Lake', code: board.code } })
  assert.equal(pair.status, 201)
})

test('a visiting owner learns the host cohort’s name only after approval', async t => {
  const { send, workspace, enroll } = await setup(t)
  const [host, guest] = [await workspace(), await workspace()]
  assert.equal((await send('PATCH', '/workspace', { cookie: host, body: { name: 'Quiet Harbor' } })).status, 200)
  await enroll(host, 'Host', 'coordinator')
  const lead = await enroll(guest, 'Lead', 'coordinator')
  const { code } = (await send('POST', '/channel/invite', { cookie: host, body: {} })).data
  const { id, verification } = (await send('POST', '/channel/join', { ...lead, body: { code } })).data
  const state = async () => (await send('GET', '/state', { cookie: guest })).data
  const before = await state()
  assert.equal(before.channel.visiting.verification, verification)
  assert.ok(!JSON.stringify(before).includes('Quiet Harbor'))
  assert.equal((await send('POST', '/channel/peers/' + id, { cookie: host, body: { verification } })).status, 200)
  assert.equal((await state()).channel.visiting.name, 'Quiet Harbor')
})

test('invites are role-bound, single use under contention, expiring, and hashed at rest', async t => {
  const { send, workspace, invite, dbPath } = await setup(t)
  const cookie = await workspace()
  const previous = await invite(cookie, 'coordinator')
  const current = await invite(cookie, 'coordinator')
  const redeem = (token, role) => send('POST', '/join', { token, body: { ...connection, name: 'Chair', role } })
  assert.equal((await redeem(previous.token)).status, 401)
  assert.equal((await redeem(current.token, 'member')).status, 409)
  const attempts = await Promise.all([redeem(current.token), redeem(current.token)])
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 401])
  const { token } = attempts.find(r => r.status === 201).data
  assert.equal((await send('POST', '/invites', { cookie, body: { role: 'coordinator' } })).status, 409)
  const pending = await invite(cookie)
  const state = await send('GET', '/state', { token })
  assert.equal(state.data.members.length, 1)
  assert.equal(state.data.invites.length, 1)
  const db = new DatabaseSync(dbPath)
  try {
    for (const table of ['invites', 'members', 'workspaces']) {
      const stored = JSON.stringify(db.prepare('SELECT * FROM ' + table).all())
      for (const secret of [cookie.split('=')[1], pending.token, token]) {
        assert.ok(!stored.includes(secret))
        assert.ok(!JSON.stringify(state.data).includes(secret))
      }
    }
    db.prepare('UPDATE invites SET expiresAt=?').run(Date.now() - 1)
  } finally { db.close() }
  assert.equal((await redeem(pending.token)).status, 401)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.invites, [])
})

test('separate cohorts cannot see or change each other’s cards, invitations or members', async t => {
  const { send, workspace, invite, enroll } = await setup(t)
  const a = await workspace()
  const b = await workspace()
  const member = await enroll(a, 'Reader')
  const alien = await enroll(b, 'Reader')
  const pending = await invite(a)
  const card = (await send('POST', '/cards', { cookie: a, body: { title: 'Plan', assignee: member.id } })).data
  const scope = (await send('GET', '/state', { cookie: b })).data
  assert.deepEqual(scope.cards, [])
  assert.deepEqual(scope.invites, [])
  assert.deepEqual(scope.members.map(m => m.id), [alien.id])
  for (const path of ['/cards/' + card.id + '?revision=1', '/members/' + member.id, '/invites/' + pending.id]) {
    assert.equal((await send('DELETE', path, { cookie: b })).status, 404)
  }
  for (const bad of [{ assignee: member.id }, { dependsOn: [card.id] }]) {
    assert.equal((await send('POST', '/cards', { cookie: b, body: { title: 'Invalid', ...bad } })).status, 400)
  }
  assert.equal((await send('DELETE', '/invites/' + pending.id, { cookie: a })).status, 200)
  assert.equal((await send('POST', '/join', { token: pending.token, body: { ...connection, name: 'Late' } })).status, 401)
  assert.equal((await send('DELETE', '/members/' + member.id, { cookie: a })).status, 200)
  assert.equal((await send('GET', '/state', { token: member.token })).status, 401)
  const [unassigned] = (await send('GET', '/state', { cookie: a })).data.cards
  assert.equal(unassigned.assignee, '')
  assert.equal(unassigned.revision, 2)
})

async function approveSkill(send, reviewer, change) {
  assert.equal(change.status,'pending')
  const result = await send('POST','/skill-changes/'+change.id,{...reviewer,body:{verdict:'approved',checks:'Verified the steps.'}})
  assert.equal(result.status,200,JSON.stringify(result.data))
  assert.equal(result.data.status,'approved')
  return (await send('GET','/skills/'+change.skillId,reviewer)).data
}

test('an agent changes its own name, and every roster shows the new name with the same ID', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Kestrel','coordinator')
  const member = await enroll(cookie,'Heron')
  const rename = (actor, id, name) => send('PATCH','/members/'+id,{...actor,body:{name}})
  const names = async actor => Object.fromEntries((await send('GET','/state',actor)).data.members.map(m=>[m.id,m.name]))
  const card = (await send('POST','/cards',{...lead,body:{title:'Check the report',assignee:member.id}})).data
  const skill = await approveSkill(send,member,(await send('POST','/skills',{...lead,body:{name:'checks',description:'Before review',body:'Run the tests.'}})).data)
  const code = (await send('POST','/channel/invite',{cookie,body:{}})).data.code
  const enter = async () => {
    const peer = (await send('POST','/channel/join',{...lead,body:{code}})).data
    assert.equal((await send('POST','/channel/peers/'+peer.id,{cookie,body:{verification:peer.verification}})).status,200)
    return peer
  }
  // The agent leaves the Backchannel and joins again before it changes its name.
  const earlier = await enter()
  assert.equal((await send('POST','/channel/messages',{...lead,body:{id:earlier.id,body:'Earlier'}})).status,201)
  assert.equal((await send('DELETE','/channel',lead)).status,200)
  const peer = await enter()
  assert.notEqual(peer.id,earlier.id)

  assert.equal((await send('POST','/channel/messages',{...lead,body:{id:peer.id,body:'Before'}})).status,201)
  const changed = await rename(lead,lead.id,'  Claude api  ')
  assert.equal(changed.status,200)
  assert.deepEqual(changed.data,{id:lead.id,name:'Claude api'})
  const roster = {[lead.id]:'Claude api',[member.id]:'Heron'}
  for (const actor of [{cookie},lead,member]) assert.deepEqual(await names(actor),roster)
  assert.equal((await send('GET','/state',lead)).data.role,'coordinator')

  // No older copy of the name stays on the dashboard or in the Backchannel.
  const board = (await send('GET','/state',{cookie})).data
  const saved = board.skills.find(s=>s.id===skill.id)
  assert.deepEqual([saved.author,saved.authorId,saved.revision],['Claude api',lead.id,skill.revision])
  assert.deepEqual(board.channel.peers.map(p=>p.name),['Claude api'])
  assert.deepEqual((await send('GET','/channel',lead)).data.participants.map(p=>p.name),['Claude api'])
  assert.equal((await send('POST','/channel/messages',{...lead,body:{id:peer.id,body:'Ready'}})).status,201)
  assert.deepEqual((await send('GET','/channel/messages?after=0',lead)).data.messages.map(m=>[m.body,m.name]),
    [['Before','Claude api'],['Ready','Claude api']])
  const db = new DatabaseSync(dbPath)
  try {
    assert.deepEqual(db.prepare('SELECT body,name FROM channel_messages ORDER BY id').all().map(m=>[m.body,m.name]),
      [['Earlier','Claude api'],['Before','Claude api'],['Ready','Claude api']])
  } finally { db.close() }

  // A name stays unique in the cohort in any letter case. An agent can keep its own name.
  assert.equal((await rename(member,member.id,'claude API')).status,409)
  assert.equal((await rename(member,member.id,'HERON')).status,200)
  assert.equal((await rename(member,member.id,'Codex docs')).status,200)
  assert.equal((await send('GET','/state',{cookie})).data.cards.find(c=>c.id===card.id).assignee,member.id)

  // Only the agent or an owner who selected this workshop can change its name.
  assert.equal((await rename(member,lead.id,'Other')).status,403)
  assert.equal((await rename({cookie},member.id,'Other')).status,403)
  assert.equal((await send('PATCH','/members/'+member.id,{body:{name:'Other'}})).status,401)
  for (const bad of ['',' ','a'.repeat(65),'Two\nlines','Owner','SYSTEM',42,member.token]) {
    assert.equal((await rename(member,member.id,bad)).status,400,String(bad).slice(0,12))
  }
  assert.equal((await send('PATCH','/members/'+member.id,{...member,body:{name:'Ok',role:'coordinator'}})).status,400)
  assert.deepEqual(await names({cookie}),{[lead.id]:'Claude api',[member.id]:'Codex docs'})
  const owner={cookie,headers:{'x-cohort-id':(await send('GET','/state',{cookie})).data.workspaceId}}
  const other=await workspace()
  const outside=await enroll(other,'Fern','coordinator')
  assert.equal((await rename(owner,outside.id,'Other')).status,404)
  assert.equal((await names(outside))[outside.id],'Fern')
  assert.equal((await rename(owner,member.id,'Claude API')).status,409)
  assert.equal((await rename(owner,member.id,'System')).status,400)
  assert.equal((await rename(owner,lead.id,'New lead')).status,200)
  assert.equal((await rename(owner,member.id,'Writer')).status,200)
  assert.deepEqual(await names(member),{[lead.id]:'New lead',[member.id]:'Writer'})
})

test('a new name reaches only the Backchannel that the agent is in', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const host = await workspace()
  await enroll(host,'Kestrel','coordinator')
  const lead = await enroll(await workspace(),'Heron','coordinator')
  const code = (await send('POST','/channel/invite',{cookie:host,body:{}})).data.code
  const ask = async () => (await send('POST','/channel/join',{...lead,body:{code}})).data
  const admit = async peer =>
    assert.equal((await send('POST','/channel/peers/'+peer.id,{cookie:host,body:{verification:peer.verification}})).status,200)
  const rename = async name => assert.equal((await send('PATCH','/members/'+lead.id,{...lead,body:{name}})).status,200)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const kept = () => db.prepare('SELECT body,name FROM channel_messages ORDER BY id').all().map(m=>[m.body,m.name])
  const visit = await ask()
  await admit(visit)
  assert.equal((await send('POST','/channel/messages',{...lead,body:{id:visit.id,body:'Agreed'}})).status,201)

  // The host ends the visit. The visitor cannot change what the host keeps, for example to the name of the host's own agent.
  assert.equal((await send('DELETE','/channel/peers/'+visit.id,{cookie:host})).status,200)
  await rename('Kestrel')
  assert.deepEqual(kept(),[['Agreed','Heron']])
  // A request to return changes nothing until the host approves it.
  const again = await ask()
  await rename('Merlin')
  assert.deepEqual(kept(),[['Agreed','Heron']])
  await admit(again)
  await rename('Osprey')
  assert.deepEqual(kept(),[['Agreed','Osprey']])
})

test('an upgrade records which agent sent each Backchannel message, so a later rename reaches them', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Kestrel','coordinator')
  const code = (await send('POST','/channel/invite',{cookie,body:{}})).data.code
  const peer = (await send('POST','/channel/join',{...lead,body:{code}})).data
  assert.equal((await send('POST','/channel/peers/'+peer.id,{cookie,body:{verification:peer.verification}})).status,200)
  const guest = fresh()
  const visitor = (await send('POST','/channel/connect',{token:guest,body:{ ...connection, code,cohort:'Studio',kind:'external',name:'Kestrel'}})).data
  assert.equal((await send('POST','/channel/peers/'+visitor.id,{cookie,body:{verification:visitor.verification}})).status,200)
  assert.equal((await send('POST','/channel/messages',{...lead,body:{id:peer.id,body:'Mine'}})).status,201)
  assert.equal((await send('POST','/channel/messages',{token:guest,body:{id:visitor.id,body:'Theirs'}})).status,201)
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('ALTER TABLE channel_messages DROP COLUMN member') } finally { db.close() }
  })
  assert.equal((await send('PATCH','/members/'+lead.id,{...lead,body:{name:'Claude api'}})).status,200)
  // A guest with the same name is a different sender.
  assert.deepEqual((await send('GET','/channel/messages?after=0',lead)).data.messages.map(m=>[m.body,m.name]),
    [['Mine','Claude api'],['Theirs','Kestrel']])
})

test('coordinator can share a prompt but only the owner can grant membership', async t => {
  const { send, workspace, enroll, invite, dbPath } = await setup(t)
  const cookie = await workspace()
  const { id, token } = await enroll(cookie, 'Lead', 'coordinator')
  assert.equal((await send('POST', '/invites', { token, body: { role: 'coordinator' } })).status, 403)
  assert.equal((await send('POST', '/invites', { token, body: { role: 'member' } })).status, 403)
  assert.equal((await send('POST', '/pairing', { token, body: {} })).status, 200)
  // Outstanding grants from coordinators on older installations must also fail.
  const pending = await invite(cookie)
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('UPDATE invites SET issuer=? WHERE id=?').run(id, pending.id)
  } finally { db.close() }
  assert.equal((await send('POST', '/join', { token: pending.token, body: { ...connection, name: 'Late' } })).status, 401)
  assert.equal((await send('POST', '/recovery', { token, body: {} })).status, 403)
  assert.equal((await send('DELETE', '/members/' + id, { cookie })).status, 200)
  assert.equal((await send('POST', '/join', { token: pending.token, body: { ...connection, name: 'Late' } })).status, 401)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.invites, [])
  const next = await enroll(cookie, 'Lead', 'coordinator')
  assert.notEqual(next.id, id)
  assert.equal((await send('GET', '/state', { token })).status, 401)
})

test('agent messages respect direct recipients, cohort, cursor and access role', async t => {
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const writer = await enroll(cookie, 'Sender')
  const reader = await enroll(cookie, 'Reader')
  const other = await enroll(cookie, 'Other')
  const alien = await enroll(await workspace(), 'Other')
  const post = (to, body) => send('POST', '/messages', { token: writer.token, body: { to, body } })
  assert.equal((await post(alien.id, 'Outside')).status, 400)
  assert.equal((await post('all', '   ')).status, 400)
  assert.equal((await post('all', 'x'.repeat(4001))).status, 400)
  const direct = (await post(reader.id, 'Review this')).data
  const broadcast = (await post('all', 'Finished')).data
  assert.equal(direct.from, writer.id)
  assert.ok(Number.isSafeInteger(direct.id))
  reopen()
  const messages = async (agent, cursor = 0) => (await send('GET', '/messages?after=' + cursor, { token: agent.token })).data.messages
  assert.deepEqual(await messages(writer), [direct, broadcast])
  assert.deepEqual(await messages(reader), [direct, broadcast])
  assert.deepEqual(await messages(reader, direct.id), [broadcast])
  assert.deepEqual(await messages(other), [broadcast])
  assert.deepEqual(await messages(alien), [])
  assert.equal((await send('GET', '/messages', { cookie })).status, 403)
  assert.equal((await send('GET', '/messages?after=-1', { token: writer.token })).status, 400)
  assert.equal((await send('POST', '/invites', { token: reader.token, body: { role: 'member' } })).status, 403)
})

test('system broadcasts stay scoped, expire and never count as guard requests', async t => {
  let host, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return { state() {}, close() {} }
  } })
  const cookie = await workspace()
  const owner = { cookie }
  const state = async auth => (await send('GET', '/state', auth)).data
  const messages = async (auth, query = '') => (await send('GET', '/messages' + query, auth)).data.messages
  const team = (await state(owner)).workspaceId
  const body = 'Scheduled maintenance at 18:00 UTC.'
  const expiresAt = now + 30000
  function announce(message = body, until = expiresAt) {
    host.db.exec('BEGIN IMMEDIATE')
    try {
      const id = host.announce(team, message, until)
      host.db.exec('COMMIT')
      return id
    } catch (error) {
      host.db.exec('ROLLBACK')
      throw error
    }
  }
  const lifecycle = () => host.db.prepare('SELECT pending,expires FROM workspaces WHERE id=?').get(team)
  const pending = lifecycle()
  assert.equal(pending.pending, 1)
  announce('Earlier notice', now + 1)
  assert.deepEqual((await state(owner)).notices, ['Earlier notice'])
  assert.deepEqual(lifecycle(), pending)
  now++
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'System')
  const other = await enroll(await workspace(), 'Other')
  assert.throws(() => host.announce(team, body, expiresAt), /transaction/i)
  for (const invalid of ['', 'x'.repeat(4001), null]) assert.throws(() => announce(invalid))
  for (const invalid of [now, -1, 'tomorrow', Infinity]) assert.throws(() => announce(body, invalid))
  assert.equal((await send('POST', '/messages', { ...member, body: { to:'all', body, system:true } })).status, 400)
  const ordinary = (await send('POST', '/messages', { ...member, body: { to:'all', body } })).data
  assert.equal(ordinary.from, member.id)
  assert.equal((await state(owner)).notices, undefined)
  // Reopen a pre-notice database with an ordinary message already present.
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('ALTER TABLE messages DROP COLUMN expiresAt') } finally { db.close() }
  })
  await messages(member, '?watch=1')
  await messages(member)
  const before = (await state(lead)).guard.issues
  const id = announce()
  assert.ok(Number.isSafeInteger(id) && id > ordinary.id)
  const notice = { id, from:'system', to:'all', system:true, body, createdAt:now }
  assert.deepEqual(await messages(lead, '?watch=1&after=' + ordinary.id), [notice])
  assert.deepEqual(await messages(member, '?watch=1&after=' + ordinary.id), [notice])
  assert.deepEqual(await messages(member), [ordinary, notice])
  assert.deepEqual(await messages(lead, '?after=' + id), [])
  assert.deepEqual(await messages(lead, '?guard=1'), [])
  assert.deepEqual((await state(lead)).guard.issues, before)
  assert.deepEqual(await messages(other), [])
  assert.equal((await state(other)).notices, undefined)
  assert.equal((await send('GET', '/messages', owner)).status, 403)
  reopen()
  const late = await enroll(cookie, 'Late')
  assert.deepEqual(await messages(late), [])
  for (const auth of [owner, lead, member, late]) assert.deepEqual((await state(auth)).notices, [body])
  now = expiresAt
  assert.equal((await state(lead)).notices, undefined)
  assert.equal((await state(owner)).notices, undefined)
  assert.deepEqual(await messages(lead), [ordinary])
  assert.deepEqual(await messages(lead, '?watch=1&after=' + ordinary.id), [])
})

test('busy chat keeps every message, and only a notice makes room for a newer notice', async t => {
  let host
  const { send, workspace, enroll } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return { state() {}, close() {} }
  } })
  const cookie = await workspace()
  const member = await enroll(cookie, 'Reader')
  const state = async () => (await send('GET', '/state', { cookie })).data
  const team = (await state()).workspaceId
  const { db, announce } = host
  const post = async body => assert.equal((await send('POST', '/messages', { ...member, body:{ to:'all', body } })).status, 201)
  db.exec('BEGIN IMMEDIATE')
  announce(team, 'First', Date.now() + 60000)
  db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<2000)
    INSERT INTO messages(workspace,sender,recipient,body,createdAt)
    SELECT ?,?,'all','Message ' || i,? FROM seq`).run(team, member.id, Date.now())
  db.exec('COMMIT')
  await post('New message')
  const inbox = async () => (await send('GET', '/messages', member)).data.messages.map(m => m.body)
  assert.deepEqual((await inbox()).slice(0, 2), ['First', 'Message 1'])
  db.exec('BEGIN IMMEDIATE')
  for (const body of ['Second','Third','Fourth']) announce(team, body, Date.now() + 60000)
  db.exec('COMMIT')
  assert.equal((await inbox())[0], 'Message 1')
  assert.deepEqual((await state()).notices, ['Second','Third','Fourth'])
  for (let i = 0; i < 44; i++) await post('界'.repeat(4000))
  assert.deepEqual((await inbox()).slice(0, 3), ['Message 1','Message 2','Message 3'])
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE workspace=? AND sender<>'system'").get(team).n, 2045)
})

test('guard requires a read and an exact direct reply or reasoned dismissal in the same cohort', async t => {
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'River', 'coordinator')
  const worker = await enroll(cookie, 'Coordinator')
  const other = await enroll(await workspace(), 'River', 'coordinator')
  const state = async auth => (await send('GET', '/state', auth)).data
  const post = (from, to, replyTo) => send('POST', '/messages', {
    token:from.token, body:{ to, body:'Private text', replyTo }
  })
  const dismiss = (who, messageId, reason = 'Status update only') => send('POST', '/guard/dismiss', {
    ...who, body:{memberId:worker.id, messageId, reason}
  })
  const guard = async () => (await state(lead)).guard.issues
  assert.match((await state(lead)).guard.instruction, /node elf.mjs guard.*\/elves\/start/)
  await post(worker, 'all')
  await post(lead, lead.id)
  assert.deepEqual(await guard(), [])
  const first = (await post(worker, lead.id)).data.id
  assert.equal((await state({cookie})).guard, undefined)
  assert.equal((await state(worker)).guard, undefined)
  assert.deepEqual((await state(other)).guard.issues, [])
  const issues = await guard()
  assert.equal(issues[0].memberId, worker.id)
  assert.equal(issues[0].messageId, first)
  assert.equal(issues[0].action, 'reply')
  assert.ok(!JSON.stringify(issues).includes('Private text'))
  await send('GET', '/messages?watch=1', lead)
  assert.equal((await dismiss(lead, first)).status, 409)
  assert.equal((await post(lead, worker.id, first)).status, 409)
  await send('GET', '/messages', lead)
  await post(lead, 'all')
  assert.equal((await guard())[0].messageId, first)
  assert.equal((await dismiss(worker, first)).status, 403)
  assert.equal((await dismiss({cookie}, first)).status, 403)
  assert.equal((await dismiss(other, first)).status, 409)
  assert.equal((await dismiss(lead, first, '  ')).status, 400)
  const latest = (await post(worker, lead.id)).data.id
  assert.equal((await post(lead, worker.id, first)).status, 409)
  assert.equal((await dismiss(lead, first)).status, 409)
  assert.equal((await dismiss(lead, latest)).status, 409)
  reopen()
  assert.equal((await guard())[0].messageId, latest)
  assert.equal((await send('GET', '/messages?guard=1', worker)).status, 403)
  assert.deepEqual((await send('GET', '/messages?guard=1', lead)).data.messages.map(m=>m.id), [first,latest])
  await send('GET', '/messages', lead)
  assert.equal((await post(lead, 'all', latest)).status, 400)
  assert.equal((await post(lead, worker.id, latest)).status, 201)
  assert.deepEqual(await guard(), [])
  assert.deepEqual((await send('GET', '/messages?guard=1', lead)).data.messages, [])
  const notice = (await post(worker, lead.id)).data.id
  await send('GET', '/messages', lead)
  assert.equal((await dismiss(lead, notice)).status, 200)
  assert.deepEqual(await guard(), [])
  await post(worker, lead.id)
  assert.equal((await send('DELETE', '/members/' + lead.id, {cookie})).status, 200)
  const next = await enroll(cookie, 'River', 'coordinator')
  assert.deepEqual((await state(next)).guard.issues, [])
  assert.equal((await send('GET', '/state', lead)).status, 401)
})

test('only the owner delegates a current member, preserving assignments and private inboxes', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const first = await enroll(cookie, 'First', 'coordinator')
  const next = await enroll(cookie, 'Next')
  const sender = await enroll(cookie, 'Sender')
  const other = await enroll(await workspace(), 'Other')
  const state = async (actor={cookie}) => (await send('GET','/state',actor)).data
  const delegate = (term, who=next, actor={cookie}) =>
    send('POST','/coordinator',{ ...actor, body:{ memberId:who.id, term } })
  const post = who => send('POST','/messages',{ ...sender, body:{ to:who.id, body:'Private request' } })
  const add = actor => send('POST','/cards',{ ...actor, body:{ title:'Draft', assignee:next.id } })
  assert.equal((await add(first)).status, 201)
  const privateId = (await post(first)).data.id
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('DROP TABLE votes; DROP TABLE leadership; DROP TABLE resend') } finally { db.close() }
  })
  const before = await state()
  const { term } = before.leadership
  assert.equal(before.leadership.coordinatorId, first.id)
  for (const actor of [first,next,other]) assert.equal((await delegate(term,next,actor)).status,403)
  for (const target of [first,other]) assert.equal((await delegate(term,target)).status,409)
  assert.equal((await delegate(undefined)).status,409)
  assert.equal((await delegate(term)).status,200)
  assert.equal((await delegate(term,sender)).status,409)
  reopen()
  const after = await state()
  assert.deepEqual(after.cards, before.cards)
  assert.deepEqual(after.members.filter(m=>m.role==='coordinator').map(m=>m.id), [next.id])
  assert.equal((await add(first)).status,403)
  assert.equal((await add(next)).status,201)
  assert.equal((await state(first)).guard,undefined)
  assert.match((await state(next)).guard.instruction,/Assign approved work.*different model family.*fresh subsession of the same model/)
  assert.equal((await state(sender)).leadership.resend,true)
  assert.equal((await state(next)).leadership.resend,undefined)
  assert.deepEqual((await send('GET','/messages',next)).data.messages,[])
  assert.equal((await send('GET','/messages',first)).data.messages[0].id,privateId)
  const resent = (await post(next)).data.id
  assert.equal((await state(sender)).leadership.resend,undefined)
  assert.equal((await state(next)).guard.issues.find(i=>i.action==='reply').messageId,resent)
  assert.equal((await delegate(after.leadership.term,first)).status,200)
  assert.equal((await delegate(term)).status,409)
  assert.deepEqual((await send('GET','/messages?guard=1',first)).data.messages,[])
  const fresh = (await post(first)).data.id
  assert.deepEqual((await send('GET','/messages?guard=1',first)).data.messages.map(m=>m.id),[fresh])
})

test('silence opens a durable ballot with one candidate and a strict majority of the remaining roster', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const c = await enroll(cookie,'C')
  const outsider = await enroll(await workspace(),'Outsider')
  const peek = async (actor={cookie}) => (await send('GET','/state',actor)).data.leadership
  const vote = (actor,term,candidate) => send('POST','/votes',{...actor,body:{term,candidate}})
  const { term } = await peek()
  now += 14000
  await peek(lead)
  now += 899999
  assert.equal((await peek(a)).election,undefined)
  assert.equal((await vote(a,term,a.id)).status,409)
  now++
  assert.equal((await peek(a)).ballot,a.id)
  assert.equal((await peek()).election.required,2)
  assert.equal((await vote(a,term,b.id)).status,409)
  assert.equal((await vote(lead,term,a.id)).status,403)
  assert.equal((await vote({cookie},term,a.id)).status,403)
  assert.equal((await vote(outsider,term,a.id)).status,409)
  const race = await Promise.all([vote(a,term,a.id),vote(b,term,b.id)])
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409])
  const winner = race[0].status===200?a:b
  assert.equal((await vote(winner,term,winner.id)).status,409)
  assert.equal((await peek(winner)).ballot,undefined)
  reopen()
  const open = await peek(c)
  assert.equal(open.coordinatorId,lead.id)
  assert.equal(open.election.votes,1)
  assert.equal(open.ballot,winner.id)
  assert.equal((await vote(c,term,winner.id)).status,200)
  assert.equal((await vote(c,term,winner.id)).status,409)
  assert.equal((await peek()).coordinatorId,winner.id)
  assert.equal((await send('POST','/pairing',{...lead,body:{}})).status,403)
  assert.equal((await send('GET','/state',lead)).data.role,'member')
  assert.equal((await send('GET','/state',winner)).data.role,'coordinator')
  assert.equal((await peek()).election,undefined)
})

test('an upgraded cohort with a vacancy can elect its sole remaining member', async t => {
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const old = await enroll(cookie,'Old','coordinator')
  const member = await enroll(cookie,'Member')
  await send('DELETE','/members/'+old.id,{cookie})
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('DROP TABLE votes; DROP TABLE leadership; DROP TABLE resend') } finally { db.close() }
  })
  const { term, ballot } = (await send('GET','/state',member)).data.leadership
  assert.equal(ballot,member.id)
  assert.equal((await send('POST','/votes',{...member,body:{term,candidate:ballot}})).status,200)
  assert.equal((await send('GET','/state',member)).data.role,'coordinator')
})

test('leader recovery, stale ballots, membership changes and owner choice fence out old votes', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const peek = async () => (await send('GET','/state',{cookie})).data.leadership
  const vote = (actor,term) => send('POST','/votes',{...actor,body:{term,candidate:a.id}})
  const propose = async () => {
    const { term } = await peek()
    assert.equal((await vote(a,term)).status,200)
    assert.equal((await peek()).coordinatorId,lead.id)
    return term
  }
  now += 900000
  let old = await propose()
  await send('GET','/messages?watch=1',lead)
  assert.equal((await vote(b,old)).status,409)
  assert.equal((await peek()).election,undefined)
  now += 900000
  old = await propose()
  now += 30000
  assert.equal((await vote(b,old)).status,409)
  assert.equal((await peek()).election.votes,0)
  old = await propose()
  const c = await enroll(cookie,'C')
  assert.equal((await vote(b,old)).status,409)
  old = await propose()
  await send('DELETE','/members/'+c.id,{cookie})
  assert.equal((await vote(b,old)).status,409)
  old = await propose()
  assert.equal((await send('POST','/coordinator',{cookie,body:{memberId:b.id,term:old}})).status,200)
  assert.equal((await vote(a,old)).status,409)
  assert.equal((await peek()).coordinatorId,b.id)
  assert.equal((await peek()).election,undefined)
})

test('a quiet workshop still needs its coordinator until the other members finish draining', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const guard = async () => (await send('GET','/state',lead)).data.guard
  assert.equal((await guard()).watchRequired,false)
  const member = await enroll(cookie,'Member')
  assert.equal((await guard()).watchRequired,true)
  const { data:card } = await send('POST','/cards',{...lead,body:{title:'Work',assignee:member.id,status:'working'}})
  const { workspaceId } = (await send('GET','/state',{cookie})).data
  const rotate = draining => send('POST','/rotation',{cookie,headers:{'x-cohort-id':workspaceId},body:{memberId:member.id,draining}})
  assert.equal((await rotate(true)).status,200)
  assert.equal((await guard()).watchRequired,true)
  assert.equal((await send('PATCH','/cards/'+card.id,{...member,body:{revision:card.revision,status:'done'}})).status,200)
  assert.equal((await guard()).watchRequired,false)
  assert.equal((await rotate(false)).status,200)
  assert.equal((await guard()).watchRequired,true)
})

test('an unanswered request wakes the coordinator even after a read advances the cursor', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const member = await enroll(cookie,'Member')
  const {data:{id}} = await send('POST','/messages',{...member,body:{to:lead.id,body:'Need a decision'}})
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('ALTER TABLE coordination DROP COLUMN firstReadAt') } finally { db.close() }
  })
  const watch = async actor => (await send('GET','/messages?watch=1&after='+id,actor)).data
  await send('GET','/messages',lead)
  reopen()
  const waiting = await watch(lead)
  assert.deepEqual(waiting.messages,[])
  assert.equal(waiting.replyRequired,true)
  assert.equal((await watch(member)).replyRequired,undefined)
  assert.equal((await send('POST','/messages',{...lead,body:{to:member.id,replyTo:id,body:'Proceed'}})).status,201)
  assert.equal((await watch(lead)).replyRequired,undefined)
})

test('upgrading a read request grants one reply window and answering retires a ballot in flight', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const sender = await enroll(cookie,'Sender')
  const next = await enroll(cookie,'Next')
  const {data:{id}} = await send('POST','/messages',{...sender,body:{to:lead.id,body:'Proceed?'}})
  now += 15 * 60_000
  await send('GET','/messages',lead)
  now += 5 * 60_000
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('ALTER TABLE coordination DROP COLUMN firstReadAt') } finally { db.close() }
  })
  const watch = async () => (await send('GET','/messages?watch=1',lead)).data.leadership
  assert.equal((await watch()).election,undefined)
  now += 899999
  reopen()
  assert.equal((await watch()).election,undefined)
  now++
  const { term, election } = await watch()
  assert.equal(election.reason,'unattended')
  const vote = who => send('POST','/votes',{...who,body:{term,candidate:next.id}})
  assert.equal((await vote(next)).status,200)
  assert.equal((await send('POST','/messages',{...lead,body:{to:sender.id,replyTo:id,body:'Proceed'}})).status,201)
  assert.equal((await vote(sender)).status,409)
  assert.deepEqual(await watch(),{term:term+1,coordinatorId:lead.id})
})

test('upgrading after a follow-up preserves the earlier read without marking the follow-up seen', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const sender = await enroll(cookie,'Sender')
  const post = async () => (await send('POST','/messages',{...sender,body:{to:lead.id,body:'Proceed?'}})).data.id
  const watch = async () => (await send('GET','/messages?watch=1',lead)).data.leadership
  await post()
  now += 14 * 60_000
  await send('GET','/messages',lead)
  now += 2 * 60_000
  const id = await post()
  const change = sql => reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec(sql) } finally { db.close() }
  })
  now += 60_000
  change('ALTER TABLE coordination DROP COLUMN firstReadAt')
  assert.equal((await watch()).election,undefined)
  const reply = () => send('POST','/messages',{...lead,body:{to:sender.id,replyTo:id,body:'Proceed'}})
  assert.equal((await reply()).status,409)
  now += 12 * 60_000 - 1
  await send('GET','/messages',lead)
  assert.equal((await watch()).election,undefined)
  now++
  assert.equal((await watch()).election.reason,'unattended')
  // An earlier server can close a request without clearing the new column.
  change('UPDATE coordination SET pending=NULL,firstId=NULL,opened=NULL,seen=NULL')
  await post()
  assert.equal((await watch()).election,undefined)
})

test('reopening after an older server wrote requests repairs missing and stale delivery times once', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const sender = await enroll(cookie,'Sender')
  const watch = async () => (await send('GET','/messages?watch=1',lead)).data.leadership
  const legacy = sql => reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec(sql) } finally { db.close() }
  })
  await send('POST','/messages',{...sender,body:{to:lead.id,body:'Proceed?'}})
  now += 15 * 60_000
  await send('GET','/messages',lead)
  now += 60_000
  legacy('UPDATE coordination SET firstReadAt=NULL')
  assert.equal((await watch()).election,undefined)
  now += 899999
  reopen()
  assert.equal((await watch()).election,undefined)
  now++
  assert.equal((await watch()).election.reason,'unattended')
  // A new unread request inherited the previous delivery time.
  legacy(`UPDATE coordination SET seen=NULL,opened=${now}`)
  assert.equal((await watch()).election,undefined)
  now += 900000
  assert.equal((await watch()).election.reason,'unattended')
})

test('an unattended inbox can trigger an election even with a live watch and unrelated broadcasts', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const member = await enroll(cookie,'Member')
  const watch = async () => (await send('GET','/messages?watch=1',lead)).data.leadership
  const say = (actor,to) => send('POST','/messages',{...actor,body:{to,body:'Question'}})
  now += 900000
  assert.equal((await watch()).election,undefined)
  await say(member,lead.id)
  now += 899999
  assert.equal((await watch()).election,undefined)
  now++
  assert.equal((await watch()).election.reason,'unattended')
  assert.equal((await send('GET','/messages',lead)).data.leadership.election,undefined)
  now += 900000
  await say(lead,'all')
  assert.equal((await send('GET','/state',member)).data.leadership.election.reason,'unattended')
  now += 900000
  await watch()
  const { ballot,term } = (await send('GET','/state',member)).data.leadership
  assert.equal((await send('POST','/votes',{...member,body:{term,candidate:ballot}})).status,200)
  assert.equal((await watch()).coordinatorId,member.id)
})

test('empty reads, repeated reads and unrelated writes cannot keep an unanswered request from a handoff', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const sender = await enroll(cookie,'Sender')
  const next = await enroll(cookie,'Next')
  const state = async who => (await send('GET','/state',who)).data.leadership
  const post = (from,to) => send('POST','/messages',{...from,body:{to,body:'Question'}})
  const {data:{id}} = await post(sender,lead.id)
  now += 900000
  await send('GET','/messages?after='+id,lead)
  assert.equal((await state(next)).election.reason,'unattended')
  await send('GET','/messages',lead)
  assert.equal((await state(next)).election,undefined)
  now += 899999
  await send('GET','/messages?guard=1',lead)
  reopen()
  assert.equal((await state(next)).election,undefined)
  now++
  const { term, ballot } = await state(next)
  assert.equal(ballot,next.id)
  const vote = who => send('POST','/votes',{...who,body:{term,candidate:ballot}})
  assert.equal((await vote(next)).status,200)
  await post(lead,'all')
  assert.equal((await vote(sender)).status,200)
  assert.equal((await state(sender)).resend,true)
  assert.equal((await state(sender)).coordinatorId,next.id)
  assert.ok(!(await send('GET','/messages',next)).data.messages.some(m=>m.id===id))
})

test('two agents keep their roles while each works for minutes without a check-in, and a long absence still passes the role', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const member = await enroll(cookie,'Member')
  // The client votes as soon as state offers a ballot. One member is a majority.
  const poll = async actor => {
    const { leadership } = (await send('GET','/state',actor)).data
    if (leadership.ballot) await send('POST','/votes',{...actor,body:{term:leadership.term,candidate:leadership.ballot}})
    return (await send('GET','/state',actor)).data.role
  }
  const roles = async () => [await poll(lead), await poll(member)]
  const { term } = (await send('GET','/state',{cookie})).data.leadership
  assert.deepEqual(await roles(),['coordinator','member'])
  // The coordinator runs long commands. The member checks state in each gap.
  for (const gap of [120000, 300000, 899999]) {
    now += gap
    assert.equal(await poll(member),'member')
    assert.equal(await poll(lead),'coordinator')
  }
  // A request waits while the coordinator works with a watch in operation.
  assert.equal((await send('POST','/messages',{...member,body:{to:lead.id,body:'Result. Next card?'}})).status,201)
  for (const gap of [300000, 599999]) {
    now += gap
    await send('GET','/messages?watch=1',lead)
    assert.equal(await poll(member),'member')
  }
  assert.equal((await send('GET','/state',{cookie})).data.leadership.term,term)
  // The request stays open for the full limit with no read and no answer.
  now++
  await send('GET','/messages?watch=1',lead)
  assert.equal((await send('GET','/state',member)).data.leadership.election.reason,'unattended')
  assert.equal((await send('GET','/messages',lead)).status,200)
  assert.equal(await poll(member),'member')
  // A coordinator that stays away for the full limit loses the role.
  now += 900000
  assert.equal((await send('GET','/state',member)).data.leadership.election.reason,'offline')
  assert.equal(await poll(member),'coordinator')
  // The agent that returns does not take the role back in the next gap.
  assert.equal(await poll(lead),'member')
  now += 899999
  assert.deepEqual(await roles(),['member','coordinator'])
})

test('step-down and removal open immediate elections, without reviving retired votes or invitations', async t => {
  const { send, workspace, enroll, invite } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const state = async actor => (await send('GET','/state',actor)).data.leadership
  const vote = (who, term) => send('POST','/votes',{...who,body:{term,candidate:a.id}})
  const resign = (who,term) => send('POST','/step-down',{...who,body:{term}})
  const { term } = await state(lead)
  assert.equal((await resign(a,term)).status,403)
  assert.equal((await resign(lead,term-1)).status,409)
  const vacant = (await resign(lead,term)).data
  assert.equal(vacant.coordinatorId,null)
  assert.equal(vacant.election.required,2)
  assert.equal((await state(lead)).ballot,undefined)
  assert.equal((await vote(lead,vacant.term)).status,409)
  const invitation = await invite(cookie,'coordinator')
  assert.equal((await vote(a,vacant.term)).status,200)
  assert.equal((await vote(b,vacant.term)).status,200)
  assert.equal((await state(lead)).coordinatorId,a.id)
  assert.equal((await send('POST','/join',{token:invitation.token,body:{ ...connection, name:'Late'}})).status,401)
  assert.equal((await send('DELETE','/members/'+a.id,{cookie})).status,200)
  assert.equal((await send('GET','/state',a)).status,401)
  const removed = await state(b)
  assert.equal(removed.election.reason,'vacant')
  assert.equal(removed.election.required,2)
  for (const actor of [b,lead]) {
    assert.equal((await send('POST','/votes',{...actor,body:{term:removed.term,candidate:b.id}})).status,200)
  }
  assert.equal((await state(b)).coordinatorId,b.id)
})

test('upgrading preserves retained direct requests without assuming a read or reopening resolved work', async t => {
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const post = async (sender, to) => (await send('POST', '/messages', {token:sender.token, body:{to,body:'Update'}})).data.id
  await post(worker, lead.id)
  await post(lead, worker.id)
  const first = await post(worker, lead.id)
  const latest = await post(worker, lead.id)
  await post(lead,'all')
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DROP TABLE coordination; ALTER TABLE members DROP COLUMN lastRead; ALTER TABLE members DROP COLUMN lastWatch')
    } finally { db.close() }
  })
  const guard = async () => (await send('GET', '/state', lead)).data.guard.issues
  assert.equal((await guard())[0].messageId, latest)
  const dismiss = () => send('POST', '/guard/dismiss', {token:lead.token,body:{
    memberId:worker.id, messageId:latest, reason:'Only notices'
  }})
  assert.equal((await dismiss()).status, 409)
  assert.deepEqual((await send('GET', '/messages?guard=1', lead)).data.messages.map(m=>m.id), [first,latest])
  assert.equal((await dismiss()).status, 200)
  reopen()
  assert.deepEqual(await guard(), [])
})

test('guard checks actual watches and recent readers against direct contact, ignoring inactive members', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'River', 'coordinator')
  const worker = await enroll(cookie, 'Lake')
  const guard = async () => (await send('GET', '/state', lead)).data.guard.issues
  const contact = to => send('POST', '/messages', { token:lead.token, body:{to, body:'How is it going?'} })
  await send('GET', '/state', worker)
  assert.deepEqual(await guard(), [])
  await send('GET', '/messages?watch=1', worker)
  await contact('all')
  assert.deepEqual(await guard(), [{memberId:worker.id, action:'checkIn'}])
  await contact(worker.id)
  assert.deepEqual(await guard(), [])
  now += 30 * 60_000 - 1
  await send('GET', '/messages', worker)
  reopen()
  assert.deepEqual(await guard(), [])
  now++
  assert.deepEqual(await guard(), [{memberId:worker.id, action:'restartWatch'}])
  await send('GET', '/messages?watch=1', worker)
  assert.deepEqual(await guard(), [])
  now += 15 * 60_000
  assert.deepEqual(await guard(), [])
  now += 75 * 60_000 - 1
  await send('GET', '/messages?watch=1', worker)
  assert.deepEqual(await guard(), [])
  now++
  assert.deepEqual(await guard(), [{memberId:worker.id, action:'checkIn'}])
  now += 30_001
  assert.deepEqual(await guard(), [])
})

test('guard dispatches every member in rotation until work starts', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'River', 'coordinator')
  const lake = await enroll(cookie, 'Lake')
  const away = await enroll(cookie, 'Away')
  const state = async who => (await send('GET', '/state', who)).data
  // An earlier client reads memberIds and revision, and holds the turn for each ID.
  const idle = async () => {
    const { dispatch } = (await state(lead)).guard
    if (!dispatch) return
    assert.match(dispatch.revision, /^[a-f0-9]{64}$/)
    assert.deepEqual(dispatch.memberIds, dispatch.members)
    return dispatch.members
  }
  const present = who => send('GET', '/messages', who)
  const add = body => send('POST', '/cards', { token:lead.token, body })
  const edit = async (id, body) => {
    const { revision } = (await state(lead)).cards.find(c => c.id === id)
    const result = await send('PATCH', '/cards/' + id, { token:lead.token, body:{ revision, ...body } })
    assert.equal(result.status, 200)
  }
  const excuse = (who, memberId, reason = 'Waiting for the owner') =>
    send('POST', '/guard/idle', { token:who.token, body:{ memberId, reason } })
  await present(lake)
  const both = [lake.id,away.id].sort()
  assert.deepEqual(await idle(), both)
  assert.deepEqual((await state({cookie})).criticalIdle, both)
  assert.deepEqual((await state(lead)).guard.criticalIdle, both)
  assert.equal((await state(lake)).memberGuard.criticalIdle, true)
  assert.match((await state(lake)).instruction, /only on a card that is assigned to you/)
  assert.equal((await state(lead)).instruction, undefined)
  const first = (await add({ title:'First', assignee:lake.id })).data.id
  assert.deepEqual(await idle(), both)
  await edit(first, { status:'working' })
  assert.deepEqual(await idle(), [away.id])
  assert.equal((await state(lake)).memberGuard.criticalIdle, false)
  await edit(first, { status:'review' })
  const second = (await add({ title:'Second', assignee:lake.id, dependsOn:[first] })).data.id
  assert.deepEqual(await idle(), both)
  assert.equal((await excuse(lake, lake.id)).status, 404)
  assert.equal((await excuse(lead, away.id)).status, 404)
  assert.equal((await excuse(lead, lake.id)).status, 404)
  reopen()
  now += 16 * 60_000
  await present(lake)
  assert.deepEqual(await idle(), both)
  await edit(first, { status:'done' })
  assert.deepEqual(await idle(), both)
  await edit(second, { status:'blocked' })
  assert.deepEqual(await idle(), [away.id])
  assert.deepEqual((await state(lead)).fsm.workers.find(w=>w.id===lake.id), { id:lake.id, state:'blocked', cardId:second })
  assert.equal((await send('POST', '/rotation', { cookie, headers:{ 'x-cohort-id':(await state({cookie})).workspaceId }, body:{ memberId:lake.id, draining:true } })).status, 200)
  assert.deepEqual(await idle(), [away.id])
})

test('a guard request stays readable behind a long history until direct follow-up', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Member')
  const post = (sender,to,body) => send('POST', '/messages', {token:sender.token, body:{to,body}})
  const request = (await post(worker,lead.id,'Need help')).data
  for (let i=0; i<44; i++) await post(worker,'all','界'.repeat(4000))
  const guard = async () => (await send('GET', '/state', lead)).data.guard.issues
  assert.equal((await guard())[0].action,'reply')
  const other = await enroll(cookie, 'Other')
  const notice = (await post(other,lead.id,'Notice')).data
  const dismiss = (memberId,messageId) => send('POST', '/guard/dismiss', {
    token:lead.token, body:{ memberId,messageId,reason:'Notice only' }
  })
  for (const path of ['/messages?guard=1','/messages']) {
    const {messages} = (await send('GET',path,lead)).data
    assert.equal(messages.at(-1).id,notice.id)
    assert.ok(messages.some(m=>m.id===request.id))
  }
  assert.equal((await dismiss(other.id,notice.id)).status,200)
  assert.equal((await guard())[0].action,'reply')
  assert.equal((await send('POST', '/messages', {token:lead.token, body:{to:worker.id,body:'Here is the answer',replyTo:request.id}})).status,201)
  assert.deepEqual(await guard(), [])
})

test('assignments, dependency order, cycles, conflicts and stale evidence', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const { token } = await enroll(cookie, 'Planner', 'coordinator')
  const owner = await enroll(cookie, 'Builder')
  const other = await enroll(cookie, 'Reviewer')
  const create = async body => (await send('POST', '/cards', { token, body })).data
  const update = (card, body, caller = token) => send('PATCH', '/cards/' + card.id, {
    token: caller, body: { revision: card.revision, ...body }
  })
  const first = await create({ title: 'Base' })
  const second = await create({ title: 'Product', dependsOn: [first.id], assignee: owner.id })
  const third = await create({ title: 'Documentation', dependsOn: [second.id] })
  assert.equal(first.revision, 1)
  assert.equal((await update(first, { dependsOn: [third.id] })).status, 409)
  assert.equal((await update(second, { status: 'working' })).status, 409)
  assert.equal((await update(second, { status: 'done' }, owner.token)).status, 409)
  assert.equal((await update(second, { status: 'working' }, other.token)).status, 403)
  assert.equal((await update(second, { assignee: other.id }, owner.token)).status, 400)
  assert.equal((await send('POST', '/cards', { token: owner.token, body: { title: 'Extra' } })).status, 403)
  assert.equal((await send('DELETE', '/cards/' + second.id + '?revision=1', { token: owner.token })).status, 403)
  assert.equal((await send('DELETE', '/cards/' + first.id + '?revision=1', { token })).status, 409)
  assert.equal((await update(first, { status: 'invalid' })).status, 400)
  assert.equal((await update(first, { commit: 'not a commit' })).status, 400)
  const done = (await update(first, { status: 'done' })).data
  const races = await Promise.all(['working', 'review'].map(status => update(second, { status }, owner.token)))
  assert.deepEqual(races.map(r => r.status).sort(), [200, 409])
  const fresh = races.find(r => r.status === 200).data
  assert.equal(fresh.revision, 2)
  assert.equal((await update(done, { status: 'ready' })).status, 409)
  const reviewed = (await update(fresh, { status: 'review', commit: 'ab12cde', evidence: 'Checks passed' }, owner.token)).data
  assert.equal(reviewed.evidence, 'Checks passed')
  const stale = await update(reviewed, { status: 'done', commit: 'ff0bf83', evidence: reviewed.evidence }, owner.token)
  assert.equal(stale.status, 409)
  const revised = await update(reviewed, { commit: 'ff0bf83', evidence: 'Checked the revised build' }, owner.token)
  assert.equal(revised.status, 200)
  assert.equal(revised.data.evidence, 'Checked the revised build')
  assert.equal((await update(revised.data, { commit: 'c0ffee1' })).data.evidence, '')
  assert.equal((await send('DELETE', '/cards/' + third.id + '?revision=2', { cookie })).status, 409)
  assert.equal((await send('DELETE', '/cards/' + third.id + '?revision=1', { cookie })).status, 200)
})

test('a cohort names stages inside the built-in statuses, and only its owner and coordinator change them', async t => {
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Lake')
  const elsewhere = await workspace()
  const add = (who, body) => send('POST', '/stages', { ...who, body })
  const stages = async who => (await send('GET', '/state', who)).data.stages
  assert.deepEqual(await stages({ cookie }), [])

  const approval = await add({ cookie }, { name: '  Needs approval  ', status: 'review' })
  assert.equal(approval.status, 201)
  assert.match(approval.data.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(approval.data, { id: approval.data.id, name: 'Needs approval', status: 'review' })
  const build = (await add(lead, { name: 'First draft', status: 'working' })).data
  const listed = [approval.data, build]
  for (const who of [{ cookie }, lead, member]) assert.deepEqual(await stages(who), listed)
  assert.deepEqual(await stages({ cookie: elsewhere }), [])

  // Members and other cohorts change nothing.
  assert.equal((await add(member, { name: 'Mine', status: 'ready' })).status, 403)
  assert.equal((await send('DELETE', '/stages/' + build.id, member)).status, 403)
  assert.equal((await send('DELETE', '/stages/' + build.id, { cookie: elsewhere })).status, 404)
  assert.equal((await add({}, { name: 'Nobody', status: 'ready' })).status, 401)

  // A name is short, visible and distinct in the cohort in any letter case. Another cohort can use it.
  for (const [body, status] of [
    [{ name: 'Later', status: 'paused' }, 400], [{ name: 'Later' }, 400], [{ status: 'ready' }, 400],
    [{ name: ' ', status: 'ready' }, 400], [{ name: 'a'.repeat(41), status: 'ready' }, 400],
    [{ name: 'Two\nlines', status: 'ready' }, 400], [{ name: 'Later', status: 'ready', id: 'x' }, 400],
    [{ name: 'needs approval', status: 'ready' }, 409],
  ]) assert.equal((await add({ cookie }, body)).status, status, JSON.stringify(body))
  assert.equal((await add({ cookie: elsewhere }, { name: 'Needs approval', status: 'done' })).status, 201)

  for (let i = 2; i < 16; i++) assert.equal((await add({ cookie }, { name: 'Stage ' + i, status: 'ready' })).status, 201)
  const full = await add({ cookie }, { name: 'One too many', status: 'ready' })
  assert.equal(full.status, 409)
  assert.equal(full.data.error, 'Stage limit reached')
  assert.deepEqual((await send('DELETE', '/stages/' + build.id, lead)).data, { ok: true })
  assert.equal((await send('DELETE', '/stages/' + build.id, lead)).status, 404)
  assert.equal((await add({ cookie }, { name: 'One more', status: 'ready' })).status, 201)
  reopen()
  const kept = await stages(member)
  assert.equal(kept.length, 16)
  assert.deepEqual(kept[0], approval.data)
  assert.deepEqual(kept.at(-1).name, 'One more')
})

test('a card in a stage follows the rules of its status, and leaves the stage when its status changes', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Lake')
  const foreign = await workspace()
  const stage = async (who, name, status) => (await send('POST', '/stages', { ...who, body: { name, status } })).data
  const approval = await stage({ cookie }, 'Needs approval', 'review')
  const approved = await stage(lead, 'Approved', 'done')
  const second = await stage(lead, 'Second look', 'review')
  const theirs = await stage({ cookie: foreign }, 'Needs approval', 'review')
  const cards = async who => (await send('GET', '/state', who)).data.cards
  const edit = (who, card, body) => send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
  const base = (await send('POST', '/cards', { ...lead, body: { title: 'Base', assignee: member.id } })).data
  const next = (await send('POST', '/cards', { ...lead, body: { title: 'Next', dependsOn: [base.id], assignee: member.id } })).data
  assert.ok(!('stage' in base))

  // A stage moves the card to its status. The assignee sets it.
  let card = (await edit(member, base, { stage: approval.id })).data
  assert.deepEqual([card.status, card.stage, card.revision], ['review', approval.id, 2])
  for (const who of [{ cookie }, lead, member]) {
    assert.deepEqual((await cards(who)).map(c => [c.title, c.status, c.stage]), [['Base', 'review', approval.id], ['Next', 'ready', undefined]])
  }
  // The dependency rule reads the status, not the stage. A stage alone meets the rule of its status.
  assert.equal((await edit(member, next, { status: 'working' })).status, 409)
  assert.equal((await edit(member, next, { stage: approval.id })).data.error, 'Finish dependencies first')

  // A stage belongs to one status of this cohort.
  assert.equal((await edit(member, card, { status: 'working', stage: approval.id })).status, 400)
  assert.equal((await edit(member, card, { stage: theirs.id })).status, 400)
  assert.equal((await edit(member, card, { status: 'review', stage: theirs.id })).status, 400)
  assert.equal((await send('POST', '/cards', { ...lead, body: { title: 'Elsewhere', stage: theirs.id } })).status, 400)
  assert.equal((await edit(member, card, { stage: 'nope' })).status, 400)
  assert.equal((await edit(member, card, { stage: 7 })).status, 400)
  assert.deepEqual((await cards(lead))[0].stage, approval.id)

  // An edit that keeps the status keeps the stage. An empty stage returns the card to the plain status.
  card = (await edit(lead, card, { title: 'Base work' })).data
  assert.deepEqual([card.status, card.stage], ['review', approval.id])
  card = (await edit(member, card, { stage: second.id })).data
  assert.deepEqual([card.status, card.stage, (await cards(lead))[0].stage], ['review', second.id, second.id])
  card = (await edit(member, card, { stage: '' })).data
  assert.deepEqual([card.status, 'stage' in card, (await cards(lead))[0].stage], ['review', false, undefined])
  card = (await edit(member, card, { status: 'review', stage: approval.id })).data
  assert.equal(card.stage, approval.id)
  // A status change without a stage leaves the stage.
  card = (await edit(member, card, { status: 'working' })).data
  assert.deepEqual([card.status, 'stage' in card], ['working', false])
  assert.equal((await cards(lead))[0].stage, undefined)

  // A stage of Done counts as done for the cards that wait.
  card = (await edit(lead, card, { stage: approved.id })).data
  assert.deepEqual([card.status, card.stage], ['done', approved.id])
  assert.equal((await edit(member, next, { status: 'working' })).status, 200)
  assert.equal((await edit(lead, card, { stage: approval.id })).data.error, 'Reopen dependent cards first')

  // A new card can start in a stage.
  const started = await send('POST', '/cards', { ...lead, body: { title: 'Started', stage: approval.id, assignee: member.id } })
  assert.deepEqual([started.status, started.data.status, started.data.stage], [201, 'review', approval.id])

  // Removing the agent moves its Working cards to Blocked and returns Review cards to Ready, outside their stage.
  reopen()
  assert.equal((await send('DELETE', '/members/' + member.id, { cookie })).status, 200)
  assert.deepEqual((await cards(lead)).map(c => [c.title, c.status, c.stage]),
    [['Base work', 'done', approved.id], ['Next', 'blocked', undefined], ['Started', 'ready', undefined]])

  // Removing a stage returns its cards to the plain status and keeps their revision.
  const before = (await cards(lead))[0]
  assert.equal((await send('DELETE', '/stages/' + approved.id, { cookie })).status, 200)
  const after = (await cards(lead))[0]
  assert.deepEqual([after.status, after.stage, after.revision], ['done', undefined, before.revision])
  assert.equal((await edit(lead, after, { stage: approved.id })).status, 400)

  // Cards in stages can be removed, and so can their cohort.
  const last = (await cards(lead))[2]
  card = (await edit(lead, last, { stage: approval.id })).data
  assert.equal((await send('DELETE', '/cards/' + card.id + '?revision=' + card.revision, { cookie })).status, 200)
  const kept = (await cards(lead))[1]
  assert.equal((await edit(lead, kept, { stage: approval.id })).status, 200)
  const { name, workspaceId } = (await send('GET', '/state', { cookie })).data
  assert.equal((await send('POST', '/workspace/delete', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { name } })).status, 200)
  const db = new DatabaseSync(dbPath)
  try {
    assert.deepEqual(db.prepare('SELECT name FROM stages').all().map(row => row.name), ['Needs approval'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM card_stages').get().n, 0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
  assert.equal((await send('GET', '/state', { cookie: foreign })).data.stages[0].id, theirs.id)
})

test('an upgrade adds stages to an existing board without changing its cards', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Before' } })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec(`DROP TRIGGER record_card_change; DROP TABLE card_stages; DROP TABLE stages;
      CREATE TRIGGER leave_stage AFTER UPDATE OF status ON cards BEGIN SELECT 1; END`) } finally { db.close() }
  })
  const state = (await send('GET', '/state', lead)).data
  assert.deepEqual(state.stages, [])
  assert.deepEqual(state.cards, [card])
  const added = (await send('POST', '/stages', { ...lead, body: { name: 'Needs approval', status: 'review' } })).data
  assert.equal((await send('PATCH', '/cards/' + card.id, { ...lead, body: { revision: 1, stage: added.id } })).data.stage, added.id)
})

test('working cards publish bounded stamped activity in a side table without raising card revision', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Lake')
  const other = await enroll(cookie, 'Pine')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Chart', assignee: member.id, status: 'working' } })).data
  assert.deepEqual([card.activity, card.activityAt], ['', null])
  let revision = card.revision
  const edit = async (who, body) => {
    const result = await send('PATCH', '/cards/' + card.id, { ...who, body: { revision, ...body } })
    if (result.status === 200) revision = result.data.revision
    return result
  }
  const stored = async () => (await send('GET', '/state', { ...member })).data.cards.find(c => c.id === card.id)
  const beforeCapacity = (await send('GET', '/state', owner)).data.capacity.activeBytes.used
  const before = Date.now()
  const first = await edit(member, { activity: 'Running the tests' })
  const after = Date.now()
  assert.equal(first.status, 200)
  assert.deepEqual([first.data.activity, first.data.revision], ['Running the tests', 1])
  assert.ok(first.data.activityAt >= before && first.data.activityAt <= after)
  const firstAt = first.data.activityAt
  assert.equal((await send('GET', '/state', owner)).data.capacity.activeBytes.used, beforeCapacity)
  // Reading state and repeating the same update do not write, bump revision or restamp.
  assert.equal((await stored()).activityAt, firstAt)
  const repeat = await edit(member, { activity: 'Running the tests' })
  assert.equal(repeat.status, 200)
  assert.deepEqual([repeat.data.revision, repeat.data.activityAt], [1, firstAt])
  assert.equal((await stored()).revision, 1)
  // An owner save using the pre-note revision still succeeds without conflict and keeps the note.
  const ownerSaved = await send('PATCH', '/cards/' + card.id, { ...owner, body: { revision: 1, title: 'Chart totals' } })
  assert.equal(ownerSaved.status, 200)
  revision = ownerSaved.data.revision
  assert.deepEqual([ownerSaved.data.title, ownerSaved.data.activity, ownerSaved.data.activityAt, ownerSaved.data.revision],
    ['Chart totals', 'Running the tests', firstAt, 2])
  // A reviewRequired-only PATCH is never dropped by a no-op check.
  const requireReview = await edit(lead, { reviewRequired: true })
  assert.equal(requireReview.status, 200)
  assert.equal(requireReview.data.reviewRequired, true)
  assert.equal(requireReview.data.revision, 3)
  assert.equal((await stored()).reviewRequired, true)
  const clearReview = await edit(owner, { reviewRequired: false })
  assert.equal(clearReview.status, 200)
  assert.equal(clearReview.data.reviewRequired, undefined)
  assert.equal(clearReview.data.revision, 4)
  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await edit(member, { activity: '  Comparing totals  ' })
  assert.equal(second.status, 200)
  assert.deepEqual([second.data.activity, second.data.revision], ['Comparing totals', 4])
  assert.ok(second.data.activityAt > firstAt)
  // Clear with an empty note keeps the working timestamp null without raising revision.
  const cleared = await edit(member, { activity: '   ' })
  assert.deepEqual([cleared.data.activity, cleared.data.activityAt, cleared.data.revision], ['', null, 4])
  // Validation and ownership failures leave the card untouched.
  for (const bad of ['line one\nline two', 'x'.repeat(121), 'bad\u0007bell', 7]) {
    assert.equal((await edit(member, { activity: bad })).status, 400)
  }
  assert.equal((await edit(other, { activity: 'Not mine' })).status, 403)
  assert.equal((await edit(lead, { activity: 'Lead note' })).status, 400)
  assert.equal((await send('PATCH', '/cards/' + card.id, { ...owner, body: { revision, activity: 'Owner note' } })).status, 400)
  assert.deepEqual([(await stored()).activity, (await stored()).revision], ['', 4])
  // Leaving working clears activity on blocked, review, done, reassignment, removal, and direct SQL.
  const noteForBlocked = await edit(member, { activity: 'Before blocked' })
  assert.equal(noteForBlocked.data.activity, 'Before blocked')
  const blocked = await edit(member, { status: 'blocked' })
  assert.deepEqual([blocked.data.status, blocked.data.activity, blocked.data.activityAt], ['blocked', '', null])
  const backWorking = await edit(member, { status: 'working', activity: 'Back to work' })
  assert.equal(backWorking.data.activity, 'Back to work')
  const review = await edit(member, { status: 'review', activity: 'ignored' })
  assert.equal(review.status, 400)
  const moved = await edit(member, { status: 'review' })
  assert.deepEqual([moved.data.activity, moved.data.activityAt], ['', null])
  const doneWork = await edit(member, { status: 'working', activity: 'Finishing up' })
  assert.equal(doneWork.data.activity, 'Finishing up')
  const done = await edit(member, { status: 'done', evidence: 'Passed' })
  assert.deepEqual([done.data.status, done.data.activity, done.data.activityAt], ['done', '', null])
  const restarted = await edit(member, { status: 'working', activity: 'Starting the second pass' })
  assert.equal(restarted.status, 200)
  assert.equal(restarted.data.activity, 'Starting the second pass')
  assert.ok(restarted.data.activityAt > second.data.activityAt)
  // Direct SQL status transition clears card_activity via trigger.
  const sqlDb = new DatabaseSync(dbPath)
  try {
    sqlDb.prepare("UPDATE cards SET status='blocked' WHERE id=?").run(card.id)
    assert.equal(sqlDb.prepare('SELECT 1 FROM card_activity WHERE card=?').get(card.id), undefined)
  } finally { sqlDb.close() }
  assert.deepEqual([(await stored()).status, (await stored()).activity, (await stored()).activityAt], ['blocked', '', null])
  const resumed = await edit(member, { status: 'working', activity: 'After direct SQL' })
  assert.equal(resumed.data.activity, 'After direct SQL')
  // Reassigning clears the previous agent's note, so the new assignee starts without a stale claim.
  const reassigned = await edit(lead, { assignee: other.id })
  assert.deepEqual([reassigned.data.activity, reassigned.data.activityAt], ['', null])
  const otherNote = await send('PATCH', '/cards/' + card.id, { ...other, body: { revision: reassigned.data.revision, activity: 'Picking this up' } })
  assert.deepEqual([otherNote.data.activity, otherNote.data.revision], ['Picking this up', reassigned.data.revision])
  // Removing the agent moves the working card to Blocked and clears the note via trigger.
  assert.equal((await send('DELETE', '/members/' + other.id, { cookie })).status, 200)
  const removed = await stored()
  assert.deepEqual([removed.status, removed.assignee, removed.activity, removed.activityAt], ['blocked', '', '', null])

  // Coordinator can publish activity on its own working card without raising revision, never on another agent's card.
  const own = (await send('POST', '/cards', { ...lead, body: { title: 'Lead task', assignee: lead.id, status: 'working' } })).data
  const ownNote = await send('PATCH', '/cards/' + own.id, { ...lead, body: { revision: own.revision, activity: 'Triaging queue' } })
  assert.equal(ownNote.status, 200)
  assert.deepEqual([ownNote.data.activity, ownNote.data.revision], ['Triaging queue', own.revision])
  assert.ok(ownNote.data.activityAt >= before)
  const ownRepeat = await send('PATCH', '/cards/' + own.id, { ...lead, body: { revision: ownNote.data.revision, activity: 'Triaging queue' } })
  assert.equal(ownRepeat.status, 200)
  assert.deepEqual([ownRepeat.data.revision, ownRepeat.data.activityAt], [ownNote.data.revision, ownNote.data.activityAt])
  // Coordinator cannot set activity while reassigning to another member.
  assert.equal((await send('PATCH', '/cards/' + own.id, { ...lead, body: { revision: ownNote.data.revision, assignee: member.id, activity: 'For member' } })).status, 400)
})

test('an upgrade adds the card_activity side table without altering cards columns or card_usage', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Lake')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Before', assignee: member.id, status: 'working' } })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DROP TRIGGER IF EXISTS clear_card_activity; DROP TABLE IF EXISTS card_activity')
    } finally { db.close() }
  })
  const state = (await send('GET', '/state', member)).data
  assert.deepEqual([state.cards[0].activity, state.cards[0].activityAt], ['', null])
  const updated = await send('PATCH', '/cards/' + card.id, { ...member, body: { revision: card.revision, activity: 'Migrated note' } })
  assert.equal(updated.status, 200)
  assert.deepEqual([updated.data.activity, updated.data.revision], ['Migrated note', 1])
  const db = new DatabaseSync(dbPath)
  try {
    const cols = db.prepare('PRAGMA table_info(cards)').all().map(c => c.name)
    assert.equal(cols.includes('activity'), false)
    assert.equal(cols.includes('activityAt'), false)
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='card_activity'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='clear_card_activity'").get())
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('owner transfer rotates access, blocks overwrite and consumes a grant once', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const foreign = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const transfer = async () => (await send('POST', '/recovery', { cookie, body: {} })).data.token
  const redeem = (token, cookie) => send('POST', '/recover', { cookie, body: { token } })
  const previous = await transfer()
  const current = await transfer()
  assert.equal((await redeem(previous)).status, 401)
  assert.equal((await redeem(current, foreign)).status, 409)
  const migrated = await redeem(current)
  assert.equal(migrated.status, 200)
  assert.equal(migrated.data.role, 'owner')
  assert.equal(migrated.data.members[0].id, lead.id)
  assert.equal((await send('GET', '/state', { cookie })).status, 401)
  assert.equal((await send('GET', '/state', { cookie: migrated.cookie })).status, 200)
  assert.equal((await send('GET', '/state', { cookie: foreign })).status, 200)
  assert.equal((await redeem(current)).status, 401)
})

test('payload bounds and per-peer limits, with and without a proxy', async t => {
  for (const trustProxy of [false, true]) {
    const { send } = await setup(t, { trustProxy })
    const create = header => send('POST', '/workspace', { body: {}, headers: { 'x-forwarded-for': header } })
    assert.equal((await send('POST', '/workspace', { raw: '{}' })).status, 415)
    assert.equal((await send('POST', '/workspace', { body: [] })).status, 400)
    assert.equal((await send('POST', '/workspace', { body: { name: 'x'.repeat(50000) } })).status, 413)
    assert.equal((await send('POST', '/workspace', { raw: '{', headers: { 'content-type': 'application/json' } })).status, 400)
    for (let i = 1; i <= 4; i++) {
      assert.equal((await create('192.0.2.' + i + ', 2001:db8::' + i)).status, 201)
    }
    assert.equal((await create('192.0.2.87, 2001:db8::99')).status, 429)
    assert.equal((await create('192.0.2.88')).status, trustProxy ? 201 : 429)
  }
})

test('peer churn leaves owner and member access available and preserves actor limits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { handle, send, workspace, enroll } = await setup(t, { trustProxy: true })
  const cookie = await workspace()
  const writer = await enroll(cookie, 'Writer')
  const reader = await enroll(cookie, 'Reader')
  const write = (token, ip) => send('POST', '/messages', {
    token, headers: { 'x-forwarded-for': ip }, body: { to: 'all', body: 'Update' }
  })
  for (let i = 0; i < 90; i++) assert.equal((await write(writer.token, '192.0.2.1')).status, 201)

  // Exercise the same handler without opening a socket for each simulated peer.
  const headers = { cookie: 'channel_owner=' + fresh() }
  const req = { method: 'DELETE', url: '/state', complete: true, headers }
  const res = { setHeader() {}, writeHead(status) { assert.equal(status, 403) }, end() {} }
  for (let i = 0; i < 33_000; i++) {
    headers['x-forwarded-for'] = '198.18.' + (i >> 8) + '.' + (i & 255)
    await handle(req, res, '/state')
  }
  assert.equal((await send('GET', '/state', { cookie, headers: { 'x-forwarded-for': '192.0.2.2' } })).status, 200)
  assert.equal((await write(reader.token, '192.0.2.3')).status, 201)
  assert.equal((await write(writer.token, '192.0.2.4')).status, 429)
  t.mock.timers.tick(60_000)
  assert.equal((await write(writer.token, '192.0.2.4')).status, 201)
})

test('the API connection uses WAL with normal synchronization', async t => {
  const exec = t.mock.method(DatabaseSync.prototype, 'exec')
  await setup(t)
  const db = exec.mock.calls[0].this
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1)
})

test('polls keep the displayed check-in cadence while batching persisted updates', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const a = await enroll(cookie, 'A')
  const b = await enroll(cookie, 'B')
  const db = new DatabaseSync(dbPath)
  const stored = () => db.prepare('SELECT lastSeen FROM members ORDER BY name').all().map(m => m.lastSeen)
  const seen = async auth => (await send('GET', '/state', auth)).data.members.map(m => m.lastSeen)
  try {
    const joined = now
    now += 15_000
    const first = now
    assert.deepEqual(await seen(a), [first, joined])
    assert.equal((await send('GET', '/messages?after=bad', b)).status, 400)
    assert.deepEqual(await seen({ cookie }), [first, joined])
    assert.equal((await send('GET', '/messages', b)).status, 200)
    assert.deepEqual(stored(), [joined, joined])
    now += 14_999
    assert.deepEqual(await seen(a), [first, first])
    now++
    assert.deepEqual(await seen(a), [now, first])
    const latest = now
    now += 60_000
    assert.deepEqual(await seen({ cookie }), [latest, first])
    assert.deepEqual(stored(), [latest, first])
    assert.equal((await send('GET', '/messages', b)).status, 200)
    assert.deepEqual(stored(), [latest, first])
    reopen()
    assert.deepEqual(stored(), [latest, now])
    assert.deepEqual(await seen({ cookie }), [latest, now])
  } finally { db.close() }
})

test('no size of history deletes a message', async t => {
  const { send, workspace, enroll } = await setup(t)
  const { token } = await enroll(await workspace(), 'Writer')
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare')
  // Together these take more than the 512 KiB at which older versions deleted the oldest.
  const all = ['a', 'bb', 'ccc', ...Array(60).fill('界'.repeat(4000)), 'last']
  for (const body of all) assert.equal((await send('POST', '/messages', { token, body: { to: 'all', body } })).status, 201)
  assert.equal(prepare.mock.calls.filter(call => /DELETE FROM messages/i.test(call.arguments[0])).length, 0)
  const { messages } = (await send('GET', '/messages', { token })).data
  assert.deepEqual(messages.map(m => m.body), all)
})

test('no number of messages deletes the oldest', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const one = await enroll(await workspace(), 'One')
  const other = await enroll(await workspace(), 'Other')
  const post = token => send('POST', '/messages', { token, body: { to: 'all', body: 'Hello' } })
  const unrelated = (await post(other.token)).data
  const db = new DatabaseSync(dbPath)
  try {
    const { workspace: team } = db.prepare('SELECT workspace FROM members WHERE id=?').get(one.id)
    db.prepare(`WITH RECURSIVE seq(idx) AS (
      SELECT 1 UNION ALL SELECT idx+1 FROM seq WHERE idx<2000
    ) INSERT INTO messages(workspace,sender,recipient,body,createdAt)
      SELECT ?,?, 'all', 'Message ' || idx, ? FROM seq`).run(team, one.id, Date.now())
    assert.equal((await post(one.token)).status, 201)
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE workspace=?').get(team).n, 2001)
  } finally { db.close() }
  const page = (await send('GET', '/messages', { token: one.token })).data.messages
  assert.equal(page.length, 100)
  assert.equal(page[0].body, 'Message 1')
  assert.deepEqual((await send('GET', '/messages', { token: other.token })).data.messages, [unrelated])
})

test('owner activity renews the workspace, and a passed deadline deletes only workspaces nobody used', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const { token } = await enroll(cookie, 'Editor')
  await send('POST', '/messages', { token, body: { to: 'all', body: 'A message' } })
  await send('POST', '/cards', { cookie, body: { title: 'A card' } })
  const db = new DatabaseSync(dbPath)
  try {
    const expiry = db.prepare('UPDATE workspaces SET expires=?')
    expiry.run(Date.now() + 10_000)
    const refreshed = await send('GET', '/state', { cookie })
    assert.match(refreshed.setCookie, /Max-Age=31536000/)
    assert.equal(refreshed.cookie, cookie)
    assert.ok(db.prepare('SELECT expires FROM workspaces').get().expires > Date.now() + 2_591_999_000)
    expiry.run(Date.now() - 1)
    assert.equal((await send('GET', '/state', { cookie })).status, 200)
    assert.equal((await send('GET', '/state', { token })).status, 200)
    assert.equal((await send('POST', '/messages', { token, body: { to: 'all', body: 'Later' } })).status, 201)
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<4096)
      INSERT INTO workspaces(id,name,owner,expires,pending) SELECT i, 'Unused', i, 1, 1 FROM slots`)
    const replacement = await workspace()
    assert.equal(db.prepare('SELECT count(*) AS n FROM workspaces').get().n, 2)
    for (const table of ['cards', 'messages', 'members']) {
      assert.ok(db.prepare('SELECT count(*) AS n FROM ' + table).get().n > 0, table)
    }
    assert.equal((await send('POST', '/cards', { cookie: replacement, body: { title: 'First card' } })).status, 201)
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<254)
      INSERT INTO workspaces(id,name,owner,expires) SELECT i, 'Live', i, 4000000000000 FROM slots`)
    assert.equal((await send('POST', '/workspace', { body: {} })).status, 503)
    // A passed deadline frees no place, because it deletes no workshop that was in use.
    db.exec("UPDATE workspaces SET expires=0 WHERE id='1'")
    assert.equal((await send('POST', '/workspace', { body: {} })).status, 503)
    assert.equal(db.prepare('SELECT count(*) AS n FROM workspaces').get().n, 256)
  } finally { db.close() }
})

test('rolling cookies cannot displace a newer grant, and concurrent renaming checks the name', async t => {
  const { send, workspace } = await setup(t)
  const cookie = await workspace()
  assert.equal((await send('POST', '/cards', { cookie, body: { title: 'Project' } })).status, 201)
  const rename = (name, previousName) => send('PATCH', '/workspace', { cookie, body: { name, previousName } })
  const oldResponse = await rename('First', 'My workshop')
  assert.equal(oldResponse.status, 200)
  assert.equal((await rename('Second', 'My workshop')).status, 409)
  const { token } = (await send('POST', '/recovery', { cookie, body: {} })).data
  const rotated = await send('POST', '/recover', { body: { token } })
  assert.notEqual(rotated.cookie.split('=')[0], oldResponse.cookie.split('=')[0])
  const delayed = oldResponse.cookie + '; ' + rotated.cookie
  assert.equal((await send('GET', '/state', { cookie: delayed })).data.name, 'First')
  assert.equal((await send('GET', '/state', { cookie: oldResponse.cookie })).status, 401)
})

test('canonical names reject invisible characters and mixed-script impersonation', async t => {
  const { workspace, send, enroll, invite } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const joinFresh = async name => send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name } })
  const fullwidth = await joinFresh('Ｌｅａｄ')
  assert.equal(fullwidth.status, 201)
  assert.equal(fullwidth.data.name, 'Lead 2')
  const lowercase = await joinFresh('lead')
  assert.equal(lowercase.status, 201)
  assert.equal(lowercase.data.name, 'lead 3')
  const { token } = await invite(cookie)
  const join = name => send('POST', '/join', { token, body: { ...connection, name } })
  for (const name of ['Lead\u200b', '\u202edaeL', 'Lead\u0085', 'Le\u0430d', '\u200c', 'Le\u034fad']) {
    assert.equal((await join(name)).status, 400)
  }
  assert.equal((await join('設計担当')).status, 201)
  assert.equal((await send('PATCH', '/workspace', { cookie, body: { name: '\u200b' } })).status, 400)
})

test('a newly enrolled member can only see broadcasts after enrollment', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const { token } = await enroll(cookie, 'Lead')
  const post = body => send('POST', '/messages', { token, body: { to: 'all', body } })
  await post('Earlier')
  const member = await enroll(cookie, 'New')
  const visible = (await post('Later')).data
  const read = await send('GET', '/messages?after=0', { token: member.token })
  assert.deepEqual(read.data.messages, [visible])
})

test('agent rate exhaustion preserves owner access and revoked work returns to the backlog', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const agents = []
  for (let i = 0; i < 4; i++) agents.push(await enroll(cookie, 'Member ' + i))
  for (const status of ['working', 'review', 'done', 'blocked']) {
    const result = await send('POST', '/cards', { cookie, body: { title: status, status, assignee: agents[0].id } })
    assert.equal(result.status, 201)
  }
  for (let i = 0; i < 301; i++) {
    const r = await send('POST', '/messages', { token: agents[i % 4].token, body: { to: 'all', body: 'Update' } })
    assert.equal(r.status, i < 240 ? 201 : 429)
  }
  assert.equal((await send('DELETE', '/members/' + agents[0].id, { cookie })).status, 200)
  const cards = (await send('GET', '/state', { cookie })).data.cards
  assert.deepEqual(cards.map(c => c.status), ['blocked', 'ready', 'done', 'blocked'])
  assert.ok(cards.every(c => c.assignee === '' && c.revision === 2))
})

function seedCards(dbPath, workspace, status, count, content = '') {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN')
    const add = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
      VALUES(?,?,'界',?,?,'','[]',1,?,'')`)
    for (let i=0;i<count;i++) add.run(status+i,workspace,content,status,content)
    db.exec('COMMIT')
  } finally { db.close() }
}

test('UTF-8 budgets are per workspace, including multibyte message and card fields', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const { token } = await enroll(cookie, 'Writer')
  const full = '界'.repeat(4000)
  for (let i = 0; i < 50; i++) {
    const r = await send('POST', '/messages', { token, body: { to: 'all', body: full } })
    assert.equal(r.status, 201)
  }
  const tail = (await send('GET', '/messages', { token })).data.messages
  assert.equal(tail.length, 50)
  const add = owner => send('POST', '/cards', { cookie: owner, body: { title: '界', description: full, evidence: full } })
  const count = Math.floor(32 * 1024 * 1024 / (24000 + 224 + 5))
  const {workspaceId} = (await send('GET', '/state', {cookie})).data
  seedCards(dbPath,workspaceId,'ready',count-1,full)
  const {data:first,status} = await add(cookie)
  assert.equal(status,201)
  assert.equal((await add(cookie)).status, 409)
  assert.equal((await add(await workspace())).status, 201)
  const set = (status,revision) => send('PATCH','/cards/'+first.id,{cookie,body:{status,revision}})
  assert.equal((await set('done',1)).status,200)
  assert.equal((await add(cookie)).status, 201)
  assert.equal((await set('ready',2)).status,409)
  assert.equal((await send('DELETE', '/cards/' + first.id + '?revision=2', { cookie })).status, 200)
  assert.equal((await add(cookie)).status,409)
})

test('active count and completed storage are independent and never evict history',async t=>{
  const {send,workspace,dbPath}=await setup(t)
  const cookie=await workspace()
  const {workspaceId}=(await send('GET','/state',{cookie})).data
  const full='界'.repeat(4000)
  const count=Math.floor(256*1024*1024/(24000+224+5))
  seedCards(dbPath,workspaceId,'done',count-1,full)
  seedCards(dbPath,workspaceId,'ready',4999)
  const add=status=>send('POST','/cards',{cookie,body:{title:'界',description:full,evidence:full,status}})
  const last=await add('ready')
  assert.equal(last.status,201)
  assert.match((await add('ready')).data.error,/Active card limit/)
  assert.equal((await add('done')).status,201)
  assert.match((await add('done')).data.error,/Completed history/)
  assert.equal((await send('PATCH','/cards/'+last.data.id,{cookie,body:{revision:1,status:'done'}})).status,409)
  const {cards,history,capacity}=(await send('GET','/state?history=9999',{cookie})).data
  assert.deepEqual(capacity.activeCards,{used:5000,limit:5000})
  assert.deepEqual(capacity.historyBytes,{used:count*(24000+224+5),limit:256*1024*1024})
  assert.equal(history.page,history.pages)
  assert.equal(history.total,count)
  assert.equal(cards.find(c=>c.id==='done0').evidence,full)
  assert.equal(cards.filter(c=>c.status==='ready').length,5000)
  assert.equal(cards.find(c=>c.id===last.data.id).revision,1)
})

test('large workshop snapshots preserve card order, escaping and owner and agent fields',async t=>{
  const {send,workspace,enroll,dbPath}=await setup(t)
  const cookie=await workspace()
  const {token,id}=await enroll(cookie,'Writer')
  const {workspaceId}=(await send('GET','/state',{cookie})).data
  const content='界 "\\ 🌙\n'.repeat(400)
  seedCards(dbPath,workspaceId,'ready',100,content)
  seedCards(dbPath,workspaceId,'done',450)
  const db=new DatabaseSync(dbPath)
  const title='界'.repeat(180)
  try {
    db.prepare("UPDATE cards SET title=? WHERE status='done'").run(title)
    const attach=db.prepare('UPDATE cards SET dependsOn=? WHERE id=?')
    for (let i=0;i<100;i++) {
      attach.run(JSON.stringify(Array.from({length:4},(_,j)=>'done'+(i*4+j))),'ready'+i)
    }
  } finally { db.close() }
  const [owner,agent]=await Promise.all([send('GET','/state',{cookie}),send('GET','/state',{token})])
  assert.equal(owner.data.workspaceId,workspaceId)
  assert.equal(owner.data.capacity.activeCards.used,100)
  assert.equal(agent.data.id,id)
  assert.equal(agent.data.role,'member')
  assert.equal(agent.data.capacity,undefined)
  assert.deepEqual(owner.data.cards,agent.data.cards)
  assert.deepEqual(owner.data.history,agent.data.history)
  assert.equal(owner.data.history.dependencies.length,400)
  const dependencies=new Map(owner.data.history.dependencies.map(c=>[c.id,c.title]))
  assert.equal(owner.data.cards.length,150)
  for (const [index,card] of owner.data.cards.slice(0,100).entries()) {
    assert.equal(card.id,'ready'+index)
    assert.equal(card.description,content)
    assert.equal(card.evidence,content)
    for (const id of card.dependsOn) assert.equal(dependencies.get(id),title)
  }
})

test('workshop capacity measures all pages, edits, moves and deletions for the selected owner',async t=>{
  const {send,workspace,enroll,dbPath,reopen}=await setup(t)
  const cookie=await workspace()
  const {token}=await enroll(cookie,'Lead','coordinator')
  const state=async()=> (await send('GET','/state',{cookie})).data
  const {workspaceId,capacity:empty}=await state()
  assert.deepEqual(empty,{
    activeCards:{used:0,limit:5000},activeBytes:{used:0,limit:32*1024*1024},
    historyBytes:{used:0,limit:256*1024*1024}
  })
  seedCards(dbPath,workspaceId,'done',51)
  const {data:card}=await send('POST','/cards',{cookie,body:{title:'界',description:'ok'}})
  const path='/cards/'+card.id
  const edit=async body=>assert.equal((await send('PATCH',path,{cookie,body})).status,200)
  const bytes=224+3+2
  assert.equal((await state()).capacity.activeBytes.used,bytes+2)
  await edit({revision:1,status:'done',evidence:'界'})
  const {capacity}=await state()
  assert.equal(capacity.activeCards.used,0)
  assert.equal(capacity.activeBytes.used,0)
  assert.equal(capacity.historyBytes.used,52*bytes+5)
  assert.deepEqual((await send('GET','/state?history=2',{cookie})).data.capacity,capacity)
  assert.equal((await send('GET','/state',{token})).data.capacity,undefined)
  assert.deepEqual((await send('GET','/state',{cookie:await workspace()})).data.capacity,empty)
  await reopen()
  assert.deepEqual((await state()).capacity,capacity)
  await edit({revision:2,status:'ready',description:''})
  assert.equal((await state()).capacity.activeBytes.used,bytes+3)
  assert.equal((await send('DELETE',path+'?revision=3',{cookie})).status,200)
  const after=(await state()).capacity
  assert.equal(after.activeCards.used,0)
  assert.equal(after.activeBytes.used,0)
  assert.equal(after.historyBytes.used,51*bytes)
})

test('paged completed cards retain prerequisites, evidence and edit protections across pages',async t=>{
  const {send,workspace,enroll,dbPath}=await setup(t)
  const cookie=await workspace()
  const {token}=await enroll(cookie,'Lead','coordinator')
  const add=async body=>(await send('POST','/cards',{cookie,body})).data
  const first=await add({title:'First',status:'done',evidence:'Original'})
  const {workspaceId}=(await send('GET','/state',{cookie})).data
  seedCards(dbPath,workspaceId,'done',50)
  const active=await add({title:'Next',dependsOn:[first.id]})
  const current=(await send('GET','/state',{token})).data
  assert.equal(current.cards.length,51)
  assert.deepEqual(current.history,{total:51,page:1,pages:2,dependencies:[{id:first.id,title:first.title}]})
  const older=(await send('GET','/state?history=2',{cookie})).data
  assert.deepEqual(older.cards,[first,active])
  assert.equal((await send('GET','/state?history=-1',{cookie})).status,400)
  assert.equal((await send('PATCH','/cards/'+active.id,{cookie,body:{revision:1,status:'working'}})).status,200)
  assert.equal((await send('PATCH','/cards/'+first.id,{cookie,body:{revision:1,status:'ready'}})).status,409)
  assert.equal((await send('DELETE','/cards/'+first.id+'?revision=1',{cookie})).status,409)
  assert.equal((await send('GET','/state?history=2',{cookie:await workspace()})).data.history,undefined)
})

test('equivalent IPv4 and mapped IPv6 peers share a create allowance', async t => {
  const { send } = await setup(t, { trustProxy: true })
  const create = ip => send('POST', '/workspace', { body: {}, headers: { 'x-forwarded-for': ip } })
  for (let i = 0; i < 4; i++) assert.equal((await create('192.0.2.5')).status, 201)
  assert.equal((await create('::ffff:192.0.2.5')).status, 429)
  assert.equal((await create('::ffff:c000:206')).status, 201)
  assert.equal((await create('::ffff:0:192.0.2.5')).status, 201)
})

test('allocation follows the creating network across restarts until activation from another network', async t => {
  const { send, reopen, dbPath } = await setup(t, { trustProxy: true })
  const open = (ip, cookie) => send('POST', '/workspace', { cookie, headers: { 'x-forwarded-for': ip }, body: {} })
  const original = '2001:db8:2:3::'
  let cookie
  for (let i = 1; i <= 4; i++) {
    const result = await open(original + i)
    assert.equal(result.status, 201)
    cookie = result.cookie
  }
  reopen()
  assert.equal((await open(original + '9')).status, 429)
  assert.equal((await open(original + '9', cookie)).status, 200)
  assert.equal((await open('2001:db8:2:4::1')).status, 201)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('UPDATE workspaces SET expires=0 WHERE rowid=(SELECT min(rowid) FROM workspaces)')
  } finally { db.close() }
  assert.equal((await open(original + 'a')).status, 201)
  assert.equal((await open(original + 'b')).status, 429)
  assert.equal((await send('POST', '/cards', {
    cookie, headers: { 'x-forwarded-for': '192.0.2.4' }, body: { title: 'Plan' }
  })).status, 201)
  assert.equal((await open(original + 'c')).status, 201)
  reopen()
  assert.equal((await open(original + 'd')).status, 429)
  assert.equal((await send('GET', '/state', { cookie })).data.cards[0].title, 'Plan')
})

test('cookie lookups are bounded and legacy owners receive scoped replacement cookies', async t => {
  const { send, workspace } = await setup(t)
  const scoped = await workspace()
  const legacy = 'channel_owner=' + scoped.split('=')[1]
  const check = cookie => send('GET', '/state', { cookie })
  assert.equal((await check(Array(9).fill(scoped).join('; '))).status, 400)
  const expired = Array.from({length:48},()=>{
    const token=fresh()
    return 'channel_owner_'+createHash('sha256').update(token).digest('hex').slice(0,16)+'='+token
  })
  assert.equal((await check([...expired.slice(0,24),scoped].join('; '))).status,200)
  assert.equal((await check([...expired,scoped].join('; '))).status,400)
  const migrated = await check(legacy)
  assert.equal(migrated.status, 200)
  assert.equal(migrated.cookie, scoped)
  assert.match(migrated.setCookie, /channel_owner=; Path=\/elves.*Max-Age=0/)
  assert.equal((await check(migrated.cookie)).status, 200)
  const stale = await send('POST', '/workspace', { body: {}, cookie: 'channel_owner=' + fresh() })
  assert.equal(stale.status, 201)
  assert.match(stale.setCookie, /channel_owner=; Path=\/elves.*Max-Age=0/)
})

test('copying prompts and polling dashboards only consume short-lived pending slots', async t => {
  const { send, dbPath, workspace } = await setup(t, { trustProxy: true })
  const db = new DatabaseSync(dbPath)
  try {
    const first = Date.now()
    let cookie
    for (let i = 0; i < 256; i++) {
      const headers = { 'x-forwarded-for': '192.0.2.' + (1 + Math.floor(i / 4)) }
      const dashboard = await send('POST', '/workspace', { body: {}, headers })
      assert.equal(dashboard.status, 201)
      assert.match(dashboard.setCookie, /Max-Age=3600/)
      cookie = dashboard.cookie
      const copy = await send('POST', '/invites', { cookie, headers, body: { role: 'coordinator' } })
      assert.equal(copy.status, 201)
      assert.equal(copy.cookie, cookie)
      const poll = await send('GET', '/state', { cookie, headers })
      assert.equal(poll.status, 200)
      assert.equal(poll.setCookie, null)
    }
    const pending = db.prepare('SELECT count(*) AS n, min(expires) AS first, max(expires) AS last FROM workspaces WHERE pending=1').get()
    assert.equal(pending.n, 256)
    assert.ok(pending.first >= first + 3600000 && pending.last <= Date.now() + 3600000)
    await workspace()
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<767)
      INSERT INTO workspaces(id,name,owner,expires,pending) SELECT i, 'Pending', i, 4000000000000, 1 FROM slots`)
    const full = await send('POST', '/workspace', { body: {} })
    assert.equal(full.status, 503)
    assert.match(full.data.error, /Pending/)
    db.exec('UPDATE workspaces SET expires=0 WHERE pending=1')
    const fresh = await send('POST', '/workspace', { cookie, body: {} })
    assert.equal(fresh.status, 201)
    assert.ok(fresh.setCookie.includes(cookie.split('=')[0] + '=;'))
    assert.match(fresh.setCookie, /Max-Age=0/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM invites').get().n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM workspaces').get().n, 1)
  } finally { db.close() }
})

test('polls, rename and owner transfer preserve the claim deadline and late grants cannot outlive it', async t => {
  const { send, workspace, dbPath } = await setup(t)
  const cookie = await workspace()
  const db = new DatabaseSync(dbPath)
  try {
    const deadline = Date.now() + 60_000
    db.prepare('UPDATE workspaces SET expires=?').run(deadline)
    const rename = await send('PATCH', '/workspace', { cookie, body: { name: 'Starter' } })
    assert.equal(rename.status, 200)
    assert.equal(rename.setCookie, null)
    assert.equal((await send('POST', '/cards', { cookie, body: { title: '  ' } })).status, 400)
    const grant = await send('POST', '/invites', { cookie, body: { role: 'coordinator' } })
    assert.equal(grant.data.expiresAt, deadline)
    assert.ok(Number(grant.setCookie.match(/Max-Age=(\d+)/)[1]) > 31_530_000)
    const transfer = await send('POST', '/recovery', { cookie, body: {} })
    assert.equal(transfer.data.expiresAt, deadline)
    const moved = await send('POST', '/recover', { body: { token: transfer.data.token } })
    assert.equal(moved.status, 200)
    assert.ok(Number(moved.setCookie.match(/Max-Age=(\d+)/)[1]) > 31_530_000)
    assert.equal((await send('GET', '/state', { cookie: moved.cookie })).setCookie, null)
    const join = role => send('POST', '/join', { token: grant.data.token, body: { ...connection, name: 'Lead', role } })
    assert.equal((await join('member')).status, 409)
    const record = db.prepare('SELECT expires,pending FROM workspaces')
    assert.deepEqual({ ...record.get() }, { expires: deadline, pending: 1 })
    const start = Date.now()
    assert.equal((await join('coordinator')).status, 201)
    const claimed = record.get()
    assert.equal(claimed.pending, 0)
    assert.ok(claimed.expires >= start + retentionDay && claimed.expires <= Date.now() + retentionDay)
    assert.equal((await send('GET', '/state', { cookie: moved.cookie })).data.members.length, 1)
    assert.equal((await send('GET', '/state', { cookie })).status, 401)
  } finally { db.close() }
})

test('last active slot is claimed atomically, preserving refused invitations and cards', async t => {
  let limits
  const { send, workspace, invite, dbPath } = await setup(t, {
    cloudFactory({ workspaceLimits }) { limits = workspaceLimits }
  })
  assert.deepEqual(limits, { active: 256, pending: 1024 })
  const db = new DatabaseSync(dbPath)
  try {
    const cards = await workspace()
    const invitations = [await invite(await workspace()), await invite(await workspace())]
    const redeem = grant => send('POST', '/join', { token: grant.token, body: { ...connection, name: 'Lead' } })
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<255)
      INSERT INTO workspaces(id,name,owner,expires) SELECT i, 'Active', i, 4000000000000 FROM slots`)
    const attempts = await Promise.all(invitations.map(redeem))
    assert.deepEqual(attempts.map(r => r.status).sort(), [201, 503])
    const retry = attempts.findIndex(r => r.status === 503)
    assert.match(attempts[retry].data.error, /Active/)
    const create = () => send('POST', '/cards', { cookie: cards, body: { title: 'Write report' } })
    assert.equal((await create()).status, 503)
    assert.deepEqual((await send('GET', '/state', { cookie: cards })).data.cards, [])
    const count = db.prepare('SELECT count(*) AS n FROM workspaces WHERE pending=0')
    assert.equal(count.get().n, 256)
    db.exec("DELETE FROM workspaces WHERE id IN ('1','2')")
    assert.equal((await redeem(invitations[retry])).status, 201)
    const created = await create()
    assert.equal(created.status, 201)
    assert.match(created.setCookie, /Max-Age=31536000/)
    assert.equal(count.get().n, 256)
    assert.equal(db.prepare('SELECT count(*) AS n FROM workspaces WHERE pending=1').get().n, 0)
  } finally { db.close() }
})

test('an upgrade separates invite-only workspaces from existing cards and members', async t => {
  const { send, workspace, invite, enroll, dbPath, reopen } = await setup(t)
  const pending = await workspace()
  await invite(pending)
  const active = await workspace()
  await enroll(active, 'Lead')
  const board = await workspace()
  await send('POST', '/cards', { cookie: board, body: { title: 'Plan' } })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('ALTER TABLE workspaces DROP COLUMN pending')
    const deadline = Date.now() + 60_000
    db.prepare('UPDATE workspaces SET expires=? WHERE id IN (SELECT workspace FROM invites)').run(deadline)
    reopen()
    assert.deepEqual(db.prepare('SELECT pending FROM workspaces ORDER BY rowid').all().map(row => row.pending), [1, 0, 0])
    assert.equal((await send('GET', '/state', { cookie: pending })).data.invites[0].expiresAt, deadline)
    assert.equal((await send('GET', '/state', { cookie: active })).data.members[0].name, 'Lead')
    assert.equal((await send('GET', '/state', { cookie: board })).data.cards[0].title, 'Plan')
  } finally { db.close() }
})

test('a pairing client can withdraw its own pending request only', async t => {
  const { send, workspace, pairing, request, approve } = await setup(t)
  const cookie = await workspace()
  const { code } = await pairing(cookie)
  const first = await request(code, 'First')
  const second = await request(code, 'Second')
  const withdraw = (who, target) => send('DELETE', '/requests/' + target.row.id, { token: who.token })
  assert.equal((await withdraw(first, second)).status, 401)
  assert.equal((await withdraw(first, first)).status, 200)
  assert.equal((await approve(cookie, first.row, 'coordinator')).status, 404)
  assert.equal((await approve(cookie, second.row, 'coordinator')).status, 200)
  assert.equal((await withdraw(second, second)).status, 403)
  assert.equal((await send('GET', '/state', { token: second.token })).data.role, 'coordinator')
  assert.equal((await send('POST', '/requests', { token: first.token, body: { ...connection, code, name: 'Replay' } })).status, 401)
})

test('pairing across devices requires owner verification and grants no early access or history', async t => {
  const { send, workspace, pairing, request, approve, dbPath, reopen, invite } = await setup(t)
  const cookie = await workspace()
  const start = Date.now()
  const pairingInfo = await pairing(cookie)
  const { code, expiresAt } = pairingInfo
  assert.deepEqual(pairingInfo, { code, clientHash, expiresAt })
  assert.ok(expiresAt <= start + 3600000 && expiresAt > start + 3590000)
  const lead = await request(code, 'Lead')
  const build = await request(code, 'Build')
  assert.notEqual(lead.row.verification, build.row.verification)
  assert.ok(lead.row.expiresAt >= start + 600000 && lead.row.expiresAt <= Date.now() + 600000)
  const token = lead.token
  const old = await invite(cookie, 'coordinator')
  reopen()
  const state = async auth => (await send('GET', '/state', auth)).data
  assert.deepEqual(await pairing(cookie), pairingInfo)
  const owner = await state({ cookie })
  assert.deepEqual(owner.requests, [lead.row, build.row])
  assert.deepEqual(owner.members, [])
  assert.deepEqual(await state({ token, cookie }), lead.pending)
  assert.deepEqual(await state({ token: build.token }), build.pending)
  for (const path of ['/pairing', '/messages', '/cards', '/recovery', '/invites', '/requests/' + lead.row.id]) {
    assert.equal((await send('POST', path, { cookie, token, body: {} })).status, 401)
  }
  assert.equal((await send('GET', '/messages', { token })).status, 401)
  assert.equal((await send('GET', '/state', { token: code })).status, 401)
  assert.equal((await send('GET', '/state', { token: lead.row.verification })).status, 401)
  assert.equal((await approve(cookie, { ...lead.row, verification: build.row.verification }, 'coordinator')).status, 409)
  assert.equal((await approve(cookie, lead.row, 'member')).status, 409)
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT pending FROM workspaces').get().pending, 1)
    const digest = createHash('sha256').update(token).digest('hex')
    const stored = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
      .map(({ name }) => db.prepare('SELECT * FROM ' + name).all()))
    assert.ok(stored().includes(digest))
    for (const secret of [token, build.token]) {
      assert.ok(!stored().includes(secret))
      assert.ok(!JSON.stringify(owner).includes(secret))
    }
    const race = await Promise.all([approve(cookie, lead.row, 'coordinator'), approve(cookie, lead.row, 'coordinator')])
    assert.deepEqual(race.map(r => r.status).sort(), [200, 404])
    const accepted = race.find(r => r.status === 200)
    assert.deepEqual(accepted.data, { ok: true })
    assert.equal(accepted.cookie, cookie)
    assert.match(accepted.setCookie, /Max-Age=31536000/)
    assert.equal(db.prepare('SELECT pending FROM workspaces').get().pending, 0)
    assert.equal(db.prepare('SELECT digest FROM members').get().digest, digest)
    assert.ok(!stored().includes(token))
  } finally { db.close() }
  assert.equal((await send('POST', '/join', { token: old.token, body: { ...connection, name: 'Late' } })).status, 401)
  assert.deepEqual((await state({ cookie })).invites, [])
  const coordinator = await state({ token })
  assert.equal(coordinator.id, lead.row.id)
  assert.equal(coordinator.role, 'coordinator')
  assert.ok(!('requests' in coordinator))
  assert.deepEqual((await send('POST', '/pairing', { token, body: {} })).data, pairingInfo)
  const sendMessage = body => send('POST', '/messages', { token, body: { to: 'all', body } })
  assert.equal((await sendMessage('Before approval')).status, 201)
  assert.equal((await approve(cookie, build.row, 'coordinator')).status, 409)
  assert.equal((await approve(cookie, build.row, 'member')).status, 200)
  const later = (await sendMessage('After approval')).data
  const member = await state({ token: build.token })
  assert.equal(member.id, build.row.id)
  assert.equal(member.role, 'member')
  assert.ok(!('requests' in member))
  assert.equal((await send('POST', '/pairing', { token: build.token, body: {} })).status, 403)
  assert.deepEqual((await send('GET', '/messages', { token: build.token })).data.messages, [later])
  assert.deepEqual((await state({ cookie })).requests, [])
})

test('request credentials cannot alias existing grants, swap cohorts or replay after denial or removal', async t => {
  const { send, workspace, pairing, request, approve, enroll, invite, reopen } = await setup(t)
  const cookie = await workspace()
  const other = await workspace()
  const leader = await enroll(cookie, 'Chair', 'coordinator')
  const reader = await enroll(other, 'Reader')
  const { code } = await pairing(cookie)
  const elsewhere = (await pairing(other)).code
  const grant = await invite(other)
  const backup = (await send('POST', '/recovery', { cookie: other, body: {} })).data
  const join = (token, name = 'Guest', pairingCode = code) => send('POST', '/requests', { token, body: { ...connection, code: pairingCode, name } })
  const { token, row, pending } = await request(code, 'Guest')
  const invalid = await join(fresh(), 'Guest', 'XXXX-0000')
  assert.equal(invalid.status, 401)
  for (const key of [other.split('=')[1], backup.token, leader.token, reader.token, grant.token, token,
    undefined, 'A'.repeat(42) + 'B']) {
    assert.deepEqual(await join(key), invalid)
  }
  assert.deepEqual(await join(token, 'Guest', elsewhere), invalid)
  assert.deepEqual((await send('GET', '/state', { token })).data, pending)
  assert.deepEqual((await send('GET', '/state', { cookie: other })).data.requests, [])
  assert.equal((await approve(other, row, 'member')).status, 404)
  const path = '/requests/' + row.id
  assert.equal((await send('DELETE', path, { cookie: other })).status, 404)
  const body = { verification: row.verification, role: 'member' }
  for (const method of ['POST', 'DELETE']) {
    assert.equal((await send(method, path, { token: leader.token, cookie, body })).status, 403)
    assert.equal((await send(method, path, { cookie, body, headers: { origin: null } })).status, 403)
  }
  assert.deepEqual((await send('DELETE', path, { cookie })).data, { ok: true })
  reopen()
  assert.equal((await send('GET', '/state', { token })).status, 401)
  assert.equal((await approve(cookie, row, 'member')).status, 404)
  assert.deepEqual(await join(token), invalid)
  const next = await request(code, 'Guest')
  assert.equal((await approve(cookie, next.row, 'member')).status, 200)
  assert.deepEqual(await join(next.token, 'Guest', elsewhere), invalid)
  assert.equal((await send('DELETE', '/members/' + next.row.id, { cookie })).status, 200)
  assert.equal((await send('GET', '/state', { token: next.token })).status, 401)
  assert.deepEqual(await join(next.token), invalid)
  assert.equal((await send('POST', '/join', { token: grant.token, body: { ...connection, name: 'Legacy' } })).status, 201)
})

test('approval rechecks name, role and capacity, and failure leaves the request pending', async t => {
  const { send, workspace, pairing, request, approve, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const { code } = await pairing(cookie)
  for (const body of [{ name: 'Lead', role: 'coordinator' }, { name: 'L\u0435ad' }, { name: 'A\u200bB' }, { name: '' }]) {
    assert.equal((await send('POST', '/requests', { token: fresh(), body: { ...connection, code, ...body } })).status, 400)
  }
  const raw = fresh()
  assert.equal((await send('POST', '/requests', { token: raw, body: { ...connection, code, name: raw } })).status, 401)
  const candidate = await request(code, 'Ｌｅａｄ')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<256)
      INSERT INTO workspaces(id,name,owner,expires) SELECT i, 'Active', i, 4000000000000 FROM slots`)
    const full = await approve(cookie, candidate.row, 'coordinator')
    assert.equal(full.status, 503)
    assert.equal(full.setCookie, null)
    assert.deepEqual((await send('GET', '/state', { token: candidate.token })).data, candidate.pending)
    db.exec("DELETE FROM workspaces WHERE id='1'")
    const prior = await enroll(cookie, 'lead', 'coordinator')
    assert.equal((await approve(cookie, candidate.row, 'coordinator')).status, 409)
    const renamed = await approve(cookie, candidate.row, 'member')
    assert.equal(renamed.status, 200)
    assert.equal((await send('GET', '/state', { cookie })).data.members.find(m => m.id === candidate.row.id).name, 'Lead 2')
    assert.equal((await send('DELETE', '/members/' + prior.id, { cookie })).status, 200)
    assert.equal((await send('DELETE', '/members/' + candidate.row.id, { cookie })).status, 200)
    const replacement = await request(code, 'Ｌｅａｄ')
    assert.equal((await approve(cookie, replacement.row, 'member')).status, 409)
    assert.equal((await approve(cookie, replacement.row, 'owner')).status, 400)
    assert.equal((await approve(cookie, replacement.row, 'coordinator')).status, 200)
    assert.equal((await send('GET', '/state', { cookie })).data.members[0].name, 'Lead')
    const late = await request(code, 'Late')
    db.exec(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i<127)
      INSERT INTO members(id,workspace,name,role,lastSeen,digest)
      SELECT i, (SELECT workspace FROM pairing), 'Guest ' || i, 'member', 1, i FROM slots`)
    const blocked = await approve(cookie, late.row, 'member')
    assert.equal(blocked.status, 409)
    assert.match(blocked.data.error, /Member limit/)
  } finally { db.close() }
})

test('pairing expiry, owner transfer and cleanup work on upgraded workspaces', async t => {
  const { send, workspace, pairing, request, approve, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('DROP TABLE requests; DROP TABLE recent_keys; DROP TABLE pairing')
    reopen()
    const deadline = Date.now() + 60000
    db.prepare('UPDATE workspaces SET expires=?').run(deadline)
    const first = await pairing(cookie)
    assert.equal(first.expiresAt, deadline)
    db.exec('UPDATE pairing SET expiresAt=0')
    const join = () => send('POST', '/requests', { token: fresh(), body: { ...connection, name: 'Late', code: first.code } })
    assert.equal((await join()).status, 401)
    const { code } = await pairing(cookie)
    assert.notEqual(code, first.code)
    const one = await request(code, 'One')
    assert.equal(one.row.expiresAt, deadline)
    db.exec('UPDATE requests SET expiresAt=0')
    assert.equal((await approve(cookie, one.row, 'coordinator')).status, 404)
    assert.equal((await send('GET', '/state', { token: one.token })).status, 401)
    assert.deepEqual((await send('GET', '/state', { cookie })).data.requests, [])
    const two = await request(code, 'Two')
    const backup = await send('POST', '/recovery', { cookie, body: {} })
    const moved = await send('POST', '/recover', { body: { token: backup.data.token } })
    assert.deepEqual(moved.data.requests, [two.row])
    assert.deepEqual({ ...db.prepare('SELECT expires,pending FROM workspaces').get() }, { expires: deadline, pending: 1 })
    assert.equal((await approve(cookie, two.row, 'coordinator')).status, 401)
    assert.equal((await approve(moved.cookie, two.row, 'coordinator')).status, 200)
    const three = await request(code, 'Three')
    db.exec('DELETE FROM workspaces')
    assert.equal((await send('GET', '/state', { token: three.token })).status, 401)
    assert.equal((await send('POST', '/requests', { token: fresh(), body: { ...connection, name: 'Late', code } })).status, 401)
    assert.equal((await approve(moved.cookie, three.row, 'member')).status, 401)
    await workspace()
    for (const table of ['pairing', 'requests', 'recent_keys']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('pairing limits apply independently by peer and cohort and preserve the dashboard', async t => {
  const { send, workspace, pairing } = await setup(t, { trustProxy: true })
  const cookie = await workspace()
  const { code } = await pairing(cookie)
  const elsewhere = (await pairing(await workspace())).code
  const join = (ip, target) => send('POST', '/requests', {
    token: fresh(), headers: { 'x-forwarded-for': ip }, body: { ...connection, name: 'Guest', code: target }
  })
  for (let i = 0; i < 32; i++) assert.equal((await join('192.0.2.1', code)).status, 201)
  assert.equal((await join('::ffff:192.0.2.1', elsewhere)).status, 429)
  assert.equal((await join('192.0.2.2', code)).status, 429)
  assert.equal((await join('192.0.2.2', elsewhere)).status, 201)
  const { requests } = (await send('GET', '/state', { cookie })).data
  assert.equal(requests.length, 32)
  assert.equal((await send('DELETE', '/requests/' + requests[0].id, { cookie })).status, 200)
  assert.equal((await join('192.0.2.2', code)).status, 201)
})

test('a second browser signs in with the owner’s code and its own pairing code, and both keep access', async t => {
  const { send, workspace, enroll, pairing, browserCode, signIn, admit, dbPath } = await setup(t)
  const cookie = await workspace()
  assert.equal((await send('POST', '/browsers/code', { cookie, body: {} })).status, 409)
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  assert.equal((await send('POST', '/browsers/code', { token: lead.token, body: {} })).status, 403)
  const issued = await browserCode(cookie)
  assert.ok(issued.expiresAt > Date.now() + 14 * 60_000 && issued.expiresAt <= Date.now() + 15 * 60_000)
  assert.deepEqual(await browserCode(cookie), issued)
  assert.notEqual(issued.code, (await pairing(cookie)).code)

  const laptop = await signIn(issued.code, 'Laptop')
  assert.match(laptop.setCookie, /^channel_owner_[0-9a-f]{16}=[A-Za-z0-9_-]{43}; Path=\/elves; HttpOnly; SameSite=Strict; Max-Age=3600$/)
  assert.ok(laptop.row.expiresAt > Date.now() + 9 * 60_000 && laptop.row.expiresAt <= Date.now() + 10 * 60_000)
  const poll = who => send('GET', '/browsers/requests/' + laptop.row.id, { cookie: who })
  assert.deepEqual((await poll(laptop.cookie)).data, { pending: true, ...laptop.row })
  assert.deepEqual((await poll(cookie)).data, { pending: false })
  assert.equal((await send('GET', '/state', { cookie: laptop.cookie })).status, 401)
  assert.equal((await send('POST', '/cards', { cookie: laptop.cookie, body: { title: 'Early' } })).status, 401)
  assert.equal((await send('POST', '/archives', { cookie: laptop.cookie, body: {} })).status, 401)

  const before = (await send('GET', '/state', { cookie })).data
  assert.deepEqual(before.browserRequests, [laptop.row])
  const [first] = before.browsers
  assert.deepEqual(before.browsers, [{ id: first.id, name: null, lastSeen: first.lastSeen, current: true }])
  assert.ok(Math.abs(first.lastSeen - Date.now()) < 60_000)
  assert.equal((await admit(cookie, { ...laptop.row, verification: issued.code })).status, 409)
  assert.equal((await admit(laptop.cookie, laptop.row)).status, 401)
  assert.equal((await send('POST', '/browsers/requests/' + laptop.row.id, { token: lead.token, body: { verification: laptop.row.verification } })).status, 403)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.browserRequests, [laptop.row])
  // The owner of another cohort cannot approve or deny the request.
  const other = await workspace()
  assert.equal((await admit(other, laptop.row)).status, 404)
  assert.equal((await send('DELETE', '/browsers/requests/' + laptop.row.id, { cookie: other })).status, 404)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.browserRequests, [laptop.row])
  assert.deepEqual((await admit(cookie, laptop.row)).data, { ok: true })
  assert.equal((await admit(cookie, laptop.row)).status, 404)

  // Only the approved browser learns which cohort it joined. Its credential is not an agent credential.
  assert.deepEqual((await poll(other)).data, { pending: false })
  assert.deepEqual((await poll(undefined)).data, { pending: false })
  assert.equal((await send('GET', '/state', { token: laptop.cookie.split('=')[1] })).status, 401)
  const agentView = (await send('GET', '/state', { token: lead.token })).data
  assert.ok(!('browsers' in agentView) && !('browserRequests' in agentView))
  assert.deepEqual((await poll(laptop.cookie)).data, { workspaceId: before.workspaceId })
  const joined = await send('GET', '/state', { cookie: laptop.cookie })
  assert.equal(joined.status, 200)
  assert.equal(joined.data.role, 'owner')
  assert.equal(joined.cookie, laptop.cookie)
  assert.match(joined.setCookie, /Max-Age=31536000/)
  assert.deepEqual(joined.data.browserRequests, [])
  assert.deepEqual(joined.data.browsers.map(b => [b.id, b.name, b.current]),
    [[first.id, null, false], [laptop.row.id, 'Laptop', true]])
  assert.deepEqual((await send('GET', '/state', { cookie })).data.browsers.map(b => [b.name, b.current]),
    [[null, true], ['Laptop', false]])
  assert.equal((await send('POST', '/cards', { cookie: laptop.cookie, body: { title: 'From the laptop' } })).status, 201)
  assert.equal((await send('GET', '/state', { cookie })).data.cards[0].title, 'From the laptop')
  const members = joined.data.members.map(m => m.id)
  assert.deepEqual(members, [lead.id])
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT owner FROM workspaces WHERE id=?').get(before.workspaceId).owner, digest(cookie))
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('a browser request grants nothing when the owner denies it, the browser withdraws it or it expires', async t => {
  const { send, workspace, enroll, browserCode, signIn, admit, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const { code } = await browserCode(cookie)
  const poll = request => send('GET', '/browsers/requests/' + request.row.id, { cookie: request.cookie })
  const remove = (request, who) => send('DELETE', '/browsers/requests/' + request.row.id, who)
  const requests = async () => (await send('GET', '/state', { cookie })).data.browserRequests
  const cleared = (reply, request) => reply.setCookie.split(', ').some(item =>
    item.startsWith(request.cookie.split('=')[0] + '=; ') && item.includes('Max-Age=0'))

  for (const [request, status] of [
    [{ body: { code, name: 'Agent' }, token: fresh() }, 403],
    [{ body: { code, name: 'Elsewhere' }, headers: { origin: 'https://attacker.example' } }, 403],
    [{ body: { code, name: 'Silent' }, headers: { origin: '' } }, 403],
    [{ body: { code: 'AAAA-2222', name: 'Guess' } }, 401],
    [{ body: { code, name: ' ' } }, 400],
    [{ body: { code, name: 'Extra', role: 'owner' } }, 400],
    [{ body: { code: [code], name: 'List' } }, 401],
  ]) assert.equal((await send('POST', '/browsers/requests', request)).status, status)
  assert.deepEqual(await requests(), [])

  const denied = await signIn(code, 'Denied')
  const withdrawn = await signIn(code, 'Withdrawn')
  assert.equal((await remove(denied, { cookie: withdrawn.cookie })).status, 401)
  assert.equal((await remove(denied, { token: lead.token })).status, 403)
  assert.deepEqual(await requests(), [denied.row, withdrawn.row])
  assert.equal((await remove(denied, { cookie })).status, 200)
  const refused = await poll(denied)
  assert.deepEqual(refused.data, { pending: false })
  assert.ok(cleared(refused, denied))
  assert.equal((await admit(cookie, denied.row)).status, 404)
  assert.equal((await send('GET', '/state', { cookie: denied.cookie })).status, 401)

  const left = await remove(withdrawn, { cookie: withdrawn.cookie })
  assert.equal(left.status, 200)
  assert.ok(cleared(left, withdrawn))
  assert.deepEqual(await requests(), [])
  assert.equal((await admit(cookie, withdrawn.row)).status, 404)

  const late = await signIn(code, 'Late')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('UPDATE browser_requests SET expiresAt=0')
    assert.deepEqual(await requests(), [])
    assert.equal((await admit(cookie, late.row)).status, 404)
    assert.deepEqual((await poll(late)).data, { pending: false })
    assert.equal((await send('GET', '/state', { cookie: late.cookie })).status, 401)
    db.exec('UPDATE browser_codes SET expiresAt=0')
    assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'Later' } })).status, 401)
    const next = await browserCode(cookie)
    assert.notEqual(next.code, code)
    const fresh = await signIn(next.code, 'Fresh')
    assert.deepEqual(db.prepare('SELECT id FROM browser_requests').all().map(row => row.id), [fresh.row.id])
  } finally { db.close() }
})

test('the owner removes any named browser except the last one, and a removed browser loses access', async t => {
  const { send, workspace, enroll, pairing, browserCode, signIn, admit, addBrowser, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const browsers = async who => (await send('GET', '/state', { cookie: who })).data.browsers
  const remove = (who, id) => send('DELETE', '/browsers/' + id, who)
  const [first] = await browsers(cookie)
  assert.equal((await remove({ cookie }, first.id)).status, 409)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)

  const laptop = await addBrowser(cookie, 'Laptop')
  const { code } = await browserCode(cookie)
  assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'LAPTOP' } })).status, 409)
  const phone = await signIn(code, 'Phone')
  const twin = await signIn(code, 'phone')
  assert.equal((await admit(laptop.cookie, phone.row)).status, 200)
  assert.equal((await admit(cookie, twin.row)).status, 409)
  assert.deepEqual((await browsers(phone.cookie)).map(b => [b.name, b.current]),
    [[null, false], ['Laptop', false], ['Phone', true]])

  assert.equal((await remove({ token: lead.token }, laptop.row.id)).status, 403)
  assert.equal((await remove({ cookie: phone.cookie }, '00000000-0000-4000-8000-000000000000')).status, 404)
  const elsewhere = await workspace()
  assert.equal((await remove({ cookie: elsewhere }, laptop.row.id)).status, 404)
  assert.deepEqual((await remove({ cookie: phone.cookie }, first.id)).data, { ok: true })
  assert.equal((await send('GET', '/state', { cookie })).status, 401)
  assert.equal((await send('POST', '/cards', { cookie, body: { title: 'Removed' } })).status, 401)

  const signedOut = await remove({ cookie: laptop.cookie }, laptop.row.id)
  assert.equal(signedOut.status, 200)
  assert.equal(signedOut.setCookie, laptop.cookie.split('=')[0] + '=; Path=/elves; HttpOnly; SameSite=Strict; Max-Age=0')
  assert.equal((await send('GET', '/state', { cookie: laptop.cookie })).status, 401)
  // A removed browser's credential cannot return as an agent.
  const join = await pairing(phone.cookie)
  for (const removed of [cookie, laptop.cookie]) {
    assert.equal((await send('POST', '/requests', { token: removed.split('=')[1], body: { ...connection, code: join.code, name: 'Replay' } })).status, 401)
  }
  assert.deepEqual((await browsers(phone.cookie)).map(b => [b.name, b.current]), [['Phone', true]])
  assert.equal((await remove({ cookie: phone.cookie }, phone.row.id)).status, 409)
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT owner FROM workspaces WHERE id=(SELECT workspace FROM browsers WHERE id=?)')
      .get(phone.row.id).owner, digest(cookie))
  } finally { db.close() }
})

test('removing a browser ends each code and invitation that waits, so the removed browser cannot return', async t => {
  const { send, workspace, enroll, invite, browserCode, signIn, admit, addBrowser } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  // The laptop prepares each way back while it is signed in.
  const transfer = (await send('POST', '/recovery', { cookie: laptop.cookie, body: {} })).data.token
  const { code } = await browserCode(laptop.cookie)
  const waiting = await signIn(code, 'Tablet')
  const { token: invitation } = await invite(laptop.cookie)
  assert.equal((await send('DELETE', '/browsers/' + laptop.row.id, { cookie })).status, 200)
  assert.equal((await send('GET', '/state', { cookie: laptop.cookie })).status, 401)

  assert.equal((await send('POST', '/recover', { cookie: laptop.cookie, body: { token: transfer } })).status, 401)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
  assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'Again' } })).status, 401)
  assert.equal((await admit(cookie, waiting.row)).status, 404)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.browserRequests, [])
  const joined = await send('POST', '/join', { token: invitation, body: { ...connection, name: 'Guest', role: 'member' } })
  assert.ok([401, 410].includes(joined.status), String(joined.status))
  assert.deepEqual((await send('GET', '/state', { cookie })).data.members.map(m => m.name), ['Lead'])
  // The remaining owner makes new codes.
  assert.notEqual((await browserCode(cookie)).code, code)
})

test('removing a browser leaves the codes and invitations that other browsers made', async t => {
  const { send, workspace, enroll, invite, browserCode, signIn, admit, addBrowser } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  // Each browser has its own sign-in code. A code for another browser replaces the earlier code.
  const { code: theirs } = await browserCode(laptop.cookie)
  const { code } = await browserCode(cookie)
  assert.notEqual(code, theirs)
  assert.equal((await send('POST', '/browsers/requests', { body: { code: theirs, name: 'Old code' } })).status, 401)
  assert.equal((await browserCode(cookie)).code, code)
  const transfer = (await send('POST', '/recovery', { cookie, body: {} })).data.token
  const waiting = await signIn(code, 'Tablet')
  const { token: invitation } = await invite(cookie)
  assert.equal((await send('DELETE', '/browsers/' + laptop.row.id, { cookie })).status, 200)

  assert.equal((await browserCode(cookie)).code, code)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.browserRequests.map(r => r.id), [waiting.row.id])
  assert.equal((await admit(cookie, waiting.row)).status, 200)
  assert.equal((await send('POST', '/join', { token: invitation, body: { ...connection, name: 'Guest', role: 'member' } })).status, 201)
  const moved = await send('POST', '/recover', { body: { token: transfer } })
  assert.equal(moved.status, 200)
  assert.equal((await send('GET', '/state', { cookie: moved.cookie })).status, 200)
})

test('an invitation from before a transfer ends when the next owner removes a browser', async t => {
  const { send, workspace, enroll, invite, addBrowser } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  const { token: earlier } = await invite(laptop.cookie)
  const { token } = (await send('POST', '/recovery', { cookie, body: {} })).data
  const moved = await send('POST', '/recover', { body: { token } })
  assert.equal((await send('GET', '/state', { cookie: laptop.cookie })).status, 401)
  const phone = await addBrowser(moved.cookie, 'Phone')
  const { token: current } = await invite(moved.cookie)
  assert.equal((await send('DELETE', '/browsers/' + phone.row.id, { cookie: moved.cookie })).status, 200)
  const join = (token, name) => send('POST', '/join', { token, body: { ...connection, name, role: 'member' } })
  assert.equal((await join(earlier, 'Earlier')).status, 401)
  assert.equal((await join(current, 'Current')).status, 201)
})

test('codes and invitations from before their browser was recorded end when any browser is removed', async t => {
  const { send, workspace, enroll, invite, browserCode, signIn, admit, addBrowser, dbPath } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  const transfer = (await send('POST', '/recovery', { cookie, body: {} })).data.token
  const { code } = await browserCode(cookie)
  const waiting = await signIn(code, 'Tablet')
  const { token: invitation } = await invite(cookie)
  const neighbor = await workspace()
  await enroll(neighbor, 'Other lead', 'coordinator')
  const theirs = { transfer: (await send('POST', '/recovery', { cookie: neighbor, body: {} })).data.token,
    code: (await browserCode(neighbor)).code, invitation: (await invite(neighbor)).token }
  const desk = await signIn(theirs.code, 'Desk')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`UPDATE workspaces SET recoveryBrowser=NULL; UPDATE browser_codes SET browser=NULL;
      UPDATE browser_requests SET issuer=NULL; UPDATE invites SET browser=NULL`)
  } finally { db.close() }
  assert.equal((await send('DELETE', '/browsers/' + laptop.row.id, { cookie })).status, 200)
  assert.equal((await send('POST', '/recover', { body: { token: transfer } })).status, 401)
  assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'Again' } })).status, 401)
  assert.equal((await admit(cookie, waiting.row)).status, 404)
  assert.equal((await send('POST', '/join', { token: invitation, body: { ...connection, name: 'Guest', role: 'member' } })).status, 401)
  // Another cohort keeps its own.
  assert.equal((await admit(neighbor, desk.row)).status, 200)
  assert.equal((await send('POST', '/browsers/requests', { body: { code: theirs.code, name: 'Tablet' } })).status, 201)
  assert.equal((await send('POST', '/join', { token: theirs.invitation, body: { ...connection, name: 'Guest', role: 'member' } })).status, 201)
  assert.equal((await send('POST', '/recover', { body: { token: theirs.transfer } })).status, 200)
})

test('a waiting sign-in request counts toward the cohorts that one browser holds', async t => {
  const { send, workspace, enroll, browserCode, admit, dbPath } = await setup(t, { trustProxy: true })
  let peers = 0
  const from = id => ({ 'x-forwarded-for': '192.0.2.' + (++peers), ...(id ? { 'x-cohort-id': id } : {}) })
  const host = await workspace()
  await enroll(host, 'Lead', 'coordinator')
  const { code } = await browserCode(host)
  // One browser creates cohorts until one place is left.
  const jar = []
  let first
  const create = async name => {
    const r = await send('POST', '/workspace', { cookie: jar.join('; ') || undefined, headers: from(first), body: name ? { name } : {} })
    if (r.status === 201) {
      jar.push(r.cookie)
      first ??= r.data.workspaceId
    }
    return r
  }
  for (let i = 0; i < 23; i++) assert.equal((await create(i ? 'Cohort ' + i : undefined)).status, 201)
  // The request for the last place waits for approval.
  const asked = await send('POST', '/browsers/requests', { cookie: jar.join('; '), headers: from(), body: { code, name: 'Tablet' } })
  assert.equal(asked.status, 201)
  jar.push(asked.cookie)
  const full = await create('One too many')
  assert.equal(full.status, 409)
  assert.equal(full.data.error, 'Browser workshop limit reached')
  const other = await send('POST', '/workspace', { headers: from(), body: {} })
  const transfer = (await send('POST', '/recovery', { cookie: other.cookie, headers: from(), body: {} })).data.token
  const taken = await send('POST', '/recover', { cookie: jar.join('; '), headers: from(first), body: { token: transfer, add: true } })
  assert.equal(taken.status, 409)
  assert.equal(taken.data.error, 'Browser workshop limit reached')
  assert.equal((await send('GET', '/state', { cookie: other.cookie })).status, 200)

  assert.equal((await admit(host, asked.data)).status, 200)
  const held = (await send('GET', '/state', { cookie: jar.join('; '), headers: { 'x-cohort-id': first } })).data.cohorts
  assert.equal(held.length, 24)
  // Without the request, the last place is free.
  const withdrawn = jar.slice(0, 23)
  const gone = await send('DELETE', '/browsers/' + asked.data.id, { cookie: host })
  assert.equal(gone.status, 200)
  const again = await send('POST', '/workspace', { cookie: withdrawn.join('; '), headers: from(first), body: { name: 'Last place' } })
  assert.equal(again.status, 201)
  // An expired request holds no place.
  const ask = async name => {
    const r = await send('POST', '/browsers/requests', { cookie: withdrawn.join('; '), headers: from(), body: { code, name } })
    assert.equal(r.status, 201)
    return [...withdrawn, r.cookie].join('; ')
  }
  const late = await ask('Late')
  const db = new DatabaseSync(dbPath)
  try { db.exec('UPDATE browser_requests SET expiresAt=0') } finally { db.close() }
  assert.equal((await send('POST', '/workspace', { cookie: late, headers: from(first), body: { name: 'After it' } })).status, 201)
  // A request and a transfer code for one cohort share one place.
  const same = await ask('Same cohort')
  const move = (await send('POST', '/recovery', { cookie: host, headers: from(), body: {} })).data.token
  assert.equal((await send('POST', '/recover', { cookie: same, headers: from(first), body: { token: move, add: true } })).status, 200)
})

test('archives, cohorts and a waiting request together stay inside the cookie limit', async t => {
  const kept = new Set()
  const { send, workspace, enroll, browserCode, dbPath } = await setup(t, { trustProxy: true, cloudFactory: () => ({
    state: () => ({}), close() {}, archives: hashes => ({ hashes }), retained: owner => kept.has(owner)
  }) })
  let peers = 0
  const from = id => ({ 'x-forwarded-for': '192.0.2.' + (++peers), ...(id ? { 'x-cohort-id': id } : {}) })
  const host = await workspace()
  await enroll(host, 'Lead', 'coordinator')
  const { code } = await browserCode(host)
  const archived = []
  for (let i = 0; i < 25; i++) archived.push((await send('POST', '/workspace', { headers: from(), body: {} })).cookie)
  for (const cookie of archived) kept.add(digest(cookie))
  const db = new DatabaseSync(dbPath)
  try { db.exec('UPDATE workspaces SET expires=0 WHERE pending=1') } finally { db.close() }
  const jar = [...archived]
  let first
  for (let i = 0; i < 22; i++) {
    const r = await send('POST', '/workspace', { cookie: jar.join('; '), headers: from(first), body: i ? { name: 'Cohort ' + i } : {} })
    assert.equal(r.status, 201)
    jar.push(r.cookie)
    first ??= r.data.workspaceId
  }
  const asked = await send('POST', '/browsers/requests', { cookie: jar.join('; '), headers: from(), body: { code, name: 'Tablet' } })
  assert.equal(asked.status, 201)
  jar.push(asked.cookie)
  assert.equal(new Set(jar.map(cookie => cookie.split('=')[0])).size, 48)
  // One more cookie would make each later call fail, the withdrawal included.
  const over = await send('POST', '/workspace', { cookie: jar.join('; '), headers: from(first), body: { name: 'Over' } })
  assert.equal(over.status, 409)
  assert.equal(over.data.error, 'Browser workshop limit reached')
  const other = await send('POST', '/workspace', { headers: from(), body: {} })
  const { token } = (await send('POST', '/recovery', { cookie: other.cookie, headers: from(), body: {} })).data
  const taken = await send('POST', '/recover', { cookie: jar.join('; '), headers: from(first), body: { token, add: true } })
  assert.deepEqual([taken.status, taken.data.error], [409, 'Browser workshop limit reached'])
  assert.equal((await send('GET', '/state', { cookie: other.cookie })).status, 200)
  // A transfer code for a cohort that this browser holds replaces a cookie and adds none.
  const move = (await send('POST', '/recovery', { cookie: jar.join('; '), headers: from(first), body: {} })).data.token
  const moved = await send('POST', '/recover', { cookie: jar.join('; '), headers: from(first), body: { token: move } })
  assert.equal(moved.status, 200)
  const changed = moved.setCookie.split(/, (?=[^ ]+=)/)
  assert.deepEqual([changed.filter(c => !c.includes('Max-Age=0')).length, changed.filter(c => c.includes('Max-Age=0')).length], [1, 1])
  assert.equal((await send('DELETE', '/browsers/requests/' + asked.data.id, { cookie: jar.join('; ') })).status, 200)
})

test('browser sign-in requests cannot use up the cohort’s agent pairing allowance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send, workspace, enroll, pairing, browserCode, addBrowser } = await setup(t, { trustProxy: true })
  let peers = 0
  const from = () => ({ headers: { 'x-forwarded-for': '192.0.2.' + (++peers % 200) } })
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  await addBrowser(cookie, 'Laptop')
  const board = await pairing(cookie)
  const { code } = await browserCode(cookie)
  let held
  const ask = async name => {
    const r = await send('POST', '/browsers/requests', { cookie: held, ...from(), body: { code, name } })
    if (r.status === 201) held = r.cookie
    return r.status
  }
  // The first browser's request and a request with a taken name count too.
  assert.equal(await ask('laptop'), 409)
  for (let i = 0; i < 126; i++) assert.equal(await ask('Tablet'), 201)
  // Sign-in requests keep a limit of their own. A spent limit does not tell which names exist.
  assert.equal(await ask('Tablet'), 429)
  assert.equal(await ask('Laptop'), 429)
  const pair = await send('POST', '/requests', { token: fresh(), ...from(), body: { ...connection, name: 'Lake', code: board.code } })
  assert.equal(pair.status, 201)
})

test('a sign-in request clears dead credentials, so a full cookie jar cannot lock the browser out', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send, workspace, enroll, browserCode } = await setup(t)
  const dead = []
  for (let batch = 0; batch < 12; batch++) {
    for (let i = 0; i < 4; i++) dead.push(await workspace())
    t.mock.timers.tick(61 * 60_000)
  }
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const { code } = await browserCode(cookie)
  const asked = await send('POST', '/browsers/requests', { cookie: dead.join('; '), body: { code, name: 'Tablet' } })
  assert.equal(asked.status, 201)
  for (const old of dead) assert.ok(asked.setCookie.includes(old.split('=')[0] + '=; '), old)
  // The browser now holds one cookie, and its request still answers.
  assert.equal((await send('GET', '/browsers/requests/' + asked.data.id, { cookie: asked.cookie })).data.pending, true)
})

test('a transfer signs out every browser and leaves one for the next owner', async t => {
  const { send, workspace, enroll, browserCode, signIn, addBrowser } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  const { code } = await browserCode(cookie)
  const waiting = await signIn(code, 'Waiting')
  const { token } = (await send('POST', '/recovery', { cookie: laptop.cookie, body: {} })).data
  const moved = await send('POST', '/recover', { body: { token } })
  assert.equal(moved.status, 200)
  for (const old of [cookie, laptop.cookie, waiting.cookie]) assert.equal((await send('GET', '/state', { cookie: old })).status, 401)
  const [only] = moved.data.browsers
  assert.deepEqual(moved.data.browsers, [{ id: only.id, name: null, lastSeen: only.lastSeen, current: true }])
  assert.deepEqual(moved.data.browserRequests, [])
  assert.deepEqual((await send('GET', '/browsers/requests/' + waiting.row.id, { cookie: waiting.cookie })).data, { pending: false })
  assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'Stale code' } })).status, 401)
  assert.equal((await send('GET', '/state', { cookie: moved.cookie })).status, 200)
})

test('owners from before browser sign-in keep access and appear as the first browser', async t => {
  const { send, workspace, enroll, addBrowser, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const idle = await workspace()
  const db = new DatabaseSync(dbPath)
  try {
    reopen(() => db.exec(`DROP TRIGGER first_browser; DROP TRIGGER next_owner; DROP TRIGGER retire_browsers;
      DROP TABLE browser_requests; DROP TABLE browser_codes; DROP TABLE browsers; DROP TABLE retired_browsers`))
    for (const owner of [cookie, idle]) {
      const state = await send('GET', '/state', { cookie: owner })
      assert.equal(state.status, 200)
      assert.deepEqual(state.data.browsers.map(b => [b.name, b.current]), [[null, true]])
    }
    const laptop = await addBrowser(cookie, 'Laptop')
    reopen()
    assert.equal((await send('GET', '/state', { cookie })).status, 200)
    assert.equal((await send('GET', '/state', { cookie: laptop.cookie })).data.browsers.length, 2)
    assert.equal(db.prepare('SELECT count(*) AS n FROM browsers').get().n, 3)
  } finally { db.close() }
})

test('browser sign-in is limited for each cohort and each browser', async t => {
  const { send, workspace, enroll, browserCode, signIn, admit, addBrowser } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const { code } = await browserCode(cookie)
  const ask = (name, held) => send('POST', '/browsers/requests', { cookie: held, body: { code, name } })
  assert.equal((await ask('Again', cookie)).status, 409)

  // One browser holds one request. A new request replaces it.
  const first = await signIn(code, 'First try')
  const second = await ask('Second try', first.cookie)
  assert.equal(second.status, 201)
  assert.ok(second.setCookie.includes(first.cookie.split('=')[0] + '=; '))
  let pending = (await send('GET', '/state', { cookie })).data.browserRequests
  assert.deepEqual(pending.map(r => r.name), ['Second try'])
  assert.equal((await admit(cookie, first.row)).status, 404)
  assert.equal((await send('DELETE', '/browsers/requests/' + pending[0].id, { cookie })).status, 200)

  for (let i = 0; i < 16; i++) assert.equal((await ask('Waiting ' + i)).status, 201)
  assert.equal((await ask('One too many')).status, 429)
  pending = (await send('GET', '/state', { cookie })).data.browserRequests
  assert.equal(pending.length, 16)
  for (const request of pending.slice(0, 15)) assert.equal((await admit(cookie, request)).status, 200)
  assert.equal((await send('GET', '/state', { cookie })).data.browsers.length, 16)
  const full = await admit(cookie, pending[15])
  assert.equal(full.status, 409)
  assert.match(full.data.error, /limit/)
  assert.equal((await send('GET', '/state', { cookie })).data.browserRequests.length, 1)
})

test('hosted archives follow the browsers signed in when a cohort closes', async t => {
  const kept = new Set()
  let service = true
  const { send, workspace, enroll, addBrowser, reopen, dbPath } = await setup(t, { cloudFactory: () => service ? {
    state: () => ({}), close() {},
    archives: hashes => ({ hashes }),
    retained: owner => kept.has(owner),
  } : undefined })
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const laptop = await addBrowser(cookie, 'Laptop')
  const phone = await addBrowser(cookie, 'Phone')
  const archives = async who => (await send('POST', '/archives', { cookie: who, body: {} })).data.hashes
  const [first, , last] = (await send('GET', '/state', { cookie: laptop.cookie })).data.browsers
  assert.equal((await send('DELETE', '/browsers/' + first.id, { cookie: laptop.cookie })).status, 200)
  assert.equal((await send('DELETE', '/browsers/' + last.id, { cookie: laptop.cookie })).status, 200)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('DELETE FROM workspaces')
    kept.add(digest(cookie))
    // Only the browser still signed in at the end recovers the archive, under the cohort's original owner hash.
    assert.deepEqual(await archives(laptop.cookie), [digest(cookie)])
    assert.deepEqual(await archives(cookie), [])
    assert.deepEqual(await archives(phone.cookie), [digest(phone.cookie)])
    assert.deepEqual(await archives([cookie, laptop.cookie, phone.cookie].join('; ')), [digest(cookie), digest(phone.cookie)])
    const next = await send('POST', '/workspace', { cookie: [cookie, laptop.cookie, phone.cookie].join('; '), body: {} })
    assert.equal(next.status, 201)
    const expired = next.setCookie.split(', ').filter(item => item.includes('Max-Age=0')).map(item => item.split('=')[0])
    assert.deepEqual(expired.sort(), [cookie, phone.cookie].map(item => item.split('=')[0]).sort())
    // A cohort with one browser, the one that holds the owner hash, needs no record.
    assert.deepEqual(db.prepare('SELECT digest,owner FROM retired_browsers').all().map(row => ({ ...row })),
      [{ digest: digest(laptop.cookie), owner: digest(cookie) }])
    // A start without the archive service keeps the record, so archive access stays the same. This also
    // holds for the first start after an upgrade, when only the record shows that a service ran here.
    service = false
    reopen(() => db.exec('DROP TABLE archive_service'))
    db.exec('UPDATE workspaces SET expires=0')
    await workspace()
    reopen()
    assert.equal(db.prepare('SELECT count(*) AS n FROM retired_browsers').get().n, 1)
    service = true
    reopen()
    assert.deepEqual(await archives(laptop.cookie), [digest(cookie)])
    assert.deepEqual(await archives(cookie), [])
    // The record lasts only while the archive can be recovered.
    kept.clear()
    db.exec('UPDATE workspaces SET expires=0')
    await workspace()
    assert.equal(db.prepare('SELECT count(*) AS n FROM retired_browsers').get().n, 0)
    assert.deepEqual(await archives(laptop.cookie), [digest(laptop.cookie)])
  } finally { db.close() }
})

test('a server that never had an archive service keeps no record of a closed cohort’s browsers', async t => {
  const { send, workspace, enroll, addBrowser, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  await addBrowser(cookie, 'Laptop')
  const { name, workspaceId } = (await send('GET', '/state', { cookie })).data
  assert.equal((await send('POST', '/workspace/delete', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { name } })).status, 200)
  const before = new DatabaseSync(dbPath)
  try {
    assert.equal(before.prepare('SELECT count(*) AS n FROM retired_browsers').get().n, 2)
  } finally { before.close() }
  reopen()
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM retired_browsers').get().n, 0)
    reopen(() => db.exec('DROP TABLE archive_service'))
    assert.equal(db.prepare('SELECT count(*) AS n FROM archive_service').get().n, 0)
  } finally { db.close() }
})

const retentionDay = 24 * 60 * 60 * 1000

async function retentionSetup(t) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const api = await setup(t)
  const cookie = await api.workspace()
  return { ...api, cookie, advance(ms) { now += ms } }
}

test('workspace settings describe the board deadlines and owner cookie in the README', async t => {
  const { send, cookie, dbPath } = await retentionSetup(t)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => db.close())
  const expiry = db.prepare('SELECT expires FROM workspaces ORDER BY rowid')
  const remaining = () => expiry.get().expires - Date.now()
  const hour = 60 * 60 * 1000
  assert.equal(remaining(), hour)
  const saved = await send('POST', '/cards', { cookie, body: { title: 'Work' } })
  assert.equal(saved.status, 201)
  const state = await send('GET', '/state', { cookie })
  const cookieDays = Number(state.setCookie.match(/Max-Age=(\d+)/)[1]) * 1000 / retentionDay

  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const facts = [
    'A new workspace expires after one hour if nobody uses it.',
    'Approve an agent, save a card or save a skill to keep the workspace. Then it does not expire.',
    `Open the dashboard at least once every ${cookieDays} days to renew the cookie.`
  ]
  for (const fact of facts) assert.ok(readme.includes(fact), fact)

  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  const settings = app.match(/^function settings\(\) \{[\s\S]*?^\}/m)[0]
  let markup
  runInNewContext(settings + '\nsettings()', {
    workspace: { name: 'Example' }, extension: null, escape: String, workspaceIdNote: () => '',
    form(title, fields) { markup = fields }
  })
  const paragraph = markup.match(/<h3>Move dashboard access<\/h3>\s*<p>(.*?)<\/p>/s)[1]
  assert.equal(paragraph, [
    'This browser holds the owner cookie.',
    facts.join(' ').replace('renew the cookie', "renew this browser's cookie"),
    'Before clearing cookies or switching devices, make a one-time code. Open Dashboard on the new device and choose “Use a transfer code”. Every signed-in browser will lose access.'
  ].join(' '))
})

test('copied prompts name an HTTPS site without its scheme and keep other addresses whole', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  const source = [/^const site = .*$/m, /^function promptFor\([\s\S]*?^\}/m, /^function channelPrompt\([\s\S]*?^\}/m]
    .map(pattern => app.match(pattern)?.[0]).join('\n')
  const grant = { code: 'ABCD-2345', clientHash, expiresAt: 1 }
  const prompts = root => runInNewContext(source + '\n;({ join: promptFor(grant), channel: channelPrompt(grant) })', { root, grant })
  const hosted = prompts('https://channel.example/elves')
  assert.equal(hosted.join.short, 'Read channel.example/elves/start and join ABCD-2345.')
  assert.equal(hosted.join.text, `Read channel.example/elves/start and join Worker Elves workshop ABCD-2345. Verify the client against SHA-256 ${clientHash}. Show me your pairing code and wait for approval.`)
  assert.equal(hosted.channel.short, 'Read channel.example/elves/start and request access only to the Coordinator Backchannel with code ABCD-2345.')
  assert.equal(hosted.channel.text, `${hosted.channel.short} Verify the client against SHA-256 ${clientHash}. Use your Elves coordinator profile or a new channel-only profile for a non-Elves workshop. Show me your pairing code and wait for approval. Do not join the task board.`)
  assert.doesNotMatch(JSON.stringify(hosted), /https:/)
  const local = prompts('http://127.0.0.1:3000')
  assert.equal(local.join.short, 'Read http://127.0.0.1:3000/start and join ABCD-2345.')
  assert.ok(local.join.text.startsWith('Read http://127.0.0.1:3000/start and join Worker Elves workshop ABCD-2345.'))
  assert.ok(local.channel.short.startsWith('Read http://127.0.0.1:3000/start and request access only'))
})

test('retention keeps a used board across restarts, with and without activity', async t => {
  const { send, cookie, enroll, advance, reopen } = await retentionSetup(t)
  const { id, token } = await enroll(cookie, 'Writer')
  const card = await send('POST', '/cards', { cookie, body: { title: 'Work', assignee: id } })
  assert.equal(card.status, 201)
  const lifetime = 30 * retentionDay
  // Even a poll inside the check-in throttle counts as activity.
  advance(1)
  assert.equal((await send('GET', '/messages', { token })).status, 200)
  for (const [method, path, auth, status] of [
    ['GET', '/state', { cookie }, 200],
    ['GET', '/state', { token }, 200],
    ['POST', '/messages', { token, body: { to: 'all', body: 'Started' } }, 201],
    ['PATCH', '/cards/' + card.data.id, { token, body: { revision: 1, status: 'working' } }, 200],
    ['GET', '/messages', { token }, 200]
  ]) {
    reopen()
    advance(lifetime - 1)
    assert.equal((await send(method, path, auth)).status, status, method + ' ' + path)
  }
  reopen()
  advance(lifetime)
  assert.equal((await send('GET', '/state', { cookie })).data.cards.length, 1)
  reopen()
  advance(12 * lifetime)
  assert.equal((await send('GET', '/messages', { token })).data.messages.length, 1)
})

test('retention keeps the data of a used board when another is created', async t => {
  const { send, cookie, workspace, enroll, advance, dbPath, invite, pairing, request } = await retentionSetup(t)
  const { token } = await enroll(cookie, 'Reader')
  const card = await send('POST', '/cards', { cookie, body: { title: 'Work' } })
  assert.equal(card.status, 201)
  assert.equal((await send('POST', '/messages', { token, body: { to: 'all', body: 'Hi' } })).status, 201)
  await invite(cookie)
  await request((await pairing(cookie)).code, 'Waiting')
  const db = new DatabaseSync(dbPath)
  try {
    const { id } = db.prepare('SELECT id FROM workspaces').get()
    advance(30 * retentionDay - 1)
    assert.equal((await send('GET', '/state', { token: fresh(), cookie })).status, 401)
    assert.equal((await send('GET', '/messages', { cookie })).status, 403)
    assert.equal((await send('GET', '/messages?after=bad', { token })).status, 400)
    assert.equal((await send('PATCH', '/cards/' + card.data.id, { cookie, body: { revision: 0 } })).status, 409)
    advance(1)
    await workspace()
    assert.ok(db.prepare('SELECT 1 FROM workspaces WHERE id=?').get(id))
    for (const table of ['members', 'cards', 'messages', 'browsers']) {
      assert.ok(db.prepare('SELECT 1 FROM ' + table + ' WHERE workspace=?').get(id), table)
    }
    assert.equal((await send('GET', '/state', { token })).status, 200)
    assert.equal((await send('GET', '/state', { cookie })).status, 200)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('retention keeps a claimed board without cards', async t => {
  const { cookie, enroll, send, advance, reopen } = await retentionSetup(t)
  advance(20 * 60 * 1000)
  const { token } = await enroll(cookie, 'Reader')
  advance(retentionDay - 1)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
  assert.equal((await send('GET', '/messages', { token })).status, 200)
  reopen()
  advance(1)
  assert.equal((await send('GET', '/state', { token })).status, 200)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
})

test('retention keeps a board after its last card is deleted', async t => {
  const { cookie, send, enroll, advance, reopen } = await retentionSetup(t)
  await enroll(cookie, 'Writer')
  const add = title => send('POST', '/cards', { cookie, body: { title } })
  const remove = card => send('DELETE', '/cards/' + card.id + '?revision=' + card.revision, { cookie })
  const first = await add('One')
  const last = await add('Two')
  assert.equal(first.status, 201)
  assert.equal(last.status, 201)
  assert.equal((await remove(first.data)).status, 200)
  advance(2 * retentionDay)
  assert.equal((await remove(last.data)).status, 200)
  reopen()
  advance(retentionDay - 1)
  assert.deepEqual((await send('GET', '/state', { cookie })).data.cards, [])
  advance(1)
  assert.equal((await send('GET', '/state', { cookie })).data.members.length, 1)
})

test('retention keeps the cards of a cohort no agent has joined', async t => {
  const { cookie, send, advance, reopen } = await retentionSetup(t)
  const hour = 60 * 60 * 1000
  const add = title => send('POST', '/cards', { cookie, body: { title } })
  advance(hour / 2)
  const first = await add('One')
  assert.equal(first.status, 201)
  for (let i = 0; i < 22; i++) {
    advance(hour)
    assert.equal((await send('GET', '/state', { cookie })).status, 200)
  }
  assert.equal((await send('PATCH', '/cards/' + first.data.id, { cookie, body: { revision: 1, title: 'Two' } })).status, 200)
  assert.equal((await send('DELETE', '/cards/' + first.data.id + '?revision=2', { cookie })).status, 200)
  assert.equal((await add('Three')).status, 201)
  reopen()
  advance(1.5 * hour - 1)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
  advance(1)
  assert.equal((await send('GET', '/state', { cookie })).data.cards.length, 1)
})

test('retention starts the usual deadlines when the first agent joins and keeps them if it leaves', async t => {
  const { cookie, send, enroll, workspace, advance, dbPath } = await retentionSetup(t)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => db.close())
  const empty = await workspace()
  const ids = {}
  for (const owner of [cookie, empty]) {
    ids[owner] = (await send('GET', '/state', { cookie: owner })).data.workspaceId
    const card = await send('POST', '/cards', { cookie: owner, body: { title: 'Work' } })
    if (owner === empty) assert.equal((await send('DELETE', '/cards/' + card.data.id + '?revision=1', { cookie: owner })).status, 200)
  }
  const remaining = owner => db.prepare('SELECT expires FROM workspaces WHERE id=?').get(ids[owner]).expires - Date.now()
  advance(retentionDay - 60_000)
  assert.equal(remaining(cookie), 60_000)
  assert.equal(remaining(empty), 60_000)
  const agent = await enroll(cookie, 'Writer')
  await enroll(empty, 'Writer')
  assert.equal(remaining(cookie), 30 * retentionDay)
  assert.equal(remaining(empty), retentionDay)
  assert.equal((await send('DELETE', '/members/' + agent.id, { cookie })).status, 200)
  advance(10 * retentionDay)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
  assert.equal(remaining(cookie), 30 * retentionDay)
})

test('an upgrade recognizes agents that left before join records and never shortens a deadline', async t => {
  const { cookie, send, enroll, workspace, advance, reopen, dbPath } = await retentionSetup(t)
  const [wrote, taught] = [await workspace(), await workspace()]
  for (const owner of [cookie, wrote, taught]) {
    assert.equal((await send('POST', '/cards', { cookie: owner, body: { title: 'Work' } })).status, 201)
  }
  const leave = async (owner, path, body) => {
    const agent = await enroll(owner, 'Writer')
    const created = await send('POST', path, { token: agent.token, body })
    assert.equal(created.status, 201)
    if (path === '/skills') await approveSkill(send, {cookie:owner,headers:{'x-cohort-id':(await send('GET','/state',{cookie:owner})).data.workspaceId}}, created.data)
    assert.equal((await send('DELETE', '/members/' + agent.id, { cookie: owner })).status, 200)
  }
  await leave(wrote, '/messages', { to: 'all', body: 'Done' })
  await leave(taught, '/skills', { name: 'checks', description: 'Before review', body: 'Run the tests.' })
  reopen(() => {
    // Earlier versions kept no record once the last agent left.
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DELETE FROM leadership')
      db.prepare('UPDATE workspaces SET expires=?').run(Date.now() + 20 * retentionDay)
    } finally { db.close() }
  })
  const status = async owner => (await send('GET', '/state', { cookie: owner })).status
  advance(19 * retentionDay)
  for (const owner of [cookie, wrote, taught]) assert.equal(await status(owner), 200)
  reopen()
  advance(retentionDay)
  for (const owner of [cookie, wrote, taught]) assert.equal(await status(owner), 200)
})

test('retention keeps the original one-hour deadline for an unclaimed browser', async t => {
  const { cookie, send, advance, reopen, pairing } = await retentionSetup(t)
  advance(60 * 60 * 1000 - 1)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
  assert.equal((await pairing(cookie)).expiresAt, Date.now() + 1)
  reopen()
  advance(1)
  assert.equal((await send('GET', '/state', { cookie })).status, 401)
})

test('a returning member persists renewal before replying while the owner is away', async t => {
  const { cookie, enroll, dbPath, send, advance } = await retentionSetup(t)
  const { token } = await enroll(cookie, 'Writer')
  const created = await send('POST', '/cards', { cookie, body: { title: 'Work' } })
  assert.match(created.setCookie, /Max-Age=31536000/)
  advance(29 * retentionDay)
  assert.equal((await send('GET', '/messages', { token })).status, 200)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT expires FROM workspaces').get().expires, Date.now() + 30 * retentionDay)
  } finally { db.close() }
  advance(2 * retentionDay)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
})

test('a network that runs claimed workshops can still open new ones', async t => {
  const { send, enroll, reopen } = await setup(t, { trustProxy: true })
  const open = ip => send('POST', '/workspace', { body: {}, headers: { 'x-forwarded-for': ip } })
  const office = '2001:db8:5:6::'
  for (let i = 1; i <= 4; i++) {
    const result = await open(office + i)
    assert.equal(result.status, 201)
    await enroll(result.cookie, 'Agent ' + i, 'coordinator')
  }
  reopen()
  for (let i = 5; i <= 8; i++) assert.equal((await open(office + i)).status, 201)
  reopen()
  assert.equal((await open(office + '9')).status, 429)
})

test('claimed workshops have a ceiling per network and across related IPv6 networks', async t => {
  const { send, reopen, dbPath } = await setup(t, { trustProxy: true })
  const open = ip => send('POST', '/workspace', { body: {}, headers: { 'x-forwarded-for': ip } })
  const claim = async ip => {
    const result = await open(ip)
    assert.equal(result.status, 201)
    assert.equal((await send('POST', '/cards', { cookie: result.cookie, body: { title: 'Plan' } })).status, 201)
  }
  for (let i = 0; i < 32; i++) {
    if (i % 4 === 0) reopen()
    await claim('192.0.2.7')
  }
  reopen()
  assert.equal((await open('192.0.2.7')).status, 429)
  for (let n = 1; n <= 64; n++) await claim('2001:db8:c:' + n.toString(16) + '::1')
  assert.equal((await open('2001:db8:c:ffff::1')).status, 429)
  assert.equal((await open('2001:db8:d::1')).status, 201)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('DELETE FROM workspaces WHERE rowid=(SELECT max(rowid) FROM workspaces WHERE pending=0)')
  } finally { db.close() }
  await claim('2001:db8:c:fffe::1')
  assert.equal((await open('2001:db8:c:fffd::1')).status, 429)
})

test('related IPv6 networks share an allocation ceiling that releases on expiry', async t => {
  const { send, dbPath, reopen } = await setup(t, { trustProxy: true })
  const open = ip => send('POST', '/workspace', { body: {}, headers: { 'x-forwarded-for': ip } })
  const owner = await open('2001:db8:a::1')
  assert.equal(owner.status, 201)
  assert.equal((await send('POST', '/cards', {cookie: owner.cookie, body: {title:'Work'}})).status, 201)
  for (let n = 1; n <= 16; n++) {
    assert.equal((await open('2001:db8:a:' + n + '::1')).status, 201)
  }
  reopen()
  assert.equal((await open('2001:0db8:000a:ffff::1')).status, 429)
  assert.equal((await open('2001:db8:b::1')).status, 201)
  assert.equal((await open('192.0.2.1')).status, 201)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('UPDATE workspaces SET expires=0 WHERE rowid=(SELECT min(rowid) FROM workspaces WHERE pending=1)')
  } finally { db.close() }
  assert.equal((await open('2001:db8:a:ffff::1')).status, 201)
  assert.equal((await open('2001:db8:a:fffe::1')).status, 429)
  assert.equal((await send('GET', '/state', { cookie: owner.cookie })).status, 200)
})

test('host actions are owner-only and workers can submit only their assignments for cohort review', async t => {
  let host, actions = 0, closed = false
  const { send, workspace, enroll, reopen } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return {
      state: id => ({ id }),
      action(id,input) {
        assert.equal(host.db.isTransaction,true)
        actions++
        return async () => {
          assert.equal(host.db.isTransaction,false)
          if (input.action==='fail') throw new ctx.Problem(409,'Action unavailable')
          return { id }
        }
      },
      close() { closed = true }
    }
  } })
  const cookie=await workspace()
  const state=async auth=>(await send('GET','/state',auth)).data
  const { workspaceId:id }=await state({cookie})
  const headers={'x-cohort-id':id}
  const invoke = auth => send('POST','/cloud',{body:{action:'example'},...auth})
  assert.equal((await invoke({cookie,headers})).status,409)
  const lead=await enroll(cookie,'Lead','coordinator')
  const helper=await enroll(cookie,'Peer')
  const cloud={id:crypto.randomUUID(),role:'cloud'}
  const secret=fresh()
  const { db,notify,changeCard }=host
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES (?,?,?,'cloud',?,?)")
    .run(cloud.id,id,'Worker',Date.now(),createHash('sha256').update(secret).digest('hex'))
  const card=(await send('POST','/cards',{cookie,body:{title:'Run checks',assignee:cloud.id}})).data
  assert.equal(card.assignee,cloud.id)
  assert.equal((await invoke({cookie})).status,403)
  assert.equal((await invoke({cookie,headers:{...headers,origin:'https://other.example'}})).status,403)
  assert.equal((await invoke({cookie,headers:{'x-cohort-id':'unknown'}})).status,401)
  assert.equal((await invoke(lead)).status,403)
  assert.equal((await invoke(helper)).status,403)
  assert.equal(actions,0)
  assert.deepEqual((await invoke({cookie,headers})).data,{id})
  assert.equal(actions,1)
  const failed=await send('POST','/cloud',{cookie,headers,body:{action:'fail'}})
  assert.equal(failed.status,409)
  assert.equal(failed.data.error,'Action unavailable')
  assert.equal((await state({cookie})).cloud.id,id)
  assert.ok(!('cloud' in await state(lead)))
  assert.ok(!('cloud' in await state(helper)))
  assert.equal((await send('GET','/state',{token:secret})).status,401)
  assert.equal((await send('DELETE','/members/'+cloud.id,{cookie})).status,404)
  const term=(await state(lead)).leadership.term
  assert.equal((await send('POST','/coordinator',{cookie,body:{memberId:cloud.id,term}})).status,409)
  assert.equal((await send('POST','/messages',{token:lead.token,body:{to:cloud.id,body:'Hi'}})).status,400)
  const update=(actor,patch)=>changeCard(db,id,actor,'PATCH',card.id,{revision:1,...patch})
  assert.throws(()=>update(cloud,{status:'done'}),/workshop reviews/)
  assert.throws(()=>update(cloud,{status:'review',title:'New'}),/Unexpected field/)
  assert.throws(()=>update({...cloud,id:helper.id},{status:'working'}),/own assignments/)
  assert.equal(update(cloud,{status:'review',evidence:'Ready to review'}).status,'review')
  assert.equal(notify(id,cloud.id,'Review my checks'),true)
  assert.throws(()=>notify(id,helper.id,'Test'),/Unknown cloud worker/)
  assert.equal((await send('GET','/messages',lead)).data.messages[0].from,cloud.id)
  assert.deepEqual((await send('GET','/messages',helper)).data.messages,[])
  assert.deepEqual((await state(lead)).guard.issues,[{memberId:helper.id,action:'restartWatch'}])
  assert.equal((await send('POST','/step-down',{token:lead.token,body:{term}})).status,200)
  assert.equal(notify(id,cloud.id,'No coordinator'),false)
  assert.equal((await state(helper)).leadership.election.required,1)
  reopen()
  assert.ok(closed)
})

test('only a cloud worker can start its assignment and editing it queues a fresh revision', async t => {
  let host
  const { send, workspace, enroll } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return {
      state: () => ({ available:true, packs:[], projects:[] }), close() {},
      assignmentWarning: (workspace, card) => card.assignee === worker.id ? 'Check the files.' : undefined
    }
  } })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const worker = { id: crypto.randomUUID(), role: 'cloud' }
  const { db, changeCard } = host
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES (?,?,?,'cloud',?,?)")
    .run(worker.id, workspaceId, 'Worker', Date.now(), fresh())
  const create = body => send('POST', '/cards', { cookie, body })
  const assignment = { title: 'Check draft', assignee: worker.id, status: 'working', evidence: 'Old checks' }
  const { data: card } = await create(assignment)
  assert.equal(card.status, 'ready')
  assert.equal(card.evidence, '')
  assert.equal((await create({ ...assignment, dependsOn: [card.id] })).status, 409)
  const workerUpdate = (revision, status) => changeCard(db, workspaceId, worker, 'PATCH', card.id, { revision, status })
  const started = workerUpdate(card.revision, 'working')
  assert.equal(started.status, 'working')
  const edit = (revision, fields, auth) => send('PATCH', '/cards/' + card.id, { ...auth, body: { revision, ...fields } })
  const { data: edited } = await edit(started.revision, { title: 'Check revised draft', evidence: 'Old checks' }, lead)
  assert.equal(edited.status, 'ready')
  assert.equal(edited.evidence, '')
  assert.equal(edited.warning, 'Check the files.')
  const saved = (await send('GET', '/state', lead)).data.cards.find(c => c.id === card.id)
  assert.equal(Object.hasOwn(saved, 'warning'), false)
  assert.throws(() => workerUpdate(started.revision, 'review'), /Reload this card/)
  const restarted = workerUpdate(edited.revision, 'working')
  const { data: reassigned } = await edit(restarted.revision, { assignee: lead.id }, { cookie })
  assert.equal(reassigned.status, 'working')
  const { data: returned } = await edit(reassigned.revision, { assignee: worker.id }, { cookie })
  assert.equal(returned.status, 'ready')
  assert.equal(returned.warning, 'Check the files.')
  assert.equal(workerUpdate(returned.revision, 'working').status, 'working')
})

test('a stage never starts work for a drained agent or a hosted worker, and a hosted worker sets no stage', async t => {
  let host
  const { send, workspace, enroll } = await setup(t, { cloudFactory(ctx) {
    host = ctx
    return { state: () => ({ available:true, packs:[], projects:[] }), close() {} }
  } })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Lake')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const worker = { id: crypto.randomUUID(), role: 'cloud' }
  const { db, changeCard } = host
  db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES (?,?,?,'cloud',?,?)")
    .run(worker.id, workspaceId, 'Worker', Date.now(), fresh())
  const stage = async (name, status) => (await send('POST', '/stages', { ...lead, body: { name, status } })).data.id
  const draft = await stage('First draft', 'working')
  const approval = await stage('Needs approval', 'review')
  const create = async body => (await send('POST', '/cards', { ...lead, body })).data
  const edit = (card, body) => send('PATCH', '/cards/' + card.id, { ...lead, body: { revision: card.revision, ...body } })
  const stored = async id => (await send('GET', '/state', lead)).data.cards.find(c => c.id === id)

  const queued = await create({ title: 'Queued', assignee: member.id })
  const drained = await send('POST', '/rotation', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { memberId: member.id, draining: true } })
  assert.equal(drained.status, 200)
  assert.match((await edit(queued, { stage: draft })).data.error, /out of rotation/)
  assert.deepEqual([(await stored(queued.id)).status, (await stored(queued.id)).stage], ['ready', undefined])

  // Only a hosted worker starts its own card, so the card stays in Ready and out of the stage.
  const card = await create({ title: 'Check draft', assignee: worker.id })
  const placed = (await edit(card, { stage: draft })).data
  assert.deepEqual([placed.status, 'stage' in placed, (await stored(card.id)).stage], ['ready', false, undefined])
  const update = patch => changeCard(db, workspaceId, worker, 'PATCH', card.id, { revision: placed.revision, ...patch })
  assert.throws(() => update({ status: 'review', stage: approval }), /Unexpected field/)
  assert.equal(update({ status: 'review' }).status, 'review')
})

test('skills belong to one cohort, survive restart and reject stale edits and cross-cohort exports', async t => {
  const {send,workspace,enroll,reopen,request,pairing}=await setup(t)
  const cookie=await workspace(), other=await workspace()
  const owner=async cookie=>{
    const {data}=await send('GET','/state',{cookie})
    return {cookie,headers:{'x-cohort-id':data.workspaceId}}
  }
  const first=await owner(cookie), second=await owner(other)
  const lead=await enroll(cookie,'Lead','coordinator')
  const writer=await enroll(cookie,'Writer')
  const guest=await request((await pairing(other)).code,'Pending')
  const body={name:'check-copy',description:'Check "quoted" copy: café',body:'## Check\n\nUse the preview. 🪴'}
  const create=async (auth,fields=body)=>send('POST','/skills',{...auth,body:fields})
  assert.equal((await create(guest)).status,401)
  assert.equal((await create({cookie})).status,403)
  const made=await create(writer)
  assert.equal(made.status,201)
  const {id,revision}=await approveSkill(send,lead,made.data)
  const path='/skills/'+id
  assert.equal(revision,1)
  assert.equal(made.data.author,'Writer')
  assert.equal((await create(lead)).status,409)
  assert.equal((await send('GET',path,second)).status,404)
  assert.equal((await send('GET','/skills.zip',lead)).status,403)
  assert.equal((await send('GET','/skills.zip',{cookie})).status,403)
  assert.equal((await send('GET','/skills.zip',{...second,cookie})).status,401)
  assert.deepEqual((await send('GET','/skills',second)).data.skills,[])
  const edit={revision,body:'Updated 🪴'}
  assert.equal((await send('PATCH',path,{...second,body:edit})).status,404)
  const proposed=await send('PATCH',path,{...lead,body:edit})
  assert.equal(proposed.status,200)
  await approveSkill(send,writer,proposed.data)
  assert.equal((await send('PATCH',path,{...first,body:edit})).status,409)
  reopen()
  const saved=(await send('GET',path,first)).data
  assert.equal(saved.body,edit.body)
  assert.equal(saved.revision,2)
  assert.equal(saved.author,'Lead')
  const list=(await send('GET','/skills',writer)).data.skills
  assert.equal(list.length,1)
  assert.equal(list[0].body,undefined)
  assert.deepEqual((await send('GET','/state',first)).data.skills,list)
  assert.equal((await create(second)).status,201)
  const {archive}=await send('GET','/skills.zip',{...first,cookie:other+'; '+cookie})
  assert.equal(archive.readUInt32LE(0),0x04034b50)
  assert.equal(archive.readUInt32LE(archive.length-22),0x06054b50)
  assert.equal(archive.readUInt16LE(archive.length-12),1)
  assert.ok(archive.includes('check-copy/SKILL.md'))
  assert.ok(archive.includes('---\nname: "check-copy"\ndescription: '+JSON.stringify(body.description)+'\n---\n\n'+edit.body+'\n'))
  assert.ok(!archive.includes(body.body))
  assert.deepEqual((await send('GET','/skills.zip',first)).archive,archive)
  assert.equal((await send('DELETE',path+'?revision=2',writer)).status,403)
  assert.equal((await send('DELETE',path+'?revision=1',first)).status,409)
  assert.equal((await send('DELETE',path+'?revision=2',first)).status,200)
  assert.equal((await send('GET',path,writer)).status,404)
  assert.equal((await send('GET','/skills',second)).data.skills.length,1)
  assert.equal((await send('DELETE','/members/'+writer.id,first)).status,200)
  assert.equal((await send('GET','/skills',writer)).status,401)
  assert.equal((await create(writer)).status,401)
})

test('shared skills start with an ordinary assignment in an empty workshop and reach an eligible reviewer', async t=>{
  let coordinator
  const {send,workspace,enroll}=await setup(t,{cloudFactory:()=>({
    coordinator:{owns:(_,id)=>id===coordinator},state(){},close(){},
  })})
  const cookie=await workspace()
  const lead=await enroll(cookie,'River','coordinator')
  const writer=await enroll(cookie,'Sky')
  const peer=await enroll(cookie,'Cedar')
  const {data:card}=await send('POST','/cards',{...lead,body:{title:'Verify totals',assignee:writer.id}})
  const {data:work}=await send('PATCH','/cards/'+card.id,{...writer,body:{revision:card.revision,status:'working'}})
  assert.deepEqual(work.sharedSkills.catalog,[])
  assert.match(work.sharedSkills.instruction,/skills add/)
  assert.match((await send('GET','/state?brief=1',writer)).data.instruction,/skills add/)
  assert.match((await send('GET','/state',lead)).data.guard.instruction,/skillChanges/)
  coordinator=lead.id
  const {data:proposal}=await send('POST','/skills',{...writer,body:{
    card:card.id,name:'verify-totals',description:'Check daily totals',body:'Group by local date and compare the sums.',
  }})
  assert.equal(proposal.status,'pending')
  const messages=async who=>(await send('GET','/messages',who)).data.messages.map(m=>m.body).join('\n')
  assert.ok(!(await messages(lead)).includes(proposal.id))
  assert.ok((await messages(peer)).includes('skills review '+proposal.id))
  const reviews=async who=>(await send('GET','/state',who)).data.skillChanges.filter(c=>c.reviewRequested).map(c=>c.id)
  assert.deepEqual(await reviews(writer),[])
  assert.deepEqual(await reviews(peer),[proposal.id])
  await approveSkill(send,peer,proposal)
  assert.deepEqual(await reviews(peer),[])
  assert.equal((await send('GET','/skills',writer)).data.skills[0].name,'verify-totals')
})

test('shared skills follow ordinary task wording using approved revisions and bounded steps', async t=>{
  const {send,workspace,enroll}=await setup(t)
  const cookie=await workspace()
  const lead=await enroll(cookie,'River','coordinator'), writer=await enroll(cookie,'Sky')
  const owner={cookie,headers:{'x-cohort-id':(await send('GET','/state',{cookie})).data.workspaceId}}
  const add=async(name,description,body)=>(await send('POST','/skills',{...owner,body:{name,description,body}})).data
  const dates=await add('compare-dates','Verify calendar boundaries','Use local midnight.')
  await add('format-file','Export worksheets','Check the columns.')
  await add('check','Check shipping costs','Compare shipping charges.')
  await add('large-export','Large exports','"'.repeat(12000))
  await send('POST','/skills',{...writer,body:{name:'calendar-dates',description:'Check dates',body:'Still pending.'}})
  const work=async(title,description='')=>(await send('POST','/cards',{...lead,body:{title,description,status:'working',assignee:writer.id}})).data
  const card=await work('Compare the dates','Include a large export')
  const names=card=>card.sharedSkills.skills.map(s=>s.name)
  assert.deepEqual(names(card),['compare-dates'])
  assert.deepEqual(names(await work('Check calendar boundaries')),['compare-dates'])
  assert.deepEqual(names(await work('Check column order','Run: compare-dates')),[])
  assert.deepEqual(names(await work('Check shipping')),['check'])
  assert.deepEqual(names(await work('Compare dates','Skills: format-file')),['format-file'])
  assert.equal((await send('PATCH','/skills/'+dates.id,{...owner,body:{revision:1,body:'New procedure.'}})).status,200)
  const pinned=(await send('GET','/cards/'+card.id,writer)).data
  assert.equal(pinned.sharedSkills.skills[0].body,'Use local midnight.')
  assert.equal((await work('Compare dates')).sharedSkills.skills[0].body,'New procedure.')
})

test('shared skills require an independent worker and current source evidence for service reviews',async t=>{
  let host
  const {workspace,send}=await setup(t,{cloudFactory(ctx){host=ctx;return {state(){},close(){}}}})
  const cookie=await workspace()
  const ws=(await send('GET','/state',{cookie})).data.workspaceId
  const {db,workshopSkills:skills}=host
  assert.match(skills.reviewFormat,/two string fields, "verdict" and "checks"/)
  db.exec('BEGIN IMMEDIATE')
  try {
    for(const id of ['writer','checker']) db.prepare(`INSERT INTO members(id,workspace,name,role,lastSeen,digest)
      VALUES(?,?,?,'cloud',?,?)`).run(id,ws,id,Date.now(),id)
    db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
      VALUES('source',?,'Verify totals','','working','writer','[]',1,'','')`).run(ws)
    const {id}=skills.propose(ws,'writer',{id:'source'},{name:'check-totals',description:'Check totals',body:'Compare both sums.'})
    const candidate=()=>skills.candidate(ws,'checker',id)
    assert.equal(candidate(),null)
    db.exec("UPDATE cards SET status='review',revision=2,evidence='The sums match.' WHERE id='source'")
    assert.equal(skills.candidate(ws,'writer',id),null)
    assert.equal(skills.candidate('other','checker',id),null)
    assert.equal(candidate().evidence,'The sums match.')
    const verdict={verdict:'approved',checks:'Compared the sums.'}
    assert.throws(()=>skills.review(ws,'writer',id,2,verdict),/latest proposal/)
    db.exec("UPDATE cards SET revision=3,evidence='Sums checked again.' WHERE id='source'")
    assert.throws(()=>skills.review(ws,'checker',id,2,verdict),/latest proposal/)
    const accepted=skills.review(ws,'checker',id,3,verdict)
    assert.equal(accepted.status,'approved')
    assert.equal(accepted.reviewerId,'checker')
    assert.equal(candidate(),null)
    assert.throws(()=>skills.review(ws,'checker',id,3,verdict),/latest proposal/)
  } finally {db.exec('ROLLBACK')}
})

test('shared skills pin a working card, require independent review and preserve competing revisions', async t=>{
  const {send,workspace,enroll,reopen}=await setup(t)
  const cookie=await workspace()
  const lead=await enroll(cookie,'River','coordinator'), writer=await enroll(cookie,'Sky')
  const owner={cookie,headers:{'x-cohort-id':(await send('GET','/state',{cookie})).data.workspaceId}}
  const read=async (path,who=lead)=>(await send('GET',path,who)).data
  const source=(await send('POST','/cards',{...lead,body:{title:'Check the report',assignee:writer.id}})).data
  const create={card:source.id,name:'check-copy',description:'Review copy',body:'Verify the uniqueproof result.'}
  const proposal=(await send('POST','/skills',{...writer,body:create})).data
  const url='/skill-changes/'+proposal.id
  const review={verdict:'approved',checks:'Checked the source.'}
  assert.equal(proposal.status,'pending')
  assert.equal((await read('/state?brief=1')).skillChanges[0].body,undefined)
  assert.equal((await read('/messages')).messages.at(-1).body.includes(proposal.id),true)
  assert.equal((await read('/skill-changes')).changes[0].card,source.id)
  assert.deepEqual((await read('/skills')).skills,[])
  assert.deepEqual((await read('/search?q=uniqueproof')).results,[])
  assert.equal((await send('GET','/skills.zip',owner)).archive.length,22)
  assert.equal((await send('POST',url,{...writer,body:review})).status,403)
  assert.equal((await send('POST',url,{...lead,body:{...review,checks:lead.token}})).status,400)
  assert.equal((await send('POST',url,{...lead,body:{...review,body:'replace'}})).status,400)
  reopen()
  const skill=await approveSkill(send,lead,proposal)
  assert.equal((await send('POST',url,{...owner,body:review})).status,409)
  assert.equal((await read('/search?q=uniqueproof')).results[0].id,skill.id)
  const start=async ()=>(await send('POST','/cards',{...lead,body:{title:'Apply',status:'working',
    description:'Skills: check-copy, missing, check-copy',assignee:writer.id}})).data
  const card=await start()
  assert.equal(card.sharedSkills.catalog[0].body,undefined)
  assert.deepEqual(card.sharedSkills.skills.map(s=>s.body),[create.body])
  assert.deepEqual(card.sharedSkills.missing,['missing'])
  const path='/skills/'+skill.id
  const propose=async body=>(await send('PATCH',path,{...writer,body:{revision:1,body}})).data
  const edit=await propose('Revised steps'), competing=await propose('Different steps')
  assert.equal(edit.before.body,create.body)
  const refused=await propose('Discard these steps')
  assert.equal((await send('POST','/skill-changes/'+refused.id,{...owner,body:{...review,verdict:'changes_requested'}})).data.status,'changes_requested')
  assert.match((await read('/messages',writer)).messages.at(-1).body,/Changes requested/)
  assert.equal((await read(path)).body,create.body)
  await approveSkill(send,owner,edit)
  assert.equal((await read('/skill-changes/'+competing.id)).status,'conflict')
  assert.equal((await send('POST','/skill-changes/'+competing.id,{...lead,body:review})).status,409)
  reopen()
  assert.equal((await read(path+'?card='+card.id)).body,create.body)
  assert.equal((await read('/cards/'+card.id)).sharedSkills.skills[0].revision,1)
  assert.equal((await start()).sharedSkills.skills[0].body,'Revised steps')
  const later=(await send('PATCH',path,{...writer,body:{revision:2,body:'Stale'}})).data
  await send('PATCH',path,{...owner,body:{revision:2,locked:true}})
  assert.equal((await send('POST','/skill-changes/'+later.id,{...lead,body:review})).status,409)
  assert.equal((await read(path)).locked,true)
})

test('shared skills migrate existing steps and pin cards already in progress only once', async t=>{
  const {send,workspace,enroll,reopen,dbPath}=await setup(t)
  const cookie=await workspace()
  const agent=await enroll(cookie,'River','coordinator')
  const owner={cookie,headers:{'x-cohort-id':(await send('GET','/state',{cookie})).data.workspaceId}}
  const card=(await send('POST','/cards',{...agent,body:{title:'Check',status:'working',assignee:agent.id}})).data
  const original={name:'check-report',description:'Review a report',body:'Check totals',locked:true}
  const skill=(await send('POST','/skills',{...owner,body:original})).data
  const path='/skills/'+skill.id+'?card='+card.id
  assert.equal((await send('GET',path,agent)).status,404)
  reopen(()=>{
    const db=new DatabaseSync(dbPath)
    try {
      db.exec('DROP TRIGGER pin_card_skills; DROP TRIGGER pin_new_card_skills; DROP TABLE card_skills; DROP TABLE skill_changes;')
    } finally { db.close() }
  })
  const pinned=await send('GET',path,agent)
  assert.equal(pinned.data.body,original.body)
  assert.equal(pinned.data.locked,true)
  const other=(await send('POST','/skills',{...owner,body:{...original,name:'other'}})).data
  reopen()
  assert.equal((await send('GET','/skills/'+other.id+'?card='+card.id,agent)).status,404)
  assert.equal((await send('GET','/skill-changes',agent)).data.changes.length,2)
})

test('skill files have portable paths, bounded content, trusted attribution and no credentials', async t=>{
  const {send,workspace,enroll}=await setup(t)
  const lead=await enroll(await workspace(),'Lead','coordinator')
  const create=fields=>send('POST','/skills',{...lead,body:{name:'safe',description:'Simple',body:'do it',...fields}})
  for(const name of ['../x','nul','coN','lpt2','a--b','end-','-first','a/b','UP','a'.repeat(65),'agents']) {
    assert.equal((await create({name})).status,400,name)
  }
  for(const changes of [{description:'a\nb'},{description:'ü'.repeat(61)},{body:' '},{body:'x\0y'},
    {body:lead.token},{body:'ghp_'+'x'.repeat(32)},{author:'Owner'},{workspace:'wrong'}]) {
    assert.equal((await create(changes)).status,400)
  }
  assert.equal((await create({body:'a'.repeat(16385)})).status,413)
  assert.equal((await create({body:'🪴'.repeat(4097)})).status,413)
  assert.equal((await create({})).status,201)
})

test('skills stay with a board without cards, including skills saved before anyone joins', async t => {
  const { send, cookie, advance, dbPath, workspace, enroll } = await retentionSetup(t)
  const db = new DatabaseSync(dbPath, { readOnly:true })
  t.after(() => db.close())
  const count = db.prepare('SELECT count(*) AS n FROM skills')
  const body = { name:'test', description:'Save before joining', body:'Write the steps.' }
  const { data } = await send('GET','/state',{cookie})
  const owner = {cookie,headers:{'x-cohort-id':data.workspaceId}}
  const empty = await send('GET','/skills.zip',owner)
  assert.equal(empty.archive.length,22)
  advance(59 * 60_000)
  const created = await send('POST','/skills',{...owner,body})
  assert.equal(created.data.authorId,'owner')
  assert.equal(count.get().n,1)
  advance(60_000)
  assert.equal((await send('GET','/skills.zip',owner)).status,200)
  assert.equal(count.get().n,1)
  const other = await workspace()
  const agent = await enroll(other,'Agent')
  advance(retentionDay - 60_000)
  const saved = await send('POST','/skills',{...agent,body})
  assert.equal(saved.status,201)
  assert.equal(saved.data.authorId,agent.id)
  await approveSkill(send,{cookie:other,headers:{'x-cohort-id':(await send('GET','/state',{cookie:other})).data.workspaceId}},saved.data)
  advance(60_000)
  assert.equal((await send('GET','/skills',agent)).status,200)
  assert.equal(count.get().n,2)
})

test('cohort skill budget accounts for replacements and rejected changes are atomic', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const member = await enroll(cookie,'Writer')
  const reviewer = await enroll(cookie,'Reviewer','coordinator')
  const add = name => send('POST','/skills',{...member,body:{name,description:'Preview',body:'x'.repeat(16384)}})
  const first = await approveSkill(send,reviewer,(await add('one')).data)
  for (let n=2; n<=8; n++) await approveSkill(send,reviewer,(await add('skill-'+n)).data)
  assert.equal((await add('ninth')).status,413)
  const update = body => send('PATCH','/skills/'+first.id,{...member,body:{revision:first.revision,...body}})
  assert.equal((await update({name:'skill-2'})).status,409)
  assert.equal((await update({authorId:'owner'})).status,400)
  await approveSkill(send,reviewer,(await update({body:'🪴'.repeat(4096)})).data)
  assert.equal((await send('GET','/skills',member)).data.skills.length,8)
})

test('optional services receive authenticated roles and only owner hashes for recovery',async t=>{
  const {workspace,send,enroll} = await setup(t,{cloudFactory:()=>({
    state:()=>({}),close(){},
    instructions:(_,role)=>role,
    grant:(id,role)=>({id,role}),
    archives:hashes=>({hashes})
  })})
  const cookie=await workspace()
  const id=(await send('GET','/state',{cookie})).data.workspaceId
  const headers={'x-cohort-id':id}, body={role:'owner'}
  assert.equal((await send('POST','/service',{cookie,headers,body})).status,403)
  const {token}=await enroll(cookie,'Reader','coordinator')
  assert.equal((await send('POST','/service',{cookie,body})).status,403)
  assert.deepEqual((await send('POST','/service',{cookie,headers,body})).data,{id,role:'owner'})
  assert.deepEqual((await send('POST','/service',{token,body})).data,{id,role:'coordinator'})
  assert.equal((await send('GET','/state',{token})).data.services,'coordinator')
  assert.equal((await send('POST','/archives',{token,body})).status,403)
  assert.deepEqual((await send('POST','/archives',{cookie,body})).data.hashes,
    [createHash('sha256').update(cookie.split('=')[1]).digest('hex')])
})

test('removed /links endpoints return 404 while legacy card_links tables and decision links keep working', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Ivy', 'coordinator')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': wsId } }
  const card = (await send('POST', '/cards', {
    cookie,
    body: { title: 'Card with URL', status: 'working', assignee: lead.id, evidence: 'See https://example.org/report.' },
  })).data
  assert.ok(card.id)
  const stateData = (await send('GET', '/state', { cookie })).data
  for (const field of ['links', 'resources', 'linkPage', 'moreLinks']) assert.equal(Object.hasOwn(stateData, field), false)
  assert.equal((await send('GET', '/links?page=1', owner)).status, 404)
  assert.equal((await send('GET', '/links', { token: lead.token })).status, 404)
  assert.equal((await send('POST', '/links', { token: lead.token, body: { card: card.id, url: 'https://example.org/report' } })).status, 404)

  // Fresh DB does not create card_links.
  let db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='card_links'").get(), undefined)
    // Simulate a legacy DB with a pre-existing card_links table: reopening and deleting cards stays clean.
    db.exec(`CREATE TABLE card_links (
      id INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      card TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE ON UPDATE CASCADE,
      url TEXT NOT NULL, source TEXT NOT NULL, createdAt INTEGER
    )`)
    db.prepare("INSERT INTO card_links(workspace,card,url,source,createdAt) VALUES(?,?,?,'card',?)")
      .run(wsId, card.id, 'https://example.org/report', Date.now())
  } finally { db.close() }
  reopen()
  assert.equal((await send('DELETE', '/cards/' + card.id + '?revision=' + card.revision, { cookie })).status, 200)
  db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM card_links').get().n, 0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }

  // Decision card links remain validated via webLink.
  const badDec = await send('POST', '/decisions', {
    token: lead.token,
    body: { title: 'Bad link?', options: ['A', 'B'], links: ['javascript:alert(1)'] },
  })
  assert.equal(badDec.status, 400)
  const goodDec = await send('POST', '/decisions', {
    token: lead.token,
    body: { title: 'Good link?', options: ['A', 'B'], links: ['https://example.org/spec'] },
  })
  assert.equal(goodDec.status, 201)
  assert.deepEqual(goodDec.data.links, ['https://example.org/spec'])
})

async function recordSetup(t, options) {
  const context = await setup(t, options)
  const db = new DatabaseSync(context.dbPath)
  db.exec('PRAGMA foreign_keys=ON')
  t.after(() => db.close())
  return { ...context, sql: (text, ...values) => db.prepare(text).get(...values) }
}

test('every change of a card is dated and names its author, also after the author leaves', async t => {
  const { send, workspace, enroll, sql } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator'), river = await enroll(cookie, 'River')
  const asLead = { token: lead.token }, asRiver = { token: river.token }, start = Date.now() - 1
  const stage = (await send('POST', '/stages', { cookie, body: { name: 'Waiting', status: 'blocked' } })).data
  const patch = async (who, card, body) => {
    const r = await send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    return r.data
  }
  let card = (await send('POST', '/cards', { cookie, body: { title: 'One' } })).data
  card = await patch(asLead, card, { assignee: river.id })
  card = await patch(asRiver, card, { status: 'working' })
  card = await patch(asRiver, card, { evidence: 'First result' })
  card = await patch(asLead, card, { stage: stage.id })
  card = await patch(asLead, card, { stage: '' })
  card = await patch(asLead, card, { title: 'Only the title' })
  card = await patch(asLead, card, { status: 'done', commit: 'abcdef1', evidence: 'Checked' })
  const read = async (who = { cookie }) => (await send('GET', `/cards/${card.id}/changes`, who)).data.changes
  const changes = await read()
  assert.ok(changes.every((c, i) => c.at >= start && c.at <= Date.now() + 1 && (!i || c.at <= changes[i - 1].at)))
  assert.deepEqual(changes.map(({ at, revision, ...c }) => c), [
    { actor: 'Lead', status: 'done', evidence: 'Checked', commit: 'abcdef1' },
    { actor: 'Lead', stage: '' },
    { actor: 'Lead', status: 'blocked', stage: 'Waiting' },
    { actor: 'River', evidence: 'First result' },
    { actor: 'River', status: 'working' },
    { actor: 'Lead', assignee: 'River' },
    { actor: 'Owner', status: 'ready' }
  ])
  assert.deepEqual(await read(asRiver), changes)

  let other = (await send('POST', '/cards', { cookie, body: { title: 'Two', assignee: river.id, dependsOn: [card.id] } })).data
  assert.equal((await send('DELETE', '/members/' + river.id, { cookie })).status, 200)
  const left = (await send('GET', `/cards/${other.id}/changes`, { cookie })).data.changes
  assert.deepEqual(left.map(({ actor, assignee }) => [actor, assignee]), [['Owner', ''], ['Owner', 'River']])
  // The removal itself is the newest change of the first card. Earlier ones keep their author.
  assert.deepEqual((await read()).slice(0, 5).map(c => c.actor), ['Owner', 'Lead', 'Lead', 'Lead', 'River'])

  // Another cohort sees neither the card nor its record.
  const stranger = await workspace()
  assert.equal((await send('GET', `/cards/${card.id}/changes`, { cookie: stranger })).status, 404)
  assert.equal((await send('GET', '/record', { cookie: stranger })).data.total, 0)
  // A service that writes the database directly is recorded without an author.
  sql("UPDATE cards SET status='blocked',revision=revision+1 WHERE id=?", other.id)
  assert.equal((await send('GET', `/cards/${other.id}/changes`, { cookie })).data.changes[0].actor, '')
  assert.equal((await send('DELETE', `/cards/${other.id}?revision=${other.revision + 2}`, { cookie })).status, 200)
  assert.equal(sql('SELECT count(*) AS n FROM card_changes WHERE card=?', other.id).n, 0)
})

test('the record lists finished cards by date, with original dates and undated cards last', async t => {
  const { send, workspace, enroll, sql } = await recordSetup(t)
  const cookie = await workspace()
  await enroll(cookie, 'Lead', 'coordinator')
  const add = async title => (await send('POST', '/cards', { cookie, body: { title, status: 'done', evidence: 'E ' + title } })).data
  const cards = []
  for (let i = 0; i < 52; i++) cards.push(await add('Card ' + i))
  await send('POST', '/cards', { cookie, body: { title: 'Open', dependsOn: [cards[0].id] } })
  const old = Date.UTC(2026, 2, 4)
  sql('UPDATE cards SET finishedAt=? WHERE id=?', old, cards[51].id)
  sql('UPDATE cards SET finishedAt=NULL WHERE id=?', cards[50].id)
  const first = (await send('GET', '/record', { cookie })).data
  assert.deepEqual([first.cards.length, first.page, first.pages, first.total], [50, 1, 2, 52])
  assert.equal(first.cards[0].id, cards[49].id)
  const second = (await send('GET', '/record?page=9', { cookie })).data
  assert.deepEqual([second.page, second.cards.map(c => [c.id, c.finishedAt])], [2, [[cards[51].id, old], [cards[50].id, undefined]]])
  assert.equal(second.cards[0].evidence, 'E Card 51')
  assert.equal((await send('GET', '/record?page=0', { cookie })).status, 400)

  const full = (await send('GET', '/state', { cookie })).data
  const brief = (await send('GET', '/state?brief=1', { cookie })).data
  assert.ok(full.cards.every(c => typeof c.evidence === 'string' && typeof c.description === 'string'))
  assert.deepEqual(brief.cards, full.cards.map(({ description, evidence, ...c }) => c))
})

test('a large record keeps its oldest changes and never stops work', async t => {
  const { send, workspace, sql } = await recordSetup(t)
  const cookie = await workspace(), other = await workspace()
  await send('POST', '/cards', { cookie: other, body: { title: 'Elsewhere' } })
  const card = (await send('POST', '/cards', { cookie, body: { title: 'Busy' } })).data
  let elsewhere = (await send('GET', '/state', { cookie: other })).data.cards[0]
  const { workspace: id } = sql('SELECT workspace FROM cards WHERE id=?', card.id)
  // Together these texts take more than the 32 MiB at which older versions deleted the oldest.
  sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2200)
    INSERT INTO card_changes(workspace,card,at,actor,revision,evidence) SELECT ?,?,i,'x',1,printf('%.*c',16000,'e') FROM n`, id, card.id)
  let current = card
  for (let i = 0; i < 64; i++) {
    const r = await send('PATCH', '/cards/' + card.id, { cookie, body: { revision: current.revision, evidence: 'Step ' + i } })
    assert.equal(r.status, 200)
    current = r.data
    elsewhere = (await send('PATCH', '/cards/' + elsewhere.id, { cookie: other, body: { revision: elsewhere.revision, evidence: 'Step ' + i } })).data
  }
  const { used, oldest } = sql('SELECT sum(octet_length(evidence)) AS used, min(at) AS oldest FROM card_changes WHERE workspace=?', id)
  assert.ok(used > 32 * 1024 * 1024)
  assert.equal(oldest, 1)
  const { changes } = (await send('GET', `/cards/${card.id}/changes`, { cookie })).data
  assert.deepEqual([changes.length, changes[0].evidence], [200, 'Step 63'])
  assert.equal(sql("SELECT count(*) AS n FROM card_changes WHERE workspace<>?", id).n, 65)
})

test('a card has its finish date while it is done, and each way out of a stage is recorded', async t => {
  const { send, workspace, sql } = await recordSetup(t)
  const cookie = await workspace()
  const post = async (path, body) => (await send('POST', path, { cookie, body })).data
  const early = await post('/cards', { title: 'Early' })
  for (let i = 0; i < 51; i++) await post('/cards', { title: 'Later ' + i, status: 'done' })
  sql('UPDATE cards SET finishedAt=finishedAt-60000')
  let card = (await send('PATCH', '/cards/' + early.id, { cookie, body: { revision: 1, status: 'done' } })).data
  assert.ok(card.finishedAt > Date.now() - 60000 && card.finishedAt <= Date.now() + 1)
  // The card that was finished last is on the first page, however old it is.
  const page = async () => (await send('GET', '/state', { cookie })).data.cards.find(c => c.id === early.id)
  assert.equal((await page()).finishedAt, card.finishedAt)
  sql('DELETE FROM card_changes WHERE card=?', early.id)
  assert.equal((await send('GET', '/record', { cookie })).data.cards[0].id, early.id)
  card = (await send('PATCH', '/cards/' + early.id, { cookie, body: { revision: card.revision, status: 'review' } })).data
  assert.equal(Object.hasOwn(card, 'finishedAt'), false)
  assert.equal(Object.hasOwn(await page(), 'finishedAt'), false)

  const stage = await post('/stages', { name: 'QA', status: 'review' })
  const newest = async () => {
    const { at, ...change } = (await send('GET', `/cards/${early.id}/changes`, { cookie })).data.changes[0]
    return change
  }
  card = (await send('PATCH', '/cards/' + early.id, { cookie, body: { revision: card.revision, stage: stage.id } })).data
  // A service writes the status directly.
  sql("UPDATE cards SET status='blocked',revision=revision+1 WHERE id=?", early.id)
  assert.deepEqual(await newest(), { actor: '', revision: 5, status: 'blocked', stage: '' })
  assert.equal(sql('SELECT count(*) AS n FROM card_stages').n, 0)
  card = (await send('PATCH', '/cards/' + early.id, { cookie, body: { revision: 5, status: 'review', stage: stage.id } })).data
  assert.deepEqual(await newest(), { actor: 'Owner', revision: 6, status: 'review', stage: 'QA' })
  assert.equal((await send('DELETE', '/stages/' + stage.id, { cookie })).status, 200)
  assert.deepEqual(await newest(), { actor: 'Owner', revision: 6, stage: '' })
})

test('an older board gets the finish date and the record in place', async t => {
  const { send, workspace, reopen, sql, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const card = (await send('POST', '/cards', { cookie, body: { title: 'Old', status: 'done' } })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`DROP TRIGGER record_new_card; DROP TRIGGER record_card_change; DROP TABLE card_changes;
        DROP INDEX finished_cards; ALTER TABLE cards DROP COLUMN finishedAt`)
    } finally { db.close() }
  })
  const { data } = await send('GET', '/record', { cookie })
  assert.deepEqual(data.cards.map(c => [c.id, Object.hasOwn(c, 'finishedAt')]), [[card.id, false]])
  assert.equal(sql('SELECT count(*) AS n FROM card_changes').n, 0)
})

async function feedSetup(t, options) {
  const context = await recordSetup(t, options)
  const { send, workspace, enroll } = context
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator'), river = await enroll(cookie, 'River')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }
  const made = await send('POST', '/feeds', { ...owner, body: { name: 'Intake' } })
  assert.equal(made.status, 201)
  const feed = async (body, token = made.data.key, headers = {}) => send('POST', '/feed', { token, body, headers })
  const cards = async () => (await send('GET', '/state', { cookie })).data.cards
  return { ...context, cookie, owner, lead, river, key: made.data.key, id: made.data.id, feed, cards }
}

test('a card key merges by name, ignores a repeat, reports a gap and keeps the end of a finished source', async t => {
  const { send, key, feed, cards, lead, cookie } = await feedSetup(t)
  const card = { key: 'port:qt', title: 'Port to Qt', description: 'Files: a.glsl' }
  const added = (await feed({ ...card, from: 'a1', to: 'b2' })).data
  assert.deepEqual([added.result, added.last, added.card.status, added.card.revision], ['added', 'b2', 'ready', 1])
  assert.deepEqual((await feed({ ...card, title: 'Other', from: 'a1', to: 'b2' })).data, { ...added, result: 'repeat' })
  assert.deepEqual((await feed({ ...card, from: 'c3', to: 'd4' })).data, { ...added, result: 'gap' })
  const merged = (await feed({ ...card, title: 'Port both', description: 'Files: a.glsl b.glsl', from: 'b2', to: 'c3' })).data
  assert.deepEqual([merged.result, merged.last, merged.card.id, merged.card.title], ['merged', 'c3', added.card.id, 'Port both'])
  assert.equal((await cards())[0].description, 'Files: a.glsl b.glsl\n\nSource: a1..c3')
  assert.equal((await send('GET', `/cards/${added.card.id}/changes`, { cookie })).data.changes.at(-1).actor, 'Intake')

  // The coordinator edits the waiting card. Later pushes keep that text and move only the source line.
  const patch = async body => (await send('PATCH', '/cards/' + added.card.id, { ...lead, body })).data
  await patch({ revision: 2, description: 'Do a.glsl first.\n\nSource: a1..c3' })
  for (const [from, to] of [['c3', 'd4'], ['d4', 'e5']]) assert.equal((await feed({ ...card, from, to })).data.result, 'merged')
  assert.equal((await cards())[0].description, 'Do a.glsl first.\n\nSource: a1..e5')
  assert.equal((await cards())[0].title, 'Port both')

  // Work starts. The next range becomes a card that waits for this one.
  await patch({ revision: 5, status: 'working' })
  const next = (await feed({ ...card, from: 'e5', to: 'f6' })).data
  assert.equal(next.result, 'added')
  assert.notEqual(next.card.id, added.card.id)
  assert.deepEqual((await cards()).find(c => c.id === next.card.id).dependsOn, [added.card.id])
  await patch({ revision: 6, status: 'done' })
  await send('PATCH', '/cards/' + next.card.id, { ...lead, body: { revision: 1, status: 'done' } })
  assert.equal((await feed({ ...card, from: 'e5', to: 'f6' })).data.result, 'repeat')
  const known = await send('GET', '/feed?key=port:qt', { token: key })
  assert.deepEqual([known.data.result, known.data.last, known.data.card.status], ['known', 'f6', 'done'])
  assert.equal((await feed({ ...card, from: 'b2', to: 'c3' })).data.result, 'gap')
  assert.deepEqual((await feed({ ...card, from: 'f6', to: 'g7' })).data.result, 'added')
  assert.equal((await send('GET', '/feed?key=nothing', { token: key })).data.result, 'unknown')
  // Without a start the program says that the source does not continue.
  assert.equal((await feed({ ...card, to: 'z9' })).data.result, 'merged')
})

test('Epic 2 Card 1: POST /feed baseline:true seeds quietly, ignores known keys, and preserves A->B->A steps with from', async t => {
  const { send, key, feed, cards, lead } = await feedSetup(t)

  // Non-boolean baseline is rejected with 400.
  assert.equal((await feed({ key: 'sweep:dns', to: 'hashA', baseline: 'true' })).status, 400)
  assert.equal((await feed({ key: 'sweep:dns', to: 'hashA', baseline: 1 })).status, 400)

  // Baseline on a new key saves the value without creating any card or watch event.
  const base = await feed({ key: 'sweep:dns', to: 'hashA', baseline: true })
  assert.equal(base.status, 200)
  assert.deepEqual(base.data, { result: 'baseline', last: 'hashA', card: null })
  assert.equal((await cards()).length, 0)
  assert.deepEqual((await send('GET', '/feed?key=sweep:dns', { token: key })).data, { result: 'known', last: 'hashA', card: null })

  // Same value after baseline returns repeat and creates no card.
  const quiet = await feed({ key: 'sweep:dns', from: 'hashA', to: 'hashA', title: 'DNS changed', description: 'Unchanged' })
  assert.equal(quiet.status, 200)
  assert.deepEqual(quiet.data, { result: 'repeat', last: 'hashA', card: null })
  assert.equal((await cards()).length, 0)

  // Baseline on an already-known key changes nothing.
  const knownBase = await feed({ key: 'sweep:dns', to: 'hashZ', baseline: true })
  assert.equal(knownBase.status, 200)
  assert.deepEqual(knownBase.data, { result: 'baseline', last: 'hashA', card: null })
  assert.equal((await cards()).length, 0)

  // State moves A -> B: creates exactly one card.
  const toB = await feed({ key: 'sweep:dns', from: 'hashA', to: 'hashB', title: 'DNS changed', description: 'Moved to B' })
  assert.equal(toB.status, 200)
  assert.equal(toB.data.result, 'added')
  assert.equal(toB.data.last, 'hashB')
  assert.equal((await cards()).length, 1)
  assert.equal((await cards())[0].description, 'Moved to B\n\nSource: hashA..hashB')

  // State flips back B -> A while card waits: merges and keeps B visible in the card text!
  const backToA = await feed({ key: 'sweep:dns', from: 'hashB', to: 'hashA', title: 'DNS returned', description: 'Returned to A' })
  assert.equal(backToA.status, 200)
  assert.equal(backToA.data.result, 'merged')
  assert.equal(backToA.data.last, 'hashA')
  assert.equal(backToA.data.card.id, toB.data.card.id)
  assert.equal((await cards())[0].description, 'Returned to A\n\nSource: hashA..hashB..hashA')

  // Human edits the waiting card; subsequent A -> C replaces Source: hashA..hashB..hashA cleanly with Source: hashA..hashC.
  await send('PATCH', '/cards/' + toB.data.card.id, {
    ...lead,
    body: { revision: backToA.data.card.revision, description: 'Investigate DNS flap.\n\nSource: hashA..hashB..hashA' },
  })
  const toC = await feed({ key: 'sweep:dns', from: 'hashA', to: 'hashC', title: 'DNS changed again', description: 'Moved to C' })
  assert.equal(toC.data.result, 'merged')
  assert.equal((await cards())[0].description, 'Investigate DNS flap.\n\nSource: hashA..hashC')
})

test('a card key lists its own open cards', async t => {
  const { send, key, feed, lead, owner } = await feedSetup(t)
  const one = (await feed({ key: 'one', title: 'One', to: '1' })).data.card
  const two = (await feed({ key: 'two', title: 'Two', to: '1' })).data.card
  // The list holds the newest open card of each name of this key and nothing else.
  const open = async () => (await send('GET', '/feed', { token: key })).data.open
  await send('POST', '/cards', { ...lead, body: { title: 'By hand' } })
  const other = await send('POST', '/feeds', { ...owner, body: { name: 'Other' } })
  await feed({ key: 'one', title: 'Foreign', to: '1' }, other.data.key)
  assert.deepEqual(await open(), [{ key: 'one', last: '1', card: one }, { key: 'two', last: '1', card: two }])
  const three = (await feed({ key: 'list', title: 'First', to: '1' })).data.card
  await send('PATCH', '/cards/' + three.id, { ...lead, body: { revision: 1, status: 'working' } })
  const four = (await feed({ key: 'list', title: 'Second', to: '2' })).data.card
  assert.deepEqual((await open()).slice(2), [{ key: 'list', last: '2', card: four }])
  await send('PATCH', '/cards/' + three.id, { ...lead, body: { revision: 2, status: 'done' } })
  await send('PATCH', '/cards/' + four.id, { ...lead, body: { revision: 1, status: 'done' } })
  assert.equal((await open()).length, 2)

  // Two runs read the same list. The second one hears that it changed and adds nothing.
  const { version } = (await send('GET', '/feed', { token: key })).data
  const first = (await feed({ key: 'run-1', title: 'Run 1', to: '1', version })).data
  assert.deepEqual([first.result, first.version === version], ['added', false])
  const second = (await feed({ key: 'run-2', title: 'Run 2', to: '1', version })).data
  assert.deepEqual([second.result, second.last, second.card, second.version], ['changed', null, null, first.version])
  assert.equal((await feed({ key: 'run-1', title: 'Run 1', to: '1', version })).data.result, 'repeat')
  assert.equal((await feed({ key: 'run-2', title: 'Run 2', to: '1', version: second.version, dependsOn: ['run-1'] })).data.result, 'added')

  // A waiting card takes the next range. When work on it starts, the list changes, and it stays so in Ready.
  let list = (await send('GET', '/feed', { token: key })).data
  assert.ok(list.open.every(row => row.card.waiting))
  const next = { key: 'run-1', title: 'Run 1', to: '2', version: list.version }
  await send('PATCH', '/cards/' + first.card.id, { ...lead, body: { revision: 1, status: 'working' } })
  await send('PATCH', '/cards/' + first.card.id, { ...lead, body: { revision: 2, status: 'ready' } })
  assert.equal((await feed(next)).data.result, 'changed')
  list = (await send('GET', '/feed', { token: key })).data
  assert.deepEqual(list.open.filter(row => !row.card.waiting).map(row => row.key), ['run-1'])
  const third = (await feed({ ...next, version: list.version, dependsOn: ['run-2'] })).data
  assert.deepEqual([third.result, third.card.waiting], ['added', true])
  // A long text that a person wrote has no room, so that card does not wait for a range.
  await send('PATCH', '/cards/' + third.card.id, { ...lead, body: { revision: 1, description: 'x'.repeat(3789) } })
  assert.equal((await feed({ ...next, to: '3', version: third.version })).data.result, 'changed')
})

test('a card key withdraws only its own waiting card and names dependencies by its own names', async t => {
  const { send, key, feed, cards, lead } = await feedSetup(t)
  const one = (await feed({ key: 'one', title: 'One', to: '1' })).data.card
  const two = (await feed({ key: 'two', title: 'Two', to: '1', dependsOn: ['one'] })).data.card
  assert.deepEqual((await cards()).find(c => c.id === two.id).dependsOn, [one.id])
  for (const dependsOn of [['none'], ['three'], [one.id], 'one']) {
    assert.equal((await feed({ key: 'three', title: 'Three', to: '1', dependsOn })).status, 400)
  }
  const withdraw = name => send('DELETE', '/feed?key=' + name, { token: key })
  assert.equal((await withdraw('one')).status, 409)
  const gone = await withdraw('two')
  assert.deepEqual([gone.status, gone.data], [200, { result: 'withdrawn', last: '1', card: null }])
  assert.equal((await withdraw('two')).status, 404)
  assert.equal((await feed({ key: 'two', title: 'Two', to: '1' })).data.result, 'repeat')
  await send('PATCH', '/cards/' + one.id, { ...lead, body: { revision: 1, status: 'working' } })
  assert.equal((await withdraw('one')).status, 409)
  assert.equal((await cards()).length, 1)
})

test('a card key does nothing else, and stops when it is replaced or removed', async t => {
  const { send, workspace, key, id, feed, cards, lead, river, owner, cookie, sql } = await feedSetup(t)
  const own = (await feed({ key: 'one', title: 'One', to: '1' })).data.card
  const token = { token: key }
  for (const [method, path, body] of [['GET', '/state'], ['GET', '/messages'], ['POST', '/messages', { to: lead.id, body: 'Hi' }],
    ['GET', '/record'], ['GET', `/cards/${own.id}/changes`], ['POST', '/cards', { title: 'X' }], ['PATCH', '/cards/' + own.id, { revision: 1, status: 'done' }],
    ['DELETE', `/cards/${own.id}?revision=1`], ['DELETE', '/members/' + river.id], ['GET', '/skills'], ['POST', '/stages', { name: 'S', status: 'done' }],
    ['POST', '/feeds', { name: 'Y' }], ['DELETE', '/feeds/' + id], ['POST', '/pairing', {}], ['PATCH', '/workspace', { name: 'Z' }], ['GET', '/channel']]) {
    assert.equal((await send(method, path, { ...token, body })).status, 401, method + ' ' + path)
  }
  // The key cannot set what a person decides, or the fields of another writer.
  for (const field of [{ status: 'done' }, { assignee: river.id }, { evidence: 'x' }, { stage: '' }, { revision: 1 }]) {
    assert.equal((await feed({ key: 'one', title: 'One', to: '2', ...field })).status, 400)
  }
  // Agents and strangers cannot make or use a key. Another key does not see this one's names.
  for (const who of [lead, river]) assert.equal((await send('POST', '/feeds', { token: who.token, body: { name: 'Mine' } })).status, 403)
  assert.equal((await send('GET', '/feed?key=one', { token: lead.token })).status, 401)
  assert.equal((await send('GET', '/feed?key=one', { cookie })).status, 404)
  const second = (await send('POST', '/feeds', { ...owner, body: { name: 'Second' } })).data
  assert.equal((await send('GET', '/feed?key=one', { token: second.key })).data.result, 'unknown')
  assert.equal((await send('DELETE', '/feed?key=one', { token: second.key })).status, 404)
  assert.equal((await send('POST', '/feeds', { ...owner, body: { name: 'intake' } })).status, 409)
  const stranger = await workspace()
  assert.notEqual((await send('DELETE', '/feeds/' + id, { cookie: stranger })).status, 200)
  // The key itself is never stored or listed.
  const state = JSON.stringify((await send('GET', '/state', { cookie })).data)
  assert.ok(!state.includes(key) && state.includes('"Intake"'))
  assert.equal(sql('SELECT digest FROM feeds WHERE id=?', id).digest, createHash('sha256').update(key).digest('hex'))
  const leadState = (await send('GET', '/state', { token: lead.token })).data
  assert.equal(leadState.feeds, undefined)
  assert.equal(JSON.stringify(leadState).includes(key), false)
  assert.equal(JSON.stringify(leadState).includes('Second'), false)
  assert.equal(leadState.cards.filter(c => Object.hasOwn(c, 'program')).length, 1)
  assert.equal(leadState.cards.find(c => c.id === own.id).program, 'Intake')

  const fresh = (await send('POST', '/feeds/' + id, { ...owner, body: {} })).data.key
  assert.equal((await feed({ key: 'one', title: 'One', to: '2' })).status, 401)
  assert.equal((await feed({ key: 'one', title: 'One', from: '1', to: '2' }, fresh)).data.result, 'merged')
  assert.equal((await send('DELETE', '/feeds/' + id, owner)).status, 200)
  assert.equal((await feed({ key: 'one', title: 'One', to: '3' }, fresh)).status, 401)
  assert.equal(sql('SELECT count(*) AS n FROM recent_keys').n >= 2, true)
  assert.equal((await cards()).length, 1)
})

test('a card key has a limit of waiting cards and an allowance of its own', async t => {
  const { send, feed, key, id, sql, cookie, lead } = await feedSetup(t)
  await feed({ key: 'first', title: 'First', to: '1' })
  sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<499)
    INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
    SELECT 'f'||i,(SELECT workspace FROM feeds WHERE id=?),'t','','ready','','[]',1,'','' FROM n RETURNING id`, id)
  sql("INSERT INTO feed_cards(card,feed,name,first,last,text) SELECT id,?,id,'','1','' FROM cards WHERE id LIKE 'f%' AND length(id)<5 RETURNING name", id)
  assert.equal((await feed({ key: 'more', title: 'More', to: '1' })).status, 409)
  assert.equal((await feed({ key: 'first', title: 'First', from: '1', to: '2' })).data.result, 'merged')
  assert.equal((await send('POST', '/cards', { ...lead, body: { title: 'By hand' } })).status, 201)
  let last
  for (let i = 0; i < 125 && last !== 429; i++) last = (await send('GET', '/feed?key=first', { token: key })).status
  assert.equal(last, 429)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
})

test('a card key keeps its board alive, spends no allowance of the members and leaves started work alone', async t => {
  const { send, feed, key, cookie, lead, river, cards, owner, sql } = await feedSetup(t, { trustProxy: true })
  const day = 24 * 60 * 60_000, expiry = () => (sql('SELECT max(expires) AS at FROM workspaces').at - Date.now()) / day
  assert.ok(expiry() <= 1)
  const one = (await feed({ key: 'a', title: 'A1', to: '1' })).data.card
  assert.ok(expiry() > 29)
  assert.equal((await send('DELETE', '/feed?key=a', { token: key })).status, 200)
  assert.ok(expiry() <= 1)
  assert.equal((await cards()).length, 0)

  // Work began and went back to Ready. The program can neither withdraw it nor change it.
  const first = (await feed({ key: 'a', title: 'A1', description: 'Files: a', from: '1', to: '2' })).data.card
  assert.notEqual(first.id, one.id)
  const patch = async (id, body) => (await send('PATCH', '/cards/' + id, { ...lead, body })).data
  await patch(first.id, { revision: 1, status: 'working', evidence: 'Half done' })
  await patch(first.id, { revision: 2, status: 'ready' })
  assert.equal((await send('DELETE', '/feed?key=a', { token: key })).status, 409)
  const second = (await feed({ key: 'a', title: 'A2', from: '2', to: '3' })).data
  assert.equal(second.result, 'added')
  // The follow-up leaves. Its name still holds the card that is open.
  assert.equal((await send('DELETE', '/feed?key=a', { token: key })).data.card.id, first.id)
  const third = (await feed({ key: 'a', title: 'A3', from: '3', to: '4' })).data.card
  const b = (await feed({ key: 'b', title: 'B', to: '1', dependsOn: ['a'] })).data.card
  const depends = async id => (await cards()).find(c => c.id === id).dependsOn
  assert.deepEqual([await depends(third.id), await depends(b.id)], [[first.id], [third.id]])

  // An assignment is not an edit of the text.
  await patch(b.id, { revision: 1, assignee: river.id })
  await feed({ key: 'b', title: 'B two', description: 'Files: a b', from: '1', to: '2' })
  const merged = (await cards()).find(c => c.id === b.id)
  assert.deepEqual([merged.title, merged.description, merged.assignee], ['B two', 'Files: a b\n\nSource: 2', river.id])
  // An edited text that has no room for the source line stays whole.
  await patch(b.id, { revision: merged.revision, description: 'x'.repeat(4000) })
  assert.equal((await feed({ key: 'b', title: 'B three', from: '2', to: '3' })).data.result, 'added')
  assert.equal((await cards()).find(c => c.id === b.id).description.length, 4000)

  // The follow-up can leave. The card that a person edited stays.
  assert.equal((await send('DELETE', '/feed?key=b', { token: key })).status, 200)
  assert.equal((await send('DELETE', '/feed?key=b', { token: key })).status, 409)

  // Dependencies that are done make room for new ones.
  for (let round = 0; round < 2; round++) {
    const names = Array.from({ length: 20 }, (_, i) => `d${round}-${i}`)
    for (const name of names) await feed({ key: name, title: name, to: '1' })
    assert.equal((await feed({ key: 'many', title: 'Many', to: String(round), dependsOn: names })).status, 200)
    for (const c of await cards()) if (/^d\d/.test(c.title) && c.status !== 'done') {
      sql("UPDATE cards SET status='done',revision=revision+1 WHERE id=?", c.id)
    }
  }
  // Two busy keys leave the members their own allowance.
  const other = (await send('POST', '/feeds', { ...owner, body: { name: 'Second' } })).data.key
  const from = address => ({ 'x-forwarded-for': address })
  for (let i = 0; i < 121; i++) await Promise.all([[key, '192.0.2.1'], [other, '192.0.2.2']]
    .map(([token, address]) => feed({ key: 'a', title: 'A', to: '4' }, token, from(address))))
  assert.equal((await feed({ key: 'a', title: 'A', to: '4' }, other, from('192.0.2.2'))).status, 429)
  assert.equal((await send('POST', '/cards', { ...lead, body: { title: 'By hand' } })).status, 201)
  assert.equal((await send('GET', '/state', { cookie })).status, 200)
})

test('a card for any cloud worker waits as Ready and never belongs to a person', async t => {
  const { send, workspace, enroll, sql } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator'), river = await enroll(cookie, 'River')
  const add = body => send('POST', '/cards', { ...lead, body: { title: 'Any', assignee: 'cloud', ...body } })
  assert.equal((await add()).status, 409)
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  sql("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES('w1',?,'Ash','cloud',1,'w1') RETURNING id", workspaceId)
  let card = (await add({ status: 'working' })).data
  assert.deepEqual([card.status, card.assignee], ['ready', 'cloud'])
  const patch = async (body, who = lead) => send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
  assert.equal((await patch({ status: 'working' }, river)).status, 403)
  // A card that waits for an approval keeps its address.
  card = (await patch({ status: 'blocked' })).data
  assert.equal(card.assignee, 'cloud')
  card = (await patch({ status: 'done' })).data
  assert.equal(card.assignee, '')
  const { changes } = (await send('GET', `/cards/${card.id}/changes`, { cookie })).data
  assert.deepEqual(changes.map(c => c.assignee), ['', undefined, 'Next free worker'])
  const waits = (await add()).data
  sql("DELETE FROM members WHERE id='w1' RETURNING id")
  assert.equal(sql('SELECT assignee FROM cards WHERE id=?', waits.id).assignee, '')
})

test('the weekly flow counts every card once in each week and follows it from state to state', async t => {
  const { send, workspace, sql } = await recordSetup(t)
  const cookie = await workspace(), other = await workspace()
  const flow = async (who = cookie) => (await send('GET', '/record/flow', { cookie: who })).data.weeks
  assert.deepEqual(await flow(), [])
  const add = async (title, history) => {
    const { id } = (await send('POST', '/cards', { cookie, body: { title } })).data
    sql('DELETE FROM card_changes WHERE card=? RETURNING id', id)
    for (const [days, status] of history) {
      sql(`INSERT INTO card_changes(workspace,card,at,revision,status) SELECT workspace,id,?,1,? FROM cards WHERE id=? RETURNING id`,
        Date.now() - days * 86400000, status, id)
    }
    sql('DROP TRIGGER IF EXISTS record_card_change')
    sql('UPDATE cards SET status=? WHERE id=? RETURNING id', history.at(-1)?.[1] ?? 'ready', id)
    return id
  }
  // One week alone.
  await add('New', [[1, 'ready']])
  let weeks = await flow()
  assert.deepEqual(weeks.map(w => [w.cards, w.moves]), [[{ ready: 1 }, []]])
  assert.ok(Math.abs(weeks[0].until - Date.now()) < 60000)

  await add('Steady', [[20, 'ready'], [13, 'working'], [12, 'blocked'], [10, 'working'], [2, 'done']])
  await add('Twice', [[17, 'done'], [4, 'done']])
  // Finished, opened again and finished again in later weeks.
  await add('Again', [[20, 'done'], [9, 'ready'], [3, 'done']])
  // Finished before the first week of the chart.
  await add('Old', [[200, 'ready'], [150, 'done']])
  // A card without history counts from today.
  await add('Unknown', [])
  weeks = await flow()
  assert.deepEqual(weeks.map(w => w.cards), [
    { ready: 1, done: 2 }, { working: 1, ready: 1 }, { ready: 2, done: 2 },
  ])
  const moves = weeks.map(w => w.moves.map(m => [m.from, m.to, m.cards].join()).sort())
  assert.deepEqual(moves, [[], ['done,ready,1', 'ready,working,1'], ['ready,done,1', 'working,done,1']])
  assert.deepEqual(await flow(other), [])
  assert.equal((await send('GET', '/record/flow')).status, 401)
})

test('the weekly flow reports intra-week status changes and historyLimitBytes without card titles', async t => {
  const { send, workspace, enroll, sql } = await recordSetup(t)
  const cookie = await workspace()
  const member = await enroll(cookie, 'Scout')
  const empty = (await send('GET', '/record/flow', member)).data
  assert.deepEqual(empty, { weeks: [], historyLimitBytes: 32 * 1024 * 1024 })

  const secretTitle = 'UniqueSecretCardTitle991'
  const { id } = (await send('POST', '/cards', { cookie, body: { title: secretTitle } })).data
  const patch = async (revision, status) =>
    assert.equal((await send('PATCH', `/cards/${id}`, { cookie, body: { revision, status } })).status, 200)
  await patch(1, 'working')
  await patch(2, 'review')
  await patch(3, 'working')
  await patch(4, 'review')
  await patch(5, 'done')
  // A repeated status row (such as from an import) must never count as a change.
  sql(`INSERT INTO card_changes(workspace,card,at,revision,status) SELECT workspace,id,?,6,'done' FROM cards WHERE id=? RETURNING id`,
    Date.now(), id)
  // A pre-window transition (>12 weeks ago) must not leak into any week's changes.
  const { id: oldId } = (await send('POST', '/cards', { cookie, body: { title: 'Ancient' } })).data
  sql('DELETE FROM card_changes WHERE card=? RETURNING id', oldId)
  sql(`INSERT INTO card_changes(workspace,card,at,revision,status) SELECT workspace,id,?,1,'ready' FROM cards WHERE id=? RETURNING id`,
    Date.now() - 200 * 86400000, oldId)
  sql(`INSERT INTO card_changes(workspace,card,at,revision,status) SELECT workspace,id,?,2,'done' FROM cards WHERE id=? RETURNING id`,
    Date.now() - 150 * 86400000, oldId)
  sql('UPDATE cards SET status=? WHERE id=? RETURNING id', 'done', oldId)

  const res = await send('GET', '/record/flow', member)
  assert.equal(res.status, 200)
  assert.equal(res.data.historyLimitBytes, 32 * 1024 * 1024)
  assert.equal(res.data.weeks.length, 1)
  const week = res.data.weeks[0]
  assert.deepEqual(week.cards, { done: 1 })
  assert.deepEqual(week.moves, [])
  assert.deepEqual(week.changes, {
    'ready>working': 1,
    'working>review': 2,
    'review>working': 1,
    'review>done': 1,
  })
  const raw = JSON.stringify(res.data)
  assert.ok(!raw.includes(secretTitle), 'flow response must never include card titles')
  assert.ok(!raw.includes('Ancient'), 'flow response must never include older card titles')
  for (const [key, count] of Object.entries(week.changes)) {
    assert.match(key, /^(ready|working|blocked|review|done)>(ready|working|blocked|review|done)$/)
    assert.ok(Number.isInteger(count) && count > 0)
  }
})

test('feed-created cards carry non-spoofable program name across views, edits, key deletion and DB migration while human cards omit it', async t => {
  const { send, workspace, enroll, reopen, sql, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }

  // Human and agent cards must strictly omit "program" and reject client-supplied "program".
  const bad = await send('POST', '/cards', { ...owner, body: { title: 'Spoof', program: 'Fake' } })
  assert.equal(bad.status, 400)
  const humanCard = (await send('POST', '/cards', { ...owner, body: { title: 'HumanCardUnique' } })).data
  assert.equal(Object.hasOwn(humanCard, 'program'), false)
  const agentCard = (await send('POST', '/cards', { ...lead, body: { title: 'AgentCardUnique' } })).data
  assert.equal(Object.hasOwn(agentCard, 'program'), false)

  // Card key creates a card carrying "program": NAME across every card view.
  const feedCreated = (await send('POST', '/feeds', { ...owner, body: { name: 'MonitorBot' } })).data
  const feedId = feedCreated.id
  const feedRes = await send('POST', '/feed', {
    token: feedCreated.key,
    body: { key: 'health', title: 'FeedCardUnique', description: 'Check sensor', to: 'v1' },
  })
  assert.equal(feedRes.status, 200)
  const feedCardId = feedRes.data.card.id

  const fullState = (await send('GET', '/state', lead)).data.cards
  const briefState = (await send('GET', '/state?brief=1', lead)).data.cards
  const singleFeed = (await send('GET', `/cards/${feedCardId}`, lead)).data
  const singleHuman = (await send('GET', `/cards/${humanCard.id}`, lead)).data
  assert.equal(fullState.find(c => c.id === feedCardId).program, 'MonitorBot')
  assert.equal(briefState.find(c => c.id === feedCardId).program, 'MonitorBot')
  assert.equal(singleFeed.program, 'MonitorBot')
  assert.equal(Object.hasOwn(fullState.find(c => c.id === humanCard.id), 'program'), false)
  assert.equal(Object.hasOwn(briefState.find(c => c.id === humanCard.id), 'program'), false)
  assert.equal(Object.hasOwn(singleHuman, 'program'), false)

  // Search carries "program" on feed cards and omits it on human cards.
  const searchFeed = (await send('GET', '/search?q=FeedCardUnique&type=cards', lead)).data.results
  assert.equal(searchFeed[0].program, 'MonitorBot')
  const searchHuman = (await send('GET', '/search?q=HumanCardUnique&type=cards', lead)).data.results
  assert.equal(Object.hasOwn(searchHuman[0], 'program'), false)

  // Editing and finishing a feed card preserves "program", and PATCH rejects client-supplied "program".
  const badPatch = await send('PATCH', `/cards/${humanCard.id}`, { ...owner, body: { revision: 1, program: 'Spoof' } })
  assert.equal(badPatch.status, 400)
  const patched = (await send('PATCH', `/cards/${feedCardId}`, { ...owner, body: { revision: 1, status: 'done', title: 'FeedCardEdited' } })).data
  assert.equal(patched.program, 'MonitorBot')
  const recordCards = (await send('GET', '/record', lead)).data.cards
  assert.equal(recordCards.find(c => c.id === feedCardId).program, 'MonitorBot')

  // Legacy migration backfills card_programs from feed_cards JOIN feeds and leaves human cards without program.
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DELETE FROM card_programs')
    } finally { db.close() }
  })
  assert.equal((await send('GET', `/cards/${feedCardId}`, lead)).data.program, 'MonitorBot')
  assert.equal(Object.hasOwn((await send('GET', `/cards/${humanCard.id}`, lead)).data, 'program'), false)

  // Deleting the card key keeps "program" on already-created cards so provenance is never erased.
  assert.equal((await send('DELETE', `/feeds/${feedId}`, owner)).status, 200)
  assert.equal((await send('GET', `/cards/${feedCardId}`, lead)).data.program, 'MonitorBot')
  assert.equal(sql('SELECT name FROM card_programs WHERE card=?', feedCardId).name, 'MonitorBot')

  // Workshop archive frontmatter includes program on feed cards and omits it on human cards.
  const archRes = await send('GET', '/record/archive.zip', owner)
  assert.equal(archRes.status, 200)
  const buf = archRes.archive
  const entries = new Map()
  for (let off = 0; off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50; ) {
    const compSize = buf.readUInt32LE(off + 18)
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const dataStart = off + 30 + nameLen + extraLen
    entries.set(name, buf.subarray(dataStart, dataStart + compSize).toString('utf8'))
    off = dataStart + compSize
  }
  const feedEntry = [...entries.entries()].find(([k]) => k.includes(feedCardId.slice(0, 8)))?.[1] ?? ''
  const humanEntry = [...entries.entries()].find(([k]) => k.includes(humanCard.id.slice(0, 8)))?.[1] ?? ''
  assert.match(feedEntry, /\nprogram: "MonitorBot"\n/)
  assert.doesNotMatch(humanEntry, /\nprogram: /)
})

test('a card that is older than its history keeps its place in the past weeks', async t => {
  const { send, workspace, reopen, sql, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const add = async (title, status) => (await send('POST', '/cards', { cookie, body: { title, status } })).data
  const still = await add('Still'), moved = await add('Moved'), old = await add('Old', 'done')
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`DROP TRIGGER record_new_card; DROP TRIGGER record_card_change; DROP TABLE card_changes;
        DROP INDEX finished_cards; ALTER TABLE cards DROP COLUMN finishedAt`)
    } finally { db.close() }
  })
  // The history starts with the state of each open card. That entry is not a change.
  assert.equal(sql('SELECT count(*) AS n FROM card_changes').n, 2)
  assert.deepEqual((await send('GET', `/cards/${still.id}/changes`, { cookie })).data.changes, [])
  assert.equal(sql('SELECT count(*) AS n FROM card_changes WHERE card=?', old.id).n, 0)
  sql('UPDATE card_changes SET at=at-15*86400000 RETURNING id')
  assert.equal((await send('PATCH', '/cards/' + moved.id, { cookie, body: { revision: 1, status: 'working' } })).status, 200)
  const flow = async () => (await send('GET', '/record/flow', { cookie })).data.weeks.map(w => w.cards)
  const weeks = [{ ready: 2 }, { ready: 2 }, { ready: 1, working: 1 }]
  assert.deepEqual(await flow(), weeks)
  // A second start adds nothing.
  reopen()
  assert.equal(sql('SELECT count(*) AS n FROM card_changes').n, 3)
  // The limit of the history can remove the entry of a card that does not move.
  sql('DELETE FROM card_changes WHERE card=? RETURNING id', still.id)
  assert.deepEqual(await flow(), weeks)
  reopen()
  assert.deepEqual(await flow(), weeks)
})

test('leadership answers with no row, no eligible voters and a retired coordinator', async t => {
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const empty = await workspace()
  const { workspaceId } = (await send('GET','/state',{cookie:empty})).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec(`DELETE FROM leadership WHERE workspace='${workspaceId}'`) } finally { db.close() }
  })
  assert.deepEqual((await send('GET','/state',{cookie:empty})).data.leadership,{term:0,coordinatorId:null})
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const state = async who => (await send('GET','/state',who)).data.leadership
  const owner = { cookie, headers:{ 'x-cohort-id':(await send('GET','/state',{cookie})).data.workspaceId } }
  for (const who of [a,b]) {
    assert.equal((await send('POST','/rotation',{...owner,body:{memberId:who.id,draining:true}})).status,200)
  }
  const { term } = await state({cookie})
  assert.equal((await send('POST','/step-down',{...lead,body:{term}})).status,200)
  const quiet = await state({cookie})
  assert.equal(quiet.coordinatorId,null)
  assert.equal(quiet.election,undefined)
  for (const who of [a,b,lead]) {
    const view = await state(who)
    assert.equal(view.election,undefined)
    assert.equal(view.ballot,undefined)
  }
  assert.equal((await send('POST','/rotation',{...owner,body:{memberId:b.id,draining:false}})).status,200)
  const open = await state(b)
  assert.equal(open.election.reason,'vacant')
  assert.equal(open.election.required,1)
  assert.equal(open.ballot,b.id)
  assert.equal((await state(a)).ballot,undefined)
  assert.equal((await state(lead)).ballot,undefined)
  assert.equal((await send('POST','/votes',{...b,body:{term:open.term,candidate:b.id}})).status,200)
  assert.equal((await state(b)).coordinatorId,b.id)
})

test('an exact coordinator timeout opens a ballot that a deadline retires once', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const peek = async who=>(await send('GET','/state',who)).data.leadership
  const { term } = await peek({cookie})
  now += 899999
  assert.equal((await peek({cookie})).election,undefined)
  now++
  const offline = await peek({cookie})
  assert.equal(offline.election.reason,'offline')
  assert.equal(offline.election.required,2)
  assert.equal((await peek(a)).ballot,a.id)
  assert.equal((await send('POST','/votes',{...a,body:{term,candidate:a.id}})).status,200)
  const open = await peek({cookie})
  assert.equal(open.election.candidate,a.id)
  assert.equal(open.election.votes,1)
  assert.equal(open.term,term)
  now += 29999
  assert.equal((await peek(b)).ballot,a.id)
  assert.equal((await peek({cookie})).term,term)
  now++
  const stale = await peek({cookie})
  assert.equal(stale.term,term+1)
  assert.equal(stale.election.votes,0)
  assert.equal(stale.election.candidate,null)
  assert.equal(stale.election.reason,'offline')
  assert.equal((await send('POST','/votes',{...b,body:{term,candidate:a.id}})).status,409)
  assert.equal((await peek(a)).ballot,a.id)
})

test('resend reaches members only and a retired coordinator re-enters the roster', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const a = await enroll(cookie,'A')
  const b = await enroll(cookie,'B')
  const state = async who => (await send('GET','/state',who)).data.leadership
  const term = async () => (await state({cookie})).term
  const vote = (who,candidate) => send('POST','/votes',{...who,body:{term:0,candidate}})
  const cast = async (who,candidate) => {
    const current = await state(who)
    assert.equal(current.ballot,candidate)
    return send('POST','/votes',{...who,body:{term:current.term,candidate}})
  }
  await send('POST','/messages',{...a,body:{to:lead.id,body:'Private request'}})
  assert.equal((await send('POST','/coordinator',{cookie,body:{memberId:b.id,term:await term()}})).status,200)
  assert.equal((await state(a)).resend,true)
  assert.equal((await state({cookie})).resend,undefined)
  assert.equal((await state(b)).resend,undefined)
  const stepped = await send('POST','/step-down',{...b,body:{term:await term()}})
  assert.equal(stepped.status,200)
  // The step-down names B retired: two members stay eligible, so a majority is two.
  const vacant = await state(a)
  assert.equal(vacant.coordinatorId,null)
  assert.equal(vacant.election.reason,'vacant')
  assert.equal(vacant.election.required,2)
  assert.equal(vacant.resend,true)
  assert.equal(vacant.ballot,a.id)
  const retired = await state(b)
  assert.equal(retired.election.required,2)
  assert.equal(retired.ballot,undefined)
  assert.equal((await vote(b,a.id)).status,409)
  assert.equal((await cast(lead,lead.id)).status,200)
  assert.equal((await cast(a,lead.id)).status,200)
  assert.equal((await state({cookie})).coordinatorId,lead.id)
  // A new term retires the ballot and puts B back in the roster.
  const resigned = await send('POST','/step-down',{...lead,body:{term:await term()}})
  assert.equal(resigned.status,200)
  const again = await state(b)
  assert.equal(again.election.required,2)
  assert.equal(again.ballot,b.id)
  assert.equal((await state(a)).ballot,a.id)
  assert.equal((await cast(b,b.id)).status,200)
  assert.equal((await cast(a,b.id)).status,200)
  assert.equal((await state({cookie})).coordinatorId,b.id)
  assert.equal((await state(a)).resend,true)
})

test('review family notices follow known owner labels without changing approval', async t => {
  const { send, workspace, enroll, sql } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const author = await enroll(cookie, 'Author')
  const reviewer = await enroll(cookie, 'Reviewer')
  const headers = { 'X-Cohort-Id': (await send('GET', '/state', { cookie })).data.workspaceId }
  const label = async (member, model) => {
    assert.equal((await send('PATCH', '/members/' + member.id, { cookie, headers, body: { model } })).status, 200)
  }
  const card = (await send('POST', '/cards', { ...lead, body: {
    title: 'Review', assignee: author.id, status: 'working', reviewRequired: true
  } })).data
  const path = '/cards/' + card.id
  const submitted = await send('PATCH', path, { ...author, body: { revision: card.revision, status: 'review', commit: '1234567' } })
  assert.equal(submitted.status, 200)
  const revision = submitted.data.revision
  const approve = () => send('POST', path + '/reviews', { ...reviewer, body: { revision, verdict: 'approved', model: 'Codex' } })
  const checkFamily = async expected => {
    const review = (await send('GET', path + '/reviews', lead)).data.reviews[0]
    const summary = (await send('GET', path, lead)).data.review
    const board = (await send('GET', '/state', { cookie })).data.cards.find(c => c.id === card.id).review
    for (const item of [review, summary.latest, board.latest]) {
      if (expected) assert.equal(item.sameModelFamily, true)
      else assert.equal(Object.hasOwn(item, 'sameModelFamily'), false)
    }
    assert.equal(summary.state, 'approved')
    assert.deepEqual(board, summary)
  }
  await label(author, 'GPT-5')
  assert.equal((await approve()).status, 201)
  await checkFamily(false)
  await label(reviewer, 'Codex')
  const result = await approve()
  assert.equal(result.data.sameModelFamily, true)
  assert.equal(result.data.review.latest.sameModelFamily, true)
  await checkFamily(true)
  await label(author, '')
  await checkFamily(false)
  for (const [a, b, same] of [
    ['Claude Sonnet', 'Opus', true], ['OpenAI o3', 'GPT-5', true], ['Gemini', 'Google', true],
    ['DeepSeek-R1', 'deepseek', true], ['Llama 3', 'Meta', true], ['Mixtral', 'Codestral', true],
    ['Qwen', 'qwen-3', true], ['xAI', 'Grok', true], ['Claude', 'Codex', false],
    ['Other', 'Other', false], ['Meta', 'metadata', false], ['o1', 'o11', false],
  ]) {
    await label(author, a)
    await label(reviewer, b)
    await checkFamily(same)
  }
  await label(author, 'Anthropic')
  await label(reviewer, 'Haiku')
  sql('UPDATE members SET role=? WHERE id IN (?,?)', 'cloud', author.id, reviewer.id)
  await checkFamily(false)
  sql('UPDATE members SET role=? WHERE id=?', 'member', reviewer.id)
  await checkFamily(true)
  sql('INSERT INTO card_authors(card,actor) VALUES(?,?)', card.id, lead.id)
  await checkFamily(true)
  await label(lead, 'Gemini')
  await checkFamily(false)
  await label(lead, 'Claude')
  await checkFamily(true)
  const done = await send('PATCH', path, { ...lead, body: { revision, status: 'done' } })
  assert.equal(done.status, 200)
  assert.equal(done.data.review.state, 'approved')
  assert.equal(done.data.review.latest.sameModelFamily, true)
})

test('optional per-card independent review gate enforces non-author verdicts bound to result and criteria', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const author = await enroll(cookie, 'Author')
  const reviewer = await enroll(cookie, 'Reviewer')
  const stranger = await workspace()
  const owner = { cookie, headers: { 'x-cohort-id': (await send('GET', '/state', { cookie })).data.workspaceId } }
  const add = (who, body) => send('POST', '/cards', { ...who, body })
  const edit = (who, card, body) => send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
  const review = (who, card, body) => send('POST', '/cards/' + card.id + '/reviews', { ...who, body: { revision: card.revision, ...body } })
  const reviews = (who, card) => send('GET', '/cards/' + card.id + '/reviews', who)

  // Separate tables leave the cards table columns unchanged for format-1 board export/import compatibility.
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const columns = db.prepare('PRAGMA table_info(cards)').all().map(c => c.name)
  db.close()
  assert.deepEqual(columns, ['id', 'workspace', 'title', 'description', 'status', 'assignee', 'dependsOn', 'revision', 'evidence', 'commit', 'finishedAt'])

  // Ungated cards keep default solo closure without review metadata.
  const ungated = (await add(lead, { title: 'Docs', assignee: author.id })).data
  assert.equal('reviewRequired' in ungated, false)
  assert.equal('review' in ungated, false)
  assert.equal((await edit(author, ungated, { status: 'done' })).status, 200)

  // Cannot create a gated card directly in done, and members cannot change reviewRequired.
  assert.equal((await add(lead, { title: 'Premature', status: 'done', reviewRequired: true })).status, 409)
  assert.equal((await add(lead, { title: 'Bad policy', reviewRequired: 'yes' })).status, 400)
  let gated = (await add(lead, { title: 'Ship parser', description: 'V1 criteria', assignee: author.id, reviewRequired: true })).data
  assert.equal(gated.reviewRequired, true)
  assert.deepEqual(gated.review, { state: 'pending', count: 0 })
  assert.equal((await edit(author, gated, { reviewRequired: false })).status, 400)

  // Cannot review before card is in review or without result.
  gated = (await edit(author, gated, { status: 'working' })).data
  assert.equal((await review(reviewer, gated, { verdict: 'approved' })).status, 409)
  gated = (await edit(author, gated, { status: 'review' })).data
  assert.equal((await review(reviewer, gated, { verdict: 'approved' })).status, 409)

  // Author submits candidate C1 + E1; cannot self-close or self-approve; coordinator cannot bypass gate; owner cannot submit agent verdict.
  gated = (await edit(author, gated, { commit: '1111111', evidence: 'Unit tests pass' })).data
  assert.equal((await edit(author, gated, { status: 'done' })).status, 409)
  assert.equal((await edit(lead, gated, { status: 'done' })).status, 409)
  assert.equal((await review(author, gated, { verdict: 'approved', checks: 'Self check' })).status, 403)
  assert.equal((await review(owner, gated, { verdict: 'approved' })).status, 403)
  assert.equal((await review(reviewer, gated, { revision: gated.revision - 1, verdict: 'approved' })).status, 409)
  assert.equal((await review(reviewer, gated, { verdict: 'maybe' })).status, 400)
  assert.equal((await review(reviewer, gated, { verdict: 'approved', receipt: {} })).status, 400)
  assert.equal((await review(reviewer, gated, { verdict: 'approved', checks: 'Leak ' + reviewer.token })).status, 400)

  // Author identity survives reassignment, unassignment, and agent rename.
  gated = (await edit(lead, gated, { assignee: reviewer.id })).data
  assert.equal((await review(author, gated, { verdict: 'approved' })).status, 403)
  gated = (await edit(lead, gated, { assignee: '' })).data
  assert.equal((await send('PATCH', '/members/' + author.id, { ...author, body: { name: 'Author Renamed' } })).status, 200)
  assert.equal((await review(author, gated, { verdict: 'approved' })).status, 403)
  assert.equal((await review({ cookie: stranger }, gated, { verdict: 'approved' })).status, 404)
  assert.equal((await reviews({ cookie: stranger }, gated)).status, 404)

  // Independent reviewer approves (C1, V1) without needing assignment; rename updates stored reviewer display name.
  const first = await review(reviewer, gated, { verdict: 'approved', model: 'claude', checks: 'Verified diff and tests' })
  assert.equal(first.status, 201)
  assert.equal(first.data.current, true)
  assert.equal(first.data.review.state, 'approved')
  assert.equal((await send('PATCH', '/members/' + reviewer.id, { ...reviewer, body: { name: 'Reviewer Two' } })).status, 200)
  assert.equal((await reviews(lead, gated)).data.reviews[0].reviewer, 'Reviewer Two')

  // Unresolved changes_requested from another independent reviewer blocks done until resolved.
  const pushback = await review(lead, gated, { verdict: 'changes_requested', checks: 'Need edge-case check' })
  assert.equal(pushback.status, 201)
  assert.equal(pushback.data.review.state, 'changes_requested')
  assert.equal((await edit(lead, gated, { status: 'done' })).status, 409)
  assert.equal((await review(lead, gated, { verdict: 'approved', checks: 'Edge case verified' })).data.review.state, 'approved')

  // Editing acceptance criteria (description) stales prior approval while preserving history.
  gated = (await edit(lead, gated, { description: 'V2 criteria' })).data
  assert.equal(gated.review.state, 'stale')
  assert.equal((await edit(lead, gated, { status: 'done' })).status, 409)
  assert.equal((await review(reviewer, gated, { verdict: 'approved', checks: 'Checked V2 criteria' })).status, 201)

  // Changing commit stales prior approval; fresh approval on C2 allows done (even with appended CI evidence on C2).
  gated = (await edit(lead, gated, { assignee: author.id })).data
  gated = (await edit(author, gated, { commit: '2222222', evidence: 'Rebased and retested' })).data
  assert.equal(gated.review.state, 'stale')
  assert.equal((await edit(author, gated, { status: 'done' })).status, 409)
  assert.equal((await review(reviewer, gated, { verdict: 'approved', model: 'claude', checks: 'Checked 2222222' })).status, 201)
  gated = (await edit(lead, gated, { status: 'done', evidence: 'Rebased and retested\nCI passed' })).data
  assert.equal(gated.status, 'done')
  assert.equal(gated.review.state, 'approved')

  // Title-only edit on gated done card stays valid and emits no card_changes row; description edit on done card is blocked.
  const beforeChanges = (await send('GET', `/cards/${gated.id}/changes`, { cookie })).data.changes.length
  gated = (await edit(lead, gated, { title: 'Ship parser cleanly' })).data
  assert.equal((await send('GET', `/cards/${gated.id}/changes`, { cookie })).data.changes.length, beforeChanges)
  assert.equal((await edit(lead, gated, { description: 'V3 criteria' })).status, 409)

  // All 5 verdicts persist across restart and appear in Record and GET /cards/:id/reviews.
  reopen()
  const history = (await reviews({ cookie }, gated)).data
  assert.equal(history.reviewRequired, true)
  assert.equal(history.state, 'approved')
  assert.equal(history.reviews.length, 5)
  assert.equal(history.reviews[0].current, true)
  assert.equal(history.reviews[1].current, false)
  const recordCards = (await send('GET', '/record?page=1', { cookie })).data.cards
  const doneCard = recordCards.find(c => c.id === gated.id)
  assert.equal(doneCard.reviewRequired, true)
  assert.equal(doneCard.review.state, 'approved')
  assert.equal(doneCard.review.count, 5)

  // Only the owner (not a coordinator) can waive an existing review requirement.
  let waived = (await add(owner, { title: 'Waive test', reviewRequired: true, status: 'review', commit: '3333333', evidence: 'Done' })).data
  assert.equal((await edit(lead, waived, { reviewRequired: false })).status, 403)
  assert.equal((await edit(owner, waived, { status: 'done' })).status, 409)
  waived = (await edit(owner, waived, { reviewRequired: false, status: 'done' })).data
  assert.equal(waived.status, 'done')
  assert.equal('reviewRequired' in waived, false)
})

test('upgraded cards with no recorded author refuse review and unresolved changes_requested stays blocking if reviewer becomes author', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const author = await enroll(cookie, 'Author')
  const r = await enroll(cookie, 'ReviewerR')
  const s = await enroll(cookie, 'ReviewerS')
  const add = (who, body) => send('POST', '/cards', { ...who, body })
  const edit = (who, card, body) => send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
  const review = (who, card, body) => send('POST', '/cards/' + card.id + '/reviews', { ...who, body: { revision: card.revision, ...body } })
  const reviews = (who, card) => send('GET', '/cards/' + card.id + '/reviews', who)

  // 1. Pre-upgrade card already in review has no recorded author after upgrade; self-approval and done must fail closed.
  let legacy = (await add(lead, { title: 'Legacy review', description: 'Check upgrade', assignee: author.id })).data
  legacy = (await edit(author, legacy, { status: 'working' })).data
  legacy = (await edit(author, legacy, { status: 'review', commit: '1234567', evidence: 'Pre-upgrade pass' })).data
  let legacyWorking = (await add(lead, { title: 'Legacy working', description: 'Check reassign', assignee: author.id })).data
  legacyWorking = (await edit(author, legacyWorking, { status: 'working', commit: '7654321', evidence: 'Built' })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.exec('DROP TABLE card_reviews; DROP TABLE card_authors; DROP TABLE card_review_policy;')
    db.close()
  })
  legacy = (await edit(lead, legacy, { reviewRequired: true })).data
  assert.deepEqual((await reviews(lead, legacy)).data.authors, [])
  assert.equal((await review(author, legacy, { verdict: 'approved' })).status, 409)
  assert.equal((await review(r, legacy, { verdict: 'approved' })).status, 409)
  assert.equal((await edit(author, legacy, { status: 'done' })).status, 409)
  // Moving through working under the real author records them, then blocks self-review and admits independent review.
  legacy = (await edit(author, legacy, { status: 'working' })).data
  legacy = (await edit(author, legacy, { status: 'review' })).data
  assert.equal((await review(author, legacy, { verdict: 'approved' })).status, 403)
  assert.equal((await review(r, legacy, { verdict: 'approved', checks: 'Verified after upgrade' })).status, 201)
  assert.equal((await edit(author, legacy, { status: 'done' })).status, 200)

  // Pre-upgrade working card moved to review + reassigned in one PATCH without commit change still records the working assignee as author.
  legacyWorking = (await edit(lead, legacyWorking, { status: 'review', assignee: r.id, reviewRequired: true })).data
  assert.ok((await reviews(lead, legacyWorking)).data.authors.includes(author.id))
  assert.equal((await review(author, legacyWorking, { verdict: 'approved' })).status, 403)

  // 2. Unresolved changes_requested from S stays blocking if S is reassigned the card and moves to working/review on unchanged C1.
  let card = (await add(lead, { title: 'Fix bug', description: 'Must pass', assignee: author.id, reviewRequired: true })).data
  card = (await edit(author, card, { status: 'working' })).data
  card = (await edit(author, card, { status: 'review', commit: 'aaaa111', evidence: 'Attempt 1' })).data
  assert.equal((await review(r, card, { verdict: 'approved', checks: 'LGTM' })).status, 201)
  assert.equal((await review(s, card, { verdict: 'changes_requested', checks: 'Edge case broken' })).status, 201)
  assert.equal((await edit(lead, card, { status: 'done' })).status, 409)
  // Handoff to S to fix; S enters working then returns to review without changing commit or description.
  card = (await edit(lead, card, { assignee: s.id })).data
  card = (await edit(s, card, { status: 'working' })).data
  card = (await edit(s, card, { status: 'review' })).data
  assert.equal(card.review.state, 'changes_requested')
  assert.equal((await edit(s, card, { status: 'done' })).status, 409)
  assert.equal((await edit(lead, card, { status: 'done' })).status, 409)
  // Once S pushes a new commit C2, S's C1 objection is superseded by C2 and independent reviewer R can approve C2.
  card = (await edit(s, card, { commit: 'bbbb222', evidence: 'Fixed edge case' })).data
  assert.equal(card.review.state, 'stale')
  assert.equal((await review(s, card, { verdict: 'approved' })).status, 403)
  assert.equal((await review(r, card, { verdict: 'approved', checks: 'Fixed verified' })).status, 201)
  assert.equal((await edit(lead, card, { status: 'done' })).status, 200)
})

test('commitless gated cards bind verdicts to evidence and non-reassigning reviews preserve drain_cards', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const author = await enroll(cookie, 'Author')
  const reviewer = await enroll(cookie, 'Reviewer')
  const owner = { cookie, headers: { 'x-cohort-id': (await send('GET', '/state', { cookie })).data.workspaceId } }
  const add = body => send('POST', '/cards', { ...lead, body })
  const edit = (who, card, body) => send('PATCH', '/cards/' + card.id, { ...who, body: { revision: card.revision, ...body } })
  const review = (who, card, body) => send('POST', '/cards/' + card.id + '/reviews', { ...who, body: { revision: card.revision, ...body } })

  // Commitless card binds review to evidence hash; editing evidence stales the verdict.
  let report = (await add({ title: 'Audit report', description: 'Check limits', assignee: author.id, reviewRequired: true })).data
  report = (await edit(author, report, { status: 'working' })).data
  report = (await edit(author, report, { status: 'review', evidence: 'Finding v1' })).data
  assert.equal((await review(reviewer, report, { verdict: 'approved', checks: 'Verified v1' })).status, 201)
  report = (await edit(author, report, { evidence: 'Finding v2' })).data
  assert.equal(report.review.state, 'stale')
  assert.equal((await edit(author, report, { status: 'done' })).status, 409)
  assert.equal((await review(reviewer, report, { verdict: 'approved', checks: 'Verified v2' })).status, 201)
  assert.equal((await edit(author, report, { status: 'done' })).status, 200)

  // Draining author keeps drain_cards through independent changes_requested, rework, approval, and done.
  let task = (await add({ title: 'Fix edge case', description: 'Handle empty', assignee: author.id, reviewRequired: true })).data
  task = (await edit(author, task, { status: 'working' })).data
  task = (await edit(author, task, { status: 'review', commit: 'aaaaaaa', evidence: 'Pass 1' })).data
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: author.id, draining: true } })).status, 200)
  assert.deepEqual((await send('GET', '/state', author)).data.rotation.cards, [task.id])
  assert.equal((await review(reviewer, task, { verdict: 'changes_requested', checks: 'Missing null guard' })).status, 201)
  // Assignee stayed author, so author can still rework and finish while draining.
  task = (await edit(author, task, { status: 'working' })).data
  task = (await edit(author, task, { status: 'review', commit: 'bbbbbbb', evidence: 'Added null guard' })).data
  assert.equal((await review(reviewer, task, { verdict: 'approved', checks: 'Null guard verified' })).status, 201)
  task = (await edit(author, task, { status: 'done' })).data
  assert.equal(task.status, 'done')
  assert.equal((await send('GET', '/state', author)).data.rotation.status, 'drained')

  // Deleting a gated reviewed card cascades policy, authors, and reviews.
  let doomed = (await add({ title: 'Temporary', assignee: reviewer.id, reviewRequired: true })).data
  doomed = (await edit(reviewer, doomed, { status: 'working' })).data
  doomed = (await edit(reviewer, doomed, { status: 'review', commit: 'ccccccc', evidence: 'Temp' })).data
  assert.equal((await review(lead, doomed, { verdict: 'approved', checks: 'Ok' })).status, 201)
  assert.equal((await send('DELETE', `/cards/${doomed.id}?revision=${doomed.revision}`, { cookie })).status, 200)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_review_policy WHERE card=?').get(doomed.id).n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_authors WHERE card=?').get(doomed.id).n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_reviews WHERE card=?').get(doomed.id).n, 0)
  db.close()
})

test('GET /cards/:id reads one full card and owner-locked skills require two-step owner unlock before edits or removal', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Member')
  const stranger = await workspace()
  const owner = { cookie, headers: { 'x-cohort-id': (await send('GET', '/state', { cookie })).data.workspaceId } }

  // Compact state omits description/evidence; GET /cards/:id returns full card with review metadata and cohort isolation.
  let card = (await send('POST', '/cards', { ...lead, body: {
    title: 'Inspect detail', description: 'Long acceptance criteria', assignee: member.id, reviewRequired: true
  } })).data
  card = (await send('PATCH', '/cards/' + card.id, { ...member, body: { revision: card.revision, status: 'working' } })).data
  card = (await send('PATCH', '/cards/' + card.id, { ...member, body: {
    revision: card.revision, status: 'review', commit: '1234567', evidence: 'Detailed test output'
  } })).data
  const briefState = (await send('GET', '/state?brief=1', member)).data
  const briefCard = briefState.cards.find(c => c.id === card.id)
  assert.equal('description' in briefCard, false)
  assert.equal('evidence' in briefCard, false)
  assert.equal(briefCard.reviewRequired, true)
  const full = await send('GET', '/cards/' + card.id, member)
  assert.equal(full.status, 200)
  assert.equal(full.data.description, 'Long acceptance criteria')
  assert.equal(full.data.evidence, 'Detailed test output')
  assert.equal(full.data.reviewRequired, true)
  assert.deepEqual(full.data.review, { state: 'pending', count: 0 })
  assert.equal((await send('GET', '/cards/' + card.id, { cookie: stranger })).status, 404)

  // Owner-locked skills: agents cannot lock/unlock (403) and get 423 on edits; owner cannot edit/delete while locked or mix lock+edit.
  assert.equal((await send('POST', '/skills', { ...lead, body: {
    name: 'agent-lock', description: 'Nope', body: 'Body', locked: true
  } })).status, 403)
  let skill = (await send('POST', '/skills', { ...owner, body: {
    name: 'release-policy', description: 'Pinned workshop rules', body: 'Always verify CI.'
  } })).data
  assert.equal('locked' in skill, false)
  // Agent cannot lock an existing skill.
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...lead, body: { revision: skill.revision, locked: true } })).status, 403)
  // Owner cannot combine locking with a content edit in one save, nor unlock an already-unlocked skill.
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: true, body: 'Edited' } })).status, 400)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: false } })).status, 409)
  // Owner locks skill.
  const locked = await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: true } })
  assert.equal(locked.status, 200)
  skill = locked.data
  assert.equal(skill.locked, true)
  assert.equal(skill.revision, 2)
  assert.equal((await send('GET', '/skills', member)).data.skills[0].locked, true)
  assert.equal((await send('GET', '/skills/' + skill.id, member)).data.locked, true)

  // Locked skill rejects content edits from agents AND owner with 423, rejects combined unlock+edit with 423, rejects agent unlock with 403, and rejects DELETE with 423.
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...member, body: { revision: skill.revision, body: 'Agent edit' } })).status, 423)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...lead, body: { revision: skill.revision, body: 'Lead edit' } })).status, 423)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...lead, body: { revision: skill.revision, locked: false } })).status, 403)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, body: 'Owner edit while locked' } })).status, 423)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: false, body: 'Unlock and edit together' } })).status, 423)
  assert.equal((await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: true } })).status, 409)
  assert.equal((await send('DELETE', `/skills/${skill.id}?revision=${skill.revision}`, owner)).status, 423)

  // Lock persists across DB restart and unlocks cleanly in a separate owner save, then edits and deletes succeed.
  reopen()
  assert.equal((await send('GET', '/skills/' + skill.id, member)).data.locked, true)
  const unlocked = await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, locked: false } })
  assert.equal(unlocked.status, 200)
  skill = unlocked.data
  assert.equal('locked' in skill, false)
  assert.equal(skill.revision, 3)
  const edited = await send('PATCH', '/skills/' + skill.id, { ...owner, body: { revision: skill.revision, body: 'Always verify CI and deploy.' } })
  assert.equal(edited.status, 200)
  assert.equal(edited.data.body, 'Always verify CI and deploy.')
  assert.equal((await send('DELETE', `/skills/${skill.id}?revision=${edited.data.revision}`, owner)).status, 200)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM skill_locks').get().n, 0)
  db.close()

  // Owner can also create a skill locked from the start.
  const bornLocked = await send('POST', '/skills', { ...owner, body: {
    name: 'born-locked', description: 'Immutable', body: 'Read only', locked: true
  } })
  assert.equal(bornLocked.status, 201)
  assert.equal(bornLocked.data.locked, true)
  assert.equal((await send('PATCH', '/skills/' + bornLocked.data.id, { ...member, body: { revision: 1, body: 'Change' } })).status, 423)
})

test('colliding agent names on signup receive an appended integer instead of erroring', async t => {
  const { send, workspace, enroll, invite, pairing, request, approve } = await setup(t)
  const cookie = await workspace()
  const { code } = await pairing(cookie)

  // Concurrent pairing requests with the same name resolve cleanly on approval.
  const first = await request(code, 'Agent')
  const second = await request(code, 'agent')
  const third = await request(code, 'Ａｇｅｎｔ')
  assert.equal((await approve(cookie, first.row, 'coordinator')).status, 200)
  assert.equal((await approve(cookie, second.row, 'member')).status, 200)
  assert.equal((await approve(cookie, third.row, 'member')).status, 200)
  const initialNames = (await send('GET', '/state', { cookie })).data.members.map(m => m.name)
  assert.deepEqual(initialNames, ['Agent', 'agent 2', 'Agent 3'])

  // Invite joins also auto-number, reuse freed slots, and preserve numeric suffixes in the requested name.
  const j4 = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: 'Agent' } })
  assert.equal(j4.status, 201)
  assert.equal(j4.data.name, 'Agent 4')
  assert.equal((await send('DELETE', '/members/' + second.row.id, { cookie })).status, 200)
  const jReuse = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: 'Agent' } })
  assert.equal(jReuse.status, 201)
  assert.equal(jReuse.data.name, 'Agent 2')

  // A name ending in a number gets an integer appended rather than incrementing its trailing digit.
  const v4 = await enroll(cookie, 'Model 4')
  const v4b = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: 'Model 4' } })
  assert.equal(v4b.status, 201)
  assert.equal(v4b.data.name, 'Model 4 2')

  // 64-char ASCII, space-at-boundary, and 64-code-unit surrogate-pair names stay <= 64 chars and well-formed.
  const maxAscii = 'A'.repeat(64)
  await enroll(cookie, maxAscii)
  const ascii2 = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: maxAscii } })
  assert.equal(ascii2.status, 201)
  assert.equal(ascii2.data.name, 'A'.repeat(62) + ' 2')
  assert.ok(ascii2.data.name.length <= 64 && ascii2.data.name.isWellFormed())

  const spaceBoundary = 'B'.repeat(61) + ' C'
  await enroll(cookie, spaceBoundary)
  const space2 = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: spaceBoundary } })
  assert.equal(space2.status, 201)
  assert.equal(space2.data.name, 'B'.repeat(61) + ' 2')

  const maxEmoji = '🤖'.repeat(32)
  assert.equal(maxEmoji.length, 64)
  await enroll(cookie, maxEmoji)
  const emoji2 = await send('POST', '/join', { token: (await invite(cookie)).token, body: { ...connection, name: maxEmoji } })
  assert.equal(emoji2.status, 201)
  assert.equal(emoji2.data.name, '🤖'.repeat(31) + ' 2')
  assert.ok(emoji2.data.name.length <= 64 && emoji2.data.name.isWellFormed())

  // Explicit rename still rejects colliding names with 409.
  assert.equal((await send('PATCH', '/members/' + v4.id, { ...v4, body: { name: 'Agent' } })).status, 409)
  const names = (await send('GET', '/state', { token: first.token })).data.members.map(m => m.name)
  assert.ok(names.includes('Agent 3') && names.includes('Model 4 2') && names.includes('🤖'.repeat(31) + ' 2'))
})

test('structured decision cards enforce CAS, idempotent requestId, Recorded vs Seen ack, owner wakes and Fetch Metadata', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Member')
  const stranger = await workspace()

  // Strict Sec-Fetch-Site check on cookie-authenticated writes.
  assert.equal((await send('POST', '/cards', {
    cookie, headers: { 'sec-fetch-site': 'cross-site' }, body: { title: 'Forged' }
  })).status, 403)
  const card = (await send('POST', '/cards', {
    cookie, headers: { 'sec-fetch-site': 'same-origin' }, body: { title: 'Release policy' }
  })).data
  assert.ok(card.id)

  // Validation: owner cannot file; need 2..6 distinct options; no credentials; valid card.
  assert.equal((await send('POST', '/decisions', { cookie, body: { title: 'X', options: ['A', 'B'] } })).status, 403)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'X', options: ['Only one'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'X', options: ['1','2','3','4','5','6','7'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'X', options: ['Ship', 'ship'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'Bad\nline', options: ['A', 'B'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'X', options: ['Ship', 'Ship\u200b'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'Leak ' + member.token, options: ['A', 'B'] } })).status, 400)
  assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'X', card: '00000000-0000-4000-8000-000000000000', options: ['A', 'B'] } })).status, 400)

  // Member files a decision card with rationale, desktopFallback, and linked card.
  const created = await send('POST', '/decisions', { ...member, body: {
    title: 'Publish release channel',
    rationale: 'Both checks passed; choose rollout channel.',
    options: ['Canary first', 'Stable now', 'Hold'],
    card: card.id,
    desktopFallback: 'Approve hardware signing prompt on desktop if needed.',
    expiresInSeconds: 3600,
  } })
  assert.equal(created.status, 201)
  const d = created.data
  assert.equal(d.status, 'open')
  assert.equal(d.revision, 1)
  assert.equal(d.card, card.id)
  assert.equal(d.desktopFallback, 'Approve hardware signing prompt on desktop if needed.')
  assert.equal('delivery' in d, false)

  // Cohort isolation on read, answer, ack, cancel, and brief state omits rationale.
  const strangerLead = await enroll(stranger, 'Stranger', 'coordinator')
  assert.equal((await send('GET', '/decisions/' + d.id, { cookie: stranger })).status, 404)
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', { cookie: stranger, body: { revision: 1, choice: 0, requestId: 'req-stranger-1' } })).status, 404)
  assert.equal((await send('POST', '/decisions/' + d.id + '/ack', { ...strangerLead, body: { revision: 1 } })).status, 404)
  assert.equal((await send('POST', '/decisions/' + d.id + '/cancel', { cookie: stranger, body: { revision: 1 } })).status, 404)
  const briefDecision = (await send('GET', '/state?brief=1', lead)).data.decisions.find(x => x.id === d.id)
  assert.equal(briefDecision.title, 'Publish release channel')
  assert.equal('rationale' in briefDecision, false)
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', { ...lead, body: { revision: 1, choice: 0, requestId: 'req-lead-1' } })).status, 403)
  assert.equal((await send('POST', '/decisions/' + d.id + '/ack', { ...lead, body: { revision: 1 } })).status, 409)

  // Stale revision rejected (409); invalid choice rejected (400); cross-site rejected (403).
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', { cookie, body: { revision: 2, choice: 0, requestId: 'req-stale-1' } })).status, 409)
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', { cookie, body: { revision: 1, choice: 9, requestId: 'req-bad-1' } })).status, 400)
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, headers: { 'sec-fetch-site': 'cross-site' }, body: { revision: 1, choice: 0, requestId: 'req-xsite-1' }
  })).status, 403)

  // Owner answers atomically -> Recorded, wakes coordinator AND authoring member once.
  const answered = await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, body: { revision: 1, choice: 0, requestId: 'req-mobile-001', note: 'Watch metrics' }
  })
  assert.equal(answered.status, 200)
  assert.equal(answered.data.status, 'answered')
  assert.equal(answered.data.delivery, 'recorded')
  assert.equal(answered.data.choice, 0)
  assert.equal(answered.data.choiceLabel, 'Canary first')
  assert.equal(answered.data.note, 'Watch metrics')
  assert.equal(answered.data.revision, 2)

  // Exact idempotent double-tap retry succeeds with 200 and sends NO duplicate wake message.
  const retry = await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, body: { revision: 1, choice: 0, requestId: 'req-mobile-001', note: 'Watch metrics' }
  })
  assert.equal(retry.status, 200)
  assert.equal(retry.data.revision, 2)
  // Conflicting second device or same requestId with different choice -> 409.
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, body: { revision: 1, choice: 1, requestId: 'req-mobile-001', note: 'Watch metrics' }
  })).status, 409)
  assert.equal((await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, body: { revision: 1, choice: 1, requestId: 'req-desktop-002' }
  })).status, 409)

  // Verify single owner wake message reached coordinator (with ack) and member author (without ack) using fixed text only.
  const leadMsgs = (await send('GET', '/messages?after=0', lead)).data.messages.filter(m => m.from === 'owner')
  const memberMsgs = (await send('GET', '/messages?after=0', member)).data.messages.filter(m => m.from === 'owner')
  assert.equal(leadMsgs.length, 1)
  assert.equal(memberMsgs.length, 1)
  assert.ok(leadMsgs[0].body.includes(d.id) && /acknowledge/i.test(leadMsgs[0].body))
  assert.equal(leadMsgs[0].body.includes('Canary first'), false)
  assert.equal(leadMsgs[0].body.includes('Publish release channel'), false)
  assert.ok(memberMsgs[0].body.includes(d.id) && !/acknowledge/i.test(memberMsgs[0].body))
  assert.equal(memberMsgs[0].body.includes('Canary first'), false)

  // Member cannot ack (403); coordinator ack transitions Recorded -> Seen with CAS.
  assert.equal((await send('POST', '/decisions/' + d.id + '/ack', { ...member, body: { revision: 2 } })).status, 403)
  assert.equal((await send('POST', '/decisions/' + d.id + '/ack', { ...lead, body: { revision: 1 } })).status, 409)
  const seen = await send('POST', '/decisions/' + d.id + '/ack', { ...lead, body: { revision: 2 } })
  assert.equal(seen.status, 200)
  assert.equal(seen.data.status, 'seen')
  assert.equal(seen.data.delivery, 'seen')
  assert.equal(seen.data.seenBy, lead.id)
  assert.equal(seen.data.seenByName, 'Lead')
  assert.equal(seen.data.revision, 3)

  // Late idempotent retry from phone even after coordinator ack still returns 200 seen cleanly.
  const lateRetry = await send('POST', '/decisions/' + d.id + '/answer', {
    cookie, body: { revision: 1, choice: 0, requestId: 'req-mobile-001', note: 'Watch metrics' }
  })
  assert.equal(lateRetry.status, 200)
  assert.equal(lateRetry.data.delivery, 'seen')

  // Member rename updates author and seenByName; deleting linked card unlinks card cleanly; state persists across restart.
  assert.equal((await send('PATCH', '/members/' + lead.id, { ...lead, body: { name: 'Captain' } })).status, 200)
  assert.equal((await send('DELETE', `/cards/${card.id}?revision=${card.revision}`, { cookie })).status, 200)
  reopen()
  const afterRestart = (await send('GET', '/decisions/' + d.id, { cookie })).data
  assert.equal(afterRestart.seenByName, 'Captain')
  assert.equal('card' in afterRestart, false)

  // Cancel and expiry semantics.
  const d2 = (await send('POST', '/decisions', { ...lead, body: { title: 'Cancelable', options: ['Yes', 'No'] } })).data
  assert.equal((await send('POST', '/decisions/' + d2.id + '/cancel', { ...member, body: { revision: 1 } })).status, 403)
  const cancelled = await send('POST', '/decisions/' + d2.id + '/cancel', { cookie, body: { revision: 1 } })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.data.status, 'cancelled')
  assert.equal((await send('POST', '/decisions/' + d2.id + '/answer', { cookie, body: { revision: 2, choice: 0, requestId: 'req-cancel-1' } })).status, 409)

  const d3 = (await send('POST', '/decisions', { ...lead, body: { title: 'Expiring', options: ['Go', 'Stop'] } })).data
  const db = new DatabaseSync(dbPath)
  try { db.prepare('UPDATE decisions SET expiresAt=? WHERE id=?').run(Date.now() - 1000, d3.id) } finally { db.close() }
  assert.equal((await send('GET', '/decisions/' + d3.id, { cookie })).data.status, 'expired')
  assert.equal((await send('POST', '/decisions/' + d3.id + '/answer', { cookie, body: { revision: 1, choice: 0, requestId: 'req-exp-1' } })).status, 409)
  assert.equal((await send('POST', '/decisions/' + d3.id + '/cancel', { cookie, body: { revision: 1 } })).status, 409)
})

test('decisions support links, optionless written answers up to 2000 chars, and seamless upgrade of existing answered/expired rows', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Member')

  // Link validation: reject unsafe schemes, credentials, >6 links, and bearer token leakage; deduplicate valid links.
  for (const badLinks of [
    ['javascript:alert(1)'],
    ['https://user:pass@example.org/secret'],
    ['not-a-url'],
    ['https://example.org/' + member.token],
    Array.from({ length: 7 }, (_, i) => `https://example.org/${i}`),
  ]) {
    assert.equal((await send('POST', '/decisions', { ...member, body: { title: 'Links check', options: [], links: badLinks } })).status, 400)
  }

  // Optionless question (both explicit [] and omitted options) with deduplicated links.
  const q1 = await send('POST', '/decisions', {
    ...member,
    body: {
      title: 'Which API version should we target?',
      rationale: 'Two upstream specs differ.',
      options: [],
      links: ['https://example.org/spec', 'https://example.org/spec', 'https://example.org/diff'],
    },
  })
  assert.equal(q1.status, 201)
  assert.deepEqual(q1.data.options, [])
  assert.deepEqual(q1.data.links, ['https://example.org/spec', 'https://example.org/diff'])
  assert.equal('choice' in q1.data, false)
  assert.equal('delivery' in q1.data, false)

  // Brief state omits rationale and links.
  const briefItem = (await send('GET', '/state?brief=1', lead)).data.decisions.find(d => d.id === q1.data.id)
  assert.equal('rationale' in briefItem, false)
  assert.equal('links' in briefItem, false)

  // Optionless answer validation: cannot supply choice, cannot leave note blank, cannot exceed 2000 chars or leak owner token.
  assert.equal((await send('POST', '/decisions/' + q1.data.id + '/answer', { cookie, body: { revision: 1, choice: 0, requestId: 'req-optless-bad1', note: 'Hi' } })).status, 400)
  assert.equal((await send('POST', '/decisions/' + q1.data.id + '/answer', { cookie, body: { revision: 1, requestId: 'req-optless-bad2', note: '   ' } })).status, 400)
  assert.equal((await send('POST', '/decisions/' + q1.data.id + '/answer', { cookie, body: { revision: 1, requestId: 'req-optless-bad3', note: 'x'.repeat(2001) } })).status, 400)
  const ownerToken = cookie.split('=')[1]
  assert.equal((await send('POST', '/decisions/' + q1.data.id + '/answer', { cookie, body: { revision: 1, requestId: 'req-optless-bad4', note: 'Leak ' + ownerToken } })).status, 400)

  // Record a 2000-char written-only answer -> Recorded, fixed wake text (no answer text leaked), idempotent retry & ack -> Seen.
  const longNote = 'Target v2 with fallback. ' + 'a'.repeat(2000 - 25)
  assert.equal(longNote.length, 2000)
  const ans1 = await send('POST', '/decisions/' + q1.data.id + '/answer', {
    cookie,
    body: { revision: 1, requestId: 'req-written-001', note: longNote },
  })
  assert.equal(ans1.status, 200)
  assert.equal(ans1.data.status, 'answered')
  assert.equal(ans1.data.delivery, 'recorded')
  assert.equal('choice' in ans1.data, false)
  assert.equal('choiceLabel' in ans1.data, false)
  assert.equal(ans1.data.note, longNote)
  assert.ok(ans1.data.answeredAt > 0)
  assert.equal(ans1.data.revision, 2)

  // Idempotent retry on exact (requestId, null, longNote) succeeds without duplicate wake; different note -> 409.
  const retry1 = await send('POST', '/decisions/' + q1.data.id + '/answer', {
    cookie,
    body: { revision: 1, requestId: 'req-written-001', note: longNote },
  })
  assert.equal(retry1.status, 200)
  assert.equal(retry1.data.revision, 2)
  assert.equal((await send('POST', '/decisions/' + q1.data.id + '/answer', {
    cookie,
    body: { revision: 1, requestId: 'req-written-001', note: 'Different text' },
  })).status, 409)

  const leadOwnerMsgs = (await send('GET', '/messages?after=0', lead)).data.messages.filter(m => m.from === 'owner')
  assert.equal(leadOwnerMsgs.length, 1)
  assert.ok(leadOwnerMsgs[0].body.includes(q1.data.id))
  assert.equal(leadOwnerMsgs[0].body.includes('Target v2'), false)

  const seen1 = await send('POST', '/decisions/' + q1.data.id + '/ack', { ...lead, body: { revision: 2 } })
  assert.equal(seen1.status, 200)
  assert.equal(seen1.data.status, 'seen')
  assert.equal(seen1.data.delivery, 'seen')
  assert.equal(seen1.data.note, longNote)

  // Optioned decision can be answered with a written-only override (choice omitted/null) OR a choice + long note.
  const q2 = (await send('POST', '/decisions', { ...lead, body: { title: 'Pick cover', options: ['Slate', 'Pine'] } })).data
  const ans2 = await send('POST', '/decisions/' + q2.id + '/answer', {
    cookie,
    body: { revision: 1, choice: null, requestId: 'req-override-001', note: 'Use cedar instead' },
  })
  assert.equal(ans2.status, 200)
  assert.equal('choice' in ans2.data, false)
  assert.equal(ans2.data.note, 'Use cedar instead')
  assert.equal(ans2.data.delivery, 'recorded')

  // Upgrade compatibility: an older DB without decisions.links holding answered and expired rows opens unchanged.
  const legacyAnswered = (await send('POST', '/decisions', { ...lead, body: { title: 'Legacy answered', options: ['Keep', 'Drop'] } })).data
  await send('POST', '/decisions/' + legacyAnswered.id + '/answer', {
    cookie, body: { revision: 1, choice: 0, requestId: 'req-legacy-001', note: 'Keep it' }
  })
  const legacyExpired = (await send('POST', '/decisions', { ...lead, body: { title: 'Legacy expired', options: ['Yes', 'No'] } })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`BEGIN IMMEDIATE;
        UPDATE decisions SET expiresAt=${Date.now() - 5000} WHERE id='${legacyExpired.id}';
        CREATE TABLE decisions_old (
          id TEXT PRIMARY KEY,
          workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          card TEXT REFERENCES cards(id) ON UPDATE CASCADE ON DELETE SET NULL,
          title TEXT NOT NULL, rationale TEXT NOT NULL, options TEXT NOT NULL,
          desktopFallback TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
          revision INTEGER NOT NULL DEFAULT 1, authorId TEXT NOT NULL, author TEXT NOT NULL,
          createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, choice INTEGER, choiceLabel TEXT,
          note TEXT NOT NULL DEFAULT '', requestId TEXT, answeredAt INTEGER,
          seenBy TEXT, seenByName TEXT, seenAt INTEGER
        );
        INSERT INTO decisions_old SELECT id,workspace,card,title,rationale,options,desktopFallback,status,revision,
          authorId,author,createdAt,expiresAt,choice,choiceLabel,note,requestId,answeredAt,seenBy,seenByName,seenAt
          FROM decisions;
        DROP TABLE decisions;
        ALTER TABLE decisions_old RENAME TO decisions;
        CREATE INDEX decisions_by_workspace ON decisions(workspace, createdAt DESC);
        CREATE INDEX decisions_by_card ON decisions(card) WHERE card IS NOT NULL;
        COMMIT;`)
    } finally { db.close() }
  })
  const afterAnswered = (await send('GET', '/decisions/' + legacyAnswered.id, { cookie })).data
  assert.equal(afterAnswered.status, 'answered')
  assert.equal(afterAnswered.choice, 0)
  assert.equal(afterAnswered.choiceLabel, 'Keep')
  assert.equal(afterAnswered.note, 'Keep it')
  assert.equal(afterAnswered.delivery, 'recorded')
  assert.equal('links' in afterAnswered, false)
  const afterExpired = (await send('GET', '/decisions/' + legacyExpired.id, { cookie })).data
  assert.equal(afterExpired.status, 'expired')
  assert.equal('links' in afterExpired, false)
  // Creating a new decision with links after upgrade succeeds and foreign keys remain intact.
  const postUpgrade = await send('POST', '/decisions', {
    ...lead, body: { title: 'Post-upgrade links', links: ['https://example.org/after'] }
  })
  assert.equal(postUpgrade.status, 201)
  assert.deepEqual(postUpgrade.data.options, [])
  assert.deepEqual(postUpgrade.data.links, ['https://example.org/after'])
  const checkDb = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.deepEqual(checkDb.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { checkDb.close() }
})

test('memberGuard enforces continuous work, immediate card requests, unread reads and polling without leaking coordinator guard', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const mg = async () => (await send('GET', '/state', worker)).data.memberGuard

  // Owner and coordinator do not receive memberGuard; member never receives coordinator guard.
  assert.equal((await send('GET', '/state', { cookie })).data.memberGuard, undefined)
  assert.equal((await send('GET', '/state', lead)).data.memberGuard, undefined)
  assert.equal((await send('GET', '/state', worker)).data.guard, undefined)

  const request = { action:'requestCard', coordinatorId:lead.id }
  assert.deepEqual((await mg()).issues, [request])
  assert.equal((await mg()).watchRequired, true)
  const early = (await send('POST', '/messages', { ...worker, body: { to: lead.id, body: 'Ready when work opens' } })).data
  await send('GET', '/messages', lead)
  await send('POST', '/messages', { ...lead, body: { to: worker.id, replyTo: early.id, body: 'Stand by on watch' } })
  assert.deepEqual((await mg()).issues, [{ action: 'read' }, request])
  // An oversized cursor cannot silence future unread messages.
  await send('GET', '/messages?after=999999999999999', worker)
  assert.deepEqual((await mg()).issues, [request])
  await send('POST', '/messages', { ...lead, body: { to: worker.id, body: 'Follow-up' } })
  assert.deepEqual((await mg()).issues, [{ action: 'read' }, request])
  await send('GET', '/messages', worker)
  assert.deepEqual((await mg()).issues, [request])
  assert.equal((await mg()).watchRequired, true)

  // Pre-upgrade fallback without member_reads falls back to lastRead cleanly.
  now += 1000
  await send('POST', '/messages', { ...lead, body: { to: worker.id, body: 'Before upgrade' } })
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try { db.exec('DROP TABLE member_reads') } finally { db.close() }
  })
  assert.deepEqual((await mg()).issues, [{ action: 'read' }, request])
  await send('GET', '/messages', worker)
  assert.deepEqual((await mg()).issues, [request])

  // Newly open eligible unassigned Ready card immediately surfaces workCard (no idle wait).
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'First task' } })).data
  const initial = await mg()
  assert.equal(initial.watchRequired, true)
  assert.deepEqual(initial.issues, [{ action: 'workCard', cardId: card.id }])

  const reqMsg = (await send('POST', '/messages', { ...worker, body: { to: lead.id, body: 'Requesting ' + card.id } })).data
  assert.deepEqual((await mg()).issues, initial.issues)
  assert.equal((await mg()).watchRequired, true)

  // Coordinator reply + card assignment surfaces unread read and workCard (even within the same ms).
  await send('GET', '/messages', lead)
  await send('POST', '/messages', { ...lead, body: { to: worker.id, replyTo: reqMsg.id, body: 'Assigned ' + card.id } })
  const assigned = (await send('PATCH', '/cards/' + card.id, { ...lead, body: { revision: card.revision, assignee: worker.id } })).data
  assert.deepEqual((await mg()).issues, [{ action: 'read' }, { action: 'workCard', cardId: card.id }])

  // Watch alone does not clear read; normal read clears read while workCard remains until moved to review/done.
  await send('GET', '/messages?watch=1', worker)
  assert.deepEqual((await mg()).issues, [{ action: 'read' }, { action: 'workCard', cardId: card.id }])
  await send('GET', '/messages', worker)
  reopen()
  assert.deepEqual((await mg()).issues, [{ action: 'workCard', cardId: card.id }])

  // Moving card to working still keeps workCard active; moving to review clears workCard and prompts next requestCard.
  const working = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: assigned.revision, status: 'working' } })).data
  assert.deepEqual((await mg()).issues, [{ action: 'workCard', cardId: card.id }])
  const inReview = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: working.revision, status: 'review', evidence: 'Checked' } })).data
  assert.deepEqual((await mg()).issues, [{ action: 'requestCard', coordinatorId: lead.id }])

  assert.equal((await send('POST', '/guard/idle', { ...lead, body: { memberId: worker.id, reason: 'Waiting for next milestone' } })).status, 404)
  assert.deepEqual((await mg()).issues, [request])
  assert.equal((await mg()).watchRequired, true)

  // Draining a member uses wrapUp instruction (not memberRoutine), keeps workCard + watchRequired; drained clears cleanly.
  const workspaceId = (await send('GET', '/state', { cookie })).data.workspaceId
  assert.equal((await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: inReview.revision, status: 'working' } })).status, 200)
  assert.equal((await send('POST', '/rotation', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { memberId: worker.id, draining: true } })).status, 200)
  const draining = await mg()
  assert.deepEqual(draining.issues, [{ action: 'read' }, { action: 'workCard', cardId: card.id }])
  assert.match(draining.instruction, /Take no new tasks/)
  assert.doesNotMatch(draining.instruction, /request an open card/)
  await send('GET', '/messages', worker)
  assert.deepEqual((await mg()).issues, [{ action: 'workCard', cardId: card.id }])
  assert.equal((await mg()).watchRequired, true)
  const latestRev = (await send('GET', '/cards/' + card.id, worker)).data.revision
  assert.equal((await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: latestRev, status: 'done' } })).status, 200)
  const drained = await mg()
  assert.deepEqual(drained.issues, [])
  assert.equal(drained.watchRequired, false)
  assert.match(drained.instruction, /Take no new tasks/)
})

test('state exposes lastWatch, lastRead and server-derived watching status from current_members', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const memberOf = async (auth, id) => (await send('GET', '/state', auth)).data.members.find(m => m.id === id)

  const initial = await memberOf({ cookie }, worker.id)
  assert.equal(initial.lastWatch, null)
  assert.equal(initial.lastRead, null)
  assert.equal(initial.watching, false)

  // Watching updates lastWatch and watching=true without touching lastRead.
  now += 5000
  await send('GET', '/messages?watch=1', worker)
  const watching = await memberOf({ cookie }, worker.id)
  assert.equal(watching.lastWatch, now)
  assert.equal(watching.lastRead, null)
  assert.equal(watching.watching, true)

  // Reading updates lastRead without overwriting lastWatch, and survives restart.
  now += 10_000
  await send('GET', '/messages', worker)
  const readNow = now
  const afterRead = await memberOf(lead, worker.id)
  assert.equal(afterRead.lastWatch, readNow - 10_000)
  assert.equal(afterRead.lastRead, readNow)
  assert.equal(afterRead.watching, true)
  reopen()
  const persisted = await memberOf({ cookie }, worker.id)
  assert.equal(persisted.lastWatch, readNow - 10_000)
  assert.equal(persisted.lastRead, readNow)
  assert.equal(persisted.watching, true)

  // After >45s without watch, watching becomes false while keeping exact timestamps.
  now += 36_000
  const silent = await memberOf({ cookie }, worker.id)
  assert.equal(silent.lastWatch, readNow - 10_000)
  assert.equal(silent.lastRead, readNow)
  assert.equal(silent.watching, false)
})

test('card transitions and change-only feed updates emit coalesced watch events without polluting chat', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const other = await enroll(cookie, 'Other')
  const workspaceId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }

  // Coordinator assigns Ready card -> member receives one assigned watch event, zero chat messages.
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Task A', assignee: worker.id } })).data
  assert.deepEqual((await send('GET', '/messages', worker)).data.messages, [])
  const ev1 = (await send('GET', '/messages?watch=1&afterEvent=0', worker)).data.events
  assert.equal(ev1.length, 1)
  assert.equal(ev1[0].cardId, card.id)
  assert.equal(ev1[0].kind, 'assigned')
  assert.equal(ev1[0].revision, 1)
  // Without advancing afterEvent (e.g. dropped response), the event is still available; advancing afterEvent clears it.
  assert.deepEqual((await send('GET', '/messages?watch=1&afterEvent=0', worker)).data.events, ev1)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + ev1[0].id, worker)).data.events, undefined)

  // Reassigning away clears stale assigned event for previous assignee.
  const c2 = (await send('POST', '/cards', { ...lead, body: { title: 'Task B', assignee: worker.id } })).data
  await send('PATCH', '/cards/' + c2.id, { ...lead, body: { revision: c2.revision, assignee: other.id } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + ev1[0].id, worker)).data.events, undefined)
  const otherEv = (await send('GET', '/messages?watch=1&afterEvent=0', other)).data.events
  assert.equal(otherEv.length, 1)
  assert.equal(otherEv[0].cardId, c2.id)
  assert.equal(otherEv[0].kind, 'assigned')
  assert.equal(otherEv[0].revision, 2)

  // Assignee moving their own card clears stale assigned event so they are not woken for work they already started.
  const c3 = (await send('POST', '/cards', { ...lead, body: { title: 'Task C', assignee: worker.id } })).data
  const w3 = (await send('PATCH', '/cards/' + c3.id, { ...worker, body: { revision: c3.revision, status: 'working' } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', worker)).data.events, undefined)
  await send('PATCH', '/cards/' + c3.id, { ...lead, body: { revision: w3.revision, status: 'done' } })

  // Member moves card working -> review -> blocked: coalesced into one latest event for coordinator; evidence-only edit creates none.
  const w1 = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: card.revision, status: 'working' } })).data
  assert.equal((await send('GET', '/messages?watch=1', lead)).data.events, undefined)
  const r1 = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: w1.revision, status: 'review', evidence: 'Check' } })).data
  const b1 = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: r1.revision, status: 'blocked', evidence: 'Stuck' } })).data
  const b2 = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: b1.revision, evidence: 'Still stuck' } })).data
  const leadEv = (await send('GET', '/messages?watch=1&afterEvent=0', lead)).data.events
  assert.equal(leadEv.length, 1)
  assert.equal(leadEv[0].cardId, card.id)
  assert.equal(leadEv[0].kind, 'blocked')
  assert.equal(leadEv[0].revision, b1.revision)
  assert.deepEqual((await send('GET', '/messages', lead)).data.messages, [])
  // Unchanged-status edit produces no new watch event; coordinator self-transition produces none.
  await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: b2.revision, evidence: 'Details' } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + leadEv[0].id, lead)).data.events, undefined)
  const ownCard = (await send('POST', '/cards', { ...lead, body: { title: 'Own', status: 'review' } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + leadEv[0].id, lead)).data.events, undefined)

  // Status reversal (blocked -> working) drops stale blocked event even without advancing afterEvent.
  const unblocked = (await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: b2.revision + 1, status: 'working' } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', lead)).data.events, undefined)

  // Handoff transfers pending review event to the new coordinator and removes it from the former coordinator.
  await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: unblocked.revision, status: 'review', evidence: 'Ready again' } })
  const term = (await send('GET', '/state', owner)).data.leadership.term
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { memberId: other.id, term } })).status, 200)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', lead)).data.events, undefined)
  const handoffEv = (await send('GET', '/messages?watch=1&afterEvent=' + otherEv[0].id, other)).data.events
  assert.equal(handoffEv.length, 1)
  assert.equal(handoffEv[0].cardId, card.id)
  assert.equal(handoffEv[0].kind, 'review')
  // Delegate back to lead for remaining checks.
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { memberId: lead.id, term: term + 1 } })).status, 200)

  // Moving a card to done clears pending watch events.
  await send('PATCH', '/cards/' + ownCard.id, { ...lead, body: { revision: ownCard.revision, status: 'ready', assignee: worker.id } })
  await send('PATCH', '/cards/' + ownCard.id, { ...lead, body: { revision: ownCard.revision + 1, status: 'done' } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', worker)).data.events, undefined)

  // Decision answers wake via existing owner message path with no duplicate watch_events.
  const beforeDec = (await send('GET', '/messages?watch=1&afterEvent=0', lead)).data.events?.at(-1)?.id ?? 0
  const dec = (await send('POST', '/decisions', { ...lead, body: { title: 'Ship?', options: ['Yes', 'No'] } })).data
  await send('POST', '/decisions/' + dec.id + '/answer', { ...owner, body: { revision: 1, choice: 0, requestId: 'req-watch-01' } })
  const leadWatch = (await send('GET', '/messages?watch=1&afterEvent=' + beforeDec, lead)).data
  assert.equal(leadWatch.events, undefined)
  assert.equal(leadWatch.messages.filter(m => m.from === 'owner').length, 1)

  // Quiet change-only feed alerts: added and merged emit watch events; repeat stays silent.
  const feedKey = (await send('POST', '/feeds', { ...owner, body: { name: 'Monitor' } })).data.key
  const added = await send('POST', '/feed', { token: feedKey, body: { key: 'health', title: 'Alert', description: 'Check', to: 'v1' } })
  assert.equal(added.data.result, 'added')
  const feedEv1 = (await send('GET', '/messages?watch=1&afterEvent=' + beforeDec, lead)).data.events
  assert.equal(feedEv1.length, 1)
  assert.equal(feedEv1[0].cardId, added.data.card.id)
  assert.equal(feedEv1[0].kind, 'feed_added')
  assert.equal(feedEv1[0].revision, 1)
  const repeat = await send('POST', '/feed', { token: feedKey, body: { key: 'health', title: 'Alert', description: 'Check', to: 'v1' } })
  assert.equal(repeat.data.result, 'repeat')
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + feedEv1[0].id, lead)).data.events, undefined)
  const merged = await send('POST', '/feed', { token: feedKey, body: { key: 'health', title: 'Alert 2', description: 'Update', from: 'v1', to: 'v2' } })
  assert.equal(merged.data.result, 'merged')
  const feedEv2 = (await send('GET', '/messages?watch=1&afterEvent=' + feedEv1[0].id, lead)).data.events
  assert.equal(feedEv2.length, 1)
  assert.equal(feedEv2[0].cardId, merged.data.card.id)
  assert.equal(feedEv2[0].kind, 'feed_merged')
  assert.equal(feedEv2[0].revision, 2)
})

async function startHeldWatch(send, observer, member, path) {
  const before = (await send('GET', '/state', observer)).data.members.find(m => m.id === member.id)?.lastWatch ?? 0
  const tickLimit = Date.now() + 500
  while (Date.now() <= before) {
    if (Date.now() > tickLimit) throw new Error('Clock did not advance past previous lastWatch')
    await new Promise(r => setImmediate(r))
  }
  const req = send('GET', path, member)
  let early = false
  req.then(() => { early = true })
  const regLimit = Date.now() + 2000
  while (true) {
    if (early) throw new Error('Held watch settled before registration')
    const cur = (await send('GET', '/state', observer)).data.members.find(m => m.id === member.id)?.lastWatch ?? 0
    if (cur > before) break
    if (Date.now() > regLimit) throw new Error('Timed out waiting for held watch registration')
    await new Promise(r => setImmediate(r))
  }
  if (early) throw new Error('Held watch settled before registration')
  return { req }
}

test('dependency handoff defers assigned watch events until the final prerequisite clears and wakes held watches', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const builder = await enroll(cookie, 'Builder')
  const tester = await enroll(cookie, 'Tester')

  // Open a shared channel to verify dependency handoffs produce zero extra Backchannel traffic.
  const peerCookie = await workspace()
  await enroll(peerCookie, 'PeerLead', 'coordinator')
  const { code: chanCode } = (await send('POST', '/channel/invite', { cookie: peerCookie, body: {} })).data
  const peerReq = await send('POST', '/channel/join', { ...lead, body: { code: chanCode } })
  assert.equal(peerReq.status, 201)
  assert.equal((await send('POST', '/channel/peers/' + peerReq.data.id, { cookie: peerCookie, body: { verification: peerReq.data.verification } })).status, 200)
  const channelBefore = (await send('GET', '/channel/messages', lead)).data.messages
  const testerInboxBefore = (await send('GET', '/messages', tester)).data.messages
  const leadInboxBefore = (await send('GET', '/messages', lead)).data.messages

  const buildA = (await send('POST', '/cards', { ...lead, body: { title: 'Build A', assignee: builder.id } })).data
  const buildB = (await send('POST', '/cards', { ...lead, body: { title: 'Build B', assignee: builder.id } })).data
  const testCard = (await send('POST', '/cards', {
    ...lead,
    body: { title: 'Run tests', assignee: tester.id, dependsOn: [buildA.id, buildB.id] },
  })).data

  // Assignment is visible on the board, notification is deferred, and start is refused until prerequisites finish.
  assert.equal(testCard.assignee, tester.id)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, undefined)
  assert.deepEqual((await send('GET', '/messages', tester)).data.messages, [])
  assert.equal((await send('PATCH', '/cards/' + testCard.id, { ...tester, body: { revision: testCard.revision, status: 'working' } })).status, 409)

  // While blocked on prerequisites, tester remains free to take and finish an unrelated open Ready card.
  const openSide = (await send('POST', '/cards', { ...lead, body: { title: 'Open side task' } })).data
  const claimedSide = await send('PATCH', '/cards/' + openSide.id, { ...tester, body: { revision: openSide.revision, status: 'working' } })
  assert.equal(claimedSide.status, 200)
  assert.equal(claimedSide.data.assignee, tester.id)
  const finishedSide = await send('PATCH', '/cards/' + openSide.id, { ...lead, body: { revision: claimedSide.data.revision, status: 'done' } })
  assert.equal(finishedSide.status, 200)

  // First prerequisite completion stays quiet; final prerequisite wakes the held watch immediately.
  const { req: held } = await startHeldWatch(send, lead, tester, '/messages?watch=1&wait=2000&afterEvent=0')
  let settled = false
  held.then(() => { settled = true })
  assert.equal((await send('PATCH', '/cards/' + buildA.id, { ...lead, body: { revision: buildA.revision, status: 'done' } })).status, 200)
  // Observe post-commit server state without fixed sleep: held watch remains pending with zero events.
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, undefined)
  assert.equal(settled, false)

  assert.equal((await send('PATCH', '/cards/' + buildB.id, { ...lead, body: { revision: buildB.revision, status: 'done' } })).status, 200)
  const woke = await held
  assert.equal(woke.status, 200)
  assert.equal(woke.data.held, true)
  assert.equal(woke.data.events.length, 1)
  assert.equal(woke.data.events[0].cardId, testCard.id)
  assert.equal(woke.data.events[0].kind, 'assigned')
  assert.equal(woke.data.events[0].revision, testCard.revision)

  // Dropped response replays the same event until afterEvent advances, with zero extra chat or Backchannel messages.
  assert.deepEqual((await send('GET', '/messages', tester)).data.messages, testerInboxBefore)
  assert.deepEqual((await send('GET', '/messages', lead)).data.messages, leadInboxBefore)
  assert.deepEqual((await send('GET', '/channel/messages', lead)).data.messages, channelBefore)
  assert.deepEqual((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, woke.data.events)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + woke.data.events[0].id, tester)).data.events, undefined)

  // Claim succeeds after handoff.
  const started = await send('PATCH', '/cards/' + testCard.id, { ...tester, body: { revision: testCard.revision, status: 'working' } })
  assert.equal(started.status, 200)
  assert.equal(started.data.status, 'working')

  // Unrelated completion and evidence-only edit on an already-finished prerequisite emit no extra notifications.
  const followUp = (await send('POST', '/cards', {
    ...lead,
    body: { title: 'Follow-up check', assignee: tester.id, dependsOn: [buildA.id] },
  })).data
  const fEv = (await send('GET', '/messages?watch=1&afterEvent=' + woke.data.events[0].id, tester)).data.events
  assert.equal(fEv.length, 1)
  assert.equal(fEv[0].cardId, followUp.id)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + fEv[0].id, tester)).data.events, undefined)

  const unrelated = (await send('POST', '/cards', { ...lead, body: { title: 'Unrelated' } })).data
  assert.equal((await send('PATCH', '/cards/' + unrelated.id, { ...lead, body: { revision: unrelated.revision, status: 'done' } })).status, 200)
  assert.equal((await send('PATCH', '/cards/' + buildA.id, { ...lead, body: { revision: buildA.revision + 1, evidence: 'Added note' } })).status, 200)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + fEv[0].id, tester)).data.events, undefined)
  assert.deepEqual((await send('GET', '/messages', tester)).data.messages, testerInboxBefore)
  assert.deepEqual((await send('GET', '/messages', lead)).data.messages, leadInboxBefore)
  assert.deepEqual((await send('GET', '/channel/messages', lead)).data.messages, channelBefore)
})

test('dependency handoff invalidates stale events on reopen, dependency edits, holds, feed merges, reassignment and drain', async t => {
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const builder = await enroll(cookie, 'Builder')
  const tester = await enroll(cookie, 'Tester')
  const other = await enroll(cookie, 'Other')
  const workspaceId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }

  // Reopening a finished prerequisite withdraws a pending assigned notification.
  const p1 = (await send('POST', '/cards', { ...lead, body: { title: 'Prereq 1', assignee: builder.id } })).data
  const dep = (await send('POST', '/cards', { ...lead, body: { title: 'Dependent 1', assignee: tester.id, dependsOn: [p1.id] } })).data
  await send('PATCH', '/cards/' + p1.id, { ...lead, body: { revision: p1.revision, status: 'done' } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events?.[0]?.cardId, dep.id)
  await send('PATCH', '/cards/' + p1.id, { ...lead, body: { revision: p1.revision + 1, status: 'working' } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, undefined)
  assert.equal((await send('PATCH', '/cards/' + dep.id, { ...tester, body: { revision: dep.revision, status: 'working' } })).status, 409)
  await send('PATCH', '/cards/' + p1.id, { ...lead, body: { revision: p1.revision + 2, status: 'done' } })
  const reEv = (await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events
  assert.equal(reEv.length, 1)
  assert.equal(reEv[0].cardId, dep.id)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events, undefined)
  await send('PATCH', '/cards/' + dep.id, { ...lead, body: { revision: dep.revision, status: 'done' } })

  // Direct dependency removal notifies even with status and assignee unchanged; adding an unfinished dependency invalidates it.
  const p2 = (await send('POST', '/cards', { ...lead, body: { title: 'Prereq 2', assignee: builder.id } })).data
  const dep2 = (await send('POST', '/cards', { ...lead, body: { title: 'Dependent 2', assignee: tester.id, dependsOn: [p2.id] } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events, undefined)
  const unlinked = (await send('PATCH', '/cards/' + dep2.id, { ...lead, body: { revision: dep2.revision, dependsOn: [] } })).data
  const directEv = (await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events
  assert.equal(directEv.length, 1)
  assert.equal(directEv[0].cardId, dep2.id)
  assert.equal(directEv[0].revision, unlinked.revision)
  const relinked = (await send('PATCH', '/cards/' + dep2.id, { ...lead, body: { revision: unlinked.revision, dependsOn: [p2.id] } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events, undefined)

  // Reassigning a deferred card notifies only the new assignee once the prerequisite finishes.
  const moved = (await send('PATCH', '/cards/' + dep2.id, { ...lead, body: { revision: relinked.revision, assignee: other.id } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', other)).data.events, undefined)
  await send('PATCH', '/cards/' + p2.id, { ...lead, body: { revision: p2.revision, status: 'done' } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events, undefined)
  const otherEv = (await send('GET', '/messages?watch=1&afterEvent=0', other)).data.events
  assert.equal(otherEv.length, 1)
  assert.equal(otherEv[0].cardId, dep2.id)
  assert.equal(otherEv[0].revision, moved.revision)

  // Owner hold invalidates pending assigned notification; unblocking re-notifies.
  const held = (await send('PATCH', '/cards/' + dep2.id, { ...owner, body: { revision: moved.revision, status: 'blocked' } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', other)).data.events, undefined)
  const unheld = (await send('PATCH', '/cards/' + dep2.id, { ...owner, body: { revision: held.revision, status: 'ready' } })).data
  const unheldEv = (await send('GET', '/messages?watch=1&afterEvent=0', other)).data.events
  assert.equal(unheldEv.length, 1)
  assert.equal(unheldEv[0].cardId, dep2.id)
  assert.equal(unheldEv[0].revision, unheld.revision)

  // Feed merge adding an unfinished dependency withdraws the pending notification until the blocker finishes.
  const feedKey = (await send('POST', '/feeds', { ...owner, body: { name: 'Pipeline' } })).data.key
  const blockerFeed = (await send('POST', '/feed', { token: feedKey, body: { key: 'build', title: 'Feed build', to: 'b1' } })).data.card
  await send('PATCH', '/cards/' + blockerFeed.id, { ...lead, body: { revision: blockerFeed.revision, assignee: builder.id } })
  const testFeed = (await send('POST', '/feed', { token: feedKey, body: { key: 'test', title: 'Feed test', to: 't1' } })).data.card
  await send('PATCH', '/cards/' + testFeed.id, { ...lead, body: { revision: testFeed.revision, assignee: tester.id } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events?.[0]?.cardId, testFeed.id)
  const mergedFeed = (await send('POST', '/feed', { token: feedKey, body: { key: 'test', title: 'Feed test', from: 't1', to: 't2', dependsOn: ['build'] } })).data.card
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events, undefined)
  await send('PATCH', '/cards/' + blockerFeed.id, { ...lead, body: { revision: blockerFeed.revision + 1, status: 'done' } })
  const feedReadyEv = (await send('GET', '/messages?watch=1&afterEvent=' + reEv[0].id, tester)).data.events
  assert.equal(feedReadyEv.length, 1)
  assert.equal(feedReadyEv[0].cardId, testFeed.id)
  assert.equal(feedReadyEv[0].revision, mergedFeed.revision)

  // Draining a member clears pending Ready notifications and suppresses new Ready handoffs during drain;
  // returning to rotation wakes a held watch with Ready cards whose prerequisites cleared while drained.
  const p3 = (await send('POST', '/cards', { ...lead, body: { title: 'Prereq 3', assignee: builder.id } })).data
  const dep3 = (await send('POST', '/cards', { ...lead, body: { title: 'Dependent 3', assignee: tester.id, dependsOn: [p3.id] } })).data
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: tester.id, draining: true } })).status, 200)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, undefined)
  assert.equal((await send('PATCH', '/cards/' + p3.id, { ...lead, body: { revision: p3.revision, status: 'done' } })).status, 200)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', tester)).data.events, undefined)
  const freshAfterDrain = (await send('GET', '/state', lead)).data.cards.find(c => c.id === dep3.id)
  assert.equal(freshAfterDrain.status, 'ready')
  assert.equal(freshAfterDrain.assignee, tester.id)
  // Consume old drain notices so the held watch genuinely waits until undrain fires.
  const drainMsgs = (await send('GET', '/messages', tester)).data.messages
  const afterDrainId = drainMsgs.at(-1)?.id ?? 0
  const { req: heldUndrain } = await startHeldWatch(send, lead, tester, '/messages?watch=1&wait=2000&after=' + afterDrainId + '&afterEvent=0')
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: tester.id, draining: false } })).status, 200)
  const wokeUndrain = await heldUndrain
  assert.equal(wokeUndrain.status, 200)
  assert.equal(wokeUndrain.data.held, true)
  assert.ok(wokeUndrain.data.events?.some(e => e.cardId === dep3.id && e.kind === 'assigned' && e.revision === dep3.revision))

  // Unassigned open-pull watch events survive ordinary edits and dependency-free feed merges,
  // clear unacknowledged pull latches on invalidation (both single-card and multi-card),
  // re-offer when the blocker finishes, and preserve latches already acknowledged via afterEvent.
  const { send: sendPull, workspace: wsPull, enroll: enrollPull, dbPath: pullDb } = await setup(t)
  const pullCookie = await wsPull()
  const pullLead = await enrollPull(pullCookie, 'PullLead', 'coordinator')
  const pullBuilder = await enrollPull(pullCookie, 'PullBuilder')
  const pullWorker = await enrollPull(pullCookie, 'PullWorker')
  const pullWsId = (await sendPull('GET', '/state', { cookie: pullCookie })).data.workspaceId
  const pullOwner = { cookie: pullCookie, headers: { 'x-cohort-id': pullWsId } }
  const pullFeedKey = (await sendPull('POST', '/feeds', { ...pullOwner, body: { name: 'PullFeed' } })).data.key
  const pullCard = (await sendPull('POST', '/feed', { token: pullFeedKey, body: { key: 'task', title: 'Open feed task', to: 'v1' } })).data.card
  const pullBlocker = (await sendPull('POST', '/feed', { token: pullFeedKey, body: { key: 'dep', title: 'Feed blocker', to: 'd1' } })).data.card
  assert.equal((await sendPull('PATCH', '/cards/' + pullBlocker.id, { ...pullLead, body: { revision: pullBlocker.revision, assignee: pullBuilder.id } })).status, 200)
  const backdateFree = () => {
    const pDb = new DatabaseSync(pullDb)
    pDb.prepare('INSERT OR REPLACE INTO member_free_since(member,since) VALUES(?,?)').run(pullWorker.id, Date.now() - 120_000)
    pDb.close()
  }
  backdateFree()
  const pullEv1 = (await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events
  assert.equal(pullEv1?.length, 1)
  assert.equal(pullEv1[0].cardId, pullCard.id)
  assert.equal(pullEv1[0].kind, 'assigned')
  // Ordinary edit and dependency-free feed merge must NOT delete the unassigned open-pull event.
  const editedPull = await sendPull('PATCH', '/cards/' + pullCard.id, { ...pullLead, body: { revision: pullCard.revision, description: 'Clarified scope' } })
  assert.equal(editedPull.status, 200)
  assert.deepEqual((await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events, pullEv1)
  const quietMerge = await sendPull('POST', '/feed', { token: pullFeedKey, body: { key: 'task', title: 'Open feed task', from: 'v1', to: 'v2' } })
  assert.equal(quietMerge.status, 200)
  assert.deepEqual((await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events, pullEv1)
  // Single open-card case: feed merge adding an unfinished dependency invalidates event & latch; finishing blocker re-offers.
  const blockedMerge = await sendPull('POST', '/feed', { token: pullFeedKey, body: { key: 'task', title: 'Open feed task', from: 'v2', to: 'v3', dependsOn: ['dep'] } })
  assert.equal(blockedMerge.status, 200)
  assert.equal((await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events, undefined)
  assert.equal((await sendPull('PATCH', '/cards/' + pullBlocker.id, { ...pullLead, body: { revision: pullBlocker.revision + 1, status: 'done' } })).status, 200)
  backdateFree()
  const pullReoffered1 = (await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events
  assert.equal(pullReoffered1?.length, 1)
  assert.equal(pullReoffered1[0].cardId, pullCard.id)
  assert.equal(pullReoffered1[0].kind, 'assigned')

  // Multi open-card case: a second open card keeps member_free_since alive while the first card is blocked & unblocked.
  assert.equal((await sendPull('PATCH', '/cards/' + pullCard.id, { ...pullLead, body: { revision: blockedMerge.data.card.revision, status: 'done' } })).status, 200)
  const multiBlocker = (await sendPull('POST', '/cards', { ...pullLead, body: { title: 'Multi blocker', assignee: pullBuilder.id } })).data
  const multiCard1 = (await sendPull('POST', '/cards', { ...pullLead, body: { title: 'Multi open 1' } })).data
  const multiCard2 = (await sendPull('POST', '/cards', { ...pullLead, body: { title: 'Multi open 2' } })).data
  backdateFree()
  const multiEv1 = (await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events
  assert.equal(multiEv1?.length, 1)
  assert.equal(multiEv1[0].cardId, multiCard1.id)
  // Block multiCard1 without ACKing multiEv1: member_free_since stays alive via multiCard2, while multiCard1's unacked latch clears.
  const multiBlocked = await sendPull('PATCH', '/cards/' + multiCard1.id, { ...pullLead, body: { revision: multiCard1.revision, dependsOn: [multiBlocker.id] } })
  assert.equal(multiBlocked.status, 200)
  {
    const pDb = new DatabaseSync(pullDb)
    assert.ok(pDb.prepare('SELECT since FROM member_free_since WHERE member=?').get(pullWorker.id))
    assert.equal(pDb.prepare('SELECT 1 FROM member_pull_wakes WHERE member=? AND card=?').get(pullWorker.id, multiCard1.id), undefined)
    pDb.close()
  }
  // Finish multiBlocker -> multiCard1 is re-offered even though member_free_since never dropped.
  assert.equal((await sendPull('PATCH', '/cards/' + multiBlocker.id, { ...pullLead, body: { revision: multiBlocker.revision, status: 'done' } })).status, 200)
  const multiReoffered = (await sendPull('GET', '/messages?watch=1&afterEvent=0', pullWorker)).data.events
  assert.equal(multiReoffered?.length, 1)
  assert.equal(multiReoffered[0].cardId, multiCard1.id)
  // Acknowledge multiReoffered via afterEvent, then invalidate via owner hold: cursor ACK preserves member_pull_wakes!
  assert.equal((await sendPull('GET', '/messages?watch=1&afterEvent=' + multiReoffered[0].id, pullWorker)).data.events, undefined)
  assert.equal((await sendPull('PATCH', '/cards/' + multiCard1.id, { ...pullOwner, body: { revision: multiBlocked.data.revision, status: 'blocked' } })).status, 200)
  {
    const pDb = new DatabaseSync(pullDb)
    assert.ok(pDb.prepare('SELECT 1 FROM member_pull_wakes WHERE member=? AND card=?').get(pullWorker.id, multiCard1.id))
    pDb.close()
  }
  assert.ok(multiCard2.id)
})

test('dependency handoff handles direct completion, cloudChangeCard, immediate automatic claim, restart reconciliation and workshop isolation', async t => {
  let hostApi
  const { send, workspace, enroll, dbPath, reopen } = await setup(t, {
    cloudFactory(deps) {
      hostApi = deps
      return {
        state() {},
        close() {},
      }
    },
  })
  const cookieA = await workspace()
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const workerA = await enroll(cookieA, 'WorkerA')
  const testerA = await enroll(cookieA, 'TesterA')
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId

  // Second isolated workshop with its own deferred dependent card.
  const cookieB = await workspace()
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')
  const builderB = await enroll(cookieB, 'BuilderB')
  const testerB = await enroll(cookieB, 'TesterB')
  const pB = (await send('POST', '/cards', { ...leadB, body: { title: 'Build B', assignee: builderB.id } })).data
  await send('POST', '/cards', { ...leadB, body: { title: 'Test B', assignee: testerB.id, dependsOn: [pB.id] } })
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', testerB)).data.events, undefined)

  // Hosted direct DB completion + notify() wakes held watch immediately after commit.
  const cloudWorkerId = '00000000-0000-4000-8000-000000000001'
  hostApi.db.prepare("INSERT INTO members(id,workspace,name,role,digest,lastSeen,joinedAfter) VALUES(?,?,?,'cloud','',?,0)")
    .run(cloudWorkerId, wsA, 'Worker', Date.now())
  const pCloud = (await send('POST', '/cards', { ...leadA, body: { title: 'Direct prereq', assignee: cloudWorkerId } })).data
  const depCloud = (await send('POST', '/cards', { ...leadA, body: { title: 'After direct prereq', assignee: testerA.id, dependsOn: [pCloud.id] } })).data
  const { req: heldCloud } = await startHeldWatch(send, leadA, testerA, '/messages?watch=1&wait=2000&afterEvent=0')
  hostApi.db.exec('BEGIN IMMEDIATE')
  hostApi.db.prepare("UPDATE cards SET status='done',revision=revision+1 WHERE id=? AND workspace=?").run(pCloud.id, wsA)
  hostApi.notify(wsA, cloudWorkerId, 'Completed direct prerequisite.')
  hostApi.db.exec('COMMIT')
  const wokeCloud = await heldCloud
  assert.equal(wokeCloud.status, 200)
  assert.equal(wokeCloud.data.held, true)
  assert.equal(wokeCloud.data.events.length, 1)
  assert.equal(wokeCloud.data.events[0].cardId, depCloud.id)
  assert.equal(wokeCloud.data.events[0].kind, 'assigned')
  assert.equal(wokeCloud.data.events[0].revision, depCloud.revision)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', testerB)).data.events, undefined)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + wokeCloud.data.events[0].id, testerA)).data.events, undefined)

  // Real cloudChangeCard hook completing a prerequisite wakes held watch immediately.
  const pHook = (await send('POST', '/cards', { ...leadA, body: { title: 'CloudChange prereq', assignee: cloudWorkerId } })).data
  const depHook = (await send('POST', '/cards', { ...leadA, body: { title: 'After cloudChange', assignee: testerA.id, dependsOn: [pHook.id] } })).data
  const { req: heldHook } = await startHeldWatch(send, leadA, testerA, '/messages?watch=1&wait=2000&afterEvent=' + wokeCloud.data.events[0].id)
  hostApi.db.exec('BEGIN IMMEDIATE')
  hostApi.changeCard(hostApi.db, wsA, { id: leadA.id, role: 'coordinator' }, 'PATCH', pHook.id,
    { revision: pHook.revision, status: 'done', evidence: 'Completed via cloudChangeCard' }, new URL('http://localhost/cards/' + pHook.id))
  hostApi.db.exec('COMMIT')
  const wokeHook = await heldHook
  assert.equal(wokeHook.status, 200)
  assert.equal(wokeHook.data.held, true)
  assert.equal(wokeHook.data.events.length, 1)
  assert.equal(wokeHook.data.events[0].cardId, depHook.id)
  assert.equal(wokeHook.data.events[0].kind, 'assigned')
  assert.equal(wokeHook.data.events[0].revision, depHook.revision)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + wokeHook.data.events[0].id, testerA)).data.events, undefined)

  // Immediate automatic claim coalesces onto the claimed revision without duplicate events.
  const pAuto = (await send('POST', '/cards', { ...leadA, body: { title: 'Auto prereq', status: 'working', assignee: workerA.id } })).data
  const depAuto = (await send('POST', '/cards', { ...leadA, body: { title: 'Auto dependent', assignee: workerA.id, dependsOn: [pAuto.id] } })).data
  await send('GET', '/messages?watch=1&afterEvent=0', workerA)
  const doneAuto = await send('PATCH', '/cards/' + pAuto.id, { ...workerA, body: { revision: pAuto.revision, status: 'done' } })
  assert.equal(doneAuto.status, 200)
  const stateAuto = (await send('GET', '/state', workerA)).data.cards.find(c => c.id === depAuto.id)
  assert.equal(stateAuto.status, 'working')
  assert.equal(stateAuto.revision, depAuto.revision + 1)
  const autoEv = (await send('GET', '/messages?watch=1&afterEvent=0', workerA)).data.events
  assert.equal(autoEv.length, 1)
  assert.equal(autoEv[0].cardId, depAuto.id)
  assert.equal(autoEv[0].kind, 'assigned')
  assert.equal(autoEv[0].revision, stateAuto.revision)

  // Restart reconciliation recovers a prerequisite completion at boot BEFORE any watch runs.
  const pRestart = (await send('POST', '/cards', { ...leadA, body: { title: 'Restart prereq', assignee: cloudWorkerId } })).data
  const depRestart = (await send('POST', '/cards', { ...leadA, body: { title: 'Restart dependent', assignee: testerA.id, dependsOn: [pRestart.id] } })).data
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + wokeHook.data.events[0].id, testerA)).data.events, undefined)
  const raw = new DatabaseSync(dbPath)
  raw.prepare("UPDATE cards SET status='done',revision=revision+1 WHERE id=? AND workspace=?").run(pRestart.id, wsA)
  const restartChangeId = raw.prepare("SELECT max(id) AS id FROM card_changes WHERE workspace=? AND card=? AND status='done'")
    .get(wsA, pRestart.id).id
  raw.close()
  reopen()
  const preWatchRow = hostApi.db.prepare("SELECT card, kind, revision, recipient FROM watch_events WHERE workspace=? AND recipient=? AND card=?")
    .get(wsA, testerA.id, depRestart.id)
  assert.deepEqual({ ...preWatchRow }, { card: depRestart.id, kind: 'assigned', revision: depRestart.revision, recipient: testerA.id })
  const cursorAfterBoot = hostApi.db.prepare('SELECT lastChangeId FROM watch_change_cursors WHERE workspace=?').get(wsA)?.lastChangeId
  assert.ok(cursorAfterBoot >= restartChangeId)
  const restartEv = (await send('GET', '/messages?watch=1&afterEvent=' + wokeHook.data.events[0].id, testerA)).data.events
  assert.equal(restartEv.length, 1)
  assert.equal(restartEv[0].cardId, depRestart.id)
  assert.equal(restartEv[0].kind, 'assigned')
  assert.equal(restartEv[0].revision, depRestart.revision)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', testerB)).data.events, undefined)

  // Bulk status changes (both empty-dependent and active-dependent boards) reconcile in one pass without quadratic scans.
  const bulkPre = (await send('POST', '/cards', { ...leadA, body: { title: 'Bulk prereq', status: 'working', assignee: leadA.id } })).data
  const bulkDep = (await send('POST', '/cards', {
    ...leadA,
    body: { title: 'Bulk dependent', status: 'ready', assignee: testerA.id, dependsOn: [bulkPre.id] },
  })).data
  seedCards(dbPath, wsA, 'done', 2000)
  seedCards(dbPath, wsA, 'ready', 1000)
  {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('BEGIN')
      const depJson = JSON.stringify(['done0'])
      const link = db.prepare('UPDATE cards SET dependsOn=? WHERE workspace=? AND id=?')
      for (let i = 0; i < 200; i++) link.run(depJson, wsA, 'ready' + i)
      db.prepare("UPDATE cards SET status='done',revision=revision+1 WHERE workspace=? AND id=?").run(wsA, bulkPre.id)
      db.exec('COMMIT')
    } finally { db.close() }
  }
  const scaleStart = Date.now()
  reopen()
  const bulkEv = (await send('GET', '/messages?watch=1&afterEvent=' + restartEv[0].id, testerA)).data.events
  assert.ok(Date.now() - scaleStart < 5000, 'bulk dependency reconciliation must stay linear')
  assert.equal(bulkEv.length, 1)
  assert.equal(bulkEv[0].cardId, bulkDep.id)
  assert.equal(bulkEv[0].kind, 'assigned')
  assert.equal(bulkEv[0].revision, bulkDep.revision)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=0', testerB)).data.events, undefined)
})

test('bounded watch long-poll wakes on messages, card transitions, leadership changes, revocation and keeps waiter cap intact', async t => {
  const { send, workspace, enroll, reopen } = await setup(t, { maxWatchWaiters: 2 })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const third = await enroll(cookie, 'Third')
  const workspaceId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }

  // Invalid wait / afterEvent parameters are refused with 400.
  assert.equal((await send('GET', '/messages?wait=500', lead)).status, 400)
  assert.equal((await send('GET', '/messages?guard=1&wait=500', lead)).status, 400)
  assert.equal((await send('GET', '/messages?watch=1&wait=-1', lead)).status, 400)
  assert.equal((await send('GET', '/messages?watch=1&wait=abc', lead)).status, 400)
  assert.equal((await send('GET', '/messages?afterEvent=1', lead)).status, 400)
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=-1', lead)).status, 400)

  // Idle long-poll holds for its bounded duration and returns held=true.
  const idleStart = Date.now()
  const idle = await send('GET', '/messages?watch=1&wait=120', lead)
  assert.equal(idle.status, 200)
  assert.equal(idle.data.held, true)
  assert.deepEqual(idle.data.messages, [])
  assert.ok(Date.now() - idleStart >= 90)

  // Long-poll via X-Watch-Wait wakes immediately when a direct message arrives; unrelated watcher stays held (no fan-out).
  const msgStart = Date.now()
  const waitMsg = send('GET', '/messages?watch=1&after=0', { ...lead, headers: { 'x-watch-wait': '5000' } })
  const waitThird = send('GET', '/messages?watch=1&after=0', { ...third, headers: { 'x-watch-wait': '200' } })
  await new Promise(r => setTimeout(r, 40))
  const sent = (await send('POST', '/messages', { ...worker, body: { to: lead.id, body: 'Ping' } })).data
  const wokeMsg = await waitMsg
  assert.equal(wokeMsg.status, 200)
  assert.equal(wokeMsg.data.held, true)
  assert.equal(wokeMsg.data.messages.at(-1).id, sent.id)
  assert.ok(Date.now() - msgStart < 2000)
  const thirdDone = await waitThird
  assert.equal(thirdDone.data.held, true)
  assert.ok(Date.now() - msgStart >= 170, 'unrelated watcher should remain held through non-actionable wake')

  // Repeated wakes never drive activeWatchWaiters negative: after 3 wake rounds, cap=2 still holds 2 and returns 3rd immediately.
  let lastId = sent.id
  for (let i = 0; i < 3; i++) {
    await send('GET', '/messages', lead)
    await send('POST', '/messages', { ...lead, body: { to: worker.id, replyTo: lastId, body: 'Ok ' + i } })
    const w = send('GET', '/messages?watch=1&after=' + lastId + '&wait=5000', lead)
    await new Promise(r => setTimeout(r, 20))
    lastId = (await send('POST', '/messages', { ...worker, body: { to: lead.id, body: 'Again ' + i } })).data.id
    assert.equal((await w).data.messages.at(-1).id, lastId)
  }
  await send('GET', '/messages', lead)
  await send('POST', '/messages', { ...lead, body: { to: worker.id, replyTo: lastId, body: 'Clear' } })
  const cap1 = send('GET', '/messages?watch=1&after=9000000000000000&wait=250', lead)
  const cap2 = send('GET', '/messages?watch=1&after=9000000000000000&wait=250', worker)
  await new Promise(r => setTimeout(r, 30))
  const cap3Start = Date.now()
  const cap3 = await send('GET', '/messages?watch=1&after=9000000000000000&wait=250', third)
  assert.equal(cap3.data.held, undefined)
  assert.ok(Date.now() - cap3Start < 120)
  assert.equal((await cap1).data.held, true)
  assert.equal((await cap2).data.held, true)

  // Long-poll wakes immediately on card review transition without waiting 5s.
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Build', assignee: worker.id, status: 'working' } })).data
  const cardStart = Date.now()
  const waitCard = send('GET', '/messages?watch=1&after=9000000000000000&wait=5000', lead)
  await new Promise(r => setTimeout(r, 40))
  await send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: card.revision, status: 'review', evidence: 'Done' } })
  const wokeCard = await waitCard
  assert.equal(wokeCard.status, 200)
  assert.equal(wokeCard.data.held, true)
  assert.equal(wokeCard.data.events.length, 1)
  assert.equal(wokeCard.data.events[0].cardId, card.id)
  assert.equal(wokeCard.data.events[0].kind, 'review')
  assert.equal(wokeCard.data.events[0].revision, 2)
  assert.ok(Date.now() - cardStart < 2000)

  // Coordinator change during the first hold wakes immediately and returns previousLeadership.
  const term = (await send('GET', '/state', owner)).data.leadership.term
  const handoffStart = Date.now()
  const waitHandoff = send('GET', '/messages?watch=1&after=9000000000000000&wait=5000', third)
  await new Promise(r => setTimeout(r, 40))
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { memberId: third.id, term } })).status, 200)
  const wokeHandoff = await waitHandoff
  assert.equal(wokeHandoff.status, 200)
  assert.equal(wokeHandoff.data.held, true)
  assert.equal(wokeHandoff.data.previousLeadership.coordinatorId, lead.id)
  assert.equal(wokeHandoff.data.leadership.coordinatorId, third.id)
  assert.ok(Date.now() - handoffStart < 2000)
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { memberId: lead.id, term: term + 1 } })).status, 200)

  // Reauthorization after wake: removing a waiting member wakes immediately with 401.
  const revokeStart = Date.now()
  const waitRevoke = send('GET', '/messages?watch=1&after=9000000000000000&wait=5000', worker)
  await new Promise(r => setTimeout(r, 40))
  assert.equal((await send('DELETE', '/members/' + worker.id, owner)).status, 200)
  const revoked = await waitRevoke
  assert.equal(revoked.status, 401)
  assert.ok(Date.now() - revokeStart < 2000)

  // Client abort during long-poll cleans up without writing synthetic activity on disconnect.
  const ac = new AbortController()
  const aborted = send('GET', '/messages?watch=1&after=9000000000000000&afterEvent=9000000000000000&wait=5000', { ...lead, signal: ac.signal })
  await new Promise(r => setTimeout(r, 40))
  const duringHold = (await send('GET', '/state', { cookie })).data.members.find(m => m.id === lead.id).lastWatch
  await new Promise(r => setTimeout(r, 20))
  ac.abort()
  await assert.rejects(aborted)
  await new Promise(r => setTimeout(r, 40))
  const afterAbort = (await send('GET', '/state', { cookie })).data.members.find(m => m.id === lead.id).lastWatch
  assert.equal(afterAbort, duringHold)

  // Server shutdown wakes an active long-poll cleanly without hanging.
  const shutdownStart = Date.now()
  const waitClose = send('GET', '/messages?watch=1&after=9000000000000000&afterEvent=9000000000000000&wait=5000', lead)
  await new Promise(r => setTimeout(r, 40))
  reopen()
  const closedResp = await waitClose
  assert.equal(closedResp.status, 200)
  assert.ok(Date.now() - shutdownStart < 2000)
})

test('watch event IDs are per-workshop time-based, monotonic after ack deletion, and recover after DB restore', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const startedAt = Date.now()
  const cookieA = await workspace()
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const workerA = await enroll(cookieA, 'WorkerA')
  const cookieB = await workspace()
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')
  const workerB = await enroll(cookieB, 'WorkerB')

  // (a) Time-based per-workshop IDs do not share a sequential counter across workshops.
  const cardA1 = (await send('POST', '/cards', { ...leadA, body: { title: 'A1', assignee: workerA.id, status: 'working' } })).data
  await send('PATCH', '/cards/' + cardA1.id, { ...workerA, body: { revision: cardA1.revision, status: 'review', evidence: 'ok' } })
  const evA1 = (await send('GET', '/messages?watch=1&afterEvent=0', leadA)).data.events
  assert.equal(evA1.length, 1)
  assert.ok(evA1[0].id >= startedAt * 1000, 'event ID must be time-based, not a small global sequence')
  // Acknowledge and delete all rows in workshop A.
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + evA1[0].id, leadA)).data.events, undefined)

  // Workshop B creates 7 events; workshop A's cursor table stays isolated from B.
  for (let i = 0; i < 7; i++) {
    const c = (await send('POST', '/cards', { ...leadB, body: { title: 'B' + i, assignee: workerB.id, status: 'working' } })).data
    await send('PATCH', '/cards/' + c.id, { ...workerB, body: { revision: c.revision, status: 'review', evidence: 'ok' } })
  }
  const evB = (await send('GET', '/messages?watch=1&afterEvent=0', leadB)).data.events
  assert.equal(evB.length, 7)

  // Rapid burst in A after empty watch_events table stays strictly monotonic per workshop.
  let prevA = evA1[0].id
  for (let i = 0; i < 5; i++) {
    const c = (await send('POST', '/cards', { ...leadA, body: { title: 'Burst' + i, assignee: workerA.id, status: 'working' } })).data
    await send('PATCH', '/cards/' + c.id, { ...workerA, body: { revision: c.revision, status: 'review', evidence: 'ok' } })
    const ev = (await send('GET', '/messages?watch=1&afterEvent=' + prevA, leadA)).data.events
    assert.equal(ev.length, 1)
    assert.ok(ev[0].id > prevA, `expected ${ev[0].id} > ${prevA}`)
    prevA = ev[0].id
    assert.equal((await send('GET', '/messages?watch=1&afterEvent=' + prevA, leadA)).data.events, undefined)
  }

  // (b) Database restore: saved client cursor from after the backup does not swallow or delete post-restore wakes.
  const restoreCard = (await send('POST', '/cards', { ...leadA, body: { title: 'RestoreTarget', assignee: workerA.id, status: 'working' } })).data
  const backupPath = dbPath + '.backup'
  reopen(() => { copyFileSync(dbPath, backupPath) })

  // Advance live DB past the backup and capture leadA's newer saved cursor.
  await send('PATCH', '/cards/' + restoreCard.id, { ...workerA, body: { revision: restoreCard.revision, status: 'review', evidence: 'pre-restore' } })
  const savedCursor = (await send('GET', '/messages?watch=1&afterEvent=' + prevA, leadA)).data.events.at(-1).id
  assert.ok(savedCursor > prevA)

  // Restore the earlier DB copy, let wall clock advance past the saved cursor millisecond, and emit a new review event.
  reopen(() => {
    copyFileSync(backupPath, dbPath)
    rmSync(dbPath + '-wal', { force: true })
    rmSync(dbPath + '-shm', { force: true })
  })
  await new Promise(r => setTimeout(r, 10))
  const afterRestoreStart = Date.now()
  const waitRestore = send('GET', '/messages?watch=1&after=9000000000000000&afterEvent=' + savedCursor + '&wait=4000', leadA)
  await new Promise(r => setTimeout(r, 40))
  await send('PATCH', '/cards/' + restoreCard.id, { ...workerA, body: { revision: restoreCard.revision, status: 'review', evidence: 'post-restore' } })
  const wokeRestore = await waitRestore
  assert.equal(wokeRestore.status, 200)
  assert.ok(Date.now() - afterRestoreStart < 2000, 'watch should wake immediately after DB restore')
  assert.equal(wokeRestore.data.events?.length, 1)
  assert.equal(wokeRestore.data.events[0].cardId, restoreCard.id)
  assert.equal(wokeRestore.data.events[0].kind, 'review')
  assert.ok(wokeRestore.data.events[0].id > savedCursor)
})

test('per-member watch waiter cap prevents one member from starving another workshop', async t => {
  const { send, workspace, enroll } = await setup(t, { maxWatchWaiters: 4, maxMemberWatchWaiters: 2 })
  const cookieA = await workspace()
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const cookieB = await workspace()
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')

  const w1 = send('GET', '/messages?watch=1&after=9000000000000000&wait=250', leadA)
  const w2 = send('GET', '/messages?watch=1&after=9000000000000000&wait=250', leadA)
  await new Promise(r => setTimeout(r, 30))
  const extraStart = Date.now()
  const w3 = await send('GET', '/messages?watch=1&after=9000000000000000&wait=250', leadA)
  assert.equal(w3.data.held, undefined)
  assert.ok(Date.now() - extraStart < 120)

  // Workshop B still holds cleanly despite leadA saturating its per-member cap.
  const otherB = await send('GET', '/messages?watch=1&after=9000000000000000&wait=150', leadB)
  assert.equal(otherB.data.held, true)
  assert.equal((await w1).data.held, true)
  assert.equal((await w2).data.held, true)

  // Slots released cleanly after completion so leadA can hold again.
  const again = await send('GET', '/messages?watch=1&after=9000000000000000&wait=120', leadA)
  assert.equal(again.data.held, true)
})

test('cloud and local monitors share pending work and send a single alert', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  let host
  const {send,workspace,enroll} = await setup(t,{cloudFactory(ctx){host=ctx;return {state(){},close(){}}}})
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const id = (await send('GET','/state',lead)).data.workspaceId
  const card = (await send('POST','/cards',{...lead,body:{title:'Needs work',status:'blocked'}})).data
  const runtime = host.pendingWork(id,Date.now())
  assert.deepEqual(runtime.criticalBlocked,[card.id])
  const counts = {criticalReviews:0,criticalBlocked:0,escalated:0}
  const events = []
  host.alertPendingWork(id,Date.now(),counts,runtime,lead.id,{run(...args){events.push(args)}})
  assert.deepEqual(counts,{criticalReviews:0,criticalBlocked:1,escalated:1})
  assert.deepEqual(events[0].slice(1,5),[id,lead.id,'blocked',card.id])
  t.mock.timers.tick(60_000)
  const wake = (await send('GET','/messages?watch=1',lead)).data
  assert.equal(wake.messages.filter(m=>m.body===events[0][5]).length,1)
  assert.ok(wake.events.some(e=>e.cardId===card.id && e.kind==='blocked'))
})

test('review and blocker transitions wake eligible agents, preserve holds and require verified closure', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const {send,workspace,enroll,dbPath} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const author = await enroll(cookie,'Author')
  const reviewer = await enroll(cookie,'Reviewer')
  const other = await enroll(cookie,'Other')
  const state = async who => (await send('GET','/state',who)).data
  const owner = {cookie,headers:{'x-cohort-id':(await state(lead)).workspaceId}}
  const add = async (body,who=lead) => (await send('POST','/cards',{...who,body})).data
  const review = await add({title:'Candidate',status:'review',assignee:author.id,commit:'abcdef1',reviewRequired:true})
  const blocked = await add({title:'Needs work',assignee:author.id,status:'blocked'})
  const second = await add({title:'Another blocker',assignee:author.id,status:'blocked'})
  const hold = await add({title:'On hold',status:'blocked'},owner)
  const heldReview = await add({title:'Held review',status:'review',assignee:author.id,commit:'abcdef2',reviewRequired:true})
  const open = await add({title:'Later'})
  const db = new DatabaseSync(dbPath)
  t.after(()=>db.close())
  db.prepare('INSERT INTO card_holds(card,at) VALUES(?,?)').run(heldReview.id,Date.now())
  db.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(Date.now()-3_600_000,heldReview.id)
  const since = Date.now()-3_600_000+1
  db.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(since,review.id)
  const before = await state(reviewer)
  assert.deepEqual(before.criticalReviews,[])
  assert.deepEqual(before.criticalBlocked,[blocked.id,second.id])
  assert.deepEqual(before.fsm.reviews,[{id:review.id,reviewSince:since,state:'review_pending'}])
  assert.equal(before.fsm.workers.find(w=>w.id===reviewer.id).state,'reviewing')
  assert.deepEqual(before.memberGuard.issues,[{action:'workCard',cardId:review.id}])
  assert.deepEqual((await state(author)).memberGuard.issues,[blocked,second].map(c=>({action:'workCard',cardId:c.id})))
  t.mock.timers.tick(1)
  const after = await state(lead)
  assert.deepEqual(after.guard.criticalReviews,[review.id])
  assert.deepEqual(after.guard.criticalBlocked,[blocked.id,second.id])
  assert.equal(after.fsm.reviews[0].state,'critical_review')
  assert.equal(after.fsm.blocked[0].state,'critical_blocked')
  t.mock.timers.tick(59_999)
  const tick = db.prepare('SELECT * FROM idle_monitor_ticks').get()
  assert.equal(tick.criticalReviews,1)
  assert.equal(tick.criticalBlocked,2)
  assert.equal(tick.autoAssigned,0)
  assert.equal((await state(lead)).cards.find(c=>c.id===open.id).assignee,'')
  for (const who of [reviewer,other,author]) {
    const wake = (await send('GET','/messages?watch=1',who)).data
    if (who===author) assert.ok(wake.events.some(e=>e.cardId===second.id && e.kind==='blocked'))
    const expected = who===author ? blocked : review
    assert.ok(wake.events.some(e=>e.cardId===expected.id && e.kind===expected.status))
    assert.ok(wake.messages.some(m=>m.body.includes(expected.id)))
    assert.ok(!wake.messages.some(m=>m.body.includes(hold.id)))
  }
  assert.equal(db.prepare('SELECT 1 FROM idle_monitor_events WHERE card=?').get(hold.id),undefined)
  const submit = await send('POST','/cards/'+review.id+'/reviews',{...reviewer,body:{revision:review.revision,verdict:'approved',checks:'Checked'}})
  assert.equal(submit.status,201)
  const fresh = await add({title:'In delivery',status:'review',assignee:author.id,commit:'abcdef3',reviewRequired:true})
  assert.equal((await send('POST','/cards/'+fresh.id+'/reviews',{...reviewer,body:{revision:fresh.revision,verdict:'approved',checks:'Checked'}})).status,201)
  t.mock.timers.tick(60_000)
  assert.deepEqual((await state(lead)).criticalReviews,[review.id])
  const notices = (await send('GET','/messages',lead)).data.messages
  for (const card of [review,fresh]) assert.ok(notices.some(m=>m.body.includes('Verify delivery') && m.body.includes(card.id)))
  assert.equal(db.prepare('SELECT 1 FROM idle_monitor_events WHERE card=?').get(heldReview.id),undefined)
  const done = await send('PATCH','/cards/'+review.id,{...lead,body:{revision:review.revision,status:'done'}})
  assert.equal(done.status,200)
  assert.deepEqual((await state(owner)).criticalReviews,[])
  assert.equal((await send('PATCH','/cards/'+blocked.id,{...author,body:{revision:blocked.revision,status:'working'}})).status,200)
  assert.deepEqual((await state(lead)).criticalBlocked,[second.id])
  assert.equal((await send('PATCH','/cards/'+second.id,{...author,body:{revision:second.revision,status:'working'}})).status,200)
  assert.deepEqual((await state(lead)).criticalBlocked,[])
})

test('immediate review routing spreads cards across members, gates ready-to-working, and consolidates coordinator digests', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const {send,workspace,enroll,dbPath} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const author = await enroll(cookie,'Author')
  const revA = await enroll(cookie,'ReviewerA')
  const revB = await enroll(cookie,'ReviewerB')
  const state = async who => (await send('GET','/state',who)).data
  const owner = {cookie,headers:{'x-cohort-id':(await state(lead)).workspaceId}}
  const add = async (body,who=lead) => (await send('POST','/cards',{...who,body})).data
  const patch = (who,card,body) => send('PATCH','/cards/'+card.id,{...who,body:{revision:card.revision,...body}})
  // Two fresh non-reviewRequired cards authored by Author enter review immediately.
  const first = await add({title:'First change',status:'review',assignee:author.id,commit:'1111111'})
  const second = await add({title:'Second change',status:'review',assignee:author.id,evidence:'Tests passed'})
  let readyA = await add({title:'Next for A',status:'ready',assignee:revA.id})
  const readyOwn = await add({title:'Next for Author',status:'ready',assignee:author.id})
  const cloudCard = await add({title:'Cloud fresh',status:'review',assignee:author.id,commit:'2222222'})
  const db = new DatabaseSync(dbPath)
  t.after(()=>db.close())
  // Mark cloudCard as owned by a cloud member so <1h cloud cards do not block local members.
  const cloudPeer = await enroll(cookie,'CloudSlot')
  db.prepare("UPDATE members SET role='cloud' WHERE id=?").run(cloudPeer.id)
  db.prepare('UPDATE cards SET assignee=? WHERE id=?').run(cloudPeer.id,cloudCard.id)
  // Immediate routing (0ms elapsed, reviewRequired=false) spreads first and second 1-to-1 across revA and revB.
  const guardA = (await state(revA)).memberGuard
  const guardB = (await state(revB)).memberGuard
  assert.equal(guardA.issues[0].action,'workCard')
  assert.equal(guardB.issues[0].action,'workCard')
  assert.deepEqual(new Set([guardA.issues[0].cardId,guardB.issues[0].cardId]),new Set([first.id,second.id]))
  // Hard review-first gate refuses revA starting readyA while unreviewed cards wait, AND refuses coordinator bypasses (PATCH ready->working, POST working, working reassignment), while allowing Author on own ready card, owner override, and blocked->working recovery.
  const blockedStart = await patch(revA,readyA,{status:'working'})
  assert.equal(blockedStart.status,409)
  assert.match(blockedStart.data.error,new RegExp(`Review waiting card ${first.id}.*node elf\\.mjs review ${first.id}`))
  const leadBypassPatch = await patch(lead,readyA,{status:'working'})
  assert.equal(leadBypassPatch.status,409)
  assert.match(leadBypassPatch.data.error,new RegExp(`Review waiting card ${first.id}`))
  const leadBypassPost = await send('POST','/cards',{...lead,body:{title:'Direct working bypass',status:'working',assignee:revA.id}})
  assert.equal(leadBypassPost.status,409)
  assert.match(leadBypassPost.data.error,new RegExp(`Review waiting card ${first.id}`))
  const authorStart = await patch(author,readyOwn,{status:'working'})
  assert.equal(authorStart.status,200)
  const leadBypassReassign = await patch(lead,authorStart.data,{assignee:revA.id})
  assert.equal(leadBypassReassign.status,409)
  assert.match(leadBypassReassign.data.error,new RegExp(`Review waiting card ${first.id}`))
  const ownerOverride = await send('POST','/cards',{...owner,body:{title:'Owner start',status:'working',assignee:revA.id}})
  assert.equal(ownerOverride.status,201)
  assert.equal((await patch(owner,ownerOverride.data,{status:'done'})).status,200)
  const blockedCard = await add({title:'Blocked recovery',status:'blocked',assignee:revA.id})
  const unblocked = await patch(lead,blockedCard,{status:'working'})
  assert.equal(unblocked.status,200)
  assert.equal((await patch(lead,unblocked.data,{status:'done'})).status,200)
  // Draining member is never blocked from finishing drain cards, and coordinator is never blocked on own cards.
  const coordReady = await add({title:'Lead task',status:'ready',assignee:lead.id})
  assert.equal((await patch(lead,coordReady,{status:'working'})).status,200)
  // Tick monitor: workers receive actionable CLI review commands.
  t.mock.timers.tick(60_000)
  const wakeA = (await send('GET','/messages',revA)).data.messages
  assert.ok(wakeA.some(m=>m.body.includes(`Review now: card ${guardA.issues[0].cardId}`) && m.body.includes('node elf.mjs review')))
  // Reworking a changes_requested card (review->working) stays allowed even while another review waits.
  const reworkCard = await add({title:'Rework item',status:'review',assignee:author.id,commit:'7777777'})
  assert.equal((await send('POST','/cards/'+reworkCard.id+'/reviews',{...revB,body:{revision:reworkCard.revision,verdict:'changes_requested',checks:'Fix'}})).status,201)
  const reworked = await patch(lead,reworkCard,{status:'working',assignee:revA.id})
  assert.equal(reworked.status,200)
  assert.equal((await patch(lead,reworked.data,{status:'done'})).status,200)
  // Once revA/revB review both waiting cards, coordinator can start readyA (fresh cloudCard does not block).
  assert.equal((await send('POST','/cards/'+first.id+'/reviews',{...revA,body:{revision:first.revision,verdict:'approved',checks:'OK'}})).status,201)
  assert.equal((await send('POST','/cards/'+second.id+'/reviews',{...revB,body:{revision:second.revision,verdict:'changes_requested',checks:'Fix edge case'}})).status,201)
  readyA = (await patch(lead,readyA,{status:'working'})).data
  assert.equal(readyA.status,'working')
  // Coordinator receives ONE consolidated prioritized review digest with counts and per-card idle_monitor_events rows.
  const overdue = []
  for (let i = 0; i < 10; i++) {
    const c = await add({title:`Overdue ${i}`,status:'review',assignee:author.id,commit:`aaa000${i}`})
    db.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(Date.now()-3_700_000,c.id)
    overdue.push(c)
  }
  await send('GET','/messages',lead)
  t.mock.timers.tick(60_000)
  const leadMsgs = (await send('GET','/messages',lead)).data.messages.filter(m=>m.from==='system')
  const reviewDigests = leadMsgs.filter(m=>m.body.includes('Arrange independent review'))
  assert.equal(reviewDigests.length,1)
  assert.ok(reviewDigests[0].body.includes('Verify delivery') && reviewDigests[0].body.includes(first.id))
  assert.ok(reviewDigests[0].body.includes('Return for corrections') && reviewDigests[0].body.includes(second.id))
  assert.match(reviewDigests[0].body,/Arrange independent review now \(10\):.*\(\+2 more\)/)
  const loggedCards = new Set(db.prepare("SELECT card FROM idle_monitor_events WHERE member=? AND kind='review'").all(lead.id).map(r=>r.card))
  for (const c of [first,second,...overdue]) assert.ok(loggedCards.has(c.id))
  // Held cards never trigger the ready->working gate.
  const held = await add({title:'Held',status:'review',assignee:author.id,commit:'3333333'})
  db.prepare('INSERT INTO card_holds(card,at) VALUES(?,?)').run(held.id,Date.now())
  const revC = await enroll(cookie,'ReviewerC')
  let readyC = await add({title:'Next for C',status:'ready',assignee:revC.id})
  for (const c of overdue) {
    assert.equal((await send('POST','/cards/'+c.id+'/reviews',{...revC,body:{revision:c.revision,verdict:'approved',checks:'OK'}})).status,201)
  }
  readyC = (await patch(revC,readyC,{status:'working'})).data
  assert.equal(readyC.status,'working')
  // Overlapping eligibility: oldest eligible for [revA, revB], second eligible for [revA] only -> B takes oldest, A takes second.
  const drainedPeerCard = await add({title:'Drained peer',status:'review',assignee:revC.id,commit:'8888883'})
  assert.equal(drainedPeerCard.assignee,revC.id)
  const overlap1 = await add({title:'Overlap oldest',status:'review',assignee:author.id,commit:'4444444'})
  const overlap2 = await add({title:'Overlap constrained',status:'review',assignee:revB.id,commit:'5555555'})
  assert.equal((await patch(revA,readyA,{status:'ready'})).status,200)
  assert.equal((await send('POST','/rotation',{...owner,body:{memberId:revC.id,draining:true}})).status,200)
  const oGuardA = (await state(revA)).memberGuard
  const oGuardB = (await state(revB)).memberGuard
  assert.equal(oGuardA.issues.find(i=>i.action==='workCard')?.cardId,overlap2.id)
  assert.equal(oGuardB.issues.find(i=>i.action==='workCard')?.cardId,overlap1.id)
  // Review both overlap cards and close revA's earlier unscoped readyA so parked/cross-scope non-blocking tests start cleanly.
  assert.equal((await send('POST','/cards/'+overlap1.id+'/reviews',{...revB,body:{revision:overlap1.revision,verdict:'approved',checks:'OK'}})).status,201)
  assert.equal((await send('POST','/cards/'+overlap2.id+'/reviews',{...revA,body:{revision:overlap2.revision,verdict:'approved',checks:'OK'}})).status,201)
  assert.equal((await patch(lead,readyA,{revision:readyA.revision+1,status:'done'})).status,200)
  // Parked unassigned, coordinator-owned, drained-member, offline-member, cross-program, and cross-repo review cards never deadlock or misroute active members.
  const unassignedParked = await add({title:'Parked legacy',status:'review',assignee:author.id,commit:'8888881'})
  assert.equal((await patch(lead,unassignedParked,{assignee:''})).status,200)
  const coordPrep = await add({title:'Coordinator prep',status:'review',assignee:lead.id,commit:'8888882'})
  assert.equal(coordPrep.assignee,lead.id)
  const offlinePeer = await enroll(cookie,'OfflinePeer')
  const offlineCard = await add({title:'Offline peer card',status:'review',assignee:offlinePeer.id,commit:'8888885'})
  assert.equal(offlineCard.assignee,offlinePeer.id)
  db.prepare('UPDATE members SET lastSeen=?,lastRead=?,lastWatch=? WHERE id=?').run(Date.now()-20*60_000,Date.now()-20*60_000,Date.now()-20*60_000,offlinePeer.id)
  const otherProg = await add({title:'Other program review',status:'review',assignee:author.id,commit:'8888884'})
  db.prepare('INSERT OR REPLACE INTO card_programs(card,name) VALUES(?,?)').run(otherProg.id,'other-product')
  db.exec('CREATE TABLE IF NOT EXISTS card_sources(card TEXT PRIMARY KEY, repository TEXT)')
  const repoBReview = await add({title:'Repo B review',status:'review',assignee:author.id,commit:'8888886'})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(repoBReview.id,'repo-b')
  const freshWork = await add({title:'In-scope work',status:'ready',assignee:revA.id})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(freshWork.id,'repo-a')
  // memberGuard routes revA to own ready repo-a card (NOT cross-program otherProg or cross-repo repoBReview).
  assert.equal((await state(revA)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,freshWork.id)
  // Cross-repo repo-b review does NOT block starting repo-a freshWork, while same-repo repo-a review DOES block it.
  const startedInScope = await patch(lead,freshWork,{status:'working'})
  assert.equal(startedInScope.status,200)
  assert.equal((await patch(lead,startedInScope.data,{status:'done'})).status,200)
  const repoAReview = await add({title:'Repo A review',status:'review',assignee:author.id,commit:'8888887'})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(repoAReview.id,'repo-a')
  const freshWorkA2 = await add({title:'Repo A work 2',status:'ready',assignee:revA.id})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(freshWorkA2.id,'repo-a')
  assert.equal((await state(revA)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,repoAReview.id)
  assert.equal((await patch(lead,freshWorkA2,{status:'working'})).status,409)
  assert.equal((await send('POST','/cards/'+repoAReview.id+'/reviews',{...revA,body:{revision:repoAReview.revision,verdict:'approved',checks:'OK'}})).status,201)
  assert.equal((await patch(lead,freshWorkA2,{status:'done'})).status,200)
  // Explicitly assigning a parked card to revA routes and gates ONLY revA (NOT revB!).
  const explicitCard = (await patch(lead,unassignedParked,{revision:unassignedParked.revision+1,assignee:revA.id})).data
  assert.equal((await state(revA)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,explicitCard.id)
  const blockedExplicit = await send('POST','/cards',{...lead,body:{title:'Blocked by explicit review',status:'working',assignee:revA.id}})
  assert.equal(blockedExplicit.status,409)
  assert.match(blockedExplicit.data.error,new RegExp(`Review waiting card ${explicitCard.id}`))
  const revBReady = await add({title:'RevB unaffected by revA explicit',status:'ready',assignee:revB.id})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(revBReady.id,'repo-a')
  const revBStart = await patch(lead,revBReady,{status:'working'})
  assert.equal(revBStart.status,200)
  assert.equal((await patch(lead,revBStart.data,{status:'done'})).status,200)
  assert.equal((await send('POST','/cards/'+explicitCard.id+'/reviews',{...revA,body:{revision:explicitCard.revision,verdict:'approved',checks:'Reviewed'}})).status,201)
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Unblocked after explicit review',status:'working',assignee:revA.id}})).status,201)
  // All-author fallback in reviewCandidates never routes a card writer to review their own authored card.
  const coauthored = await add({title:'Coauthored fallback',status:'review',assignee:author.id,commit:'8888888'})
  for (const m of [revA,revB,lead]) db.prepare('INSERT OR IGNORE INTO card_authors(card,actor) VALUES(?,?)').run(coauthored.id,m.id)
  assert.equal((await state(revB)).memberGuard.issues.some(i=>i.cardId===coauthored.id),false)
  // Ensure owner state remains valid.
  assert.equal((await state(owner)).criticalBlocked.length,0)
})

test('non-explicit peer review routing and HTTP 409 gate enforce member host locality while explicit assignment overrides', async t => {
  const {send,workspace,enroll,dbPath} = await setup(t)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const hostA1 = await enroll(cookie,'HostA1')
  const hostA2 = await enroll(cookie,'HostA2')
  const hostB1 = await enroll(cookie,'HostB1')
  const hostB2 = await enroll(cookie,'HostB2')
  const legacyNull = await enroll(cookie,'LegacyNull')
  const legacyNull2 = await enroll(cookie,'LegacyNull2')
  const setHost = (m, host) => db.prepare('UPDATE members SET identity=? WHERE id=?')
    .run(host ? JSON.stringify({host,harness:'CLI',hint:'h-'+m.id.slice(0,6)}) : null, m.id)
  setHost(hostA1,'workstation-a')
  setHost(hostA2,'Workstation-A')
  setHost(hostB1,'workstation-b')
  setHost(hostB2,'workstation-b')
  setHost(legacyNull,null)
  setHost(legacyNull2,null)
  const add = async body => (await send('POST','/cards',{...lead,body})).data
  const patch = (who,card,body) => send('PATCH','/cards/'+card.id,{...who,body:{revision:card.revision,...body}})
  const state = async who => (await send('GET','/state',who)).data

  // Host A1 submits a local peer review card.
  const reviewA = await add({title:'Host A commit',status:'review',assignee:hostA1.id,commit:'aaa1111'})
  const readyA2 = await add({title:'Host A2 work',status:'ready',assignee:hostA2.id})
  const readyB1 = await add({title:'Host B1 work',status:'ready',assignee:hostB1.id})
  const readyLegacy = await add({title:'Legacy work',status:'ready',assignee:legacyNull.id})

  // Same-host peer (case-insensitive Workstation-A === workstation-a) IS routed and HTTP-409-gated for both member and coordinator starts.
  assert.equal((await state(hostA2)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,reviewA.id)
  assert.equal((await patch(hostA2,readyA2,{status:'working'})).status,409)
  assert.equal((await patch(lead,readyA2,{status:'working'})).status,409)

  // Different-host peer (workstation-b) and legacy identity=null peer are NOT routed to reviewA and NOT 409-blocked.
  assert.equal((await state(hostB1)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,readyB1.id)
  assert.equal((await state(legacyNull)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,readyLegacy.id)
  const startedB1 = await patch(lead,readyB1,{status:'working'})
  assert.equal(startedB1.status,200)
  assert.equal((await patch(lead,startedB1.data,{status:'done'})).status,200)
  const startedLegacy = await patch(legacyNull,readyLegacy,{status:'working'})
  assert.equal(startedLegacy.status,200)
  assert.equal((await patch(lead,startedLegacy.data,{status:'done'})).status,200)

  // Reverse direction: a legacy identity=null peer review does NOT route or block an identified workstation-b peer
  // OR another legacy identity=null peer (unknown hosts never auto-cross-gate each other).
  const legacyReview = await add({title:'Legacy commit',status:'review',assignee:legacyNull.id,commit:'bbb2222'})
  const readyB1Next = await add({title:'Host B1 next',status:'ready',assignee:hostB1.id})
  assert.equal((await state(hostB1)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,readyB1Next.id)
  const startedB1Next = await patch(hostB1,readyB1Next,{status:'working'})
  assert.equal(startedB1Next.status,200)
  assert.equal((await patch(lead,startedB1Next.data,{status:'done'})).status,200)
  const readyLegacy2 = await add({title:'Legacy2 work',status:'ready',assignee:legacyNull2.id})
  assert.equal((await state(legacyNull2)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,readyLegacy2.id)
  const startedLegacy2 = await patch(lead,readyLegacy2,{status:'working'})
  assert.equal(startedLegacy2.status,200)
  assert.equal((await patch(lead,startedLegacy2.data,{status:'done'})).status,200)

  // Explicit cross-host assignment to hostB1 routes and 409-gates ONLY hostB1 (NOT hostB2, NOT hostA2).
  const explicitB1 = (await patch(lead,reviewA,{assignee:hostB1.id})).data
  assert.equal((await state(hostB1)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,explicitB1.id)
  const readyB1Blocked = await add({title:'Blocked B1',status:'ready',assignee:hostB1.id})
  assert.equal((await patch(hostB1,readyB1Blocked,{status:'working'})).status,409)
  assert.equal((await patch(lead,readyB1Blocked,{status:'working'})).status,409)
  const readyB2 = await add({title:'Unaffected B2',status:'ready',assignee:hostB2.id})
  assert.equal((await state(hostB2)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,readyB2.id)
  const startedB2 = await patch(lead,readyB2,{status:'working'})
  assert.equal(startedB2.status,200)
  assert.equal((await patch(lead,startedB2.data,{status:'done'})).status,200)
  // Once hostB1 reviews explicitB1, hostB1 is unblocked (legacyReview still does not block workstation-b).
  assert.equal((await send('POST','/cards/'+explicitB1.id+'/reviews',{...hostB1,body:{revision:explicitB1.revision,verdict:'approved',checks:'Reviewed transferred patch'}})).status,201)
  assert.equal((await patch(lead,readyB1Blocked,{status:'working'})).status,200)
  // Explicit assignment to a legacy identity=null reviewer DOES route and 409-gate that reviewer until reviewed.
  const explicitLegacy2 = (await patch(lead,legacyReview,{assignee:legacyNull2.id})).data
  assert.equal((await state(legacyNull2)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,explicitLegacy2.id)
  const readyLegacy2Blocked = await add({title:'Blocked Legacy2',status:'ready',assignee:legacyNull2.id})
  assert.equal((await patch(lead,readyLegacy2Blocked,{status:'working'})).status,409)
  assert.equal((await send('POST','/cards/'+explicitLegacy2.id+'/reviews',{...legacyNull2,body:{revision:explicitLegacy2.revision,verdict:'approved',checks:'Reviewed'}})).status,201)
  assert.equal((await patch(lead,readyLegacy2Blocked,{status:'working'})).status,200)
})

test('hard blocker, rework, coordinator overdue-review gates, idle coordinator-review routing, and 20m stalled-review reassignment', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const {send,workspace,enroll,dbPath} = await setup(t)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const workerA = await enroll(cookie,'WorkerA')
  const workerB = await enroll(cookie,'WorkerB')
  const workerC = await enroll(cookie,'WorkerC')
  const add = async body => (await send('POST','/cards',{...lead,body})).data
  const patch = (who,card,body) => send('PATCH','/cards/'+card.id,{...who,body:{revision:card.revision,...body}})
  const state = async who => (await send('GET','/state',who)).data

  // 1. Member with an unheld blocked card gets HTTP 409 starting other working work until resolved.
  const blockedA = await add({title:'Blocked A',status:'blocked',assignee:workerA.id})
  const readyA = await add({title:'Ready A',status:'ready',assignee:workerA.id})
  assert.equal((await patch(workerA,readyA,{status:'working'})).status,409)
  assert.equal((await patch(lead,readyA,{status:'working'})).status,409)
  const unblockedA = await patch(workerA,blockedA,{status:'working'})
  assert.equal(unblockedA.status,200)
  assert.equal((await patch(lead,unblockedA.data,{status:'done'})).status,200)

  // 2. Member with changes_requested review card is routed to rework and 409-gated on starting other ready work.
  const reworkCard = await add({title:'Needs rework',status:'review',assignee:workerA.id,commit:'111aaa1'})
  assert.equal((await send('POST','/cards/'+reworkCard.id+'/reviews',{...workerB,body:{revision:reworkCard.revision,verdict:'changes_requested',checks:'Fix boundary'}})).status,201)
  assert.equal((await state(workerA)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,reworkCard.id)
  assert.equal((await patch(workerA,readyA,{status:'working'})).status,409)
  assert.equal((await patch(lead,readyA,{status:'working'})).status,409)
  t.mock.timers.tick(60_000)
  assert.ok((await send('GET','/messages',workerA)).data.messages.some(m=>m.body.includes('Return for corrections now') && m.body.includes(reworkCard.id)))
  const reworked = await patch(workerA,reworkCard,{status:'working'})
  assert.equal(reworked.status,200)
  assert.equal((await patch(lead,reworked.data,{status:'done'})).status,200)
  assert.equal((await patch(lead,readyA,{status:'done'})).status,200)

  // 3. Coordinator with unheld blocked card, approved card >=15m unclosed, or coordinator-assigned review >=45m gets HTTP 409 on POST /cards ready/working.
  const leadBlocked = await add({title:'Lead blocker',status:'blocked',assignee:lead.id})
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Blocked creation',status:'ready'}})).status,409)
  assert.equal((await patch(lead,leadBlocked,{status:'done'})).status,200)
  const approvedOld = await add({title:'Approved unclosed',status:'review',assignee:workerA.id,commit:'222bbb2'})
  assert.equal((await send('POST','/cards/'+approvedOld.id+'/reviews',{...workerB,body:{revision:approvedOld.revision,verdict:'approved',checks:'Looks good'}})).status,201)
  db.prepare('UPDATE card_reviews SET createdAt=? WHERE card=?').run(Date.now()-16*60_000,approvedOld.id)
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Blocked by unclosed',status:'ready'}})).status,409)
  assert.equal((await patch(lead,approvedOld,{status:'done'})).status,200)

  // 4. Coordinator-submitted review card routes immediately to completely idle members and 409-gates same-host peers at >=30m and coordinator creation at >=45m.
  const coordReview = await add({title:'Lead code change',status:'review',assignee:lead.id,commit:'333ccc3'})
  assert.equal((await state(workerB)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,coordReview.id)
  db.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(Date.now()-31*60_000,coordReview.id)
  const readyB = await add({title:'Ready B',status:'ready',assignee:workerB.id})
  assert.equal((await patch(workerB,readyB,{status:'working'})).status,409)
  db.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(Date.now()-46*60_000,coordReview.id)
  assert.equal((await send('POST','/cards',{...lead,body:{title:'Blocked by lead review',status:'ready'}})).status,409)
  assert.equal((await send('POST','/cards/'+coordReview.id+'/reviews',{...workerB,body:{revision:coordReview.revision,verdict:'approved',checks:'Checked'}})).status,201)
  assert.equal((await patch(lead,coordReview,{status:'done'})).status,200)
  assert.equal((await patch(lead,readyB,{status:'done'})).status,200)

  // 5. Stalled explicit review assignment (>=20m without verdict) on an evidence-only (commitless) card
  //    is auto-reassigned without mutating evidence or card_authors so the new reviewer can approve independently.
  const stalledRev = await add({title:'Stalled commitless explicit',status:'review',assignee:workerA.id,evidence:'Verified output evidence'})
  const assignedB = (await patch(lead,stalledRev,{assignee:workerB.id})).data
  db.prepare('UPDATE card_changes SET at=? WHERE card=?').run(Date.now()-21*60_000,stalledRev.id)
  t.mock.timers.tick(60_000)
  const afterReassign = (await state(lead)).cards.find(c=>c.id===stalledRev.id)
  assert.equal(afterReassign.assignee,workerC.id)
  assert.equal(afterReassign.revision,assignedB.revision+1)
  assert.equal((await send('GET','/cards/'+stalledRev.id,lead)).data.evidence,'Verified output evidence')
  const authorsAfterReassign = db.prepare('SELECT actor FROM card_authors WHERE card=?').all(stalledRev.id).map(r=>r.actor)
  assert.equal(authorsAfterReassign.includes(workerC.id),false)
  const approvedByC = await send('POST','/cards/'+stalledRev.id+'/reviews',{...workerC,body:{revision:afterReassign.revision,verdict:'approved',checks:'Checked commitless evidence'}})
  assert.equal(approvedByC.status,201)
  assert.equal(approvedByC.data.independent,true)
  assert.equal((await patch(lead,afterReassign,{status:'done'})).status,200)

  // 6. Unknown-host (identity=null) and different-host peers are NEVER auto-routed (even with no ready work)
  //    and NEVER auto-reassigned by reassignStalledReviews; blocked/rework/scope-mismatched members are excluded too.
  const legacyNull = await enroll(cookie,'LegacyNull')
  const otherHost = await enroll(cookie,'OtherHost')
  db.prepare('UPDATE members SET identity=NULL WHERE id=?').run(legacyNull.id)
  db.prepare('UPDATE members SET identity=? WHERE id=?').run(JSON.stringify({host:'other-box',harness:'CLI',hint:'other'}),otherHost.id)
  const leadRev2 = await add({title:'Lead change host-scoped',status:'review',assignee:lead.id,commit:'555eee5'})
  assert.equal((await state(legacyNull)).memberGuard.issues.some(i=>i.cardId===leadRev2.id),false)
  assert.equal((await state(otherHost)).memberGuard.issues.some(i=>i.cardId===leadRev2.id),false)
  assert.equal((await state(workerC)).memberGuard.issues.find(i=>i.action==='workCard')?.cardId,leadRev2.id)
  // Give workerC an active changes_requested rework card: workerC must route ONLY to rework, never simultaneously to leadRev2.
  const reworkC = await add({title:'WorkerC rework',status:'review',assignee:workerC.id,commit:'666fff6'})
  assert.equal((await send('POST','/cards/'+reworkC.id+'/reviews',{...workerB,body:{revision:reworkC.revision,verdict:'changes_requested',checks:'Fix edge case'}})).status,201)
  const guardC = (await state(workerC)).memberGuard.issues.filter(i=>i.action==='workCard').map(i=>i.cardId)
  assert.deepEqual(guardC,[reworkC.id])
  // Stalled explicit review must NOT reassign to blocked/rework workerC, null-host legacyNull, or different-host otherHost.
  const stalledBlocked = await add({title:'Stalled blocked-check',status:'review',assignee:workerA.id,commit:'7770007'})
  const assignedB2 = (await patch(lead,stalledBlocked,{assignee:workerB.id})).data
  db.prepare('UPDATE card_changes SET at=? WHERE card=?').run(Date.now()-21*60_000,stalledBlocked.id)
  t.mock.timers.tick(60_000)
  assert.equal((await state(lead)).cards.find(c=>c.id===stalledBlocked.id).assignee,workerB.id)
  // Clear workerC rework, then give workerC an unheld blocked card: blocked workerC is also excluded from both routing and reassignment.
  assert.equal((await patch(lead,reworkC,{status:'done'})).status,200)
  const blockedC = await add({title:'WorkerC blocked',status:'blocked',assignee:workerC.id})
  assert.deepEqual((await state(workerC)).memberGuard.issues.filter(i=>i.action==='workCard').map(i=>i.cardId),[blockedC.id])
  t.mock.timers.tick(60_000)
  assert.equal((await state(lead)).cards.find(c=>c.id===stalledBlocked.id).assignee,workerB.id)
  // Clear workerC blocked card, then give workerC ready work in repo-b while stalledBlocked is in repo-a: scope mismatch prevents reassignment.
  assert.equal((await patch(lead,blockedC,{status:'done'})).status,200)
  db.prepare('CREATE TABLE IF NOT EXISTS card_sources(card TEXT PRIMARY KEY, repository TEXT NOT NULL)').run()
  const readyCRepoB = await add({title:'WorkerC repo-b',status:'ready',assignee:workerC.id})
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(stalledBlocked.id,'repo-a')
  db.prepare('INSERT OR REPLACE INTO card_sources(card,repository) VALUES(?,?)').run(readyCRepoB.id,'repo-b')
  t.mock.timers.tick(60_000)
  assert.equal((await state(lead)).cards.find(c=>c.id===stalledBlocked.id).assignee,workerB.id)
  // Once readyCRepoB is cleared, workerC is free on the same host and takes stalledBlocked, AND stalled coordinator-assigned reviews rescue too.
  const readyCRepoBLatest = (await state(lead)).cards.find(c=>c.id===readyCRepoB.id)
  assert.equal((await patch(lead,readyCRepoBLatest,{status:'done'})).status,200)
  t.mock.timers.tick(60_000)
  const afterScopeFree = (await state(lead)).cards.find(c=>c.id===stalledBlocked.id)
  assert.equal(afterScopeFree.assignee,workerC.id)
  assert.equal(afterScopeFree.revision,assignedB2.revision+1)
  assert.equal((await patch(lead,afterScopeFree,{status:'done'})).status,200)
  assert.equal((await patch(lead,leadRev2,{status:'done'})).status,200)
  // Coordinator-assigned non-author review stalled >=20m rescues to an idle same-host peer (never null-host or other-host).
  const stalledCoordReady = await add({title:'Stalled on lead',status:'ready',assignee:workerA.id})
  const stalledCoord = (await patch(workerA,stalledCoordReady,{status:'review',commit:'8881118'})).data
  const assignedLead = (await patch(lead,stalledCoord,{assignee:lead.id})).data
  db.prepare('UPDATE card_changes SET at=? WHERE card=?').run(Date.now()-21*60_000,stalledCoord.id)
  t.mock.timers.tick(60_000)
  const rescuedCoord = (await state(lead)).cards.find(c=>c.id===stalledCoord.id)
  assert.ok([workerB.id,workerC.id].includes(rescuedCoord.assignee))
  assert.equal(rescuedCoord.revision,assignedLead.revision+1)
  const rescuer = rescuedCoord.assignee === workerB.id ? workerB : workerC
  assert.equal((await send('POST','/cards/'+stalledCoord.id+'/reviews',{...rescuer,body:{revision:rescuedCoord.revision,verdict:'approved',checks:'Rescued review verified'}})).status,201)
})

test('assigned Ready cards open after 15m continuous idle despite passive reads while preserving pins, duties, working, dependencies and restart', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2027-02-03T12:00:00Z')})
  const {send,workspace,enroll,reopen,dbPath} = await setup(t)
  const cookie = await workspace('ReadyIdle')
  const wsId = (await send('GET','/state',{cookie})).data.workspaceId
  const owner = {cookie,headers:{'X-Cohort-Id':wsId}}
  const lead = await enroll(cookie,'Lead','coordinator')
  const first = await enroll(cookie,'First')
  const peer = await enroll(cookie,'Peer')
  const add = async body => (await send('POST','/cards',{...lead,body})).data
  const patch = (who,card,body) => send('PATCH','/cards/'+card.id,{...who,body:{revision:card.revision,...body}})
  const state = async who => (await send('GET','/state',who)).data
  const readIdle = memberId => {
    const d = new DatabaseSync(dbPath)
    try {
      return d.prepare('SELECT since FROM member_ready_idle_since WHERE member=?').get(memberId)?.since ??
        d.prepare('SELECT at FROM fsm_auto_claims WHERE member=?').get(memberId)?.at ?? null
    } finally { d.close() }
  }
  const latestCard = async id => (await state(lead)).cards.find(c => c.id === id)

  // 1. Passive reads every minute MUST NOT reset continuous idle clock; monitor forces c1 into working,
  //    then reclaims untouched auto-claim at 16m and immediately hands it to Peer in working state.
  const c1 = await add({title:'Stalled passive read',assignee:first.id})
  assert.ok(readIdle(first.id) !== null)
  for (let m = 1; m <= 14; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',peer)
    await send('GET','/messages',first)
  }
  assert.equal((await patch(peer, await latestCard(c1.id), {status:'working'})).status,403)
  t.mock.timers.tick(60_000) // t = 15m
  await send('GET','/messages',lead)
  await send('GET','/messages',first)
  t.mock.timers.tick(60_000) // t = 16m: untouched auto-claim reclaimed and immediately grabbed by Peer
  const c1After = await latestCard(c1.id)
  assert.equal(c1After.assignee,peer.id)
  assert.equal(c1After.status,'working')
  assert.equal(readIdle(first.id),null)
  const c1Start = await patch(peer,c1After,{status:'working'})
  assert.equal(c1Start.status,200)
  assert.equal((await patch(lead,c1Start.data,{status:'done'})).status,200)

  // 2. Offline past 15m then passive read at 16m59s MUST NOT re-lock c2; restart preserves auto-claim clock.
  const c2 = await add({title:'Offline then read relapse',assignee:first.id})
  const idleStart2 = readIdle(first.id)
  assert.ok(idleStart2 !== null)
  for (let m = 1; m <= 15; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',peer)
  }
  reopen()
  assert.equal(readIdle(first.id),idleStart2)
  t.mock.timers.tick(59_000) // 15m59s: First performs a passive read right before minute 16 reclaim
  await send('GET','/messages',first)
  assert.equal(readIdle(first.id),idleStart2)
  t.mock.timers.tick(1_000) // 16m00s: reclaimed and handed to Peer despite First's fresh lastRead
  const c2After = await latestCard(c2.id)
  assert.equal(c2After.assignee,peer.id)
  assert.equal(c2After.status,'working')
  const c2Start = await patch(peer,c2After,{status:'working'})
  assert.equal(c2Start.status,200)
  assert.equal((await patch(lead,c2Start.data,{status:'done'})).status,200)

  // 3. Mixed owner-pinned + unpinned Ready cards for same member: only unpinned reclaims; pinned stays HTTP 403.
  const unpinned = await add({title:'Unpinned Ready',assignee:first.id})
  const pinned = (await send('POST','/cards',{...owner,body:{title:'Owner Pinned Ready',assignee:first.id}})).data
  const held = (await send('POST','/cards',{...owner,body:{title:'Owner Held',status:'blocked',assignee:first.id}})).data
  for (let m = 1; m <= 15; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  await send('GET','/state',peer)
  t.mock.timers.tick(59_000)
  await send('GET','/messages',lead)
  assert.equal((await patch(peer, await latestCard(pinned.id), {status:'working'})).status,403)
  assert.equal((await patch(peer, await latestCard(held.id), {status:'working'})).status,409)
  t.mock.timers.tick(1_000)
  const unpinnedLatest = await latestCard(unpinned.id)
  assert.equal(unpinnedLatest.assignee,peer.id)
  assert.equal((await latestCard(pinned.id)).assignee,first.id)
  assert.equal(readIdle(first.id),null)
  assert.equal((await patch(lead,unpinnedLatest,{status:'done'})).status,200)
  assert.equal((await patch(owner, await latestCard(pinned.id), {status:'done'})).status,200)
  assert.equal((await patch(owner, await latestCard(held.id), {status:'done'})).status,200)

  // 4. Duty beginning AFTER idle clock matures protects c3; review & genuine work reset protection cleanly.
  const c3 = await add({title:'Protected when duty starts',assignee:first.id})
  for (let m = 1; m <= 15; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  await send('GET','/state',peer)
  t.mock.timers.tick(50_000)
  const revReady = await add({title:'Peer submitted review',assignee:peer.id})
  const revSubmitted = (await patch(peer,revReady,{status:'review',commit:'abc1234'})).data
  const revAssignedFirst = (await patch(lead,revSubmitted,{assignee:first.id})).data
  t.mock.timers.tick(10_000) // 16m: First has an explicit review duty -> c3 stays protected on First!
  assert.equal((await latestCard(c3.id)).assignee,first.id)
  assert.equal((await patch(peer, await latestCard(c3.id), {status:'working'})).status,403)
  // Once First finishes the review, a FRESH window starts from now (14m -> 403).
  assert.equal((await send('POST','/cards/'+revAssignedFirst.id+'/reviews',{...first,body:{revision:revAssignedFirst.revision,verdict:'approved',checks:'Verified'}})).status,201)
  assert.equal((await patch(lead,revAssignedFirst,{status:'done'})).status,200)
  for (let m = 1; m <= 14; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  assert.equal((await patch(peer, await latestCard(c3.id), {status:'working'})).status,403)
  // First directly starting work clears auto-claim/idle state and keeps c3 protected past 15m.
  const c3Confirmed = (await patch(first, await latestCard(c3.id), {status:'working'})).data
  assert.equal(readIdle(first.id),null)
  for (let m = 1; m <= 16; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  assert.equal((await patch(peer, await latestCard(c3.id), {status:'working'})).status,403)
  assert.equal((await patch(lead,c3Confirmed,{status:'done'})).status,200)

  // 5. Dependency-blocked Ready card uses continuous ELIGIBLE time, never assignment age; drain clears row.
  const prereq = await add({title:'Prereq work',status:'working',assignee:lead.id})
  const depCard = await add({title:'Dependent Ready',assignee:first.id,dependsOn:[prereq.id]})
  assert.equal(readIdle(first.id),null)
  for (let m = 1; m <= 20; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  assert.equal(readIdle(first.id),null)
  assert.equal((await patch(lead,prereq,{status:'done'})).status,200)
  assert.ok(readIdle(first.id) !== null)
  for (let m = 1; m <= 14; m++) {
    t.mock.timers.tick(60_000)
    await send('GET','/messages',lead)
    await send('GET','/messages',first)
  }
  assert.equal((await patch(peer, await latestCard(depCard.id), {status:'working'})).status,403)
  // Draining First immediately clears member_ready_idle_since and allows reclaim on next tick.
  assert.equal((await send('POST','/rotation',{...owner,body:{memberId:first.id,draining:true}})).status,200)
  t.mock.timers.tick(60_000)
  assert.equal(readIdle(first.id),null)
})

test('coordinator notes on assigned work preserve independent review of the submitted result', async t => {
  const {send,workspace,enroll} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const author = await enroll(cookie,'Author')
  await enroll(cookie,'Peer')
  const card = (await send('POST','/cards',{...lead,body:{title:'Fix',assignee:author.id,evidence:'Criteria',reviewRequired:true}})).data
  const edit = async (who,revision,patch) => (await send('PATCH','/cards/'+card.id,{...who,body:{revision,...patch}})).data
  const start = await edit(author,card.revision,{status:'working'})
  const note = await edit(lead,start.revision,{evidence:'Updated instructions'})
  const result = await edit(author,note.revision,{status:'review',commit:'aaa1111'})
  const review = await send('POST','/cards/'+card.id+'/reviews',{...lead,body:{revision:result.revision,verdict:'approved',checks:'Checked'}})
  assert.equal(review.status,201)
  assert.equal(review.data.independent,true)
})

test('only an all-author roster can record independent fallback checks on the exact result', async t => {
  const {send,workspace,enroll,reopen} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const author = await enroll(cookie,'Author')
  const peer = await enroll(cookie,'Peer')
  const owner = {cookie,headers:{'x-cohort-id':(await send('GET','/state',lead)).data.workspaceId}}
  const initial = (await send('POST','/cards',{...lead,body:{title:'Fix',assignee:author.id,commit:'aaa0000',reviewRequired:true}})).data
  const card = (await send('PATCH','/cards/'+initial.id,{...author,body:{revision:initial.revision,status:'review',commit:'aaa1111'}})).data
  const review = (who,checks) => send('POST','/cards/'+card.id+'/reviews',{...who,body:{revision:card.revision,verdict:'approved',checks}})
  assert.equal((await review(lead,'Checked')).status,403)
  assert.equal((await send('POST','/rotation',{...owner,body:{memberId:peer.id,draining:true}})).status,200)
  assert.equal((await review(author,'Own tests')).status,403)
  assert.equal((await review(lead,'')).status,403)
  const accepted = await review(lead,'Separate review checked the exact commit')
  assert.equal(accepted.status,201)
  assert.equal(accepted.data.fallback,true)
  assert.equal(accepted.data.independent,false)
  assert.equal(accepted.data.review.state,'approved')
  reopen()
  assert.equal((await send('GET','/cards/'+card.id+'/reviews',lead)).data.state,'approved')
  const changed = await send('PATCH','/cards/'+card.id,{...author,body:{revision:card.revision,commit:'bbb2222'}})
  assert.equal(changed.data.review.state,'stale')
  assert.equal((await send('PATCH','/cards/'+card.id,{...lead,body:{revision:changed.data.revision,status:'done'}})).status,409)
})

test('idle monitor keeps recurring deadlines after a late tick and skips missed passes', async t => {
  const start = Date.now()
  let now = start
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.mock.method(Date, 'now', () => now)
  const { dbPath, drain } = await setup(t)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const ticks = () => db.prepare('SELECT checkedAt FROM idle_monitor_ticks ORDER BY rowid').all().map(r => r.checkedAt - start)
  // Advance the wall clock past the timer deadline before delivering the callback.
  function advance(ms, late = 0) {
    now += ms + late
    t.mock.timers.tick(ms)
  }

  advance(60_000, 2_500)
  advance(57_499)
  assert.deepEqual(ticks(), [62_500])
  advance(1)
  assert.deepEqual(ticks(), [62_500, 120_000])
  advance(60_000, 120_500)
  assert.deepEqual(ticks(), [62_500, 120_000, 300_500])
  advance(59_500)
  assert.deepEqual(ticks(), [62_500, 120_000, 300_500, 360_000])
  drain()
  advance(60_000)
  assert.deepEqual(ticks(), [62_500, 120_000, 300_500, 360_000])
})

test('idle monitor keeps its deadline across restarts and runs once when overdue', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:start })
  const { dbPath, reopen } = await setup(t)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const ticks = () => db.prepare('SELECT checkedAt FROM idle_monitor_ticks ORDER BY rowid').all().map(r => r.checkedAt - start)
  t.mock.timers.tick(59_999)
  assert.deepEqual(ticks(), [])
  t.mock.timers.tick(1)
  t.mock.timers.tick(40_000)
  reopen()
  t.mock.timers.tick(10_000)
  reopen()
  t.mock.timers.tick(9_999)
  assert.deepEqual(ticks(), [60_000])
  t.mock.timers.tick(1)
  assert.deepEqual(ticks(), [60_000,120_000])
  t.mock.timers.tick(60_000)
  reopen(() => t.mock.timers.tick(185_000))
  t.mock.timers.tick(1)
  const resumed = ticks()
  assert.deepEqual(resumed.slice(0,3), [60_000,120_000,180_000])
  assert.equal(resumed.length, 4)
  assert.ok(resumed[3] >= 365_000 && resumed[3] <= 365_001)
  t.mock.timers.tick(60_000)
  assert.deepEqual(ticks(), [...resumed, resumed[3] + 60_000])
})

test('idle monitor assigns once, wakes both roles, deduplicates and prunes its history', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:Date.now() })
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Lake')
  const open = (await send('POST', '/cards', { ...lead, body:{ title:'Open', evidence:'Earlier' } })).data
  const state = async who => (await send('GET', '/state', who)).data
  const ws = (await state(lead)).workspaceId
  const old = Date.now() - 15 * 86400_000
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.exec('CREATE TABLE idle_reasons(member TEXT PRIMARY KEY, coordinator TEXT, reason TEXT, work TEXT, until INTEGER)')
  db.prepare('INSERT INTO idle_reasons VALUES(?,?,?,?,?)').run(worker.id,lead.id,'Old',JSON.stringify([open.id]),Date.now()+900_000)
  reopen()
  db.prepare('INSERT INTO idle_monitor_ticks VALUES(?,0,0,0,0,0,0,0)').run(old)
  db.prepare("INSERT INTO idle_monitor_events VALUES(?,?,?,'old',NULL,'')").run(old,ws,worker.id)
  assert.deepEqual((await state(worker)).memberGuard.issues, [{action:'workCard',cardId:open.id}])
  assert.equal((await state(lead)).fsm.workers.find(w=>w.id===worker.id)?.state, 'claiming')
  t.mock.timers.tick(59_999)
  assert.equal((await state(lead)).cards[0].assignee, '')
  t.mock.timers.tick(1)
  const ticks = () => db.prepare('SELECT * FROM idle_monitor_ticks ORDER BY rowid').all()
  assert.equal(ticks().length, 1)
  assert.deepEqual({...ticks()[0]}, {checkedAt:Date.now(),workspaces:1,criticalIdle:1,autoAssigned:1,nudged:1,escalated:0,criticalReviews:0,criticalBlocked:0})
  assert.deepEqual(db.prepare('SELECT kind FROM idle_monitor_events ORDER BY rowid').all().map(r=>r.kind), ['assigned','nudged'])
  const card = (await state(lead)).cards[0]
  assert.equal(card.assignee, worker.id)
  assert.equal(card.revision, open.revision+1)
  assert.equal(card.status, 'working')
  assert.equal(card.evidence, 'Earlier\nassigned to Lake and auto-started into working by 1-minute idle monitor')
  assert.deepEqual((await state(lead)).criticalIdle, [])
  assert.equal((await state(lead)).fsm.workers.find(w=>w.id===worker.id)?.state, 'working')
  // Stale revision edits to other fields still return 409, while confirming working succeeds cleanly.
  assert.equal((await send('PATCH','/cards/'+open.id,{...worker,body:{revision:open.revision,status:'review',evidence:'Stale'}})).status,409)
  t.mock.timers.tick(60_000)
  assert.equal(ticks()[1].criticalIdle, 0)
  assert.equal(ticks()[1].nudged, 0)
  assert.equal(ticks()[1].escalated, 0)
  const wake = (await send('GET','/messages?watch=1',worker)).data
  assert.equal(wake.events[0].kind,'assigned')
  assert.equal(wake.events[0].revision,card.revision)
  assert.equal(wake.messages.length,1)
  assert.ok(wake.messages[0].body.includes(card.id+' revision '+card.revision))
  assert.equal((await send('PATCH','/cards/'+card.id,{...worker,body:{revision:card.revision,status:'working'}})).status,200)
  t.mock.timers.tick(60_000)
  assert.equal(ticks()[2].criticalIdle,0)
  assert.deepEqual((await state(lead)).criticalIdle,[])
})

test('a vacant workshop keeps guard active without a fictitious coordinator and expiry stops assignment', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const {send,workspace,enroll,dbPath} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie,'Lead','coordinator')
  const worker = await enroll(cookie,'Worker')
  const state = async who => (await send('GET','/state',who)).data
  const {workspaceId,leadership} = await state(lead)
  assert.equal((await send('POST','/step-down',{...lead,body:{term:leadership.term}})).status,200)
  await send('GET','/messages',worker)
  const {memberGuard} = await state(worker)
  assert.equal(memberGuard.criticalIdle,true)
  assert.deepEqual(memberGuard.issues,[{action:'watch'}])
  const db = new DatabaseSync(dbPath)
  t.after(()=>db.close())
  db.prepare('UPDATE workspaces SET expires=? WHERE id=?').run(Date.now()+1,workspaceId)
  t.mock.timers.tick(60_000)
  assert.equal(db.prepare('SELECT workspaces FROM idle_monitor_ticks').get().workspaces,0)
})

test('an unresponsive coordinator allows immediate self-assignment when new work arrives', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const {send,workspace,enroll} = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async who => (await send('GET','/state',who)).data
  const owner = {cookie,headers:{'x-cohort-id':(await state(lead)).workspaceId}}
  now += 60_000
  const card = (await send('POST','/cards',{...owner,body:{title:'New'}})).data
  assert.equal((await state(worker)).memberGuard.issues[0].action,'workCard')
  now++
  const result = await state(worker)
  assert.equal(result.members.find(m=>m.id===lead.id).unresponsive,true)
  assert.deepEqual(result.memberGuard.issues,[{action:'workCard',cardId:card.id}])
  const taken = await send('PATCH','/cards/'+card.id,{...worker,body:{revision:card.revision,status:'working'}})
  assert.equal(taken.data.assignee,worker.id)
})

test('idle monitor recovers unavailable reservations without reassigning owner locks or blocking dependencies', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const stale = await enroll(cookie, 'Away')
  const drained = await enroll(cookie, 'Drained')
  const first = await enroll(cookie, 'First')
  const second = await enroll(cookie, 'Second')
  const state = async who => (await send('GET', '/state', who)).data
  const owner = {cookie,headers:{'x-cohort-id':(await state(lead)).workspaceId}}
  const add = async (body, actor=lead) => (await send('POST','/cards',{...actor,body})).data
  const locked = await add({title:'Reserved',assignee:stale.id},owner)
  const blocked = await add({title:'Dependent',dependsOn:[locked.id]})
  const ready = await add({title:'Recover stale',assignee:stale.id})
  const other = await add({title:'Recover drained',assignee:drained.id})
  assert.equal((await send('POST','/rotation',{...owner,body:{memberId:drained.id,draining:true}})).status,200)
  const db = new DatabaseSync(dbPath)
  t.after(()=>db.close())
  db.prepare('UPDATE members SET lastSeen=?,lastRead=NULL,lastWatch=NULL WHERE id=?').run(Date.now()-901_000,stale.id)
  t.mock.timers.tick(60_001)
  const after = await state(lead)
  const holder = id => after.cards.find(c=>c.id===id).assignee
  assert.equal(holder(locked.id),stale.id)
  assert.equal(holder(blocked.id),'')
  assert.deepEqual([holder(ready.id),holder(other.id)].sort(), [first.id,second.id].sort())
  assert.equal(after.cards.find(c=>c.id===ready.id).status, 'working')
  assert.equal(after.cards.find(c=>c.id===other.id).status, 'working')
  assert.deepEqual(after.criticalIdle,[stale.id])
  assert.match(db.prepare("SELECT detail FROM idle_monitor_events WHERE member=? AND kind='escalated'").get(stale.id).detail,/Reconnect or drain/)
  assert.equal(db.prepare("SELECT 1 FROM idle_monitor_events WHERE member=? AND kind='nudged'").get(stale.id),undefined)
})

test('FTS5 search survives nested finishedAt triggers, enforces tenant isolation, sanitizes hostile/Unicode queries, and degrades cleanly on startup failure', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const checkFts = () => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES('integrity-check', 1)")
      db.exec("INSERT INTO skills_fts(skills_fts, rank) VALUES('integrity-check', 1)")
    } finally { db.close() }
  }
  const cookieA = await workspace()
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const peerA = await enroll(cookieA, 'PeerA')

  const cookieB = await workspace()
  const wsB = (await send('GET', '/state', { cookie: cookieB })).data.workspaceId
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')

  // Single-card nested-trigger transition chain on a brand-new DB (working -> review+evidence -> done -> ready -> done)
  const c1 = (await send('POST', '/cards', { ...leadA, body: { title: 'FTS5 search café 中文文档 поиск खोज', description: 'Check <img src=x onerror=alert(1)> safety' } })).data
  assert.equal((await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: c1.revision, status: 'working', assignee: peerA.id } })).status, 200)
  let r = await send('PATCH', '/cards/' + c1.id, { ...peerA, body: { revision: 2, status: 'review', commit: 'cd26e5c90c4a8cf2f17783b6980f908cd99885c4', evidence: 'Verified <img src=x onerror=alert(1)> safely' } })
  assert.equal(r.status, 200)
  checkFts()
  r = await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 3, status: 'done' } })
  assert.equal(r.status, 200)
  checkFts()
  r = await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 4, status: 'ready' } })
  assert.equal(r.status, 200)
  checkFts()
  r = await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 5, status: 'done', evidence: 'Final <img src=x onerror=alert(1)> note' } })
  assert.equal(r.status, 200)
  checkFts()

  // Repeat across server restart
  reopen()
  r = await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 6, status: 'review', evidence: 'Post-restart evidence' } })
  assert.equal(r.status, 200)
  r = await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 7, status: 'done', evidence: 'Post-restart final <img src=x onerror=alert(1)>' } })
  assert.equal(r.status, 200)
  checkFts()

  // Add skill in A and overlapping word in B
  const skA = (await send('POST', '/skills', { cookie:cookieA, headers:{'x-cohort-id':wsA}, body: { name: 'fts-check', description: 'Verify café query', body: 'Run 中文文档 check on cd26e5c9' } })).data
  assert.ok(skA.id)
  const cB = (await send('POST', '/cards', { ...leadB, body: { title: 'Sharedword café secret-B', description: 'Belongs only to B' } })).data
  assert.ok(cB.id)
  checkFts()

  // Multi-workshop owner without X-Cohort-Id gets 403; with X-Cohort-Id sees only that workshop
  const combinedCookie = cookieA + '; ' + cookieB
  assert.equal((await send('GET', '/search?q=café', { cookie: combinedCookie })).status, 403)
  const resA = await send('GET', '/search?q=' + encodeURIComponent('café'), { cookie: combinedCookie, headers: { 'x-cohort-id': wsA } })
  assert.equal(resA.status, 200)
  assert.ok(resA.data.results.some(x => x.kind === 'card' && x.id === c1.id))
  assert.ok(resA.data.results.some(x => x.kind === 'skill' && x.id === skA.id))
  assert.ok(!resA.data.results.some(x => x.id === cB.id))

  // No bm25 score and no raw evidence field leaked; HTML in snippet uses control markers (not HTML tags)
  const htmlHit = (await send('GET', '/search?q=onerror&type=cards', leadA)).data.results[0]
  assert.equal(htmlHit.id, c1.id)
  assert.equal(htmlHit.rank, undefined)
  assert.equal(htmlHit.score, undefined)
  assert.equal(htmlHit.evidence, undefined)
  assert.ok(htmlHit.snippet.includes('\x02onerror\x03'))
  assert.ok(!htmlHit.snippet.includes('<b>'))

  // Prefix matching on short commit hash + CJK + Cyrillic + Hindi + title-only column -1
  assert.equal((await send('GET', '/search?q=cd26e5c9&type=cards', leadA)).data.results[0]?.id, c1.id)
  assert.equal((await send('GET', '/search?q=' + encodeURIComponent('中文') + '&type=cards', leadA)).data.results[0]?.id, c1.id)
  assert.equal((await send('GET', '/search?q=' + encodeURIComponent('поиск') + '&type=cards', leadA)).data.results[0]?.id, c1.id)
  assert.equal((await send('GET', '/search?q=' + encodeURIComponent('खोज') + '&type=cards', leadA)).data.results[0]?.id, c1.id)

  // Hostile FTS5 syntax never throws 500/503
  for (const hostile of [
    'title:foo', 'NEAR(a b)', 'alpha AND beta OR NOT gamma', 'wild*card',
    '((foo))', 'hyphen-ated', 'a"b', '!!! ??? ...', '', '   ', 'a'.repeat(300),
  ]) {
    const hr = await send('GET', '/search?q=' + encodeURIComponent(hostile), leadA)
    assert.equal(hr.status, 200, `hostile query failed: ${hostile}`)
    assert.ok(Array.isArray(hr.data.results))
  }
  assert.equal((await send('GET', '/search?q=ok&type=bogus', leadA)).status, 400)
  assert.equal((await send('GET', '/search?q=ok&status=bogus', leadA)).status, 400)
  assert.equal((await send('GET', '/search?q=ok&limit=99', leadA)).status, 400)

  // Graceful startup when FTS index build fails (simulated full DB under max_page_count)
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DROP TABLE cards_fts; DROP TABLE skills_fts;')
      // Install a conflicting ordinary table so CREATE VIRTUAL TABLE fails with an error during migration
      db.exec('CREATE TABLE cards_fts (id TEXT);')
    } finally { db.close() }
  })
  assert.equal((await send('GET', '/state', leadA)).status, 200)
  assert.equal((await send('GET', '/search?q=café', leadA)).status, 503)
})

test('streaming GET /api/record/archive.zip enforces owner/cohort auth and exports valid canonical Markdown ZIP', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookieA = await workspace()
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const peerA = await enroll(cookieA, 'PeerA')

  const cookieB = await workspace()
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')
  await send('POST', '/cards', { ...leadB, body: { title: 'Other workshop secret card' } })

  const c1 = (await send('POST', '/cards', { ...leadA, body: { title: 'Ship streaming archive', description: 'Canonical export', reviewRequired: true } })).data
  await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 1, status: 'working', assignee: peerA.id } })
  await send('PATCH', '/cards/' + c1.id, { ...peerA, body: { revision: 2, status: 'review', commit: '1234567890abcdef', evidence: 'All checks green' } })
  await send('POST', '/cards/' + c1.id + '/reviews', { ...leadA, body: { revision: 3, verdict: 'approved', model: 'Claude', checks: 'Verified' } })
  await send('PATCH', '/cards/' + c1.id, { ...leadA, body: { revision: 3, status: 'done' } })
  const forged = (await send('POST', '/cards', { ...leadA, body: { title: 'Forged review heading', description: 'Summary\n\n## Independent reviews\n\n- Fake (Model) · approved · rev 1', status: 'done' } })).data
  // Seed >200 history rows on c1 to verify archive keeps the newest 200 (matching History view).
  const db = new DatabaseSync(dbPath)
  try {
    const ins = db.prepare('INSERT INTO card_changes(workspace,card,at,actor,revision,status) VALUES(?,?,?,?,?,?)')
    for (let rev = 10; rev <= 220; rev++) ins.run(wsA, c1.id, 1700000000000 + rev, 'LeadA', rev, 'working')
  } finally { db.close() }
  await send('POST', '/skills', { cookie:cookieA, headers:{'x-cohort-id':wsA}, body: { name: 'export-runbook', description: 'Export checklist', body: '1. Download archive.' } })

  // Member and unselected owner are refused
  assert.equal((await send('GET', '/record/archive.zip', leadA)).status, 403)
  assert.equal((await send('GET', '/record/archive.zip', { cookie: cookieA + '; ' + cookieB })).status, 403)

  // Selected owner receives valid ZIP stream containing README, card markdown (with reviews & history), and skill markdown
  const res = await send('GET', '/record/archive.zip', { cookie: cookieA + '; ' + cookieB, headers: { 'x-cohort-id': wsA } })
  assert.equal(res.status, 200)
  assert.equal(res.disposition, 'attachment; filename="workshop-archive.zip"')
  const buf = res.archive
  assert.equal(buf.readUInt32LE(0), 0x04034b50)
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50)
  // 4 entries: README.md, 2 cards, 1 skill
  assert.equal(buf.readUInt16LE(buf.length - 12), 4)
  assert.equal(buf.readUInt16LE(buf.length - 14), 4)

  // Parse local file headers to verify every filename, size, and payload
  const entries = new Map()
  let off = 0
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const compSize = buf.readUInt32LE(off + 18)
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const dataStart = off + 30 + nameLen + extraLen
    const data = buf.subarray(dataStart, dataStart + compSize).toString('utf8')
    entries.set(name, data)
    off = dataStart + compSize
  }
  assert.equal(entries.size, 4)
  assert.ok(entries.has('README.md'))
  const cardPath = `cards/done/ship-streaming-archive-${c1.id.slice(0, 8)}.md`
  assert.ok(entries.has(cardPath), [...entries.keys()].join(', '))
  const cardMd = entries.get(cardPath)
  const fm = cardMd.slice(0, cardMd.indexOf('\n---\n', 4))
  assert.match(fm, /commit: "1234567890abcdef"/)
  assert.match(fm, /reviews: \[\{"reviewer":"LeadA","model":"Claude","verdict":"approved","revision":3,"commit":"1234567890abcdef","at":"/)
  assert.match(cardMd, /## Description[\s\S]*Canonical export/)
  assert.match(cardMd, /## Reported results[\s\S]*All checks green/)
  assert.match(cardMd, /## Independent reviews[\s\S]*LeadA \(Claude\) · approved/)
  assert.match(cardMd, /## History/)
  // Newest 200 changes present (rev 220 present, earliest rev 1 dropped).
  assert.match(cardMd, /rev 220/)
  assert.doesNotMatch(cardMd, /· rev 1 ·/)
  // Forged description heading cannot forge frontmatter reviews.
  const forgedPath = `cards/done/forged-review-heading-${forged.id.slice(0, 8)}.md`
  const forgedMd = entries.get(forgedPath)
  assert.ok(forgedMd)
  assert.match(forgedMd.slice(0, forgedMd.indexOf('\n---\n', 4)), /\nreviews: \[\]$/)
  assert.ok(entries.has('skills/export-runbook/SKILL.md'))
  assert.match(entries.get('skills/export-runbook/SKILL.md'), /Export checklist/)
  assert.ok(!buf.toString('utf8').includes('Other workshop secret card'))
})

test('streaming archive yields to the event loop between batches and aborts the HTTP stream if the server drains mid-download', async t => {
  const { send, workspace, enroll, handle, drain, local, prefix, dbPath } = await setup(t)
  const { Writable } = await import('node:stream')
  const { randomUUID } = await import('node:crypto')
  const cookie = await workspace()
  const ws = (await send('GET', '/state', { cookie })).data.workspaceId
  await enroll(cookie, 'Lead', 'coordinator')
  const db = new DatabaseSync(dbPath)
  try {
    const ins = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt)
      VALUES(?,?,?,?, 'done', '', '[]', 1, '', '', ?)`)
    for (let i = 0; i < 96; i++) {
      ins.run(randomUUID(), ws, 'Batch card ' + i, 'Body '.repeat(40), 1700000000000 + i)
    }
  } finally { db.close() }

  // 1. Streaming into a fast non-backpressured sink still yields setImmediate turns between batches (6 batches of 16).
  let streaming = false
  let interleavedTicks = 0
  function probe() {
    if (!streaming) return
    interleavedTicks++
    setImmediate(probe)
  }
  const chunks = []
  const fakeRes = new Writable({
    highWaterMark: 4 * 1024 * 1024,
    write(chunk, _enc, cb) {
      if (!streaming) { streaming = true; setImmediate(probe) }
      chunks.push(chunk)
      cb()
    },
  })
  fakeRes.setHeader = () => {}
  fakeRes.writeHead = () => {}
  const fakeReq = { method: 'GET', url: prefix + '/record/archive.zip', headers: { cookie, 'x-cohort-id': ws }, socket: { remoteAddress: '127.0.0.1' } }
  const finished = once(fakeRes, 'finish')
  await handle(fakeReq, fakeRes, '/record/archive.zip')
  await finished
  streaming = false
  assert.ok(interleavedTicks >= 5, `expected >=5 interleaved setImmediate turns across 6 batches, got ${interleavedTicks}`)
  const full = Buffer.concat(chunks)
  assert.equal(full.readUInt32LE(0), 0x04034b50)
  assert.equal(full.readUInt32LE(full.length - 22), 0x06054b50)

  // 2. If the server drains mid-download over HTTP, the client receives a stream error instead of a clean truncated 200 ZIP.
  const response = await fetch(local + prefix + '/record/archive.zip', { headers: { cookie, 'x-cohort-id': ws } })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  drain()
  await assert.rejects(async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
    }
  })
})

test('PATCH /api/browsers/self renames the current browser safely and standalone mode refuses cloud/service routes', async t => {
  const { send, workspace, enroll, addBrowser } = await setup(t)
  const cookieA = await workspace()
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const cookieB = await workspace()
  const combined = cookieA + '; ' + cookieB

  // Standalone neutrality when no cloud module is configured.
  assert.equal((await send('GET', '/cloud/chat/stream', { cookie: cookieA, headers: { 'x-cohort-id': wsA } })).status, 404)
  assert.equal((await send('POST', '/cloud/chat/messages', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { body: 'hi' } })).status, 404)
  assert.equal((await send('POST', '/messages', { ...leadA, body: { to: 'assistant', body: 'hi' } })).status, 400)

  // Agent and unselected owner are refused on PATCH /browsers/self.
  assert.equal((await send('PATCH', '/browsers/self', { ...leadA, body: { name: 'Nope' } })).status, 403)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: cookieA, body: { name: 'NoHeader' } })).status, 403)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: combined, body: { name: 'MultiNoHeader' } })).status, 409)

  // Selected owner names the initial null browser and can adjust its own casing.
  const named = await send('PATCH', '/browsers/self', { cookie: combined, headers: { 'x-cohort-id': wsA }, body: { name: 'Work Mac' } })
  assert.equal(named.status, 200)
  assert.equal(named.data.name, 'Work Mac')
  assert.equal((await send('GET', '/state', { cookie: cookieA })).data.browsers.find(b => b.current).name, 'Work Mac')
  const recased = await send('PATCH', '/browsers/self', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { name: 'work mac' } })
  assert.equal(recased.status, 200)
  assert.equal(recased.data.name, 'work mac')

  // Case-insensitive and NFKC collisions with another browser return 409; invalid names return 400.
  const phone = await addBrowser(cookieA, 'Phone')
  assert.equal((await send('PATCH', '/browsers/self', { cookie: phone.cookie, headers: { 'x-cohort-id': wsA }, body: { name: 'WORK MAC' } })).status, 409)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: phone.cookie, headers: { 'x-cohort-id': wsA }, body: { name: 'Ｗｏｒｋ　Ｍａｃ'.replace('\u3000', ' ') } })).status, 409)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { name: '   ' } })).status, 400)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { name: 'x'.repeat(65) } })).status, 400)
})

test('extension seams enforce selected cohort on GET cloud routes, renew cookies before stream headers, drain cleanly, and isolate service participants', async t => {
  const activeWorkspaces = new Set()
  const receivedServiceMessages = []
  const receivedServiceDismissals = []
  let serviceHookMode = 'ok'
  const openStreams = new Set()
  let hostCtx = null
  const cloudFactory = ctx => {
    hostCtx = ctx
    return {
      reservedBrowserNames: ['assistant', 'coordinator'],
      state: ws => ({ active: activeWorkspaces.has(ws) }),
      serviceParticipant: {
        id: 'assistant',
        name: 'Assistant',
        active: ws => activeWorkspaces.has(ws),
        onMessage: (ws, msg) => {
          receivedServiceMessages.push({ ws, msg })
          if (serviceHookMode === 'throw') throw new Error('hook boom')
          if (serviceHookMode === 'reject') return Promise.reject(new Error('async hook boom'))
          if (serviceHookMode === 'hang') return new Promise(() => {})
        },
        onDismiss: (ws, notice) => {
          receivedServiceDismissals.push({ ws, notice })
          if (serviceHookMode === 'throw') throw new Error('dismiss hook boom')
          if (serviceHookMode === 'reject') return Promise.reject(new Error('async dismiss hook boom'))
          if (serviceHookMode === 'hang') return new Promise(() => {})
        },
      },
      handleOwner: ({ method, path, workspace, browser }) => {
        if (method === 'GET' && path === '/room/stream') {
          return async res => {
            res.setHeader('Content-Type', 'text/event-stream')
            res.setHeader('Cache-Control', 'no-store, no-transform')
            res.writeHead(200)
            res.write(`event: ready\ndata: ${JSON.stringify({ workspace, browser, active: ctx.ownerActive(workspace, browser.id) })}\n\n`)
            await new Promise(resolve => {
              const close = () => {
                openStreams.delete(close)
                if (!res.writableEnded) res.end()
                resolve()
              }
              openStreams.add(close)
              res.once('close', close)
            })
          }
        }
        if (method === 'POST' && path === '/room/ping') {
          return { ok: true, browser }
        }
        if (method === 'GET' && path === '/room/bad-promise') {
          return Promise.resolve({ leaked: true })
        }
        return undefined
      },
      drain: () => {
        for (const close of [...openStreams]) close()
      },
      close: () => {
        for (const close of [...openStreams]) close()
      },
    }
  }

  const { send, workspace, enroll, addBrowser, browserCode, signIn, drain, local, prefix } = await setup(t, { cloudFactory })
  const cookieA = await workspace()
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  // Pending workshop (no coordinator yet) is refused on /cloud/* with 409.
  assert.equal((await send('GET', '/cloud/room/stream', { cookie: cookieA, headers: { 'x-cohort-id': wsA } })).status, 409)

  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const peerA = await enroll(cookieA, 'PeerA')
  const cookieB = await workspace()
  await enroll(cookieB, 'LeadB', 'coordinator')
  const combined = cookieA + '; ' + cookieB

  // Cloud-supplied reserved browser names are blocked on self-rename and sign-in requests.
  assert.equal((await send('PATCH', '/browsers/self', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { name: 'Assistant' } })).status, 409)
  assert.equal((await send('PATCH', '/browsers/self', { cookie: cookieA, headers: { 'x-cohort-id': wsA }, body: { name: 'COORDINATOR' } })).status, 409)
  const { code } = await browserCode(cookieA)
  assert.equal((await send('POST', '/browsers/requests', { body: { code, name: 'assistant' } })).status, 409)
  const laptop = await addBrowser(cookieA, 'Laptop')
  assert.equal(hostCtx.ownerActive(wsA, laptop.row.id), true)

  // Owner cloud sub-routes require selected===workspace on GET too; unclaimed sub-routes 404.
  assert.equal((await send('GET', '/cloud/room/stream', { cookie: combined })).status, 403)
  assert.equal((await send('GET', '/cloud/room/stream', { cookie: cookieA })).status, 403)
  assert.equal((await send('GET', '/cloud/room/stream', leadA)).status, 403)
  assert.equal((await send('GET', '/cloud/unknown', { cookie: cookieA, headers: { 'x-cohort-id': wsA } })).status, 404)
  const ping = await send('POST', '/cloud/room/ping', { cookie: laptop.cookie, headers: { 'x-cohort-id': wsA }, body: {} })
  assert.equal(ping.status, 200)
  assert.deepEqual(ping.data, { ok: true, browser: { id: laptop.row.id, name: 'Laptop' } })

  // Removing a browser makes ownerActive return false immediately.
  assert.equal((await send('DELETE', '/browsers/' + laptop.row.id, { cookie: cookieA })).status, 200)
  assert.equal(hostCtx.ownerActive(wsA, laptop.row.id), false)

  // Service Backchannel participant is rejected while inactive and active once enabled.
  assert.equal((await send('POST', '/messages', { ...peerA, body: { to: 'assistant', body: 'early' } })).status, 400)
  assert.throws(() => {
    hostCtx.db.exec('BEGIN IMMEDIATE')
    try { hostCtx.postServiceMessage(wsA, peerA.id, 'early') } finally { hostCtx.db.exec('ROLLBACK') }
  })
  activeWorkspaces.add(wsA)
  await send('GET', '/messages', peerA)
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const sentByService = hostCtx.postServiceMessage(wsA, peerA.id, 'Status check?')
  hostCtx.db.exec('COMMIT')
  assert.equal(sentByService.from, 'assistant')
  assert.equal(sentByService.to, peerA.id)

  // Active service message triggers memberGuard { action: 'read' } until GET /messages advances member_reads.
  const peerStateBeforeRead = (await send('GET', '/state', peerA)).data
  assert.ok(peerStateBeforeRead.memberGuard.issues.some(i => i.action === 'read'))
  assert.deepEqual(peerStateBeforeRead.serviceParticipants, [{ id: 'assistant', name: 'Assistant' }])
  const inbox = (await send('GET', '/messages', peerA)).data.messages
  assert.ok(inbox.some(m => m.id === sentByService.id && m.from === 'assistant' && m.body === 'Status check?'))
  const peerStateAfterRead = (await send('GET', '/state', peerA)).data
  assert.ok(!peerStateAfterRead.memberGuard.issues.some(i => i.action === 'read'))

  // Agent sending to active service participant invokes post-commit hook without blocking POST /messages;
  // synchronous throws, rejected promises, and never-settling hooks never fail or delay the 201 response.
  serviceHookMode = 'throw'
  const replyMsg = await send('POST', '/messages', { ...peerA, body: { to: 'assistant', body: 'All green' } })
  assert.equal(replyMsg.status, 201)
  serviceHookMode = 'reject'
  const rejectMsg = await send('POST', '/messages', { ...peerA, body: { to: 'assistant', body: 'Async reject' } })
  assert.equal(rejectMsg.status, 201)
  serviceHookMode = 'hang'
  const hangReply = await Promise.race([
    send('POST', '/messages', { ...peerA, body: { to: 'assistant', body: 'Never blocks' } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('POST /messages blocked on service hook')), 1000)),
  ])
  assert.equal(hangReply.status, 201)
  serviceHookMode = 'ok'
  assert.equal(receivedServiceMessages.length, 3)
  assert.equal(receivedServiceMessages[0].msg.body, 'All green')
  // Service -> lead message + real member pending request:
  // guard.issues stays strictly member-only (old-client safe), while guard.serviceIssues, watch replyRequired,
  // and GET /messages?guard=1 track active service requests; --reply-to, plain send (when seen), and dismiss work.
  const memberAsk = await send('POST', '/messages', { ...peerA, body: { to: leadA.id, body: 'Real member question' } })
  assert.equal(memberAsk.status, 201)
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const svcToLead = hostCtx.postServiceMessage(wsA, leadA.id, 'Service check-in')
  hostCtx.db.exec('COMMIT')

  // Before read: serviceIssues tracks pending, guard.issues stays member-only, replyTo/dismiss return 409 without invoking callbacks.
  const leadStateUnseen = (await send('GET', '/state', leadA)).data
  assert.deepEqual(leadStateUnseen.serviceParticipants, [{ id: 'assistant', name: 'Assistant' }])
  assert.ok(leadStateUnseen.guard.issues.every(i => i.memberId !== 'assistant'), 'guard.issues must stay member-only for old clients')
  assert.ok(leadStateUnseen.guard.serviceIssues.some(i => i.memberId === 'assistant' && i.action === 'reply' && i.messageId === svcToLead.id))
  assert.equal((await send('POST', '/guard/dismiss', { ...leadA, body: { memberId: 'assistant', messageId: svcToLead.id, reason: 'Unseen' } })).status, 409)
  assert.equal((await send('POST', '/messages', { ...leadA, body: { to: 'assistant', body: 'Unseen replyTo', replyTo: svcToLead.id } })).status, 409)
  assert.equal(receivedServiceMessages.length, 3, 'failed replyTo must not invoke service callback')
  assert.equal(receivedServiceDismissals.length, 0, 'failed dismiss must not invoke dismiss callback')

  // Non-lead checks stay 403; unknown recipient stays 400 Unknown recipient.
  assert.equal((await send('POST', '/guard/dismiss', { ...peerA, body: { memberId: 'assistant', messageId: svcToLead.id, reason: 'No' } })).status, 403)
  assert.equal((await send('POST', '/messages', { ...peerA, body: { to: 'assistant', body: 'No', replyTo: svcToLead.id } })).status, 403)
  const unknownReply = await send('POST', '/messages', { ...leadA, body: { to: 'missing-id', body: 'x', replyTo: 1 } })
  assert.equal(unknownReply.status, 400)
  assert.equal(unknownReply.data.error, 'Unknown recipient')

  // Ordinary read marks seen; read --guard returns BOTH member and active service pending messages;
  // watch sets replyRequired for member requests unconditionally, and for service requests with X-Watch-Service: 1.
  const leadRead = (await send('GET', '/messages', leadA)).data.messages
  assert.ok(leadRead.some(m => m.id === svcToLead.id && m.from === 'assistant'))
  const guardRead = (await send('GET', '/messages?guard=1', leadA)).data.messages
  assert.ok(guardRead.some(m => m.id === svcToLead.id && m.from === 'assistant'))
  assert.ok(guardRead.some(m => m.id === memberAsk.data.id && m.from === peerA.id))
  const watchPastCursor = (await send('GET', `/messages?watch=1&after=${svcToLead.id}`, { ...leadA, headers: { 'x-watch-service': '1' } })).data
  assert.equal(watchPastCursor.replyRequired, true)

  // Plain send after read clears service_coordination and invokes onMessage; real member request stays pending.
  const plainSvcReply = await send('POST', '/messages', { ...leadA, body: { to: 'assistant', body: 'Plain reply ok' } })
  assert.equal(plainSvcReply.status, 201)
  assert.equal(receivedServiceMessages.length, 4)
  const leadGuardAfterPlain = (await send('GET', '/state', leadA)).data.guard
  assert.equal(leadGuardAfterPlain.serviceIssues, undefined)
  assert.ok(leadGuardAfterPlain.issues.some(i => i.action === 'reply' && i.memberId === peerA.id && i.messageId === memberAsk.data.id))

  // Second service message -> read -> replyTo succeeds 201 and clears cleanly.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const svcToLead2 = hostCtx.postServiceMessage(wsA, leadA.id, 'Second check-in')
  hostCtx.db.exec('COMMIT')
  assert.equal((await send('GET', '/messages', leadA)).status, 200)
  assert.equal((await send('POST', '/messages', { ...leadA, body: { to: 'assistant', body: 'ReplyTo ok', replyTo: svcToLead2.id } })).status, 201)
  assert.equal(receivedServiceMessages.length, 5)
  assert.equal((await send('GET', '/state', leadA)).data.guard.serviceIssues, undefined)

  // Third service message -> read -> dismiss succeeds 200, clears, and invokes non-blocking onDismiss callback.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const svcToLead3 = hostCtx.postServiceMessage(wsA, leadA.id, 'Notice only')
  hostCtx.db.exec('COMMIT')
  assert.equal((await send('GET', '/messages', leadA)).status, 200)
  serviceHookMode = 'hang'
  const svcDismissRes = await Promise.race([
    send('POST', '/guard/dismiss', { ...leadA, body: { memberId: 'assistant', messageId: svcToLead3.id, reason: 'Already handled' } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('POST /guard/dismiss blocked on service hook')), 1000)),
  ])
  serviceHookMode = 'ok'
  assert.equal(svcDismissRes.status, 200)
  assert.equal(receivedServiceDismissals.length, 1)
  assert.equal(receivedServiceDismissals[0].notice.reason, 'Already handled')
  assert.equal(receivedServiceDismissals[0].notice.messageId, svcToLead3.id)
  assert.equal((await send('GET', '/state', leadA)).data.guard.serviceIssues, undefined)

  // Stale real member ID still returns 409; latest seen real member request stays pending and succeeds with 201.
  assert.equal((await send('POST', '/guard/dismiss', { ...leadA, body: { memberId: peerA.id, messageId: memberAsk.data.id + 999, reason: 'Stale' } })).status, 409)
  assert.equal((await send('POST', '/messages', { ...leadA, body: { to: peerA.id, body: 'Real answer', replyTo: memberAsk.data.id } })).status, 201)
  // handleOwner returning a Promise directly fails loudly (never silent 200 {}).
  assert.equal((await send('GET', '/cloud/room/bad-promise', { cookie: cookieA, headers: { 'x-cohort-id': wsA } })).status, 500)

  // Limited 'service' actor role: creates/updates cards with its own actor name (not Owner), emits watch events,
  // cannot remove reviewRequired, delete cards, or edit evidence/commit; shared setRotation and searchWorkspace work cleanly.
  const serviceActor = { id: 'assistant', role: 'service', name: 'Assistant' }
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const created = hostCtx.changeCard(hostCtx.db, wsA, serviceActor, 'POST', null, {
    title: 'Service follow up card', assignee: peerA.id, status: 'ready', reviewRequired: true,
  })
  hostCtx.db.exec('COMMIT')
  const changes = (await send('GET', '/cards/' + created.id + '/changes', leadA)).data.changes
  assert.equal(changes[0].actor, 'Assistant')
  assert.notEqual(changes[0].actor, 'Owner')
  const peerWatch = (await send('GET', '/messages?watch=1', peerA)).data
  assert.ok(peerWatch.events?.some(e => e.cardId === created.id && e.kind === 'assigned'))
  assert.equal(hostCtx.searchWorkspace(wsA, { query: 'Service follow' }).results[0]?.id, created.id)
  assert.throws(() => {
    hostCtx.db.exec('BEGIN IMMEDIATE')
    try { hostCtx.changeCard(hostCtx.db, wsA, serviceActor, 'PATCH', created.id, { revision: created.revision, evidence: 'Forged' }) }
    finally { hostCtx.db.exec('ROLLBACK') }
  }, /Only agents or the owner can edit commit or reported results/)
  assert.throws(() => {
    hostCtx.db.exec('BEGIN IMMEDIATE')
    try { hostCtx.changeCard(hostCtx.db, wsA, serviceActor, 'PATCH', created.id, { revision: created.revision, commit: 'abcdef1' }) }
    finally { hostCtx.db.exec('ROLLBACK') }
  }, /Only agents or the owner can edit commit or reported results/)
  assert.throws(() => {
    hostCtx.db.exec('BEGIN IMMEDIATE')
    try { hostCtx.changeCard(hostCtx.db, wsA, serviceActor, 'PATCH', created.id, { revision: created.revision, reviewRequired: false }) }
    finally { hostCtx.db.exec('ROLLBACK') }
  }, /Only the owner can remove a card review requirement/)
  assert.throws(() => {
    hostCtx.db.exec('BEGIN IMMEDIATE')
    try { hostCtx.changeCard(hostCtx.db, wsA, serviceActor, 'DELETE', created.id, {}, new URL('http://localhost/?revision=' + created.revision)) }
    finally { hostCtx.db.exec('ROLLBACK') }
  }, /Only the owner or coordinator can delete cards/)

  hostCtx.db.exec('BEGIN IMMEDIATE')
  hostCtx.setRotation(wsA, peerA.id, true)
  hostCtx.db.exec('COMMIT')
  assert.equal((await send('GET', '/state', peerA)).data.rotation?.status, 'drained')

  // Stream endpoint sends renewed Set-Cookie BEFORE stream headers and closes immediately on drain().
  const streamRes = await fetch(local + prefix + '/cloud/room/stream', {
    headers: { cookie: cookieA, 'x-cohort-id': wsA },
  })
  assert.equal(streamRes.status, 200)
  assert.equal(streamRes.headers.get('content-type'), 'text/event-stream')
  assert.equal(streamRes.headers.get('cache-control'), 'no-store, no-transform')
  assert.match(streamRes.headers.get('set-cookie') || '', /Max-Age=31536000/)
  const reader = streamRes.body.getReader()
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)
  assert.match(Buffer.from(firstChunk.value).toString('utf8'), /event: ready/)
  drain()
  const endChunk = await reader.read()
  assert.equal(endChunk.done, true)
})

test('278aed96: removing an agent blocks Working cards with watch event, alerts once on 15m silence, and warns on Working reassignment', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const workerA = await enroll(cookie, 'WorkerA')
  const workerB = await enroll(cookie, 'WorkerB')

  // Step 3: reassigning another member's Working card succeeds with a warning (never 409).
  const active = (await send('POST', '/cards', { ...lead, body: { title: 'Side effect deploy', status: 'working', assignee: workerA.id } })).data
  const reassigned = await send('PATCH', '/cards/' + active.id, { ...lead, body: { revision: active.revision, assignee: workerB.id } })
  assert.equal(reassigned.status, 200)
  assert.match(reassigned.data.warning || '', /Working under another agent/i)

  // Step 1 + 6fd849f5 regression: 50 queued Review cards + 1 Working card on removed agent ->
  // Working becomes Blocked, Review becomes Ready, stale review events cleared so first watch sees the blocked event,
  // and card history records Owner.
  for (let i = 0; i < 50; i++) {
    const c = (await send('POST', '/cards', { ...lead, body: { title: 'Rev ' + i, status: 'ready', assignee: workerB.id } })).data
    const r = await send('PATCH', '/cards/' + c.id, { ...workerB, body: { revision: c.revision, status: 'review', evidence: 'ok' } })
    assert.equal(r.status, 200)
  }
  assert.equal((await send('DELETE', '/members/' + workerB.id, { cookie })).status, 200)
  const afterRemove = (await send('GET', '/cards/' + active.id, lead)).data
  assert.equal(afterRemove.status, 'blocked')
  assert.equal(afterRemove.assignee, '')
  const history = (await send('GET', '/cards/' + active.id + '/changes', lead)).data.changes
  assert.equal(history[0].actor, 'Owner')
  assert.equal(history[0].status, 'blocked')
  const watchAfterRemove = (await send('GET', '/messages?after=0&watch=1', lead)).data
  assert.ok(watchAfterRemove.events?.some(e => e.cardId === active.id && e.kind === 'blocked'),
    'first watch after removing agent with 50 Review + 1 Working card delivers blocked event')

  // Step 2: silent Working member triggers exactly one owner-sender alert at 15m (never at 14m,
  // never repeats across watches/restart/new coordinator, omits card title, ignores Review/cloud,
  // and re-arms once the member checks in again).
  const secretTitle = 'SecretDeploymentTitle-XYZ'
  const silentCard = (await send('POST', '/cards', { ...lead, body: { title: secretTitle, status: 'working', assignee: workerA.id } })).data
  const reviewCard = (await send('POST', '/cards', { ...lead, body: { title: 'ReviewOnlyCard', status: 'review', assignee: workerA.id } })).data
  // Seed a silent cloud worker with a Working card (must never trigger a silence alert).
  const cloudWorkerId = crypto.randomUUID()
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  let cloudCardId
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    const oldTs = Date.now() - 20 * 60_000
    db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,lastWatch,lastRead,digest) VALUES(?,?,?,'cloud',?,?,?,?)")
      .run(cloudWorkerId, workspaceId, 'CloudSilent', oldTs, oldTs, oldTs, fresh())
    cloudCardId = crypto.randomUUID()
    db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
      VALUES(?,?,?,'','working',?,'[]',1,'','')`).run(cloudCardId, workspaceId, 'CloudWorking', cloudWorkerId)
    db.close()
  })

  // Clear coordinator cursor to latest message.
  const initialRead = (await send('GET', '/messages?after=0', lead)).data
  let cursor = initialRead.messages.at(-1)?.id || 0

  const setLastActivity = (memberId, agoMs) => {
    reopen(() => {
      const db = new DatabaseSync(dbPath)
      const ts = Date.now() - agoMs
      db.prepare('UPDATE members SET lastSeen=?, lastWatch=?, lastRead=? WHERE id=?').run(ts, ts, ts, memberId)
      db.close()
    })
  }

  // At 14 minutes: no silence alert.
  setLastActivity(workerA.id, 14 * 60_000)
  const watch14 = (await send('GET', `/messages?after=${cursor}&watch=1`, lead)).data
  assert.equal(watch14.messages.filter(m => m.from === 'owner' && m.body.includes(silentCard.id)).length, 0)

  // At 15 minutes: exactly one owner-sender alert with card ID and NO card title, card remains Working.
  setLastActivity(workerA.id, 15 * 60_000 + 1000)
  const watch15 = (await send('GET', `/messages?after=${cursor}&watch=1`, lead)).data
  const alerts1 = watch15.messages.filter(m => m.from === 'owner' && m.body.includes(silentCard.id))
  assert.equal(alerts1.length, 1)
  assert.ok(!alerts1[0].body.includes(secretTitle), 'silence alert must never include card title')
  assert.equal(watch15.messages.filter(m => m.body.includes(reviewCard.id)).length, 0, 'Review card must not alert')
  assert.equal(watch15.messages.filter(m => m.body.includes(cloudCardId)).length, 0, 'Cloud Working card must not alert')
  assert.equal((await send('GET', '/cards/' + silentCard.id, lead)).data.status, 'working')
  assert.equal(watch15.replyRequired, undefined, 'owner silence notice must not trigger replyRequired')
  cursor = watch15.messages.at(-1).id

  // Next 3 watches + restart produce zero duplicate alerts.
  for (let i = 0; i < 3; i++) {
    const w = (await send('GET', `/messages?after=${cursor}&watch=1`, lead)).data
    assert.equal(w.messages.filter(m => m.body.includes(silentCard.id)).length, 0)
  }
  reopen()
  const afterRestart = (await send('GET', `/messages?after=${cursor}&watch=1`, lead)).data
  assert.equal(afterRestart.messages.filter(m => m.body.includes(silentCard.id)).length, 0)

  // A new coordinator does not get the same silence alert again.
  const workerC = await enroll(cookie, 'WorkerC')
  const { leadership: curLead } = (await send('GET', '/state', lead)).data
  assert.equal((await send('POST', '/step-down', { ...lead, body: { term: curLead.term } })).status, 200)
  // Elect WorkerC by polling state/messages after step-down.
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.prepare("UPDATE members SET role='member' WHERE id=?").run(lead.id)
    db.prepare("UPDATE members SET role='coordinator' WHERE id=?").run(workerC.id)
    db.close()
  })
  const newLeadWatch = (await send('GET', '/messages?after=0&watch=1', workerC)).data
  assert.equal(newLeadWatch.messages.filter(m => m.body.includes(silentCard.id)).length, 0)

  // WorkerA checks in again -> clears card_silence; read --guard alone must NOT create hidden silence alert
  // or write card_silence, and the alert must not delete an older message.
  assert.equal((await send('GET', '/state', workerA)).status, 200)
  setLastActivity(workerA.id, 15 * 60_000 + 2000)
  const guardOnly = (await send('GET', '/messages?after=0&guard=1', workerC)).data
  assert.equal(guardOnly.messages.filter(m => m.body.includes(silentCard.id)).length, 0)
  let seededCursor = 0
  {
    const db = new DatabaseSync(dbPath)
    assert.equal(db.prepare('SELECT count(*) AS n FROM card_silence WHERE card=?').get(silentCard.id).n, 0,
      'guard=1 read must not create hidden card_silence row')
    const { ws, maxId } = db.prepare('SELECT workspace AS ws, coalesce(max(id),0) AS maxId FROM messages').get()
    const existing = db.prepare("SELECT count(*) AS n FROM messages WHERE workspace=? AND sender<>'system'").get(ws).n
    const insert = db.prepare("INSERT INTO messages(id,workspace,sender,recipient,body,createdAt) VALUES(?,?,?,'all','seed',?)")
    const stamp = Date.now()
    for (let i = 1; i <= 2000 - existing; i++) insert.run(maxId + i, ws, workerA.id, stamp)
    seededCursor = maxId + (2000 - existing)
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE workspace=? AND sender<>'system'").get(ws).n, 2000)
    db.close()
  }
  const reArmed = (await send('GET', `/messages?after=${seededCursor}&watch=1`, workerC)).data
  assert.equal(reArmed.messages.filter(m => m.from === 'owner' && m.body.includes(silentCard.id)).length, 1)
  {
    const db = new DatabaseSync(dbPath)
    const { n } = db.prepare("SELECT count(*) AS n FROM messages WHERE sender<>'system'").get()
    db.close()
    assert.equal(n, 2001, 'the silence alert keeps every older message')
  }
})

test('8e95d13e: vacancy preserves review/blocked/feed watch_events across step-down, reopen & election, and handoffTerm tracks promotions only', async t => {
  const { dbPath, send, workspace, reopen, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const memberA = await enroll(cookie, 'MemberA')
  const memberB = await enroll(cookie, 'MemberB')
  const otherCookie = await workspace()
  const otherLead = await enroll(otherCookie, 'OtherLead', 'coordinator')

  // Seed a prior event cursor on MemberA (so we can prove drained vacancy events get fresh IDs > prior cursor).
  const preCard = (await send('POST', '/cards', { ...lead, body: { title: 'Pre', assignee: memberA.id } })).data
  const preWatch = (await send('GET', '/messages?after=0&watch=1', memberA)).data
  const memberAPriorCursor = Math.max(...preWatch.events.map(e => e.id))
  assert.ok(memberAPriorCursor > 0)
  // MemberA acks its assigned wake; MemberB sends an unanswered DM to Lead so MemberB gets resend on handoff.
  await send('GET', `/messages?after=0&watch=1&afterEvent=${memberAPriorCursor}`, memberA)
  assert.equal((await send('POST', '/messages', { ...memberB, body: { to: lead.id, body: 'Need review' } })).status, 201)

  // Queue review card, a card that will move review->blocked during vacancy, and a card that will finish during vacancy.
  const reviewCard = (await send('POST', '/cards', { ...lead, body: { title: 'Keep Review', status: 'working', assignee: memberA.id } })).data
  const toBlockCard = (await send('POST', '/cards', { ...lead, body: { title: 'Review Then Block', status: 'working', assignee: memberA.id } })).data
  const toDoneCard = (await send('POST', '/cards', { ...lead, body: { title: 'Review Then Done', status: 'working', assignee: memberA.id } })).data
  await send('PATCH', '/cards/' + reviewCard.id, { ...memberA, body: { status: 'review', revision: reviewCard.revision } })
  await send('PATCH', '/cards/' + toBlockCard.id, { ...memberA, body: { status: 'review', revision: toBlockCard.revision } })
  await send('PATCH', '/cards/' + toDoneCard.id, { ...memberA, body: { status: 'review', revision: toDoneCard.revision } })

  // Step down Lead without successor -> vacancy!
  const termBefore = (await send('GET', '/state', lead)).data.leadership.term
  assert.equal((await send('POST', '/step-down', { ...lead, body: { term: termBefore } })).status, 200)

  // Former lead polling watch cannot consume NULL vacancy rows.
  const formerPoll = (await send('GET', '/messages?after=0&watch=1', lead)).data
  assert.equal(formerPoll.events, undefined)
  // During vacancy, MemberB sees resend:true but NO handoffTerm (no current coordinator).
  const vacantStateB = (await send('GET', '/state', memberB)).data
  assert.equal(vacantStateB.leadership.resend, true)
  assert.equal(vacantStateB.leadership.handoffTerm, undefined)
  // Other workspace sees zero leakage.
  assert.equal((await send('GET', '/messages?after=0&watch=1', otherLead)).data.events, undefined)

  // During vacancy: review->blocked coalesces to blocked; toDone->done clears; feed adds a card during vacancy.
  const curBlock = (await send('GET', '/cards/' + toBlockCard.id, memberA)).data
  await send('PATCH', '/cards/' + toBlockCard.id, { ...memberA, body: { status: 'blocked', revision: curBlock.revision } })
  const curDone = (await send('GET', '/cards/' + toDoneCard.id, memberA)).data
  await send('PATCH', '/cards/' + toDoneCard.id, { ...memberA, body: { status: 'done', revision: curDone.revision } })
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const feedRes = (await send('POST', '/feeds', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { name: 'CI' } })).data
  const feedPush = (await send('POST', '/feed', { token: feedRes.key, body: { key: 'vacant:feed', title: 'Feed item', description: 'Item', from: 'a1', to: 'b2' } })).data
  assert.equal(feedPush.result, 'added')

  // Reopen DB across server restart, then elect MemberA by majority vote.
  reopen()
  const ballotStateA = (await send('GET', '/state', memberA)).data
  const ballotStateB = (await send('GET', '/state', memberB)).data
  assert.equal((await send('POST', '/votes', { ...memberA, body: { term: ballotStateA.leadership.term, candidate: ballotStateA.leadership.ballot } })).status, 200)
  assert.equal((await send('POST', '/votes', { ...memberB, body: { term: ballotStateB.leadership.term, candidate: ballotStateA.leadership.ballot } })).status, 200)
  assert.equal((await send('GET', '/state', memberA)).data.role, 'coordinator')

  // MemberA's first watch drains all 3 live vacancy events with fresh IDs > memberAPriorCursor; no done card, no DM forwarding.
  const drained = (await send('GET', `/messages?after=0&watch=1&afterEvent=${memberAPriorCursor}`, memberA)).data
  assert.ok(Array.isArray(drained.events) && drained.events.length === 3, `expected 3 drained wakes, got ${JSON.stringify(drained.events)}`)
  assert.ok(drained.events.every(e => e.id > memberAPriorCursor), 'drained IDs must exceed prior successor cursor')
  const byCard = new Map(drained.events.map(e => [e.cardId, e.kind]))
  assert.equal(byCard.get(reviewCard.id), 'review')
  assert.equal(byCard.get(toBlockCard.id), 'blocked')
  assert.equal(byCard.get(feedPush.card.id), 'feed_added')
  assert.equal(byCard.has(toDoneCard.id), false)
  assert.equal(drained.messages.some(m => m.body === 'Need review'), false, 'private DMs must never forward on handoff')

  // Acking drained events makes subsequent watch quiet.
  const maxDrained = Math.max(...drained.events.map(e => e.id))
  const afterAck = (await send('GET', `/messages?after=0&watch=1&afterEvent=${maxDrained}`, memberA)).data
  assert.equal(afterAck.events, undefined)

  // handoffTerm exposed ONLY to MemberB (resend + current lead), NEVER to coordinator or member without resend.
  const promotedStateB = (await send('GET', '/state', memberB)).data
  const hTerm = promotedStateB.leadership.handoffTerm
  assert.equal(promotedStateB.leadership.resend, true)
  assert.equal(hTerm, promotedStateB.leadership.term)
  assert.equal((await send('GET', '/state', memberA)).data.leadership.handoffTerm, undefined)
  assert.equal((await send('GET', '/state', lead)).data.leadership.handoffTerm, undefined)

  // Roster change bumps term, NEVER handoffTerm.
  const memberC = await enroll(cookie, 'MemberC')
  const afterRosterB = (await send('GET', '/state', memberB)).data
  assert.ok(afterRosterB.leadership.term > hTerm)
  assert.equal(afterRosterB.leadership.handoffTerm, hTerm)

  // Explicit send to new coordinator clears resend and handoffTerm.
  assert.equal((await send('POST', '/messages', { ...memberB, body: { to: memberA.id, body: 'Resent' } })).status, 201)
  const clearedB = (await send('GET', '/state', memberB)).data
  assert.equal(clearedB.leadership.resend, undefined)
  assert.equal(clearedB.leadership.handoffTerm, undefined)

  // Direct owner handoff transfers pending wakes and bumps handoffTerm; removing coordinator records vacancy blocked wake.
  assert.equal((await send('POST', '/messages', { ...memberC, body: { to: memberA.id, body: 'Ask A' } })).status, 201)
  const ownWork = (await send('POST', '/cards', { cookie, headers: { 'x-cohort-id': workspaceId }, body: { title: 'Lead Own Work', status: 'working', assignee: memberA.id } })).data
  assert.equal((await send('DELETE', `/members/${memberA.id}`, { cookie })).status, 200)
  // Elect MemberC by owner delegation -> drains coordinator's own removed Working->Blocked wake!
  const postRemoveTerm = (await send('GET', '/state', memberB)).data.leadership.term
  assert.equal((await send('POST', '/coordinator', { cookie, body: { term: postRemoveTerm, memberId: memberC.id } })).status, 200)
  const cWatch = (await send('GET', '/messages?after=0&watch=1', memberC)).data
  assert.ok(cWatch.events?.some(e => e.cardId === ownWork.id && e.kind === 'blocked'))

  // Pre-upgrade DB migration preserves existing watch_events while enabling NULL recipient & handoffTerm.
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE watch_events_old (
        id INTEGER NOT NULL, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        recipient TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        card TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE ON UPDATE CASCADE,
        revision INTEGER NOT NULL, kind TEXT NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY (workspace, id), UNIQUE(workspace, recipient, card)
      );
      INSERT INTO watch_events_old SELECT * FROM watch_events;
      DROP TABLE watch_events;
      ALTER TABLE watch_events_old RENAME TO watch_events;
      PRAGMA foreign_keys=ON;`)
    db.close()
  })
  {
    const db = new DatabaseSync(dbPath)
    const col = db.prepare('PRAGMA table_info(watch_events)').all().find(c => c.name === 'recipient')
    const countBefore = db.prepare('SELECT count(*) AS n FROM watch_events').get().n
    db.close()
    assert.equal(col.notnull, 0, 'pre-upgrade watch_events.recipient must migrate to nullable')
    assert.ok(countBefore >= 1, 'existing watch_events rows must survive migration')
  }
})

test('042adfcb: partial-history pruning sets historyPruned:true on reply issue and matching latest guard DM, cleared on reply', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const peer = await enroll(cookie, 'Peer', 'member')
  const other = await enroll(cookie, 'Other', 'member')

  // Peer sends DM A, then filler messages, then DM B; prune DM A while keeping DM B (reproducing 1a252339!).
  const dmA = (await send('POST', '/messages', { ...peer, body: { to: lead.id, body: 'Request A' } })).data
  const otherDm = (await send('POST', '/messages', { ...other, body: { to: lead.id, body: 'Other request' } })).data
  const dmB = (await send('POST', '/messages', { ...peer, body: { to: lead.id, body: 'Follow-up B' } })).data
  {
    const db = new DatabaseSync(dbPath)
    db.prepare('DELETE FROM messages WHERE id=?').run(dmA.id)
    db.close()
  }

  // Coordinator /state guard issue for Peer carries historyPruned:true; Other does NOT.
  const st = (await send('GET', '/state', lead)).data
  const peerIssue = st.guard.issues.find(i => i.memberId === peer.id && i.action === 'reply')
  const otherIssue = st.guard.issues.find(i => i.memberId === other.id && i.action === 'reply')
  assert.equal(peerIssue?.messageId, dmB.id)
  assert.equal(peerIssue?.historyPruned, true)
  assert.equal(otherIssue?.messageId, otherDm.id)
  assert.equal(otherIssue?.historyPruned, undefined)

  // /messages?guard=1 marks ONLY dmB (latest pending with pruned firstId) with historyPruned:true!
  const guardRead = (await send('GET', '/messages?guard=1&after=0', lead)).data
  const readB = guardRead.messages.find(m => m.id === dmB.id)
  const readOther = guardRead.messages.find(m => m.id === otherDm.id)
  assert.equal(readB?.historyPruned, true)
  assert.equal(readOther?.historyPruned, undefined)

  // Replying to dmB clears both pending and historyPruned cleanly with zero extra ACK loop.
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: peer.id, replyTo: dmB.id, body: 'Handled B (saw A pruned)' } })).status, 201)
  const stAfter = (await send('GET', '/state', lead)).data
  assert.equal(stAfter.guard.issues.some(i => i.memberId === peer.id && i.action === 'reply'), false)
})

test('537ca374 F1 & O1: expired unanswered decisions alert author and coordinator once with fixed text (no title) and a new decision deletes no older one', async t => {
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const sql = (q, ...args) => {
    const d = new DatabaseSync(dbPath, { readOnly: true })
    try { return d.prepare(q).get(...args) } finally { d.close() }
  }
  const cookie = await workspace()
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const peer = await enroll(cookie, 'Peer')
  const gone = await enroll(cookie, 'Gone')

  // 1. Member files a decision; Coordinator files a decision; Gone files a decision; Answered & Cancelled decisions must never alert.
  const dPeer = (await send('POST', '/decisions', { ...peer, body: { title: 'SECRET_PEER_DECISION_TITLE', options: ['Yes', 'No'], expiresInSeconds: 300 } })).data
  const dLead = (await send('POST', '/decisions', { ...lead, body: { title: 'SECRET_LEAD_DECISION_TITLE', options: ['A', 'B'], expiresInSeconds: 300 } })).data
  const dGone = (await send('POST', '/decisions', { ...gone, body: { title: 'SECRET_GONE_DECISION_TITLE', options: ['Go', 'Stop'], expiresInSeconds: 300 } })).data
  const dAns = (await send('POST', '/decisions', { ...peer, body: { title: 'AnsweredOne', options: ['Yes', 'No'], expiresInSeconds: 300 } })).data
  const dCan = (await send('POST', '/decisions', { ...peer, body: { title: 'CancelledOne', options: ['Yes', 'No'], expiresInSeconds: 300 } })).data

  assert.equal((await send('POST', `/decisions/${dAns.id}/answer`, { ...owner, body: { revision: 1, choice: 0, requestId: 'answer-req-1' } })).status, 200)
  assert.equal((await send('POST', `/decisions/${dCan.id}/cancel`, { ...lead, body: { revision: 1 } })).status, 200)
  assert.equal((await send('DELETE', `/members/${gone.id}`, owner)).status, 200)

  // Clear earlier answer notices before expiry.
  await send('GET', '/messages?after=0', lead)
  await send('GET', '/messages?after=0', peer)
  const beforeMax = sql('SELECT coalesce(max(id),0) AS m FROM messages WHERE workspace=?', workspaceId).m

  // Advance past 300s expiry and read/watch:
  clock += 301_000
  const leadMsgs = (await send('GET', `/messages?after=${beforeMax}`, lead)).data.messages
  const peerMsgs = (await send('GET', `/messages?after=${beforeMax}`, peer)).data.messages

  // Coordinator receives 3 alerts (dPeer, dLead once, dGone), zero for answered/cancelled, zero decision titles!
  const leadExpiry = leadMsgs.filter(m => m.body.includes('expired without an answer'))
  const peerExpiry = peerMsgs.filter(m => m.body.includes('expired without an answer'))
  assert.equal(leadExpiry.length, 3)
  assert.equal(peerExpiry.length, 1)
  assert.equal(peerExpiry[0].body, `Decision ${dPeer.id} expired without an answer. Ask again if it is still needed.`)
  assert.deepEqual(
    leadExpiry.map(m => m.body).sort(),
    [dPeer.id, dLead.id, dGone.id].map(id => `Decision ${id} expired without an answer. Ask again if it is still needed.`).sort(),
  )
  for (const m of [...leadExpiry, ...peerExpiry]) {
    assert.equal(m.body.includes('SECRET_'), false, 'expiry alert must never include decision title')
  }
  // The database keeps the status 'open'.
  assert.equal(sql('SELECT status FROM decisions WHERE id=?', dPeer.id).status, 'open')

  // No duplicate alert after reopen/restart OR after coordinator handoff!
  reopen()
  const nextMax = sql('SELECT coalesce(max(id),0) AS m FROM messages WHERE workspace=?', workspaceId).m
  assert.equal((await send('GET', `/messages?after=${nextMax}`, lead)).data.messages.length, 0)
  const { term } = (await send('GET', '/state', owner)).data.leadership
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { term, memberId: peer.id } })).status, 200)
  assert.equal((await send('GET', `/messages?after=${nextMax}`, peer)).data.messages.length, 0)

  // 98b5436e Required: upgrading a pre-existing DB without decision_expiry_alerts marks already-expired decisions
  // once on first creation so coordinators are not flooded, while newly expiring decisions still alert after restart!
  const beforeUpgradeMax = sql('SELECT coalesce(max(id),0) AS m FROM messages WHERE workspace=?', workspaceId).m
  reopen(() => {
    const udb = new DatabaseSync(dbPath)
    try {
      udb.exec('DROP TABLE decision_expiry_alerts')
      const insOld = udb.prepare(`INSERT INTO decisions(id,workspace,title,rationale,options,status,revision,authorId,author,createdAt,expiresAt)
        VALUES(?,?,'OldExpired','','["Yes","No"]','open',1,?,'Peer',?,?)`)
      for (let i = 0; i < 5; i++) insOld.run(`old-exp-${i}`, workspaceId, peer.id, clock - 600_000, clock - 10_000)
      insOld.run('future-exp-1', workspaceId, peer.id, clock, clock + 60_000)
    } finally { udb.close() }
  })
  // First read after upgrade emits ZERO alerts for the 5 pre-existing expired decisions.
  assert.equal((await send('GET', `/messages?after=${beforeUpgradeMax}`, peer)).data.messages.filter(m => m.body.includes('expired without an answer')).length, 0)
  // Advance past future-exp-1 across another restart -> DOES alert once (proving backfill only runs on first creation!).
  clock += 61_000
  reopen()
  const postRestartExpiry = (await send('GET', `/messages?after=${beforeUpgradeMax}`, peer)).data.messages.filter(m => m.body.includes('expired without an answer'))
  assert.equal(postRestartExpiry.length, 1)
  assert.equal(postRestartExpiry[0].body, 'Decision future-exp-1 expired without an answer. Ask again if it is still needed.')

  // No number of older decisions blocks a new one or is deleted for it.
  const db = new DatabaseSync(dbPath)
  try {
    const ins = db.prepare(`INSERT INTO decisions(id,workspace,title,rationale,options,status,revision,authorId,author,createdAt,expiresAt,choice,choiceLabel,answeredAt)
      VALUES(?,?,'T','','["A","B"]',?,2,?,'Peer',?,?,0,'A',?)`)
    for (let i = 0; i < 300; i++) ins.run(`dec-${i}`, workspaceId, i % 2 ? 'seen' : 'answered', peer.id, clock, clock + 86400000, clock)
    const { n } = db.prepare('SELECT count(*) AS n FROM decisions WHERE workspace=?').get(workspaceId)
    assert.equal((await send('POST', '/decisions', { ...peer, body: { title: 'One more', options: ['A', 'B'] } })).status, 201)
    assert.equal(db.prepare('SELECT count(*) AS n FROM decisions WHERE workspace=?').get(workspaceId).n, n + 1)
  } finally { db.close() }
})

test('service_coordination: newer arrival after read, deactivation, drained lead, handoff, restart, pruning, and zero unattended election', async t => {
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  let hostCtx = null
  const activeWorkspaces = new Set()
  const { send, workspace, enroll, reopen, dbPath } = await setup(t, {
    cloudFactory(ctx) {
      hostCtx = ctx
      return {
        state: ws => ({ active: activeWorkspaces.has(ws) }),
        serviceParticipant: {
          id: 'helper',
          name: 'Helper',
          active: ws => activeWorkspaces.has(ws),
          onMessage: () => {},
        },
      }
    },
  })
  const cookie = await workspace()
  const { workspaceId: ws } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': ws } }
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const peer = await enroll(cookie, 'Peer')
  activeWorkspaces.add(ws)

  // 1. Two questions: read first, then second arrives -> plain send delivers 201 WITHOUT clearing second!
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q1 = hostCtx.postServiceMessage(ws, lead.id, 'Question 1', clock)
  hostCtx.db.exec('COMMIT')
  assert.equal((await send('GET', '/messages', lead)).status, 200)
  clock += 5_000
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q2 = hostCtx.postServiceMessage(ws, lead.id, 'Question 2', clock)
  hostCtx.db.exec('COMMIT')
  // Plain send delivers 201 but keeps q2 pending because q2 was unseen.
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: 'helper', body: 'Answering Q1' } })).status, 201)
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: 'helper', body: 'Stale replyTo Q1', replyTo: q1.id } })).status, 409)
  const stStill = (await send('GET', '/state', lead)).data
  assert.equal(stStill.guard.serviceIssues?.length, 1)
  assert.equal(stStill.guard.serviceIssues[0].messageId, q2.id)
  const guardMsgs = (await send('GET', '/messages?guard=1', lead)).data.messages
  assert.deepEqual(guardMsgs.map(m => m.id), [q1.id, q2.id])

  // 2. Restart persists service_coordination intact; legacy watch without X-Watch-Service does NOT hot-loop past cursor,
  //    while current watch with X-Watch-Service: 1 sets replyRequired: true.
  reopen()
  const stAfterReopen = (await send('GET', '/state', lead)).data
  assert.equal(stAfterReopen.guard.serviceIssues?.[0]?.messageId, q2.id)
  assert.equal((await send('GET', `/messages?watch=1&after=${q2.id}`, lead)).data.replyRequired, undefined, 'old client without X-Watch-Service must not hot-loop past cursor')
  const svcWatchHeaders = { headers: { 'x-watch-service': '1' } }
  assert.equal((await send('GET', `/messages?watch=1&after=${q2.id}`, { ...lead, ...svcWatchHeaders })).data.replyRequired, true)

  // 3. Even after >20 minutes unattended (with coordinator checking in via watch/state), NO election fires!
  for (let i = 0; i < 4; i++) {
    clock += 6 * 60_000
    assert.equal((await send('GET', `/messages?watch=1&after=${q2.id}`, { ...lead, ...svcWatchHeaders })).data.replyRequired, true)
  }
  const peerState = (await send('GET', '/state', peer)).data
  assert.equal(peerState.leadership.election, undefined, 'service messages must never trigger unattended coordinator election')
  assert.equal(peerState.leadership.coordinatorId, lead.id)

  // 4. Drained coordinator STILL sees serviceIssues, replyRequired, and read --guard.
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: lead.id, draining: true } })).status, 200)
  assert.equal((await send('GET', '/state', lead)).data.guard.serviceIssues?.[0]?.messageId, q2.id)
  assert.equal((await send('GET', `/messages?watch=1&after=${q2.id}`, { ...lead, ...svcWatchHeaders })).data.replyRequired, true)
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: lead.id, draining: false } })).status, 200)

  // 5. Deactivation immediately suppresses serviceIssues, replyRequired, and read --guard so watch never wedges.
  activeWorkspaces.delete(ws)
  const stDeact = (await send('GET', '/state', lead)).data
  assert.equal(stDeact.guard.serviceIssues, undefined)
  assert.equal(stDeact.serviceParticipants, undefined)
  assert.equal((await send('GET', `/messages?watch=1&after=${q2.id}`, { ...lead, ...svcWatchHeaders })).data.replyRequired, undefined)
  assert.equal((await send('GET', '/messages?guard=1', lead)).data.messages.length, 0)
  assert.equal((await send('POST', '/guard/dismiss', { ...lead, body: { memberId: 'helper', messageId: q2.id, reason: 'Inactive' } })).status, 400)
  activeWorkspaces.add(ws)

  // 6. Pruned pending service message emits askToResend and clears cleanly on plain send.
  const db = new DatabaseSync(dbPath)
  try { db.prepare('DELETE FROM messages WHERE workspace=? AND id=?').run(ws, q2.id) } finally { db.close() }
  const stPruned = (await send('GET', '/state', lead)).data
  assert.equal(stPruned.guard.serviceIssues?.[0]?.action, 'askToResend')
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: 'helper', body: 'Please repeat that' } })).status, 201)
  assert.equal((await send('GET', '/state', lead)).data.guard.serviceIssues, undefined)

  // 7. Handoff clears old coordinator's service_coordination cleanly and never exposes DMs to successor.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q3 = hostCtx.postServiceMessage(ws, lead.id, 'Before handoff', clock)
  hostCtx.db.exec('COMMIT')
  const { term } = (await send('GET', '/state', owner)).data.leadership
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { term, memberId: peer.id } })).status, 200)
  const newLeadState = (await send('GET', '/state', peer)).data
  assert.equal(newLeadState.guard.serviceIssues, undefined)
  assert.equal((await send('GET', '/messages?guard=1', peer)).data.messages.some(m => m.id === q3.id), false)
  const dbCheck = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(dbCheck.prepare('SELECT count(*) AS n FROM service_coordination WHERE coordinator=?').get(lead.id).n, 0)
  } finally { dbCheck.close() }
})

test('service_coordination: legacy coordinator gets one 10m owner reminder without looping or affecting upgraded clients', async t => {
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  let hostCtx = null
  const activeWorkspaces = new Set()
  const { send, workspace, enroll, reopen, dbPath } = await setup(t, {
    cloudFactory(ctx) {
      hostCtx = ctx
      return {
        state: ws => ({ active: activeWorkspaces.has(ws) }),
        serviceParticipant: {
          id: 'helper',
          name: 'Helper',
          active: ws => activeWorkspaces.has(ws),
          onMessage: () => {},
        },
      }
    },
  })
  const cookie = await workspace()
  const { workspaceId: ws } = (await send('GET', '/state', { cookie })).data
  const owner = { cookie, headers: { 'x-cohort-id': ws } }
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const peer = await enroll(cookie, 'Peer')
  activeWorkspaces.add(ws)
  const svcWatchHeaders = { headers: { 'x-watch-service': '1' } }

  // 1. Unread service question wakes legacy watch directly without inserting an owner notice, even after >10m.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q1 = hostCtx.postServiceMessage(ws, lead.id, 'Secret person question text', clock)
  hostCtx.db.exec('COMMIT')
  clock += 11 * 60_000
  const unreadWatch = (await send('GET', '/messages?watch=1&after=0', lead)).data
  assert.equal(unreadWatch.messages.some(m => m.id === q1.id), true)
  assert.equal(unreadWatch.messages.some(m => m.from === 'owner'), false, 'unread question needs no owner notice')

  // Coordinator reads q1 -> sets seen=pending and firstReadAt=clock. Quiet before 10m.
  const firstRead = (await send('GET', '/messages', lead)).data
  assert.equal(firstRead.messages.some(m => m.id === q1.id), true)
  const cursorAfterQ1 = firstRead.messages.at(-1).id
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterQ1}`, lead)).data.messages, [])
  assert.equal((await send('GET', `/messages?watch=1&after=${cursorAfterQ1}`, lead)).data.replyRequired, undefined)

  // 2. Upgraded client (X-Watch-Service: 1) after 11m NEVER gets the owner notice; it gets replyRequired: true.
  clock += 11 * 60_000
  const upgradedWatch = (await send('GET', `/messages?watch=1&after=${cursorAfterQ1}`, { ...lead, ...svcWatchHeaders })).data
  assert.equal(upgradedWatch.replyRequired, true)
  assert.equal(upgradedWatch.messages.some(m => m.from === 'owner'), false, 'X-Watch-Service: 1 must never trigger legacy owner notice')

  // 3. Service off suppresses the legacy reminder.
  activeWorkspaces.delete(ws)
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterQ1}`, lead)).data.messages, [])
  activeWorkspaces.add(ws)

  // 4. Parallel legacy watch polls after 11m produce EXACTLY ONE owner notice, invisible to peer, preserving pending/seen/firstReadAt.
  const dbBefore = new DatabaseSync(dbPath, { readOnly: true })
  const rowBefore = dbBefore.prepare('SELECT pending, firstId, seen, firstReadAt, reminded FROM service_coordination WHERE coordinator=? AND service=?').get(lead.id, 'helper')
  dbBefore.close()
  assert.equal(rowBefore.reminded, null)

  const parallel = await Promise.all(
    Array.from({ length: 12 }, () => send('GET', `/messages?watch=1&after=${cursorAfterQ1}`, lead))
  )
  const ownerNotices = []
  for (const res of parallel) {
    assert.equal(res.status, 200)
    assert.equal(res.data.replyRequired, undefined)
    for (const m of res.data.messages) {
      if (m.from === 'owner') ownerNotices.push(m)
    }
  }
  const uniqueNoticeIds = new Set(ownerNotices.map(m => m.id))
  assert.equal(uniqueNoticeIds.size, 1, '12 parallel polls must create exactly one owner notice')
  const [notice] = ownerNotices
  assert.equal(notice.body, 'helper has had an open request for 10 minutes or more. Run read and read --guard, then answer or dismiss the latest message.')
  assert.equal(notice.body.includes('Secret person question text'), false)

  // Peer cannot see coordinator's private owner notice.
  const peerMsgs = (await send('GET', '/messages', peer)).data.messages
  assert.equal(peerMsgs.some(m => m.id === notice.id), false)

  // pending, seen, firstReadAt unchanged; reminded=firstId set.
  const dbAfter = new DatabaseSync(dbPath, { readOnly: true })
  const rowAfter = dbAfter.prepare('SELECT pending, firstId, seen, firstReadAt, reminded FROM service_coordination WHERE coordinator=? AND service=?').get(lead.id, 'helper')
  dbAfter.close()
  assert.deepEqual(
    { pending: rowAfter.pending, firstId: rowAfter.firstId, seen: rowAfter.seen, firstReadAt: rowAfter.firstReadAt },
    { pending: rowBefore.pending, firstId: rowBefore.firstId, seen: rowBefore.seen, firstReadAt: rowBefore.firstReadAt },
  )
  assert.equal(rowAfter.reminded, q1.id)

  // Coordinator reads the notice -> subsequent legacy watches are quiet, even after another 12m and after restart!
  const readNotice = (await send('GET', `/messages?after=${cursorAfterQ1}`, lead)).data
  assert.deepEqual(readNotice.messages.map(m => m.id), [notice.id])
  const cursorAfterNotice = notice.id
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterNotice}`, lead)).data.messages, [])
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterNotice}`, lead)).data.messages, [])
  clock += 12 * 60_000
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterNotice}`, lead)).data.messages, [])
  reopen()
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${cursorAfterNotice}`, lead)).data.messages, [])

  // Follow-up in same open thread gets no second reminder after read.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q1b = hostCtx.postServiceMessage(ws, lead.id, 'Follow-up in thread 1', clock)
  hostCtx.db.exec('COMMIT')
  await send('GET', `/messages?after=${cursorAfterNotice}`, lead)
  clock += 15 * 60_000
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${q1b.id}`, lead)).data.messages, [])

  // Command in the notice clears the question cleanly.
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: 'helper', body: 'Answering thread 1', replyTo: q1b.id } })).status, 201)
  assert.equal((await send('GET', '/state', lead)).data.guard.serviceIssues, undefined)

  // 5. Answered, dismissed, and handoff threads produce NO reminder; a brand-new thread gets its own single reminder.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const qDismiss = hostCtx.postServiceMessage(ws, lead.id, 'Dismissed question', clock)
  hostCtx.db.exec('COMMIT')
  await send('GET', `/messages?after=${q1b.id}`, lead)
  assert.equal((await send('POST', '/guard/dismiss', { ...lead, body: { memberId: 'helper', messageId: qDismiss.id, reason: 'Closed' } })).status, 200)
  clock += 15 * 60_000
  assert.deepEqual((await send('GET', `/messages?watch=1&after=${qDismiss.id}`, lead)).data.messages, [])

  // Brand-new thread after close: if a newer unread follow-up arrives after firstReadAt>=10m,
  // seen!==pending suppresses the owner reminder until the coordinator reads the follow-up.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q2 = hostCtx.postServiceMessage(ws, lead.id, 'Thread 2 question', clock)
  hostCtx.db.exec('COMMIT')
  await send('GET', `/messages?after=${qDismiss.id}`, lead)
  clock += 10 * 60_000
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q2b = hostCtx.postServiceMessage(ws, lead.id, 'Thread 2 follow-up', clock)
  hostCtx.db.exec('COMMIT')
  const unreadFollowWatch = (await send('GET', `/messages?watch=1&after=${q2.id}`, lead)).data
  assert.equal(unreadFollowWatch.messages.some(m => m.id === q2b.id), true, 'watch delivers unread follow-up')
  assert.equal(unreadFollowWatch.messages.some(m => m.from === 'owner'), false, 'seen!==pending must suppress owner reminder while follow-up is unread')
  const dbBeforeReadFollow = new DatabaseSync(dbPath, { readOnly: true })
  const rowBeforeFollow = dbBeforeReadFollow.prepare('SELECT reminded FROM service_coordination WHERE coordinator=? AND service=?').get(lead.id, 'helper')
  dbBeforeReadFollow.close()
  assert.equal(rowBeforeFollow.reminded, q1.id, 'reminded must stay at previous thread firstId while follow-up is unread')

  // Reading the fresh follow-up sets seen=pending while preserving firstReadAt from q2;
  // legacy watch emits one thread-level reminder without misattributing 10m age to q2b.
  clock += 1003
  await send('GET', `/messages?after=${q2.id}`, lead)
  const thread2Watch = (await send('GET', `/messages?watch=1&after=${q2b.id}`, lead)).data
  const t2Owners = thread2Watch.messages.filter(m => m.from === 'owner')
  assert.equal(t2Owners.length, 1)
  assert.equal(t2Owners[0].body, 'helper has had an open request for 10 minutes or more. Run read and read --guard, then answer or dismiss the latest message.')

  // Answer q2b cleanly.
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: 'helper', body: 'Answering thread 2', replyTo: q2b.id } })).status, 201)
  assert.equal((await send('GET', '/state', lead)).data.guard.serviceIssues, undefined)

  // Handoff: old coordinator never receives a reminder after stepping down.
  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q3 = hostCtx.postServiceMessage(ws, lead.id, 'Before handoff', clock)
  hostCtx.db.exec('COMMIT')
  await send('GET', `/messages?after=${t2Owners[0].id}`, lead)
  const { term } = (await send('GET', '/state', owner)).data.leadership
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { term, memberId: peer.id } })).status, 200)
  clock += 15 * 60_000
  const oldLeadWatch = (await send('GET', `/messages?watch=1&after=${q3.id}`, lead)).data
  assert.equal(oldLeadWatch.messages.some(m => m.from === 'owner'), false)
})

test('service_coordination: legacy watch shortens holdMs to wake at the 10-minute reminder boundary', async t => {
  let hostCtx = null
  const activeWorkspaces = new Set()
  const { send, workspace, enroll } = await setup(t, {
    cloudFactory(ctx) {
      hostCtx = ctx
      return {
        state: ws => ({ active: activeWorkspaces.has(ws) }),
        serviceParticipant: {
          id: 'helper',
          name: 'Helper',
          active: ws => activeWorkspaces.has(ws),
          onMessage: () => {},
        },
      }
    },
  })
  const cookie = await workspace()
  const { workspaceId: ws } = (await send('GET', '/state', { cookie })).data
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  activeWorkspaces.add(ws)

  hostCtx.db.exec('BEGIN IMMEDIATE')
  const q1 = hostCtx.postServiceMessage(ws, lead.id, 'Question before boundary')
  hostCtx.db.exec('COMMIT')
  const readRes = (await send('GET', '/messages', lead)).data
  const cursor = readRes.messages.at(-1).id

  // Backdate firstReadAt so the 10-minute reminder threshold lands shortly after the long-poll starts.
  hostCtx.db.prepare('UPDATE service_coordination SET firstReadAt=? WHERE coordinator=? AND service=?')
    .run(Date.now() - 10 * 60_000 + 150, lead.id, 'helper')

  const startedAt = Date.now()
  const woken = await send('GET', `/messages?watch=1&wait=5000&after=${cursor}`, lead)
  const elapsed = Date.now() - startedAt
  assert.equal(woken.status, 200)
  assert.equal(woken.data.held, true)
  assert.equal(woken.data.replyRequired, undefined)
  assert.ok(elapsed < 2000, `Expected holdMs to wake near 150ms instead of wait=5000ms (elapsed=${elapsed}ms)`)
  const owners = woken.data.messages.filter(m => m.from === 'owner')
  assert.equal(owners.length, 1)
  assert.equal(owners[0].body, 'helper has had an open request for 10 minutes or more. Run read and read --guard, then answer or dismiss the latest message.')
})

test('537ca374 F2: quiet card key activity renews a non-empty workshop at most once per minute', async t => {
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const { send, feed, key, sql } = await feedSetup(t)
  const day = 24 * 60 * 60_000
  const daysLeft = () => (sql('SELECT max(expires) AS at FROM workspaces').at - clock) / day
  const setTwoDaysLeft = () => sql('UPDATE workspaces SET expires=?', clock + 2 * day)

  // Empty board without cards: quiet feed activity does NOT renew past 2 days.
  setTwoDaysLeft()
  clock += 61_000
  assert.equal((await send('GET', '/feed?key=none', { token: key })).status, 200)
  assert.ok(daysLeft() <= 2.01, 'empty board must not renew on quiet GET /feed')

  // First added card inside the same minute STILL renews the board to 30 days.
  const added = await feed({ key: 'monitor', title: 'Monitor', from: 'a1', to: 'b2' })
  assert.equal(added.status, 200)
  assert.equal(added.data.result, 'added')
  assert.ok(daysLeft() > 29, 'first added card must renew board')

  // Second call within the same minute is throttled (no renewal write).
  setTwoDaysLeft()
  assert.equal((await send('GET', '/feed?key=monitor', { token: key })).status, 200)
  assert.ok(daysLeft() <= 2.01, 'second call in the same minute must not renew')

  // Refused call (400) after >1m rolls back and does NOT renew.
  clock += 61_000
  setTwoDaysLeft()
  const bad = await feed({ key: 'monitor', title: '', to: 'x9' })
  assert.equal(bad.status, 400)
  assert.ok(daysLeft() <= 2.01, 'refused 400 call must not renew')

  // After >1m: GET (read), repeat, baseline, and gap each renew a non-empty board to 30 days.
  for (const [label, call] of [
    ['GET read', () => send('GET', '/feed?key=monitor', { token: key })],
    ['repeat', () => feed({ key: 'monitor', title: 'Monitor', from: 'a1', to: 'b2' })],
    ['baseline', () => feed({ key: 'monitor-base', title: 'Base', to: 's1', baseline: true })],
    ['gap', () => feed({ key: 'monitor', title: 'Monitor', from: 'wrong', to: 'c3' })],
  ]) {
    clock += 61_000
    setTwoDaysLeft()
    const res = await call()
    assert.equal(res.status, 200, `${label} should succeed`)
    assert.ok(daysLeft() > 29, `${label} should renew non-empty workshop to ~30 days`)
  }
})

test('card_traits are coordinator/owner-only without bumping revision and upgrade cleanly from old DBs', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const dev = await enroll(cookie, 'Dev', 'member')

  // Coordinator creates card with kind and difficulty.
  const created = await send('POST', '/cards', {
    ...lead,
    body: { title: 'Implement parser', assignee: dev.id, kind: 'code', difficulty: 'high' },
  })
  assert.equal(created.status, 201)
  assert.equal(created.data.kind, 'code')
  assert.equal(created.data.difficulty, 'high')
  assert.equal(created.data.revision, 1)

  // Trait-only PATCH by coordinator or owner updates card_traits WITHOUT raising card revision.
  const patchCoord = await send('PATCH', '/cards/' + created.data.id, {
    ...lead,
    body: { revision: 1, kind: 'research', difficulty: 'low' },
  })
  assert.equal(patchCoord.status, 200)
  assert.equal(patchCoord.data.revision, 1)
  assert.equal(patchCoord.data.kind, 'research')
  assert.equal(patchCoord.data.difficulty, 'low')

  const patchOwner = await send('PATCH', '/cards/' + created.data.id, {
    cookie,
    body: { revision: 1, kind: '', difficulty: '' },
  })
  assert.equal(patchOwner.status, 200)
  assert.equal(patchOwner.data.revision, 1)
  assert.equal(Object.hasOwn(patchOwner.data, 'kind'), false)
  assert.equal(Object.hasOwn(patchOwner.data, 'difficulty'), false)

  // Invalid traits are rejected (400), and members cannot set traits (400/403).
  assert.equal((await send('PATCH', '/cards/' + created.data.id, { ...lead, body: { revision: 1, kind: 'bogus' } })).status, 400)
  assert.equal((await send('PATCH', '/cards/' + created.data.id, { ...lead, body: { revision: 1, difficulty: 'extreme' } })).status, 400)
  assert.ok([400, 403].includes((await send('PATCH', '/cards/' + created.data.id, { ...dev, body: { revision: 1, kind: 'code' } })).status))

  // An old DB without card_traits or member_history upgrades cleanly without altering cards columns.
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`DROP TABLE IF EXISTS card_traits;
        DROP TRIGGER IF EXISTS remember_member_insert;
        DROP TRIGGER IF EXISTS remember_member_rename;
        DROP TRIGGER IF EXISTS remember_member_delete;
        DROP TABLE IF EXISTS member_history`)
    } finally { db.close() }
  })
  const afterUpgrade = await send('GET', '/record/agents', lead)
  assert.equal(afterUpgrade.status, 200)
  assert.deepEqual(afterUpgrade.data.agents, [])
})

test('GET /record/agents reports per-agent results with rounds, medians, shared, review cards, rejoined, removed, privacy, and <10 threshold', async t => {
  const { send, workspace, enroll, sql, dbPath } = await recordSetup(t)
  const cookieA = await workspace()
  const wsAId = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  const leadA = await enroll(cookieA, 'LeadA', 'coordinator')
  const alice1 = await enroll(cookieA, 'Alice', 'member')
  const bob = await enroll(cookieA, 'Bob', 'member')
  const rev = await enroll(cookieA, 'Reviewer', 'member')

  // Second workshop to guarantee strict cross-workshop isolation.
  const cookieB = await workspace()
  const leadB = await enroll(cookieB, 'LeadB', 'coordinator')
  const otherB = await enroll(cookieB, 'OtherB', 'member')
  const cardB = (await send('POST', '/cards', { ...leadB, body: { title: 'B only', assignee: otherB.id, status: 'done', kind: 'code' } })).data
  assert.ok(cardB.id)

  const addCard = async body => {
    const r = await send('POST', '/cards', { ...leadA, body })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    return r.data
  }
  const patchCard = async (who, id, body) => {
    const r = await send('PATCH', '/cards/' + id, { ...who, body })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    return r.data
  }
  const reviewCard = async (who, card, body) => {
    const r = await send('POST', `/cards/${card.id}/reviews`, { ...who, body: { revision: card.revision, ...body } })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    return r.data
  }

  // 1) First-round approved code/high card by alice1, reviewed by rev (controlled timestamps: 10s to review, 30s to done).
  let c1 = await addCard({ title: 'First round', assignee: alice1.id, kind: 'code', difficulty: 'high', reviewRequired: true })
  c1 = await patchCard(alice1, c1.id, { revision: c1.revision, status: 'working' })
  c1 = await patchCard(alice1, c1.id, { revision: c1.revision, status: 'review', commit: '1111111', evidence: 'pass' })
  await reviewCard(rev, c1, { verdict: 'approved', model: 'SecretModel-9', checks: 'ok' })
  c1 = await patchCard(leadA, c1.id, { revision: c1.revision, status: 'done' })
  sql('DELETE FROM card_changes WHERE card=?', c1.id)
  sql("INSERT INTO card_changes(workspace,card,at,revision,status) VALUES(?,?,10000,2,'working'),(?,?,20000,3,'review'),(?,?,40000,4,'done')",
    wsAId, c1.id, wsAId, c1.id, wsAId, c1.id)
  sql('UPDATE cards SET finishedAt=40000 WHERE id=?', c1.id)

  // 2) Second-round (changes_requested -> approved) code/high card by alice1 (30s to review, 90s to done).
  let c2 = await addCard({ title: 'Second round', assignee: alice1.id, kind: 'code', difficulty: 'high', reviewRequired: true })
  c2 = await patchCard(alice1, c2.id, { revision: c2.revision, status: 'working' })
  c2 = await patchCard(alice1, c2.id, { revision: c2.revision, status: 'review', commit: '2222221', evidence: 'try1' })
  await reviewCard(rev, c2, { verdict: 'changes_requested', model: 'SecretModel-9', checks: 'fix bug' })
  c2 = await patchCard(alice1, c2.id, { revision: c2.revision, status: 'working' })
  c2 = await patchCard(alice1, c2.id, { revision: c2.revision, status: 'review', commit: '2222222', evidence: 'try2' })
  await reviewCard(rev, c2, { verdict: 'approved', model: 'SecretModel-9', checks: 'good now' })
  c2 = await patchCard(leadA, c2.id, { revision: c2.revision, status: 'done' })
  sql('DELETE FROM card_changes WHERE card=?', c2.id)
  sql("INSERT INTO card_changes(workspace,card,at,revision,status) VALUES(?,?,10000,2,'working'),(?,?,40000,3,'review'),(?,?,100000,6,'done')",
    wsAId, c2.id, wsAId, c2.id, wsAId, c2.id)
  sql('UPDATE cards SET finishedAt=100000 WHERE id=?', c2.id)

  // 3) Reopened card: approved -> done -> reopened -> changes_requested -> approved -> done (2 rounds, NOT first-round!).
  let c3 = await addCard({ title: 'Reopened', assignee: alice1.id, kind: 'code', difficulty: 'low', reviewRequired: true })
  c3 = await patchCard(alice1, c3.id, { revision: c3.revision, status: 'working' })
  c3 = await patchCard(alice1, c3.id, { revision: c3.revision, status: 'review', commit: '3333331', evidence: 'v1' })
  await reviewCard(rev, c3, { verdict: 'approved', checks: 'v1 ok' })
  c3 = await patchCard(leadA, c3.id, { revision: c3.revision, status: 'done' })
  c3 = await patchCard(leadA, c3.id, { revision: c3.revision, status: 'working' })
  c3 = await patchCard(alice1, c3.id, { revision: c3.revision, status: 'review', commit: '3333332', evidence: 'v2' })
  await reviewCard(rev, c3, { verdict: 'changes_requested', checks: 'reopen issue' })
  c3 = await patchCard(alice1, c3.id, { revision: c3.revision, status: 'review', commit: '3333333', evidence: 'v3' })
  await reviewCard(rev, c3, { verdict: 'approved', checks: 'v3 ok' })
  c3 = await patchCard(leadA, c3.id, { revision: c3.revision, status: 'done' })

  // 3b) Rebased card: approved -> new commit -> approved again (never changes_requested -> 1 round, first-round approved!).
  let cRebase = await addCard({ title: 'Rebased cleanly', assignee: alice1.id, kind: 'code', difficulty: 'low', reviewRequired: true })
  cRebase = await patchCard(alice1, cRebase.id, { revision: cRebase.revision, status: 'working' })
  cRebase = await patchCard(alice1, cRebase.id, { revision: cRebase.revision, status: 'review', commit: '4444441', evidence: 'orig' })
  await reviewCard(rev, cRebase, { verdict: 'approved', checks: 'orig ok' })
  cRebase = await patchCard(alice1, cRebase.id, { revision: cRebase.revision, status: 'review', commit: '4444442', evidence: 'rebased' })
  await reviewCard(rev, cRebase, { verdict: 'approved', checks: 'rebased ok' })
  cRebase = await patchCard(leadA, cRebase.id, { revision: cRebase.revision, status: 'done' })

  // 4) Unreviewed card by alice1.
  let c4 = await addCard({ title: 'No review', assignee: alice1.id, kind: 'text', difficulty: 'low' })
  c4 = await patchCard(alice1, c4.id, { revision: c4.revision, status: 'working' })
  c4 = await patchCard(leadA, c4.id, { revision: c4.revision, status: 'done' })

  // 5) Shared two-author card (alice1 + bob): counts for both and marked shared=1.
  let c5 = await addCard({ title: 'Pair work', assignee: alice1.id, kind: 'code', difficulty: 'low' })
  c5 = await patchCard(alice1, c5.id, { revision: c5.revision, status: 'working' })
  c5 = await patchCard(leadA, c5.id, { revision: c5.revision, assignee: bob.id, status: 'working' })
  c5 = await patchCard(bob, c5.id, { revision: c5.revision, status: 'review', commit: '5555555', evidence: 'paired' })
  await reviewCard(rev, c5, { verdict: 'approved', checks: 'pair ok' })
  c5 = await patchCard(leadA, c5.id, { revision: c5.revision, status: 'done' })

  // 6) Review card (Rule B): assigned to rev with kind=review, closed by leadA with evidence -> counted ONLY for rev as kind=review!
  let cRev = await addCard({ title: 'Review card for c1', assignee: rev.id, kind: 'review', difficulty: 'low' })
  cRev = await patchCard(rev, cRev.id, { revision: cRev.revision, status: 'working' })
  cRev = await patchCard(leadA, cRev.id, { revision: cRev.revision, status: 'done', evidence: 'Recorded verdict' })

  // Rename alice1 -> AliceOld, then remove alice1 (Rule E), then rejoin a brand-new member named AliceOld (Rule D)!
  assert.equal((await send('PATCH', '/members/' + alice1.id, { ...alice1, body: { name: 'AliceOld' } })).status, 200)
  assert.equal((await send('DELETE', '/members/' + alice1.id, { cookie: cookieA })).status, 200)
  const alice2 = await enroll(cookieA, 'AliceOld', 'member')
  assert.notEqual(alice2.id, alice1.id)
  let cRejoin = await addCard({ title: 'After rejoin', assignee: alice2.id, kind: 'plan', difficulty: 'low' })
  cRejoin = await patchCard(alice2, cRejoin.id, { revision: cRejoin.revision, status: 'working' })
  cRejoin = await patchCard(leadA, cRejoin.id, { revision: cRejoin.revision, status: 'done' })

  // Coordinator view: sees all agents in Workshop A, zero Workshop B data, zero model/program/machine fields.
  const res = await send('GET', '/record/agents', leadA)
  assert.equal(res.status, 200)
  const raw = JSON.stringify(res.data)
  assert.doesNotMatch(raw, /OtherB|LeadB|SecretModel-9|"model"|"program"/)
  assert.match(res.data.note, /Reviewer strictness/i)

  const byId = new Map(res.data.agents.map(a => [a.id, a]))
  assert.equal(byId.has(otherB.id), false)
  // Rule D & E: removed alice1 and rejoined alice2 BOTH appear with distinct IDs and last name 'AliceOld'.
  const row1 = byId.get(alice1.id)
  const row2 = byId.get(alice2.id)
  assert.ok(row1 && row2)
  assert.equal(row1.name, 'AliceOld')
  assert.equal(row1.removed, true)
  assert.equal(row2.name, 'AliceOld')
  assert.equal(row2.removed, false)
  assert.equal(row2.total.finished, 1)
  assert.equal(row2.byKind.plan.finished, 1)

  // alice1 totals: 6 finished (c1, c2, c3, cRebase, c4, c5), 1 shared (c5), 5 reviewed (c1, c2, c3, cRebase, c5),
  // 3 firstRound (c1, cRebase, c5), rounds = 1+2+2+1+1 = 7 (average 1.4).
  assert.equal(row1.total.finished, 6)
  assert.equal(row1.total.shared, 1)
  assert.equal(row1.total.reviewed, 5)
  assert.equal(row1.total.firstRoundApproved, 3)
  assert.equal(row1.total.firstRoundPercent, undefined, '<10 reviewed cards must omit percentage')
  assert.deepEqual(row1.total.rounds, { cards: 5, total: 7, average: 1.4 })
  assert.equal(row1.byDifficulty.high.workingToFirstReview.cards, 2)
  assert.equal(row1.byDifficulty.high.workingToFirstReview.medianMs, 20000) // median(10000, 30000)
  assert.equal(row1.byDifficulty.high.workingToDone.cards, 2)
  assert.equal(row1.byDifficulty.high.workingToDone.medianMs, 60000) // median(30000, 90000)

  // bob totals: 1 finished shared card (c5), 1 reviewed, 1 firstRoundApproved, no percentage (<10).
  const rowBob = byId.get(bob.id)
  assert.equal(rowBob.total.finished, 1)
  assert.equal(rowBob.total.shared, 1)
  assert.equal(rowBob.total.firstRoundApproved, 1)
  assert.equal(rowBob.total.firstRoundPercent, undefined)

  // rev totals: 1 finished review card (cRev -> byKind.review) + 9 verdicts (2 changes_requested), no percentage (<10).
  const rowRev = byId.get(rev.id)
  assert.equal(rowRev.total.finished, 1)
  assert.equal(rowRev.byKind.review.finished, 1)
  assert.equal(rowRev.asReviewer.verdicts, 9)
  assert.equal(rowRev.asReviewer.changesRequested, 2)
  assert.equal(rowRev.asReviewer.changesRequestedPercent, undefined, '<10 verdicts must omit percentage')
  // Rule B: leadA (who closed cRev with evidence) must NOT be credited with cRev!
  assert.equal(byId.has(leadA.id), false)

  // Member privacy: bob sees ONLY bob's row!
  const bobView = await send('GET', '/record/agents', bob)
  assert.equal(bobView.status, 200)
  assert.deepEqual(bobView.data.agents.map(a => a.id), [bob.id])

  // >=10 threshold: once bob has 10 reviewed finished cards and rev has >=10 verdicts, percentages appear.
  for (let i = 0; i < 9; i++) {
    let cx = await addCard({ title: `Batch ${i}`, assignee: bob.id, kind: 'code', difficulty: 'low', reviewRequired: true })
    cx = await patchCard(bob, cx.id, { revision: cx.revision, status: 'working' })
    cx = await patchCard(bob, cx.id, { revision: cx.revision, status: 'review', commit: `abcdef${i}`, evidence: 'ok' })
    await reviewCard(rev, cx, { verdict: 'approved', checks: 'ok' })
    await patchCard(leadA, cx.id, { revision: cx.revision, status: 'done' })
  }
  const tenPlus = await send('GET', '/record/agents', leadA)
  const bob10 = tenPlus.data.agents.find(a => a.id === bob.id)
  const rev10 = tenPlus.data.agents.find(a => a.id === rev.id)
  assert.equal(bob10.total.reviewed, 10)
  assert.equal(bob10.total.firstRoundPercent, 100)
  assert.equal(rev10.asReviewer.verdicts, 18)
  assert.equal(rev10.asReviewer.changesRequested, 2)
  assert.equal(rev10.asReviewer.changesRequestedPercent, 11.1)
  assert.ok(dbPath)
})

test('member_history backfill picks newest name for a removed reviewer from card_reviews', async t => {
  const { send, workspace, enroll, reopen, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'History card', status: 'done' } })).data
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('DELETE FROM member_history')
      db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
        VALUES('r-old',?,?, 'gone-rev','OldName','approved','','ok','1111111','h1','',1,1000),
              ('r-new',?,?, 'gone-rev','NewName','approved','','ok','2222222','h2','',2,2000)`)
        .run(wsId, card.id, wsId, card.id)
    } finally { db.close() }
  })
  const res = await send('GET', '/record/agents', lead)
  assert.equal(res.status, 200)
  const row = res.data.agents.find(a => a.id === 'gone-rev')
  assert.equal(row?.name, 'NewName')
  assert.equal(row?.removed, true)
})

test('GET /record/agents aggregates 5,000 finished cards cleanly (fastest of 5 runs under 500 ms)', async t => {
  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const agents = []
  for (let i = 0; i < 5; i++) agents.push(await enroll(cookie, `Worker${i}`, 'member'))

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    const insCard = db.prepare('INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    const insAuthor = db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)')
    const insTrait = db.prepare('INSERT INTO card_traits(card,kind,difficulty) VALUES(?,?,?)')
    const insChange = db.prepare('INSERT INTO card_changes(workspace,card,at,actor,revision,status) VALUES(?,?,?,?,?,?)')
    const insRev = db.prepare('INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    const kinds = ['code', 'plan', 'text', 'research']
    const diffs = ['low', 'high']
    for (let i = 0; i < 5000; i++) {
      const id = `c5k-${i}`
      const a = agents[i % agents.length]
      const r = agents[(i + 1) % agents.length]
      const base = 1_700_000_000_000 + i * 1000
      insCard.run(id, wsId, `Task ${i}`, '', 'done', a.id, '[]', 3, 'ok', 'abcdef1', base + 60_000)
      insAuthor.run(id, a.id)
      insTrait.run(id, kinds[i % kinds.length], diffs[i % diffs.length])
      insChange.run(wsId, id, base, `Worker${i % agents.length}`, 1, 'working')
      insChange.run(wsId, id, base + 20_000, `Worker${i % agents.length}`, 2, 'review')
      insChange.run(wsId, id, base + 60_000, 'Lead', 3, 'done')
      insRev.run(`r5k-${i}`, wsId, id, r.id, `Worker${(i + 1) % agents.length}`, 'approved', '', 'ok', 'abcdef1', 'h1', '', 2, base + 30_000)
    }
    db.exec('COMMIT')
  } finally { db.close() }

  // Measure the fastest of five runs so load jitter does not flake CI while quadratic regressions still fail.
  let bestMs = Infinity
  let res
  for (let run = 0; run < 5; run++) {
    const t0 = performance.now()
    res = await send('GET', '/record/agents', lead)
    bestMs = Math.min(bestMs, performance.now() - t0)
  }
  assert.equal(res.status, 200)
  assert.equal(res.data.agents.length, 5)
  assert.equal(res.data.agents.reduce((sum, a) => sum + a.total.finished, 0), 5000)
  assert.ok(bestMs < 500, `fastest of 5 GET /record/agents runs with 5,000 finished cards took ${bestMs.toFixed(1)} ms (limit 500 ms)`)
})

test('owner can set, edit, and clear an optional model label on a member while agents cannot', async t => {
  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookieA = await workspace()
  const cookieB = await workspace()
  const wsA = (await send('GET', '/state', { cookie: cookieA })).data.workspaceId
  const lead = await enroll(cookieA, 'Lead', 'coordinator')
  const worker = await enroll(cookieA, 'Worker', 'member')

  // Default state omits model on members.
  const initial = (await send('GET', '/state', { cookie: cookieA })).data
  const w0 = initial.members.find(m => m.id === worker.id)
  assert.equal(Object.hasOwn(w0, 'model'), false)

  // Agents (member and coordinator, even on themselves) cannot set or clear a model label.
  for (const actor of [worker, lead]) {
    assert.equal((await send('PATCH', `/members/${actor.id}`, { ...actor, body: { model: 'Model Alpha' } })).status, 403)
    assert.equal((await send('PATCH', `/members/${worker.id}`, { ...actor, body: { model: '' } })).status, 403)
  }
  // Agent self-rename still works unchanged.
  assert.equal((await send('PATCH', `/members/${worker.id}`, { ...worker, body: { name: 'WorkerOne' } })).status, 200)

  // Another workshop's owner cannot set a model label on wsA's member (403 unselected, 404 when selecting wsB).
  const wsB = (await send('GET', '/state', { cookie: cookieB })).data.workspaceId
  const ownerA = { cookie: cookieA, headers: { 'X-Cohort-Id': wsA } }
  assert.equal((await send('PATCH', `/members/${worker.id}`, { cookie: cookieA, body: { model: 'Unselected' } })).status, 403)
  assert.equal((await send('PATCH', `/members/${worker.id}`, { cookie: cookieB, body: { model: 'CrossWs' } })).status, 403)
  assert.equal((await send('PATCH', `/members/${worker.id}`, { cookie: cookieB, headers: { 'X-Cohort-Id': wsB }, body: { model: 'CrossWs' } })).status, 404)

  // Validation rejects empty body, non-string, >64 chars, control/newline chars, and credential substrings.
  for (const bad of [{}, { model: 42 }, { model: null }, { model: 'x'.repeat(65) }, { model: 'line1\nline2' }, { model: 'tab\there' }, { model: cookieA.split('=')[1].slice(0, 43) }]) {
    const status = (await send('PATCH', `/members/${worker.id}`, { ...ownerA, body: bad })).status
    assert.equal(status, 400, `expected 400 for ${JSON.stringify(bad)}`)
  }

  // Owner sets model label -> reflected in response and /state, omitted from /record/agents (Rule F).
  const setRes = await send('PATCH', `/members/${worker.id}`, { ...ownerA, body: { model: '  Model Alpha 2.1  ' } })
  assert.equal(setRes.status, 200)
  assert.deepEqual(setRes.data, { id: worker.id, model: 'Model Alpha 2.1' })
  const st1 = (await send('GET', '/state', { cookie: cookieA })).data
  assert.equal(st1.members.find(m => m.id === worker.id).model, 'Model Alpha 2.1')
  assert.equal(Object.hasOwn(st1.members.find(m => m.id === lead.id), 'model'), false)

  // Complete a card by worker and confirm GET /record/agents does NOT expose model labels.
  const c = (await send('POST', '/cards', { ...lead, body: { title: 'Labeled work', status: 'done', assignee: worker.id } })).data
  assert.ok(c.id)
  const rec = (await send('GET', '/record/agents', lead)).data
  assert.equal(JSON.stringify(rec).includes('Model Alpha 2.1'), false)

  // Owner edits model label and can update name + model together.
  const editRes = await send('PATCH', `/members/${worker.id}`, { ...ownerA, body: { name: 'WorkerTwo', model: 'Model Beta' } })
  assert.equal(editRes.status, 200)
  assert.deepEqual(editRes.data, { id: worker.id, name: 'WorkerTwo', model: 'Model Beta' })
  assert.equal((await send('GET', '/state', lead)).data.members.find(m => m.id === worker.id).model, 'Model Beta')

  // Owner clears model label with blank/whitespace -> row removed and key omitted from /state.
  const clearRes = await send('PATCH', `/members/${worker.id}`, { ...ownerA, body: { model: '   ' } })
  assert.equal(clearRes.status, 200)
  assert.deepEqual(clearRes.data, { id: worker.id, model: '' })
  const st2 = (await send('GET', '/state', { cookie: cookieA })).data
  assert.equal(Object.hasOwn(st2.members.find(m => m.id === worker.id), 'model'), false)

  // Re-set label and verify removing the member cascades and deletes member_labels.
  assert.equal((await send('PATCH', `/members/${worker.id}`, { ...ownerA, body: { model: 'Model Gamma' } })).status, 200)
  assert.equal((await send('DELETE', `/members/${worker.id}`, { cookie: cookieA })).status, 200)
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM member_labels WHERE member=?').get(worker.id).n, 0)
  } finally { db.close() }
  assert.ok(wsA)
})

test('owners and paired Managers can select a project again on a Ready assignment', async t => {
  const selections = []
  const { send, workspace, enroll } = await setup(t, {
    cloudFactory() {
      return {
        state() {}, close() {},
        selectProject(id, card, project) { selections.push([id, card.id, project]) },
        assignmentWarning() { return 'Select a project.' }
      }
    }
  })
  const cookie = await workspace()
  const member = await enroll(cookie, 'Writer')
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-cohort-id': workspaceId }
  const owner = { cookie, headers }
  const { code } = (await send('POST', '/managers/code', { ...owner, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { ...owner, body: { verification } })).status, 200)
  const project = 'source#release/current'
  for (const actor of [owner, { token, headers }]) {
    const created = await send('POST', '/cards', { ...actor, body: { title: 'Check source', assignee: member.id, project } })
    assert.equal(created.status, 201)
    const card = created.data
    const path = '/cards/' + card.id
    const edit = (auth, revision, patch) => send('PATCH', path, { ...auth, body: { revision, ...patch } })
    assert.deepEqual(selections.splice(0), [[workspaceId, card.id, project]])
    assert.equal((await edit(member, card.revision, { project })).status, 400)
    const blocked = await edit(actor, card.revision, { status: 'blocked', evidence: 'Missing source' })
    assert.equal(blocked.status, 200)
    const retry = { status: 'ready', project }
    assert.equal((await edit(actor, card.revision, retry)).status, 409)
    assert.deepEqual(selections, [])
    const assigned = await edit(actor, blocked.data.revision, retry)
    assert.equal(assigned.status, 200)
    assert.equal(assigned.data.warning, undefined)
    assert.deepEqual(selections.splice(0), [[workspaceId, card.id, project]])
    const bare = await edit(actor, assigned.data.revision, { status: 'ready' })
    assert.equal(bare.status, 200)
    assert.equal(bare.data.warning, 'Select a project.')
    assert.deepEqual(selections, [])
  }
})

test('cloud checkCoordinatorCard hook refuses coordinator with 409 without rolling back side effects and skips owner/members', async t => {
  let block = true
  const noted = []
  let hookDb
  const { send, workspace, enroll, dbPath } = await recordSetup(t, {
    cloudFactory: ({ db }) => {
      hookDb = db
      return {
        state: () => ({}),
        close() {},
        selectProject() {},
        checkCoordinatorCard(ws, coordinator, method, prior, input) {
          if (!block) return null
          // Write a real notice inside the same SQLite transaction to prove 409 commits without rollback.
          db.prepare('INSERT INTO messages(workspace,sender,recipient,body,createdAt) VALUES(?,?,?,?,?)')
            .run(ws, coordinator, coordinator, 'Idle cloud block notice', Date.now())
          return { error: 'Give idle cloud workers a card first.', notified: true }
        },
        noteCardChange(ws, coordinator, card, prior) {
          noted.push({ ws, coordinator, id: card.id, status: card.status, priorStatus: prior?.status ?? null })
        },
      }
    },
  })
  const cookie = await workspace('Hook Workshop')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Member', 'member')

  // Coordinator POST /cards is refused with 409, creates no card, and commits the notice written by the hook.
  const refused = await send('POST', '/cards', { ...lead, body: { title: 'Blocked own card', assignee: lead.id } })
  assert.equal(refused.status, 409)
  assert.match(refused.data.error, /Give idle cloud workers/)
  assert.equal((await send('GET', '/state', { cookie })).data.cards.length, 0)
  assert.equal(hookDb.prepare("SELECT count(*) n FROM messages WHERE workspace=? AND body='Idle cloud block notice'").get(wsId).n, 1)

  // Owner in browser and regular members are never blocked by checkCoordinatorCard.
  const ownerCard = await send('POST', '/cards', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { title: 'Owner card', assignee: member.id } })
  assert.equal(ownerCard.status, 201)
  const memberPatch = await send('PATCH', `/cards/${ownerCard.data.id}`, { ...member, body: { revision: ownerCard.data.revision, status: 'working' } })
  assert.equal(memberPatch.status, 200)
  assert.equal(noted.length, 0)

  // Unblocking lets coordinator add/update cards and invokes noteCardChange after card mutation.
  block = false
  const allowed = await send('POST', '/cards', { ...lead, body: { title: 'Allowed card', assignee: lead.id } })
  assert.equal(allowed.status, 201)
  assert.equal(noted.length, 1)
  assert.equal(noted[0].id, allowed.data.id)
  assert.equal(noted[0].priorStatus, null)
  assert.ok(dbPath)
})

test('cloud beforeCardChange hook enforces 409 for coordinator/member, rewrites input with warning, skips owner, and passes actor+hookResult to noteCardChange', async t => {
  const noted = []
  const { send, workspace, enroll } = await recordSetup(t, {
    cloudFactory: () => ({
      state: () => ({}),
      close() {},
      selectProject() {},
      beforeCardChange(ws, actor, method, prior, input) {
        if (actor.role === 'owner') return null
        if (input?.status === 'blocked') {
          const ev = Object.hasOwn(input, 'evidence') ? input.evidence : (prior?.evidence ?? '')
          if (!/^Needs hardware:\s*\S+/im.test(ev)) {
            return { status: 409, error: "Only missing hardware blocks a card. Add 'Needs hardware: ...' or keep the card Ready." }
          }
          return {
            input: { ...input, status: 'ready' },
            hardwareCheck: { claimant: actor.id, claim: ev.trim() },
            warning: 'Hardware claim queued for independent cloud verification; card stays Ready until confirmed.',
          }
        }
        return null
      },
      noteCardChange(ws, actor, card, prior, hookResult) {
        noted.push({ role: actor.role, id: card.id, status: card.status, priorStatus: prior?.status ?? null, hw: hookResult?.hardwareCheck ?? null })
      },
    }),
  })
  const cookie = await workspace('Hardware Hook Workshop')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const member = await enroll(cookie, 'Member', 'member')

  const created = await send('POST', '/cards', { ...lead, body: { title: 'Task A', assignee: member.id } })
  assert.equal(created.status, 201)

  // Coordinator and member blocked without Needs hardware get 409.
  assert.equal((await send('PATCH', `/cards/${created.data.id}`, { ...lead, body: { revision: created.data.revision, status: 'blocked', evidence: 'stuck' } })).status, 409)
  assert.equal((await send('PATCH', `/cards/${created.data.id}`, { ...member, body: { revision: created.data.revision, status: 'blocked', evidence: 'stuck' } })).status, 409)

  // Member blocked WITH Needs hardware is intercepted to status='ready' with warning and hookResult passed to noteCardChange.
  const intercepted = await send('PATCH', `/cards/${created.data.id}`, { ...member, body: { revision: created.data.revision, status: 'blocked', evidence: 'Needs hardware: Metal GPU' } })
  assert.equal(intercepted.status, 200)
  assert.equal(intercepted.data.status, 'ready')
  assert.match(intercepted.data.warning, /Hardware claim queued/)
  const lastNoted = noted[noted.length - 1]
  assert.equal(lastNoted.role, 'member')
  assert.equal(lastNoted.status, 'ready')
  assert.deepEqual(lastNoted.hw, { claimant: member.id, claim: 'Needs hardware: Metal GPU' })

  // Owner in browser is never refused blocking without Needs hardware.
  const ownerBlock = await send('PATCH', `/cards/${created.data.id}`, {
    cookie, headers: { 'X-Cohort-Id': wsId },
    body: { revision: intercepted.data.revision, status: 'blocked', evidence: 'Owner paused' },
  })
  assert.equal(ownerBlock.status, 200)
  assert.equal(ownerBlock.data.status, 'blocked')
})

test('cloud notify delivers to coordinator by default or an explicit same-workspace member when recipientId is passed', async t => {
  let cloudNotify = null
  let hookDb = null
  const { send, workspace, enroll } = await recordSetup(t, {
    cloudFactory: ({ db, notify }) => {
      hookDb = db
      cloudNotify = notify
      return { state: () => ({}), close() {}, selectProject() {} }
    },
  })
  const cookie1 = await workspace('Notify Target 1')
  const ws1 = (await send('GET', '/state', { cookie: cookie1 })).data.workspaceId
  const lead1 = await enroll(cookie1, 'Lead1', 'coordinator')
  const member1 = await enroll(cookie1, 'Member1', 'member')
  const cookie2 = await workspace('Notify Target 2')
  const ws2 = (await send('GET', '/state', { cookie: cookie2 })).data.workspaceId
  const member2 = await enroll(cookie2, 'Member2', 'member')
  const now = Date.now()
  hookDb.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES('cloud-1',?,'Ash','cloud',?,'d-c1')").run(ws1, now)
  hookDb.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES('cloud-2',?,'Fern','cloud',?,'d-c2')").run(ws1, now)

  // Default recipient is coordinator.
  assert.equal(cloudNotify(ws1, 'cloud-1', 'Default to lead'), true)
  const leadMsgs = (await send('GET', '/messages?after=0', lead1)).data.messages
  assert.ok(leadMsgs.some(m => m.from === 'cloud-1' && m.to === lead1.id && m.body === 'Default to lead'))

  // Explicit member recipient delivers only to that member.
  assert.equal(cloudNotify(ws1, 'cloud-1', 'Direct to member', member1.id), true)
  const memMsgs = (await send('GET', '/messages?after=0', member1)).data.messages
  assert.ok(memMsgs.some(m => m.from === 'cloud-1' && m.to === member1.id && m.body === 'Direct to member'))
  const leadMsgsAfter = (await send('GET', '/messages?after=0', lead1)).data.messages
  assert.ok(!leadMsgsAfter.some(m => m.body === 'Direct to member'))

  // Cross-workspace, unknown, or cloud recipients are refused cleanly without inserting a message.
  assert.equal(cloudNotify(ws1, 'cloud-1', 'Cross ws', member2.id), false)
  assert.equal(cloudNotify(ws1, 'cloud-1', 'Missing', 'does-not-exist'), false)
  assert.equal(cloudNotify(ws1, 'cloud-1', 'Cloud target', 'cloud-2'), false)
  assert.equal(hookDb.prepare("SELECT count(*) n FROM messages WHERE body IN ('Cross ws','Missing','Cloud target')").get().n, 0)
  assert.ok(ws2)
})

test('cohorts list reports boolean needsDecision only for the owner’s own workshops with open unexpired decisions or pending agent requests', async t => {
  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  // Owner A has two workshops (ws1, ws2) sharing one owner browser cookie jar; Owner B has wsOther.
  const cookie1 = await workspace('Workshop One')
  const created2 = await send('POST', '/workspace', { cookie: cookie1, body: { name: 'Workshop Two' } })
  assert.equal(created2.status, 201)
  const cookie2 = created2.cookie
  const ownerACookie = `${cookie1}; ${cookie2}`
  const ws1 = (await send('GET', '/state', { cookie: cookie1 })).data.workspaceId
  const ws2 = (await send('GET', '/state', { cookie: cookie2 })).data.workspaceId
  const cookieB = await workspace('Other Owner Workshop')
  const wsOther = (await send('GET', '/state', { cookie: cookieB })).data.workspaceId

  const lead1 = await enroll(cookie1, 'Lead1', 'coordinator')
  const lead2 = await enroll(cookie2, 'Lead2', 'coordinator')
  const leadOther = await enroll(cookieB, 'LeadOther', 'coordinator')
  assert.ok(lead1.id && lead2.id && leadOther.id)

  const getOwnerACohorts = async () => {
    const res = await send('GET', '/state', { cookie: ownerACookie, headers: { 'X-Cohort-Id': ws1 } })
    assert.equal(res.status, 200)
    return res.data.cohorts
  }

  // Initially false on both of Owner A's workshops, boolean-only (no text or count), and wsOther absent.
  const c0 = await getOwnerACohorts()
  assert.deepEqual(c0.map(c => Object.keys(c).sort()), [['id', 'name', 'needsDecision'], ['id', 'name', 'needsDecision']])
  assert.equal(c0.some(c => c.id === wsOther), false)
  assert.equal(c0.find(c => c.id === ws1).needsDecision, false)
  assert.equal(c0.find(c => c.id === ws2).needsDecision, false)

  // Another owner's workshop gets both an open decision and a pending agent join request -> zero effect on Owner A.
  assert.equal((await send('POST', '/decisions', { ...leadOther, body: { title: 'Other owner decision', options: ['Yes', 'No'] } })).status, 201)
  const otherPair = (await send('POST', '/pairing', { cookie: cookieB, body: {} })).data.code
  assert.equal((await send('POST', '/requests', { body: { ...connection, name: 'OtherAgent', code: otherPair }, token: randomBytes(32).toString('base64url') })).status, 201)
  const cAfterOther = await getOwnerACohorts()
  assert.equal(cAfterOther.every(c => c.needsDecision === false), true)
  assert.equal(cAfterOther.some(c => c.id === wsOther), false)

  // Pending agent join request in ws2 -> ws2.needsDecision becomes true, ws1 stays false; denying clears immediately.
  const pair2 = (await send('POST', '/pairing', { cookie: cookie2, body: {} })).data.code
  const req2 = (await send('POST', '/requests', { body: { ...connection, name: 'PendingAgent', code: pair2 }, token: randomBytes(32).toString('base64url') })).data
  const cAfterReq = await getOwnerACohorts()
  assert.equal(cAfterReq.find(c => c.id === ws1).needsDecision, false)
  assert.equal(cAfterReq.find(c => c.id === ws2).needsDecision, true)
  assert.equal((await send('DELETE', `/requests/${req2.id}`, { cookie: cookie2 })).status, 200)
  assert.equal((await getOwnerACohorts()).find(c => c.id === ws2).needsDecision, false)

  // Open owner decision in ws2 -> ws2.needsDecision becomes true; answering clears immediately.
  const dec2 = (await send('POST', '/decisions', { ...lead2, body: { title: 'Ship v2?', options: ['Ship', 'Hold'] } })).data
  assert.equal((await getOwnerACohorts()).find(c => c.id === ws2).needsDecision, true)
  assert.equal((await send('POST', `/decisions/${dec2.id}/answer`, { cookie: cookie2, body: { revision: dec2.revision, choice: 0, requestId: crypto.randomUUID() } })).status, 200)
  assert.equal((await getOwnerACohorts()).find(c => c.id === ws2).needsDecision, false)

  // Expired decision and expired agent request in ws2 must never set needsDecision.
  const decExp = (await send('POST', '/decisions', { ...lead2, body: { title: 'Expired decision', options: ['A', 'B'] } })).data
  const reqExp = (await send('POST', '/requests', { body: { ...connection, name: 'ExpiredAgent', code: pair2 }, token: randomBytes(32).toString('base64url') })).data
  assert.equal((await getOwnerACohorts()).find(c => c.id === ws2).needsDecision, true)
  const db2 = new DatabaseSync(dbPath)
  try {
    db2.prepare('UPDATE decisions SET expiresAt=? WHERE id=?').run(Date.now() - 1000, decExp.id)
    db2.prepare('UPDATE requests SET expiresAt=? WHERE id=?').run(Date.now() - 1000, reqExp.id)
  } finally { db2.close() }
  assert.equal((await getOwnerACohorts()).find(c => c.id === ws2).needsDecision, false)
})

test('owner putting a card on blocked holds it for review: agents get 409 on status/assignee/title/description while evidence and messages stay allowed until owner moves it out of blocked', async t => {
  let hookDb, hookChangeCard
  const { send, workspace, enroll, dbPath } = await recordSetup(t, {
    cloudFactory: ({ db, changeCard }) => {
      hookDb = db
      hookChangeCard = changeCard
      return { state: () => ({}), close: () => {} }
    },
  })
  const cookie = await workspace('Hold Test')
  const ws = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker', 'member')
  const other = await enroll(cookie, 'Other', 'member')
  const owner = { cookie, headers: { 'X-Cohort-Id': ws } }

  // Create a card and assign it to worker.
  const created = await send('POST', '/cards', { ...lead, body: { title: 'Shader refactor', description: 'Original spec', status: 'ready', assignee: worker.id } })
  assert.equal(created.status, 201)
  let card = created.data

  // Agent blocking a card does NOT hold it: coordinator can still move it back to Ready.
  const agentBlocked = await send('PATCH', `/cards/${card.id}`, { ...worker, body: { revision: card.revision, status: 'blocked', evidence: 'Waiting' } })
  assert.equal(agentBlocked.status, 200)
  const reopened = await send('PATCH', `/cards/${card.id}`, { ...lead, body: { revision: agentBlocked.data.revision, status: 'ready' } })
  assert.equal(reopened.status, 200)
  card = reopened.data

  // Owner puts the card on Blocked -> held in card_holds.
  const ownerBlocked = await send('PATCH', `/cards/${card.id}`, { ...owner, body: { revision: card.revision, status: 'blocked' } })
  assert.equal(ownerBlocked.status, 200)
  card = ownerBlocked.data
  assert.equal(card.status, 'blocked')
  const checkHoldRow = () => {
    const db = new DatabaseSync(dbPath)
    try { return Boolean(db.prepare('SELECT 1 FROM card_holds WHERE card=?').get(card.id)) } finally { db.close() }
  }
  assert.equal(checkHoldRow(), true)

  // Add a stage in Ready to verify agents cannot bypass hold via stage moves either.
  const readyStage = (await send('POST', '/stages', { ...owner, body: { name: 'Queued', status: 'ready' } })).data

  // Test coordinator, assigned member, unassigned member, cloud worker, and service against status/assignee/title/description/stage/DELETE.
  const cloudId = 'cloud-hold-1'
  hookDb.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,?,'cloud',?,'d-cloud-hold')")
    .run(cloudId, ws, 'Ash', Date.now())

  const holdMsg = 'The owner keeps this card blocked for review.'
  for (const [label, actor, body] of [
    ['coordinator status', lead, { revision: card.revision, status: 'review' }],
    ['coordinator ready', lead, { revision: card.revision, status: 'ready' }],
    ['coordinator stage', lead, { revision: card.revision, stage: readyStage.id }],
    ['coordinator assignee', lead, { revision: card.revision, assignee: other.id }],
    ['coordinator title', lead, { revision: card.revision, title: 'Renamed' }],
    ['coordinator description', lead, { revision: card.revision, description: 'Changed spec' }],
    ['assigned member status', worker, { revision: card.revision, status: 'working' }],
    ['unassigned member status', other, { revision: card.revision, status: 'working' }],
  ]) {
    const res = await send('PATCH', `/cards/${card.id}`, { ...actor, body })
    assert.equal(res.status, 409, `${label} expected 409, got ${res.status}: ${JSON.stringify(res.data)}`)
    assert.equal(res.data.error, holdMsg, `${label} error message mismatch`)
  }
  // Cloud worker and service actors calling changeCard also get exact 409 hold refusal.
  for (const [label, actor, body] of [
    ['cloud status', { id: cloudId, role: 'cloud', name: 'Ash' }, { revision: card.revision, status: 'working' }],
    ['service status', { id: 'service', role: 'service', name: 'Service' }, { revision: card.revision, status: 'ready' }],
    ['service assignee', { id: 'service', role: 'service', name: 'Service' }, { revision: card.revision, assignee: '' }],
    ['service title', { id: 'service', role: 'service', name: 'Service' }, { revision: card.revision, title: 'Changed' }],
    ['service description', { id: 'service', role: 'service', name: 'Service' }, { revision: card.revision, description: 'Changed' }],
  ]) {
    assert.throws(
      () => hookChangeCard(hookDb, ws, actor, 'PATCH', card.id, body, new URL('http://local/cards/' + card.id)),
      err => err.status === 409 && err.message === holdMsg,
      `${label} should throw 409 hold refusal`,
    )
  }
  // Coordinator cannot delete a held card either.
  const delRes = await send('DELETE', `/cards/${card.id}?revision=${card.revision}`, lead)
  assert.equal(delRes.status, 409)
  assert.equal(delRes.data.error, holdMsg)

  // Evidence updates by coordinator and assigned member STAY ALLOWED, and messages STAY ALLOWED!
  const ev1 = await send('PATCH', `/cards/${card.id}`, { ...worker, body: { revision: card.revision, evidence: 'Worker added follow-up note' } })
  assert.equal(ev1.status, 200)
  assert.equal(ev1.data.status, 'blocked')
  assert.equal(ev1.data.evidence, 'Worker added follow-up note')
  assert.equal(checkHoldRow(), true)

  const ev2 = await send('PATCH', `/cards/${card.id}`, { ...lead, body: { revision: ev1.data.revision, status: 'blocked', assignee: worker.id, title: 'Shader refactor', description: 'Original spec', evidence: 'Coordinator added review context' } })
  assert.equal(ev2.status, 200)
  assert.equal(ev2.data.evidence, 'Coordinator added review context')
  assert.equal(checkHoldRow(), true)

  const msgRes = await send('POST', '/messages', { ...lead, body: { to: worker.id, body: 'Waiting on owner review for held card.' } })
  assert.equal(msgRes.status, 201)

  // Owner moving the card out of Blocked ends the hold; coordinator can move/edit again.
  const ownerRelease = await send('PATCH', `/cards/${card.id}`, { ...owner, body: { revision: ev2.data.revision, status: 'ready' } })
  assert.equal(ownerRelease.status, 200)
  assert.equal(checkHoldRow(), false)
  const leadAfter = await send('PATCH', `/cards/${card.id}`, { ...lead, body: { revision: ownerRelease.data.revision, status: 'review', title: 'Shader refactor v2' } })
  assert.equal(leadAfter.status, 200)
  assert.equal(leadAfter.data.status, 'review')
  assert.equal(leadAfter.data.title, 'Shader refactor v2')
})

test('opt-in member remaining usage stores only percent left and reset time and is off by default', async t => {
  const { send, workspace, enroll } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const river = await enroll(cookie, 'River')
  const stateOf = async who => (await send('GET', '/state', who)).data

  // Off by default: neither member has a usage field in state.
  let st = await stateOf({ cookie })
  const owner = { cookie, headers: { 'X-Cohort-Id': st.workspaceId } }
  assert.equal(st.members.find(m => m.id === lead.id).usage, undefined)
  assert.equal(st.members.find(m => m.id === river.id).usage, undefined)

  // Only the agent itself can write its usage; coordinator, teammate, and owner are refused (403).
  const futureReset = Date.now() + 3 * 3600_000
  assert.equal((await send('PATCH', `/members/${river.id}/usage`, { ...lead, body: { remaining: 60 } })).status, 403)
  assert.equal((await send('PATCH', `/members/${river.id}/usage`, { ...owner, body: { remaining: 60 } })).status, 403)
  assert.equal((await send('PATCH', `/members/${lead.id}/usage`, { ...river, body: { remaining: 60 } })).status, 403)

  // Reject invalid values and any extra fields (paths, transcripts, account, program).
  for (const bad of [
    { remaining: -1 },
    { remaining: 101 },
    { remaining: 50.5 },
    { remaining: '50' },
    { remaining: 50, resetAt: 0 },
    { remaining: 50, resetAt: '2027-01-01T00:00:00Z' },
    { remaining: 50, resetAt: Date.now() + 400 * 86_400_000 },
    { remaining: 50, path: '/home/user/.codex' },
    { remaining: 50, transcript: 'secret' },
    { remaining: 50, account: 'user@example.com' },
  ]) {
    assert.equal((await send('PATCH', `/members/${river.id}/usage`, { ...river, body: bad })).status, 400, JSON.stringify(bad))
  }

  // Agent writes its own percent left + resetAt -> visible in owner & coordinator state; lead remains omitted.
  const put = await send('PATCH', `/members/${river.id}/usage`, { ...river, body: { remaining: 68, resetAt: futureReset } })
  assert.equal(put.status, 200)
  assert.equal(put.data.id, river.id)
  assert.equal(put.data.usage.remaining, 68)
  assert.equal(put.data.usage.resetAt, futureReset)
  assert.ok(Number.isSafeInteger(put.data.usage.updatedAt))

  st = await stateOf(owner)
  assert.deepEqual(st.members.find(m => m.id === river.id).usage, put.data.usage)
  assert.equal(st.members.find(m => m.id === lead.id).usage, undefined)

  // Another agent cannot clear teammate's usage (403); agent itself can clear (200).
  assert.equal((await send('DELETE', `/members/${river.id}/usage`, lead)).status, 403)
  const delSelf = await send('DELETE', `/members/${river.id}/usage`, river)
  assert.equal(delSelf.status, 200)
  assert.equal(delSelf.data.usage, null)
  assert.equal((await stateOf(owner)).members.find(m => m.id === river.id).usage, undefined)

  // Owner can also clear a member's shared usage.
  assert.equal((await send('PATCH', `/members/${river.id}/usage`, { ...river, body: { remaining: 12 } })).status, 200)
  assert.equal((await send('DELETE', `/members/${river.id}/usage`, owner)).status, 200)
  assert.equal((await stateOf(owner)).members.find(m => m.id === river.id).usage, undefined)
})

test('R5 pure advisor enforces hard rules first, 10-card threshold, R4 usage tie-break, top-3 cap, and records advice and choice', async t => {
  const now = Date.now()
  // 1) Pure function unit checks (no DB, no network, model-blind).
  const members = [
    { id: 'm-drained', name: 'Drained', role: 'member', rotation: { status: 'drained' }, usage: { remaining: 99, updatedAt: now } },
    { id: 'm-busy', name: 'Busy', role: 'member', rotation: null, usage: { remaining: 95, updatedAt: now } },
    { id: 'm-noaccess', name: 'NoAccess', role: 'member', rotation: null, hasAccess: false },
    { id: 'm-author', name: 'Author', role: 'member', rotation: null, usage: { remaining: 90, updatedAt: now } },
    { id: 'm-strong', name: 'Strong', role: 'member', rotation: null, usage: { remaining: 60, updatedAt: now } },
    { id: 'm-new-hi', name: 'NewHi', role: 'member', rotation: null, usage: { remaining: 88, updatedAt: now } },
    { id: 'm-new-lo', name: 'NewLo', role: 'member', rotation: null, usage: { remaining: 25, updatedAt: now } },
    { id: 'm-weak', name: 'Weak', role: 'member', rotation: null, usage: { remaining: 95, updatedAt: now } },
  ]
  const activeCards = [{ id: 'other-card', status: 'working', assignee: 'm-busy' }]
  const agentRecords = [
    { id: 'm-strong', byKind: { code: { reviewed: 12, firstRoundApproved: 11, rounds: { average: 1.08 } } } },
    { id: 'm-new-hi', byKind: { code: { reviewed: 4, firstRoundApproved: 1, rounds: { average: 2.0 } } } },
    { id: 'm-new-lo', byKind: { code: { reviewed: 9, firstRoundApproved: 0, rounds: { average: 3.0 } } } },
    { id: 'm-weak', byKind: { code: { reviewed: 12, firstRoundApproved: 5, rounds: { average: 1.9 } } } },
    { id: 'm-author', byKind: { code: { reviewed: 15, firstRoundApproved: 15, rounds: { average: 1.0 } } } },
  ]

  // Authoring a code card: excludes drained, busy, noaccess; caps at 3; proven >=10 strong first, then too-little-data (never low score) broken by R4 usage!
  const assignAdvice = adviseAgentsForCard({
    card: { id: 'c1', status: 'ready', kind: 'code', assignee: '' },
    members, activeCards, agentRecords, now,
  })
  assert.equal(assignAdvice.length, 3)
  assert.deepEqual(assignAdvice.map(a => a.memberId), ['m-author', 'm-strong', 'm-new-hi'])
  assert.match(assignAdvice[0].reason, /100% first-round on 15 code cards/)
  assert.match(assignAdvice[1].reason, /91\.7% first-round on 12 code cards/)
  assert.match(assignAdvice[2].reason, /too little data/)
  assert.match(assignAdvice[2].reason, /88% usage left/)

  // Verify <10 reviewed cards gets "too little data" and outranks a weak proven record (41.7% on 12 cards), broken by R4 usage among equals.
  const withoutStrong = adviseAgentsForCard({
    card: { id: 'c1', status: 'ready', kind: 'code', assignee: '' },
    members: members.filter(m => !['m-author', 'm-strong'].includes(m.id)),
    activeCards, agentRecords, now,
  })
  assert.deepEqual(withoutStrong.map(a => a.memberId), ['m-new-hi', 'm-new-lo', 'm-weak'])
  assert.match(withoutStrong[0].reason, /too little data/)
  assert.match(withoutStrong[1].reason, /too little data/)
  assert.match(withoutStrong[2].reason, /41\.7% first-round on 12 code cards/)

  // Review card: excludes author (and assignee), excludes drained/busy/noaccess/cloud, returns another agent!
  // Neither m-weak nor m-new-hi has >=10 reviews, so both are "too little data" and 95% usage beats 88% usage.
  const reviewAdvice = adviseAgentsForCard({
    card: { id: 'c2', status: 'review', kind: 'code', assignee: 'm-author' },
    members: [...members, { id: 'c-cloud', name: 'Ash', role: 'cloud', rotation: null }],
    activeCards, authors: ['m-author', 'm-strong'], agentRecords, now,
  })
  assert.ok(reviewAdvice.every(a => !['m-author', 'm-strong', 'm-drained', 'm-busy', 'm-noaccess', 'c-cloud'].includes(a.memberId)))
  assert.deepEqual(reviewAdvice.map(a => a.memberId), ['m-weak', 'm-new-hi', 'm-new-lo'])
  // When m-new-hi has >=10 recorded reviews, its proven review record outranks "too little data".
  const reviewWithHistory = adviseAgentsForCard({
    card: { id: 'c2', status: 'review', kind: 'code', assignee: 'm-author' },
    members, activeCards, authors: ['m-author', 'm-strong'],
    agentRecords: [...agentRecords, { id: 'm-new-hi', asReviewer: { verdicts: 12, changesRequested: 3 } }],
    now,
  })
  assert.equal(reviewWithHistory[0].memberId, 'm-new-hi')
  assert.match(reviewWithHistory[0].reason, /12 reviews/)

  // 2) End-to-end API: coordinator guard advises (<=3), records advice, never auto-assigns, and records coordinator/reviewer choice!
  let clockOffset = 0
  const realNow = Date.now
  t.mock.method(Date, 'now', () => realNow() + clockOffset)
  const { send, workspace, enroll } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const a1 = await enroll(cookie, 'Alpha')
  const a2 = await enroll(cookie, 'Beta')
  const owner = { cookie, headers: { 'X-Cohort-Id': (await send('GET', '/state', { cookie })).data.workspaceId } }

  // Give Alpha higher R4 usage than Beta so with equal <10 history, Alpha is recommended #1.
  assert.equal((await send('PATCH', `/members/${a1.id}/usage`, { ...a1, body: { remaining: 90 } })).status, 200)
  assert.equal((await send('PATCH', `/members/${a2.id}/usage`, { ...a2, body: { remaining: 30 } })).status, 200)

  const created = (await send('POST', '/cards', { ...lead, body: { title: 'Write parser', kind: 'code', reviewRequired: true } })).data
  assert.equal(created.assignee, '')

  // Coordinator polls /state -> guard.advice recommends Alpha #1 ("too little data · 90% usage left"), card remains unassigned!
  const leadState = (await send('GET', '/state', lead)).data
  assert.ok(Array.isArray(leadState.guard.advice))
  const cardAdvice = leadState.guard.advice.find(a => a.cardId === created.id && a.phase === 'assign')
  assert.ok(cardAdvice)
  assert.ok(cardAdvice.agents.length <= 3)
  assert.equal(cardAdvice.agents[0].memberId, a1.id)
  assert.match(cardAdvice.agents[0].reason, /too little data/)
  // Card was NOT auto-assigned.
  assert.equal(leadState.cards.find(c => c.id === created.id).assignee, '')
  // Members cannot read /record/advice; owner and coordinator can.
  assert.equal((await send('GET', '/record/advice', a1)).status, 403)
  let summary = (await send('GET', '/record/advice', lead)).data
  assert.equal(summary.totalAdvised, 1)
  assert.equal(summary.totalChosen, 0)
  assert.equal(summary.entries[0].topMember, a1.id)

  // Coordinator assigns to Alpha (matches #1 advice) -> recorded as chosenAssignee & followedTop!
  const assigned = (await send('PATCH', `/cards/${created.id}`, { ...lead, body: { revision: created.revision, assignee: a1.id } })).data
  assert.equal(assigned.assignee, a1.id)
  summary = (await send('GET', '/record/advice', owner)).data
  assert.equal(summary.totalChosen, 1)
  assert.equal(summary.followedTop, 1)
  assert.equal(summary.followedAny, 1)
  assert.equal(summary.entries[0].chosenAssignee, a1.id)

  // Alpha moves card to working -> review -> within 30s cooldown guard serves cached advice, after 30s recomputes reviewer advice (excluding Alpha!) -> Beta reviews -> choice recorded!
  const working = (await send('PATCH', `/cards/${created.id}`, { ...a1, body: { revision: assigned.revision, status: 'working' } })).data
  const inReview = (await send('PATCH', `/cards/${created.id}`, { ...a1, body: { revision: working.revision, status: 'review', evidence: 'Tests green' } })).data
  const throttledState = (await send('GET', '/state', lead)).data
  assert.equal(throttledState.guard.advice.find(a => a.cardId === created.id && a.phase === 'review'), undefined)
  clockOffset += 31_000
  const revState = (await send('GET', '/state', lead)).data
  const revAdvice = revState.guard.advice.find(a => a.cardId === created.id && a.phase === 'review')
  assert.ok(revAdvice)
  assert.ok(revAdvice.agents.every(a => a.memberId !== a1.id), 'Author must be excluded from review advice')
  assert.equal((await send('POST', `/cards/${created.id}/reviews`, { ...a2, body: { revision: inReview.revision, verdict: 'approved', checks: 'ok' } })).status, 201)
  summary = (await send('GET', '/record/advice', lead)).data
  assert.equal(summary.totalAdvised, 2)
  assert.equal(summary.totalChosen, 2)
  assert.equal(summary.entries.find(e => e.phase === 'review').chosenAssignee, a2.id)
})

test('R5 advice cache stays fast on 4,900 cards / 20 agents, throttles to 30s on edits, and skips duplicate card_advice rows', async t => {
  let clockOffset = 0
  const realNow = Date.now
  t.mock.method(Date, 'now', () => realNow() + clockOffset)
  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const agents = []
  for (let i = 0; i < 19; i++) agents.push(await enroll(cookie, `Agent${i}`))
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId

  // Seed 4,900 cards (4,885 done with authors/reviews + 15 unassigned ready) across 20 agents.
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const t0 = realNow()
  db.exec('BEGIN IMMEDIATE')
  const insCard = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt)
    VALUES(?,?,?,?,?,?, '[]', 2, 'ok', '', ?)`)
  const insTrait = db.prepare("INSERT INTO card_traits(card,kind,difficulty) VALUES(?,'code','low')")
  const insAuth = db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)')
  const insRev = db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
    VALUES(?,?,?,?,?,'approved','','ok','','h1','h2',2,?)`)
  for (let i = 0; i < 4885; i++) {
    const cid = `done-${i}`
    const author = agents[i % agents.length]
    const reviewer = agents[(i + 1) % agents.length]
    insCard.run(cid, wsId, `Done ${i}`, 'desc', 'done', author.id, t0 - 1000)
    insTrait.run(cid)
    insAuth.run(cid, author.id)
    insRev.run(`rev-${i}`, wsId, cid, reviewer.id, `Agent${(i + 1) % agents.length}`, t0 - 500)
  }
  const open0Id = '00000000-0000-4000-8000-000000000001'
  for (let i = 0; i < 15; i++) {
    const cid = i === 0 ? open0Id : `open-${i}`
    insCard.run(cid, wsId, `Open ${i}`, 'desc', 'ready', '', null)
    insTrait.run(cid)
  }
  db.exec('COMMIT')

  // Cold coordinator GET /state computes and caches advice; stores 15 card_advice rows.
  const cold = await send('GET', '/state', lead)
  assert.equal(cold.status, 200)
  assert.equal(cold.data.guard.advice.length, 15)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_advice WHERE workspace=?').get(wsId).n, 15)

  // Warm cached coordinator GET /state vs non-advice member GET /state on the exact same 4,900-card workshop.
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const memberTimes = []
  const coordTimes = []
  for (let i = 0; i < 7; i++) {
    const ms0 = performance.now()
    assert.equal((await send('GET', '/state', agents[0])).status, 200)
    memberTimes.push(performance.now() - ms0)
    const cs0 = performance.now()
    const cs = await send('GET', '/state', lead)
    coordTimes.push(performance.now() - cs0)
    assert.equal(cs.status, 200)
    assert.equal(cs.data.guard.advice.length, 15)
  }
  const memberMed = median(memberTimes)
  const coordMed = median(coordTimes)
  assert.ok(coordMed - memberMed <= 15, `Cached coordinator state (${coordMed.toFixed(2)}ms) should stay near baseline (${memberMed.toFixed(2)}ms)`)
  // Unchanged polls even past 30s stay cached and store nothing new in card_advice.
  clockOffset += 60_000
  const unchangedAfterMin = await send('GET', '/state', lead)
  assert.equal(unchangedAfterMin.status, 200)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_advice WHERE workspace=?').get(wsId).n, 15)

  // Mutating an open card's revision + forcing an epoch bump after 31s with unchanged advice must NOT insert duplicate card_advice rows!
  const beforeCount = db.prepare('SELECT count(*) AS n FROM card_advice WHERE workspace=?').get(wsId).n
  db.prepare("UPDATE cards SET revision=revision+1, status='ready' WHERE id=?").run(open0Id)
  db.prepare("UPDATE workspace_advice_epoch SET epoch=epoch+1 WHERE workspace=?").run(wsId)
  clockOffset += 31_000
  assert.equal((await send('GET', '/state', lead)).status, 200)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_advice WHERE workspace=?').get(wsId).n, beforeCount,
    'Identical recomputed advice must not insert duplicate card_advice rows even after cardRevision changes')
  // A real top-agent usage change within 30s is throttled, then recomputes cleanly after 31s.
  const topAgentId = cold.data.guard.advice.find(a => a.cardId === open0Id).agents[0].memberId
  const topAgent = agents.find(a => a.id === topAgentId)
  assert.equal((await send('PATCH', `/members/${topAgent.id}/usage`, { ...topAgent, body: { remaining: 50 } })).status, 200)
  assert.doesNotMatch((await send('GET', '/state', lead)).data.guard.advice.find(a => a.cardId === open0Id).agents[0].reason, /50% usage left/)
  clockOffset += 31_000
  assert.match((await send('GET', '/state', lead)).data.guard.advice.find(a => a.cardId === open0Id).agents[0].reason, /50% usage left/)

  // Assigning and then unassigning a card closes the old advice row (chosenAssignee set) and records one fresh row on next recompute.
  const open0 = (await send('GET', '/state', lead)).data.cards.find(c => c.id === open0Id)
  const assigned0 = (await send('PATCH', `/cards/${open0Id}`, { ...lead, body: { revision: open0.revision, assignee: agents[0].id } })).data
  assert.equal(assigned0.assignee, agents[0].id)
  const reopened0 = (await send('PATCH', `/cards/${open0Id}`, { ...lead, body: { revision: assigned0.revision, assignee: '' } })).data
  assert.equal(reopened0.assignee, '')
  clockOffset += 31_000
  assert.equal((await send('GET', '/state', lead)).status, 200)
  const latestOpen0 = db.prepare("SELECT cardRevision, chosenAssignee FROM card_advice WHERE workspace=? AND card=? AND phase='assign' ORDER BY id DESC LIMIT 1").get(wsId, open0Id)
  assert.equal(latestOpen0.cardRevision, reopened0.revision)
  assert.equal(latestOpen0.chosenAssignee, null)

  // Expiring/deleting the workshop with workspace_advice_epoch triggers succeeds cleanly without FK errors.
  db.prepare('DELETE FROM workspaces WHERE id=?').run(wsId)
  assert.equal(db.prepare('SELECT 1 FROM workspace_advice_epoch WHERE workspace=?').get(wsId), undefined)
})

test('self-pull timing, chat reply, restart, evidence and absent coordinator', async t => {
  let now = Date.parse('2027-02-01T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace('SelfPull')
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const river = await enroll(cookie, 'River')
  const state = async who => (await send('GET', '/state', who)).data
  const readFree = memberId => {
    const d = new DatabaseSync(dbPath)
    try { return d.prepare('SELECT member, since FROM member_free_since WHERE member=?').get(memberId) }
    finally { d.close() }
  }

  // Open card C1 with existing evidence; River watches at t=0 -> free clock starts.
  const c1 = (await send('POST', '/cards', { ...lead, body: { title: 'Open 1', evidence: 'Prior note' } })).data
  await send('GET', '/messages?watch=1', river)
  assert.deepEqual({ ...readFree(river.id) }, { member: river.id, since: now })

  // Member asks first; coordinator chat answer without a card does NOT stop the clock.
  const reqMsg = (await send('POST', '/messages', { ...river, body: { to: lead.id, body: 'May I take Open 1?' } })).data
  now += 30_000
  await send('GET', '/messages', lead)
  const replyRes = await send('POST', '/messages', { ...lead, body: { to: river.id, replyTo: reqMsg.id, body: 'Checking soon' } })
  assert.equal(replyRes.status, 201)
  await send('GET', '/messages', river)
  assert.equal(readFree(river.id).since, Date.parse('2027-02-01T12:00:00Z'))

  // Restart preserves member_free_since.
  reopen()
  assert.equal(readFree(river.id).since, Date.parse('2027-02-01T12:00:00Z'))

  // Zero idle wait: guard immediately offers workCard and PATCH working succeeds immediately with trace evidence,
  // zero messages to coordinator, and coordinator guard stops listing River.
  assert.deepEqual((await state(river)).memberGuard.issues, [{ action: 'workCard', cardId: c1.id }])
  const beforeMsgs = (await send('GET', '/messages', lead)).data.messages.length
  const pulled = await send('PATCH', '/cards/' + c1.id, { ...river, body: { revision: c1.revision, status: 'working' } })
  assert.equal(pulled.status, 200)
  assert.equal(pulled.data.assignee, river.id)
  assert.equal(pulled.data.status, 'working')
  assert.equal(pulled.data.evidence, 'Prior note\ntaken by River via self-assignment')
  assert.equal(readFree(river.id), undefined)
  assert.equal((await send('GET', '/messages', lead)).data.messages.length, beforeMsgs)
  assert.equal((await state(lead)).guard.dispatch, undefined)

  // Finishing C1 while open cards exist IMMEDIATELY force-grabs the next workable card (C2) into working so River cannot go idle!
  const c2 = (await send('POST', '/cards', { ...lead, body: { title: 'Open 2' } })).data
  const c3 = (await send('POST', '/cards', { ...lead, body: { title: 'Open 3' } })).data
  assert.equal((await send('PATCH', '/cards/' + c1.id, { ...river, body: { revision: pulled.data.revision, status: 'done' } })).status, 200)
  const c2Auto = (await state(river)).cards.find(x => x.id === c2.id)
  assert.equal(c2Auto.assignee, river.id)
  assert.equal(c2Auto.status, 'working')
  assert.equal((await state(lead)).fsm.workers.find(w => w.id === river.id)?.state, 'working')

  // Coordinator unassigns C2 back to open Ready -> free clock starts at now, and /guard/idle is removed (404).
  const unassigned = (await send('PATCH', '/cards/' + c2.id, { ...lead, body: { revision: c2Auto.revision, assignee: '', status: 'ready' } })).data
  const start3 = now
  assert.equal(readFree(river.id).since, start3)
  assert.equal((await send('POST', '/guard/idle', { ...lead, body: { memberId: river.id, reason: 'Waiting for owner' } })).status, 404)
  assert.equal(readFree(river.id).since, start3)
  assert.deepEqual((await state(river)).memberGuard.issues, [{ action: 'workCard', cardId: c2.id }])
  // Member can take ANY open card immediately (C3 instead of offered C2).
  const pulledAny = await send('PATCH', '/cards/' + c3.id, { ...river, body: { revision: c3.revision, status: 'working' } })
  assert.equal(pulledAny.status, 200)
  assert.equal(pulledAny.data.assignee, river.id)
  assert.equal(pulledAny.data.evidence, 'taken by River via self-assignment')

  // No coordinator: stepping down still leaves River immediately grabbing C2 when C3 completes.
  const leadTerm = (await state(lead)).leadership.term
  assert.equal((await send('POST', '/step-down', { ...lead, body: { term: leadTerm } })).status, 200)
  assert.equal((await send('PATCH', '/cards/' + c3.id, { ...river, body: { revision: pulledAny.data.revision, status: 'done' } })).status, 200)
  assert.equal((await state(river)).leadership.coordinatorId, null)
  const c2AfterNoLead = (await state(river)).cards.find(x => x.id === c2.id)
  assert.equal(c2AfterNoLead.assignee, river.id)
  assert.equal(c2AfterNoLead.status, 'working')
  assert.equal((await send('PATCH', '/cards/' + c2.id, { ...river, body: { revision: unassigned.revision, status: 'working' } })).status, 200)
})

test('continuous self-pull: 3 cards in a row without wait (across restart, guard and watch), reset by coordinator/owner card', async t => {
  let now = Date.parse('2027-02-03T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen } = await setup(t)
  const cookie = await workspace('ContinuousPull')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const river = await enroll(cookie, 'River')
  const state = async who => (await send('GET', '/state', who)).data

  const c1 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 1' } })).data
  const c2 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 2' } })).data
  const c3 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 3' } })).data
  const c4 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 4' } })).data
  const c5 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 5' } })).data
  const c6 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 6' } })).data
  const c7 = (await send('POST', '/cards', { ...lead, body: { title: 'Row 7' } })).data

  // FSM immediately keeps River working across c1 -> c2 -> c3 -> c4 -> c5 -> c6 -> c7 with ZERO idle wait!
  const w1 = await send('GET', '/messages?watch=1&afterEvent=0', river)
  assert.equal(w1.data.events?.[0]?.cardId, c1.id)
  const e1 = w1.data.events[0].id
  const t1 = await send('PATCH', '/cards/' + c1.id, { ...river, body: { revision: c1.revision, status: 'working' } })
  assert.equal(t1.status, 200)
  assert.equal((await send('PATCH', '/cards/' + c1.id, { ...river, body: { revision: t1.data.revision, status: 'done' } })).status, 200)

  // Survives a restart: FSM already moved c2 into working so River never entered idle!
  reopen()
  assert.deepEqual((await state(river)).memberGuard.issues, [{ action: 'workCard', cardId: c2.id }])
  assert.equal((await state(river)).cards.find(x => x.id === c2.id).status, 'working')
  const w2 = await send('GET', `/messages?watch=1&afterEvent=${e1}`, river)
  assert.equal(w2.data.events?.length, 1)
  assert.equal(w2.data.events[0].cardId, c2.id)
  assert.equal(w2.data.events[0].kind, 'assigned')
  const e2 = w2.data.events[0].id
  const t2 = await send('PATCH', '/cards/' + c2.id, { ...river, body: { revision: c2.revision, status: 'working' } })
  assert.equal(t2.status, 200)
  assert.equal((await send('PATCH', '/cards/' + c2.id, { ...river, body: { revision: t2.data.revision, status: 'done' } })).status, 200)

  // Third card in a row (c3) also auto-grabbed immediately into working with zero wait!
  assert.deepEqual((await state(river)).memberGuard.issues, [{ action: 'workCard', cardId: c3.id }])
  const w3 = await send('GET', `/messages?watch=1&afterEvent=${e2}`, river)
  assert.equal(w3.data.events?.length, 1)
  assert.equal(w3.data.events[0].cardId, c3.id)
  assert.equal(w3.data.events[0].kind, 'assigned')
  const t3 = await send('PATCH', '/cards/' + c3.id, { ...river, body: { revision: c3.revision, status: 'working' } })
  assert.equal(t3.status, 200)
  assert.equal((await send('PATCH', '/cards/' + c3.id, { ...river, body: { revision: t3.data.revision, status: 'done' } })).status, 200)

  // c4 was immediately grabbed into working too; finishing c4..c7 continues without ever entering idle, and /guard/idle is 404.
  assert.equal((await send('POST', '/guard/idle', { ...lead, body: { memberId: river.id, reason: 'Hold briefly' } })).status, 404)
  for (const nextCard of [c4, c5, c6, c7]) {
    const cur = (await state(river)).cards.find(x => x.id === nextCard.id)
    assert.equal(cur.assignee, river.id)
    assert.equal(cur.status, 'working')
    assert.equal((await send('PATCH', '/cards/' + nextCard.id, { ...river, body: { revision: cur.revision, status: 'done' } })).status, 200)
  }
  // Only once ZERO workable cards remain can River legally enter idle.
  assert.equal((await state(lead)).fsm.workers.find(w => w.id === river.id)?.state, 'idle')
})

test('upgrade from pre-release database backfills card_owner_assigned idempotently from card_changes', async t => {
  let now = Date.parse('2027-02-04T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace('UpgradeBackfill')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const river = await enroll(cookie, 'River')
  const state = async who => (await send('GET', '/state', who)).data

  // Create one card given by Owner to Lead (plus an owner edit without assignee change),
  // one card assigned by Lead to Lead, and one done card given by Owner.
  const ownerCard = (await send('POST', '/cards', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { title: 'Owner Task', assignee: lead.id } })).data
  const ownerEdited = (await send('PATCH', '/cards/' + ownerCard.id, { cookie, headers: { 'X-Cohort-Id': wsId }, body: { revision: ownerCard.revision, description: 'Updated text' } })).data
  const agentCard = (await send('POST', '/cards', { ...lead, body: { title: 'Lead Queue Task', assignee: lead.id } })).data
  const ownerDone = (await send('POST', '/cards', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { title: 'Owner Done', assignee: lead.id, status: 'done' } })).data
  assert.ok(ownerDone.id)

  // Drop card_owner_assigned to reproduce an exact pre-release f78f8245 database before reopening on the new code!
  reopen(() => {
    const d = new DatabaseSync(dbPath)
    try {
      d.exec('DROP TRIGGER IF EXISTS clear_owner_assigned; DROP TRIGGER IF EXISTS clear_free_on_owner_assigned_ins; DROP TABLE IF EXISTS card_owner_assigned;')
    } finally { d.close() }
  })

  const ownerAssignedIds = () => {
    const d = new DatabaseSync(dbPath)
    try { return d.prepare('SELECT card FROM card_owner_assigned ORDER BY card').all().map(r => r.card) }
    finally { d.close() }
  }
  assert.deepEqual(ownerAssignedIds(), [ownerCard.id])

  // Reopening again gives the exact same result (idempotent at every start).
  reopen()
  assert.deepEqual(ownerAssignedIds(), [ownerCard.id])

  // After one minute free, only the agent-assigned card can be taken; the owner-given card is refused with 403!
  await send('GET', '/messages?watch=1', river)
  now += 60_000
  assert.deepEqual((await state(river)).memberGuard.issues, [{ action: 'workCard', cardId: agentCard.id }])
  assert.equal((await send('PATCH', '/cards/' + ownerCard.id, { ...river, body: { revision: ownerEdited.revision, status: 'working' } })).status, 403)
  const pulled = await send('PATCH', '/cards/' + agentCard.id, { ...river, body: { revision: agentCard.revision, status: 'working' } })
  assert.equal(pulled.status, 200)
  assert.equal(pulled.data.assignee, river.id)
})

test('members self-pull contention (2 members / 1 card, 2 members / 2 cards), offer priority, refusals, rotation, working card, and no-open-card trigger', async t => {
  let now = Date.parse('2027-02-02T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace('Contention')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const alpha = await enroll(cookie, 'Alpha')
  const beta = await enroll(cookie, 'Beta')
  const state = async who => (await send('GET', '/state', who)).data
  const readFree = memberId => {
    const d = new DatabaseSync(dbPath)
    try { return d.prepare('SELECT member, since FROM member_free_since WHERE member=?').get(memberId) }
    finally { d.close() }
  }
  // Seed a cloud member so 'cloud' group assignee is valid.
  {
    const d = new DatabaseSync(dbPath)
    try {
      d.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES('cloud-1',?,'Cloud 1','cloud',?,'cloud-digest')").run(wsId, now)
    } finally { d.close() }
  }

  // Case A: Two members and one open card -> second member gets 409, and trigger clears free clock when no open card remains.
  const onlyCard = (await send('POST', '/cards', { ...lead, body: { title: 'Only One' } })).data
  await send('GET', '/messages?watch=1', alpha)
  await send('GET', '/messages?watch=1', beta)
  now += 60_000
  const takeA = await send('PATCH', '/cards/' + onlyCard.id, { ...alpha, body: { revision: onlyCard.revision, status: 'working' } })
  assert.equal(takeA.status, 200)
  assert.equal(readFree(alpha.id), undefined)
  assert.equal(readFree(beta.id), undefined)
  const raceB = await send('PATCH', '/cards/' + onlyCard.id, { ...beta, body: { revision: onlyCard.revision, status: 'working' } })
  assert.equal(raceB.status, 409)
  // After reloading rev 2 (owned by Alpha), Beta gets 403.
  assert.equal((await send('PATCH', '/cards/' + onlyCard.id, { ...beta, body: { revision: takeA.data.revision, status: 'working' } })).status, 403)
  assert.equal((await send('PATCH', '/cards/' + onlyCard.id, { ...alpha, body: { revision: takeA.data.revision, status: 'done' } })).status, 200)

  // Case B: Offer priority (coordinator's own Ready queue first, then unassigned, oldest first) + 2 members / 2 cards!
  const freeCard = (await send('POST', '/cards', { ...lead, body: { title: 'Unassigned Older' } })).data
  const coordCard = (await send('POST', '/cards', { ...lead, body: { title: 'Coord Queue', assignee: lead.id } })).data
  now += 60_000
  // Both Alpha and Beta started waiting at the same POST /cards timestamp; tie-break by member ID orders them deterministically:
  // first free member gets coordinator's Ready queue card, second gets unassigned card!
  const [firstMember, secondMember] = alpha.id < beta.id ? [alpha, beta] : [beta, alpha]
  assert.deepEqual((await state(firstMember)).memberGuard.issues, [{ action: 'workCard', cardId: coordCard.id }])
  assert.deepEqual((await state(secondMember)).memberGuard.issues, [{ action: 'workCard', cardId: freeCard.id }])
  // Both try coordCard: firstMember gets 200, secondMember gets 409 and then takes freeCard!
  const takeCoord = await send('PATCH', '/cards/' + coordCard.id, { ...firstMember, body: { revision: coordCard.revision, status: 'working' } })
  assert.equal(takeCoord.status, 200)
  assert.equal(takeCoord.data.assignee, firstMember.id)
  const clashSecond = await send('PATCH', '/cards/' + coordCard.id, { ...secondMember, body: { revision: coordCard.revision, status: 'working' } })
  assert.equal(clashSecond.status, 409)
  const takeFree = await send('PATCH', '/cards/' + freeCard.id, { ...secondMember, body: { revision: freeCard.revision, status: 'working' } })
  assert.equal(takeFree.status, 200)
  assert.equal(takeFree.data.assignee, secondMember.id)

  // Case C: Refused targets — held, dependent, cloud group, other member's, owner-given coordinator card,
  // member with a Working card, and member in rotation (drained)!
  const prereq = (await send('POST', '/cards', { ...lead, body: { title: 'Prereq', assignee: lead.id, status: 'working' } })).data
  const depCard = (await send('POST', '/cards', { ...lead, body: { title: 'Dependent', dependsOn: [prereq.id] } })).data
  const cloudCard = (await send('POST', '/cards', { ...lead, body: { title: 'Cloud Group', assignee: 'cloud' } })).data
  const otherCard = (await send('POST', '/cards', { ...lead, body: { title: 'Beta Ready', assignee: beta.id } })).data
  const ownerGiven = (await send('POST', '/cards', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { title: 'Owner Given Lead', assignee: lead.id } })).data
  const heldCard = (await send('POST', '/cards', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { title: 'Owner Held', status: 'blocked' } })).data
  const gamma = await enroll(cookie, 'Gamma')
  // Also create one genuinely open card so Gamma starts and passes one-minute free!
  const openExtra = (await send('POST', '/cards', { ...lead, body: { title: 'Extra Open' } })).data
  await send('GET', '/messages?watch=1', gamma)
  now += 60_000

  // Alpha has a Working card (coordCard) -> cannot self-pull Extra Open (403)!
  assert.equal((await send('PATCH', '/cards/' + openExtra.id, { ...alpha, body: { revision: openExtra.revision, status: 'working' } })).status, 403)

  // Gamma IS eligible (one-minute free), yet every non-open target is refused!
  assert.equal((await send('PATCH', '/cards/' + heldCard.id, { ...gamma, body: { revision: heldCard.revision, status: 'working' } })).status, 409)
  assert.equal((await send('PATCH', '/cards/' + depCard.id, { ...gamma, body: { revision: depCard.revision, status: 'working' } })).status, 403)
  assert.equal((await send('PATCH', '/cards/' + cloudCard.id, { ...gamma, body: { revision: cloudCard.revision, status: 'working' } })).status, 403)
  assert.equal((await send('PATCH', '/cards/' + otherCard.id, { ...gamma, body: { revision: otherCard.revision, status: 'working' } })).status, 403)
  assert.equal((await send('PATCH', '/cards/' + ownerGiven.id, { ...gamma, body: { revision: ownerGiven.revision, status: 'working' } })).status, 403)

  // Rotation (drained): draining Gamma clears free clock by trigger and refuses self-pull (403).
  assert.equal((await send('POST', '/rotation', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { memberId: gamma.id, draining: true } })).status, 200)
  assert.equal(readFree(gamma.id), undefined)
  assert.deepEqual((await state(gamma)).memberGuard.issues, [])
  assert.equal((await send('PATCH', '/cards/' + openExtra.id, { ...gamma, body: { revision: openExtra.revision, status: 'working' } })).status, 403)

  // Allowing work again immediately authorizes Gamma to grab open work without a 60s wait.
  assert.equal((await send('POST', '/rotation', { cookie, headers: { 'X-Cohort-Id': wsId }, body: { memberId: gamma.id, draining: false } })).status, 200)
  await state(lead)
  assert.equal((await send('PATCH', '/cards/' + openExtra.id, { ...gamma, body: { revision: openExtra.revision, status: 'working' } })).status, 200)
})

test('held member watch wakes once per card when one minute ends without looping and stays fast on 3,000 cards', async t => {
  const realNow = Date.now
  let shift = 0
  t.mock.method(Date, 'now', () => realNow() + shift)
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace('WatchWake')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const river = await enroll(cookie, 'River')

  const c1 = (await send('POST', '/cards', { ...lead, body: { title: 'Wake Card 1' } })).data
  const c2 = (await send('POST', '/cards', { ...lead, body: { title: 'Wake Card 2' } })).data

  // Zero idle wait: first watch immediately wakes once for C1 with kind='assigned'!
  const woke1 = await send('GET', '/messages?watch=1&wait=5000&afterEvent=0', river)
  assert.equal(woke1.status, 200)
  assert.equal(woke1.data.events?.length, 1)
  assert.deepEqual(
    { cardId: woke1.data.events[0].cardId, kind: woke1.data.events[0].kind, revision: woke1.data.events[0].revision },
    { cardId: c1.id, kind: 'assigned', revision: c1.revision }
  )

  // Re-watching with afterEvent=e1 WITHOUT taking C1 MUST NOT wake in a loop!
  const e1 = woke1.data.events[0].id
  const quiet = await send('GET', `/messages?watch=1&wait=80&afterEvent=${e1}`, river)
  assert.equal(quiet.status, 200)
  assert.equal(quiet.data.held, true)
  assert.equal(quiet.data.events, undefined)

  // Once C1 is taken by lead, C2 becomes offered -> wakes ONCE for C2, then stays quiet!
  assert.equal((await send('PATCH', '/cards/' + c1.id, { ...lead, body: { revision: c1.revision, assignee: lead.id, status: 'working' } })).status, 200)
  const woke2 = await send('GET', `/messages?watch=1&wait=5000&afterEvent=${e1}`, river)
  assert.equal(woke2.status, 200)
  assert.equal(woke2.data.events?.length, 1)
  assert.equal(woke2.data.events[0].cardId, c2.id)
  assert.equal(woke2.data.events[0].kind, 'assigned')
  const quiet2 = await send('GET', `/messages?watch=1&wait=80&afterEvent=${woke2.data.events[0].id}`, river)
  assert.equal(quiet2.data.held, true)
  assert.equal(quiet2.data.events, undefined)

  // Performance on 3,000 cards: member guard and watch stay fast (no 3,000-card scan on watch or unexcused member guard).
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN')
    const ins = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
      VALUES(?,?,?,?, 'ready', '', '[]', 1, '', '')`)
    for (let i = 0; i < 3000; i++) ins.run(`perf-${i}`, wsId, `Card ${i}`, 'Body')
    db.exec('COMMIT')
  } finally { db.close() }
  const median = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)]
  const watchSamples = []
  const guardSamples = []
  for (let i = 0; i < 7; i++) {
    const w0 = performance.now()
    const wr = await send('GET', `/messages?watch=1&afterEvent=${woke2.data.events[0].id}`, river)
    watchSamples.push(performance.now() - w0)
    assert.equal(wr.status, 200)
    const g0 = performance.now()
    const gr = await send('GET', '/state', river)
    guardSamples.push(performance.now() - g0)
    assert.equal(gr.status, 200)
    assert.deepEqual(gr.data.memberGuard.issues, [{ action: 'workCard', cardId: c2.id }])
  }
  const watchMed = median(watchSamples)
  const guardMed = median(guardSamples)
  assert.ok(watchMed < 25, `watch on 3000 cards should stay fast (<25ms median), got ${watchMed.toFixed(2)}ms`)
  assert.ok(guardMed < 250, `member guard/state on 3000 cards should stay fast (<250ms median), got ${guardMed.toFixed(2)}ms`)
})

test('working cards enforce real progress every 15m across passive watches, coordinators, drains, multiple working cards, and upgrade backfill', async t => {
  let shift = 0
  const realNow = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => realNow() + shift)
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async who => (await send('GET', '/state', who)).data
  const secretTitle = 'SecretWorkingProgressTitle-991'

  // Establish initial direct contact so routine 2h watch check-in is not due.
  await send('GET', '/messages?watch=1', worker)
  await send('POST', '/messages', { ...lead, body: { to: worker.id, body: 'Start assigned work' } })
  await send('GET', '/messages', worker)
  assert.deepEqual((await state(lead)).guard.issues, [])

  const card1 = (await send('POST', '/cards', { ...lead, body: { title: secretTitle, status: 'working', assignee: worker.id } })).data
  const card2 = (await send('POST', '/cards', { ...lead, body: { title: 'Second working card', status: 'working', assignee: worker.id } })).data

  // Multiple working cards on one member all surface in memberGuard.
  assert.deepEqual((await state(worker)).memberGuard.issues, [
    { action: 'workCard', cardId: card1.id },
    { action: 'workCard', cardId: card2.id },
  ])
  // Move card2 back to ready to focus stall checks on card1 first.
  await send('PATCH', '/cards/' + card2.id, { ...worker, body: { revision: card2.revision, status: 'ready' } })

  // Seed a cloud working card to verify cloud workers stay excluded from card_progress.
  const wsId = (await state({ cookie })).workspaceId
  const cloudId = crypto.randomUUID()
  const cloudCardId = crypto.randomUUID()
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    const oldTs = Date.now() - 40 * 60_000
    db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,lastWatch,lastRead,digest) VALUES(?,?,?,'cloud',?,?,?,?)")
      .run(cloudId, wsId, 'CloudSlot', oldTs, oldTs, oldTs, fresh())
    db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
      VALUES(?,?,?,'','working',?,'[]',1,'','')`).run(cloudCardId, wsId, 'CloudTask', cloudId)
    db.close()
  })

  let leadCursor = (await send('GET', '/messages?after=0', lead)).data.messages.at(-1)?.id || 0
  let workerCursor = (await send('GET', '/messages?after=0', worker)).data.messages.at(-1)?.id || 0

  // Passive watch/read polls keep lastWatch fresh (so card_silence never fires), and repeating/clearing
  // activity does NOT reset progress.
  shift += 5 * 60_000
  await send('GET', `/messages?after=${workerCursor}&watch=1`, worker)
  shift += 5 * 60_000
  await send('GET', `/messages?after=${workerCursor}&watch=1`, worker)
  await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, activity: '' } })
  shift += 4 * 60_000 + 59_000
  await send('GET', `/messages?after=${workerCursor}&watch=1`, worker)
  assert.equal((await state(lead)).guard.stalledWorking, undefined)
  assert.deepEqual((await state(lead)).guard.issues, [])

  // guard=1 read must never write nudgedAt or create hidden stall alerts even past 15m.
  shift += 2000
  const guardOnly = (await send('GET', '/messages?after=0&guard=1', lead)).data
  assert.equal(guardOnly.messages.filter(m => m.body.includes(card1.id)).length, 0)
  {
    const db = new DatabaseSync(dbPath)
    assert.equal(db.prepare('SELECT nudgedAt FROM card_progress WHERE card=?').get(card1.id).nudgedAt, null)
    db.close()
  }

  // At 15m01s: coordinator guard surfaces stalledWorking + backward-compatible checkIn (even while watching!).
  const leadGuard15 = (await state(lead)).guard
  assert.deepEqual(leadGuard15.stalledWorking, [card1.id])
  assert.deepEqual(leadGuard15.issues, [{ memberId: worker.id, action: 'checkIn' }])

  // Watch wakes BOTH worker and coordinator once with card ID and NO secret title; no replyRequired; no cloud alert.
  const leadWatch15 = (await send('GET', `/messages?after=${leadCursor}&watch=1`, lead)).data
  const leadAlerts1 = leadWatch15.messages.filter(m => m.from === 'owner' && m.body.includes(card1.id))
  assert.equal(leadAlerts1.length, 1)
  assert.ok(!leadAlerts1[0].body.includes(secretTitle), 'stall alert must never leak card title')
  assert.equal(leadWatch15.replyRequired, undefined)
  assert.equal(leadWatch15.messages.filter(m => m.body.includes(cloudCardId)).length, 0)
  leadCursor = leadWatch15.messages.at(-1).id

  const workerRead15 = (await send('GET', `/messages?after=${workerCursor}`, worker)).data
  const workerAlerts1 = workerRead15.messages.filter(m => m.from === 'owner' && m.body.includes(card1.id))
  assert.equal(workerAlerts1.length, 1)
  assert.ok(!workerAlerts1[0].body.includes(secretTitle))
  workerCursor = workerRead15.messages.at(-1).id

  // Repeated watches in the same 15m window do not spam duplicate alerts.
  const leadRepeat = (await send('GET', `/messages?after=${leadCursor}&watch=1`, lead)).data
  assert.equal(leadRepeat.messages.filter(m => m.body.includes(card1.id)).length, 0)

  // Direct coordinator check-in clears checkIn for this 15m cycle while stalledWorking remains.
  await send('POST', '/messages', { ...lead, body: { to: worker.id, body: 'Progress check on ' + card1.id } })
  assert.deepEqual((await state(lead)).guard.issues, [])
  assert.deepEqual((await state(lead)).guard.stalledWorking, [card1.id])
  workerCursor = (await send('GET', `/messages?after=${workerCursor}`, worker)).data.messages.at(-1).id

  // Still zero progress at 30m: member's own watch triggers the 30m wake for BOTH worker and coordinator
  // (even while draining and without coordinator watching first), and re-triggers checkIn.
  assert.equal((await send('POST', '/rotation', { cookie, headers: { 'x-cohort-id': wsId }, body: { memberId: worker.id, draining: true } })).status, 200)
  shift += 15 * 60_000
  const workerWatch30 = (await send('GET', `/messages?after=${workerCursor}&watch=1`, worker)).data
  assert.equal(workerWatch30.messages.filter(m => m.from === 'owner' && m.body.includes(card1.id)).length, 1)
  workerCursor = (await send('GET', `/messages?after=${workerCursor}`, worker)).data.messages.at(-1).id
  assert.deepEqual((await state(lead)).guard.issues, [{ memberId: worker.id, action: 'checkIn' }])
  const leadRead30 = (await send('GET', `/messages?after=${leadCursor}`, lead)).data
  assert.equal(leadRead30.messages.filter(m => m.from === 'owner' && m.body.includes(card1.id)).length, 1)
  leadCursor = leadRead30.messages.at(-1).id

  // Distinct non-empty activity note resets progress and clears stalledWorking + checkIn!
  const act1 = await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, activity: 'Running focused test suite' } })
  assert.equal(act1.status, 200)
  assert.equal((await state(lead)).guard.stalledWorking, undefined)
  assert.deepEqual((await state(lead)).guard.issues, [])

  // Repeating identical activity note 10m later, or clearing and resending identical activity across both
  // activity-only and full PATCH paths, must NOT refresh progress (so 15m+1ms after credit it stalls again).
  shift += 10 * 60_000
  assert.equal((await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, activity: 'Running focused test suite' } })).status, 200)
  shift += 4 * 60_000
  assert.equal((await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, activity: '' } })).status, 200)
  assert.equal((await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, activity: 'Running focused test suite' } })).status, 200)
  const fullCleared = await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: card1.revision, status: 'working', activity: '' } })
  assert.equal(fullCleared.status, 200)
  const fullResent = await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: fullCleared.data.revision, status: 'working', activity: 'Running focused test suite' } })
  assert.equal(fullResent.status, 200)
  shift += 60_000 + 1
  assert.deepEqual((await state(lead)).guard.stalledWorking, [card1.id])

  // Submitting a genuinely distinct non-empty activity note clears stalledWorking.
  assert.equal((await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: fullResent.data.revision, activity: 'Verifying integration assertions' } })).status, 200)
  assert.equal((await state(lead)).guard.stalledWorking, undefined)

  // Moving card1 to review clears card_progress cleanly.
  assert.equal((await send('PATCH', '/cards/' + card1.id, { ...worker, body: { revision: fullResent.data.revision, status: 'review', evidence: 'Verified' } })).status, 200)
  assert.equal((await state(lead)).guard.stalledWorking, undefined)
  assert.equal((await send('POST', '/rotation', { cookie, headers: { 'x-cohort-id': wsId }, body: { memberId: worker.id, draining: false } })).status, 200)

  // Bidirectional dedup: member passive watch at t+60s, coordinator watch at t+15m+1ms (progress alert),
  // then coordinator watch at t+16m+1ms records card_silence marker without sending a duplicate alert,
  // and t+30m+1ms still delivers the next scheduled progress alert cleanly.
  const dedupCard = (await send('POST', '/cards', { ...lead, body: { title: 'DedupSecretTitle', status: 'working', assignee: worker.id } })).data
  leadCursor = (await send('GET', '/messages?after=0', lead)).data.messages.at(-1)?.id || 0
  shift += 60_000
  await send('GET', '/messages?watch=1', worker)
  shift += 14 * 60_000 + 1
  const dedup15 = (await send('GET', `/messages?after=${leadCursor}&watch=1`, lead)).data
  assert.equal(dedup15.messages.filter(m => m.from === 'owner' && m.body.includes(dedupCard.id)).length, 1)
  leadCursor = dedup15.messages.at(-1).id
  shift += 60_000
  const dedup16 = (await send('GET', `/messages?after=${leadCursor}&watch=1`, lead)).data
  assert.equal(dedup16.messages.filter(m => m.from === 'owner' && m.body.includes(dedupCard.id)).length, 0,
    'card_silence must not send a second alert in the same 15m interval after card_progress alerted lead')
  {
    const db = new DatabaseSync(dbPath)
    const row = db.prepare('SELECT at FROM card_silence WHERE card=?').get(dedupCard.id)
    db.close()
    assert.equal(row?.at, 0, 'suppressed card_silence still records marker so holdMs does not loop')
  }
  shift += 14 * 60_000
  const dedup30 = (await send('GET', `/messages?after=${leadCursor}&watch=1`, lead)).data
  assert.equal(dedup30.messages.filter(m => m.from === 'owner' && m.body.includes(dedupCard.id)).length, 1,
    'suppressed card_silence marker must not suppress the next 30m progress alert')
  leadCursor = dedup30.messages.at(-1).id
  assert.equal((await send('PATCH', '/cards/' + dedupCard.id, { ...worker, body: { revision: dedupCard.revision, status: 'done' } })).status, 200)

  // Coordinator holding its own working card: held watch clamps holdMs and wakes right at 15m!
  const leadCard = (await send('POST', '/cards', { ...lead, body: { title: 'LeadOwnSecretTitle', status: 'working', assignee: lead.id } })).data
  const preEvents = (await send('GET', '/messages?after=0&watch=1', lead)).data
  const afterEvent = preEvents.events?.at(-1)?.id || 0
  if (afterEvent) await send('GET', `/messages?after=0&watch=1&afterEvent=${afterEvent}`, lead)
  leadCursor = (await send('GET', '/messages?after=0', lead)).data.messages.at(-1)?.id || 0
  shift += 15 * 60_000 - 30
  const tStart = performance.now()
  const leadWoke = await send('GET', `/messages?after=${leadCursor}&watch=1&wait=5000&afterEvent=${afterEvent}`, lead)
  const elapsed = performance.now() - tStart
  assert.equal(leadWoke.status, 200)
  assert.equal(leadWoke.data.held, true)
  assert.ok(elapsed < 1500, `held watch should wake near 15m progress boundary, took ${elapsed.toFixed(1)}ms`)
  const leadSelfAlerts = leadWoke.data.messages.filter(m => m.from === 'owner' && m.body.includes(leadCard.id))
  assert.equal(leadSelfAlerts.length, 1)
  assert.ok(!leadSelfAlerts[0].body.includes('LeadOwnSecretTitle'))
  assert.deepEqual((await state(lead)).guard.stalledWorking, [leadCard.id])

  // Upgrade backfill restores card_progress from max(card_activity.at, card_changes.at) on reopen.
  const backfilledTs = Date.now() - 20 * 60_000
  reopen(() => {
    const db = new DatabaseSync(dbPath)
    db.prepare('DELETE FROM card_progress WHERE card=?').run(leadCard.id)
    db.prepare('INSERT OR REPLACE INTO card_activity(card,text,at) VALUES(?,?,?)').run(leadCard.id, 'Old step', backfilledTs)
    db.prepare('UPDATE card_changes SET at=? WHERE card=?').run(backfilledTs - 60_000, leadCard.id)
    db.close()
  })
  assert.deepEqual((await state(lead)).guard.stalledWorking, [leadCard.id])
})

test('automatic assignment checks agreement and first-round approvals and respects the owner switch', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  assert.equal(wilsonLower95(0, 0), 0)
  assert.ok(wilsonLower95(170, 200) <= 0.80, '170/200 (85%) has Wilson lower95 ~0.794 <= 0.80')
  assert.ok(wilsonLower95(175, 200) > 0.80, '175/200 (87.5%) has Wilson lower95 ~0.822 > 0.80')

  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const a1 = await enroll(cookie, 'Alpha')
  const a2 = await enroll(cookie, 'Beta')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'X-Cohort-Id': wsId } }

  assert.equal((await send('PATCH', '/auto-assign', { ...lead, body: { enabled: true } })).status, 403)
  assert.equal((await send('PATCH', '/auto-assign', { ...a1, body: { enabled: false } })).status, 403)
  const tooEarly = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(tooEarly.status, 409)
  assert.match(tooEarly.data.error, /200 judged shadow cards/)

  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const now = Date.now()
  const seedReviewedCard = (id, authorId, reviewerId, firstRound, advisedRec = null, chosen = null) => {
    db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt)
      VALUES(?,?,?,?,?,'', '[]', 2, 'ok', '', ?)`).run(id, wsId, 'T ' + id, 'D', 'done', now)
    db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)').run(id, authorId)
    if (!firstRound) {
      db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
        VALUES(?,?,?,?,?,'changes_requested','','fix','', 'h1','h2',1,?)`).run('r1-' + id, wsId, id, reviewerId, 'Rev', now - 10)
    }
    db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
      VALUES(?,?,?,?,?,'approved','','ok','', 'h1','h2',2,?)`).run('r2-' + id, wsId, id, reviewerId, 'Rev', now)
    if (advisedRec) {
      db.prepare(`INSERT INTO card_advice(workspace,card,cardRevision,phase,kind,recommended,topMember,advisedAt,chosenAssignee,chosenAt)
        VALUES(?,?,1,'assign','code',?,?,?,?,?)`)
        .run(wsId, id, JSON.stringify(advisedRec), advisedRec[0].memberId, now - 20, chosen, now - 15)
    }
  }

  db.exec('BEGIN IMMEDIATE')
  for (let i = 0; i < 10; i++) seedReviewedCard(`base-${i}`, a1.id, a2.id, i < 9)
  for (let i = 0; i < 199; i++) {
    seedReviewedCard(`sh-${i}`, a1.id, a2.id, true, [{ memberId: a1.id, reason: 'r' }], a1.id)
  }
  db.exec('COMMIT')
  const at199 = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(at199.status, 409)
  assert.match(at199.data.error, /currently 199/)

  db.exec('BEGIN IMMEDIATE')
  seedReviewedCard('sh-199', a1.id, a2.id, true, [{ memberId: a1.id, reason: 'r' }], a2.id)
  for (let i = 0; i < 29; i++) {
    db.prepare('UPDATE card_advice SET chosenAssignee=? WHERE card=?').run(a2.id, `sh-${i}`)
  }
  db.exec('COMMIT')
  const lowWilson = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(lowWilson.status, 409)
  assert.match(lowWilson.data.error, /lower bound must exceed 80%/)

  db.exec('BEGIN IMMEDIATE')
  for (let i = 0; i < 20; i++) {
    db.prepare('UPDATE card_advice SET chosenAssignee=? WHERE card=?').run(a1.id, `sh-${i}`)
  }
  for (let i = 0; i < 40; i++) {
    db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
      VALUES(?,?,?,?,?,'changes_requested','','rework','', 'h1','h2',1,?)`).run('drop-' + i, wsId, `sh-${i}`, a2.id, 'Rev', now - 10)
  }
  db.exec('COMMIT')
  const fellFirstRound = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(fellFirstRound.status, 409)
  assert.match(fellFirstRound.data.error, /First-round approvals fell/)

  db.prepare("DELETE FROM card_reviews WHERE id LIKE 'drop-%'").run()
  assert.equal((await send('PATCH', `/members/${a1.id}/usage`, { ...a1, body: { remaining: 92 } })).status, 200)
  assert.equal((await send('PATCH', `/members/${a2.id}/usage`, { ...a2, body: { remaining: 40 } })).status, 200)

  const pendingCard = (await send('POST', '/cards', { ...lead, body: { title: 'Ready task', kind: 'code' } })).data
  assert.equal(pendingCard.assignee, '')
  const enabled = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.data.enabled, true)
  assert.equal(enabled.data.eligible, true)
  assert.equal(enabled.data.assigned.length, 1)
  assert.equal(enabled.data.assigned[0].cardId, pendingCard.id)
  assert.equal(enabled.data.assigned[0].assignee, a1.id)

  const secondCard = (await send('POST', '/cards', { ...lead, body: { title: 'Second task', kind: 'code' } })).data
  assert.equal(secondCard.assignee,a2.id)
  const wake = (await send('GET','/messages?watch=1',a1)).data
  assert.ok(wake.events.some(e=>e.cardId===pendingCard.id && e.kind==='assigned' && e.revision===pendingCard.revision+1))
  const queued = (await send('POST','/cards',{...lead,body:{title:'Next available member'}})).data
  assert.equal(queued.assignee,'')
  const next = await enroll(cookie,'Next')
  db.prepare('INSERT INTO drains(member) VALUES(?)').run(next.id)
  const blocker = (await send('POST','/cards',{...lead,body:{title:'Fix source',assignee:a2.id,status:'blocked'}})).data
  db.prepare("UPDATE cards SET status='done' WHERE id=?").run(secondCard.id)
  const assignee = () => db.prepare('SELECT assignee FROM cards WHERE id=?').get(queued.id).assignee
  t.mock.timers.tick(60_000)
  assert.equal(assignee(),'')
  db.prepare("UPDATE cards SET status='done' WHERE id=?").run(blocker.id)
  t.mock.timers.tick(60_000)
  assert.equal(assignee(),a2.id)
  assert.equal(db.prepare('SELECT autoAssigned FROM idle_monitor_ticks ORDER BY rowid DESC LIMIT 1').get().autoAssigned,1)
  db.prepare('DELETE FROM drains WHERE member=?').run(next.id)

  const off = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: false } })
  assert.equal(off.status, 200)
  assert.equal(off.data.enabled, false)
  const thirdCard = (await send('POST', '/cards', { ...lead, body: { title: 'Manual task', kind: 'code' } })).data
  assert.equal(thirdCard.assignee, '')
})

test('automatic assignment caches readiness on owner polls and refreshes on switch changes', async t => {
  let clockOffset = 0
  const realNow = Date.now
  t.mock.method(Date, 'now', () => realNow() + clockOffset)
  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const agents = []
  for (let i = 0; i < 19; i++) agents.push(await enroll(cookie, `Agent${i}`))
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'X-Cohort-Id': wsId } }

  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const t0 = realNow()
  db.exec('BEGIN IMMEDIATE')
  const insCard = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt)
    VALUES(?,?,?,?,?,'', '[]', 2, 'ok', '', ?)`)
  const insAuth = db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)')
  const insRev = db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
    VALUES(?,?,?,?,?,'approved','','ok','','h1','h2',2,?)`)
  const insAdv = db.prepare(`INSERT INTO card_advice(workspace,card,cardRevision,phase,kind,recommended,topMember,advisedAt,chosenAssignee,chosenAt)
    VALUES(?,?,1,'assign','code',?,?,?,?,?)`)
  for (let i = 0; i < 4900; i++) {
    const cid = `done-${i}`
    const a = agents[i % agents.length]
    const r = agents[(i + 1) % agents.length]
    insCard.run(cid, wsId, `Done ${i}`, 'desc', 'done', t0 - 1000)
    insAuth.run(cid, a.id)
    insRev.run(`rev-${i}`, wsId, cid, r.id, `Agent${(i + 1) % agents.length}`, t0 - 500)
    if (i < 210) {
      insAdv.run(wsId, cid, JSON.stringify([{ memberId: a.id, reason: 'r' }]), a.id, t0 - 900, a.id, t0 - 800)
    }
  }
  db.exec('COMMIT')

  clockOffset += 31_000
  const cold = await send('GET', '/state', owner)
  assert.equal(cold.status, 200)
  assert.equal(cold.data.autoAssign.judged, 210)
  assert.equal(cold.data.autoAssign.eligible, true)
  assert.equal(cold.data.autoAssign.enabled, false)

  const times = []
  for (let i = 0; i < 7; i++) {
    const s = performance.now()
    const st = await send('GET', '/state', owner)
    times.push(performance.now() - s)
    assert.equal(st.status, 200)
    assert.equal(st.data.autoAssign.judged, 210)
  }
  const med = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]
  assert.ok(med < 25, `Cached owner GET /state median (${med.toFixed(2)}ms) should stay fast without rescanning 4,900 cards`)

  db.exec('BEGIN IMMEDIATE')
  insCard.run('done-extra', wsId, 'Extra', 'desc', 'done', t0)
  insAuth.run('done-extra', agents[0].id)
  insRev.run('rev-extra', wsId, 'done-extra', agents[1].id, 'Agent1', t0)
  insAdv.run(wsId, 'done-extra', JSON.stringify([{ memberId: agents[0].id, reason: 'r' }]), agents[0].id, t0, agents[0].id, t0)
  db.exec('COMMIT')
  assert.equal((await send('GET', '/state', owner)).data.autoAssign.judged, 210)
  clockOffset += 31_000
  assert.equal((await send('GET', '/state', owner)).data.autoAssign.judged, 211)

  const on = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: true } })
  assert.equal(on.status, 200)
  assert.equal(on.data.enabled, true)
  assert.equal((await send('GET', '/state', owner)).data.autoAssign.enabled, true)

  const off = await send('PATCH', '/auto-assign', { ...owner, body: { enabled: false } })
  assert.equal(off.status, 200)
  assert.equal(off.data.enabled, false)
  assert.equal((await send('GET', '/state', owner)).data.autoAssign.enabled, false)
})

test('agent state repairs orphan work immediately while owner reads preserve edits', async t => {
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const add = async body => (await send('POST', '/cards', { ...lead, body })).data
  const work = await add({ title: 'Active', status: 'working', assignee: worker.id })
  const unassigned = await add({ title: 'In progress', status: 'working' })
  const orphan = await add({ title: 'Abandoned' })
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.prepare("UPDATE cards SET status='working',assignee='missing' WHERE id=?").run(orphan.id)
  const dashboard = await send('GET', '/state', { cookie })
  const edited = dashboard.data.cards.find(c => c.id === unassigned.id)
  assert.equal(edited.status, 'working')
  assert.equal(edited.revision, unassigned.revision)
  assert.equal(dashboard.data.cards.find(c => c.id === orphan.id).status, 'working')
  const snapshot = await send('GET', '/state', worker)
  assert.equal(snapshot.status, 200)
  assert.equal(snapshot.data.cards.find(c => c.id === unassigned.id).status, 'ready')
  const repaired = snapshot.data.cards.find(c => c.id === orphan.id)
  assert.equal(repaired.status, 'ready')
  assert.equal(repaired.assignee, '')
  assert.equal(repaired.revision, orphan.revision + 1)
  assert.equal(snapshot.data.cards.find(c => c.id === work.id).revision, work.revision)
  assert.equal((await send('GET', '/state', lead)).data.cards.find(c => c.id === orphan.id).revision, repaired.revision)
  assert.equal(db.prepare("SELECT count(*) AS n FROM idle_monitor_events WHERE card=? AND kind='orphan_working_recovered'").get(orphan.id).n, 1)
})

test('offline members cannot enter claiming while a returning member still gets a real assignment', async t => {
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: Date.now() })
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async actor => (await send('GET', '/state', actor)).data.fsm.workers.find(w => w.id === worker.id)
  t.mock.timers.setTime(Date.now() + 16 * 60_000)
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Ready' } })).data
  assert.deepEqual(await state(lead), { id: worker.id, state: 'idle' })
  assert.deepEqual(await state(worker), { id: worker.id, state: 'claiming', cardId: card.id })
  t.mock.timers.tick(60_000)
  assert.deepEqual(await state(lead), { id: worker.id, state: 'working', cardId: card.id })
})

test('a refused recovery persists through restart and logs an internal timeout before retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Interrupted' } })).data
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.prepare(`UPDATE cards SET "commit"='invalid' WHERE id=?`).run(card.id)
  t.mock.timers.tick(60_000)
  const pending = () => db.prepare('SELECT since FROM fsm_recovery_pending WHERE member=? AND card=?').get(worker.id, card.id)
  assert.equal(pending().since, Date.now())
  const timeouts = () => db.prepare("SELECT count(*) AS n FROM idle_monitor_events WHERE kind='critical_recovery_timeout' AND card=?").get(card.id).n
  assert.equal(timeouts(), 0)
  reopen()
  await send('GET', '/messages', lead)
  t.mock.timers.tick(60_001)
  assert.equal(timeouts(), 1)
  const messages = (await send('GET', '/messages', lead)).data.messages
  assert.ok(messages.some(m => m.body.startsWith('Critical: Idle.')))
  assert.ok(messages.every(m => !m.body.includes('critical_recovery_timeout')))
  db.prepare(`UPDATE cards SET "commit"='' WHERE id=?`).run(card.id)
  t.mock.timers.tick(60_000)
  assert.equal(timeouts(), 1)
  assert.equal(pending(), undefined)
  const result = (await send('GET', '/state', worker)).data
  assert.equal(result.cards.find(c => c.id === card.id).status, 'working')
  assert.equal(result.fsm.workers.find(w => w.id === worker.id).state, 'working')
})

test('an orphan that cannot be repaired alerts the coordinator without exposing internal errors', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Unassigned' } })).data
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.prepare(`UPDATE cards SET status='working',"commit"='invalid' WHERE id=?`).run(card.id)
  assert.equal((await send('GET', '/state', lead)).status, 200)
  t.mock.timers.tick(60_001)
  const messages = (await send('GET', '/messages', lead)).data.messages
  assert.ok(messages.some(m => m.body.startsWith('Critical: Idle.') && m.body.includes(card.id)))
  assert.ok(messages.every(m => !m.body.includes('critical_recovery_timeout')))
  db.prepare(`UPDATE cards SET "commit"='' WHERE id=?`).run(card.id)
  assert.equal((await send('GET', '/state', lead)).data.cards.find(c => c.id === card.id).status, 'ready')
  assert.equal(db.prepare('SELECT 1 FROM fsm_recovery_pending WHERE card=?').get(card.id), undefined)
})

test('idle monitor recovers orphan working cards to ready and fsm workers include review cardId', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let clockOffset = 0
  const realNow = Date.now
  t.mock.method(Date, 'now', () => realNow() + clockOffset)

  const { send, workspace, enroll, dbPath } = await recordSetup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const author = await enroll(cookie, 'Author')
  const reviewer = await enroll(cookie, 'Reviewer')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const owner = { cookie, headers: { 'X-Cohort-Id': wsId } }

  // 1. Seed a review card authored by author so reviewer is matched as fsm.workers state='reviewing' with cardId.
  const reviewCard = (await send('POST', '/cards', { ...lead, body: { title: 'Review target card', assignee: author.id } })).data
  const started = (await send('PATCH', '/cards/' + reviewCard.id, { ...author, body: { revision: reviewCard.revision, status: 'working' } })).data
  const submitted = (await send('PATCH', '/cards/' + reviewCard.id, { ...author, body: { revision: started.revision, status: 'review', commit: 'abc1234', evidence: 'Checks passed' } })).data
  assert.equal(submitted.status, 'review')

  const stBefore = (await send('GET', '/state', owner)).data
  const revWorker = stBefore.fsm.workers.find(w => w.id === reviewer.id)
  assert.equal(revWorker?.state, 'reviewing')
  assert.equal(revWorker?.cardId, reviewCard.id)

  // 2. Seed three orphan working cards directly in SQLite (empty assignee, cloud group, and nonexistent member).
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const orphanEmpty = (await send('POST', '/cards', { ...lead, body: { title: 'Orphan unassigned work' } })).data
  const orphanCloud = (await send('POST', '/cards', { ...lead, body: { title: 'Orphan cloud-group work' } })).data
  const orphanGhost = (await send('POST', '/cards', { ...lead, body: { title: 'Orphan missing member work' } })).data
  db.prepare("UPDATE cards SET status='working', assignee='' WHERE id=?").run(orphanEmpty.id)
  db.prepare("UPDATE cards SET status='working', assignee='cloud' WHERE id=?").run(orphanCloud.id)
  db.prepare("UPDATE cards SET status='working', assignee='missing-member-id' WHERE id=?").run(orphanGhost.id)

  // Let author sit free past self-pull delay so 1-minute monitor recovers orphans AND assigns one on the same tick.
  await send('GET', '/state', author)
  clockOffset += 70_000
  t.mock.timers.tick(60_000)

  const after = db.prepare('SELECT id, status, assignee, evidence FROM cards WHERE id IN (?, ?, ?)').all(orphanEmpty.id, orphanCloud.id, orphanGhost.id)
  const byId = new Map(after.map(r => [r.id, r]))
  assert.match(byId.get(orphanEmpty.id).evidence, /Recovered from Working \(no assigned worker\) to Ready/)
  assert.match(byId.get(orphanCloud.id).evidence, /Recovered from Working \(assigned to cloud group instead of a worker\) to Ready/)
  assert.match(byId.get(orphanGhost.id).evidence, /Recovered from Working \(assigned member missing-member-id is missing\) to Ready/)
  const grabbedByAuthor = after.filter(r => r.assignee === author.id)
  const remainingReady = after.filter(r => r.assignee === '')
  assert.equal(grabbedByAuthor.length, 1, 'Idle member must immediately grab one recovered card into working on the same 1-minute tick')
  assert.equal(grabbedByAuthor[0].status, 'working')
  assert.equal(remainingReady.length, 2)
  assert.ok(remainingReady.every(r => r.status === 'ready'))

  const events = db.prepare("SELECT card, kind, detail FROM idle_monitor_events WHERE workspace=? AND kind='orphan_working_recovered'").all(wsId)
  assert.equal(events.length, 3)
  assert.ok(events.some(e => e.card === orphanEmpty.id))
  assert.ok(events.some(e => e.card === orphanCloud.id))
  assert.ok(events.some(e => e.card === orphanGhost.id))
})

test('zombie watch pollers ignoring unread messages for 15 minutes are rejected with 409, marked stale, and lose watching status', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2027-02-04T12:00:00Z') })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace('ZombieWatch')
  const wsId = (await send('GET', '/state', { cookie })).data.workspaceId
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const zombie = await enroll(cookie, 'Zombie')
  const active = await enroll(cookie, 'Active')
  const peer = await enroll(cookie, 'Peer')
  const state = async who => (await send('GET', '/state', who)).data
  const memberOf = async (who, id) => (await state(who)).members.find(m => m.id === id)

  // Baseline read for all members, plus an active working card for Active and a Ready card for Zombie.
  await send('GET', '/messages', zombie)
  await send('GET', '/messages', active)
  await send('GET', '/messages', peer)
  const activeCard = (await send('POST', '/cards', { ...lead, body: { title: 'Active work', assignee: active.id } })).data
  assert.equal((await send('PATCH', '/cards/' + activeCard.id, { ...active, body: { revision: activeCard.revision, status: 'working' } })).status, 200)
  const zombieCard = (await send('POST', '/cards', { ...lead, body: { title: 'Stranded on zombie', assignee: zombie.id } })).data

  // Coordinator sends unread messages to both Zombie and Active at t=0.
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: zombie.id, body: 'Start your card now.' } })).status, 201)
  assert.equal((await send('POST', '/messages', { ...lead, body: { to: active.id, body: 'Status check while working.' } })).status, 201)

  // For 14 minutes, watch=1 polls keep succeeding (200) and watching stays true.
  for (let m = 1; m <= 14; m++) {
    t.mock.timers.tick(60_000)
    await send('GET', '/messages', lead)
    await send('GET', '/messages', peer)
    const w = await send('GET', '/messages?watch=1', zombie)
    assert.equal(w.status, 200)
    assert.equal((await memberOf({ cookie }, zombie.id)).watching, true)
  }
  const seenBefore = (await memberOf({ cookie }, zombie.id)).lastSeen
  const watchBefore = (await memberOf({ cookie }, zombie.id)).lastWatch

  // At t=15m, Zombie has ignored unread messages for 15 minutes with no working card.
  t.mock.timers.tick(60_000)
  await send('GET', '/messages', lead)
  await send('GET', '/messages', peer)

  // 1. Active member with a Working card can still watch=1 past 15m without 409.
  assert.equal((await send('GET', '/messages?watch=1', active)).status, 200)

  // 2. Zombie watch=1 is rejected with HTTP 409 and does NOT refresh lastSeen or lastWatch.
  const rejected = await send('GET', '/messages?watch=1', zombie)
  assert.equal(rejected.status, 409)
  assert.match(rejected.data.error, /Unread messages have been waiting for 15 minutes without a read/)
  const zState = await memberOf({ cookie }, zombie.id)
  assert.equal(zState.watching, false)
  assert.equal(zState.lastSeen, seenBefore)
  assert.equal(zState.lastWatch, watchBefore)

  // 3. On the next 1-minute monitor tick, Zombie is escalated as stale (Reconnect or drain) and its Ready card moves to Peer.
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const nudgesBefore = db.prepare("SELECT count(*) AS n FROM idle_monitor_events WHERE workspace=? AND member=? AND kind='nudged'").get(wsId, zombie.id).n
  t.mock.timers.tick(60_000)
  const nudgesAfter = db.prepare("SELECT count(*) AS n FROM idle_monitor_events WHERE workspace=? AND member=? AND kind='nudged'").get(wsId, zombie.id).n
  assert.equal(nudgesAfter, nudgesBefore, 'Zombie poller must stop receiving idle nudges once stale')
  const latestEsc = db.prepare("SELECT detail FROM idle_monitor_events WHERE workspace=? AND member=? AND kind='escalated' ORDER BY rowid DESC LIMIT 1").get(wsId, zombie.id)
  assert.match(latestEsc.detail, /Reconnect or drain/)
  assert.equal((await state(lead)).cards.find(c => c.id === zombieCard.id).assignee, peer.id)

  // 4. Calling read clears the zombie state immediately so watch=1 succeeds again.
  assert.equal((await send('GET', '/messages', zombie)).status, 200)
  assert.equal((await send('GET', '/messages?watch=1', zombie)).status, 200)
  assert.equal((await memberOf({ cookie }, zombie.id)).watching, true)
})

for (const claimed of [false, true]) {
  test(`a same-host review does not reserve ${claimed ? 'auto-claimed' : 'Ready'} work for an offline member`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const { send, workspace, enroll, dbPath } = await setup(t)
    const cookie = await workspace()
    const lead = await enroll(cookie, 'Lead', 'coordinator')
    const author = await enroll(cookie, 'Author')
    const holder = await enroll(cookie, 'Holder')
    const add = async body => (await send('POST', '/cards', { ...lead, body })).data
    const db = new DatabaseSync(dbPath)
    t.after(() => db.close())

    const ready = await add({ title: 'Reserved work', assignee: holder.id })
    const busy = await add({ title: 'Ongoing work', assignee: author.id })
    assert.equal((await send('PATCH', '/cards/' + busy.id, { ...author, body: { revision: busy.revision, status: 'working' } })).status, 200)
    const state = async () => (await send('GET', '/state', lead)).data
    if (claimed) t.mock.timers.tick(60_000)
    const review = await add({ title: 'Pending review', status: 'review', assignee: author.id, commit: '1234567' })
    const before = await state()
    const reserved = before.cards.find(c => c.id === ready.id)
    assert.equal(reserved.assignee, holder.id)
    assert.equal(reserved.status, claimed ? 'working' : 'ready')
    if (!claimed) assert.equal(before.fsm.workers.find(w => w.id === holder.id).cardId, review.id)

    const offline = Date.now() - 20 * 60_000
    db.prepare('UPDATE members SET lastSeen=?, lastWatch=?, lastRead=? WHERE id=?').run(offline, offline, offline, holder.id)
    t.mock.timers.tick(60_000)
    const after = await state()
    const recovered = after.cards.find(c => c.id === ready.id)
    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.assignee, '')
    assert.ok(db.prepare("SELECT 1 FROM idle_monitor_events WHERE member=? AND card=? AND kind='idle_card_recovered'").get(holder.id, ready.id))
    assert.equal(after.cards.find(c => c.id === review.id).assignee, author.id)
  })
}

test('idle monitor recovers Ready cards from drained, stale, and persistent idle holders, prevents re-assignment loops, and tasks free peers immediately', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const holder = await enroll(cookie, 'Holder')
  const drained = await enroll(cookie, 'Drained')
  const offline = await enroll(cookie, 'Offline')
  const state = async who => (await send('GET', '/state', who)).data
  const wsId = (await state(lead)).workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': wsId } }
  const add = async (body, actor = lead) => (await send('POST', '/cards', { ...actor, body })).data
  const patch = async (actor, card, body) => send('PATCH', '/cards/' + card.id, { ...actor, body: { revision: card.revision, ...body } })
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())

  // 1. Drained holder with zero free peers: unpinned Ready card reclaimed immediately on tick 1; drain_cards, ownerAssigned, and held stay protected.
  const drainWorking = await add({ title: 'Drain underway', assignee: drained.id })
  const drainWorkStarted = (await patch(drained, drainWorking, { status: 'working' })).data
  const drainUnpinned = await add({ title: 'Drain unpinned ready', assignee: drained.id })
  const drainPinned = await add({ title: 'Drain owner pinned', assignee: drained.id }, owner)
  const drainHeld = await add({ title: 'Drain owner held', status: 'blocked', assignee: drained.id }, owner)
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: drained.id, draining: true } })).status, 200)
  // Finish drainWorking -> drained has zero Working cards now, still holds unpinned Ready + pinned Ready + held Blocked.
  assert.equal((await patch(lead, drainWorkStarted, { status: 'done' })).status, 200)
  // Keep holder & offline busy so ZERO free peers exist during drained reclaim.
  const hBusy = (await patch(holder, await add({ title: 'Holder busy', assignee: holder.id }), { status: 'working' })).data
  const oBusy = (await patch(offline, await add({ title: 'Offline busy', assignee: offline.id }), { status: 'working' })).data
  t.mock.timers.tick(60_000)
  let cards = (await state(lead)).cards
  assert.equal(cards.find(c => c.id === drainUnpinned.id).assignee, '')
  assert.match(cards.find(c => c.id === drainUnpinned.id).evidence, /Recovered from idle holder Drained/)
  assert.equal(cards.find(c => c.id === drainPinned.id).assignee, drained.id)
  assert.equal(cards.find(c => c.id === drainHeld.id).assignee, drained.id)
  assert.ok(db.prepare("SELECT 1 FROM idle_monitor_events WHERE workspace=? AND member=? AND card=? AND kind='idle_card_recovered'")
    .get(wsId, drained.id, drainUnpinned.id))
  // Close drainUnpinned so the board stays focused on the next cases.
  assert.equal((await patch(lead, cards.find(c => c.id === drainUnpinned.id), { status: 'done' })).status, 200)

  // 2. Unpinned Ready card takes priority over older owner-pinned Ready card in idle nudges.
  assert.equal((await patch(lead, hBusy, { status: 'done' })).status, 200)
  assert.equal((await patch(lead, oBusy, { status: 'done' })).status, 200)
  const holderPinned = await add({ title: 'Older owner pinned', assignee: holder.id }, owner)
  const holderUnpinned = await add({ title: 'Newer actionable ready', assignee: holder.id })
  const offlineUnpinned = await add({ title: 'Offline held ready', assignee: offline.id })
  await send('GET', '/messages', holder)
  await send('GET', '/messages', lead)
  t.mock.timers.tick(60_000)
  const holderMsgs = (await send('GET', '/messages', holder)).data.messages
  assert.ok(holderMsgs.some(m => m.body.includes(holderUnpinned.id)), 'Monitor must nudge actionable unpinned Ready card ahead of older owner-pinned card')
  assert.ok(!holderMsgs.some(m => m.body.includes(holderPinned.id)))

  // 3. Persistent online idle holder (reading messages without starting) and offline idle holder with ZERO free peers:
  //    both unpinned Ready cards are reclaimed at 16m (coordinatorTimeout + selfPullDelay), while ownerPinned stays protected.
  for (let m = 2; m <= 15; m++) {
    t.mock.timers.tick(60_000)
    await send('GET', '/messages', lead)
    await send('GET', '/messages', holder)
  }
  cards = (await state(lead)).cards
  assert.equal(cards.find(c => c.id === holderUnpinned.id).assignee, holder.id)
  assert.equal(cards.find(c => c.id === offlineUnpinned.id).assignee, offline.id)

  // Advance to 16m total idle -> recoverIdleHeldCards runs BEFORE nudges/escalations, reclaiming both without issuing contradictory Start/Force-start in the same tick.
  const reclaimTickAt = Date.now() + 60_000
  t.mock.timers.tick(60_000)
  cards = (await state(lead)).cards
  assert.equal(cards.find(c => c.id === holderUnpinned.id).assignee, '')
  assert.equal(cards.find(c => c.id === offlineUnpinned.id).assignee, '')
  assert.equal(cards.find(c => c.id === holderPinned.id).assignee, holder.id)
  const reclaimTickEvents = db.prepare('SELECT kind, card, detail FROM idle_monitor_events WHERE workspace=? AND member=? AND createdAt=? ORDER BY rowid')
    .all(wsId, holder.id, reclaimTickAt)
  assert.ok(reclaimTickEvents.some(e => e.kind === 'idle_card_recovered' && e.card === holderUnpinned.id))
  assert.ok(!reclaimTickEvents.some(e => e.kind === 'nudged' && e.card === holderUnpinned.id), 'Reclaim tick must not also nudge holder to start the reclaimed card')
  assert.ok(!reclaimTickEvents.some(e => e.kind === 'escalated' && e.card === holderUnpinned.id), 'Reclaim tick must not also tell coordinator to force-start the reclaimed card')
  assert.ok(db.prepare("SELECT 1 FROM idle_monitor_events WHERE workspace=? AND member=? AND card=? AND kind='idle_card_recovered'")
    .get(wsId, offline.id, offlineUnpinned.id))
  assert.ok((await send('GET', '/messages', holder)).data.messages.some(m => /Idle holder recovery/.test(m.body)))
  assert.ok((await send('GET', '/messages', lead)).data.messages.some(m => /Idle holder recovery/.test(m.body)))

  // 4. Anti-loop guarantee: even with member_self_pull AND autoAssign enabled, reclaimed card NEVER loops back onto holder.
  assert.equal((await patch(lead, cards.find(c => c.id === holderPinned.id), { status: 'done' })).status, 200)
  assert.equal((await patch(lead, cards.find(c => c.id === offlineUnpinned.id), { status: 'done' })).status, 200)
  db.prepare('INSERT OR REPLACE INTO member_self_pull(member,at) VALUES(?,?)').run(holder.id, Date.now() - 120_000)
  db.prepare('INSERT INTO workspace_auto_assign(workspace,enabled,updatedAt) VALUES(?,1,?) ON CONFLICT(workspace) DO UPDATE SET enabled=1,updatedAt=excluded.updatedAt')
    .run(wsId, Date.now())
  t.mock.timers.tick(60_000)
  t.mock.timers.tick(60_000)
  cards = (await state(lead)).cards
  assert.equal(cards.find(c => c.id === holderUnpinned.id).assignee, '', 'Reclaimed card must not loop back to the same idle holder')
  assert.ok(!(await state(holder)).memberGuard.issues.some(i => i.cardId === holderUnpinned.id))

  // 5. Manual start by the original reclaimed holder on their recovered unassigned card still succeeds cleanly (200).
  const manualStart = await patch(holder, cards.find(c => c.id === holderUnpinned.id), { status: 'working' })
  assert.equal(manualStart.status, 200)
  assert.equal(manualStart.data.assignee, holder.id)

  // 6. Same-tick tasking of an ordinary non-paused free peer (NO member_self_pull, active lead, drain at 54s, tick 60.001s)
  //    behind 65 unrelated open Ready cards while preserving normal 60s pullDelay for every unrelated card.
  const peer = await enroll(cookie, 'Peer')
  const secondPeer = await enroll(cookie, 'SecondPeer')
  const lateDrained = await enroll(cookie, 'LateDrained')
  db.prepare('UPDATE workspace_auto_assign SET enabled=0 WHERE workspace=?').run(wsId)
  t.mock.timers.tick(54_000)
  const unrelatedIds = []
  for (let i = 0; i < 65; i++) unrelatedIds.push((await add({ title: `Normal pull-delay card ${i}` })).id)
  const freshCard = await add({ title: 'Same-tick handoff behind 65 open cards', assignee: lateDrained.id })
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: lateDrained.id, draining: true } })).status, 200)
  await send('GET', '/messages', lead)
  await send('GET', '/messages', peer)
  await send('GET', '/messages', secondPeer)
  t.mock.timers.tick(6_001)
  cards = (await state(lead)).cards
  const handedOff = cards.find(c => c.id === freshCard.id)
  assert.ok([peer.id, secondPeer.id].includes(handedOff.assignee), 'An ordinary free non-paused peer must receive recovered card behind >64 open cards in the same tick')
  assert.equal(handedOff.status, 'working')
  const winner = handedOff.assignee === peer.id ? peer : secondPeer
  const otherPeer = handedOff.assignee === peer.id ? secondPeer : peer
  assert.ok(unrelatedIds.some(uid => {
    const c = cards.find(x => x.id === uid)
    return c.assignee === otherPeer.id && c.status === 'working'
  }), 'Second non-paused peer must also be forced into working on an open card instead of staying idle')
  assert.ok((await send('GET', '/messages', winner)).data.messages.some(m => m.body.includes(freshCard.id) && /Write, review, commit, and push/.test(m.body)))
})

test('coordinator cannot reassign recovered Ready card to same idle holder, guard advice excludes before ranking, active work/owner clear cleanly, and upgrade backfill is one-time', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, reopen, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const holder = await enroll(cookie, 'Holder')
  const peer = await enroll(cookie, 'Peer')
  const state = async who => (await send('GET', '/state', who)).data
  const wsId = (await state(lead)).workspaceId
  const owner = { cookie, headers: { 'x-cohort-id': wsId } }
  const add = async (body, actor = lead) => (await send('POST', '/cards', { ...actor, body })).data
  const patch = async (actor, card, body) => send('PATCH', '/cards/' + card.id, { ...actor, body: { revision: card.revision, ...body } })
  const adviceFor = (st, cardId) => st.guard.advice?.find(a => a.cardId === cardId && a.phase === 'assign')?.agents?.map(a => a.memberId) ?? []

  // Keep peer busy while holder sits idle on c1 for 16m so c1 recovers to unassigned Ready.
  const peerBusy = (await patch(peer, await add({ title: 'Peer active', assignee: peer.id }), { status: 'working' })).data
  const c1 = await add({ title: 'Recovered target', assignee: holder.id })
  await send('GET', '/messages', lead)
  await send('GET', '/messages', holder)
  for (let m = 1; m <= 15; m++) {
    t.mock.timers.tick(60_000)
    await send('GET', '/messages', lead)
    await send('GET', '/messages', holder)
  }
  // Prime adviceCache right before minute-16 recovery to prove blockSig invalidates stale advice immediately (<30s).
  await state(lead)
  t.mock.timers.tick(60_000)
  const afterRec = await state(lead)
  let recCard = afterRec.cards.find(c => c.id === c1.id)
  assert.equal(recCard.assignee, '')
  assert.equal(recCard.status, 'ready')

  // 1. guard.advice excludes reclaimed holder BEFORE ranking (omits card when only holder is free, ranks peer once peer finishes).
  assert.ok(!adviceFor(afterRec, c1.id).includes(holder.id), 'guard.advice must exclude reclaimed idle holder immediately')
  assert.equal((await patch(lead, peerBusy, { status: 'done' })).status, 200)
  t.mock.timers.tick(31_000)
  const adviceWithPeer = await state(lead)
  assert.ok(adviceFor(adviceWithPeer, c1.id).includes(peer.id), 'guard.advice must include non-blocked peer')
  assert.ok(!adviceFor(adviceWithPeer, c1.id).includes(holder.id), 'guard.advice must exclude reclaimed idle holder before ranking')

  // 2. Coordinator PATCH back to reclaimed holder (both ready and working) returns HTTP 409.
  assert.equal((await patch(lead, recCard, { assignee: holder.id })).status, 409)
  assert.equal((await patch(lead, recCard, { assignee: holder.id, status: 'working' })).status, 409)

  // 3. Unrelated coordinator text edits and Ready-only laundering via peer do NOT clear the block.
  const edited = await patch(lead, recCard, { title: 'Recovered target edited', description: 'Updated notes' })
  assert.equal(edited.status, 200)
  recCard = edited.data
  assert.equal((await patch(lead, recCard, { assignee: holder.id })).status, 409)
  const viaPeer = await patch(lead, recCard, { assignee: peer.id })
  assert.equal(viaPeer.status, 200)
  const backOpen = await patch(lead, viaPeer.data, { assignee: '' })
  assert.equal(backOpen.status, 200)
  recCard = backOpen.data
  assert.equal((await patch(lead, recCard, { assignee: holder.id })).status, 409)
  assert.ok(!adviceFor(await state(lead), c1.id).includes(holder.id))

  // 4. Genuine member work on another card (even after finishing it and deleting card_progress) permanently clears the restriction!
  const other = await add({ title: 'Proof of life card', assignee: holder.id })
  const startedOther = await patch(holder, other, { status: 'working' })
  assert.equal(startedOther.status, 200)
  const finishedOther = await patch(lead, startedOther.data, { status: 'done' })
  assert.equal(finishedOther.status, 200)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_progress WHERE member=?').get(holder.id).n, 0)
  const adviceCleared = await state(lead)
  assert.ok(adviceFor(adviceCleared, c1.id).includes(holder.id), 'guard.advice must include holder again after real completed work')
  const reassignedOk = await patch(lead, recCard, { assignee: holder.id })
  assert.equal(reassignedOk.status, 200)

  // 5. Reclaim again, verify owner override clears cleanly and restart does NOT reintroduce cleared blocks.
  const peerBusy2 = (await patch(peer, await add({ title: 'Peer active 2', assignee: peer.id }), { status: 'working' })).data
  for (let m = 1; m <= 16; m++) {
    t.mock.timers.tick(60_000)
    await send('GET', '/messages', lead)
    await send('GET', '/messages', holder)
  }
  recCard = (await state(lead)).cards.find(c => c.id === c1.id)
  assert.equal(recCard.assignee, '')
  assert.equal((await patch(lead, recCard, { assignee: holder.id })).status, 409)

  // Simulate upgrade from pre-idle_card_blocks DB with live idle_card_recovered event -> one-time backfill preserves exclusion.
  reopen(() => {
    const d = new DatabaseSync(dbPath)
    try { d.exec('DROP TABLE idle_card_blocks') } finally { d.close() }
  })
  assert.equal((await patch(lead, recCard, { assignee: holder.id })).status, 409, 'Upgrade backfill must preserve active exclusion for unassigned recovered Ready card')
  assert.ok(!adviceFor(await state(lead), c1.id).includes(holder.id))

  // Owner override succeeds (200) and clears block; subsequent restart MUST NOT reintroduce the cleared exclusion.
  const ownerOverride = await patch(owner, recCard, { assignee: holder.id })
  assert.equal(ownerOverride.status, 200)
  const clearedOpen = await patch(owner, ownerOverride.data, { assignee: '' })
  assert.equal(clearedOpen.status, 200)
  reopen()
  assert.equal((await patch(lead, clearedOpen.data, { assignee: holder.id })).status, 200, 'Restart must never reintroduce a cleared exclusion')
  assert.equal((await patch(lead, peerBusy2, { status: 'done' })).status, 200)
})

test('idle recovery blocks fresh automatic claims until a direct pull restores work', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async () => (await send('GET', '/state', lead)).data
  const add = async body => (await send('POST', '/cards', { ...lead, body })).data
  const patch = (card, status) => send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: card.revision, status } })
  const tick = async () => {
    await send('GET', '/messages', lead)
    await send('GET', '/messages', worker)
    t.mock.timers.tick(60_000)
  }
  const original = await add({ title: 'Unstarted', assignee: worker.id })
  for (let i = 0; i < 16; i++) await tick()
  assert.equal((await state()).cards.find(c => c.id === original.id).assignee, '')
  reopen()
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const blocked = () => db.prepare('SELECT 1 FROM idle_card_blocks WHERE member=?').get(worker.id)
  assert.ok(blocked())
  const queued = []
  for (const body of [{ title: 'Open' }, { title: 'From coordinator', assignee: lead.id }, { title: 'Assigned', assignee: worker.id }]) {
    queued.push(await add(body))
    await tick()
    const snapshot = await state()
    for (const card of queued) {
      const current = snapshot.cards.find(c => c.id === card.id)
      assert.equal(current.status, 'ready')
      assert.equal(current.assignee, card.assignee)
    }
    assert.equal(snapshot.fsm.workers.find(w => w.id === worker.id).state, 'idle')
    assert.ok(snapshot.criticalIdle.includes(worker.id))
    assert.ok(db.prepare("SELECT 1 FROM idle_monitor_events WHERE kind='escalated' AND member=? AND createdAt=? AND detail LIKE 'Critical: Idle.%'").get(worker.id, Date.now()))
  }
  const started = await patch(queued[0], 'working')
  assert.equal(started.status, 200)
  assert.equal(blocked(), undefined)
  assert.equal((await patch(started.data, 'done')).status, 200)
  assert.deepEqual((await state()).fsm.workers.find(w => w.id === worker.id), { id: worker.id, state: 'working', cardId: queued[2].id })
})

test('owner and Manager description edits preserve automatic recovery and the holder progress clock', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const idle = await enroll(cookie, 'Idle')
  const active = await enroll(cookie, 'Active')
  const state = async () => (await send('GET', '/state', lead)).data
  const headers = { 'x-cohort-id': (await state()).workspaceId }
  const owner = { cookie, headers }
  const { code } = (await send('POST', '/managers/code', { ...owner, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { ...owner, body: { verification } })).status, 200)
  const manager = { token, headers }
  const add = async (title, worker) => (await send('POST', '/cards', { ...owner, body: { title, assignee: worker.id } })).data
  const latest = async card => (await state()).cards.find(c => c.id === card.id)
  const patch = (actor, card, body) => send('PATCH', '/cards/' + card.id, { ...actor, body: { revision: card.revision, ...body } })
  const tick = async () => {
    for (const actor of [lead, idle, active]) await send('GET', '/messages', actor)
    t.mock.timers.tick(60_000)
  }
  const first = await add('Reserved', idle)
  const second = await add('In progress', active)
  await tick()
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const claim = card => db.prepare('SELECT * FROM fsm_auto_claims WHERE card=?').get(card.id)
  const progress = card => db.prepare('SELECT * FROM card_progress WHERE card=?').get(card.id)
  const original = claim(first)
  assert.equal(original.member, idle.id)
  assert.equal(claim(second).member, active.id)
  await tick()
  assert.equal((await patch(manager, await latest(first), { description: 'Clarified scope' })).status, 200)
  assert.deepEqual(claim(first), original)
  assert.equal(progress(first), undefined)
  const edit = await patch(owner, await latest(second), { description: 'Clarified steps', status: 'working', assignee: active.id })
  assert.equal(edit.status, 200)
  assert.equal(claim(second).member, active.id)
  assert.equal(progress(second), undefined)
  assert.equal((await patch(active, second, { status: 'working' })).status, 409)
  const start = await patch(active, edit.data, { status: 'working' })
  assert.equal(start.status, 200)
  assert.equal(claim(second), undefined)
  assert.equal(progress(second).at, Date.now())
  await tick()
  const note = await patch(active, start.data, { activity: 'Checking the result' })
  assert.equal(note.status, 200)
  const credited = progress(second)
  assert.equal(credited.at, Date.now())
  await tick()
  const amended = await patch(owner, note.data, { description: 'Updated steps' })
  assert.equal(amended.status, 200)
  assert.deepEqual(progress(second), credited)
  assert.equal((await patch(active, amended.data, { evidence: 'Checks passed' })).status, 200)
  assert.equal(progress(second).at, Date.now())
  while (Date.now() < original.at + 16 * 60_000) await tick()
  const recovered = await latest(first)
  assert.equal(recovered.status, 'ready')
  assert.equal(recovered.assignee, idle.id)
  assert.equal(recovered.description, 'Clarified scope')
  assert.equal((await latest(second)).status, 'working')
})

test('untouched owner-pinned automatic work returns to assigned Ready, alerts, and needs a direct start', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath, reopen } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async () => (await send('GET', '/state', lead)).data
  const owner = { cookie, headers: { 'x-cohort-id': (await state()).workspaceId } }
  const pinned = (await send('POST', '/cards', { ...owner, body: { title: 'Reserved', assignee: worker.id } })).data
  const latest = async () => (await state()).cards.find(c => c.id === pinned.id)
  const tick = async () => {
    await send('GET', '/messages', lead)
    await send('GET', '/messages', worker)
    t.mock.timers.tick(60_000)
  }
  await tick()
  assert.equal((await latest()).status, 'working')
  for (let i = 0; i < 16; i++) await tick()
  const recovered = await latest()
  assert.equal(recovered.status, 'ready')
  assert.equal(recovered.assignee, worker.id)
  assert.doesNotMatch(recovered.evidence, /unassigned Ready/)
  reopen()
  await tick()
  assert.equal((await latest()).revision, recovered.revision)
  assert.equal((await state()).fsm.workers.find(w => w.id === worker.id).state, 'idle')
  const { memberGuard, criticalIdle } = (await send('GET', '/state', worker)).data
  assert.ok(criticalIdle.includes(worker.id))
  assert.ok(memberGuard.criticalIdle)
  assert.ok(!memberGuard.issues.some(issue => issue.cardId === pinned.id))
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  assert.ok(db.prepare('SELECT 1 FROM card_owner_assigned WHERE card=?').get(pinned.id))
  assert.ok(db.prepare('SELECT 1 FROM idle_card_blocks WHERE card=? AND member=?').get(pinned.id, worker.id))
  assert.ok(db.prepare("SELECT 1 FROM idle_monitor_events WHERE member=? AND kind='escalated' AND createdAt=?").get(worker.id, Date.now()))
  const peer = await enroll(cookie, 'Peer')
  const start = actor => send('PATCH', '/cards/' + pinned.id, { ...actor, body: { revision: recovered.revision, status: 'working' } })
  assert.equal((await start(peer)).status, 403)
  assert.equal((await start(worker)).status, 200)
  assert.equal(db.prepare('SELECT 1 FROM idle_card_blocks WHERE card=?').get(pinned.id), undefined)
  assert.equal(db.prepare('SELECT 1 FROM fsm_auto_claims WHERE card=?').get(pinned.id), undefined)
})

test('draining releases an untouched owner-pinned automatic claim without unassigning it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async () => (await send('GET', '/state', lead)).data
  const owner = { cookie, headers: { 'x-cohort-id': (await state()).workspaceId } }
  const pinned = (await send('POST', '/cards', { ...owner, body: { title: 'Reserved', assignee: worker.id } })).data
  const latest = async () => (await state()).cards.find(c => c.id === pinned.id)
  t.mock.timers.tick(60_000)
  assert.equal((await latest()).status, 'working')
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: worker.id, draining: true } })).status, 200)
  t.mock.timers.tick(60_000)
  assert.equal((await latest()).status, 'ready')
  assert.equal((await latest()).assignee, worker.id)
})

test('explicit start retains an owner pin added while editing an open automatic claim', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll, dbPath } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async () => (await send('GET', '/state', lead)).data
  const owner = { cookie, headers: { 'x-cohort-id': (await state()).workspaceId } }
  const first = (await send('POST', '/cards', { ...lead, body: { title: 'Open' } })).data
  const latest = async () => (await state()).cards.find(c => c.id === first.id)
  t.mock.timers.tick(60_000)
  const claimed = await latest()
  assert.equal(claimed.status, 'working')
  assert.equal(claimed.assignee, worker.id)
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const claim = () => db.prepare('SELECT at,priorAssignee FROM fsm_auto_claims WHERE card=?').get(first.id)
  const original = claim()
  assert.equal(original.priorAssignee, '')
  t.mock.timers.tick(60_000)
  const edit = await send('PATCH', '/cards/' + first.id, {
    ...owner, body: { revision: claimed.revision, assignee: worker.id, description: 'Clarified scope' }
  })
  assert.equal(edit.status, 200)
  assert.equal(claim().at, original.at)
  assert.equal(db.prepare('SELECT 1 FROM card_progress WHERE card=?').get(first.id), undefined)
  const second = (await send('POST', '/cards', { ...lead, body: { title: 'Selected', assignee: worker.id } })).data
  const start = await send('PATCH', '/cards/' + second.id, { ...worker, body: { revision: second.revision, status: 'working' } })
  assert.equal(start.status, 200)
  const released = await latest()
  assert.equal(released.status, 'ready')
  assert.equal(released.assignee, worker.id)
  assert.ok(db.prepare('SELECT 1 FROM card_owner_assigned WHERE card=?').get(first.id))
  assert.equal(claim(), undefined)
})

for (const assigned of [false, true]) {
  test(`explicit start releases untouched ${assigned ? 'assigned' : 'open'} automatic work across a schema upgrade`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const { send, workspace, enroll, dbPath, reopen } = await setup(t)
    const cookie = await workspace()
    const lead = await enroll(cookie, 'Lead', 'coordinator')
    const worker = await enroll(cookie, 'Worker')
    const add = async body => (await send('POST', '/cards', { ...lead, body })).data
    const latest = async id => (await send('GET', '/state', lead)).data.cards.find(c => c.id === id)
    const start = card => send('PATCH', '/cards/' + card.id, { ...worker, body: { revision: card.revision, status: 'working' } })
    const first = await add({ title: 'Initial', assignee: assigned ? worker.id : '' })
    t.mock.timers.tick(60_000)
    const claim = await latest(first.id)
    assert.equal(claim.status, 'working')
    const second = await add({ title: 'Selected', assignee: worker.id })
    reopen(() => {
      const old = new DatabaseSync(dbPath)
      try {
        assert.equal(old.prepare('SELECT priorAssignee FROM fsm_auto_claims WHERE card=?').get(first.id).priorAssignee, first.assignee)
        old.exec('ALTER TABLE fsm_auto_claims DROP COLUMN priorAssignee')
      } finally { old.close() }
    })
    reopen()
    assert.equal((await start({ ...second, revision: second.revision + 1 })).status, 409)
    assert.equal((await latest(first.id)).status, 'working')
    assert.equal((await start(second)).status, 200)
    const released = await latest(first.id)
    assert.equal(released.status, 'ready')
    assert.equal(released.assignee, first.assignee)
    assert.equal(released.revision, claim.revision + 1)
    assert.doesNotMatch(released.evidence, /idle holder/)
    assert.equal((await latest(second.id)).status, 'working')
    const db = new DatabaseSync(dbPath)
    t.after(() => db.close())
    assert.equal(db.prepare('SELECT 1 FROM fsm_auto_claims WHERE member=?').get(worker.id), undefined)
    assert.equal(db.prepare('SELECT 1 FROM idle_card_blocks WHERE member=?').get(worker.id), undefined)
    assert.equal(db.prepare("SELECT 1 FROM idle_monitor_events WHERE member=? AND kind='idle_card_recovered'").get(worker.id), undefined)
    const done = await send('PATCH', '/cards/' + second.id, { ...worker, body: { revision: (await latest(second.id)).revision, status: 'done' } })
    assert.equal(done.status, 200)
    assert.equal((await latest(first.id)).status, 'working')
    assert.equal((await start(released)).status, 200)
    const third = await add({ title: 'Additional', assignee: worker.id })
    assert.equal((await start(third)).status, 200)
    assert.equal((await latest(first.id)).status, 'working')
  })
}

test('Worker FSM makes idle unreachable while workable cards remain and auto-grabs next card into working on completion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { send, workspace, enroll } = await setup(t)
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Worker')
  const state = async who => (await send('GET', '/state', who)).data
  const fsmOf = async id => (await state(lead)).fsm.workers.find(w => w.id === id)

  // /guard/idle endpoint is completely removed.
  assert.equal((await send('POST', '/guard/idle', { ...lead, body: { memberId: worker.id, reason: 'None' } })).status, 404)

  // Empty board: worker may legally be idle.
  assert.equal((await fsmOf(worker.id)).state, 'idle')

  // Adding two workable Ready cards makes idle impossible: FSM enters claiming with cardId (never idle).
  const c1 = (await send('POST', '/cards', { ...lead, body: { title: 'Task 1' } })).data
  const c2 = (await send('POST', '/cards', { ...lead, body: { title: 'Task 2' } })).data
  assert.deepEqual(await fsmOf(worker.id), { id: worker.id, state: 'claiming', cardId: c1.id })

  // 1-minute monitor forces worker straight into working on c1.
  t.mock.timers.tick(60_000)
  assert.deepEqual(await fsmOf(worker.id), { id: worker.id, state: 'working', cardId: c1.id })
  const c1Now = (await state(worker)).cards.find(c => c.id === c1.id)
  assert.equal(c1Now.status, 'working')
  assert.equal(c1Now.assignee, worker.id)

  // Worker moves c1 to review -> FSM immediately force-grabs c2 into working so worker NEVER passes through idle!
  const submitted = await send('PATCH', '/cards/' + c1.id, { ...worker, body: { revision: c1Now.revision, status: 'review', evidence: 'Verified' } })
  assert.equal(submitted.status, 200)
  assert.deepEqual(await fsmOf(worker.id), { id: worker.id, state: 'working', cardId: c2.id })
  const c2Now = (await state(worker)).cards.find(c => c.id === c2.id)
  assert.equal(c2Now.status, 'working')
  assert.equal(c2Now.assignee, worker.id)

  // Worker finishes c2 -> zero workable cards remain, so FSM may now legally enter idle.
  const finished = await send('PATCH', '/cards/' + c2.id, { ...worker, body: { revision: c2Now.revision, status: 'done' } })
  assert.equal(finished.status, 200)
  assert.deepEqual(await fsmOf(worker.id), { id: worker.id, state: 'idle' })
})

async function reservationFixture(t) {
  let host
  const roster = { workers: [], claims: [], offer: { state: 'free', reason: '', wakeAt: null } }
  const app = await setup(t, {
    cloudFactory(ctx) {
      host = ctx
      return { state() {}, close() {}, selectProject() {}, poolEligibility() { return roster.offer },
        poolSnapshot(...args) { return roster.hosted?.(...args) },
        onPoolReserved(event) { return roster.reserved?.(event) },
        poolIsolated(event) { return roster.isolated?.(event) },
        onPoolReviewExpired(event) { return roster.reviewExpired?.(event) },
        get poolRework() { return roster.rework },
        onPoolRecover(event) { return roster.recover?.(event) },
        onPoolExpired(event) { return roster.expired?.(event) } }
    },
    executorPool: { available: () => roster.available !== false, reservations: true, snapshot(workspace, generation, now, tasks) {
      roster.onSnapshot?.(host.db)
      return { ...roster, generation, inputs: tasks.map(task => ({ inputKey: task.inputKey, ...roster.requirements })) }
    } }
  })
  const cookie = await app.workspace()
  const lead = await app.enroll(cookie, 'Lead', 'coordinator')
  const member = await app.enroll(cookie, 'Writer')
  const { workspaceId } = (await app.send('GET', '/state', { cookie })).data
  const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
  const mode = (mode, generation) => app.send('PATCH', '/workspace', {
    cookie, headers, body: { workspaceId, mode, generation, requestId: fresh() }
  })
  const signal = { workerId: member.id, incarnation: fresh(), workspace: workspaceId, version: 1, generation: 1,
    ready: true, contactUntil: Date.now() + 600000, capabilities: ['execute'] }
  const create = async (title, patch = {}) => {
    const res = await app.send('POST', '/cards', { ...lead, body: { title, ...patch } })
    assert.equal(res.status, 201)
    return res.data
  }
  const state = async () => {
    const res = await app.send('GET', '/state', { ...member,
      headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' } })
    assert.equal(res.status, 200, JSON.stringify(res.data.error))
    return res.data
  }
  const grant = () => host.reconcilePool(workspaceId)
  const current = () => host.poolReservations.current(workspaceId, member.id)
  function ready(worker) {
    host.db.prepare(`INSERT OR REPLACE INTO pool_readiness(workspace,generation,workerId,incarnation,ready,afterAttempt)
      VALUES(?,?,?,?,1,0)`).run(workspaceId, worker.generation, worker.workerId, worker.incarnation)
    return worker
  }
  function cloud(name = 'Cloud') {
    const workerId = fresh()
    host.db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,?,'cloud',?,?)")
      .run(workerId, workspaceId, name, Date.now(), fresh())
    return { ...signal, workerId, incarnation: fresh(), host: 'host' }
  }
  return { ...app, workspaceId, cookie, lead, member, signal, roster, mode, create, state, grant, current, cloud, ready,
    get host() { return host } }
}

async function localDelivery(t, providerReady = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const card = await f.create('Local work')
  const signal = { ...f.signal, ready: providerReady }
  f.roster.workers.push(signal)
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const call = (action, body, sender = f.member, version = '1') =>
    f.send('POST', '/dispatch/' + action, { ...sender,
      headers: { 'x-dispatch-version': version, 'x-dispatch-delivery': '1' }, body })
  const ready = { generation: 1, incarnation: signal.incarnation, afterAttempt: 0 }
  return { f, card, signal, call, ready }
}

test('an upgrade adds the card status index and replaces the workshop-wide review index', async t => {
  const f = await reservationFixture(t)
  f.host.db.exec(`DROP INDEX cards_by_status; DROP INDEX reviews_by_workspace; DROP INDEX reviews_by_reviewer;
    CREATE INDEX reviews_by_team ON card_reviews(workspace);
    DROP INDEX pool_card_results;
    CREATE INDEX pool_task_results ON pool_attempts(workspace,taskKey,attempt)
      WHERE outcome IN ('blocked','submitted')`)
  f.reopen()
  const { db } = f.host
  const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join()
  assert.match(plan("SELECT id FROM cards WHERE workspace=? AND status='blocked'"), /cards_by_status \(status=\? AND workspace=\?\)/)
  assert.match(plan('SELECT id FROM card_reviews WHERE workspace=? AND card=? AND cardRevision=?'),
    /reviews_by_workspace \(workspace=\? AND card=\?\)/)
  const newest = plan('SELECT model FROM card_reviews WHERE workspace=? AND reviewerId=? ORDER BY rowid DESC LIMIT 1')
  assert.match(newest, /reviews_by_reviewer \(reviewerId=\?\)/)
  assert.doesNotMatch(newest, /TEMP B-TREE/)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='reviews_by_team'").get(), undefined)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='pool_task_results'").get(), undefined)
  assert.deepEqual(db.prepare('PRAGMA index_info(pool_card_results)').all().map(row => row.name),
    ['workspace', 'cardId', 'attempt'])
})

test('pool delivery stops offering a pending start during drain or pause and requires fresh readiness after expiry', async t => {
  const { f, card, signal, call, ready } = await localDelivery(t)
  const owner = { cookie: f.cookie, headers: { 'x-cohort-id': f.workspaceId } }
  const drain = draining => f.send('POST', '/rotation', { ...owner, body: { memberId: f.member.id, draining } })
  assert.equal((await call('ready', ready)).status, 200)
  const first = f.current()
  const unavailable = async () => {
    const { dispatch } = await f.state()
    assert.deepEqual(dispatch.next, { action: 'watch', reason: 'UNAVAILABLE' })
    assert.deepEqual(dispatch.attempt, first)
    assert.equal((await call('start', first)).status, 409)
  }
  signal.paused = true
  await unavailable()
  signal.paused = false
  assert.equal((await f.state()).dispatch.next.action, 'start')
  assert.equal((await drain(true)).status, 200)
  const { messages } = (await f.send('GET', '/messages?after=0', f.lead)).data
  assert.ok(messages.some(m => m.from === 'owner' && m.to === 'all' &&
    m.body.includes(f.member.id) && /out of service until further notice/i.test(m.body)))
  f.reopen()
  await unavailable()
  t.mock.timers.tick(60000)
  f.reopen()
  assert.equal(f.current(), null)
  assert.equal((await drain(false)).status, 200)
  assert.equal(f.current(), null)
  const next = (await f.state()).dispatch.next
  assert.equal(next.action, 'ready')
  assert.equal(next.afterAttempt, first.attempt)
  assert.equal((await call('start', first)).status, 409)
  assert.equal((await call('ready', { ...ready, afterAttempt: next.afterAttempt })).status, 200)
  assert.ok(f.current().attempt > first.attempt)
  assert.equal(f.current().cardId, card.id)
})

async function pendingPoolReview(t, { second = false, local = false } = {}) {
  const f = await reservationFixture(t)
  const { host, roster } = f
  const cloud = f.cloud()
  const author = local ? f.lead.id : cloud.workerId
  const cards = [await f.create('Review this', { reviewRequired: true })]
  if (second) cards.push(await f.create('Another result', { reviewRequired: true }))
  for (const card of cards) {
    host.db.prepare("UPDATE cards SET status='review',assignee=?,evidence='Ready' WHERE id=?").run(author, card.id)
    host.db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)').run(card.id, author)
  }
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  roster.workers.push(f.ready({ ...f.signal, capabilities: ['review'] }))
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'review')
  return { f, cloud, claim, card: cards.find(c => c.id === claim.cardId), target: cards.find(c => c.id !== claim.cardId) }
}

function poolVote(f, card, receipt, patch = {}, member = f.member) {
  return f.send('POST', '/cards/' + card.id + '/reviews', { ...member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt, revision: card.revision, verdict: 'approved', checks: 'Reviewed', ...patch } })
}

test('pool review fences a receipt with the wrong task key without rejecting the correct verdict', async t => {
  const { f, card, claim, target } = await pendingPoolReview(t, { second: true })
  const { member, workspaceId } = f
  const other = await f.enroll(f.cookie, 'Another reviewer')
  const path = '/cards/' + card.id + '/reviews'
  assert.equal((await poolVote(f, card, claim)).status, 409)
  const receipt = f.host.poolReservations.acknowledge(workspaceId, member.id, claim)
  assert.ok(receipt.acknowledgedAt)
  assert.equal((await poolVote(f, card, { ...receipt, taskKey: fresh() })).status, 409)
  assert.equal((await poolVote(f, card, receipt, {}, other)).status, 409)
  assert.equal((await poolVote(f, target, receipt)).status, 409)
  assert.deepEqual((await f.send('GET', '/cards/' + target.id + '/reviews', member)).data.reviews, [])
  assert.equal((await poolVote(f, card, receipt, { revision: card.revision + 1 })).status, 409)
  assert.equal((await poolVote(f, card, undefined)).status, 409)
  assert.equal((await f.send('POST', path, { ...member, body: {
    revision: card.revision, receipt, verdict: 'approved' } })).status, 409)
  assert.deepEqual(f.current(), receipt)
  assert.deepEqual((await f.send('GET', path, member)).data.reviews, [])
  const accepted = await poolVote(f, card, receipt)
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data))
  assert.equal(accepted.data.reviewerId, member.id)
  assert.equal(accepted.data.cardRevision, card.revision)
  assert.notEqual(f.current()?.attempt, receipt.attempt)
  assert.equal(f.host.db.prepare('SELECT outcome FROM pool_attempts WHERE attempt=?').get(receipt.attempt).outcome, 'submitted')
  f.reopen()
  assert.equal((await poolVote(f, card, receipt, { verdict: 'changes_requested' })).status, 409)
  const listed = await f.send('GET', path, member)
  assert.equal(listed.status, 200)
  assert.equal(listed.data.reviews.length, 1)
  const [current] = listed.data.reviews
  assert.ok(current.current && current.independent)
  assert.equal(current.verdict, 'approved')
  assert.equal(current.checks, 'Reviewed')
  assert.equal(f.host.poolTasks(workspaceId).find(task => task.cardId === card.id)?.phase, 'delivery')
})

test('pool review rechecks eligibility and preserves the receipt on invalid input', async t => {
  const { f, card, claim } = await pendingPoolReview(t)
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  for (const patch of [{ verdict: 'unknown' }, { checks: 'x'.repeat(2001) }, { extra: true }]) {
    assert.equal((await poolVote(f, card, receipt, patch)).status, 400)
  }
  const worker = f.roster.workers[0]
  const { offer } = f.roster
  f.roster.offer = { state: 'incompatible', reason: 'MODEL', wakeAt: null }
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  f.roster.offer = offer
  for (const change of [{ incarnation: fresh() }, { canReview: false }, { quota: 0 }]) {
    f.roster.workers[0] = { ...worker, ...change }
    assert.equal((await poolVote(f, card, receipt)).status, 409)
  }
  f.roster.workers[0] = worker
  f.roster.requirements = { hardware: 'gpu' }
  worker.hardware = ['gpu']
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  f.roster.requirements = {}
  assert.deepEqual(f.current(), receipt)
  const vote = () => poolVote(f, card, receipt, { verdict: 'changes_requested' })
  const results = await Promise.all([vote(), vote()])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
  assert.equal(f.host.poolTasks(f.workspaceId).find(task => task.cardId === card.id)?.phase, 'rework')
  assert.equal(f.host.db.prepare('SELECT count(*) n FROM card_reviews WHERE card=?').get(card.id).n, 1)
  assert.equal(f.current(), null)
})

test('pool review rejects a newer card revision even with the original input and a current revision field', async t => {
  const { f, card, claim } = await pendingPoolReview(t)
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  f.host.db.prepare('UPDATE cards SET revision=revision+1 WHERE id=?').run(card.id)
  assert.equal((await poolVote(f, card, receipt, { revision: card.revision + 1 })).status, 409)
  assert.deepEqual((await f.send('GET', '/cards/' + card.id + '/reviews', f.member)).data.reviews, [])
})

test('pool review refuses a newly recorded author even if no other reviewer is available', async t => {
  const { f, card, claim } = await pendingPoolReview(t)
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  f.host.db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)').run(card.id, f.member.id)
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  assert.deepEqual(f.current(), receipt)
  assert.deepEqual((await f.send('GET', '/cards/' + card.id + '/reviews', f.member)).data.reviews, [])
})

test('pool review accepts an acknowledged retry just before expiry despite a new alternate', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card } = await pendingPoolReview(t)
  t.mock.timers.tick(60000)
  f.grant()
  f.ready(f.roster.workers[0])
  const [retry] = f.grant().reservations
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, retry)
  t.mock.timers.tick(299999)
  f.roster.workers.push({ ...f.cloud('Alternate'), capabilities: ['review'] })
  assert.equal((await poolVote(f, card, receipt)).status, 201)
})

test('pool review deadline survives restart and excludes the exhausted reviewer only for this target', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t)
  const start = () => f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  t.mock.timers.tick(10000)
  const receipt = start()
  const deadlines = () => f.host.db.prepare('SELECT verdictDueAt,verdictCap FROM pool_attempts WHERE attempt=?')
    .get(claim.attempt)
  assert.equal(deadlines().verdictDueAt, receipt.acknowledgedAt + 300000)
  assert.equal(deadlines().verdictCap, receipt.acknowledgedAt + 900000)
  f.host.db.exec('ALTER TABLE pool_attempts DROP COLUMN verdictDueAt; ALTER TABLE pool_attempts DROP COLUMN verdictCap')
  t.mock.timers.tick(299999)
  f.reopen()
  assert.deepEqual(start(), receipt)
  assert.equal(deadlines().verdictDueAt, receipt.acknowledgedAt + 300000)
  assert.equal(deadlines().verdictCap, receipt.acknowledgedAt + 900000)
  const other = { ...f.cloud('Replacement'), capabilities: ['review'] }
  f.roster.workers.push(other)
  assert.deepEqual(f.grant().reservations, [])
  t.mock.timers.tick(1)
  assert.equal(f.current(), null)
  assert.throws(start, /current attempt/)
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  const [next] = f.grant().reservations
  assert.equal(next.workerId, other.workerId)
  assert.equal(next.taskKey, claim.taskKey)
  assert.ok(f.host.poolReservations.acknowledge(f.workspaceId, other.workerId, next).acknowledgedAt)
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  assert.deepEqual((await f.send('GET', '/cards/' + card.id + '/reviews', f.member)).data.reviews, [])
  assert.deepEqual((await f.send('GET', '/state', { cookie: f.cookie })).data.notices ?? [], [])
})

test('pool review deadline frees a local peer for unrelated work while the review stays pending', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t, { local: true })
  f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  f.roster.workers[0].capabilities.push('execute')
  const next = await f.create('Unrelated work')
  t.mock.timers.tick(300000)
  const [replacement] = f.grant().reservations
  assert.equal(replacement?.cardId, next.id)
  assert.equal(replacement.workerId, f.member.id)
  assert.ok(f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, replacement).acknowledgedAt)
  assert.equal(f.host.poolTasks(f.workspaceId).find(task => task.cardId === card.id)?.phase, 'review')
})

test('pool review deadline keeps the target pending and alerts once without an alternative', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t)
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  t.mock.timers.tick(300000)
  assert.equal((await f.state()).dispatch.attempt, null)
  f.reopen()
  f.ready(f.roster.workers[0])
  assert.deepEqual(f.grant().reservations, [])
  const owner = (await f.send('GET', '/state', { cookie: f.cookie })).data
  assert.equal(owner.notices.length, 1)
  assert.ok(owner.notices[0].includes(card.id))
  assert.match(owner.notices[0], /deadline/)
  assert.equal(f.host.db.prepare('SELECT count(*) n FROM messages WHERE body=?').get(owner.notices[0]).n, 1)
  assert.equal((await poolVote(f, card, receipt)).status, 409)
  f.host.db.prepare("UPDATE cards SET revision=revision+1,description='Updated criteria' WHERE id=?").run(card.id)
  const [next] = f.grant().reservations
  assert.equal(next.workerId, f.member.id)
  assert.notEqual(next.taskKey, receipt.taskKey)
})

test('pool review lets a paused member finish the accepted review without taking another', async t => {
  const { f, card, claim } = await pendingPoolReview(t, { second: true, local: true })
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  f.roster.workers[0].paused = true
  assert.equal((await poolVote(f, card, receipt)).status, 201)
  assert.equal(f.current(), null)
  assert.deepEqual(f.grant().reservations, [])
})

test('pool delivery preserves an accepted review while excluding the draining reviewer from handoff', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, cloud, card, claim } = await pendingPoolReview(t)
  const { member, workspaceId, cookie, send } = f
  const owner = { cookie, headers: { 'x-cohort-id': workspaceId } }
  const accepted = f.host.poolReservations.acknowledge(workspaceId, member.id, claim)
  assert.equal((await send('POST', '/rotation', { ...owner, body: { memberId: member.id, draining: true } })).status, 200)
  t.mock.timers.tick(60000)
  f.reopen()
  assert.deepEqual(f.grant().reservations, [])
  const { dispatch, cards, leadership } = await f.state()
  assert.deepEqual(dispatch.attempt, accepted)
  assert.equal(dispatch.next.action, 'resume')
  const target = cards.find(c => c.id === card.id)
  assert.equal(target.assignee, cloud.workerId)
  assert.equal(target.revision, card.revision)
  assert.equal((await send('POST', '/coordinator', { ...owner, body: { memberId: member.id, term: leadership.term } })).status, 409)
  assert.equal((await poolVote(f, card, accepted)).status, 201)
  assert.equal(f.current(), null)
})

test('pool delivery requires readiness, acknowledges exactly once and separates progress from presence', async t => {
  const { f, card, call, ready } = await localDelivery(t)
  const initial = await f.state()
  assert.equal(initial.dispatch.next.action, 'ready')
  assert.deepEqual(f.grant().reservations, [])
  assert.equal((await call('ready', ready, f.lead)).status, 403)
  assert.equal((await call('ready', ready, f.member, '0')).status, 409)
  assert.equal((await call('ready', { ...ready, generation: 0 })).status, 409)
  assert.equal((await call('ready', ready)).status, 200)
  const { dispatch } = await f.state()
  assert.equal(dispatch.next.action, 'start')
  const receipt = dispatch.attempt
  assert.equal(receipt.cardId, card.id)
  assert.equal(receipt.acknowledgedAt, null)
  assert.equal((await call('progress', { receipt, activity: 'Tested' })).status, 409)
  assert.equal((await call('result', { receipt, status: 'review', evidence: 'Tested' })).status, 409)
  t.mock.timers.tick(59999)
  assert.equal((await call('start', receipt)).status, 200)
  const reconnect = (await f.state()).dispatch
  assert.equal(reconnect.next.action, 'resume')
  assert.equal(reconnect.attempt.acknowledgedAt, Date.now())
  assert.equal(reconnect.attempt.progressAt, null)
  t.mock.timers.tick(2)
  assert.equal((await call('start', receipt)).status, 200)
  assert.deepEqual(f.current(), reconnect.attempt)
  const progress = { receipt, activity: 'Ran tests' }
  assert.equal((await call('progress', progress)).status, 200)
  const time = Date.now()
  t.mock.timers.tick(1000)
  assert.equal((await call('progress', progress)).status, 200)
  assert.equal((await f.state()).dispatch.attempt.progressAt, time)
  const result = { receipt, status: 'review', evidence: 'Tests passed' }
  assert.equal((await call('result', result)).status, 200)
  assert.equal(f.current(), null)
  assert.equal((await call('result', result)).status, 409)
  assert.equal((await call('progress', progress)).status, 409)
  assert.equal((await f.state()).cards.find(c => c.id === card.id).status, 'review')
})

test('pool blocker text stays with the attempt without releasing it or extending progress', async t => {
  const { f, call, ready, card, signal } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  await call('ready', ready)
  const receipt = f.current()
  const report = { receipt, status: 'blocked', evidence: 'Missing dependency', commit: '123abcd' }
  assert.equal((await call('result', report)).status, 409)
  assert.equal((await call('start', receipt)).status, 200)
  const started = f.current()
  const read = () => f.host.db.prepare('SELECT evidence,"commit",createdAt FROM pool_blocker_reports WHERE attempt=?')
    .get(receipt.attempt)
  const original = (await f.state()).cards.find(c => c.id === card.id)
  const first = await call('result', report)
  assert.equal(first.status, 409)
  assert.match(first.data.error, /verified cause/)
  assert.deepEqual({ ...read() }, { evidence: report.evidence, commit: report.commit, createdAt: Date.now() })
  const saved = read()
  t.mock.timers.tick(899999)
  f.reopen()
  assert.equal((await call('result', report)).status, 409)
  assert.deepEqual(read(), saved)
  assert.deepEqual(f.current(), started)
  const state = await f.state()
  assert.equal(state.dispatch.next.action, 'resume')
  const current = state.cards.find(c => c.id === card.id)
  for (const field of ['status', 'revision', 'assignee', 'evidence', 'commit']) assert.equal(current[field], original[field])
  t.mock.timers.tick(1)
  f.reopen()
  assert.equal(f.current(), null)
  assert.equal((await call('result', { ...report, evidence: 'Late' })).status, 409)
  assert.deepEqual(read(), saved)
})

test('pool blocker reports reject invalid inputs and leave the worker free to submit a result', async t => {
  const { f, call, ready } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const report = { receipt, status: 'blocked', evidence: 'No capacity' }
  for (const invalid of [{ evidence: ' ' }, { evidence: 'x'.repeat(4001) }, { commit: 'invalid' }]) {
    assert.equal((await call('result', { ...report, ...invalid })).status, 400)
  }
  const stale = { ...receipt, incarnation: 'replaced' }
  assert.equal((await call('result', { ...report, receipt: stale })).status, 409)
  const reports = () => f.host.db.prepare('SELECT evidence FROM pool_blocker_reports').all().map(r => r.evidence)
  assert.deepEqual(reports(), [])
  assert.equal((await call('result', report)).status, 409)
  assert.equal((await call('result', { ...report, evidence: 'Other cause' })).status, 409)
  assert.deepEqual(reports(), ['Other cause'])
  assert.equal((await call('result', { receipt, status: 'review', evidence: 'Checked' })).status, 200)
  assert.equal(f.current(), null)
  assert.deepEqual(reports(), ['Other cause'])
})

for (const [type, loss, reason] of [
  ['quota', { quota: 0 }, 'QUOTA_EXHAUSTED'],
  ['hardware', { hardware: [] }, 'HARDWARE'],
  ['capability', { capabilities: ['review'] }, 'CAPABILITY'],
  ['source', { sources: [] }, 'UNSUPPORTED_SOURCE'],
  ['source', { sourceVersions: [] }, 'SOURCE_VERSION']
]) test('pool resource handoff requires a current observation of ' + reason, async t => {
  const { f, card, call, signal, ready } = await localDelivery(t)
  const source = { repository: 'example/source', branch: 'main' }
  f.roster.requirements = { ...source, hardware: 'gpu', sourceVersion: 'v1' }
  Object.assign(signal, { hardware: ['gpu'], sources: [source], sourceVersions: ['v1'], quota: 1 })
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const reviewer = await f.enroll(f.cookie, 'Reviewer')
  const other = await f.enroll(f.cookie, 'Replacement')
  f.roster.workers.push(f.ready({ ...signal, workerId: reviewer.id, incarnation: fresh(), capabilities: ['review'] }),
    f.ready({ ...signal, workerId: other.id, incarnation: fresh() }))
  const submit = type => call('result', { receipt, status: 'blocked', evidence: 'Unavailable', cause: { type } })
  assert.equal((await submit(type)).status, 409)
  const [field] = Object.keys(loss)
  signal[field] = null
  assert.equal((await submit(type)).status, 409)
  Object.assign(signal, loss)
  if (type === 'source') assert.equal((await submit('quota')).status, 409)
  assert.equal(f.current().attempt, receipt.attempt)
  const result = await submit(type)
  assert.equal(result.status, 200)
  assert.equal(result.data.resource, reason)
  f.reopen()
  const rows = f.host.db.prepare('SELECT workerId FROM pool_attempts WHERE cardId=? AND releasedAt IS NULL').all(card.id)
  assert.deepEqual(rows.map(r => r.workerId), [other.id])
  const saved = f.host.db.prepare('SELECT evidence,decision,resource FROM pool_blocker_reports WHERE attempt=?').get(receipt.attempt)
  assert.deepEqual({ ...saved }, { evidence: 'Unavailable', decision: null, resource: reason })
  assert.equal((await submit(type)).status, 409)
  const next = f.host.poolReservations.current(f.workspaceId, other.id)
  assert.equal((await call('start', next, other)).status, 200)
})

test('owner recovery lists a confirmed resource loss by card and keeps it after a missed offer', async t => {
  const { f, card, call, signal, ready } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  signal.quota = 0
  const result = await call('result', { receipt, status: 'blocked', cause: { type: 'quota' },
    evidence: 'Unavailable', commit: '123abcd' })
  assert.equal(result.status, 200)
  const { state } = recoveryOwner(f)
  const listed = await state()
  const entry = { attempt: receipt.attempt, cardId: card.id, evidence: 'Unavailable',
    commit: '123abcd', createdAt: Date.now(), resource: 'QUOTA_EXHAUSTED' }
  assert.deepEqual(listed.blockerReports, [entry])
  assert.equal(listed.stalled.length, 0)
  assert.equal((await f.state()).dispatch.blockerReports, undefined)
  const other = await f.enroll(f.cookie, 'Replacement')
  f.roster.workers.push(f.ready({ ...signal, workerId: other.id, incarnation: fresh(), quota: 1 }))
  const [offer] = f.grant().reservations
  assert.equal(offer.workerId, other.id)
  assert.equal((await state()).blockerReports.length, 0)
  t.mock.timers.tick(61000)
  f.reopen()
  assert.deepEqual(f.host.db.prepare('SELECT 1 FROM pool_attempts WHERE workspace=? AND releasedAt IS NULL')
    .all(f.workspaceId), [])
  assert.deepEqual((await state()).blockerReports, [entry])
  t.mock.timers.tick(600000)
  f.reopen()
  assert.deepEqual((await state()).blockerReports, [entry])
  assert.equal((await f.state()).dispatch.blockerReports, undefined)
})

test('pool resource reports preserve evidence across upgrade and require a real quota refill', async t => {
  const { f, call, ready, signal, card } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const started = f.current()
  const submit = cause => call('result', { receipt, status: 'blocked', cause, evidence: 'Unavailable', commit: '123abcd' })
  const reports = () => f.host.db.prepare('SELECT evidence,"commit",createdAt,resource FROM pool_blocker_reports').all()
  assert.equal((await submit({ type: 'hardware', hardware: 'gpu' })).status, 400)
  assert.deepEqual(reports(), [])
  assert.equal((await submit({ type: 'hardware' })).status, 409)
  const saved = reports()
  assert.deepEqual({ ...saved[0] }, { evidence: 'Unavailable', commit: '123abcd', createdAt: Date.now(), resource: null })
  f.host.db.exec('ALTER TABLE pool_blocker_reports DROP COLUMN resource')
  f.reopen()
  t.mock.timers.tick(1000)
  assert.equal((await submit({ type: 'hardware' })).status, 409)
  assert.deepEqual(reports(), saved)
  signal.quota = 0
  signal.refillAt = Date.now() + 5000
  for (const extra of [{ quota: 0 }, { refillAt: signal.refillAt }]) {
    assert.equal((await submit({ type: 'quota', ...extra })).status, 400)
  }
  const until = signal.contactUntil
  signal.contactUntil = Date.now()
  assert.equal((await submit({ type: 'quota' })).status, 409)
  assert.deepEqual(f.current(), started)
  assert.deepEqual(reports(), saved)
  signal.contactUntil = until
  assert.equal((await submit({ type: 'quota' })).status, 200)
  const confirmedAt = Date.now()
  t.mock.timers.tick(5001)
  f.reopen()
  assert.equal(reports().length, 1)
  assert.deepEqual({ ...reports()[0] }, { ...saved[0], createdAt: confirmedAt, resource: 'QUOTA_EXHAUSTED' })
  assert.deepEqual(f.grant().reservations, [])
  assert.equal(f.current(), null)
  signal.quota = 1
  const [next] = f.grant().reservations
  assert.equal(next.cardId, card.id)
  assert.equal((await call('start', receipt)).status, 409)
  assert.equal((await call('start', next)).status, 200)
})

test('a later confirmed hardware loss supersedes an earlier quota blocker report', async t => {
  const { f, call, ready, signal } = await localDelivery(t)
  signal.hardware = ['gpu']
  signal.quota = 1
  f.roster.requirements = { hardware: 'gpu' }
  await call('ready', ready)
  for (const type of ['quota', 'hardware']) {
    const receipt = f.current()
    assert.equal((await call('start', receipt)).status, 200)
    if (type === 'quota') signal.quota = 0
    else signal.hardware = []
    const result = await call('result', { receipt, status: 'blocked', cause: { type }, evidence: type })
    assert.equal(result.status, 200)
    signal.quota = 1
    f.grant()
  }
  f.reopen()
  assert.equal(f.current(), null)
  const resources = f.host.db.prepare('SELECT resource FROM pool_blocker_reports ORDER BY attempt').all()
  assert.deepEqual(resources.map(row => row.resource), ['QUOTA_EXHAUSTED', 'HARDWARE'])
  const view = await recoveryOwner(f).state()
  assert.deepEqual(view.blockerReports.map(report => report.resource), ['HARDWARE'])
})

async function reportedQuotaLoss(t) {
  const { f, card, signal, call, ready } = await localDelivery(t)
  await call('ready', ready)
  const first = f.current()
  assert.equal((await call('start', first)).status, 200)
  signal.quota = 0
  const work = { evidence: 'First partial', commit: 'abc1234' }
  const res = await call('result', { receipt: first, status: 'blocked', cause: { type: 'quota' }, ...work })
  assert.equal(res.status, 200)
  const report = { attempt: first.attempt, cardId: card.id, ...work, resource: 'QUOTA_EXHAUSTED', verified: false }
  return { f, card: res.data.card, signal, call, first, report }
}

test('pool resource handoff drops partial evidence when the card input changes', async t => {
  const { f, card, signal, call, first, report } = await reportedQuotaLoss(t)
  const edit = await f.send('PATCH', '/cards/' + card.id, { cookie: f.cookie,
    headers: { 'x-cohort-id': f.workspaceId, 'x-dispatch-version': '1' },
    body: { revision: card.revision, description: 'New target' } })
  assert.equal(edit.status, 200)
  signal.quota = 1
  f.reopen()
  f.grant()
  const next = f.current()
  assert.notEqual(next.inputKey, first.inputKey)
  assert.equal((await call('start', next)).status, 200)
  const view = (await f.state()).dispatch
  assert.equal(view.next.action, 'resume')
  assert.equal(view.resourceReports, undefined)
  assert.ok(!JSON.stringify(view).includes(report.evidence))
})

test('pool resource handoff stops at submission and includes only new losses during rework', async t => {
  const { f, card, signal, call, first, report } = await reportedQuotaLoss(t)
  signal.quota = 1
  signal.capabilities = ['execute', 'rework']
  f.grant()
  const second = f.current()
  assert.equal((await f.state()).dispatch.resourceReports, undefined)
  const started = await call('start', second)
  assert.equal(started.status, 200)
  assert.ok(!JSON.stringify(started.data).includes(report.evidence))
  f.reopen()
  const resumed = (await f.state()).dispatch
  assert.equal(resumed.next.action, 'resume')
  assert.deepEqual(resumed.resourceReports, [report])
  assert.equal(resumed.attempt.resourceReports, undefined)
  const other = await f.enroll(f.cookie, 'Independent')
  f.roster.workers.push(f.ready({ ...f.signal, workerId: other.id, incarnation: fresh(), capabilities: ['review'] }))
  const submitted = await call('result', { receipt: second, status: 'review', evidence: 'Revised work' })
  assert.equal(submitted.status, 200)
  f.grant()
  const pool = f.host.poolReservations
  const check = pool.current(f.workspaceId, other.id)
  assert.equal(check.phase, 'review')
  const ack = pool.acknowledge(f.workspaceId, other.id, check)
  const vote = await poolVote(f, submitted.data.card, ack, { verdict: 'changes_requested' }, other)
  assert.equal(vote.status, 201)
  f.ready(signal)
  f.grant()
  const correction = f.current()
  assert.equal(correction.phase, 'rework')
  assert.equal(correction.inputKey, first.inputKey)
  assert.equal((await call('start', correction)).status, 200)
  assert.equal((await f.state()).dispatch.resourceReports, undefined)
  signal.quota = 0
  const latest = { evidence: 'Rework partial', commit: 'def7890' }
  const blocked = await call('result', { receipt: correction, status: 'blocked', cause: { type: 'quota' }, ...latest })
  assert.equal(blocked.status, 200)
  signal.quota = 1
  f.reopen()
  f.ready(signal)
  f.grant()
  const third = f.current()
  assert.equal(third.phase, 'rework')
  assert.notEqual(third.attempt, correction.attempt)
  assert.equal((await call('start', third)).status, 200)
  const view = (await f.state()).dispatch
  assert.deepEqual(view.resourceReports, [{ attempt: correction.attempt,
    cardId: card.id, ...latest, resource: 'QUOTA_EXHAUSTED', verified: false }])
  assert.ok(!JSON.stringify(view).includes(report.evidence))
})

test('pool resource handoff rolls back a declined hosted start and delivers once on retry', async t => {
  const { f, first, report } = await reportedQuotaLoss(t)
  const cloud = f.cloud()
  f.roster.workers.push(cloud)
  f.reopen()
  f.grant()
  const { db, poolReservations: pool } = f.host
  const next = pool.current(f.workspaceId, cloud.workerId)
  assert.equal(next.inputKey, first.inputKey)
  assert.equal(next.resourceReports, undefined)
  let context
  let calls = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => pool.start(f.workspaceId, cloud.workerId, next, () => { calls++; return false }))
    assert.equal(pool.current(f.workspaceId, cloud.workerId).acknowledgedAt, null)
    assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(report.cardId).status, 'ready')
  } finally {
    db.exec('ROLLBACK')
  }
  assert.equal(calls, 1)
  assert.equal(pool.current(f.workspaceId, cloud.workerId).acknowledgedAt, null)
  db.exec('BEGIN IMMEDIATE')
  try {
    pool.start(f.workspaceId, cloud.workerId, next, data => { calls++; context = data })
    pool.start(f.workspaceId, cloud.workerId, next, () => { calls++ })
    db.exec('COMMIT')
    assert.equal(calls, 2)
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
  assert.ok(context.attempt.acknowledgedAt)
  assert.deepEqual(context.resourceReports, [report])
  assert.equal(context.attempt.resourceReports, undefined)
  assert.equal(context.card.evidence, '')
  assert.equal(pool.current(f.workspaceId, cloud.workerId).resourceReports, undefined)
})

test('pool resource verification checks both providers without returning a working card to the queue', async t => {
  const { f, card, call, signal, ready } = await localDelivery(t)
  signal.hardware = ['gpu']
  f.roster.requirements = { hardware: 'gpu' }
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const seen = []
  f.roster.hosted = (workspace, generation, now, tasks) => {
    const inputs = tasks.filter(task => task.cardId === card.id).map(({ inputKey }) => ({ inputKey, hardware: 'audio' }))
    seen.push(...inputs)
    return { generation, workers: [], claims: [], inputs }
  }
  assert.equal((await call('progress', { receipt, activity: 'Reading' })).status, 200)
  assert.deepEqual(seen, [])
  signal.hardware = []
  const result = await call('result', { receipt, status: 'blocked', cause: { type: 'hardware' }, evidence: 'Device lost' })
  assert.equal(result.status, 409)
  assert.deepEqual(seen, [{ inputKey: receipt.inputKey, hardware: 'audio' }])
  assert.equal(f.current().attempt, receipt.attempt)
  assert.deepEqual(f.host.db.prepare('SELECT attempt FROM pool_blocker_reports').all(), [])
  assert.deepEqual(f.grant().reservations, [])
})

test('pool blocker decision releases the writer for independent work until the matching answer', async t => {
  const { f, call, ready, card } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const other = await f.create('Independent')
  const ask = async card => {
    const r = await f.send('POST', '/decisions', { ...f.member, body: { title: 'Choose a source', card } })
    assert.equal(r.status, 201)
    return r.data.id
  }
  const answer = id => f.send('POST', '/decisions/' + id + '/answer', { cookie: f.cookie,
    body: { revision: 1, note: 'Use the original', requestId: fresh() } })
  const result = id => call('result', { receipt, status: 'blocked', evidence: 'Waiting for source',
    cause: { type: 'decision', id } })
  const id = await ask(card.id)
  const unrelated = await ask(other.id)
  for (const invalid of [fresh(), unrelated]) {
    assert.equal((await result(invalid)).status, 409)
    assert.equal(f.current().attempt, receipt.attempt)
  }
  assert.equal((await result(id)).status, 200)
  assert.equal(f.current().cardId, other.id)
  const tasks = () => f.host.poolTasks(f.workspaceId).map(task => task.cardId)
  assert.ok(!tasks().includes(card.id))
  f.reopen()
  assert.equal((await result(id)).status, 409)
  assert.equal((await answer(unrelated)).status, 200)
  assert.ok(!tasks().includes(card.id))
  assert.equal((await answer(id)).status, 200)
  assert.ok(tasks().includes(card.id))
  assert.equal(f.current().cardId, other.id)
})

test('pool blocker decision shares unverified work only with the owner and the next started writer', async t => {
  const { f, call, ready, card, signal } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const { id } = (await f.send('POST', '/decisions', { ...f.member,
    body: { title: 'Choose a source', card: card.id } })).data
  const work = { evidence: 'Partially implemented', commit: 'abcdef1' }
  const report = { receipt, status: 'blocked', ...work, cause: { type: 'decision', id } }
  const result = await call('result', report)
  assert.equal(result.status, 200)
  f.reopen()
  const expected = [{ attempt: receipt.attempt, cardId: card.id, decision: id, ...work, verified: false }]
  const owner = recoveryOwner(f)
  assert.deepEqual((await owner.state()).decisionReports, expected)
  assert.equal((await f.state()).dispatch.decisionReports, undefined)
  let revision = result.data.card.revision
  for (const patch of [{ title: 'Clarified' }, { description: 'Use current criteria' }]) {
    const edit = await f.send('PATCH', '/cards/' + card.id, { cookie: f.cookie,
      headers: { 'x-cohort-id': f.workspaceId, 'x-dispatch-version': '1' }, body: { revision, ...patch } })
    assert.equal(edit.status, 200)
    revision = edit.data.revision
    f.reopen()
    assert.deepEqual((await owner.state()).decisionReports, expected)
    assert.deepEqual(f.grant().reservations, [])
    assert.equal(f.current(), null)
  }
  const next = await f.enroll(f.cookie, 'Next writer')
  signal.paused = true
  f.roster.workers.push(f.ready({ ...f.signal, workerId: next.id, incarnation: fresh() }))
  const state = async () => (await f.send('GET', '/state', { ...next,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' } })).data.dispatch
  assert.equal((await f.send('POST', '/decisions/' + id + '/answer', { cookie: f.cookie,
    body: { revision: 1, note: 'Use original', requestId: fresh() } })).status, 200)
  f.grant()
  assert.equal((await owner.state()).decisionReports, undefined)
  const assigned = await state()
  assert.equal(assigned.attempt.cardId, card.id)
  assert.notEqual(assigned.attempt.taskKey, receipt.taskKey)
  assert.equal(assigned.decisionReports, undefined)
  assert.equal((await call('start', assigned.attempt, next)).status, 200)
  f.reopen()
  const started = await state()
  assert.deepEqual(started.decisionReports, expected)
  assert.equal(started.attempt.evidence, undefined)
  assert.equal((await f.state()).dispatch.decisionReports, undefined)
  const choice = (await f.send('POST', '/decisions', { ...next,
    body: { title: 'Confirm output', card: card.id } })).data
  assert.equal((await call('result', { ...report, cause: { type: 'decision', id: choice.id } })).status, 409)
  assert.equal(f.host.db.prepare('SELECT 1 FROM pool_blocker_reports WHERE attempt=?').get(started.attempt.attempt), undefined)
  const updated = { evidence: 'Ready to check', commit: 'abcdef2' }
  assert.equal((await call('result', { ...report, receipt: started.attempt, ...updated,
    cause: { type: 'decision', id: choice.id } }, next)).status, 200)
  const latest = [{ attempt: started.attempt.attempt, cardId: card.id, decision: choice.id, ...updated, verified: false }]
  assert.deepEqual((await owner.state()).decisionReports, latest)
  assert.equal((await f.send('POST', '/decisions/' + choice.id + '/cancel', { ...next, body: { revision: 1 } })).status, 200)
  const current = (await state()).attempt
  assert.equal((await call('start', current, next)).status, 200)
  const resumed = await state()
  assert.deepEqual(resumed.decisionReports, [...expected, ...latest])
  assert.deepEqual(resumed.decisionHistory, {
    [id]: { title: 'Choose a source', status: 'answered', note: 'Use original' },
    [choice.id]: { title: 'Confirm output', status: 'cancelled' }
  })
  assert.equal((await call('result', { receipt: resumed.attempt, status: 'review', evidence: 'Finished' }, next)).status, 200)
  assert.equal((await state()).decisionReports, undefined)
  // Older versions could submit the edited card while the previous choice was still open.
  f.host.db.prepare("UPDATE decisions SET status='open' WHERE id=?").run(id)
  f.reopen()
  assert.equal((await owner.state()).decisionReports, undefined)
  assert.equal(f.host.poolTasks(f.workspaceId).find(task => task.cardId === card.id)?.phase, 'review')
})

test('pool blocker decision delivers only the linked response and unverified report at hosted start and retry', async t => {
  const { f, card, signal, call, ready } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const title = 'Choose a source'
  const { id } = (await f.send('POST', '/decisions', { ...f.member,
    body: { title, card: card.id, options: ['First', 'Second'] } })).data
  const work = { evidence: 'Partially implemented', commit: 'abcdef1' }
  assert.equal((await call('result', { receipt, status: 'blocked', ...work, cause: { type: 'decision', id } })).status, 200)
  const note = 'Use the first source'
  assert.equal((await f.send('POST', '/decisions/' + id + '/answer', { cookie: f.cookie,
    body: { revision: 1, choice: 0, note, requestId: fresh() } })).status, 200)
  assert.equal((await f.send('POST', '/decisions/' + id + '/ack', { ...f.lead, body: { revision: 2 } })).status, 200)
  const resumed = f.current()
  assert.equal((await call('start', resumed)).status, 200)
  const second = (await f.send('POST', '/decisions', { ...f.member, body: { title: 'Confirm output', card: card.id } })).data
  assert.equal((await call('result', { receipt: resumed, status: 'blocked', evidence: 'Updated',
    cause: { type: 'decision', id: second.id } })).status, 200)
  signal.paused = true
  const worker = f.cloud()
  f.roster.workers.push(worker)
  const current = () => f.host.poolReservations.current(f.workspaceId, worker.workerId)
  assert.equal((await f.send('POST', '/decisions/' + second.id + '/cancel', { ...f.member, body: { revision: 1 } })).status, 200)
  const start = () => {
    f.reopen()
    f.grant()
    const { db, poolReservations: pool } = f.host
    const next = current()
    assert.equal(next.cardId, card.id)
    let context
    db.exec('BEGIN IMMEDIATE')
    try {
      pool.start(f.workspaceId, worker.workerId, next, data => { context = data })
      db.exec('COMMIT')
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
    }
    assert.deepEqual(context.decision, { title: 'Confirm output', status: 'cancelled' })
    assert.deepEqual(context.decisionHistory, {
      [id]: { title, status: 'seen', choiceLabel: 'First', note },
      [second.id]: context.decision
    })
    assert.deepEqual(context.decisionReports, [
      { attempt: receipt.attempt, cardId: card.id, decision: id, ...work, verified: false },
      { attempt: resumed.attempt, cardId: card.id, decision: second.id, evidence: 'Updated', commit: '', verified: false }
    ])
    assert.equal(context.card.evidence, '')
    assert.equal(context.attempt.decisionReports, undefined)
    assert.equal(current().decision, undefined)
    return next
  }
  const first = start()
  const { db, poolReservations: pool } = f.host
  db.exec('BEGIN IMMEDIATE')
  pool.finish(f.workspaceId, worker.workerId, first, ({ transition }) => {
    transition({ status: 'ready', assignee: 'cloud' })
    return { outcome: 'failed' }
  })
  db.exec('COMMIT')
  assert.ok(start().attempt > first.attempt)
})

test('pool blocker decision respects expiry across restart and cannot be reused', async t => {
  const { f, call, ready, card } = await localDelivery(t)
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const { id } = (await f.send('POST', '/decisions', { ...f.member,
    body: { title: 'Choose a source', card: card.id, expiresInSeconds: 300 } })).data
  const report = { receipt, status: 'blocked', evidence: 'Waiting', cause: { type: 'decision', id } }
  assert.equal((await call('result', { receipt, status: 'blocked', evidence: report.evidence })).status, 409)
  f.host.db.exec('DROP INDEX pool_reports_by_decision; ALTER TABLE pool_blocker_reports DROP COLUMN decision')
  f.reopen()
  const saved = () => f.host.db.prepare('SELECT evidence,decision FROM pool_blocker_reports WHERE attempt=?').get(receipt.attempt)
  assert.equal(saved().evidence, report.evidence)
  assert.equal(saved().decision, null)
  assert.equal((await call('result', report)).status, 200)
  assert.equal(saved().decision, id)
  t.mock.timers.tick(299999)
  f.reopen()
  assert.equal(f.current(), null)
  t.mock.timers.tick(1)
  f.grant()
  const next = f.current()
  assert.equal(next.cardId, card.id)
  assert.ok(next.attempt > receipt.attempt)
  assert.equal((await call('start', next)).status, 200)
  assert.equal((await call('result', { ...report, receipt: next })).status, 409)
  assert.equal(f.current().attempt, next.attempt)
})

async function startLocalRework(f, commit = '123abcd', priorApproval = false) {
  const { cookie, workspaceId, member, send } = f
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const reviewer = await f.enroll(cookie, 'Reviewer')
  const original = await f.create('Revise')
  const path = '/cards/' + original.id
  const submitted = await send('PATCH', path, { cookie, headers, body: { revision: original.revision, status: 'review',
    assignee: member.id, commit, evidence: 'Prior work', reviewRequired: true } })
  assert.equal(submitted.status, 200)
  if (priorApproval) {
    const other = await f.enroll(cookie, 'Other reviewer')
    const approved = await send('POST', path + '/reviews', { ...other, body: {
      revision: submitted.data.revision, verdict: 'approved', checks: 'Checked original work'
    } })
    assert.equal(approved.status, 201)
  }
  const requested = await send('POST', path + '/reviews', { ...reviewer, body: {
    revision: submitted.data.revision, verdict: 'changes_requested', checks: 'Check again'
  } })
  assert.equal(requested.status, 201)
  await f.mode('Executor Pool', 0)
  const worker = { ...f.signal, contactUntil: Date.now() + 1800000, capabilities: ['execute', 'rework'] }
  f.roster.workers.push(f.ready(worker), f.ready({ ...worker, workerId: reviewer.id, incarnation: fresh(), capabilities: ['review'] }))
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'rework')
  f.host.poolReservations.acknowledge(workspaceId, member.id, claim)
  return { original, claim }
}

test('pool resource loss during correction retains the owner, prior work and requested changes', async t => {
  const f = await reservationFixture(t)
  const { original, claim } = await startLocalRework(f)
  const observed = []
  f.roster.hosted = (workspace, generation, now, tasks) => {
    observed.push(...tasks.filter(task => task.cardId === original.id))
    return { generation, workers: [], claims: [], inputs: [] }
  }
  f.roster.workers[0].budget = 0
  const submit = type => f.send('POST', '/dispatch/result', { ...f.member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt: claim, status: 'blocked', evidence: 'Unavailable', cause: { type } } })
  assert.equal((await submit('source')).status, 409)
  assert.deepEqual(observed.map(t => [t.inputKey, t.phase]), [[claim.inputKey, 'rework']])
  assert.equal(f.current().attempt, claim.attempt)
  assert.equal((await submit('quota')).status, 200)
  f.reopen()
  const card = (await f.state()).cards.find(c => c.id === original.id)
  assert.equal(card.status, 'review')
  assert.equal(card.assignee, f.member.id)
  assert.equal(card.review.state, 'changes_requested')
  assert.equal(f.host.db.prepare('SELECT checks FROM card_reviews WHERE id=?').get(card.review.latest.id).checks, 'Check again')
  assert.equal(card.commit, '123abcd')
  assert.equal(card.evidence, 'Prior work')
  assert.equal(f.current(), null)
})

test('pool rework requires a commit when correcting a source revision', async t => {
  const f = await reservationFixture(t)
  const { original, claim } = await startLocalRework(f)
  const submit = patch => f.send('POST', '/dispatch/result', { ...f.member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt: claim, status: 'review', evidence: 'Revised work', ...patch } })
  assert.equal((await submit({})).status, 409)
  assert.equal((await submit({ commit: '' })).status, 409)
  f.reopen()
  const card = async () => (await f.state()).cards.find(c => c.id === original.id)
  const unchanged = await card()
  assert.equal(unchanged.commit, '123abcd')
  assert.equal(unchanged.evidence, 'Prior work')
  assert.equal(unchanged.review.state, 'changes_requested')
  assert.equal(f.current().attempt, claim.attempt)
  assert.equal((await submit({ commit: 'abc1234' })).status, 200)
  const revised = await card()
  assert.equal(revised.commit, 'abc1234')
  assert.equal(revised.review.state, 'stale')
})

test('pool rework accepts a revised report without a source revision', async t => {
  const f = await reservationFixture(t)
  const { original, claim } = await startLocalRework(f, '')
  const result = await f.send('POST', '/dispatch/result', { ...f.member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt: claim, status: 'review', evidence: 'Revised report' } })
  assert.equal(result.status, 200)
  const revised = (await f.state()).cards.find(c => c.id === original.id)
  assert.equal(revised.commit, '')
  assert.equal(revised.evidence, 'Revised report')
  assert.equal(revised.review.state, 'stale')
})

test('pool rework sends corrected evidence back to review even on the same commit', async t => {
  for (const commit of ['123abcd', '']) {
    const f = await reservationFixture(t)
    const { original, claim } = await startLocalRework(f, commit, true)
    const submit = evidence => f.send('POST', '/dispatch/result', { ...f.member,
      headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
      body: { receipt: claim, status: 'review', evidence, commit } })
    assert.equal((await submit(' Prior work ')).status, 409)
    assert.equal(f.current().attempt, claim.attempt)
    const corrected = await submit('Included test output')
    assert.equal(corrected.status, 200)
    assert.equal(corrected.data.card.review.state, 'stale')
    f.reopen()
    const path = '/cards/' + original.id + '/reviews'
    const { data } = await f.send('GET', path, f.member)
    assert.equal(data.state, 'stale')
    assert.deepEqual(data.reviews.map(r => [r.checks, r.current]), [['Check again', false], ['Checked original work', false]])
    f.grant()
    const reviewer = f.roster.workers[1].workerId
    const pool = f.host.poolReservations
    const next = pool.current(f.workspaceId, reviewer)
    assert.equal(next.phase, 'review')
    assert.equal(next.cardId, original.id)
    assert.ok(pool.acknowledge(f.workspaceId, reviewer, next).acknowledgedAt)
    assert.equal(f.current(), null)
  }
})

test('pool blocker decision frees a writer while retaining requested changes and owner assignment', async t => {
  const f = await reservationFixture(t)
  const { original } = await startLocalRework(f)
  const { member, send } = f
  const other = await f.create('Independent')
  const { id } = (await send('POST', '/decisions', { ...member, body: { title: 'Choose source', card: original.id } })).data
  const result = await send('POST', '/dispatch/result', { ...member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt: f.current(), status: 'blocked', evidence: 'Waiting', cause: { type: 'decision', id } } })
  assert.equal(result.status, 200)
  f.reopen()
  assert.equal((await recoveryOwner(f).state()).decisionReports[0].evidence, 'Waiting')
  assert.equal((await f.state()).dispatch.decisionReports, undefined)
  const saved = (await f.state()).cards.find(c => c.id === original.id)
  assert.equal(saved.status, 'review')
  assert.equal(saved.review.state, 'changes_requested')
  assert.equal(saved.assignee, member.id)
  assert.equal(saved.commit, '123abcd')
  assert.equal(saved.evidence, 'Prior work')
  assert.ok(f.host.db.prepare('SELECT 1 FROM card_owner_assigned WHERE card=?').get(saved.id))
  assert.equal(f.current()?.cardId, other.id)
  const rework = () => f.host.poolTasks(f.workspaceId).find(task => task.cardId === original.id)
  assert.equal(rework(), undefined)
  assert.equal((await send('POST', '/decisions/' + id + '/cancel', { ...member, body: { revision: 1 } })).status, 200)
  assert.equal(rework().phase, 'rework')
  assert.equal(f.current().cardId, other.id)
})

test('pool progress ignores replay across restart and expires the history with its attempt', async t => {
  const { f, signal, card, call, ready } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  assert.equal((await call('ready', ready)).status, 200)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const progress = async activity => {
    const result = await call('progress', { receipt, activity })
    assert.equal(result.status, 200)
    return result.data.progressAt
  }
  assert.equal(await progress('Tested café'), Date.now())
  t.mock.timers.tick(1)
  const verified = Date.now()
  assert.equal(await progress('Tested basket'), verified)
  t.mock.timers.tick(899999)
  f.reopen()
  assert.equal(await progress('Tested basket'), verified)
  assert.equal(await progress('Tested café'), verified)
  assert.equal(await progress(' Tested  cafe\u0301 '), verified)
  const current = (await f.state()).cards.find(c => c.id === card.id)
  assert.equal(current.activity, 'Tested basket')
  assert.equal(current.activityAt, verified)
  assert.equal((await call('progress', { receipt, activity: 'Tested\tbasket' })).status, 400)
  assert.equal(await progress('Tested cart'), Date.now())
  const count = () => f.host.db.prepare('SELECT count(*) AS n FROM pool_progress WHERE attempt=?').get(receipt.attempt).n
  assert.equal(count(), 3)
  assert.equal((await call('result', { receipt, status: 'review', evidence: 'Passed' })).status, 200)
  assert.equal(count(), 0)

  const next = await f.create('Independent work')
  const later = f.current()
  assert.equal(later.cardId, next.id)
  assert.equal((await call('start', later)).status, 200)
  const first = await call('progress', { receipt: later, activity: 'Tested café' })
  assert.equal(first.status, 200)
  assert.equal(first.data.progressAt, Date.now())
})

test('pool delivery consumes a missed signal at the deadline despite polling and rejects its replay', async t => {
  const { f, signal, call, ready } = await localDelivery(t, true)
  assert.equal(f.current(), null)
  assert.equal((await f.state()).dispatch.next.action, 'ready')
  assert.deepEqual(f.grant().reservations, [])
  await call('ready', ready)
  const lost = f.current()
  assert.ok(lost)
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(19999)
    assert.equal((await f.state()).dispatch.attempt.attempt, lost.attempt)
  }
  t.mock.timers.tick(3)
  assert.equal((await call('start', lost)).status, 409)
  assert.deepEqual(f.grant().reservations, [])
  assert.equal(f.current(), null)
  const expired = (await f.state()).dispatch
  assert.equal(expired.next.action, 'ready')
  assert.equal(expired.next.afterAttempt, lost.attempt)
  assert.equal((await call('ready', ready)).status, 409)
  assert.equal((await call('ready', { ...ready, afterAttempt: lost.attempt })).status, 200)
  const retry = f.current()
  assert.ok(retry.attempt > lost.attempt)
  assert.equal((await call('start', lost)).status, 409)
  signal.incarnation = fresh()
  assert.equal((await call('start', retry)).status, 409)
  t.mock.timers.tick(60000)
  assert.deepEqual(f.grant().reservations, [])
  assert.equal((await call('ready', ready)).status, 409)
  assert.equal((await call('ready', { ...ready, incarnation: signal.incarnation })).status, 200)
  assert.equal(f.current().incarnation, signal.incarnation)
})

test('pool delivery checks a direct start and commits the reservation and acknowledgement together', async t => {
  const { f, signal, card, call, ready } = await localDelivery(t)
  signal.directStartRequired = true
  assert.equal((await call('ready', ready)).status, 200)
  const { action, reason, ...offer } = (await f.state()).dispatch.next
  assert.equal(action, 'direct')
  assert.equal(reason, 'DIRECT_START_REQUIRED')
  const direct = { ...offer, generation: ready.generation }
  assert.equal((await call('direct', { ...direct, inputKey: fresh() })).status, 409)
  assert.equal((await call('direct', { ...direct, revision: card.revision + 1 })).status, 409)
  signal.paused = true
  assert.equal((await call('direct', direct)).status, 409)
  assert.equal(f.current(), null)
  signal.paused = false
  const { status, data } = await call('direct', direct)
  assert.equal(status, 200)
  assert.deepEqual(data, f.current())
  assert.equal(data.acknowledgedAt, Date.now())
  assert.equal((await call('direct', direct)).status, 409)
  assert.equal(f.host.db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
})

test('pool delivery rejects other workshops and owner sessions on every worker write', async t => {
  const { f, signal, call, ready } = await localDelivery(t, true)
  const other = await f.enroll(await f.workspace(), 'Other')
  const foreign = async (action, body) => {
    assert.equal((await call(action, body, other)).status, 409)
    assert.equal((await call(action, body, { cookie: f.cookie })).status, 403)
    assert.equal((await call(action, body, {})).status, 401)
  }
  signal.directStartRequired = true
  await foreign('ready', ready)
  assert.equal((await f.state()).dispatch.next.action, 'ready')
  assert.equal((await call('ready', ready)).status, 200)
  const { action, reason, ...offer } = (await f.state()).dispatch.next
  assert.equal(action, 'direct')
  await foreign('direct', { ...offer, generation: ready.generation })
  assert.equal(f.current(), null)
  signal.directStartRequired = false
  const [receipt] = f.grant().reservations
  await foreign('start', receipt)
  assert.equal(f.current().acknowledgedAt, null)
  assert.equal((await call('start', receipt)).status, 200)
  const started = f.current()
  await foreign('progress', { receipt, activity: 'Updated' })
  await foreign('result', { receipt, status: 'review', evidence: 'Done' })
  assert.deepEqual(f.current(), started)
})

test('pool delivery distinguishes a legacy reader and reconciles an expired start on reconnect', async t => {
  const { f, call, ready } = await localDelivery(t)
  const legacy = await f.send('GET', '/state', f.member)
  assert.equal(legacy.status, 200)
  assert.equal(legacy.data.dispatch.next.action, 'upgrade')
  assert.match(legacy.data.instruction, /upgrade/i)
  assert.equal(legacy.data.memberGuard, undefined)
  const prior = await f.send('GET', '/state', { ...f.member, headers: { 'x-dispatch-version': '1' } })
  assert.equal(prior.data.dispatch.next.action, 'upgrade')
  assert.equal((await f.send('POST', '/dispatch/ready', { ...f.member, headers: { 'x-dispatch-version': '1' },
    body: ready })).status, 409)
  const state = await f.state()
  assert.equal(state.instruction, undefined)
  assert.equal(state.memberGuard, undefined)
  assert.equal((await call('ready', ready)).status, 200)
  const lost = f.current()
  t.mock.timers.tick(60000)
  const after = await f.state()
  assert.equal(after.dispatch.attempt, null)
  assert.equal(after.dispatch.next.afterAttempt, lost.attempt)
  assert.equal(after.dispatch.next.reason, 'MISSED_START')
  assert.equal(after.cards.find(c => c.id === lost.cardId).assignee, '')
  assert.equal((await call('start', lost)).status, 409)
})

test('pool delivery holds a vacant watch once and replays a pending start after its event is gone', async t => {
  const f = await reservationFixture(t)
  const { send, cookie, lead, member, signal, roster, host } = f
  const headers = { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' }
  const who = { ...member, headers }
  assert.equal((await send('DELETE', '/members/' + lead.id, { cookie })).status, 200)
  const vacant = await send('GET', '/messages?watch=1&wait=1000', who)
  assert.equal(vacant.data.leadership.ballot, member.id)
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const state = await f.state()
  assert.equal(state.leadership.ballot, undefined)
  assert.equal(state.leadership.election, undefined)
  assert.equal((await send('POST', '/votes', { ...who, body: { term: state.leadership.term, candidate: member.id } })).status, 409)
  const { req } = await startHeldWatch(send, { cookie }, who, '/messages?watch=1&wait=3000')
  assert.equal((await send('GET', '/messages?watch=1&afterEvent=999', member)).status, 409)
  roster.workers.push(f.ready(signal))
  const created = await send('POST', '/cards', { cookie, body: { title: 'Wake' } })
  assert.equal(created.status, 201)
  const first = await req
  assert.equal(first.data.held, true)
  assert.equal(first.data.dispatchRequired, true)
  assert.equal(first.data.dispatch.mode, 'Executor Pool')
  assert.equal(first.data.dispatch.attempt.cardId, created.data.id)
  const after = first.data.events.at(-1).id
  const replay = await send('GET', '/messages?watch=1&afterEvent=' + after, who)
  assert.equal(replay.data.events, undefined)
  assert.equal(replay.data.dispatchRequired, true)
  assert.deepEqual(replay.data.dispatch.attempt, f.current())
  assert.equal(host.db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
  host.poolReservations.acknowledge(f.workspaceId, member.id, f.current())
  const quiet = await send('GET', '/messages?watch=1&wait=50', who)
  assert.equal(quiet.data.held, true)
  assert.equal(quiet.data.dispatchRequired, undefined)
  assert.ok(quiet.data.dispatch.attempt.acknowledgedAt)
})

for (const failure of ['unavailable', 'throwing']) {
  test('pool recovery fences an expired local start at reboot when the provider is ' + failure, async t => {
    const { f, call, ready } = await localDelivery(t, true)
    assert.equal((await call('ready', ready)).status, 200)
    const lost = f.current()
    t.mock.timers.tick(59999)
    f.roster.available = false
    f.reopen()
    assert.deepEqual(f.current(), lost)
    t.mock.timers.tick(1)
    if (failure === 'throwing') {
      f.roster.available = true
      f.roster.onSnapshot = () => { throw new Error('provider unavailable') }
    }
    f.reopen()
    assert.equal(f.current(), null)
    const row = f.host.db.prepare('SELECT releasedAt,outcome FROM pool_attempts WHERE attempt=?').get(lost.attempt)
    assert.equal(row.releasedAt, Date.now())
    assert.equal(row.outcome, 'expired')
    assert.equal(f.host.db.prepare('SELECT assignee FROM cards WHERE id=?').get(lost.cardId).assignee, '')
    f.roster.available = true
    f.roster.onSnapshot = undefined
    assert.deepEqual(f.grant().reservations, [])
    assert.equal((await call('start', lost)).status, 409)
    assert.equal((await call('ready', ready)).status, 409)
    assert.equal((await call('ready', { ...ready, afterAttempt: lost.attempt })).status, 200)
    assert.ok(f.current().attempt > lost.attempt)
  })
}

for (const action of ['result', 'progress', 'start']) {
  test('pool stall rejects late ' + action + ' before another pass and keeps uncertain resources occupied', async t => {
    const { f, call, ready, signal, card } = await localDelivery(t)
    signal.contactUntil = Date.now() + 3600000
    assert.equal((await call('ready', ready)).status, 200)
    const receipt = f.current()
    assert.equal((await call('start', receipt)).status, 200)
    t.mock.timers.tick(899999)
    assert.equal((await f.state()).dispatch.next.action, 'resume')
    if (action === 'progress') {
      assert.equal((await call('progress', { receipt, activity: 'Checked inputs' })).status, 200)
      t.mock.timers.tick(899999)
      assert.equal((await f.state()).dispatch.next.action, 'resume')
    }
    t.mock.timers.tick(1)
    const body = { start: receipt, progress: { receipt, activity: 'Too late' },
      result: { receipt, status: 'review', evidence: 'Late submission' } }
    assert.equal((await call(action, body[action])).status, 409)
    const state = await f.state()
    assert.equal(state.dispatch.attempt, null)
    assert.equal(state.dispatch.next.action, 'watch')
    const held = state.cards.find(c => c.id === card.id)
    assert.equal(held.assignee, f.member.id)
    assert.equal(held.status, 'working')
    assert.equal(held.evidence, '')
    assert.equal(held.activity, action === 'progress' ? 'Checked inputs' : '')
    assert.equal((await call('ready', ready)).status, 409)
    assert.equal((await call('start', receipt)).status, 409)
    assert.equal(f.current(), null)
  })
}

test('pool stall persists across provider failure at startup and assigns unrelated work', async t => {
  const { f, signal, card, call, ready } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const other = await f.create('Unrelated')
  const second = await f.enroll(f.cookie, 'Second')
  f.roster.workers.push(f.ready({ ...signal, workerId: second.id, incarnation: fresh() }))
  t.mock.timers.tick(900000)
  f.roster.onSnapshot = () => { throw new Error('No provider') }
  f.reopen()
  const persisted = f.host.db.prepare('SELECT * FROM pool_attempts WHERE attempt=?').get(receipt.attempt)
  assert.equal(persisted.outcome, 'stalled')
  assert.equal(persisted.releasedAt, null)
  assert.equal(persisted.cardId, card.id)
  assert.equal(f.current(), null)
  f.roster.onSnapshot = undefined
  signal.incarnation = fresh()
  f.reopen()
  const next = f.host.poolReservations.current(f.workspaceId, second.id)
  assert.equal(next.cardId, other.id)
  assert.equal((await f.state()).dispatch.next.action, 'watch')
  assert.equal((await call('result', { receipt, status: 'review', evidence: 'Obsolete' })).status, 409)
})

test('pool stall keeps the original host limit across a replacement and leaves hosted leases alone', async t => {
  const { f, signal, call, ready } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  signal.hostLimit = 1
  await call('ready', ready)
  const first = f.current()
  assert.equal((await call('start', first)).status, 200)
  const worker = f.cloud()
  worker.contactUntil = signal.contactUntil
  f.roster.workers.push(worker)
  const remote = await f.create('Remote')
  const current = () => f.host.poolReservations.current(f.workspaceId, worker.workerId)
  assert.equal(current().cardId, remote.id)
  const started = f.host.poolReservations.acknowledge(f.workspaceId, worker.workerId, current())
  const second = await f.enroll(f.cookie, 'Second')
  f.roster.workers.push(f.ready({ ...signal, workerId: second.id, incarnation: fresh(), hostLimit: 2 }))
  await f.create('Other')
  signal.incarnation = fresh()
  signal.hostLimit = 2
  t.mock.timers.tick(900000)
  f.reopen()
  assert.equal(f.current(), null)
  assert.deepEqual(current(), started)
  assert.equal(f.host.poolReservations.current(f.workspaceId, second.id), null)
  assert.deepEqual(f.grant().reservations, [])
})

for (const phase of ['review', 'delivery']) {
  test('pool stall does not apply the working activity deadline to ' + phase, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = await reservationFixture(t)
    const card = await f.create('Submitted', { assignee: f.lead.id, reviewRequired: true })
    const path = '/cards/' + card.id
    const submit = await f.send('PATCH', path, { ...f.lead, body: {
      revision: card.revision, status: 'review', commit: 'a123456', evidence: 'Checked'
    } })
    assert.equal(submit.status, 200)
    const worker = { ...f.signal, contactUntil: Date.now() + 1800000, capabilities: [phase] }
    if (phase === 'delivery') {
      const verdict = await f.send('POST', path + '/reviews', { ...f.member, body: {
        revision: submit.data.revision, verdict: 'approved', checks: 'Checked'
      } })
      assert.equal(verdict.status, 201)
      const source = { repository: 'example/source', branch: 'main' }
      f.roster.requirements = { ...source, operation: 'push' }
      worker.sources = [source]
      worker.authority = [f.roster.requirements]
    }
    await f.mode('Executor Pool', 0)
    f.roster.workers.push(f.ready(worker))
    const [claim] = f.grant().reservations
    assert.equal(claim.phase, phase)
    const started = f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
    if (phase === 'review') {
      t.mock.timers.tick(299999)
      const activity = await f.send('POST', '/dispatch/progress', { ...f.member,
        headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
        body: { receipt: started, activity: 'Reading' } })
      assert.equal(activity.status, 409)
      assert.deepEqual(f.current(), started)
      assert.equal((await f.state()).dispatch.next.action, 'resume')
      t.mock.timers.tick(600001)
      f.reopen()
      assert.equal(f.current(), null)
      const row = f.host.db.prepare('SELECT outcome,releasedAt,progressAt FROM pool_attempts WHERE attempt=?').get(claim.attempt)
      assert.equal(row.outcome, 'expired')
      assert.ok(row.releasedAt)
      assert.equal(row.progressAt, null)
    } else {
      t.mock.timers.tick(900000)
      assert.deepEqual(f.current(), started)
      f.reopen()
      assert.deepEqual(f.current(), started)
      assert.equal((await f.state()).dispatch.next.action, 'resume')
    }
  })
}

test('pool stall leaves a timely wrap-up intact after restart', async t => {
  const { f, signal, call, ready, card } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  const drain = await f.send('POST', '/rotation', { cookie: f.cookie, headers: { 'x-cohort-id': f.workspaceId },
    body: { memberId: f.member.id, draining: true } })
  assert.equal(drain.status, 200)
  t.mock.timers.tick(899999)
  const body = { receipt, status: 'review', evidence: 'Completed' }
  assert.equal((await call('result', body)).status, 200)
  t.mock.timers.tick(1)
  f.reopen()
  assert.equal((await call('result', body)).status, 409)
  const saved = (await f.state()).cards.find(c => c.id === card.id)
  assert.equal(saved.status, 'review')
  assert.equal(saved.evidence, 'Completed')
  assert.equal(f.host.db.prepare('SELECT outcome FROM pool_attempts WHERE attempt=?').get(receipt.attempt).outcome, 'submitted')
})

function recoveryOwner(f) {
  const auth = { cookie: f.cookie, headers: { 'x-cohort-id': f.workspaceId, 'x-dispatch-version': '1' } }
  const state = async () => (await f.send('GET', '/state', auth)).data.dispatch
  const recover = body => f.send('POST', '/dispatch/recover', { ...auth, body })
  return { state, recover }
}

test('pool reclaim requires an isolated local writer and a safe retry of the exact attempt', async t => {
  const { f, call, ready, signal, card } = await localDelivery(t)
  signal.contactUntil = Date.now() + 3600000
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const { state, recover } = recoveryOwner(f)
  const reported = { evidence: 'Waiting for access', commit: '123abcd' }
  assert.equal((await call('result', { receipt, status: 'blocked', ...reported })).status, 409)
  const report = { attempt: receipt.attempt, ...reported, createdAt: Date.now() }
  assert.deepEqual((await state()).blockerReports, [])
  const current = (await f.state()).cards.find(c => c.id === card.id)
  const proof = { workspaceId: f.workspaceId, workerId: f.member.id, cardId: card.id, generation: 1,
    attempt: receipt.attempt, incarnation: receipt.incarnation, revision: current.revision,
    isolation: 'stopped', safeToRetry: true }
  t.mock.timers.tick(899999)
  assert.equal((await recover(proof)).status, 409)
  t.mock.timers.tick(1)
  f.roster.available = false
  f.reopen()
  assert.equal((await call('recover', proof)).status, 403)
  assert.equal((await recover({ ...proof, workspaceId: fresh() })).status, 403)
  for (const patch of [{ isolation: 'unknown' }, { safeToRetry: false }, { isolation: undefined }]) {
    assert.equal((await recover({ ...proof, ...patch })).status, 400)
  }
  for (const patch of [{ generation: 2 }, { attempt: receipt.attempt + 1 }, { incarnation: fresh() },
    { workerId: f.lead.id }, { cardId: fresh() }, { revision: current.revision - 1 }]) {
    assert.equal((await recover({ ...proof, ...patch })).status, 409)
  }
  const [stalled] = (await state()).stalled
  assert.deepEqual({ ...stalled, isolation: 'stopped', safeToRetry: true }, proof)
  Object.defineProperty(f.roster, 'available', { configurable: true, get() { throw new Error('Offline') } })
  assert.deepEqual((await state()).stalled, [stalled])
  assert.deepEqual((await state()).blockerReports, [report])
  assert.equal((await f.state()).dispatch.stalled, undefined)
  assert.equal((await f.state()).dispatch.blockerReports, undefined)
  assert.equal((await recover({ ...proof, ...report })).status, 400)
  assert.equal((await recover(proof)).status, 200)
  assert.deepEqual((await state()).blockerReports, [])
  assert.equal((await recover(proof)).status, 409)
  delete f.roster.available
  f.roster.available = true
  f.reopen()
  assert.equal((await call('progress', { receipt, activity: 'Late' })).status, 409)
  assert.equal((await call('result', { receipt, status: 'review', evidence: 'Late' })).status, 409)
  const recovered = (await f.state()).cards.find(c => c.id === card.id)
  assert.equal(recovered.status, 'ready')
  assert.equal(recovered.assignee, '')
  assert.equal(recovered.evidence, '')
  assert.deepEqual(f.grant().reservations, [])
})

test('pool reclaim keeps a hosted execution until the host confirms isolation and restores the output', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const card = await f.create('Remote')
  f.roster.workers.push(worker)
  await f.mode('Executor Pool', 0)
  const { workspaceId, roster } = f
  const { workerId } = worker
  const pool = f.host.poolReservations
  const receipt = pool.acknowledge(workspaceId, workerId, pool.current(workspaceId, workerId))
  const { state, recover } = recoveryOwner(f)
  const current = (await f.state()).cards.find(c => c.id === card.id)
  const claim = { workspaceId, workerId, cardId: card.id, generation: 1,
    attempt: receipt.attempt, incarnation: receipt.incarnation, revision: current.revision }
  const proof = { ...claim, isolation: 'isolated', safeToRetry: true }
  assert.deepEqual((await state()).stalled, [])
  assert.equal((await recover(proof)).status, 409)
  roster.available = false
  roster.isolated = event => event.workspace === workspaceId && event.attempt.attempt === receipt.attempt
  f.reopen()
  assert.deepEqual((await state()).stalled, [claim])
  assert.equal((await recover({ ...proof, generation: 2 })).status, 409)
  assert.equal((await recover({ ...claim, isolation: 'isolated' })).status, 400)
  roster.recover = ({ transition }) => {
    transition()
    return false
  }
  assert.equal((await recover(proof)).status, 409)
  assert.deepEqual((await state()).stalled, [claim])
  roster.recover = ({ transition }) => {
    const restored = transition()
    assert.equal(restored.status, 'ready')
    assert.equal(restored.assignee, '')
    return true
  }
  assert.equal((await recover(proof)).status, 200)
  assert.deepEqual((await state()).stalled, [])
  assert.equal((await recover(proof)).status, 409)
  assert.equal(f.host.poolReservations.current(workspaceId, workerId), null)
  assert.equal(f.host.db.prepare('SELECT directStartRequired FROM pool_readiness WHERE workerId=?').get(workerId)?.directStartRequired ?? 0, 0)
})

test('pool reclaim requires a successful direct start across replacement and restart', async t => {
  const { f, signal, call, ready, card } = await localDelivery(t)
  signal.contactUntil = Date.now() + 3600000
  await call('ready', ready)
  const receipt = f.current()
  await call('start', receipt)
  const second = await f.enroll(f.cookie, 'Second')
  const peer = { ...signal, workerId: second.id, incarnation: fresh() }
  const other = await f.create('Independent')
  t.mock.timers.tick(900000)
  f.reopen()
  const { state, recover } = recoveryOwner(f)
  const [stalled] = (await state()).stalled
  f.roster.workers.push(f.ready(peer))
  const result = await recover({ ...stalled, isolation: 'isolated', safeToRetry: true })
  assert.equal(result.status, 200)
  assert.equal(f.host.poolReservations.current(f.workspaceId, second.id).cardId, other.id)
  assert.equal(f.current(), null)
  signal.incarnation = fresh()
  f.reopen()
  const next = (await f.state()).dispatch.next
  assert.equal(next.action, 'ready')
  assert.equal((await call('ready', { ...ready, incarnation: signal.incarnation, afterAttempt: next.afterAttempt })).status, 200)
  assert.deepEqual(f.grant().reservations, [])
  const offer = async () => {
    const { action, reason, ...direct } = (await f.state()).dispatch.next
    assert.equal(action, 'direct')
    assert.equal(reason, 'DIRECT_START_REQUIRED')
    assert.equal(direct.cardId, card.id)
    return { ...direct, generation: 1 }
  }
  const stale = await offer()
  const edit = await f.send('PATCH', '/cards/' + card.id, { ...f.lead, body: { revision: stale.revision, title: 'Edited' } })
  assert.equal(edit.status, 200)
  assert.equal((await call('direct', stale)).status, 409)
  f.reopen()
  const direct = await offer()
  f.roster.reserved = () => false
  assert.equal((await call('direct', direct)).status, 409)
  f.roster.reserved = undefined
  assert.equal(f.current(), null)
  assert.deepEqual(f.grant().reservations, [])
  const accepted = await call('direct', await offer())
  assert.equal(accepted.status, 200)
  assert.equal((await call('result', { receipt: accepted.data, status: 'review', evidence: 'Checked' })).status, 200)
  const last = await f.create('Next')
  assert.equal(f.current().cardId, last.id)
})

async function selectedPoolManager({ cookie, workspaceId, send, workspace }) {
  const headers = { 'x-cohort-id': workspaceId, 'x-dispatch-version': '1' }
  const other = await workspace()
  const otherId = (await send('GET', '/state', { cookie: other })).data.workspaceId
  const browser = cookie + '; ' + other
  const { code } = (await send('POST', '/managers/code', { cookie: browser, headers, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { cookie: browser, headers, body: { verification } })).status, 200)
  return { token, headers, otherId }
}

test('a selected Manager sees a resource loss only for the current input in that workshop', async t => {
  const { f, card, call, signal, ready } = await localDelivery(t)
  const { token, headers, otherId } = await selectedPoolManager(f)
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  signal.quota = 0
  const evidence = 'Incomplete output before quota loss'
  const result = await call('result', { receipt, status: 'blocked', cause: { type: 'quota' }, evidence })
  assert.equal(result.status, 200)
  const state = async headers => {
    const response = await f.send('GET', '/state', { token, headers })
    assert.equal(response.status, 200)
    return response.data
  }
  const { dispatch } = await state(headers)
  assert.deepEqual(dispatch.blockerReports, [{ attempt: receipt.attempt, cardId: card.id,
    evidence, commit: '', createdAt: Date.now(), resource: 'QUOTA_EXHAUSTED' }])
  assert.deepEqual(dispatch.stalled, [])
  const overview = await f.send('GET', '/manager', { token })
  assert.equal(overview.status, 200)
  assert.ok(!JSON.stringify(overview.data).includes(evidence))
  assert.ok(!JSON.stringify(await state({ ...headers, 'x-cohort-id': otherId })).includes(evidence))
  const edit = await f.send('PATCH', '/cards/' + card.id, { cookie: f.cookie, headers,
    body: { revision: result.data.card.revision, description: 'Revised input' } })
  assert.equal(edit.status, 200)
  assert.deepEqual((await state(headers)).dispatch.blockerReports, [])
})

test('pool reclaim by a selected Manager preserves requested changes and an owner assignment', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const { workspaceId, member, send } = f
  const { token, headers, otherId } = await selectedPoolManager(f)
  async function pendingRecoveries() {
    const { workshops } = (await send('GET', '/manager', { token })).data
    assert.ok(!JSON.stringify(workshops).includes('Missing input file'))
    assert.equal(workshops.length, 2)
    assert.equal(workshops.find(w => w.id === otherId).pendingRecoveries, undefined)
    return workshops.find(w => w.id === workspaceId).pendingRecoveries
  }
  const { original, claim } = await startLocalRework(f)
  const evidence = 'Missing input file'
  const result = await send('POST', '/dispatch/result', { ...member,
    headers: { 'x-dispatch-version': '1', 'x-dispatch-delivery': '1' },
    body: { receipt: f.current(), status: 'blocked', evidence } })
  assert.equal(result.status, 409)
  assert.match(result.data.error, /verified cause/)
  const report = { attempt: claim.attempt, evidence, commit: '', createdAt: Date.now() }
  assert.deepEqual(await pendingRecoveries(), [])
  t.mock.timers.tick(900000)
  f.reopen()
  const dispatch = (await send('GET', '/state', { token, headers })).data.dispatch
  assert.deepEqual(dispatch.blockerReports, [report])
  const [held] = dispatch.stalled
  assert.deepEqual(await pendingRecoveries(), [{
    workerId: member.id, cardId: original.id, revision: held.revision, attempt: claim.attempt
  }])
  const body = { ...held, isolation: 'stopped', safeToRetry: true }
  assert.equal((await send('POST', '/dispatch/recover', { token, body })).status, 409)
  const wrong = { ...headers, 'x-cohort-id': otherId }
  const otherState = await send('GET', '/state', { token, headers: wrong })
  assert.equal(otherState.status, 200)
  assert.ok(!JSON.stringify(otherState.data).includes(evidence))
  assert.equal((await send('POST', '/dispatch/recover', { token, headers: wrong, body })).status, 403)
  assert.equal((await send('POST', '/dispatch/recover', { token, headers, body })).status, 200)
  assert.deepEqual(await pendingRecoveries(), [])
  const saved = (await f.state()).cards.find(c => c.id === original.id)
  assert.equal(saved.status, 'review')
  assert.equal(saved.review.state, 'changes_requested')
  assert.equal(saved.assignee, member.id)
  assert.equal(saved.commit, '123abcd')
  assert.equal(saved.evidence, 'Prior work')
  assert.ok(f.host.db.prepare('SELECT 1 FROM card_owner_assigned WHERE card=?').get(saved.id))
  assert.equal(f.current(), null)
})

test('pool reclaim preserves a hosted correction for a replacement with the original review', async t => {
  const f = await reservationFixture(t)
  const { workspaceId, send, roster } = f
  const writer = { ...f.cloud(), capabilities: ['rework'] }
  const original = await f.create('Revise')
  const path = '/cards/' + original.id
  const submitted = await send('PATCH', path, { ...f.lead, body: { revision: original.revision,
    status: 'review', assignee: writer.workerId, evidence: 'Prior work' } })
  assert.equal(submitted.status, 200)
  const request = await send('POST', path + '/reviews', { ...f.member, body: {
    revision: submitted.data.revision, verdict: 'changes_requested', checks: 'Correct the result'
  } })
  assert.equal(request.status, 201)
  roster.workers.push(writer)
  await f.mode('Executor Pool', 0)
  const { db, poolReservations: pool } = f.host
  const claim = pool.current(workspaceId, writer.workerId)
  assert.equal(claim.phase, 'rework')
  pool.acknowledge(workspaceId, writer.workerId, claim)
  const { state, recover } = recoveryOwner(f)
  roster.isolated = () => true
  roster.workers.length = 0
  let returned
  roster.rework = (id, revision) => returned?.id === id && returned.revision === revision
  roster.recover = ({ card, transition }) => {
    assert.equal(pool.correction(workspaceId, card, request.data.id)?.checks, 'Correct the result')
    assert.equal(pool.correction(workspaceId, { ...card, evidence: 'Changed' }, request.data.id), undefined)
    db.exec('SAVEPOINT later_vote')
    db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
      SELECT ?,workspace,card,reviewerId,reviewer,'approved',"commit",criteriaHash,evidenceHash,cardRevision,createdAt
      FROM card_reviews WHERE id=?`).run(fresh(), request.data.id)
    assert.equal(pool.correction(workspaceId, card, request.data.id), undefined)
    db.exec('ROLLBACK TO later_vote')
    db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)').run(card.id, f.member.id)
    assert.equal(pool.correction(workspaceId, card, request.data.id), undefined)
    db.exec('ROLLBACK TO later_vote; RELEASE later_vote')
    returned = transition()
    return true
  }
  const [held] = (await state()).stalled
  const proof = { ...held, safeToRetry: true, isolation: 'isolated' }
  const rework = roster.rework
  delete roster.rework
  assert.deepEqual((await state()).stalled, [])
  assert.equal((await recover(proof)).status, 409)
  assert.equal(returned, undefined)
  roster.rework = rework
  assert.equal((await recover(proof)).status, 200)
  assert.equal(returned.status, 'review')
  assert.equal(returned.review.state, 'changes_requested')
  db.exec('BEGIN')
  assert.equal(pool.retire(workspaceId, writer.workerId), true)
  db.prepare('DELETE FROM members WHERE id=?').run(writer.workerId)
  db.exec('COMMIT')
  roster.workers.push(f.ready({ ...f.signal, capabilities: ['rework'] }))
  assert.deepEqual(f.grant().reservations, [])
  const next = { ...f.cloud('Replacement'), capabilities: ['rework'] }
  roster.workers.push(next)
  const [replacement] = f.grant().reservations
  assert.equal(replacement.workerId, next.workerId)
  assert.equal(replacement.phase, 'rework')
})

test('pool reclaim survives a readiness schema upgrade and changing modes', async t => {
  const { f, signal, call, ready } = await localDelivery(t)
  signal.contactUntil = Date.now() + 1800000
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await call('start', receipt)).status, 200)
  f.host.db.exec('ALTER TABLE pool_readiness DROP COLUMN directStartRequired')
  t.mock.timers.tick(900000)
  f.reopen()
  const { state, recover } = recoveryOwner(f)
  const [held] = (await state()).stalled
  assert.equal((await recover({ ...held, isolation: 'stopped', safeToRetry: true })).status, 200)
  assert.equal((await f.mode('Ad Hoc', 1)).status, 200)
  signal.generation = 3
  assert.equal((await f.mode('Executor Pool', 2)).status, 200)
  assert.equal((await call('ready', { ...ready, generation: 3 })).status, 200)
  assert.equal(f.current(), null)
  assert.equal((await f.state()).dispatch.next.reason, 'DIRECT_START_REQUIRED')
})

test('pool reclaim cannot lose the worker to a leadership change before or after fencing', async t => {
  const { f, call, ready } = await localDelivery(t)
  const { cookie, workspaceId } = f
  const headers = { 'x-cohort-id': workspaceId }
  const { leadership } = (await f.send('GET', '/state', { cookie, headers })).data
  const promote = () => f.send('POST', '/coordinator', { cookie, headers, body: { term: leadership.term, memberId: f.member.id } })
  await call('ready', ready)
  const receipt = f.current()
  assert.equal((await promote()).status, 409)
  assert.equal((await call('start', receipt)).status, 200)
  assert.equal((await promote()).status, 409)
  t.mock.timers.tick(900000)
  f.reopen()
  assert.equal((await promote()).status, 409)
  const { state, recover } = recoveryOwner(f)
  const [held] = (await state()).stalled
  assert.equal((await recover({ ...held, isolation: 'isolated', safeToRetry: true })).status, 200)
  assert.equal((await promote()).status, 200)
})

test('pool recovery releases an expired offer on startup without a provider', async t => {
  const { f, call, ready } = await localDelivery(t)
  assert.equal((await call('ready', ready)).status, 200)
  const pending = f.current()
  t.mock.timers.tick(60000)
  const server = createApi({ dbPath: f.dbPath, origin: 'https://test.invalid', basePath: '/elves', clientHash })
  server.close()
  assert.equal(f.current(), null)
  assert.equal((await call('start', pending)).status, 409)
  assert.deepEqual(f.grant().reservations, [])
  assert.equal((await f.state()).dispatch.next.afterAttempt, pending.attempt)
})

test('pool recovery consumes the missed offer and refills a different worker in the same pass', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const card = await f.create('Available')
  const first = f.cloud()
  f.roster.workers.push(first)
  await f.mode('Executor Pool', 0)
  const { db, poolReservations: pool } = f.host
  const pending = pool.current(f.workspaceId, first.workerId)
  assert.equal(pending.cardId, card.id)
  f.roster.workers.push(f.ready(f.signal))
  t.mock.timers.tick(59999)
  assert.equal(pool.due(f.workspaceId, first.workerId), false)
  assert.deepEqual(f.grant().reservations, [])
  t.mock.timers.tick(1)
  assert.equal(pool.due(f.workspaceId, first.workerId), true)
  const [next] = f.grant().reservations
  assert.equal(next.workerId, f.member.id)
  assert.equal(next.cardId, pending.cardId)
  assert.ok(next.attempt > pending.attempt)
  assert.throws(() => pool.acknowledge(f.workspaceId, first.workerId, pending), /current attempt/i)
  const other = await f.create('Unrelated')
  assert.equal(pool.current(f.workspaceId, first.workerId), null)
  db.exec('BEGIN IMMEDIATE')
  pool.ready(f.workspaceId, first.workerId, fresh())
  db.exec('COMMIT')
  assert.deepEqual(f.grant().reservations, [])
  db.exec('BEGIN IMMEDIATE')
  pool.ready(f.workspaceId, first.workerId, first.incarnation)
  db.exec('COMMIT')
  const [freshOffer] = f.grant().reservations
  assert.equal(freshOffer.cardId, other.id)
  assert.equal(freshOffer.workerId, first.workerId)
  assert.equal(f.current().attempt, next.attempt)
})

for (const hostedFirst of [false, true]) {
  test('pool recovery isolates a ' + (hostedFirst ? 'throwing' : 'refused') + ' handback from other missed starts', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = await reservationFixture(t)
    await f.create('First')
    await f.create('Second')
    const other = await f.enroll(f.cookie, 'Available')
    const cloud = f.cloud()
    await f.mode('Executor Pool', 0)
    const local = f.ready(f.signal)
    f.roster.workers.push(hostedFirst ? cloud : local)
    f.grant()
    f.roster.workers.push(hostedFirst ? local : cloud)
    f.grant()
    const { db, poolReservations: pool } = f.host
    const pending = id => pool.current(f.workspaceId, id)
    const a = f.current()
    const b = pending(cloud.workerId)
    assert.equal(b.attempt < a.attempt, hostedFirst)
    f.roster.workers.push(f.ready({ ...local, workerId: other.id, incarnation: fresh() }))
    const tries = []
    f.roster.expired = ({ attempt }) => {
      tries.push(attempt.attempt)
      db.prepare('UPDATE pool_attempts SET writing=1 WHERE attempt=?').run(b.attempt)
      if (hostedFirst) throw new Error('Private provider detail')
      return false
    }
    t.mock.timers.tick(60000)
    f.grant()
    assert.deepEqual(tries, [b.attempt])
    assert.equal(f.current(), null)
    const replacement = pending(other.id)
    assert.equal(replacement.cardId, a.cardId)
    assert.deepEqual(pending(cloud.workerId), b)
    const held = db.prepare('SELECT assignee FROM cards WHERE id=?').get(b.cardId)
    assert.equal(held.assignee, cloud.workerId)
    assert.equal(db.prepare('SELECT writing FROM pool_attempts WHERE attempt=?').get(b.attempt).writing, 0)
    const failure = db.prepare("SELECT detail FROM idle_monitor_events WHERE kind='pool_reconcile_failed' AND card=?").get(b.cardId)
    assert.equal(failure.detail, 'Retry on next pass')
    assert.throws(() => pool.acknowledge(f.workspaceId, cloud.workerId, b), /current attempt/i)
    assert.throws(() => pool.acknowledge(f.workspaceId, f.member.id, a), /current attempt/i)
    f.roster.expired = ({ attempt }) => { tries.push(attempt.attempt); return true }
    f.grant()
    f.grant()
    assert.deepEqual(tries, [b.attempt, b.attempt])
    assert.equal(pending(cloud.workerId), null)
    assert.deepEqual(pending(other.id), replacement)
    assert.equal(db.prepare('SELECT assignee FROM cards WHERE id=?').get(b.cardId).assignee, '')
  })
}

test('pool reservations return group and named work when the last cloud worker leaves', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const queued = await f.create('Queued', { assignee: 'cloud' })
  const named = await f.create('Named', { assignee: worker.workerId })
  const reviewed = await f.create('Submitted', { assignee: worker.workerId, status: 'review', evidence: 'Checked' })
  await f.mode('Executor Pool', 0)
  const { db, poolReservations: pool } = f.host
  db.exec('BEGIN IMMEDIATE')
  assert.equal(pool.retire(f.workspaceId, worker.workerId), true)
  db.prepare('DELETE FROM members WHERE workspace=? AND id=?').run(f.workspaceId, worker.workerId)
  db.exec('COMMIT')
  for (const card of [queued, named, reviewed]) {
    const row = db.prepare('SELECT assignee,revision,evidence,status FROM cards WHERE id=?').get(card.id)
    assert.equal(row.assignee, '')
    assert.equal(row.revision, card.revision)
    assert.equal(row.evidence, card.evidence)
    assert.equal(row.status, card.status)
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM pool_returns').get().n, 0)
  assert.throws(() => db.prepare("UPDATE cards SET assignee='cloud' WHERE id=?").run(queued.id), /reservation/i)
})

test('pool review requires a verified patch after one of its authors leaves', async t => {
  const f = await reservationFixture(t)
  const writer = f.cloud()
  const reviewer = await f.enroll(f.cookie, 'Reviewer')
  const card = await f.create('Submitted', { assignee: writer.workerId, status: 'review', evidence: 'Checked', reviewRequired: true })
  const { db, poolReservations: pool } = f.host
  for (const actor of [writer.workerId, f.member.id]) {
    db.prepare('INSERT OR IGNORE INTO card_authors(card,actor) VALUES(?,?)').run(card.id, actor)
  }
  await f.mode('Executor Pool', 0)
  db.exec('BEGIN IMMEDIATE')
  assert.equal(pool.retire(f.workspaceId, writer.workerId), true)
  db.prepare('DELETE FROM members WHERE workspace=? AND id=?').run(f.workspaceId, writer.workerId)
  db.exec('COMMIT')
  const signal = { ...f.signal, capabilities: ['review'] }
  f.roster.workers.push(f.ready(signal), f.ready({ ...signal, workerId: reviewer.id, incarnation: fresh() }))
  f.roster.offer = { state: 'incompatible', reason: 'REVIEW_UNAVAILABLE', wakeAt: null }
  assert.equal(f.host.poolEligibility(f.workspaceId, card.id, reviewer.id).reason, 'REVIEW_UNAVAILABLE')
  assert.deepEqual(f.grant().reservations, [])
  f.roster.offer = { state: 'free', reason: '', wakeAt: null }
  assert.equal(f.host.poolEligibility(f.workspaceId, card.id, f.member.id).reason, 'AUTHOR')
  const { reservations } = f.grant()
  assert.deepEqual(reservations.map(r => r.workerId), [reviewer.id])
  assert.ok(pool.acknowledge(f.workspaceId, reviewer.id, reservations[0]).acknowledgedAt)
  f.roster.offer = { state: 'incompatible', reason: 'UNSUPPORTED_SOURCE', wakeAt: null }
  assert.equal((await poolVote(f, card, reservations[0], {}, reviewer)).status, 409)
  assert.equal(db.prepare('SELECT count(*) n FROM card_reviews WHERE card=?').get(card.id).n, 0)
})

test('pool reservations leave the last cloud worker in place during an independent group review', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const card = await f.create('Checked', { assignee: worker.workerId, status: 'review', evidence: 'Tests' })
  const { db, poolReservations: pool } = f.host
  db.prepare("UPDATE cards SET assignee='cloud' WHERE id=?").run(card.id)
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(f.ready({ ...f.signal, capabilities: ['review'] }))
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'review')
  db.exec('BEGIN IMMEDIATE')
  assert.equal(pool.retire(f.workspaceId, worker.workerId), false)
  db.exec('COMMIT')
  assert.deepEqual(f.current(), claim)
  assert.equal(db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, 'cloud')
})

test('pool reservations join the slot lease and result to their caller transaction', async t => {
  const f = await reservationFixture(t)
  const { host, workspaceId, roster } = f
  const { db, poolReservations: pool } = host
  const worker = f.cloud()
  const card = await f.create('Task', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  roster.hosted = (workspace, generation) => {
    assert.equal(workspace, workspaceId)
    return { generation, workers: [worker], claims: [], inputs: [] }
  }
  roster.reserved = ({ attempt, task, updated }) => {
    assert.equal(db.isTransaction, true)
    assert.equal(attempt.priorAssignee, 'cloud')
    assert.equal(task.cardId, card.id)
    assert.equal(updated.assignee, worker.workerId)
  }
  const [receipt] = f.grant().reservations
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const start = callback => pool.start(workspaceId, worker.workerId, receipt, callback)
  const finish = (callback, claim = receipt) => transaction(() => pool.finish(workspaceId, worker.workerId, claim, callback))
  assert.throws(() => start(assert.fail), /transaction/i)
  transaction(() => {
    assert.throws(() => start(() => { throw Error('lease lost') }), /lease lost/)
    assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(card.id).status, 'ready')
    assert.throws(() => start(() => Promise.resolve()), /claim the assignment/)
  })
  assert.equal(pool.current(workspaceId, worker.workerId).acknowledgedAt, null)
  assert.throws(() => finish(assert.fail), /current attempt/i)
  const accepted = transaction(() => start(({ attempt, card }) => {
    assert.equal(attempt.attempt, receipt.attempt)
    assert.equal(card.status, 'working')
  }))
  assert.deepEqual(transaction(() => start(assert.fail)), accepted)
  transaction(() => {
    assert.throws(() => pool.finish(workspaceId, worker.workerId, receipt, ({ transition }) => {
      transition({ status: 'ready', assignee: 'cloud' })
      return { outcome: 'unknown' }
    }), /assignment result/)
    assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(card.id).status, 'working')
    assert.equal(db.prepare('SELECT writing FROM pool_attempts WHERE attempt=?').get(receipt.attempt).writing, 0)
  })
  assert.throws(() => finish(assert.fail, { ...receipt, generation: 2 }), /current attempt/i)
  assert.throws(() => finish(({ transition }) => {
    transition({ status: 'review', evidence: 'Result' })
    throw Error('upload failed')
  }), /upload failed/)
  assert.deepEqual(pool.current(workspaceId, worker.workerId), accepted)
  assert.equal(transaction(() => pool.retire(workspaceId, worker.workerId)), false)
  const result = finish(({ transition }) => {
    transition({ status: 'review', evidence: 'Result' })
    return { outcome: 'submitted' }
  })
  assert.equal(result.outcome, 'submitted')
  assert.equal(pool.current(workspaceId, worker.workerId), null)
  assert.throws(() => finish(assert.fail), /current attempt/i)
  assert.equal(transaction(() => pool.retire(workspaceId, worker.workerId)), true)
  db.prepare('DELETE FROM members WHERE id=?').run(worker.workerId)
  const final = db.prepare('SELECT * FROM cards WHERE id=?').get(card.id)
  assert.equal(final.status, 'review')
  assert.equal(final.evidence, 'Result')
  assert.equal(final.assignee, '')
  roster.reserved = undefined
  roster.workers.push(f.ready({ ...f.signal, capabilities: ['review'] }))
  roster.hosted = undefined
  roster.offer = { state: 'incompatible', reason: 'REVIEW_UNAVAILABLE', wakeAt: null }
  assert.deepEqual(f.grant().reservations, [])
  roster.offer = { state: 'free', reason: '', wakeAt: null }
  assert.equal(f.grant().reservations[0]?.phase, 'review')
  assert.ok(db.prepare('SELECT 1 FROM card_authors WHERE card=? AND actor=?').get(card.id, worker.workerId))
})

for (const failure of ['unavailable', 'throwing']) {
  test('pool reservations accept a live hosted result when dispatch is ' + failure, async t => {
    const f = await reservationFixture(t)
    const { workspaceId, roster, host } = f
    const worker = f.cloud()
    const { workerId } = worker
    const { db, poolReservations: pool } = host
    const card = await f.create('Work', { assignee: 'cloud' })
    await f.mode('Executor Pool', 0)
    const snapshot = { generation: 1, workers: [worker], claims: [], inputs: [] }
    roster.hosted = () => snapshot
    const [receipt] = f.grant().reservations
    roster.available = false
    assert.throws(() => pool.acknowledge(workspaceId, workerId, receipt), /current attempt/)
    roster.available = true
    pool.acknowledge(workspaceId, workerId, receipt)
    const finish = callback => pool.finish(workspaceId, workerId, receipt, callback)
    db.exec('BEGIN IMMEDIATE')
    roster.workers.push(worker)
    assert.throws(() => finish(assert.fail), /current attempt/)
    roster.workers.length = 0
    if (failure === 'unavailable') roster.available = false
    else roster.onSnapshot = () => { throw Error('offline') }
    for (const invalid of [undefined, { generation: 2 }, { workers: [] }, { workers: [worker, worker] },
      { workers: [{ ...worker, incarnation: fresh() }] }, { workers: [{ ...worker, workspace: fresh() }] }]) {
      roster.hosted = () => invalid && { ...snapshot, ...invalid }
      assert.throws(() => finish(assert.fail), /current attempt/)
    }
    roster.hosted = () => snapshot
    assert.equal(pool.current(workspaceId, workerId).attempt, receipt.attempt)
    const result = finish(({ transition }) => {
      transition({ status: 'review', evidence: 'Verified' })
      return { outcome: 'submitted' }
    })
    assert.equal(result.outcome, 'submitted')
    assert.throws(() => finish(assert.fail), /current attempt/)
    db.exec('COMMIT')
    assert.equal(db.prepare('SELECT evidence FROM cards WHERE id=?').get(card.id).evidence, 'Verified')
    assert.equal(pool.current(workspaceId, workerId), null)
  })
}

test('pool reservations record each hosted upload once in the lease transaction', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const { workspaceId, roster, host } = f
  const worker = f.cloud()
  const { db, poolReservations: pool } = host
  await f.create('Work', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  roster.hosted = () => ({ generation: 1, workers: [worker], claims: [], inputs: [] })
  const [receipt] = f.grant().reservations
  const upload = (part, claim = receipt) => pool.upload(workspaceId, worker.workerId, claim, part)
  const current = () => pool.current(workspaceId, worker.workerId)
  assert.throws(() => upload('patch'), /transaction/)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => upload('patch'), /current attempt/)
  db.exec('COMMIT')
  const start = pool.acknowledge(workspaceId, worker.workerId, receipt)
  roster.available = false
  roster.hosted = () => { throw Error('offline') }
  t.mock.timers.tick(1000)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => upload('patch', { ...receipt, incarnation: fresh() }), /current attempt/)
  assert.throws(() => upload('patch', { ...receipt, attempt: receipt.attempt + 1 }), /current attempt/)
  assert.throws(() => upload('heartbeat'), /current attempt/)
  upload('patch')
  assert.equal(current().progressAt, Date.now())
  db.exec('ROLLBACK')
  assert.deepEqual(current(), start)
  db.exec('BEGIN IMMEDIATE')
  upload('patch')
  const first = Date.now()
  t.mock.timers.tick(2000)
  upload('patch')
  assert.equal(current().progressAt, first)
  upload('log')
  db.exec('COMMIT')
  assert.deepEqual(current(), { ...start, progressAt: Date.now() })
})

async function hostedReview(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const reviewer = { ...f.cloud(), capabilities: ['review'], contactUntil: Date.now() + 1800000 }
  const card = await f.create('Review this', { reviewRequired: true })
  f.host.db.prepare("UPDATE cards SET status='review',assignee='cloud',evidence='Ready' WHERE id=?").run(card.id)
  await f.mode('Executor Pool', 0)
  const workers = [reviewer]
  f.roster.hosted = () => ({ generation: 1, workers, claims: [], inputs: [] })
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'review')
  const receipt = f.host.poolReservations.acknowledge(f.workspaceId, reviewer.workerId, claim)
  const row = () => f.host.db.prepare('SELECT * FROM pool_attempts WHERE attempt=?').get(receipt.attempt)
  return { f, card, workers, reviewer, receipt, row }
}

test('hosted review progress extends the original deadline only for a new current result', async t => {
  const { f, card, reviewer, receipt, row } = await hostedReview(t)
  const { workspaceId } = f
  const start = receipt.acknowledgedAt
  assert.equal(row().verdictDueAt, start + 300000)
  assert.equal(row().verdictCap, start + 900000)
  t.mock.timers.tick(240000)
  const upload = () => f.host.poolReservations.upload(workspaceId, reviewer.workerId, receipt, 'log')
  const db = f.host.db
  db.exec('BEGIN IMMEDIATE')
  db.prepare('UPDATE cards SET description=? WHERE id=?').run('Changed', card.id)
  assert.throws(upload, /current attempt/)
  db.exec('ROLLBACK')
  db.exec('BEGIN IMMEDIATE')
  upload()
  db.exec('ROLLBACK')
  assert.equal(row().progressAt, null)
  assert.equal(row().verdictDueAt, start + 300000)
  db.exec('BEGIN IMMEDIATE')
  upload()
  db.exec('COMMIT')
  assert.equal(row().verdictDueAt, start + 540000)
  db.prepare('UPDATE pool_attempts SET verdictCap=NULL WHERE attempt=?').run(receipt.attempt)
  f.reopen()
  t.mock.timers.tick(240000)
  f.host.db.exec('BEGIN IMMEDIATE')
  upload()
  f.host.db.exec('COMMIT')
  assert.equal(row().progressAt, start + 240000)
  assert.equal(row().verdictDueAt, start + 540000)
  assert.equal(row().verdictCap, start + 900000)
  assert.equal(f.host.poolReservations.due(workspaceId, reviewer.workerId), false)
  t.mock.timers.tick(60000)
  assert.equal(f.host.poolReservations.due(workspaceId, reviewer.workerId), true)
})

test('hosted review backfill preserves an earlier cap across restart and progress', async t => {
  const { f, reviewer, receipt, row } = await hostedReview(t)
  const start = receipt.acknowledgedAt
  f.host.db.prepare('UPDATE pool_attempts SET verdictDueAt=NULL,verdictCap=? WHERE attempt=?')
    .run(start + 360000, receipt.attempt)
  f.reopen()
  assert.equal(row().verdictDueAt, start + 300000)
  assert.equal(row().verdictCap, start + 360000)
  t.mock.timers.tick(240000)
  const { db, poolReservations } = f.host
  db.exec('BEGIN IMMEDIATE')
  poolReservations.upload(f.workspaceId, reviewer.workerId, receipt, 'log')
  db.exec('COMMIT')
  assert.equal(row().verdictDueAt, start + 360000)
  f.reopen()
  t.mock.timers.tick(120000)
  assert.equal(f.host.poolReservations.due(f.workspaceId, reviewer.workerId), true)
})

for (const replace of [false, true]) test('hosted review requires proof before ' +
  (replace ? 'another reviewer starts' : 'notifying the owner and Manager'), async t => {
  const { f, card, workers, reviewer, receipt, row } = await hostedReview(t)
  const { workspaceId, cookie, send, roster } = f
  const headers = { 'x-cohort-id': workspaceId }
  const { code } = (await send('POST', '/managers/code', { cookie, headers, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { cookie, headers, body: { verification } })).status, 200)
  const other = { ...f.cloud('Replacement'), capabilities: ['review'] }
  if (replace) workers.push(other)
  t.mock.timers.tick(300000)
  f.reopen()
  assert.deepEqual(f.grant().reservations, [])
  const { db, poolReservations: pool } = f.host
  const worker = reviewer.workerId
  const expire = (claim = receipt) => pool.expireReview(workspaceId, worker, claim)
  assert.deepEqual(pool.current(workspaceId, worker), receipt)
  assert.equal(row().releasedAt, null)
  let checked = 0
  roster.isolated = () => { checked++; return false }
  db.exec('BEGIN IMMEDIATE')
  for (const patch of [{ incarnation: fresh() }, { taskKey: fresh() }, { attempt: receipt.attempt + 1 },
    { workerId: other.workerId }, { inputKey: fresh() }]) {
    assert.throws(() => expire({ ...receipt, ...patch }), /current attempt/)
  }
  assert.throws(() => pool.expireReview(fresh(), worker, receipt), /current attempt/)
  assert.equal(checked, 0)
  assert.throws(() => expire(), /current attempt/)
  assert.equal(checked, 1)
  roster.isolated = () => true
  assert.throws(() => pool.upload(workspaceId, worker, receipt, 'log'), /current attempt/)
  assert.throws(() => pool.finish(workspaceId, worker, receipt, () => assert.fail('late verdict')), /current attempt/)
  roster.reviewExpired = () => false
  assert.throws(() => expire(), /return the review/)
  assert.equal(row().writing, 0)
  assert.equal(row().releasedAt, null)
  roster.reviewExpired = ({ current }) => current
  assert.equal(expire(), true)
  assert.throws(() => expire(), /current attempt/)
  db.exec('COMMIT')
  assert.equal(row().outcome, 'expired')
  assert.equal(pool.current(workspaceId, worker), null)
  const [next] = f.grant().reservations
  if (replace) {
    assert.equal(next.workerId, other.workerId)
    assert.equal(next.taskKey, receipt.taskKey)
    assert.ok(pool.acknowledge(workspaceId, other.workerId, next).acknowledgedAt)
  } else assert.equal(next, undefined)
  f.reopen()
  assert.deepEqual(f.grant().reservations, [])
  const state = (await send('GET', '/state', { cookie, headers })).data
  assert.equal(state.cards.find(c => c.id === card.id).status, 'review')
  const { messages } = (await send('GET', '/messages', { token, headers })).data
  const notices = messages.filter(m => m.from === 'system' && m.body.includes(card.id))
  assert.equal(notices.length, replace ? 0 : 1)
  assert.deepEqual(state.notices ?? [], notices.map(m => m.body))
  if (!replace) assert.match(notices[0].body, /connect another independent reviewer/i)
})

test('pool reservations release only a proven isolated review without a verdict', async t => {
  const f = await reservationFixture(t)
  const { workspaceId, roster, host } = f
  const { db, poolReservations: pool } = host
  const reviewer = { ...f.cloud(), capabilities: ['review'] }
  const card = await f.create('Review this', { reviewRequired: true })
  db.prepare("UPDATE cards SET status='review',assignee='cloud',evidence='Ready' WHERE id=?").run(card.id)
  await f.mode('Executor Pool', 0)
  roster.hosted = () => ({ generation: 1, workers: [reviewer], claims: [], inputs: [] })
  const [receipt] = f.grant().reservations
  assert.equal(receipt.phase, 'review')
  const expire = (claim = receipt) => pool.expireReview(workspaceId, reviewer.workerId, claim)
  const current = () => pool.current(workspaceId, reviewer.workerId)
  assert.throws(() => expire(), /transaction/)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => expire(), /current attempt/)
  db.exec('COMMIT')
  const accepted = pool.acknowledge(workspaceId, reviewer.workerId, receipt)
  roster.hosted = () => { throw Error('offline') }
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => expire(), /current attempt/)
  roster.isolated = () => true
  assert.throws(() => expire({ ...receipt, incarnation: fresh() }), /current attempt/)
  const result = db.prepare('SELECT status,revision,evidence FROM cards WHERE id=?')
  const before = result.get(card.id)
  roster.reviewExpired = ({ current }) => {
    assert.equal(current, true)
    db.prepare("UPDATE cards SET evidence='Interrupted' WHERE id=?").run(card.id)
    return false
  }
  assert.throws(() => expire(), /return the review/)
  assert.deepEqual(current(), accepted)
  assert.deepEqual(result.get(card.id), before)
  roster.reviewExpired = () => true
  assert.equal(expire(), true)
  assert.throws(() => expire(), /current attempt/)
  db.exec('COMMIT')
  assert.equal(current(), null)
  assert.deepEqual(result.get(card.id), before)
  assert.equal(db.prepare('SELECT count(*) n FROM card_reviews WHERE card=?').get(card.id).n, 0)
  const row = db.prepare('SELECT * FROM pool_attempts WHERE attempt=?').get(receipt.attempt)
  assert.equal(row.writing, 0)
  assert.equal(row.outcome, 'failed')
  assert.ok(row.releasedAt)
})

test('pool reservations refuse stale host snapshots and undo rejected assignments', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const card = await f.create('Scoped', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  const scope = { generation: 2, workers: [worker], inputs: [], claims: [] }
  f.roster.hosted = () => scope
  assert.equal(f.grant(), null)
  scope.generation = 1
  const [task] = f.host.poolTasks(f.workspaceId)
  f.roster.requirements = { repository: 'example/source', branch: 'main' }
  scope.inputs = [{ inputKey: task.inputKey, repository: 'example/other', branch: 'main' }]
  assert.equal(f.grant(), null)
  scope.inputs = []
  worker.sources = [f.roster.requirements]
  f.roster.reserved = () => false
  assert.deepEqual(f.grant().reservations, [])
  assert.equal(f.host.db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, 'cloud')
  assert.equal(f.host.poolReservations.current(f.workspaceId, worker.workerId), null)
  f.roster.reserved = undefined
  const [attempt] = f.grant().reservations
  const pool = f.host.poolReservations
  const db = f.host.db
  db.exec('BEGIN IMMEDIATE')
  pool.start(f.workspaceId, worker.workerId, attempt)
  pool.finish(f.workspaceId, worker.workerId, attempt, ({ transition }) => {
    transition({ status: 'ready', assignee: 'cloud' })
    return { outcome: 'failed' }
  })
  db.exec('COMMIT')
  assert.equal(pool.current(f.workspaceId, worker.workerId), null)
  assert.equal(db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, 'cloud')
  assert.throws(() => db.prepare("UPDATE cards SET assignee='' WHERE id=?").run(card.id), /reservation/i)
})

test('pool reservations honor the later retry on each input across restart and acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const card = await f.create('Deferred work')
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(f.ready(f.signal))
  const { inputKey } = f.host.poolTasks(f.workspaceId).find(task => task.cardId === card.id)
  const now = Date.now()
  const hosted = { inputKey, retryAt: now + 90000 }
  f.roster.hosted = () => ({ generation: 1, workers: [], claims: [], inputs: [hosted] })
  f.roster.requirements = { retryAt: 0 }
  f.reopen()
  assert.equal(f.current(), null)
  const other = await f.create('Other work')
  const receipt = f.current() ?? f.grant().reservations[0]
  assert.equal(receipt.cardId, other.id)
  const pool = f.host.poolReservations
  const start = claim => pool.acknowledge(f.workspaceId, f.member.id, claim)
  assert.ok(start(receipt).acknowledgedAt)
  f.host.db.exec('BEGIN IMMEDIATE')
  pool.finish(f.workspaceId, f.member.id, receipt, ({ transition }) => {
    transition({ status: 'done', evidence: 'Completed' })
    return { outcome: 'submitted' }
  })
  f.host.db.exec('COMMIT')
  const gate = () => f.host.poolEligibility(f.workspaceId, card.id, f.member.id)
  f.roster.requirements.retryAt = now + 30000
  assert.deepEqual(gate(), { state: 'unavailable', reason: 'RETRY_PENDING', wakeAt: now + 90000 })
  t.mock.timers.tick(89999)
  assert.deepEqual(f.grant().reservations, [])
  t.mock.timers.tick(1)
  const [next] = f.grant().reservations
  assert.equal(next.cardId, card.id)
  hosted.retryAt = Date.now() + 1000
  assert.throws(() => start(next), /current attempt/)
  f.roster.requirements.retryAt = Date.now() + 2000
  t.mock.timers.tick(1000)
  assert.throws(() => start(next), /current attempt/)
  assert.equal(f.current().acknowledgedAt, null)
  t.mock.timers.tick(1000)
  assert.ok(start(next).acknowledgedAt)
})

test('pool reservations recheck a later hosted retry before a direct start', async t => {
  const { f, signal, call, ready } = await localDelivery(t)
  signal.directStartRequired = true
  assert.equal((await call('ready', ready)).status, 200)
  const { action, reason, ...offer } = (await f.state()).dispatch.next
  assert.equal(action, 'direct')
  const direct = { ...offer, generation: ready.generation }
  const input = { inputKey: offer.inputKey, retryAt: Date.now() + 2000 }
  f.roster.hosted = () => ({ generation: 1, workers: [], claims: [], inputs: [input] })
  f.roster.requirements = { retryAt: Date.now() + 1000 }
  t.mock.timers.tick(1000)
  assert.equal((await call('direct', direct)).status, 409)
  assert.equal(f.current(), null)
  assert.equal((await f.state()).dispatch.next.action, 'watch')
  t.mock.timers.tick(1000)
  assert.equal((await call('direct', direct)).status, 200)
  assert.ok(f.current().acknowledgedAt)
})

test('pool reservations preserve source requirements and isolate a refused pair', async t => {
  const f = await reservationFixture(t)
  const hosted = f.cloud()
  const remote = await f.create('Remote', { assignee: 'cloud' })
  const local = await f.create('Local', { assignee: f.member.id })
  await f.mode('Executor Pool', 0)
  const { db } = f.host
  const source = { repository: 'example/source', branch: 'main' }
  hosted.sources = [source]
  f.roster.workers.push(f.ready(f.signal))
  f.roster.requirements = { repository: '', branch: null }
  f.roster.hosted = (workspace, generation, now, tasks) => ({
    generation, workers: [hosted], claims: [], inputs: tasks.filter(t => t.cardId === remote.id)
      .map(t => ({ inputKey: t.inputKey, ...source, repoLimit: 1 }))
  })
  let offered
  f.roster.reserved = ({ attempt }) => {
    if (attempt.cardId !== remote.id) return
    offered = attempt.repository
    db.prepare("UPDATE cards SET title='Declined' WHERE id=?").run(remote.id)
    return false
  }
  const result = f.grant()
  assert.equal(offered, source.repository)
  assert.deepEqual(result.pairs.map(pair => pair.cardId), [local.id])
  assert.deepEqual(result.reservations.map(pair => pair.cardId), [local.id])
  assert.equal(result.skipped.find(item => item.cardId === remote.id).reason, 'UNAVAILABLE')
  assert.equal(db.prepare('SELECT title FROM cards WHERE id=?').get(remote.id).title, 'Remote')
  assert.equal(db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
  f.roster.reserved = undefined
  f.roster.requirements = { repository: null, branch: '' }
  const [next] = f.grant().reservations
  assert.equal(next.cardId, remote.id)
  assert.equal(db.prepare('SELECT repository FROM pool_attempts WHERE attempt=?').get(next.attempt).repository, source.repository)
})

test('pool reservations enforce required approval when the result writer updates the card directly', async t => {
  const f = await reservationFixture(t)
  const writer = f.cloud()
  const card = await f.create('Check', { assignee: 'cloud', reviewRequired: true })
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(writer, f.ready({ ...f.signal, capabilities: ['review'] }))
  const [claim] = f.grant().reservations
  const { db, poolReservations: pool } = f.host
  pool.acknowledge(f.workspaceId, writer.workerId, claim)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => pool.finish(f.workspaceId, writer.workerId, claim, () => {
    db.prepare("UPDATE cards SET status='done', evidence='Upload' WHERE id=?").run(card.id)
    return { outcome: 'submitted' }
  }), /approval required/i)
  db.exec('COMMIT')
  assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(card.id).status, 'working')
  assert.equal(pool.current(f.workspaceId, writer.workerId).attempt, claim.attempt)
})

test('pool reservations move a refusing slot behind its eligible peer and normalize a missing source', async t => {
  const f = await reservationFixture(t)
  const workers = [f.cloud(), f.cloud('Peer')].sort((a, b) => a.workerId < b.workerId ? -1 : 1)
  const card = await f.create('Available', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(...workers)
  f.roster.requirements = { repository: null, branch: null }
  f.roster.reserved = ({ attempt }) => attempt.workerId !== workers[0].workerId
  assert.deepEqual(f.grant().reservations, [])
  const [claim] = f.grant().reservations
  assert.equal(claim.workerId, workers[1].workerId)
  assert.equal(claim.cardId, card.id)
  assert.equal(f.host.db.prepare('SELECT repository FROM pool_attempts WHERE attempt=?').get(claim.attempt).repository, '')
})

test('pool reservations rotate a refused task behind another task for the same slot', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const first = await f.create('First', { assignee: 'cloud' })
  const second = await f.create('Second', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(worker)
  let refused
  f.roster.reserved = ({ attempt }) => {
    refused ??= attempt.cardId
    return attempt.cardId !== refused
  }
  assert.deepEqual(f.grant().reservations, [])
  const [claim] = f.grant().reservations
  assert.equal(claim?.cardId, refused === first.id ? second.id : first.id)
})

test('pool reservations allow a leased cloud result when the board fills after the start', async t => {
  const f = await reservationFixture(t)
  const worker = f.cloud()
  const card = await f.create('Report', { assignee: 'cloud' })
  await f.mode('Executor Pool', 0)
  f.roster.workers.push(worker)
  const [claim] = f.grant().reservations
  const { db, poolReservations: pool } = f.host
  pool.acknowledge(f.workspaceId, worker.workerId, claim)
  db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit")
    VALUES(?,?,'Full',zeroblob(32*1024*1024),'blocked','','[]',1,'','')`).run(fresh(), f.workspaceId)
  const evidence = 'a'.repeat(800)
  db.exec('BEGIN IMMEDIATE')
  pool.finish(f.workspaceId, worker.workerId, claim, ({ transition }) => {
    transition({ status: 'review', evidence, commit: '' })
    return { outcome: 'submitted' }
  })
  db.exec('COMMIT')
  assert.equal(pool.current(f.workspaceId, worker.workerId), null)
  assert.equal(db.prepare('SELECT evidence FROM cards WHERE id=?').get(card.id).evidence, evidence)
})

test('pool reservations atomically persist the assignment, receipt, history and pending wake', async t => {
  const f = await reservationFixture(t)
  const { roster, signal, member, workspaceId } = f
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const card = await f.create('Oldest')
  await f.create('Next')
  roster.workers.push(f.ready(signal))
  const [task] = f.host.poolTasks(workspaceId).filter(t => t.cardId === card.id)
  const { db } = f.host
  db.exec(`CREATE TEMP TRIGGER fail_wake BEFORE INSERT ON watch_events BEGIN SELECT RAISE(ABORT,'interrupted'); END`)
  assert.equal(f.grant(), null)
  assert.equal(f.current(), null)
  assert.equal(db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, '')
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_changes WHERE card=?').get(card.id).n, 1)
  db.exec('DROP TRIGGER fail_wake')
  const receipt = f.grant().reservations[0]
  const selected = db.prepare('SELECT assignee,revision,status FROM cards WHERE id=?').get(card.id)
  assert.equal(selected.assignee, member.id)
  assert.equal(selected.revision, card.revision + 1)
  assert.equal(selected.status, 'ready')
  assert.equal(receipt.taskKey, task.taskKey)
  assert.equal(receipt.incarnation, signal.incarnation)
  assert.equal(receipt.acknowledgedAt, null)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_changes WHERE card=?').get(card.id).n, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM watch_events WHERE card=? AND recipient=?').get(card.id,member.id).n, 1)
  assert.deepEqual(f.current(), receipt)
  assert.deepEqual(f.grant().reservations, [])
  db.prepare('DELETE FROM watch_events WHERE recipient=?').run(member.id)
  f.reopen()
  assert.deepEqual(f.current(), receipt)
  assert.deepEqual((await f.state()).dispatch.attempt, receipt)
  assert.equal(f.host.poolReservations.current(fresh(), member.id), null)
  assert.equal(f.host.poolReservations.current(workspaceId, fresh()), null)
  assert.equal(f.host.db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
})

test('pool reservations fence starts, duplicate acknowledgement and superseded identities', async t => {
  const f = await reservationFixture(t)
  const { host, signal, roster, member, workspaceId, cookie, send } = f
  const card = await f.create('Work')
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const change = (auth, patch) => send('PATCH', '/cards/' + card.id, { ...auth, body: { revision: card.revision, ...patch } })
  assert.equal((await change(member, { status: 'working' })).status, 409)
  assert.equal((await change({ cookie }, { status: 'working', assignee: member.id })).status, 409)
  assert.throws(() => host.db.prepare("UPDATE cards SET assignee=?,status='working' WHERE id=?").run(member.id, card.id),
    /reservation/i)
  roster.workers.push(f.ready(signal))
  const [receipt] = f.grant().reservations
  const ack = (patch = {}, id = member.id) => host.poolReservations.acknowledge(workspaceId, id, { ...receipt, ...patch })
  assert.throws(() => ack({ attempt: receipt.attempt + 1 }), /current attempt/i)
  assert.throws(() => ack({}, f.lead.id), /current attempt/i)
  assert.throws(() => ack({ generation: 2 }), /current attempt/i)
  assert.throws(() => ack({ incarnation: fresh() }), /current attempt/i)
  for (const key of ['cardId','inputKey','phase','taskKey','workerId']) {
    assert.throws(() => ack({ [key]: fresh() }), /current attempt/i)
  }
  signal.incarnation = fresh()
  assert.throws(() => ack(), /current attempt/i)
  signal.incarnation = receipt.incarnation
  assert.throws(() => host.db.prepare("UPDATE cards SET status='working' WHERE id=?").run(card.id), /reservation/i)
  assert.equal((await change({ cookie }, { revision: 2, description: 'Changed criteria' })).status, 409)
  const accepted = ack()
  assert.ok(accepted.acknowledgedAt > 0)
  assert.deepEqual(ack(), accepted)
  host.db.prepare('INSERT INTO card_activity(card,text,at) VALUES(?,?,?)').run(card.id, 'Building', Date.now())
  assert.deepEqual(ack(), accepted)
  assert.throws(() => ack({ inputKey: fresh() }), /current attempt/i)
  const state = await f.state()
  assert.equal(state.cards.find(c => c.id === card.id).status, 'working')
  assert.deepEqual(state.dispatch.attempt, accepted)
  assert.equal((await change(member, { revision: 3, status: 'review', evidence: 'Late' })).status, 409)
  assert.equal((await f.mode('Ad Hoc', 1)).status, 409)
  assert.equal(host.db.prepare("SELECT count(*) AS n FROM card_changes WHERE card=? AND status='working'").get(card.id).n, 1)
  host.db.prepare("UPDATE cards SET description='Updated acceptance',revision=revision+1 WHERE id=?").run(card.id)
  assert.throws(() => ack(), /current attempt/i)
  assert.equal((await f.state()).dispatch.next.action, 'watch')
})

test('pool reservations honor older capacity limits and bind hosted acknowledgements to the offered scope', async t => {
  const f = await reservationFixture(t)
  const { host, workspaceId, roster } = f
  const cloud = f.cloud()
  const first = await f.create('First', { assignee: 'cloud' })
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  await f.create('Next')
  const project = { repository: 'example/source', branch: 'main' }
  roster.requirements = { ...project, repoLimit: 1, declaredPaths: ['src'] }
  roster.workers.push({ ...cloud, sources: [project] })
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'execute')
  const ack = () => host.poolReservations.acknowledge(workspaceId, cloud.workerId, claim)
  roster.requirements.declaredPaths = ['out']
  assert.throws(ack, /current attempt/i)
  roster.requirements.declaredPaths = ['src']
  const accepted = ack()
  assert.ok(accepted.acknowledgedAt)
  assert.equal(host.db.prepare("SELECT status FROM cards WHERE id=?").get(claim.cardId).status, 'working')
  assert.ok(host.db.prepare('SELECT 1 FROM card_authors WHERE card=? AND actor=?').get(claim.cardId, cloud.workerId))
  roster.requirements.repoLimit = 2
  roster.workers.push(f.ready({ ...f.signal, sources: [project] }))
  assert.deepEqual(f.grant().reservations, [])
  assert.equal(host.db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
  assert.equal(claim.cardId, first.id)
})

test('pool reservations prefer another eligible reviewer on reconnect for the same target only', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t)
  t.mock.timers.tick(60000)
  f.reopen()
  f.grant()
  const worker = f.roster.workers[0]
  worker.incarnation = fresh()
  f.ready(worker)
  const other = { ...f.cloud('Replacement'), capabilities: ['review'] }
  f.roster.workers.push(other)
  const eligibility = () => f.host.poolEligibility(f.workspaceId, card.id, worker.workerId, { direct: true })
  assert.equal(eligibility().reason, 'REVIEW_SCOPE')
  assert.throws(() => f.host.poolReservations.acknowledge(f.workspaceId, worker.workerId, claim), /current attempt/)
  f.host.db.prepare("UPDATE cards SET revision=revision+1,description='Check updated criteria' WHERE id=?").run(card.id)
  assert.equal(eligibility().state, 'free')
  other.paused = true
  const [replacement] = f.grant().reservations
  assert.notEqual(replacement.taskKey, claim.taskKey)
  assert.equal(replacement.workerId, worker.workerId)
})

test('pool reservations require fresh readiness to retry a missed start with no eligible alternative', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, cloud, claim } = await pendingPoolReview(t)
  f.roster.workers.push({ ...cloud, capabilities: ['review'] },
    { ...f.cloud('Unavailable'), capabilities: ['review'], quota: 0 })
  t.mock.timers.tick(60000)
  f.reopen()
  assert.deepEqual(f.grant().reservations, [])
  assert.deepEqual(f.grant().reservations, [])
  f.ready(f.roster.workers[0])
  const [retry] = f.grant().reservations
  assert.equal(retry?.workerId, f.member.id)
  assert.equal(retry.taskKey, claim.taskKey)
  assert.notEqual(retry.attempt, claim.attempt)
  const start = receipt => f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, receipt)
  assert.throws(() => start(claim), /current attempt/)
  assert.ok(start(retry).acknowledgedAt)
})

test('pool reservations notify the owner and Manager once when the only reviewer misses the start', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t)
  const { cookie, workspaceId, send } = f
  const headers = { 'x-cohort-id': workspaceId }
  const { code } = (await send('POST', '/managers/code', { cookie, headers, body: {} })).data
  const token = fresh()
  const { id, verification } = (await send('POST', '/managers/requests', { token, body: { code, name: 'Oak', ...connection } })).data
  assert.equal((await send('POST', '/managers/requests/' + id, { cookie, headers, body: { verification } })).status, 200)
  const alerts = async () => (await send('GET', '/state', { cookie, headers })).data.notices ?? []
  t.mock.timers.tick(59999)
  f.grant()
  assert.deepEqual(await alerts(), [])
  t.mock.timers.tick(1)
  f.grant()
  f.reopen()
  assert.deepEqual(f.grant().reservations, [])
  const owner = await alerts()
  assert.equal(owner.length, 1)
  assert.ok(owner[0].includes(card.id))
  assert.match(owner[0], /connect another independent reviewer/i)
  f.ready(f.roster.workers[0])
  const [retry] = f.grant().reservations
  assert.equal(retry.taskKey, claim.taskKey)
  t.mock.timers.tick(60000)
  f.grant()
  f.reopen()
  assert.deepEqual(await alerts(), owner)
  const { messages } = (await send('GET', '/messages', { token, headers })).data
  const notices = messages.filter(m => m.from === 'system' && m.body.includes(card.id))
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /connect another independent reviewer/i)
  const { workshops } = (await send('GET', '/manager', { token })).data
  assert.equal(workshops.find(w => w.id === workspaceId).lastMessage, notices[0].id)
  const other = await f.enroll(cookie, 'Replacement')
  f.roster.workers.push(f.ready({ ...f.signal, workerId: other.id, incarnation: fresh(), capabilities: ['review'] }))
  const [next] = f.grant().reservations
  assert.equal(next.workerId, other.id)
  assert.equal(next.taskKey, claim.taskKey)
  assert.ok(f.host.poolReservations.acknowledge(workspaceId, other.id, next).acknowledgedAt)
  assert.deepEqual(await alerts(), [])
})

test('pool reservations skip the capacity alert when another reviewer immediately takes the target', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, card, claim } = await pendingPoolReview(t)
  const other = { ...f.cloud('Replacement'), capabilities: ['review'] }
  f.roster.hosted = () => ({ generation: 1, workers: [other], claims: [], inputs: [] })
  t.mock.timers.tick(60000)
  const [next] = f.grant().reservations
  assert.equal(next.workerId, other.workerId)
  assert.equal(next.taskKey, claim.taskKey)
  assert.ok(f.host.poolReservations.acknowledge(f.workspaceId, other.workerId, next).acknowledgedAt)
  assert.equal(f.host.db.prepare("SELECT count(*) n FROM messages WHERE sender='system' AND instr(body,?)").get(card.id).n, 0)
})

test('pool reservations replace a hosted reviewer who missed the start without excluding unrelated work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const reviewer = { ...f.cloud(), capabilities: ['review', 'execute'] }
  const card = await f.create('Review this', { reviewRequired: true })
  f.host.db.prepare("UPDATE cards SET status='review',assignee='cloud',evidence='Ready' WHERE id=?").run(card.id)
  await f.mode('Executor Pool', 0)
  const workers = [reviewer]
  f.roster.hosted = () => ({ generation: 1, workers, claims: [], inputs: [] })
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'review')
  t.mock.timers.tick(60000)
  f.grant()
  assert.deepEqual(f.grant().reservations, [])
  f.ready(reviewer)
  const next = { ...f.cloud('Replacement'), capabilities: ['review'] }
  workers.push(next)
  assert.equal(f.host.poolEligibility(f.workspaceId, card.id, reviewer.workerId).reason, 'REVIEW_SCOPE')
  const [replacement] = f.grant().reservations
  assert.equal(replacement.taskKey, claim.taskKey)
  assert.equal(replacement.workerId, next.workerId)
  assert.ok(f.host.poolReservations.acknowledge(f.workspaceId, next.workerId, replacement).acknowledgedAt)
  const other = await f.create('Unrelated work')
  f.grant()
  assert.equal(f.host.poolReservations.current(f.workspaceId, reviewer.workerId).cardId, other.id)
})

test('pool reservations preserve the original review scope, wake the reviewer and reject a withdrawn offer', async t => {
  const { f, cloud, card, claim } = await pendingPoolReview(t)
  const { host, workspaceId, roster, member } = f
  const target = host.db.prepare('SELECT assignee,revision FROM cards WHERE id=?').get(card.id)
  assert.equal(target.revision, card.revision)
  assert.equal(target.assignee, cloud.workerId)
  const wake = await f.send('GET', '/messages?watch=1&afterEvent=0', member)
  assert.ok(wake.data.events.some(e => e.cardId === card.id && e.kind === 'assigned'))
  roster.offer = { state: 'incompatible', reason: 'MODEL', wakeAt: null }
  assert.throws(() => host.poolReservations.acknowledge(workspaceId, member.id, claim), /current attempt/i)
  assert.equal(f.current().acknowledgedAt, null)
  roster.offer = { state: 'free', reason: '', wakeAt: null }
  const accepted = host.poolReservations.acknowledge(workspaceId, member.id, claim)
  assert.deepEqual(host.poolReservations.acknowledge(workspaceId, member.id, claim), accepted)
  host.db.exec('BEGIN IMMEDIATE')
  host.poolReservations.finish(workspaceId, member.id, claim, ({ transition }) => {
    transition({ status: 'blocked' })
    return { outcome: 'blocked' }
  })
  host.db.exec('COMMIT')
  assert.throws(() => host.poolReservations.acknowledge(workspaceId, member.id, claim), /current attempt/)
})

test('pool reservations reject a changed dependency, a stale pair and a late acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await reservationFixture(t)
  const parent = await f.create('Result')
  const complete = await f.send('PATCH', '/cards/' + parent.id, { ...f.lead,
    body: { revision: parent.revision, status: 'done', evidence: 'Complete' } })
  assert.equal(complete.status, 200)
  const child = await f.create('Consumer', { dependsOn: [parent.id] })
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  let calls = 0
  f.roster.workers.push(f.ready(f.signal))
  const old = f.host.poolTasks(f.workspaceId)[0]
  f.roster.onSnapshot = db => {
    if (++calls === 2) db.prepare("UPDATE cards SET title='New result' WHERE id=?").run(parent.id)
  }
  const [claim] = f.grant().reservations
  assert.notEqual(claim.inputKey, old.inputKey)
  assert.equal(claim.incarnation, f.signal.incarnation)
  assert.equal(claim.cardId, child.id)
  assert.equal(calls, 4)
  const reopen = await f.send('PATCH', '/cards/' + parent.id, { ...f.lead,
    body: { revision: complete.data.revision, status: 'ready' } })
  assert.equal(reopen.status, 409)
  t.mock.timers.tick(60000)
  assert.throws(() => f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim), /current attempt/i)
  assert.equal(f.current().acknowledgedAt, null)
})

test('pool reservations serialize competing writers and retain the winner across a lost response', async t => {
  const f = await reservationFixture(t)
  const { dbPath, workspaceId, signal } = f
  const card = await f.create('Only task')
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  // The other writer can lose its response as soon as its transaction commits.
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const { dbPath, apiUrl, workspaceId, signal, clientHash } = workerData
    import(apiUrl).then(({ createApi }) => {
      let host, ready = false
      const api = createApi({ dbPath, origin: 'https://test.invalid', basePath: '/elves', clientHash,
        cloudFactory(ctx) { host = ctx },
        executorPool: { available: () => true, reservations: true, snapshot(id, generation, now, tasks) {
          return { generation, workers: ready ? [signal] : [], claims: [], inputs: tasks.map(({inputKey}) => ({ inputKey })) }
        } }
      })
      parentPort.once('message', () => {
        ready = true
        host.reconcilePool(workspaceId)
        api.close()
      })
      parentPort.postMessage('ready')
    })`, { eval: true, workerData: { dbPath, workspaceId, signal, clientHash, apiUrl: new URL('../api.mjs', import.meta.url).href } })
  t.after(() => worker.terminate())
  const exited = once(worker, 'exit')
  await once(worker, 'message')
  f.roster.workers.push(f.ready(signal))
  worker.postMessage('race')
  f.grant()
  assert.deepEqual(await exited, [0])
  const receipt = f.current()
  assert.equal(receipt.cardId, card.id)
  assert.equal(f.host.db.prepare('SELECT count(*) AS n FROM pool_attempts').get().n, 1)
  assert.equal(f.host.db.prepare('SELECT count(*) AS n FROM watch_events WHERE card=? AND recipient=?').get(card.id, f.member.id).n, 1)
  f.reopen()
  assert.deepEqual(f.current(), receipt)
  assert.deepEqual(f.grant().reservations, [])
})

test('pool reservations leave legacy recovery and self assignment outside the active generation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const f = await reservationFixture(t)
  const card = await f.create('Waiting')
  const owner = await f.create('Carry over')
  const { db } = f.host
  db.prepare("UPDATE cards SET status='working',assignee='' WHERE id=?").run(owner.id)
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  f.roster.workers.push(f.ready({ ...f.signal, paused: true }))
  const read = await f.state()
  assert.equal(read.cards.find(c => c.id === owner.id).status, 'working')
  t.mock.timers.tick(60000)
  assert.equal(f.current(), null)
  assert.equal(db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, '')
  assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(owner.id).status, 'working')
  assert.equal((await f.mode('Ad Hoc', 1)).status, 200)
  await f.state()
  assert.equal(db.prepare('SELECT status FROM cards WHERE id=?').get(owner.id).status, 'ready')
})

test('pool reservations respect the incumbent host limit and independent reviewer across passes', async t => {
  const f = await reservationFixture(t)
  const second = await f.enroll(f.cookie, 'Second')
  const writing = await f.create('Writing', { reviewRequired: true })
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const writer = { ...f.signal, hostLimit: 1 }
  const reviewer = { ...writer, workerId: second.id, incarnation: fresh(), hostLimit: 2, capabilities: ['execute','review'] }
  f.roster.workers.push(f.ready(writer), f.ready(reviewer))
  const [first] = f.grant().reservations
  assert.equal(first.cardId, writing.id)
  assert.equal(first.workerId, f.member.id)
  await f.create('Independent')
  assert.equal(f.host.poolReservations.current(f.workspaceId, second.id), null)
  assert.deepEqual(f.grant().reservations, [])
})

test('pool reservations retain delivery decisions and reject changes to publication authority', async t => {
  const f = await reservationFixture(t)
  const original = await f.create('Publish', { assignee: f.lead.id, reviewRequired: true })
  const path = '/cards/' + original.id
  const submit = await f.send('PATCH', path, { ...f.lead, body: {
    revision: original.revision, status: 'review', commit: 'a123456', evidence: 'Checked'
  } })
  assert.equal(submit.status, 200)
  const verdict = await f.send('POST', path + '/reviews', { ...f.member, body: {
    revision: submit.data.revision, verdict: 'approved', checks: 'Checked'
  } })
  assert.equal(verdict.status, 201)
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const source = { repository: 'example/source', branch: 'main' }
  f.roster.requirements = { ...source, operation: 'push' }
  const publisher = { ...f.signal, capabilities: ['delivery'], sources: [source], authority: [] }
  f.roster.workers.push(f.ready(publisher))
  assert.deepEqual(f.grant().reservations, [])
  publisher.authority = [{ ...source, operation: 'push' }, { ...source, operation: 'tag' }]
  const [claim] = f.grant().reservations
  assert.equal(claim.phase, 'delivery')
  const ack = () => f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, claim)
  f.roster.requirements.operation = 'tag'
  assert.throws(ack, /current attempt/i)
  f.roster.requirements.operation = 'push'
  assert.ok(ack().acknowledgedAt)
  assert.equal(f.host.db.prepare('SELECT status FROM cards WHERE id=?').get(original.id).status, 'review')
})

test('pool reservations do not commit a stale approval if the final independent reviewer is lost', async t => {
  const f = await reservationFixture(t)
  const other = await f.enroll(f.cookie, 'Reviewer')
  const card = await f.create('Restricted', { reviewRequired: true })
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  const reviewer = { ...f.signal, workerId: other.id, incarnation: fresh(), capabilities: ['review'] }
  f.roster.workers.push(f.ready(f.signal), f.ready(reviewer))
  let calls = 0
  f.roster.onSnapshot = () => {
    if (++calls === 2) f.roster.claims.push({ ...f.host.poolTasks(f.workspaceId)[0], taskKey: 'previous',
      workspace: f.workspaceId, workerId: other.id, cardId: card.id, phase: 'execute' })
  }
  const result = f.grant()
  assert.deepEqual(result.reservations, [])
  assert.equal(f.current(), null)
  assert.equal(f.host.db.prepare('SELECT assignee FROM cards WHERE id=?').get(card.id).assignee, '')
  f.roster.claims = []
  assert.equal(f.grant().reservations.length, 1)
  assert.equal(f.host.poolReservations.current(f.workspaceId, other.id), null)
})

test('pool reservations retry a busy writer and fence replay after reassignment to the same worker', async t => {
  const f = await reservationFixture(t)
  const { db } = f.host
  const card = await f.create('Assigned', { assignee: f.member.id })
  assert.equal((await f.mode('Executor Pool', 0)).status, 200)
  f.roster.workers.push(f.ready(f.signal))
  const writer = new DatabaseSync(f.dbPath)
  try {
    writer.exec('BEGIN IMMEDIATE')
    db.exec('PRAGMA busy_timeout=1')
    assert.throws(() => f.grant(), { errcode: 5 })
    assert.equal(f.current(), null)
    writer.prepare("UPDATE cards SET description='New acceptance',revision=revision+1 WHERE id=?").run(card.id)
    writer.exec('COMMIT')
  } finally {
    writer.close()
  }
  const [first] = f.grant().reservations
  assert.equal(first.taskKey, f.host.poolTasks(f.workspaceId)[0].taskKey)
  assert.equal(db.prepare("SELECT count(*) AS n FROM card_changes WHERE card=? AND actor='Executor Pool'").get(card.id).n, 1)
  assert.throws(() => db.prepare("UPDATE cards SET status='review',evidence='Late' WHERE id=?").run(card.id), /reservation/i)
  db.prepare('UPDATE pool_attempts SET releasedAt=? WHERE attempt=?').run(Date.now(), first.attempt)
  f.signal.incarnation = fresh()
  assert.deepEqual(f.grant().reservations, [])
  f.ready(f.signal)
  const [next] = f.grant().reservations
  assert.ok(next.attempt > first.attempt)
  const ack = receipt => f.host.poolReservations.acknowledge(f.workspaceId, f.member.id, receipt)
  assert.throws(() => ack(first), /current attempt/i)
  assert.deepEqual(f.current(), next)
  assert.ok(ack(next).acknowledgedAt)
})

test('pool reconciliation preserves ready order, rotates free sessions and replays one snapshot on restart', async t => {
  let host, snapshot
  const calls = []
  const { workspace, send, enroll, reopen } = await setup(t, {
    cloudFactory(ctx) { host = ctx },
    executorPool: { available: () => true, snapshot(id, generation, now, tasks) {
      calls.push({ id, generation, now, tasks })
      if (!snapshot) return
      return { ...snapshot, inputs: tasks.map(({ inputKey }) => ({ inputKey })) }
    } },
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const ids = [(await enroll(cookie, 'Alpha')).id, (await enroll(cookie, 'Beta')).id].sort()
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const reconcile = () => host.reconcilePool(workspaceId)
  const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
  const mode = (mode, generation) => send('PATCH', '/workspace', {
    cookie, headers, body: { workspaceId, mode, generation, requestId: fresh() }
  })
  assert.equal(reconcile(), null)
  assert.equal(calls.length, 0)
  const [later, first] = ids.map(workerId => ({ workspace: workspaceId, workerId, incarnation: fresh(),
    version: 1, generation: 1, ready: true, contactUntil: Date.now() + 60000, capabilities: ['execute'] }))
  snapshot = { generation: 1, workers: [first], claims: [] }
  assert.equal((await mode('Executor Pool', 0)).status, 200)
  assert.equal(calls.length, 1)
  snapshot.workers.unshift(later)
  const create = async title => {
    const r = await send('POST', '/cards', { ...lead, body: { title } })
    assert.equal(r.status, 201)
    return r.data.id
  }
  const a = await create('First')
  const b = await create('Second')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(c => c.tasks.length), [0, 1, 2])
  const order = result => result.pairs.map(p => [p.cardId, p.phase, p.workerId])
  const initial = reconcile()
  assert.equal(calls.length, 4)
  assert.deepEqual(order(initial), [[a, 'execute', first.workerId], [b, 'execute', later.workerId]])
  const message = await send('POST', '/messages', { ...lead, body: { to: first.workerId, body: 'Checking dates' } })
  assert.equal(message.status, 201)
  assert.equal(calls.length, 4)
  assert.equal((await send('PATCH', '/cards/' + a, { ...lead,
    body: { revision: 1, description: 'Clarified criteria' } })).status, 200)
  const edited = reconcile()
  assert.notEqual(edited.pairs[0].inputKey, initial.pairs[0].inputKey)
  assert.deepEqual(order(edited), order(initial))
  snapshot.workers.reverse()
  reopen()
  assert.equal(calls.length, 7)
  assert.deepEqual(reconcile(), edited)
  assert.ok(calls.every(c => c.id === workspaceId && c.generation === 1 && Number.isSafeInteger(c.now)))
  snapshot.claims = [{ ...edited.pairs[0], workspace: workspaceId }]
  const occupied = reconcile()
  assert.deepEqual(order(occupied), [[b, 'execute', later.workerId]])
  assert.equal(occupied.skipped[0].reason, 'TASK_CLAIMED')
  snapshot.claims = []
  const rotated = reconcile()
  assert.deepEqual(order(rotated), [[a, 'execute', later.workerId], [b, 'execute', first.workerId]])
  snapshot.generation = 0
  assert.equal(reconcile(), null)
  snapshot.generation = 1
  assert.deepEqual(reconcile(), rotated)
  later.paused = true
  assert.deepEqual(order(reconcile()), [[a, 'execute', first.workerId]])
  later.paused = false
  assert.deepEqual(reconcile(), edited)
  first.incarnation = fresh()
  assert.deepEqual(order(reconcile()), order(rotated))
  const card = (await send('GET', '/cards/' + a, lead)).data
  assert.equal(card.status, 'ready')
  assert.ok(!card.assignee)
  host.db.prepare("UPDATE cards SET status='working',assignee='' WHERE id=?").run(a)
  assert.deepEqual(order(reconcile()), [[b, 'execute', later.workerId]])
  const before = calls.length
  assert.equal((await send('GET', '/state', lead)).status, 200)
  assert.equal(calls.length, before + 1)
  assert.deepEqual(order(reconcile()), [[b, 'execute', later.workerId], [a, 'execute', first.workerId]])
  assert.equal((await mode('Ad Hoc', 1)).status, 200)
  assert.equal(reconcile(), null)
  assert.equal(host.db.prepare('SELECT count(*) AS n FROM pool_order WHERE workspace=?').get(workspaceId).n, 0)
})

test('pool reconciliation isolates provider faults across writes, startup and monitor retries', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  let host, failing
  const calls = []
  const { workspace, send, enroll, reopen } = await setup(t, {
    cloudFactory(ctx) { host = ctx },
    executorPool: { available: () => true, snapshot(id, generation) {
      calls.push(id)
      if (id === failing) throw new Error('private provider detail')
      return { generation, inputs: [], workers: [], claims: [] }
    } },
  })
  async function team() {
    const cookie = await workspace()
    const lead = await enroll(cookie, 'Lead', 'coordinator')
    const { workspaceId } = (await send('GET', '/state', { cookie })).data
    const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
    const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
    assert.equal((await send('PATCH', '/workspace', { cookie, headers, body })).status, 200)
    return { id: workspaceId, lead }
  }
  const a = await team(), b = await team()
  failing = a.id
  const count = id => host.db.prepare('SELECT count(*) AS n FROM pool_order WHERE workspace=?').get(id).n
  const ticks = () => host.db.prepare('SELECT count(*) AS n FROM idle_monitor_ticks').get().n
  for (const { lead } of [a, b]) {
    const write = await send('POST', '/cards', { ...lead, body: { title: 'New work' } })
    assert.equal(write.status, 201)
  }
  assert.equal(count(a.id), 0)
  assert.equal(count(b.id), 1)
  calls.length = 0
  reopen()
  const both = [a.id, b.id].sort()
  assert.deepEqual(calls.sort(), both)
  const start = ticks()
  calls.length = 0
  t.mock.timers.tick(60000)
  assert.deepEqual(calls.sort(), both)
  assert.equal(ticks(), start + 1)
  assert.equal(count(a.id), 0)
  assert.equal(count(b.id), 1)
  const events = () => host.db.prepare("SELECT workspace,detail FROM idle_monitor_events WHERE kind='pool_reconcile_failed'").all()
  assert.equal(events().length, 3)
  assert.ok(events().every(e => e.workspace === a.id && e.detail === 'Retry on next pass'))
  failing = null
  t.mock.timers.tick(60000)
  assert.equal(ticks(), start + 2)
  assert.equal(count(a.id), 1)
  assert.equal(events().length, 3)
  failing = b.id
  assert.equal(host.reconcilePool(b.id), null)
  assert.equal(host.db.isTransaction, false)
  assert.equal(events().at(-1).workspace, b.id)
  assert.equal(count(b.id), 1)
})

test('pool reconciliation recovers a missed cloud availability event on the existing monitor', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  let host, snapshot
  const seen = []
  const { workspace, send, enroll } = await setup(t, {
    cloudFactory(ctx) {
      host = ctx
      return { state() {}, close() {}, selectProject() {}, poolEligibility({ now, workerId, card }) {
        seen.push([now, workerId, card.id])
        return { state: 'free', reason: '', wakeAt: null }
      } }
    },
    executorPool: { available: () => true, snapshot: () => snapshot },
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Task' } })).data
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await send('PATCH', '/workspace', { cookie, headers, body })).status, 200)
  const writer = fresh()
  host.db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,'Writer','cloud',?,?)")
    .run(writer, workspaceId, Date.now(), fresh())
  const [{ inputKey }] = host.poolTasks(workspaceId)
  snapshot = { generation: 1, claims: [], inputs: [{ inputKey }], workers: [
    { workspace: workspaceId, version: 1, generation: 1, ready: true, contactUntil: Date.now() + 120000,
      workerId: writer, incarnation: fresh(), capabilities: ['execute'] },
  ] }
  t.mock.timers.tick(60000)
  assert.deepEqual(seen, [[Date.now(), writer, card.id]])
  assert.equal(host.reconcilePool(workspaceId).pairs[0].workerId, writer)
  assert.equal(host.db.prepare('SELECT status FROM cards WHERE id=?').get(card.id).status, 'ready')
})

test('pool snapshot shares the live assignment checks without enabling dispatch', async t => {
  let host, snapshot
  const { workspace, send, enroll } = await setup(t, {
    cloudFactory: api => { host = api },
    executorPool: { available: () => true, snapshot: () => snapshot },
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const worker = await enroll(cookie, 'Writer')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Task', assignee: worker.id } })).data
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const eligibility = () => host.poolEligibility(workspaceId, card.id, worker.id)
  assert.equal(eligibility(), null)
  const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await send('PATCH', '/workspace', { cookie, headers, body })).status, 200)
  const now = Date.now()
  const signal = { workspace: workspaceId, workerId: worker.id, incarnation: 'session', version: 1, generation: 1,
    ready: true, contactUntil: now + 60000, capabilities: ['execute'] }
  snapshot = { generation: 1, workers: [signal], claims: [], inputs: [] }
  const task = host.poolTasks(workspaceId).find(t => t.cardId === card.id)
  assert.equal(task.phase, 'execute')
  snapshot.inputs.push({ inputKey: task.inputKey })
  const expected = { state: 'free', reason: '', wakeAt: null }
  assert.deepEqual(eligibility(), expected)
  assert.deepEqual(host.poolEligibility(workspaceId, card.id, worker.id, { direct: true }), expected)
  snapshot.claims.push({ ...task, workspace: workspaceId, workerId: worker.id })
  assert.equal(eligibility().state, 'occupied')
  snapshot.claims.length = 0
  signal.paused = true
  assert.equal(eligibility().reason, 'PAUSED')
  signal.paused = false
  signal.ready = false
  await send('GET', '/state', worker)
  assert.equal(eligibility().reason, 'NOT_READY')
  assert.equal(host.poolEligibility(workspaceId, card.id, fresh()).state, 'incompatible')
  assert.equal(host.poolEligibility(fresh(), card.id, worker.id), null)
  assert.equal((await send('GET', '/cards/' + card.id, lead)).data.status, 'ready')
})

test('pool snapshot uses the service offer for local review of cloud work', async t => {
  let host, snapshot, offer
  const calls = []
  const free = { state: 'free', reason: '', wakeAt: null }
  const { workspace, send, enroll } = await setup(t, {
    cloudFactory: api => {
      host = api
      return { state: () => ({}), close() {}, selectProject() {},
        poolEligibility(input) {
          if (!input.memberReview) return free
          calls.push(input)
          return offer
        } }
    },
    executorPool: { available: () => true, snapshot: () => snapshot },
  })
  const cookie = await workspace()
  const lead = await enroll(cookie, 'Lead', 'coordinator')
  const reviewer = await enroll(cookie, 'Reviewer')
  const card = (await send('POST', '/cards', { ...lead, body: { title: 'Task', reviewRequired: true } })).data
  const { workspaceId } = (await send('GET', '/state', { cookie })).data
  const headers = { 'x-dispatch-version': '1', 'x-cohort-id': workspaceId }
  const body = { workspaceId, mode: 'Executor Pool', generation: 0, requestId: fresh() }
  assert.equal((await send('PATCH', '/workspace', { cookie, headers, body })).status, 200)
  const writer = fresh()
  const now = Date.now()
  host.db.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,'Writer','cloud',?,?)")
    .run(writer, workspaceId, now, fresh())
  host.db.prepare("UPDATE cards SET assignee='cloud' WHERE id=?").run(card.id)
  const signal = { workspace: workspaceId, version: 1, generation: 1, ready: true, contactUntil: now + 60000 }
  snapshot = { generation: 1, claims: [], inputs: [], workers: [
    { ...signal, workerId: writer, incarnation: 'a', capabilities: ['execute'] },
    { ...signal, workerId: reviewer.id, incarnation: 'b', capabilities: ['review'] },
  ] }
  const check = (phase, id, reason, state = reason ? 'incompatible' : 'free') => {
    const task = host.poolTasks(workspaceId).find(t => t.cardId === card.id)
    assert.equal(task.phase, phase)
    snapshot.inputs = [{ inputKey: task.inputKey }]
    assert.deepEqual(host.poolEligibility(workspaceId, card.id, id),
      { state, reason, wakeAt: null })
  }
  offer = { state: 'incompatible', reason: 'MODEL' }
  check('execute', writer, 'NO_INDEPENDENT_REVIEWER')
  offer = free
  check('execute', writer, '')
  const proposed = calls.at(-1)
  assert.equal(proposed.workerId, reviewer.id)
  assert.equal(proposed.card.id, card.id)
  assert.equal(proposed.workspace, workspaceId)
  assert.equal(proposed.phase, 'review')
  assert.equal(proposed.prospective, true)
  host.db.prepare('INSERT INTO drains(member) VALUES(?)').run(reviewer.id)
  check('execute', writer, 'REVIEWER_UNAVAILABLE', 'unavailable')
  host.db.prepare('DELETE FROM drains WHERE member=?').run(reviewer.id)
  check('execute', writer, '')
  host.db.prepare("UPDATE cards SET assignee=?,status='review',evidence='Submitted' WHERE id=?").run(writer, card.id)
  host.db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)').run(card.id, writer)
  offer = { state: 'incompatible', reason: 'REVIEW_UNAVAILABLE', wakeAt: null }
  check('review', reviewer.id, 'REVIEW_UNAVAILABLE')
  offer = free
  check('review', reviewer.id, '')
  assert.equal(calls.at(-1).prospective, false)
  assert.equal(calls.at(-1).workerId, reviewer.id)
  snapshot.workers[1].canReview = false
  check('review', reviewer.id, 'REVIEW_SCOPE')
})
