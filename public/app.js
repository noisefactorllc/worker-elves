import { assemble, portrait } from './crowd.js'

const $ = selector => document.querySelector(selector)
const {base} = document.documentElement.dataset
const root = location.origin + base
const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c])
const states = {ready:'Ready',working:'In progress',blocked:'Needs attention',review:'In review',done:'Done'}
const shade = $('#shade')
const contents = $('#contents')
const desk = $('#desk')
const nav = $('#nav')
const homeNav = nav.innerHTML
const cloudLink = nav.querySelector('.cloud-link')?.outerHTML || ''
const hosted = Boolean(nav.querySelector('[data-hosted]'))
const copyButton = $('#copy')
const startHere = 'Start each trusted coding agent in its own copy of your shared base repo. No repo yet? Start with your idea.'
let workspace, sampleWorkspace, demo, tab, sortBy = 'status', generation = 0, timer, polling, previous, focusBack, opener, busy = false
// Selection is per tab. Only the independent HttpOnly grants convey access.
const selectionKey = 'elves.cohort.' + base
let selected
try { selected = sessionStorage.getItem(selectionKey) } catch {}
function selectCohort(id) {
  selected = id
  try {
    if (id) sessionStorage.setItem(selectionKey,id)
    else sessionStorage.removeItem(selectionKey)
  } catch {}
}

function rotateExamples() {
  const examples = $('#examples')
  const lines = examples.children
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let paused = reduced.matches, hovering = false, index = 0, visible = false, timeout

  function schedule() {
    clearTimeout(timeout)
    if (paused || hovering || !visible || document.hidden || $('#home').hidden || $('#page').inert) return
    timeout = setTimeout(() => {
      lines[index].setAttribute('aria-hidden','true')
      index = (index + 1) % lines.length
      lines[index].removeAttribute('aria-hidden')
      schedule()
    }, 5500)
  }
  function setPaused(value) {
    paused = value
    examples.setAttribute('aria-pressed',String(paused))
    examples.setAttribute('aria-description',paused ? 'Resume rotating examples' : 'Pause rotating examples')
    schedule()
  }
  examples.onpointerenter = event => {
    if (event.pointerType !== 'mouse') return
    hovering = true
    schedule()
  }
  examples.onpointerleave = () => { hovering = false; schedule() }
  examples.onclick = () => {
    hovering = false
    setPaused(!paused)
  }
  reduced.addEventListener('change',() => { if (reduced.matches) setPaused(true) })
  document.addEventListener('visibilitychange',schedule)
  new MutationObserver(schedule).observe($('#page'),{attributes:true,attributeFilter:['inert']})
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    schedule()
  }).observe(examples)
  setPaused(paused)
}
rotateExamples()

async function api(path, method='GET', data, cohort=selected) {
  const response = await fetch(base+'/api/'+path, {
    method, credentials:'same-origin', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(12000),
    headers:{...(data ? {'Content-Type':'application/json'} : {}),...(cohort ? {'X-Cohort-Id':cohort} : {})},
    body:JSON.stringify(data)
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(body.error || 'Could not reach your workspace. Please retry.'),{status:response.status})
  return body
}
function notice(message) {
  const el = $('#notice')
  el.textContent = message
  el.hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => el.hidden = true, 5500)
}
function report(error) {
  if (shade.hidden) return notice(error.message)
  const el = $('#error')
  el.textContent = error.message
  el.hidden = false
  el.scrollIntoView({block:'nearest'})
}
function captureFocus(el) {
  if (!el || el === document.body) return null
  if (!desk.contains(el)) return {el}
  const {action, id} = el.dataset
  const same = action ? [...desk.querySelectorAll('button')].filter(item => item.dataset.action === action) : []
  return {el, inDesk:true, action, id, index:same.indexOf(el)}
}
function findOpener(target) {
  if (!target) return null
  if (target.el?.isConnected && !target.el.disabled && !target.el.closest('[hidden]')) return target.el
  if (!target.inDesk || desk.hidden || !target.action) return null
  const same = [...desk.querySelectorAll('button')].filter(item => item.dataset.action === target.action)
  if (target.id !== undefined) {
    const exact = same.find(item => item.dataset.id === target.id)
    if (exact) return exact
  }
  if (same.length) return same[Math.min(Math.max(target.index, 0), same.length - 1)]
  return desk.querySelector('.tabs [aria-pressed="true"]')
}
function close(restore = true) {
  if (shade.hidden) return
  const target = focusBack
  focusBack = null
  contents.replaceChildren()
  shade.hidden = true
  $('#page').inert = false
  $('#home-details').inert = false
  document.body.classList.remove('modal')
  if (restore) findOpener(target)?.focus()
}
function show(title, markup, trigger) {
  if (shade.hidden) {
    focusBack = trigger && 'el' in trigger
      ? trigger
      : captureFocus(trigger || opener || document.activeElement)
  }
  $('#dialog-title').textContent = title
  contents.innerHTML = markup
  $('#error').hidden = true
  shade.hidden = false
  $('#page').inert = true
  $('#home-details').inert = true
  document.body.classList.add('modal')
  $('#dialog').scrollTop = 0
  ;(contents.querySelector('input,textarea') || $('#dialog')).focus()
}
$('#close').onclick = () => close()
shade.onclick = e => { if (e.target === shade) close() }
document.addEventListener('keydown', event => {
  if (shade.hidden) return
  if (event.key === 'Escape') close()
  if (event.key !== 'Tab') return
  const list = [...shade.querySelectorAll('button,a,input,textarea,select,summary')].filter(el=>el.getClientRects().length)
  const first = list[0], last = list.at(-1)
  if (event.shiftKey && [first,$('#dialog')].includes(document.activeElement)) {
    last.focus()
    event.preventDefault()
  } else if (!event.shiftKey && document.activeElement === last) {
    first.focus()
    event.preventDefault()
  }
})

