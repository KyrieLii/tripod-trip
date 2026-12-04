import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { publishJournal, renderJournal } from './publish.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
const publicDir = join(root, 'public')
const dataDir = resolve(process.env.DATA_DIR || join(root, 'data'))
const journalDir = join(dataDir, 'journals')
const mediaDir = join(dataDir, 'media')
const publishDir = resolve(process.env.PUBLISH_DIR || join(root, 'published'))
const maxDraft = 4 * 1024 * 1024
const maxImage = 16 * 1024 * 1024
const idPattern = '[A-Za-z0-9][A-Za-z0-9_-]{0,79}'
const validId = new RegExp(`^${idPattern}$`)
const journalRoute = new RegExp(`^/api/journals/(${idPattern})(?:/(preview|publish))?$`)
const imagePath = /^\/(photos|media)\/([a-z0-9_-][a-z0-9_.-]{0,127}\.(?:webp|jpe?g|png))$/i
const imageTypes = new Map([
  ['.webp', 'image/webp'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
])
const staticTypes = new Map([
  ...imageTypes,
  ['.mp4', 'video/mp4'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
])

class HttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function atomicWrite(path: string, content: Buffer | string) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

function journalPath(id: string) {
  return join(journalDir, `${id}.json`)
}

async function loadJournal(id: string) {
  try {
    return JSON.parse(await readFile(journalPath(id), 'utf8'))
  } catch (error) {
    if (isMissing(error)) throw new HttpError(404, '找不到这篇游记')
    throw error
  }
}

await Promise.all([mkdir(journalDir, { recursive: true }), mkdir(mediaDir, { recursive: true })])
const sample = JSON.parse(await readFile(join(publicDir, 'sample.json'), 'utf8'))
if (!(await readdir(journalDir)).some(name => name.endsWith('.json'))) {
  await atomicWrite(journalPath(sample.id), JSON.stringify(sample))
}

async function readBody(request: IncomingMessage, limit: number) {
  if (Number(request.headers['content-length']) > limit) {
    request.resume()
    throw new HttpError(413, '请求体过大')
  }

  const chunks: Buffer[] = []
  let length = 0
  // On overflow, leave the stream open so the client receives the error response.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) {
      request.resume()
      throw new HttpError(413, '请求体过大')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

function getContentType(request: IncomingMessage) {
  return request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, '游记数据格式有误')
  }
  return value as Record<string, unknown>
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, '游记文字字段格式有误')
  return value
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new HttpError(400, '章节或内容块格式有误')
  return value
}

function dimension(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(400, '图片尺寸格式有误')
  }
  return value
}

function imageLocation(path: string) {
  const match = imagePath.exec(path)
  if (!match || match[0] !== path || (match[1] !== 'photos' && match[1] !== 'media')) return null
  const directory = match[1] === 'photos' ? join(publicDir, 'photos') : mediaDir
  return { directory, filename: match[2] }
}

type Photo = { src: string; small: string; width: number; height: number; caption: string }
type Block = { type: 'text'; text: string } | { type: 'photo'; photo: Photo }
type Chapter = { id: string; title: string; blocks: Block[] }

