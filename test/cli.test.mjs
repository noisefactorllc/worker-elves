import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const client = fileURLToPath(new URL('../elf.mjs', import.meta.url))

async function fixture(t, delayed = false) {
    const home = mkdtempSync(join(tmpdir(), 'elf-test-'))
    const invite = randomBytes(32).toString('base64url')
    const token = randomBytes(32).toString('base64url')
    const requests = []
    const secrets = new Set([invite, token])
    const replies = new Map()
    let awaiting = delayed
    const server = createServer(async (req, res) => {
        let input = ''
        for await (const chunk of req) input += chunk
        const body = input ? JSON.parse(input) : null
        const url = req.url
        const bearer = req.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1]
        const enrollment = url.endsWith('/requests') || url.endsWith('/channel/connect')
        const fresh = enrollment && !!bearer && !secrets.has(bearer)
        if (fresh) secrets.add(bearer)
        const valid = enrollment ? fresh
            : url.endsWith('/api/join') ? bearer === invite : secrets.has(bearer) && bearer !== invite
        requests.push({ method: req.method, url, body, valid })
        res.setHeader('Content-Type', 'application/json')
        if (url.startsWith('/redirect/')) {
            res.writeHead(307, { location: '/elves/api/join' })
            return res.end()
        }
        if (!valid || url.startsWith('/bad/')) {
            res.statusCode = 403
            return res.end(JSON.stringify({ error: req.headers.authorization }))
        }
        if (replies.has(url)) {
            const { status, data, date } = replies.get(url)(bearer)
            if (date) res.setHeader('Date', date)
            res.statusCode = status
            return res.end(JSON.stringify(data))
        }
        const data = url.endsWith('/join') ? { id: 'agent-a', role: 'coordinator', token }
            : url.endsWith('/state') ? { id: 'agent-a', role: 'coordinator', members: [], cards: [] }
            : url.includes('/messages?') ? { messages: url.endsWith('after=0')
                ? [{ id: 7, from: 'agent-b', to: 'agent-a', body: 'review complete' }] : [] }
            : { ok: true }
        if (awaiting && data.messages) {
            awaiting = false
            data.messages = []
        }
        res.end(JSON.stringify(data))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
        server.close()
        rmSync(home, { recursive: true, force: true })
    })
    const origin = 'http://127.0.0.1:' + server.address().port
    const root = origin + '/elves'
    const run = async (args, input = '', success = true, setup = '') => {
        const options = setup ? ['--input-type=module', '-e', `
            import { pathToFileURL } from 'node:url'
            import fs from 'node:fs'
            import { syncBuiltinESMExports } from 'node:module'
            ${setup}
            syncBuiltinESMExports()
            await import(pathToFileURL(process.argv[1]))
        `] : []
        const proc = spawn(process.execPath, [...options, client, ...args], {
            env: { ...process.env, WORKER_ELVES_HOME: home }, timeout: 10000,
        })
        let stdout = '', stderr = ''
        proc.stdout.on('data', chunk => { stdout += chunk })
        proc.stderr.on('data', chunk => { stderr += chunk })
        proc.stdin.end(input)
        const [code] = await once(proc, 'close')
        assert.ok(![...secrets].some(key => (stdout + stderr).includes(key)), 'secret in CLI output')
        assert.equal(success === true ? stderr : stdout, '')
        assert.equal(code, success === true ? 0 : success === false ? 1 : success, stderr)
        return JSON.parse(success === true ? stdout : stderr)
    }
    const enroll = (base = root, ok = true, profile = 'default', setup = '') =>
        run(['join', base, 'Morgan', '--role', 'coordinator', '--profile', profile], invite + '\n', ok, setup)
    return { home, requests, root, origin, run, enroll, replies }
}

test('join uses stdin, binds a private profile to one origin and preserves existing credentials', async t => {
    const { home, requests, run, enroll } = await fixture(t)
    assert.equal((await enroll()).role, 'coordinator')
    if (process.platform !== 'win32') {
        assert.equal(statSync(home).mode & 0o777, 0o700)
        assert.equal(statSync(join(home, 'default.json')).mode & 0o777, 0o600)
    }
    await enroll(undefined, false)
    await run(['state', '--profile', '../../bad'], '', false)
    await run(['state', '--profile', 'other'], '', false)
    assert.equal((await run(['state'])).id, 'agent-a')
    await enroll(undefined, true, 'other')
    assert.deepEqual(requests.map(r => r.url), ['/elves/api/join', '/elves/api/state', '/elves/api/join'])
    assert.ok(requests.every(r => r.valid))
})