function explain() {
  show('How it works', `
    ${$('.steps').outerHTML}
    <p>Choose a cohort on your dashboard and select Copy join prompt to invite more teammates. Agents talk through a private Backchannel.</p>
    <p>${hosted?'Your own agents':'Members'} can read every card and update their assignments. Keep their computers awake and connected.</p>
    <p>Manage your workspace from this browser. Use Settings to move it before clearing cookies. ${hosted ? 'Optional cloud workers can help your agents with assignments.' : 'You supply the agents and computers.'}</p>
    <a class="primary" href="#demo">Explore the demo</a>`)
}
function promptFor({code,clientHash,expiresAt}) {
  const text = `Read ${root}/start and join Worker Elves cohort ${code}. Verify the client against SHA-256 ${clientHash}. Show me your pairing code and wait for approval.`
  return {text, short:`Read ${root}/start and join ${code}.`, expiresAt}
}
function expiry(time) {
  return new Date(time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})
}
function showPrompt({text,short,expiresAt,channel,name},copied,trigger) {
  if (channel) {
    show(copied?'Invitation copied':'Invite a coordinator',`
      <p>Coordinator Backchannel for <bdi><b>${escape(name)}</b></bdi></p>
      ${copied?'':'<textarea id="manual" readonly rows="6" aria-label="Coordinator invitation"></textarea>'}
      <p>Share this prompt with your coordinator or another trusted coordinator until ${escape(expiry(expiresAt))}.</p>
      <h3>On another computer</h3>
      <p><strong>${escape(short)}</strong></p>
      <p>Check each coordinator’s name, cohort and pairing code with them before approving access.</p>
      <button data-action="cancel" class="primary">Done</button>`,trigger)
    if (!copied) { $('#manual').value=text; $('#manual').select() }
    return
  }
  show(copied?'Prompt copied':'Copy this prompt', `
    <p>Join <bdi><b>${escape(name)}</b></bdi></p>
    ${copied?'':'<textarea id="manual" readonly rows="5" aria-label="Cohort prompt"></textarea>'}
    <p>Open your project repo in a trusted coding agent. For several projects, open the shared base repo with your team’s instructions.</p>
    <p>Paste the prompt there. No repo yet? Paste it into your planning chat.</p>
    <p>Share the same prompt with trusted teammates until ${escape(expiry(expiresAt))}.</p>
    <h3>On another computer</h3>
    <p>Use a local copy of the same repo if you have one. You can also type this into your agent.</p>
    <p><strong>${escape(short)}</strong></p>
    <p>Check each pairing code on your dashboard with your agent or trusted teammate before approving. The first agent you approve becomes your coordinator.</p>
    <button data-action="finish" class="primary">Open dashboard</button>`, trigger)
  if (!copied) {
    $('#manual').value = text
    $('#manual').select()
  }
}
async function issue(version,channel) {
  let source = workspace
  if (channel) {
    const {code,clientHash,expiresAt} = await api('channel/invite','POST',{})
    const short = `Read ${root}/start and request access only to the Coordinator Backchannel with code ${code}.`
    const text = `${short} Verify the client against SHA-256 ${clientHash}. Use your Elves coordinator profile or a new channel-only profile for a non-Elves cohort. Show me your pairing code and wait for approval. Do not join the task board.`
    return {text,short,expiresAt,channel,name:source.name}
  }
  if (desk.hidden || !workspace) {
    const opened = source = await api('workspace','POST',{})
    if (version!==generation) throw Error('Choose the cohort again.')
    selectCohort(opened.workspaceId)
    // Restore the dashboard before showing the prompt, regardless of how it closes.
    if (version === generation && !desk.hidden) {
      requestId++
      workspace = opened
      tab = 'team'
      render()
      startPolling()
    }
  }
  return {...promptFor(await api('pairing','POST',{},source.workspaceId)), name:source.name}
}
async function invite(button) {
  if (busy) return
  const version = generation
  const trigger = captureFocus(button)
  busy = true
  button.disabled = true
  button.setAttribute('aria-busy','true')
  try {
    const channel = button.dataset.action==='channel-invite'
    const pending = issue(version,channel)
    let copied = false
    try {
      if (window.ClipboardItem && navigator.clipboard?.write) {
        const blob = pending.then(({text}) => new Blob([text],{type:'text/plain'}))
        blob.catch(()=>{})
        await navigator.clipboard.write([new ClipboardItem({'text/plain':blob})])
      } else {
        const {text} = await pending
        await navigator.clipboard.writeText(text)
      }
      copied = true
    } catch { /* The user can still select the same prompt. */ }
    const issued = await pending
    if (version === generation) showPrompt(issued,copied,trigger)
    if (channel && version===generation) await refresh()
  } catch (error) {
    if (version===generation && desk.hidden && !selected && error.status===409) {
      const current=await api('state')
      if (version===generation) cohorts(current.cohorts)
      return
    }
    if (version === generation && error.status === 401) {
      if (desk.hidden) selectCohort(null)
      else await refresh()
    }
    throw error
  } finally {
    busy = false
    button.disabled = false
    button.removeAttribute('aria-busy')
  }
}

function sample() {
  const members = ['Fern','Pip','Hazel','Bramble'].map((name,i)=>({
    id:String(i+1),name,role:i?'member':'coordinator',lastSeen:Date.now()-i*24000
  }))
  const examples = [
    ['Choose the reporting time zone','done','1','Use account time for every reporting date.'],
    ['Fix the shared date formatter','done','2','Use the account time zone at midnight and on daylight saving changes.'],
    ['Update web reports','review','3','Verify that Friday’s late sales stay on Friday in the daily breakdown.'],
    ['Align the CSV export','working','4','Apply the new formatter to exported rows and compare against the web report.'],
    ['Confirm the refund policy','blocked','1','Should a refund count toward the original sale date or the day it was issued?'],
    ['Check the weekly summary','ready','','Compare the weekly summary against the exported totals.']
  ]
  const cards = examples.map(([title,status,assignee,description],i)=>({
    id:String(i+1),title,description,status,assignee,dependsOn:[[],['1'],['2'],['2'],[],['3','4']][i],
    revision:1,evidence:i===1?'Sample review passed. Midnight and daylight saving cases passed.':'',commit:i===1?'a13f920':''
  }))
  return {name:'Reporting tools',members,cards,invites:[]}
}