function escapeMarkdown(value: string) {
  // CommonMark allows a backslash before every ASCII punctuation character.
  return value.replace(/[!-/:-@[-`{-~]/g, '\\$&')
}

function projectJournal(journal: { markdown?: string; photos?: Photo[]; chapters?: Chapter[] }) {
  if (typeof journal.markdown === 'string') return journal
  const sections: string[] = []
  const photos: Photo[] = []
  for (const chapter of journal.chapters ?? []) {
    sections.push(`## ${escapeMarkdown(chapter.title.replace(/\r\n?|\n/g, ' '))}`)
    for (const block of chapter.blocks) {
      if (block.type === 'text') {
        const text = escapeMarkdown(block.text).replace(/(^|\n)([\t ]+)/g, (_, lineStart, spaces) =>
          lineStart + spaces.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'))
        sections.push(text)
        continue
      }
      const { photo } = block
      const caption = escapeMarkdown(photo.caption.replace(/\r\n?|\n/g, ' '))
      photos.push(photo)
      sections.push(`![${caption}](${photo.src})`)
    }
  }
  return { ...journal, markdown: sections.join('\n\n'), photos }
}

function validateJournal(value: unknown, id: string) {
  const paths = new Set<string>()
  function photo(value: unknown) {
    const data = object(value)
    const src = string(data.src)
    const small = string(data.small)
    paths.add(src)
    if (small) paths.add(small)
    return { src, small, width: dimension(data.width), height: dimension(data.height), caption: string(data.caption) }
  }

  const data = object(value)
  if (data.id !== id) throw new HttpError(400, '游记 ID 不匹配')
  const journal = {
    id,
    title: string(data.title),
    place: string(data.place),
    date: string(data.date),
    intro: string(data.intro),
    cover: data.cover === null ? null : photo(data.cover),
  }
  if ('markdown' in data || 'photos' in data) {
    const markdown = string(data.markdown)
    const photos = array(data.photos).map(photo)
    return { journal: { ...journal, markdown, photos }, paths }
  }

  const chapterIds = new Set<string>()
  const chapters = array(data.chapters).map(value => {
    const chapter = object(value)
    const id = string(chapter.id)
    if (!validId.test(id) || /\s/.test(id) || chapterIds.has(id)) throw new HttpError(400, '章节 ID 无效或重复')
    chapterIds.add(id)
    return {
      id,
      title: string(chapter.title),
      blocks: array(chapter.blocks).map(value => {
        const block = object(value)
        if (block.type === 'text') return { type: 'text' as const, text: string(block.text) }
        if (block.type === 'photo') return { type: 'photo' as const, photo: photo(block.photo) }
        throw new HttpError(400, '内容块类型有误')
      }),
    }
  })
  return { journal: { ...journal, chapters }, paths }
}

async function safeFile(directory: string, filename: string) {
  try {
    const base = await realpath(directory)
    const candidate = join(base, filename)
    const path = await realpath(candidate)
    if (path !== candidate || !path.startsWith(base + sep) || !(await lstat(path)).isFile()) return null
    return path
  } catch (error) {
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null
    throw error
  }
}

function isPng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false
  let imageData = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 12 + length
    if (end > bytes.length) return false
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false
    if (offset === 8 && (type !== 'IHDR' || length !== 13 ||
      bytes.readUInt32BE(offset + 8) === 0 || bytes.readUInt32BE(offset + 12) === 0)) return false
    if (type === 'IDAT' && length > 0) imageData = true
    if (type === 'IEND') return length === 0 && imageData && end === bytes.length
    offset = end
  }
  return false
}

function isJpeg(bytes: Buffer) {
  if (!bytes.subarray(0, 2).equals(Buffer.from('ffd8', 'hex'))) return false
  let frame = false
  let readingScan = false
  let scanData = false
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) {
      if (!readingScan) return false
      scanData = true
      continue
    }
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (readingScan && (marker === 0 || marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0) scanData = true
      continue
    }
    if (marker === 0xd9) return frame && scanData && offset === bytes.length
    readingScan = false
    if (offset + 2 > bytes.length || marker < 0xc0) return false
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return false
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false
      frame = true
    }
    if (marker === 0xda) {
      if (!frame || length < 6) return false
      readingScan = true
    }
    offset += length
  }
  return false
}

function isWebp(bytes: Buffer) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return false
  let frame = false
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + size + (size % 2)
    if (offset > bytes.length) return false
    if (type === 'VP8 ' && size > 10 && (bytes[start] & 1) === 0 &&
      bytes.subarray(start + 3, start + 6).equals(Buffer.from('9d012a', 'hex')) &&
      (bytes.readUInt16LE(start + 6) & 0x3fff) && (bytes.readUInt16LE(start + 8) & 0x3fff)) frame = true
    if (type === 'VP8L' && size > 5 && bytes[start] === 0x2f && (bytes[start + 4] & 0xe0) === 0) frame = true
  }
  return frame && offset === bytes.length
}