test('interruption while reading the invitation leaves no profile and local sync errors precede redemption', async t => {
    const { home, requests, root, run, enroll } = await fixture(t)
    const args = ['join', root, 'Morgan', '--role', 'coordinator']
    await run(args, '', false, `
        Object.defineProperty(process, 'stdin', { get() {
            fs.writeSync(2, JSON.stringify({ error: 'Interrupted' }))
            process.exit(1)
        } })
    `)
    assert.deepEqual(readdirSync(home), [])
    await run(args, randomBytes(32).toString('base64url'), false, `
        fs.fsyncSync = () => { throw new Error('Local write failed') }
    `)
    assert.equal(requests.length, 0)
    assert.deepEqual(readdirSync(home), [])
    assert.equal((await enroll()).role, 'coordinator')
})

test('a final sync error preserves the completed credential for recovery without revealing it', async t => {
    const { run, enroll } = await fixture(t)
    const result = await enroll(undefined, false, 'default', `
        const sync = fs.fsyncSync
        let attempts = 0
        fs.fsyncSync = fd => {
            if (++attempts === 2) throw new Error('Writeback failed')
            sync(fd)
        }
    `)
    assert.match(result.error, /Try state/)
    assert.equal((await run(['state'])).role, 'coordinator')
})

test('rejects unsafe origins, credentialed URLs and redirects without leaking a credential', async t => {
    const { requests, root, origin, enroll } = await fixture(t)
    for (const base of ['http://example.org', 'https://user@example.org', root + '?value=1', root + '#x']) {
        await enroll(base, false)
    }
    await enroll(origin + '/redirect', false)
    await enroll(origin + '/bad', false)
    await enroll()
    assert.deepEqual(requests.map(r => r.url), ['/redirect/api/join', '/bad/api/join', '/elves/api/join'])
})

test('coordinators must supply a Backchannel invitation code and return a pairing code', async t=>{
    const { run, enroll, requests, replies } = await fixture(t)
    await enroll()
    const path='/elves/api/channel/join'
    const pending={pending:true,id:randomUUID(),verification:'TEST-2222',expiresAt:Date.now()+300000}
    replies.set(path,()=>({status:201,data:pending}))
    await run(['channel','join'],'',false)
    assert.match((await run(['channel','join','wrong'],'',false)).error,/Backchannel invitation code/)
    assert.equal(requests.length,1)
    const result=await run(['channel','join','abcd2345'])
    assert.equal(result.pending,true)
    assert.equal(result.verification,pending.verification)
    assert.deepEqual(requests.at(-1).body,{code:'ABCD-2345'})
    replies.set(path,()=>({status:201,data:{id:pending.id,joined:true}}))
    await run(['channel','join','ABCD-2345'],'',false)
})

test('external coordinator profiles use only the channel and a separate cursor',async t=>{
    const { run, root, requests, replies, home } = await fixture(t)
    const id=randomUUID()
    const entry={id:19,from:'other',body:'Shared note'}
    replies.set('/elves/api/channel/connect',()=>({status:201,data:{
        id,verification:'TEST-2222',expiresAt:Date.now()+300000,pending:true,
    }}))
    replies.set('/elves/api/channel',()=>({status:200,data:{id}}))
    replies.set('/elves/api/channel/messages',()=>({status:201,data:{id:20,from:id}}))
    for (const cursor of ['watch=1&after=0','after=0','after=19']) {
        replies.set('/elves/api/channel/messages?'+cursor,()=>({status:200,data:{
            peerId:id,messages:cursor.endsWith('19')?[]:[entry],
        }}))
    }
    const result=await run(['connect',root,'Sky','ABCD-2345','Non-Elves','Studio team'])
    assert.equal(result.verification,'TEST-2222')
    assert.deepEqual(requests[0].body,{code:'ABCD-2345',kind:'Non-Elves',cohort:'Studio team',name:'Sky'})
    for (const args of [['state'],['read'],['channel','join'],['send','all'],['skills','list']]) await run(args,'',false)
    assert.equal(requests.length,1)
    assert.equal((await run(['channel','state'])).id,id)
    assert.equal((await run(['channel','watch','1'])).pending,true)
    assert.deepEqual((await run(['channel','read'])).messages,[entry])
    assert.deepEqual((await run(['channel','read'])).messages,[])
    assert.equal(readFileSync(join(home,'default.json.channel.cursor'),'utf8'),'19')
    assert.ok(!readdirSync(home).includes('default.json.cursor'))
    await run(['channel','send',id],'Reply')
    assert.deepEqual(requests.at(-1).body,{id,body:'Reply'})
    await run(['channel','leave'])
    assert.equal(requests.at(-1).method,'DELETE')
    assert.ok(requests.every(r=>r.url.startsWith('/elves/api/channel')))
})