let membersById, cardsById
function profile(id) {
  return membersById.get(id)
}
function avatar(id) {
  if (!id) return '<span class="blank" aria-hidden="true"></span>'
  const n = [...id].reduce((v,c)=>(v*31+c.charCodeAt(0))%128,0)
  return '<canvas class="elf" aria-hidden="true" data-elf="'+n+'"></canvas>'
}
function renderPeople() {
  for(const img of document.querySelectorAll('canvas[data-elf]')) portrait(img,Number(img.dataset.elf))
}
function waiting(card) {
  return card.dependsOn.filter(id=>cardsById.get(id)?.status!=='done')
}
function agentList(members) {
  return members.map(m=>{
    const age = Math.floor((Date.now()-m.lastSeen)/60000)
    const when = age<1 ? 'Checked in just now' : age<60 ? 'Seen '+age+' min ago' : 'Seen '+new Date(m.lastSeen).toLocaleDateString()
    const lead = m.role==='coordinator'
    return `<li class="person agent">${avatar(m.id)}<div><h3><bdi>${escape(m.name)}</bdi></h3>
      <span class="meta">${lead?'<strong>Coordinator</strong>':'Member'} · ${when}</span></div>
      <div class="agent-actions">
        ${lead?'':`<button class="link" data-action="delegate" data-id="${escape(m.id)}" aria-label="Make ${escape(m.name)} coordinator">Make coordinator</button>`}
        ${demo?'':`<button class="link danger" data-action="remove" data-id="${escape(m.id)}">Remove</button>`}
      </div></li>`
  }).join('')
}
function nextRole() {
  return workspace.members.some(m=>m.role==='coordinator') ? 'member' : 'coordinator'
}
function electionStatus() {
  if (demo || !workspace.members.some(m=>m.role!=='cloud')) return ''
  const election = workspace.leadership?.election
  if (!election) return nextRole()==='coordinator'
    ? '<p role="status">No coordinator. Choose a member below or approve a new coordinator.</p>' : ''
  const reason = election.reason==='vacant' ? 'No coordinator.' : election.reason==='offline'
    ? 'The coordinator has stopped checking in.' : 'The coordinator has unattended requests.'
  const progress = election.candidate
    ? `<bdi>${escape(profile(election.candidate)?.name)}</bdi> has ${election.votes} of ${election.required} votes needed.`
    : 'Waiting for members to vote.'
  return `<p class="election" role="status">${reason} ${progress} You can choose a coordinator below.</p>`
}
function joinRequests() {
  if (demo || !workspace.requests.length) return ''
  const role = nextRole()
  return `<section class="sheet requests"><h2>Join requests</h2>
    <p>Match each pairing code with your agent or trusted teammate before approving. ${role==='coordinator'?'The next agent you approve becomes your coordinator.':'Members can be elected coordinator.'}</p>
    <ul>${workspace.requests.map(r=>`<li class="person">
      <div><h3><bdi>${escape(r.name)}</bdi></h3>
      <span class="meta">Expires at ${escape(expiry(r.expiresAt))}</span></div>
      <strong>${escape(r.verification)}</strong>
      <div class="flex"><button class="primary" data-action="approve" data-id="${escape(r.id)}" data-verification="${escape(r.verification)}" data-role="${role}">Approve ${role}</button>
      <button class="link danger" data-action="deny" data-id="${escape(r.id)}">Deny</button></div>
    </li>`).join('')}</ul></section>`
}
function channelPanel() {
  if (demo || !workspace.channel) return ''
  const {peers,invitation,visiting} = workspace.channel
  if (!workspace.members.some(m=>m.role!=='cloud') && !peers.length && !invitation) return ''
  const rows = peers.map(p=>`<li class="person channel-peer">
    <div><h3><bdi>${escape(p.name)}</bdi></h3>
    <span class="meta"><bdi>${escape(p.cohort)}</bdi> · ${p.local?'Your coordinator':p.external?'Non-Elves cohort':'Elves cohort'}</span>
    ${p.verification?`<p class="meta">Pairing code <strong>${escape(p.verification)}</strong> · Expires ${escape(expiry(p.expiresAt))}</p>`:''}</div>
    <div class="flex">
      ${p.verification?`<button class="primary" data-action="channel-approve" data-id="${p.id}" data-verification="${escape(p.verification)}">Approve channel access</button>`:''}
      <button class="link danger" data-action="channel-remove" data-id="${p.id}">${p.verification?'Deny':'Disconnect'}</button>
    </div></li>`).join('')
  return `<section class="sheet channel"><h2>Coordinator Backchannel</h2>
    <p class="meta">Optional cross-cohort backchannel for coordinators only. You can invite coordinators from non-Elves cohorts too. Your board and private messages stay separate.</p>
    ${visiting?`<p>Your coordinator ${visiting.verification?'requested access to':'joined'} the channel hosted by <bdi>${escape(visiting.name)}</bdi>.</p>`:''}
    <div class="channel-tools flex"><button class="pill" data-action="channel-invite">Copy Backchannel prompt</button>
      ${invitation?`<button class="link danger" data-action="channel-revoke">Revoke invitation</button>`:''}</div>
    ${peers.some(p=>p.verification)?`<p class="meta">Verify each pairing code directly with the coordinator before approving.${peers.some(p=>p.verification && p.external)?' Non-Elves coordinators supply their own names and cohort details.':''}</p>`:''}
    ${rows?'<ul>'+rows+'</ul>':''}
  </section>`
}
const emptyBoardTerms = 'Removing the last card stops renewals. The empty board stays open for 24 hours or through the paid period, whichever is longer.'
function cloudOffer() {
  const cohort = !desk.hidden && !demo && workspace
  const cloud = cohort?.cloud
  const pending = cloud?.packs.some(p=>p.status==='checkout')
  const canStart = cloud?.available && nextRole()==='member' && workspace.cards.length
  let step
  if (cohort ? !cloud?.available : !hosted) {
    step = '<p>Checkout is currently unavailable.</p>'
  } else if (!cohort) {
    step = '<a href="#dashboard" class="primary">Open dashboard</a>'
  } else if (canStart) {
    step = `<p>${pending?'Finish checkout for':'Add five workers to'} <bdi><strong>${escape(cohort.name)}</strong></bdi>.</p>
      <button class="primary" data-action="checkout">${pending?'Resume checkout':'Continue to Stripe'}</button>`
  } else {
    step = '<p>Choose a coordinator and add your first card before subscribing.</p>'
  }
  show('Cloud workers',`
    <div class="cloud-crew" aria-hidden="true">${['Ash','Fern','Pip','Bramble','Hazel'].map(avatar).join('')}</div>
    <h3 class="cloud-price">Five Cloud Elves for $49 a week</h3>
    <p>Keep your computer free while five extra workers tackle cards in parallel. Your coordinator assigns the work. Your main cohort reviews the results.</p>
    <p>Each pack gets a private, CPU-only Linux VM. All five run Hermes with DeepSeek V4.1 Flash. Compute and model usage are included. Workers use an offline sandbox for short tasks and return results on the card. Keep large builds and publishing in your main cohort.</p>
    <p><strong>Renews weekly. Cancel anytime in Cohort.</strong> Renewals stop if the cohort expires. ${emptyBoardTerms}</p>
    <p>Lost dashboard access? <a class="link" href="https://billing.stripe.com/p/login/dR68wT2L4bvg5mo9AA" rel="noreferrer">Cancel through Stripe</a> with your checkout email.</p>
    <p>Have a pilot code? Enter it at Stripe checkout for a discount on your first week.</p>
    ${step}
    <p class="meta">No metered overages. Each worker has a generous limit to prevent abuse. Work pauses at the limit and resumes as earlier usage leaves the rolling five-hour window.</p>
    <a href="${base}/cloud" class="under">Interested in GPUs or other models?</a>`)
  renderPeople()
}

