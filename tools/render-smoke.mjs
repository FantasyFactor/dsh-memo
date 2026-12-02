/**
 * Render-simulation smoke test for the panel body.
 *
 * The real React is not available here, so this shim executes hooks in the
 * order they are called and runs each component body once — enough to catch the
 * failures that make a tab render nothing: value-before-initialization, a hook
 * dependency evaluated early, a missing identifier, or a throw on first render.
 *
 * It does not verify layout or visuals.
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = resolve(here, '..', 'client.js')
const clientSource = readFileSync(clientPath, 'utf8')

const hooks = { state: [], index: 0 }

function createShim() {
  const shim = {
    createElement: (type, props, ...children) => ({
      type,
      // React hands children through props, which is what components read.
      props: { ...(props ?? {}), ...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }) },
    }),
    memo: (fn) => fn,
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(next) { this.state = { ...this.state, ...next } }
    },
    useState: (initial) => {
      const i = hooks.index++
      if (!(i in hooks.state)) hooks.state[i] = typeof initial === 'function' ? initial() : initial
      return [hooks.state[i], (next) => { hooks.state[i] = typeof next === 'function' ? next(hooks.state[i]) : next }]
    },
    useRef: (initial) => {
      const i = hooks.index++
      if (!(i in hooks.state)) hooks.state[i] = { current: initial }
      return hooks.state[i]
    },
    useEffect: () => { hooks.index++ },
    useLayoutEffect: () => { hooks.index++ },
    useMemo: (fn) => { hooks.index++; return fn() },
    useCallback: (fn) => { hooks.index++; return fn },
  }
  return shim
}

const react = createShim()

let loaded
globalThis.window = { __ModuleLoader__: { load: (module) => { loaded = module } }, innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} }
globalThis.document = {
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '', style: {} }),
  head: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
  activeElement: null,
}
globalThis.requestAnimationFrame = (fn) => { void fn; return 0 }
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"memos":[]}' })
globalThis.AbortSignal = { timeout: () => undefined }

await import(pathToFileURL(clientPath).href)
const primitivesStub = {
  MarkdownText: (props) => ({ type: 'div', props: { 'data-markdown': props.text } }),
  DiffBlock: (props) => ({ type: 'div', props: { 'data-diff': String(props.diffs?.length ?? 0) } }),
}
const face = loaded.factory((specifier) => {
  if (specifier === 'react') return react
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
  throw new Error('unexpected require: ' + specifier)
})

/** Collect every component the module defines by intercepting slot registration. */
let bodyComponent
const ctx = {
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  slots: {
    inject(_name, factory) { return factory() },
    register(definition, component) {
      if (definition.name === 'sidebar.right.pane.tab') bodyComponent = component
      return () => {}
    },
  },
  sidebarRightTabs: { register() { return () => {} } },
}
face.apply(ctx)

if (bodyComponent === undefined) {
  console.log('FAIL: no tab body registered')
  process.exit(1)
}

/**
 * Render one element: a class component is instantiated (as React does), a
 * function component is called. Hook slots reset per pass.
 */
function renderElement(element) {
  if (element === null || element === undefined) return undefined
  if (typeof element !== 'object') return element
  const { type, props } = element
  if (typeof type === 'string') return element
  if (typeof type !== 'function') return undefined
  hooks.index = 0
  const isClass = type.prototype !== undefined && typeof type.prototype.render === 'function'
  if (isClass) {
    const instance = new type(props ?? {})
    instance.props = props ?? {}
    if (instance.state === undefined) instance.state = {}
    return instance.render()
  }
  return type(props ?? {})
}

function render(label, element) {
  try {
    const output = renderElement(element)
    console.log('ok   ' + label)
    return output
  } catch (error) {
    console.log('FAIL ' + label + ': ' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
    return undefined
  }
}

const wrapper = bodyComponent({ sessionId: 'session-test' })
render('tab body wrapper', wrapper)
// Wrapper → PanelBoundary → MemoBody: walk down until no element remains.
let node = wrapper
for (let depth = 0; depth < 6 && node !== undefined && node !== null; depth++) {
  // Render output carries children in props, matching how React passes them.
  const children = node.props?.children ?? node.children ?? []
  const list = Array.isArray(children) ? children : [children]
  const next = list.find((child) => child !== null && typeof child === 'object' && typeof child.type === 'string' === false)
  if (next === undefined) break
  const name = typeof next.type === 'function' ? (next.type.name || 'anonymous') : String(next.type)
  node = render('child at depth ' + (depth + 1) + ' (' + name + ')', next)
  // A boundary returns its child element rather than a rendered tree: render
  // that element too, so the actual body is exercised.
  if (node !== undefined && node !== null && typeof node === 'object' && typeof node.type === 'function') {
    node = render('child at depth ' + (depth + 1) + '.1 (' + (node.type.name || 'anonymous') + ')', node)
  }
}

// A throw inside the boundary's child must not escape as a blank tab.
if (clientSource.includes('class PanelBoundary')) console.log('ok   PanelBoundary present')
else { console.log('FAIL PanelBoundary missing'); process.exitCode = 1 }