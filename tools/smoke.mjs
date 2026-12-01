/**
 * Offline smoke test for the dsh-memo host half.
 *
 * Loads index.js with a stub Cordis context, then drives the real HTTP handlers
 * against a temp working directory: create → save → list → upload → asset →
 * send → status → delete. No DSH host required.
 *
 *   node tools/smoke.mjs
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeAssert from 'node:assert/strict'

/** Count assertions so the tail line can never drift from reality. */
let checks = 0
const assert = new Proxy(nodeAssert, {
  get(target, key) {
    const value = target[key]
    if (typeof value !== 'function') return value
    return (...args) => {
      checks += 1
      return value.apply(target, args)
    }
  },
})

const mod = await import('../index.js')
assert.equal(mod.name, 'dsh-memo')
assert.deepEqual(mod.inject, ['webServer', 'sessions'])
assert.equal(typeof mod.apply, 'function')

const cwd = mkdtempSync(join(tmpdir(), 'dsh-memo-smoke-'))
// Settings are host-wide (DSH_HOME/memo-settings.json): point the process at a
// throwaway home so the suite never touches the developer's real preferences.
const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-memo-home-'))
process.env.DSH_HOME = fakeHome
const routes = new Map()
const sessionId = 'session-smoke'
const sent = []
/** Trust-gate verdict the stub connection returns; undefined means "allowed". */
let trustVerdict

const webServer = { register(route) { routes.set(route.path, route); return () => {} } }

const ctx = {
  webServer,
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  get(key) {
    if (key === 'webServer') return webServer
    if (key === 'sessions') {
      return {
        get: (id) => (id === sessionId || id === 'session-no-agent' ? { header: { cwd } } : undefined),
      }
    }
    if (key === 'workingDirectory') return { get: () => cwd }
    if (key === 'agents') {
      return {
        get: (id) => (id === sessionId
          ? { status: 'idle', followup: (message) => sent.push(message), steer: (message) => sent.push(message) }
          : undefined),
      }
    }
    if (key === 'connection') return { requestRejection: () => trustVerdict }
    return undefined
  },
}

mod.apply(ctx)
assert.ok(routes.has('/dsh-memo/api'), 'api route registered')
assert.ok(routes.has('/dsh-memo/asset'), 'asset route registered')

/** One fake request/response pair. */
async function call(path, { method = 'GET', query = {}, body, headers = {} } = {}) {
  const url = path + (Object.keys(query).length > 0 ? '?' + new URLSearchParams(query).toString() : '')
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload, 'utf8')
    },
  }
  const res = {
    statusCode: 0,
    headers: {},
    body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(chunk) { this.body = chunk },
  }
  await Promise.resolve(routes.get(path).handler(req, res))
  return {
    status: res.statusCode,
    headers: res.headers,
    text: typeof res.body === 'string' ? res.body : (res.body instanceof Buffer ? res.body.toString('binary') : ''),
    json: () => JSON.parse(typeof res.body === 'string' ? res.body : res.body.toString('utf8')),
  }
}

const api = (payload) => call('/dsh-memo/api', { method: 'POST', body: { sessionId, ...payload } })

// --- empty list -------------------------------------------------------------
{
  const res = await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json().memos, [])
}

// --- create ----------------------------------------------------------------
let key
{
  const res = await api({ op: 'create' })
  assert.equal(res.status, 200)
  key = res.json().memo.key
  assert.match(key, /^[a-z0-9]{8}$/)
  assert.ok(existsSync(join(cwd, '.dsh', 'memo', key, 'index.md')), 'index.md created')
  assert.ok(existsSync(join(cwd, '.dsh', 'memo', key, 'meta.json')), 'meta.json created')
}

// --- save + title/excerpt derivation ---------------------------------------
{
  const text = '# 周会纪要\n\n- 决定 A\n- 决定 B\n\n正文段落。'
  const res = await api({ op: 'save', key, text })
  assert.equal(res.status, 200)
  const memo = res.json().memo
  assert.equal(memo.title, '周会纪要')
  assert.equal(memo.excerpt, '决定 A')
  assert.equal(readFileSync(join(cwd, '.dsh', 'memo', key, 'index.md'), 'utf8'), text)
}