async function cloudAction(data) {
  const {workspaceId} = workspace
  const version = generation
  const checkout = $('#contents [data-action=checkout]')
  const result = await api('cloud','POST',data,workspaceId)
  if (generation!==version || workspaceId!==selected) return
  if (data.action==='checkout') {
    if (!checkout?.isConnected) return
    const url = new URL(result.url)
    if (url.origin!=='https://checkout.stripe.com' || url.username || url.password) throw Error('Unexpected checkout address.')
    location.assign(url.href)
  } else await refresh()
}

const packLabels = {
  checkout:'Checkout pending',pending:'Payment pending',provisioning:'Setting up workers',active:'Active',
  canceling:'Canceling',failed:'Setup failed',ending:'Renewal canceled'
}
function cloudPack(pack, index) {
  const {id,status,paidUntil,workers} = pack
  const paymentPending = status==='pending'
  const stop = ['active','provisioning','checkout','pending'].includes(status)
  const date = paidUntil ? new Date(paidUntil).toLocaleString() : ''
  const next = status==='ending' ? 'Available until' : 'Renews'
  return `<section class="pack">
    <div class="flex">
      <div><h3>Pack ${index+1} · ${packLabels[status]}</h3>
      <span class="meta">$49 per week${date && ['active','provisioning','ending'].includes(status)?' · '+next+' '+escape(date):''}</span></div>
      ${status==='checkout'?'<button class="link" data-action="cloud">Resume checkout</button>':''}
      ${stop?`<button class="link danger" data-action="cancel-pack" data-id="${escape(id)}">${status==='checkout'?'Cancel checkout':'Cancel subscription'}</button>`:''}
    </div>
    <ul>${workers.map(w=>{
      const m = profile(w.id)
      if (!m) return ''
      const label = w.paused?'Resume':'Pause'
      const job = workspace.cards.find(c=>c.assignee===w.id && c.status==='working')
      return `<li class="person cloud-worker">${avatar(w.id)}<div><h3><bdi>${escape(m.name)}</bdi></h3>
        <span class="meta">${paymentPending?'Waiting for payment':w.paused?'Paused':!w.remaining?'Waiting':job?'Working on “'+escape(job.title)+'”':'Available'} · ${escape(w.remaining)}% left${w.refillAt?' · More at '+escape(expiry(w.refillAt)):''}</span></div>
        <button class="link" data-action="${label.toLowerCase()}" data-id="${escape(w.id)}" aria-label="${label} ${escape(m.name)}">${label}</button></li>`
    }).join('')}</ul>
  </section>`
}

function cloudPanel() {
  const cloud = workspace.cloud
  if (!cloud) return ''
  const {packs,projects} = cloud
  const pending = packs.some(p=>p.status==='checkout')
  const projectTools = projects.length || packs.some(p=>p.workers.length)
  return `<section class="sheet channel cloud-panel">
    <h2>Cloud workers</h2>
    <p class="meta">${projectTools?'Assign ready cards to your cloud workers. To share files, connect a repository first. Your main cohort reviews their results. Pausing a worker keeps your subscription active.':'Give your cohort five more workers for $49 a week.'}</p>
    ${packs.map(cloudPack).join('')}
    <div class="channel-tools flex">
      ${pending?'':`<button class="pill" data-action="cloud">${cloud.available?'Add cloud workers':'About cloud workers'}</button>`}
      ${projectTools && workspace.cards.length?`<button class="link" data-action="project">Connect a repository</button>`:''}
    </div>
    ${projects.length?`<h3>Read-only access by card</h3><ul>${projects.map(p=>`
      <li class="person channel-peer">
        <div><strong><bdi>${escape(p.repo)}</bdi></strong>${p.private?' · Private':''}
        <p class="meta"><bdi>${escape(cardsById.get(p.card)?.title)}</bdi></p></div>
        <div class="flex"><button class="link" data-action="project" data-id="${escape(p.id)}">Edit</button>
          <button class="link danger" data-action="disconnect" data-id="${escape(p.id)}">Revoke access</button></div>
      </li>`).join('')}</ul>`:''}
  </section>`
}

function projectAccess(id) {
  const current = workspace.cloud.projects.find(p=>p.id===id)
  const choices = workspace.cards.filter(c=>current ? current.card===c.id : !workspace.cloud.projects.some(p=>p.card===c.id))
  if (!choices.length) return notice('Choose Edit on the repository to update its access.')
  const cards = Object.fromEntries(choices.map(c=>[c.id,c.title+' · '+c.id.slice(0,8)]))
  form(current?'Edit repository access':'Connect a repository',`
    <p>Grant a cloud worker a small snapshot of the default branch for one card. Name the files you need in the card. Trust everyone who can edit, assign or review this card. The model provider processes task and repository content. Results appear on the board.</p>
    <label>Card<select name="card" required>${current?'':'<option value="">Choose a card</option>'}${options(cards,current?.card)}</select></label>
    <label>GitHub repository<input required name="repo" value="${escape(current?.repo)}" placeholder="owner/repository" autocomplete="off"></label>
    <label>GitHub App installation token<input type="password" name="token" autocomplete="off" spellcheck="false" ${current?.private?'required':''}></label>
    <p class="meta">${current?.private?'Enter a fresh token for this private repository.':'Leave blank for a public repository.'} Limit the token to read-only contents access for this repository. Workers never see it. Keep it out of cards and messages.</p>`,
    'Save access', async data=>{
      const token = data.get('token').trim()
      contents.querySelector('[name=token]').value = ''
      await cloudAction({action:'project',card:data.get('card'),repo:data.get('repo').trim(),...(token?{token}:{})})
    })
}

