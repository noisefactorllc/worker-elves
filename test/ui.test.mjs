import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { makeServer } from '../server.mjs'

function findChrome() {
  for (const candidate of [process.env.CHROME, process.env.CHROME_PATH].filter(Boolean)) {
    if (existsSync(candidate)) return candidate
  }
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const full = join(dir, name)
      if (existsSync(full)) return full
    }
  }
  const fixed = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      ]
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]
  for (const candidate of fixed) {
    if (existsSync(candidate)) return candidate
  }
  const cacheRoot = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
    : join(homedir(), '.cache', 'ms-playwright')
  if (existsSync(cacheRoot)) {
    for (const entry of readdirSync(cacheRoot).filter(n => n.startsWith('chromium-')).sort().reverse()) {
      const candidates = process.platform === 'darwin'
        ? [
            join(cacheRoot, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            join(cacheRoot, entry, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          ]
        : [join(cacheRoot, entry, 'chrome-linux', 'chrome')]
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate
      }
    }
  }
  throw new Error('Chrome/Chromium binary not found; set CHROME to a Chromium executable path')
}

async function startApp(t, basePath = '/elves', cloudFactory) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const probe = createNetServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const { port } = probe.address()
    await new Promise(resolve => probe.close(resolve))
    const origin = 'http://127.0.0.1:' + port
    const server = makeServer({ origin, basePath, cloudFactory, dbPath: ':memory:', version: 'test' })
    try {
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => new Promise(resolve => server.close(resolve)))
      return { origin, basePath, root: origin + basePath }
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === 4) throw error
    }
  }
}

