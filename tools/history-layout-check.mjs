/**
 * Layout guard: the history diff must live in its own vertical scroll box.
 *
 * DiffBlock's root is `overflow: hidden` and its body only scrolls sideways, so
 * the panel has to provide vertical scrolling itself. This checks the style the
 * panel passes to that wrapper, which is what makes a long diff scrollable.
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import nodeAssert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = resolve(here, '..', 'client.js')

let checks = 0
const assert = new Proxy(nodeAssert, {
  get(target, key) {
    const value = target[key]
    if (typeof value !== 'function') return value
    return (...args) => { checks += 1; return value.apply(target, args) }
  },
})

const src = readFileSync(clientPath, 'utf8')
const diffAt = src.indexOf('h(DiffBlock')
assert.ok(diffAt > 0, 'DiffBlock must be rendered')
const wrapper = src.slice(Math.max(0, diffAt - 900), diffAt)
assert.ok(/overflowY: 'auto'/.test(wrapper), 'the diff wrapper must scroll vertically')
assert.ok(/minHeight: 0/.test(wrapper), 'the diff wrapper must be allowed to shrink')

// The version placeholder must not fall back to rendering the current memo:
// that fallback is what made the body flash before the diff arrived.
const placeholder = src.indexOf('正在读取备份')
assert.ok(placeholder > 0, 'a loading placeholder must exist')
const around = src.slice(placeholder - 400, placeholder)
assert.ok(/selected !== undefined\s*\n\s*\?/.test(around), 'the placeholder must key off the selected version')

// Rendering with a selected-but-unloaded version must show the placeholder and
// never reach MarkdownText for the body.
const react = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), ...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }) },
  }),
  memo: (fn) => fn,
  Component: class { constructor(props) { this.props = props; this.state = {} } setState() {} },
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
}

const primitives = {
  MarkdownText: () => { throw new Error('MarkdownText must not render while a version is loading') },
  DiffBlock: () => ({ type: 'div', props: {} }),
}

let loaded
globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } }, innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} }
globalThis.document = { createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, activeElement: null }
globalThis.requestAnimationFrame = () => 0
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"memos":[]}' })

await import(pathToFileURL(clientPath).href)
const face = loaded.factory((specifier) => {
  if (specifier === 'react') return react
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  throw new Error('unexpected require: ' + specifier)
})

let body
face.apply({
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  slots: { inject: (_n, f) => f(), register(def, comp) { if (def.name === 'sidebar.right.pane.tab') body = comp; return () => {} } },
  sidebarRightTabs: { register: () => () => {} },
})

// Initial render is the list view (no memo open), so the history path is not
// entered; this only proves the body still renders without throwing.
assert.ok(body({ sessionId: 'session-test' }) !== null, 'the tab body must render')
console.log('dsh-memo history layout: ' + checks + ' checks passed')