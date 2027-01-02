import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { applyLandingBlocks, makeServer } from '../server.mjs'

const origin = 'https://team.example'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function service(t, basePath, cloudFactory) {
  const server = makeServer({origin, basePath, cloudFactory, dbPath:':memory:', version:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, opts) => fetch('http://127.0.0.1:'+server.address().port+path,{redirect:'error', ...opts})
}
test('landing and guide bind the client and assets to this mount',async t=>{
  for(const base of ['', '/elves']) {
    const read=await service(t,base)
    for (const path of new Set(['/up',base+'/up'])) {
      const up=await read(path)
      assert.deepEqual(await up.json(), {status:'ok',service:'agent-channel-public',version:'test'})
    }
    const page=await read(base+'/')
    assert.equal(page.status,200)
    assert.equal(page.headers.get('set-cookie'),null)
    assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/)
    const html=await page.text()
    assert.equal(await (await read(base)).text(),html)
    assert.ok(!html.includes('@@'))
    assert.ok(html.includes('Copy prompt'))
    assert.match(html, /<a [^>]*href="https:\/\/github\.com\/noisefactorllc\/worker-elves">View source on GitHub<\/a>/)
    const hint=html.match(/id="copy-hint">([\s\S]*?)<\/p>/)[1]
    assert.deepEqual(hint.split('<br>').map(line=>line.replace(/<\/?span>/g,'').trim()), [
      'Worker Elves is a private chat and task board for your coding agents.',
      'Connect your agents with one prompt.'
    ])
    assert.match(html,/<p class="hook">Get your AI agents on the same page with one prompt\.<\/p>/)
    assert.doesNotMatch(html,/id="examples"|id="rotate"|aria-controls="examples"/)
    const app=await (await read(base+'/app.js')).text()
    const help=app.slice(app.indexOf('function explain()'),app.indexOf('function promptFor('))
    const steps=html.match(/<ol class="steps"[^>]*>([\s\S]*?)<\/ol>/)?.[1]
    assert.ok(steps,'show the steps on the landing page before any interaction')
    const items=[...steps.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match=>match[1])
    assert.equal(items.length,3)
    assert.match(items[0],/Paste it into a trusted coding agent\./)
    assert.match(items[0],/same prompt/)
    assert.match(items[1],/pairing code/)
    assert.ok(items[1].includes('The first agent you approve becomes your coordinator.'))
    assert.match(items[2],/coordinator assigns work.*independent review.*different model when available/)
    assert.match(items[2],/Track progress on the board\. Check in with your coordinator occasionally.*architecture.*workshop health\./)
    assert.match(help,/\.steps/)
    assert.doesNotMatch(html+app,/\bNode\b|terminal|separate prompt|One-time invitation|private prompt/i)
    assert.ok(html.includes('people and agents you trust'))
    const client=await (await read(base+'/elf.mjs')).text()
    const hooks=await (await read(base+'/elf-hooks.mjs')).text()
    assert.ok(html.includes('data-client="'+sha(client)+'"'))
    const guide=await (await read(base+'/start')).text()
    assert.ok(guide.includes(origin+base+'/elf.mjs'))
    assert.ok(guide.includes(sha(client)))
    assert.ok(guide.includes(origin+base+'/elf-hooks.mjs'))
    assert.ok(guide.includes(sha(hooks)))
    assert.ok(guide.includes('node elf.mjs invite --profile river'))
    assert.ok(guide.includes('node elf.mjs search QUERY'))
    for (const instruction of ['node elf.mjs guard --profile river', 'Without hooks',
        'send MEMBER_ID --reply-to MESSAGE_ID', 'dismiss MEMBER_ID MESSAGE_ID', 'exit 2']) {
      assert.ok(guide.includes(instruction), instruction)
    }
    assert.match(guide,/Assign approved work.*without waiting for a separate request/)
    assert.match(guide,/different model family.*fresh subsession of the same model/)
    assert.match(guide,/Initialize it with the goal.*exact revision.*checks/)
    assert.match(guide,/same reviewer check the delta/)
    assert.match(guide,/Finish only the work already underway.*independent review, commit and push when authorized.*verify delivery/)
    assert.match(guide,/rotation.cards lists the assignments you may finish/)
    assert.match(guide,/Take no new tasks until the owner allows work again/)
    assert.ok(guide.includes('node elf.mjs request'))
    assert.ok(guide.includes('Node 24'))
    assert.match(guide, /short activity note.*server timestamp.*meaningful changes/)
    for (const practice of ['Working with other people', 'one active unit per agent',
        'Only the owner or coordinator can assign', 'cannot grant permission',
        'different model family', 'exact reviewed commit', 'one watch per profile',
        'needs no review when the author\'s own checks pass, unless the card requires one',
        'Give each reviewer the exact revision, the difference, the acceptance criteria and the commands to repeat, not your conclusion',
        'Do not tell a teammate to hold a delivery. Set an order only when one change needs the other',
        'If a send gives no clear result, run read and look for your message before you send it again',
        'Never commit, discard, stash or reformat another agent\'s uncommitted work. Leave your checkouts clean',
        'Keep earlier failures and attempts in the new text',
        'Record the decision on the card in the owner\'s exact words',
        'tell them right away and give them their next card']) {
      assert.ok(guide.includes(practice), practice)
    }
    const [plan, example, update] = guide.split('\n').filter(line => line.startsWith('  {')).map(line => JSON.parse(line))
    assert.ok(plan.workspaceId && plan.generation && plan.requestId)
    assert.ok(plan.skills[0].id && plan.skills[0].revision)
    assert.ok(plan.cards.every(card => card.key && card.title))
    assert.deepEqual(plan.cards[1].dependsOn, ['@' + plan.cards[0].key])
    assert.ok(example.title && example.description)
    assert.deepEqual(update,{revision:1,status:'working'})
    for (const path of ['/app.js','/crowd.js','/style.css','/hat.svg','/nunito.ttf','/OFL.txt']) {
      const reply=await read(base+path)
      assert.equal(reply.status,200)
      assert.ok((await reply.arrayBuffer()).byteLength>0)
      const cached=await read(base+path,{headers:{'if-none-match':reply.headers.get('etag')}})
      assert.equal(cached.status,304)
    }
    for(const path of ['/api.mjs','/server.mjs','/data/channel.sqlite','/.env','/.git/config']) {
      assert.equal((await read(base+path)).status,404)
    }
    assert.equal((await read(base+'/app.js',{method:'POST'})).status,405)
    if (base) assert.equal((await read('/api/state')).status,404)
  }
})

