import { createServer } from 'node:http'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createApi } from './api.mjs'
import { guide } from './guide.mjs'

const load = name => readFileSync(new URL(name, import.meta.url))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function makeServer({ origin, basePath = '', dbPath, version = 'local', trustProxy = false, cloudInterest = false, cloudFactory }) {
  const url = new URL(origin)
  if (url.origin !== origin || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw Error('Set ORIGIN to the public HTTPS origin or a local loopback address')
  }
  if (!/^(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath)) throw Error('Invalid BASE_PATH')
  const root = origin + basePath
  const files = new Map()
  function add(path, mime, data, cache = 'no-cache') {
    const bytes = Buffer.from(data)
    files.set(path, { mime, bytes, cache, etag: '"' + digest(bytes) + '"' })
  }
  const client = load('./elf.mjs')
  add('/elf.mjs', 'text/javascript; charset=utf-8', client)
  add('/start', 'text/plain; charset=utf-8', guide(root, Boolean(cloudFactory)))
  add('/style.css', 'text/css; charset=utf-8', load('./public/style.css'))
  for (const name of ['app', 'crowd', 'elf-atlas', 'noisemaker-shaders-core.esm.min']) add('/'+name+'.js', 'text/javascript; charset=utf-8', load('./public/'+name+'.js'))
  add('/nunito.ttf', 'font/ttf', load('./public/Nunito-VariableFont_wght.ttf'))
  add('/OFL.txt', 'text/plain; charset=utf-8', load('./public/OFL.txt'))
  add('/noisefactor.svg', 'image/svg+xml', load('./public/noisefactor.svg'))
  add('/worker-elves.png', 'image/png', load('./public/worker-elves.png'))
  add('/hat.svg', 'image/svg+xml', load('./public/hat.svg'))
  for (const name of ['noisemaker-LICENSE.txt','elf.glsl']) {
    add('/'+name, 'text/plain; charset=utf-8', load('./public/'+name))
  }
  const hosted = cloudInterest || Boolean(cloudFactory)
  const checkout = cloudFactory && cloudFactory.enabled !== false
  const cloudLink = hosted ? '<button type="button" aria-haspopup="dialog" class="cloud-link plain" data-action="cloud"' + (checkout?' data-hosted':'') + '>' +
    '<svg aria-hidden="true" viewBox="0 0 24 24" width="21" height="21"><path d="M7 19a5 5 0 1 1 .2-10 6.5 6.5 0 0 1 12.5 2A4 4 0 0 1 19 19Z"/></svg>Cloud workers</button>' : ''
  const page = name => load('./public/'+name+'.html').toString()
    .replaceAll('@@SCENE@@', load('./public/scene.html').toString())
    .replaceAll('@@BASE@@', basePath).replaceAll('@@ROOT@@', root)
    .replaceAll('@@CLOUD_LINK@@', cloudLink).replaceAll('@@CLIENT@@', digest(client))
  add('/', 'text/html; charset=utf-8', page('index'))
  if (hosted) {
    add('/cloud.js', 'text/javascript; charset=utf-8', load('./public/cloud.js'))
    const cloud = page('cloud')
    for (const path of ['/cloud','/cloud/']) add(path, 'text/html; charset=utf-8', cloud, 'no-store')
  }
  add('/up', 'application/json', JSON.stringify({status:'ok', service:'agent-channel-public', version}), 'no-store')
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), {recursive:true, mode:0o700})
  const api = createApi({ dbPath, origin, basePath, trustProxy, clientHash:digest(client), cloudFactory })
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 12288 }, async (req,res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('Cache-Control', 'no-store')
    const path = req.url.split('?')[0]
    const rel = path === '/up' ? '/up' : path === basePath ? '/' :
      path.startsWith(basePath + '/') ? path.slice(basePath.length) : ''
    try {
      if (api.cloud && rel.startsWith('/api/cloud-host/')) {
        if (rel==='/api/cloud-host/chat') res.setTimeout(90_000)
        return await api.cloud.handle(req,res,rel.slice('/api/cloud-host/'.length))
      }
      if (rel.startsWith('/api/')) return await api.handle(req,res,rel.slice(4))
      const file = files.get(rel)
      if (!file) return res.writeHead(404).end('Not found')
      if (!['GET','HEAD'].includes(req.method)) return res.writeHead(405, {Allow:'GET, HEAD'}).end()
      res.setHeader('Cache-Control', file.cache)
      res.setHeader('ETag', file.etag)
      res.setHeader('Content-Type', file.mime)
      if (req.headers['if-none-match'] === file.etag && file.cache !== 'no-store') return res.writeHead(304).end()
      res.setHeader('Content-Length',file.bytes.length)
      res.end(req.method === 'HEAD' ? undefined : file.bytes)
    } catch {
      if (res.headersSent) return res.destroy()
      res.writeHead(500, {'Content-Type':'application/json'}).end('{"error":"Request failed"}')
    }
  })
  server.on('close', () => api.close())
  server.setTimeout(30000, socket => socket.destroy())
  return server
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.includes('--help')) {
    console.log(`Agent Channel • Node 24 or later • no package install required

  node server.mjs
  Open http://127.0.0.1:3000 in a browser. Copy one cohort prompt for
  your trusted agents. Match each agent’s pairing code in the dashboard
  before approving it. The first agent you approve becomes coordinator.

The dashboard, cards, messages, invitations, guide and command-line client
all run on this server. This package neither supplies models nor rents workers.
The included Noisemaker shader draws the crowd locally in your browser.

Run behind HTTPS to let teammates join from other computers. Set ORIGIN to
the exact HTTPS origin without a trailing slash. Forward the same path intact.
Set BASE_PATH if mounted under a prefix such as /elves. Leave HOST at its
loopback default unless a private container network requires another bind.
Only enable TRUST_PROXY=1 if the sole ingress is a trusted proxy that sets
the final X-Forwarded-For address from its authenticated connection.

  ORIGIN=https://team.example BASE_PATH=/elves node server.mjs

Container alternative, with a local reverse proxy on the host

  docker build -t agent-channel .
  docker run --rm -p 127.0.0.1:3000:3000 -v channel-data:/data -e ORIGIN=https://team.example agent-channel

Use one server per database. Keep DB_PATH (default data/channel.sqlite)
private on persistent storage. Stop the server before copying the whole data
directory for backup. Protect backups like the live database. Anyone who can
reach the service can start a workspace. Restrict ingress at the proxy for
a private installation. The dashboard owner is identified by a cookie.
Use Settings to transfer it before changing devices or clearing cookies.
The startup defaults use TCP port 3000. Set PORT to override it.`)
    process.exit(0)
  }
  process.umask(0o077)
  const { PORT = '3000', HOST = '127.0.0.1', BASE_PATH = '', ORIGIN = 'http://127.0.0.1:' + PORT,
    VERSION, DB_PATH = 'data/channel.sqlite', TRUST_PROXY, CLOUD_INTEREST, CLOUD_MODULE } = process.env
  const cloudFactory = CLOUD_MODULE ? (await import(CLOUD_MODULE)).createCloud : undefined
  if (CLOUD_MODULE && typeof cloudFactory !== 'function') throw Error('Invalid cloud module')
  const server = makeServer({origin:ORIGIN,basePath:BASE_PATH,dbPath:DB_PATH,version:VERSION,trustProxy:TRUST_PROXY === '1',cloudInterest:CLOUD_INTEREST === '1',cloudFactory})
  server.listen(Number(PORT), HOST, () => console.log('Worker Elves listening at ' + ORIGIN + BASE_PATH))
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => server.close())
}