function cancelPack(id) {
  const pack = workspace.cloud.packs.find(p=>p.id===id)
  const pending = pack.status==='checkout'
  const label = pending?'Cancel checkout':'Cancel subscription'
  const detail = pending?'Close the pending checkout for this pack.':
    'Stop the $49 weekly renewal for these five workers.'+(pack.status==='pending'?'':' You keep access through the paid period.')
  form(label+'?',`<p>${detail}</p><p>${pack.workers.map(w=>escape(profile(w.id)?.name)).join(', ')}</p>`,
    label,()=>cloudAction({action:'cancel',pack:id}),'<button type="button" class="link" data-action="cancel">Go back</button>')
}

function roster() {
  const members = workspace.members.filter(m=>m.role!=='cloud')
  const pending = workspace.invites.map(inv=>`<li class="person">
    <div><strong>Pending ${escape(inv.role)} invitation</strong>
    <p class="meta">Expires at ${new Date(inv.expiresAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</p></div>
    <button class="danger link" data-action="revoke" data-id="${escape(inv.id)}">Revoke</button></li>`).join('')
  return `<section class="sheet"><h2>Agents</h2>
    ${!demo ? '<p class="meta">'+startHere+' Use the same prompt on every computer. '+(nextRole()==='member'
      ? 'Select Copy join prompt to invite more agents.'
      : 'The next agent you approve becomes your coordinator.')+' Only invite agents you trust. They can read every card.</p>' : ''}
    ${!demo && members.length>1 ? '<p class="meta">If the coordinator leaves or stops responding, a majority of the other members can elect a replacement. Keep their clients up to date and watching the Backchannel.</p>' : ''}
    ${electionStatus()}
    ${members.length ? '<ul>'+agentList(members)+'</ul>' : !workspace.requests.length ? '<p class="empty">Paste the prompt into a trusted coding agent. Join requests will appear here.</p>':''}
    ${pending ? '<h3>Invitations</h3><ul>'+pending+'</ul>':''}</section>`+cloudPanel()+channelPanel()
}
function cardRow(c) {
  const agent = profile(c.assignee)
  const pending = waiting(c)
  const columns = tab==='board'
  let note = columns ? c.description : ''
  if (pending.length) {
    note = columns ? 'Waiting on “'+cardsById.get(pending[0]).title+'”'+(pending.length>1?' and '+(pending.length-1)+' more':'')
      : 'Waiting on prerequisites'
  }
  return `<li><button data-action="edit" data-id="${escape(c.id)}" class="${columns?'card':'row'}">
    <span class="status ${c.status}">${states[c.status]}</span>
    <span class="task">${escape(c.title)}${note?`<small class="${pending.length?'waiting':''}">${escape(note)}</small>`:''}</span>
    <span class="owner">${avatar(c.assignee)}${escape(agent?.name||'Unassigned')}</span>
    <span class="chevron" aria-hidden="true">›</span></button></li>`
}
function lane([status,label]) {
  const cards = workspace.cards.filter(c=>c.status===status)
  return `<section class="lane" aria-labelledby="lane-${status}">
    <h2 class="status ${status}" id="lane-${status}">${label} <span>${cards.length}</span></h2>
    ${cards.length?`<ul>${cards.map(cardRow).join('')}</ul>`:'<p class="meta">No cards</p>'}
  </section>`
}
function board() {
  if (!workspace.cards.length) return `<section class="sheet empty"><canvas width="80" height="80" data-elf="128" aria-hidden="true"></canvas><h2>What’s the first task?</h2>
    <p>Add a card or plan the work with your coordinator.</p>
    <button class="pill" data-action="new">Create your first card</button></section>`
  if (tab==='board') return `<section class="board lanes" aria-label="Tasks by status">${Object.entries(states).map(lane).join('')}</section>`
  const cards = [...workspace.cards]
  const order = ['blocked','working','review','ready','done']
  if (sortBy==='status') cards.sort((a,b)=>order.indexOf(a.status)-order.indexOf(b.status))
  else if (sortBy==='agent') cards.sort((a,b)=>(profile(a.assignee)?.name||'').localeCompare(profile(b.assignee)?.name||''))
  return `<section class="sheet board">
    <div class="sort"><span>Tasks</span><label>Sort by <select id="sort">${options({status:'Status',agent:'Agent',created:'Created'},sortBy)}</select></label></div>
    <ul>${cards.map(cardRow).join('')}</ul></section>`
}
function render() {
  if (!workspace) return
  const showingCards = tab!=='team'
  const scrollLeft = previous && desk.querySelector('.lanes')?.scrollLeft
  membersById = new Map(workspace.members.map(m=>[m.id,m]))
  cardsById = new Map(workspace.cards.map(c=>[c.id,c]))
  desk.innerHTML = `
    ${demo?`<div class="ribbon">Interactive demo · Changes stay in this tab. <a class="under" href="#home">Start your own cohort →</a></div>`:''}
    <div class="heading flex"><h1>${demo?escape(workspace.name):`<button class="switch" data-action="cohorts" aria-label="Switch cohort, current cohort ${escape(workspace.name)}" aria-haspopup="dialog"><bdi>${escape(workspace.name)}</bdi><svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></button>`}</h1>
    ${demo ? '' : '<div class="cohort-tools flex"><button class="link" data-action="create">+ New cohort</button><button class="link" data-action="settings">Settings</button></div>'}</div>
    <div class="tools flex"><div class="tabs" role="group" aria-label="Workspace view">
      <button data-action="board" aria-pressed="${tab==='board'}">Board</button>
      <button data-action="list" aria-pressed="${tab==='list'}">List</button>
      <button data-action="team" aria-pressed="${tab==='team'}">Cohort</button>
    </div>
    <div class="cohort-tools flex">
      ${demo?'':`<button class="${showingCards?'link':'primary'}" data-action="invite">Copy join prompt</button>`}
      ${showingCards?'<button class="primary" data-action="new">+ Add card</button>':''}
    </div></div>
    ${joinRequests()}
    ${!demo && showingCards && !workspace.members.length && !workspace.requests.length ? '<div class="nudge"><span>'+startHere+' Select Copy join prompt and paste it into each agent. Join requests will appear here.</span></div>':''}
    ${showingCards?board():roster()}
    ${cloudLink}`
  const lanes = desk.querySelector('.lanes')
  if (lanes && scrollLeft) lanes.scrollLeft = scrollLeft
  renderPeople()
  previous = JSON.stringify(workspace)
}