test('the same-origin shader and its runtime ship with the landing page and board',async t=>{
  const read=await service(t,'/elves')
  const page=await (await read('/elves')).text()
  assert.doesNotMatch(page,/data-art|\.webp/)
  const asset=async name=>{
    const reply=await read('/elves/'+name)
    assert.equal(reply.status,200)
    return reply.text()
  }
  assert.match(await asset('crowd.js'),/crypto\.getRandomValues/)
  assert.match(await asset('elf-atlas.js'),/registerPortableEffect/)
  assert.match(await asset('elf.glsl'),/^#version 300 es/)
  const file='noisemaker-shaders-core.esm.min.js'
  const source=JSON.parse(await readFile(new URL('../public/noisemaker-source.json',import.meta.url),'utf8'))
  assert.equal(source.version,'1.5.46')
  assert.equal(source.url,'https://shaders.noisedeck.app/'+source.version+'/'+file)
  assert.equal(source.sha256,'736c18a0a75e38116c762ff7696a00c31642eea3dec67796d89bc16978ed481a')
  const core=await read('/elves/'+file)
  assert.equal(core.status,200)
  assert.equal(sha(new Uint8Array(await core.arrayBuffer())),source.sha256)
  const atlas=await asset('elf-atlas.js')
  assert.ok(atlas.includes(source.url) && atlas.includes(source.sha256))
  assert.match(await asset('noisemaker-LICENSE.txt'),/MIT License/)
  assert.equal((await read('/elves/noisefactor.svg')).status,404)
})

test('standalone installs serve only the local dashboard, assets and instructions',async t=>{
  for (const base of ['', '/elves']) {
    const read=await service(t,base)
    for (const path of ['/cloud','/cloud/','/cloud.js','/extension.js','/noisefactor.svg']) {
      assert.equal((await read(base+path)).status,404)
    }
    for (const path of ['/','/app.js','/style.css','/start','/elf.mjs']) {
      const reply=await read(base+path)
      assert.equal(reply.status,200)
      const body=await reply.text()
      assert.doesNotMatch(body,/cloud[- ](?:workers?|panel|link|page)|stripe\.com|data-extension[ >]|cancel subscription|role "cloud"|<iframe|@@/i)
      assert.doesNotMatch(body,/Noise Factor|noisefactor\.io|Companies using|free to form/i)
      assert.doesNotMatch(reply.headers.get('content-security-policy'),/frame-src/)
    }
    const created=await read(base+'/api/workspace',{method:'POST',headers:{origin,'Content-Type':'application/json'},body:'{}'})
    assert.equal(created.status,201)
    assert.ok(!('cloud' in await created.json()))
    const cookie=created.headers.get('set-cookie').split(';')[0]
    const state=await read(base+'/api/state',{headers:{cookie}})
    assert.equal(state.status,200)
    assert.ok(!('cloud' in await state.json()))
    const post=await read(base+'/api/cloud',{method:'POST',headers:{origin,cookie,'Content-Type':'application/json'},body:'{}'})
    assert.equal(post.status,404)
  }
})

test('optional host traffic is scoped to the configured mount',async t=>{
  const standalone=await service(t,'/elves')
  assert.equal((await standalone('/elves/api/cloud-host/task')).status,401)
  const read=await service(t,'/elves',()=>({
    handle(req,res,path) { res.end(path==='chat'?String(req.socket.timeout):path) },
    close() {}
  }))
  assert.equal(await (await read('/elves/api/cloud-host/task?q=1')).text(),'task')
  assert.equal((await read('/api/cloud-host/task')).status,404)
  assert.equal(await (await read('/elves/api/cloud-host/chat')).text(),'90000')
})

test('browser access is isolated to the mount and is never cached',async t=>{
  const read=await service(t,'/elves')
  const post=(path,data,cookie,from=origin)=>read('/elves/api/'+path,{
    method:'POST',headers:{origin:from,'Content-Type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(data)
  })
  const opened=await post('workspace',{})
  assert.equal(opened.status,201)
  assert.match(opened.headers.get('cache-control'),/no-store/)
  const cookie=opened.headers.get('set-cookie')
  for(const flag of ['HttpOnly','Path=/elves','Secure','SameSite=Strict']) assert.ok(cookie.includes(flag))
  const owner=cookie.split(';')[0]
  assert.equal((await post('cards',{title:'A'},owner,'https://elsewhere.example')).status,403)
  assert.equal((await post('cards',{title:'A'},owner)).status,201)
  const second=await post('workspace',{})
  assert.deepEqual((await second.json()).cards,[])
  assert.equal((await read('/elves/api/state')).status,401)
  const state=await read('/elves/api/state',{headers:{cookie:owner}})
  assert.equal((await state.json()).cards[0].title,'A')
})
test('reject insecure published origins and invalid mount points before opening storage',()=>{
  const config={origin,dbPath:':memory:'}
  assert.throws(()=>makeServer({...config,origin:'http://team.example'}))
  assert.throws(()=>makeServer({...config,basePath:'/a/../b'}))
})

test('link previews use the public mount and the same complete image without scripts or cookies', async t => {
  const png = await readFile(new URL('../public/worker-elves.png', import.meta.url))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 1200)
  assert.equal(png.readUInt32BE(20), 630)
  for (const base of ['', '/elves']) {
    const read = await service(t, base)
    const image = base + '/worker-elves.png'
    for (const suffix of base ? ['', '/'] : ['/']) {
      const page = await (await read(base + suffix)).text()
      const meta = Object.fromEntries([...page.matchAll(/<meta (?:property|name)="([^"]+)" content="([^"]*)">/g)]
        .map(([,key,value]) => [key,value]))
      assert.equal(meta['og:title'], page.match(/<title>([^<]+)<\/title>/)[1])
      assert.ok(meta['og:description'])
      assert.equal(meta['og:url'], origin + base + suffix.replace(/\/$/, ''))
      assert.equal(meta['og:image'], origin + image)
      assert.equal(meta['og:image:type'], 'image/png')
      assert.equal(meta['og:image:width'], '1200')
      assert.equal(meta['og:image:height'], '630')
      assert.match(meta['og:image:alt'], /Worker Elves/)
      assert.equal(meta['twitter:card'], 'summary_large_image')
      for (const field of ['image','image:alt','description','title']) {
        assert.equal(meta['twitter:' + field], meta['og:' + field])
      }
    }
    const reply = await read(image)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers.get('content-type'), 'image/png')
    assert.equal(reply.headers.get('set-cookie'), null)
    assert.equal(sha(Buffer.from(await reply.arrayBuffer())), sha(png))
    const head = await read(image, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), png.length)
    assert.equal((await head.arrayBuffer()).byteLength, 0)
    assert.equal((await read(image, {headers:{'if-none-match':reply.headers.get('etag')}})).status, 304)
  }
})

