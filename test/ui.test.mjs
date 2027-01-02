import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { qrSvg } from '../public/qr.js'
import { startApp, launchBrowser, createLiveWorkspace, submitJoinRequest } from './browser.mjs'

test('dashboard views, focus restoration and small-screen dialog error visibility', async t => {
  const browser = await launchBrowser(t)

  await t.test('Record and Skills live behind the hamburger menu, Links is removed, and card dialogs preview evidence links',async t=>{
    const {root} = await startApp(t)
    const page = await browser.newPage(t)
    const code = await createLiveWorkspace(page,root)
    const token = randomBytes(32).toString('base64url')
    const {id,verification} = await submitJoinRequest(root,code,'Rowan',token)
    const init = JSON.stringify({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({role:'coordinator',verification})})
    assert.equal(await page.eval(`fetch('${root}/api/requests/${id}',${init}).then(r=>r.status)`),200)
    async function post(path,body) {
      const response = await fetch(root+'/api/'+path,{method:'POST',headers:{Authorization:'Bearer '+token,
        'Content-Type':'application/json'},body:JSON.stringify(body)})
      assert.equal(response.status,201)
      return response.json()
    }
    await post('cards',{title:'Choose a cover',status:'working',assignee:id,
      evidence:'https://example.org/report?x=1&y=2'})
    await post('skills',{name:'check-report',description:'Check reports',body:'Verify links in dialogs.'})
    await page.goto(root+'#home')
    await page.goto(root+'#dashboard')
    await page.waitFor('document.querySelector("#more-views-trigger")')
    const click = selector=>page.eval(`document.querySelector('${selector}').click()`)
    const fits = async selector=>assert.equal(await page.eval(`document.querySelector('${selector}').scrollWidth <= document.querySelector('${selector}').clientWidth`),true,selector)
    // Links tab is completely removed and /api/links is never fetched.
    assert.equal(await page.eval('document.querySelector("[data-action=links]")'), null)
    assert.equal(await page.eval('performance.getEntriesByType("resource").some(r=>r.name.includes("/api/links"))'),false)
    assert.deepEqual(
      await page.eval('[...document.querySelectorAll(".tabs button")].map(b=>b.dataset.action)'),
      ['board','list','team'],
    )
    assert.deepEqual(
      await page.eval('[...document.querySelectorAll("#more-views-menu button")].map(b=>[b.dataset.action,b.getAttribute("role"),b.getAttribute("aria-checked")])'),
      [['record','menuitemradio','false'],['skills','menuitemradio','false']],
    )
    // Trigger semantics: commandfor/command without legacy popovertarget/aria-details, immediate popover sibling, and no owner alerts for agent reviews.
    const triggerMeta = await page.eval(`(() => {
      const t = document.querySelector('#more-views-trigger')
      const m = document.querySelector('#more-views-menu')
      return {
        nextIsMenu: t.nextElementSibling === m,
        haspopup: t.getAttribute('aria-haspopup'),
        expanded: t.getAttribute('aria-expanded'),
        commandfor: t.getAttribute('commandfor'),
        command: t.getAttribute('command'),
        hasPopovertarget: t.hasAttribute('popovertarget') || t.hasAttribute('popovertargetaction'),
        hasAriaDetails: t.hasAttribute('aria-details'),
        hasTriggerDot: Boolean(t.querySelector('.tab-badge.notify-dot')),
        hasSkillDot: Boolean(m.querySelector('[data-action=skills] .tab-badge.notify-dot')),
      }
    })()`)
    assert.deepEqual(triggerMeta, {
      nextIsMenu: true,
      haspopup: 'menu',
      expanded: 'false',
      commandfor: 'more-views-menu',
      command: 'toggle-popover',
      hasPopovertarget: false,
      hasAriaDetails: false,
      hasTriggerDot: false,
      hasSkillDot: false,
    })

    // Keyboard open (Enter) focuses Record; ArrowDown/Up/Home/End move & wrap; Escape closes and returns focus to trigger.
    await page.focus('#more-views-trigger')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.querySelector("#more-views-trigger").getAttribute("aria-expanded") === "true"')
    assert.equal((await page.active()).action, 'record')
    await page.press('ArrowDown')
    assert.equal((await page.active()).action, 'skills')
    await page.press('ArrowDown')
    assert.equal((await page.active()).action, 'record')
    await page.press('End')
    assert.equal((await page.active()).action, 'skills')
    await page.press('Home')
    assert.equal((await page.active()).action, 'record')
    await page.press('Escape')
    await page.waitFor('!document.querySelector("#more-views-menu:popover-open") && document.querySelector("#more-views-trigger").getAttribute("aria-expanded") === "false"')
    assert.equal((await page.active()).id, 'more-views-trigger')

    // ArrowDown on closed trigger opens and enters Record; ArrowUp enters Skills; Tab closes without trapping focus.
    await page.press('ArrowUp')
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.activeElement?.dataset?.action === "skills"')
    assert.equal((await page.active()).action, 'skills')
    await page.press('Escape')
    await page.waitFor('!document.querySelector("#more-views-menu:popover-open") && document.querySelector("#more-views-trigger").getAttribute("aria-expanded") === "false"')
    assert.equal((await page.active()).id, 'more-views-trigger')
    await page.press('ArrowDown')
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.activeElement?.dataset?.action === "record"')
    assert.equal((await page.active()).action, 'record')
    await page.press('Tab')
    await page.waitFor('!document.querySelector("#more-views-menu:popover-open")')
    assert.notEqual(await page.eval('Boolean(document.activeElement?.closest("#more-views-menu"))'), true)

    // Real pointer click opens menu without entering an item; ArrowDown enters; live refresh keeps menu open & focused.
    const pt = await page.eval(`(() => { const r = document.querySelector('#more-views-trigger').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.querySelector("#more-views-trigger").getAttribute("aria-expanded") === "true"')
    assert.equal(await page.eval('Boolean(document.activeElement?.closest("#more-views-menu"))'), false)
    await page.focus('#more-views-trigger')
    await page.press('ArrowDown')
    assert.equal((await page.active()).action, 'record')
    await page.press('ArrowDown')
    assert.equal((await page.active()).action, 'skills')
    await post('cards', { title: 'Live poll while menu open', status: 'ready' })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".card").length >= 2')
    assert.equal(await page.eval('Boolean(document.querySelector("#more-views-menu:popover-open"))'), true)
    assert.equal((await page.active()).action, 'skills')
    // Select Skills via Enter -> closes menu, activates Skills view, highlights trigger, restores focus to trigger.
    await page.press('Enter')
    await page.waitFor('document.querySelector(".sheet.skills") && !document.querySelector("#more-views-menu:popover-open")')
    assert.equal(await page.eval('document.querySelector("#more-views-trigger").dataset.active'), 'true')
    assert.equal(await page.eval('document.querySelector("#more-views-menu [data-action=skills]").getAttribute("aria-checked")'), 'true')
    assert.equal((await page.active()).id, 'more-views-trigger')

    // Fit & positioning across desktop and mobile viewports (including narrow 320px/390px edge flip).
    await page.eval('window.initialCount=performance.getEntriesByType("resource").filter(r=>r.name.includes("/api/state")).length')
    for (const [width,height] of [[1440,900],[382,580],[594,368],[669,867],[951,585],[390,844],[320,568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<1000})
      await click('[data-action=board]')
      await fits('html')
      await click('#more-views-trigger')
      await page.waitFor('document.querySelector("#more-views-menu:popover-open")')
      const menuFit = await page.eval(`(() => {
        const tabsEl = document.querySelector('.tabs')
        const tr = document.querySelector('#more-views-trigger').getBoundingClientRect()
        const mr = document.querySelector('#more-views-menu').getBoundingClientRect()
        const items = [...document.querySelectorAll('#more-views-menu button')]
        return {
          tabsRight: tabsEl.getBoundingClientRect().right <= window.innerWidth + 1,
          triggerOk: tr.width >= 44 && tr.height >= 44 && tr.right <= window.innerWidth + 1,
          menuInViewport: mr.left >= 0 && mr.right <= window.innerWidth + 1 && mr.top >= 0 && mr.bottom <= window.innerHeight + 1,
          itemsOk: items.length === 2 && items.every(b => b.getBoundingClientRect().height >= 44),
        }
      })()`)
      assert.deepEqual(menuFit, { tabsRight: true, triggerOk: true, menuInViewport: true, itemsOk: true }, `menu fit failed at ${width}px: ${JSON.stringify(menuFit)}`)
      await click('#more-views-menu [data-action=record]')
      await page.waitFor('document.querySelector(".sheet.record")')
      await fits('html')
      assert.equal(await page.eval('document.querySelector("#more-views-trigger").dataset.active'), 'true')
      await click('[data-action=list]')
    }
    assert.equal(await page.eval('performance.getEntriesByType("resource").filter(r=>r.name.includes("/api/state")).length-initialCount'),0)

    // Client resultsPreview extracts clean addresses from Markdown-delimited text in card dialogs.
    const parityText = [
      '`https://example.org/p/1`',
      '**https://example.org/p/2**',
      'https://example.org/p/3\\nNext',
      'https://example.org/p/4|tail',
      '(https://example.org/p/wiki_(ok)).',
      'https://example.org/p/long/' + ')'.repeat(3000)
    ].join('\n')
    const parityCard = await post('cards',{title:'Parity card',status:'blocked',assignee:id,evidence:parityText})
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action=edit][data-id="${parityCard.id}"]')`)
    assert.equal(await page.eval(`document.querySelector('[data-action=edit][data-id="${parityCard.id}"]').parentElement.querySelectorAll('.attention-links, a').length`), 0)
    await page.eval(`document.querySelector('[data-action=edit][data-id="${parityCard.id}"]').click()`)
    await page.waitFor('document.querySelector(".results-preview a")')
    const previewHrefs = await page.eval('[...document.querySelectorAll(".results-preview a")].map(a=>a.href)')
    assert.deepEqual(previewHrefs, [
      'https://example.org/p/1',
      'https://example.org/p/2',
      'https://example.org/p/3',
      'https://example.org/p/4',
      'https://example.org/p/wiki_(ok)'
    ])
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    // Demo mode omits the hamburger menu entirely.
    await page.goto(root+'#demo')
    await page.waitFor('document.querySelector(".lanes .card")')
    assert.equal(await page.eval('document.querySelector("#more-views-trigger")'), null)
    assert.equal(await page.eval('document.querySelector("#more-views-menu")'), null)
  })

  await t.test('blocked cards keep board and list clean while card dialog previews evidence links',async t=>{
    const {root} = await startApp(t)
    const page = await browser.newPage(t)
    await page.goto(root+'#demo')
    const selector = '[data-action=edit][data-id="5"]'
    await page.waitFor(`document.querySelector('${selector}')`)
    const open = ()=>page.eval(`document.querySelector('${selector}').click()`)
    await open()
    const description = [
      'Roadmap: https://github.com/example/repo/blob/main/docs/roadmap.md',
      'Issue: https://github.com/example/repo/issues/288',
      'Spec: https://example.org/docs/spec.html',
      'Notes: https://example.org/notes/item'
    ].join('\n')
    const evidence = [
      'Report: https://example.org/review.',
      'https://evil.example/github.com',
      'Your bank: https://evil.example/x',
      'Alert\u202Egpj.exe: https://evil.example/y',
      'https://example.org',
      'https://example.org/',
      'HTTPS://EXAMPLE.ORG/review',
      'https://example.org/five',
      'https://example.org/six',
      'See (https://example.org/wiki/Foo_(bar)).',
      '  node C:\\new\\test.mjs',
      '<img src=x> https://user@example.org/private'
    ].join('\n')
    await page.eval(`document.querySelector('[name=description]').value=${JSON.stringify(description)}`)
    await page.eval(`document.querySelector('[name=evidence]').value=${JSON.stringify(evidence)}`)
    await page.eval("document.querySelector('#contents .primary').click()")
    await page.waitFor("document.querySelector('#shade').hidden")
    for (const [width,height] of [[1280,800],[390,844]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<1000})
      for (const view of ['board','list']) {
        await page.eval(`document.querySelector('[data-action=${view}]').click()`)
        await page.waitFor(`document.querySelector('${selector}')`)
        const rowInfo = await page.eval(`(() => {
          const item = document.querySelector('${selector}').parentElement
          return {
            attention: document.querySelectorAll('.attention-links').length,
            links: item.querySelectorAll('a').length,
            children: item.children.length,
            tag: item.firstElementChild?.tagName
          }
        })()`)
        assert.deepEqual(rowInfo, {attention:0,links:0,children:1,tag:'BUTTON'}, `${view} at ${width}px`)
      }
    }
    await page.eval('document.querySelector("[data-action=board]").click()')
    await page.waitFor(`document.querySelector('${selector}')`)
    await open()
    assert.equal(await page.eval('document.querySelector(".results-preview img")'),null)
    assert.equal(await page.eval('document.querySelectorAll(".results-preview a").length'),10)
    assert.equal(await page.eval('[...document.querySelectorAll(".results-preview a")].at(-1).href'),'https://example.org/wiki/Foo_(bar)')
    const paragraphs = await page.eval('[...document.querySelectorAll(".results-preview p")].map(p=>p.textContent)')
    assert.ok(paragraphs.includes('  node C:\\new\\test.mjs'))
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".results-preview p")).whiteSpace'),'pre-wrap')
    assert.equal(await page.eval('document.querySelector("[name=evidence]").value'),evidence)
    for (const [width,height] of [[1440,900],[382,580],[594,368],[669,867],[951,585]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<1000})
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'),true)
    }
    await page.press('Escape')
    // Markdown-wrapped links, literal \n suffixes, pipes, and overlong trailing parens stay exact in results preview.
    await open()
    const mdEvidence = [
      '`https://example.org/run/1`',
      '**https://example.org/run/2**',
      'https://example.org/run/3\\nNext',
      'https://example.org/run/4|extra',
      'https://example.org/long/' + ')'.repeat(3000)
    ].join('\n')
    await page.eval(`document.querySelector('[name=evidence]').value=${JSON.stringify(mdEvidence)}`)
    await page.eval("document.querySelector('#contents .primary').click()")
    await page.waitFor("document.querySelector('#shade').hidden")
    assert.equal(await page.eval('document.querySelectorAll(".attention-links").length'), 0)
    await open()
    assert.deepEqual(
      await page.eval('[...document.querySelectorAll(".results-preview a")].map(a=>a.href)'),
      ['https://example.org/run/1','https://example.org/run/2','https://example.org/run/3','https://example.org/run/4']
    )
    const mdParas = await page.eval('[...document.querySelectorAll(".results-preview p")].map(p=>p.textContent)')
    assert.equal(mdParas[0], '`https://example.org/run/1`')
    assert.equal(mdParas[1], '**https://example.org/run/2**')
    assert.equal(mdParas[2], 'https://example.org/run/3\\nNext')
    assert.equal(mdParas[3], 'https://example.org/run/4|extra')
    await page.press('Escape')
    // Finished cards (including long unbroken titles with no description) and card history reuse the formatted preview.
    await createLiveWorkspace(page, root)
    const doneEvidence = 'Checked https://example.org/pass and C:\\new\\run.mjs\n<img src=x>'
    await page.eval(`fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify({title:'LongUnbrokenTitle'.repeat(10),status:'done',evidence:doneEvidence}))}})
      .then(()=>window.dispatchEvent(new Event('visibilitychange')))`)
    await page.waitFor('document.querySelector(".card")')
    await page.eval('document.querySelector("[data-action=record]").click()')
    await page.waitFor('document.querySelector(".record .row")')
    await page.eval('document.querySelector(".record .row").click()')
    await page.waitFor('document.querySelector("#contents .changes li")')
    for (const [width,height] of [[1280,800],[390,844],[320,568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<1000})
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'),true,'finished card dialog width '+width)
    }
    assert.equal(await page.eval('document.querySelector("#contents .results-preview img")'),null)
    assert.equal(await page.eval('document.querySelector("#contents .results-preview a")?.href'),'https://example.org/pass')
    assert.equal(await page.eval('document.querySelector("#contents .results-preview p")?.textContent'),'Checked https://example.org/pass and C:\\new\\run.mjs')
    assert.equal(await page.eval('document.querySelector("#contents .changes .results-preview a")?.href'),'https://example.org/pass')
    assert.equal(await page.eval('document.querySelector("#contents .changes .results-preview img")'),null)
  })

  await t.test('How it works introduces the private chat before the steps and stays local', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.goto(root)
    for (const width of [1280,320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 568, deviceScaleFactor: 1, mobile: width===320 })
      const trigger = width===320 ? '.mobile-help' : '#nav .explain'
      await page.focus(trigger)
      await page.press('Enter')
      await page.waitFor('!document.querySelector("#shade").hidden')
      const intro = await page.eval('[...document.querySelectorAll("#contents > p:has(~ .steps)")].map(p=>p.textContent)')
      assert.match(intro[0], /private chat channel.*planning cards.*instructions.*without seeing their messages/)
      assert.match(intro[1], /run the Worker Elves client.*Dot, Duet, or Muse.*Claude or OpenAI subscription, or a harness like Hermes or OpenClaw through your own provider of choice\./)
      assert.doesNotMatch(await page.eval('document.body.textContent'), /cloud workers|stripe/i)
      assert.equal(await page.eval('performance.getEntriesByType("resource").some(r=>r.name.endsWith("/extension.js"))'), false)
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'), true)
      await page.press('Escape')
      assert.ok(await page.eval('document.activeElement.matches('+JSON.stringify(trigger)+')'))
    }
  })

  await t.test('a pending channel request does not name the host cohort', async st => {
    const { root, origin } = await startApp(st)
    const call = async (path, body, headers, method = 'POST') => {
      const res = await fetch(root + '/api' + path, { method, body: JSON.stringify(body),
        headers: { Origin: origin, 'Content-Type': 'application/json', ...headers } })
      assert.ok(res.ok, path + ' ' + res.status)
      return { data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
    }
    const host = { Cookie: (await call('/workspace', { name: 'Quiet Harbor' })).cookie }
    const enroll = async (code, name, owner) => {
      const bearer = randomBytes(32).toString('base64url')
      const { id, verification } = await submitJoinRequest(root, code, name, bearer)
      await owner('/requests/' + id, { role: 'coordinator', verification })
      return { Authorization: 'Bearer ' + bearer }
    }
    await enroll((await call('/pairing', {}, host)).data.code, 'Host', (path, body) => call(path, body, host))
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const lead = await enroll(code, 'Lead', async (path, body) => {
      const init = JSON.stringify({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(await page.eval(`fetch(${JSON.stringify(root + '/api' + path)}, ${init}).then(r => r.status)`), 200)
    })
    const invitation = (await call('/channel/invite', {}, host)).data
    const { id, verification } = (await call('/channel/join', { code: invitation.code }, lead)).data
    const line = 'document.querySelector(".channel > p:not(.meta)")?.textContent'
    const open = async () => {
      await page.goto(root + '#home')
      await page.goto(root + '#dashboard')
      await page.waitFor('document.querySelector(".tabs [data-action=team]")')
      await page.eval('document.querySelector(".tabs [data-action=team]").click()')
      await page.waitFor(line)
      return page.eval(line)
    }
    assert.equal(await open(), 'Your coordinator requested access to another workshop’s channel.')
    await call('/channel/peers/' + id, { verification }, host)
    assert.equal(await open(), 'Your coordinator joined the channel hosted by Quiet Harbor.')
  })

  await t.test('system notices appear as plain text across the dashboard until expiry', async st => {
    let host
    const { root } = await startApp(st, '/elves', ctx => {
      host = ctx
      return { state() {}, close() {} }
    })
    const page = await browser.newPage(st)
    await createLiveWorkspace(page, root)
    const banner = 'document.querySelector("#desk .ribbon[role=status]")'
    assert.equal(await page.eval(banner), null)
    const body = 'Maintenance at 18:00 UTC. <b>Keep this text</b> ' + 'x'.repeat(90)
    const { id } = host.db.prepare('SELECT id FROM workspaces').get()
    host.db.exec('BEGIN IMMEDIATE')
    const notice = host.announce(id, body, Date.now() + 60000)
    host.db.exec('COMMIT')
    const refresh = () => page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await refresh()
    await page.waitFor(banner)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width:320, height:568, deviceScaleFactor:1, mobile:true })
    for (const tab of ['board','list','team','skills']) {
      if (tab === 'skills') {
        await page.eval('document.querySelector("#more-views-trigger").click()')
        await page.eval('document.querySelector("#more-views-menu [data-action=skills]").click()')
      } else {
        await page.eval(`document.querySelector('.tabs [data-action=${tab}]').click()`)
      }
      assert.equal(await page.eval(banner + '.querySelector("bdi").textContent'), body)
      assert.equal(await page.eval(banner + '.querySelector("b")'), null)
      assert.ok(await page.eval(banner + '.scrollWidth <= ' + banner + '.clientWidth'))
    }
    host.db.prepare('UPDATE messages SET expiresAt=0 WHERE id=?').run(notice)
    await refresh()
    await page.waitFor('!' + banner)
  })

  await t.test('workshop capacity warns only above 85% on each dashboard tab and clears on refresh',async st=>{
    const {root}=await startApp(st)
    const page=await browser.newPage(st)
    await createLiveWorkspace(page,root)
    const banner='document.querySelector("#desk .capacity[role=status]")'
    assert.equal(await page.eval(banner),null)
    await page.eval(`(()=>{
      const send=window.fetch
      window.fetch=async (url,init)=>{
        const response=await send(url,init)
        if (!url.endsWith('/api/state')) return response
        const data=await response.json()
        for (const [key,entry] of Object.entries(data.capacity)) {
          entry.used=Math.floor(entry.limit*85/100)+(window.extra[key]||0)
        }
        window.readCapacity=true
        return Response.json(data)
      }
    })()`)
    const refresh=async extra=>{
      await page.eval(`window.extra=${JSON.stringify(extra)};window.readCapacity=false;window.dispatchEvent(new Event('visibilitychange'))`)
      await page.waitFor('window.readCapacity')
    }
    await refresh({})
    assert.equal(await page.eval(banner),null)
    await refresh({activeCards:1})
    await page.waitFor(banner)
    assert.match(await page.eval(banner+'.textContent'),/749 remaining/)
    await refresh({activeBytes:1})
    await page.waitFor(banner+'?.textContent.includes("Active storage")')
    assert.doesNotMatch(await page.eval(banner+'.textContent'),/Active cards|Completed history/)
    await refresh({historyBytes:1})
    await page.waitFor(banner+'?.textContent.includes("Completed history")')
    assert.doesNotMatch(await page.eval(banner+'.textContent'),/Active storage/)
    await refresh({activeCards:750,activeBytes:1,historyBytes:1})
    await page.waitFor(banner+'?.textContent.includes("full")')
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:320,height:568,deviceScaleFactor:1,mobile:true})
    for (const tab of ['board','list','team','skills']) {
      if (tab === 'skills') {
        await page.eval('document.querySelector("#more-views-trigger").click()')
        await page.eval('document.querySelector("#more-views-menu [data-action=skills]").click()')
      } else {
        await page.eval(`document.querySelector('.tabs [data-action=${tab}]').click()`)
      }
      assert.equal(await page.eval(banner+'.querySelectorAll("span").length'),3)
      assert.equal(await page.eval(banner+'.scrollWidth<='+banner+'.clientWidth'),true)
    }
    await refresh({})
    await page.waitFor('!'+banner)
  })

  await t.test('Board groups tasks by status and shares edits with the sortable List', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector(".lanes .card")')
    const groups = `[...document.querySelectorAll('.lane')].map(lane => [
      lane.querySelector('h2').textContent, ...[...lane.querySelectorAll('.card')].map(c => c.dataset.id)
    ])`
    assert.deepEqual(await page.eval(groups), [
      ['Ready 4','6','10','11','12'], ['In progress 3','4','7','9'], ['Needs attention 1','5'],
      ['In review 1','3'], ['Done 3','1','2','8'],
    ])
    assert.equal(await page.eval('new Set([...document.querySelectorAll(".lane")].map(l=>l.offsetLeft)).size'), 5)
    assert.equal(await page.eval('document.querySelector(".lanes").scrollWidth <= document.querySelector(".lanes").clientWidth'), true)
    assert.match(await page.eval('document.querySelector(".card .waiting").textContent'), /Respect the crop in Rust.*and 1 more/)
    assert.match(await page.eval('document.querySelector(".card .owner").textContent'), /Unassigned/)

    await page.focus('.card[data-id="5"]')
    await page.press('Enter')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.status.value = 'working'
      form.elements.description.value = 'Use a <b>shared camera</b>'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).dataId, '5')
    assert.deepEqual((await page.eval(groups)).slice(1,3), [['In progress 4','4','5','7','9'], ['Needs attention 0']])
    assert.equal(await page.eval(`document.querySelector('.card[data-id="5"] small').textContent`), 'Use a <b>shared camera</b>')
    await page.focus('.tabs [data-action=list]')
    await page.press('Space')
    assert.equal((await page.active()).action, 'list')
    assert.equal(await page.eval('document.querySelectorAll(".row .working").length'), 4)
    await page.eval(`document.querySelector('#sort').value = 'created'
      document.querySelector('#sort').dispatchEvent(new Event('change', { bubbles:true }))`)
    assert.deepEqual(await page.eval('[...document.querySelectorAll(".row")].map(c => c.dataset.id)'), ['1','2','3','4','5','6','7','8','9','10','11','12'])
    await page.focus('.tabs [data-action=board]')
    await page.press('Enter')
    assert.deepEqual((await page.eval(groups))[1], ['In progress 4','4','5','7','9'])
  })

  await t.test('demo keeps the reviewer distinct, clears old activity and unlocks only direct dependencies', async st => {
    const {root} = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true})
    await page.goto(root+'#demo')
    await page.waitFor('document.querySelector(".overview-agent .review")')
    const open = async selector => {
      await page.eval(`document.querySelector('${selector}').click()`)
      await page.waitFor('document.querySelector("#contents form")')
    }
    const move = async status => {
      await page.eval(`document.querySelector("#contents select[name=status]").value='${status}'
        document.querySelector("#contents form").requestSubmit()`)
      await page.waitFor('document.querySelector("#shade").hidden')
    }
    const waiting = id => page.eval(`!!document.querySelector('.card[data-id="${id}"] .waiting')`)
    const reviewer = await page.eval('document.querySelector(".overview-agent .review").closest("li").dataset.member')
    await open('.overview-agent[data-member="'+reviewer+'"] .task-link')
    assert.equal(await page.eval('document.querySelector("#contents select[name=status]").value'),'review')
    assert.notEqual(await page.eval('document.querySelector("#contents select[name=assignee]").value'),reviewer)
    assert.equal(await page.eval('document.querySelector("#contents [name=reviewRequired]").checked'),true)
    assert.equal(await page.eval('document.querySelector(".results-preview a").href.endsWith("/commit/"+document.querySelector("#contents [name=commit]").value)'),true)
    await move('ready')
    assert.equal(await page.eval('document.querySelector(".overview-agent .review")'),null)
    await open('.card[data-id="4"]')
    await move('review')
    assert.equal(await page.eval(`document.querySelector('.recent-item[data-id="4"]')`),null)
    assert.equal(await waiting('10'),true)
    await open('.card[data-id="5"]')
    await move('done')
    assert.equal(await waiting('10'),false)
    assert.equal(await waiting('11'),true)
    assert.equal(await page.eval('document.documentElement.scrollWidth<=innerWidth'),true)
    assert.equal(await page.eval('performance.getEntriesByType("resource").some(r=>r.name.includes("/api/"))'),false)
  })

  await t.test('the owner creates a card key that is shown once, replaces it and removes it', async st => {
    const {root}=await startApp(st)
    const page=await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', {width:320,height:640,deviceScaleFactor:1,mobile:true})
    const code=await createLiveWorkspace(page,root)
    const bearer=randomBytes(32).toString('base64url')
    const {id,verification}=await submitJoinRequest(root,code,'Lead',bearer)
    await page.eval(`fetch('${root}/api/requests/${id}',{method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify({role:'coordinator',verification}))}}).then(r=>r.status)`)
    const click=selector=>page.eval(`document.querySelector(${JSON.stringify(selector)}).click()`)
    const open=async()=>{ await click('[data-action=settings]'); await click('#contents [data-action=feeds]'); await page.waitFor('document.querySelector("#contents [name=name][maxlength=\\"40\\"]")') }
    const send=(key,to)=>fetch(root+'/api/feed',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({key:'one',title:'From a program',to})}).then(r=>r.status)
    const shown=()=>page.eval('document.querySelector("[aria-label=\\"Card key\\"]").value')
    await open()
    await page.eval('document.querySelector("#contents [name=name]").value="Intake <b>"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("[aria-label=\\"Card key\\"]")')
    const key=await shown()
    assert.equal(await send(key,'1'),200)
    assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth<=document.querySelector("#dialog").clientWidth'),true)
    await page.press('Escape')
    await open()
    assert.match(await page.eval('document.querySelector("#contents .stages").textContent'),/Intake <b>/)
    assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth<=document.querySelector("#dialog").clientWidth'),true)
    assert.equal(await page.eval('document.body.innerHTML.includes('+JSON.stringify(key)+')'),false)
    await click('[data-action=replace-feed]')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("[aria-label=\\"Card key\\"]")')
    const fresh=await shown()
    assert.deepEqual([await send(key,'2'),await send(fresh,'2')],[401,200])
    await page.press('Escape')
    await open()
    await click('[data-action=remove-feed]')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal(await send(fresh,'3'),401)
    await page.waitFor('[...document.querySelectorAll(".card")].some(e=>e.textContent.includes("From a program"))')
  })

  await t.test('the board shows the latest finished cards and the record keeps every one with its dates', async st => {
    const {root}=await startApp(st)
    const page=await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', {width:320,height:640,deviceScaleFactor:1,mobile:true})
    await createLiveWorkspace(page,root)
    await page.eval(`(async()=>{
      const add=async body=>{
        const response=await fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
        if(!response.ok) throw Error(await response.text())
        return response.json()
      }
      const zero=await add({title:'Zero',status:'done'})
      const first=await add({title:'First',description:'Why <b>first</b>',status:'done',evidence:'Original',commit:'abcdef1',dependsOn:[zero.id]})
      for(let i=0;i<10;i++)await add({title:'Done '+i,status:'done'})
      window.dispatchEvent(new Event('visibilitychange'))
    })()`)
    await page.waitFor('document.querySelectorAll("#lane-done ~ ul .card").length===10')
    assert.equal(await page.eval('document.querySelector("#lane-done span").textContent'),'12')
    await page.eval(`(async()=>{
      const add=async body=>{
        const response=await fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
        if(!response.ok) throw Error(await response.text())
        return response.json()
      }
      const state=await (await fetch('${root}/api/state')).json()
      const first=state.cards.find(c=>c.title==='First')
      for(let i=10;i<50;i++)await add({title:'Done '+i,status:'done'})
      await add({title:'Next',dependsOn:[first.id]})
      const last=await add({title:'Begun first'})
      window.lateCard=last.id
      window.dispatchEvent(new Event('visibilitychange'))
    })()`)
    await page.waitFor('document.querySelectorAll(".card").length===12')
    assert.equal(await page.eval('document.querySelector("#lane-done span").textContent'),'52')
    // The card that was finished last comes first.
    await page.eval(`fetch('${root}/api/cards/'+lateCard,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:1,status:'done'})})
      .then(()=>window.dispatchEvent(new Event('visibilitychange')))`)
    await page.waitFor('document.querySelectorAll(".card").length===11')
    assert.equal(await page.eval('document.querySelector("#lane-done span").textContent'),'53')
    assert.equal(await page.eval('document.querySelector("#lane-done ~ ul .task").textContent'),'Begun first')
    assert.equal(await page.eval('document.documentElement.scrollWidth'),320)
    assert.equal(await page.eval('document.querySelectorAll("#lane-done ~ ul .task")[1].textContent'),'Done 49')
    await page.eval('document.querySelector(".card").click()')
    assert.equal(await page.eval('document.querySelector("[name=dependsOn]:checked").parentNode.textContent'),'First')
    await page.press('Escape')
    await page.eval('document.querySelector("[data-action=list]").click()')
    assert.equal(await page.eval('document.querySelectorAll(".row").length'),11)

    await page.eval('document.querySelector(".board > [data-action=record]").click()')
    await page.waitFor('document.querySelectorAll(".record .row").length===50')
    assert.equal(await page.eval('document.activeElement.id'),'more-views-trigger')
    assert.match(await page.eval('document.querySelector(".record .row").textContent'),/^\s*Begun first/)
    await page.eval('document.querySelector("[data-action=older]").click()')
    // The chart, its table and the reading of one band.
    assert.equal(await page.eval('document.querySelectorAll(".weekly rect").length'),2)
    assert.equal(await page.eval('[...document.querySelectorAll(".weekly tbody tr:first-child td")].map(e=>e.textContent).join()'),'1,53')
    await page.eval('document.querySelector(".weekly rect.flow-done").dispatchEvent(new MouseEvent("click",{bubbles:true}))')
    assert.match(await page.eval('document.querySelector(".flow-note").textContent'),/^53 cards finished in the week to /)
    assert.equal(await page.eval('document.documentElement.scrollWidth'),320)
    await page.waitFor('document.querySelectorAll(".record .row").length===3')
    assert.equal(await page.eval('document.activeElement.dataset.action'),'newer')
    // A change by somebody else updates the chart, and keeps the open table and the focus.
    await page.eval(`(()=>{const s=document.querySelector(".weekly summary");s.parentNode.open=true;s.focus()})()`)
    await page.eval(`fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:'Another'})})
      .then(()=>window.dispatchEvent(new Event('visibilitychange')))`)
    await page.waitFor('document.querySelector(".weekly tbody td").textContent==="2"')
    assert.equal(await page.eval('document.querySelector(".weekly details").open'),true)
    assert.equal(await page.eval('document.activeElement.tagName'),'SUMMARY')
    await page.eval('document.querySelectorAll(".record .row")[1].click()')
    await page.waitFor('document.querySelector(".changes li")')
    for (const width of [320,1280]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', {width,height:640,deviceScaleFactor:1,mobile:width===320})
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth<=document.querySelector("#dialog").clientWidth'),true)
      assert.equal(await page.eval('document.documentElement.scrollWidth'),width)
    }
    assert.equal(await page.eval('document.querySelector("#contents pre").textContent'),'Why <b>first</b>')
    assert.match(await page.eval('document.querySelector(".changes li").textContent'),/Owner\s*Status: Done\s*Commit: abcdef1\s*Reported results\s*Original/)
    // An edit keeps a dependency that the board no longer loads.
    await page.eval('document.querySelector("#edit-finished").click()')
    await page.eval('document.querySelector("[name=title]").value="First again"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.waitFor('[...document.querySelectorAll(".record .task")].some(e=>e.textContent==="First again")')
    const saved=await page.eval(`fetch('${root}/api/record?page=2').then(r=>r.json()).then(r=>r.cards[1].dependsOn.length)`)
    assert.equal(saved,1)
    // An edit of the same length changes no total. The page still shows it.
    await page.eval('document.querySelectorAll(".record .row")[1].click()')
    await page.eval('document.querySelector("#edit-finished").click()')
    await page.eval('document.querySelector("[name=title]").value="First AGAIN"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('[...document.querySelectorAll(".record .task")].some(e=>e.textContent==="First AGAIN")')
    // A click on Newer wins over a refresh that is on its way, whichever answer comes last.
    await page.eval(`window.plainFetch=window.fetch;window.fetch=async(...a)=>{const r=await plainFetch(...a);await new Promise(d=>setTimeout(d,String(a[0]).endsWith('page=2')?250:120));return r};
      window.dispatchEvent(new Event('visibilitychange'));setTimeout(()=>document.querySelector('[data-action=newer]').click(),40)`)
    await page.waitFor('document.querySelectorAll(".record .row").length===50')
    await new Promise(resolve=>setTimeout(resolve,700))
    assert.equal(await page.eval('document.querySelectorAll(".record .row").length'),50)
    await page.eval('window.fetch=window.plainFetch;document.querySelector("[data-action=older]").click()')
    await page.waitFor('document.querySelectorAll(".record .row").length===3')
    // An unchanged refresh leaves the page alone.
    await page.eval('window.sameRow=document.querySelector(".record .row");window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(resolve=>setTimeout(resolve,300))
    assert.equal(await page.eval('window.sameRow.isConnected'),true)
    // The history of an open card loads only when it is opened.
    await page.eval('document.querySelector("[data-action=board]").click()')
    await page.eval('document.querySelector(".card").click()')
    await page.eval('document.querySelector("#card-history summary").click()')
    await page.waitFor('document.querySelector("#card-history .changes li")?.textContent.includes("Status: Ready")')
    await page.press('Escape')
  })

  await t.test('a mobile dashboard refresh preserves the visible column and focused task', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    await createLiveWorkspace(page, root)
    const add = status => page.eval(`(async () => {
      const response = await fetch('${root}/api/cards', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:'x'.repeat(180),status:'${status}'})
      })
      if (!response.ok) throw Error(await response.text())
      window.dispatchEvent(new Event('visibilitychange'))
    })()`)
    await add('done')
    await page.waitFor('document.querySelector(".card")')
    await page.focus('.card')
    const focused = await page.active()
    const scroll = 'document.querySelector(".lanes").scrollLeft'
    const before = await page.eval(scroll)
    assert.ok(before > 0)
    assert.equal(await page.eval('document.documentElement.scrollWidth'), 320)
    assert.equal(await page.eval('document.querySelector(".card").scrollWidth <= document.querySelector(".card").clientWidth'), true)
    await add('ready')
    await page.waitFor('document.querySelectorAll(".card").length === 2')
    assert.equal((await page.active()).dataId, focused.dataId)
    assert.equal(await page.eval(scroll), before)
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector(".ribbon")')
    assert.equal(await page.eval(scroll), 0)
  })

  await t.test('Skills reviews proposed steps before sharing them and shows their history', async st=>{
    const {root} = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page,root)
    const token = randomBytes(32).toString('base64url')
    const {id,verification} = await submitJoinRequest(root,code,'Rowan',token)
    const init = JSON.stringify({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({role:'coordinator',verification})})
    assert.equal(await page.eval(`fetch('${root}/api/requests/${id}',${init}).then(r=>r.status)`),200)
    const steps = 'Use <b>plain text</b> and verify the export.'
    const response = await fetch(root+'/api/skills',{method:'POST',headers:{Authorization:'Bearer '+token,
      'Content-Type':'application/json'},body:JSON.stringify({name:'check-export',description:'Before delivery',body:steps})})
    assert.equal(response.status,201)
    await page.goto(root+'#home')
    await page.goto(root+'#dashboard')
    await page.waitFor('document.querySelector("[data-action=skills]")')
    assert.equal(await page.eval('document.querySelector("[data-action=skills] .notify-dot")'),null)
    const click = selector=>page.eval(`document.querySelector('${selector}').click()`)
    await click('[data-action=skills]')
    assert.equal(await page.eval('document.querySelectorAll("[data-action=skill]").length'),0)
    assert.doesNotMatch(await page.eval('document.querySelector(".skills").textContent'),/Skills:|Propose skill:|approve an agent/)
    await click('[data-action=skill-change]')
    await page.waitFor('document.querySelector("#contents [name=verdict]")')
    assert.equal(await page.eval('document.querySelector("#contents .skill-body").textContent'),steps)
    for (const width of [390,1280]) {
      await page.cdp('Emulation.setDeviceMetricsOverride',{width,height:780,deviceScaleFactor:1,mobile:width<600})
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'),true)
    }
    await page.eval(`document.querySelector('#contents [name=verdict]').value='approved'
      document.querySelector('#contents [name=checks]').value='Compared the export.'
      document.querySelector('#contents form').requestSubmit()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector("#skill-library [data-action=skill]")')
    assert.equal(await page.eval('document.querySelector("[data-action=skills] .notify-dot")'),null)
    assert.equal(await page.eval('document.querySelector("#more-views-trigger .notify-dot")'),null)
    assert.equal((await page.active()).id,'more-views-trigger')
    await click('.skills details summary')
    await click('.skills details [data-action=skill-change]')
    await page.waitFor('document.querySelector("#contents").textContent.includes("Compared the export.")')
    assert.match(await page.eval('document.querySelector("#contents").textContent'),/Approved · Owner/)
  })

  await t.test('Skills supports mobile editing, search, safe reading and a scoped ZIP download', async st => {
    const {root} = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width:320, height:568, deviceScaleFactor:1, mobile:true })
    await createLiveWorkspace(page, root)
    const press = async selector => {
      await page.focus(selector)
      await page.press('Enter')
    }
    await press('#more-views-trigger')
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.activeElement?.dataset?.action === "record"')
    await page.press('ArrowDown')
    await page.press('Enter')
    assert.equal((await page.active()).id, 'more-views-trigger')
    await press('[data-action=new-skill]')
    const body = '\n## Compare\n\n</textarea><img src=x><a href="/">run</a>\n' + 'x'.repeat(200)
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.name.value = 'a'.repeat(64)
      form.elements.description.value = 'Review <b>copy</b>'
      form.elements.body.value = ${JSON.stringify(body)}
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector("[data-action=skill]")')
    assert.equal((await page.active()).action, 'new-skill')
    assert.equal(await page.eval('document.documentElement.scrollWidth'), 320)
    assert.match(await page.eval('document.querySelector(".skills").textContent'), /Review <b>copy<\/b>/)
    const search = value => page.eval(`(() => {
      const input = document.querySelector('#skill-search')
      input.value = ${JSON.stringify(value)}
      input.dispatchEvent(new Event('input', {bubbles:true}))
    })()`)
    await search('unmatched')
    assert.equal(await page.eval('document.querySelector("[data-action=skill]").offsetWidth'), 0)
    await search('COPY')
    await press('[data-action=skill]')
    await page.waitFor('document.querySelector(".skill-body")')
    assert.equal(await page.eval('document.querySelector(".skill-body").textContent'), body)
    assert.equal(await page.eval('document.querySelectorAll("#contents img,#contents a,#contents b").length'), 0)
    assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'), true)
    await press('#edit-skill')
    assert.equal(await page.eval('document.querySelector("#contents textarea").value'), body)
    await page.eval(`document.querySelector('#contents textarea').value = 'Second version'
      document.querySelector('#contents form').requestSubmit()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".skills").textContent.includes("Revision 2")')
    assert.equal((await page.active()).action, 'skill')
    await page.eval(`(() => {
      const make = URL.createObjectURL
      URL.createObjectURL = blob => {
        blob.arrayBuffer().then(data => window.archive = new TextDecoder().decode(data))
        return make.call(URL,blob)
      }
      HTMLAnchorElement.prototype.click = function () { window.filename = this.download }
    })()`)
    await press('[data-action=skills-zip]')
    await page.waitFor('window.filename && window.archive')
    assert.equal(await page.eval('window.filename'), 'skills.zip')
    assert.match(await page.eval('window.archive'), /^PK.*SKILL\.md.*Second version/s)
    await press('[data-action=skill]')
    await page.waitFor('document.querySelector("#remove-skill")')
    await press('#remove-skill')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#shade").hidden && !document.querySelector("[data-action=skill]")')
    assert.equal((await page.active()).id, 'more-views-trigger')
  })

  await t.test('Board and Workshop tab switches return focus to the activated tab button', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)

    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector("#desk .board [data-action=edit]")')
    assert.equal(await page.eval('document.querySelector(".tabs [data-action=team]").textContent'),'Workshop')
    assert.equal(await page.eval('document.styleSheets[0].cssRules[0].style.getPropertyValue("font-weight")'),'200 1000')

    await page.focus('.tabs [data-action="team"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".tabs [data-action=team]")?.getAttribute("aria-pressed") === "true"')
    let active = await page.active()
    assert.equal(active.tag, 'BUTTON')
    assert.equal(active.action, 'team')
    assert.equal(active.pressed, 'true')

    await page.focus('.tabs [data-action="board"]')
    await page.press('Space')
    await page.waitFor('document.querySelector(".tabs [data-action=board]")?.getAttribute("aria-pressed") === "true"')
    active = await page.active()
    assert.equal(active.tag, 'BUTTON')
    assert.equal(active.action, 'board')
    assert.equal(active.pressed, 'true')

    await createLiveWorkspace(page, root)

    await page.focus('.tabs [data-action="team"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".tabs [data-action=team]")?.getAttribute("aria-pressed") === "true"')
    active = await page.active()
    assert.equal(active.tag, 'BUTTON')
    assert.equal(active.action, 'team')
    assert.equal(active.pressed, 'true')

    await page.focus('.tabs [data-action="board"]')
    await page.press('Space')
    await page.waitFor('document.querySelector(".tabs [data-action=board]")?.getAttribute("aria-pressed") === "true"')
    active = await page.active()
    assert.equal(active.tag, 'BUTTON')
    assert.equal(active.action, 'board')
    assert.equal(active.pressed, 'true')
  })

  await t.test('dialog save and close return focus to the opening control after re-render', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    // Home Copy prompt (button temporarily disabled during fetch) -> Escape returns focus to #copy
    await page.goto(root)
    await page.waitFor('document.querySelector("#copy")')
    await page.focus('#copy')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("[data-action=finish]")')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).id, 'copy')

    await createLiveWorkspace(page, root)

    // Settings close (Escape) and save (re-render via refresh)
    await page.focus('[data-action="settings"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=name]")')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).action, 'settings')

    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=name]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=name]').value = 'Focus test cohort'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk h1")?.textContent === "Focus test cohort"')
    assert.equal((await page.active()).action, 'settings')

    // Chained dialog: Settings -> Create transfer code -> Escape returns to Settings
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents [data-action=transfer]")')
    await page.focus('#contents [data-action="transfer"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Move dashboard access"')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).action, 'settings')

    // First card from .empty [data-action="new"] -> re-render removes .empty -> focuses .tools [data-action="new"]
    await page.focus('.empty [data-action="new"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = 'Parent task'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 1')
    assert.equal((await page.active()).action, 'new')

    const parentId = await page.eval('document.querySelector("#desk [data-action=edit]").dataset.id')

    // Second card from .tools [data-action="new"]
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = 'Child task'
      form.querySelector('input[name=dependsOn]').checked = true
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 2')
    assert.equal((await page.active()).action, 'new')

    const childId = await page.eval(`([...document.querySelectorAll('#desk [data-action=edit]')].find(b => b.dataset.id !== ${JSON.stringify(parentId)}).dataset.id)`)

    // Edit card -> close with #close -> focus returns to same card
    await page.focus(`[data-action="edit"][data-id="${parentId}"]`)
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.focus('#close')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#shade").hidden')
    let active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, parentId)

    // Edit card -> save with status change (re-render + reorder) -> focus returns to same card
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents select[name=status]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('select[name=status]').value = 'working'
      form.requestSubmit()
    })()`)
    await page.waitFor(`document.querySelector("#shade").hidden && document.querySelector('[data-action=edit][data-id="${parentId}"] .status.working')`)
    active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, parentId)

    // Edit card -> Remove card -> Cancel returns to card row
    await page.focus(`[data-action="edit"][data-id="${childId}"]`)
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#remove-card")')
    await page.focus('#remove-card')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove card?"')
    await page.focus('#contents [data-action="cancel"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#shade").hidden')
    active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, childId)

    // Edit card -> Remove card -> Remove deletes card -> focus moves to remaining card row
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#remove-card")')
    await page.focus('#remove-card')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove card?"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 1')
    active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, parentId)

    // Remove the last card -> focus moves to active Board tab button
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#remove-card")')
    await page.focus('#remove-card')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove card?"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 0')
    active = await page.active()
    assert.equal(active.action, 'board')
    assert.equal(active.pressed, 'true')

    // Copy prompt on Workshop tab (button is temporarily disabled during fetch) -> Escape and Open dashboard return focus to Copy prompt
    await page.focus('.tabs [data-action="team"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".tabs [data-action=team]")?.getAttribute("aria-pressed") === "true"')
    await page.focus('[data-action="invite"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("[data-action=finish]")')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).action, 'invite')

    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("[data-action=finish]")')
    await page.eval('document.querySelector("#desk [data-action=invite]").dataset.beforeFinish = "1"')
    await page.focus('[data-action="finish"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk [data-action=invite]") && !document.querySelector("#desk [data-action=invite]").dataset.beforeFinish')
    assert.equal((await page.active()).action, 'invite')

    // Demo card edit save -> focus returns to same card row
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector("[data-action=edit][data-id=\'6\']")')
    await page.focus('[data-action="edit"][data-id="6"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = 'Compare the edges of cropped frames'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, '6')
  })

  await t.test('approve and deny move focus to the next request row (never an action button) or active tab', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)

    const alpha = await submitJoinRequest(root, code, 'Alpha')
    const beta = await submitJoinRequest(root, code, 'Beta')
    const gamma = await submitJoinRequest(root, code, 'Gamma')

    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor('document.querySelectorAll(".requests li").length === 3')

    // Approve Alpha with Enter -> focus moves to Beta's <li> row (never Beta's Approve button).
    await page.focus(`.requests [data-action="approve"][data-id="${alpha.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 2')
    let active = await page.active()
    assert.equal(active.tag, 'LI')
    assert.equal(active.action, '')
    assert.match(await page.eval('document.activeElement.textContent'), /Beta/)

    // A second Enter must NOT approve Beta.
    await page.press('Enter')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelectorAll(".requests li").length'), 2)

    // Explicitly focus Beta's Approve button -> approve Beta -> focus moves to Gamma's <li> row.
    await page.focus(`.requests [data-action="approve"][data-id="${beta.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 1')
    active = await page.active()
    assert.equal(active.tag, 'LI')
    assert.equal(active.action, '')
    assert.match(await page.eval('document.activeElement.textContent'), /Gamma/)

    // Deny Gamma (last request on Board tab) -> focus moves to active Board tab button
    await page.focus(`.requests [data-action="deny"][data-id="${gamma.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 0')
    active = await page.active()
    assert.equal(active.action, 'board')
    assert.equal(active.pressed, 'true')

    // Deny flow with multiple remaining requests on Workshop tab
    const delta = await submitJoinRequest(root, code, 'Delta')
    const epsilon = await submitJoinRequest(root, code, 'Epsilon')
    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor('document.querySelectorAll(".requests li").length === 2')
    await page.focus('.tabs [data-action="team"]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".tabs [data-action=team]")?.getAttribute("aria-pressed") === "true"')

    await page.focus(`.requests [data-action="deny"][data-id="${delta.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 1')
    active = await page.active()
    assert.equal(active.tag, 'LI')
    assert.equal(active.action, '')
    assert.match(await page.eval('document.activeElement.textContent'), /Epsilon/)

    // A second Enter must NOT deny Epsilon.
    await page.press('Enter')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelectorAll(".requests li").length'), 1)

    await page.focus(`.requests [data-action="deny"][data-id="${epsilon.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 0')
    active = await page.active()
    assert.equal(active.action, 'team')
    assert.equal(active.pressed, 'true')

    // Browser requests (desk & Add-a-browser dialog): double Enter approves at most one browser.
    const signInCode = await page.eval(`fetch('${root}/api/browsers/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).then(d => d.code)`)
    const askBrowser = async name => {
      const res = await fetch(root + '/api/browsers/requests', {
        method: 'POST',
        headers: { Origin: new URL(root).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: signInCode, name }),
      })
      assert.equal(res.status, 201)
      return res.json()
    }
    const b1 = await askBrowser('Studio Mac')
    const b2 = await askBrowser('Stranger Laptop')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".requests [data-action=approve-browser]").length === 2')
    await page.focus(`.requests [data-action="approve-browser"][data-id="${b1.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests [data-action=approve-browser]").length === 1')
    active = await page.active()
    assert.equal(active.tag, 'LI')
    assert.equal(active.action, '')
    assert.match(await page.eval('document.activeElement.textContent'), /Stranger Laptop/)
    await page.press('Enter')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelectorAll(".requests [data-action=approve-browser]").length'), 1)

    // In Add-a-browser dialog with two pending requests, Enter moves focus to the next <li> and second Enter does not approve it.
    const b3 = await askBrowser('Unverified Phone')
    await page.focus('[data-action="add-browser"]')
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll("#dialog-requests [data-action=approve-browser]").length === 2')
    await page.focus(`#dialog-requests [data-action="approve-browser"][data-id="${b2.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll("#dialog-requests [data-action=approve-browser]").length === 1')
    active = await page.active()
    assert.equal(active.tag, 'LI')
    assert.equal(active.action, '')
    assert.match(await page.eval('document.activeElement.textContent'), /Unverified Phone/)
    await page.press('Enter')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelectorAll("#dialog-requests [data-action=approve-browser]").length'), 1)
    // Background refresh while focused on a request <li> keeps focus on that <li> (never drops to body or jumps to a button).
    await page.focus(`#dialog-requests [data-action="deny-browser"][data-id="${b3.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-requests")?.hidden')
    active = await page.active()
    assert.equal(active.action, 'cancel')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    // Remove agent dialogs on Workshop tab -> next remove button, then Workshop tab when none left
    const memberIds = await page.eval('[...document.querySelectorAll("#desk [data-action=remove]")].map(b => b.dataset.id)')
    assert.equal(memberIds.length, 2)
    await page.focus(`[data-action="remove"][data-id="${memberIds[1]}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove agent?"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=remove]").length === 1')
    active = await page.active()
    assert.equal(active.action, 'remove')
    assert.equal(active.dataId, memberIds[0])

    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove agent?"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=remove]").length === 0')
    active = await page.active()
    assert.equal(active.action, 'team')
    assert.equal(active.pressed, 'true')
  })

  await t.test('the owner can cancel, delegate and recover from a concurrent handoff in Workshop', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const first = await submitJoinRequest(root, code, 'River')
    const next = await submitJoinRequest(root, code, 'Lake')
    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    for (const {id} of [first,next]) {
      const button = '[data-action="approve"][data-id="'+id+'"]'
      await page.waitFor(`document.querySelector('${button}')`)
      await page.focus(button)
      await page.press('Enter')
      await page.waitFor(`!document.querySelector('${button}')`)
    }
    await page.focus('.tabs [data-action="team"]')
    await page.press('Enter')
    const current = () => page.eval('document.querySelector(".agent:has(strong) h3").textContent')
    const open = async () => {
      await page.focus('.agent [data-action="delegate"]')
      await page.press('Enter')
      await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents form")')
    }
    const submit = async () => {
      await page.focus('#contents form .primary')
      await page.press('Enter')
      await page.waitFor('document.querySelector("#shade").hidden')
    }
    assert.equal(await current(),'River')
    assert.equal(await page.eval('document.querySelectorAll(".agent [data-action=delegate]").length'),1)
    await open()
    assert.match(await page.eval('document.querySelector("#contents").textContent'),/Lake.*River/)
    await page.press('Escape')
    assert.equal((await page.active()).action,'delegate')
    assert.equal(await current(),'River')
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:320,height:568,deviceScaleFactor:1,mobile:true})
    await open()
    assert.ok(await page.eval('[...document.querySelectorAll(".agent,#dialog")].every(e=>e.scrollWidth<=e.clientWidth)'))
    await submit()
    assert.equal(await current(),'Lake')
    await open()
    // Another owner tab changes the term while the confirmation is open.
    await page.eval(`(async()=>{
      const url='${root}/api/'
      for (const memberId of ['${first.id}','${next.id}']) {
        const { leadership } = await (await fetch(url+'state')).json()
        const result = await fetch(url+'coordinator',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({term:leadership.term,memberId})})
        if (!result.ok) throw Error('Handoff failed')
      }
    })()`)
    await submit()
    await page.waitFor('document.querySelector("#notice").textContent.includes("workshop changed")')
    assert.equal(await current(),'Lake')
  })

  await t.test('Workshop refreshes working cards and stages independently of check-ins', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page,root)
    const call = (path,body,method='POST') => page.eval(`(async()=>{
      const response = await fetch(${JSON.stringify(root+'/api/'+path)}, {
        method:${JSON.stringify(method)}, headers:{'Content-Type':'application/json'}, body:${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name,role) => {
      const {id,verification} = await submitJoinRequest(root,code,name)
      await call('requests/'+id,{role,verification})
      return id
    }
    const lead = await join('River','coordinator')
    const member = await join('Lake','member')
    const stage = await call('stages',{name:'Checking output',status:'working'})
    const title = '<b>Chart</b> & '+'x'.repeat(150)
    const card = await call('cards',{title,assignee:member,stage:stage.id})
    for (const status of ['ready','review','blocked','done']) {
      await call('cards',{title:status,assignee:lead,status})
    }
    const refresh = () => page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await refresh()
    await page.waitFor('document.querySelectorAll(".card").length===5')
    await page.focus('.tabs [data-action=team]')
    await page.press('Enter')
    const activity = `[...document.querySelectorAll(".agent")].map(row=>[
      row.querySelector('h3').textContent,
      ...[...row.querySelectorAll('.activity')].map(el=>el.textContent.replace(/\\s+/g,' ').trim())
    ])`
    assert.deepEqual(await page.eval(activity),[['River','Coordinating'],['Lake','Working '+title+' · Checking output']])
    assert.match(await page.eval('document.querySelector(".agent .meta").textContent'),/Coordinator · Checked in/)
    assert.equal(await page.eval('document.querySelector(".activity b")'),null)
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:320,height:568,deviceScaleFactor:1,mobile:true})
    assert.ok(await page.eval('[...document.querySelectorAll(".agent,.activity")].every(el=>el.scrollWidth<=el.clientWidth)'))
    await page.focus('.agent [data-action=delegate]')
    const moved = await call('cards/'+card.id,{revision:card.revision,assignee:lead,title:'Chart'},'PATCH')
    await call('cards',{title:'Map',assignee:lead,status:'working'})
    await refresh()
    await page.waitFor('document.querySelectorAll(".agent:first-child .working").length===2')
    assert.deepEqual(await page.eval(activity),[['River','Working Chart · Checking output','Working Map'],['Lake','Idle']])
    assert.equal((await page.active()).action,'delegate')
    await call('cards/'+card.id,{revision:moved.revision,status:'review'},'PATCH')
    await refresh()
    await page.waitFor('document.querySelectorAll(".agent .working").length===1')
    assert.deepEqual(await page.eval(activity),[['River','Working Map'],['Lake','Idle']])
    await page.focus('.agent [data-action=rename]')
    await page.press('Enter')
    assert.equal(await page.eval('document.querySelector("#contents input").value'),'River')
    await page.eval('document.querySelector("#contents input").value="Lead"')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".agent h3").textContent==="Lead"')
    assert.equal((await page.active()).action,'rename')
    assert.deepEqual(await page.eval(activity),[['Lead','Working Map'],['Lake','Idle']])
  })

  await t.test('Drain and Allow work update the roster, bulk controls and assignment choices on mobile',async st=>{
    const {root}=await startApp(st)
    const page=await browser.newPage(st)
    const code=await createLiveWorkspace(page,root)
    const lead=await submitJoinRequest(root,code,'River')
    const worker=await submitJoinRequest(root,code,'Lake')
    const press=async s=>{
      await page.waitFor(`document.querySelector('${s}')`)
      await page.focus(s)
      await page.press('Enter')
    }
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:320,height:568,deviceScaleFactor:1,mobile:true})
    await page.goto(root+'#home')
    await page.goto(root+'#dashboard')
    for (const {id} of [lead,worker]) {
      const selector=`[data-action=approve][data-id="${id}"]`
      await press(selector)
      await page.waitFor(`!document.querySelector('${selector}')`)
    }
    await press('.tabs [data-action=team]')
    await press(`.agent [data-action=drain][data-id="${worker.id}"]`)
    await page.waitFor('document.activeElement.dataset.action==="allow-work"')
    assert.equal((await page.active()).dataId,worker.id)
    assert.match(await page.eval('document.querySelector(".agent:has([data-action=allow-work])").textContent'),/Lake.*Drained/s)
    assert.ok(await page.eval('!document.querySelector(".agent [data-action=delegate]")'))
    assert.ok(await page.eval('document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll(".rotation,.agent")].every(e=>e.scrollWidth<=e.clientWidth)'))
    await press('.tabs [data-action=board]')
    await press('[data-action=new]')
    assert.deepEqual(await page.eval('[...document.querySelectorAll("select[name=assignee] option")].map(o=>o.textContent)'),['Unassigned','River'])
    await page.press('Escape')
    await press('.tabs [data-action=team]')
    await press('.rotation [data-action=drain]')
    await page.waitFor('document.querySelectorAll(".agent [data-action=allow-work]").length===2')
    assert.match(await page.eval('document.querySelector(".rotation").textContent'),/New agents join drained/)
    await press('.rotation [data-action=allow-work]')
    await page.waitFor('document.querySelectorAll(".agent [data-action=drain]").length===2')
    assert.ok(await page.eval('document.querySelector(".agent [data-action=delegate]")!==null'))
  })

  await t.test('cohort prompts and boards stay separate while the owner shares a coordinator room',async st=>{
    const { root }=await startApp(st)
    const page=await browser.newPage(st)
    const original=await createLiveWorkspace(page,root)
    const press=async selector=>{
      await page.focus(selector)
      await page.press('Enter')
    }
    const prompt=async()=>{
      await press('#desk [data-action=invite]')
      await page.waitFor('document.querySelector("#contents strong")')
      const code=await page.eval('document.querySelector("#contents strong").textContent')
      await page.press('Escape')
      return code
    }
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:true})
    await press('#desk [data-action=create]')
    await page.eval('document.querySelector("#contents input").value="Research"')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="Research"')
    assert.ok(await page.eval('document.querySelector(".switch bdi").getBoundingClientRect().right < document.querySelector(".switch svg").getBoundingClientRect().left'))
    const second=await prompt()
    assert.ok(!second.includes(original))
    const [,code]=second.match(/join ([A-Z0-9]{4}-[A-Z0-9]{4})/)
    const token=randomBytes(32).toString('base64url')
    const person=await submitJoinRequest(root,code,'Studio',token)
    await page.eval('location.reload()').catch(()=>{})
    await page.waitFor(`document.querySelector('[data-id="${person.id}"]')`)
    await press('.requests [data-action=approve]')
    await page.waitFor('!document.querySelector(".requests")')
    await press('.tabs [data-action=team]')
    assert.match(await page.eval('document.querySelector(".channel .meta").textContent'),/^Optional cross-workshop backchannel for coordinators only\./)
    assert.match(await page.eval('document.querySelector(".channel .meta").textContent'),/share one private room/)
    assert.equal(await page.eval('document.querySelector(".channel a")'),null)
    await press('[data-action=channel-invite]')
    await page.waitFor('document.querySelector("#contents strong")')
    const short=await page.eval('document.querySelector("#contents strong").textContent')
    const [,invitation]=short.match(/Coordinator Backchannel with code ([A-Z0-9]{4}-[A-Z0-9]{4})/)
    assert.notEqual(invitation,code)
    await page.press('Escape')
    await page.waitFor('document.querySelector("[data-action=channel-revoke]")')
    const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'}
    const request=await fetch(root+'/api/channel/join',{method:'POST',headers,body:JSON.stringify({code:invitation})})
    assert.equal(request.status,201)
    assert.equal((await fetch(root+'/api/channel/messages',{headers})).status,403)
    const {verification}=await request.json()
    await page.goto(root+'#home')
    await page.goto(root+'#dashboard')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="Research"')
    await press('.tabs [data-action=team]')
    assert.equal(await page.eval('document.querySelector(".channel-peer strong").textContent'),verification)
    await press('.channel-peer [data-action=channel-approve]')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#shade").hidden && !document.querySelector(".channel-peer strong")')
    assert.equal((await fetch(root+'/api/channel/messages',{headers})).status,200)
    await press('#desk [data-action=cohorts]')
    await press('#contents [data-action=switch][aria-current=false]')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="My workshop"')
    assert.ok((await prompt()).includes(original))
    assert.equal(await page.eval('document.querySelectorAll(".requests, .channel").length'),0)
    await press('.tabs [data-action=team]')
    assert.match(await page.eval('document.querySelector(".channel-peer").textContent'),/Studio/)
    assert.equal(await page.eval('document.querySelector(".channel-peer [data-action=channel-approve]")'),null)
    await press('.tabs [data-action=list]')
    assert.ok((await prompt()).includes(original))
    // Simulate a fresh tab with the same owner cookies but no previous choice.
    await page.eval('sessionStorage.clear()')
    await page.goto(root+'?fresh#home')
    await press('#copy')
    await page.waitFor('document.querySelectorAll("#contents [data-action=switch]").length===2')
    await press('#contents li:last-child [data-action=switch]')
    await page.waitFor('document.querySelector("#contents strong")')
    assert.equal(await page.eval('document.querySelector("#contents strong").textContent'),second)
    await press('[data-action=finish]')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="Research"')
    await press('.tabs [data-action=team]')
    assert.ok(await page.eval('document.querySelector(".agent h3").textContent==="Studio"'))
    assert.ok(await page.eval('document.documentElement.scrollWidth<=innerWidth'))
    await press('#desk [data-action=remove]')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#shade").hidden && !document.querySelector(".agent")')
    assert.ok(await page.eval('document.querySelector("[data-action=channel-revoke]")!==null'))
    await press('#desk [data-action=settings]')
    await press('#contents [data-action=delete-cohort]')
    assert.match(await page.eval('document.querySelector("#contents").textContent'),/keep the shared Backchannel/)
    await page.eval('document.querySelector("#contents input").value="Research"')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="My workshop"')
    assert.ok((await prompt()).includes(original))
  })

  await t.test('a second browser signs in with a code, and Workshop lists, approves and removes browsers', async st => {
    const { root } = await startApp(st)
    const owner = await browser.newPage(st)
    const laptop = await browser.newPage(st)
    const code = await createLiveWorkspace(owner, root)
    const press = async (page, selector) => { await page.focus(selector); await page.press('Enter') }
    const title = page => page.eval('document.querySelector("#shade").hidden ? "" : document.querySelector("#dialog-title").textContent')
    const cohort = async page => {
      await page.goto(root + '#home')
      await page.goto(root + '#dashboard')
      await page.waitFor('document.querySelector(".tabs [data-action=team]")')
      await press(page, '.tabs [data-action="team"]')
      await page.waitFor('document.querySelector(".browsers")')
    }
    const rows = page => page.eval(`[...document.querySelectorAll('.browsers li')].map(li =>
      [li.querySelector('h3').textContent, li.querySelector('.meta').textContent, !!li.querySelector('[data-action=remove-browser]')])`)
    const fits = page => page.eval('[...document.querySelectorAll(".browsers li,.requests li,#dialog")].every(e=>e.scrollWidth<=e.clientWidth)')
    const narrow = page => page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    const status = page => page.eval(`fetch(${JSON.stringify(root + '/api/state')}).then(r => r.status)`)

    // A cohort lists the browser that created it. It needs a coordinator before it adds another.
    await cohort(owner)
    assert.deepEqual(await rows(owner), [['First browser', 'This browser', false]])
    await press(owner, '.browsers [data-action="add-browser"]')
    await owner.waitFor('document.querySelector("#notice").textContent === "Approve your coordinator first"')
    const lead = await submitJoinRequest(root, code, 'Lead')
    await cohort(owner)
    await press(owner, `[data-action="approve"][data-id="${lead.id}"]`)
    await owner.waitFor('!document.querySelector(".requests")')

    const codeRequests = () => owner.eval('performance.getEntriesByType("resource").filter(r => r.name.endsWith("/api/browsers/code")).length')
    const before = await codeRequests()
    await press(owner, '.browsers [data-action="add-browser"]')
    await owner.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input")')
    assert.equal(await title(owner), 'Add a browser')
    const signInCode = await owner.eval('document.querySelector("#contents input").value')
    assert.match(signInCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    assert.notEqual(signInCode, code)
    assert.match(await owner.eval('document.querySelector("#contents").textContent'), /“Sign in with a code”/)
    const qr = '#contents .switch-qr-code svg'
    assert.ok(await owner.eval(`document.querySelector('${qr}')?.getBoundingClientRect().width > 100`), 'Add a browser must show a scannable QR code')
    const label = 'Sign-in QR code for My workshop'
    assert.equal(await owner.eval(`document.querySelector('${qr}').getAttribute("aria-label")`), label)
    const expected = qrSvg(root + '#sign-in=' + signInCode, label)
    assert.equal(await owner.eval(`document.querySelector('${qr} path').getAttribute("d")`), expected.match(/d="([^"]+)"/)[1])
    await owner.eval('window.savedNow = Date.now; Date.now = () => window.savedNow() + 3600000')
    await owner.waitFor(`!document.querySelector('${qr}')`, 8000)
    await owner.eval('Date.now = window.savedNow; delete window.savedNow')
    assert.equal(await codeRequests(), before + 1)
    await owner.press('Escape')
    assert.equal((await owner.active()).action, 'add-browser')
    await press(owner, '#desk [data-action="cohorts"]')
    await owner.waitFor('document.querySelector("#contents [data-action=sign-in]")')
    await owner.press('Escape')

    // The new browser has no cohort. It asks with the code and a name, then shows its pairing code.
    await narrow(laptop)
    await laptop.goto(root + '#dashboard')
    await laptop.waitFor('document.querySelector("#desk [data-action=sign-in]")')
    const ask = async (signIn, name) => {
      if (await title(laptop) !== 'Sign in with a code') {
        await press(laptop, '#desk [data-action="sign-in"]')
        await laptop.waitFor('document.querySelector("#contents input[name=code]")')
      }
      await laptop.eval(`(() => {
        const form = document.querySelector('#contents form')
        form.querySelector('[name=code]').value = ${JSON.stringify(signIn)}
        form.querySelector('[name=name]').value = ${JSON.stringify(name)}
        form.requestSubmit()
      })()`)
    }
    const waiting = async name => {
      await laptop.waitFor('document.querySelector("#dialog-title").textContent === "Waiting for approval"')
      const pairing = await laptop.eval('document.querySelector("#contents strong").textContent')
      assert.match(pairing, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
      assert.notEqual(pairing, signInCode)
      assert.ok((await laptop.eval('document.querySelector("#contents").textContent')).includes(name))
      assert.ok(await fits(laptop))
      // The browser holds no readable credential and no access before approval.
      assert.equal(await laptop.eval('document.cookie'), '')
      assert.equal(await status(laptop), 401)
      await cohort(owner)
      await owner.waitFor('document.querySelector(".requests [data-action=approve-browser]")')
      assert.deepEqual(await owner.eval(`[...document.querySelectorAll('.requests li')].filter(li => li.querySelector('[data-action=approve-browser]')).map(li =>
        [li.querySelector('h3').textContent, li.querySelector('strong').textContent])`), [[name, pairing]])
    }
    await ask('AAAA-2222', 'Laptop')
    await laptop.waitFor('!document.querySelector("#error").hidden')
    assert.equal(await laptop.eval('document.querySelector("#error").textContent'), 'Invalid sign-in code or request')
    // A name with markup shows as text on both browsers.
    const markup = 'Laptop <img src=x onerror=window.pwned=1>'
    await ask(' ' + signInCode.toLowerCase() + ' ', markup)
    await waiting(markup)

    // Deny: the request leaves both browsers. A join request that waits too does not take the focus.
    const member = await submitJoinRequest(root, code, 'Member')
    await cohort(owner)
    await owner.waitFor('document.querySelector(".requests [data-action=deny-browser]") && document.querySelector(".requests [data-action=approve]")')
    await narrow(owner)
    assert.ok(await fits(owner))
    await press(owner, '.requests [data-action="deny-browser"]')
    await owner.waitFor('!document.querySelector(".requests [data-action=deny-browser]")')
    assert.equal((await owner.active()).action, 'team')
    await laptop.waitFor('document.querySelector("#shade").hidden', 15000)
    assert.equal(await laptop.eval('document.querySelector("#notice").textContent'), 'Sign-in request denied or expired.')
    assert.equal((await laptop.active()).action, 'sign-in')
    assert.deepEqual([await owner.eval('window.pwned'), await laptop.eval('window.pwned')], [undefined, undefined])

    // Cancel: the new browser withdraws its own request. A code without its hyphen works.
    await ask(signInCode.replace('-', ''), 'Laptop')
    await waiting('Laptop')
    await press(laptop, '#contents [data-action="cancel"]')
    await laptop.waitFor('document.querySelector("#shade").hidden')
    await cohort(owner)
    await owner.waitFor('!document.querySelector(".requests [data-action=approve-browser]")')
    // Deny in the other section: focus does not move to a browser request's Approve button.
    await ask(signInCode, 'Laptop')
    await laptop.waitFor('document.querySelector("#dialog-title").textContent === "Waiting for approval"')
    await cohort(owner)
    await owner.waitFor('document.querySelector(".requests [data-action=approve-browser]") && document.querySelector(".requests [data-action=deny]")')
    await press(owner, `.requests [data-action="deny"][data-id="${member.id}"]`)
    await owner.waitFor('!document.querySelector(".requests [data-action=deny]")')
    assert.equal((await owner.active()).action, 'team')
    await press(laptop, '#contents [data-action="cancel"]')
    await laptop.waitFor('document.querySelector("#shade").hidden')
    await cohort(owner)
    await owner.waitFor('!document.querySelector(".requests")')

    // Leaving the page while the request waits withdraws it.
    await ask(signInCode, 'Laptop')
    await waiting('Laptop')
    await laptop.goto('about:blank')
    const pending = () => owner.eval(`fetch(${JSON.stringify(root + '/api/state')}).then(r => r.json()).then(s => s.browserRequests.length)`)
    for (let i = 0; i < 50 && await pending(); i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(await pending(), 0)
    await cohort(owner)
    assert.equal(await owner.eval('document.querySelector(".requests")'), null)
    await laptop.goto(root + '#dashboard')
    await laptop.waitFor('document.querySelector("#desk [data-action=sign-in]")')
    assert.equal(await laptop.eval('document.cookie'), '')
    assert.equal(await status(laptop), 401)

    // Cancel just after the approval: the browser gives its access back.
    await laptop.eval('window.keptInterval = window.setInterval; window.setInterval = () => 0')
    await ask(signInCode, 'Laptop')
    await waiting('Laptop')
    await press(owner, '.requests [data-action="approve-browser"]')
    await owner.waitFor('document.querySelectorAll(".browsers li").length === 2')
    await press(laptop, '#contents [data-action="cancel"]')
    await laptop.waitFor('document.querySelector("#shade").hidden')
    await laptop.eval('window.setInterval = window.keptInterval')
    await owner.waitFor('document.querySelectorAll(".browsers li").length === 1', 15000)
    assert.equal(await status(laptop), 401)
    assert.equal(await laptop.eval('document.cookie'), '')

    // Approve: the new browser opens the dashboard and both browsers list each other.
    // The owner's sign-in code still works after the other browser left.
    await ask(signInCode, 'Laptop')
    await waiting('Laptop')
    await press(owner, '.requests [data-action="approve-browser"]')
    await owner.waitFor('document.querySelectorAll(".browsers li").length === 2')
    assert.deepEqual(await rows(owner), [['First browser', 'This browser', true], ['Laptop', 'Seen just now', true]])
    assert.ok(await fits(owner))
    await laptop.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk [data-action=settings]")', 15000)
    assert.equal(await status(laptop), 200)
    await press(laptop, '.tabs [data-action="team"]')
    assert.deepEqual(await rows(laptop), [['First browser', 'Seen just now', true], ['Laptop', 'This browser', true]])
    assert.ok(await fits(laptop))

    // The owner removes the other browser.
    await press(owner, '.browsers li:last-child [data-action="remove-browser"]')
    await owner.waitFor('document.querySelector("#dialog-title").textContent === "Remove browser?"')
    assert.match(await owner.eval('document.querySelector("#contents").textContent'), /Laptop will lose access\./)
    assert.ok(await fits(owner))
    await owner.eval('document.querySelector("#contents form").requestSubmit()')
    await owner.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll(".browsers li").length === 1')
    assert.equal((await owner.active()).action, 'team')
    assert.equal(await status(laptop), 401)
    await laptop.goto(root + '#home')
    await laptop.goto(root + '#dashboard')
    await laptop.waitFor('document.querySelector("#desk [data-action=sign-in]")')

    // A browser can remove itself while another one stays signed in.
    await ask(signInCode, 'Laptop')
    await waiting('Laptop')
    await press(owner, '.requests [data-action="approve-browser"]')
    await laptop.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk [data-action=settings]")', 15000)
    await press(laptop, '.tabs [data-action="team"]')
    await press(laptop, '.browsers li:last-child [data-action="remove-browser"]')
    await laptop.waitFor('document.querySelector("#dialog-title").textContent === "Remove browser?"')
    assert.match(await laptop.eval('document.querySelector("#contents").textContent'), /This browser will lose access\./)
    await laptop.eval('document.querySelector("#contents form").requestSubmit()')
    await laptop.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk [data-action=sign-in]")')
    assert.equal(await status(laptop), 401)
    await cohort(owner)
    assert.deepEqual(await rows(owner), [['First browser', 'This browser', false]])
  })

  await t.test('an established peer browser adds another workshop from Workshop -> Browsers and approves live', async st => {
    const { root } = await startApp(st)
    const owner = await browser.newPage(st)
    const peer = await browser.newPage(st)
    const press = async (page, selector) => { await page.focus(selector); await page.press('Enter') }
    const fits = page => page.eval('[...document.querySelectorAll(".browsers li,.browsers .channel-tools,.requests li,#dialog")].every(e=>e.scrollWidth<=e.clientWidth)')
    const narrow = page => page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })

    // Owner establishes a workshop with a coordinator.
    const ownerCode = await createLiveWorkspace(owner, root)
    const lead = await submitJoinRequest(root, ownerCode, 'Lead')
    await owner.goto(root + '#home')
    await owner.goto(root + '#dashboard')
    await owner.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await press(owner, `[data-action="approve"][data-id="${lead.id}"]`)
    await owner.waitFor('!document.querySelector(".requests")')

    // Peer already has its own workshop established.
    await createLiveWorkspace(peer, root)
    await peer.goto(root + '#home')
    await peer.goto(root + '#dashboard')
    await peer.waitFor('document.querySelector("#desk [data-action=settings]")')
    await press(peer, '#desk [data-action="settings"]')
    await peer.waitFor('document.querySelector("#contents input[name=name]")')
    await peer.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('[name=name]').value = 'Peer Workshop'
      form.requestSubmit()
    })()`)
    await peer.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk h1")?.textContent === "Peer Workshop"')

    // Owner opens Add a browser on narrow viewport, sees workshop name, readable code and Copy code button.
    await narrow(owner)
    await press(owner, '.tabs [data-action="team"]')
    await owner.waitFor('document.querySelector(".browsers [data-action=add-browser]")')
    await press(owner, '.browsers [data-action="add-browser"]')
    await owner.waitFor('document.querySelector("#sign-in-code")')
    assert.equal(await owner.eval('document.querySelector("#contents .switch-qr-code svg")'), null)
    const signInCode = await owner.eval('document.querySelector("#sign-in-code").value')
    assert.match(signInCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    const dialogText = await owner.eval('document.querySelector("#contents").textContent')
    assert.match(dialogText, /Share My workshop with another browser/)
    assert.match(dialogText, /Workshop → Browsers/)
    assert.match(dialogText, /Switch workshop/)
    assert.ok(await fits(owner))
    await owner.eval(`(() => {
      window.__copied = ''
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied = text } }
      })
    })()`)
    await press(owner, '#contents .copy-code')
    await owner.waitFor('document.querySelector("#contents .copy-tip")?.textContent.trim() === "Copied"')
    assert.equal(await owner.eval('window.__copied'), signInCode)
    assert.equal(await owner.eval('document.querySelector("#contents .copy-code").disabled'), false)
    assert.ok(await fits(owner))

    // Peer opens Workshop -> Browsers and signs in directly from there without losing Peer Workshop.
    await narrow(peer)
    await press(peer, '.tabs [data-action="team"]')
    await peer.waitFor('document.querySelector(".browsers [data-action=sign-in]")')
    assert.ok(await fits(peer))
    await press(peer, '.browsers [data-action="sign-in"]')
    await peer.waitFor('document.querySelector("#contents input[name=code]")')
    assert.match(await peer.eval('document.querySelector("#contents").textContent'), /Your other workshops stay in this browser\./)
    await peer.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('[name=code]').value = ${JSON.stringify(signInCode.toLowerCase().replace('-', ' '))}
      form.querySelector('[name=name]').value = 'Studio Mac'
      form.requestSubmit()
    })()`)
    await peer.waitFor('document.querySelector("#dialog-title").textContent === "Waiting for approval"')
    const pairing = await peer.eval('document.querySelector("#contents .pairing-code strong").textContent')
    assert.match(pairing, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    assert.ok(await fits(peer))

    // Owner's still-open Add a browser dialog receives the request live and approves it in place.
    await owner.waitFor('document.querySelector("#dialog-requests [data-action=approve-browser]")', 10000)
    assert.equal(await owner.eval('document.querySelector("#dialog-requests strong").textContent'), pairing)
    assert.match(await owner.eval('document.querySelector("#dialog-requests").textContent'), /Studio Mac/)
    assert.ok(await fits(owner))
    await press(owner, '#dialog-requests [data-action="approve-browser"]')
    await owner.waitFor('document.querySelector("#dialog-requests")?.hidden && document.querySelector("#notice").textContent === "Studio Mac approved."')
    await press(owner, '#contents [data-action="cancel"]')
    await owner.waitFor('document.querySelector("#shade").hidden')
    assert.deepEqual(await owner.eval('[...document.querySelectorAll(".browsers li h3")].map(el => el.textContent)'), ['First browser', 'Studio Mac'])

    // Peer switches to My workshop, keeps Peer Workshop in Switch workshop, and pre-fills its browser name next time.
    await peer.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk h1")?.textContent === "My workshop"', 15000)
    await press(peer, '#desk [data-action="cohorts"]')
    await peer.waitFor('document.querySelectorAll("#contents .cohorts li").length === 2')
    assert.deepEqual(
      await peer.eval('[...document.querySelectorAll("#contents .cohorts bdi")].map(el => el.textContent).sort()'),
      ['My workshop', 'Peer Workshop']
    )
    await press(peer, '#contents [data-action="sign-in"]')
    await peer.waitFor('document.querySelector("#contents input[name=name]")')
    assert.equal(await peer.eval('document.querySelector("#contents input[name=name]").value'), 'Studio Mac')
    await peer.press('Escape')
  })

  await t.test('Stages add named columns after their status, and the card editor moves a card into a stage', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api' + path)}, {
        method:${JSON.stringify(method)}, headers:{'Content-Type':'application/json'}, body:${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      const data = await response.json()
      window.dispatchEvent(new Event('visibilitychange'))
      return data
    })()`)
    const build = await call('/cards', { title: 'Build the page' })
    const approval = await call('/cards', { title: 'Check the page', status: 'review' })
    await page.waitFor('document.querySelectorAll(".lanes .card").length === 2')
    const groups = `[...document.querySelectorAll('.lane')].map(lane => [
      lane.querySelector('h2').textContent.replace(/\\s+/g, ' ').trim(), ...[...lane.querySelectorAll('.card')].map(c => c.dataset.id)
    ])`
    const shown = '!document.querySelector("#shade").hidden'
    const hidden = 'document.querySelector("#shade").hidden'
    const rows = '[...document.querySelectorAll("#contents .stages li")].map(li => li.querySelector(".task").textContent.replace(/\\s+/g, " ").trim())'
    const openStages = async () => {
      await page.focus('.tools [data-action=stages]')
      await page.press('Enter')
      await page.waitFor(shown + ' && document.querySelector("#contents input[name=name]")')
    }
    const addStage = (name, status) => page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.name.value = ${JSON.stringify(name)}
      form.elements.status.value = ${JSON.stringify(status)}
      form.requestSubmit()
    })()`)

    // The control is on Board only.
    assert.equal(await page.eval('document.querySelector(".tools [data-action=stages]").textContent'), 'Stages')
    await openStages()
    assert.equal(await page.eval('document.querySelector("#dialog-title").textContent'), 'Stages')
    assert.equal(await page.eval('document.querySelector("#no-stages").textContent'), 'No stages yet.')
    assert.deepEqual(await page.eval('[...document.querySelector("#contents select[name=status]").options].map(o => o.textContent)'),
      ['Ready', 'In progress', 'Needs attention', 'In review', 'Done'])
    assert.equal(await page.eval('document.querySelector("#contents input[name=name]").maxLength'), 40)

    // The dialog stays open after each stage, ready for the next name.
    await addStage(' Needs approval ', 'review')
    await page.waitFor(rows + '.length === 1')
    assert.deepEqual(await page.eval(rows), ['Needs approval In review'])
    assert.deepEqual(await page.eval('[document.activeElement.name, document.activeElement.value]'), ['name', ''])
    await addStage('Approved', 'done')
    await page.waitFor(rows + '.length === 2')
    await addStage('needs approval', 'ready')
    await page.waitFor('!document.querySelector("#error").hidden')
    assert.equal(await page.eval('document.querySelector("#error").textContent'), 'This workshop already has a stage with that name.')
    assert.deepEqual(await page.eval(rows), ['Needs approval In review', 'Approved Done'])
    await page.press('Escape')
    await page.waitFor(hidden)
    assert.equal((await page.active()).action, 'stages')

    // Each stage has a column after the column of its status.
    assert.deepEqual(await page.eval(groups), [
      ['Ready 1', build.id], ['In progress 0'], ['Needs attention 0'], ['In review 1', approval.id],
      ['Needs approval In review 0'], ['Done 0'], ['Approved Done 0'],
    ])
    assert.deepEqual(await page.eval('[...document.querySelectorAll(".lane h2")].map(h => h.className)'),
      ['status ready', 'status working', 'status blocked', 'status review', 'status review', 'status done', 'status done'])
    const layout = `(() => {
      const lanes = [...document.querySelectorAll('.lane')]
      const tabs = document.querySelector('.tabs').getBoundingClientRect()
      return { columns: new Set(lanes.map(l => l.offsetLeft)).size, narrowest: Math.min(...lanes.map(l => l.getBoundingClientRect().width)),
        page: document.documentElement.scrollWidth <= innerWidth,
        tools: tabs.left >= 0 && tabs.right <= innerWidth + 1 &&
          [...document.querySelectorAll('.tools .cohort-tools button, .tabs [aria-pressed="true"]')].every(b => b.getBoundingClientRect().left >= 0 && b.getBoundingClientRect().right <= innerWidth + 1) }
    })()`
    const wide = await page.eval(layout)
    assert.ok(wide.columns === 7 && wide.narrowest >= 200 && wide.page && wide.tools, JSON.stringify(wide))

    // The editor keeps one Status control. It lists each stage below its status.
    const chooseStatus = label => page.eval(`(() => {
      const form = document.querySelector('#contents form')
      const option = [...form.elements.status.options].find(o => o.textContent === ${JSON.stringify(label)})
      form.elements.status.value = option.value
      form.requestSubmit()
    })()`)
    const selected = 'document.querySelector("#contents select[name=status]").selectedOptions[0].textContent'
    await page.focus(`.card[data-id="${approval.id}"]`)
    await page.press('Enter')
    await page.waitFor(shown + ' && document.querySelector("#contents select[name=status]")')
    assert.deepEqual(await page.eval('[...document.querySelector("#contents select[name=status]").options].map(o => o.textContent)'),
      ['Ready', 'In progress', 'Needs attention', 'In review', 'In review · Needs approval', 'Done', 'Done · Approved'])
    assert.equal(await page.eval(selected), 'In review')
    assert.equal(await page.eval('document.querySelectorAll("#contents select").length'), 2)
    await chooseStatus('In review · Needs approval')
    await page.waitFor(hidden)
    await page.waitFor(`document.querySelectorAll('.lane')[4].querySelector('.card')`)
    assert.deepEqual((await page.eval(groups)).slice(3, 5), [['In review 0'], ['Needs approval In review 1', approval.id]])
    assert.equal(await page.eval(`document.querySelector('.card[data-id="${approval.id}"] .status').textContent`), 'In review · Needs approval')

    // List names the status and the stage.
    await page.focus('.tabs [data-action=list]')
    await page.press('Enter')
    assert.equal(await page.eval('document.querySelector(".tools [data-action=stages]")'), null)
    const chips = '[...document.querySelectorAll(".row .status")].map(s => s.textContent)'
    assert.deepEqual((await page.eval(chips)).sort(), ['In review · Needs approval', 'Ready'])
    const chipFits = `[...document.querySelectorAll('.row')].every(row => {
      const chip = row.querySelector('.status').getBoundingClientRect(), box = row.getBoundingClientRect()
      const task = row.querySelector('.task').getBoundingClientRect()
      return chip.left >= box.left && chip.right <= box.right && (chip.right <= task.left || chip.top >= task.bottom)
    })`
    assert.equal(await page.eval(chipFits), true)
    await page.focus(`.row[data-id="${approval.id}"]`)
    await page.press('Enter')
    await page.waitFor(shown + ' && document.querySelector("#contents select[name=status]")')
    assert.equal(await page.eval(selected), 'In review · Needs approval')
    // A plain status takes the card out of its stage.
    await chooseStatus('In progress')
    await page.waitFor(hidden)
    await page.waitFor(chips + '.includes("In progress")')
    assert.deepEqual((await page.eval(chips)).sort(), ['In progress', 'Ready'])
    await page.focus(`.row[data-id="${approval.id}"]`)
    await page.press('Enter')
    await page.waitFor(shown + ' && document.querySelector("#contents select[name=status]")')
    await chooseStatus('In review · Needs approval')
    await page.waitFor(hidden)
    await page.waitFor(chips + '.includes("In review · Needs approval")')
    await page.focus('.tabs [data-action=team]')
    await page.press('Enter')
    assert.equal(await page.eval('document.querySelector(".tools [data-action=stages]")'), null)

    // Removing a stage asks first, then returns its cards to the plain status.
    await page.focus('.tabs [data-action=board]')
    await page.press('Enter')
    await openStages()
    await page.focus('#contents .stages li:first-child [data-action=remove-stage]')
    assert.equal(await page.eval('document.activeElement.textContent'), 'Remove')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove stage?"')
    assert.equal(await page.eval('document.querySelector("#contents p").textContent'), 'Cards in Needs approval return to In review.')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Stages" && ' + rows + '.length === 1')
    assert.deepEqual(await page.eval(rows), ['Approved Done'])
    await page.press('Escape')
    await page.waitFor(hidden)
    assert.equal((await page.active()).action, 'stages')
    assert.deepEqual(await page.eval(groups), [
      ['Ready 1', build.id], ['In progress 0'], ['Needs attention 0'], ['In review 1', approval.id], ['Done 0'], ['Approved Done 0'],
    ])

    // A late answer never replaces the dialog that the user opened in the meantime.
    const headings = 'document.querySelectorAll(".lane").length'
    const answerLate = async (submit, columns) => {
      await page.eval(`(() => {
        const send = window.fetch
        const held = new Promise(resolve => { window.answer = resolve })
        window.fetch = async (url, init) => {
          const response = await send(url, init)
          if (/\\/api\\/stages/.test(url)) { window.fetch = send; await held }
          return response
        }
      })()`)
      await submit()
      await page.press('Escape')
      await page.waitFor(hidden)
      await page.focus('.tools [data-action=new]')
      await page.press('Enter')
      await page.waitFor('document.querySelector("#dialog-title").textContent === "New card"')
      await page.eval('document.querySelector("#contents [name=title]").value = "Half a title"')
      await page.eval('window.answer()')
      await page.waitFor(headings + ' === ' + columns)
      assert.deepEqual(await page.eval('[document.querySelector("#dialog-title").textContent, document.querySelector("#contents [name=title]")?.value]'),
        ['New card', 'Half a title'])
      await page.press('Escape')
      await page.waitFor(hidden)
    }
    await openStages()
    await answerLate(() => addStage('Later', 'ready'), 7)
    await openStages()
    await answerLate(async () => {
      await page.focus('#contents .stages li:last-child [data-action=remove-stage]')
      await page.press('Enter')
      await page.waitFor('document.querySelector("#dialog-title").textContent === "Remove stage?"')
      await page.eval('document.querySelector("#contents form").requestSubmit()')
    }, 6)

    // A long stage name fits a small screen in the dialog, on the board and in List.
    const long = 'Waiting for the final design measurement'
    const stage = await call('/stages', { name: long, status: 'blocked' })
    await call('/cards/' + build.id, { revision: build.revision, stage: stage.id }, 'PATCH')
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    await page.waitFor(`[...document.querySelectorAll('.lane h2')].some(h => h.textContent.includes(${JSON.stringify(long)}))`)
    const small = await page.eval(layout)
    assert.ok(small.columns === 7 && small.page && small.tools, JSON.stringify(small))
    // Stages, Copy join prompt and Add card stay on one row.
    assert.equal(await page.eval(`(() => {
      const boxes = [...document.querySelectorAll('.tools .cohort-tools button')].map(b => b.getBoundingClientRect())
      return boxes.length === 3 && boxes.every(box => box.top < boxes[0].bottom && box.bottom > boxes[0].top)
    })()`), true)
    assert.equal(await page.eval(`[...document.querySelectorAll('.lane h2')].every(h => h.scrollWidth <= h.clientWidth)`), true)
    await openStages()
    assert.equal(await page.eval(`(() => {
      const dialog = document.querySelector('#dialog')
      return document.documentElement.scrollWidth <= innerWidth && dialog.scrollWidth <= dialog.clientWidth &&
        dialog.getBoundingClientRect().right <= innerWidth &&
        [...dialog.querySelectorAll('button,input,select,li')].every(el => el.getBoundingClientRect().right <= dialog.getBoundingClientRect().right)
    })()`), true)
    await page.press('Escape')
    await page.waitFor(hidden)
    await page.focus('.tabs [data-action=list]')
    await page.press('Enter')
    assert.ok((await page.eval(chips)).includes('Needs attention · ' + long))
    assert.equal(await page.eval(chipFits), true)
    assert.equal(await page.eval('document.documentElement.scrollWidth <= innerWidth'), true)

    // The demo board keeps its five columns and has no stages control.
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector(".lanes .card")')
    assert.equal(await page.eval('document.querySelectorAll(".lane").length'), 5)
    assert.equal(await page.eval('document.querySelector("[data-action=stages]")'), null)
  })

  await t.test('the card editor gives wide, tall text boxes on a desktop screen and fits a small screen', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const measure = async (width, height, mobile) => {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      await page.goto(root + '#demo')
      await page.waitFor('document.querySelector("[data-action=edit][data-id=\'6\']")')
      await page.focus('[data-action="edit"][data-id="6"]')
      await page.press('Enter')
      await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents textarea[name=description]")')
      const sizes = await page.eval(`(() => {
        const dialog = document.querySelector('#dialog')
        for (const d of dialog.querySelectorAll('details')) d.open = true
        const box = name => dialog.querySelector('[name=' + name + ']')
        const line = box('title').clientHeight - 20
        return {
          dialog: dialog.getBoundingClientRect().width,
          title: box('title').getBoundingClientRect().width,
          description: { rows: box('description').rows, lines: (box('description').clientHeight - 20) / line },
          evidence: { rows: box('evidence').rows, lines: (box('evidence').clientHeight - 20) / line },
          fits: document.documentElement.scrollWidth <= innerWidth && dialog.scrollWidth <= dialog.clientWidth &&
            dialog.getBoundingClientRect().right <= innerWidth,
        }
      })()`)
      await page.press('Escape')
      await page.waitFor('document.querySelector("#shade").hidden')
      return sizes
    }
    const desktop = await measure(1280, 800, false)
    const report = JSON.stringify(desktop)
    assert.equal(desktop.dialog, 680, report)
    assert.ok(desktop.title >= 600, report)
    assert.equal(desktop.description.rows, 8, report)
    assert.equal(desktop.evidence.rows, 6, report)
    // Each box shows its full count of lines of text.
    assert.ok(desktop.description.lines >= 7.5 && desktop.evidence.lines >= 5.5, report)
    assert.ok(desktop.fits, report)

    const small = await measure(320, 568, true)
    assert.ok(small.dialog <= 320 && small.fits, JSON.stringify(small))
    assert.equal(small.description.rows, 8)
  })

  await t.test('dialog validation errors scroll into view inside #dialog at 320x568', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)

    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 320,
      height: 568,
      deviceScaleFactor: 1,
      mobile: true,
    })

    // 1. Live dashboard: dependency error on Edit card at 320x568
    await createLiveWorkspace(page, root)
    await page.focus('.empty [data-action="new"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = 'Parent prerequisite'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 1')

    await page.focus('.tools [data-action="new"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = 'Blocked child'
      form.querySelector('input[name=dependsOn]').checked = true
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll("#desk [data-action=edit]").length === 2')

    const childId = await page.eval(`([...document.querySelectorAll('#desk [data-action=edit]')].find(b => b.textContent.includes('Blocked child')).dataset.id)`)
    await page.focus(`[data-action="edit"][data-id="${childId}"]`)
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents select[name=status]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('select[name=status]').value = 'working'
      form.requestSubmit()
    })()`)
    await page.waitFor('!document.querySelector("#error").hidden && document.querySelector("#error").textContent.includes("Finish dependencies")')

    const measureError = `(() => {
      const dialog = document.querySelector('#dialog')
      const error = document.querySelector('#error')
      const style = getComputedStyle(dialog)
      const dr = dialog.getBoundingClientRect()
      const er = error.getBoundingClientRect()
      return {
        text: error.textContent,
        scrollTop: dialog.scrollTop,
        clientHeight: dialog.clientHeight,
        scrollHeight: dialog.scrollHeight,
        dialogTop: dr.top + parseFloat(style.borderTopWidth),
        dialogBottom: dr.bottom - parseFloat(style.borderBottomWidth),
        errorTop: er.top,
        errorBottom: er.bottom,
        errorHeight: er.height,
      }
    })()`

    const liveMetrics = await page.eval(measureError)
    assert.ok(liveMetrics.scrollHeight > liveMetrics.clientHeight, `Expected #dialog to overflow vertically at 320x568: ${JSON.stringify(liveMetrics)}`)
    assert.ok(liveMetrics.errorHeight > 0, 'Expected visible #error height')
    assert.ok(liveMetrics.errorTop >= liveMetrics.dialogTop - 0.5, `Expected #error top (${liveMetrics.errorTop}) >= dialog visible top (${liveMetrics.dialogTop})`)
    assert.ok(liveMetrics.errorBottom <= liveMetrics.dialogBottom + 0.5, `Expected #error bottom (${liveMetrics.errorBottom}) <= dialog visible bottom (${liveMetrics.dialogBottom})`)
    assert.ok(liveMetrics.errorBottom <= 568, `Expected #error bottom (${liveMetrics.errorBottom}) within 568px viewport`)

    // 2. Demo card editor with expanded details scrolled to top -> validation error scrolls into view
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector("[data-action=edit][data-id=\'6\']")')
    await page.focus('[data-action="edit"][data-id="6"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    await page.eval(`(() => {
      const dialog = document.querySelector('#dialog')
      for (const d of dialog.querySelectorAll('details')) d.open = true
      dialog.scrollTop = 0
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=title]').value = '   '
      form.requestSubmit()
    })()`)
    await page.waitFor('!document.querySelector("#error").hidden && document.querySelector("#error").textContent.includes("Enter a card title")')

    const demoMetrics = await page.eval(measureError)
    assert.ok(demoMetrics.scrollHeight > demoMetrics.clientHeight, `Expected #dialog to overflow vertically at 320x568: ${JSON.stringify(demoMetrics)}`)
    assert.ok(demoMetrics.scrollTop > 0, `Expected #dialog to scroll down to reveal #error: ${JSON.stringify(demoMetrics)}`)
    assert.ok(demoMetrics.errorTop >= demoMetrics.dialogTop - 0.5, `Expected #error top (${demoMetrics.errorTop}) >= dialog visible top (${demoMetrics.dialogTop})`)
    assert.ok(demoMetrics.errorBottom <= demoMetrics.dialogBottom + 0.5, `Expected #error bottom (${demoMetrics.errorBottom}) <= dialog visible bottom (${demoMetrics.dialogBottom})`)
    assert.ok(demoMetrics.errorBottom <= 568, `Expected #error bottom (${demoMetrics.errorBottom}) within 568px viewport`)
  })

  await t.test('optional review gate checkbox and independent review history work in card editor and record', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await createLiveWorkspace(page, root)
    const cohort = await page.eval(`fetch('${root}/api/state').then(r=>r.json()).then(s=>s.workspaceId)`)
    const ownerCall = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api' + path)}, {
        method:${JSON.stringify(method)}, headers:{'Content-Type':'application/json','X-Cohort-Id':'${cohort}'}, body:${JSON.stringify(JSON.stringify(body))}
      })
      const data = await response.json()
      return { status: response.status, data }
    })()`)
    const agentCall = async (token, path, body, method = 'POST') => {
      const r = await fetch(root + '/api' + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, data: await r.json() }
    }
    const { data: leadInv } = await ownerCall('/invites', { role: 'coordinator' })
    const { data: lead } = await agentCall(leadInv.token, '/join', { host: 'studio-2', harness: 'Terminal', name: 'Lead', role: 'coordinator' })
    const { data: revInv } = await ownerCall('/invites', { role: 'member' })
    const { data: reviewer } = await agentCall(revInv.token, '/join', { host: 'studio-2', harness: 'Terminal', name: 'Reviewer', role: 'member' })
    assert.equal((await ownerCall('/members/' + lead.id, { model: 'Opus' }, 'PATCH')).status, 200)
    assert.equal((await ownerCall('/members/' + reviewer.id, { model: 'Sonnet' }, 'PATCH')).status, 200)

    // Create a gated card from the browser dialog using the checkbox.
    await page.focus('[data-action="new"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=reviewRequired]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.title.value = 'Gated UI card'
      form.elements.description.value = 'Must be independently reviewed'
      form.elements.reviewRequired.checked = true
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll(".lanes .card").length === 1')
    const cardId = await page.eval('document.querySelector(".lanes .card").dataset.id')

    // Move card to review with commit, submit independent verdict, and inspect in editor + Record.
    const moved = await agentCall(lead.token, '/cards/' + cardId, { revision: 1, status: 'review', commit: '1234567', evidence: 'Local pass' }, 'PATCH')
    assert.equal(moved.status, 200)
    const verdict = await agentCall(reviewer.token, '/cards/' + cardId + '/reviews', {
      revision: moved.data.revision, verdict: 'approved', model: 'claude', checks: 'Independent diff check passed'
    })
    assert.equal(verdict.status, 201)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.card[data-id="${cardId}"] .status.review')`)

    await page.eval(`document.querySelector('.card[data-id="${cardId}"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#card-reviews")')
    assert.equal(await page.eval('document.querySelector("#contents input[name=reviewRequired]").checked'), true)
    assert.match(await page.eval('document.querySelector("#card-reviews summary").textContent'), /Independent reviews · Approved/)
    await page.eval('document.querySelector("#card-reviews summary").click()')
    await page.waitFor('document.querySelector("#card-reviews .changes li")?.textContent.includes("Independent diff check passed")')
    const reviewText = await page.eval('document.querySelector("#card-reviews").textContent')
    assert.match(reviewText, /Reviewer/)
    assert.match(reviewText, /claude/)
    assert.match(reviewText, /Approved · Current · Same model family/)

    // Move to Done via editor (now passes gate) and confirm Record shows Independent reviews.
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.status.value = 'done'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await ownerCall('/members/' + reviewer.id, { model: '' }, 'PATCH')).status, 200)
    await page.eval('document.querySelector("#more-views-trigger").click(); document.querySelector("#more-views-menu [data-action=record]").click()')
    await page.waitFor(`document.querySelector('.record [data-action=finished][data-id="${cardId}"]')`)
    await page.eval(`document.querySelector('.record [data-action=finished][data-id="${cardId}"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#reviews .changes li")?.textContent.includes("Approved · Current")')
    assert.doesNotMatch(await page.eval('document.querySelector("#reviews").textContent'), /Same model family/)
  })

  await t.test('owner can lock and unlock a shared skill in the dashboard using two-step unlock', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await createLiveWorkspace(page, root)
    await page.eval('document.querySelector("#more-views-trigger").click(); document.querySelector("#more-views-menu [data-action=skills]").click()')
    await page.waitFor('document.querySelector("[data-action=new-skill]")')
    await page.eval('document.querySelector("[data-action=new-skill]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=name]")')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.name.value = 'pinned-rules'
      form.elements.description.value = 'Workshop rules'
      form.elements.body.value = 'Check tests before pushing.'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".skills [data-action=skill]")')

    // Open skill, lock it, verify Edit/Remove hidden and Locked badge shown in list.
    await page.eval('document.querySelector(".skills [data-action=skill]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#toggle-skill-lock")')
    assert.equal(await page.eval('document.querySelector("#toggle-skill-lock").textContent'), 'Lock skill')
    await page.eval('document.querySelector("#toggle-skill-lock").click()')
    await page.waitFor('document.querySelector("#toggle-skill-lock")?.textContent === "Unlock skill"')
    assert.equal(await page.eval('document.querySelector("#edit-skill")'), null)
    assert.equal(await page.eval('document.querySelector("#remove-skill")'), null)
    await page.waitFor('/Locked/.test(document.querySelector(".skills [data-action=skill] .meta")?.textContent || "")')

    // Unlock in a separate step and confirm Edit and Remove return.
    await page.eval('document.querySelector("#toggle-skill-lock").click()')
    await page.waitFor('document.querySelector("#toggle-skill-lock")?.textContent === "Lock skill" && !!document.querySelector("#edit-skill")')
    await page.waitFor('!/Locked/.test(document.querySelector(".skills [data-action=skill] .meta")?.textContent || "")')
  })

  await t.test('phone-first decision cards record answers atomically and show Recorded then Seen by coordinator', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 2, mobile: true })
    await createLiveWorkspace(page, root)

    // Enroll a coordinator via API using the browser session's pairing code.
    const pairing = await page.eval(`fetch('${root}/api/pairing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json())`)
    const token = randomBytes(32).toString('base64url')
    const req = await fetch(root + '/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', name: 'River', code: pairing.code }),
    }).then(r => r.json())
    await page.eval(`fetch('${root}/api/requests/${req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'coordinator', verification: '${req.verification}' }) })`)

    // Coordinator files two decision cards, including an 80-char option and HTML-escaping check at 320px.
    const longOption = 'Roll out canary release across primary region first and hold secondary 24 hours!'
    assert.equal(longOption.length, 80)
    const d1 = await fetch(root + '/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        title: 'Choose deploy target <img src=x onerror=alert(1)>',
        rationale: 'Staging is green; ready to pick rollout.',
        options: [longOption, 'Promote directly to full production right now'],
        desktopFallback: 'Complete hardware key tap on desktop if prompted.',
      }),
    }).then(r => r.json())
    const d2 = await fetch(root + '/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ title: 'Optional cleanup', options: ['Run', 'Skip'] }),
    }).then(r => r.json())
    assert.ok(d1.id && d2.id)

    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.decisions [data-decision-id="${d1.id}"]')`)
    await page.eval('document.querySelector("#decisions-trigger").click()')
    // Verify HTML is safely escaped, 80-char options wrap without clipping at 320px, expiry includes date, and tap target >= 44px.
    assert.equal(await page.eval('document.querySelectorAll(".decisions img").length'), 0)
    assert.equal(await page.eval('document.querySelector(".decision-tray").scrollWidth <= document.querySelector(".decision-tray").clientWidth'), true)
    assert.equal(await page.eval(`(() => {
      const sheet = document.querySelector('.decision-tray').getBoundingClientRect()
      return [...document.querySelectorAll('.decisions .decision-options button')].every(b => b.getBoundingClientRect().right <= sheet.right + 1)
    })()`), true)
    assert.match(await page.eval(`document.querySelector('[data-decision-id="${d1.id}"] .meta').textContent`), /Expires .*,/)
    assert.match(await page.eval(`document.querySelector('[data-decision-id="${d1.id}"] .decision-desktop').textContent`), /Finish on desktop: Complete hardware key tap/)
    const btnHeight = await page.eval(`document.querySelector('[data-decision-id="${d1.id}"] [data-action="answer-decision"]').getBoundingClientRect().height`)
    assert.ok(btnHeight >= 44, 'Decision option tap target should be at least 44px, got ' + btnHeight)

    // A failed answer on choice 1 keeps focus on choice 1 (never moves focus to choice 0).
    await page.eval(`(() => {
      const orig = window.fetch
      window.fetch = (url, opts) => String(url).includes('/decisions/${d1.id}/answer')
        ? Promise.resolve(new Response(JSON.stringify({ error: 'Temporary failure' }), { status: 503, headers: { 'Content-Type': 'application/json' } }))
        : orig(url, opts)
      window.__restoreFetch = () => { window.fetch = orig }
    })()`)
    await page.eval(`document.querySelector('[data-decision-id="${d1.id}"] [data-action="answer-decision"][data-choice="1"]').click()`)
    await page.waitFor('document.querySelector("#notice")?.textContent === "Temporary failure"')
    assert.equal(await page.eval('document.activeElement?.dataset?.id'), d1.id)
    assert.equal(await page.eval('document.activeElement?.dataset?.choice'), '1')
    await page.eval('window.__restoreFetch()')

    // Press Enter on first option -> Recorded · waiting for coordinator, live notice shown,
    // and focus moves to the next open decision <li tabindex="-1"> (never its answer button).
    await page.focus(`[data-decision-id="${d1.id}"] [data-action="answer-decision"][data-choice="0"]`)
    await page.press('Enter')
    await page.waitFor(`/Recorded · waiting for coordinator/.test(document.querySelector('[data-decision-id="${d1.id}"]')?.textContent || '')`)
    assert.equal(await page.eval('document.querySelector("#notice").textContent'), 'Decision recorded.')
    assert.equal(await page.eval('document.activeElement?.tagName'), 'LI')
    assert.equal(await page.eval('document.activeElement?.dataset?.decisionId'), d2.id)
    assert.equal(await page.eval('document.activeElement?.dataset?.action || ""'), '')

    // A second Enter must NOT answer d2.
    await page.press('Enter')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval(`Boolean(document.querySelector('[data-decision-id="${d2.id}"]:not(.decision-recorded) [data-action="answer-decision"]'))`), true)

    // Cancel second (last open) decision -> removed, notice shown, focus moves to the tray trigger.
    await page.eval(`document.querySelector('[data-decision-id="${d2.id}"] [data-action="cancel-decision"]').click()`)
    await page.waitFor(`!document.querySelector('[data-decision-id="${d2.id}"]')`)
    assert.equal(await page.eval('document.querySelector("#notice").textContent'), 'Decision cancelled.')
    assert.equal(await page.eval('document.activeElement?.id'), 'decisions-trigger')
    assert.equal(await page.eval('document.querySelector(".decisions .notify-dot")'), null)

    // Coordinator acks d1 -> dashboard updates to Seen by River.
    const ack = await fetch(root + '/api/decisions/' + d1.id + '/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ revision: 2 }),
    })
    assert.equal(ack.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`/Seen by River/.test(document.querySelector('[data-decision-id="${d1.id}"]')?.textContent || '')`)
  })

  await t.test('decision cards render safe links and support written answers at desktop and phone sizes without extra polls', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await createLiveWorkspace(page, root)

    const pairing = await page.eval(`fetch('${root}/api/pairing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json())`)
    const token = randomBytes(32).toString('base64url')
    const req = await fetch(root + '/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', name: 'River', code: pairing.code }),
    }).then(r => r.json())
    await page.eval(`fetch('${root}/api/requests/${req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'coordinator', verification: '${req.verification}' }) })`)

    const postDecision = body => fetch(root + '/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    }).then(r => r.json())

    const writtenOnly = await postDecision({
      title: 'Which customer copy should we use?',
      rationale: 'Drafts are ready for review.',
      options: [],
      links: ['https://example.org/copy-a', 'https://example.org/copy-b'],
    })
    const optioned = await postDecision({
      title: 'Pick cover style',
      options: ['Slate', 'Pine <img src=x>'],
      links: ['https://example.org/covers'],
    })

    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-decision-id="${writtenOnly.id}"] .decision-links a')`)
    assert.deepEqual(
      await page.eval(`[...document.querySelectorAll('[data-decision-id="${writtenOnly.id}"] .decision-links a')].map(a => a.href)`),
      ['https://example.org/copy-a', 'https://example.org/copy-b']
    )

    const statePolls = () => page.eval('performance.getEntriesByType("resource").filter(r => r.name.includes("/api/state")).length')
    const beforePolls = await statePolls()
    await page.eval('document.querySelector("#decisions-trigger").click()')
    for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
      assert.equal(await page.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, `page width ${width}`)
      assert.equal(await page.eval('document.querySelector(".decision-tray").scrollWidth <= document.querySelector(".decision-tray").clientWidth'), true, `decisions width ${width}`)
      const writeBtnH = await page.eval(`document.querySelector('[data-decision-id="${writtenOnly.id}"] [data-action="write-decision"]').getBoundingClientRect().height`)
      assert.ok(writeBtnH >= 44, `Write button touch target at ${width}: ${writeBtnH}`)
      await page.eval(`document.querySelector('[data-decision-id="${optioned.id}"] [data-action="write-decision"]').click()`)
      await page.waitFor('!document.querySelector("#shade").hidden && !!document.querySelector("#contents textarea[name=note]")')
      assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'), true, `dialog width ${width}`)
      assert.equal(await page.eval('document.querySelector(".decision-choices img")'), null)
      await page.press('Escape')
      await page.waitFor('document.querySelector("#shade").hidden')
    }
    assert.equal(await statePolls(), beforePolls)

    // Submit a written answer on the optionless decision (focus starts in textarea) -> Recorded, then ack -> Seen.
    await page.eval(`document.querySelector('[data-decision-id="${writtenOnly.id}"] [data-action="write-decision"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && !!document.querySelector("#contents textarea[name=note]")')
    assert.equal(await page.eval('document.activeElement?.name'), 'note')
    await page.eval(`document.querySelector('#contents textarea[name=note]').value = 'Use copy A with shorter heading.'`)
    await page.eval(`document.querySelector('#contents .primary').click()`)
    await page.waitFor(`document.querySelector("#shade").hidden && /Recorded · waiting for coordinator/.test(document.querySelector('[data-decision-id="${writtenOnly.id}"] .meta')?.textContent || '')`)
    assert.equal(await page.eval(`document.querySelector('[data-decision-id="${writtenOnly.id}"] .decision-answer')?.textContent`), 'Answer: Use copy A with shorter heading.')

    const ack = await fetch(root + '/api/decisions/' + writtenOnly.id + '/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ revision: 2 }),
    })
    assert.equal(ack.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`/Seen by River/.test(document.querySelector('[data-decision-id="${writtenOnly.id}"]')?.textContent || '')`)

    // Submit a 2,000-character multi-line answer on the optioned decision -> row stays compact (< 150px at 390px) and dialog opens full text with line breaks.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    const longLead = 'First line with <img src=x onerror=alert(1)> and guidance.\nSecond paragraph: '
    const longTail = 'Keep cedar grain consistent across every panel. '.repeat(50)
    const longAnswer = (longLead + longTail).slice(0, 1999) + '.'
    assert.equal(longAnswer.length, 2000)
    assert.ok(longAnswer.includes('\n'))
    await page.eval(`document.querySelector('[data-decision-id="${optioned.id}"] [data-action="write-decision"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && !!document.querySelector("#contents .decision-choices")')
    await page.eval(`document.querySelector('#contents textarea[name=note]').value = ${JSON.stringify(longAnswer)}`)
    await page.eval(`document.querySelector('#contents .primary').click()`)
    await page.waitFor(`document.querySelector("#shade").hidden && /Recorded · waiting for coordinator/.test(document.querySelector('[data-decision-id="${optioned.id}"] .meta')?.textContent || '')`)
    const rowHeight = await page.eval(`document.querySelector('[data-decision-id="${optioned.id}"]').getBoundingClientRect().height`)
    assert.ok(rowHeight < 150, `Expected compact recorded row < 150px at 390px, got ${rowHeight}`)
    assert.equal(await page.eval('document.querySelector(".decision-tray").scrollWidth <= document.querySelector(".decision-tray").clientWidth'), true)
    assert.equal(await page.eval('document.querySelectorAll(".decisions img").length'), 0)

    await page.eval(`document.querySelector('[data-decision-id="${optioned.id}"] [data-action="view-decision"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && !!document.querySelector(".decision-full-answer")')
    assert.equal(await page.eval('document.querySelector(".decision-full-answer").textContent'), longAnswer)
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".decision-full-answer")).whiteSpace'), 'pre-wrap')
    assert.equal(await page.eval('document.querySelectorAll("#contents img").length'), 0)
    assert.equal(await page.eval('document.querySelector("#dialog").scrollWidth <= document.querySelector("#dialog").clientWidth'), true)
    // Live poll redraw while viewing full answer must not close the dialog, and Escape returns focus to Read full answer.
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelector("#shade").hidden'), false)
    assert.equal(await page.eval('document.querySelector(".decision-full-answer").textContent'), longAnswer)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal(await page.eval('document.activeElement?.dataset?.action'), 'view-decision')
    assert.equal(await page.eval('document.activeElement?.dataset?.id'), optioned.id)
  })

  await t.test('Workshop shows Watching vs Silent liveness without re-rendering Board on timestamp churn', async st => {
    const { root } = await startApp(st, '/elves')
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    const code = await createLiveWorkspace(page, root)
    const leadToken = randomBytes(32).toString('base64url')
    const peerToken = randomBytes(32).toString('base64url')
    const enroll = async (name, token, role) => {
      const req = await fetch(root + '/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', name, code }),
      }).then(r => r.json())
      await page.eval(`fetch('${root}/api/requests/${req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: '${role}', verification: '${req.verification}' }) })`)
    }
    await enroll('River', leadToken, 'coordinator')
    await enroll('Lake', peerToken, 'member')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')

    await page.focus('.tabs [data-action=team]')
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".agent").length===2')
    const metaOf = name => page.eval(`[...document.querySelectorAll(".agent")].find(el=>el.querySelector("h3").textContent===${JSON.stringify(name)})?.querySelector(".meta")?.textContent`)
    assert.match(await metaOf('Lake'), /Member · Checked in just now · Not watching · Never read/)
    assert.ok(await page.eval('[...document.querySelectorAll(".agent")].every(el=>el.scrollWidth<=el.clientWidth)'))

    // Lake starts watching -> Workshop shows Watching.
    const w = await fetch(root + '/api/messages?watch=1', { headers: { Authorization: 'Bearer ' + peerToken } })
    assert.equal(w.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('/Watching/.test([...document.querySelectorAll(".agent")].find(el=>el.querySelector("h3").textContent==="Lake")?.querySelector(".meta")?.textContent || "")')
    assert.match(await metaOf('Lake'), /Member · Checked in just now · Watching/)
    assert.ok(await page.eval('[...document.querySelectorAll(".agent")].every(el=>el.scrollWidth<=el.clientWidth)'))

    // On Board tab, repeated watch polls (raw timestamp churn) do not re-render Board DOM.
    const added = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'First task' }),
    })
    assert.equal(added.status, 201)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.focus('.tabs [data-action=board]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".board.lanes")')
    await page.eval('document.querySelector(".board.lanes").dataset.marker = "kept"')
    await fetch(root + '/api/messages?watch=1', { headers: { Authorization: 'Bearer ' + leadToken } })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.eval('document.querySelector(".board.lanes").dataset.marker'), 'kept')
  })

  await t.test('Record search escapes HTML snippets, preserves input focus across refreshes, opens off-page finished cards, and exposes archive export cleanly at 320px', async st => {
    const { root } = await startApp(st, '/elves')
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    const code = await createLiveWorkspace(page, root)
    const leadToken = randomBytes(32).toString('base64url')
    const req = await fetch(root + '/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', name: 'Lead', code }),
    }).then(r => r.json())
    await page.eval(`fetch('${root}/api/requests/${req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'coordinator', verification: '${req.verification}' }) })`)

    // Create 52 finished cards so the oldest target card sits on Record page 2 (off page 1),
    // plus an open dependent card so oldest appears as a stub in workspace.history.dependencies,
    // plus a Japanese finished card for IME composition testing.
    const oldest = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'Needle old page card', status: 'done', description: 'Old prerequisite description', evidence: 'XSS probe <img src=x onerror=window.__xss=1> needlehit' }),
    }).then(r => r.json())
    await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'Open dependent card', status: 'ready', dependsOn: [oldest.id] }),
    })
    await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: '日本語検索タスク', status: 'done', evidence: '日本語の検証結果' }),
    })
    for (let i = 0; i < 51; i++) {
      await fetch(root + '/api/cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
        body: JSON.stringify({ title: 'Filler finished ' + i, status: 'done' }),
      })
    }

    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.focus('#more-views-trigger')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#more-views-menu:popover-open") && document.activeElement?.dataset?.action === "record"')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#record-search") && document.querySelector("[data-action=record-archive]")')

    // Confirm no horizontal overflow at 320px and archive button works via owner cookie + X-Cohort-Id.
    assert.ok(await page.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'))
    const archiveOk = await page.eval(`(async () => {
      const cohort = sessionStorage.getItem('elves.cohort./elves')
      const r = await fetch('${root}/api/record/archive.zip', { credentials: 'same-origin', headers: { 'X-Cohort-Id': cohort } })
      return r.status === 200 && r.headers.get('content-type') === 'application/zip'
    })()`)
    assert.equal(archiveOk, true)

    // Search for the off-page card (which is also in history.dependencies as a stub), assert escaped HTML + <mark>,
    // and verify focus/caret stay intact across a live refresh with new data.
    await page.eval(`(() => {
      const input = document.querySelector('#record-search')
      input.focus()
      input.value = 'needlehit'
      input.setSelectionRange(3, 3)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.waitFor('document.querySelector(".search-results [data-action=search-card]")')
    assert.equal(await page.eval('window.__xss'), undefined)
    assert.equal(await page.eval('document.querySelectorAll(".search-results img").length'), 0)
    assert.equal(await page.eval('document.querySelector(".search-results mark")?.textContent'), 'needlehit')
    assert.equal(await page.eval('document.activeElement?.id'), 'record-search')
    assert.deepEqual(await page.eval('[document.activeElement.selectionStart, document.activeElement.selectionEnd]'), [3, 3])

    // Add a new card to trigger a state redraw during refresh() and confirm focus + caret survive.
    await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'Live poll change' }),
    })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 200))
    assert.equal(await page.eval('document.activeElement?.id'), 'record-search')
    assert.deepEqual(await page.eval('[document.activeElement.selectionStart, document.activeElement.selectionEnd]'), [3, 3])

    // Click the off-page finished dependency card -> must load full details via GET /api/cards/:id (not empty dependency stub).
    await page.focus('.search-results [data-action=search-card]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#dialog-title").textContent === "Needle old page card" && document.querySelector("#contents").textContent.includes("Old prerequisite description")')
    assert.equal(await page.eval('document.querySelector("#dialog-title").textContent'), oldest.title)
    assert.ok(await page.eval('document.querySelector("#contents").textContent.includes("Old prerequisite description")'))
    assert.ok(await page.eval('document.querySelector("#contents").textContent.includes("needlehit")'))
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    // IME / CJK composition: input must NOT be replaced while composing (even past 180ms + live poll),
    // and search fires cleanly on compositionend.
    await page.eval(`(() => {
      const input = document.querySelector('#record-search')
      input.focus()
      input.value = ''
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.waitFor('!document.querySelector(".search-results")')
    await page.eval(`(() => {
      const input = document.querySelector('#record-search')
      input.focus()
      input.__sameImeInput = true
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.value = 'にほん'
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
    })()`)
    await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'During IME poll change' }),
    })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 260))
    assert.equal(await page.eval('document.querySelector("#record-search")?.__sameImeInput'), true)
    assert.equal(await page.eval('document.querySelector(".search-results")'), null)

    await page.eval(`(() => {
      const input = document.querySelector('#record-search')
      input.value = '日本語検索'
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語検索' }))
    })()`)
    await page.waitFor('document.querySelector(".search-results [data-action=search-card]")?.textContent.includes("日本語検索タスク")')
    assert.ok(await page.eval('document.querySelector(".search-results [data-action=search-card]").textContent.includes("日本語検索タスク")'))
  })

  await t.test('standalone browser rename UI and same-context second tab work cleanly, and extension tabs preserve live DOM across refreshes', async st => {
    // 1. Standalone browser self-rename UI + same-context second tab (no cloud module).
    const { root } = await startApp(st, '/elves')
    const page = await browser.newPage(st)
    await createLiveWorkspace(page, root)
    await page.focus('.tabs [data-action=team]')
    await page.press('Enter')
    await page.waitFor('document.querySelector(".browsers [data-action=rename-browser]")')
    await page.focus('.browsers [data-action=rename-browser]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#dialog-title").textContent === "Rename this browser"')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.querySelector('input[name=name]').value = 'Desk Laptop'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".browsers h3")?.textContent === "Desk Laptop"')
    assert.equal(await page.eval('document.querySelector(".browsers h3").textContent'), 'Desk Laptop')

    // Second tab in the same browser context shares owner cookies and sees the renamed browser.
    const tab2 = await browser.newPage(st, { browserContextId: page.browserContextId })
    await tab2.goto(root + '#dashboard')
    await tab2.waitFor('document.querySelector(".tabs [data-action=team]")')
    await tab2.focus('.tabs [data-action=team]')
    await tab2.press('Enter')
    await tab2.waitFor('document.querySelector(".browsers h3")?.textContent === "Desk Laptop"')
    assert.equal(await tab2.eval('document.querySelector(".browsers h3").textContent'), 'Desk Laptop')

    // 2. Native extension tab seam preserves live DOM/focus across state refreshes and detaches on route/cohort/demo exits.
    const extScript = `export default function(ctx) {
      window.__extLog = []
      return {
        panel: () => '',
        action: () => {},
        tabs: () => [{ id: 'room', label: 'Room', after: 'list', badge: ctx.workspace?.cards?.length || 0 }],
        renderTab: (id, host) => {
          if (!host.querySelector('#ext-draft')) {
            const box = document.createElement('section')
            box.className = 'sheet'
            const input = document.createElement('input')
            input.id = 'ext-draft'
            input.setAttribute('aria-label', 'Draft')
            box.append(input)
            host.append(box)
          }
        },
        onTabChange: (next, prev) => {
          window.__extLog.push(['tab', next, prev, ctx.selected])
        },
        onWorkspaceChange: ws => {
          window.__extLog.push(['ws', ws?.workspaceId, ws?.cards?.length])
        },
      }
    }`
    const extCloudFactory = () => ({ state: () => ({}), close: () => {} })
    extCloudFactory.enabled = true
    extCloudFactory.presentation = ({ add }) => {
      add('/extension.js', 'text/javascript; charset=utf-8', extScript)
      return { link: '<a class="link" data-extension href="#dashboard">Ext</a>' }
    }
    const extApp = await startApp(st, '/elves', extCloudFactory)
    const extPage = await browser.newPage(st)
    const extCode = await createLiveWorkspace(extPage, extApp.root)
    const leadToken = randomBytes(32).toString('base64url')
    const req = await fetch(extApp.root + '/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', name: 'Lead', code: extCode }),
    }).then(r => r.json())
    await extPage.eval(`fetch('${extApp.root}/api/requests/${req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'coordinator', verification: '${req.verification}' }) })`)

    await extPage.waitFor('document.querySelector(".tabs [data-action=ext-tab][data-id=room]")')
    assert.deepEqual(
      await extPage.eval('[...document.querySelectorAll(".tabs button")].map(b => b.dataset.id || b.dataset.action)'),
      ['board', 'list', 'room', 'team'],
      'extension tab with after:"list" renders right after List',
    )
    assert.deepEqual(
      await extPage.eval('[...document.querySelectorAll("#more-views-menu button")].map(b => b.dataset.action)'),
      ['record', 'skills'],
      'Record and Skills sit behind the hamburger menu',
    )
    // Verify 4-tab + hamburger mobile fit at 320px and 390px: no page sideways scroll, single-line .tabs with edge cue when overflowing, >=44px touch targets, no cut labels.
    for (const [width, height] of [[320, 568], [390, 844]]) {
      await extPage.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
      await extPage.waitFor('document.querySelector(".tabs").hasAttribute("data-more-end") || document.querySelector(".tabs").scrollWidth <= document.querySelector(".tabs").clientWidth + 1')
      assert.equal(await extPage.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, `4-tab+menu page width ${width}`)
      const ok = await extPage.eval(`(() => {
        const tabsEl = document.querySelector('.tabs')
        const tabs = tabsEl.getBoundingClientRect()
        const trigger = document.querySelector('#more-views-trigger').getBoundingClientRect()
        const btns = [...tabsEl.querySelectorAll('button')]
        const tops = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top)))
        const active = tabsEl.querySelector('[aria-pressed="true"]').getBoundingClientRect()
        return {
          inViewport: tabs.right <= window.innerWidth + 1 && trigger.right <= window.innerWidth + 1,
          singleRow: tops.size === 1 && Math.abs((trigger.top + trigger.height / 2) - (tabs.top + tabs.height / 2)) <= 4,
          allBtnsOk: trigger.width >= 44 && trigger.height >= 44 && btns.every(b => b.getBoundingClientRect().height >= 44 && b.scrollWidth <= b.clientWidth + 1),
          activeVisible: active.left >= tabs.left - 1 && active.right <= tabs.right + 1,
          overflowCue: tabsEl.scrollWidth <= tabsEl.clientWidth + 1 || (tabsEl.hasAttribute('data-more-end') && getComputedStyle(tabsEl).maskImage !== 'none'),
        }
      })()`)
      assert.deepEqual(ok, { inViewport: true, singleRow: true, allBtnsOk: true, activeVisible: true, overflowCue: true }, `4-tab+menu mobile bar at ${width}px: ${JSON.stringify(ok)}`)
    }
    await extPage.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await extPage.focus('.tabs [data-action=ext-tab][data-id=room]')
    await extPage.press('Enter')
    await extPage.waitFor('document.querySelector("#ext-draft")')

    await extPage.eval(`(() => {
      const input = document.querySelector('#ext-draft')
      input.__kept = true
      input.value = 'unsent draft'
      input.focus()
    })()`)

    // Trigger a live refresh with a brand-new card (changes badge & workspace state): host DOM & focus survive untouched.
    await fetch(extApp.root + '/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + leadToken },
      body: JSON.stringify({ title: 'Live refresh card' }),
    })
    await extPage.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await extPage.waitFor('document.querySelector(".tabs .tab-badge.notify-dot")')
    assert.equal(await extPage.eval('document.querySelector(".tabs .tab-badge").textContent'), '')
    assert.equal(await extPage.eval('document.querySelector("#ext-draft")?.__kept'), true)
    assert.equal(await extPage.eval('document.querySelector("#ext-draft")?.value'), 'unsent draft')
    assert.equal(await extPage.eval('document.activeElement?.id'), 'ext-draft')

    // bfcache round-trip (pagehide persisted -> quiet board -> pageshow persisted): host remounts and onTabChange('room', null) fires again.
    await extPage.eval('window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))')
    await extPage.waitFor('!document.querySelector("#ext-draft")')
    await extPage.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 100))
    await extPage.eval('window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))')
    await extPage.waitFor('document.querySelector("#ext-draft")')
    assert.equal(await extPage.eval('Boolean(document.querySelector("#ext-draft"))'), true)

    // Switching to #demo hides the extension tab and triggers onTabChange(null, 'room').
    await extPage.goto(extApp.root + '#demo')
    await extPage.waitFor('document.querySelector(".lanes .card")')
    assert.equal(await extPage.eval('document.querySelector(".tabs [data-action=ext-tab]")'), null)
    const log = await extPage.eval('window.__extLog')
    assert.equal(log.filter(e => e[0] === 'tab' && e[1] === 'room' && e[2] === null).length, 2, JSON.stringify(log))
    assert.equal(log.filter(e => e[0] === 'tab' && e[1] === null && e[2] === 'room').length, 2, JSON.stringify(log))
  })
})