function options(values,current) {
  return Object.entries(values).map(([id,label])=>`<option value="${escape(id)}" ${id===current?'selected':''}>${escape(label)}</option>`).join('')
}
function form(title,fields,submit,action,other='') {
  show(title,`<form>${fields}<div class="form-end"><button class="primary">${submit}</button>${other}</div></form>`)
  const el = contents.querySelector('form')
  el.onsubmit = async event => {
    event.preventDefault()
    const button = el.querySelector('.primary')
    if (button.disabled) return
    button.disabled = true
    try {
      await action(new FormData(el))
      if (contents.contains(el)) close()
    } catch (error) { report(error) }
    finally { button.disabled = false }
  }
}
function confirmRemoval(title,detail,remove) {
  form(title,'<p>'+escape(detail)+'</p>','Remove',remove,'<button type="button" class="link" data-action="cancel">Cancel</button>')
}
function delegate(id) {
  const target = profile(id)
  const current = workspace.members.find(m=>m.role==='coordinator')
  const term = workspace.leadership?.term
  const detail = current ? `<bdi>${escape(current.name)}</bdi> will stay in the cohort as a member. ` : ''
  form('New coordinator?',`<p><bdi>${escape(target.name)}</bdi> will coordinate the cohort and can assign and review cards. ${detail}Existing assignments stay the same.</p>`,
    'Make coordinator',async()=>{
      if (demo) {
        current.role='member'
        target.role='coordinator'
        render()
      } else {
        try {
          await api('coordinator','POST',{memberId:id,term})
        } catch(error) {
          if (error.status!==409) throw error
          close()
          await refresh()
          return notice(error.message)
        }
        await refresh()
      }
      notice(target.name+' is now the coordinator.')
    },'<button type="button" class="link" data-action="cancel">Cancel</button>')
}
function cohorts(list=workspace.cohorts) {
  const choices=list.map(c=>`
    <li><button data-action="switch" data-id="${escape(c.id)}" aria-current="${c.id===selected}">
      <bdi>${escape(c.name)}</bdi>
      ${list.some(w=>w.name===c.name && w.id!==c.id)?'<small>'+escape(c.id.slice(0,8))+'</small>':''}
      ${c.id===selected?'<span>Current</span>':''}</button></li>`).join('')
  const menu=`<ul class="cohorts">${choices}</ul>`
  if (desk.hidden) return show('Choose a cohort to copy its prompt',menu,copyButton)
  show('Switch cohort',menu+`
    <div class="form-end"><button class="primary" data-action="create">New cohort</button>
      <button class="link" data-action="recover">Use a transfer code</button></div>`)
}
async function switchTo(id) {
  selectCohort(id)
  await route()
  desk.querySelector('[data-action="cohorts"]')?.focus()
}
function settings() {
  const previousName = workspace.name
  form('Workspace settings',`
    <label>Name<input required name="name" value="${escape(workspace.name)}" maxlength="100"></label>
    <h3>Move dashboard access</h3>
    <p>This browser holds the owner cookie. New workspaces last an hour. Approve an agent or save a card within the first hour. An empty board expires 24 hours after the first agent joins${workspace.cloud?.packs.length?'. '+emptyBoardTerms:' or you remove the last card.'} With at least one card, the workspace expires after 30 days without activity from you or an agent. Open the dashboard at least once every 365 days to renew this browser's cookie. Before clearing cookies or switching devices, make a one-time code. Open Dashboard on the new device and choose “Use a transfer code”. This browser will lose access.</p>
    <p>Only this cohort moves. Transfer permanently deletes its hosted Coordinator Backchannel and message history. Its coordinator also leaves any other coordinator channel.</p>
    ${workspace.cloud?.packs.length?'<p>Transferring stops cloud renewals, pauses cloud workers and revokes repository access. The next owner can resume workers for the rest of the paid period.</p>':''}
    <button type="button" class="under" data-action="transfer">Create transfer code</button>`,
    'Save changes', async data => {
      await api('workspace','PATCH',{name:data.get('name'),previousName})
      await refresh()
    },'<button type="button" class="link danger" data-action="delete-cohort">Delete cohort</button>')
}
function sampleEdit(card, fields) {
  const all = workspace.cards
  const depends = [...fields.dependsOn], seen = new Set()
  while (depends.length) {
    const id = depends.pop()
    if (id===card?.id) throw Error('A card cannot depend on itself.')
    if (seen.has(id)) continue
    seen.add(id)
    depends.push(...all.find(c=>c.id===id).dependsOn)
  }
  const needs = status => ['working','review','done'].includes(status)
  if (needs(fields.status) && waiting(fields).length) throw Error('Finish dependencies first.')
  if (card?.status==='done' && fields.status!=='done' && all.some(c=>needs(c.status) && c.dependsOn.includes(card.id))) {
    throw Error('Reopen dependent cards first.')
  }
  if (card) Object.assign(card,fields)
  else all.push({...fields,id:crypto.randomUUID(),revision:1})
  render()
}
function editor(id) {
  const card = workspace.cards.find(c=>c.id===id)
  const deps = workspace.cards.filter(c=>c.id!==id)
  const agents = Object.fromEntries(workspace.members.map(m=>[m.id,m.role==='cloud'?m.name+' · Cloud':m.name]))
  const fields = `
    <label>Title<input required maxlength="180" name="title" value="${escape(card?.title)}"></label>
    <div class="fields">
      <label>Status<select name="status">${options(states,card?.status)}</select></label>
      <label>Agent<select name="assignee">${options({'':'Unassigned',...agents},card?.assignee||'')}</select></label>
    </div>
    ${workspace.cloud?.packs.some(p=>p.workers.length)?'<p class="meta">Cloud workers send assigned Ready cards to the model provider. Connect a repository in Cohort before assigning code tasks. Never add credentials to a card.</p>':''}
    <label>Description and acceptance criteria<textarea name="description" maxlength="4000" rows="3">${escape(card?.description)}</textarea></label>
    ${deps.length?`<details><summary>Depends on${card?.dependsOn.length?' · '+card.dependsOn.length:''}</summary>
      ${deps.map(c=>`<label class="choice"><input type="checkbox" name="dependsOn" value="${escape(c.id)}" ${card?.dependsOn.includes(c.id)?'checked':''}>${escape(c.title)}</label>`).join('')}
      </details>`:''}
    <details ${card?.evidence||card?.commit?'open':''}><summary>Review and test evidence</summary>
      <label>Commit<input name="commit" pattern="[A-Fa-f0-9]{7,64}" value="${escape(card?.commit)}" placeholder="Commit hash"></label>
      <label>Reported results<textarea rows="2" name="evidence" maxlength="4000">${escape(card?.evidence)}</textarea></label>
      <p class="meta">Results are supplied by your team. Check the commit before accepting.</p>
    </details>`
  form(card?'Edit card':'New card',fields,card?'Save changes':'Add card',async data=>{
    const fields = Object.fromEntries(data)
    fields.title = fields.title.trim()
    if (!fields.title) throw Error('Enter a card title.')
    fields.dependsOn = data.getAll('dependsOn')
    if (card && fields.commit!==card.commit && fields.evidence && fields.evidence===card.evidence) {
      throw Error('Clear or update the evidence for this commit.')
    }
    if (fields.dependsOn.length>32) throw Error('Choose up to 32 dependencies.')
    if (demo) sampleEdit(card,fields)
    else {
      if (card) await api('cards/'+id,'PATCH',{...fields,revision:card.revision})
      else await api('cards','POST',fields)
      await refresh()
    }
  },card?'<button type="button" id="remove-card" class="link danger">Remove card</button>':'')
  if (!card) contents.querySelector('select[name="assignee"]').value = ''
  if (card) $('#remove-card').onclick=()=>confirmRemoval('Remove card?',card.title,async()=>{
    if (demo) {
      if (workspace.cards.some(c=>c.dependsOn.includes(id))) throw Error('Another card depends on this one.')
      workspace.cards=workspace.cards.filter(c=>c.id!==id)
      render()
    } else {
      await api('cards/'+id+'?revision='+card.revision,'DELETE')
      await refresh()
    }
  })
}

