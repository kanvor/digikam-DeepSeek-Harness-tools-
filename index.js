/**
 * digiKam tools for DeepSeek Harness.
 *
 * Read and repair a digiKam collection that lives in MariaDB. All queries go
 * through the Homebrew `mariadb` client over TCP, so no database driver is
 * needed and the tools work in the same profile on any machine that can run
 * digiKam's own database client.
 */
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'digikam-tools'
export const inject = ['tools']

const CLIENT_CANDIDATES = [
  '/opt/homebrew/opt/mariadb/bin/mariadb',
  '/opt/homebrew/bin/mariadb',
  '/opt/homebrew/bin/mysql',
  '/usr/local/opt/mariadb/bin/mariadb',
  '/usr/local/bin/mariadb',
  '/usr/local/bin/mysql',
  '/usr/bin/mariadb',
  '/usr/bin/mysql',
]

const COLOR_LABELS = {
  none: 'Color Label None',
  red: 'Color Label Red',
  orange: 'Color Label Orange',
  yellow: 'Color Label Yellow',
  green: 'Color Label Green',
  blue: 'Color Label Blue',
  magenta: 'Color Label Magenta',
  gray: 'Color Label Gray',
  black: 'Color Label Black',
  white: 'Color Label White',
}

const PICK_LABELS = {
  none: 'Pick Label None',
  rejected: 'Pick Label Rejected',
  pending: 'Pick Label Pending',
  accepted: 'Pick Label Accepted',
}

const IMAGE_ID_TABLES = [
  ['ImageComments', 'imageid'],
  ['ImageCopyright', 'imageid'],
  ['ImageHaarMatrix', 'imageid'],
  ['ImageHistory', 'imageid'],
  ['ImageInformation', 'imageid'],
  ['ImageMetadata', 'imageid'],
  ['ImagePositions', 'imageid'],
  ['ImageProperties', 'imageid'],
  ['ImageTagProperties', 'imageid'],
  ['ImageTags', 'imageid'],
  ['VideoMetadata', 'imageid'],
]

const RELATION_TABLES = [['ImageRelations', 'subject'], ['ImageRelations', 'object']]

let cachedClient