// --- status ----------------------------------------------------------------
{
  const res = await api({ op: 'status', key, status: 'todo' })
  assert.equal(res.status, 200)
  const listed = (await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })).json()
  assert.equal(listed.memos[0].status, 'todo')
  const bad = await api({ op: 'status', key, status: 'nonsense' })
  assert.equal(bad.status, 400)
}

// --- upload + asset route --------------------------------------------------
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
{
  const res = await api({ op: 'upload', key, name: 'shot.png', data: png.toString('base64') })
  assert.equal(res.status, 200)
  assert.equal(res.json().asset.name, 'assets/shot.png')

  const asset = await call('/dsh-memo/asset', { query: { sessionId, key, name: 'assets/shot.png' } })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers['content-type'], 'image/png')

  // scripts and unknown types are refused
  const bad = await api({ op: 'upload', key, name: 'run.ps1', data: Buffer.from('echo hi').toString('base64') })
  assert.equal(bad.status, 400)
  const escape = await call('/dsh-memo/asset', { query: { sessionId, key, name: '../index.md' } })
  assert.equal(escape.status, 404)
}

// --- send ------------------------------------------------------------------
{
  const res = await api({ op: 'send', key })
  assert.equal(res.status, 200)
  assert.equal(sent.length, 1)
  const message = sent[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'plugin:dsh-memo')
  assert.equal(message.source.form, 'notice')
  assert.match(message.content[0].text, /【备忘执行】周会纪要/)
  assert.match(message.content[0].text, /决定 A/)
  assert.match(message.content[0].text, /assets\/shot\.png/)
  // Session-format contract: a producer-owned kind, and `notice` demands a
  // non-empty summary bounded by CONTEXT_SUMMARY_MAX_CHARS (120).
  assert.match(message.source.kind, /^plugin:/)
  assert.equal(typeof message.source.summary, 'string')
  assert.ok(message.source.summary.length > 0 && message.source.summary.length <= 120)
  // The task header must carry the memo key so the transcript names the memo.
  assert.ok(message.content[0].text.includes(key))
  assert.ok(message.id.length > 0)
  // status flipped to doing
  const listed = (await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })).json()
  assert.equal(listed.memos[0].status, 'doing')
}

// --- same-name uploads must not overwrite each other ------------------------
{
  const first = await api({ op: 'upload', key, name: 'dup.png', data: png.toString('base64') })
  const second = await api({ op: 'upload', key, name: 'dup.png', data: png.toString('base64') })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.notEqual(first.json().asset.name, second.json().asset.name)
}

// --- tolerance: corrupt meta.json / assets occupied by a file ---------------
{
  const dir = join(cwd, '.dsh', 'memo', key)
  writeFileSync(join(dir, 'meta.json'), 'null')
  const listed = await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })
  assert.equal(listed.status, 200)
  assert.equal(listed.json().memos.length, 1)
  assert.equal(listed.json().memos[0].status, 'note')

  // Replace the assets directory with a plain file: listing must survive.
  rmSync(join(dir, 'assets'), { recursive: true, force: true })
  writeFileSync(join(dir, 'assets'), 'not a directory')
  const tolerated = await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })
  assert.equal(tolerated.status, 200)
  assert.deepEqual(tolerated.json().memos[0].assets, [])
  rmSync(join(dir, 'assets'), { force: true })
}

// --- delete ----------------------------------------------------------------
{
  const res = await api({ op: 'delete', key })
  assert.equal(res.status, 200)
  assert.ok(!existsSync(join(cwd, '.dsh', 'memo', key)), 'memo dir removed')
}

// --- guards ----------------------------------------------------------------
{
  const noSession = await call('/dsh-memo/api', { query: { op: 'list' } })
  assert.equal(noSession.status, 400)
  const noCwd = await api({ sessionId: 'session-other', op: 'list' })
  assert.equal(noCwd.status, 409)
  const traversal = await api({ op: 'get', key: '../../etc' })
  assert.equal(traversal.status, 404)
}

