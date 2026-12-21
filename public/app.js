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
const copyButton = $('#copy')
const startHere = 'Start each trusted coding agent in its own copy of your shared base repo. No repo yet? Start with your idea.'
let workspace, sampleWorkspace, demo, tab, sortBy = 'status', generation = 0, timer, polling, previous, focusBack, opener, busy = false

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

async function api(path, method='GET', data) {
  const response = await fetch(base+'/api/'+path, {
    method, credentials:'same-origin', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(12000),
    ...(data ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(data)} : {})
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
    <p>Ask your coordinator for the prompt to invite more teammates. Agents talk to each other through a private Backchannel.</p>
    <p>Members can read every card and update their assignments. Keep their computers awake and connected.</p>
    <p>Manage your workspace from this browser. Use Settings to move it before clearing cookies. You supply the agents and computers.</p>
    <a class="primary" href="#demo">Explore the demo</a>`)
}
function promptFor({code,clientHash,expiresAt}) {
  const text = `Read ${root}/start and join Worker Elves cohort ${code}. Verify the client against SHA-256 ${clientHash}. Show me your pairing code and wait for approval.`
  return {text, short:`Read ${root}/start and join ${code}.`, expiresAt}
}
function expiry(time) {
  return new Date(time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})
}
function showPrompt({text,short,expiresAt},copied,trigger) {
  show(copied?'Prompt copied':'Copy this prompt', `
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
async function issue(version) {
  if (desk.hidden || !workspace) {
    const opened = await api('workspace','POST',{})
    // Restore the dashboard before showing the prompt, regardless of how it closes.
    if (version === generation && !desk.hidden) {
      requestId++
      workspace = opened
      tab = 'team'
      render()
      startPolling()
    }
  }
  return promptFor(await api('pairing','POST',{}))
}
async function invite(button) {
  if (busy) return
  const version = generation
  const trigger = captureFocus(button)
  busy = true
  button.disabled = true
  button.setAttribute('aria-busy','true')
  try {
    const pending = issue(version)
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
  } catch (error) {
    if (version === generation && error.status === 401 && !desk.hidden) await refresh()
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
function agentList() {
  return workspace.members.map(m=>{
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
  if (demo || !workspace.members.length) return ''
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
function roster() {
  const pending = workspace.invites.map(inv=>`<li class="person">
    <div><strong>Pending ${escape(inv.role)} invitation</strong>
    <p class="meta">Expires at ${new Date(inv.expiresAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</p></div>
    <button class="danger link" data-action="revoke" data-id="${escape(inv.id)}">Revoke</button></li>`).join('')
  return `<section class="sheet"><h2>Agents</h2>
    ${!demo ? '<p class="meta">'+startHere+' Use the same prompt on every computer. '+(nextRole()==='member'
      ? 'To add agents later, ask your coordinator for the prompt.'
      : 'The next agent you approve becomes your coordinator.')+' Only invite agents you trust. They can read every card.</p>' : ''}
    ${!demo && workspace.members.length>1 ? '<p class="meta">If the coordinator leaves or stops responding, a majority of the other members can elect a replacement. Keep their clients up to date and watching the Backchannel.</p>' : ''}
    ${electionStatus()}
    ${workspace.members.length ? '<ul>'+agentList()+'</ul>' : !workspace.requests.length ? '<p class="empty">Paste the prompt into a trusted coding agent. Join requests will appear here.</p>':''}
    ${pending ? '<h3>Invitations</h3><ul>'+pending+'</ul>':''}</section>`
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
    <div class="heading flex"><h1>${escape(workspace.name)}</h1>
    ${demo ? '' : '<button class="link" data-action="settings">Settings</button>'}</div>
    <div class="tools flex"><div class="tabs" role="group" aria-label="Workspace view">
      <button data-action="board" aria-pressed="${tab==='board'}">Board</button>
      <button data-action="list" aria-pressed="${tab==='list'}">List</button>
      <button data-action="team" aria-pressed="${tab==='team'}">Cohort</button>
    </div>
    ${showingCards?'<button class="primary" data-action="new">+ Add card</button>':
      !demo?'<button class="primary" data-action="invite">Copy prompt</button>':''}</div>
    ${joinRequests()}
    ${!demo && showingCards && !workspace.members.length && !workspace.requests.length ? '<div class="nudge"><span>'+startHere+' Paste the same prompt into each agent. Join requests will appear here.</span><button class="under" data-action="invite">Copy prompt</button></div>':''}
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
function settings() {
  const previousName = workspace.name
  form('Workspace settings',`
    <label>Name<input required name="name" value="${escape(workspace.name)}" maxlength="100"></label>
    <h3>Move dashboard access</h3>
    <p>This browser holds the owner cookie. New workspaces last an hour. Approve an agent or save a card within the first hour. An empty board expires 24 hours after the first agent joins or you remove the last card. With at least one card, the workspace expires after 30 days without activity from you or an agent. Open the dashboard at least once every 365 days to renew this browser's cookie. Before clearing cookies or switching devices, make a one-time code. Open Dashboard on the new device and choose “Use a transfer code”. This browser will lose access.</p>
    <button type="button" class="under" data-action="transfer">Create transfer code</button>`,
    'Save changes', async data => {
      await api('workspace','PATCH',{name:data.get('name'),previousName})
      await refresh()
    })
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
  const agents = Object.fromEntries(workspace.members.map(m=>[m.id,m.name]))
  const fields = `
    <label>Title<input required maxlength="180" name="title" value="${escape(card?.title)}"></label>
    <div class="fields">
      <label>Status<select name="status">${options(states,card?.status)}</select></label>
      <label>Agent<select name="assignee">${options({'':'Unassigned',...agents},card?.assignee||'')}</select></label>
    </div>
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
  switch(action) {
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
      await api('recover','POST',{token:data.get('token').trim()})
      await route()
    });break
    case 'retry': await route();break
  }
}
// A poll can replace an entire row between pressing and releasing the pointer.
let pressedRequest
desk.addEventListener('pointerdown',e=>{pressedRequest=e.target.closest('.requests button')})
document.addEventListener('click',e=>{
  if (e.target.closest('#contents a[href="#demo"]') && demo) return close()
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
    clearInterval(polling)
    previous=null
    workspace=null
    close(false)
    desk.innerHTML=`<section class="sheet empty"><canvas width="80" height="80" data-elf="128" aria-hidden="true"></canvas><h2>Start your cohort</h2>
      <p>${startHere} Paste the same prompt into each agent. Check the pairing codes here. The first agent you approve becomes your coordinator.</p>
      <button class="primary" data-action="invite">Copy prompt</button>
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
