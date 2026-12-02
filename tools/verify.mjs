/**
 * Pre-flight checks for the dsh-memo bundle.
 *
 * Two layers, both mirroring rules the harness itself enforces:
 *
 *  1. Manifest — the client-modules loader only mounts a browser half when
 *     `dsh.client.platform` is a string, `inject` is a string array,
 *     `immediately` is absent or boolean, and `exports["./client"]` resolves to
 *     a real file. A miss there shows up as a silently missing panel, so it is
 *     cheaper to assert here than to debug in the browser.
 *
 *  2. Registration — the client module is evaluated with the harness module
 *     loader's entry shape (`window.__ModuleLoader__.load({id, factory})`) and
 *     its factory is run against a recording context. This proves the tab type
 *     and the two slot seats are registered under the right keys. It does NOT
 *     render React and is not a substitute for looking at the panel.
 *
 *   node tools/verify.mjs
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import nodeAssert from 'node:assert/strict'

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

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// ------------------------------------------------------------- 1. manifest

assert.equal(manifest.type, 'module', 'package type must be module')
assert.equal(manifest.name, 'dsh-memo')
assert.equal(typeof manifest.dsh?.bundle?.patch, 'string', 'dsh.bundle.patch must be declared')

const clientExport = manifest.exports?.['./client']
assert.equal(typeof clientExport, 'string', 'exports["./client"] must be a string')
const clientPath = join(root, clientExport)
assert.ok(existsSync(clientPath), 'exports["./client"] must resolve to a real file: ' + clientExport)

const hostExport = manifest.exports?.['.']
assert.equal(typeof hostExport, 'string', 'exports["."] must be a string')
assert.ok(existsSync(join(root, hostExport)), 'exports["."] must resolve to a real file')

const clientDecl = manifest.dsh?.client
assert.equal(typeof clientDecl, 'object', 'dsh.client must be declared')
assert.equal(typeof clientDecl.platform, 'string', 'dsh.client.platform must be a string')
assert.ok(Array.isArray(clientDecl.inject), 'dsh.client.inject must be an array')
for (const dep of clientDecl.inject) assert.equal(typeof dep, 'string', 'inject entries must be strings')
assert.ok(
  clientDecl.immediately === undefined || typeof clientDecl.immediately === 'boolean',
  'dsh.client.immediately must be a boolean when present',
)
assert.ok(
  clientDecl.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'),
  'the right-sidebar package must be an inject edge',
)

const patch = readFileSync(join(root, manifest.dsh.bundle.patch), 'utf8')
assert.match(patch, /- insert:/, 'bundle patch must insert a row')
assert.match(patch, new RegExp('name:\\s*[\'"]?' + manifest.name + '[\'"]?'), 'bundle patch must name this package')
const rowIds = [...patch.matchAll(/- id:\s*([\w.-]+)/g)].map((m) => m[1])
assert.equal(rowIds.length, 1, 'the patch must insert exactly one row')
assert.equal(new Set(rowIds).size, rowIds.length, 'row ids must be unique')

// -------------------------------------------------------- 2. registration

const registered = {
  tabTypes: [],
  slots: [],
  effects: 0,
}

const styleStub = { setAttribute() {}, remove() {}, textContent: '' }
globalThis.document = {
  createElement: () => styleStub,
  head: { appendChild() {} },
}

const reactStub = {
  createElement: () => null,
  memo: (fn) => fn,
  // Class components (the panel's error boundary) extend this at module scope.
  Component: class {
    constructor(props) { this.props = props; this.state = {} }
    setState() {}
  },
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: () => ({ current: null }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(module) { loaded = module },
  },
}

await import(pathToFileURL(clientPath).href)
assert.ok(loaded !== undefined, 'client.js must call window.__ModuleLoader__.load')
assert.equal(loaded.id, manifest.name, 'module loader id must equal the package name')
assert.equal(typeof loaded.factory, 'function', 'module must expose a factory')

/** Platform modules the shell seeds; the panel requires these at factory time. */
const primitivesStub = {
  MarkdownText: function MarkdownText() { return null },
  DiffBlock: function DiffBlock() { return null },
}

const face = loaded.factory((specifier) => {
  if (specifier === 'react') return reactStub
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
  throw new Error('unexpected require: ' + specifier)
})
assert.ok(face !== null && typeof face === 'object', 'factory must return the module face')
assert.ok(Array.isArray(face.inject), 'module face must declare inject')
for (const service of ['slots', 'sidebarRightTabs', 'sidebarRight']) {
  assert.ok(face.inject.includes(service), 'module must inject ' + service)
}
assert.equal(typeof face.apply, 'function', 'module face must expose apply()')