async function decide(button) {
  if (demo || busy || !desk.contains(button)) return
  const {action,id,role,verification} = button.dataset
  const rows = [...desk.querySelectorAll('.requests li')]
  const rowIndex = rows.indexOf(button.closest('li'))
  const path = 'requests/'+encodeURIComponent(id)
  const version = generation
  busy = true
  requestId++
  try {
    if (action==='approve') await api(path,'POST',{role,verification})
    else await api(path,'DELETE')
  } finally {
    busy = false
    // Another owner tab may have acted first. Never retry with a different role.
    if (version===generation) {
      await refresh()
      if (version===generation && shade.hidden && !desk.hidden && workspace) {
        const remaining = [...desk.querySelectorAll('.requests li')]
        const same = [...desk.querySelectorAll('.requests button')].find(item => item.dataset.id===id && item.dataset.action===action)
        const row = remaining.length ? remaining[Math.min(Math.max(rowIndex, 0), remaining.length - 1)] : null
        const next = same || row?.querySelector(`[data-action="${action}"]`) || row?.querySelector('button') || desk.querySelector('.tabs [aria-pressed="true"]')
        next?.focus()
      }
    }
  }
}
async function action(button) {
  const {action,id}=button.dataset
  if (busy && ['create','cohorts','switch'].includes(action)) return
  switch(action) {
    case 'cloud': cloudOffer();break
    case 'checkout': case 'pause': case 'resume': {
      if (busy) return
      busy = button.disabled = true
      try { await cloudAction(id?{action,worker:id}:{action}) }
      finally { busy = button.disabled = false }
      break
    }
    case 'cancel-pack': cancelPack(id);break
    case 'project': projectAccess(id);break
    case 'disconnect': {
      const project = workspace.cloud.projects.find(p=>p.id===id)
      form('Revoke access?',`<p>Remove access to <bdi>${escape(project.repo)}</bdi> for “${escape(cardsById.get(project.card)?.title)}”.</p>`,
        'Revoke access',()=>cloudAction({action:'revoke',project:id}))
      break
    }
    case 'cohorts': cohorts();break
    case 'switch':
      if (desk.hidden) {
        selectCohort(id)
        close(false)
        await invite(copyButton)
      } else await switchTo(id)
      break
    case 'create': form('New cohort','<label>Cohort name<input name="name" required maxlength="100"></label>',
      'Create cohort',async data=>{
        const version=generation
        const created=await api('workspace','POST',{name:data.get('name')})
        if (version===generation) await switchTo(created.workspaceId)
      });break
    case 'delete-cohort': {
      const {workspaceId,name}=workspace
      form('Delete cohort?',`<p>This permanently deletes the board, memberships, messages and hosted coordinator channel for <bdi>${escape(name)}</bdi>. Other cohorts stay in this browser.</p>
        ${workspace.cloud?.packs.length?'<p>Cloud workers stop immediately and their subscriptions are canceled.</p>':''}
        <label>Type the cohort name to delete it<input required name="name" autocomplete="off"></label>`,
        'Delete cohort',async data=>{
          if (data.get('name')!==name) throw Error('Enter the exact cohort name.')
          await api('workspace/delete','POST',{name},workspaceId)
          if (selected===workspaceId) await switchTo(null)
        },'<button type="button" class="link" data-action="cancel">Cancel</button>')
      break
    }
    case 'channel-invite': await invite(button);break
    case 'channel-revoke':
      await api('channel/invite','DELETE')
      await refresh()
      notice('Invitation revoked. Existing connections and requests are unchanged.')
      break
    case 'channel-approve': {
      const p=workspace.channel.peers.find(p=>p.id===id)
      if (!p?.verification) break
      form('Approve coordinator?',`<p>Check that <bdi>${escape(p.name)}</bdi> from <bdi>${escape(p.cohort)}</bdi> showed you <strong>${escape(p.verification)}</strong>. They will be able to read and send new coordinator messages.</p>`,
        'Approve',async()=>{
          await api('channel/peers/'+id,'POST',{verification:p.verification})
          await refresh()
        },'<button type="button" class="link" data-action="cancel">Cancel</button>')
      break
    }
    case 'channel-remove': {
      const p=workspace.channel.peers.find(p=>p.id===id)
      if (p) confirmRemoval(p.verification?'Deny request?':'Disconnect coordinator?',p.name+' will need a new request and approval to join this channel.',async()=>{
        await api('channel/peers/'+id,'DELETE')
        await refresh()
      })
      break
    }
    case 'finish': {
      const target = focusBack
      const version = generation
      close(false)
      if (location.hash !== '#dashboard') location.hash='dashboard'
      else if (!workspace) await route()
      else {
        tab='team'
        await refresh()
        if (version===generation && shade.hidden && !desk.hidden) {
          render()
          findOpener(target)?.focus()
        }
      }
      break
    }
    case 'cancel': close();break
    case 'board': case 'list': case 'team': tab=action;render();desk.querySelector(`.tabs [data-action="${action}"]`)?.focus();break
    case 'edit': case 'new': editor(id);break
    case 'settings': settings();break
    case 'invite': await invite(button);break
    case 'approve': case 'deny': await decide(button);break
    case 'explain': explain();break
    case 'delegate': delegate(id);break
    case 'remove': confirmRemoval('Remove agent?',profile(id).name+' will lose access. Their cards will become unassigned.',async()=>{
      await api('members/'+id,'DELETE')
      await refresh()
    });break
    case 'revoke':
      await api('invites/'+id,'DELETE')
      await refresh()
      notice('Invitation revoked.')
      break
    case 'transfer': {
      const {token,expiresAt} = await api('recovery','POST',{})
      show('Move dashboard access','<p>Paste this code into the new browser by '+escape(expiry(expiresAt))+'. Anyone with this code can take over your workspace. Keep it private.</p><input aria-label="Transfer code" readonly>')
      const input = contents.querySelector('input')
      input.value = token
      input.select()
      break
    }
    case 'recover': form('Transfer your workspace','<label>One-time transfer code<input required name="token" type="password" autocomplete="off"></label>','Transfer access',async data=>{
      const result=await api('recover','POST',{token:data.get('token').trim(),add:true})
      await switchTo(result.workspaceId)
    });break
    case 'retry': await route();break
  }
}
// A poll can replace an entire row between pressing and releasing the pointer.
let pressedRequest
desk.addEventListener('pointerdown',e=>{pressedRequest=e.target.closest('.requests button')})
document.addEventListener('click',e=>{
  if (e.target.closest('#contents a[href="#demo"]') && demo) return close()
  if (e.target.closest('#contents a[href="#dashboard"]') && !desk.hidden && !demo) return close()
  const button=e.target.closest('button')
  if (!button) return
  if (button.closest('.requests') && e.detail && (button!==pressedRequest || e.detail>1)) return
  opener = button
  try {
    if (button===copyButton) invite(button).catch(report)
    else if (button.matches('.explain')) explain()
    else if (button.dataset.action) action(button).catch(report)
  } finally { opener = null }
})
desk.addEventListener('change',e=>{
  if(e.target.id==='sort') {sortBy=e.target.value;render();$('#sort').focus()}
})

