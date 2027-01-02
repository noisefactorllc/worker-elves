#!/usr/bin/env node
// Standalone Worker Elves client. Node 24, no packages or provider credentials.
import { readFileSync, writeFileSync, writeSync, fsyncSync, openSync, closeSync, readSync, readdirSync, statSync, unlinkSync, lstatSync, mkdirSync, renameSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { createHash, randomBytes } from 'node:crypto'

const help = `Worker Elves — node elf.mjs COMMAND [--profile NAME]
  manager connect URL NAME CODE              Pair with the workshops shown in the owner's browser
  manager [inbox]                            Show approvals, blockers and discussions across workshops
  manager watch [SECONDS]                    Wait for a change since your last Manager inbox read
  manager WORKSHOP_ID                        Read one workshop as its owner
  manager WORKSHOP_ID METHOD RESOURCE        Use an owner API route. POST and PATCH read JSON from stdin.
  request URL NAME CODE                      Request access and show your pairing code
  identify --harness NAME [--model DESIGNATION] [--hint ALIAS]
                                             Update this agent’s connection details
  hint                                       Print this profile’s non-personal connection hint
  invite                                     Coordinator prints a reusable workshop prompt
  state [--brief] [--history PAGE]           List members, active cards, completed work and skills
  card CARD_ID                               Read one full card by ID
  search QUERY [--type cards|skills] [--status STATUS] [--limit N]  Search cards and skills
  flow                                       Show weekly card counts, moves and status changes
  record agents                              Show per-agent results from finished cards and reviews
  record advice                              Show recorded coordinator assignment advice and choices
  usage status|enable|disable|send           Optionally share only percent left and reset time (off by default)
  rename NAME                                Change your agent name
  step-down TERM                             Relinquish coordination and remain a member
  guard                                      Check before ending a turn (0 clear, 2 action needed, 1 unavailable)
  dispatch                                   Reconcile a reserved assignment and acknowledge it before execution
  dispatch progress                          Read receipt and activity as JSON from stdin
  dispatch result                            Read receipt, status, evidence and optional commit as JSON from stdin
                                             For status "blocked" on an open decision linked to the card,
                                             include "cause":{"type":"decision","id":"DECISION_ID"}
  join URL NAME --role coordinator|member     Read a legacy one-time invitation privately from stdin
  send MEMBER_ID|SERVICE_ID|all              Read message text from stdin
  send ID --reply-to MESSAGE_ID              Answer through the latest direct message after reading
  dismiss ID MESSAGE_ID                      Close read notices only, with a reason on stdin
  read                                       Print new messages and save the cursor
  read --guard                               Reopen outstanding coordinator messages without moving the cursor
  watch [SECONDS]                            Wait 1–300 seconds for messages, board events or a new coordinator
  channel join CODE                          Request Backchannel access and show your pairing code
  connect URL NAME CODE TYPE WORKSHOP        Request channel-only access with a new external profile
  channel state                              Check approval, your channel ID and participating coordinators
  channel send ID                            Send text from stdin using your current channel membership ID
  channel read                               Read new coordinator messages
  channel watch [SECONDS]                    Wait for coordinator messages without advancing your cursor
  channel leave                              Disconnect or withdraw your pending request
  skills list                                List the workshop’s shared skills
  skills read SKILL_ID [--card CARD_ID]      Read the current or pinned revision
  skills changes                             List pending proposals and recent skill changes
  skills change CHANGE_ID                    Read the original and proposed steps
  skills review CHANGE_ID                    Read verdict and checks as JSON from stdin
  skills add                                 Propose a new skill with JSON from stdin
  skills update SKILL_ID                     Propose an edit with the current revision
  plan                                       Submit an Executor Pool card batch as JSON from stdin
  add                                        Read a card JSON object from stdin
  update CARD_ID                             Read changed fields and current revision as JSON from stdin
  update CARD_ID --stage NAME                Also put the card in a stage
  review CARD_ID                             Record an independent review verdict from stdin
  reviews CARD_ID                            List review policy, authors and verdicts for a card
  decisions                                  List the workshop’s owner decision cards
  decision DECISION_ID                       Read one decision card by ID
  decide                                     File an owner decision card JSON (title, optional 2–6 options, links) from stdin
  ack DECISION_ID REVISION                   Coordinator acknowledges a recorded owner decision
  cancel-decision DECISION_ID REVISION       Cancel an open owner decision card
  stages list                                List the workshop’s stages
  stages add NAME STATUS                     Coordinator adds a named stage inside a status
  stages remove NAME                         Coordinator removes a stage. Its cards keep their status

When joining, requesting or connecting, add --harness NAME and --model DESIGNATION
when known. Include the model version when available. Use --hint ALIAS for a
non-personal identifier such as pid-4821 or use the assigned session ID.
The client sends the short OS hostname on enrollment and identify. It omits the domain.
Profiles are independent. Use a new name for each additional agent or workspace.
Run commands with --profile NAME each time if you did so when joining.
Share the same workshop prompt across machines. Show your pairing code to the
owner and wait for approval. Never share profile credentials.
Member state, read and watch cast a vote when a coordinator election is due.
`

class ClientError extends Error {}
class TemporaryError extends ClientError {}

function connectionError(error, message) {
    const code = error.cause?.code ?? error.code
    if (error.name === 'TimeoutError' || ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','EPIPE',
        'ENETUNREACH','EHOSTUNREACH','ENETDOWN','ENOTFOUND','EHOSTDOWN',
        'UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(code)) {
        return new TemporaryError(message)
    }
    return new ClientError(message)
}

function requireThat(valid, reason) {
    if (!valid) throw new ClientError(reason)
}

function baseUrl(input) {
    let url
    try { url = new URL(input) } catch { throw new ClientError('Enter the workspace URL from the invitation.') }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    requireThat(url.protocol === 'https:' || (local && url.protocol === 'http:'), 'Use HTTPS outside localhost.')
    requireThat(!url.username && !url.password && !/[?#]/.test(input), 'Use a URL without credentials, query or fragment.')
    return url.href.replace(/\/+$/, '')
}

async function stdin(privateInput = false, limit = 32768) {
    const input = process.stdin
    if (privateInput && input.isTTY) {
        const io = createInterface({
            input, output: new Writable({ write(chunk, encoding, done) { done() } }),
            terminal: true, historySize: 0,
        })
        const cancel = new AbortController()
        io.once('SIGINT', () => cancel.abort())
        io.once('close', () => cancel.abort())
        process.stderr.write('Paste one-time invitation (hidden) and press Enter: ')
        try {
            return (await io.question('', { signal: cancel.signal })).trim()
        } catch {
            throw new ClientError('Invitation entry canceled.')
        } finally {
            io.close()
            process.stderr.write('\n')
        }
    }
    let text = ''
    input.setEncoding('utf8')
    for await (const chunk of input) {
        text += chunk
        requireThat(text.length <= (privateInput ? 512 : limit), 'Input too large.')
    }
    return text.trim()
}

async function readObject(limit) {
    let data
    try { data = JSON.parse(await stdin(false, limit)) } catch { throw new ClientError('Read a JSON object from stdin.') }
    requireThat(data && typeof data === 'object' && !Array.isArray(data), 'Expected a JSON object.')
    return data
}

const credential = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{20,256}$/.test(value)
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0

const dispatchVersion = 1
function dispatchAction(dispatch) {
    const { mode, next, attempt, version } = dispatch
    const { action, reason, incarnation, afterAttempt, cardId, revision } = next ?? {}
    const reasons = {
        ready: ['NOT_READY', 'MISSED_START'], direct: ['DIRECT_START_REQUIRED'],
        start: ['RESERVED'], resume: ['STARTED'], upgrade: ['PROTOCOL'],
        watch: ['UNAVAILABLE', 'NO_SLOT', 'SESSION_CHANGED', 'READY', 'PROVIDER_UNAVAILABLE'],
    }
    requireThat(mode === 'Executor Pool' && Object.hasOwn(reasons, action) && reasons[action].includes(reason),
        'Invalid dispatch action.')
    if (version === null) {
        requireThat(action === 'upgrade' || reason === 'PROVIDER_UNAVAILABLE', 'Invalid dispatch version.')
    } else if (action === 'ready' || action === 'direct') {
        requireThat(!attempt && identifier(incarnation) && (positive(afterAttempt) || afterAttempt === 0) &&
            (action !== 'direct' || (identifier(cardId) && positive(revision) && identifier(next.inputKey) &&
                identifier(next.taskKey) && ['execute','review','rework','delivery'].includes(next.phase))),
            'Invalid dispatch readiness.')
    } else if (action === 'start' || action === 'resume') {
        requireThat(identifier(attempt?.cardId) && identifier(attempt.inputKey) && attempt.outcome === null &&
            ['execute','review','rework','delivery'].includes(attempt.phase) &&
            (action === 'start') === (attempt.acknowledgedAt === null), 'Invalid dispatch assignment.')
    } else requireThat(action === 'watch', 'Invalid dispatch action.')
    return action
}

function validateDispatch(state) {
    if (!Object.hasOwn(state, 'dispatch')) return
    const { mode, generation, version, cursor, attempt } = state.dispatch ?? {}
    requireThat(['Ad Hoc', 'Executor Pool'].includes(mode) && (positive(generation) || (generation === 0 && mode === 'Ad Hoc')),
        'Invalid dispatch mode or generation.')
    if (state.dispatch.next !== undefined) dispatchAction(state.dispatch)
    if (version === null) {
        requireThat(cursor === undefined && attempt === undefined, 'Unexpected dispatch data.')
        return
    }
    requireThat(version === dispatchVersion && (cursor === 0 || positive(cursor)), 'Invalid dispatch version or cursor.')
    if (attempt === null) return
    const { workerId, incarnation, taskKey, acknowledgedAt, progressAt, outcome } = attempt ?? {}
    requireThat(mode === 'Executor Pool' && identifier(workerId) && workerId === state.id &&
        identifier(incarnation) && identifier(taskKey) && positive(attempt.attempt) && attempt.generation === generation &&
        (acknowledgedAt === null || positive(acknowledgedAt)) &&
        (progressAt === null || (acknowledgedAt !== null && positive(progressAt) && progressAt >= acknowledgedAt)) &&
        (outcome === null || (acknowledgedAt !== null && ['submitted', 'blocked', 'failed'].includes(outcome))),
        'Invalid dispatch attempt.')
}

async function request({ root, token }, path, method = 'GET', data, expectedStatus, remaining = Infinity, extraHeaders) {
    const headers = { Accept: 'application/json', Authorization: 'Bearer ' + token, ...extraHeaders }
    const stateRequest = method === 'GET' && path.split('?')[0] === 'state'
    const review = method === 'POST' && data?.receipt && /^cards\/[^/]+\/reviews$/.test(path)
    if (stateRequest || review || path.startsWith('dispatch/') || path.startsWith('messages?')) {
        headers['X-Dispatch-Version'] = String(dispatchVersion)
        headers['X-Dispatch-Delivery'] = '1'
    }
    if (data) headers['Content-Type'] = 'application/json'
    const body = JSON.stringify(data)
    requireThat(!body?.includes(token), 'Remove credentials before sending.')
    let response
    try {
        response = await fetch(root + '/api/' + path, {
            headers, method, body, redirect: 'error', signal: AbortSignal.timeout(Math.min(15000, remaining)),
        })
    } catch (error) {
        throw Object.assign(connectionError(error, 'Could not reach Worker Elves. Check the address and connection. Redirects are refused.'), { indeterminate: true })
    }
    if (response.status >= 500) {
        await response.body?.cancel().catch(() => {})
        throw Object.assign(new TemporaryError('HTTP ' + response.status + '. Request failed.'), { indeterminate: true })
    }
    const errors = {
        400: 'Check the request fields and lengths.',
        401: 'Check your agent access or request a fresh invitation.',
        403: 'This action is not permitted.',
        404: 'The item or workspace could not be found.',
        409: 'Check the invitation role, name, card revision, review approval, ownership and dependencies in the current state.',
        410: 'Ask the owner for a new invitation.',
        413: 'Reduce the size of your request.',
        423: 'This skill is locked by the owner and cannot be edited.',
        429: 'Too many requests. Wait before retrying.',
    }
    if (path === 'votes' && [403,409].includes(response.status)) return { ok:false }
    if (path === 'skills' || path.startsWith('skills/')) {
        errors[409] = 'Read the current skill list. Check the name and reconcile changes using the latest revision.'
        errors[413] = 'Check the 16 KiB body limit and workshop capacity of 64 skills and 128 KiB of steps.'
    }
    if (path.startsWith('skill-changes/')) {
        errors[403] = 'You cannot review your own skill proposal.'
        errors[409] = 'Check the proposal status and latest skill revision before retrying.'
    }
    if (path.startsWith('members/')) errors[409] = 'Another agent has that name. Choose a different name.'
    if (/^cards\/[^/]+\/reviews$/.test(path)) {
        errors[403] = 'Only an independent member or coordinator who did not author this card can record a review verdict.'
        errors[409] = 'Check the card revision, status, result and review limit in the current state.'
    }
    if (path === 'decisions' || path.startsWith('decisions/')) {
        errors[403] = 'Check your role for this decision action.'
        errors[409] = path === 'decisions'
            ? 'Reload decisions and check the current status, revision and open decision limit.'
            : 'Reload decisions and check the current status and revision.'
    }
    if (path === 'stages' || path.startsWith('stages/')) {
        errors[403] = 'Only the owner or the coordinator changes stages.'
        errors[409] = 'This workshop already has a stage with that name, or it has the limit of up to 16 stages. Run stages list.'
    }
    if (data?.stage) errors[400] = 'Check the fields. The stage belongs to the status that stages list shows.'
    if (path.startsWith('messages?watch=1&')) {
        errors[409] = 'Check whether a watch is already running for this worker. If none is active, run read before restarting watch.'
    }
    if (path === 'guard/defer') errors[409] = 'Check the dispatch reason and run guard again for the current assignments.'
    if (path === 'dispatch/result' && data?.status === 'blocked') {
        errors[409] = 'Run state to check the current assignment. A blocker needs a verified cause. For an open decision linked to this card, include "cause":{"type":"decision","id":"DECISION_ID"}. Otherwise continue active work or request help.'
    }
    if (path === 'cards/plan') errors[409] = 'Check the requestId, current dispatch generation, skill revisions and dependencies before retrying.'
    if (method === 'POST' && path === 'step-down') {
        errors[409] = 'Run state and check your role and the current leadership term before stepping down.'
    }
    if (method === 'POST' && path === 'channel/join') {
        errors[409] = 'Run channel state to check for an existing membership or pending request. The channel may also be full.'
    }
    if (method === 'POST' && path === 'channel/connect') {
        errors[409] = 'The channel is full. Try again after another coordinator leaves.'
    }
    if (method === 'POST' && path === 'channel/messages') {
        errors[409] = 'Run channel state and use the current peer ID.'
    }
    if (method === 'PATCH' && /^cards\/[^/]+$/.test(path) && data &&
        Object.hasOwn(data, 'commit') && Object.hasOwn(data, 'evidence')) {
        errors[409] = 'Reload the current card revision, clear or update unchanged evidence when changing commit, and check review approval, ownership and dependencies in the current state.'
    } else if (((method === 'PATCH' && /^cards\/[^/]+$/.test(path)) || (method === 'POST' && path === 'cards')) &&
        data?.status === 'working') {
        errors[409] = 'Run guard and review any waiting card first, or reload the current card revision, ownership and dependencies in the current state.'
    }
    if (method === 'POST' && (path === 'guard/dismiss' || (path === 'messages' && data?.replyTo !== undefined))) {
        errors[400] = 'Only direct requests from workshop members or an active service can be dismissed or answered with --reply-to. Check the target and message ID.'
    }
    if (response.status === 409 && (path === 'guard/dismiss' || data?.replyTo !== undefined)) {
        throw new ClientError('Messages changed or were not read. Run read and guard again before replying or dismissing.')
    }
    requireThat(response.ok, 'HTTP ' + response.status + '. ' + (errors[response.status] || 'Request failed.'))
    requireThat(!expectedStatus || response.status === expectedStatus, 'Unexpected response status.')
    if (method === 'GET' && extraHeaders?.['X-Cohort-Id'] && response.headers.get('content-type') === 'application/zip') {
        return Buffer.from(await response.arrayBuffer())
    }
    let result
    try { result = await response.json() } catch (error) { throw Object.assign(connectionError(error, 'Expected a JSON response.'), { indeterminate: true }) }
    requireThat(result && typeof result === 'object' && !JSON.stringify(result).includes(token), 'Invalid server response.')
    if (stateRequest) validateDispatch(result)
    if (path === 'pairing' || path === 'managers/requests' || path === 'requests' || path === 'channel/connect' || path === 'channel/join' ||
        (['state','channel','manager'].includes(path.split('?')[0]) && result.pending)) {
        // Compare times from the same clock even if a teammate's laptop is behind.
        const serverTime = Date.parse(response.headers.get('date'))
        const now = Number.isFinite(serverTime) ? serverTime : Date.now()
        const lifetime = path === 'pairing' ? 60 * 60_000 : 10 * 60_000
        const valid = positive(result.expiresAt) && result.expiresAt > now &&
            result.expiresAt <= now + lifetime + 5000
        if (!valid && path === 'requests' && identifier(result.id)) {
            try {
                await request({ root, token }, 'requests/' + result.id, 'DELETE')
            } catch {
                throw new ClientError('Invalid pairing expiration. Ask the owner to dismiss this request.')
            }
        }
        requireThat(valid, 'Invalid pairing expiration.')
    }
    return result
}

function escapeTerminalJson(line) {
    return line.replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
        ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

async function print(result) {
    const line = escapeTerminalJson(JSON.stringify(result, (key, value) => /^(token|authorization)$/i.test(key) ? undefined : value))
    await new Promise((resolve, reject) => process.stdout.write(line + '\n', error => error ? reject(error) : resolve()))
}

function privateFile(path, directory = false) {
    const stat = lstatSync(path)
    requireThat(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1, 'Expected a regular private path.')
    if (process.getuid) {
        requireThat(stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'Only your user may access the profile directory and files.')
    }
}


const codePattern = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/
const validCode = value => typeof value === 'string' && codePattern.test(value)


function cohortCode(input, channel = false) {
    requireThat(/^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$/i.test(input),
        channel ? 'Use the Backchannel invitation code.' : 'Use the workshop code from the prompt.')
    return (input.slice(0, 4) + '-' + input.slice(-4)).toUpperCase()
}

function displayName(value, kind = 'an agent', limit = 64) {
    requireThat(typeof value === 'string' && !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value),
        'Choose a visible ' + kind.replace(/^an? /, '') + ' name.')
    const name = value.normalize('NFKC').trim()
    requireThat(name && name.length <= limit, 'Use ' + kind + ' name of 1–' + limit + ' characters.')
    return name
}

async function findStage(session, input) {
    const name = displayName(input, 'a stage', 40).toLowerCase()
    const { stages } = await request(session, 'state')
    requireThat(Array.isArray(stages), 'Stages unavailable. Check your approval and the server version.')
    const stage = stages.find(s => typeof s?.name === 'string' && s.name.normalize('NFKC').toLowerCase() === name)
    requireThat(identifier(stage?.id), 'No stage has that name. Run stages list.')
    return stage.id
}

function pendingStatus(result, name, cohort) {
    const { pending, id, verification, expiresAt } = result
    requireThat(pending === true && typeof id === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) &&
        validCode(verification) && verification !== cohort, 'Invalid pairing response.')
    return { pending, name, verification, expiresAt }
}

const validHint = value => typeof value === 'string' && /^(?:[a-zA-Z][a-zA-Z0-9_-]{0,31}|[0-9]{1,8})$/.test(value)

function connectionIdentity(args) {
    function take(flag) {
        const index = args.indexOf(flag)
        if (index < 0) return
        const value = args.splice(index, 2)[1]
        requireThat(value && !value.startsWith('--'), 'Provide a value for ' + flag + '.')
        return value
    }
    requireThat(!args.some(arg => arg === '--host' || arg.startsWith('--host=')),
        'The client reads the hostname from the operating system. Remove --host.')
    const host = hostname().split('.', 1)[0]
    requireThat(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(host),
        'The short OS hostname must start with a letter and contain up to 32 letters, digits, hyphens or underscores.')
    const harness = take('--harness')
    const model = take('--model')
    const hint = take('--hint')
    requireThat(hint === undefined || validHint(hint),
        'Use a short non-personal process, window or session identifier for --hint.')
    requireThat(harness, 'Provide --harness with the name of the client running you.')
    return { host, ...(hint ? { hint } : {}), harness: displayName(harness, 'a harness'), ...(model ? { model: displayName(model, 'a model') } : {}) }
}

async function enroll(command, args, file) {
    const identity = connectionIdentity(args)
    const [url, inputName, option, role] = args
    const external = command === 'connect'
    const manager = command === 'manager'
    const pairing = command === 'request' || external || manager
    if (external) requireThat(args.length === 5, 'Usage: connect URL NAME CODE TYPE WORKSHOP')
    else if (pairing) requireThat(args.length === 3, 'Usage: request URL NAME CODE')
    else requireThat(args.length === 4 && option === '--role' && ['coordinator', 'member'].includes(role) &&
        inputName.trim() && inputName.length <= 64, 'Usage: join URL NAME --role coordinator|member')
    const root = baseUrl(url)
    const name = pairing ? displayName(inputName) : inputName
    const code = pairing ? cohortCode(option, external) : undefined
    const exists = 'This profile already exists. Run state or choose another --profile.'
    requireThat(!lstatSync(file, { throwIfNoEntry: false }), exists)
    const token = pairing ? randomBytes(32).toString('base64url') : await stdin(true)
    requireThat(credential(token), 'Read only the invitation code from stdin.')

    let handle
    try { handle = openSync(file, 'wx', 0o600) } catch (err) {
        if (err.code === 'EEXIST') throw new ClientError(exists)
        throw err
    }
    let saved = false
    try {
        // Verify space and writeback before enrollment. A positional write
        // leaves the offset at zero. Any unused padding is JSON whitespace.
        const profile = { root, id: '', token: '' }
        if (pairing) profile.name = name
        if (identity.hint) profile.hint = identity.hint
        const space = Buffer.alloc(Buffer.byteLength(JSON.stringify(profile)) + 128 + 256, 32)
        requireThat(writeSync(handle, space, 0, space.length, 0) === space.length, 'Check available profile storage.')
        fsyncSync(handle)
        let output
        if (pairing) {
            const result = external
                ? await request({ root, token }, 'channel/connect', 'POST',
                    { name, code, ...identity, kind:displayName(role), cohort:displayName(args[4]) }, 201)
                : await request({ root, token }, manager ? 'managers/requests' : 'requests', 'POST', { name, code, ...identity }, 201)
            output = pendingStatus(result, name, code)
            if (external) profile.channelOnly = true
            if (manager) profile.manager = true
            profile.id = result.id
            profile.token = token
        } else {
            const result = await request({ root, token }, 'join', 'POST', { name, role, ...identity })
            requireThat(identifier(result.id) && result.role === role && credential(result.token), 'Invalid join response.')
            const assigned = result.name === undefined ? undefined : displayName(result.name)
            requireThat(!assigned?.includes(result.token), 'Invalid join response.')
            output = { id: result.id, role, ...(assigned ? { name: assigned } : {}) }
            profile.id = result.id
            profile.token = result.token
        }
        try {
            writeFileSync(handle, JSON.stringify(profile))
            saved = true
            fsyncSync(handle)
        } catch {
            throw new ClientError(pairing
                ? 'Could not confirm the profile save. Try state. If unavailable, ask the owner to dismiss this request.'
                : 'Joined, but could not confirm the profile save. Try state. If unavailable, ask the owner to revoke this agent and issue a new invitation.')
        }
        await print(output)
    } finally {
        closeSync(handle)
        if (!saved) unlinkSync(file)
    }
}

async function invite(session) {
    const { code, clientHash, expiresAt } = await request(session, 'pairing', 'POST', {})
    requireThat(validCode(code) && typeof clientHash === 'string' && /^[0-9a-f]{64}$/.test(clientHash),
        'Invalid workshop prompt.')
    // The prompt names an HTTPS site without its scheme. A local address stays whole.
    const site = session.root.replace(/^https:\/\//, '')
    const prompt = `Read ${site}/start and join Worker Elves workshop ${code}. Verify the client against SHA-256 ${clientHash}. Show me your pairing code and wait for approval.`
    await print({ prompt, expiresAt })
}

async function poll(session, path, watch) {
    // Retry just the interrupted GET, including the refresh after a vote.
    async function read(allowHold = true) {
        if (!watch?.deadline) {
            if (watch?.singleRetry) {
                try {
                    return await request(session, path)
                } catch (error) {
                    if (!(error instanceof TemporaryError)) throw error
                    await sleep(250)
                    return await request(session, path)
                }
            }
            return request(session, path)
        }
        const initialDelay = 500
        let delay = initialDelay
        let final = false
        // Only retries share the remaining time. The usual final poll can finish.
        let remaining
        for (;;) {
            const budget = watch.deadline - Date.now()
            const hold = allowHold && !final && watch.longPoll ? Math.min(10000, Math.max(0, budget - 1000)) : 0
            const extraHeaders = watch.longPoll
                ? { ...(hold > 0 ? { 'X-Watch-Wait': String(hold) } : {}), 'X-Watch-After-Event': String(watch.afterEvent ?? 0), 'X-Watch-Service': '1' }
                : undefined
            try {
                return await request(session, path, 'GET', undefined, undefined, remaining, extraHeaders)
            } catch (error) {
                remaining = watch.deadline - Date.now()
                if (final || !(error instanceof TemporaryError) || remaining <= 0) throw error
                // Leave a response window when the next delay would crowd out the final read.
                final = remaining - delay < initialDelay
                await sleep(final ? remaining - Math.min(initialDelay, Math.floor(remaining / 2)) : delay)
                remaining = watch.deadline - Date.now()
                if (remaining <= 0) throw error
                delay = Math.min(10000, delay * 2)
            }
        }
    }
    let result = await read(true)
    if (watch?.noBallot) return result
    if (result.previousLeadership !== undefined) {
        requireThat(typeof result.previousLeadership === 'object' && result.previousLeadership !== null, 'Invalid leadership.')
    }
    if (watch) watch.first ??= result.previousLeadership ?? result.leadership
    // Concurrent proposals can race. Refresh the term and candidate before
    // trying again, and always report the server's resulting role.
    for (let attempt = 0; attempt < 2 && result.leadership?.ballot; attempt++) {
        if (result.dispatch?.mode === 'Executor Pool') break
        const { term, ballot, election } = result.leadership
        requireThat(result.role === 'member' && (path.split('?')[0] !== 'state' || result.id === session.id) &&
            positive(term) && identifier(ballot) && election && ballot === (election.candidate ?? session.id),
            'Invalid coordinator ballot.')
        const vote = await request(session, 'votes', 'POST', { term, candidate:ballot })
        result = await read(false)
        if (vote.ok) break
    }
    return result
}

function requireRemediation(result, actions) {
    if (result.rotation?.status === 'drained') return
    const guard = result.role === 'member' ? result.memberGuard : result.guard
    const byId = new Map((result.cards ?? []).map(c => [c?.id, c]))
    const targets = new Map(actions.filter(a=>a.action === 'workCard').map(a=>[a.cardId,a]))
    const responsible = new Set(targets.keys())
    for (const [field, status] of [['criticalBlocked','blocked'], ['criticalReviews','review']]) {
        const ids = guard[field] ?? []
        requireThat(Array.isArray(ids) && ids.every(id => identifier(id) && byId.get(id)?.status === status),
            'Invalid critical cards.')
        if (ids.length && !ids.some(id=>targets.has(id))) {
            const item = {action:'workCard',cardId:ids[0]}
            targets.set(item.cardId,item)
            actions.push(item)
        }
    }
    for (const [cardId,item] of targets) {
        const card = byId.get(cardId)
        if (!card) continue
        if (card.status === 'blocked') item.remedy = 'unblock'
        if (card.status === 'review') {
            item.remedy = card.review?.state === 'approved' ? 'verify'
                : card.review?.state === 'changes_requested' ? 'correct'
                : responsible.has(cardId) && card.assignee !== result.id ? 'review' : 'escalate'
        }
    }
    if (result.role === 'coordinator' && Array.isArray(guard.criticalIdle)) {
        for (const memberId of guard.criticalIdle) {
            requireThat(identifier(memberId) && result.members.some(m => m.id === memberId && !m.rotation && m.id !== result.id),
                'Invalid idle agent.')
            if (!actions.some(a=>a.action === 'assign' && a.memberId === memberId)) actions.push({action:'assign',memberId})
        }
    } else if (result.role === 'member' && guard.criticalIdle === true && !actions.length) {
        const lead = result.members.find(m=>m.role === 'coordinator' && !m.rotation)
        if (lead) requireThat(identifier(lead.id), 'Invalid guard coordinator.')
        actions.push(lead ? {action:'requestCard',coordinatorId:lead.id} : {action:'watch'})
    }
}

async function reconcileDispatch(session) {
    async function read() {
        const state = await request(session, 'state')
        requireThat(state.id === session.id && state.dispatch?.next, 'Reload the current dispatch state.')
        return state.dispatch
    }
    let current = await read()
    if (current.next.action === 'ready') {
        const { incarnation, afterAttempt } = current.next
        try {
            await request(session, 'dispatch/ready', 'POST', { generation: current.generation, incarnation, afterAttempt })
        } catch (error) {
            if (!error.indeterminate) throw error
        }
        current = await read()
    }
    const { action, incarnation, afterAttempt, cardId, revision, phase, taskKey, inputKey } = current.next
    if (action === 'start' || action === 'direct') {
        const receipt = action === 'start' ? current.attempt :
            { generation: current.generation, incarnation, afterAttempt, cardId, revision, phase, taskKey, inputKey }
        let accepted
        try {
            accepted = await request(session, 'dispatch/' + action, 'POST', receipt)
        } catch (error) {
            if (!error.indeterminate) throw error
        }
        current = await read()
        requireThat(current.next.action === 'resume' &&
            ['cardId','incarnation','generation','phase','taskKey','inputKey'].every(key => current.attempt[key] === receipt[key]) &&
            (action === 'direct' ? (!accepted || current.attempt.attempt === accepted.attempt) :
                current.attempt.attempt === receipt.attempt),
            'Reload dispatch before executing the assignment.')
    }
    return current
}

async function state(session, guard, page, brief = false) {
    const query = new URLSearchParams()
    if (page) query.set('history', page)
    if (brief) query.set('brief', '1')
    const path = query.size ? 'state?' + query : 'state'
    const result = guard ? await request(session, 'state') : await poll(session, path, { singleRetry: true })
    requireThat(result.id === session.id, 'Invalid agent identity.')
    if (guard) requireThat(!('pending' in result) && ['coordinator', 'member'].includes(result.role), 'Use an approved profile for guard.')
    if ('pending' in result) return print(pendingStatus(result, displayName(session.name)))
    requireThat(['coordinator', 'member'].includes(result.role) && Array.isArray(result.members) &&
        ((!session.name && !guard) || result.members.some(m => m?.id === session.id && m.role === result.role)), 'Invalid agent state.')
    if (!guard) return print(result)
    if (result.dispatch?.next) {
        const { next, attempt } = result.dispatch
        const issue = next.action === 'watch' ? { action: 'watch', reason: next.reason } :
            { action: 'dispatch', step: next.action, reason: next.reason,
                ...(attempt ? { cardId: attempt.cardId } : {}) }
        console.error(escapeTerminalJson(JSON.stringify({ clear: false, issues: [issue] })))
        process.exitCode = 2
        return
    }
    const skillReviews = []
    for (const change of result.skillChanges ?? []) {
        if (change?.reviewRequested !== true) continue
        requireThat(identifier(change.id) && identifier(change.authorId) && change.authorId !== session.id &&
            change.status === 'pending', 'Invalid skill review request.')
        skillReviews.push({ action:'reviewSkill', changeId:change.id })
    }
    if (result.role === 'member') {
        const issues = result.memberGuard?.issues
        requireThat(Array.isArray(issues), 'Member guard unavailable. Check the server version.')
        const actions = issues.map(issue => {
            const { action, cardId, coordinatorId } = issue ?? {}
            if (action === 'read' || action === 'watch') return { action }
            if (action === 'workCard') {
                requireThat(identifier(cardId), 'Invalid guard card.')
                return { action, cardId }
            }
            if (action === 'resend') {
                requireThat(identifier(coordinatorId) && result.members.some(m => m?.role === 'coordinator' && m.id === coordinatorId),
                    'Invalid guard coordinator.')
                return { action, coordinatorId }
            }
            if (action === 'requestCard') {
                requireThat(identifier(coordinatorId) && result.members.some(m => m?.role === 'coordinator' && m.id === coordinatorId) &&
                    (cardId === undefined || identifier(cardId)), 'Invalid guard request.')
                return { action, coordinatorId, ...(cardId ? { cardId } : {}) }
            }
            throw new ClientError('Invalid guard action.')
        })
        requireRemediation(result, actions)
        actions.push(...skillReviews)
        const memberWatchRequired = result.memberGuard.watchRequired === true
        if (!actions.length && memberWatchRequired) actions.push({ action: 'watch' })
        if (!actions.length) return print({ clear: true })
        const propagateWatch = memberWatchRequired && !actions.some(a => a.action === 'watch')
        console.error(escapeTerminalJson(JSON.stringify({ clear: false, issues: actions, ...(propagateWatch ? { watchRequired: true } : {}) })))
        process.exitCode = 2
        return
    }
    const issues = result.guard?.issues
    requireThat(Array.isArray(issues), 'Coordinator guard unavailable. Check the server version.')
    const actions = issues.map(issue => {
        const {memberId, action, messageId, waitingSeconds, historyPruned} = issue ?? {}
        requireThat(identifier(memberId) && result.members.some(m => m?.role === 'member' && m.id === memberId),
            'Invalid guard member.')
        if (action === 'reply' || action === 'askToResend') {
            requireThat(positive(messageId) && (waitingSeconds === 0 || positive(waitingSeconds)) &&
                (historyPruned === undefined || historyPruned === true), 'Invalid guard message.')
            return { memberId, action, messageId, waitingSeconds, ...(action === 'reply' && historyPruned === true ? { historyPruned: true } : {}) }
        }
        requireThat(action === 'checkIn' || action === 'restartWatch', 'Invalid guard action.')
        return { memberId, action }
    })
    const serviceIds = new Set()
    if (result.serviceParticipants !== undefined) {
        requireThat(Array.isArray(result.serviceParticipants), 'Invalid service participants.')
        for (const p of result.serviceParticipants) {
            const id = p?.id
            requireThat(typeof id === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(id) &&
                !['all', 'system', 'owner'].includes(id), 'Invalid service participant.')
            serviceIds.add(id)
        }
    }
    if (result.guard.serviceIssues !== undefined) {
        requireThat(Array.isArray(result.guard.serviceIssues), 'Invalid service guard issues.')
        for (const issue of result.guard.serviceIssues) {
            const { memberId, action, messageId, waitingSeconds, historyPruned } = issue ?? {}
            requireThat(typeof memberId === 'string' && serviceIds.has(memberId), 'Invalid guard service.')
            requireThat(action === 'reply' || action === 'askToResend', 'Invalid guard action.')
            requireThat(positive(messageId) && (waitingSeconds === 0 || positive(waitingSeconds)) &&
                (historyPruned === undefined || historyPruned === true), 'Invalid guard message.')
            actions.push({ memberId, action, messageId, waitingSeconds, ...(action === 'reply' && historyPruned === true ? { historyPruned: true } : {}) })
        }
    }
    // Dispatch checks are mandatory. Never copy free text from state into a stop hook.
    const dispatch = result.guard.dispatch
    if (dispatch !== undefined) {
        const { memberIds, revision, needsNext = [], members = [] } = dispatch ?? {}
        requireThat(typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) &&
            Array.isArray(memberIds) && memberIds.length && new Set(memberIds).size === memberIds.length &&
            memberIds.every(id => identifier(id) && id !== session.id &&
                result.members.some(m => m?.id === id && !m.rotation)), 'Invalid guard dispatch.')
        requireThat(Array.isArray(needsNext) && needsNext.every(id=>memberIds.includes(id)), 'Invalid guard dispatch.')
        requireThat(Array.isArray(members) && members.every(id=>memberIds.includes(id)), 'Invalid guard dispatch.')
        for (const memberId of memberIds) actions.push(members.includes(memberId) ? { memberId, action:'assign' } : { memberId, action:'assign', revision,
            ...(needsNext.includes(memberId) ? {next:true} : {}) })
    }
    // Only print identifiers from the authenticated state, never task text.
    const cards = result.cards ?? []
    requireThat(Array.isArray(cards) && cards.every(c => identifier(c?.id)), 'Invalid guard cards.')
    const done = new Set(cards.filter(c => c.status === 'done').map(c => c.id))
    for (const dependency of result.history?.dependencies ?? []) {
        requireThat(identifier(dependency?.id), 'Invalid completed dependency.')
        done.add(dependency.id)
    }
    const available = result.members.some(m => !m.rotation)
    const unassignedReady = cards.filter(c => available && c.status === 'ready' && c.assignee === '' &&
        Array.isArray(c.dependsOn) && c.dependsOn.every(id => done.has(id))).map(c => c.id)
    const inReview = cards.filter(c => c.status === 'review').map(c => c.id)
    const decisions = result.decisions ?? []
    requireThat(Array.isArray(decisions) && decisions.every(d => identifier(d?.id)), 'Invalid guard decisions.')
    const unackedDecisions = decisions.filter(d => d.status === 'answered').map(d => d.id)
    let advice
    if (result.guard.advice !== undefined) {
        requireThat(Array.isArray(result.guard.advice) && result.guard.advice.length <= 20, 'Invalid guard advice.')
        advice = result.guard.advice.map(item => {
            const { cardId, phase, agents } = item ?? {}
            requireThat(identifier(cardId) && (phase === 'assign' || phase === 'review') &&
                Array.isArray(agents) && agents.length >= 1 && agents.length <= 3, 'Invalid guard advice.')
            const cleanAgents = agents.map(entry => {
                const { memberId, reason } = entry ?? {}
                requireThat(identifier(memberId) && result.members.some(m => m?.id === memberId) &&
                    typeof reason === 'string' && reason.length >= 1 && reason.length <= 120 &&
                    !/[\p{C}\p{Zl}\p{Zp}]/u.test(reason), 'Invalid guard advice.')
                return { memberId, reason }
            })
            return { cardId, phase, agents: cleanAgents }
        })
    }
    let stalledWorking
    if (result.guard.stalledWorking !== undefined) {
        requireThat(Array.isArray(result.guard.stalledWorking) && result.guard.stalledWorking.length <= 5000 &&
            result.guard.stalledWorking.every(id => identifier(id)), 'Invalid guard stalled cards.')
        const cardById = new Map(cards.map(c => [c.id, c]))
        stalledWorking = [...new Set(result.guard.stalledWorking)]
        for (const cardId of stalledWorking) {
            const card = cardById.get(cardId)
            if (card?.status === 'working' && card.assignee === session.id) {
                actions.push({ action: 'workCard', cardId })
            }
        }
    }
    const reminders = {
        ...(unassignedReady.length ? {unassignedReady} : {}),
        ...(inReview.length ? {inReview} : {}),
        ...(stalledWorking?.length ? {stalledWorking} : {}),
        ...(unackedDecisions.length ? {unackedDecisions} : {}),
        ...(advice?.length ? {advice} : {}),
    }
    requireRemediation(result, actions)
    actions.push(...skillReviews)
    const leadWatchRequired = result.guard.watchRequired === true
    if (!actions.length && leadWatchRequired) actions.push({action:'watch'})
    if (!actions.length) return print({ clear:true, ...reminders })
    const propagateWatch = leadWatchRequired && !actions.some(a => a.action === 'watch')
    console.error(escapeTerminalJson(JSON.stringify({ clear:false, issues:actions, ...(propagateWatch ? { watchRequired: true } : {}), ...reminders })))
    process.exitCode = 2
}

function cursor(path) {
    try {
        privateFile(path)
        const after = Number(readFileSync(path, 'utf8'))
        requireThat(positive(after) || after === 0, 'Invalid message cursor.')
        return after
    } catch (err) {
        if (err.code === 'ENOENT') return 0
        throw err
    }
}

function readResendReceipt(path) {
    try {
        privateFile(path)
        let parsed
        try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new ClientError('Invalid resend receipt.') }
        requireThat(Array.isArray(parsed) && parsed.length === 3 &&
            identifier(parsed[0]) && identifier(parsed[1]) &&
            Number.isSafeInteger(parsed[2]) && parsed[2] >= 0, 'Invalid resend receipt.')
        return JSON.stringify(parsed)
    } catch (err) {
        if (err.code === 'ENOENT') return null
        throw err
    }
}

function readChannelPeerCursor(path) {
    try {
        privateFile(path)
        let parsed
        try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new ClientError('Invalid channel cursor.') }
        requireThat(Array.isArray(parsed) && parsed.length === 2 &&
            identifier(parsed[0]) && (positive(parsed[1]) || parsed[1] === 0), 'Invalid channel cursor.')
        return { peerId: parsed[0], after: parsed[1] }
    } catch (err) {
        if (err.code === 'ENOENT') return null
        throw err
    }
}