export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {}
  const settings = {
    host: String(config.host ?? '127.0.0.1'),
    port: Number(config.port ?? 3306),
    user: String(config.user ?? 'digikam'),
    password: String(config.password ?? process.env.DIGIKAM_DB_PASSWORD ?? passwordFromEnvFile()),
    database: String(config.database ?? 'digikam'),
    thumbnails: String(config.thumbnailsDatabase ?? 'digikam_thumbnails'),
    faces: String(config.facesDatabase ?? 'digikam_faces'),
    similarity: String(config.similarityDatabase ?? 'digikam_similarity'),
    client: config.client ? String(config.client) : '',
    backupDir: expandHome(String(config.backupDir ?? '~/.dsh/digikam-backups')),
    timeoutMs: Number(config.timeoutMs ?? 30000),
  }

  function resolveClient() {
    if (settings.client) return settings.client
    if (cachedClient !== undefined) return cachedClient
    cachedClient = CLIENT_CANDIDATES.find((path) => existsSync(path)) ?? ''
    return cachedClient
  }

  function clientArgs(database) {
    return [
      '--batch',
      '--default-character-set=utf8mb4',
      '-h', settings.host,
      '-P', String(settings.port),
      '-u', settings.user,
      database,
    ]
  }

  function runClient(database, input, timeoutMs = settings.timeoutMs) {
    return new Promise((resolve, reject) => {
      const client = resolveClient()
      if (!client) {
        reject(new Error('mariadb client not found; install MariaDB or set the plugin config key `client`'))
        return
      }
      if (settings.password === '') {
        reject(new Error('no database password: set DIGIKAM_DB_PASSWORD in ~/.dsh/.env or the plugin config key `password`'))
        return
      }
      const child = spawn(client, clientArgs(database), {
        env: { ...process.env, MYSQL_PWD: settings.password, LANG: 'en_US.UTF-8' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        if (!settled) {
          settled = true
          reject(new Error(`mariadb timed out after ${timeoutMs} ms`))
        }
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { if (stderr.length < 8000) stderr += chunk })
      child.on('error', (error) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(error)
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        if (code === 0) resolve(stdout)
        else reject(new Error(`mariadb failed (exit ${code}): ${stderr.trim() || 'no details'}`))
      })
      child.stdin.end(input ?? '')
    })
  }

  async function query(sql, database = settings.database) {
    return parseTable(await runClient(database, sql))
  }

  async function exec(sql, database = settings.database) {
    await runClient(database, sql)
  }

  function lit(value) {
    return `'${String(value)
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\0/g, '\\0')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\x1a/g, '\\Z')}'`
  }

  function likeTerm(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
  }

  function intOf(value, label = 'value') {
    const number = Number(value)
    if (!Number.isInteger(number)) throw new Error(`${label} must be an integer`)
    return number
  }

  function dateOf(value) {
    const text = String(value).trim()
    if (!/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(text)) {
      throw new Error(`invalid date ${JSON.stringify(value)}; use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS`)
    }
    return text.replace('T', ' ')
  }

  function dayAfter(value) {
    const [year, month, day] = String(value).slice(0, 10).split('-').map(Number)
    const next = new Date(Date.UTC(year, month - 1, day + 1))
    return next.toISOString().slice(0, 10)
  }

  async function digikamRunning() {
    return new Promise((resolve) => {
      const child = spawn('pgrep', ['-x', 'digikam'], { stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('close', (code) => resolve(code === 0))
    })
  }

  // ---------------------------------------------------------------- collections

  async function loadCollections() {
    const roots = (await query('SELECT id, label, status, type, identifier, specificPath FROM AlbumRoots ORDER BY id')).map((row) => ({
      id: Number(row.id),
      label: row.label ?? '',
      status: Number(row.status),
      type: Number(row.type),
      identifier: row.identifier ?? '',
      specificPath: row.specificPath ?? '',
    }))
    const albums = (await query('SELECT id, albumRoot, relativePath, date FROM Albums ORDER BY albumRoot, relativePath')).map((row) => ({
      id: Number(row.id),
      rootId: Number(row.albumRoot),
      relativePath: row.relativePath ?? '/',
      date: row.date ?? null,
    }))
    const rootById = new Map(roots.map((root) => [root.id, root]))
    for (const root of roots) {
      const base = root.type === 1 ? root.specificPath : `/Volumes/${root.label}`
      root.base = base
      root.mounted = base !== '' && existsSync(base)
    }
    for (const album of albums) {
      const root = rootById.get(album.rootId)
      album.root = root
      album.folder = root ? albumFolder(root, album) : ''
    }
    const albumById = new Map(albums.map((album) => [album.id, album]))
    return { roots, albums, albumById, rootById }
  }

  function albumFolder(root, album) {
    const base = root.base ?? ''
    const relative = album.relativePath === '/' ? '' : album.relativePath
    return base.replace(/\/+$/, '') + relative
  }

  function imagePath(album, imageName) {
    return `${album.folder.replace(/\/+$/, '')}/${imageName}`
  }

  // ---------------------------------------------------------------------- tags

  async function loadTags() {
    const tags = (await query('SELECT id, pid, name FROM Tags')).map((row) => ({
      id: Number(row.id),
      pid: Number(row.pid),
      name: row.name ?? '',
    }))
    const byId = new Map(tags.map((tag) => [tag.id, tag]))
    const paths = new Map()
    function pathOf(tag) {
      if (paths.has(tag.id)) return paths.get(tag.id)
      const parts = []
      const seen = new Set()
      let current = tag
      while (current && !seen.has(current.id)) {
        seen.add(current.id)
        if (current.name !== '_Digikam_root_tag_') {
          parts.unshift(current.name === '_Digikam_Internal_Tags_' ? 'Internal' : current.name)
        }
        current = byId.get(current.pid)
      }
      const path = parts.join('/')
      paths.set(tag.id, path)
      return path
    }
    for (const tag of tags) pathOf(tag)
    return { tags, byId, pathOf }
  }

  async function resolveTagIds(term) {
    const { tags } = await loadTags()
    const text = String(term).trim().toLowerCase()
    let matches
    if (/^\d+$/.test(text)) matches = tags.filter((tag) => tag.id === Number(text))
    else matches = tags.filter((tag) => tag.name.toLowerCase() === text)
    if (matches.length === 0) {
      matches = tags.filter((tag) => tag.name.toLowerCase().includes(text))
    }
    if (matches.length === 0) return []
    const ids = new Set(matches.map((tag) => tag.id))
    const descendants = await query(`SELECT id FROM TagsTree WHERE pid IN (${[...ids].join(',')})`)
    for (const row of descendants) ids.add(Number(row.id))
    return [...ids]
  }

  async function resolveSingleTag(name) {
    const { tags, pathOf } = await loadTags()
    const text = String(name).trim().toLowerCase()
    const exact = tags.filter((tag) => tag.name.toLowerCase() === text || pathOf(tag).toLowerCase() === text)
    if (exact.length === 1) return exact[0]
    if (exact.length > 1) {
      throw new Error(`tag ${JSON.stringify(name)} is ambiguous: ${exact.map((tag) => `${pathOf(tag)} (#${tag.id})`).join(', ')}`)
    }
    const partial = tags.filter((tag) => tag.name.toLowerCase().includes(text) || pathOf(tag).toLowerCase().includes(text))
    if (partial.length === 1) return partial[0]
    if (partial.length > 1) {
      throw new Error(`tag ${JSON.stringify(name)} is ambiguous: ${partial.slice(0, 10).map((tag) => `${pathOf(tag)} (#${tag.id})`).join(', ')}`)
    }
    throw new Error(`tag ${JSON.stringify(name)} not found`)
  }

  // ------------------------------------------------------------------- filters

  async function buildFilter(filter = {}) {
    const collections = await loadCollections()
    const clauses = []
    if (filter.includeHidden !== true) clauses.push('i.status = 1')
    if (filter.media === 'image') clauses.push('i.category = 1')
    if (filter.media === 'video') clauses.push('i.category = 2')
    if (filter.query) clauses.push(`i.name LIKE ${lit(`%${likeTerm(filter.query)}%`)}`)
    if (filter.album) {
      const needle = String(filter.album).toLowerCase()
      const ids = collections.albums.filter((album) => album.folder.toLowerCase().includes(needle)).map((album) => album.id)
      clauses.push(ids.length ? `i.album IN (${ids.join(',')})` : '1 = 0')
    }
    if (Array.isArray(filter.imageIds) && filter.imageIds.length) {
      clauses.push(`i.id IN (${filter.imageIds.map((id) => intOf(id, 'imageId')).join(',')})`)
    }
    if (filter.ratingMin != null) clauses.push(`COALESCE(ii.rating, 0) >= ${intOf(filter.ratingMin, 'ratingMin')}`)
    if (filter.ratingMax != null) clauses.push(`COALESCE(ii.rating, 0) <= ${intOf(filter.ratingMax, 'ratingMax')}`)
    if (filter.from) clauses.push(`ii.creationDate >= ${lit(dateOf(filter.from))}`)
    if (filter.to) {
      const to = dateOf(filter.to)
      clauses.push(to.length === 10 ? `ii.creationDate < ${lit(dayAfter(to))}` : `ii.creationDate <= ${lit(to)}`)
    }
    if (filter.tag) {
      const ids = await resolveTagIds(filter.tag)
      clauses.push(ids.length ? `i.id IN (SELECT imageid FROM ImageTags WHERE tagid IN (${ids.join(',')}))` : '1 = 0')
    }
    if (filter.untagged === true) clauses.push('NOT EXISTS (SELECT 1 FROM ImageTags it WHERE it.imageid = i.id)')
    return { where: clauses.length ? clauses.join(' AND ') : '1 = 1', collections }
  }

  async function selectImages(filter, limit, offset = 0) {
    const { where, collections } = await buildFilter(filter)
    const rows = await query(`
      SELECT i.id, i.name, i.album, i.status, i.category, i.fileSize,
             ii.rating, ii.creationDate, ii.format, ii.width, ii.height
      FROM Images i
      LEFT JOIN ImageInformation ii ON ii.imageid = i.id
      WHERE ${where}
      ORDER BY ii.creationDate DESC, i.id DESC
      LIMIT ${intOf(limit, 'limit')} OFFSET ${intOf(offset, 'offset')}
    `)
    const tagsByImage = await loadImageTags(rows.map((row) => Number(row.id)))
    return { rows, collections, tagsByImage }
  }

  async function loadImageTags(imageIds) {
    const result = new Map()
    if (imageIds.length === 0) return result
    const { pathOf, byId } = await loadTags()
    const rows = await query(`SELECT imageid, tagid FROM ImageTags WHERE imageid IN (${imageIds.join(',')})`)
    for (const row of rows) {
      const id = Number(row.imageid)
      const tag = byId.get(Number(row.tagid))
      if (!tag) continue
      if (!result.has(id)) result.set(id, [])
      result.get(id).push(pathOf(tag))
    }
    for (const list of result.values()) list.sort()
    return result
  }

  function describeRow(row, collections, tagsByImage) {
    const album = collections.albumById.get(Number(row.album))
    const path = album ? imagePath(album, String(row.name)) : `(album #${row.album})/${row.name}`
    const ratingValue = row.rating == null ? -1 : Number(row.rating)
    const rating = ratingValue < 0 ? '–' : `${ratingValue}★`
    const dimensions = row.width && row.height ? `${row.width}x${row.height}` : ''
    const tags = (tagsByImage.get(Number(row.id)) ?? []).filter((tag) => !tag.startsWith('Internal/'))
    const hidden = Number(row.status) === 1 ? '' : ' [hidden]'
    return `#${row.id}  ${row.creationDate ?? '?'}  ${rating}  ${dimensions} ${row.format ?? ''}  ${path}${hidden}${tags.length ? `  [${tags.join(', ')}]` : ''}`
  }

  // ------------------------------------------------------------ health scanning

  async function scanMissing({ full = false, sampleLimit = 2000 } = {}) {
    const collections = await loadCollections()
    const mountedRootIds = new Set(collections.roots.filter((root) => root.mounted).map((root) => root.id))
    const albumsByRoot = new Map()
    for (const album of collections.albums) {
      if (!albumsByRoot.has(album.rootId)) albumsByRoot.set(album.rootId, [])
      albumsByRoot.get(album.rootId).push(album)
    }
    const missingAlbums = []
    for (const album of collections.albums) {
      if (!album.root || !mountedRootIds.has(album.rootId)) continue
      if (!existsSync(album.folder)) missingAlbums.push(album)
    }
    const missingAlbumIds = new Set(missingAlbums.map((album) => album.id))

    let rows
    let sampled = false
    if (full) {
      rows = await query('SELECT id, name, album FROM Images WHERE status = 1')
    } else {
      rows = await query(`SELECT id, name, album FROM Images WHERE status = 1 ORDER BY id DESC LIMIT ${intOf(sampleLimit, 'sampleLimit')}`)
      sampled = true
    }

    const candidates = rows
      .map((row) => ({ id: Number(row.id), name: String(row.name), album: collections.albumById.get(Number(row.album)) }))
      .filter((item) => item.album && mountedRootIds.has(item.album.rootId))

    const missingFiles = []
    let checked = 0
    const concurrency = 64
    let cursor = 0
    async function worker() {
      while (true) {
        const index = cursor++
        if (index >= candidates.length) return
        const item = candidates[index]
        checked++
        if (missingAlbumIds.has(item.album.id)) {
          missingFiles.push({ id: item.id, path: imagePath(item.album, item.name) })
          continue
        }
        try {
          await stat(imagePath(item.album, item.name))
        } catch {
          missingFiles.push({ id: item.id, path: imagePath(item.album, item.name) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker))

    return {
      collections,
      sampled,
      checked,
      totalImages: Number((await query('SELECT COUNT(*) AS c FROM Images WHERE status = 1'))[0].c),
      scannedCandidates: candidates.length,
      missingAlbums,
      missingFiles,
    }
  }

  // ------------------------------------------------------------------- backup

  function resolveDumpClient() {
    const client = resolveClient()
    const candidates = []
    if (client) candidates.push(join(dirname(client), 'mariadb-dump'), join(dirname(client), 'mysqldump'))
    candidates.push('/opt/homebrew/opt/mariadb/bin/mariadb-dump', '/opt/homebrew/bin/mariadb-dump', '/usr/local/bin/mariadb-dump', '/usr/bin/mysqldump')
    return candidates.find((path) => existsSync(path)) ?? ''
  }

  async function backupDatabase(database) {
    const dump = resolveDumpClient()
    if (!dump) throw new Error('mariadb-dump not found; set backup: false to skip the backup')
    await mkdir(settings.backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const file = join(settings.backupDir, `${database}-${stamp}.sql`)
    await new Promise((resolve, reject) => {
      const child = spawn(dump, [
        '--single-transaction', '--skip-lock-tables', '--default-character-set=utf8mb4',
        '-h', settings.host, '-P', String(settings.port), '-u', settings.user, database,
      ], {
        env: { ...process.env, MYSQL_PWD: settings.password },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const stream = createWriteStream(file)
      let stderr = ''
      let exited = false
      let finished = false
      let code = null
      const settle = () => {
        if (!exited || !finished) return
        if (code === 0) resolve()
      }
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk })
      child.stdout.pipe(stream)
      stream.on('error', reject)
      child.on('error', reject)
      child.on('close', (exitCode) => {
        exited = true
        code = exitCode
        if (exitCode !== 0) {
          stream.destroy()
          reject(new Error(`mariadb-dump failed (exit ${exitCode}): ${stderr.trim()}`))
        } else {
          settle()
        }
      })
      stream.on('finish', () => { finished = true; settle() })
    })
    const info = await stat(file)
    return { file, bytes: info.size }
  }

  // -------------------------------------------------------------------- tools

  ctx.tools.register({
    name: 'digikam_status',
    description: 'Show the state of the local digiKam collection: MariaDB connection, photo/video/album/tag counts, collection roots and whether their disks are mounted, and whether digiKam is running. Use it first when a digiKam question needs orientation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        verbose: { type: 'boolean', description: 'Include per-root image counts.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const client = resolveClient()
      if (!client) throw new Error('mariadb client not found; install MariaDB (`brew install mariadb`) or set the plugin config key `client`')
      const version = (await query('SELECT VERSION() AS version'))[0].version
      const counts = (await query(`
        SELECT
          (SELECT COUNT(*) FROM Images WHERE category = 1 AND status = 1) AS images,
          (SELECT COUNT(*) FROM Images WHERE category = 2 AND status = 1) AS videos,
          (SELECT COUNT(*) FROM Images) AS allImages,
          (SELECT COUNT(*) FROM Albums) AS albums,
          (SELECT COUNT(*) FROM Tags) AS tags,
          (SELECT COUNT(*) FROM ImageTags) AS imageTags,
          (SELECT MAX(ii.creationDate) FROM ImageInformation ii) AS newest
      `))[0]
      const collections = await loadCollections()
      const running = await digikamRunning()
      const sizes = await query(`
        SELECT table_schema AS db, ROUND(SUM(data_length + index_length) / 1024 / 1024, 1) AS mb
        FROM information_schema.tables
        WHERE table_schema IN (${[settings.database, settings.thumbnails, settings.faces, settings.similarity].map(lit).join(',')})
        GROUP BY table_schema
      `)
      const sizeByDb = new Map(sizes.map((row) => [row.db, Number(row.mb)]))
      const perRoot = new Map()
      if (args?.verbose) {
        for (const row of await query(`
          SELECT a.albumRoot AS rootId, COUNT(i.id) AS c
          FROM Albums a LEFT JOIN Images i ON i.album = a.id AND i.status = 1
          GROUP BY a.albumRoot
        `)) perRoot.set(Number(row.rootId), Number(row.c))
      }
      const lines = [
        `Database: ${settings.user}@${settings.host}:${settings.port}/${settings.database} (MariaDB ${version})`,
        `Core: ${counts.images} images, ${counts.videos} videos (${counts.allImages} rows), ${counts.albums} albums, ${counts.tags} tags, ${counts.imageTags} tag links`,
        `Sizes: core ${sizeByDb.get(settings.database) ?? '?'} MB, thumbnails ${sizeByDb.get(settings.thumbnails) ?? '?'} MB, faces ${sizeByDb.get(settings.faces) ?? '?'} MB, similarity ${sizeByDb.get(settings.similarity) ?? '?'} MB`,
        `Newest photo date: ${counts.newest ?? '?'}`,
        `digiKam: ${running ? 'RUNNING (quit it before writing to the database)' : 'not running'}`,
        'Collection roots:',
      ]
      for (const root of collections.roots) {
        const count = perRoot.has(root.id) ? `, ${perRoot.get(root.id)} images` : ''
        lines.push(`  #${root.id} ${root.label} — ${root.base || '(no path)'} — ${root.mounted ? 'mounted' : 'NOT MOUNTED'}${count}`)
      }
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_search',
    description: 'Search photos and videos in the digiKam database by filename, album folder, tag, rating, or capture date. Returns image ids with their full file paths, dates, ratings and tags. Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring of the file name.' },
        album: { type: 'string', description: 'Case-insensitive substring of the album folder path.' },
        tag: { type: 'string', description: 'Tag id, exact tag name, or tag path substring. Matching tags include their sub-tags.' },
        ratingMin: { type: 'integer', description: 'Minimum star rating, 0-5.' },
        ratingMax: { type: 'integer', description: 'Maximum star rating, 0-5.' },
        from: { type: 'string', description: 'Earliest capture date, YYYY-MM-DD.' },
        to: { type: 'string', description: 'Latest capture date, YYYY-MM-DD (inclusive).' },
        media: { type: 'string', enum: ['all', 'image', 'video'], description: 'Media type filter; defaults to all.' },
        untagged: { type: 'boolean', description: 'Only items without any tag.' },
        includeHidden: { type: 'boolean', description: 'Include items hidden in digiKam; default false.' },
        limit: { type: 'integer', description: 'Maximum rows, 1-500. Defaults to 50.' },
        offset: { type: 'integer', description: 'Rows to skip for paging.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 500)
      const offset = Math.max(Number(args.offset ?? 0), 0)
      const { rows, collections, tagsByImage } = await selectImages(args, limit, offset)
      if (rows.length === 0) return { text: 'No matching items.' }
      const lines = rows.map((row) => describeRow(row, collections, tagsByImage))
      const more = rows.length === limit ? ` (page ${Math.floor(offset / limit) + 1}; use offset=${offset + limit} for more)` : ''
      return { text: `${rows.length} result(s)${more}\n${lines.join('\n')}` }
    },
  })

  ctx.tools.register({
    name: 'digikam_photo',
    description: 'Show everything digiKam knows about one photo or video: file path, album, dates, dimensions, rating, tags, captions, camera metadata and GPS position, plus whether the file exists on disk. Identify it by image id or exact file path.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        imageId: { type: 'integer', description: 'digiKam image id (the #number shown by digikam_search).' },
        path: { type: 'string', description: 'Exact file path, as returned by digikam_search.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      if (args.imageId == null && !args.path) throw new Error('provide imageId or path')
      const collections = await loadCollections()
      let imageId = args.imageId != null ? intOf(args.imageId, 'imageId') : null
      if (imageId == null) {
        const target = String(args.path).replace(/\/+$/, '')
        const matches = collections.albums
          .filter((album) => target === album.folder || target.startsWith(`${album.folder.replace(/\/+$/, '')}/`))
          .sort((left, right) => right.folder.length - left.folder.length)
        if (matches.length === 0) throw new Error(`path ${args.path} is not inside a known digiKam album`)
        const album = matches[0]
        const fileName = target.slice(album.folder.replace(/\/+$/, '').length + 1)
        const row = await query(`SELECT id FROM Images WHERE album = ${album.id} AND name = ${lit(fileName)} LIMIT 1`)
        if (row.length === 0) throw new Error(`no image named ${fileName} in album ${album.folder}`)
        imageId = Number(row[0].id)
      }
      const rows = await query(`
        SELECT i.id, i.name, i.album, i.status, i.category, i.fileSize, i.modificationDate,
               ii.rating, ii.creationDate, ii.digitizationDate, ii.format, ii.width, ii.height, ii.orientation,
               m.make, m.model, m.lens, m.aperture, m.focalLength, m.exposureTime, m.sensitivity, m.flash,
               p.latitudeNumber, p.longitudeNumber, p.altitude
        FROM Images i
        LEFT JOIN ImageInformation ii ON ii.imageid = i.id
        LEFT JOIN ImageMetadata m ON m.imageid = i.id
        LEFT JOIN ImagePositions p ON p.imageid = i.id
        WHERE i.id = ${imageId}
        LIMIT 1
      `)
      if (rows.length === 0) throw new Error(`no image with id ${imageId}`)
      const row = rows[0]
      const album = collections.albumById.get(Number(row.album))
      const file = album ? imagePath(album, String(row.name)) : ''
      let exists = false
      try { await stat(file); exists = true } catch { exists = false }
      const tags = (await loadImageTags([imageId])).get(imageId) ?? []
      const comments = await query(`SELECT type, language, comment FROM ImageComments WHERE imageid = ${imageId} ORDER BY type`)
      const lines = [
        `#${row.id}  ${row.name}`,
        `Path: ${file}`,
        `Album: ${album ? album.folder : `#${row.album}`} (root ${album?.root?.label ?? '?'})`,
        `File: ${exists ? 'present' : 'MISSING ON DISK'} — ${row.fileSize ?? '?'} bytes, modified ${row.modificationDate ?? '?'}`,
        `Kind: ${Number(row.category) === 2 ? 'video' : 'image'} ${row.format ?? ''} ${row.width && row.height ? `${row.width}x${row.height}` : ''} (orientation ${row.orientation ?? '?'})`,
        `Rating: ${Number(row.rating) < 0 ? 'unrated' : `${row.rating}★`}; status ${Number(row.status) === 1 ? 'visible' : `hidden/other (${row.status})`}`,
        `Captured: ${row.creationDate ?? '?'} (digitized ${row.digitizationDate ?? '?'})`,
      ]
      if (tags.length) lines.push(`Tags: ${tags.join(', ')}`)
      else lines.push('Tags: none')
      const camera = [row.make, row.model, row.lens].filter(Boolean).join(' / ')
      if (camera) lines.push(`Camera: ${camera}`)
      if (row.aperture || row.exposureTime || row.sensitivity || row.focalLength) {
        lines.push(`Exposure: f/${row.aperture ?? '?'} ${row.exposureTime ? `${row.exposureTime}s` : '?'} ISO ${row.sensitivity ?? '?'} ${row.focalLength ? `${row.focalLength}mm` : ''}`.trim())
      }
      if (row.latitudeNumber != null || row.longitudeNumber != null) {
        lines.push(`GPS: ${row.latitudeNumber ?? '?'}, ${row.longitudeNumber ?? '?'}${row.altitude != null ? ` (${row.altitude} m)` : ''}`)
      }
      for (const comment of comments) lines.push(`Comment (type ${comment.type}, ${comment.language || 'no language'}): ${comment.comment}`)
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_tags',
    description: 'List digiKam tags with their hierarchy paths and photo counts. Use it to find the exact tag name or id before searching or applying a tag. Internal tags (color labels, pick labels, face scanning) are included and prefixed with "Internal".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring of a tag name or path.' },
        limit: { type: 'integer', description: 'Maximum tags, 1-1000. Defaults to 100, sorted by photo count.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const limit = Math.min(Math.max(Number(args.limit ?? 100), 1), 1000)
      const { pathOf } = await loadTags()
      const rows = await query(`
        SELECT t.id, t.pid, t.name, COUNT(it.imageid) AS c
        FROM Tags t LEFT JOIN ImageTags it ON it.tagid = t.id
        GROUP BY t.id, t.pid, t.name
        ORDER BY c DESC
      `)
      const needle = args.query ? String(args.query).toLowerCase() : ''
      const items = rows
        .map((row) => ({ id: Number(row.id), name: row.name, count: Number(row.c), path: pathOf({ id: Number(row.id), pid: Number(row.pid), name: row.name }) }))
        .filter((item) => item.path !== '')
        .filter((item) => !needle || item.path.toLowerCase().includes(needle))
        .slice(0, limit)
      if (items.length === 0) return { text: 'No matching tags.' }
      return { text: items.map((item) => `#${item.id}  ${item.count} photo(s)  ${item.path}`).join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_albums',
    description: 'List digiKam albums with their folder paths, image/video counts, and whether the folder currently exists on disk. Use it to check a collection root or to find the exact album path for digikam_search.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring of the album folder path.' },
        onlyProblems: { type: 'boolean', description: 'Only albums whose folder is missing on disk.' },
        limit: { type: 'integer', description: 'Maximum albums, 1-1000. Defaults to 200.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const limit = Math.min(Math.max(Number(args.limit ?? 200), 1), 1000)
      const collections = await loadCollections()
      const counts = new Map()
      for (const row of await query(`
        SELECT album, COUNT(*) AS c, SUM(category = 2) AS videos
        FROM Images WHERE status = 1 GROUP BY album
      `)) counts.set(Number(row.album), { total: Number(row.c), videos: Number(row.videos ?? 0) })
      const needle = args.query ? String(args.query).toLowerCase() : ''
      const lines = []
      for (const root of collections.roots) {
        const albums = collections.albums.filter((album) => album.rootId === root.id)
        const shown = albums.filter((album) => {
          if (needle && !album.folder.toLowerCase().includes(needle)) return false
          if (args.onlyProblems && (!root.mounted || existsSync(album.folder))) return false
          return true
        })
        if (shown.length === 0 && !needle) continue
        lines.push(`Root #${root.id} ${root.label} — ${root.base} — ${root.mounted ? 'mounted' : 'NOT MOUNTED'} — ${albums.length} album(s)`)
        for (const album of shown.slice(0, limit)) {
          const count = counts.get(album.id) ?? { total: 0, videos: 0 }
          const ok = root.mounted ? existsSync(album.folder) : true
          lines.push(`  #${album.id}  ${count.total} item(s)${count.videos ? ` (${count.videos} video)` : ''}  ${album.folder}${ok ? '' : '  [MISSING FOLDER]'}`)
        }
      }
      if (lines.length === 0) return { text: 'No matching albums.' }
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_health',
    description: 'Run integrity checks on the digiKam database: unmounted collection roots, missing album folders, photo rows whose file is gone, orphan image rows, duplicate file hashes, tag hierarchy cycles, and media without metadata. Read-only; reports what digikam_fix can repair.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        full: { type: 'boolean', description: 'Stat every file instead of a bounded sample. Slower on large collections.' },
        sampleLimit: { type: 'integer', description: 'Files to stat when full is false. Defaults to 2000.' },
        checks: {
          type: 'array',
          items: { type: 'string', enum: ['roots', 'missingFiles', 'orphans', 'duplicates', 'tags', 'metadata'] },
          description: 'Checks to run; defaults to all.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const checks = new Set(args.checks ?? ['roots', 'missingFiles', 'orphans', 'duplicates', 'tags', 'metadata'])
      const lines = []
      const running = await digikamRunning()
      lines.push(`digiKam: ${running ? 'RUNNING' : 'not running'}`)

      if (checks.has('roots') || checks.has('missingFiles')) {
        const scan = await scanMissing({ full: args.full === true, sampleLimit: Number(args.sampleLimit ?? 2000) })
        if (checks.has('roots')) {
          for (const root of scan.collections.roots) {
            if (!root.mounted) lines.push(`UNMOUNTED ROOT #${root.id} ${root.label} at ${root.base} — file checks skipped for it`)
          }
        }
        const mountedRoots = scan.collections.roots.filter((root) => root.mounted)
        const scope = scan.sampled ? `sampled ${scan.checked} of ${scan.totalImages} items (use full: true for all)` : `checked all ${scan.checked} items`
        lines.push(mountedRoots.length === 0
          ? 'File check: skipped — no collection root is mounted (connect the disk and rerun)'
          : scan.checked === 0
            ? 'File check: no items in mounted roots (media live on unmounted disks)'
            : `File check: ${scope}`)
        if (scan.missingAlbums.length) {
          lines.push(`Missing album folders: ${scan.missingAlbums.length}`)
          for (const album of scan.missingAlbums.slice(0, 10)) lines.push(`  #${album.id} ${album.folder}`)
          if (scan.missingAlbums.length > 10) lines.push(`  … ${scan.missingAlbums.length - 10} more`)
        }
        if (scan.missingFiles.length) {
          lines.push(`Missing files: ${scan.missingFiles.length}${scan.sampled ? ' in sample' : ''}`)
          for (const file of scan.missingFiles.slice(0, 10)) lines.push(`  #${file.id} ${file.path}`)
          if (scan.missingFiles.length > 10) lines.push(`  … ${scan.missingFiles.length - 10} more`)
        } else {
          lines.push('Missing files: none found')
        }
      }

      if (checks.has('orphans')) {
        const row = (await query(`
          SELECT
            (SELECT COUNT(*) FROM ImageInformation x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) AS info,
            (SELECT COUNT(*) FROM ImageTags x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) AS tagLinks,
            (SELECT COUNT(*) FROM ImageComments x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) AS comments,
            (SELECT COUNT(*) FROM ImageProperties x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) AS properties,
            (SELECT COUNT(*) FROM Albums a LEFT JOIN AlbumRoots r ON r.id = a.albumRoot WHERE r.id IS NULL) AS albums
        `))[0]
        const total = ['info', 'tagLinks', 'comments', 'properties', 'albums'].reduce((sum, key) => sum + Number(row[key]), 0)
        lines.push(`Orphan rows: ${total || 'none'}${total ? ` (images ${row.info}, tag links ${row.tagLinks}, comments ${row.comments}, properties ${row.properties}, albums ${row.albums})` : ''}`)
      }

      if (checks.has('duplicates')) {
        const groups = await query(`
          SELECT uniqueHash, COUNT(*) AS c FROM Images
          WHERE uniqueHash IS NOT NULL AND uniqueHash <> ''
          GROUP BY uniqueHash HAVING c > 1 ORDER BY c DESC LIMIT 10
        `)
        const total = Number((await query(`
          SELECT COUNT(*) AS c FROM (
            SELECT uniqueHash FROM Images WHERE uniqueHash IS NOT NULL AND uniqueHash <> ''
            GROUP BY uniqueHash HAVING COUNT(*) > 1
          ) groups
        `))[0].c)
        lines.push(`Duplicate hash groups: ${total || 'none'}`)
        for (const group of groups) {
          const rows = await query(`SELECT id, name FROM Images WHERE uniqueHash = ${lit(group.uniqueHash)} ORDER BY id LIMIT 6`)
          lines.push(`  ${group.c}x ${rows.map((item) => `#${item.id} ${item.name}`).join(', ')}`)
        }
      }

      if (checks.has('tags')) {
        const { tags } = await loadTags()
        const byId = new Map(tags.map((tag) => [tag.id, tag]))
        const issues = []
        for (const tag of tags) {
          const seen = new Set([tag.id])
          let current = byId.get(tag.pid)
          while (current) {
            if (seen.has(current.id)) {
              issues.push(`cycle at tag #${current.id} ${current.name}`)
              break
            }
            seen.add(current.id)
            current = byId.get(current.pid)
          }
        }
        lines.push(`Tag hierarchy: ${tags.length} tags, ${issues.length ? `${issues.length} cycle(s)` : 'no cycles'}`)
        for (const issue of issues.slice(0, 5)) lines.push(`  ${issue}`)
      }

      if (checks.has('metadata')) {
        const row = (await query(`
          SELECT
            (SELECT COUNT(*) FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE ii.imageid IS NULL) AS noInfo,
            (SELECT COUNT(*) FROM ImageInformation ii LEFT JOIN Images i ON i.id = ii.imageid WHERE i.id IS NOT NULL AND ii.creationDate IS NULL) AS noDate,
            (SELECT COUNT(*) FROM Images i WHERE i.status <> 1) AS hidden
        `))[0]
        lines.push(`Media rows without metadata: ${row.noInfo}; without capture date: ${row.noDate}; non-visible rows: ${row.hidden}`)
      }

      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_sql',
    description: 'Run a read-only SQL statement (SELECT, SHOW, DESCRIBE, EXPLAIN) against a digiKam database and return the rows. Use it for questions the other digiKam tools cannot express; values are read from the live MariaDB schema.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sql: { type: 'string', description: 'One read-only statement.' },
        database: { type: 'string', enum: ['core', 'thumbnails', 'faces', 'similarity'], description: 'Which digiKam schema; defaults to core.' },
        maxRows: { type: 'integer', description: 'Maximum rows returned, 1-1000. Defaults to 200.' },
      },
      required: ['sql'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const sql = String(args.sql ?? '').trim().replace(/;+\s*$/, '')
      if (!sql) throw new Error('provide sql')
      if (sql.includes(';')) throw new Error('run one statement per call')
      if (!/^(select|show|describe|desc|explain|with)\b/i.test(sql)) {
        throw new Error('digikam_sql is read-only; use digikam_fix for changes')
      }
      const schema = { core: settings.database, thumbnails: settings.thumbnails, faces: settings.faces, similarity: settings.similarity }[args.database ?? 'core']
      const maxRows = Math.min(Math.max(Number(args.maxRows ?? 200), 1), 1000)
      const rows = await query(sql, schema)
      if (rows.length === 0) return { text: '(no rows)' }
      const columns = Object.keys(rows[0])
      const shown = rows.slice(0, maxRows)
      const lines = [columns.join('\t')]
      for (const row of shown) lines.push(columns.map((column) => row[column] == null ? 'NULL' : String(row[column])).join('\t'))
      if (rows.length > maxRows) lines.push(`… ${rows.length - maxRows} more row(s) not shown`)
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'digikam_fix',
    description: 'Repair or update the digiKam database. Actions: update_metadata (rating, color/pick label, tags, caption, capture date for selected items), remove_missing_images (drop rows whose files no longer exist), cleanup_orphans (delete dangling rows), rebuild_tag_tree (rebuild the tag hierarchy). Dry-run by default; a real change needs confirm: true and a graceful quit of digiKam (or allowWhileRunning: true). A core-schema backup is written first unless backup: false.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['update_metadata', 'remove_missing_images', 'cleanup_orphans', 'rebuild_tag_tree'],
          description: 'Repair to perform.',
        },
        imageIds: { type: 'array', items: { type: 'integer' }, description: 'Explicit image ids to update (update_metadata only).' },
        filter: {
          type: 'object',
          additionalProperties: false,
          description: 'Select images with the same filters as digikam_search (update_metadata only).',
          properties: {
            query: { type: 'string' },
            album: { type: 'string' },
            tag: { type: 'string' },
            ratingMin: { type: 'integer' },
            ratingMax: { type: 'integer' },
            from: { type: 'string' },
            to: { type: 'string' },
            media: { type: 'string', enum: ['all', 'image', 'video'] },
            untagged: { type: 'boolean' },
            includeHidden: { type: 'boolean' },
          },
        },
        set: {
          type: 'object',
          additionalProperties: false,
          description: 'Values to write (update_metadata only). Omit fields to leave them unchanged.',
          properties: {
            rating: { type: 'integer', description: '0-5 stars.' },
            colorLabel: { type: 'string', enum: Object.keys(COLOR_LABELS), description: 'Color label.' },
            pickLabel: { type: 'string', enum: Object.keys(PICK_LABELS), description: 'Pick label.' },
            addTags: { type: 'array', items: { type: 'string' }, description: 'Tag names or paths to add.' },
            removeTags: { type: 'array', items: { type: 'string' }, description: 'Tag names or paths to remove.' },
            caption: { type: 'string', description: 'Replace the default caption (empty string clears it).' },
            date: { type: 'string', description: 'New capture date, YYYY-MM-DD or YYYY-MM-DD HH:MM:SS.' },
          },
        },
        dryRun: { type: 'boolean', description: 'Preview only; defaults to true.' },
        confirm: { type: 'boolean', description: 'Must be true for a real change.' },
        allowWhileRunning: { type: 'boolean', description: 'Write even though digiKam is running; digiKam may overwrite the change.' },
        backup: { type: 'boolean', description: 'Write a core-schema backup first; defaults to true.' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const action = String(args.action ?? '')
      if (!['update_metadata', 'remove_missing_images', 'cleanup_orphans', 'rebuild_tag_tree'].includes(action)) {
        throw new Error('unknown action')
      }
      const dryRun = args.dryRun !== false
      const running = dryRun ? false : await digikamRunning()
      if (running && args.allowWhileRunning !== true) {
        throw new Error('digiKam is running. Quit it (digiKam → Quit) so it does not overwrite the change, or pass allowWhileRunning: true.')
      }
      if (!dryRun && args.confirm !== true) throw new Error('a real change needs confirm: true (or keep dryRun: true for a preview)')

      if (action === 'update_metadata') return await updateMetadata(args, dryRun)

      if (action === 'remove_missing_images') {
        const scan = await scanMissing({ full: true })
        if (scan.missingFiles.length === 0) return { text: 'No missing files found; nothing to remove.' }
        const ids = scan.missingFiles.map((file) => file.id)
        const preview = [
          `Missing files: ${ids.length}`,
          ...scan.missingFiles.slice(0, 10).map((file) => `  #${file.id} ${file.path}`),
        ]
        if (dryRun) return { text: [`DRY RUN — nothing changed.`, ...preview, 'Re-run with confirm: true to remove these rows.'].join('\n') }
        const backup = args.backup === false ? null : await backupDatabase(settings.database)
        let deleted = 0
        for (let index = 0; index < ids.length; index += 500) {
          const chunk = ids.slice(index, index + 500).join(',')
          const statements = []
          for (const [table, column] of IMAGE_ID_TABLES) statements.push(`DELETE FROM ${table} WHERE ${column} IN (${chunk});`)
          for (const [table, column] of RELATION_TABLES) statements.push(`DELETE FROM ${table} WHERE ${column} IN (${chunk});`)
          statements.push(`DELETE FROM ImageSimilarity WHERE imageid1 IN (${chunk}) OR imageid2 IN (${chunk});`)
          statements.push(`DELETE FROM Images WHERE id IN (${chunk});`)
          await exec(statements.join('\n'))
          try { await exec(`DELETE FROM Thumbnails WHERE id IN (${chunk});`, settings.thumbnails) } catch { /* thumbnails are disposable */ }
          deleted += chunk.split(',').length
        }
        return {
          text: [
            `Removed ${deleted} image row(s) whose files are gone.`,
            backup ? `Backup: ${backup.file} (${Math.round(backup.bytes / 1024 / 1024)} MB)` : 'Backup skipped.',
            'Restart digiKam, then run a collection rescan if the count looks stale.',
          ].join('\n'),
        }
      }

      if (action === 'cleanup_orphans') {
        const before = Number((await query(`
          SELECT
            (SELECT COUNT(*) FROM ImageInformation x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) +
            (SELECT COUNT(*) FROM ImageTags x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) +
            (SELECT COUNT(*) FROM ImageComments x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) +
            (SELECT COUNT(*) FROM ImageProperties x LEFT JOIN Images i ON i.id = x.imageid WHERE i.id IS NULL) AS c
        `))[0].c)
        if (before === 0) return { text: 'No orphan rows found; nothing to clean.' }
        if (dryRun) return { text: `DRY RUN — ${before} orphan row(s) found. Re-run with confirm: true to delete them.` }
        const backup = args.backup === false ? null : await backupDatabase(settings.database)
        const statements = []
        for (const [table, column] of [...IMAGE_ID_TABLES, ...RELATION_TABLES]) {
          statements.push(`DELETE t FROM ${table} t LEFT JOIN Images i ON i.id = t.${column} WHERE i.id IS NULL;`)
        }
        statements.push('DELETE FROM ImageSimilarity WHERE imageid1 NOT IN (SELECT id FROM Images) OR imageid2 NOT IN (SELECT id FROM Images);')
        statements.push('DELETE FROM Albums WHERE albumRoot NOT IN (SELECT id FROM AlbumRoots);')
        await exec(statements.join('\n'))
        try { await exec('DELETE t FROM Thumbnails t LEFT JOIN digikam.Images i ON i.id = t.id WHERE i.id IS NULL;', settings.thumbnails) } catch { /* ignore */ }
        return { text: [`Deleted ${before} orphan row(s).`, backup ? `Backup: ${backup.file}` : 'Backup skipped.'].join('\n') }
      }

      // rebuild_tag_tree
      const { tags, byId } = await loadTags()
      const pairs = []
      for (const tag of tags) {
        const seen = new Set()
        let current = byId.get(tag.pid)
        while (current && !seen.has(current.id)) {
          seen.add(current.id)
          pairs.push([tag.id, current.id])
          current = byId.get(current.pid)
        }
      }
      const current = Number((await query('SELECT COUNT(*) AS c FROM TagsTree'))[0].c)
      if (dryRun) return { text: `DRY RUN — TagsTree has ${current} rows; ${pairs.length} rows would be written. Re-run with confirm: true.` }
      const backup = args.backup === false ? null : await backupDatabase(settings.database)
      const statements = ['DELETE FROM TagsTree;']
      for (let index = 0; index < pairs.length; index += 1000) {
        const chunk = pairs.slice(index, index + 1000).map(([id, pid]) => `(${id},${pid})`).join(',')
        statements.push(`INSERT INTO TagsTree (id, pid) VALUES ${chunk};`)
      }
      await exec(statements.join('\n'))
      return { text: [`Rebuilt TagsTree: ${pairs.length} hierarchy row(s) (was ${current}).`, backup ? `Backup: ${backup.file}` : 'Backup skipped.'].join('\n') }
    },
  })

  // ------------------------------------------------------- update_metadata impl

  async function updateMetadata(args, dryRun) {
    const set = args.set ?? {}
    const fields = Object.keys(set).filter((key) => set[key] !== undefined && set[key] !== null)
    if (fields.length === 0) throw new Error('set at least one field in `set`')
    const { where } = await buildFilter(args.filter ?? {})
    let ids
    if (Array.isArray(args.imageIds) && args.imageIds.length) {
      ids = args.imageIds.map((id) => intOf(id, 'imageId'))
    } else if (args.filter) {
      const rows = await query(`
        SELECT i.id FROM Images i
        LEFT JOIN ImageInformation ii ON ii.imageid = i.id
        WHERE ${where}
        ORDER BY i.id LIMIT 5001
      `)
      if (rows.length > 5000) throw new Error('the filter selects more than 5000 images; narrow it before writing')
      ids = rows.map((row) => Number(row.id))
    } else {
      throw new Error('provide imageIds or filter')
    }
    if (ids.length === 0) throw new Error('no images match')

    const statements = []
    const notes = []
    if (set.rating !== undefined) {
      const rating = intOf(set.rating, 'rating')
      if (rating < 0 || rating > 5) throw new Error('rating must be 0-5')
      statements.push(`UPDATE ImageInformation SET rating = ${rating} WHERE imageid IN (${ids.join(',')});`)
      notes.push(`rating → ${rating}`)
    }
    if (set.date !== undefined) {
      const date = dateOf(set.date)
      statements.push(`UPDATE ImageInformation SET creationDate = ${lit(date)}, digitizationDate = COALESCE(digitizationDate, ${lit(date)}) WHERE imageid IN (${ids.join(',')});`)
      notes.push(`capture date → ${date}`)
    }
    for (const [key, mapping, label] of [['colorLabel', COLOR_LABELS, 'color label'], ['pickLabel', PICK_LABELS, 'pick label']]) {
      if (set[key] === undefined) continue
      const tagName = mapping[String(set[key])]
      if (!tagName) throw new Error(`unknown ${key}; use one of: ${Object.keys(mapping).join(', ')}`)
      const { tags } = await loadTags()
      const siblingIds = Object.values(mapping).map((name) => tags.find((tag) => tag.name === name)?.id).filter((id) => id != null)
      const chosen = tags.find((tag) => tag.name === tagName)
      if (!chosen) throw new Error(`internal tag ${tagName} is missing; open digiKam once so it recreates it`)
      statements.push(`DELETE FROM ImageTags WHERE imageid IN (${ids.join(',')}) AND tagid IN (${siblingIds.join(',')});`)
      statements.push(`INSERT IGNORE INTO ImageTags (imageid, tagid) SELECT i.id, ${chosen.id} FROM Images i WHERE i.id IN (${ids.join(',')});`)
      notes.push(`${label} → ${String(set[key])}`)
    }
    for (const raw of set.addTags ?? []) {
      const tag = await resolveSingleTag(raw)
      statements.push(`INSERT IGNORE INTO ImageTags (imageid, tagid) SELECT i.id, ${tag.id} FROM Images i WHERE i.id IN (${ids.join(',')});`)
      notes.push(`+ tag ${tag.name}`)
    }
    for (const raw of set.removeTags ?? []) {
      const tag = await resolveSingleTag(raw)
      statements.push(`DELETE FROM ImageTags WHERE imageid IN (${ids.join(',')}) AND tagid = ${tag.id};`)
      notes.push(`- tag ${tag.name}`)
    }
    if (set.caption !== undefined) {
      const caption = String(set.caption)
      statements.push(`DELETE FROM ImageComments WHERE imageid IN (${ids.join(',')}) AND type = 1;`)
      if (caption !== '') {
        statements.push(`INSERT INTO ImageComments (imageid, type, language, author, date, comment) SELECT i.id, 1, 'x-default', '', NOW(), ${lit(caption)} FROM Images i WHERE i.id IN (${ids.join(',')});`)
      }
      notes.push(caption === '' ? 'caption cleared' : 'caption replaced')
    }

    const preview = `Selected ${ids.length} image(s): ${ids.slice(0, 10).join(', ')}${ids.length > 10 ? ', …' : ''}.`
    if (dryRun) {
      return { text: ['DRY RUN — nothing changed.', preview, `Would set: ${notes.join('; ')}`, 'Re-run with confirm: true to apply.'].join('\n') }
    }
    const backup = args.backup === false ? null : await backupDatabase(settings.database)
    await exec(`START TRANSACTION;\n${statements.join('\n')}\nCOMMIT;`)
    return {
      text: [
        `Updated ${ids.length} image(s): ${notes.join('; ')}.`,
        backup ? `Backup: ${backup.file} (${Math.round(backup.bytes / 1024 / 1024)} MB)` : 'Backup skipped.',
        'Restart digiKam to see the change; a running instance may hold stale values in memory.',
      ].join('\n'),
    }
  }

  // ------------------------------------------------------------------ helpers

  return () => {}
}

function passwordFromEnvFile() {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  try {
    for (const line of readFileSync(join(dshHome, '.env'), 'utf8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?DIGIKAM_DB_PASSWORD\s*=\s*(.*)$/.exec(line)
      if (match) return match[1].trim().replace(/^(['"])(.*)\1$/, '$2')
    }
  } catch {
    /* no env file: fall through to the config-only path */
  }
  return ''
}

function parseTable(text) {
  const lines = String(text).split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return []
  const header = lines[0].split('\t')
  const rows = []
  for (let index = 1; index < lines.length; index += 1) {
    const cells = lines[index].split('\t')
    const row = {}
    for (let column = 0; column < header.length; column += 1) row[header[column]] = unescapeCell(cells[column] ?? 'NULL')
    rows.push(row)
  }
  return rows
}

function unescapeCell(value) {
  if (value === 'NULL') return null
  return value.replace(/\\(.)/g, (_match, character) => {
    if (character === 'n') return '\n'
    if (character === 't') return '\t'
    if (character === 'r') return '\r'
    if (character === '0') return '\0'
    if (character === 'Z') return '\x1a'
    return character
  })
}

function expandHome(path) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}
