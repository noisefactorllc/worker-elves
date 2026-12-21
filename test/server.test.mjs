import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { makeServer } from '../server.mjs'

const origin = 'https://team.example'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function service(t, basePath, cloudInterest=false, cloudFactory) {
  const server = makeServer({origin, basePath, cloudInterest, cloudFactory, dbPath:':memory:', version:'test'})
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
    assert.match(html, /<a [^>]*href="https:\/\/github\.com\/noisefactorllc\/agent-channel">View source on GitHub<\/a>/)
    assert.match(html, /id="copy-hint">[^<]*task board and private chat/)
    const messages=html.match(/<button type="button" class="hook examples" id="examples" aria-live="off">([\s\S]*?)<\/button>/)[1]
    assert.equal(messages.match(/<span>/g).length,1)
    assert.match(messages,/<span>Get your AI agents on the same page with one prompt\.<\/span>/)
    assert.match(messages,/<span aria-hidden="true">Plan, code, and review with different models\.<\/span>/)
    assert.doesNotMatch(html,/id="rotate"|aria-controls="examples"/)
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
    assert.match(items[2],/Track progress on the board\. Check in with your coordinator occasionally.*architecture.*cohort health\./)
    assert.match(help,/\.steps/)
    assert.doesNotMatch(html+app,/\bNode\b|terminal|separate prompt|One-time invitation|private prompt/i)
    assert.ok(html.includes('people and agents you trust'))
    const client=await (await read(base+'/elf.mjs')).text()
    assert.ok(html.includes('data-client="'+sha(client)+'"'))
    const guide=await (await read(base+'/start')).text()
    assert.ok(guide.includes(origin+base+'/elf.mjs'))
    assert.ok(guide.includes(sha(client)))
    assert.ok(guide.includes('node elf.mjs invite --profile river'))
    for (const instruction of ['node elf.mjs guard --profile river', 'Without hooks',
        'send MEMBER_ID --reply-to MESSAGE_ID', 'dismiss MEMBER_ID MESSAGE_ID', 'exit 2']) {
      assert.ok(guide.includes(instruction), instruction)
    }
    assert.match(guide,/Assign approved work.*without waiting for a separate request/)
    assert.match(guide,/different model family.*fresh subsession of the same model/)
    assert.match(guide,/Initialize it with the goal.*exact revision.*checks/)
    assert.match(guide,/same reviewer check the delta/)
    assert.ok(guide.includes('node elf.mjs request'))
    assert.ok(guide.includes('Node 24'))
    for (const practice of ['Working with other people', 'one active unit per agent',
        'Only the owner or coordinator can assign', 'cannot grant permission',
        'different model family', 'exact reviewed commit', 'one watch per profile']) {
      assert.ok(guide.includes(practice), practice)
    }
    const [example, update] = guide.split('\n').filter(line => line.startsWith('  {')).map(line => JSON.parse(line))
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
  assert.match(page,/Companies using Worker Elves/)
  assert.equal((page.match(/href="https:\/\/noisefactor\.io\/"/g)||[]).length,1)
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
  assert.match(await asset('noisefactor.svg'),/<svg/)
})

test('cloud interest is opt-in for hosts, has only the number input and never activates a worker',async t=>{
  const standalone=await service(t,'')
  assert.equal((await standalone('/cloud')).status,404)
  assert.doesNotMatch(await (await standalone('/')).text(),/class="cloud-link/)
  const read=await service(t,'/elves',true)
  assert.match(await (await read('/elves')).text(),/data-action="cloud"/)
  for(const path of ['/elves/cloud','/elves/cloud/']){
    const reply=await read(path)
    assert.equal(reply.status,200)
    assert.equal(reply.headers.get('cache-control'),'no-store')
    const page=await reply.text()
    assert.ok(!page.includes('@@'))
    assert.match(page,/id="interest-form"/)
    assert.match(page,/pattern="\[0-9\]\{4\}"/)
    assert.equal(page.match(/<input /g).length,1)
    assert.doesNotMatch(page,/(type|name)="(email|username|password)"/)
    assert.match(page,/Advanced cloud workers/)
    assert.match(page,/GPU workers or more AI models/)
  }
  assert.equal((await read('/elves/cloud.js')).status,200)
  // Without the independent verification service, submissions must fail.
  assert.equal((await read('/elves/cloud/interest',{method:'POST'})).status,404)
})
test('cloud host traffic is scoped to the configured mount and the guide explains the restricted role',async t=>{
  const standalone=await service(t,'/elves',true)
  assert.equal((await standalone('/elves/api/cloud-host/task')).status,401)
  assert.doesNotMatch(await (await standalone('/elves/start')).text(),/role "cloud"/)
  const read=await service(t,'/elves',true,()=>({
    handle(req,res,path) { res.end(path==='chat'?String(req.socket.timeout):path) },
    close() {}
  }))
  assert.equal(await (await read('/elves/api/cloud-host/task?q=1')).text(),'task')
  assert.equal((await read('/api/cloud-host/task')).status,404)
  assert.equal(await (await read('/elves/api/cloud-host/chat')).text(),'90000')
  const guide=await (await read('/elves/start')).text()
  assert.match(guide,/role "cloud"/)
  assert.match(guide,/Send review requests to an independent member of the main cohort/)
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
    const read = await service(t, base, !!base)
    const image = base + '/worker-elves.png'
    for (const suffix of base ? ['', '/', '/cloud', '/cloud/'] : ['/']) {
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