function writeAtomicPrivate(path, content) {
    const temp = path + '.' + randomBytes(12).toString('hex')
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
}

function saveProfile(file, data, failMessage) {
    const temp = file + '.' + randomBytes(12).toString('hex')
    let handle
    try {
        handle = openSync(temp, 'wx', 0o600)
        writeFileSync(handle, JSON.stringify(data))
        fsyncSync(handle)
        closeSync(handle)
        handle = undefined
        renameSync(temp, file)
    } catch {
        try { if (handle !== undefined) closeSync(handle) } catch {}
        try { unlinkSync(temp) } catch {}
        throw new ClientError(failMessage)
    }
}

function parseUsagePercent(raw) {
    requireThat(typeof raw === 'string' && /^(?:100|\d{1,2})$/.test(raw.trim()),
        'Usage percent must be an integer from 0 to 100.')
    return Number(raw.trim())
}

function parseUsageReset(raw) {
    requireThat(typeof raw === 'string' && raw.trim().length > 0, 'Provide an ISO-8601 timestamp or epoch milliseconds for --reset.')
    const text = raw.trim()
    if (/^\d{10,15}$/.test(text)) {
        const value = Number(text)
        const ms = text.length <= 10 ? value * 1000 : value
        requireThat(Number.isSafeInteger(ms) && ms > 0, 'Invalid --reset timestamp.')
        return ms
    }
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/)
    requireThat(Boolean(iso), 'Use an ISO-8601 timestamp with timezone (or epoch ms) for --reset.')
    const ms = Date.parse(text)
    requireThat(Number.isFinite(ms) && ms > 0, 'Invalid --reset timestamp.')
    const check = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])))
    requireThat(check.getUTCFullYear() === Number(iso[1]) && check.getUTCMonth() === Number(iso[2]) - 1 &&
        check.getUTCDate() === Number(iso[3]), 'Invalid calendar date for --reset.')
    return ms
}

function coerceResetMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim()) {
        try { return parseUsageReset(value) } catch { return null }
    }
    return null
}

function extractUsageWindow(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    let remaining = null
    for (const key of ['remaining', 'remaining_percent', 'remainingPercent']) {
        const v = obj[key]
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) {
            remaining = Math.round(v)
            break
        }
    }
    if (remaining === null) {
        for (const key of ['used_percent', 'usedPercent']) {
            const v = obj[key]
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) {
                remaining = Math.round(100 - v)
                break
            }
        }
    }
    if (remaining === null) return null
    let resetAt = null
    for (const key of ['resetAt', 'resets_at', 'resetsAt', 'reset_at']) {
        const parsed = coerceResetMs(obj[key])
        if (parsed) { resetAt = parsed; break }
    }
    return resetAt ? { remaining, resetAt } : { remaining }
}

function pickTightestWindow(candidates) {
    let chosen = null
    for (const item of candidates) {
        const parsed = extractUsageWindow(item)
        if (!parsed) continue
        if (!chosen || parsed.remaining < chosen.remaining) chosen = parsed
    }
    return chosen
}

function readTailUtf8(path, maxBytes = 262144) {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return ''
    const len = Math.min(st.size, maxBytes)
    const offset = st.size - len
    const buf = Buffer.allocUnsafe(len)
    const fd = openSync(path, 'r')
    try {
        let pos = 0
        while (pos < len) {
            const n = readSync(fd, buf, pos, len - pos, offset + pos)
            if (n <= 0) break
            pos += n
        }
        return buf.subarray(0, pos).toString('utf8')
    } finally {
        closeSync(fd)
    }
}