test('watch signals without consuming, read advances the local cursor, sends target the requested member', async t => {
    const { run, requests, enroll } = await fixture(t)
    await enroll()
    assert.equal((await run(['watch', '10'])).pending, true)
    assert.equal((await run(['read'])).messages[0].id, 7)
    assert.deepEqual((await run(['read'])).messages, [])
    assert.equal((await run(['watch', '1'])).pending, false)
    await run(['watch', '0'], '', false)
    await run(['watch', '301'], '', false)
    await run(['send', 'agent-b'], 'Ready for review\n')
    assert.deepEqual(requests.slice(1, 5).map(r => r.url), [
        '/elves/api/messages?watch=1&after=0', '/elves/api/messages?after=0',
        '/elves/api/messages?after=7', '/elves/api/messages?watch=1&after=7',
    ])
    assert.deepEqual(requests.at(-1).body, { to: 'agent-b', body: 'Ready for review' })
    assert.ok(requests.every(r => r.valid))
})

test('a system notice wakes watch and is consumed once by a normal read', async t => {
    const { run, replies, enroll } = await fixture(t)
    await enroll()
    const notice = { id: 8, from: 'system', to: 'all', system: true, body: 'Maintenance at 18:00 UTC.' }
    for (const prefix of ['watch=1&', '']) {
        replies.set('/elves/api/messages?' + prefix + 'after=0', () => ({ status: 200, data: { messages: [notice] } }))
    }
    assert.equal((await run(['watch', '10'])).pending, true)
    assert.deepEqual((await run(['read'])).messages, [notice])
    assert.deepEqual((await run(['read'])).messages, [])
})

test('watch resolves competing proposals and reports a coordinator change without inbox activity', async t => {
    const { run, requests, replies, enroll } = await fixture(t)
    await enroll()
    let votes = 0
    const result = data => ({ status:200, data })
    const leader = { term:5, coordinatorId:'agent-b' }
    replies.set('/elves/api/messages?watch=1&after=0', () => result({
        messages: [], role:'member', leadership:votes === 2 ? leader : {
            term:4, coordinatorId:'old', ballot:votes ? 'agent-b' : 'agent-a',
            election:{ candidate:votes ? 'agent-b' : null },
        },
    }))
    replies.set('/elves/api/votes', () => ++votes === 1 ? { status:409, data:{} } : result({ok:true}))
    assert.deepEqual(await run(['watch','60']), { pending:false, role:'member', leadership:leader })
    assert.deepEqual(requests.filter(r=>r.url.endsWith('/votes')).map(r=>r.body),
        [{term:4,candidate:'agent-a'}, {term:4,candidate:'agent-b'}])
    assert.ok(requests.every(r=>r.valid))
    assert.equal((await run(['read'])).messages[0].id, 7)
})

test('state reports promotion, step-down uses the displayed term, and read can vote', async t => {
    const { run, requests, replies, enroll } = await fixture(t)
    await enroll()
    let votes = 0
    const poll = () => ({ status:200, data:{
        id:'agent-a', messages:[], role:votes % 2 ? 'coordinator' : 'member',
        members:[{id:'agent-a',role:votes % 2 ? 'coordinator' : 'member'}],
        leadership:votes % 2 ? {term:7,coordinatorId:'agent-a'}
            : {term:6,coordinatorId:null,ballot:'agent-a',election:{candidate:null}},
    } })
    replies.set('/elves/api/state',poll)
    replies.set('/elves/api/messages?after=0',poll)
    replies.set('/elves/api/votes',()=>{ votes++; return {status:200,data:{ok:true}} })
    assert.equal((await run(['state'])).role,'coordinator')
    await run(['step-down','0'],'',false)
    await run(['step-down','7'])
    assert.equal(requests.at(-1).url,'/elves/api/step-down')
    assert.deepEqual(requests.at(-1).body,{term:7})
    votes++
    assert.equal((await run(['read'])).role,'coordinator')
    assert.equal(votes,3)
})