const ctx = {
  effect(fn) {
    registered.effects += 1
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  slots: {
    inject(name, factory) { return factory() },
    register(definition, component) {
      // Keyed seats carry `key`; list seats (settings.section) carry `id`.
      registered.slots.push({
        name: definition.name,
        key: definition.key,
        id: definition.id,
        component,
      })
      return () => {}
    },
  },
  sidebarRightTabs: {
    register(definition) {
      registered.tabTypes.push(definition)
      return () => {}
    },
  },
}

face.apply(ctx)

assert.equal(registered.tabTypes.length, 1, 'apply must register exactly one tab type')
const tab = registered.tabTypes[0]
assert.equal(typeof tab.id, 'string', 'tab definition needs an id')
assert.equal(typeof tab.kind, 'string', 'tab definition needs a kind')
assert.equal(typeof tab.title, 'function', 'tab definition needs a title thunk')
assert.equal(tab.title(''), '备忘', 'title thunk must resolve the chip text')
assert.ok(Array.isArray(tab.guide) && tab.guide.length === 1, 'the type must contribute one guide card')
const card = tab.guide[0]
assert.equal(typeof card.order, 'number', 'guide card needs an order')
assert.equal(typeof card.title, 'function', 'guide card needs a title thunk')
assert.equal(typeof card.description, 'function', 'guide card needs a description thunk')
assert.equal(typeof card.icon, 'function', 'guide card needs an icon component')

const bodySeat = registered.slots.find((slot) => slot.name === 'sidebar.right.pane.tab')
const titleSeat = registered.slots.find((slot) => slot.name === 'sidebar.right.pane.tab.title')
const settingsSeat = registered.slots.find((slot) => slot.name === 'settings.section')
assert.ok(bodySeat !== undefined, 'apply must register the tab body seat')
assert.ok(titleSeat !== undefined, 'apply must register the tab title seat')
assert.ok(settingsSeat !== undefined, 'preferences must be their own Settings section')
assert.equal(settingsSeat.id, 'dsh-memo', 'the Settings section must use the plugin id as its id')
assert.equal(bodySeat.key, tab.id, 'the body seat key must be the tab type id')
assert.equal(titleSeat.key, tab.id, 'the title seat key must be the tab type id')
assert.equal(typeof bodySeat.component, 'function', 'the body seat needs a component')
assert.equal(typeof settingsSeat.component, 'function', 'the Settings section needs a component')
assert.equal(registered.slots.length, 3, 'apply must register exactly three seats')
assert.ok(registered.effects >= 3, 'registrations must be effect-scoped so unload removes them')

// ------------------------------------------------------ 3. host half shape

const host = await import(pathToFileURL(join(root, hostExport)).href)
assert.equal(host.name, manifest.name, 'host half must export its package name')
assert.ok(Array.isArray(host.inject), 'host half must declare inject')
for (const service of ['webServer', 'sessions']) {
  assert.ok(host.inject.includes(service), 'host half must inject ' + service)
}
assert.equal(typeof host.apply, 'function', 'host half must export apply()')

// ------------------------------------------------------- 4. style keys used
//
// A `CSS.foo` reference with no `foo:` entry renders unstyled instead of
// throwing — invisible until someone looks at the panel. Catch it here.

{
  const clientSource = readFileSync(clientPath, 'utf8')
  const used = [...new Set([...clientSource.matchAll(/CSS\.([A-Za-z][A-Za-z0-9]*)/g)].map((match) => match[1]))]
  const cssBlock = /const CSS = \{(?<body>[\s\S]*?)\n {4}\}\n/.exec(clientSource)
  assert.ok(cssBlock !== null, 'the panel must define one CSS table')
  const defined = new Set([...cssBlock.groups.body.matchAll(/^ {6}([A-Za-z][A-Za-z0-9]*):/gm)].map((match) => match[1]))
  const missing = used.filter((key) => !defined.has(key))
  assert.deepEqual(missing, [], 'every CSS.<key> reference must have a matching style entry')
  assert.ok(used.length > 20, 'the panel is expected to use its style table')
}

// -------------------------------------------------------- 5. theme tokens
//
// A mistyped token is invisible until someone opens the other theme: the
// declaration is simply dropped and the element falls back to inherit.

// Opt-in: point DSH_THEME_CSS at a harness checkout's ui-theme styles to check
// the panel's tokens against it. Without it the check is skipped, so the suite
// stays runnable on any machine (and no local path is baked in).
const themeCssDir = process.env.DSH_THEME_CSS ?? ''
let tokenNote = 'theme tokens: skipped (set DSH_THEME_CSS to check)'
if (themeCssDir !== '' && existsSync(themeCssDir)) {
  const clientSource = readFileSync(clientPath, 'utf8')
  const used = [...new Set([...clientSource.matchAll(/var\((--dsw-[a-z0-9-]+)/g)].map((match) => match[1]))]
  const css = readdirSync(themeCssDir)
    .filter((name) => name.endsWith('.css'))
    .map((name) => readFileSync(join(themeCssDir, name), 'utf8'))
    .join('\n')
  const missing = used.filter((token) => !css.includes(token + ':'))
  assert.deepEqual(missing, [], 'every referenced theme token must be defined by the harness')
  assert.ok(used.length > 10, 'the panel is expected to use the theme vocabulary')
  tokenNote = 'theme tokens: ' + used.length + '/' + used.length + ' defined'
}

console.log('dsh-memo preflight: ' + checks + ' checks passed ('
  + registered.tabTypes.length + ' tab type, ' + registered.slots.length + ' seats, '
  + tokenNote + ')')