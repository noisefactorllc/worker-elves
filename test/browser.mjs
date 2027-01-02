import assert from 'node:assert/strict'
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

export async function startApp(t, basePath = '/elves', cloudFactory, dbPath = ':memory:') {
  for (let attempt = 0; attempt < 5; attempt++) {
    const probe = createNetServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const { port } = probe.address()
    await new Promise(resolve => probe.close(resolve))
    const origin = 'http://127.0.0.1:' + port
    const server = makeServer({ origin, basePath, cloudFactory, dbPath, version: 'test' })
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

export async function launchBrowser(t) {
  const chrome = findChrome()
  const profile = await mkdtemp(join(tmpdir(), 'worker-elves-ui-'))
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
    async newPage(subtest, { browserContextId: existingContextId } = {}) {
      const createdContext = !existingContextId
      const browserContextId = existingContextId || (await send('Target.createBrowserContext')).browserContextId
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Runtime.enable', {}, sessionId)
      subtest.after(async () => {
        try { await send('Target.closeTarget', { targetId }) } catch {}
        if (createdContext) {
          try { await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
        }
      })
      const page = {
        browserContextId,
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
            Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
            ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
            ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
            Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
            End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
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

export async function createLiveWorkspace(page, root) {
  await page.goto(root)
  // The button is in the HTML before the module finishes loading its extension and binds clicks.
  await page.eval(`import(document.querySelector('script[src$="/app.js"]').src).then(() => true)`)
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

export async function submitJoinRequest(root, code, name, bearer = randomBytes(32).toString('base64url'), identity = {}) {
  const res = await fetch(root + '/api/requests', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'studio-2', harness: 'Terminal', ...identity, name, code }),
  })
  assert.equal(res.status, 201)
  return res.json()
}
