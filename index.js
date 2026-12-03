/**
 * digiKam tools for DeepSeek Harness.
 *
 * Read and repair a digiKam collection that lives in MariaDB. All queries go
 * through the Homebrew `mariadb` client over TCP, so no database driver is
 * needed and the tools work in the same profile on any machine that can run
 * digiKam's own database client.
 */
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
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
      const resolved = resolveRoot(root)
      root.base = resolved.base
      root.mount = resolved.mount
      root.mounted = resolved.mount !== '' && existsSync(resolved.mount)
    }
    for (const album of albums) {
      const root = rootById.get(album.rootId)
      album.root = root
      album.folder = root ? albumFolder(root, album) : ''
    }
    const albumById = new Map(albums.map((album) => [album.id, album]))
    return { roots, albums, albumById, rootById }
  }

  function resolveRoot(root) {
    if (root.type === 1) return { base: root.specificPath, mount: root.specificPath }
    if (root.specificPath.startsWith('/') && existsSync(root.specificPath)) return { base: root.specificPath, mount: root.specificPath }
    const labels = []
    const match = /label=([^&]+)/.exec(root.identifier ?? '')
    if (match) {
      try { labels.push(decodeURIComponent(match[1])) } catch { labels.push(match[1]) }
    }
    if (root.label) labels.push(root.label)
    const user = process.env.USER ?? ''
    let mount = ''
    for (const label of labels) {
      const candidates = [`/Volumes/${label}`, `/media/${label}`, `/media/${user}/${label}`, `/run/media/${user}/${label}`]
      for (const candidate of candidates) {
        if (candidate && existsSync(candidate)) { mount = candidate; break }
      }
      if (mount) break
    }
    if (!mount) mount = labels.length ? `/Volumes/${labels[0]}` : ''
    const relative = root.specificPath === '/' ? '' : root.specificPath
    return { base: mount.replace(/\/+$/, '') + relative, mount }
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
    const metadata = (condition) => `EXISTS (SELECT 1 FROM ImageMetadata m WHERE m.imageid = i.id AND ${condition})`
    const positions = (condition) => `EXISTS (SELECT 1 FROM ImagePositions p WHERE p.imageid = i.id AND ${condition})`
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
    if (filter.year != null) clauses.push(`YEAR(ii.creationDate) = ${intOf(filter.year, 'year')}`)
    if (filter.tag) {
      const ids = await resolveTagIds(filter.tag)
      clauses.push(ids.length ? `i.id IN (SELECT imageid FROM ImageTags WHERE tagid IN (${ids.join(',')}))` : '1 = 0')
    }
    if (filter.untagged === true) clauses.push('NOT EXISTS (SELECT 1 FROM ImageTags it WHERE it.imageid = i.id)')
    if (filter.cameraMake) clauses.push(metadata(`m.make LIKE ${lit(`%${likeTerm(filter.cameraMake)}%`)}`))
    if (filter.cameraModel) clauses.push(metadata(`m.model LIKE ${lit(`%${likeTerm(filter.cameraModel)}%`)}`))
    if (filter.lens) clauses.push(metadata(`m.lens LIKE ${lit(`%${likeTerm(filter.lens)}%`)}`))
    if (filter.isoMin != null) clauses.push(metadata(`m.sensitivity >= ${intOf(filter.isoMin, 'isoMin')}`))
    if (filter.isoMax != null) clauses.push(metadata(`m.sensitivity <= ${intOf(filter.isoMax, 'isoMax')}`))
    if (filter.apertureMin != null) clauses.push(metadata(`m.aperture >= ${Number(filter.apertureMin)}`))
    if (filter.apertureMax != null) clauses.push(metadata(`m.aperture <= ${Number(filter.apertureMax)}`))
    if (filter.focalMin != null) clauses.push(metadata(`m.focalLength >= ${Number(filter.focalMin)}`))
    if (filter.focalMax != null) clauses.push(metadata(`m.focalLength <= ${Number(filter.focalMax)}`))
    if (filter.hasGps === true) clauses.push(positions('p.latitudeNumber IS NOT NULL AND p.longitudeNumber IS NOT NULL'))
    if (filter.hasGps === false) clauses.push(`NOT ${positions('p.latitudeNumber IS NOT NULL AND p.longitudeNumber IS NOT NULL')}`)
    if (filter.latMin != null) clauses.push(positions(`p.latitudeNumber >= ${Number(filter.latMin)}`))
    if (filter.latMax != null) clauses.push(positions(`p.latitudeNumber <= ${Number(filter.latMax)}`))
    if (filter.lonMin != null) clauses.push(positions(`p.longitudeNumber >= ${Number(filter.lonMin)}`))
    if (filter.lonMax != null) clauses.push(positions(`p.longitudeNumber <= ${Number(filter.lonMax)}`))
    if (filter.colorLabel) {
      const name = COLOR_LABELS[String(filter.colorLabel)]
      if (!name) throw new Error(`unknown colorLabel; use one of: ${Object.keys(COLOR_LABELS).join(', ')}`)
      const id = await internalTagId(name)
      clauses.push(id == null ? '1 = 0' : `i.id IN (SELECT imageid FROM ImageTags WHERE tagid = ${id})`)
    }
    if (filter.pickLabel) {
      const name = PICK_LABELS[String(filter.pickLabel)]
      if (!name) throw new Error(`unknown pickLabel; use one of: ${Object.keys(PICK_LABELS).join(', ')}`)
      const id = await internalTagId(name)
      clauses.push(id == null ? '1 = 0' : `i.id IN (SELECT imageid FROM ImageTags WHERE tagid = ${id})`)
    }
    return { where: clauses.length ? clauses.join(' AND ') : '1 = 1', collections }
  }

  async function internalTagId(name) {
    const { tags } = await loadTags()
    return tags.find((tag) => tag.name === name)?.id ?? null
  }

  const SORTS = {
    date_desc: 'ii.creationDate DESC, i.id DESC',
    date_asc: 'ii.creationDate ASC, i.id ASC',
    rating_desc: 'COALESCE(ii.rating, 0) DESC, ii.creationDate DESC',
    name: 'i.name ASC, i.id ASC',
    modified_desc: 'i.modificationDate DESC, i.id DESC',
    random: 'RAND()',
  }

  async function selectImages(filter, limit, offset = 0) {
    const { where, collections } = await buildFilter(filter)
    const order = SORTS[String(filter.sort ?? 'date_desc')]
    if (!order) throw new Error(`unknown sort; use one of: ${Object.keys(SORTS).join(', ')}`)
    const rows = await query(`
      SELECT i.id, i.name, i.album, i.status, i.category, i.fileSize,
             ii.rating, ii.creationDate, ii.format, ii.width, ii.height
      FROM Images i
      LEFT JOIN ImageInformation ii ON ii.imageid = i.id
      WHERE ${where}
      ORDER BY ${order}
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

  const selectionParameters = {
    query: { type: 'string', description: 'Case-insensitive substring of the file name.' },
    album: { type: 'string', description: 'Case-insensitive substring of the album folder path.' },
    tag: { type: 'string', description: 'Tag id, exact tag name, or tag path substring. Matching tags include their sub-tags.' },
    ratingMin: { type: 'integer', description: 'Minimum star rating, 0-5.' },
    ratingMax: { type: 'integer', description: 'Maximum star rating, 0-5.' },
    from: { type: 'string', description: 'Earliest capture date, YYYY-MM-DD.' },
    to: { type: 'string', description: 'Latest capture date, YYYY-MM-DD (inclusive).' },
    year: { type: 'integer', description: 'Exact capture year.' },
    media: { type: 'string', enum: ['all', 'image', 'video'], description: 'Media type filter; defaults to all.' },
    untagged: { type: 'boolean', description: 'Only items without any tag.' },
    includeHidden: { type: 'boolean', description: 'Include items hidden in digiKam; default false.' },
    cameraMake: { type: 'string', description: 'Camera make substring, e.g. Apple or Canon.' },
    cameraModel: { type: 'string', description: 'Camera model substring.' },
    lens: { type: 'string', description: 'Lens name substring.' },
    isoMin: { type: 'integer', description: 'Minimum ISO sensitivity.' },
    isoMax: { type: 'integer', description: 'Maximum ISO sensitivity.' },
    apertureMin: { type: 'number', description: 'Minimum f-number (wider aperture).' },
    apertureMax: { type: 'number', description: 'Maximum f-number.' },
    focalMin: { type: 'number', description: 'Minimum focal length in mm.' },
    focalMax: { type: 'number', description: 'Maximum focal length in mm.' },
    hasGps: { type: 'boolean', description: 'true for items with GPS coordinates, false for items without.' },
    latMin: { type: 'number', description: 'South bound of a GPS box.' },
    latMax: { type: 'number', description: 'North bound of a GPS box.' },
    lonMin: { type: 'number', description: 'West bound of a GPS box.' },
    lonMax: { type: 'number', description: 'East bound of a GPS box.' },
    colorLabel: { type: 'string', enum: Object.keys(COLOR_LABELS), description: 'digiKam color label.' },
    pickLabel: { type: 'string', enum: Object.keys(PICK_LABELS), description: 'digiKam pick label.' },
    sort: { type: 'string', enum: ['date_desc', 'date_asc', 'rating_desc', 'name', 'modified_desc', 'random'], description: 'Result order; defaults to date_desc.' },
  }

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
        ...selectionParameters,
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
        const target = nfc(String(args.path)).replace(/\/+$/, '')
        const matches = collections.albums
          .filter((album) => target === nfc(album.folder) || target.startsWith(`${nfc(album.folder).replace(/\/+$/, '')}/`))
          .sort((left, right) => right.folder.length - left.folder.length)
        if (matches.length === 0) throw new Error(`path ${args.path} is not inside a known digiKam album`)
        const album = matches[0]
        const fileName = target.slice(nfc(album.folder).replace(/\/+$/, '').length + 1)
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

  let tagTriggerCache
  async function tagTriggersPresent() {
    if (tagTriggerCache === undefined) {
      const rows = await query(`SELECT COUNT(*) AS c FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table = 'Tags'`)
      tagTriggerCache = Number(rows[0].c) > 0
    }
    return tagTriggerCache
  }

  let tagIndexCache = null
  let tagPathCache = null

  async function tagIndex() {
    if (!tagIndexCache) {
      const { tags, byId, pathOf } = await loadTags()
      tagIndexCache = byId
      tagPathCache = pathOf
    }
    return tagIndexCache
  }

  function resetTagCache() {
    tagIndexCache = null
    tagPathCache = null
  }

  async function subtreeIds(rootId) {
    const rows = await query(`SELECT id FROM TagsTree WHERE pid = ${rootId}`)
    return [rootId, ...rows.map((row) => Number(row.id))]
  }

  async function ancestorsOf(tag) {
    const index = await tagIndex()
    const list = []
    let current = tag
    const seen = new Set([tag.id])
    while (current && current.pid >= 0) {
      const parent = index.get(current.pid)
      if (!parent || seen.has(parent.id)) break
      seen.add(parent.id)
      list.push(parent)
      current = parent
    }
    return list
  }

  async function resolveTagExact(ref) {
    const text = String(ref ?? '').trim()
    if (!text) throw new Error('tag reference is empty')
    const { tags, pathOf, byId } = await loadTags()
    if (/^\d+$/.test(text) && byId.has(Number(text))) return byId.get(Number(text))
    const matches = tags.filter((tag) => tag.name.toLowerCase() === text.toLowerCase() || pathOf(tag).toLowerCase() === text.toLowerCase())
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) throw new Error(`tag ${JSON.stringify(ref)} is ambiguous: ${matches.map((tag) => `${pathOf(tag)} (#${tag.id})`).join(', ')}`)
    throw new Error(`tag ${JSON.stringify(ref)} not found`)
  }

  async function rebuildSubtreeStatements(rootId, overrides = new Map()) {
    const index = await tagIndex()
    const ids = await subtreeIds(rootId)
    const statements = [`DELETE FROM TagsTree WHERE id IN (${ids.join(',')});`]
    for (const id of ids) {
      const tag = index.get(id)
      if (!tag) continue
      let parentId = overrides.has(id) ? overrides.get(id) : tag.pid
      const seen = new Set([id])
      while (parentId >= 0) {
        const parent = index.get(parentId)
        if (!parent || seen.has(parent.id)) break
        seen.add(parent.id)
        statements.push(`INSERT INTO TagsTree (id, pid) VALUES (${id}, ${parent.id});`)
        parentId = parent.pid
      }
    }
    return statements
  }

  ctx.tools.register({
    name: 'digikam_tag_admin',
    description: 'Inspect and change the digiKam tag hierarchy: show the tree, create, rename, move, merge or delete tags. Dry-run by default; a real change needs confirm: true, a backup, and a quit digiKam (or allowWhileRunning: true).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['tree', 'create', 'rename', 'move', 'merge', 'delete'], description: 'Operation.' },
        tag: { type: 'string', description: 'Source tag: id, exact name or full path.' },
        name: { type: 'string', description: 'New name for rename, or name for create.' },
        parent: { type: 'string', description: 'Parent tag for create/move; omit for a root tag.' },
        target: { type: 'string', description: 'Merge destination tag.' },
        recursive: { type: 'boolean', description: 'For delete: remove the tag and its whole subtree.' },
        reparentTo: { type: 'string', description: 'For delete: move child tags there instead of deleting them.' },
        includeInternal: { type: 'boolean', description: 'For tree: include internal tags such as color labels.' },
        limit: { type: 'integer', description: 'For tree: maximum lines, defaults to 200.' },
        dryRun: { type: 'boolean', description: 'Preview only; defaults to true.' },
        confirm: { type: 'boolean', description: 'Must be true for a real change.' },
        allowWhileRunning: { type: 'boolean', description: 'Write even though digiKam is running.' },
        backup: { type: 'boolean', description: 'Back up the core schema first; defaults to true.' },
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
      if (!['tree', 'create', 'rename', 'move', 'merge', 'delete'].includes(action)) throw new Error('unknown action')
      if (action === 'tree') return tagTree(args)
      const dryRun = args.dryRun !== false
      if (!dryRun && (await digikamRunning()) && args.allowWhileRunning !== true) {
        throw new Error('digiKam is running. Quit it (digiKam → Quit) or pass allowWhileRunning: true.')
      }
      if (!dryRun && args.confirm !== true) throw new Error('a real change needs confirm: true')

      const tag = args.tag ? await resolveTagExact(args.tag) : null
      const triggers = await tagTriggersPresent()
      const statements = []
      let summary = ''

      if (action === 'create') {
        const name = String(args.name ?? '').trim()
        if (!name) throw new Error('create needs a name')
        if (name.includes('/')) throw new Error('the name must not contain "/"')
        const parent = args.parent ? await resolveTagExact(args.parent) : null
        const parentId = parent ? parent.id : 0
        const siblings = await query(`SELECT id, name FROM Tags WHERE pid = ${parentId}`)
        if (siblings.some((row) => String(row.name).toLowerCase() === name.toLowerCase())) {
          throw new Error(`tag ${JSON.stringify(name)} already exists under that parent`)
        }
        const nextId = Number((await query(`
          SELECT GREATEST(
            COALESCE((SELECT MAX(id) FROM Tags), 0),
            COALESCE((SELECT MAX(id) FROM TagsTree), 0),
            COALESCE((SELECT MAX(tagid) FROM ImageTags), 0),
            COALESCE((SELECT MAX(tagid) FROM ImageTagProperties), 0)
          ) + 1 AS id
        `))[0].id)
        statements.push(`INSERT INTO Tags (id, pid, name, icon, iconkde) VALUES (${nextId}, ${parentId}, ${lit(name)}, NULL, NULL);`)
        if (!triggers) {
          const rootTag = (await tagIndex()).get(0)
          const ancestors = parent ? [parent, ...await ancestorsOf(parent)] : (rootTag ? [rootTag] : [])
          for (const ancestor of ancestors) {
            statements.push(`INSERT INTO TagsTree (id, pid) VALUES (${nextId}, ${ancestor.id});`)
          }
        }
        summary = `create tag ${JSON.stringify(name)} (#${nextId}) under ${parent ? parent.name : 'root'}`
      }

      if (action === 'rename') {
        if (!tag) throw new Error('rename needs a tag')
        const name = String(args.name ?? '').trim()
        if (!name || name.includes('/')) throw new Error('rename needs a plain name without "/"')
        statements.push(`UPDATE Tags SET name = ${lit(name)} WHERE id = ${tag.id};`)
        summary = `rename #${tag.id} ${tag.name} → ${name}`
      }

      if (action === 'move') {
        if (!tag) throw new Error('move needs a tag')
        const parent = args.parent ? await resolveTagExact(args.parent) : null
        const parentId = parent ? parent.id : 0
        if (parent && (await subtreeIds(tag.id)).includes(parent.id)) throw new Error('cannot move a tag into its own subtree')
        if (parentId === tag.pid) throw new Error('tag is already there')
        statements.push(`UPDATE Tags SET pid = ${parentId} WHERE id = ${tag.id};`)
        if (!triggers) statements.push(...await rebuildSubtreeStatements(tag.id, new Map([[tag.id, parentId]])))
        summary = `move #${tag.id} ${tag.name} → ${parent ? parent.name : 'root'}`
      }

      if (action === 'merge') {
        if (!tag) throw new Error('merge needs a tag')
        const target = await resolveTagExact(args.target ?? '')
        if (target.id === tag.id) throw new Error('source and target are the same tag')
        if ((await subtreeIds(tag.id)).includes(target.id)) throw new Error('cannot merge a tag into its own subtree')
        statements.push(`INSERT IGNORE INTO ImageTags (imageid, tagid) SELECT imageid, ${target.id} FROM ImageTags WHERE tagid = ${tag.id};`)
        statements.push(`UPDATE ImageTagProperties SET tagid = ${target.id} WHERE tagid = ${tag.id};`)
        const children = await query(`SELECT id FROM Tags WHERE pid = ${tag.id}`)
        for (const child of children) {
          const childId = Number(child.id)
          statements.push(`UPDATE Tags SET pid = ${target.id} WHERE id = ${childId};`)
          if (!triggers) statements.push(...await rebuildSubtreeStatements(childId, new Map([[childId, target.id]])))
        }
        statements.push(`DELETE FROM ImageTags WHERE tagid = ${tag.id};`)
        statements.push(`DELETE FROM ImageTagProperties WHERE tagid = ${tag.id};`)
        if (!triggers) statements.push(`DELETE FROM TagsTree WHERE id = ${tag.id} OR pid = ${tag.id};`)
        statements.push(`DELETE FROM Tags WHERE id = ${tag.id};`)
        summary = `merge ${tag.name} (#${tag.id}) into ${target.name} (#${target.id})`
      }

      if (action === 'delete') {
        if (!tag) throw new Error('delete needs a tag')
        if (tag.id === 0) throw new Error('cannot delete the internal root tag')
        const children = await query(`SELECT id, name FROM Tags WHERE pid = ${tag.id}`)
        if (children.length > 0 && args.recursive !== true && !args.reparentTo) {
          throw new Error(`tag #${tag.id} has ${children.length} child tag(s); pass recursive: true or reparentTo`)
        }
        const ids = args.recursive === true ? await subtreeIds(tag.id) : [tag.id]
        const reparent = args.reparentTo ? await resolveTagExact(args.reparentTo) : null
        if (reparent && ids.includes(reparent.id)) throw new Error('cannot reparent into a tag being deleted')
        for (const child of children) {
          const childId = Number(child.id)
          if (ids.includes(childId)) continue
          const parentId = reparent ? reparent.id : 0
          statements.push(`UPDATE Tags SET pid = ${parentId} WHERE id = ${childId};`)
          if (!triggers) statements.push(...await rebuildSubtreeStatements(childId, new Map([[childId, parentId]])))
        }
        statements.push(`DELETE FROM ImageTags WHERE tagid IN (${ids.join(',')});`)
        statements.push(`DELETE FROM ImageTagProperties WHERE tagid IN (${ids.join(',')});`)
        if (!triggers) statements.push(`DELETE FROM TagsTree WHERE id IN (${ids.join(',')}) OR pid IN (${ids.join(',')});`)
        statements.push(`DELETE FROM Tags WHERE id IN (${ids.join(',')});`)
        summary = `delete ${tag.name} (#${tag.id})${args.recursive === true ? ` and ${ids.length - 1} descendant(s)` : ''}`
      }

      if (dryRun) return { text: `DRY RUN — would ${summary}. Re-run with confirm: true to apply.` }
      const backup = args.backup === false ? null : await backupDatabase(settings.database)
      await exec(`START TRANSACTION;\n${statements.join('\n')}\nCOMMIT;`)
      resetTagCache()
      return { text: [`Done: ${summary}.`, backup ? `Backup: ${backup.file}` : 'Backup skipped.'].join('\n') }
    },
  })

  async function tagTree(args = {}) {
    const { tags, pathOf } = await loadTags()
    const counts = new Map()
    for (const row of await query('SELECT tagid, COUNT(*) AS c FROM ImageTags GROUP BY tagid')) counts.set(Number(row.tagid), Number(row.c))
    const children = new Map()
    for (const tag of tags) {
      if (!children.has(tag.pid)) children.set(tag.pid, [])
      children.get(tag.pid).push(tag)
    }
    const limit = Math.min(Math.max(Number(args.limit ?? 200), 1), 2000)
    const includeInternal = args.includeInternal === true
    const lines = []
    const walk = (parentId, depth) => {
      for (const tag of (children.get(parentId) ?? []).sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))) {
        if (lines.length >= limit) return
        if (tag.name === '_Digikam_root_tag_') { walk(tag.id, depth); continue }
        if (tag.name === '_Digikam_Internal_Tags_') {
          if (includeInternal) walk(tag.id, depth)
          continue
        }
        const path = pathOf(tag)
        lines.push(`${'  '.repeat(depth)}#${tag.id} ${tag.name} (${counts.get(tag.id) ?? 0})${path !== tag.name ? `  ${path}` : ''}`)
        walk(tag.id, depth + 1)
      }
    }
    walk(0, 0)
    if (lines.length === 0) return { text: 'No tags yet.' }
    return { text: lines.join('\n') + (lines.length >= limit ? `\n… limit ${limit} reached (${tags.length} tags total)` : '') }
  }

  async function findPeopleRoot(explicit) {
    const { tags, pathOf } = await loadTags()
    if (explicit) return resolveTagExact(explicit)
    const match = tags.find((tag) => tag.pid === 0 && /^(ľudia|people|osoby|lidé|lide|personen|família|familia)$/i.test(tag.name))
    if (match) return match
    throw new Error(`no people root tag found; pass root with one of: ${tags.filter((tag) => tag.pid === 0 && !tag.name.startsWith('_')).slice(0, 8).map((tag) => tag.name).join(', ')}`)
  }

  ctx.tools.register({
    name: 'digikam_people',
    description: 'Work with people in digiKam: list people with photo counts, show photos of one person, or list photos that were face-scanned but have no person tag. People are the leaf tags under the Ľudia/People root tag.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        person: { type: 'string', description: 'Person tag: id, name or full path. Omit to list people.' },
        unassigned: { type: 'boolean', description: 'List photos with the face-scan tag that have no person tag.' },
        root: { type: 'string', description: 'Override the people root tag.' },
        limit: { type: 'integer', description: 'Maximum results, 1-500. Defaults to 50.' },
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
      const root = await findPeopleRoot(args.root)
      const peopleIds = await subtreeIds(root.id)

      if (args.person) {
        const person = await resolveTagExact(args.person)
        if (!peopleIds.includes(person.id)) throw new Error(`#${person.id} ${person.name} is not under the people root ${root.name}`)
        const { rows, collections, tagsByImage } = await selectImages({ tag: String(person.id), sort: 'date_desc' }, limit, offset)
        if (rows.length === 0) return { text: `No photos tagged ${person.name}.` }
        return {
          text: [`${person.name}: ${rows.length} photo(s)${rows.length === limit ? `, page ${Math.floor(offset / limit) + 1}` : ''}`]
            .concat(rows.map((row) => describeRow(row, collections, tagsByImage))).join('\n'),
        }
      }

      if (args.unassigned === true) {
        const scanTags = await resolveTagIds('Scanned for Faces')
        if (scanTags.length === 0) return { text: 'No "Scanned for Faces" tag; digiKam has not scanned faces in this collection.' }
        const where = [
          'i.status = 1',
          `i.id IN (SELECT imageid FROM ImageTags WHERE tagid IN (${scanTags.join(',')}))`,
          `i.id NOT IN (SELECT imageid FROM ImageTags WHERE tagid IN (${peopleIds.join(',')}))`,
        ].join(' AND ')
        const rows = await query(`
          SELECT i.id, i.name, i.album, i.status, i.category, i.fileSize,
                 ii.rating, ii.creationDate, ii.format, ii.width, ii.height
          FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id
          WHERE ${where}
          ORDER BY ii.creationDate DESC, i.id DESC
          LIMIT ${limit} OFFSET ${offset}
        `)
        if (rows.length === 0) return { text: 'Every face-scanned photo already has a person tag.' }
        const collections = await loadCollections()
        const tagsByImage = await loadImageTags(rows.map((row) => Number(row.id)))
        return {
          text: [`${rows.length} face-scanned photo(s) without a person tag:`]
            .concat(rows.map((row) => describeRow(row, collections, tagsByImage))).join('\n'),
        }
      }

      const countRows = await query(`SELECT tagid, COUNT(*) AS c FROM ImageTags WHERE tagid IN (${peopleIds.join(',')}) GROUP BY tagid`)
      const counts = new Map(countRows.map((row) => [Number(row.tagid), Number(row.c)]))
      const { tags, byId, pathOf } = await loadTags()
      const hasChildren = new Set(tags.filter((tag) => peopleIds.includes(tag.pid)).map((tag) => tag.pid))
      const people = peopleIds
        .map((id) => byId.get(id))
        .filter((tag) => tag && tag.id !== root.id && !hasChildren.has(tag.id))
        .map((tag) => ({ tag, count: counts.get(tag.id) ?? 0 }))
        .sort((left, right) => right.count - left.count)
        .slice(offset, offset + limit)
      if (people.length === 0) return { text: `No people under ${pathOf(root)}.` }
      const lines = people.map(({ tag, count }) => `#${tag.id}  ${count} photo(s)  ${pathOf(tag)}`)
      return { text: [`People under ${pathOf(root)} (${people.length}):`].concat(lines).join('\n') }
    },
  })

  function nfc(value) {
    return String(value).normalize('NFC')
  }

  function humanBytes(bytes) {
    const value = Number(bytes ?? 0)
    if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(1)} TB`
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
    return `${Math.round(value / 1024)} KB`
  }

  ctx.tools.register({
    name: 'digikam_stats',
    description: 'Summarize the digiKam library: totals and storage by year, months of one year, camera/lens usage, ISO and aperture distribution, ratings and labels, top tags and biggest albums, GPS coverage.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        year: { type: 'integer', description: 'Show the month breakdown for this capture year.' },
        top: { type: 'integer', description: 'How many entries per ranking, 3-50. Defaults to 10.' },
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
      const top = Math.min(Math.max(Number(args.top ?? 10), 3), 50)
      const lines = []
      const totals = await query(`
        SELECT i.category, COUNT(*) AS c, COALESCE(SUM(i.fileSize), 0) AS bytes
        FROM Images i WHERE i.status = 1 GROUP BY i.category
      `)
      const images = totals.find((row) => Number(row.category) === 1) ?? { c: 0, bytes: 0 }
      const videos = totals.find((row) => Number(row.category) === 2) ?? { c: 0, bytes: 0 }
      lines.push(`Library: ${images.c} images (${humanBytes(images.bytes)}), ${videos.c} videos (${humanBytes(videos.bytes)})`)

      const years = await query(`
        SELECT YEAR(ii.creationDate) AS y, COUNT(*) AS c
        FROM Images i JOIN ImageInformation ii ON ii.imageid = i.id
        WHERE i.status = 1 AND ii.creationDate IS NOT NULL
        GROUP BY y ORDER BY y DESC LIMIT 60
      `)
      if (years.length) {
        const recent = years.slice(0, 12).reverse()
        lines.push(`By year (newest first): ${years.map((row) => `${row.y}:${row.c}`).join('  ')}`)
        lines.push(`Last 12 years: ${recent.map((row) => `${row.y} ${row.c}`).join(' · ')}`)
      }

      if (args.year != null) {
        const months = await query(`
          SELECT MONTH(ii.creationDate) AS m, COUNT(*) AS c
          FROM Images i JOIN ImageInformation ii ON ii.imageid = i.id
          WHERE i.status = 1 AND YEAR(ii.creationDate) = ${intOf(args.year, 'year')}
          GROUP BY m ORDER BY m
        `)
        if (months.length) lines.push(`${args.year}: ${months.map((row) => `${String(row.m).padStart(2, '0')}/${row.c}`).join(' ')}`)
      }

      const cameras = await query(`
        SELECT COALESCE(NULLIF(m.make, ''), '?') AS make, COALESCE(NULLIF(m.model, ''), '?') AS model, COUNT(*) AS c
        FROM Images i JOIN ImageMetadata m ON m.imageid = i.id
        WHERE i.status = 1 GROUP BY make, model ORDER BY c DESC LIMIT ${top}
      `)
      lines.push('Cameras:')
      for (const row of cameras) lines.push(`  ${row.c}  ${row.make} ${row.model}`)

      const lenses = await query(`
        SELECT m.lens AS lens, COUNT(*) AS c FROM Images i JOIN ImageMetadata m ON m.imageid = i.id
        WHERE i.status = 1 AND m.lens IS NOT NULL AND m.lens <> '' GROUP BY m.lens ORDER BY c DESC LIMIT ${Math.min(top, 8)}
      `)
      if (lenses.length) {
        lines.push('Lenses:')
        for (const row of lenses) lines.push(`  ${row.c}  ${row.lens}`)
      }

      const iso = await query(`
        SELECT m.sensitivity AS iso, COUNT(*) AS c FROM Images i JOIN ImageMetadata m ON m.imageid = i.id
        WHERE i.status = 1 AND m.sensitivity IS NOT NULL AND m.sensitivity > 0 GROUP BY m.sensitivity ORDER BY c DESC LIMIT ${Math.min(top, 8)}
      `)
      if (iso.length) lines.push(`ISO: ${iso.map((row) => `${row.iso} (${row.c})`).join(', ')}`)

      const aperture = await query(`
        SELECT ROUND(m.aperture, 1) AS f, COUNT(*) AS c FROM Images i JOIN ImageMetadata m ON m.imageid = i.id
        WHERE i.status = 1 AND m.aperture IS NOT NULL AND m.aperture > 0 GROUP BY f ORDER BY c DESC LIMIT ${Math.min(top, 8)}
      `)
      if (aperture.length) lines.push(`Aperture: ${aperture.map((row) => `f/${row.f} (${row.c})`).join(', ')}`)

      const ratings = await query(`
        SELECT ii.rating AS rating, COUNT(*) AS c FROM Images i JOIN ImageInformation ii ON ii.imageid = i.id
        WHERE i.status = 1 GROUP BY ii.rating ORDER BY ii.rating
      `)
      lines.push(`Ratings: ${ratings.map((row) => `${row.rating < 0 ? 'unrated' : `${row.rating}★`} ${row.c}`).join(' · ')}`)

      const labels = await query(`
        SELECT t.name, COUNT(*) AS c FROM ImageTags it JOIN Tags t ON t.id = it.tagid
        WHERE t.name LIKE 'Color Label %' GROUP BY t.name ORDER BY c DESC
      `)
      if (labels.length) lines.push(`Color labels: ${labels.map((row) => `${row.name.replace('Color Label ', '')} ${row.c}`).join(' · ')}`)
      const picks = await query(`
        SELECT t.name, COUNT(*) AS c FROM ImageTags it JOIN Tags t ON t.id = it.tagid
        WHERE t.name LIKE 'Pick Label %' GROUP BY t.name ORDER BY c DESC
      `)
      if (picks.length) lines.push(`Pick labels: ${picks.map((row) => `${row.name.replace('Pick Label ', '')} ${row.c}`).join(' · ')}`)

      const topTags = await query(`
        SELECT t.id, t.name, COUNT(*) AS c FROM ImageTags it JOIN Tags t ON t.id = it.tagid
        WHERE t.name NOT LIKE 'Color Label %' AND t.name NOT LIKE 'Pick Label %'
          AND t.name NOT IN ('_Digikam_Internal_Tags_', 'Scanned for Faces')
        GROUP BY t.id, t.name ORDER BY c DESC LIMIT ${top}
      `)
      if (topTags.length) {
        const { byId, pathOf } = await loadTags()
        lines.push('Top tags:')
        for (const row of topTags) {
          const tag = byId.get(Number(row.id))
          lines.push(`  ${row.c}  ${tag ? pathOf(tag) : row.name}`)
        }
      }

      const albums = await query(`
        SELECT a.id, a.relativePath, a.albumRoot, COUNT(i.id) AS c, COALESCE(SUM(i.fileSize), 0) AS bytes
        FROM Albums a JOIN Images i ON i.album = a.id AND i.status = 1
        GROUP BY a.id, a.relativePath, a.albumRoot ORDER BY bytes DESC LIMIT ${top}
      `)
      const collections = await loadCollections()
      if (albums.length) {
        lines.push('Biggest albums:')
        for (const row of albums) {
          const album = collections.albumById.get(Number(row.id))
          lines.push(`  ${humanBytes(row.bytes)}  ${row.c}  ${album ? album.folder : row.relativePath}`)
        }
      }

      const gps = await query(`
        SELECT COUNT(*) AS c FROM ImagePositions p JOIN Images i ON i.id = p.imageid
        WHERE i.status = 1 AND p.latitudeNumber IS NOT NULL AND p.longitudeNumber IS NOT NULL
      `)
      lines.push(`GPS: ${gps[0].c} of ${Number(images.c) + Number(videos.c)} items have coordinates`)
      return { text: lines.join('\n') }
    },
  })

  function unionFind() {
    const parent = new Map()
    const find = (value) => {
      if (!parent.has(value)) parent.set(value, value)
      let root = value
      while (parent.get(root) !== root) root = parent.get(root)
      while (parent.get(value) !== root) {
        const next = parent.get(value)
        parent.set(value, root)
        value = next
      }
      return root
    }
    const union = (left, right) => {
      const a = find(left)
      const b = find(right)
      if (a !== b) parent.set(a, b)
    }
    return { find, union, groups: () => {
      const result = new Map()
      for (const key of parent.keys()) {
        const root = find(key)
        if (!result.has(root)) result.set(root, [])
        result.get(root).push(key)
      }
      return [...result.values()].filter((group) => group.length > 1)
    } }
  }

  ctx.tools.register({
    name: 'digikam_duplicates',
    description: 'Find duplicate and visually similar photos: exact duplicates by file hash, and near-duplicate groups from digiKam similarity data. With imageId it lists items similar to that photo. Read-only; it never deletes anything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        imageId: { type: 'integer', description: 'Show items similar to this image id.' },
        threshold: { type: 'number', description: 'Similarity threshold 0-1; defaults to 0.9.' },
        limit: { type: 'integer', description: 'Maximum groups or similar items, 1-200. Defaults to 20.' },
        includeExact: { type: 'boolean', description: 'Include exact hash duplicate groups; defaults to true.' },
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
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 200)
      const threshold = Math.min(Math.max(Number(args.threshold ?? 0.9), 0), 1)
      const collections = await loadCollections()
      const describe = (row) => {
        const album = collections.albumById.get(Number(row.album))
        const path = album ? imagePath(album, String(row.name)) : String(row.name)
        const size = row.width && row.height ? ` ${row.width}x${row.height}` : ''
        return `#${row.id}${size} ${path}`
      }

      if (args.imageId != null) {
        const id = intOf(args.imageId, 'imageId')
        const rows = await query(`
          SELECT other AS id, value, algorithm FROM (
            SELECT imageid2 AS other, value, algorithm FROM ${settings.similarity}.ImageSimilarity WHERE imageid1 = ${id}
            UNION ALL
            SELECT imageid1 AS other, value, algorithm FROM ${settings.similarity}.ImageSimilarity WHERE imageid2 = ${id}
          ) pairs WHERE value >= ${threshold} ORDER BY value DESC LIMIT ${limit}
        `)
        if (rows.length === 0) return { text: `No similarity data for #${id} above ${threshold}. Run digiKam → Tools → Maintenance → Similarity scan first.` }
        const details = await query(`SELECT id, name, album, width, height FROM (SELECT i.id, i.name, i.album, ii.width, ii.height FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE i.id IN (${rows.map((row) => Number(row.id)).join(',')})) t`)
        const byId = new Map(details.map((row) => [Number(row.id), row]))
        const lines = rows.map((row) => `${Number(row.value).toFixed(3)}  ${describe(byId.get(Number(row.id)) ?? { id: row.id, name: '?', album: 0 })}`)
        return { text: [`Similar to #${id} (threshold ${threshold}, algorithm ${rows[0].algorithm}):`].concat(lines).join('\n') }
      }

      const lines = []
      if (args.includeExact !== false) {
        const hashes = await query(`
          SELECT uniqueHash AS hash, COUNT(*) AS c FROM Images
          WHERE uniqueHash IS NOT NULL AND uniqueHash <> '' AND status = 1
          GROUP BY uniqueHash HAVING c > 1 ORDER BY c DESC LIMIT ${limit}
        `)
        const total = Number((await query(`
          SELECT COUNT(*) AS c FROM (SELECT uniqueHash FROM Images WHERE uniqueHash IS NOT NULL AND uniqueHash <> '' AND status = 1 GROUP BY uniqueHash HAVING COUNT(*) > 1) g
        `))[0].c)
        lines.push(`Exact duplicate groups: ${total || 'none'}`)
        for (const hash of hashes) {
          const rows = await query(`SELECT i.id, i.name, i.album, ii.width, ii.height FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE i.uniqueHash = ${lit(hash.hash)} AND i.status = 1 ORDER BY ii.width DESC, i.id`)
          lines.push(`  ${hash.c}x: ${rows.map(describe).join(' | ')}`)
        }
      }

      const pairs = await query(`SELECT imageid1, imageid2, algorithm, value FROM ${settings.similarity}.ImageSimilarity WHERE value >= ${threshold} ORDER BY value DESC LIMIT 20000`)
      if (pairs.length === 0) {
        lines.push(`Near-duplicate groups: no similarity data (threshold ${threshold}). Run digiKam → Tools → Maintenance → Similarity scan to build it.`)
        return { text: lines.join('\n') }
      }
      const byAlgorithm = new Map()
      for (const pair of pairs) {
        const algorithm = Number(pair.algorithm ?? 0)
        if (!byAlgorithm.has(algorithm)) byAlgorithm.set(algorithm, unionFind())
        byAlgorithm.get(algorithm).union(Number(pair.imageid1), Number(pair.imageid2))
      }
      for (const [algorithm, sets] of byAlgorithm) {
        const groups = sets.groups().sort((left, right) => right.length - left.length).slice(0, limit)
        if (groups.length === 0) continue
        const ids = [...new Set(groups.flat())]
        const details = await query(`SELECT i.id, i.name, i.album, ii.width, ii.height, ii.rating FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE i.id IN (${ids.join(',')})`)
        const byId = new Map(details.map((row) => [Number(row.id), row]))
        lines.push(`Similar groups (algorithm ${algorithm}, threshold ${threshold}): ${groups.length}`)
        for (const group of groups) {
          const rows = group.map((id) => byId.get(id)).filter(Boolean).sort((left, right) => (right.width ?? 0) * (right.height ?? 0) - (left.width ?? 0) * (left.height ?? 0))
          lines.push(`  ${group.length}x: ${rows.map(describe).join(' | ')}`)
        }
      }
      return { text: lines.join('\n') }
    },
  })

  async function restoreDatabase(file, database) {
    const client = resolveClient()
    if (!client) throw new Error('mariadb client not found')
    await new Promise((resolve, reject) => {
      const child = spawn(client, clientArgs(database), {
        env: { ...process.env, MYSQL_PWD: settings.password },
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`restore failed (exit ${code}): ${stderr.trim()}`))
      })
      const stream = createReadStream(file)
      stream.on('error', reject)
      stream.pipe(child.stdin)
    })
  }

  ctx.tools.register({
    name: 'digikam_maintenance',
    description: 'Maintain the digiKam databases: checks and table sizes, thumbnail cleanup (orphans, stale, full clear), and core/thumbs/faces/similarity backups with listing, pruning and restore. Writes are dry-run unless confirm: true; restore and thumbnail clears need a quit digiKam.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['dbcheck', 'thumbs_report', 'thumbs_prune', 'thumbs_clear', 'backup_create', 'backup_list', 'backup_prune', 'backup_restore'],
          description: 'Maintenance operation.',
        },
        database: { type: 'string', enum: ['core', 'thumbnails', 'faces', 'similarity'], description: 'Schema for backup actions; defaults to core.' },
        file: { type: 'string', description: 'Backup file path for backup_restore.' },
        keep: { type: 'integer', description: 'How many newest backups to keep for backup_prune; defaults to 5.' },
        stale: { type: 'boolean', description: 'thumbs_prune: also delete thumbnails older than their image.' },
        dryRun: { type: 'boolean', description: 'Preview only; defaults to true.' },
        confirm: { type: 'boolean', description: 'Must be true for destructive actions.' },
        allowWhileRunning: { type: 'boolean', description: 'Allow writes while digiKam is running.' },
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
      const schemaName = { core: settings.database, thumbnails: settings.thumbnails, faces: settings.faces, similarity: settings.similarity }[args.database ?? 'core']
      const dryRun = args.dryRun !== false

      if (action === 'dbcheck') {
        const sizes = await query(`
          SELECT table_schema AS db, COUNT(*) AS tables, ROUND(SUM(data_length + index_length) / 1024 / 1024, 1) AS mb
          FROM information_schema.tables
          WHERE table_schema IN (${[settings.database, settings.thumbnails, settings.faces, settings.similarity].map(lit).join(',')})
          GROUP BY table_schema ORDER BY mb DESC
        `)
        const biggest = await query(`
          SELECT table_schema AS db, table_name AS name, table_rows AS rows_est, ROUND((data_length + index_length) / 1024 / 1024, 1) AS mb
          FROM information_schema.tables
          WHERE table_schema IN (${[settings.database, settings.thumbnails].map(lit).join(',')})
          ORDER BY mb DESC LIMIT 8
        `)
        const checks = await query(`CHECK TABLE Images, ImageInformation, ImageTags, Tags, Albums, AlbumRoots`)
        const server = await query(`SHOW VARIABLES WHERE Variable_name IN ('version', 'max_allowed_packet', 'innodb_buffer_pool_size')`)
        const uptime = await query(`SHOW GLOBAL STATUS LIKE 'Uptime'`)
        const counts = (await query(`
          SELECT (SELECT COUNT(*) FROM Images) AS images,
                 (SELECT COUNT(*) FROM ImageInformation) AS information,
                 (SELECT COUNT(*) FROM ImageTags) AS tagLinks,
                 (SELECT COUNT(*) FROM ImagePositions) AS positions
        `))[0]
        const thumbs = (await query(`
          SELECT (SELECT COUNT(*) FROM ${settings.thumbnails}.Thumbnails) AS thumbs,
                 (SELECT COUNT(*) FROM ${settings.thumbnails}.Thumbnails t LEFT JOIN Images i ON i.id = t.id WHERE i.id IS NULL) AS orphanThumbs
        `))[0]
        const lines = ['Database sizes:']
        for (const row of sizes) lines.push(`  ${row.db}: ${row.tables} tables, ${row.mb} MB`)
        lines.push('Biggest tables:')
        for (const row of biggest) lines.push(`  ${row.db}.${row.name}: ~${row.rows_est} rows, ${row.mb} MB`)
        lines.push(`Counts: ${counts.images} images, ${counts.information} metadata rows, ${counts.tagLinks} tag links, ${counts.positions} positions`)
        lines.push(`Thumbnails: ${thumbs.thumbs} rows, ${thumbs.orphanThumbs} orphan(s)`)
        const bad = checks.filter((row) => String(row.Msg_type ?? '').toLowerCase() !== 'status' || String(row.Msg_text ?? '').toLowerCase() !== 'ok')
        lines.push(bad.length ? `CHECK TABLE problems: ${bad.map((row) => `${row.Table} ${row.Msg_text}`).join('; ')}` : 'CHECK TABLE: all checked tables OK')
        const vars = new Map(server.map((row) => [row.Variable_name, row.Value]))
        lines.push(`Server: MariaDB ${vars.get('version')}, max_allowed_packet ${vars.get('max_allowed_packet')}, buffer pool ${vars.get('innodb_buffer_pool_size')}, uptime ${uptime[0]?.Value ?? '?'} s`)
        return { text: lines.join('\n') }
      }

      if (action === 'thumbs_report' || action === 'thumbs_prune' || action === 'thumbs_clear') {
        const row = (await query(`
          SELECT COUNT(*) AS total,
                 SUM(CASE WHEN i.id IS NULL THEN 1 ELSE 0 END) AS orphans,
                 SUM(CASE WHEN i.id IS NOT NULL AND t.modificationDate < i.modificationDate THEN 1 ELSE 0 END) AS stale,
                 ROUND(SUM(LENGTH(t.data)) / 1024 / 1024, 1) AS mb
          FROM ${settings.thumbnails}.Thumbnails t LEFT JOIN Images i ON i.id = t.id
        `))[0]
        const report = `Thumbnails: ${row.total} rows, ${row.mb ?? 0} MB of data, ${row.orphans ?? 0} orphan(s), ${row.stale ?? 0} stale`
        if (action === 'thumbs_report') return { text: report }
        if (action !== 'thumbs_clear' && !dryRun && (await digikamRunning()) && args.allowWhileRunning !== true) {
          throw new Error('digiKam is running. Quit it or pass allowWhileRunning: true.')
        }
        if (action === 'thumbs_clear') {
          if (dryRun) return { text: `${report}\nDRY RUN — would TRUNCATE the thumbnails table. Re-run with confirm: true; digiKam regenerates them.` }
          if (args.confirm !== true) throw new Error('thumbs_clear needs confirm: true')
          if ((await digikamRunning()) && args.allowWhileRunning !== true) throw new Error('digiKam is running. Quit it or pass allowWhileRunning: true.')
          await exec(`TRUNCATE TABLE ${settings.thumbnails}.Thumbnails`)
          return { text: 'Thumbnails table cleared; digiKam will regenerate thumbnails as needed.' }
        }
        const statements = []
        if (action === 'thumbs_prune' || (row.orphans ?? 0) > 0) {
          statements.push(`DELETE t FROM ${settings.thumbnails}.Thumbnails t LEFT JOIN Images i ON i.id = t.id WHERE i.id IS NULL;`)
        }
        if (args.stale === true) {
          statements.push(`DELETE t FROM ${settings.thumbnails}.Thumbnails t JOIN Images i ON i.id = t.id WHERE t.modificationDate < i.modificationDate;`)
        }
        if (dryRun) return { text: `${report}\nDRY RUN — would delete orphans${args.stale === true ? ' and stale thumbnails' : ''}. Re-run with confirm: true.` }
        if (args.confirm !== true) throw new Error('a real change needs confirm: true')
        await exec(statements.join('\n'))
        return { text: `${report}\nDeleted orphan thumbnails${args.stale === true ? ' and stale thumbnails' : ''}.` }
      }

      if (action === 'backup_list') {
        const files = await listBackups()
        if (files.length === 0) return { text: `No backups in ${settings.backupDir}.` }
        return { text: [`Backups in ${settings.backupDir}:`].concat(files.map((file) => `  ${file.name}  ${humanBytes(file.size)}  ${file.mtime}`)).join('\n') }
      }

      if (action === 'backup_create') {
        const backup = await backupDatabase(schemaName)
        return { text: `Backup written: ${backup.file} (${humanBytes(backup.bytes)})` }
      }

      if (action === 'backup_prune') {
        const keep = Math.max(Number(args.keep ?? 5), 1)
        const files = await listBackups()
        const remove = files.slice(keep)
        if (remove.length === 0) return { text: `Nothing to prune; ${files.length} backup(s) present, keep ${keep}.` }
        if (dryRun) return { text: `DRY RUN — would delete ${remove.length} old backup(s): ${remove.map((file) => file.name).join(', ')}` }
        if (args.confirm !== true) throw new Error('backup_prune needs confirm: true')
        for (const file of remove) await unlink(file.path)
        return { text: `Deleted ${remove.length} old backup(s); kept newest ${keep}.` }
      }

      if (action === 'backup_restore') {
        const file = String(args.file ?? '')
        if (!file) throw new Error('backup_restore needs file')
        await stat(file)
        if (dryRun) return { text: `DRY RUN — would restore ${file} into ${schemaName}. This REPLACES the schema content. Re-run with confirm: true.` }
        if (args.confirm !== true) throw new Error('backup_restore needs confirm: true')
        if ((await digikamRunning()) && args.allowWhileRunning !== true) throw new Error('quit digiKam before restoring a database (or pass allowWhileRunning: true)')
        await restoreDatabase(file, schemaName)
        return { text: `Restored ${file} into ${schemaName}. Restart digiKam and run a rescan.` }
      }

      throw new Error('unknown action')
    },
  })

  async function listBackups() {
    let names
    try {
      names = await readdir(settings.backupDir)
    } catch {
      return []
    }
    const files = []
    for (const name of names.filter((entry) => entry.endsWith('.sql'))) {
      try {
        const info = await stat(join(settings.backupDir, name))
        files.push({ name, path: join(settings.backupDir, name), size: info.size, mtime: info.mtime.toISOString().replace('T', ' ').slice(0, 19), time: info.mtimeMs })
      } catch { /* raced deletion */ }
    }
    return files.sort((left, right) => right.time - left.time)
  }

  ctx.tools.register({
    name: 'digikam_geo',
    description: 'Work with GPS data: list photos in a map area or near a point, summarize coverage and hotspots, and set or clear coordinates for selected photos. Writes are dry-run unless confirm: true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'summary', 'set'], description: 'Operation; defaults to list.' },
        latMin: { type: 'number', description: 'South bound.' },
        latMax: { type: 'number', description: 'North bound.' },
        lonMin: { type: 'number', description: 'West bound.' },
        lonMax: { type: 'number', description: 'East bound.' },
        hasGps: { type: 'boolean', description: 'true for items with coordinates, false for items without.' },
        imageId: { type: 'integer', description: 'Reference image for near: list items within radiusKm.' },
        radiusKm: { type: 'number', description: 'Radius in kilometres for near.' },
        lat: { type: 'number', description: 'Latitude to write for action set.' },
        lon: { type: 'number', description: 'Longitude to write for action set.' },
        clearGps: { type: 'boolean', description: 'For set: remove coordinates instead of writing them.' },
        imageIds: { type: 'array', items: { type: 'integer' }, description: 'Explicit image ids for action set.' },
        filter: { type: 'object', additionalProperties: false, description: 'Selection filter for action set, same fields as digikam_search.', properties: { ...selectionParameters } },
        limit: { type: 'integer', description: 'Maximum rows, 1-500. Defaults to 50.' },
        offset: { type: 'integer', description: 'Rows to skip for paging.' },
        dryRun: { type: 'boolean', description: 'Preview only; defaults to true.' },
        confirm: { type: 'boolean', description: 'Must be true for action set.' },
        allowWhileRunning: { type: 'boolean', description: 'Write even though digiKam is running.' },
        backup: { type: 'boolean', description: 'Back up the core schema first; defaults to true.' },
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
      const action = String(args.action ?? 'list')
      if (action === 'summary') {
        const coverage = (await query(`
          SELECT
            (SELECT COUNT(*) FROM Images WHERE status = 1) AS total,
            (SELECT COUNT(*) FROM ImagePositions p JOIN Images i ON i.id = p.imageid
              WHERE i.status = 1 AND p.latitudeNumber IS NOT NULL AND p.longitudeNumber IS NOT NULL) AS withGps
        `))[0]
        const bounds = (await query(`
          SELECT MIN(latitudeNumber) AS minLat, MAX(latitudeNumber) AS maxLat,
                 MIN(longitudeNumber) AS minLon, MAX(longitudeNumber) AS maxLon
          FROM ImagePositions WHERE latitudeNumber IS NOT NULL AND longitudeNumber IS NOT NULL
        `))[0]
        const cells = await query(`
          SELECT ROUND(latitudeNumber) AS lat, ROUND(longitudeNumber) AS lon, COUNT(*) AS c
          FROM ImagePositions WHERE latitudeNumber IS NOT NULL AND longitudeNumber IS NOT NULL
          GROUP BY lat, lon ORDER BY c DESC LIMIT 10
        `)
        const lines = [
          `GPS coverage: ${coverage.withGps} of ${coverage.total} items (${(100 * coverage.withGps / Math.max(coverage.total, 1)).toFixed(1)}%)`,
          bounds.minLat != null ? `Bounds: ${bounds.minLat}..${bounds.maxLat} lat, ${bounds.minLon}..${bounds.maxLon} lon` : 'Bounds: no coordinates',
          'Hotspots (1° cells):',
        ]
        for (const cell of cells) lines.push(`  ${cell.lat}, ${cell.lon}: ${cell.c}`)
        return { text: lines.join('\n') }
      }

      if (action === 'list') {
        const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 500)
        const offset = Math.max(Number(args.offset ?? 0), 0)
        const filter = { ...(args.filter ?? {}), limit, offset }
        for (const key of ['latMin', 'latMax', 'lonMin', 'lonMax', 'hasGps']) {
          if (args[key] !== undefined) filter[key] = args[key]
        }
        if (args.imageId != null && args.radiusKm != null) {
          const origin = (await query(`SELECT latitudeNumber AS lat, longitudeNumber AS lon FROM ImagePositions WHERE imageid = ${intOf(args.imageId, 'imageId')}`))[0]
          if (!origin || origin.lat == null) throw new Error(`image #${args.imageId} has no GPS coordinates`)
          const km = Number(args.radiusKm)
          const dLat = km / 111.0
          const dLon = km / (111.0 * Math.max(Math.cos(Number(origin.lat) * Math.PI / 180), 0.01))
          filter.latMin = Number(origin.lat) - dLat
          filter.latMax = Number(origin.lat) + dLat
          filter.lonMin = Number(origin.lon) - dLon
          filter.lonMax = Number(origin.lon) + dLon
          filter.hasGps = true
        }
        const { rows, collections, tagsByImage } = await selectImages(filter, limit, offset)
        if (rows.length === 0) return { text: 'No matching items.' }
        const positions = await query(`SELECT imageid, latitudeNumber AS lat, longitudeNumber AS lon FROM ImagePositions WHERE imageid IN (${rows.map((row) => Number(row.id)).join(',')})`)
        const byId = new Map(positions.map((row) => [Number(row.imageid), row]))
        const lines = rows.map((row) => {
          const position = byId.get(Number(row.id))
          return `${describeRow(row, collections, tagsByImage)}  @${position?.lat ?? '?'},${position?.lon ?? '?'}`
        })
        return { text: lines.join('\n') }
      }

      if (action !== 'set') throw new Error('unknown action')
      const dryRun = args.dryRun !== false
      if (!dryRun && (await digikamRunning()) && args.allowWhileRunning !== true) throw new Error('digiKam is running. Quit it or pass allowWhileRunning: true.')
      if (!dryRun && args.confirm !== true) throw new Error('a real change needs confirm: true')
      let ids
      if (Array.isArray(args.imageIds) && args.imageIds.length) {
        ids = args.imageIds.map((id) => intOf(id, 'imageId'))
      } else if (args.filter) {
        const { where } = await buildFilter(args.filter)
        const rows = await query(`SELECT i.id FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE ${where} ORDER BY i.id LIMIT 5001`)
        if (rows.length > 5000) throw new Error('the filter selects more than 5000 images; narrow it')
        ids = rows.map((row) => Number(row.id))
      } else {
        throw new Error('set needs imageIds or filter')
      }
      if (ids.length === 0) throw new Error('no images match')
      const summary = args.clearGps === true
        ? `clear GPS on ${ids.length} image(s)`
        : `set GPS ${args.lat},${args.lon} on ${ids.length} image(s)`
      if (args.clearGps !== true) {
        if (args.lat == null || args.lon == null) throw new Error('set needs lat and lon (or clearGps: true)')
        if (!Number.isFinite(Number(args.lat)) || !Number.isFinite(Number(args.lon))) throw new Error('lat and lon must be numbers')
      }
      if (dryRun) return { text: `DRY RUN — would ${summary}. Re-run with confirm: true.` }
      const backup = args.backup === false ? null : await backupDatabase(settings.database)
      const statements = []
      if (args.clearGps === true) {
        statements.push(`DELETE FROM ImagePositions WHERE imageid IN (${ids.join(',')});`)
      } else {
        const values = ids.map((id) => `(${id}, ${Number(args.lat)}, ${Number(args.lon)}, ${lit(String(args.lat))}, ${lit(String(args.lon))}, NULL)`).join(',')
        statements.push(`INSERT INTO ImagePositions (imageid, latitudeNumber, longitudeNumber, latitude, longitude, altitude) VALUES ${values}
          ON DUPLICATE KEY UPDATE latitudeNumber = VALUES(latitudeNumber), longitudeNumber = VALUES(longitudeNumber), latitude = VALUES(latitude), longitude = VALUES(longitude);`)
      }
      await exec(`START TRANSACTION;\n${statements.join('\n')}\nCOMMIT;`)
      return { text: [`Done: ${summary}.`, backup ? `Backup: ${backup.file}` : 'Backup skipped.'].join('\n') }
    },
  })

  const MEDIA_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'webp', 'avif', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2', 'srw', 'pef', 'x3f', 'mov', 'mp4', 'm4v', 'avi', 'mkv', 'wmv', 'mts', 'm2ts', '3gp', 'webm', 'mpeg', 'mpg', 'vob'])

  async function walkMediaFiles(rootPath, files, counter, cap = 200000) {
    let entries
    try {
      entries = await readdir(rootPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (counter.count >= cap) return
      if (entry.name.startsWith('.')) continue
      const full = join(rootPath, entry.name)
      if (entry.isDirectory()) {
        await walkMediaFiles(full, files, counter, cap)
      } else if (entry.isFile()) {
        counter.count += 1
        const extension = entry.name.split('.').pop()?.toLowerCase() ?? ''
        if (MEDIA_EXTENSIONS.has(extension)) files.push(full)
      }
    }
  }

  async function sipsResize(file, maxSize) {
    return new Promise((resolve) => {
      const child = spawn('sips', ['-Z', String(maxSize), file], { stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('close', (code) => resolve(code === 0))
    })
  }

  ctx.tools.register({
    name: 'digikam_files',
    description: 'Compare the collection with the files on disk and export images: list media files on disk that are not in digiKam yet, or copy selected photos to a folder, optionally resized. Needs the collection disk mounted.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['new_on_disk', 'export'], description: 'Operation.' },
        outputDir: { type: 'string', description: 'Export destination directory (absolute path).' },
        maxSize: { type: 'integer', description: 'Export: resize the longest side to this many pixels with sips.' },
        flat: { type: 'boolean', description: 'Export: put all copies in one folder; defaults to true.' },
        imageIds: { type: 'array', items: { type: 'integer' }, description: 'Export these image ids.' },
        filter: { type: 'object', additionalProperties: false, description: 'Export selection filter, same fields as digikam_search.', properties: { ...selectionParameters } },
        limit: { type: 'integer', description: 'Maximum items to export or show, 1-500. Defaults to 100.' },
        dryRun: { type: 'boolean', description: 'Preview only; defaults to true.' },
        confirm: { type: 'boolean', description: 'Must be true for a real export.' },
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
      const collections = await loadCollections()
      if (action === 'new_on_disk') {
        const mounted = collections.roots.filter((root) => root.mounted)
        if (mounted.length === 0) return { text: 'No collection root is mounted; connect the disk and retry.' }
        const known = new Set()
        for (const row of await query('SELECT i.id, i.name, i.album FROM Images i WHERE i.status = 1')) {
          const album = collections.albumById.get(Number(row.album))
          if (album) known.add(nfc(imagePath(album, String(row.name))))
        }
        const files = []
        const counter = { count: 0 }
        for (const root of mounted) await walkMediaFiles(root.base, files, counter)
        const newFiles = files.filter((file) => !known.has(nfc(file)))
        const conflicts = newFiles.filter((file) => /_Conflict/i.test(file)).length
        const scan = await scanMissing({ full: true })
        const missing = scan.missingFiles.map((file) => file.path)
        const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 500)
        const lines = [
          `Scanned ${counter.count} file(s) under ${mounted.length} mounted root(s): ${files.length} media file(s).`,
          `In database: ${known.size}; newest database paths may live on unmounted roots.`,
          `New on disk (not imported): ${newFiles.length}${conflicts ? ` (${conflicts} look like Synology conflict copies)` : ''}`,
        ]
        for (const file of newFiles.slice(0, limit)) lines.push(`  ${file}`)
        if (newFiles.length > limit) lines.push(`  … ${newFiles.length - limit} more`)
        lines.push(`Listed in database but missing on disk: ${missing.length}`)
        for (const file of missing.slice(0, limit)) lines.push(`  ${file}`)
        if (missing.length > limit) lines.push(`  … ${missing.length - limit} more`)
        return { text: lines.join('\n') }
      }

      if (action !== 'export') throw new Error('unknown action')
      const outputDir = String(args.outputDir ?? '').trim()
      if (!outputDir) throw new Error('export needs outputDir')
      const limit = Math.min(Math.max(Number(args.limit ?? 100), 1), 500)
      let rows
      let tagsByImage = new Map()
      if (Array.isArray(args.imageIds) && args.imageIds.length) {
        const ids = args.imageIds.slice(0, limit).map((id) => intOf(id, 'imageId'))
        rows = await query(`SELECT i.id, i.name, i.album, i.fileSize, ii.creationDate FROM Images i LEFT JOIN ImageInformation ii ON ii.imageid = i.id WHERE i.id IN (${ids.join(',')}) ORDER BY ii.creationDate DESC`)
      } else if (args.filter) {
        const selection = await selectImages(args.filter, limit + 1)
        rows = selection.rows
        tagsByImage = selection.tagsByImage
        if (rows.length > limit) rows = rows.slice(0, limit)
      } else {
        throw new Error('export needs imageIds or filter')
      }
      if (rows.length === 0) return { text: 'No matching items to export.' }
      const plan = []
      for (const row of rows) {
        const album = collections.albumById.get(Number(row.album))
        if (!album) continue
        const source = imagePath(album, String(row.name))
        if (!existsSync(source)) { plan.push({ row, source, missing: true }); continue }
        plan.push({ row, source, album, missing: false })
      }
      const present = plan.filter((entry) => !entry.missing)
      const missingCount = plan.length - present.length
      const preview = present.slice(0, 10).map((entry) => `  ${entry.source} → ${outputDir}/${entry.row.name}`)
      const lines = [`${present.length} file(s) ready to export to ${outputDir}${missingCount ? `, ${missingCount} missing on disk` : ''}`].concat(preview)
      if (present.length > 10) lines.push(`  … ${present.length - 10} more`)
      if (args.dryRun !== false) return { text: lines.concat('DRY RUN — re-run with confirm: true and dryRun: false to copy.').join('\n') }
      if (args.confirm !== true) throw new Error('a real export needs confirm: true')
      await mkdir(outputDir, { recursive: true })
      let copied = 0
      const failures = []
      for (const entry of present) {
        let name = String(entry.row.name)
        let target = join(outputDir, name)
        let suffix = 1
        while (existsSync(target)) {
          const dot = name.lastIndexOf('.')
          target = join(outputDir, dot > 0 ? `${name.slice(0, dot)}-${suffix}${name.slice(dot)}` : `${name}-${suffix}`)
          suffix += 1
        }
        try {
          await copyFile(entry.source, target)
          if (args.maxSize) {
            const ok = await sipsResize(target, Math.max(Number(args.maxSize), 16))
            if (!ok) failures.push(`${name}: sips resize failed`)
          }
          copied += 1
        } catch (error) {
          failures.push(`${name}: ${error.message}`)
        }
      }
      const result = [`Exported ${copied} of ${present.length} file(s) to ${outputDir}.`]
      if (missingCount) result.push(`${missingCount} file(s) were missing on disk and skipped.`)
      if (failures.length) result.push(`Failures: ${failures.slice(0, 10).join('; ')}`)
      return { text: result.join('\n') }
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
          properties: { ...selectionParameters },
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