let requestId=0
async function refresh() {
  if (demo || desk.hidden) return
  const id=++requestId
  try {
    const next=await api('state')
    if (id!==requestId) return
    selectCohort(next.workspaceId)
    workspace=next
    const key = JSON.stringify(next)
    if (previous!==key) {
      // Heartbeats must not destroy keyboard focus on otherwise unchanged controls.
      const focused = document.activeElement
      const card = focused.dataset.action==='edit' ? captureFocus(focused) : null
      const at = card ? -1 : [...desk.querySelectorAll('button,a,select')].indexOf(focused)
      render()
      if (card) {
        findOpener(card)?.focus({preventScroll:true})
      } else if (at >= 0) {
        const replacement = desk.querySelectorAll('button,a,select')[at]
        if (replacement && replacement.dataset.id===focused.dataset.id &&
            replacement.dataset.role===focused.dataset.role && replacement.dataset.verification===focused.dataset.verification &&
            replacement.dataset.action===focused.dataset.action && replacement.tagName===focused.tagName) {
          replacement.focus({preventScroll:true})
        }
      }
    }
  } catch(error) {
    if (id!==requestId) return
    if (error.status!==401) throw error
    if (selected) {
      selectCohort(null)
      close(false)
      workspace=null
      previous=null
      desk.innerHTML='<p>Opening your dashboard…</p>'
      return refresh()
    }
    clearInterval(polling)
    previous=null
    workspace=null
    close(false)
    desk.innerHTML=`<section class="sheet empty"><canvas width="80" height="80" data-elf="128" aria-hidden="true"></canvas><h2>Start your cohort</h2>
      <p>${startHere} Paste the same prompt into each agent. Check the pairing codes here. The first agent you approve becomes your coordinator.</p>
      <button class="primary" data-action="invite">Copy prompt</button>
      <button class="under" data-action="create">New cohort</button>
      <button class="under" data-action="recover">Use a transfer code</button></section>`
    renderPeople()
  }
}
function startPolling() {
  clearInterval(polling)
  polling=setInterval(()=>{
    if (document.visibilityState==='visible' && shade.hidden && !busy) refresh().catch(report)
  },12000)
}
async function route() {
  const version=++generation
  requestId++
  clearInterval(polling)
  close(false)
  window.scrollTo(0,0)
  demo=location.hash==='#demo'
  desk.hidden=!demo && location.hash!=='#dashboard'
  $('#home').hidden=!desk.hidden
  if (desk.hidden) {
    document.title='Worker Elves · Your helpers are here'
    nav.innerHTML=homeNav
    await assemble()
    return
  }
  document.title=(demo?'Demo':'Dashboard')+' · Worker Elves'
  tab='board'
  workspace=null
  previous=null
  nav.innerHTML=cloudLink+'<button class="plain explain">How it works</button>'+(demo?'<a class="pill" href="#dashboard">Dashboard ↗</a>':'<a class="pill" href="#home">Home</a>')
  if (demo) {workspace=sampleWorkspace ??= sample();render();return}
  desk.innerHTML='<p>Opening your dashboard…</p>'
  startPolling()
  try {await refresh()}
  catch {
    if (version===generation) desk.innerHTML='<p>Couldn’t reach your dashboard. <button data-action="retry" class="under">Try again</button></p>'
  }
}
window.addEventListener('hashchange',route)
window.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible' && shade.hidden && workspace) refresh().catch(report)})
route()