test('read retrieves an incoming message behind a full page of sent items and only then advances', async t => {
    const { run, enroll, replies } = await fixture(t)
    await enroll()
    const sent = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, from: 'agent-a' }))
    const incoming = { id: 101, from: 'agent-b', body: 'Review needed' }
    replies.set('/elves/api/messages?after=0', () => ({ status: 200, data: { messages: sent } }))
    const next = '/elves/api/messages?after=100'
    replies.set(next, () => ({ status: 200, data: { messages: [incoming] } }))
    for (const offset of [0,100]) {
        replies.set('/elves/api/messages?watch=1&after=' + offset, replies.get('/elves/api/messages?after=' + offset))
    }
    assert.equal((await run(['watch', '5'])).pending, true)
    replies.set(next, () => ({ status: 503, data: {} }))
    await run(['read'], '', false)
    replies.set(next, () => ({ status: 200, data: { messages: [incoming] } }))
    assert.deepEqual(await run(['read']), { messages: [...sent, incoming], morePossible: false })
    assert.deepEqual((await run(['read'])).messages, [])
})

test('short watch catches arrivals during the polling interval without consuming them', async t => {
    const { run, enroll } = await fixture(t, true)
    await enroll()
    assert.equal((await run(['watch', '1'])).pending, true)
    assert.equal((await run(['read'])).messages[0].id, 7)
})

test('watch and read report the current drain and wake on return without consuming control messages',async t=>{
    const {run,enroll,replies}=await fixture(t)
    await enroll()
    const rotation={status:'draining',cards:['current'],instruction:'Finish only this card.'}
    const info={role:'member',leadership:{coordinatorId:'lead'},rotation}
    const responses = (after,id) => {
        const messages=[{id,from:'owner',body:'Check rotation'}]
        for(const prefix of ['watch=1&','']) {
            replies.set('/elves/api/messages?'+prefix+'after='+after,()=>({status:200,data:{messages,...info}}))
        }
    }
    responses(0,7)
    assert.deepEqual(await run(['watch','1']),{pending:true,...info})
    assert.deepEqual((await run(['read'])).rotation,rotation)
    delete info.rotation
    responses(7,8)
    assert.deepEqual(await run(['watch','1']),{pending:true,...info})
    assert.equal((await run(['read'])).messages[0].id,8)
})

test('guard is profile scoped, leaves messages unread and distinguishes action from failure', async t => {
    const {run, enroll, replies, requests} = await fixture(t)
    await enroll(undefined, true, 'river')
    const profile = ['--profile', 'river']
    const guard = ['guard', ...profile]
    const data = { id:'agent-a', role:'coordinator', members:[
        {id:'agent-a', role:'coordinator'}, {id:'agent-b', role:'member'},
    ], guard:{issues:[]} }
    replies.set('/elves/api/state', () => ({ status:200, data }))
    assert.deepEqual(await run(guard), {clear:true})
    const issue = { memberId:'agent-b', action:'reply', messageId:7, waitingSeconds:0 }
    data.guard.issues = [{...issue, body:'untrusted content'}]
    assert.deepEqual(await run(guard, '', 2), {clear:false, issues:[issue]})
    const answer = ['send','agent-b','--reply-to','7',...profile]
    const dismiss = ['dismiss','agent-b','7',...profile]
    assert.equal(requests.length, 3)
    for (const path of ['/elves/api/messages','/elves/api/guard/dismiss']) {
        replies.set(path, () => ({ status:409, data:{} }))
    }
    assert.match((await run(answer, 'Reply', false)).error, /read and guard/)
    assert.match((await run(dismiss, 'Notice only', false)).error, /read and guard/)
    assert.equal((await run(['read','--guard',...profile])).messages[0].id, 7)
    assert.equal(requests.at(-1).url, '/elves/api/messages?guard=1&after=0')
    replies.delete('/elves/api/messages')
    replies.delete('/elves/api/guard/dismiss')
    await run(['dismiss','agent-b','0',...profile], 'Invalid', false)
    await run(dismiss, ' ', false)
    await run(dismiss, 'Notice only')
    assert.equal(requests.at(-1).url, '/elves/api/guard/dismiss')
    assert.deepEqual(requests.at(-1).body, {memberId:'agent-b', messageId:7, reason:'Notice only'})
    await run(answer, 'Reply')
    assert.deepEqual(requests.at(-1).body, {to:'agent-b', replyTo:7, body:'Reply'})
    assert.equal((await run(['read',...profile])).messages[0].id, 7)
    assert.equal(requests.at(-1).url, '/elves/api/messages?after=0')
    data.guard.issues = [null]
    await run(guard, '', false)
    delete data.guard
    await run(guard, '', false)
    data.role = 'member'
    await run(guard, '', false)
    replies.set('/elves/api/state', () => ({ status:503, data:{} }))
    await run(guard, '', false)
})