async function launchBrowser(t) {
  const chrome = findChrome()
  const profile = await mkdtemp(join(tmpdir(), 'agent-channel-ui-'))
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--window-size=1280,800',
    '--user-data-dir=' + profile,
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ]
  const child = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let exited = false
  const exitPromise = once(child, 'exit').then(() => { exited = true }, () => { exited = true })
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools endpoint:\n' + stderr)), 30000)
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      const match = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}) before DevTools ready:\n${stderr}`)) })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', err => reject(err.error || new Error('CDP WebSocket error')), { once: true })
  })
  let nextId = 0
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`))
      else resolve(msg.result)
    } else if (msg.method && msg.sessionId) {
      const set = listeners.get(msg.sessionId + ':' + msg.method)
      if (set) for (const fn of [...set]) fn(msg.params)
    }
  })
  ws.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(new Error('CDP WebSocket closed'))
    pending.clear()
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
  })
  const waitEvent = (sessionId, method, timeout = 15000) => new Promise((resolve, reject) => {
    const key = sessionId + ':' + method
    const set = listeners.get(key) || new Set()
    listeners.set(key, set)
    const timer = setTimeout(() => { set.delete(onEvent); reject(new Error('Timed out waiting for ' + method)) }, timeout)
    function onEvent(params) {
      clearTimeout(timer)
      set.delete(onEvent)
      resolve(params)
    }
    set.add(onEvent)
  })
  const wait = (promise, ms) => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms)
    promise.then(() => { clearTimeout(timer); resolve(true) }, () => { clearTimeout(timer); resolve(false) })
  })
  t.after(async () => {
    if (!exited && ws.readyState === WebSocket.OPEN) {
      await wait(send('Browser.close'), 2000)
    }
    try { ws.close() } catch {}
    if (!exited) await wait(exitPromise, 3000)
    if (!exited) {
      child.kill('SIGTERM')
      if (!await wait(exitPromise, 3000) && !exited) {
        child.kill('SIGKILL')
        await wait(exitPromise, 1000)
      }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  return {
    async newPage(subtest) {
      const { browserContextId } = await send('Target.createBrowserContext')
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Runtime.enable', {}, sessionId)
      subtest.after(async () => {
        try { await send('Target.closeTarget', { targetId }) } catch {}
        try { await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
      })
      const page = {
        cdp: (method, params = {}) => send(method, params, sessionId),
        async eval(expression) {
          const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
          }
          return res.result.value
        },
        async goto(url) {
          const current = await page.eval('location.href.split("#")[0]')
          const targetBase = url.split('#')[0]
          const loaded = current !== targetBase ? waitEvent(sessionId, 'Page.loadEventFired') : null
          await send('Page.navigate', { url }, sessionId)
          if (loaded) await loaded
          await page.waitFor('document.readyState === "complete"')
        },
        async waitFor(predicate, timeout = 10000) {
          const deadline = Date.now() + timeout
          while (Date.now() < deadline) {
            try {
              const value = await page.eval(`Boolean(${predicate})`)
              if (value) return
            } catch (error) {
              if (!/Execution context was destroyed|Cannot find context/i.test(error.message)) throw error
            }
            await new Promise(resolve => setTimeout(resolve, 25))
          }
          throw new Error('Timed out waiting for: ' + predicate)
        },
        async focus(selector) {
          const ok = await page.eval(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)})
            if (!el) return false
            el.focus()
            return document.activeElement === el
          })()`)
          assert.equal(ok, true, 'Could not focus ' + selector)
        },
        async press(key) {
          const defs = {
            Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
            Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
            Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
          }
          const def = defs[key]
          assert.ok(def, 'Unknown key ' + key)
          await send('Input.dispatchKeyEvent', { type: 'keyDown', ...def }, sessionId)
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode }, sessionId)
        },
        async active() {
          return page.eval(`(() => {
            const el = document.activeElement
            if (!el) return null
            return {
              tag: el.tagName,
              id: el.id || '',
              action: el.dataset?.action || '',
              dataId: el.dataset?.id || '',
              pressed: el.getAttribute('aria-pressed'),
              connected: el.isConnected,
              inDesk: Boolean(document.querySelector('#desk')?.contains(el)),
            }
          })()`)
        },
      }
      return page
    },
  }
}

async function createLiveWorkspace(page, root) {
  await page.goto(root)
  await page.waitFor('document.querySelector("#copy")')
  await page.focus('#copy')
  await page.press('Enter')
  await page.waitFor('!document.querySelector("#shade").hidden && document.querySelector("[data-action=finish]")')
  const code = await page.eval(`(() => {
    const text = document.querySelector('#contents strong')?.textContent || ''
    const m = text.match(/join ([A-Z0-9]{4}-[A-Z0-9]{4})/)
    return m ? m[1] : null
  })()`)
  assert.ok(code, 'Expected pairing code in prompt dialog')
  await page.focus('[data-action="finish"]')
  await page.press('Enter')
  await page.waitFor('location.hash === "#dashboard" && document.querySelector("#desk [data-action=settings]")')
  return code
}

async function submitJoinRequest(root, code, name, bearer = randomBytes(32).toString('base64url')) {
  const res = await fetch(root + '/api/requests', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, code }),
  })
  assert.equal(res.status, 201)
  return res.json()
}

test('dashboard views, focus restoration and small-screen dialog error visibility', async t => {
  const browser = await launchBrowser(t)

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
      ['Ready 1', '6'], ['In progress 1', '4'], ['Needs attention 1', '5'], ['In review 1', '3'], ['Done 2', '1', '2'],
    ])
    assert.equal(await page.eval('new Set([...document.querySelectorAll(".lane")].map(l=>l.offsetLeft)).size'), 5)
    assert.equal(await page.eval('document.querySelector(".lanes").scrollWidth <= document.querySelector(".lanes").clientWidth'), true)
    assert.match(await page.eval('document.querySelector(".card .waiting").textContent'), /Update web reports/)
    assert.match(await page.eval('document.querySelector(".card .owner").textContent'), /Unassigned/)

    await page.focus('.card[data-id="5"]')
    await page.press('Enter')
    await page.eval(`(() => {
      const form = document.querySelector('#contents form')
      form.elements.status.value = 'working'
      form.elements.description.value = 'Check <b>receipts</b>'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    assert.equal((await page.active()).dataId, '5')
    assert.deepEqual((await page.eval(groups)).slice(1,3), [['In progress 2', '4', '5'], ['Needs attention 0']])
    assert.equal(await page.eval(`document.querySelector('.card[data-id="5"] small').textContent`), 'Check <b>receipts</b>')
    await page.focus('.tabs [data-action=list]')
    await page.press('Space')
    assert.equal((await page.active()).action, 'list')
    assert.equal(await page.eval('document.querySelectorAll(".row .working").length'), 2)
    await page.eval(`document.querySelector('#sort').value = 'created'
      document.querySelector('#sort').dispatchEvent(new Event('change', { bubbles:true }))`)
    assert.deepEqual(await page.eval('[...document.querySelectorAll(".row")].map(c => c.dataset.id)'), ['1','2','3','4','5','6'])
    await page.focus('.tabs [data-action=board]')
    await page.press('Enter')
    assert.deepEqual((await page.eval(groups))[1], ['In progress 2', '4', '5'])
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

  await t.test('Board and Cohort tab switches return focus to the activated tab button', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)

    await page.goto(root + '#demo')
    await page.waitFor('document.querySelectorAll("#desk .board [data-action=edit]").length === 6')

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

    // Copy prompt on Cohort tab (button is temporarily disabled during fetch) -> Escape and Open dashboard return focus to Copy prompt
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
      form.querySelector('input[name=title]').value = 'Check the weekly summary updated'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden')
    active = await page.active()
    assert.equal(active.action, 'edit')
    assert.equal(active.dataId, '6')
  })

  await t.test('approve and deny move focus to the next request button or active tab', async st => {
    const { root } = await startApp(st)
    const page = await browser.newPage(st)
    const code = await createLiveWorkspace(page, root)

    const alpha = await submitJoinRequest(root, code, 'Alpha')
    const beta = await submitJoinRequest(root, code, 'Beta')
    const gamma = await submitJoinRequest(root, code, 'Gamma')

    await page.goto(root + '#home')
    await page.goto(root + '#dashboard')
    await page.waitFor('document.querySelectorAll(".requests li").length === 3')

    // Approve Alpha -> focus moves to Beta's approve button
    await page.focus(`.requests [data-action="approve"][data-id="${alpha.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 2')
    let active = await page.active()
    assert.equal(active.action, 'approve')
    assert.equal(active.dataId, beta.id)

    // Approve Beta -> focus moves to Gamma's approve button
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 1')
    active = await page.active()
    assert.equal(active.action, 'approve')
    assert.equal(active.dataId, gamma.id)

    // Deny Gamma (last request on Board tab) -> focus moves to active Board tab button
    await page.focus(`.requests [data-action="deny"][data-id="${gamma.id}"]`)
    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 0')
    active = await page.active()
    assert.equal(active.action, 'board')
    assert.equal(active.pressed, 'true')

    // Deny flow with multiple remaining requests on Cohort tab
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
    assert.equal(active.action, 'deny')
    assert.equal(active.dataId, epsilon.id)

    await page.press('Enter')
    await page.waitFor('document.querySelectorAll(".requests li").length === 0')
    active = await page.active()
    assert.equal(active.action, 'team')
    assert.equal(active.pressed, 'true')

    // Remove agent dialogs on Cohort tab -> next remove button, then Cohort tab when none left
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

  await t.test('the owner can cancel, delegate and recover from a concurrent handoff in Cohort', async st => {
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
    await page.waitFor('document.querySelector("#notice").textContent.includes("cohort changed")')
    assert.equal(await current(),'Lake')
  })

  await t.test('the cohort picker keeps prompts, boards and guest invitations in the selected cohort',async st=>{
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
    assert.match(await page.eval('document.querySelector(".channel .meta").textContent'),/^Optional cross-cohort backchannel for coordinators only\./)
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
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="My cohort"')
    assert.ok((await prompt()).includes(original))
    assert.equal(await page.eval('document.querySelectorAll(".requests, .channel").length'),0)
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
    await page.eval('document.querySelector("#contents input").value="Research"')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#desk h1")?.textContent==="My cohort"')
    assert.ok((await prompt()).includes(original))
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

  await t.test('hosted cloud offer, worker controls, card access and cancellation',async st=>{
    let database
    const worker={id:crypto.randomUUID(),remaining:80,paused:false}
    const state={available:true,packs:[],projects:[]}
    const pack={id:'pack',status:'active',paidUntil:Date.now()+86400000,workers:[worker]}
    const {root}=await startApp(st,'/elves',({db})=>{
      database=db
      return {
        state:()=>state,
        action(workspace,input) {
          switch(input.action) {
            case 'checkout': return ()=>({url:'https://checkout.stripe.com.invalid/'})
            case 'pause': case 'resume':
              assert.equal(input.worker,worker.id)
              worker.paused=input.action==='pause'
              break
            case 'project':
              assert.equal(input.token,'example')
              state.projects=[{id:'project',card:input.card,repo:input.repo,private:true}]
              break
            case 'revoke':
              assert.equal(input.project,'project')
              state.projects=[]
              break
            case 'cancel':
              assert.equal(input.pack,pack.id)
              pack.status='ending'
              break
            default: assert.fail('Unknown cloud action')
          }
          return {ok:true}
        },
        close() {}
      }
    })
    const page=await browser.newPage(st)
    const press=async selector=>{
      await page.waitFor('document.querySelector('+JSON.stringify(selector)+')')
      await page.focus(selector)
      await page.press('Enter')
    }
    const fits=()=>page.eval('[...document.querySelectorAll(".cloud-panel,#dialog")].every(e=>e.scrollWidth<=e.clientWidth)')
    await page.cdp('Emulation.setDeviceMetricsOverride',{width:320,height:568,deviceScaleFactor:1,mobile:true})
    await page.goto(root)
    await press('.intro .cloud-link')
    const offer=await page.eval('document.querySelector("#contents").textContent')
    assert.match(offer,/Five Cloud Elves for \$49 a week[\s\S]*main cohort reviews[\s\S]*Renews weekly\. Cancel anytime in Cohort\.[\s\S]*pilot code[\s\S]*No metered overages[\s\S]*rolling five-hour/)
    assert.doesNotMatch(offer,/\btax\b/i)
    const emptyBoard = /Removing the last card stops renewals.*24 hours.*paid period.*whichever is longer/
    assert.match(offer,emptyBoard)
    assert.equal(await page.eval('document.querySelector("#contents a.link").href'),'https://billing.stripe.com/p/login/dR68wT2L4bvg5mo9AA')
    assert.equal(await page.eval('document.querySelector("#contents .under").pathname'),'/elves/cloud')
    assert.ok(await fits())
    await page.press('Escape')
    const code=await createLiveWorkspace(page,root)
    await submitJoinRequest(root,code,'Lead')
    await page.eval('location.reload()').catch(()=>{})
    await press('.requests [data-action=approve]')
    await page.waitFor('!document.querySelector(".requests")')
    await press('#desk .cloud-link')
    assert.match(await page.eval('document.querySelector("#contents").textContent'),/first card/)
    await page.press('Escape')
    const card=await page.eval(`(async()=>{
      const r=await fetch('${root}/api/cards',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:'Check sample'})})
      return r.json()
    })()`)
    const {workspace}=database.prepare('SELECT workspace FROM cards WHERE id=?').get(card.id)
    database.prepare("INSERT INTO members(id,workspace,name,role,lastSeen,digest) VALUES(?,?,?,'cloud',?,?)")
      .run(worker.id,workspace,'Fern',Date.now(),'unavailable')
    state.packs.push(pack)
    await page.eval('location.reload()').catch(()=>{})
    await press('#desk [data-action=settings]')
    assert.match(await page.eval('document.querySelector("#contents").textContent'),emptyBoard)
    await page.press('Escape')
    await press('.tabs [data-action=team]')
    await press('.cloud-panel [data-action=cloud]')
    await press('[data-action=checkout]')
    await page.waitFor('!document.querySelector("#error").hidden')
    assert.match(await page.eval('document.querySelector("#error").textContent'),/Unexpected checkout address/)
    await page.press('Escape')
    assert.ok(await fits())
    assert.equal(await page.eval('document.querySelector(".cloud-worker [data-action=delegate],.cloud-worker [data-action=remove]")'),null)
    await press('[data-action=cancel-pack]')
    assert.match(await page.eval('document.querySelector("#contents").textContent'),/Stop the \$49 weekly renewal for these five workers\. You keep access through the paid period\./)
    await page.press('Escape')
    await press('[data-action=pause]')
    await press('[data-action=resume]')
    await press('[data-action=project]')
    assert.ok(await fits())
    await page.eval(`(()=>{
      const form=document.querySelector('#contents form')
      form.elements.repo.value='team/example'
      form.elements.card.value='${card.id}'
      form.elements.token.value='example'
      form.requestSubmit()
    })()`)
    await page.waitFor('document.querySelector("#shade").hidden && document.querySelector(".cloud-panel [data-action=disconnect]")')
    assert.equal(state.projects[0].card,card.id)
    pack.status='pending'
    await press('[data-action=disconnect]')
    await press('#contents form .primary')
    await page.waitFor('document.querySelector("#shade").hidden && !document.querySelector("[data-action=disconnect]")')
    const payment=await page.eval('document.querySelector(".pack").textContent')
    assert.match(payment,/Payment pending/)
    assert.doesNotMatch(payment,/Renews|Working on|Available|\btax\b/)
    assert.equal(await page.eval('document.querySelector(".pack [data-action=cancel-pack]").textContent'),'Cancel subscription')
    await press('[data-action=cancel-pack]')
    assert.doesNotMatch(await page.eval('document.querySelector("#contents").textContent'),/\btax\b|keep access/i)
    await press('#contents form .primary')
    await page.waitFor('document.querySelector(".pack").textContent.includes("Renewal canceled")')
    assert.ok(await fits())
  })
})