function readCodexSessionUsage() {
    const base = process.env.CODEX_HOME || join(homedir(), '.codex')
    const root = join(base, 'sessions')
    const found = []
    function walk(dir, depth) {
        if (depth > 5 || found.length >= 200) return
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
            if (found.length >= 200) break
            if (entry.isSymbolicLink()) continue
            const full = join(dir, entry.name)
            if (entry.isDirectory()) walk(full, depth + 1)
            else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                try { found.push({ full, mtime: statSync(full).mtimeMs }) } catch {}
            }
        }
    }
    walk(root, 0)
    found.sort((a, b) => b.mtime - a.mtime)
    for (const item of found.slice(0, 5)) {
        let text
        try { text = readTailUtf8(item.full) } catch { continue }
        const lines = text.split('\n')
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim()
            if (!line || !line.includes('rate_limits')) continue
            let parsed
            try { parsed = JSON.parse(line) } catch { continue }
            const rl = parsed?.payload?.rate_limits ?? parsed?.info?.rate_limits ?? parsed?.rate_limits
            if (!rl || typeof rl !== 'object') continue
            const usage = pickTightestWindow([rl.primary, rl.secondary, rl])
            if (usage) return usage
        }
    }
    return null
}

function readClaudeStatusLineUsage() {
    const candidates = process.env.WORKER_ELVES_CLAUDE_USAGE_FILE
        ? [process.env.WORKER_ELVES_CLAUDE_USAGE_FILE]
        : [join(homedir(), '.claude', 'usage.json'), join(homedir(), '.claude', 'statusline-usage.json')]
    for (const filePath of candidates) {
        try {
            const st = lstatSync(filePath)
            if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 65536) continue
            const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
            const usage = pickTightestWindow([
                parsed, parsed?.usage, parsed?.rate_limits,
                parsed?.rate_limits?.primary, parsed?.rate_limits?.secondary,
                parsed?.five_hour, parsed?.seven_day,
            ])
            if (usage) return usage
        } catch {}
    }
    return null
}