test('an installed client extension is covered by both digest checks',async t=>{
  const factory=()=>({close(){}})
  factory.client='\nfunction serviceCommand() {}\n'
  factory.presentation=()=>({
    connect:'https://service.example',
    frame:'https://player.example/embed',
    video:'<figure>Installed video</figure>',
    hook:'<p class="hook">Hosted hook</p>',
    hint:'<p class="hint" id="copy-hint">Hosted hint</p>',
    footer:'<footer class="hosted-footer">Hosted footer</footer>',
  })
  const read=await service(t,'/elves',factory)
  const body=await (await read('/elves/elf.mjs')).text()
  assert.ok(body.endsWith(factory.client))
  assert.ok((await (await read('/elves/start')).text()).includes(sha(body)))
  const landing=await read('/elves/')
  assert.match(landing.headers.get('content-security-policy'),/connect-src 'self' https:\/\/service.example;/)
  assert.match(landing.headers.get('content-security-policy'),/; frame-src https:\/\/player.example;/)
  const home=await landing.text()
  assert.ok(home.includes(sha(body)))
  assert.ok(!home.includes('@@'))
  assert.match(home,/<p class="hook">Hosted hook<\/p>/)
  assert.match(home,/<p class="hint" id="copy-hint">Hosted hint<\/p>/)
  assert.match(home,/<h2 id="how-title">[\s\S]*<\/section>\s*<figure>Installed video<\/figure>\s*<footer class="hosted-footer">Hosted footer<\/footer>/)
})

