import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

async function availablePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

test('百图草稿可恢复，静态发布版本和后续编辑隔离', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tripod-test-'))
  const port = await availablePort()
  const base = 'http://127.0.0.1:' + port
  const server = spawn(process.execPath, ['server.ts'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(root, 'drafts'), PUBLISH_DIR: path.join(root, 'output') },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let logs = ''
  server.stderr.on('data', chunk => { logs += chunk })
  const stopped = once(server, 'exit')
  t.after(async () => {
    server.kill()
    await stopped
    await rm(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) assert.fail(logs)
    try { if ((await fetch(base + '/api/journals')).ok) break } catch {}
    await delay(50)
  }

  async function json(url, init) {
    const response = await fetch(base + url, init)
    assert.ok(response.ok, await response.clone().text())
    return response.json()
  }
  const [sample] = await json('/api/journals')
  const example = await json('/api/journals/' + sample.id)
  assert.ok(example.chapters.length && example.cover)
  const journal = await json('/api/journals', { method: 'POST' })
  const api = '/api/journals/' + journal.id
  const save = () => json(api, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(journal)
  })

  // A short JPEG comment makes each uploaded photo distinct without changing the image dimensions.
  const source = await readFile('public/photos/annapurna.jpg')
  // An older client writes chapter blocks and has never seen the Markdown fields.
  delete journal.markdown
  delete journal.photos
  journal.cover = example.cover
  journal.title = '百图游记 <示例>'
  const blocks = []
  for (let i = 0; i < 100; i++) {
    const jpeg = Buffer.concat([source.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 3, i]), source.subarray(2)])
    const { src } = await json('/api/media', {
      method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: jpeg
    })
    blocks.push({ type: 'photo', photo: { ...example.cover, src, small: '', caption: '山间 ' + i } })
  }
  journal.chapters = [{ id: 'mountains', title: '徒步', blocks }]
  await save()
  assert.deepEqual((await json(api)).chapters, journal.chapters)
  const preview = await fetch(base + api + '/preview')
  assert.match(await preview.text(), /山间 99/)
  const published = await json(api + '/publish', { method: 'POST' })
  const url = new URL(published.url, base)
  const original = await (await fetch(url)).text()
  assert.match(original, /山间 99/)
  assert.ok((original.match(/loading=["']lazy["']/g) || []).length >= 100)
  assert.ok(!original.includes('百图游记 <示例>'))

  const pageFile = path.join(root, 'output', journal.id, 'index.html')
  assert.equal(await readFile(pageFile, 'utf8'), original)
  const images = [...original.matchAll(/<img\b[^>]*?\ssrc="([^"]+)"/gi)].map(match => match[1])
  assert.equal(new Set(images).size, 101)
  for (const src of images) {
    assert.ok(!src.startsWith('/') && !src.includes('://'))
    assert.ok((await stat(path.join(path.dirname(pageFile), src))).size > 0)
  }
  journal.title = '新版游记'
  await save()
  assert.equal(await (await fetch(url)).text(), original)
  const revised = await json(api + '/publish', { method: 'POST' })
  assert.equal(revised.url, published.url)
  assert.match(await (await fetch(url)).text(), /新版游记/)

  // Open the same 100-image journal in the new editor, edit it, and publish again.
  const migrated = await json(api)
  assert.equal(migrated.photos.length, 100)
  assert.match(migrated.markdown, /^## 徒步/m)
  journal.photos = migrated.photos
  journal.markdown = migrated.markdown + '\n\n## 尾声\n\n**日落**与归途。'
  await save()
  assert.equal((await json(api)).markdown, journal.markdown)
  assert.match(await (await fetch(base + api + '/preview')).text(), /<strong>日落<\/strong>/)
  assert.doesNotMatch(await (await fetch(url)).text(), /日落/)
  await json(api + '/publish', { method: 'POST' })
  const html = await (await fetch(url)).text()
  assert.match(html, /<strong>日落<\/strong>/)
  assert.ok((html.match(/loading=["']lazy["']/g) || []).length >= 100)

  // Standalone local video links must survive publication and support seeking.
  const clip = Buffer.from('range response fixture')
  await writeFile(path.join(root, 'drafts', 'media', 'trip.mp4'), clip)
  journal.markdown = '[旅途视频](/media/trip.mp4)'
  await save()
  await json(api + '/publish', { method: 'POST' })
  const videoPage = await (await fetch(url)).text()
  const videoPath = videoPage.match(/<video\b[^>]*src="([^"]+)"/)?.[1]
  assert.ok(videoPath?.startsWith('./assets/'))
  for (const location of [new URL('/media/trip.mp4', base), new URL(videoPath, url)]) {
    const part = await fetch(location, { headers: { Range: 'bytes=1-4' } })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-type'), 'video/mp4')
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), clip.subarray(1, 5))
  }
})