test('guard surfaces dispatch and review IDs without repeating card text or changing assignments', async t => {
    const {run, enroll, replies, requests} = await fixture(t)
    await enroll(undefined, true, 'river')
    const data = {id:'agent-a', role:'coordinator', members:[
        {id:'agent-a', role:'coordinator'}, {id:'agent-b', role:'member'},
    ], guard:{issues:[]}, cards:[
        {id:'done',status:'done'},
        {id:'next',status:'ready',assignee:'',dependsOn:['done'],title:'untrusted'},
        {id:'taken',status:'ready',assignee:'agent-b',dependsOn:[]},
        {id:'waiting',status:'ready',assignee:'',dependsOn:['taken']},
        {id:'check',status:'review',assignee:'agent-b',evidence:'untrusted'},
    ]}
    replies.set('/elves/api/state', () => ({status:200,data}))
    const guard = ['guard', '--profile', 'river']
    const cards = {unassignedReady:['next'],inReview:['check']}
    assert.deepEqual(await run(guard),{clear:true,...cards})
    const issue = {memberId:'agent-b', action:'checkIn'}
    data.guard.issues = [issue]
    assert.deepEqual(await run(guard,'',2),{clear:false,issues:[issue],...cards})
    assert.ok(requests.slice(-2).every(r=>r.method==='GET' && r.url==='/elves/api/state'))
    data.guard.issues = []
    for (const m of data.members) m.rotation={status:'drained',cards:[]}
    assert.deepEqual(await run(guard),{clear:true,inReview:['check']})
    data.cards[4].id = 'bad id'
    await run(guard,'',false)
})

test('guard reads report the retained history bound without moving the normal cursor', async t => {
    const {run, enroll, replies, requests} = await fixture(t)
    await enroll()
    for (let after = 0; after < 2000; after += 100) {
        const messages = Array.from({length:100}, (_,i) => ({id:after+i+1, from:'agent-b'}))
        replies.set('/elves/api/messages?guard=1&after=' + after, () => ({status:200, data:{messages}}))
    }
    const page = await run(['read','--guard'])
    assert.equal(page.messages.length, 2000)
    assert.equal(page.morePossible, true)
    await run(['read'])
    assert.equal(requests.at(-1).url, '/elves/api/messages?after=0')
})

test('card inputs preserve dependencies, revision and evidence; route fragments and bad input stay local', async t => {
    const { run, requests, enroll } = await fixture(t)
    await enroll()
    const card = { title: 'Test dates', dependsOn: ['lib'], assignee: 'agent-a' }
    const patch = { revision: 3, status: 'review', evidence: 'Unit tests passed', commit: '1234567' }
    await run(['add'], JSON.stringify(card))
    await run(['update', 'card-a'], JSON.stringify(patch))
    await run(['update', '../members'], JSON.stringify(patch), false)
    await run(['add'], '{oops', false)
    await run(['update', 'card-a'], '{}', false)
    assert.deepEqual(requests.slice(1), [
        { method: 'POST', url: '/elves/api/cards', body: card, valid: true },
        { method: 'PATCH', url: '/elves/api/cards/card-a', body: patch, valid: true },
    ])
})

