/**
 * dsh-memo — Host half.
 *
 * Session-scoped Markdown memos, stored **inside the session working directory**:
 *
 *   <session cwd>/.dsh/memo/<8-char key>/
 *       index.md        the memo body (Markdown, the source of truth for text)
 *       meta.json       key / status / timestamps
 *       assets/         attachments: images, txt, csv, xlsx, pdf, docx …
 *
 * Nothing lives outside that tree, and no state is kept in memory between
 * requests, so the files are the single source of truth (readable by the agent,
 * the user, and git alike).
 *
 * Routes (loopback, gated by the harness connection trust check):
 *   GET  /dsh-memo/api?sessionId=…&op=list|get
 *   POST /dsh-memo/api            {sessionId, op, …}
 *   GET  /dsh-memo/asset?sessionId=…&key=…&name=assets/…
 */

import { randomBytes } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'

export const name = 'dsh-memo'
export const inject = ['webServer', 'sessions']

const KEY_RE = /^[a-z0-9]{8}$/
const KEY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** Four working statuses plus an archive bucket. */
const STATUSES = ['note', 'todo', 'doing', 'done', 'archived']

/** Attachment allowlist. Anything not listed here (scripts, executables, svg) is refused. */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.log', '.yaml', '.yml'])
const DOC_EXT = new Set(['.pdf', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt'])
const ALLOWED_EXT = new Set([...IMAGE_EXT, ...TEXT_EXT, ...DOC_EXT])

const MAX_ASSET_BYTES = 10 * 1024 * 1024
const MAX_ASSETS = 32
const MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_TEXT_CHARS = 400_000

/** Auto-save and history defaults; `historyLimit: 0` disables backups. */
const DEFAULT_SETTINGS = { autoSave: true, autoSaveIntervalMs: 1000, historyLimit: 0 }
const MIN_INTERVAL_MS = 200
const MAX_INTERVAL_MS = 60_000
const MAX_HISTORY_LIMIT = 50
/** Title fallback: the first characters of the first line. */
const TITLE_FALLBACK_CHARS = 10

const CONTENT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
}

// ---------------------------------------------------------------- helpers

/** Answer an untrusted request with the harness verdict; true when rejected. */
function rejectUntrusted(ctx, req, res) {
  const connection = ctx.get('connection')
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    // Fail closed: without the harness gate we cannot prove the caller is the
    // owner's browser, and this plugin writes files under the workspace.
    res.statusCode = 403
    res.end('forbidden')
    return true
  }
  const rejection = connection.requestRejection(req)
  if (rejection === undefined) return false
  res.statusCode = rejection
  res.end()
  return true
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function newKey() {
  const bytes = randomBytes(8)
  let key = ''
  for (let i = 0; i < 8; i++) key += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length]
  return key
}

/**
 * Default title: the first line's first characters, with list/heading markers
 * stripped. The user's rule is "first ten characters of the first line".
 */
function deriveTitle(text) {
  for (const line of String(text ?? '').split('\n')) {
    const cleaned = line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^\s*[-*+>]\s+/, '').trim()
    if (cleaned === '') continue
    return cleaned.slice(0, TITLE_FALLBACK_CHARS)
  }
  return ''
}

/** One-line preview under the title in the list. */
function excerptOf(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed === '---') continue
    if (/^\s{0,3}#{1,6}\s+/.test(line)) continue
    if (/^```/.test(trimmed)) continue
    const stripped = trimmed.replace(/^[\s>*\-+]+/, '').replace(/[*_`>#]/g, '').trim()
    if (stripped === '') continue
    return stripped.slice(0, 120)
  }
  return ''
}