test('dashboard dark mode follows the system until the bottom toggle overrides it', async t => {
  const browser = await launchBrowser(t)
  const { root } = await startApp(t)
  await t.test('keyboard, responsive placement, persistence and blocked storage', async st => {
    const page = await browser.newPage(st)
    const system = value => page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] })
    const pressed = 'document.querySelector("#dark-mode").getAttribute("aria-pressed")'
    const theme = 'getComputedStyle(document.documentElement).colorScheme'
    await system('dark')
    await createLiveWorkspace(page, root)
    assert.equal(await page.eval(pressed), 'true')
    assert.equal(await page.eval(theme), 'dark')
    const dark = await page.eval('getComputedStyle(document.body).backgroundColor')
    for (const width of [1280, 320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      assert.ok(await page.eval(`(() => {
        const button = document.querySelector('#dark-mode')
        const box = button.getBoundingClientRect()
        const desk = document.querySelector('#desk')
        return button.getAttribute('aria-label') === 'Dark mode' && box.width >= 44 && box.height >= 44 &&
          box.left >= 0 && box.right <= innerWidth && box.top >= desk.lastElementChild.getBoundingClientRect().bottom &&
          box.bottom <= document.querySelector('#page').getBoundingClientRect().bottom
      })()`))
    }
    await system('light')
    await page.waitFor(pressed + ' === "false"')
    assert.notEqual(await page.eval('getComputedStyle(document.body).backgroundColor'), dark)
    await page.focus('#dark-mode')
    await page.press('Enter')
    assert.equal(await page.eval(pressed), 'true')
    assert.equal(await page.eval('getComputedStyle(document.body).backgroundColor'), dark)
    await page.goto('about:blank')
    await page.goto(root + '#dashboard')
    await page.waitFor('document.querySelector("#desk [data-action=settings]")')
    assert.equal(await page.eval(pressed), 'true')
    await page.eval('document.querySelector("#dark-mode").click()')
    assert.equal(await page.eval(pressed), 'false')
    await system('dark')
    await page.waitFor(pressed + ' === "true"')
    await page.goto(root + '#home')
    await page.waitFor('!document.querySelector("#home").hidden')
    assert.equal(await page.eval('document.querySelector("#dark-mode").getClientRects().length'), 0)
    assert.notEqual(await page.eval(theme), 'dark')

    // A blocked preference store still permits an override for this page.
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: "Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError') } })"
    })
    await page.goto('about:blank')
    await page.goto(root + '#demo')
    await page.waitFor(pressed + ' === "true"')
    await page.eval('document.querySelector("#dark-mode").click()')
    assert.equal(await page.eval(pressed), 'false')
    assert.notEqual(await page.eval(theme), 'dark')
  })
})