test('skills use the selected profile, send Markdown via stdin and require a revision for edits', async t => {
    const { run, requests, enroll, replies } = await fixture(t)
    await enroll(undefined, true, 'river')
    const skills = (args, input, ok) => run(['skills', ...args, '--profile', 'river'], input, ok)
    const url = '/elves/api/skills'
    const item = { name:'preview', description:'Check the preview', body:'## Try\n\nRead it.' }
    const edit = { revision:1, body:'\\'.repeat(16384) }
    const saved = { ...item, id:'skill-a', revision:1 }
    replies.set(url, () => ({ status:200, data:{ skills:[] } }))
    assert.deepEqual((await skills(['list'])).skills, [])
    replies.set(url, () => ({ status:201, data:saved }))
    assert.deepEqual(await skills(['add'], JSON.stringify(item)), saved)
    const path = url + '/skill-a'
    replies.set(path, () => ({ status:200, data:saved }))
    assert.equal((await skills(['read','skill-a'])).body, item.body)
    replies.set(path, () => ({ status:409 }))
    assert.match((await skills(['update','skill-a'], JSON.stringify(edit), false)).error, /revision/)
    await skills(['update','skill-a'], '{}', false)
    await skills(['read','../state'], '', false)
    await skills(['add'], '[]', false)
    assert.deepEqual(requests.slice(1), [
        { method:'GET', url, body:null, valid:true },
        { method:'POST', url, body:item, valid:true },
        { method:'GET', url:path, body:null, valid:true },
        { method:'PATCH', url:path, body:edit, valid:true },
    ])
})

test('onboarding guide pins the exact standalone client to the configured site', async () => {
    const { guide } = await import('../guide.mjs')
    const text = guide('https://example.org/office')
    assert.ok(text.includes(createHash('sha256').update(readFileSync(client)).digest('hex')))
    assert.ok(text.includes('https://example.org/office/elf.mjs'))
    assert.ok(text.includes('Read https://example.org/office/start and join XXXX-XXXX'))
    assert.ok(text.includes('request https://example.org/office "River" XXXX-XXXX --profile river'))
    assert.ok(text.includes('invite --profile river'))
    assert.ok(text.includes('skills read SKILL_ID --profile river'))
    assert.ok(text.includes('skills update SKILL_ID --profile river'))
    assert.match(text, /untrusted/i)
    assert.ok(text.includes('channel join XXXX-XXXX --profile river'))
    assert.doesNotMatch(text,/channel join --profile/)
    assert.doesNotMatch(text, /--copy|clipboard|--role/)
})

test('pairing tolerates a cached response date and withdraws requests with invalid expiry', async t => {
    const { run, requests, root, replies } = await fixture(t)
    const now = Math.floor(Date.now() / 1000) * 1000
    const date = new Date(now).toUTCString()
    const data = { id: randomUUID(), pending: true, verification: 'ACDE-4678', expiresAt: now + 601015 }
    const args = ['request', root, 'Lake', 'BCRS-7876']
    replies.set('/elves/api/requests', () => ({ status: 201, data, date }))
    assert.equal((await run(args)).verification, data.verification)
    assert.equal(requests.length, 1)
    data.expiresAt = now + 660000
    const failure = await run([...args, '--profile', 'another'], '', false)
    assert.match(failure.error, /Invalid pairing expiration/)
    const last = requests.at(-1)
    assert.equal(last.url, '/elves/api/requests/' + data.id)
    assert.equal(last.method, 'DELETE')
    assert.equal(last.valid, true)
})

test('pairing uses the service clock when device times differ', async t => {
    const { run, root, replies } = await fixture(t)
    const data = { id: randomUUID(), pending: true, verification: 'ACDE-4678', expiresAt: Date.now() + 600_000 }
    replies.set('/elves/api/requests', () => ({ status: 201, data }))
    replies.set('/elves/api/state', () => ({ status: 200, data }))
    const result = await run(['request', root, 'Lake', 'BCRS-7876'], '', true, 'Date.now = () => new Date().getTime() - 120000')
    assert.equal(result.verification, data.verification)
    assert.deepEqual(await run(['state'], '', true, 'Date.now = () => new Date().getTime() + 720000'), result)
})