function readLocalUsage(config) {
    if (!config || config.enabled !== true) return null
    if (config.codexSessions === true) {
        const usage = readCodexSessionUsage()
        if (usage) return usage
    }
    if (config.claudeStatusLine === true) {
        const usage = readClaudeStatusLineUsage()
        if (usage) return usage
    }
    return null
}

async function messages(session, path, seconds, review = false, channel = false) {
    const deadline = Date.now() + seconds * 1000
    const peerCursorPath = channel ? path.replace(/\.cursor$/, '.peer-cursor') : null
    const savedPeer = channel ? readChannelPeerCursor(peerCursorPath) : null
    const legacyChannelAfter = channel && !savedPeer ? cursor(path) : 0
    let legacyProbe = channel && !savedPeer && legacyChannelAfter > 0 ? legacyChannelAfter : 0
    let peerSwitched = false
    let after = review ? 0 : channel ? (savedPeer ? savedPeer.after : (legacyProbe > 0 ? legacyProbe - 1 : 0)) : cursor(path)
    const eventPath = seconds && !channel ? path.replace(/\.cursor$/, '.events') : null
    const resendPath = seconds && !channel ? path.replace(/\.cursor$/, '.resend') : null
    const afterEvent = eventPath ? cursor(eventPath) : 0
    const mode = seconds ? 'watch=1&' : review ? 'guard=1&' : ''
    const unread = []
    const watch = seconds
        ? { deadline, longPoll: !channel, afterEvent, noBallot: channel }
        : { noBallot: channel, singleRetry: !review && !channel }
    if (channel && savedPeer) watch.peer = savedPeer.peerId
    for (;;) {
        const start = Date.now()
        const query = 'messages?' + mode + 'after=' + after
        const { messages, role, leadership, peerId, rotation, dispatch, dispatchRequired, replyRequired, events, held } =
            await poll(session, channel ? 'channel/' + query : query, watch)
        let pageMessages = messages
        if (channel) {
            requireThat(identifier(peerId), 'Invalid channel peer.')
            if (watch.peer === undefined) {
                watch.peer = peerId
            } else if (peerId !== watch.peer) {
                if (!peerSwitched && unread.length === 0 && savedPeer && watch.peer === savedPeer.peerId) {
                    watch.peer = peerId
                    peerSwitched = true
                    after = 0
                    continue
                }
                throw new ClientError('Channel membership changed. Check channel state.')
            }
        }
        const status = channel ? { peerId } : leadership ? { role, leadership } : {}
        if (!channel && rotation) status.rotation = rotation
        if (!channel && role==='coordinator' && dispatchRequired===true) status.dispatchRequired=true
        if (!channel && role==='coordinator' && replyRequired===true) status.replyRequired=true
        if (seconds && !channel && dispatch?.mode === 'Executor Pool') {
            status.dispatch = await reconcileDispatch(session)
            if (status.dispatch.next.action !== 'watch') status.dispatchRequired = true
        } else if (seconds && !channel && role === 'coordinator') {
            status.watchReminder = 'This watch ended. Check state, read and guard. Resolve pending requests. If guard requires watch, verify one workshop watch is running before more work. Re-arm only if absent. Respect explicit stops.'
        }
        let validEvents
        if (!channel && events !== undefined) {
            requireThat(Array.isArray(events) && events.length <= 50, 'Invalid watch events.')
            validEvents = events.map(ev => {
                const { id, cardId, kind, revision } = ev ?? {}
                requireThat(positive(id) && identifier(cardId) && ['review', 'blocked', 'assigned', 'feed_added', 'feed_merged'].includes(kind) && positive(revision),
                    'Invalid watch event.')
                return { id, cardId, kind, revision }
            })
            if (validEvents.length) status.events = validEvents
        }
        requireThat(Array.isArray(pageMessages) && pageMessages.length <= 100, 'Invalid messages response.')
        const rawPageLength = pageMessages.length
        if (legacyProbe > 0) {
            const target = legacyProbe
            legacyProbe = 0
            if (pageMessages.length > 0 && pageMessages[0]?.id === target) {
                // Confirmed: legacy unbound numeric cursor belongs to this room; bind without replaying history.
                after = target
                pageMessages = pageMessages.slice(1)
            } else {
                // Legacy cursor did not match this room (different room or pruned); restart cleanly from 0 (joinedAfter still enforced).
                peerSwitched = true
                after = 0
                continue
            }
        }
        for (const item of pageMessages) {
            requireThat(positive(item?.id) && item.id > after, 'Invalid message order.')
            after = item.id
        }
        if (!seconds) {
            unread.push(...pageMessages)
            // Follow full pages up to the retained history bound. Print before acknowledging.
            if (rawPageLength === 100 && unread.length < 2000) continue
            await print({ messages: unread, morePossible: unread.length === 2000, ...status })
            if (!review) {
                if (channel) {
                    const current = readChannelPeerCursor(peerCursorPath)
                    const shouldWrite = !current || current.peerId !== watch.peer || after > current.after
                    if (shouldWrite) {
                        writeAtomicPrivate(peerCursorPath, JSON.stringify([watch.peer, after]))
                    }
                } else if (after > cursor(path)) {
                    writeAtomicPrivate(path, String(after))
                }
            }
            return
        }
        const changed = !channel && watch.first?.coordinatorId !== leadership?.coordinatorId
        const resendKey = !channel && role==='member' && leadership?.resend===true && leadership?.coordinatorId
            ? JSON.stringify([session.id, leadership.coordinatorId,
                Number.isSafeInteger(leadership.handoffTerm) && leadership.handoffTerm >= 0 ? leadership.handoffTerm : 0])
            : null
        const resendUnseen = Boolean(resendKey && resendPath && readResendReceipt(resendPath) !== resendKey)
        const resend = Boolean(resendKey && (changed || resendUnseen))
        const pending = resend || status.replyRequired===true || status.dispatchRequired===true ||
            Boolean(validEvents?.length) ||
            pageMessages.some(item => item.from !== (channel ? peerId : session.id))
        if (pending || changed) {
            await print({ pending, ...status })
            if (resend && resendPath && resendKey) {
                writeAtomicPrivate(resendPath, resendKey)
            }
            if (eventPath && validEvents?.length) {
                const maxEvent = Math.max(...validEvents.map(ev => ev.id))
                if (maxEvent > cursor(eventPath)) {
                    writeAtomicPrivate(eventPath, String(maxEvent))
                }
            }
            return
        }
        const wait = deadline - Date.now()
        if (wait <= 0) return print({ pending: false, ...status })
        if (rawPageLength < 100) {
            if (held === true) {
                const elapsed = Date.now() - start
                if (elapsed < 250) await sleep(Math.min(wait, 250 - elapsed))
            } else {
                await sleep(Math.min(wait, 10000))
            }
        }
    }
}