function byteSizeLabel(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

export function apply(ctx) {
  // ------------------------------------------------------------ locations

  /** The session's live working directory (follows an agent's `cd`). */
  function cwdOf(sessionId) {
    const sessions = ctx.get('sessions')
    const session = sessions !== undefined && typeof sessions.get === 'function'
      ? sessions.get(sessionId)
      : undefined
    if (session === undefined || session === null) return undefined
    const directory = ctx.get('workingDirectory')
    if (directory !== undefined && typeof directory.get === 'function') {
      try {
        const live = directory.get(session)
        if (typeof live === 'string' && live !== '') return live
      } catch {
        // Fall through to the header value.
      }
    }
    const header = session.header
    return header !== undefined && typeof header.cwd === 'string' && header.cwd !== ''
      ? header.cwd
      : undefined
  }

  function rootOf(sessionId) {
    const cwd = cwdOf(sessionId)
    if (cwd === undefined) return undefined
    return join(cwd, '.dsh', 'memo')
  }

  function memoDirOf(sessionId, key) {
    const root = rootOf(sessionId)
    if (root === undefined) return undefined
    if (!KEY_RE.test(key)) return undefined
    return join(root, key)
  }

  // ------------------------------------------------------------- storage

  function readMeta(dir, key) {
    const file = join(dir, 'meta.json')
    let meta = {}
    if (existsSync(file)) {
      try {
        meta = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        meta = {}
      }
    }
    // A hand-edited or truncated meta.json must not brick the list.
    if (meta === null || typeof meta !== 'object') meta = {}
    return {
      key,
      status: STATUSES.includes(meta.status) ? meta.status : 'note',
      /** Stored title; empty means "derive from the body". */
      title: typeof meta.title === 'string' ? meta.title : '',
      createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : 0,
      updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : 0,
      sentAt: typeof meta.sentAt === 'number' ? meta.sentAt : 0,
    }
  }

  function writeFileAtomic(file, text, mode) {
    const tmp = file + '.tmp-' + randomBytes(4).toString('hex')
    writeFileSync(tmp, text, { encoding: 'utf8', mode: mode ?? 0o600 })
    renameSync(tmp, file)
  }

  function writeMeta(dir, meta) {
    writeFileAtomic(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 0o600)
  }

  // ------------------------------------------------------------- settings
  //
  // Host-wide, not per working directory: the panel's settings live in the
  // harness Settings dialog, which has no Session (and therefore no cwd).

  function settingsFile() {
    const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    return join(home, 'memo-settings.json')
  }

  function readSettings() {
    const file = settingsFile()
    let stored = {}
    if (existsSync(file)) {
      try {
        stored = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        stored = {}
      }
    }
    if (stored === null || typeof stored !== 'object') stored = {}
    const interval = Number(stored.autoSaveIntervalMs)
    const limit = Number(stored.historyLimit)
    return {
      autoSave: typeof stored.autoSave === 'boolean' ? stored.autoSave : DEFAULT_SETTINGS.autoSave,
      autoSaveIntervalMs: Number.isFinite(interval)
        ? Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.round(interval)))
        : DEFAULT_SETTINGS.autoSaveIntervalMs,
      historyLimit: Number.isFinite(limit)
        ? Math.min(MAX_HISTORY_LIMIT, Math.max(0, Math.round(limit)))
        : DEFAULT_SETTINGS.historyLimit,
    }
  }

  function writeSettings(patch) {
    const next = readSettings()
    if (patch !== null && typeof patch === 'object') {
      if (typeof patch.autoSave === 'boolean') next.autoSave = patch.autoSave
      if (patch.autoSaveIntervalMs !== undefined && Number.isFinite(Number(patch.autoSaveIntervalMs))) {
        next.autoSaveIntervalMs = Number(patch.autoSaveIntervalMs)
      }
      if (patch.historyLimit !== undefined && Number.isFinite(Number(patch.historyLimit))) {
        next.historyLimit = Number(patch.historyLimit)
      }
    }
    const file = settingsFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileAtomic(file, JSON.stringify(next, null, 2), 0o600)
    return readSettings()
  }

  // -------------------------------------------------------------- history
  //
  // Snapshots of `index.md` only (never attachments), named
  // `<4-digit seq>-<yyyymmdd>-<hhmmss>.md`, pruned to the configured limit.

  /** `index.<seq>.<yyyyMMddHHmmss>.md`; the sequence carries no padding. */
  const HISTORY_NAME = /^index\.(\d+)\.(\d{14})\.md$/

  function historyDirOf(dir) {
    return join(dir, 'history')
  }

  function historyFiles(dir) {
    const historyDir = historyDirOf(dir)
    if (!existsSync(historyDir)) return []
    try {
      if (!statSync(historyDir).isDirectory()) return []
      // Order by the numeric sequence, not the file name: an unpadded `10` sorts
    // before `2` lexicographically, which would make pruning delete the newest.
    return readdirSync(historyDir)
        .filter((name) => HISTORY_NAME.test(name))
        .sort((a, b) => Number(HISTORY_NAME.exec(a)[1]) - Number(HISTORY_NAME.exec(b)[1]))
    } catch {
      return []
    }
  }

  /**
   * One backup's public identity plus its text.
   * @param dir - the memo directory.
   * @param name - a `HISTORY_NAME`-shaped file name; anything else is refused.
   * @returns the version, or undefined when it does not name a readable backup.
   */
  function historyEntryOf(dir, name) {
    if (typeof name !== 'string') return undefined
    const match = HISTORY_NAME.exec(name)
    if (match === null) return undefined
    const file = join(historyDirOf(dir), name)
    let text
    try {
      if (!existsSync(file)) return undefined
      text = readFileSync(file, 'utf8')
    } catch {
      return undefined
    }
    return { name, seq: Number(match[1]), stamp: match[2], text }
  }

  /** Every backup of one memo, newest first. */
  function listHistory(dir) {
    const out = []
    for (const name of historyFiles(dir)) {
      const entry = historyEntryOf(dir, name)
      if (entry !== undefined) out.push(entry)
    }
    return out.reverse()
  }

  /**
   * Restore one backup as the current body.
   *
   * The replaced text is itself snapshotted first, so restoring is undoable in
   * exactly the same way an edit is.
   */
  function restoreHistory(sessionId, key, name) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return { ok: false, error: '备忘不存在' }
    const entry = historyEntryOf(dir, name)
    if (entry === undefined) return { ok: false, error: '备份不存在' }
    // A restore that changes nothing must not mint another version.
    const saved = saveMemo(sessionId, key, entry.text, { backup: true })
    if (saved === undefined) return { ok: false, error: '恢复失败' }
    if (saved.error !== undefined) return { ok: false, error: saved.error }
    return { ok: true, memo: saved, restored: entry.name }
  }

  function stampOf(ms) {
    const d = new Date(ms)
    const pad = (n) => String(n).padStart(2, '0')
    return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate())
      + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
  }

  function writeHistory(dir, previousText, limit) {
    if (limit <= 0) return
    if (previousText === '') return
    const historyDir = historyDirOf(dir)
    try {
      mkdirSync(historyDir, { recursive: true })
    } catch {
      return
    }
    let seq = 0
    for (const name of historyFiles(dir)) {
      const match = HISTORY_NAME.exec(name)
      if (match === null) continue
      const value = Number(match[1])
      if (Number.isFinite(value) && value > seq) seq = value
    }
    const name = 'index.' + String(seq + 1) + '.' + stampOf(Date.now()) + '.md'
    try {
      writeFileSync(join(historyDir, name), previousText, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch {
      return
    }
    // Prune oldest first.
    const kept = historyFiles(dir)
    const excess = kept.length - limit
    for (let i = 0; i < excess; i++) {
      try {
        rmSync(join(historyDir, kept[i]), { force: true })
      } catch {
        // Ignore: a stuck file must not fail the save.
      }
    }
  }

  function assetsOf(dir) {
    const assetsDir = join(dir, 'assets')
    if (!existsSync(assetsDir)) return []
    const out = []
    let entries
    try {
      // `assets` may exist as a FILE (hand-made, or a failed upload under
      // another platform); readdir would throw ENOTDIR and take down the list.
      if (!statSync(assetsDir).isDirectory()) return []
      entries = readdirSync(assetsDir, { withFileTypes: true })
    } catch {
      return []
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (entry.name.startsWith('.')) continue
      let size = 0
      try {
        size = statSync(join(assetsDir, entry.name)).size
      } catch {
        continue
      }
      const ext = extname(entry.name).toLowerCase()
      out.push({
        name: 'assets/' + entry.name,
        size,
        sizeLabel: byteSizeLabel(size),
        kind: IMAGE_EXT.has(ext) ? 'image' : TEXT_EXT.has(ext) ? 'text' : 'doc',
      })
    }
    out.sort((a, b) => a.name.localeCompare(b.name))
    return out
  }

  function readMemo(sessionId, key) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return undefined
    const textFile = join(dir, 'index.md')
    let text = ''
    if (existsSync(textFile)) {
      try {
        text = readFileSync(textFile, 'utf8')
      } catch {
        text = ''
      }
    }
    const meta = readMeta(dir, key)
    const derived = deriveTitle(text)
    return {
      ...meta,
      // A stored title wins; otherwise fall back to the body's first line.
      title: meta.title !== '' ? meta.title : (derived !== '' ? derived : key),
      derivedTitle: derived,
      titleEdited: meta.title !== '',
      excerpt: excerptOf(text),
      text,
      assets: assetsOf(dir),
      historyCount: historyFiles(dir).length,
      // Newest first: the panel's version picker reads this list.
      history: listHistory(dir).map((entry) => ({
        name: entry.name,
        seq: entry.seq,
        stamp: entry.stamp,
      })),
    }
  }

  function listMemos(sessionId) {
    const root = rootOf(sessionId)
    if (root === undefined || !existsSync(root)) return []
    const out = []
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!KEY_RE.test(entry.name)) continue
      // One unreadable memo must not take the whole list down.
      try {
        const memo = readMemo(sessionId, entry.name)
        if (memo !== undefined) out.push(memo)
      } catch {
        continue
      }
    }
    out.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
    return out
  }

  function createMemo(sessionId) {
    const root = rootOf(sessionId)
    if (root === undefined) return undefined
    mkdirSync(root, { recursive: true })
    for (let attempt = 0; attempt < 32; attempt++) {
      const key = newKey()
      const dir = join(root, key)
      if (existsSync(dir)) continue
      mkdirSync(dir, { recursive: true })
      const now = Date.now()
      writeFileAtomic(join(dir, 'index.md'), '', 0o600)
      writeMeta(dir, { key, status: 'note', title: '', createdAt: now, updatedAt: now, sentAt: 0 })
      return readMemo(sessionId, key)
    }
    return undefined
  }

  function saveMemo(sessionId, key, text, options) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return undefined
    if (typeof text !== 'string') return undefined
    if (text.length > MAX_TEXT_CHARS) return { error: '正文过长（上限 ' + MAX_TEXT_CHARS + ' 字符）' }
    const textFile = join(dir, 'index.md')
    let previous = ''
    try {
      previous = existsSync(textFile) ? readFileSync(textFile, 'utf8') : ''
    } catch {
      previous = ''
    }
    const changed = previous !== text
    // A save that changes nothing must not touch `updatedAt`: the list is
    // sorted by it, so opening and closing a memo would otherwise reorder the
    // panel as if it had been edited. Skip the write entirely.
    if (!changed) return readMemo(sessionId, key)
    // Snapshot the version being replaced, but only on an explicit "leaving the
    // editor with changes" save: an auto-save tick must not mint a version.
    if (options !== null && typeof options === 'object' && options.backup === true) {
      try {
        writeHistory(dir, previous, readSettings().historyLimit)
      } catch {
        // History is best-effort; never block the save on it.
      }
    }
    writeFileAtomic(textFile, text, 0o600)
    const meta = readMeta(dir, key)
    meta.updatedAt = Date.now()
    if (meta.createdAt === 0) meta.createdAt = meta.updatedAt
    writeMeta(dir, meta)
    return readMemo(sessionId, key)
  }

  /** Set or clear the stored title; an empty value restores the derived one. */
  function setTitle(sessionId, key, rawTitle) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return false
    const meta = readMeta(dir, key)
    meta.title = String(rawTitle ?? '').trim().slice(0, 120)
    meta.updatedAt = Date.now()
    writeMeta(dir, meta)
    return true
  }

  function setStatus(sessionId, key, status) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return false
    if (!STATUSES.includes(status)) return false
    const meta = readMeta(dir, key)
    meta.status = status
    meta.updatedAt = Date.now()
    writeMeta(dir, meta)
    return true
  }

  function deleteMemo(sessionId, key) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  }

  /** Refuse anything that could escape `assets/` or is not on the allowlist. */
  /** Insert `-<suffix>` before the extension, keeping the whole name bounded. */
  function withSuffix(name, suffix) {
    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length).slice(0, 100)
    return stem + '-' + suffix + ext
  }

  function safeAssetName(rawName) {
    const name = basename(String(rawName ?? '')).trim()
    if (name === '' || name.startsWith('.') || name.length > 120) return undefined
    if (!/^[A-Za-z0-9._\-\u4e00-\u9fa5]+$/.test(name)) return undefined
    const ext = extname(name).toLowerCase()
    if (!ALLOWED_EXT.has(ext)) return undefined
    return name
  }

  function uploadAsset(sessionId, key, rawName, base64) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return { error: '备忘不存在' }
    const name = safeAssetName(rawName)
    if (name === undefined) {
      return { error: '不支持的附件类型（允许图片、txt/md/csv/json、pdf、Office 文档）' }
    }
    const bytes = Buffer.from(String(base64 ?? ''), 'base64')
    if (bytes.length === 0) return { error: '附件为空' }
    if (bytes.length > MAX_ASSET_BYTES) {
      return { error: '附件超过 ' + byteSizeLabel(MAX_ASSET_BYTES) + ' 上限' }
    }
    const assetsDir = join(dir, 'assets')
    mkdirSync(assetsDir, { recursive: true })
    const existing = assetsOf(dir)
    if (existing.length >= MAX_ASSETS) return { error: '单个备忘最多 ' + MAX_ASSETS + ' 个附件' }
    // Create exclusively: two uploads of the same name must not overwrite each
    // other (the first memo's markdown would then point at the other image).
    let finalName = ''
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = attempt === 0 ? name : withSuffix(name, randomBytes(3).toString('hex'))
      if (candidate.length > 120) continue
      try {
        writeFileSync(join(assetsDir, candidate), bytes, { mode: 0o600, flag: 'wx' })
        finalName = candidate
        break
      } catch (err) {
        if (err !== null && typeof err === 'object' && err.code === 'EEXIST') continue
        throw err
      }
    }
    if (finalName === '') return { error: '附件写入失败（同名冲突过多）' }
    const meta = readMeta(dir, key)
    meta.updatedAt = Date.now()
    writeMeta(dir, meta)
    return { name: 'assets/' + finalName, size: bytes.length, sizeLabel: byteSizeLabel(bytes.length) }
  }

  function removeAsset(sessionId, key, rawName) {
    const dir = memoDirOf(sessionId, key)
    if (dir === undefined || !existsSync(dir)) return false
    const name = safeAssetName(basename(String(rawName ?? '')))
    if (name === undefined) return false
    const file = join(dir, 'assets', name)
    if (!existsSync(file)) return false
    rmSync(file, { force: true })
    try {
      const meta = readMeta(dir, key)
      meta.updatedAt = Date.now()
      writeMeta(dir, meta)
    } catch {
      // The deletion already happened; a stale timestamp is not worth a 500.
    }
    return true
  }

  // -------------------------------------------------------- send to agent

  function renderSendText(sessionId, memo) {
    const relDir = '.dsh/memo/' + memo.key
    const lines = []
    lines.push('【备忘执行】' + memo.title)
    lines.push('')
    lines.push('备忘 ID：' + memo.key)
    lines.push('目录：' + relDir + '（相对当前工作目录）')
    lines.push('')
    lines.push('---')
    lines.push('')
    const body = memo.text.trim()
    lines.push(body === '' ? '（正文为空）' : body)
    if (memo.assets.length > 0) {
      lines.push('')
      lines.push('---')
      lines.push('')
      lines.push('配套资源（相对路径：' + relDir + '/）：')
      for (const asset of memo.assets) {
        lines.push('- ' + asset.name + '（' + asset.kind + '，' + asset.sizeLabel + '）')
      }
    }
    return lines.join('\n')
  }

  function sendMemo(sessionId, key) {
    const memo = readMemo(sessionId, key)
    if (memo === undefined) return { ok: false, error: '备忘不存在' }
    const agents = ctx.get('agents')
    const agent = agents !== undefined && typeof agents.get === 'function'
      ? agents.get(sessionId)
      : undefined
    if (agent === undefined || agent === null) return { ok: false, error: '当前会话不在运行，无法发送' }
    const message = {
      id: cryptoRandomId(),
      role: 'user',
      content: [{ type: 'text', text: renderSendText(sessionId, memo) }],
      // `notice` requires a bounded summary; without it the row degrades to an
      // opaque body instead of reading as a notice.
      source: { kind: 'plugin:dsh-memo', form: 'notice', summary: ('备忘执行：' + memo.title).slice(0, 120) },
    }
    try {
      if (agent.status === 'running') agent.steer(message)
      else agent.followup(message)
    } catch (err) {
      return { ok: false, error: '发送失败：' + (err instanceof Error ? err.message : String(err)) }
    }
    // The message is already delivered: a bookkeeping failure must not tell the
    // panel the send failed (that invites a duplicate send).
    try {
      const dir = memoDirOf(sessionId, key)
      if (dir !== undefined) {
        const meta = readMeta(dir, key)
        meta.status = 'doing'
        meta.sentAt = Date.now()
        meta.updatedAt = meta.sentAt
        writeMeta(dir, meta)
      }
    } catch {
      // Ignore: status is cosmetic once delivery happened.
    }
    return { ok: true }
  }

  function cryptoRandomId() {
    const b = randomBytes(16)
    b[6] = (b[6] & 0x0f) | 0x40
    b[8] = (b[8] & 0x3f) | 0x80
    const hex = b.toString('hex')
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-'
      + hex.slice(16, 20) + '-' + hex.slice(20)
  }

  // ------------------------------------------------------------- routes

  ctx.effect(() => ctx.webServer.register({
    name: 'dsh-memo-api',
    kind: 'exact',
    path: '/dsh-memo/api',
    handler: async (req, res) => {
      if (rejectUntrusted(ctx, req, res)) return
      let sessionId = ''
      let op = ''
      let payload = {}
      if (req.method === 'GET') {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        sessionId = url.searchParams.get('sessionId') ?? ''
        op = url.searchParams.get('op') ?? 'list'
        payload = { key: url.searchParams.get('key') ?? '' }
      } else if (req.method === 'POST') {
        let raw
        try {
          raw = await readBody(req, MAX_BODY_BYTES)
        } catch (err) {
          json(res, 413, { ok: false, error: String(err instanceof Error ? err.message : err) })
          return
        }
        try {
          payload = JSON.parse(raw) ?? {}
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON' })
          return
        }
        sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
        op = typeof payload.op === 'string' ? payload.op : ''
      } else {
        json(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      // Settings are host-wide: they are edited from the harness Settings dialog,
      // which has no Session (and therefore no sessionId) to carry.
      if (op === 'getSettings' || op === 'saveSettings') {
        try {
          if (op === 'getSettings') {
            json(res, 200, { ok: true, settings: readSettings() })
            return
          }
          const next = writeSettings(payload.settings)
          if (next === undefined) { json(res, 500, { ok: false, error: '无法写入设置' }); return }
          json(res, 200, { ok: true, settings: next })
          return
        } catch (err) {
          json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
          return
        }
      }
      if (sessionId === '') {
        json(res, 400, { ok: false, error: 'sessionId required' })
        return
      }
      const root = rootOf(sessionId)
      if (root === undefined) {
        json(res, 409, { ok: false, error: '当前会话没有工作目录，无法存放备忘' })
        return
      }
      const key = typeof payload.key === 'string' ? payload.key : ''
      try {
        switch (op) {
          case 'list':
            json(res, 200, { ok: true, root: '.dsh/memo', memos: listMemos(sessionId) })
            return
          case 'get': {
            const memo = readMemo(sessionId, key)
            if (memo === undefined) { json(res, 404, { ok: false, error: '备忘不存在' }); return }
            json(res, 200, { ok: true, memo })
            return
          }
          case 'create': {
            const memo = createMemo(sessionId)
            if (memo === undefined) { json(res, 500, { ok: false, error: '创建失败' }); return }
            json(res, 200, { ok: true, memo })
            return
          }
          case 'save': {
            const saved = saveMemo(sessionId, key, payload.text, { backup: payload.backup === true })
            if (saved === undefined) { json(res, 404, { ok: false, error: '备忘不存在' }); return }
            if (saved.error !== undefined) { json(res, 400, { ok: false, error: saved.error }); return }
            json(res, 200, { ok: true, memo: saved })
            return
          }
          case 'status': {
            const ok = setStatus(sessionId, key, payload.status)
            json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '状态无效或备忘不存在' })
            return
          }
          case 'setTitle': {
            const ok = setTitle(sessionId, key, payload.title)
            json(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '备忘不存在' })
            return
          }
          case 'history': {
            const dir = memoDirOf(sessionId, key)
            if (dir === undefined || !existsSync(dir)) {
              json(res, 404, { ok: false, error: '备忘不存在' })
              return
            }
            const name = typeof payload.name === 'string' ? payload.name : ''
            if (name === '') {
              json(res, 200, {
                ok: true,
                versions: listHistory(dir).map((entry) => ({ name: entry.name, seq: entry.seq, stamp: entry.stamp })),
              })
              return
            }
            const entry = historyEntryOf(dir, name)
            if (entry === undefined) { json(res, 404, { ok: false, error: '备份不存在' }); return }
            json(res, 200, { ok: true, version: { name: entry.name, seq: entry.seq, stamp: entry.stamp, text: entry.text } })
            return
          }
          case 'restore': {
            const result = restoreHistory(sessionId, key, payload.name)
            json(res, result.ok ? 200 : 400, result)
            return
          }
          case 'delete': {
            const ok = deleteMemo(sessionId, key)
            json(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '备忘不存在' })
            return
          }
          case 'upload': {
            const result = uploadAsset(sessionId, key, payload.name, payload.data)
            if (result.error !== undefined) { json(res, 400, { ok: false, error: result.error }); return }
            json(res, 200, { ok: true, asset: result })
            return
          }
          case 'removeAsset': {
            const ok = removeAsset(sessionId, key, payload.name)
            json(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '附件不存在' })
            return
          }
          case 'send': {
            const result = sendMemo(sessionId, key)
            json(res, result.ok ? 200 : 400, result)
            return
          }
          default:
            json(res, 400, { ok: false, error: 'unknown op: ' + op })
        }
      } catch (err) {
        json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  }), 'dsh-memo: api route')

  ctx.effect(() => ctx.webServer.register({
    name: 'dsh-memo-asset',
    kind: 'exact',
    path: '/dsh-memo/asset',
    handler: (req, res) => {
      if (rejectUntrusted(ctx, req, res)) return
      if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method not allowed' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const key = url.searchParams.get('key') ?? ''
      const rawName = url.searchParams.get('name') ?? ''
      const dir = memoDirOf(sessionId, key)
      if (dir === undefined) { json(res, 404, { ok: false, error: 'not found' }); return }
      const name = safeAssetName(basename(rawName))
      if (name === undefined) { json(res, 404, { ok: false, error: 'not found' }); return }
      const assetsDir = join(dir, 'assets')
      const file = resolve(assetsDir, name)
      if (!file.startsWith(resolve(assetsDir) + sep)) {
        json(res, 404, { ok: false, error: 'not found' })
        return
      }
      if (!existsSync(file)) { json(res, 404, { ok: false, error: 'not found' }); return }
      const ext = extname(name).toLowerCase()
      let bytes
      try {
        bytes = readFileSync(file)
      } catch {
        json(res, 500, { ok: false, error: 'read failed' })
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', CONTENT_TYPES[ext] ?? 'application/octet-stream')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      if (!IMAGE_EXT.has(ext)) {
        // Never let the browser render an uploaded document inline.
        res.setHeader('content-disposition', 'attachment; filename="' + name + '"')
      }
      res.end(bytes)
    },
  }), 'dsh-memo: asset route')
}