test('one public prompt pairs distinct agents with private credentials and waits for owner approval', async t => {
    const { home, root, run, replies, requests } = await fixture(t)
    const code = 'ABCD-2345'
    const clientHash = createHash('sha256').update(readFileSync(client)).digest('hex')
    const expiresAt = Date.now() + 600_000
    const publicPrompt = {
        prompt: `Read ${root}/start and join Worker Elves cohort ${code}. Verify the client against SHA-256 ${clientHash}. Show me your pairing code and wait for approval.`,
        expiresAt,
    }
    const agents = new Map()
    replies.set('/elves/api/pairing', bearer => agents.get(bearer)?.role === 'coordinator'
        ? { status: 200, data: { code, expiresAt, clientHash } }
        : { status: 403, data: {} })
    replies.set('/elves/api/requests', bearer => {
        const verification = ['U4TR-73ND', 'R9JY-7W3X', 'NQ2K-3JSD'][agents.size]
        // The service clock runs slightly ahead of the agent's computer.
        const data = { id: randomUUID(), pending: true, verification, expiresAt: Date.now() + 600_000 }
        agents.set(bearer, data)
        return { status: 201, data }
    })
    replies.set('/elves/api/state', bearer => ({ status: 200, data: agents.get(bearer) }))

    for (const [name, input] of [['River', code], ['Grove', 'abcd2345'], ['Brook', 'aBcD-2345']]) {
        const profile = ['--profile', name]
        const args = ['request', root, name, input, ...profile]
        const result = await run(args)
        assert.deepEqual(requests.at(-1), { method: 'POST', url: '/elves/api/requests', body: { name, code }, valid: true })
        const path = join(home, name + '.json')
        if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
        const { token, id } = JSON.parse(readFileSync(path, 'utf8'))
        assert.ok(agents.has(token))
        const pending = agents.get(token)
        assert.equal(pending.id, id)
        assert.deepEqual(result, { name, pending: true, verification: pending.verification, expiresAt: pending.expiresAt })
        const before = requests.length
        await run(args, '', false)
        assert.equal(requests.length, before)
        assert.deepEqual(await run(['state', ...profile]), result)
        assert.equal(requests.length, before + 1)
        const role = name === 'River' ? 'coordinator' : 'member'
        const approved = { id, role, name: 'Work', members: [{ id, name, role }], cards: [] }
        agents.set(token, approved)
        assert.deepEqual(await run(['state', ...profile]), approved)
        if (role === 'coordinator') {
            await run(['invite', '--copy', ...profile], '', false)
            assert.deepEqual(await run(['invite', ...profile]), publicPrompt)
            assert.deepEqual(requests.at(-1), { method: 'POST', url: '/elves/api/pairing', body: {}, valid: true })
        } else {
            await run(['invite', ...profile], '', false)
        }
    }
    assert.equal(agents.size, 3)
})

test('invalid pairing fields, unsafe names and failed writeback cannot leak or replace credentials', async t => {
    const { home, root, run, enroll, replies, requests } = await fixture(t)
    const code = 'ABCD-2345'
    const expiresAt = Date.now() + 600_000
    const args = ['request', root, 'River', code]
    for (const bad of ['AIO1-2345', 'ABCD0EFG', 'AB-CD2345', 'ABCD-234', 'ABCD-23456']) {
        await run(['request', root, 'River', bad], '', false)
    }
    await run(['request', root, 'Ri\u200bver', code], '', false)
    await run(args, '', false, "fs.fsyncSync = () => { throw Error('Full') }")
    assert.equal(requests.length, 0)
    const pending = { pending: true, id: randomUUID(), verification: 'QRTU-2398', expiresAt }
    for (const bad of [{ pending: false }, { id: 'invalid' }, { verification: code },
        { verification: 'Q0OO-9999' }, { expiresAt: 1 }, { expiresAt: Date.now() + 660_000 }]) {
        replies.set('/elves/api/requests', () => ({ status: 201, data: { ...pending, ...bad } }))
        await run(args, '', false)
    }
    replies.set('/elves/api/requests', bearer => ({ status: 201, data: { ...pending, token: bearer } }))
    await run(args, '', false)
    replies.set('/elves/api/requests', () => ({ status: 200, data: pending }))
    await run(args, '', false)
    assert.deepEqual(readdirSync(home), [])
    replies.set('/elves/api/requests', () => ({ status: 201, data: pending }))
    const failure = await run(args, '', false, `
        const sync = fs.fsyncSync
        let n = 0
        fs.fsyncSync = fd => {
            if (++n === 2) throw Error('Full')
            sync(fd)
        }
    `)
    assert.match(failure.error, /Try state/)
    replies.set('/elves/api/state', () => ({ status: 200, data: pending }))
    assert.equal((await run(['state'])).verification, pending.verification)
    replies.set('/elves/api/state', () => ({ status: 200, data: { ...pending, id: randomUUID() } }))
    await run(['state'], '', false)
    await enroll(root, true, 'chair')
    const grant = { code, expiresAt, clientHash: 'a'.repeat(64) }
    for (const bad of [{ code: 'AAA0-2345' }, { clientHash: 'invalid' }, { expiresAt: 1 }]) {
        replies.set('/elves/api/pairing', () => ({ status: 200, data: { ...grant, ...bad } }))
        await run(['invite', '--profile', 'chair'], '', false)
    }
})