// --- trust gate -------------------------------------------------------------
{
  trustVerdict = 401
  const blocked = await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })
  assert.equal(blocked.status, 401)
  const blockedAsset = await call('/dsh-memo/asset', { query: { sessionId, key: 'aaaaaaaa', name: 'assets/x.png' } })
  assert.equal(blockedAsset.status, 401)
  trustVerdict = undefined
  const allowed = await call('/dsh-memo/api', { query: { sessionId, op: 'list' } })
  assert.equal(allowed.status, 200)
}

// --- send without a live agent ---------------------------------------------
{
  const created = await api({ op: 'create', sessionId: 'session-no-agent' })
  assert.equal(created.status, 200)
  const noAgentKey = created.json().memo.key
  const res = await api({ op: 'send', key: noAgentKey, sessionId: 'session-no-agent' })
  assert.equal(res.status, 400)
  assert.match(res.json().error, /不在运行/)
}

// --- more attachment guards -------------------------------------------------
{
  const exe = await api({ op: 'upload', key, name: 'payload.exe', data: Buffer.from('MZ').toString('base64') })
  assert.equal(exe.status, 400)
  const missing = await call('/dsh-memo/asset', { query: { sessionId, key, name: 'assets/nope.png' } })
  assert.equal(missing.status, 404)
}

// --- title: derived from the first line, then editable ----------------------
{
  const created = await api({ op: 'create' })
  const memoKey = created.json().memo.key
  // Empty body → the key stands in for a title.
  assert.equal(created.json().memo.title, memoKey)

  const saved = await api({ op: 'save', key: memoKey, text: '# 一二三四五六七八九十十一\n\n正文' })
  assert.equal(saved.json().memo.title, '一二三四五六七八九十')
  assert.equal(saved.json().memo.titleEdited, false)

  const titled = await api({ op: 'setTitle', key: memoKey, title: '我自己起的标题' })
  assert.equal(titled.status, 200)
  const afterEdit = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterEdit.json().memo.title, '我自己起的标题')
  assert.equal(afterEdit.json().memo.titleEdited, true)

  // Clearing it restores the derived title.
  await api({ op: 'setTitle', key: memoKey, title: '   ' })
  const restored = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(restored.json().memo.title, '一二三四五六七八九十')
  await api({ op: 'delete', key: memoKey })
}

// --- settings: defaults, round-trip, clamping -------------------------------
{
  const defaults = await api({ op: 'getSettings' })
  assert.equal(defaults.status, 200)
  assert.equal(defaults.json().settings.autoSave, true)
  assert.equal(defaults.json().settings.historyLimit, 0)

  const savedSettings = await api({
    op: 'saveSettings',
    settings: { autoSave: false, autoSaveIntervalMs: 1500, historyLimit: 3 },
  })
  assert.equal(savedSettings.json().settings.autoSave, false)
  assert.equal(savedSettings.json().settings.autoSaveIntervalMs, 1500)
  assert.equal(savedSettings.json().settings.historyLimit, 3)

  const clamped = await api({
    op: 'saveSettings',
    settings: { autoSaveIntervalMs: 5, historyLimit: 999 },
  })
  assert.equal(clamped.json().settings.autoSaveIntervalMs, 200)
  assert.equal(clamped.json().settings.historyLimit, 50)

  await api({ op: 'saveSettings', settings: { autoSave: true, autoSaveIntervalMs: 700, historyLimit: 0 } })
}