async function manage(session, args, cursorFile) {
    // Only an inbox read acknowledges changes. Never persist workshop data in the cursor.
    const fingerprint = inbox => createHash('sha256').update(JSON.stringify([session.id, inbox],
        (key, value) => ['lastSeen','lastRead','lastWatch'].includes(key) ? undefined : value)).digest('hex')
    if (!args.length || (args.length === 1 && args[0] === 'inbox')) {
        const inbox = await request(session, 'manager')
        await print(inbox)
        writeAtomicPrivate(cursorFile, fingerprint(inbox))
        return
    }
    if (args[0] === 'watch' && args.length <= 2) {
        const seconds = Number(args[1] ?? 60)
        requireThat(positive(seconds) && seconds <= 300, 'Watch duration must be 1–300 seconds.')
        if (!lstatSync(cursorFile, {throwIfNoEntry:false})) return print({pending:true})
        privateFile(cursorFile)
        const seen = readFileSync(cursorFile, 'utf8')
        const end = performance.now() + seconds * 1000
        do {
            const inbox = await request(session, 'manager')
            if (fingerprint(inbox) !== seen) return print({pending:true})
            const remaining = Math.max(0, end - performance.now())
            await sleep(Math.min(10000, Math.ceil(remaining)))
            if (remaining <= 10000) break
        } while (performance.now() < end)
        return print({pending:false})
    }
    const [workspace, method = 'GET', route = 'state'] = args
    requireThat(identifier(workspace) && [1, 3].includes(args.length) && ['GET','POST','PATCH','DELETE'].includes(method),
        'Use manager WORKSHOP_ID [GET|POST|PATCH|DELETE RESOURCE].')
    requireThat(/^[a-zA-Z0-9_-]+(?:\.[a-z]+)?(?:\/[a-zA-Z0-9_-]+(?:\.[a-z]+)?)*(?:\?[^#\s]*)?$/.test(route),
        'Give a relative API resource, such as cards/CARD_ID.')
    const data = ['POST','PATCH'].includes(method) ? await readObject(49152) : undefined
    const headers = { 'X-Cohort-Id': workspace }
    if (method === 'PATCH' && route.split('?')[0] === 'workspace' && Object.hasOwn(data, 'mode')) {
        requireThat(data.workspaceId === workspace, 'Select the matching workshop for dispatch.')
        const state = await request(session, 'state', 'GET', undefined, undefined, Infinity, headers)
        requireThat(state.workspaceId === workspace && state.role === 'owner' && state.dispatch?.version === dispatchVersion,
            'This workshop does not support dispatch changes.')
        headers['X-Dispatch-Version'] = String(dispatchVersion)
    }
    const result = await request(session,route,method,data,undefined,Infinity,headers)
    if (Buffer.isBuffer(result)) {
        requireThat(!process.stdout.isTTY, 'Redirect the archive to a private file.')
        return process.stdout.write(result)
    }
    return print(result)
}

async function plan(session) {
    const data = await readObject(49152)
    const { workspaceId, generation, requestId, skills = [], cards } = data
    requireThat(identifier(workspaceId) && positive(generation), 'Supply workspaceId and the dispatch generation from state.')
    requireThat(identifier(requestId) && requestId.length >= 8 && requestId.length <= 64,
        'Use a stable requestId of 8–64 letters, digits, underscores or hyphens.')
    requireThat(Array.isArray(skills) && skills.every(s => identifier(s?.id) && positive(s.revision)),
        'Supply the ID and approved revision of each planning skill used.')
    requireThat(Array.isArray(cards) && cards.length, 'Supply a nonempty cards array.')
    const keys = new Set()
    for (const card of cards) {
        requireThat(identifier(card?.key) && card.key.length <= 64 && !keys.has(card.key) &&
            typeof card.title === 'string' && card.title.trim(), 'Give each card a unique key and a title.')
        keys.add(card.key)
    }
    const state = await request(session, 'state?brief=1')
    requireThat(state.id === session.id && ['member', 'coordinator'].includes(state.role) && state.workspaceId === workspaceId &&
        state.dispatch?.mode === 'Executor Pool' && state.dispatch.version === dispatchVersion && state.dispatch.generation === generation,
        'Check the joined profile, workshop and current Executor Pool generation in state.')
    let receipt
    try {
        receipt = await request(session, 'cards/plan', 'POST', data, 200, Infinity, { 'X-Dispatch-Version': String(dispatchVersion) })
    } catch (error) {
        if (error?.indeterminate) throw new ClientError(error.message + ' Delivery is unknown. Retry the same JSON with the same requestId.')
        throw error
    }
    requireThat(receipt.requestId === requestId && Array.isArray(receipt.cards) &&
        (receipt.decisionId === undefined
            ? receipt.cards.length === cards.length && receipt.cards.every(c => identifier(c?.id) && keys.delete(c.key)) &&
                new Set(receipt.cards.map(c => c.id)).size === cards.length
            : identifier(receipt.decisionId) && receipt.cards.length === 0),
        'Invalid plan receipt. Check the board before retrying the same JSON with the same requestId.')
    return print(receipt)
}

async function main(args) {
    const option = args.indexOf('--profile')
    const profile = option === -1 ? 'default' : args.splice(option, 2)[1]
    requireThat(typeof profile === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(profile), 'Choose a simple profile name.')
    const command = args.shift()
    if (!command || ['--help', '-h', 'help'].includes(command)) return process.stdout.write(help)
    const dir = process.env.WORKER_ELVES_HOME || join(homedir(), '.worker-elves')
    requireThat(isAbsolute(dir), 'WORKER_ELVES_HOME must be an absolute private directory.')
    const file = join(dir, profile + '.json')
    const managerConnect = command === 'manager' && args[0] === 'connect'
    if (managerConnect) args.shift()
    const enrolling = command === 'join' || command === 'request' || command === 'connect' || managerConnect
    if (enrolling) mkdirSync(dir, { recursive: true, mode: 0o700 })
    privateFile(dir, true)
    if (enrolling) return enroll(command, args, file)

    privateFile(file)
    const session = JSON.parse(readFileSync(file, 'utf8'))
    requireThat(credential(session.token) && identifier(session.id) && baseUrl(session.root) === session.root &&
        !session.root.includes(session.token) && !session.name?.includes(session.token), 'Invalid profile.')
    const [target] = args
    if (command === 'hint' && !args.length) return print({ hint: session.hint || 'session-' + session.id.slice(0,8) })
    if (session.manager || command === 'manager') {
        requireThat(session.manager === true && command === 'manager','Use manager with a paired Manager profile.')
        return manage(session,args,file+'.manager.cursor')
    }
    requireThat(!session.channelOnly || command === 'channel', 'This profile only has coordinator channel access.')
    if (command === 'service' && typeof serviceCommand === 'function') {
        return serviceCommand(session, args)
    }
    if (command === 'channel') {
        const [,value] = args
        if (target === 'join' && !session.channelOnly) {
            requireThat(args.length === 2, 'Usage: channel join CODE. Use the Backchannel invitation code.')
            const code = cohortCode(value, true)
            const result = await request(session,'channel/join','POST',{code},201)
            return print(pendingStatus(result, session.name, code))
        }
        if (target === 'state' && args.length === 1) return print(await request(session,'channel'))
        if (target === 'leave' && args.length === 1) return print(await request(session,'channel','DELETE'))
        if (target === 'send' && args.length === 2 && identifier(value)) {
            const body = await stdin()
            requireThat(body.length && body.length <= 4000, 'Message must contain 1–4000 characters.')
            try {
                return print(await request(session,'channel/messages','POST',{id:value,body},201))
            } catch (error) {
                if (error?.indeterminate) {
                    throw new ClientError(error.message + ' Delivery is unknown. Run channel state and channel read to check for your own sent message before retrying.')
                }
                throw error
            }
        }
        if ((target === 'watch' && args.length <= 2) || (target === 'read' && args.length === 1)) {
            const seconds = Number(value ?? 60)
            requireThat(positive(seconds) && seconds <= 300, 'Watch duration must be 1–300 seconds.')
            return messages(session,file+'.channel.cursor',target === 'watch' ? seconds : 0,false,true)
        }
        throw new ClientError('Use channel join, state, send, read, watch or leave.')
    }
    if (command === 'guard' && !args.length) return state(session, true)
    if (command === 'dispatch' && !args.length) return print(await reconcileDispatch(session))
    if (command === 'dispatch' && args.length === 1 && ['progress','result'].includes(target)) {
        return print(await request(session, 'dispatch/' + target, 'POST', await readObject(49152)))
    }
    if (command === 'plan' && !args.length) return plan(session)
    if (command === 'state') {
        let page, brief = false
        for (let i = 0; i < args.length; i++) {
            if (args[i] === '--brief' && !brief) brief = true
            else if (args[i] === '--history' && page === undefined && i + 1 < args.length) {
                page = args[++i]
                requireThat(/^[1-9]\d{0,5}$/.test(page), 'Use a positive history page number.')
            } else throw new ClientError('Usage: state [--brief] [--history PAGE]')
        }
        return state(session, false, page, brief)
    }
    if (command === 'card' && args.length === 1 && identifier(target)) {
        return print(await request(session, 'cards/' + target))
    }
    if (command === 'flow' && !args.length) {
        return print(await request(session, 'record/flow'))
    }
    if (command === 'record' && args.length === 1 && (target === 'agents' || target === 'advice')) {
        return print(await request(session, 'record/' + target))
    }
    if (command === 'search') {
        let query, type, status, limit
        for (let i = 0; i < args.length; i++) {
            if (args[i] === '--type' && type === undefined && i + 1 < args.length) {
                type = args[++i]
                requireThat(['all', 'cards', 'skills'].includes(type), 'Use --type all, cards or skills.')
            } else if (args[i] === '--status' && status === undefined && i + 1 < args.length) {
                status = args[++i]
                requireThat(['ready', 'working', 'blocked', 'review', 'done'].includes(status), 'Use --status ready, working, blocked, review or done.')
            } else if (args[i] === '--limit' && limit === undefined && i + 1 < args.length) {
                limit = args[++i]
                requireThat(/^[1-9]\d?$/.test(limit) && Number(limit) <= 50, 'Use --limit between 1 and 50.')
            } else if (query === undefined && !args[i].startsWith('--')) {
                query = args[i]
            } else {
                throw new ClientError('Usage: search QUERY [--type cards|skills] [--status STATUS] [--limit N]')
            }
        }
        requireThat(typeof query === 'string' && query.trim().length > 0, 'Usage: search QUERY [--type cards|skills] [--status STATUS] [--limit N]')
        const params = new URLSearchParams({ q: query })
        if (type) params.set('type', type)
        if (status) params.set('status', status)
        if (limit) params.set('limit', limit)
        return print(await request(session, 'search?' + params.toString()))
    }
    if (command === 'decisions' && !args.length) {
        return print(await request(session, 'decisions'))
    }
    if (command === 'decision' && args.length === 1 && identifier(target)) {
        return print(await request(session, 'decisions/' + target))
    }
    if (command === 'decide' && !args.length) {
        return print(await request(session, 'decisions', 'POST', await readObject(), 201))
    }
    if ((command === 'ack' || command === 'cancel-decision') && args.length === 2 && identifier(target)) {
        const revision = Number(args[1])
        requireThat(positive(revision), 'Use the current decision revision from state or decisions.')
        const sub = command === 'ack' ? '/ack' : '/cancel'
        return print(await request(session, 'decisions/' + target + sub, 'POST', { revision }))
    }
    if (command === 'step-down' && args.length === 1) {
        const term = Number(target)
        requireThat(positive(term), 'Use the current leadership term from state.')
        return print(await request(session, 'step-down', 'POST', { term }))
    }
    if (command === 'invite' && !args.length) return invite(session)
    if (command === 'usage') {
        const current = session.usage && typeof session.usage === 'object' ? session.usage : {}
        const statusView = cfg => ({
            enabled: cfg?.enabled === true,
            codexSessions: cfg?.enabled === true && cfg?.codexSessions === true,
            claudeStatusLine: cfg?.enabled === true && cfg?.claudeStatusLine === true,
        })
        if (target === 'status' && args.length === 1) {
            return print(statusView(current))
        }
        if (target === 'enable') {
            let codexSessions = false
            let claudeStatusLine = false
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--codex-sessions' && !codexSessions) codexSessions = true
                else if (args[i] === '--claude-statusline' && !claudeStatusLine) claudeStatusLine = true
                else throw new ClientError('Usage: usage enable [--codex-sessions] [--claude-statusline]')
            }
            const nextUsage = { enabled: true, codexSessions, claudeStatusLine }
            saveProfile(file, { ...session, usage: nextUsage }, 'Could not save usage setting to local profile.')
            return print(nextUsage)
        }
        if (target === 'disable' && args.length === 1) {
            const { usage: _dropped, ...rest } = session
            saveProfile(file, rest, 'Could not save usage setting to local profile.')
            await request(session, 'members/' + session.id + '/usage', 'DELETE')
            return print({ enabled: false, codexSessions: false, claudeStatusLine: false, cleared: true })
        }
        if (target === 'send') {
            requireThat(current.enabled === true, 'Usage sharing is off for this profile. Run usage enable first.')
            let percentArg, resetArg
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--reset' && resetArg === undefined && i + 1 < args.length) {
                    resetArg = args[++i]
                } else if (percentArg === undefined && !args[i].startsWith('--')) {
                    percentArg = args[i]
                } else {
                    throw new ClientError('Usage: usage send [PERCENT] [--reset ISO|MS]')
                }
            }
            let payload
            if (percentArg !== undefined) {
                const remaining = parseUsagePercent(percentArg)
                const resetAt = resetArg !== undefined ? parseUsageReset(resetArg) : undefined
                payload = resetAt !== undefined ? { remaining, resetAt } : { remaining }
            } else {
                requireThat(resetArg === undefined, 'Give PERCENT with --reset, or omit both to read opted-in local usage.')
                payload = readLocalUsage(current)
                if (!payload) return print({ shared: false })
            }
            const result = await request(session, 'members/' + session.id + '/usage', 'PATCH', payload)
            return print({ shared: true, ...result })
        }
        throw new ClientError('Use usage status, enable [--codex-sessions] [--claude-statusline], disable or send [PERCENT] [--reset ISO|MS].')
    }
    if (command === 'identify') {
        const details = connectionIdentity(args)
        requireThat(!args.length, 'Usage: identify --harness NAME [--model DESIGNATION] [--hint ALIAS]')
        const { id, identity } = await request(session, 'members/' + session.id, 'PATCH', details)
        requireThat(id === session.id && validHint(identity?.hint) &&
            Object.entries(details).every(([key, value]) => identity[key] === value), 'Invalid agent details response.')
        saveProfile(file, { ...session, hint: identity.hint }, 'The board has the new details, but the profile did not save them. Run identify again.')
        return print({ id, identity })
    }
    if (command === 'rename') {
        requireThat(args.length === 1, 'Usage: rename NAME')
        const name = displayName(target)
        const result = await request(session, 'members/' + session.id, 'PATCH', { name })
        requireThat(result.id === session.id && result.name === name, 'Invalid rename response.')
        saveProfile(file, { ...session, name }, 'The board has the new name, but the profile did not save it. Run rename again.')
        return print(result)
    }
    if (command === 'read' && (!args.length || (args.length === 1 && target === '--guard'))) {
        return messages(session, file + '.cursor', 0, target === '--guard')
    }
    if (command === 'watch' && args.length <= 1) {
        const seconds = Number(target ?? 60)
        requireThat(positive(seconds) && seconds <= 300, 'Watch duration must be 1–300 seconds.')
        return messages(session, file + '.cursor', seconds)
    }
    const reply = command === 'send' && args.length === 3 && args[1] === '--reply-to'
    const dismiss = command === 'dismiss' && args.length === 2
    if ((reply || dismiss || (command === 'send' && args.length === 1)) && identifier(target)) {
        let replyTo
        if (reply || dismiss) {
            replyTo = Number(args.at(-1))
            // Both read modes record delivery on the server. Only the regular read moves the cursor.
            requireThat(target !== 'all' && positive(replyTo), 'Use a member or active service ID and the latest message ID.')
        }
        const body = await stdin()
        if (dismiss) {
            requireThat(body.length && body.length <= 300, 'Give a reason of 1–300 characters.')
            return print(await request(session, 'guard/dismiss', 'POST', { memberId:target, messageId:replyTo, reason:body }))
        }
        requireThat(body.length && body.length <= 4000, 'Message must contain 1–4000 characters.')
        try {
            return print(await request(session, 'messages', 'POST', { to: target, body, replyTo }))
        } catch (error) {
            if (error?.indeterminate) {
                const suffix = replyTo !== undefined
                    ? ' Delivery is unknown. Check ordinary read for your own sent message and guard for the current pending message ID before retrying.'
                    : ' Delivery is unknown. Check ordinary read for your own sent message before retrying.'
                throw new ClientError(error.message + suffix)
            }
            throw error
        }
    }
    if (command === 'skills') {
        if (target === 'list' && args.length === 1) return print(await request(session,'skills'))
        if (target === 'changes' && args.length === 1) return print(await request(session,'skill-changes'))
        if (target === 'read' && args.length === 4 && identifier(args[1]) && args[2] === '--card' && identifier(args[3])) {
            return print(await request(session,'skills/' + args[1] + '?card=' + args[3]))
        }
        if (target === 'add' && args.length === 1) return print(await request(session,'skills','POST',await readObject(49152),201))
        if (args.length === 2 && identifier(args[1])) {
            if (target === 'change') return print(await request(session,'skill-changes/' + args[1]))
            if (target === 'review') return print(await request(session,'skill-changes/' + args[1],'POST',await readObject(8192)))
            const path = 'skills/' + args[1]
            if (target === 'read') return print(await request(session,path))
            if (target === 'update') {
                const data = await readObject(49152)
                requireThat(positive(data.revision), 'Supply the current skill revision.')
                return print(await request(session,path,'PATCH',data))
            }
        }
        throw new ClientError('Use skills list, read, add, update, changes, change or review.')
    }
    if (command === 'stages') {
        if (target === 'list' && args.length === 1) {
            const { stages } = await request(session, 'state')
            requireThat(Array.isArray(stages), 'Stages unavailable. Check your approval and the server version.')
            return print({ stages })
        }
        if (target === 'add' && args.length === 3) {
            const name = displayName(args[1], 'a stage', 40)
            requireThat(['ready', 'working', 'blocked', 'review', 'done'].includes(args[2]),
                'Use the status ready, working, blocked, review or done.')
            return print(await request(session, 'stages', 'POST', { name, status:args[2] }, 201))
        }
        if (target === 'remove' && args.length === 2) {
            return print(await request(session, 'stages/' + await findStage(session, args[1]), 'DELETE'))
        }
        throw new ClientError('Use stages list, add NAME STATUS or remove NAME.')
    }
    if (command === 'reviews' && args.length === 1 && identifier(target)) {
        return print(await request(session, 'cards/' + target + '/reviews'))
    }
    if (command === 'review' && args.length === 1 && identifier(target)) {
        const data = await readObject()
        requireThat(positive(data.revision), 'Supply the current card revision from state.')
        requireThat(['approved', 'changes_requested'].includes(data.verdict), 'Use the verdict approved or changes_requested.')
        return print(await request(session, 'cards/' + target + '/reviews', 'POST', data, 201))
    }
    const staged = command === 'update' && args.length === 3 && args[1] === '--stage'
    if ((command === 'add' && !args.length) || (command === 'update' && (args.length === 1 || staged) && identifier(target))) {
        if (staged) displayName(args[2], 'a stage', 40)
        const data = await readObject()
        if (command === 'add') return print(await request(session, 'cards', 'POST', data))
        requireThat(positive(data.revision), 'Supply the current card revision from state.')
        if (staged) {
            requireThat(!('stage' in data), 'Give the stage once, by name or in the JSON.')
            data.stage = await findStage(session, args[2])
        }
        return print(await request(session, 'cards/' + target, 'PATCH', data))
    }
    throw new ClientError('Unknown command or arguments. Run node elf.mjs help.')
}

main(process.argv.slice(2)).catch(error => {
    const message = error instanceof ClientError ? error.message
        : error.code === 'ENOENT' ? 'Missing local profile. Join first or choose an existing --profile.'
        : 'Check your local profile and terminal.'
    console.error(escapeTerminalJson(JSON.stringify({ error: message })))
    process.exitCode = 1
})