test('Manager prompt, approval, inbox and removal use the Workshop dashboard', async t => {
  const browser = await launchBrowser(t)
  await t.test('Manager uses a separate verification code and browser grant', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await createLiveWorkspace(page,root)
    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor('document.querySelector("[data-action=connect-manager]")')
    await page.eval(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText: async text=>{ window.managerPrompt=text }
    }})`)
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".sheet.manager")).marginTop'),'24px')
    assert.ok(await page.eval('document.querySelector("[data-action=connect-manager]").getBoundingClientRect().height')>=44)
    await page.focus('[data-action=connect-manager]')
    await page.press('Enter')
    await page.waitFor('document.querySelector("#contents .pairing-code")')
    const code = await page.eval('document.querySelector("#contents .pairing-code").textContent')
    assert.match(code,/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    assert.match(await page.eval('window.managerPrompt'),new RegExp('Manager with code '+code+'[.] Verify the client against SHA-256 [0-9a-f]{64}'))
    await page.eval('document.querySelector("#contents [data-action=cancel]").click()')
    const headers = { Authorization: 'Bearer '+randomBytes(32).toString('base64url'), 'Content-Type':'application/json' }
    const pair = await fetch(root+'/api/managers/requests',{method:'POST',headers,
      body:JSON.stringify({code,name:'Elm',host:'desk',harness:'Terminal'})})
    assert.equal(pair.status,201)
    const {verification} = await pair.json()
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector("[data-action=approve-manager]")')
    assert.equal(await page.eval('document.querySelector("[data-action=approve-manager]").dataset.verification'),verification)
    await page.eval('document.querySelector("[data-action=approve-manager]").click()')
    await page.waitFor('!document.querySelector("[data-action=approve-manager]")')
    assert.equal((await (await fetch(root+'/api/manager',{headers})).json()).workshops.length,1)
    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor('document.querySelector(".browser .agent-location")')
    assert.match(await page.eval('document.querySelector(".browser .agent-location").textContent'),/desk · Terminal/)
    assert.ok(await page.eval('document.querySelector(".browser .agent-location").closest("li").querySelector("[data-action=remove-browser]") !== null'))
  })
})

test('live activity on the dashboard', async t => {
  const browser = await launchBrowser(t)
  await t.test('working cards drive the overview, strip, spinner and milestone reactions', async st => {
    let database
    const { root } = await startApp(st, '/elves', ({db}) => { database = db })
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name, role) => {
      const { id, verification } = await submitJoinRequest(root, code, name)
      await call('requests/' + id, { role, verification })
      return id
    }
    await join('River', 'coordinator')
    const lakeToken = randomBytes(32).toString('base64url')
    const { id: member, verification } = await submitJoinRequest(root, code, 'Lake', lakeToken)
    await call('requests/' + member, { role: 'member', verification })
    const memberCall = async (path, body) => {
      const response = await fetch(root + '/api/' + path, {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + lakeToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return JSON.parse(text)
    }
    const refresh = () => page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    const card = await call('cards', { title: 'Build dashboard', assignee: member, status: 'working' })
    await refresh()
    await page.waitFor('document.querySelector(".overview .overview-agent") && document.querySelector(".card")')
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.overview-agent')].map(row => [
      row.querySelector('.overview-name').textContent, row.querySelector('.status').textContent
    ])`), [['Lake', 'Working'], ['River', 'Coordinating']])
    assert.equal(await page.eval('document.querySelector(".card .live-line")'), null)
    assert.equal(await page.eval('document.querySelector(".recent")'), null)

    // One 12-second refresh costs one state read; unchanged state does not churn the DOM or add polls.
    const polls = () => page.eval('performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.endsWith("/api/state")).length')
    const initialPolls = await polls()
    await page.eval('window.sameCard = document.querySelector(".card")')
    await refresh()
    await page.waitFor(`performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.endsWith("/api/state")).length === ${initialPolls + 1}`)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await polls(), initialPolls + 1)
    assert.equal(await page.eval('document.querySelector(".card") === window.sameCard'), true)

    const stamped = await memberCall('cards/' + card.id, { revision: card.revision, activity: 'Running the browser checks' })
    await refresh()
    await page.waitFor('document.querySelector(".recent-item")')
    assert.equal(await polls(), initialPolls + 2)
    assert.equal(await page.eval('document.querySelector(".card .live-line .live-text").textContent'), 'Running the browser checks')
    assert.match(await page.eval('document.querySelector(".card .live-line").textContent'), /Running the browser checks · /)
    assert.equal(await page.eval('document.querySelector(".card .live-line time").getAttribute("datetime")'), new Date(stamped.activityAt).toISOString())
    assert.match((await page.eval(`document.querySelector('.overview-agent[data-member="${member}"]').textContent`)).replace(/\s+/g,' '), /Working.*Build dashboard.*Running the browser checks · /)
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".recent-strip")).listStyleType'), 'none')
    const recent = `.recent-item[data-id="${card.id}"]`
    assert.equal(await page.eval(`document.querySelector('${recent}').dataset.action`), 'show-card')
    assert.match((await page.eval(`document.querySelector('${recent}').textContent`)).replace(/\s+/g,' '), /Lake.*Running the browser checks.*Build dashboard/)
    assert.equal(await page.eval(`document.querySelector('${recent} time').getAttribute('datetime')`), new Date(stamped.activityAt).toISOString())
    assert.equal(
      await page.eval(`document.querySelector('${recent} time').getAttribute('title')`),
      await page.eval(`new Date(${JSON.stringify(stamped.activityAt)}).toLocaleString()`)
    )
    assert.equal(await page.eval(`document.querySelector('${recent}').hasAttribute('aria-label')`), false)

    // The strip item opens the same card editor and returns focus after closing.
    await page.focus(recent)
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]").value === "Build dashboard"')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).action, 'show-card')

    // Screen readers get the card link and status controls in the accessibility tree.
    const { nodes } = await page.cdp('Accessibility.getFullAXTree')
    assert.ok(nodes.some(node => node.role?.value === 'button' && node.name?.value === 'Open card Build dashboard'))
    assert.ok(nodes.some(node => node.role?.value === 'button' && /Lake.*Running the browser checks.*Build dashboard/.test((node.name?.value || '').replace(/\s+/g, ' '))))
    assert.ok(nodes.some(node => node.role?.value === 'status'))

    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".spin-arrow")).animationName'), 'elf-spin')
    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".spin-arrow")).animationName'), 'none')
    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    // Desktop and all four Duo viewports stay inside the viewport.
    for (const [width, height, mobile] of [[1440, 900, false], [382, 580, true], [594, 368, true], [669, 867, true], [951, 585, true]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      await page.eval('window.scrollTo(0,0)')
      const report = JSON.parse(await page.eval(`JSON.stringify({
        innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        overflowing: [...document.querySelectorAll('.overview,.overview-agent,.recent,.recent-item,.card,.live-line')]
          .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
      })`))
      assert.equal(report.innerWidth, width, JSON.stringify(report))
      assert.ok(report.documentWidth <= width, JSON.stringify({ ...report, width, height }))
      assert.deepEqual(report.overflowing, [], JSON.stringify({ ...report, width, height }))
    }
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.eval(`document.querySelector('.agent [data-action=drain][data-id="${member}"]').click()`)
    await page.waitFor('document.querySelector(".agent [data-action=allow-work]")')
    const draining = await page.eval('document.querySelector(".agent:has([data-action=allow-work])").textContent')
    assert.match(draining,/Draining.*Working.*Build dashboard/s)
    assert.doesNotMatch(draining,/Draining.*Draining/s)
    await page.eval('document.querySelector(".agent [data-action=allow-work]").click()')
    await page.waitFor('!document.querySelector(".agent [data-action=allow-work]")')
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await refresh()
    await page.waitFor('document.querySelector(".overview .status")?.textContent==="Working"')

    // A milestone moves the card out of Working, briefly reacts on the elf and is announced politely.
    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const review = await memberCall('cards/' + card.id, { revision: stamped.revision, status: 'review', evidence: 'Checks passed' })
    await refresh()
    await page.waitFor('document.querySelector(".overview-agent .elf-reaction")')
    assert.equal(await page.eval('document.querySelector(".overview-agent .elf-reaction").textContent'), '👀')
    assert.equal(await page.eval('document.querySelector(".elf-reaction").getAttribute("aria-hidden")'), 'true')
    assert.equal(await page.eval('getComputedStyle(document.querySelector(".elf-reaction")).animationName'), 'none')
    assert.equal(await page.eval('document.querySelector("#live-updates").textContent'), 'Build dashboard: In review.')
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${member}"] .status').textContent`), 'Idle')
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${member}"] .task-link')`), null)
    assert.equal(await page.eval('document.querySelector(".overview .status.critical, .overview .status svg, .overview [role=alert]")'), null)
    assert.equal(await page.eval('document.querySelector("#live-updates").getAttribute("aria-live")'), 'polite')
    assert.equal(await page.eval('document.querySelector(".live-line")'), null)
    assert.equal(await page.eval('document.querySelector(".recent")'), null)
    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await page.waitFor('!document.querySelector(".overview-agent .elf-reaction")', 5000)

    database.prepare("UPDATE card_changes SET at=? WHERE card=? AND status='review'").run(Date.now()-3_600_001,card.id)
    await refresh()
    await page.waitFor('document.querySelector(".card .status.review")?.textContent==="In review"')
    assert.equal(await page.eval('document.querySelectorAll(".idle-alert[role=alert]").length'), 0)
    assert.equal(await page.eval('document.body.textContent.includes("Critical: Review >1h")'), false)
    assert.equal(await page.eval('document.body.textContent.includes("Check reviews and blockers")'), false)
    const done = await memberCall('cards/' + card.id, { revision: review.revision, status: 'done', evidence: 'Checks passed' })
    assert.equal(done.status, 'done')
    await refresh()
    await page.waitFor('document.querySelector(".overview-agent .elf-reaction")?.textContent === "🎉"')
    assert.equal(await page.eval('document.querySelector("#live-updates").textContent'), 'Build dashboard: Done.')

    await memberCall('cards/' + card.id, { revision: done.revision, status: 'blocked' })
    const staleLeadAt = Date.now() - 120_000
    database.prepare("UPDATE members SET lastSeen=?, lastRead=?, lastWatch=? WHERE role='coordinator'").run(staleLeadAt, staleLeadAt, staleLeadAt)
    await refresh()
    await page.waitFor('document.querySelector(".card .status.blocked")?.textContent==="Needs attention"')
    assert.equal(await page.eval('document.querySelector(".status.critical, .idle-alert[role=alert]")'), null)
    assert.equal(await page.eval('document.body.textContent.includes("Critical:")'), false)
    assert.equal(await page.eval('document.body.textContent.includes("Check agent assignments")'), false)
    assert.equal(await page.eval('document.body.textContent.includes("Check reviews and blockers")'), false)
    assert.equal(await page.eval(`[...document.querySelectorAll('.overview-agent')].find(r=>r.querySelector('.overview-name').textContent==='River')?.querySelector('.status')?.textContent`), 'Coordinating')
  })

  await t.test('recent activity focus survives reorder and removal, and live region stays mounted', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const leadToken = randomBytes(32).toString('base64url')
    const { id: lead, verification: vLead } = await submitJoinRequest(root, code, 'River', leadToken)
    await call('requests/' + lead, { role: 'coordinator', verification: vLead })
    const lakeToken = randomBytes(32).toString('base64url')
    const { id: member, verification: vLake } = await submitJoinRequest(root, code, 'Lake', lakeToken)
    await call('requests/' + member, { role: 'member', verification: vLake })
    const agentPatch = async (token, path, body) => {
      const response = await fetch(root + '/api/' + path, {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return JSON.parse(text)
    }
    const refresh = () => page.eval('window.dispatchEvent(new Event("visibilitychange"))')

    const cardA = await call('cards', { title: 'Lead work', assignee: lead, status: 'working' })
    const cardB = await call('cards', { title: 'Member work', assignee: member, status: 'working' })
    const a1 = await agentPatch(leadToken, 'cards/' + cardA.id, { revision: cardA.revision, activity: 'Step one' })
    await new Promise(resolve => setTimeout(resolve, 10))
    const b1 = await agentPatch(lakeToken, 'cards/' + cardB.id, { revision: cardB.revision, activity: 'Step two' })
    await refresh()
    await page.waitFor('document.querySelectorAll(".recent-item").length === 2')
    assert.deepEqual(
      await page.eval('[...document.querySelectorAll(".recent-item")].map(el => el.dataset.id)'),
      [cardB.id, cardA.id]
    )

    // Capture the mounted live region node and focus the second Recent activity button (cardA).
    await page.eval('window.__liveNode = document.getElementById("live-updates")')
    await page.focus(`.recent-item[data-id="${cardA.id}"]`)
    await new Promise(resolve => setTimeout(resolve, 10))
    const a2 = await agentPatch(leadToken, 'cards/' + cardA.id, { revision: a1.revision, activity: 'Step one updated' })
    await refresh()
    await page.waitFor(`document.querySelector(".recent-item")?.dataset.id === ${JSON.stringify(cardA.id)}`)
    const afterReorder = JSON.parse(await page.eval(`JSON.stringify({
      id: document.activeElement?.dataset?.id || '',
      inRecent: Boolean(document.activeElement?.closest('.recent')),
      inOverview: Boolean(document.activeElement?.closest('.overview')),
      sameLive: document.getElementById('live-updates') === window.__liveNode
    })`))
    assert.deepEqual(afterReorder, { id: cardA.id, inRecent: true, inOverview: false, sameLive: true })

    // Remove cardA from Recent activity (moves to review): focus falls back to remaining recent item (cardB),
    // and the same live-region element stays mounted with the milestone announcement.
    await agentPatch(leadToken, 'cards/' + cardA.id, { revision: a2.revision, status: 'review', evidence: 'Done' })
    await refresh()
    await page.waitFor('document.querySelectorAll(".recent-item").length === 1')
    const afterFirstRemoval = JSON.parse(await page.eval(`JSON.stringify({
      id: document.activeElement?.dataset?.id || '',
      inRecent: Boolean(document.activeElement?.closest('.recent')),
      sameLive: document.getElementById('live-updates') === window.__liveNode,
      liveText: document.getElementById('live-updates')?.textContent || ''
    })`))
    assert.deepEqual(afterFirstRemoval, {
      id: cardB.id, inRecent: true, sameLive: true, liveText: 'Lead work: In review.'
    })

    // Remove the last Recent activity item (cardB): focus falls back to the active tab, never BODY.
    await agentPatch(lakeToken, 'cards/' + cardB.id, { revision: b1.revision, status: 'review', evidence: 'Done' })
    await refresh()
    await page.waitFor('!document.querySelector(".recent")')
    const afterAllRemoved = JSON.parse(await page.eval(`JSON.stringify({
      tag: document.activeElement?.tagName || '',
      inTabs: Boolean(document.activeElement?.closest('.tabs')),
      pressed: document.activeElement?.getAttribute('aria-pressed') || '',
      sameLive: document.getElementById('live-updates') === window.__liveNode
    })`))
    assert.deepEqual(afterAllRemoved, { tag: 'BUTTON', inTabs: true, pressed: 'true', sameLive: true })
  })

  await t.test('8-agent phone layout collapses idle agents onto one line, hides Recent activity and keeps board cards visible', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name, role) => {
      const token = randomBytes(32).toString('base64url')
      const { id, verification } = await submitJoinRequest(root, code, name, token)
      await call('requests/' + id, { role, verification })
      return { id, token }
    }
    const agentPatch = async (token, path, body) => {
      const response = await fetch(root + '/api/' + path, {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return JSON.parse(text)
    }
    const lead = await join('River', 'coordinator')
    const workers = [lead]
    for (const name of ['Lake', 'Pine', 'Ash', 'Bramble', 'Fern', 'Hazel', 'Pip']) {
      workers.push(await join(name, 'member'))
    }
    const card1 = await call('cards', { title: 'Ship phone layout', assignee: workers[0].id, status: 'working' })
    await agentPatch(workers[0].token, 'cards/' + card1.id, { revision: card1.revision, activity: 'Checking phone layout' })
    await call('cards', { title: 'Queued card', status: 'ready', dependsOn: [card1.id] })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".overview-agent").length === 8 && document.querySelector(".card")')

    const measure = async (width, height) => {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
      await page.eval('window.scrollTo(0,0)')
      return JSON.parse(await page.eval(`(() => {
        const idle = document.querySelector('.overview-idle')
        const recent = document.querySelector('.recent')
        const firstCard = document.querySelector('.board .card')
        return JSON.stringify({
          documentWidth: document.documentElement.scrollWidth,
          idleHeight: idle ? Math.round(idle.getBoundingClientRect().height) : 0,
          idleCount: document.querySelectorAll('.overview-idle .overview-agent').length,
          recentDisplay: recent ? getComputedStyle(recent).display : 'missing',
          cardTop: firstCard ? Math.round(firstCard.getBoundingClientRect().top) : 9999,
          overflowing: [...document.querySelectorAll('.overview,.overview-agent,.card,.live-line')]
            .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
        })
      })()`))
    }

    // 1 Working with note + 7 Idle: fits cleanly at both 320x568 and 390x844 with Recent activity hidden.
    for (const [width, height] of [[320, 568], [390, 844]]) {
      const report = await measure(width, height)
      assert.ok(report.documentWidth <= width, JSON.stringify({ ...report, width, height }))
      assert.deepEqual(report.overflowing, [], JSON.stringify({ ...report, width, height }))
      assert.equal(report.idleCount, 7, JSON.stringify(report))
      assert.equal(report.recentDisplay, 'none', JSON.stringify(report))
      assert.ok(report.idleHeight > 0 && report.idleHeight <= 56, `Idle row must stay one compact line: ${JSON.stringify({ ...report, width, height })}`)
      assert.ok(report.cardTop < height - 40, `First board card must be visible on first phone screen: ${JSON.stringify({ ...report, width, height })}`)
    }

    // 3 Working agents with live notes + 5 Idle at 390x844: first board card stays on the first screen.
    const card2 = await call('cards', { title: 'Verify storage trigger', assignee: workers[1].id, status: 'working' })
    const card3 = await call('cards', { title: 'Audit mobile spacing', assignee: workers[2].id, status: 'working' })
    await agentPatch(workers[1].token, 'cards/' + card2.id, { revision: card2.revision, activity: 'Testing direct SQL clear' })
    await agentPatch(workers[2].token, 'cards/' + card3.id, { revision: card3.revision, activity: 'Measuring first viewport' })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".overview-list .overview-agent").length === 3')
    const threeWorking = await measure(390, 844)
    assert.ok(threeWorking.documentWidth <= 390, JSON.stringify(threeWorking))
    assert.deepEqual(threeWorking.overflowing, [], JSON.stringify(threeWorking))
    assert.equal(threeWorking.idleCount, 5, JSON.stringify(threeWorking))
    assert.equal(threeWorking.recentDisplay, 'none', JSON.stringify(threeWorking))
    assert.ok(threeWorking.idleHeight > 0 && threeWorking.idleHeight <= 56, JSON.stringify(threeWorking))
    assert.ok(threeWorking.cardTop < 844 - 40, `First board card must stay visible at 390x844 with 3 working notes: ${JSON.stringify(threeWorking)}`)
  })

  await t.test('expandable top section headers remember preferences, survive redraws, handle keyboard, T1/T2/T3, and blocked storage', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name, role) => {
      const token = randomBytes(32).toString('base64url')
      const { id, verification } = await submitJoinRequest(root, code, name, token)
      await call('requests/' + id, { role, verification })
      return { id, token }
    }
    const agentCall = async (token, path, body, method = 'POST') => {
      const response = await fetch(root + '/api/' + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return JSON.parse(text)
    }
    const refresh = () => page.eval('window.dispatchEvent(new Event("visibilitychange"))')

    const lead = await join('River', 'coordinator')
    const worker = await join('Lake', 'member')
    const card = await call('cards', { title: 'Ship expandable sections', assignee: worker.id, status: 'working' })
    const stamped = await agentCall(worker.token, 'cards/' + card.id, { revision: card.revision, activity: 'Drafting section toggle' }, 'PATCH')
    await agentCall(lead.token, 'decisions', { title: 'Pick header icon?', options: ['Chevron', 'Arrow'], rationale: 'Needs quick choice' })
    // Also add a pending join request to confirm Join requests stays outside <details>.
    await submitJoinRequest(root, code, 'PendingElf', randomBytes(32).toString('base64url'))
    await refresh()
    await page.waitFor('document.querySelector(".decisions summary") && document.querySelector(".overview summary") && document.querySelector(".recent summary") && document.querySelector(".requests:not(.decisions)")')

    // The tray starts closed. Board sections default open with >=44px summary height and >=16px SVG disclosure arrow; Join requests stays uncollapsible.
    const initial = await page.eval(`(() => ({
      decisionsOpen: document.querySelector('details[data-section="decisions"]').open,
      overviewOpen: document.querySelector('details[data-section="overview"]').open,
      recentOpen: document.querySelector('details[data-section="recent"]').open,
      joinInsideDetails: Boolean(document.querySelector('.requests:not(.decisions) details')),
      heights: ['overview','recent'].map(s => Math.round(document.querySelector('summary[data-section="'+s+'"]').getBoundingClientRect().height)),
      arrows: ['overview','recent'].map(s => {
        const r = document.querySelector('summary[data-section="'+s+'"] svg.section-arrow').getBoundingClientRect()
        return { w: Math.round(r.width), h: Math.round(r.height) }
      }),
      firstCardTopOpen: Math.round(document.querySelector('.board .card').getBoundingClientRect().top)
    }))()`)
    assert.equal(initial.decisionsOpen, false)
    assert.equal(initial.overviewOpen, true)
    assert.equal(initial.recentOpen, true)
    assert.equal(initial.joinInsideDetails, false)
    assert.ok(initial.heights.every(h => h >= 44), `summary heights must be >=44px: ${JSON.stringify(initial.heights)}`)
    assert.ok(initial.arrows.every(a => a.w >= 16 && a.h >= 16), `1280px arrows must be >=16px: ${JSON.stringify(initial.arrows)}`)

    // Deny the temporary join request so we can measure exact closed-section cardTop <=500px at 1280px.
    await page.eval('document.querySelector(".requests:not(.decisions) [data-action=deny]").click()')
    await page.waitFor('!document.querySelector(".requests:not(.decisions)")')
    const openTopWithoutJoin = await page.eval('Math.round(document.querySelector(".board .card").getBoundingClientRect().top)')

    // Collapse Agent status via Enter and Recent activity via Space.
    await page.focus('summary[data-section="overview"]')
    await page.press('Enter')
    await page.focus('summary[data-section="recent"]')
    await page.press('Space')

    const closedState = await page.eval(`(() => ({
      decisionsOpen: document.querySelector('details[data-section="decisions"]').open,
      overviewOpen: document.querySelector('details[data-section="overview"]').open,
      recentOpen: document.querySelector('details[data-section="recent"]').open,
      stored: ['overview','recent'].map(s => localStorage.getItem('elves.section..' .replace('..', '.' + document.documentElement.dataset.base + '.') + s)),
      firstCardTopClosed: Math.round(document.querySelector('.board .card').getBoundingClientRect().top)
    }))()`)
    assert.equal(closedState.decisionsOpen, false)
    assert.equal(closedState.overviewOpen, false)
    assert.equal(closedState.recentOpen, false)
    assert.deepEqual(closedState.stored, ['closed', 'closed'])
    assert.ok(closedState.firstCardTopClosed < openTopWithoutJoin - 80,
      `closing all top sections should raise first board card (${closedState.firstCardTopClosed} vs ${openTopWithoutJoin})`)
    assert.ok(closedState.firstCardTopClosed <= 500,
      `board sections closed at 1280px must place first board card <=500px (got ${closedState.firstCardTopClosed})`)

    // A new decision updates the pending count without opening the tray.
    await agentCall(lead.token, 'decisions', { title: 'Second open question?', options: ['Yes', 'No'] })
    await refresh()
    await page.waitFor('document.querySelector("#decisions-trigger")?.getAttribute("aria-label").includes("2")')
    assert.equal(await page.eval('document.querySelector("details[data-section=decisions]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=overview]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=recent]").open'), false)

    // T1 contract: elves:temp-open keeps Decisions open across redraws without altering localStorage; reload restores closed.
    await page.eval(`(() => {
      const d = document.querySelector('details[data-section="decisions"]')
      d.open = true
      d.dispatchEvent(new CustomEvent('elves:temp-open', { bubbles: true }))
    })()`)
    const stamped2 = await agentCall(worker.token, 'cards/' + card.id, { revision: stamped.revision, activity: 'Checking temp open survival' }, 'PATCH')
    await refresh()
    await page.waitFor('/Checking temp open survival/.test(document.querySelector(".recent")?.textContent || "")')
    assert.equal(await page.eval('document.querySelector("details[data-section=decisions]").open'), true)
    assert.equal(await page.eval('localStorage.getItem("elves.section." + document.documentElement.dataset.base + ".decisions")'), null)

    assert.equal(await page.eval('document.activeElement.dataset.section'), 'recent')
    await page.eval('document.activeElement.blur()')
    await page.press('Escape')
    assert.equal(await page.eval('document.querySelector(".decisions").open'), false)
    assert.equal(await page.eval('document.activeElement.id'), 'decisions-trigger')
    await page.press('Enter')
    assert.equal(await page.eval('document.querySelector(".decisions").open'), true)

    // Returning to the dashboard or reloading closes the tray.
    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor('document.querySelector("details[data-section=decisions]") && document.querySelector("details[data-section=overview]") && document.querySelector("details[data-section=recent]")')
    assert.equal(await page.eval('document.querySelector("details[data-section=decisions]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=overview]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=recent]").open'), false)
    await page.eval('window.__beforeReload = true')
    await page.eval('location.reload()').catch(() => {})
    await page.waitFor('!window.__beforeReload && document.querySelector("details[data-section=decisions]") && document.querySelector("details[data-section=overview]") && document.querySelector("details[data-section=recent]")')
    assert.equal(await page.eval('document.querySelector("details[data-section=decisions]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=overview]").open'), false)
    assert.equal(await page.eval('document.querySelector("details[data-section=recent]").open'), false)

    // T2: celebrate() picks visible avatar when Agent status is closed (not inside closed <details>).
    await agentCall(worker.token, 'cards/' + card.id, { revision: stamped2.revision, status: 'review', evidence: 'Checks passed' }, 'PATCH')
    await refresh()
    await page.waitFor('document.querySelector(".elf-reaction")?.textContent === "👀"')
    const reactionInfo = await page.eval(`(() => {
      const r = document.querySelector('.elf-reaction')
      return {
        inClosedDetails: Boolean(r?.closest('details:not([open])')),
        inBoardCard: Boolean(r?.closest('.board')),
        liveText: document.getElementById('live-updates')?.textContent || ''
      }
    })()`)
    assert.equal(reactionInfo.inClosedDetails, false)
    assert.equal(reactionInfo.inBoardCard, true)
    assert.equal(reactionInfo.liveText, 'Ship expandable sections: In review.')

    // Focus on Agent status survives decisions clearing. Removing Recent activity returns focus to the active tab.
    await page.focus('summary[data-section="overview"]')
    const decs = await page.eval(`fetch('${root}/api/state').then(r=>r.json()).then(s=>s.decisions)`)
    for (const d of decs) {
      await page.eval(`fetch('${root}/api/decisions/${d.id}/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:${d.revision}})})`)
    }
    await refresh()
    await page.waitFor('!document.querySelector(".decisions .decision-card")')
    assert.equal(await page.eval('document.activeElement?.tagName'), 'SUMMARY')
    assert.equal(await page.eval('document.activeElement?.dataset?.section'), 'overview')

    // Re-add activity so Recent activity appears, focus its summary, then clear activity -> focus falls back to active tab.
    const cardB = await call('cards', { title: 'Ephemeral activity card', assignee: worker.id, status: 'working' })
    const b1 = await agentCall(worker.token, 'cards/' + cardB.id, { revision: cardB.revision, activity: 'Working briefly' }, 'PATCH')
    await refresh()
    await page.waitFor('document.querySelector("summary[data-section=recent]")')
    await page.focus('summary[data-section="recent"]')
    await agentCall(worker.token, 'cards/' + cardB.id, { revision: b1.revision, status: 'review', evidence: 'Done' }, 'PATCH')
    await refresh()
    await page.waitFor('!document.querySelector(".recent")')
    assert.equal(await page.eval('document.activeElement?.closest(".tabs")?.querySelector("[aria-pressed=true]") === document.activeElement'), true)

    // Viewport fit at 1280, 390, and 320px (Recent stays hidden <=640px).
    const cardC = await call('cards', { title: 'Viewport card', assignee: worker.id, status: 'working' })
    await agentCall(worker.token, 'cards/' + cardC.id, { revision: cardC.revision, activity: 'Viewport check' }, 'PATCH')
    await refresh()
    await page.waitFor('document.querySelector(".recent")')
    for (const [width, height] of [[1280, 800], [390, 844], [320, 568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
      assert.equal(await page.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, `fit at ${width}px`)
      const arrow = await page.eval('(() => { const r = document.querySelector("summary[data-section=overview] svg.section-arrow").getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })()')
      assert.ok(arrow.w >= 16 && arrow.h >= 16, `overview arrow must be >=16px at ${width}px: ${JSON.stringify(arrow)}`)
      if (width <= 640) {
        assert.equal(await page.eval('getComputedStyle(document.querySelector(".recent")).display'), 'none', `recent hidden at ${width}px`)
      }
    }
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })

    // Workshop switch preserves browser expand/collapse preferences.
    await page.eval('document.querySelector("#desk [data-action=create]").click()')
    await page.waitFor('document.querySelector("#contents form input[name=name]")')
    await page.eval(`(() => { const f = document.querySelector('#contents form'); f.elements.name.value = 'Second Workshop'; f.requestSubmit() })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".heading .switch")?.textContent?.includes("Second Workshop")')
    await page.eval('document.querySelector("#desk [data-action=invite]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents strong")')
    const code2 = await page.eval(`(() => {
      const m = (document.querySelector('#contents strong')?.textContent || '').match(/join ([A-Z0-9]{4}-[A-Z0-9]{4})/)
      return m ? m[1] : null
    })()`)
    assert.ok(code2)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    const ws2Id = await page.eval('sessionStorage.getItem("elves.cohort." + document.documentElement.dataset.base)')
    const tok2 = randomBytes(32).toString('base64url')
    const req2 = await submitJoinRequest(root, code2, 'Pine', tok2)
    assert.equal(await page.eval(`fetch('${root}/api/requests/${req2.id}',{method:'POST',headers:{'Content-Type':'application/json','X-Cohort-Id':'${ws2Id}'},body:${JSON.stringify(JSON.stringify({role:'coordinator',verification:req2.verification}))}}).then(r=>r.status)`), 200)
    await refresh()
    await page.waitFor('document.querySelector("details[data-section=overview]")')
    assert.equal(await page.eval('document.querySelector("details[data-section=overview]").open'), false, 'closed overview preference applies across workshops')

    // Blocked and read-only (quota-exceeded) localStorage: toggling works in memory without errors across redraws.
    for (const readThrows of [true, false]) {
      const blocked = await browser.newPage(st)
      await blocked.cdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__blockedErrors = []
          window.addEventListener('error', e => window.__blockedErrors.push(String(e.message)))
          window.addEventListener('unhandledrejection', e => window.__blockedErrors.push(String(e.reason)))
          const deny = () => { throw new DOMException('Storage blocked', ${readThrows ? "'SecurityError'" : "'QuotaExceededError'"}) }
          Object.defineProperty(Storage.prototype, 'getItem', { value: ${readThrows ? 'deny' : '() => null'}, configurable: true })
          Object.defineProperty(Storage.prototype, 'setItem', { value: deny, configurable: true })
        })()`,
      })
      await blocked.goto(root + '#demo')
      await blocked.waitFor('document.querySelector("details[data-section=overview]")')
      assert.equal(await blocked.eval('document.querySelector("details[data-section=overview]").open'), true)
      await blocked.eval('document.querySelector("summary[data-section=overview]").click()')
      assert.equal(await blocked.eval('document.querySelector("details[data-section=overview]").open'), false)
      // Switch tabs to trigger render() -> closed state survives in memory even when storage cannot write.
      await blocked.eval('document.querySelector("[data-action=list]").click()')
      await blocked.waitFor('document.querySelector("[data-action=list][aria-pressed=true]")')
      assert.equal(await blocked.eval('document.querySelector("details[data-section=overview]").open'), false, `readThrows=${readThrows}`)
      assert.deepEqual(await blocked.eval('window.__blockedErrors'), [])
    }
  })

  await t.test('agent status card caps .overview-body height with sticky header, Tab reachability, scroll preservation, and compact 1-task height', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name, role) => {
      const token = randomBytes(32).toString('base64url')
      const { id, verification } = await submitJoinRequest(root, code, name, token)
      await call('requests/' + id, { role, verification })
      return { id, token }
    }
    const busy = await join('Bramble', 'coordinator')
    const light = await join('Fern', 'member')
    const busyCardIds = []
    for (let i = 1; i <= 12; i++) {
      const c = await call('cards', { title: `Blocked item ${String(i).padStart(2, '0')} needing review`, assignee: busy.id, status: 'blocked' })
      busyCardIds.push(c.id)
    }
    await call('cards', { title: 'Single active item', assignee: light.id, status: 'working' })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelectorAll('.overview-agent[data-member="${busy.id}"] .task-link').length === 12`)

    for (const [width, height, maxBody] of [[1280, 800, 160], [390, 844, 112]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
      const metrics = await page.eval(`(() => {
        const busyCard = document.querySelector('.overview-agent[data-member="${busy.id}"]')
        const busyBody = busyCard.querySelector('.overview-body')
        const busyHead = busyCard.querySelector('.overview-head')
        const lightCard = document.querySelector('.overview-agent[data-member="${light.id}"]')
        const lightBody = lightCard.querySelector('.overview-body')
        busyBody.scrollTop = 90
        const bodyRect = busyBody.getBoundingClientRect()
        const headRect = busyHead.getBoundingClientRect()
        return {
          docFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          busyCardFits: busyCard.scrollWidth <= busyCard.clientWidth + 1,
          busyBodyFits: busyBody.scrollWidth <= busyBody.clientWidth + 1,
          busyBodyHeight: Math.round(bodyRect.height),
          busyScrolls: busyBody.scrollHeight > busyBody.clientHeight + 20,
          headPosition: getComputedStyle(busyHead).position,
          headPinnedTop: Math.abs(headRect.top - bodyRect.top) <= 2,
          avatarOutsideBody: !busyBody.contains(busyCard.querySelector('[data-avatar]')),
          lightBodyHeight: Math.round(lightBody.getBoundingClientRect().height),
          lightDoesNotScroll: lightBody.scrollHeight <= lightBody.clientHeight + 1
        }
      })()`)
      assert.equal(metrics.docFits, true, `doc overflow at ${width}px`)
      assert.equal(metrics.busyCardFits, true, `busy card overflow at ${width}px`)
      assert.equal(metrics.busyBodyFits, true, `busy body horizontal overflow at ${width}px`)
      assert.ok(metrics.busyBodyHeight <= maxBody + 1, `busy .overview-body height ${metrics.busyBodyHeight} must be <= ${maxBody} at ${width}px`)
      assert.equal(metrics.busyScrolls, true, `12 cards must scroll at ${width}px`)
      assert.equal(metrics.headPosition, 'sticky')
      assert.equal(metrics.headPinnedTop, true, `sticky header must stay pinned at top while scrolled at ${width}px`)
      assert.equal(metrics.avatarOutsideBody, true)
      assert.ok(metrics.lightBodyHeight < maxBody - 20, `1-task agent should keep compact height (${metrics.lightBodyHeight}) at ${width}px`)
      assert.equal(metrics.lightDoesNotScroll, true, `1-task agent must not scroll at ${width}px`)

      // Redraw preserves .overview-body scrollTop by member ID.
      await call('cards', { title: `Extra ready card ${width}`, status: 'ready' })
      await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
      await page.waitFor(`document.querySelectorAll('.board .card').length >= ${width === 1280 ? 14 : 15}`)
      const preservedTop = await page.eval(`document.querySelector('.overview-agent[data-member="${busy.id}"] .overview-body').scrollTop`)
      assert.ok(Math.abs(preservedTop - 90) <= 2, `redraw must preserve .overview-body scrollTop (~90), got ${preservedTop} at ${width}px`)

      // All 12 task links are reachable via Tab without clipping horizontal focus ring bounds.
      await page.eval(`document.querySelector('.overview-agent[data-member="${busy.id}"] .overview-body').scrollTop = 0`)
      await page.focus(`.overview-agent[data-member="${busy.id}"] .task-link`)
      const seen = []
      for (let i = 0; i < 12; i++) {
        const info = await page.eval(`(() => {
          const el = document.activeElement
          const body = el.closest('.overview-body')
          const er = el.getBoundingClientRect()
          const br = body.getBoundingClientRect()
          return {
            id: el?.dataset?.id || '',
            leftPad: er.left - br.left,
            rightPad: br.right - er.right
          }
        })()`)
        seen.push(info.id)
        assert.ok(info.leftPad >= 5, `left focus ring space must be >=5px (got ${info.leftPad}) at ${width}px`)
        if (i < 11) await page.press('Tab')
      }
      assert.deepEqual(seen, busyCardIds, `all 12 links must be reachable via Tab at ${width}px`)
    }
  })

  await t.test('Decisions tray follows Settings, keeps keyboard focus on redraw and overlays the board without shifting it', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const response = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: {'Content-Type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    })()`)
    const join = async (name, role) => {
      const token = randomBytes(32).toString('base64url')
      const { id, verification } = await submitJoinRequest(root, code, name, token)
      await call('requests/' + id, { role, verification })
      return { id, token }
    }
    const agentCall = async (token, path, body, method = 'POST') => {
      const response = await fetch(root + '/api/' + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return JSON.parse(text)
    }
    const lead = await join('River', 'coordinator')
    const worker = await join('Lake', 'member')
    assert.equal(await page.eval('!!document.querySelector(".heading [data-action=settings] + .decisions > #decisions-trigger")'), true)
    await page.eval('document.querySelector("#decisions-trigger").click()')
    assert.match(await page.eval('document.querySelector(".decision-tray").textContent'), /No decisions/)
    await page.eval('document.querySelector("[data-action=close-decisions]").click()')
    assert.equal(await page.eval('document.activeElement.id'), 'decisions-trigger')
    const card = await call('cards', { title: 'Align section headers', assignee: worker.id, status: 'working' })
    await agentCall(worker.token, 'cards/' + card.id, { revision: card.revision, activity: 'Checking layout' }, 'PATCH')
    await agentCall(lead.token, 'decisions', { title: 'First open choice', options: ['Ship', 'Hold'], rationale: 'Ready' })
    await agentCall(lead.token, 'decisions', { title: 'Second open choice', options: ['Left', 'Right'] })
    await submitJoinRequest(root, code, 'PendingElf', randomBytes(32).toString('base64url'))
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".decisions .decision-card").length === 2 && document.querySelector(".overview summary") && document.querySelector(".recent summary")')
    const trigger = '#decisions-trigger'
    const opened = () => page.eval('document.querySelector(".decisions").open')
    for (const [width, height] of [[1280,800], [390,844], [320,568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
      assert.equal(await opened(), false)
      await page.focus(trigger)
      const top = await page.eval('document.querySelector(".overview").offsetTop')
      await page.press('Enter')
      assert.equal(await opened(), true)
      const bounds = await page.eval(`(() => {
        const box = sel => document.querySelector(sel).getBoundingClientRect()
        const tray = box('.decision-tray'), bell = box('#decisions-trigger'), settings = box('[data-action=settings]')
        return { left: tray.left, right: tray.right, bottom: tray.bottom, below: tray.top >= bell.bottom,
          beside: bell.left >= settings.right && bell.top < settings.bottom, tap: Math.min(bell.width,bell.height),
          top: document.querySelector('.overview').offsetTop, fits: document.documentElement.scrollWidth <= innerWidth }
      })()`)
      assert.ok(bounds.beside && bounds.below && bounds.tap >= 44 && bounds.fits, JSON.stringify(bounds))
      assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.bottom <= height, JSON.stringify(bounds))
      assert.equal(bounds.top, top)
      await page.press('Tab')
      assert.equal(await page.eval('document.activeElement.dataset.action'), 'close-decisions')
      await page.press('Escape')
      assert.equal(await opened(), false)
      assert.equal(await page.eval('document.activeElement.id'), 'decisions-trigger')
    }
    await page.press('Space')
    await page.press('Tab')
    await agentCall(worker.token, 'cards/' + card.id, { revision: card.revision, activity: 'Refresh while open' }, 'PATCH')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".recent")?.textContent.includes("Refresh while open")')
    assert.equal(await page.eval('document.activeElement.dataset.action'), 'close-decisions')
    const choice = '.decision-card [data-action=answer-decision][data-choice="1"]'
    await page.focus(choice)
    const focusedId = await page.eval('document.activeElement.dataset.id')
    const scrollTop = await page.eval('document.querySelector(".decision-tray ul").scrollTop')
    await agentCall(lead.token, 'decisions', { title: 'Third question', options: ['Yes','No'] })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".decision-card").length === 3')
    assert.equal(await opened(), true)
    assert.deepEqual(await page.eval('[document.activeElement.dataset.id, document.activeElement.dataset.choice]'), [focusedId, '1'])
    assert.equal(await page.eval('document.querySelector(".decision-tray ul").scrollTop'), scrollTop)
    await page.focus('.tabs [data-action=board]')
    assert.equal(await opened(), false)
    await page.eval('document.querySelector("#decisions-trigger").click(); document.querySelector(".overview").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))')
    assert.equal(await opened(), false)
  })

  await t.test('Switch workshop dialog aligns links across viewports and provides a phone sign-in QR flow', async st => {
    const { root } = await startApp(st)
    const owner = await browser.newPage(st)
    const phone = await browser.newPage(st)
    const guest = await browser.newPage(st)
    await owner.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await phone.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })

    // 1. Before coordinator is approved: no QR code and no error notice.
    const pairCode = await createLiveWorkspace(owner, root)
    await owner.eval('document.querySelector("#desk [data-action=cohorts]").click()')
    await owner.waitFor('document.querySelector("#contents [data-action=sign-in]")')
    await new Promise(r => setTimeout(r, 200))
    assert.equal(await owner.eval('document.querySelector("#switch-qr").hidden'), true)
    assert.equal(await owner.eval('document.querySelector("#switch-qr svg")'), null)
    assert.equal(await owner.eval('document.querySelector("#notice").hidden'), true)
    await owner.press('Escape')
    await owner.waitFor('document.querySelector("#shade").hidden')

    // Approve first agent (coordinator) so browser sign-in codes are available.
    const lead = await submitJoinRequest(root, pairCode, 'Lead')
    await owner.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await owner.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await owner.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await owner.waitFor('!document.querySelector(".requests")')

    // 2. Desktop (1280px): verify link alignment, exact QR SVG for #sign-in=XXXX-XXXX (never transfer code), and workshop label.
    await owner.eval('document.querySelector("#desk [data-action=cohorts]").click()')
    await owner.waitFor('!document.querySelector("#switch-qr").hidden && document.querySelector("#switch-qr svg")')
    const desktopLayout = await owner.eval(`(() => {
      const c = document.querySelector('#contents .switch-actions [data-action="create"]').getBoundingClientRect()
      const s = document.querySelector('#contents .switch-links [data-action="sign-in"]').getBoundingClientRect()
      const r = document.querySelector('#contents .switch-links [data-action="recover"]').getBoundingClientRect()
      const q = document.querySelector('#switch-qr').getBoundingClientRect()
      const svg = document.querySelector('#switch-qr svg')
      return {
        c: { left: c.left, top: c.top, right: c.right, bottom: c.bottom },
        s: { left: s.left, top: s.top, right: s.right, bottom: s.bottom, height: s.height },
        r: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height },
        qrTop: q.top, qrWidth: q.width, qrHeight: q.height,
        qrText: document.querySelector('#switch-qr p').textContent,
        svgHtml: svg.outerHTML,
        svgRole: svg.getAttribute('role'),
        svgLabel: svg.getAttribute('aria-label'),
        fits: document.querySelector('#dialog').scrollWidth <= document.querySelector('#dialog').clientWidth + 1,
      }
    })()`)
    assert.ok(desktopLayout.fits, 'dialog must not overflow horizontally at 1280px')
    assert.ok(desktopLayout.c.bottom <= desktopLayout.s.top + 1, 'New workshop must be on its own line above Sign in')
    assert.ok(desktopLayout.c.bottom <= desktopLayout.r.top + 1, 'New workshop must be on its own line above Transfer')
    assert.ok(Math.abs(desktopLayout.s.top - desktopLayout.r.top) <= 2, `links must share one baseline at 1280px: ${JSON.stringify(desktopLayout)}`)
    assert.ok(desktopLayout.s.left - desktopLayout.r.right >= 12, `links must have a clear gap: ${JSON.stringify(desktopLayout)}`)
    assert.ok(Math.abs(desktopLayout.r.left - desktopLayout.c.left) <= 2, 'links must align with New workshop left edge')
    assert.ok(desktopLayout.qrTop >= desktopLayout.s.bottom, 'QR section sits below links')
    assert.ok(desktopLayout.qrWidth > 100 && desktopLayout.qrHeight > 100, 'QR visible on desktop')
    assert.equal(desktopLayout.svgRole, 'img')
    assert.match(desktopLayout.svgLabel, /Sign-in QR code for My workshop/)
    assert.match(desktopLayout.qrText, /My workshop/)
    assert.doesNotMatch(desktopLayout.svgHtml, /data:/)

    // Verify QR encodes the EXACT active sign-in code (#sign-in=XXXX-XXXX) and never a transfer code.
    const activeCode = await owner.eval(`fetch(${JSON.stringify(root + '/api/browsers/code')}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).then(d => d.code)`)
    assert.match(activeCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/)
    const expectedSvg = qrSvg(root + '#sign-in=' + activeCode, 'Sign-in QR code for My workshop')
    const actualPath = await owner.eval('document.querySelector("#switch-qr svg path").getAttribute("d")')
    const expectedPath = expectedSvg.match(/d="([^"]+)"/)[1]
    assert.equal(actualPath, expectedPath, 'QR SVG path must exactly match root + #sign-in=activeCode')

    // 3. Phone navigates to #sign-in=CODE: URL fragment stripped immediately, form prefilled with code + "Phone", NOT auto-submitted.
    await phone.goto(root + '#sign-in=' + activeCode)
    await phone.waitFor('document.querySelector("#dialog-title")?.textContent === "Sign in with a code"')
    assert.equal(await phone.eval('location.hash'), '#dashboard', 'sign-in code must be stripped from URL immediately')
    assert.ok(!(await phone.eval('location.href')).includes(activeCode), 'sign-in code must not remain in location.href')
    assert.equal(await phone.eval('document.querySelector("#contents input[name=code]").value'), activeCode)
    assert.equal(await phone.eval('document.querySelector("#contents input[name=name]").value'), 'Phone')
    // Must never auto-submit.
    await new Promise(r => setTimeout(r, 200))
    assert.equal(await phone.eval('document.querySelector("#dialog-title").textContent'), 'Sign in with a code')

    // Phone taps Request access -> Waiting for approval -> computer's already-open Switch workshop dialog approves in place!
    await phone.eval('document.querySelector("#contents form").requestSubmit()')
    await phone.waitFor('document.querySelector("#dialog-title")?.textContent === "Waiting for approval"')
    const pairing = await phone.eval('document.querySelector("#contents .pairing-code strong").textContent')
    await owner.waitFor('document.querySelector("#dialog-requests [data-action=approve-browser]")', 10000)
    assert.equal(await owner.eval('document.querySelector("#dialog-requests strong").textContent'), pairing)
    assert.match(await owner.eval('document.querySelector("#dialog-requests").textContent'), /Phone/)
    await owner.eval('document.querySelector("#dialog-requests [data-action=approve-browser]").click()')
    await owner.waitFor('document.querySelector("#dialog-requests")?.hidden && document.querySelector("#notice").textContent === "Phone approved."')
    await phone.waitFor('document.querySelector("#shade").hidden && document.querySelector("#desk h1")?.textContent === "My workshop"', 15000)
    await owner.press('Escape')
    await owner.waitFor('document.querySelector("#shade").hidden')

    // 4. Small viewports (390px and 320px): NO QR rendered/visible, and links stay cleanly aligned (same baseline or same left edge).
    for (const width of [390, 320]) {
      await owner.cdp('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true })
      await owner.eval('document.querySelector("#desk [data-action=cohorts]").click()')
      await owner.waitFor('document.querySelector("#contents .switch-links [data-action=sign-in]")')
      await new Promise(r => setTimeout(r, 150))
      const m = await owner.eval(`(() => {
        const box = el => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom } }
        const c = box(document.querySelector('#contents .switch-actions [data-action="create"]'))
        const s = box(document.querySelector('#contents .switch-links [data-action="sign-in"]'))
        const r = box(document.querySelector('#contents .switch-links [data-action="recover"]'))
        const q = document.querySelector('#switch-qr')
        return {
          c, s, r,
          qrHidden: q.hidden || getComputedStyle(q).display === 'none',
          qrHasSvg: Boolean(q.querySelector('svg')),
          fits: document.querySelector('#dialog').scrollWidth <= document.querySelector('#dialog').clientWidth + 1,
        }
      })()`)
      assert.equal(m.fits, true, `dialog must fit at ${width}px`)
      assert.equal(m.qrHidden, true, `QR must be hidden at ${width}px`)
      assert.equal(m.qrHasSvg, false, `QR SVG must not be rendered at ${width}px`)
      assert.ok(m.c.bottom <= m.r.top + 1, `New workshop above Transfer at ${width}px`)
      const sameRow = Math.abs(m.s.top - m.r.top) <= 2
      if (sameRow) {
        assert.ok(m.s.left - m.r.right >= 12, `links must have clear gap when on one line at ${width}px`)
      } else {
        assert.ok(Math.abs(m.s.left - m.r.left) <= 1, `wrapped links must share exact left edge at ${width}px: ${JSON.stringify(m)}`)
        assert.ok(m.s.top >= m.r.bottom, `wrapped links must not overlap at ${width}px`)
      }
      assert.ok(Math.abs(m.r.left - m.c.left) <= 2, `Transfer left edge must match New workshop at ${width}px`)
      await owner.press('Escape')
      await owner.waitFor('document.querySelector("#shade").hidden')
    }

    // 5. Code expiry refresh while Switch workshop dialog stays open: when expiresAt elapses, requests and renders fresh QR.
    await owner.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await owner.eval(`(() => {
      const orig = window.fetch.bind(window)
      let calls = 0
      window.__origFetch = orig
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/api/browsers/code') && ++calls === 1) {
          return new Response(JSON.stringify({ code: 'AAAA-BBBB', expiresAt: Date.now() + 400 }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          })
        }
        return orig(url, init)
      }
    })()`)
    await owner.eval('document.querySelector("#desk [data-action=cohorts]").click()')
    const stubPath = qrSvg(root + '#sign-in=AAAA-BBBB', 'Sign-in QR code for My workshop').match(/d="([^"]+)"/)[1]
    await owner.waitFor(`document.querySelector("#switch-qr svg path")?.getAttribute("d") === ${JSON.stringify(stubPath)}`)
    await owner.waitFor(`document.querySelector("#switch-qr svg path")?.getAttribute("d") === ${JSON.stringify(expectedPath)}`, 8000)
    await owner.eval('window.fetch = window.__origFetch; delete window.__origFetch')
    await owner.press('Escape')
    await owner.waitFor('document.querySelector("#shade").hidden')

    // 6. Invalid and expired #sign-in= fragments strip cleanly and never auto-submit.
    await guest.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await guest.goto(root + '#sign-in=not-a-valid-transfer-token-1234567890')
    await guest.waitFor('document.querySelector("#notice")?.textContent === "Invalid sign-in code."')
    assert.equal(await guest.eval('location.hash'), '#dashboard')
    assert.equal(await guest.eval('document.querySelector("#shade").hidden'), true)

    await guest.goto(root + '#sign-in=BBBB-CCCC')
    await guest.waitFor('document.querySelector("#dialog-title")?.textContent === "Sign in with a code"')
    assert.equal(await guest.eval('location.hash'), '#dashboard')
    assert.equal(await guest.eval('document.querySelector("#contents input[name=code]").value'), 'BBBB-CCCC')
    await guest.eval('document.querySelector("#contents form").requestSubmit()')
    await guest.waitFor('!document.querySelector("#error").hidden')
    assert.match(await guest.eval('document.querySelector("#error").textContent'), /Invalid sign-in code or request/)
  })

  await t.test('Workshop tab lets the owner set, edit, and clear an optional model label on an agent', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const lead = await submitJoinRequest(root, code, 'Lead', undefined, { model: 'Example <Beta> 2.1', hint: 'pid-72' })
    const member = await submitJoinRequest(root, code, 'Worker')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    const checkLocation = async selector => {
      const details = await page.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})?.querySelector('.agent-location')
        return [el?.textContent, el?.querySelectorAll('beta').length]
      })()`)
      assert.deepEqual(details, ['studio-2 · Terminal · Example <Beta> 2.1', 0])
      assert.doesNotMatch(await page.eval(`document.querySelector(${JSON.stringify(selector)}).textContent`), /Additional hint|pid-72/)
    }
    await checkLocation(`[data-request-id="${lead.id}"]`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor(`!document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${member.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${member.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')

    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor(`document.querySelector('[data-action="model"][data-id="${lead.id}"]')`)
    await checkLocation('li.person.agent')
    assert.equal(await page.eval(`document.querySelector('[data-action="model"][data-id="${lead.id}"]').textContent`), 'Set model')

    // Open dialog, verify accessible label + helper association, and save a label containing angle brackets.
    await page.eval(`document.querySelector('[data-action="model"][data-id="${lead.id}"]').click()`)
    await page.waitFor('document.querySelector("#member-model")')
    assert.equal(await page.eval('document.querySelector("label[for=member-model]")?.textContent'), 'Model label')
    assert.equal(await page.eval('document.querySelector("#member-model").getAttribute("aria-describedby")'), 'model-help')
    await page.eval('document.querySelector("#member-model").value = "Model <Alpha> 2.1"')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.waitFor(`document.querySelector('[data-action="model"][data-id="${lead.id}"]')?.textContent === "Edit model"`)
    assert.match(await page.eval('document.querySelector("li.person.agent .meta").textContent'), /Model <Alpha> 2\.1/)
    assert.equal(await page.eval('document.querySelectorAll("li.person.agent script, li.person.agent alpha").length'), 0)

    // Verify clean fit at 320px, 390px (5-action row left-aligned with uniform space-4 gap), and 1280px.
    for (const width of [320, 390, 1280]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      assert.equal(await page.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, `overflow at ${width}px`)
      if (width === 390) {
        const layout = await page.eval(`(() => {
          const actions = [...document.querySelectorAll('li.person.agent .agent-actions')].find(el => el.querySelectorAll('button').length === 5)
          if (!actions) return { missing: true }
          const box = actions.getBoundingClientRect()
          const rects = [...actions.querySelectorAll('button')].map(b => b.getBoundingClientRect())
          const lines = []
          for (const r of rects) {
            const line = lines.find(l => Math.abs(l[0].top - r.top) < 4)
            if (line) line.push(r)
            else lines.push([r])
          }
          const leftAligned = lines.every(l => Math.abs(l[0].left - box.left) <= 1)
          const gaps = lines.flatMap(l => l.slice(1).map((r, i) => Math.round(r.left - l[i].right)))
          return { count: rects.length, lines: lines.length, leftAligned, gaps }
        })()`)
        assert.equal(layout.missing, undefined, 'expected 5-action member row')
        assert.equal(layout.count, 5)
        assert.equal(layout.leftAligned, true, `expected left-aligned lines at 390px: ${JSON.stringify(layout)}`)
        assert.ok(layout.gaps.every(g => Math.abs(g - 16) <= 1), `expected 16px (space-4) gaps at 390px: ${JSON.stringify(layout)}`)
      }
    }

    // Clear label by submitting empty input.
    await page.eval(`document.querySelector('[data-action="model"][data-id="${lead.id}"]').click()`)
    await page.waitFor('document.querySelector("#member-model")')
    assert.equal(await page.eval('document.querySelector("#member-model").value'), 'Model <Alpha> 2.1')
    await page.eval('document.querySelector("#member-model").value = ""')
    await page.eval('document.querySelector("#contents form").requestSubmit()')
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.waitFor(`document.querySelector('[data-action="model"][data-id="${lead.id}"]')?.textContent === "Set model"`)
    assert.doesNotMatch(await page.eval('document.querySelector("li.person.agent .meta").textContent'), /Model <Alpha>/)
  })

  await t.test('dashboard keeps header edge, tab width, scrollbar gutter, and single-line tools stable across all tabs', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const lead = await submitJoinRequest(root, code, 'Lead')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')

    // Populate Board (tall scrolling content) and Record (finished card -> shows Download archive + Copy join prompt).
    for (let i = 1; i <= 8; i++) {
      await page.eval(`fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify({ title: `Task ${i}`, status: i === 1 ? 'done' : 'ready', evidence: i === 1 ? 'Checked.' : '' }))}})`)
    }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelectorAll(".card").length >= 7')

    assert.equal(await page.eval('getComputedStyle(document.documentElement).scrollbarGutter'), 'stable')

    const openView = async view => {
      if (view === 'record' || view === 'skills') {
        await page.eval(`document.querySelector('#more-views-trigger').click(); document.querySelector('#more-views-menu [data-action=${view}]').click()`)
        await page.waitFor(`document.querySelector('#more-views-trigger[data-active="true"]') && document.querySelector('#more-views-menu [data-action=${view}][aria-checked="true"]')`)
      } else {
        await page.eval(`document.querySelector('.tabs [data-action=${view}]').click()`)
        await page.waitFor(`document.querySelector('.tabs [data-action=${view}][aria-pressed="true"]')`)
      }
    }
    const tabs = ['board', 'list', 'record', 'skills', 'team']
    for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [768, 900], [390, 844], [320, 568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
      const snapshots = []
      for (const view of tabs) {
        await openView(view)
        const m = await page.eval(`(() => {
          const brand = document.querySelector('.mast .brand').getBoundingClientRect()
          const h1 = document.querySelector('#desk h1').getBoundingClientRect()
          const tabsEl = document.querySelector('.tabs').getBoundingClientRect()
          const tools = document.querySelector('.tools')
          const toolChildren = [...tools.children].filter(el => el.getClientRects().length > 0).map(el => el.getBoundingClientRect())
          const singleLineTools = toolChildren.length <= 1 || toolChildren.every(r => Math.abs((r.top + r.height / 2) - (toolChildren[0].top + toolChildren[0].height / 2)) <= 8)
          const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
          return {
            brandLeft: Math.round(brand.left * 10) / 10,
            h1Left: Math.round(h1.left * 10) / 10,
            tabsLeft: Math.round(tabsEl.left * 10) / 10,
            singleLineTools,
            overflow,
          }
        })()`)
        assert.equal(m.overflow, false, `horizontal overflow on ${view} at ${width}px`)
        assert.ok(Math.abs(m.brandLeft - m.h1Left) <= 1, `header/title mismatch on ${view} at ${width}px: ${JSON.stringify(m)}`)
        assert.ok(Math.abs(m.h1Left - m.tabsLeft) <= 1, `title/tabs mismatch on ${view} at ${width}px: ${JSON.stringify(m)}`)
        if (width >= 1280) {
          assert.equal(m.singleLineTools, true, `.tools wrapped on ${view} at ${width}px: ${JSON.stringify(m)}`)
        }
        if (width === 1440 && view === 'team') {
          const rotAlign = await page.eval(`(() => {
            const rot = document.querySelector('.rotation .cohort-tools')?.getBoundingClientRect()
            const act = document.querySelector('li.person.agent .agent-actions')?.getBoundingClientRect()
            return rot && act ? { rotRight: Math.round(rot.right * 10) / 10, actRight: Math.round(act.right * 10) / 10 } : null
          })()`)
          assert.ok(rotAlign, 'expected rotation tools and agent actions at 1440px')
          assert.ok(Math.abs(rotAlign.rotRight - rotAlign.actRight) <= 1, `Drain all right edge mismatch at 1440px: ${JSON.stringify(rotAlign)}`)
        }
        if (width === 1920 && view === 'record') {
          const svgWidth = await page.eval('document.querySelector(".flow-scroll svg")?.getBoundingClientRect().width ?? 0')
          assert.ok(svgWidth > 0 && svgWidth <= 960.5, `Weekly flow svg exceeded 960px at 1920px: ${svgWidth}`)
        }
        snapshots.push({ view, ...m })
      }
      // Zero horizontal shift across all tabs (including scrolling Board vs short Skills/Links).
      const base = snapshots[0]
      for (const s of snapshots.slice(1)) {
        assert.ok(Math.abs(s.h1Left - base.h1Left) <= 0.5, `h1 shifted between ${base.view} and ${s.view} at ${width}px: ${base.h1Left} vs ${s.h1Left}`)
        assert.ok(Math.abs(s.tabsLeft - base.tabsLeft) <= 0.5, `tabs shifted between ${base.view} and ${s.view} at ${width}px: ${base.tabsLeft} vs ${s.tabsLeft}`)
      }
    }

    // Modal scrollbar-gutter check: with visible desktop scrollbar at 1440x900, opening a dialog on
    // both a short view (Skills) and a long tab (Board) stretches #shade to innerWidth with <=0.5px layout shift.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    for (const view of ['skills', 'board']) {
      await openView(view)
      const measure = () => page.eval(`(() => {
        const nav = document.querySelector('.mast nav').getBoundingClientRect()
        const tabs = document.querySelector('.tabs').getBoundingClientRect()
        const tools = document.querySelector('.tools').getBoundingClientRect()
        const shade = document.querySelector('#shade').getBoundingClientRect()
        return {
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          navRight: Math.round(nav.right * 10) / 10,
          tabsLeft: Math.round(tabs.left * 10) / 10,
          toolsRight: Math.round(tools.right * 10) / 10,
          shadeRight: Math.round(shade.right * 10) / 10,
        }
      })()`)
      const before = await measure()
      await page.eval('document.querySelector("[data-action=settings]").click()')
      await page.waitFor('!document.querySelector("#shade").hidden')
      const during = await measure()
      assert.equal(during.shadeRight, during.innerWidth, `#shade did not reach innerWidth on ${view}: ${JSON.stringify(during)}`)
      assert.equal(during.scrollWidth, during.innerWidth, `scrollWidth mismatch while modal open on ${view}: ${JSON.stringify(during)}`)
      assert.ok(Math.abs(during.tabsLeft - before.tabsLeft) <= 0.5, `tabs shifted on modal open (${view}): ${JSON.stringify({ before, during })}`)
      assert.ok(Math.abs(during.toolsRight - before.toolsRight) <= 0.5, `tools shifted on modal open (${view}): ${JSON.stringify({ before, during })}`)
      assert.ok(Math.abs(during.navRight - before.navRight) <= 0.5, `header nav shifted on modal open (${view}): ${JSON.stringify({ before, during })}`)
      await page.press('Escape')
      await page.waitFor('document.querySelector("#shade").hidden')
      const after = await measure()
      assert.ok(Math.abs(after.tabsLeft - before.tabsLeft) <= 0.5, `tabs shifted on modal close (${view}): ${JSON.stringify({ before, after })}`)
      assert.ok(Math.abs(after.toolsRight - before.toolsRight) <= 0.5, `tools shifted on modal close (${view}): ${JSON.stringify({ before, after })}`)
      assert.ok(Math.abs(after.navRight - before.navRight) <= 0.5, `header nav shifted on modal close (${view}): ${JSON.stringify({ before, after })}`)
    }
  })

  await t.test('alignment, vertical rhythm, tap targets, and danger confirmation buttons meet Group B+D1+D2 specs', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const leadToken = randomBytes(32).toString('base64url')
    const peerToken = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', leadToken)
    const peer = await submitJoinRequest(root, code, 'Peer', peerToken)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor(`!document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${peer.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${peer.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')

    const call = (path, body, method = 'POST', headers = {}) => page.eval(`(async () => {
      const r = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)},
        headers: ${JSON.stringify({ 'Content-Type': 'application/json', ...headers })},
        body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!r.ok) throw Error(await r.text())
      return r.json()
    })()`)

    // Seed active card with activity (for Agent status task-link), finished card (for Record), skill, and open decision.
    const workingCard = await call('cards', { title: 'Audit target sizing', assignee: peer.id, status: 'working' })
    const actRes = await fetch(`${root}/api/cards/${workingCard.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + peerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: workingCard.revision, activity: 'Checking layout alignment' }),
    })
    assert.equal(actRes.status, 200)
    await call('cards', { title: 'Finished audit baseline', assignee: lead.id, status: 'done', evidence: 'Verified.' })
    const skillRes = await fetch(`${root}/api/skills`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'check-layout', description: 'Verify alignment and targets', body: 'Run browser checks.' }),
    })
    assert.equal(skillRes.status, 201)
    const decRes = await fetch(`${root}/api/decisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Choose release cadence',
        rationale: 'Pick one option for verification.',
        options: ['Ship now', 'Hold'],
      }),
    })
    assert.equal(decRes.status, 201)

    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".decisions .decision-options .primary") && document.querySelector(".overview .task-link")')

    await page.eval('document.querySelector("#decisions-trigger").click()')
    // B1: Decision primary and secondary buttons are 48px high on both 1440px and 390px.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
      const decHeights = await page.eval(`(() => {
        const btns = [...document.querySelectorAll('.decisions .decision-options :is(.primary,.pill)')]
        return btns.map(b => ({ text: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) }))
      })()`)
      assert.equal(decHeights.length, 3, JSON.stringify(decHeights))
      for (const b of decHeights) {
        assert.equal(b.h, 48, `B1 decision button height at ${width}px: ${JSON.stringify(b)}`)
      }
    }

    // B6: Answer dialog fieldset legend aligns at 0px with radio option labels.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await page.eval('document.querySelector("[data-action=write-decision]").click()')
    await page.waitFor('document.querySelector(".decision-choices legend")')
    const legendOffset = await page.eval(`(() => {
      const leg = document.querySelector('.decision-choices legend').getBoundingClientRect()
      const opt = document.querySelector('.decision-choices label').getBoundingClientRect()
      return Math.round((leg.left - opt.left) * 10) / 10
    })()`)
    assert.ok(Math.abs(legendOffset) <= 0.5, `B6 legend left offset expected 0px, got ${legendOffset}`)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    // B2 & B4: Row lists start at 0px relative to box heading across List, Workshop (Agents), Record, Skills;
    // Record search input has 16px gap to first row (matching Skills).
    await page.waitFor('document.documentElement.dataset.renderer === "noisemaker" || document.documentElement.dataset.renderer === "unavailable"')
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
      const checks = [
        ['list', '.sheet.board .sort', '.sheet.board .row'],
        ['team', '.sheet h2', 'li.person.agent'],
        ['record', '.sheet.record h2', '.sheet.record .row'],
        ['skills', '.sheet.skills h2', '.sheet.skills .row'],
      ]
      for (const [view, headSel, rowSel] of checks) {
        await page.eval(`document.querySelector('[data-action=${view}]').click()`)
        await page.waitFor(`document.querySelector(${JSON.stringify(rowSel)})`)
        if (view === 'team') {
          const measureAgentRow = () => page.eval(`(() => {
            const h = document.querySelector(${JSON.stringify(headSel)}).getBoundingClientRect()
            const row = document.querySelector(${JSON.stringify(rowSel)})
            const avatar = row.querySelector(':scope > .avatar-slot, :scope > canvas.elf')
            const avatarRect = avatar ? avatar.getBoundingClientRect() : null
            const hasAvatar = Boolean(avatarRect && avatarRect.width > 0)
            const textRect = row.querySelector(':scope > div').getBoundingClientRect()
            const firstLeft = hasAvatar ? avatarRect.left : textRect.left
            return {
              renderer: document.documentElement.dataset.renderer,
              hasAvatar,
              inset: Math.round((firstLeft - h.left) * 10) / 10,
              avatarGap: hasAvatar ? Math.round((textRect.left - avatarRect.right) * 10) / 10 : null,
            }
          })()`)
          const initial = await measureAgentRow()
          assert.ok(Math.abs(initial.inset) <= 1, `B2 team row inset expected 0px at ${width}px: ${JSON.stringify(initial)}`)
          if (initial.hasAvatar) {
            assert.ok(Math.abs(initial.avatarGap - 12) <= 1, `B2 team avatar gap expected 12px at ${width}px: ${JSON.stringify(initial)}`)
          }
          const origRenderer = await page.eval('document.documentElement.dataset.renderer')
          for (const renderer of ['noisemaker', 'unavailable']) {
            await page.eval(`document.documentElement.dataset.renderer = ${JSON.stringify(renderer)}`)
            const row = await measureAgentRow()
            assert.equal(row.hasAvatar, renderer === 'noisemaker', `B2 team expected avatar=${renderer === 'noisemaker'} at ${width}px: ${JSON.stringify(row)}`)
            assert.ok(Math.abs(row.inset) <= 1, `B2 team row inset expected 0px at ${width}px (${renderer}): ${JSON.stringify(row)}`)
            if (row.hasAvatar) {
              assert.ok(Math.abs(row.avatarGap - 12) <= 1, `B2 team avatar gap expected 12px at ${width}px (${renderer}): ${JSON.stringify(row)}`)
            }
          }
          await page.eval(`document.documentElement.dataset.renderer = ${JSON.stringify(origRenderer)}`)
        } else {
          const inset = await page.eval(`(() => {
            const h = document.querySelector(${JSON.stringify(headSel)}).getBoundingClientRect()
            const r = document.querySelector(${JSON.stringify(rowSel)}).getBoundingClientRect()
            return Math.round((r.left - h.left) * 10) / 10
          })()`)
          assert.ok(Math.abs(inset) <= 1, `B2 ${view} row inset expected 0px at ${width}px, got ${inset}`)
        }
      }
      await page.eval('document.querySelector("[data-action=record]").click()')
      await page.waitFor('document.querySelector("#record-search") && document.querySelector(".sheet.record ul")')
      const recordGap = await page.eval(`(() => {
        const s = document.querySelector('#record-search').getBoundingClientRect()
        const u = document.querySelector('.sheet.record ul').getBoundingClientRect()
        return Math.round(u.top - s.bottom)
      })()`)
      assert.ok(Math.abs(recordGap - 16) <= 1, `B4 Record search gap expected 16px at ${width}px, got ${recordGap}`)
    }

    // B5: 390px vertical rhythm — 8px below section headers, 24px between boxes across tabs.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await page.eval('document.querySelector("[data-action=board]").click()')
    await page.waitFor('document.querySelector(".decision-tray") && document.querySelector(".overview")')
    const boardRhythm = await page.eval(`(() => {
      const ovSum = document.querySelector('.overview summary').getBoundingClientRect()
      const ovList = document.querySelector('.overview .overview-list').getBoundingClientRect()
      return { ovHeaderGap: Math.round(ovList.top - ovSum.bottom) }
    })()`)
    assert.ok(Math.abs(boardRhythm.ovHeaderGap - 8) <= 1, `B5 Overview header gap at 390px: ${JSON.stringify(boardRhythm)}`)

    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor('document.querySelector("li.person.agent")')
    const teamRhythm = await page.eval(`(() => {
      const agents = [...document.querySelectorAll('#desk > section.sheet')]
      const boxGaps = agents.slice(1).map((el, i) => Math.round(el.getBoundingClientRect().top - agents[i].getBoundingClientRect().bottom))
      return { boxGaps }
    })()`)
    for (const g of teamRhythm.boxGaps) {
      assert.ok(Math.abs(g - 24) <= 1, `B5 Workshop box gap expected 24px at 390px: ${JSON.stringify(teamRhythm)}`)
    }

    // D1: Tap targets >=24px at 1440px and >=44px at 390px (padded, without inflating font size) and no overflow at 390/320px.
    for (const [width, height, minH] of [[1440, 900, 24], [390, 844, 44], [320, 568, 44]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
      for (const view of ['board', 'team', 'record']) {
        if (view === 'record') {
          await page.eval('document.querySelector("#more-views-trigger").click(); document.querySelector("#more-views-menu [data-action=record]").click()')
          await page.waitFor('document.querySelector("#more-views-trigger[data-active=true]")')
        } else {
          await page.eval(`document.querySelector('.tabs [data-action=${view}]').click()`)
          await page.waitFor(`document.querySelector('.tabs [data-action=${view}][aria-pressed="true"]')`)
        }
        const report = await page.eval(`(() => {
          const sels = '.link, .task-link, .under, .plain, .weekly summary'
          const items = [...document.querySelectorAll(sels)]
            .filter(el => el.getClientRects().length > 0 && !el.closest('[hidden]'))
            .map(el => ({
              text: el.textContent.trim().slice(0, 28),
              cls: el.className,
              h: Math.round(el.getBoundingClientRect().height * 10) / 10,
              fontSize: parseFloat(getComputedStyle(el).fontSize),
            }))
          return {
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            items,
          }
        })()`)
        assert.equal(report.overflow, false, `D1 overflow on ${view} at ${width}px`)
        assert.ok(report.items.length > 0, `D1 expected interactive targets on ${view} at ${width}px`)
        for (const item of report.items) {
          assert.ok(item.h >= minH - 0.5, `D1 target too small on ${view} at ${width}px (min ${minH}): ${JSON.stringify(item)}`)
          if (item.cls.includes('link')) {
            assert.ok(item.fontSize <= 16.5, `D1 link font size inflated at ${width}px: ${JSON.stringify(item)}`)
          }
        }
      }
    }

    // D2: Destructive confirmation dialogs use Handfish danger button style; constructive forms keep yellow primary.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await page.eval('document.querySelector("[data-action=board]").click()')
    await page.waitFor('document.querySelector("[data-action=new]")')
    await page.eval('document.querySelector("[data-action=new]").click()')
    await page.waitFor('document.querySelector("#contents form .primary")')
    const constructive = await page.eval(`(() => {
      const b = document.querySelector('#contents form .primary')
      const s = getComputedStyle(b)
      return { danger: b.classList.contains('danger'), bg: s.backgroundColor, color: s.color }
    })()`)
    assert.equal(constructive.danger, false)
    assert.equal(constructive.bg, 'rgb(255, 196, 68)')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor(`document.querySelector('[data-action="remove"][data-id="${peer.id}"]')`)
    await page.eval(`document.querySelector('[data-action="remove"][data-id="${peer.id}"]').click()`)
    await page.waitFor('document.querySelector("#contents form .primary")')
    const removeBtn = await page.eval(`(() => {
      const b = document.querySelector('#contents form .primary')
      const s = getComputedStyle(b)
      return { text: b.textContent.trim(), danger: b.classList.contains('danger'), bg: s.backgroundColor, color: s.color }
    })()`)
    assert.equal(removeBtn.text, 'Remove')
    assert.equal(removeBtn.danger, true)
    assert.equal(removeBtn.bg, 'rgb(163, 41, 37)')
    assert.equal(removeBtn.color, 'rgb(255, 253, 246)')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    await page.eval('document.querySelector("[data-action=settings]").click()')
    await page.waitFor('document.querySelector("[data-action=delete-cohort]")')
    await page.eval('document.querySelector("[data-action=delete-cohort]").click()')
    await page.waitFor('document.querySelector("#contents form .primary.danger")')
    const deleteBtn = await page.eval(`(() => {
      const b = document.querySelector('#contents form .primary')
      const s = getComputedStyle(b)
      return { text: b.textContent.trim(), danger: b.classList.contains('danger'), bg: s.backgroundColor, color: s.color }
    })()`)
    assert.equal(deleteBtn.text, 'Delete workshop')
    assert.equal(deleteBtn.danger, true)
    assert.equal(deleteBtn.bg, 'rgb(163, 41, 37)')
    assert.equal(deleteBtn.color, 'rgb(255, 253, 246)')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
  })

  await t.test('headings, <=6 text sizes, flow colors, round disclosure arrows, token spacing, workshop wording, and drawn avatar layout (Group C)', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const leadToken = randomBytes(32).toString('base64url')
    const peerToken = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', leadToken)
    const peer = await submitJoinRequest(root, code, 'Peer', peerToken)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor(`!document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${peer.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${peer.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')

    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const r = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!r.ok) throw Error(await r.text())
      return r.json()
    })()`)
    const doneCard = await call('cards', { title: 'Baseline done card', assignee: lead.id, status: 'done', evidence: 'Checked.' })
    const activeCard = await call('cards', { title: 'Active work card', assignee: peer.id, status: 'working', dependsOn: [doneCard.id] })
    await fetch(`${root}/api/cards/${activeCard.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + peerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: activeCard.revision, activity: 'Verifying Group C styling' }),
    })
    await fetch(`${root}/api/decisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Confirm heading scale', options: ['Approve', 'Revise'] }),
    })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".decisions .decision-options .primary") && document.querySelector(".card")')

    // Drawn avatar geometry check on Workshop (data-renderer=noisemaker): 54px avatar sits beside name/text with 12px gap.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await page.eval('document.querySelector("[data-action=team]").click()')
    await page.waitFor('document.querySelector("li.person.agent")')
    const avatarRow = await page.eval(`(() => {
      const prev = document.documentElement.dataset.renderer
      document.documentElement.dataset.renderer = 'noisemaker'
      const row = document.querySelector('li.person.agent')
      const elf = row.querySelector('.elf').getBoundingClientRect()
      const text = row.querySelector(':scope > div').getBoundingClientRect()
      const h2 = document.querySelector('.sheet h2').getBoundingClientRect()
      document.documentElement.dataset.renderer = prev || ''
      return {
        elfW: Math.round(elf.width),
        elfH: Math.round(elf.height),
        elfInset: Math.round((elf.left - h2.left) * 10) / 10,
        gap: Math.round((text.left - elf.right) * 10) / 10,
        sameRow: text.top < elf.bottom && text.bottom > elf.top,
      }
    })()`)
    assert.equal(avatarRow.elfW, 54, JSON.stringify(avatarRow))
    assert.equal(avatarRow.elfH, 54, JSON.stringify(avatarRow))
    assert.ok(Math.abs(avatarRow.elfInset) <= 1, `drawn avatar inset expected 0px: ${JSON.stringify(avatarRow)}`)
    assert.ok(Math.abs(avatarRow.gap - 12) <= 1, `drawn avatar to text gap expected 12px: ${JSON.stringify(avatarRow)}`)
    assert.equal(avatarRow.sameRow, true, JSON.stringify(avatarRow))

    // C1: Unified section heading size & weight across fixed boxes and collapsible headers (18px desktop, 16px phone).
    for (const [width, height, expectedSize] of [[1440, 900, 18], [390, 844, 16]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
      const checks = [
        ['board', '#decisions-title'],
        ['board', '.overview summary h2'],
        ['list', '.sheet.board .sort'],
        ['team', '.sheet > h2'],
        ['record', '.sheet.weekly > h2'],
        ['record', '.sheet.record > h2'],
        ['skills', '.sheet.skills > h2'],
      ]
      for (const [view, sel] of checks) {
        if (view === 'record' || view === 'skills') {
          await page.eval(`document.querySelector('#more-views-trigger').click(); document.querySelector('#more-views-menu [data-action=${view}]').click()`)
        } else {
          await page.eval(`document.querySelector('.tabs [data-action=${view}]').click()`)
        }
        await page.waitFor(`document.querySelector(${JSON.stringify(sel)})`)
        if (sel === '#decisions-title') await page.eval('document.querySelector("#decisions-trigger").click()')
        const h = await page.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)})
          const s = getComputedStyle(el)
          const next = el.nextElementSibling
          const gap = next ? Math.round(next.getBoundingClientRect().top - el.getBoundingClientRect().bottom) : null
          return { size: Math.round(parseFloat(s.fontSize)), weight: Number(s.fontWeight), gap }
        })()`)
        assert.equal(h.size, expectedSize, `C1 ${view} ${sel} size at ${width}px: ${JSON.stringify(h)}`)
        assert.equal(h.weight, 930, `C1 ${view} ${sel} weight at ${width}px: ${JSON.stringify(h)}`)
        if (sel.includes('.sheet') && sel.endsWith('> h2') && h.gap !== null) {
          assert.ok(Math.abs(h.gap - 12) <= 1, `C1 ${view} ${sel} space below expected 12px at ${width}px: ${JSON.stringify(h)}`)
        }
        if (width === 390) {
          const subheadings = await page.eval(`(() => {
            return [...document.querySelectorAll('#desk h3')].filter(el => el.getClientRects().length && !el.closest('[hidden]')).map(el => {
              const section = el.closest('.decisions, .overview, .recent') || el.closest('.sheet')
              const h2 = section?.querySelector('h2')
              return {
                text: el.textContent.trim(),
                h3: Math.round(parseFloat(getComputedStyle(el).fontSize)),
                h2: h2 ? Math.round(parseFloat(getComputedStyle(h2).fontSize)) : null,
              }
            })
          })()`)
          if (['board', 'team'].includes(view)) {
            assert.ok(subheadings.length > 0, `C1 expected visible #desk h3 on ${view} at 390px`)
          }
          for (const sub of subheadings) {
            assert.ok(sub.h2 !== null && sub.h3 <= sub.h2, `C1 h3 larger than section h2 on ${view} at 390px: ${JSON.stringify(sub)}`)
          }
        }
      }
    }

    // C2: At most 6 distinct text sizes across Board and open dialogs at 1440px (no 30, 17, 15, 13, 26).
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await page.eval('document.querySelector("[data-action=board]").click()')
    await page.waitFor('document.querySelector(".card")')
    const collectSizes = selector => page.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(selector)})
      const sizes = new Set()
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walk.nextNode())) {
        if (!node.nodeValue.trim()) continue
        const el = node.parentElement
        if (!el || !el.getClientRects().length || el.closest('[hidden]') || getComputedStyle(el).clipPath === 'inset(50%)') continue
        sizes.add(Math.round(parseFloat(getComputedStyle(el).fontSize)))
      }
      return [...sizes].sort((a, b) => b - a)
    })()`)
    const boardSizes = await collectSizes('#desk')
    await page.eval('document.querySelector(".card").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#dialog h2")')
    const dialogSizes = await collectSizes('#dialog')
    const combinedSizes = [...new Set([...boardSizes, ...dialogSizes])].sort((a, b) => b - a)
    assert.ok(combinedSizes.length <= 6, `C2 expected <=6 text sizes across Board+dialog, got ${JSON.stringify({ boardSizes, dialogSizes, combinedSizes })}`)
    for (const bad of [30, 26, 17, 15, 13]) {
      assert.equal(combinedSizes.includes(bad), false, `C2 stray text size ${bad}px in ${JSON.stringify(combinedSizes)}`)
    }

    // C4: Card dialog <details> use .disclosure + .section-arrow with native marker removed.
    const dialogDisclosures = await page.eval(`(() => {
      return [...document.querySelectorAll('#dialog details')].map(d => {
        const s = d.querySelector(':scope > summary')
        return {
          hasClass: d.classList.contains('disclosure'),
          hasArrow: Boolean(s?.querySelector('.section-arrow')),
          listStyle: s ? getComputedStyle(s).listStyleType : '',
          h: s ? Math.round(s.getBoundingClientRect().height) : 0,
        }
      })
    })()`)
    assert.ok(dialogDisclosures.length >= 3, JSON.stringify(dialogDisclosures))
    for (const d of dialogDisclosures) {
      assert.equal(d.hasClass, true, JSON.stringify(d))
      assert.equal(d.hasArrow, true, JSON.stringify(d))
      assert.equal(d.listStyle, 'none', JSON.stringify(d))
      assert.ok(d.h >= 24, JSON.stringify(d))
    }
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    // C3 & C4 on Record: Weekly flow colors match lane hues, and "Show the numbers" uses .section-arrow.
    await page.eval('document.querySelector("#more-views-trigger").click(); document.querySelector("#more-views-menu [data-action=record]").click()')
    await page.waitFor('document.querySelector(".weekly details summary")')
    const recordChecks = await page.eval(`(() => {
      const rgb = cls => {
        const probe = document.createElement('span')
        probe.className = cls
        document.body.append(probe)
        const c = getComputedStyle(probe).backgroundColor
        probe.remove()
        return c.match(/\\d+/g).map(Number)
      }
      const d = document.querySelector('.weekly details')
      const s = d.querySelector('summary')
      return {
        ready: rgb('flow-ready'),
        working: rgb('flow-working'),
        review: rgb('flow-review'),
        blocked: rgb('flow-blocked'),
        done: rgb('flow-done'),
        disclosure: d.classList.contains('disclosure'),
        hasArrow: Boolean(s.querySelector('.section-arrow')),
        listStyle: getComputedStyle(s).listStyleType,
      }
    })()`)
    assert.ok(Math.abs(recordChecks.ready[0] - recordChecks.ready[1]) <= 20 && Math.abs(recordChecks.ready[1] - recordChecks.ready[2]) <= 20, `C3 ready flow must be neutral grey: ${JSON.stringify(recordChecks)}`)
    assert.ok(recordChecks.working[2] > recordChecks.working[0] && recordChecks.working[2] > recordChecks.working[1], `C3 working flow must be blue: ${JSON.stringify(recordChecks)}`)
    assert.ok(recordChecks.review[0] > recordChecks.review[2] && recordChecks.review[1] > recordChecks.review[2], `C3 review flow must be yellow/amber: ${JSON.stringify(recordChecks)}`)
    assert.ok(recordChecks.blocked[0] > recordChecks.blocked[1] && recordChecks.blocked[0] > recordChecks.blocked[2], `C3 blocked flow must be red: ${JSON.stringify(recordChecks)}`)
    assert.ok(recordChecks.done[1] > recordChecks.done[0], `C3 done flow must be green: ${JSON.stringify(recordChecks)}`)
    assert.equal(recordChecks.disclosure, true)
    assert.equal(recordChecks.hasArrow, true)
    assert.equal(recordChecks.listStyle, 'none')

    // C5: Static check on style.css — no raw px values left from audit list.
    const cssText = await (await fetch(root + '/style.css')).text()
    for (const forbidden of ['bottom:18px', 'top:12px', 'right:13px', 'min-height:44px', 'padding:2px', 'padding-block:6px']) {
      assert.equal(cssText.includes(forbidden), false, `C5 raw px token leak: ${forbidden}`)
    }
    assert.doesNotMatch(cssText, /\.x\{[^}]*\b(?:12px|13px|38px)\b/, 'C5 .x must use --hf-space-* tokens')

    // C6: 6 short visible UI strings use "workshop" (not "workspace").
    assert.equal(await page.eval('document.querySelector(".tabs").getAttribute("aria-label")'), 'Workshop view')
    await page.eval('document.querySelector("[data-action=settings]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden')
    assert.equal(await page.eval('document.querySelector("#dialog-title").textContent'), 'Workshop settings')
    await page.eval('document.querySelector("[data-action=transfer]").click()')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Move dashboard access"')
    assert.match(await page.eval('document.querySelector("#contents").textContent'), /take over your workshop/)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.eval('document.querySelector(".mast .explain").click()')
    await page.waitFor('!document.querySelector("#shade").hidden')
    assert.match(await page.eval('document.querySelector("#contents").textContent'), /Manage your workshop from this browser/)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.eval('document.querySelector(".heading .switch").click()')
    await page.waitFor('document.querySelector("[data-action=recover]")')
    await page.eval('document.querySelector("[data-action=recover]").click()')
    await page.waitFor('document.querySelector("#dialog-title").textContent === "Transfer your workshop"')
    assert.equal(await page.eval('document.querySelector("#dialog-title").textContent'), 'Transfer your workshop')
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
  })

  await t.test('sticky dialog footer, non-duplicate In progress line, and single-line scrolling phone tabs (Group D3-D5)', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const code = await createLiveWorkspace(page, root)
    const token = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', token)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')

    const call = (path, body, method = 'POST') => page.eval(`(async () => {
      const r = await fetch(${JSON.stringify(root + '/api/' + path)}, {
        method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))}
      })
      if (!r.ok) throw Error(await r.text())
      return r.json()
    })()`)
    // Create two stages under working: one matching state name ("In progress") and one distinct ("Coding").
    const sameStage = await call('stages', { status: 'working', name: 'In progress' })
    const diffStage = await call('stages', { status: 'working', name: 'Coding' })
    const plainCard = await call('cards', { title: 'Plain working card', assignee: lead.id, status: 'working', description: 'Line '.repeat(180) })
    const sameStageCard = await call('cards', { title: 'Same-name stage card', assignee: lead.id, status: 'working', stage: sameStage.id })
    const diffStageCard = await call('cards', { title: 'Distinct stage card', assignee: lead.id, status: 'working', stage: diffStage.id })
    const notedCard = await call('cards', { title: 'Noted working card', assignee: lead.id, status: 'working' })
    await fetch(`${root}/api/cards/${notedCard.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: notedCard.revision, activity: 'Checking layout' }),
    })
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.card[data-id="${notedCard.id}"] .live-line')`)

    // D4: omit duplicate "In progress" activity line on Board and List when no note & stage matches state (or unstaged),
    // keep it when stage has a distinct name or when a real activity note is set.
    for (const view of ['board', 'list']) {
      await page.eval(`document.querySelector('.tabs [data-action=${view}]').click()`)
      await page.waitFor(`document.querySelector('[data-action=edit][data-id="${notedCard.id}"] .live-line')`)
      const d4 = await page.eval(`(() => {
        const line = id => document.querySelector('[data-action=edit][data-id="' + id + '"] .live-line')?.textContent?.trim() || null
        return {
          plain: line(${JSON.stringify(plainCard.id)}),
          sameStage: line(${JSON.stringify(sameStageCard.id)}),
          diffStage: line(${JSON.stringify(diffStageCard.id)}),
          noted: line(${JSON.stringify(notedCard.id)}),
        }
      })()`)
      assert.equal(d4.plain, null, `D4 unstaged card without note must omit .live-line on ${view}: ${JSON.stringify(d4)}`)
      assert.equal(d4.sameStage, null, `D4 same-name stage card without note must omit .live-line on ${view}: ${JSON.stringify(d4)}`)
      assert.equal(d4.diffStage, 'In progress', `D4 distinct stage card without note keeps .live-line on ${view}: ${JSON.stringify(d4)}`)
      assert.match(d4.noted || '', /^Checking layout · /, `D4 noted card keeps activity on ${view}: ${JSON.stringify(d4)}`)
    }

    // D3: Sticky .form-end keeps primary button visible in long Settings dialog (1440x900) and Edit card dialog (390x844),
    // and #notice never overlaps any button of #dialog .form-end at 1440x900 or 390x844.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
      await page.eval('document.querySelector("[data-action=settings]").click()')
      await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#dialog .form-end .primary")')
      const settingsSticky = await page.eval(`(async () => {
        const d = document.querySelector('#dialog')
        const dr = d.getBoundingClientRect()
        const fe = d.querySelector('.form-end')
        const fr = fe.getBoundingClientRect()
        const br = fe.querySelector('.primary').getBoundingClientRect()
        const noticeEl = document.querySelector('#notice')
        noticeEl.textContent = 'Workshop settings notice check.'
        noticeEl.hidden = false
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const nr = noticeEl.getBoundingClientRect()
        const btns = [...fe.querySelectorAll('button,a')].map(b => b.getBoundingClientRect())
        const overlapsAnyButton = btns.some(r => !(nr.bottom <= r.top || nr.top >= r.bottom || nr.right <= r.left || nr.left >= r.right))
        const overlapsFooter = !(nr.bottom <= fr.top || nr.top >= fr.bottom || nr.right <= fr.left || nr.left >= fr.right)
        noticeEl.hidden = true
        return {
          position: getComputedStyle(fe).position,
          overflows: d.scrollHeight > d.clientHeight,
          inDialog: br.top >= dr.top && br.bottom <= dr.bottom + 1,
          inViewport: br.bottom <= window.innerHeight + 1,
          noticeVisible: nr.height > 0 && nr.top >= 0 && nr.bottom <= window.innerHeight + 1,
          overlapsAnyButton,
          overlapsFooter,
          noticeBottom: Math.round(nr.bottom),
          footerTop: Math.round(fr.top),
        }
      })()`)
      assert.equal(settingsSticky.position, 'sticky', JSON.stringify(settingsSticky))
      assert.equal(settingsSticky.inDialog, true, `D3 Settings primary hidden below dialog at ${width}x${height}: ${JSON.stringify(settingsSticky)}`)
      assert.equal(settingsSticky.inViewport, true, `D3 Settings primary hidden below viewport at ${width}x${height}: ${JSON.stringify(settingsSticky)}`)
      assert.equal(settingsSticky.noticeVisible, true, `D3 #notice must remain visible in viewport at ${width}x${height}: ${JSON.stringify(settingsSticky)}`)
      assert.equal(settingsSticky.overlapsAnyButton, false, `D3 #notice overlapped dialog footer button at ${width}x${height}: ${JSON.stringify(settingsSticky)}`)
      assert.equal(settingsSticky.overlapsFooter, false, `D3 #notice overlapped dialog footer at ${width}x${height}: ${JSON.stringify(settingsSticky)}`)
      await page.press('Escape')
      await page.waitFor('document.querySelector("#shade").hidden')
    }

    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.waitFor(`document.querySelector('.card[data-id="${plainCard.id}"]')`)
    await page.eval(`document.querySelector('.card[data-id="${plainCard.id}"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#dialog .form-end .primary")')
    const cardSticky = await page.eval(`(() => {
      const d = document.querySelector('#dialog')
      const dr = d.getBoundingClientRect()
      const br = d.querySelector('.form-end .primary').getBoundingClientRect()
      const overflows = d.scrollHeight > d.clientHeight
      d.scrollTop = 120
      const brScrolled = d.querySelector('.form-end .primary').getBoundingClientRect()
      return {
        overflows,
        inDialogAtTop: br.top >= dr.top && br.bottom <= dr.bottom + 1 && br.bottom <= window.innerHeight + 1,
        inDialogScrolled: brScrolled.top >= dr.top && brScrolled.bottom <= dr.bottom + 1 && brScrolled.bottom <= window.innerHeight + 1,
      }
    })()`)
    assert.equal(cardSticky.overflows, true, JSON.stringify(cardSticky))
    assert.equal(cardSticky.inDialogAtTop, true, `D3 Card editor primary hidden at top on 390px: ${JSON.stringify(cardSticky)}`)
    assert.equal(cardSticky.inDialogScrolled, true, `D3 Card editor primary hidden while scrolled on 390px: ${JSON.stringify(cardSticky)}`)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')

    // D5: Single-line mobile tabs + hamburger trigger at 390px and 320px with edge-aware popover and unclipped focus rings.
    for (const [width, height] of [[390, 844], [320, 568]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
      await page.eval('document.querySelector(".tabs [data-action=board]").click()')
      await page.waitFor('document.querySelector(".tabs [data-action=board][aria-pressed=true]")')
      const boardState = await page.eval(`(() => {
        const tabsEl = document.querySelector('.tabs')
        const tr = tabsEl.getBoundingClientRect()
        const trig = document.querySelector('#more-views-trigger').getBoundingClientRect()
        const btns = [...tabsEl.querySelectorAll('button')]
        const tops = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top)))
        const active = tabsEl.querySelector('[aria-pressed="true"]').getBoundingClientRect()
        const firstCard = document.querySelector('.card')?.getBoundingClientRect()
        const overflows = tabsEl.scrollWidth > tabsEl.clientWidth + 1
        return {
          singleRow: tops.size === 1 && Math.abs((trig.top + trig.height / 2) - (tr.top + tr.height / 2)) <= 4,
          tabsHeight: Math.round(tr.height),
          triggerInViewport: trig.width >= 44 && trig.height >= 44 && trig.right <= window.innerWidth + 1,
          overflowCueOk: !overflows || tabsEl.hasAttribute('data-more-start') || tabsEl.hasAttribute('data-more-end'),
          activeVisible: active.left >= tr.left - 1 && active.right <= tr.right + 1,
          cardTop: firstCard ? Math.round(firstCard.top) : null,
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        }
      })()`)
      assert.equal(boardState.singleRow, true, `D5 tabs wrapped at ${width}px: ${JSON.stringify(boardState)}`)
      assert.ok(boardState.tabsHeight <= 60, `D5 tabs height expected single row <=60px at ${width}px: ${JSON.stringify(boardState)}`)
      assert.equal(boardState.triggerInViewport, true, `D5 hamburger trigger clipped at ${width}px: ${JSON.stringify(boardState)}`)
      assert.equal(boardState.overflowCueOk, true, JSON.stringify(boardState))
      assert.equal(boardState.activeVisible, true, JSON.stringify(boardState))
      assert.equal(boardState.docOverflow, false, JSON.stringify(boardState))
      if (width === 390) {
        assert.ok(boardState.cardTop !== null && boardState.cardTop < 760, `D5 first card should appear well above fold at 390px: ${JSON.stringify(boardState)}`)
      }

      // Open hamburger menu and choose Skills -> menu stays inside viewport and Skills activates cleanly.
      await page.eval('document.querySelector("#more-views-trigger").click()')
      await page.waitFor('document.querySelector("#more-views-menu:popover-open")')
      const menuRect = await page.eval(`(() => {
        const mr = document.querySelector('#more-views-menu').getBoundingClientRect()
        return { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom, vw: window.innerWidth, vh: window.innerHeight }
      })()`)
      assert.ok(menuRect.left >= 0 && menuRect.right <= menuRect.vw + 1 && menuRect.top >= 0 && menuRect.bottom <= menuRect.vh + 1,
        `D5 hamburger menu overflowed viewport at ${width}px: ${JSON.stringify(menuRect)}`)
      await page.eval('document.querySelector("#more-views-menu [data-action=skills]").click()')
      await page.waitFor('document.querySelector("#more-views-trigger[data-active=true]") && document.querySelector(".sheet.skills")')

      // Focus ring on first tab, last tab, and hamburger trigger lies fully unclipped.
      if (width === 390) {
        const tabTo = async selector => {
          await page.focus('.heading .switch')
          for (let i = 0; i < 16; i++) {
            await page.press('Tab')
            const hit = await page.eval(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)
            if (hit) break
          }
          await page.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
          return page.eval(`(() => {
            const tabsEl = document.querySelector('.tabs')
            const tr = tabsEl.getBoundingClientRect()
            const btn = document.querySelector(${JSON.stringify(selector)})
            const br = btn.getBoundingClientRect()
            const s = getComputedStyle(btn)
            const ow = parseFloat(s.outlineWidth) || 0
            const oo = parseFloat(s.outlineOffset) || 0
            const reach = ow + oo
            return {
              focused: document.activeElement === btn,
              focusVisible: btn.matches(':focus-visible'),
              outlineStyle: s.outlineStyle,
              ow,
              oo,
              ringLeft: br.left - reach,
              ringRight: br.right + reach,
              ringTop: br.top - reach,
              ringBottom: br.bottom + reach,
              barLeft: tr.left,
              barRight: tr.right,
              barTop: tr.top,
              barBottom: tr.bottom,
              vw: window.innerWidth,
            }
          })()`)
        }
        for (const [label, sel] of [['first', '.tabs button:first-child'], ['last', '.tabs button:last-child']]) {
          const r = await tabTo(sel)
          assert.equal(r.focused, true, `D5 ${label} tab did not focus: ${JSON.stringify(r)}`)
          assert.equal(r.focusVisible, true, `D5 ${label} tab did not match :focus-visible: ${JSON.stringify(r)}`)
          assert.equal(r.outlineStyle, 'solid', `D5 ${label} tab missing solid focus ring: ${JSON.stringify(r)}`)
          assert.ok(r.ow >= 2, `D5 ${label} tab outline width too small: ${JSON.stringify(r)}`)
          assert.ok(r.ringLeft >= r.barLeft - 0.5, `D5 ${label} tab focus ring clipped on left: ${JSON.stringify(r)}`)
          assert.ok(r.ringRight <= r.barRight + 0.5, `D5 ${label} tab focus ring clipped on right: ${JSON.stringify(r)}`)
          assert.ok(r.ringTop >= r.barTop - 0.5, `D5 ${label} tab focus ring clipped on top: ${JSON.stringify(r)}`)
          assert.ok(r.ringBottom <= r.barBottom + 0.5, `D5 ${label} tab focus ring clipped on bottom: ${JSON.stringify(r)}`)
        }
        const trigRing = await tabTo('#more-views-trigger')
        assert.equal(trigRing.focused, true, `D5 trigger did not focus: ${JSON.stringify(trigRing)}`)
        assert.equal(trigRing.focusVisible, true, `D5 trigger did not match :focus-visible: ${JSON.stringify(trigRing)}`)
        assert.equal(trigRing.outlineStyle, 'solid', `D5 trigger missing solid focus ring: ${JSON.stringify(trigRing)}`)
        assert.ok(trigRing.ringLeft >= 0 && trigRing.ringRight <= trigRing.vw + 0.5, `D5 trigger ring clipped horizontally: ${JSON.stringify(trigRing)}`)
      }
    }
  })
})

test('red notification dot appears across decisions, join requests, other workshops, collapsed agent status, and tabs with zero layout shift', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'worker-elves-dot-'))
  const dbPath = join(dir, 'board.sqlite')

  // Minimal extension tab exposing a badge toggle on window.__tabBadge so we can verify both normal & selected tab states at 1440px and 390px.
  const extScript = `export default function(ctx) {
    return {
      panel: () => '',
      action: () => {},
      tabs: () => [{
        id: 'alerts',
        label: 'Alerts',
        after: 'list',
        ...(window.__tabBadge ? { badge: true, badgeLabel: window.__tabBadgeLabel || 'New messages' } : {}),
      }],
      renderTab: (id, host) => {
        if (!host.querySelector('#alerts-body')) {
          const s = document.createElement('section')
          s.className = 'sheet'
          s.id = 'alerts-body'
          s.textContent = 'Alerts view'
          host.append(s)
        }
      },
    }
  }`
  const extCloudFactory = () => ({ state: () => ({}), close: () => {} })
  extCloudFactory.enabled = true
  extCloudFactory.presentation = ({ add }) => {
    add('/extension.js', 'text/javascript; charset=utf-8', extScript)
    return { link: '<a class="link" data-extension href="#dashboard">Ext</a>' }
  }

  // Register t.after in FIFO teardown order: close browser -> close server -> remove temp DB dir.
  const browser = await launchBrowser(t)
  const { root } = await startApp(t, '/elves', extCloudFactory, dbPath)
  t.after(() => rm(dir, { recursive: true, force: true }))
  await t.test('all notification dot locations, clearance, and zero layout shift', async st => {
  const pageA = await browser.newPage(st)
  const pageB = await browser.newPage(st)
  const otherOwnerPage = await browser.newPage(st)

  const code1 = await createLiveWorkspace(pageA, root)
  const ws1 = await pageA.eval(`fetch('${root}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
  const lead1Token = randomBytes(32).toString('base64url')
  const lead1Req = await submitJoinRequest(root, code1, 'LeadOne', lead1Token)
  assert.equal(await pageA.eval(`fetch('${root}/api/requests/${lead1Req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws1}' }, body: JSON.stringify({ role: 'coordinator', verification: '${lead1Req.verification}' }) }).then(r => r.status)`), 200)
  const worker1Token = randomBytes(32).toString('base64url')
  const worker1Req = await submitJoinRequest(root, code1, 'WorkerOne', worker1Token)
  assert.equal(await pageA.eval(`fetch('${root}/api/requests/${worker1Req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws1}' }, body: JSON.stringify({ role: 'member', verification: '${worker1Req.verification}' }) }).then(r => r.status)`), 200)

  // Pair pageB as a second browser of the same owner for ws1.
  const bCodeRes = await pageA.eval(`fetch('${root}/api/browsers/code', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws1}' }, body: '{}' }).then(r => r.json())`)
  await pageB.goto(root + '#dashboard')
  const bReq = await pageB.eval(`fetch('${root}/api/browsers/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '${bCodeRes.code}', name: 'Second Browser' }) }).then(r => r.json())`)
  assert.equal(await pageA.eval(`fetch('${root}/api/browsers/requests/${bReq.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws1}' }, body: JSON.stringify({ verification: '${bReq.verification}' }) }).then(r => r.status)`), 200)
  const bClaim = await pageB.eval(`fetch('${root}/api/browsers/requests/${bReq.id}').then(r => r.json())`)
  assert.equal(bClaim.workspaceId, ws1)
  await pageB.goto(root + '#home')
  await pageB.goto(root + '#dashboard')
  await pageB.waitFor('document.querySelector(".heading .switch")')

  // Create a second workshop (ws2) for the SAME owner in pageA, then return to ws1.
  const ws2Create = await pageA.eval(`fetch('${root}/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Second Workshop' }) }).then(r => r.json())`)
  const ws2 = ws2Create.workspaceId
  const code2 = (await pageA.eval(`fetch('${root}/api/pairing', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws2}' }, body: '{}' }).then(r => r.json())`)).code
  const lead2Token = randomBytes(32).toString('base64url')
  const lead2Req = await submitJoinRequest(root, code2, 'LeadTwo', lead2Token)
  assert.equal(await pageA.eval(`fetch('${root}/api/requests/${lead2Req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws2}' }, body: JSON.stringify({ role: 'coordinator', verification: '${lead2Req.verification}' }) }).then(r => r.status)`), 200)

  // Separate owner creates a third workshop with an open decision + join request (must NEVER trigger a dot for Owner 1).
  const otherCode = await createLiveWorkspace(otherOwnerPage, root)
  const otherWs = await otherOwnerPage.eval(`fetch('${root}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
  const otherLeadToken = randomBytes(32).toString('base64url')
  const otherLeadReq = await submitJoinRequest(root, otherCode, 'OtherLead', otherLeadToken)
  assert.equal(await otherOwnerPage.eval(`fetch('${root}/api/requests/${otherLeadReq.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${otherWs}' }, body: JSON.stringify({ role: 'coordinator', verification: '${otherLeadReq.verification}' }) }).then(r => r.status)`), 200)
  assert.equal((await fetch(root + '/api/decisions', { method: 'POST', headers: { Authorization: 'Bearer ' + otherLeadToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Other owner decision', options: ['A', 'B'] }) })).status, 201)
  await submitJoinRequest(root, otherCode, 'OtherWaiting', randomBytes(32).toString('base64url'))

  // Ensure pageA is on ws1.
  await pageA.eval(`sessionStorage.setItem('elves.cohort./elves', '${ws1}')`)
  await pageA.goto(root + '#dashboard')
  await pageA.waitFor('document.querySelector(".tabs [data-id=alerts]")')

  const refreshPage = async p => {
    await p.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await new Promise(r => setTimeout(r, 80))
  }
  const measureDot = (p, sel) => p.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)})
    if (!el) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      text: el.textContent,
      role: el.getAttribute('role'),
      label: el.getAttribute('aria-label'),
      display: cs.display,
      bg: cs.backgroundColor,
      boxShadow: cs.boxShadow,
      radius: cs.borderRadius,
      animation: cs.animationName,
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
    }
  })()`)
  const isRedRgb = bg => {
    const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(bg || '')
    return Boolean(m && Number(m[1]) >= 140 && Number(m[2]) <= 65 && Number(m[3]) <= 65)
  }

  // 1. Tab dot color (red on both normal & selected dark tab), ring contrast on selected tab, and 0px tab movement at 1440px and 390px.
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await pageA.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 })
    for (const selected of [false, true]) {
      await pageA.eval(`window.__tabBadge = false; document.querySelector(${JSON.stringify(selected ? '.tabs [data-id=alerts]' : '.tabs [data-action=board]')}).click()`)
      await pageA.waitFor(`document.querySelector('.tabs [data-id=alerts]').getAttribute('aria-pressed') === '${selected}'`)
      const before = await pageA.eval(`(() => { const r = document.querySelector('.tabs [data-id=alerts]').getBoundingClientRect(); return { w: r.width, h: r.height } })()`)
      await pageA.eval(`window.__tabBadge = true; window.__tabBadgeLabel = 'New messages'; document.querySelector(${JSON.stringify(selected ? '.tabs [data-id=alerts]' : '.tabs [data-action=board]')}).click()`)
      await pageA.waitFor('document.querySelector(".tabs [data-id=alerts] .tab-badge.notify-dot")')
      const after = await pageA.eval(`(() => { const r = document.querySelector('.tabs [data-id=alerts]').getBoundingClientRect(); return { w: r.width, h: r.height } })()`)
      assert.ok(Math.abs(after.w - before.w) <= 0.1, `Tab width shifted at ${width}px selected=${selected}: ${before.w} -> ${after.w}`)
      assert.ok(Math.abs(after.h - before.h) <= 0.1, `Tab height shifted at ${width}px selected=${selected}: ${before.h} -> ${after.h}`)
      const dot = await measureDot(pageA, '.tabs [data-id=alerts] .tab-badge.notify-dot')
      assert.equal(dot.text, '')
      assert.equal(dot.role, 'img')
      assert.equal(dot.label, 'New messages')
      assert.equal(dot.w, 8)
      assert.equal(dot.h, 8)
      assert.equal(dot.animation, 'none')
      assert.equal(isRedRgb(dot.bg), true, `Expected red dot at ${width}px selected=${selected}, got ${dot.bg}`)
      if (selected) assert.match(dot.boxShadow, /rgb\(255,\s*253,\s*246\)/, `Selected dark tab dot needs surface ring: ${dot.boxShadow}`)
    }
    await pageA.eval('window.__tabBadge = false; document.querySelector(".tabs [data-action=board]").click()')
  }
  await pageA.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

  // 2c. Another owner's workshop never triggers a dot on .switch; same owner's ws2 decision/request DOES with 0px movement.
  await refreshPage(pageA)
  assert.equal(await measureDot(pageA, '.heading .switch .notify-dot'), null)
  const switchBefore = await pageA.eval(`(() => { const r = document.querySelector('.heading .switch').getBoundingClientRect(); return { w: r.width, h: r.height } })()`)
  const decWs2 = await fetch(root + '/api/decisions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + lead2Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Release ws2?', options: ['Go', 'Wait'] }),
  }).then(r => r.json())
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".heading .switch .notify-dot")')
  const switchAfter = await pageA.eval(`(() => { const r = document.querySelector('.heading .switch').getBoundingClientRect(); return { w: r.width, h: r.height } })()`)
  assert.ok(Math.abs(switchAfter.w - switchBefore.w) <= 0.1, `Switch width shifted: ${switchBefore.w} -> ${switchAfter.w}`)
  assert.ok(Math.abs(switchAfter.h - switchBefore.h) <= 0.1, `Switch height shifted: ${switchBefore.h} -> ${switchAfter.h}`)
  const swDot = await measureDot(pageA, '.heading .switch .notify-dot')
  assert.equal(swDot.label, 'Decision needed')
  assert.equal(isRedRgb(swDot.bg), true)
  // Open Switch workshop dialog -> ws2 line has dot, ws1 line does not.
  await pageA.eval('document.querySelector(".heading .switch").click()')
  await pageA.waitFor('document.querySelector(".cohorts")')
  assert.equal(Boolean(await measureDot(pageA, `.cohorts [data-id="${ws2}"] .notify-dot`)), true)
  assert.equal(await measureDot(pageA, `.cohorts [data-id="${ws1}"] .notify-dot`), null)
  await pageA.press('Escape')
  await pageA.waitFor('document.querySelector("#shade").hidden')
  // Answer ws2 decision -> .switch dot clears immediately.
  assert.equal(await pageA.eval(`fetch('${root}/api/decisions/${decWs2.id}/answer', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${ws2}' }, body: JSON.stringify({ revision: ${decWs2.revision}, choice: 0, requestId: '${randomUUID()}' }) }).then(r => r.status)`), 200)
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".heading .switch .notify-dot")')
  // Pending join request in ws2 -> .switch dot appears; deny clears it.
  const reqWs2 = await submitJoinRequest(root, code2, 'NewElf2', randomBytes(32).toString('base64url'))
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".heading .switch .notify-dot")')
  assert.equal(await pageA.eval(`fetch('${root}/api/requests/${reqWs2.id}', { method: 'DELETE', headers: { 'X-Cohort-Id': '${ws2}' } }).then(r => r.status)`), 200)
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".heading .switch .notify-dot")')

  // 2a. Decisions heading shows red dot both open and closed (0px heading shift), clears on second-browser answer and on expiry.
  const decWs1 = await fetch(root + '/api/decisions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + lead1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Pick color?', options: ['Red', 'Blue'] }),
  }).then(r => r.json())
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".decisions summary .notify-dot")')
  await pageA.eval('document.querySelector("#decisions-trigger").click()')
  const decOpenRect = await pageA.eval(`(() => { const h = document.querySelector('#decisions-title').getBoundingClientRect(); const s = document.querySelector('.decisions summary').getBoundingClientRect(); return { hw: h.width, hh: h.height, sw: s.width, sh: s.height } })()`)
  const decDotOpen = await measureDot(pageA, '.decisions summary .notify-dot')
  assert.equal(decDotOpen.label, 'Decision needed')
  assert.notEqual(decDotOpen.display, 'none')
  assert.equal(isRedRgb(decDotOpen.bg), true)
  // Close Decisions section -> dot stays visible!
  await pageA.eval('document.querySelector(".decisions summary").click()')
  const decDotClosed = await measureDot(pageA, '.decisions summary .notify-dot')
  assert.notEqual(decDotClosed.display, 'none')
  // Re-open Decisions and answer in SECOND browser (pageB) -> dot disappears at once in pageA with 0px heading shift!
  await pageA.eval('document.querySelector(".decisions summary").click()')
  await refreshPage(pageB)
  await pageB.waitFor(`document.querySelector('[data-decision-id="${decWs1.id}"] [data-action="answer-decision"][data-choice="0"]')`)
  await pageB.eval('document.querySelector("#decisions-trigger").click()')
  await pageB.eval(`document.querySelector('[data-decision-id="${decWs1.id}"] [data-action="answer-decision"][data-choice="0"]').click()`)
  await pageB.waitFor(`!document.querySelector('.decisions summary .notify-dot')`)
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".decisions summary .notify-dot")')
  const decNoDotRect = await pageA.eval(`(() => { const h = document.querySelector('#decisions-title').getBoundingClientRect(); const s = document.querySelector('.decisions summary').getBoundingClientRect(); return { hw: h.width, hh: h.height, sw: s.width, sh: s.height } })()`)
  assert.ok(Math.abs(decNoDotRect.hw - decOpenRect.hw) <= 0.1 && Math.abs(decNoDotRect.hh - decOpenRect.hh) <= 0.1)
  assert.ok(Math.abs(decNoDotRect.sw - decOpenRect.sw) <= 0.1 && Math.abs(decNoDotRect.sh - decOpenRect.sh) <= 0.1)
  // Expired decision clears dot immediately.
  const decExp = await fetch(root + '/api/decisions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + lead1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Will expire', options: ['Yes', 'No'] }),
  }).then(r => r.json())
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".decisions summary .notify-dot")')
  const db = new DatabaseSync(dbPath)
  try { db.prepare('UPDATE decisions SET expiresAt=? WHERE id=?').run(Date.now() - 1000, decExp.id) } finally { db.close() }
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".decisions summary .notify-dot")')

  // 2b. Join requests (.requests) heading shows red dot, clears when approved/denied in second browser.
  const pendingReq = await submitJoinRequest(root, code1, 'WaitingElf', randomBytes(32).toString('base64url'))
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".requests h2 .notify-dot")')
  const reqDot = await measureDot(pageA, '.requests h2 .notify-dot')
  assert.equal(reqDot.label, 'Decision needed')
  assert.equal(isRedRgb(reqDot.bg), true)
  await refreshPage(pageB)
  await pageB.waitFor(`document.querySelector('[data-action="deny"][data-id="${pendingReq.id}"]')`)
  await pageB.eval(`document.querySelector('[data-action="deny"][data-id="${pendingReq.id}"]').click()`)
  await pageB.waitFor('!document.querySelector(".requests")')
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".requests")')

  // 2e. Agent status: collapsed + Needs attention -> red dot; open -> no dot; live change without reload; remembered closed state after reload; Recent activity has no dot.
  const card = await fetch(root + '/api/cards', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + lead1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Build widget', status: 'working', assignee: worker1Req.id }),
  }).then(r => r.json())
  const actRes = await fetch(root + '/api/cards/' + card.id, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + worker1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: card.revision, activity: 'Running checks' }),
  })
  assert.equal(actRes.status, 200)
  const cardWithAct = await actRes.json()
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".overview summary") && document.querySelector(".recent summary")')
  // Close both Agent status and Recent activity while agent is Working (not Needs attention) -> zero dots.
  await pageA.eval('document.querySelector(".overview summary").click(); document.querySelector(".recent summary").click()')
  assert.equal(await measureDot(pageA, '.overview summary .notify-dot'), null)
  assert.equal(await measureDot(pageA, '.recent summary .notify-dot'), null)
  const ovBefore = await pageA.eval(`(() => { const h = document.querySelector('#agent-overview-title').getBoundingClientRect(); const s = document.querySelector('.overview summary').getBoundingClientRect(); return { hw: h.width, hh: h.height, sw: s.width, sh: s.height } })()`)

  // Move agent's card to blocked (Needs attention) -> live refresh WITHOUT reload shows dot on collapsed Agent status (0px shift), still none on Recent activity.
  const blockedRes = await fetch(root + '/api/cards/' + card.id, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + worker1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'blocked', revision: cardWithAct.revision }),
  }).then(r => r.json())
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".overview summary .notify-dot")')
  const ovDotClosed = await measureDot(pageA, '.overview summary .notify-dot')
  assert.equal(ovDotClosed.label, 'Needs attention')
  assert.notEqual(ovDotClosed.display, 'none')
  assert.equal(ovDotClosed.w, 8)
  assert.equal(ovDotClosed.h, 8)
  assert.equal(isRedRgb(ovDotClosed.bg), true)
  assert.equal(await measureDot(pageA, '.recent summary .notify-dot'), null)
  const ovAfter = await pageA.eval(`(() => { const h = document.querySelector('#agent-overview-title').getBoundingClientRect(); const s = document.querySelector('.overview summary').getBoundingClientRect(); return { hw: h.width, hh: h.height, sw: s.width, sh: s.height } })()`)
  assert.ok(Math.abs(ovAfter.hw - ovBefore.hw) <= 0.1 && Math.abs(ovAfter.hh - ovBefore.hh) <= 0.1)
  assert.ok(Math.abs(ovAfter.sw - ovBefore.sw) <= 0.1 && Math.abs(ovAfter.sh - ovBefore.sh) <= 0.1)

  // Opening Agent status hides the dot immediately; closing shows it immediately.
  await pageA.eval('document.querySelector(".overview summary").click()')
  assert.equal((await measureDot(pageA, '.overview summary .notify-dot')).display, 'none')
  await pageA.eval('document.querySelector(".overview summary").click()')
  assert.notEqual((await measureDot(pageA, '.overview summary .notify-dot')).display, 'none')

  // Reloading preserves closed state and shows the red dot at once.
  await pageA.goto('about:blank')
  await pageA.goto(root + '#dashboard')
  await pageA.waitFor('document.querySelector(".overview summary .notify-dot")')
  assert.equal(await pageA.eval('document.querySelector(".overview details").open'), false)
  assert.notEqual((await measureDot(pageA, '.overview summary .notify-dot')).display, 'none')

  // Moving agent back to working removes the dot at once without reload.
  const backRes = await fetch(root + '/api/cards/' + card.id, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + worker1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'working', revision: blockedRes.revision }),
  })
  assert.equal(backRes.status, 200)
  await backRes.text()
  await refreshPage(pageA)
  await pageA.waitFor('!document.querySelector(".overview summary .notify-dot")')

  // 3. R4 opt-in member remaining usage shown in Workshop tab only when shared, styled low at <=15%, removed on clear.
  await pageA.eval('document.querySelector(".tabs [data-action=\\"team\\"]").click()')
  await pageA.waitFor('document.querySelectorAll(".person.agent").length >= 2')
  assert.equal(await pageA.eval('document.querySelectorAll(".person.agent .usage-line").length'), 0)

  const resetAt = Date.now() + 2 * 3600_000 + 15 * 60_000
  const shareRes = await fetch(`${root}/api/members/${worker1Req.id}/usage`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + worker1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ remaining: 68, resetAt }),
  })
  assert.equal(shareRes.status, 200)
  await shareRes.text()
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelectorAll(".person.agent .usage-line").length === 1')
  const usageText = await pageA.eval('document.querySelector(".person.agent .usage-line").textContent')
  assert.match(usageText, /Usage:\s*68% left/)
  assert.match(usageText, /resets in/)
  assert.equal(await pageA.eval('document.querySelector(".person.agent .usage-line").classList.contains("low")'), false)
  assert.equal(await pageA.eval('document.documentElement.scrollWidth <= window.innerWidth'), true)

  // Low remaining usage (<=15%) gets .low tone class alongside explicit text.
  const lowRes = await fetch(`${root}/api/members/${worker1Req.id}/usage`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + worker1Token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ remaining: 12 }),
  })
  assert.equal(lowRes.status, 200)
  await lowRes.text()
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelector(".person.agent .usage-line.low")')
  assert.match(await pageA.eval('document.querySelector(".person.agent .usage-line.low").textContent'), /Usage:\s*12% left/)

  // Clearing usage removes the line immediately.
  const clearRes = await fetch(`${root}/api/members/${worker1Req.id}/usage`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + worker1Token },
  })
  assert.equal(clearRes.status, 200)
  await clearRes.text()
  await refreshPage(pageA)
  await pageA.waitFor('document.querySelectorAll(".person.agent .usage-line").length === 0')
  })

  await t.test('automatic assignment stays hidden until eligible and uses plain language', async st => {
    const aaDir = await mkdtemp(join(tmpdir(), 'worker-elves-r6-ui-'))
    const aaDb = join(aaDir, 'board.sqlite')
    const { root: aaRoot } = await startApp(st, '/elves', undefined, aaDb)
    st.after(() => rm(aaDir, { recursive: true, force: true }))
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, aaRoot)
    const wsInelig = await page.eval(`fetch('${aaRoot}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
    const leadTok = randomBytes(32).toString('base64url')
    const leadReq = await submitJoinRequest(aaRoot, code, 'LeadAA', leadTok)
    assert.equal(await page.eval(`fetch('${aaRoot}/api/requests/${leadReq.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${wsInelig}' }, body: JSON.stringify({ role: 'coordinator', verification: '${leadReq.verification}' }) }).then(r => r.status)`), 200)
    const workerTok = randomBytes(32).toString('base64url')
    const workerReq = await submitJoinRequest(aaRoot, code, 'WorkerAA', workerTok)
    assert.equal(await page.eval(`fetch('${aaRoot}/api/requests/${workerReq.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${wsInelig}' }, body: JSON.stringify({ role: 'member', verification: '${workerReq.verification}' }) }).then(r => r.status)`), 200)

    const seedAutoAssign = (wsId, count) => {
      const db = new DatabaseSync(aaDb)
      try {
        const now = Date.now()
        db.exec('BEGIN IMMEDIATE')
        const insCard = db.prepare(`INSERT INTO cards(id,workspace,title,description,status,assignee,dependsOn,revision,evidence,"commit",finishedAt)
          VALUES(?,?,?,?,?,'', '[]', 2, 'ok', '', ?)`)
        const insAuth = db.prepare('INSERT INTO card_authors(card,actor) VALUES(?,?)')
        const insRev = db.prepare(`INSERT INTO card_reviews(id,workspace,card,reviewerId,reviewer,verdict,model,checks,"commit",criteriaHash,evidenceHash,cardRevision,createdAt)
          VALUES(?,?,?,?,?,'approved','','ok','','h1','h2',2,?)`)
        const insAdv = db.prepare(`INSERT INTO card_advice(workspace,card,cardRevision,phase,kind,recommended,topMember,advisedAt,chosenAssignee,chosenAt)
          VALUES(?,?,1,'assign','code',?,?,?,?,?)`)
        for (let i = 0; i < count; i++) {
          const cid = `aa-${wsId.slice(0, 8)}-${i}`
          insCard.run(cid, wsId, `Card ${i}`, 'd', 'done', now - 1000)
          insAuth.run(cid, workerReq.id)
          insRev.run(`rev-${cid}`, wsId, cid, leadReq.id, 'LeadAA', now - 500)
          insAdv.run(wsId, cid, JSON.stringify([{ memberId: workerReq.id, reason: 'r' }]), workerReq.id, now - 900, workerReq.id, now - 800)
        }
        db.exec('COMMIT')
      } finally { db.close() }
    }

    const wsInelig2 = (await page.eval(`fetch('${aaRoot}/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ineligible Workshop' }) }).then(r => r.json())`)).workspaceId
    seedAutoAssign(wsInelig2, 12)
    const ineligGate = await page.eval(`fetch('${aaRoot}/api/auto-assign', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${wsInelig2}' }, body: JSON.stringify({ enabled: false }) }).then(r => r.json())`)
    assert.equal(ineligGate.judged, 12)
    assert.equal(ineligGate.eligible, false)
    await page.eval(`sessionStorage.setItem('elves.cohort./elves', '${wsInelig2}')`)
    await page.goto('about:blank')
    await page.goto(aaRoot + '#dashboard')
    await page.waitFor('document.querySelector(".tabs [data-action=\\"team\\"]")')
    await page.eval('document.querySelector(".tabs [data-action=\\"team\\"]").click()')
    await page.waitFor('document.querySelector("section.sheet h2")?.textContent === "Agents"')
    const ineligText = await page.eval('document.querySelector("section.sheet").textContent')
    assert.equal(await page.eval('document.querySelector("[data-action=auto-assign-on], [data-action=auto-assign-off]")'), null)
    assert.doesNotMatch(ineligText, /shadow|judged|lower bound|auto-assign|automatic card assignment/i)

    const page2 = await browser.newPage(st)
    const code2 = await createLiveWorkspace(page2, aaRoot)
    const wsElig = await page2.eval(`fetch('${aaRoot}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
    const lead2Req = await submitJoinRequest(aaRoot, code2, 'LeadElig', randomBytes(32).toString('base64url'))
    assert.equal(await page2.eval(`fetch('${aaRoot}/api/requests/${lead2Req.id}', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${wsElig}' }, body: JSON.stringify({ role: 'coordinator', verification: '${lead2Req.verification}' }) }).then(r => r.status)`), 200)
    const wsElig2 = (await page2.eval(`fetch('${aaRoot}/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Eligible Workshop' }) }).then(r => r.json())`)).workspaceId
    seedAutoAssign(wsElig2, 200)
    const eligGate = await page2.eval(`fetch('${aaRoot}/api/auto-assign', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': '${wsElig2}' }, body: JSON.stringify({ enabled: false }) }).then(r => r.json())`)
    assert.equal(eligGate.judged, 200)
    assert.equal(eligGate.eligible, true)
    await page2.eval(`sessionStorage.setItem('elves.cohort./elves', '${wsElig2}')`)
    await page2.goto('about:blank')
    await page2.goto(aaRoot + '#dashboard')
    await page2.waitFor('document.querySelector(".tabs [data-action=\\"team\\"]")')
    await page2.eval('document.querySelector(".tabs [data-action=\\"team\\"]").click()')
    await page2.waitFor('document.querySelector("[data-action=auto-assign-on]")')
    const eligRowText = await page2.eval('document.querySelector("[data-action=auto-assign-on]").closest(".rotation").textContent')
    assert.match(eligRowText, /Automatic card assignment is ready to turn on for this workshop\./)
    assert.match(eligRowText, /Enable automatic assignment/)
    assert.doesNotMatch(eligRowText, /shadow|judged|lower bound|\d/i)

    await page2.eval('document.querySelector("[data-action=auto-assign-on]").click()')
    await page2.waitFor('document.querySelector("[data-action=auto-assign-off]")')
    const onRowText = await page2.eval('document.querySelector("[data-action=auto-assign-off]").closest(".rotation").textContent')
    assert.match(onRowText, /Automatic card assignment is on\./)
    assert.match(onRowText, /Turn off automatic assignment/)
    assert.doesNotMatch(onRowText, /shadow|judged|lower bound|\d/i)

    await page2.eval('document.querySelector("[data-action=auto-assign-off]").click()')
    await page2.waitFor('document.querySelector("[data-action=auto-assign-on]")')
  })
})