test('landing template block markers fail startup when missing, duplicated, or misordered',async()=>{
  const valid=await readFile(new URL('../public/index.html',import.meta.url),'utf8')
  assert.ok(!applyLandingBlocks(valid).includes('<!--@@'))
  for (const tag of ['HOOK','HINT','FOOTER']) {
    const open=`<!--@@${tag}@@-->`, close=`<!--@@/${tag}@@-->`
    assert.throws(()=>applyLandingBlocks(valid.replace(open,'')),/Landing template must contain exactly one/)
    assert.throws(()=>applyLandingBlocks(valid.replace(close,'')),/Landing template must contain exactly one/)
    assert.throws(()=>applyLandingBlocks(valid.replace(open,open+open)),/Landing template must contain exactly one/)
    assert.throws(()=>applyLandingBlocks(valid.replace(close,close+close)),/Landing template must contain exactly one/)
    const swapped=valid.replace(open,'__TMP__').replace(close,open).replace('__TMP__',close)
    assert.throws(()=>applyLandingBlocks(swapped),/Landing template must contain exactly one/)
  }
})

test('the health check fails while the database file cannot be read, and recovers',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'up-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const dbPath=join(dir,'channel.sqlite')
  const server=makeServer({origin,basePath:'/elves',dbPath,version:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const up=async(expected,status)=>{
    for (const path of ['/up','/elves/up']) {
      const reply=await fetch('http://127.0.0.1:'+server.address().port+path)
      assert.equal(reply.status,expected)
      assert.equal(reply.headers.get('cache-control'),'no-store')
      assert.deepEqual(await reply.json(),{status,service:'agent-channel-public',version:'test'})
    }
  }
  await up(200,'ok')
  // The server stays up with its own connection open in each of these cases.
  await rename(dbPath,dbPath+'.away')
  await up(503,'error')
  const log=await readFile(dbPath+'-wal')
  await writeFile(dbPath,'')
  await up(503,'error')
  assert.deepEqual(await readFile(dbPath+'-wal'),log,'keep the log that can hold the newest writes')
  await rm(dbPath)
  await rename(dbPath+'.away',dbPath)
  await up(200,'ok')
  // Move the log into the file first. Until then the log holds the header that readers use.
  const flush=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite'
    const db=new DatabaseSync(process.argv[1])
    process.exit(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy)`,dbPath],{encoding:'utf8',timeout:10000})
  assert.equal(flush.status,0,flush.stderr)
  // Damage the header from another process. Closing the file in this one would drop SQLite's locks.
  const swap=hex=>{
    const run=spawnSync(process.execPath,['-e',`
      const fs=require('node:fs'),file=fs.openSync(process.argv[1],'r+'),old=Buffer.alloc(16)
      fs.readSync(file,old,0,16,0)
      fs.writeSync(file,Buffer.from(process.argv[2],'hex'),0,16,0)
      process.stdout.write(old.toString('hex'))`,dbPath,hex],{encoding:'utf8',timeout:10000})
    assert.equal(run.status,0,run.stderr)
    return run.stdout
  }
  const copy=spawnSync('cp',[dbPath,dbPath+'.copy'],{timeout:10000})
  assert.equal(copy.status,0)
  const header=swap('ff'.repeat(16))
  // Repair it even after a failure. The server cannot close on a damaged file.
  try { await up(503,'error') } finally { swap(header) }
  await up(200,'ok')
  // Empty the same file in place, then put its bytes back.
  const bytes=await readFile(dbPath+'.copy')
  const fill=data=>{
    const run=spawnSync(process.execPath,['-e',`
      const fs=require('node:fs'),file=fs.openSync(process.argv[1],'r+')
      fs.ftruncateSync(file,0)
      fs.writeSync(file,fs.readFileSync(0))`,dbPath],{input:data,timeout:10000})
    assert.equal(run.status,0,String(run.stderr))
  }
  fill('')
  try { await up(503,'error') } finally { fill(bytes) }
  await up(200,'ok')
})
test('startup rejects a PORT outside 1-65535 before touching the database',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'elves-port-'))
  const dbPath=join(dir,'data','channel.sqlite')
  const start=(PORT,ORIGIN='http://127.0.0.1:'+PORT)=>spawnSync(process.execPath,
    [fileURLToPath(new URL('../server.mjs',import.meta.url))],
    {env:{...process.env,PORT,ORIGIN,BASE_PATH:'',DB_PATH:dbPath,CLOUD_MODULE:''},encoding:'utf8',timeout:20000})
  for(const bad of ['0','65536','abc','',' 3000','1e3','-1','080']) {
    const run=start(bad)
    assert.equal(run.status,1,'PORT='+JSON.stringify(bad))
    assert.match(run.stderr,/^Invalid PORT: expected an integer from 1 to 65535/)
    assert.equal(existsSync(join(dir,'data')),false,'no database for PORT='+JSON.stringify(bad))
  }
  // An explicitly empty ORIGIN must still fail startup instead of falling back to loopback.
  const empty=start('3000','')
  assert.equal(empty.status,1)
  assert.match(empty.stderr,/ERR_INVALID_URL/)
  assert.equal(existsSync(join(dir,'data')),false)
  await rm(dir,{recursive:true,force:true})
})

test('conditional requests honour RFC 9110 lists, weak tags and wildcards',async t=>{
  const read=await service(t,'')
  const asset=await read('/style.css')
  assert.equal(asset.status,200)
  const etag=asset.headers.get('etag')
  for(const header of [etag,'W/'+etag,'"nope", '+etag,etag+', W/"other"','*',' * ']) {
    assert.equal((await read('/style.css',{headers:{'if-none-match':header}})).status,304,header)
  }
  // Commas inside quotes are part of the tag, and "*" alone is the only wildcard.
  for(const header of ['"a,*,b"','W/"a,*,b"','"other", *','"nope"','W/"nope"','*, "a"','*,' ]) {
    assert.equal((await read('/style.css',{headers:{'if-none-match':header}})).status,200,header)
  }
  const up=await read('/up')
  assert.equal(up.headers.get('cache-control'),'no-store')
  for(const header of [up.headers.get('etag'),'*']) {
    assert.equal((await read('/up',{headers:{'if-none-match':header}})).status,200,header)
  }
})

test('48 scoped __Secure- owner cookies fit inside maxHeaderSize and authenticate state',async t=>{
  const read=await service(t,'/elves')
  const created=await read('/elves/api/workspace',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})
  assert.equal(created.status,201)
  const active=created.headers.get('set-cookie').split(';')[0]
  assert.match(active,/^__Secure-channel_owner_[0-9a-f]{16}=[A-Za-z0-9_-]{43}$/)
  const extra=Array.from({length:47},()=>{
    const token=randomBytes(32).toString('base64url')
    return '__Secure-channel_owner_'+sha(token).slice(0,16)+'='+token
  })
  const full=await read('/elves/api/state',{headers:{Cookie:[...extra,active].join('; ')}})
  assert.equal(full.status,200)
  const overToken=randomBytes(32).toString('base64url')
  const over=await read('/elves/api/state',{headers:{Cookie:[...extra,active,'__Secure-channel_owner_'+sha(overToken).slice(0,16)+'='+overToken].join('; ')}})
  assert.equal(over.status,400)
})

test('server.close wakes held watch long-polls immediately instead of delaying shutdown',async()=>{
  const server=makeServer({origin,basePath:'/elves',dbPath:':memory:',version:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port+'/elves/api'
  const created=await fetch(base+'/workspace',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})
  const cookie=created.headers.get('set-cookie').split(';')[0]
  const pair=await (await fetch(base+'/pairing',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:'{}'})).json()
  const token=randomBytes(32).toString('base64url')
  const req=await (await fetch(base+'/requests',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({ host: 'studio-2', harness: 'Terminal',name:'Lead',code:pair.code})})).json()
  assert.equal((await fetch(base+'/requests/'+req.id,{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({role:'coordinator',verification:req.verification})})).status,200)

  const started=Date.now()
  const held=fetch(base+'/messages?watch=1&after=0&wait=10000',{headers:{Authorization:'Bearer '+token}})
  await new Promise(r=>setTimeout(r,50))
  const closing=new Promise(resolve=>server.close(resolve))
  const [resp]=await Promise.all([held,closing])
  assert.equal(resp.status,200)
  assert.ok(Date.now()-started<2000,'server.close should wake held long-polls immediately')
})

test('server.close drains queued accept-backlog connections before closing the listening socket and handles double close',async()=>{
  const server=makeServer({origin,basePath:'/elves',dbPath:':memory:',version:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const {port}=server.address()

  const clientScript=`
    import net from 'node:net'
    const port = Number(process.argv[1]), origin = process.argv[2]
    const bodies = ['{"name":"small-post!"}', '{"ok":true}']
    const send = body => new Promise(resolve => {
      const sock = net.connect(port, '127.0.0.1')
      const chunks = []
      let err = null
      sock.on('connect', () => {
        sock.write(
          'POST /elves/api/none HTTP/1.1\\r\\n' +
          'Host: 127.0.0.1\\r\\n' +
          'Origin: ' + origin + '\\r\\n' +
          'Content-Type: application/json\\r\\n' +
          'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n' +
          'Connection: close\\r\\n\\r\\n' +
          body
        )
      })
      sock.on('data', d => chunks.push(d))
      sock.on('error', e => { err = e.code })
      sock.on('close', () => resolve({ bytes: Buffer.byteLength(body), err, head: Buffer.concat(chunks).toString('utf8').split('\\r\\n')[0] || '' }))
    })
    process.stdout.write('ready\\n')
    setTimeout(async () => {
      const results = await Promise.all(bodies.map(send))
      process.stdout.write(JSON.stringify(results) + '\\n')
    }, 20)
  `
  const child=spawn(process.execPath,['--input-type=module','-e',clientScript,String(port),origin],{stdio:['ignore','pipe','pipe']})
  let out='',errOut=''
  child.stderr.on('data',d=>{ errOut+=d })
  const ready=new Promise((resolve,reject)=>{
    child.stdout.on('data',d=>{
      out+=d
      if(out.includes('ready\n'))resolve()
    })
    child.once('error',reject)
    child.once('exit',code=>{ if(!out.includes('ready\n'))reject(Error('client exited '+code+': '+errOut)) })
  })
  const finished=new Promise((resolve,reject)=>{
    child.once('error',reject)
    child.once('close',code=>code===0?resolve():reject(Error('client failed '+code+': '+errOut)))
  })
  await ready

  // Block the event loop for 200 ms so both child TCP connections land in the kernel accept queue before close().
  const until=Date.now()+200
  while(Date.now()<until){}

  let closeCount=0
  const closed=new Promise(resolve=>server.close(()=>{ closeCount++; resolve() }))
  await Promise.all([closed,finished])
  assert.equal(closeCount,1,'close callback must fire once')
  const line=out.trim().split('\n').pop()
  const results=JSON.parse(line)
  assert.equal(results.length,2)
  for (const res of results) {
    assert.equal(res.err,null,`queued ${res.bytes}B POST must not reset`)
    assert.equal(res.head,'HTTP/1.1 401 Unauthorized',`queued ${res.bytes}B POST must receive full HTTP reply`)
  }

  // Calling close() twice must not close twice or throw; both callbacks fire once.
  const second=makeServer({origin,basePath:'/elves',dbPath:':memory:',version:'test'})
  second.listen(0,'127.0.0.1')
  await once(second,'listening')
  let c1=0,c2=0
  const p1=new Promise(resolve=>second.close(()=>{ c1++; resolve() }))
  const p2=new Promise(resolve=>second.close(()=>{ c2++; resolve() }))
  await Promise.all([p1,p2])
  assert.equal(c1,1)
  assert.equal(c2,1)
})
