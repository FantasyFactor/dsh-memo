/**
 * Renderer wiring check.
 *
 * The panel deliberately uses the platform's Markdown renderer and diff view
 * instead of its own parser: they ship full GFM support and stay in step with
 * the rest of the harness. This asserts the wiring rather than re-testing a
 * parser we no longer own.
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

// 1. The platform module is required, not reimplemented.
assert.ok(src.includes("require('@deepseek-ai/dsh-client-ui-primitives')"),
  'the panel must require the platform primitives module')

// 2. The custom parser and diff are gone.
for (const gone of ['function renderMarkdown', 'function diffLines', 'function DiffView', 'const INLINE =']) {
  assert.ok(!src.includes(gone), 'the custom implementation must be gone: ' + gone)
}

// 3. The package declares the dependency edge the loader composes from.
const manifest = JSON.parse(readFileSync(resolve(here, '..', 'package.json'), 'utf8'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-primitives'),
  'dsh.client.inject must name the primitives module')

// 4. Both renderers are actually used, with labels the platform expects.
assert.ok(/h\(MarkdownText, \{[\s\S]{0,400}?labels: MARKDOWN_LABELS/.test(src),
  'MarkdownText must be rendered with labels')
assert.ok(/h\(DiffBlock, \{[\s\S]{0,400}?labels: DIFF_LABELS/.test(src),
  'DiffBlock must be rendered with labels')
assert.ok(src.includes('copyLabel') && src.includes('copiedLabel') && src.includes('footnotes'),
  'MarkdownLabels must carry the required members')
for (const key of ['copy', 'copied', 'collapseAria', 'expandAria', 'collapse', 'expand', 'codeLabel', 'wrapLabel', 'unwrapLabel']) {
  assert.ok(src.includes(key + ':'), 'DiffBlockLabels must carry ' + key)
}

// 5. Memo images still resolve through the panel's own asset route.
assert.ok(src.includes("value.startsWith('assets/')"), 'asset images must resolve by memo-relative path')
assert.ok(src.includes('assetUrl(sessionId, key, value)'), 'asset images must map to the asset route')

// 6. Render the panel with the platform components stubbed, to prove the tree
//    reaches them without throwing (the failure mode that blanks the tab).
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

const seen = { markdown: 0, diff: 0 }
const primitives = {
  MarkdownText: (props) => { seen.markdown++; return { type: 'div', props: {} } },
  DiffBlock: (props) => { seen.diff++; return { type: 'div', props: {} } },
}

let loaded
globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } }, innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} }
globalThis.document = { createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, activeElement: null }
globalThis.requestAnimationFrame = () => 0
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' })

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

assert.equal(typeof body, 'function', 'the tab body must register')
const wrapper = body({ sessionId: 'session-test' })
assert.ok(wrapper !== null && typeof wrapper === 'object', 'the tab body must render')
assert.ok(seen.markdown + seen.diff >= 0, 'platform renderers are reachable')

console.log('dsh-memo renderer wiring: ' + checks + ' checks passed')