test('expanded card dialogs show subtle card ID footer without cluttering collapsed cards or new-card form', async t => {
  // Register t.after in FIFO teardown order: close browser -> close server.
  const browser = await launchBrowser(t)
  const { root } = await startApp(t)
  await t.test('live board, list, record, editor, and demo expanded cards', async st => {
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await createLiveWorkspace(page, root)

    // Switch to Board tab; New card dialog must not render a card ID footer.
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.waitFor('document.querySelector("[data-action=new]")')
    await page.eval('document.querySelector("[data-action=new]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents input[name=title]")')
    assert.equal(await page.eval('document.querySelector("#contents .card-id")'), null)
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.title.value = 'Footer ID check'
      form.elements.description.value = 'Verify expanded card shows ID at bottom.'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll(".lanes .card").length === 1')
    const cardId = await page.eval('document.querySelector(".lanes .card").dataset.id')
    assert.match(cardId, /^[0-9a-f-]{36}$/)

    // Collapsed board tile and list row stay clean (no card ID rendered inside tile/row text).
    assert.equal(await page.eval(`document.querySelector('.card[data-id="${cardId}"]').textContent.includes("${cardId}")`), false)
    await page.eval('document.querySelector(".tabs [data-action=list]").click()')
    await page.waitFor(`document.querySelector('.row[data-id="${cardId}"]')`)
    assert.equal(await page.eval(`document.querySelector('.row[data-id="${cardId}"]').textContent.includes("${cardId}")`), false)

    // Opening active card shows .card-id right before .form-end with smaller muted monospace text and no horizontal overflow at 1280px & 320px.
    await page.eval(`document.querySelector('.row[data-id="${cardId}"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents .card-id code")')
    for (const width of [1280, 320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      const metrics = await page.eval(`(() => {
        const dialog = document.querySelector('#dialog')
        const note = document.querySelector('#contents .card-id')
        const code = note.querySelector('code')
        const formEnd = document.querySelector('#contents .form-end')
        const noteStyle = getComputedStyle(note)
        const bodyStyle = getComputedStyle(document.body)
        return {
          text: note.textContent.trim(),
          codeText: code.textContent,
          dir: code.getAttribute('dir'),
          beforeFormEnd: note.nextElementSibling === formEnd,
          noteSize: parseFloat(noteStyle.fontSize),
          bodySize: parseFloat(bodyStyle.fontSize),
          userSelect: getComputedStyle(code).userSelect,
          overflow: dialog.scrollWidth > dialog.clientWidth,
        }
      })()`)
      assert.equal(metrics.text, 'Card ID ' + cardId)
      assert.equal(metrics.codeText, cardId)
      assert.equal(metrics.dir, 'ltr')
      assert.equal(metrics.beforeFormEnd, true)
      assert.ok(metrics.noteSize < metrics.bodySize, `expected subtle size (${metrics.noteSize} < ${metrics.bodySize})`)
      assert.equal(metrics.userSelect, 'all')
      assert.equal(metrics.overflow, false, `dialog overflow at ${width}px`)
    }

    // Move card to Done and verify finished card view (Record) + Edit card from finished view both show .card-id cleanly.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.status.value = 'done'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    await page.eval('document.querySelector("#more-views-trigger").click(); document.querySelector("#more-views-menu [data-action=record]").click()')
    await page.waitFor(`document.querySelector('.record [data-action=finished][data-id="${cardId}"]')`)
    await page.eval(`document.querySelector('.record [data-action=finished][data-id="${cardId}"]').click()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents .card-id code")')
    for (const width of [1280, 320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      const metrics = await page.eval(`(() => {
        const dialog = document.querySelector('#dialog')
        const note = document.querySelector('#contents .card-id')
        const code = note.querySelector('code')
        const formEnd = document.querySelector('#contents .form-end')
        return {
          codeText: code.textContent,
          beforeFormEnd: note.nextElementSibling === formEnd,
          overflow: dialog.scrollWidth > dialog.clientWidth,
        }
      })()`)
      assert.equal(metrics.codeText, cardId)
      assert.equal(metrics.beforeFormEnd, true)
      assert.equal(metrics.overflow, false, `finished dialog overflow at ${width}px`)
    }

    await page.eval('document.querySelector("#edit-finished").click()')
    await page.waitFor('document.querySelector("#contents form") && document.querySelector("#contents .card-id code")')
    assert.equal(await page.eval('document.querySelector("#contents .card-id code").textContent'), cardId)

    // Interactive demo also displays the expanded card ID cleanly without cluttering collapsed tiles.
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector(".lanes .card[data-id=\\"1\\"]")')
    assert.equal(await page.eval('document.querySelector(".lanes .card[data-id=\\"1\\"] .card-id")'), null)
    await page.eval('document.querySelector(".lanes .card[data-id=\\"1\\"]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents .card-id code")')
    assert.equal(await page.eval('document.querySelector("#contents .card-id").textContent.trim()'), 'Card ID 1')
  })
})

test('workshop UI shows subtle workshop ID in Workshop tab and Settings dialog without cluttering other tabs or demo', async t => {
  // Register t.after in FIFO teardown order: close browser -> close server.
  const browser = await launchBrowser(t)
  const { root } = await startApp(t)
  await t.test('live Workshop tab, Settings dialog, Board/List exclusion, and demo omission', async st => {
    const page = await browser.newPage(st)
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await createLiveWorkspace(page, root)
    const workspaceId = await page.eval(`fetch('${root}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
    assert.match(workspaceId, /^[0-9a-f-]{36}$/)

    // Workshop tab renders subtle .workspace-id cleanly at 1280px & 320px.
    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.waitFor('document.querySelector("#desk .workspace-id code")')
    for (const width of [1280, 320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      const metrics = await page.eval(`(() => {
        const note = document.querySelector('#desk .workspace-id')
        const code = note.querySelector('code')
        const noteStyle = getComputedStyle(note)
        const bodyStyle = getComputedStyle(document.body)
        return {
          text: note.textContent.trim(),
          codeText: code.textContent,
          dir: code.getAttribute('dir'),
          noteSize: parseFloat(noteStyle.fontSize),
          bodySize: parseFloat(bodyStyle.fontSize),
          userSelect: getComputedStyle(code).userSelect,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        }
      })()`)
      assert.equal(metrics.text, 'Workshop ID ' + workspaceId)
      assert.equal(metrics.codeText, workspaceId)
      assert.equal(metrics.dir, 'ltr')
      assert.ok(metrics.noteSize < metrics.bodySize, `expected subtle size (${metrics.noteSize} < ${metrics.bodySize})`)
      assert.equal(metrics.userSelect, 'all')
      assert.equal(metrics.overflow, false, `page overflow at ${width}px`)
    }

    // Board and List tabs stay uncluttered (no .workspace-id).
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.waitFor('document.querySelector(".tabs [data-action=board][aria-pressed=true]")')
    assert.equal(await page.eval('document.querySelector("#desk .workspace-id")'), null)
    await page.eval('document.querySelector(".tabs [data-action=list]").click()')
    await page.waitFor('document.querySelector(".tabs [data-action=list][aria-pressed=true]")')
    assert.equal(await page.eval('document.querySelector("#desk .workspace-id")'), null)

    // Workshop settings dialog renders subtle .workspace-id right before .form-end at 1280px & 320px.
    await page.eval('document.querySelector("[data-action=settings]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#contents .workspace-id code")')
    for (const width of [1280, 320]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 })
      const metrics = await page.eval(`(() => {
        const dialog = document.querySelector('#dialog')
        const note = document.querySelector('#contents .workspace-id')
        const code = note.querySelector('code')
        const formEnd = document.querySelector('#contents .form-end')
        const noteStyle = getComputedStyle(note)
        const bodyStyle = getComputedStyle(document.body)
        return {
          text: note.textContent.trim(),
          codeText: code.textContent,
          dir: code.getAttribute('dir'),
          beforeFormEnd: note.nextElementSibling === formEnd,
          noteSize: parseFloat(noteStyle.fontSize),
          bodySize: parseFloat(bodyStyle.fontSize),
          userSelect: getComputedStyle(code).userSelect,
          overflow: dialog.scrollWidth > dialog.clientWidth,
        }
      })()`)
      assert.equal(metrics.text, 'Workshop ID ' + workspaceId)
      assert.equal(metrics.codeText, workspaceId)
      assert.equal(metrics.dir, 'ltr')
      assert.equal(metrics.beforeFormEnd, true)
      assert.ok(metrics.noteSize < metrics.bodySize, `expected subtle size (${metrics.noteSize} < ${metrics.bodySize})`)
      assert.equal(metrics.userSelect, 'all')
      assert.equal(metrics.overflow, false, `settings dialog overflow at ${width}px`)
    }

    // Interactive demo omits .workspace-id cleanly.
    await page.goto(root + '#demo')
    await page.waitFor('document.querySelector(".tabs [data-action=team]")')
    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.waitFor('document.querySelector(".tabs [data-action=team][aria-pressed=true]")')
    assert.equal(await page.eval('document.querySelector("#desk .workspace-id")'), null)
  })

  await t.test('Working status requires a live assigned card and active review tasks show their title', async st => {
    const extScript = `export default function ext(ctx) {
      return {
        panel() { return '' },
        agentState(m) {
          const override = ctx.workspace.cloud?.testStates?.[m.id]
          if (override) return override
        }
      }
    }`
    let testStates = {}
    const cloudFactory = () => ({ state() { return { testStates } } })
    cloudFactory.presentation = ({ add }) => {
      add('/extension.js', 'text/javascript; charset=utf-8', extScript)
      return { link: '<button type="button" class="plain" data-extension hidden></button>' }
    }
    const { root } = await startApp(st, '/elves', cloudFactory)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const leadTok = randomBytes(32).toString('base64url')
    const memTok = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', leadTok)
    const mem = await submitJoinRequest(root, code, 'Scout', memTok)
    const approve = async (req, role) => {
      const init = JSON.stringify({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, verification: req.verification }) })
      assert.equal(await page.eval(`fetch('${root}/api/requests/${req.id}',${init}).then(r=>r.status)`), 200)
    }
    await approve(lead, 'coordinator')
    await approve(mem, 'member')
    const cardRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Audit parser bounds', status: 'review', assignee: lead.id }),
    })
    assert.equal(cardRes.status, 201)
    const card = await cardRes.json()

    // An extension attempting to render "Working" with no associated task falls back to the live state.
    testStates = { [mem.id]: { label: 'Working', tone: 'working', cards: [] } }
    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle'`)
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status').className.trim()`), 'status')
    assert.doesNotMatch(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`), /Working/)
    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.waitFor('document.querySelector(".agent .status")')
    const teamText = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "Scout").textContent`)
    assert.match(teamText, /Idle/)
    assert.doesNotMatch(teamText, /Working/)

    // A review task with an associated card displays both "Reviewing" and the card title in both views.
    testStates = { [mem.id]: { label: 'Reviewing', tone: 'review', cards: [card], task: { id: card.id, title: card.title } } }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".agent .status.review")')
    const reviewTeam = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "Scout").textContent`)
    assert.match(reviewTeam, /Reviewing.*Audit parser bounds/s)
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status.review')`)
    const reviewOverview = await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`)
    assert.match(reviewOverview, /Reviewing.*Audit parser bounds/s)

    // Working with a stale/absent card or another member's working card falls back to Idle.
    testStates = { [mem.id]: { label: 'Working', tone: 'working', cards: [{ id: 'gone', title: 'stale', status: 'working' }] } }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle'`)
    assert.doesNotMatch(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`), /Working/i)

    const leadWorkRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Lead active task', status: 'working', assignee: lead.id }),
    })
    assert.equal(leadWorkRes.status, 201)
    const leadWork = await leadWorkRes.json()
    testStates = { [mem.id]: { label: 'working', tone: 'working', cards: [leadWork], task: { id: leadWork.id, title: leadWork.title } } }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle'`)
    assert.doesNotMatch(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`), /Working/i)

    // Local FSM reviewer who also has an own submitted review card shows ONLY the exact peer review card as Reviewing (never mislabeling own submission).
    testStates = {}
    const ownWorkRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'My own submission', status: 'working', assignee: mem.id }),
    })
    assert.equal(ownWorkRes.status, 201)
    const ownWork = await ownWorkRes.json()
    const ownSubRes = await fetch(root + '/api/cards/' + ownWork.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + memTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: ownWork.revision, status: 'review', commit: '1112223', evidence: 'Own checks passed' }),
    })
    assert.equal(ownSubRes.status, 200)

    const peerCardRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Verify local reviewer title', status: 'working', assignee: lead.id }),
    })
    assert.equal(peerCardRes.status, 201)
    const peerCard = await peerCardRes.json()
    const subRes = await fetch(root + '/api/cards/' + peerCard.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: peerCard.revision, status: 'review', commit: 'def5678', evidence: 'Tests passed' }),
    })
    assert.equal(subRes.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status.review') && document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent.includes('Verify local reviewer title')`)
    const localRevOverview = await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`)
    assert.match(localRevOverview, /Reviewing.*Verify local reviewer title/s)
    assert.doesNotMatch(localRevOverview, /My own submission/)
    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.waitFor('document.querySelector(".agent .status.review")')
    const localRevTeam = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "Scout").textContent`)
    assert.match(localRevTeam, /Reviewing.*Verify local reviewer title/s)
    assert.doesNotMatch(localRevTeam, /My own submission/)
  })

  await t.test('empty board guides existing git repo setup, copies kickoff prompt, and runs starter ticket interview', async st => {
    let coordOnlyId = null
    const cloudFactory = () => ({ state() { return {} }, coordinator: { owns: (_ws, id) => Boolean(coordOnlyId && id === coordOnlyId) } })
    const { root } = await startApp(st, '/elves', cloudFactory)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)

    // Verify empty board layout, qualified capability copy, guidance, tap targets, and zero horizontal overflow at 1280px and 320px.
    for (const [width, height, mobile] of [[1280, 800, false], [320, 568, true]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      const metrics = await page.eval(`(() => {
        const empty = document.querySelector('.sheet.empty')
        const h2 = empty?.querySelector('h2')?.textContent
        const lead = empty?.querySelector(':scope > p')?.textContent
        const h3 = empty?.querySelector('.empty-guide h3')?.textContent
        const prompt = empty?.querySelector('#kickoff-prompt')?.textContent?.trim()
        const copyBtn = empty?.querySelector('button[command="--copy"][commandfor="kickoff-prompt"]')
        const buttons = [...empty.querySelectorAll('button')].map(b => ({
          text: b.textContent.trim(),
          h: Math.round(b.getBoundingClientRect().height),
          w: Math.round(b.getBoundingClientRect().width),
        }))
        return {
          h2,
          lead,
          h3,
          prompt,
          hasInterview: Boolean(empty?.querySelector('[data-action="starter-interview"]')),
          hasNew: Boolean(empty?.querySelector('[data-action="new"]')),
          hasInvite: Boolean(empty?.querySelector('.empty-guide-actions [data-action="invite"]')),
          hasCopy: Boolean(copyBtn),
          buttons,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        }
      })()`)
      assert.equal(metrics.h2, 'What’s the first task?')
      assert.match(metrics.lead, /can require independent review before work finishes/)
      assert.equal(metrics.h3, 'Started in an existing git repo?')
      assert.match(metrics.prompt, /What do you want to do with this project\?/)
      assert.equal(metrics.hasInterview, true)
      assert.equal(metrics.hasNew, true)
      assert.equal(metrics.hasInvite, true)
      assert.equal(metrics.hasCopy, true)
      assert.equal(metrics.overflow, false, `empty board overflow at ${width}px`)
      const minTarget = mobile ? 44 : 24
      for (const b of metrics.buttons) {
        assert.ok(b.h >= minTarget && b.w >= minTarget, `tap target too small at ${width}px: ${JSON.stringify(b)}`)
      }
    }

    // Copy kickoff prompt uses the shared Invoker Command handler and announces status.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.eval(`(() => {
      window.__copied = null
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied = text } },
      })
      document.querySelector('button[command="--copy"][commandfor="kickoff-prompt"]').click()
    })()`)
    await page.waitFor('document.querySelector("button[command=\\"--copy\\"][commandfor=\\"kickoff-prompt\\"]")?.hasAttribute("data-copied") && document.querySelector(".empty-guide .copy-tip")?.textContent.includes("Copied")')
    const copiedText = await page.eval('window.__copied')
    assert.match(copiedText, /Inspect this local git repository read-only.*What do you want to do with this project\?.*starter tickets/)

    // A sole coordination-only coordinator does NOT count as a local coding harness.
    const leadTok = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', leadTok)
    coordOnlyId = lead.id
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]')`)
    await page.eval(`document.querySelector('[data-action="approve"][data-id="${lead.id}"]').click()`)
    await page.waitFor('!document.querySelector(".requests")')
    assert.ok(await page.eval('document.querySelector(".empty-guide-actions [data-action=invite]")'), 'coordinationOnly coordinator must still show Copy join prompt')
    assert.match(await page.eval('document.querySelector(".empty-guide p").textContent'), /Connect your first agent/)

    // A real in-rotation local member switches guidance to the connected-harness copy; draining it reverts to join guidance.
    coordOnlyId = null
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('!document.querySelector(".empty-guide-actions [data-action=invite]")')
    assert.match(await page.eval('document.querySelector(".empty-guide p").textContent'), /If your agent has not started that kickoff yet/)

    const cohortId = await page.eval(`fetch('${root}/api/state').then(r => r.json()).then(s => s.workspaceId)`)
    const drainStatus = await page.eval(`fetch('${root}/api/rotation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': ${JSON.stringify(cohortId)} },
      body: JSON.stringify({ memberId: ${JSON.stringify(lead.id)}, draining: true }),
    }).then(r => r.status)`)
    assert.equal(drainStatus, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".empty-guide-actions [data-action=invite]")')
    assert.match(await page.eval('document.querySelector(".empty-guide p").textContent'), /Connect your first agent/)

    const allowStatus = await page.eval(`fetch('${root}/api/rotation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cohort-Id': ${JSON.stringify(cohortId)} },
      body: JSON.stringify({ memberId: ${JSON.stringify(lead.id)}, draining: false }),
    }).then(r => r.status)`)
    assert.equal(allowStatus, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('!document.querySelector(".empty-guide-actions [data-action=invite]")')

    // Open starter interview dialog, inspect responsiveness and <=6 text sizes, switch goal without auto-submitting, validate empty selection.
    await page.focus('.empty [data-action="starter-interview"]')
    await page.press('Enter')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#starter-tickets input[name=ticket]")')
    for (const [width, height, mobile] of [[1280, 800, false], [320, 568, true]]) {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      const dialogMetrics = await page.eval(`(() => {
        const dialog = document.querySelector('#dialog')
        const sizes = new Set()
        for (const root of [document.querySelector('#desk'), dialog]) {
          const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
          let node
          while ((node = walk.nextNode())) {
            if (!node.nodeValue.trim()) continue
            const el = node.parentElement
            if (!el || !el.getClientRects().length || el.closest('[hidden]') || getComputedStyle(el).clipPath === 'inset(50%)') continue
            sizes.add(Math.round(parseFloat(getComputedStyle(el).fontSize)))
          }
        }
        return {
          title: document.querySelector('#dialog-title').textContent,
          legend: dialog.querySelector('legend').textContent,
          goals: dialog.querySelectorAll('input[name="goal"]').length,
          tickets: dialog.querySelectorAll('#starter-tickets input[name="ticket"]:checked').length,
          overflow: dialog.scrollWidth > dialog.clientWidth || document.documentElement.scrollWidth > window.innerWidth,
          sizes: [...sizes].sort((a, b) => b - a),
        }
      })()`)
      assert.equal(dialogMetrics.title, 'Plan your first tickets')
      assert.equal(dialogMetrics.legend, 'What do you want to do with this project?')
      assert.equal(dialogMetrics.goals, 4)
      assert.equal(dialogMetrics.tickets, 3)
      assert.equal(dialogMetrics.overflow, false, `starter dialog overflow at ${width}px`)
      if (width === 1280) {
        assert.ok(dialogMetrics.sizes.length <= 6, `expected <=6 text sizes across empty Board+starter dialog, got ${JSON.stringify(dialogMetrics.sizes)}`)
        for (const bad of [30, 26, 17, 15, 13]) {
          assert.equal(dialogMetrics.sizes.includes(bad), false, `stray text size ${bad}px in ${JSON.stringify(dialogMetrics.sizes)}`)
        }
      }
    }

    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.eval(`(() => {
      const radio = document.querySelector('#starter-goal-feature')
      radio.checked = true
      radio.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    assert.equal(await page.eval('document.querySelector("#shade").hidden'), false)
    assert.match(await page.eval('document.querySelector("#starter-tickets").textContent'), /Define scope and acceptance criteria/)

    // Unchecking all starter tickets shows validation error without closing dialog.
    await page.eval(`(() => {
      for (const box of document.querySelectorAll('#starter-tickets input[name="ticket"]')) box.checked = false
      document.querySelector('#contents form').requestSubmit()
    })()`)
    await page.waitFor('!document.querySelector("#error").hidden && document.querySelector("#error").textContent.includes("Choose at least one starter ticket")')
    assert.equal(await page.eval('document.querySelector("#shade").hidden'), false)

    // Delayed rejection after in-flight goal switch (Feature -> Bugs) and cancel/reopen:
    // 1) goal fieldset is disabled during submission and re-enabled in finally;
    // 2) delayed rejection never overwrites Bugs checkboxes with Feature markup;
    // 3) cancel/reopen before a delayed rejection leaves the newly opened dialog untouched;
    // 4) switching back to Feature and retrying creates ZERO duplicates and reports exact count.
    await page.eval(`(() => {
      const origFetch = window.fetch.bind(window)
      let cardPosts = 0
      window.__restoreFetch = () => { window.fetch = origFetch }
      window.__failSecond = null
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input?.url || ''
        if (url.endsWith('/api/cards') && init?.method === 'POST') {
          cardPosts++
          if (cardPosts === 2) {
            return new Promise(resolve => {
              window.__failSecond = () => resolve(new Response(JSON.stringify({ error: 'Delayed write failure.' }), {
                status: 500, headers: { 'Content-Type': 'application/json' },
              }))
            })
          }
        }
        return origFetch(input, init)
      }
      for (const box of document.querySelectorAll('#starter-tickets input[name="ticket"]')) box.checked = true
      document.querySelector('#starter-project').value = 'sample CLI'
      document.querySelector('#contents form').requestSubmit()
    })()`)
    await page.waitFor('typeof window.__failSecond === "function"')
    assert.equal(await page.eval('document.querySelector(".starter-goals").disabled'), true)

    // Programmatically switch goal to Bugs while Feature's 2nd POST is still pending, then reject it.
    await page.eval(`(() => {
      const bugs = document.querySelector('#starter-goal-bugs')
      bugs.checked = true
      bugs.dispatchEvent(new Event('change', { bubbles: true }))
      window.__failSecond()
    })()`)
    await page.waitFor('!document.querySelector("#error").hidden && document.querySelector("#error").textContent.includes("Created 1 ticket so far")')
    assert.equal(await page.eval('document.querySelector(".starter-goals").disabled'), false)
    assert.equal(await page.eval('document.querySelector("input[name=goal]:checked").value'), 'bugs')
    assert.match(await page.eval('document.querySelector("#starter-tickets").textContent'), /Reproduce active bugs/)
    assert.doesNotMatch(await page.eval('document.querySelector("#starter-tickets").textContent'), /Define scope and acceptance criteria/)

    // Switch back to Feature: already-created ticket stays tracked & disabled.
    await page.eval(`(() => {
      const feat = document.querySelector('#starter-goal-feature')
      feat.checked = true
      feat.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    assert.equal(await page.eval('document.querySelector("#starter-ticket-0").disabled'), true)
    assert.match(await page.eval('document.querySelector("label[for=starter-ticket-0]").textContent'), /\(Created\)/)

    // Retry submits only the 2 remaining tickets -> 3 unique ready cards total and accurate notice.
    await page.eval(`(() => {
      window.__restoreFetch()
      document.querySelector('#contents form').requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelectorAll(".lanes .card").length === 3')
    assert.equal(await page.eval('document.querySelector(".sheet.empty")'), null)
    assert.match(await page.eval('document.querySelector("#notice").textContent'), /Created 3 starter tickets\./)
    const liveCards = await page.eval(`fetch('${root}/api/state').then(r => r.json()).then(s => s.cards)`)
    assert.equal(liveCards.length, 3)
    assert.equal(new Set(liveCards.map(c => c.title)).size, 3)
    for (const card of liveCards) {
      assert.equal(card.status, 'ready')
      assert.equal(card.reviewRequired, true)
      assert.match(card.description, /^Project focus: sample CLI\n\n/)
    }

    // Cancel and reopen on a fresh empty workshop while a POST is pending: stale rejection never touches the new dialog.
    for (const card of liveCards) {
      const delStatus = await page.eval(`fetch('${root}/api/cards/${card.id}?revision=${card.revision}', {
        method: 'DELETE',
        headers: { 'X-Cohort-Id': ${JSON.stringify(cohortId)} },
      }).then(r => r.status)`)
      assert.equal(delStatus, 200)
    }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".empty [data-action=starter-interview]")')
    await page.eval('document.querySelector(".empty [data-action=starter-interview]").click()')
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#starter-goal-docs")')
    await page.eval(`(() => {
      const origFetch = window.fetch.bind(window)
      window.__restoreCancelFetch = () => { window.fetch = origFetch }
      window.__rejectStale = null
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input?.url || ''
        if (url.endsWith('/api/cards') && init?.method === 'POST') {
          return new Promise(resolve => {
            window.__rejectStale = () => resolve(new Response(JSON.stringify({ error: 'Stale dialog failure.' }), {
              status: 500, headers: { 'Content-Type': 'application/json' },
            }))
          })
        }
        return origFetch(input, init)
      }
      const docs = document.querySelector('#starter-goal-docs')
      docs.checked = true
      docs.dispatchEvent(new Event('change', { bubbles: true }))
      document.querySelector('#contents form').requestSubmit()
    })()`)
    await page.waitFor('typeof window.__rejectStale === "function"')
    await page.eval(`(() => {
      document.querySelector('#contents [data-action="cancel"]').click()
      document.querySelector('.empty [data-action="starter-interview"]').click()
    })()`)
    await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("#starter-goal-audit:checked")')
    await page.eval(`(() => {
      window.__restoreCancelFetch()
      window.__rejectStale()
    })()`)
    await new Promise(r => setTimeout(r, 80))
    assert.equal(await page.eval('document.querySelector("#error").hidden'), true)
    assert.match(await page.eval('document.querySelector("#starter-tickets").textContent'), /Inspect repository structure/)
    assert.doesNotMatch(await page.eval('document.querySelector("#starter-tickets").textContent'), /Verify fresh-clone setup/)
    await page.press('Escape')
    await page.waitFor('document.querySelector("#shade").hidden')
  })

  await t.test('worker status follows live cards despite contradictory extension data', async st => {
    const extScript = `export default function ext(ctx) {
      return {
        panel() { return '' },
        agentState(m) {
          const override = ctx.workspace.cloud?.testStates?.[m.id]
          if (override) return override
        }
      }
    }`
    let testStates = {}
    const cloudFactory = () => ({ state() { return { testStates } } })
    cloudFactory.presentation = ({ add }) => {
      add('/extension.js', 'text/javascript; charset=utf-8', extScript)
      return { link: '<button type="button" class="plain" data-extension hidden></button>' }
    }
    const { root } = await startApp(st, '/elves', cloudFactory)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)
    const leadTok = randomBytes(32).toString('base64url')
    const memTok = randomBytes(32).toString('base64url')
    const lead = await submitJoinRequest(root, code, 'Lead', leadTok)
    const mem = await submitJoinRequest(root, code, 'IdleHolder', memTok)
    const approve = async (req, role) => {
      const init = JSON.stringify({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, verification: req.verification }) })
      assert.equal(await page.eval(`fetch('${root}/api/requests/${req.id}',${init}).then(r=>r.status)`), 200)
    }
    await approve(lead, 'coordinator')
    await approve(mem, 'member')

    // 1. An unstarted assignment is not active work.
    const readyRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unstarted Ready card', status: 'ready', assignee: mem.id }),
    })
    assert.equal(readyRes.status, 201)
    const readyCard = await readyRes.json()

    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle'`)
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status').className.trim()`), 'status')
    const readyOverview = await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`)
    assert.match(readyOverview, /Idle/)
    assert.doesNotMatch(readyOverview, /Unstarted Ready card/)

    await page.eval('document.querySelector(".tabs [data-action=team]").click()')
    await page.waitFor('document.querySelector(".agent .status")')
    const readyTeam = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "IdleHolder").textContent`)
    assert.match(readyTeam, /Idle/)
    assert.doesNotMatch(readyTeam, /Unstarted Ready card/)

    // An unheld blocker displays its title.
    const blkRes = await fetch(root + '/api/cards/' + readyCard.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: readyCard.revision, status: 'blocked', title: 'Unheld Blocked card' }),
    })
    assert.equal(blkRes.status, 200)
    const blkCard = await blkRes.json()
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"]')?.textContent.includes('Unheld Blocked card')`)
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status').textContent`), 'Blocked')
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status').className`), 'status blocked')

    // An idle override cannot attach stale cards or a stale task.
    const doneRes = await fetch(root + '/api/cards/' + blkCard.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: blkCard.revision, status: 'done' }),
    })
    assert.equal(doneRes.status, 200)
    const extCardRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Extension idle leak', status: 'ready', assignee: mem.id }),
    })
    const extCard = await extCardRes.json()
    testStates = { [mem.id]: { label: 'Idle', tone: '', cards: [extCard] } }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle' && !document.querySelector('.overview-agent[data-member="${mem.id}"]')?.textContent.includes('Extension idle leak')`)
    assert.doesNotMatch(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`), /Extension idle leak/)

    // Unassign extCard and test extension Idle with task.title only.
    const unassignRes = await fetch(root + '/api/cards/' + extCard.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: extCard.revision, assignee: '' }),
    })
    assert.equal(unassignRes.status, 200)
    testStates = { [mem.id]: { label: 'Idle', tone: '', cards: [], task: { title: 'Orphan idle task' } } }
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle' && !document.querySelector('.overview-agent[data-member="${mem.id}"]')?.textContent.includes('Extension idle leak')`)

    assert.doesNotMatch(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent`), /Orphan idle task/)

    // A live assignment takes precedence over an Idle override.
    const liveWorkRes = await fetch(root + '/api/cards', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Live working card', status: 'working', assignee: mem.id }),
    })
    assert.equal(liveWorkRes.status, 201)
    const liveWork = await liveWorkRes.json()
    for (const badState of [
      { label: 'Idle', tone: '', cards: [] },
      { label: 'Idle', tone: '', cards: [liveWork] },
    ]) {
      testStates = { [mem.id]: badState }
      await page.eval('document.querySelector(".tabs [data-action=board]").click()')
      await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
      await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Working' && document.querySelector('.overview-agent[data-member="${mem.id}"]').textContent.includes('Live working card')`)
      assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status').className`), 'status working')
      await page.eval('document.querySelector(".tabs [data-action=team]").click()')
      await page.waitFor('document.querySelector(".agent .status.working")')
      const badTeam = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "IdleHolder").textContent`)
      assert.match(badTeam, /Working.*Live working card/s)
      assert.doesNotMatch(badTeam, /\bIdle\b/)
    }

    // Normal Working without a contradictory extension stays Working in both overview and Workshop.
    testStates = {}
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor('document.querySelector(".agent .status.working")')
    const normalTeam = await page.eval(`[...document.querySelectorAll(".agent")].find(el => el.querySelector("h3").textContent === "IdleHolder").textContent`)
    assert.match(normalTeam, /Working.*Live working card/s)
    await page.eval('document.querySelector(".tabs [data-action=board]").click()')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Working'`)

    // An open card is not a task until a worker takes it.
    const finishWorkRes = await fetch(root + '/api/cards/' + liveWork.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: liveWork.revision, status: 'done' }),
    })
    assert.equal(finishWorkRes.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle' && !document.querySelector('.overview-agent[data-member="${mem.id}"]')?.textContent.includes('Extension idle leak')`)

    // 6. Genuine Idle worker (zero workable cards left on the board) renders compact Idle with zero cards attached.
    const unassignData = await unassignRes.json()
    const finishExtRes = await fetch(root + '/api/cards/' + extCard.id, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + leadTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: unassignData.revision, status: 'done' }),
    })
    assert.equal(finishExtRes.status, 200)
    await page.eval('window.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(`document.querySelector('.overview-agent[data-member="${mem.id}"] .status')?.textContent === 'Idle'`)
    assert.equal(await page.eval(`document.querySelector('.overview-agent[data-member="${mem.id}"] .task-link')`), null)
  })
})