// --- history: markdown snapshots, sequenced names, pruning -----------------
{
  const created = await api({ op: 'create' })
  const memoKey = created.json().memo.key
  await api({ op: 'saveSettings', settings: { historyLimit: 2 } })

  await api({ op: 'save', key: memoKey, text: 'v1' })
  const afterV1 = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterV1.json().memo.historyCount, 0) // first write replaces nothing

  // Every save that changes the body snapshots the replaced version, whether it
  // came from an auto-save tick or from leaving the editor.
  await api({ op: 'save', key: memoKey, text: 'v2' })
  await api({ op: 'save', key: memoKey, text: 'v3' })
  const afterAutosave = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterAutosave.json().memo.historyCount, 2)

  // A save with identical text writes nothing (no new version, same timestamp).
  const beforeUnchanged = afterAutosave.json().memo.updatedAt
  await api({ op: 'save', key: memoKey, text: 'v3' })
  const unchanged = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(unchanged.json().memo.historyCount, 2)
  assert.equal(unchanged.json().memo.updatedAt, beforeUnchanged)

  await api({ op: 'save', key: memoKey, text: 'v4' })
  const afterV4 = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterV4.json().memo.historyCount, 2) // pruned to the limit

  await api({ op: 'save', key: memoKey, text: 'v5' })
  const afterV5 = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterV5.json().memo.historyCount, 2)

  const historyDir = join(cwd, '.dsh', 'memo', memoKey, 'history')
  const files = readdirSync(historyDir).sort()
  assert.match(files[files.length - 1], /^index\.\d+\.\d{14}\.md$/)
  // The sequence is unpadded on purpose.
  assert.equal(files[files.length - 1].split('.')[1].startsWith('0'), false)
  assert.ok(files.every((name) => name.endsWith('.md')), 'only markdown is backed up')

  // Exceeding the limit prunes the oldest.
  await api({ op: 'save', key: memoKey, text: 'v6' })
  const afterV6 = await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })
  assert.equal(afterV6.json().memo.historyCount, 2)
  const pruned = readdirSync(historyDir)
    .sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  // The limit keeps the newest two, so the survivors are consecutive end-to-end.
  assert.equal(pruned.length, 2)
  const seqs = pruned.map((name) => Number(name.split('.')[1]))
  assert.deepEqual(seqs, [seqs[0], seqs[0] + 1])
  assert.ok(seqs[1] >= 5, 'the newest version is the last one written')

  await api({ op: 'delete', key: memoKey })
  await api({ op: 'saveSettings', settings: { historyLimit: 0 } })
}

// --- an unchanged save must not reorder the list ----------------------------
{
  const created = await api({ op: 'create' })
  const memoKey = created.json().memo.key
  await api({ op: 'save', key: memoKey, text: '内容不变' })
  const before = (await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })).json().memo
  await new Promise((resolve) => setTimeout(resolve, 5))
  // Re-saving identical text is what opening and closing a memo used to do.
  await api({ op: 'save', key: memoKey, text: '内容不变' })
  const after = (await call('/dsh-memo/api', { query: { sessionId, op: 'get', key: memoKey } })).json().memo
  assert.equal(after.updatedAt, before.updatedAt)
  await api({ op: 'delete', key: memoKey })
}

// --- backups: list, read, restore -----------------------------------------
{
  const created = await api({ op: 'create' })
  const memoKey = created.json().memo.key
  await api({ op: 'saveSettings', settings: { historyLimit: 5 } })

  await api({ op: 'save', key: memoKey, text: '第一版' })
  await api({ op: 'save', key: memoKey, text: '第二版', backup: true })

  const listed = await api({ op: 'history', key: memoKey })
  assert.equal(listed.status, 200)
  assert.equal(listed.json().versions.length, 1)
  const version = listed.json().versions[0]
  assert.match(version.name, /^index\.\d+\.\d{14}\.md$/)

  const read = await api({ op: 'history', key: memoKey, name: version.name })
  assert.equal(read.json().version.text, '第一版')

  // Restoring rewrites the body and snapshots what it replaced.
  const restored = await api({ op: 'restore', key: memoKey, name: version.name })
  assert.equal(restored.status, 200)
  assert.equal(restored.json().memo.text, '第一版')
  assert.equal(restored.json().memo.historyCount, 2)

  // The replaced version is now itself restorable.
  const after = await api({ op: 'history', key: memoKey })
  const names = after.json().versions.map((v) => v.name)
  const second = await api({ op: 'history', key: memoKey, name: names[0] })
  assert.equal(second.json().version.text, '第二版')

  // Unknown or malformed names are refused.
  const bogus = await api({ op: 'restore', key: memoKey, name: '../../index.md' })
  assert.equal(bogus.status, 400)

  await api({ op: 'delete', key: memoKey })
  await api({ op: 'saveSettings', settings: { historyLimit: 0 } })
}

rmSync(cwd, { recursive: true, force: true })
rmSync(fakeHome, { recursive: true, force: true })
console.log('dsh-memo host smoke: ' + checks + ' assertions passed')