function json(response: ServerResponse, value: unknown) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.end(JSON.stringify(value))
}

const activePublications = new Map<string, Promise<void>>()

async function serveVideo(file: string, request: IncomingMessage, response: ServerResponse) {
  const { size } = await lstat(file)
  response.setHeader('Content-Type', 'video/mp4')
  response.setHeader('Accept-Ranges', 'bytes')
  let start = 0
  let end = size - 1
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '')
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
    if (range[1] && range[2]) end = Math.min(end, Number(range[2]))
    if (start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      return
    }
    response.statusCode = 206
    response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  response.setHeader('Content-Length', end - start + 1)
  if (request.method === 'HEAD' || !size) {
    response.end()
    return
  }
  await pipeline(createReadStream(file, { start, end }), response)
}

async function route(request: IncomingMessage, response: ServerResponse) {
  const { method, headers } = request
  const host = headers.host?.toLowerCase()
  const port = request.socket.localPort
  const hosts = ['localhost', '127.0.0.1']
  if (!host || !hosts.some(name => host === `${name}:${port}` || port === 80 && host === name)) {
    throw new HttpError(403, '仅允许从本机地址访问')
  }
  if (method !== 'GET' && method !== 'HEAD') {
    if ((headers.origin && headers.origin !== `http://${host}`) ||
      headers['sec-fetch-site'] === 'cross-site') {
      throw new HttpError(403, '仅允许同源写入')
    }
  }

  const target = request.url || ''
  const path = target.split('?', 1)[0]
  if (!path.startsWith('/') || /[\\%\s]/.test(path) ||
    path.split('/').some(segment => segment === '.' || segment === '..')) {
    throw new HttpError(400, '请求路径无效')
  }

  if (path.startsWith('/api/')) {
    response.setHeader('Cache-Control', 'no-store')
    if (path === '/api/journals' && method === 'GET') {
      const names = await readdir(journalDir)
      const ids = names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(id => validId.test(id))
      const journals = await Promise.all(ids.map(id => loadJournal(id)))
      return json(response, journals.map(({ id, title }) => ({ id, title })))
    }
    if (path === '/api/journals' && method === 'POST') {
      request.resume()
      const journal = {
        id: randomUUID(),
        title: '未命名游记',
        place: '',
        date: '',
        intro: '',
        cover: null,
        markdown: '',
        photos: [],
      }
      await atomicWrite(journalPath(journal.id), JSON.stringify(journal))
      response.statusCode = 201
      return json(response, journal)
    }
    if (path === '/api/media' && method === 'POST') {
      const type = getContentType(request)
      const extension = type === 'image/webp' ? '.webp' : type === 'image/jpeg' ? '.jpg' : type === 'image/png' ? '.png' : null
      if (!extension) throw new HttpError(415, '仅支持 WebP、JPEG 和 PNG 图片')
      const bytes = await readBody(request, maxImage)
      const valid = extension === '.webp' ? isWebp(bytes) : extension === '.jpg' ? isJpeg(bytes) : isPng(bytes)
      if (!valid) throw new HttpError(400, '图片内容无效')
      const filename = randomUUID() + extension
      await atomicWrite(join(mediaDir, filename), bytes)
      response.statusCode = 201
      return json(response, { src: `/media/${filename}` })
    }

    const match = journalRoute.exec(path)
    if (match) {
      const [, id, action] = match
      if (!action && method === 'GET') return json(response, projectJournal(await loadJournal(id)))
      if (!action && method === 'PUT') {
        if (getContentType(request) !== 'application/json') throw new HttpError(415, '游记数据必须使用 JSON')
        await loadJournal(id)
        const bytes = await readBody(request, maxDraft)
        let data: unknown
        try {
          data = JSON.parse(bytes.toString('utf8'))
        } catch {
          throw new HttpError(400, 'JSON 格式有误')
        }
        const { journal, paths } = validateJournal(data, id)
        const validPaths = await Promise.all([...paths].map(path => {
          const location = imageLocation(path)
          return location && safeFile(location.directory, location.filename)
        }))
        if (validPaths.some(path => !path)) throw new HttpError(400, '图片路径无效或文件不存在')
        await atomicWrite(journalPath(id), JSON.stringify(journal))
        return json(response, projectJournal(journal))
      }
      if (action === 'preview' && method === 'GET') {
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        return response.end(renderJournal(await loadJournal(id)))
      }
      if (action === 'publish' && method === 'POST') {
        request.resume()
        const previous = activePublications.get(id)
        const publication = (previous ? previous.catch(() => {}) : Promise.resolve()).then(async () => {
          await publishJournal(await loadJournal(id), { publicDir, mediaDir, publishDir })
        })
        activePublications.set(id, publication)
        try {
          await publication
        } catch (error) {
          if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'PUBLISH_ASSET_MISSING') {
            throw new HttpError(400, error.message)
          }
          throw error
        } finally {
          if (activePublications.get(id) === publication) activePublications.delete(id)
        }
        return json(response, {
          url: `/published/${id}/`,
          directory: process.env.PUBLISH_DIR ? join(publishDir, id) : `published/${id}`,
        })
      }
    }
    throw new HttpError(404, '接口不存在')
  }

  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, '不支持该请求方法')

  const assets = new Map([
    ['/', 'index.html'],
    ['/index.html', 'index.html'],
    ['/editor.js', 'editor.js'],
    ['/live-editor.js', 'live-editor.js'],
    ['/editor.css', 'editor.css'],
    ['/photos/credits.txt', 'photos/credits.txt'],
  ])
  let directory = publicDir
  let filename = assets.get(path)
  const image = imageLocation(path)
  if (image) ({ directory, filename } = image)
  const video = /^\/media\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.mp4)$/i.exec(path)
  if (video) {
    directory = mediaDir
    filename = video[1]
  }
  if (path.startsWith('/published/')) {
    const [, , id, ...segments] = path.split('/')
    if (validId.test(id) && segments.length === 0) {
      response.writeHead(308, { Location: `/published/${id}/` }).end()
      return
    }
    if (validId.test(id) && (segments.join('/') === '' ||
      segments.every(segment => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment)))) {
      directory = publishDir
      filename = [id, segments.join('/') || 'index.html'].join('/')
    }
  }
  const type = filename && staticTypes.get(extname(filename).toLowerCase())
  const file = type && filename ? await safeFile(directory, filename) : null
  if (!file || !type) throw new HttpError(404, '找不到此页面或文件')
  if (type === 'video/mp4') return serveVideo(file, request, response)
  const content = await readFile(file)
  response.setHeader('Content-Type', type)
  response.setHeader('Content-Length', content.length)
  response.setHeader('Cache-Control', 'no-cache')
  response.end(method === 'HEAD' ? undefined : content)
}

const configuredPort = Number(process.env.PORT ?? 3000)
if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
  throw new Error('PORT 必须为 0 到 65535 之间的整数')
}

const server = createServer((request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'same-origin')
  route(request, response).catch(error => {
    if (response.destroyed) return
    request.resume()
    response.statusCode = error instanceof HttpError ? error.status : 500
    if (!(error instanceof HttpError)) console.error(error)
    json(response, { error: error instanceof HttpError ? error.message : '处理请求时发生错误' })
  })
})
server.listen(configuredPort, '127.0.0.1', () => {
  const address = server.address()
  if (address && typeof address !== 'string') console.log(`http://127.0.0.1:${address.port}/`)
})
