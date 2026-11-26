/**
 * dsh-memo — browser half.
 *
 * A right-sidebar tab for session-scoped Markdown memos. Every memo is a
 * directory under `<session cwd>/.dsh/memo/<key>/`; this panel only ever talks
 * to the host half over `/dsh-memo/api`, and never touches the filesystem.
 *
 * Views: list (search / filter / sort) → detail (title + editor ⇄ preview) →
 * settings (auto-save and history). 执行 flushes first, asks once, then sends the
 * memo into the current Session as a user message.
 */

window.__ModuleLoader__.load({
  id: 'dsh-memo',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // ------------------------------------------------------------ constants

    const TAB_ID = '@dsh-memo/tab'
    const TAB_KIND = 'memo'
    const API = '/dsh-memo/api'
    const ASSET = '/dsh-memo/asset'
    const REQUEST_TIMEOUT_MS = 15000
    const MAX_TEXT = 400000
    const LONG_BODY_CHARS = 4000

    const STATUS = {
      note: {
        label: '记录',
        fg: 'var(--dsw-alias-label-secondary)',
        bg: 'var(--dsw-alias-bg-layer-2)',
      },
      todo: {
        label: '待办',
        fg: 'var(--dsw-alias-state-warn-label)',
        bg: 'var(--dsw-alias-state-warn-tertiary)',
      },
      doing: {
        label: '执行中',
        fg: 'var(--dsw-alias-state-business-primary)',
        bg: 'var(--dsw-alias-state-business-tertiary)',
      },
      done: {
        label: '完成',
        fg: 'var(--dsw-alias-state-success-primary)',
        bg: 'var(--dsw-alias-state-success-tertiary)',
      },
      archived: {
        label: '归档',
        fg: 'var(--dsw-alias-label-tertiary)',
        bg: 'var(--dsw-alias-markdown-inline-code)',
      },
    }
    const STATUS_ORDER = ['note', 'todo', 'doing', 'done', 'archived']

    const SORTS = [
      { key: 'updated', label: '最近更新' },
      { key: 'created', label: '创建时间' },
      { key: 'title', label: '标题' },
    ]

    const FOCUSABLE = 'button:not([disabled]), [href], textarea, input, select, [tabindex]:not([tabindex="-1"])'

    const CSS = {
      root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13 },
      bar: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)', flex: '0 0 auto',
      },
      barTitle: { flex: 1, minWidth: 0, fontWeight: 600, fontSize: 13, opacity: 0.9, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      back: {
        font: 'inherit', fontSize: 12, cursor: 'pointer', border: 'none', background: 'transparent',
        color: 'inherit', padding: '2px 4px', opacity: 0.75, whiteSpace: 'nowrap',
      },
      filters: {
        display: 'flex', alignItems: 'center', gap: 5, padding: '6px 10px', flex: '0 0 auto',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
      },
      input: {
        font: 'inherit', fontSize: 12, padding: '3px 7px', borderRadius: 6,
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'inherit', minWidth: 0, flex: 1,
      },
      select: {
        font: 'inherit', fontSize: 11.5, padding: '2px 4px', borderRadius: 6,
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'inherit', maxWidth: '46%',
      },
      btn: {
        font: 'inherit', fontSize: 12, padding: '3px 9px', borderRadius: 6, cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'inherit', whiteSpace: 'nowrap',
      },
      btnPrimary: {
        font: 'inherit', fontSize: 12, padding: '3px 9px', borderRadius: 6, cursor: 'pointer',
        border: '1px solid transparent', background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)', whiteSpace: 'nowrap',
      },
      btnDanger: {
        font: 'inherit', fontSize: 12, padding: '3px 9px', borderRadius: 6, cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'nowrap',
      },
      btnIcon: {
        font: 'inherit', fontSize: 13, lineHeight: 1, padding: '3px 6px', borderRadius: 6, cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit',
      },
      list: { flex: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0 },
      row: {
        display: 'block', width: '100%', textAlign: 'left', font: 'inherit', color: 'inherit',
        // Without border-box, `width: 100%` + horizontal padding makes every row
        // 20px wider than the column and pushes its right-hand content out of
        // the viewport (and scrolls the whole panel sideways).
        boxSizing: 'border-box',
        padding: '8px 10px', border: 'none', borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        cursor: 'pointer', background: 'transparent',
      },
      rowInner: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 },
      titleLine: { display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 },
      rowTitle: {
        flex: 1, minWidth: 0, fontWeight: 600, fontSize: 12.5,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      time: {
        flex: '0 0 auto', fontSize: 10.5, opacity: 0.6, whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
      },
      rowExcerpt: { fontSize: 11.5, opacity: 0.72, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflowWrap: 'anywhere' },
      rowMeta: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 1, minWidth: 0, flexWrap: 'wrap' },
      chip: {
        font: 'inherit', fontSize: 10.5, padding: '0 6px', borderRadius: 999, lineHeight: '18px',
        fontWeight: 600, cursor: 'pointer', border: 'none', whiteSpace: 'nowrap',
      },
      badge: { fontSize: 10.5, opacity: 0.6, whiteSpace: 'nowrap' },
      empty: { padding: '24px 14px', opacity: 0.65, fontSize: 12, lineHeight: 1.7 },
      detail: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 },
      detailBar: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', flex: '0 0 auto',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)', flexWrap: 'wrap',
      },
      titleInput: {
        margin: '8px 10px 0', font: 'inherit', fontSize: 13, fontWeight: 600,
        padding: '4px 7px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'inherit', flex: '0 0 auto',
      },
      editor: {
        flex: 1, width: '100%', minHeight: 0, resize: 'none', border: 'none',
        padding: '8px 12px 10px', font: '12.5px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        background: 'transparent', color: 'inherit', boxSizing: 'border-box',
      },
      preview: { flex: 1, overflowY: 'auto', padding: '10px 12px', minHeight: 0, lineHeight: 1.7, overflowWrap: 'anywhere' },
      assets: {
        flex: '0 0 auto', padding: '6px 10px', borderTop: '0.5px solid var(--dsw-alias-border-l1)',
        display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center',
      },
      asset: {
        fontSize: 10.5, padding: '1px 6px', borderRadius: 4, textDecoration: 'none', color: 'inherit',
        background: 'var(--dsw-alias-markdown-inline-code)', maxWidth: '100%',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      hint: { fontSize: 10.5, opacity: 0.6, padding: '2px 10px 6px', lineHeight: 1.6 },
      error: {
        padding: '5px 10px 7px', color: 'var(--dsw-alias-state-error-primary)', fontSize: 11,
        display: 'flex', gap: 8, alignItems: 'flex-start',
      },
      errorClose: {
        font: 'inherit', fontSize: 11, border: 'none', background: 'transparent',
        color: 'inherit', cursor: 'pointer', padding: 0, opacity: 0.7, flex: '0 0 auto',
      },
      field: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px' },
      fieldLabel: { flex: 1, fontSize: 12, minWidth: 0 },
      fieldInput: {
        font: 'inherit', fontSize: 12, padding: '3px 7px', width: 86, borderRadius: 6,
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'inherit', textAlign: 'right',
      },
      modalWrap: {
        position: 'fixed', inset: 0, background: 'var(--dsw-alias-bg-mask-3)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      },
      modal: {
        width: '100%', maxWidth: 340, maxHeight: 'calc(100vh - 64px)', overflowY: 'auto',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit',
        borderRadius: 10, padding: 16, boxShadow: 'var(--dsw-elevation-panel, 0 12px 40px rgba(0,0,0,.28))',
        fontSize: 13, lineHeight: 1.6,
      },
      modalBody: { opacity: 0.85, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '45vh', overflowY: 'auto' },
      modalActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 },
    }

    // ------------------------------------------------------------- transport

    /** AbortSignal.timeout where available; older engines simply get none. */
    function timeoutSignal() {
      try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          return AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        }
      } catch {
        // Ignore and run unbounded.
      }
      return undefined
    }

    /** One request; resolves to the host payload even for refused operations. */
    async function request(url, init) {
      let res
      try {
        res = await fetch(url, { ...init, signal: timeoutSignal() })
      } catch (err) {
        const aborted = err !== null && typeof err === 'object' && (err.name === 'TimeoutError' || err.name === 'AbortError')
        throw new Error(aborted
          ? '请求超时（' + Math.round(REQUEST_TIMEOUT_MS / 1000) + ' 秒没有响应）'
          : '无法连接宿主：' + (err instanceof Error ? err.message : String(err)))
      }
      const text = await res.text()
      if (text === '') {
        throw new Error(res.status === 403
          ? '被宿主拒绝（403）。请用 dsh web 打印的带 token 地址重新打开页面。'
          : '宿主返回了空响应（HTTP ' + res.status + '）')
      }
      let data
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(res.status === 403
          ? '被宿主拒绝（403）。请用 dsh web 打印的带 token 地址重新打开页面。'
          : '宿主返回了无法解析的响应（HTTP ' + res.status + '）')
      }
      if (data === null || typeof data !== 'object') return { ok: false, error: 'HTTP ' + res.status }
      if (data.ok !== true && typeof data.error !== 'string') {
        return { ...data, ok: false, error: 'HTTP ' + res.status }
      }
      return data
    }

    function post(payload) {
      return request(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }

    function get(query) {
      return request(API + '?' + new URLSearchParams(query).toString(), {
        headers: { accept: 'application/json' },
      })
    }

    function assetUrl(sessionId, key, name) {
      return ASSET + '?' + new URLSearchParams({ sessionId, key, name }).toString()
    }

    function messageOf(err) {
      return err instanceof Error ? err.message : String(err)
    }

    // ------------------------------------------------------ minimal Markdown

    const INLINE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|_([^_\n]+)_|`([^`]+)`|~~([^~]+)~~/g

    function inline(text, ctx, keyPrefix) {
      const out = []
      let last = 0
      let match
      INLINE.lastIndex = 0
      while ((match = INLINE.exec(text)) !== null) {
        if (match.index > last) out.push(text.slice(last, match.index))
        const key = keyPrefix + ':' + match.index
        if (match[2] !== undefined) {
          const src = ctx.image(match[2])
          out.push(src === ''
            ? h('span', { key, style: { opacity: 0.6 } }, '[' + (match[1] || '图片') + ']')
            : h('img', {
              key, src, alt: match[1] ?? '',
              style: { maxWidth: '100%', borderRadius: 6, display: 'block', margin: '6px 0' },
            }))
        } else if (match[4] !== undefined) {
          out.push(h('a', {
            key, href: ctx.link(match[4]), target: '_blank', rel: 'noreferrer',
            style: { color: 'var(--dsw-alias-link)', textDecoration: 'underline' },
          }, match[3]))
        } else if (match[5] !== undefined || match[6] !== undefined) {
          out.push(h('strong', { key }, match[5] ?? match[6]))
        } else if (match[7] !== undefined || match[8] !== undefined) {
          out.push(h('em', { key }, match[7] ?? match[8]))
        } else if (match[9] !== undefined) {
          out.push(h('code', {
            key, style: { fontFamily: 'ui-monospace, monospace', fontSize: '0.92em', background: 'var(--dsw-alias-markdown-inline-code)', padding: '1px 4px', borderRadius: 4 },
          }, match[9]))
        } else if (match[10] !== undefined) {
          out.push(h('del', { key }, match[10]))
        }
        last = match.index + match[0].length
      }
      if (last < text.length) out.push(text.slice(last))
      return out
    }

    function renderMarkdown(text, image, link) {
      const ctx = { image, link }
      const blocks = []
      const lines = String(text ?? '').split('\n')
      let i = 0
      let k = 0
      while (i < lines.length) {
        const line = lines[i]
        if (/^\s*$/.test(line)) { i++; continue }
        const fence = /^\s*(`{3,}|~{3,})\s*(\S*)\s*$/.exec(line)
        if (fence !== null) {
          const marker = fence[1][0]
          const body = []
          i++
          while (i < lines.length && !new RegExp('^\\s*' + marker + '{3,}\\s*$').test(lines[i])) {
            body.push(lines[i])
            i++
          }
          i++
          blocks.push(h('pre', {
            key: 'b' + k++, style: { background: 'var(--dsw-alias-markdown-code-block)', padding: '8px 10px', borderRadius: 6, overflowX: 'auto', fontSize: '12px', lineHeight: 1.55 },
          }, h('code', null, body.join('\n'))))
          continue
        }
        const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          const size = [19, 17, 15.5, 14, 13.5, 13][level - 1]
          blocks.push(h('div', {
            key: 'b' + k++,
            style: { fontSize: size, fontWeight: 700, margin: '10px 0 4px' },
          }, inline(heading[2], ctx, 'h' + k)))
          i++
          continue
        }
        if (/^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(line)) {
          blocks.push(h('hr', { key: 'b' + k++, style: { border: 'none', borderTop: '0.5px solid var(--dsw-alias-border-l2)', margin: '10px 0' } }))
          i++
          continue
        }
        if (/^\s{0,3}>/.test(line)) {
          const body = []
          while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
            body.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
            i++
          }
          blocks.push(h('blockquote', {
            key: 'b' + k++,
            style: { margin: '8px 0', padding: '2px 10px', borderLeft: '3px solid var(--dsw-alias-border-l4)', opacity: 0.85 },
          }, renderMarkdown(body.join('\n'), image, link)))
          continue
        }
        if (/^\s{0,3}([-*+]|\d+[.)])\s+/.test(line)) {
          const ordered = /^\s{0,3}\d+[.)]\s+/.test(line)
          const items = []
          while (i < lines.length && /^\s{0,3}([-*+]|\d+[.)])\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s{0,3}([-*+]|\d+[.)])\s+/, ''))
            i++
          }
          const listKey = 'b' + k++
          blocks.push(h(ordered ? 'ol' : 'ul', {
            key: listKey, style: { margin: '6px 0', paddingLeft: 22 },
          }, items.map((item, index) => h('li', { key: listKey + 'i' + index, style: { margin: '2px 0' } },
            inline(item, ctx, listKey + 'i' + index)))))
          continue
        }
        const para = []
        while (i < lines.length && !/^\s*$/.test(lines[i])
          && !/^\s{0,3}(#{1,6})\s+/.test(lines[i])
          && !/^\s{0,3}>/.test(lines[i])
          && !/^\s*(`{3,}|~{3,})/.test(lines[i])
          && !/^\s{0,3}([-*+]|\d+[.)])\s+/.test(lines[i])) {
          para.push(lines[i])
          i++
        }
        const paraKey = 'b' + k++
        blocks.push(h('p', { key: paraKey, style: { margin: '6px 0' } },
          inline(para.join('\n'), ctx, paraKey)))
      }
      return blocks
    }

    // ------------------------------------------------------------ components

    /** Manual status picker: a dropdown, never an implicit cycle. */
    function StatusSelect(props) {
      const meta = STATUS[props.status] ?? STATUS.note
      return h('select', {
        value: STATUS[props.status] === undefined ? 'note' : props.status,
        disabled: props.disabled === true,
        'aria-label': '状态',
        title: '选择状态',
        style: { ...CSS.chip, color: meta.fg, background: meta.bg, appearance: 'none', paddingRight: 4 },
        onClick: (event) => event.stopPropagation(),
        onChange: (event) => {
          event.stopPropagation()
          props.onChange(event.target.value)
        },
      }, STATUS_ORDER.map((status) => h('option', { key: status, value: status }, STATUS[status].label)))
    }

    /** `YYYYMMDDHHmmss` → `MM-DD HH:mm`. */
    function fmtStamp(stamp) {
      const value = String(stamp ?? '')
      if (value.length < 14) return value
      return value.slice(4, 6) + '-' + value.slice(6, 8) + ' ' + value.slice(8, 10) + ':' + value.slice(10, 12)
    }

    function fmtTime(ms) {
      if (!ms) return ''
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      const today = new Date()
      const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
      return sameDay ? pad(d.getHours()) + ':' + pad(d.getMinutes())
        : (d.getMonth() + 1) + '/' + d.getDate()
    }

    /** Modal with Esc, an initial focus, a focus trap and single-fire confirm. */
    function ConfirmModal(props) {
      const boxRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const firedRef = React.useRef(false)
      const onCancelRef = React.useRef(props.onCancel)
      onCancelRef.current = props.onCancel
      const fireConfirm = () => {
        if (firedRef.current) return
        firedRef.current = true
        props.onConfirm()
      }
      React.useEffect(() => {
        const previous = document.activeElement
        if (cancelRef.current !== null) cancelRef.current.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancelRef.current()
            return
          }
          if (event.key !== 'Tab' || boxRef.current === null) return
          const nodes = Array.from(boxRef.current.querySelectorAll(FOCUSABLE))
          if (nodes.length === 0) return
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          if (previous instanceof HTMLElement) previous.focus()
        }
      }, [])
      return h('div', { style: CSS.modalWrap, onClick: props.onCancel },
        h('div', {
          ref: boxRef,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title,
          style: CSS.modal,
          onClick: (e) => e.stopPropagation(),
        },
        h('div', { style: { fontWeight: 700, marginBottom: 8 } }, props.title),
        h('div', { style: CSS.modalBody }, props.body),
        h('div', { style: CSS.modalActions },
          h('button', { ref: cancelRef, type: 'button', style: CSS.btn, onClick: props.onCancel }, '取消'),
          h('button', { type: 'button', style: props.danger === true ? CSS.btnDanger : CSS.btnPrimary, onClick: fireConfirm }, props.confirmLabel ?? '确认'))))
    }

    /** The memo preferences page, mounted as its own DSH Settings tab. */
    function MemoSettingsPage(props) {
      const [state, setState] = React.useState({ autoSave: true, autoSaveIntervalMs: 1000, historyLimit: 0 })
      const [error, setError] = React.useState('')
      const busy = React.useRef(false)

      React.useEffect(() => {
        let live = true
        void (async () => {
          try {
            // Settings are host-wide, so no sessionId is required.
            const data = await post({ op: 'getSettings', sessionId: '' })
            if (live && data.ok === true && data.settings !== undefined) setState(data.settings)
          } catch (err) {
            if (live) setError(messageOf(err))
          }
        })()
        return () => { live = false }
      }, [])

      const apply = async (patch) => {
        if (busy.current) return
        busy.current = true
        try {
          const data = await post({ op: 'saveSettings', sessionId: '', settings: patch })
          if (data.ok !== true) throw new Error(data.error ?? '保存失败')
          setError('')
          if (data.settings !== undefined) setState(data.settings)
        } catch (err) {
          setError(messageOf(err))
        } finally {
          busy.current = false
        }
      }

      const field = (label, control) => h('div', { style: CSS.field },
        h('span', { style: CSS.fieldLabel }, label),
        control)

      return h('div', { style: { padding: '4px 2px', display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: { fontSize: 13, fontWeight: 700, marginBottom: 4 } }, '备忘'),
        h('div', { style: { fontSize: 11.5, opacity: 0.65, marginBottom: 8 } },
          '这些设置对本机所有会话、所有工作目录的备忘生效。'),
        field('自动保存', h('input', {
          type: 'checkbox',
          checked: state.autoSave === true,
          onChange: (event) => { void apply({ autoSave: event.target.checked }) },
        })),
        field('自动保存间隔（毫秒）', h('input', {
          type: 'number', min: 200, max: 60000, step: 100,
          value: state.autoSaveIntervalMs,
          disabled: state.autoSave !== true,
          style: CSS.fieldInput,
          onChange: (event) => {
            const value = Number(event.target.value)
            if (Number.isFinite(value)) void apply({ autoSaveIntervalMs: value })
          },
        })),
        field('历史备份条数（0 = 不备份）', h('input', {
          type: 'number', min: 0, max: 50, step: 1,
          value: state.historyLimit,
          style: CSS.fieldInput,
          onChange: (event) => {
            const value = Number(event.target.value)
            if (Number.isFinite(value)) void apply({ historyLimit: value })
          },
        })),
        h('div', { style: CSS.hint },
          '备份在「离开编辑且内容有变化」时生成，只存 index.md，命名 序号-日期-时间.md。'),
        error !== ''
          ? h('div', { role: 'alert', style: CSS.error }, h('span', { style: { flex: 1 } }, error))
          : null)
    }

    /** Line-level diff, enough to read a memo's two versions side by side. */
    function diffLines(before, after) {
      const a = String(before ?? '').split('\n')
      const b = String(after ?? '').split('\n')
      const rows = []
      // LCS table: memo bodies are small enough that the simple table is fine.
      const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
          table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
        }
      }
      let i = 0
      let j = 0
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
          rows.push({ kind: 'same', text: a[i] })
          i++
          j++
        } else if (table[i + 1][j] >= table[i][j + 1]) {
          rows.push({ kind: 'del', text: a[i] })
          i++
        } else {
          rows.push({ kind: 'add', text: b[j] })
          j++
        }
      }
      while (i < a.length) { rows.push({ kind: 'del', text: a[i] }); i++ }
      while (j < b.length) { rows.push({ kind: 'add', text: b[j] }); j++ }
      return rows
    }

    function DiffView(props) {
      const rows = React.useMemo(() => diffLines(props.before, props.after), [props.before, props.after])
      const changed = rows.filter((row) => row.kind !== 'same').length
      if (changed === 0) {
        return h('div', { style: { ...CSS.empty, padding: '16px 12px' } }, '这一版与当前内容相同。')
      }
      return h('div', { style: { flex: 1, overflowY: 'auto', minHeight: 0, padding: '8px 0' } },
        rows.map((row, index) => h('div', {
          key: index,
          style: {
            font: '12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            padding: '0 10px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
            background: row.kind === 'add'
              ? 'var(--dsw-alias-code-diff-added)'
              : row.kind === 'del' ? 'var(--dsw-alias-code-diff-deleted)' : 'transparent',
            color: row.kind === 'same' ? 'inherit' : undefined,
            opacity: row.kind === 'same' ? 0.72 : 1,
          },
        }, (row.kind === 'add' ? '+ ' : row.kind === 'del' ? '− ' : '  ') + row.text)))
    }

    /** A small press-menu: the trigger owns the open state, items call back. */
    function ActionMenu(props) {
      const [open, setOpen] = React.useState(false)
      const boxRef = React.useRef(null)
      React.useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          if (boxRef.current !== null && !boxRef.current.contains(event.target)) setOpen(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [open])
      return h('div', { ref: boxRef, style: { position: 'relative', flex: '0 0 auto' } },
        h('button', {
          type: 'button',
          style: props.triggerStyle ?? CSS.btnIcon,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          title: props.title ?? '操作',
          onClick: (event) => {
            event.stopPropagation()
            setOpen(!open)
          },
        }, props.label ?? '⋯'),
        open
          ? h('div', {
            role: 'menu',
            style: {
              position: 'absolute', right: 0, top: '100%', marginTop: 4, zIndex: 20, minWidth: 120,
              background: 'var(--dsw-alias-bg-layer-1)', borderRadius: 8, padding: 4,
              boxShadow: 'var(--dsw-elevation-panel, 0 8px 24px rgba(0,0,0,.24))',
              border: '0.5px solid var(--dsw-alias-border-l2)',
            },
          }, props.items.map((item) => h('button', {
            key: item.key,
            role: 'menuitem',
            type: 'button',
            disabled: item.disabled === true,
            style: {
              display: 'block', width: '100%', textAlign: 'left', font: 'inherit', fontSize: 12,
              padding: '5px 8px', borderRadius: 5, border: 'none', background: 'transparent',
              color: item.danger === true ? 'var(--dsw-alias-state-error-primary)' : 'inherit',
              cursor: 'pointer', whiteSpace: 'nowrap',
            },
            onClick: (event) => {
              event.stopPropagation()
              setOpen(false)
              item.onSelect()
            },
          }, item.label)))
          : null)
    }

    function MemoBody(props) {
      const sessionId = props.sessionId ?? (props.session && props.session.id) ?? ''
      const [memos, setMemos] = React.useState([])
      const [settings, setSettings] = React.useState({ autoSave: true, autoSaveIntervalMs: 1000, historyLimit: 0 })
      const [openKey, setOpenKey] = React.useState('')
      const [view, setView] = React.useState('edit')
      const [draft, setDraft] = React.useState('')
      const [titleDraft, setTitleDraft] = React.useState('')
      const [dirty, setDirty] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const [statusFilter, setStatusFilter] = React.useState('all')
      const [sortKey, setSortKey] = React.useState('updated')
      const [loading, setLoading] = React.useState(true)
      const [fatal, setFatal] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [confirm, setConfirm] = React.useState(null)
      /** Selected backup (null = current version) and its fetched text. */
      const [diffName, setDiffName] = React.useState('')
      const [diff, setDiff] = React.useState(null)
      const [diffLoading, setDiffLoading] = React.useState(false)
      const saveTimer = React.useRef(null)
      const pendingRef = React.useRef(null)
      const current = memos.find((memo) => memo.key === openKey)

      const fail = React.useCallback((err) => setError(messageOf(err)), [])

      const refresh = React.useCallback(async () => {
        if (sessionId === '') { setLoading(false); return }
        try {
          const data = await get({ sessionId, op: 'list' })
          if (data.ok !== true) {
            setFatal(data.error ?? '读取失败')
            setError('')
            return
          }
          setFatal('')
          setError('')
          setMemos(data.memos ?? [])
        } catch (err) {
          setFatal(messageOf(err))
        } finally {
          setLoading(false)
        }
      }, [sessionId])

      const loadSettings = React.useCallback(async () => {
        if (sessionId === '') return
        try {
          const data = await post({ sessionId, op: 'getSettings' })
          if (data.ok === true && data.settings !== undefined) setSettings(data.settings)
        } catch (err) {
          fail(err)
        }
      }, [fail, sessionId])

      React.useEffect(() => { void refresh() }, [refresh])
      React.useEffect(() => { void loadSettings() }, [loadSettings])

      // A different Session means a different memo tree: never carry the old
      // draft across, or it would be saved into the new session's directory.
      React.useEffect(() => {
        pendingRef.current = null
        setOpenKey('')
        setDraft('')
        setTitleDraft('')
        setDirty(false)
        setView('edit')
        setConfirm(null)
        setError('')
        setFatal('')
        setLoading(true)
      }, [sessionId])

      const open = React.useCallback((memo) => {
        setOpenKey(memo.key)
        setDraft(memo.text ?? '')
        // The title field starts EMPTY when the title is still derived: the
        // placeholder shows the derived text, and leaving it empty keeps it.
        setTitleDraft(memo.titleEdited === true ? memo.title : '')
        setDirty(false)
        setView(memo.text && memo.text.trim() !== '' ? 'preview' : 'edit')
      }, [])

      /** Persist the draft; resolves to the saved memo, or null when refused. */
      const flushSave = React.useCallback(async (key, text, options) => {
        if (key === '') return null
        if (saveTimer.current !== null) {
          clearTimeout(saveTimer.current)
          saveTimer.current = null
        }
        pendingRef.current = null
        const backup = options !== null && typeof options === 'object' && options.backup === true
        try {
          const data = await post({ sessionId, op: 'save', key, text, backup })
          if (data.ok !== true) {
            setError(data.error ?? '保存失败')
            return null
          }
          setError('')
          setDirty(false)
          setMemos((list) => list.map((memo) => (memo.key === key ? { ...memo, ...data.memo } : memo)))
          return data.memo
        } catch (err) {
          fail(err)
          return null
        }
      }, [fail, sessionId])

      const scheduleSave = React.useCallback((key, text) => {
        setDirty(true)
        if (settings.autoSave !== true) return
        pendingRef.current = { key, text }
        if (saveTimer.current !== null) clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(() => {
          saveTimer.current = null
          void flushSave(key, text)
        }, settings.autoSaveIntervalMs)
      }, [flushSave, settings.autoSave, settings.autoSaveIntervalMs])

      // Best-effort flush when the body unmounts (tab closed, session switched).
      React.useEffect(() => () => {
        if (saveTimer.current !== null) clearTimeout(saveTimer.current)
        const pending = pendingRef.current
        pendingRef.current = null
        if (pending !== null && pending.key !== '') {
          void post({ sessionId, op: 'save', key: pending.key, text: pending.text }).catch(() => {})
        }
      }, [sessionId])

      // Leaving the detail view is the moment a version is worth keeping. With no
      // edits there is nothing to save at all: writing would be a no-op the host
      // has to reject, and would touch nothing but latency.
      const backToList = React.useCallback(async (key) => {
        if (dirty) {
          const saved = await flushSave(key, draft, { backup: true })
          if (saved === null) return
        }
        setOpenKey('')
        setDraft('')
        setTitleDraft('')
        setDirty(false)
      }, [dirty, draft, flushSave])

      /** Commit the title field: empty means "go back to the derived title". */
      const commitTitle = React.useCallback(async (memo) => {
        const typed = titleDraft.trim()
        // Empty field = keep following the derived title; write the derivation
        // itself only when it differs from what is stored.
        const next = typed === '' ? (memo.derivedTitle ?? '') : typed
        const stored = memo.titleEdited === true ? memo.title : ''
        if (next === stored) return
        try {
          const data = await post({ sessionId, op: 'setTitle', key: memo.key, title: next })
          if (data.ok !== true) throw new Error(data.error ?? '标题保存失败')
          setError('')
          const reread = await get({ sessionId, op: 'get', key: memo.key })
          if (reread.ok === true) {
            setMemos((list) => list.map((item) => (item.key === memo.key ? reread.memo : item)))
            setTitleDraft(reread.memo.titleEdited === true ? reread.memo.title : '')
          }
        } catch (err) {
          fail(err)
        }
      }, [fail, sessionId, titleDraft])

      /** Restore a backup: the replaced body is snapshotted first. */
      const restoreVersion = React.useCallback(async (memo, name) => {
        setBusy(true)
        try {
          const data = await post({ sessionId, op: 'restore', key: memo.key, name })
          if (data.ok !== true) throw new Error(data.error ?? '恢复失败')
          setError('')
          if (saveTimer.current !== null) {
            clearTimeout(saveTimer.current)
            saveTimer.current = null
          }
          pendingRef.current = null
          const memoNext = data.memo
          setMemos((list) => list.map((item) => (item.key === memo.key ? memoNext : item)))
          setDraft(memoNext.text ?? '')
          setTitleDraft(memoNext.titleEdited === true ? memoNext.title : '')
          setDirty(false)
          setDiffName('')
          setDiff(null)
          setView('preview')
        } catch (err) {
          fail(err)
        } finally {
          setBusy(false)
        }
      }, [fail, sessionId])

      const changeStatus = React.useCallback(async (key, status) => {
        const previous = memos.find((memo) => memo.key === key)
        setMemos((list) => list.map((memo) => (memo.key === key ? { ...memo, status } : memo)))
        try {
          const data = await post({ sessionId, op: 'status', key, status })
          if (data.ok !== true) throw new Error(data.error ?? '状态更新失败')
          setError('')
        } catch (err) {
          if (previous !== undefined) {
            setMemos((list) => list.map((memo) => (memo.key === key ? { ...memo, status: previous.status } : memo)))
          }
          fail(err)
        }
      }, [fail, memos, sessionId])

      const createMemo = React.useCallback(async () => {
        setBusy(true)
        try {
          const data = await post({ sessionId, op: 'create' })
          if (data.ok !== true) throw new Error(data.error ?? '创建失败')
          setError('')
          setMemos((list) => [data.memo, ...list.filter((memo) => memo.key !== data.memo.key)])
          open(data.memo)
        } catch (err) {
          fail(err)
        } finally {
          setBusy(false)
        }
      }, [fail, open, sessionId])

      const deleteMemo = React.useCallback((memo) => {
        setConfirm({
          title: '删除这条备忘？',
          body: memo.title + '\n\n整个目录 .dsh/memo/' + memo.key + ' 与其中的附件都会被删除，不可恢复。',
          confirmLabel: '删除',
          danger: true,
          onConfirm: async () => {
            setConfirm(null)
            try {
              const data = await post({ sessionId, op: 'delete', key: memo.key })
              if (data.ok !== true) throw new Error(data.error ?? '删除失败')
              setError('')
              if (saveTimer.current !== null) {
                clearTimeout(saveTimer.current)
                saveTimer.current = null
              }
              pendingRef.current = null
              if (openKey === memo.key) {
                setOpenKey('')
                setDraft('')
                setTitleDraft('')
              }
              setMemos((list) => list.filter((item) => item.key !== memo.key))
            } catch (err) {
              fail(err)
            }
          },
        })
      }, [fail, openKey, sessionId])

      /** Flush first, so the dialog and the agent see exactly the text on screen. */
      const sendMemo = React.useCallback(async (memo) => {
        setBusy(true)
        try {
          // Only flush when the open memo actually has unsaved edits; a row
          // action from the list sends the version that is already on disk.
          const editing = memo.key === openKey && dirty
          const saved = editing ? await flushSave(memo.key, draft) : memo
          if (saved === null) return
          const text = saved.text ?? (editing ? draft : (memo.text ?? ''))
          const assets = saved.assets ?? memo.assets
          const trimmed = text.trim()
          setConfirm({
            title: '把这条备忘发给当前会话？',
            body: '将以用户消息发送：'
              + '\n\n标题：' + saved.title
              + '\n正文：' + (trimmed === '' ? '（空）' : trimmed.slice(0, 200) + (trimmed.length > 200 ? '…' : ''))
              + (assets.length > 0 ? '\n附件：' + assets.length + ' 个（以相对路径列出）' : '')
              + (trimmed.length > LONG_BODY_CHARS
                ? '\n\n注意：正文 ' + trimmed.length + ' 字，会整段进入上下文。'
                : '')
              + '\n\n发送后状态变为「执行中」，完成与否由你手动标记。',
            confirmLabel: '执行',
            onConfirm: async () => {
              setConfirm(null)
              try {
                const data = await post({ sessionId, op: 'send', key: memo.key })
                if (data.ok !== true) throw new Error(data.error ?? '发送失败')
                setError('')
                setMemos((list) => list.map((item) => (item.key === memo.key
                  ? { ...item, status: 'doing', sentAt: Date.now() }
                  : item)))
              } catch (err) {
                fail(err)
              }
            },
          })
        } catch (err) {
          fail(err)
        } finally {
          setBusy(false)
        }
      }, [dirty, draft, fail, flushSave, sessionId])

      const uploadImage = React.useCallback(async (key, file) => {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        const chunk = 0x8000
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
        }
        const data = await post({
          sessionId,
          op: 'upload',
          key,
          name: file.name || ('pasted-' + Date.now() + '.png'),
          data: btoa(binary),
        })
        if (data.ok !== true) throw new Error(data.error ?? '图片上传失败')
        setError('')
        return data.asset
      }, [sessionId])

      /** Whether a dropped/pasted file should be embedded as an image. */
      function isImageFile(file) {
        if (String(file.type || '').startsWith('image/')) return true
        return /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(file.name || ''))
      }

      /** Upload files and turn each into one Markdown snippet. */
      const attachFiles = React.useCallback(async (files) => {
        const snippets = []
        for (const file of files) {
          try {
            const asset = await uploadImage(openKey, file)
            const label = String(file.name || (isImageFile(file) ? 'image' : '附件'))
            snippets.push((isImageFile(file) ? '![' : '[') + label + '](' + asset.name + ')')
          } catch (err) {
            fail(err)
          }
        }
        return snippets
      }, [fail, openKey, uploadImage])

      const refreshCurrent = React.useCallback(async (key) => {
        try {
          const data = await get({ sessionId, op: 'get', key })
          if (data.ok === true) {
            setMemos((list) => list.map((memo) => (memo.key === key ? data.memo : memo)))
          }
        } catch (err) {
          fail(err)
        }
      }, [fail, sessionId])

      const onPaste = React.useCallback(async (event) => {
        if (openKey === '') return
        const items = event.clipboardData && event.clipboardData.items
          ? Array.from(event.clipboardData.items)
          : []
        const files = []
        for (const item of items) {
          if (item.kind !== 'file' || !String(item.type).startsWith('image/')) continue
          const file = item.getAsFile()
          if (file !== null) files.push(file)
        }
        if (files.length === 0) return
        event.preventDefault()
        const target = event.target
        const start = typeof target.selectionStart === 'number' ? target.selectionStart : draft.length
        const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : draft.length
        const snippets = await attachFiles(files)
        if (snippets.length === 0) return
        const next = draft.slice(0, start)
          + (draft.slice(0, start) === '' || draft.slice(0, start).endsWith('\n') ? '' : '\n')
          + '\n' + snippets.join('\n\n') + '\n\n'
          + draft.slice(end)
        setDraft(next)
        scheduleSave(openKey, next)
        await refreshCurrent(openKey)
      }, [attachFiles, draft, openKey, refreshCurrent, scheduleSave])

      const onDragOver = React.useCallback((event) => {
        if (event.dataTransfer !== null && event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
        }
      }, [])

      const onDrop = React.useCallback(async (event) => {
        if (openKey === '') return
        const transfer = event.dataTransfer
        if (transfer === null || transfer === undefined) return
        const files = Array.from(transfer.files ?? [])
        if (files.length === 0) return
        event.preventDefault()
        const snippets = await attachFiles(files)
        if (snippets.length === 0) return
        const head = draft.replace(/\s*$/, '')
        const next = (head === '' ? '' : head + '\n\n') + snippets.join('\n\n') + '\n'
        setDraft(next)
        scheduleSave(openKey, next)
        await refreshCurrent(openKey)
      }, [attachFiles, draft, openKey, refreshCurrent, scheduleSave])

      // ------------------------------------------------------ derived views

      const visible = React.useMemo(() => {
        let rows = memos
        if (statusFilter !== 'all') rows = rows.filter((memo) => memo.status === statusFilter)
        // Archived memos stay out of the way unless asked for: the filter
        // above is the only way to see them.
        else rows = rows.filter((memo) => memo.status !== 'archived')
        const needle = query.trim().toLowerCase()
        if (needle !== '') {
          rows = rows.filter((memo) => (String(memo.title) + '\n' + String(memo.text ?? ''))
            .toLowerCase()
            .includes(needle))
        }
        const sorted = [...rows]
        if (sortKey === 'created') sorted.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        else if (sortKey === 'title') sorted.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh'))
        else sorted.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        return sorted
      }, [memos, query, sortKey, statusFilter])

      const errorBar = error === ''
        ? null
        : h('div', { role: 'alert', style: CSS.error },
          h('span', { style: { flex: 1, overflowWrap: 'anywhere' } }, error),
          h('button', { type: 'button', style: CSS.errorClose, 'aria-label': '关闭提示', onClick: () => setError('') }, '✕'))

      const modal = confirm === null ? null : h(ConfirmModal, {
        title: confirm.title,
        body: confirm.body,
        confirmLabel: confirm.confirmLabel,
        danger: confirm.danger === true,
        onCancel: () => setConfirm(null),
        onConfirm: confirm.onConfirm,
      })

      if (sessionId === '') {
        return h('div', { style: CSS.empty }, '这个面板没有绑定会话。请从会话右侧栏打开它。')
      }
      if (fatal !== '') {
        return h('div', { style: CSS.root },
          h('div', { style: CSS.empty }, fatal),
          h('div', { style: { padding: '0 10px 10px' } },
            h('button', {
              type: 'button', style: CSS.btn,
              onClick: () => { setLoading(true); void refresh() },
            }, '重试')))
      }

      // ------------------------------------------------------------- detail

      if (current !== undefined) {
        return h('div', { style: { ...CSS.root, ...CSS.detail } },
          h('div', { style: CSS.detailBar },
            h('button', {
              type: 'button', style: CSS.back,
              onClick: () => { void backToList(current.key) },
            }, '← 列表'),
            h(StatusSelect, {
              status: current.status,
              onChange: (status) => { void changeStatus(current.key, status) },
            }),
            // Version picker: choosing a backup swaps the body for a diff.
            current.history.length > 0
              ? h('select', {
                style: { ...CSS.select, maxWidth: '34%' },
                value: diffName,
                'aria-label': '查看备份版本',
                title: '查看某个备份与当前版本的差异',
                onChange: (event) => {
                  const name = event.target.value
                  setDiffName(name)
                  setDiff(null)
                  if (name === '') { setDiffLoading(false); return }
                  setDiffLoading(true)
                  void (async () => {
                    try {
                      const data = await post({ sessionId, op: 'history', key: current.key, name })
                      if (data.ok !== true) throw new Error(data.error ?? '备份读取失败')
                      setDiff({ name, text: data.version.text })
                    } catch (err) {
                      fail(err)
                      setDiffName('')
                    } finally {
                      setDiffLoading(false)
                    }
                  })()
                },
              },
              h('option', { value: '' }, '当前版本'),
              current.history.map((entry) => h('option', { key: entry.name, value: entry.name },
                '备份 ' + entry.seq + ' · ' + fmtStamp(entry.stamp))))
              : null,
            h('div', { style: { flex: 1, minWidth: 0 } }),
            settings.autoSave !== true && dirty
              ? h('button', {
                type: 'button', style: CSS.btn,
                onClick: () => { void flushSave(current.key, draft) },
              }, '保存')
              : null,
            // In diff mode the edit toggle becomes 恢复.
            diff !== null
              ? h('button', {
                type: 'button', style: CSS.btnPrimary, disabled: busy || diffLoading,
                onClick: () => restoreVersion(current, diff.name),
              }, '恢复')
              : h('button', {
                type: 'button', style: CSS.btn,
                onClick: () => {
                  // Leaving the editor is a version boundary, same as 返回列表.
                  if (view === 'edit') {
                    if (!dirty) { setView('preview'); return }
                    void (async () => {
                      const saved = await flushSave(current.key, draft, { backup: true })
                      if (saved === null) return
                      setView('preview')
                    })()
                    return
                  }
                  setView('edit')
                },
              }, view === 'edit' ? '预览' : '编辑'),
            h(ActionMenu, {
              title: '操作',
              label: '⋯',
              triggerStyle: CSS.btn,
              items: [
                { key: 'send', label: busy ? '发送中…' : '执行', onSelect: () => { void sendMemo(current) } },
                { key: 'delete', label: '删除', danger: true, onSelect: () => deleteMemo(current) },
              ],
            })),
          h('input', {
            style: CSS.titleInput,
            value: titleDraft,
            'aria-label': '标题',
            placeholder: current.derivedTitle || '未命名',
            onChange: (event) => setTitleDraft(event.target.value),
            onBlur: () => { void commitTitle(current) },
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void commitTitle(current)
              }
            },
          }),
          diff !== null
            ? h(DiffView, { before: diff.text, after: draft })
            : view === 'edit'
            ? h('textarea', {
              style: CSS.editor,
              value: draft,
              maxLength: MAX_TEXT,
              spellCheck: false,
              'aria-label': '备忘正文（Markdown）',
              placeholder: '# 标题\n\n正文支持 Markdown；Ctrl+V 粘贴截图，或把文件拖进来。',
              onChange: (event) => {
                setDraft(event.target.value)
                scheduleSave(current.key, event.target.value)
              },
              onPaste,
              onDragOver,
              onDrop,
            })
            : h('div', { style: CSS.preview },
              draft.trim() === ''
                ? h('div', { style: { opacity: 0.55 } }, '（还没有内容）')
                : renderMarkdown(
                  draft,
                  (src) => {
                    if (/^assets\//.test(src)) return assetUrl(sessionId, current.key, src)
                    if (/^https?:\/\//i.test(src)) return src
                    return ''
                  },
                  (href) => (/^https?:\/\//i.test(href) ? href : ''),
                )),
          current.assets.length > 0
            ? h('div', { style: CSS.assets },
              h('span', { style: { fontSize: 10.5, opacity: 0.6 } }, '附件'),
              current.assets.map((asset) => h('a', {
                key: asset.name,
                style: CSS.asset,
                href: assetUrl(sessionId, current.key, asset.name),
                target: '_blank',
                rel: 'noreferrer',
                title: asset.name + '（' + asset.sizeLabel + '）',
              }, asset.name.replace(/^assets\//, '') + ' · ' + asset.sizeLabel)))
            : null,
          h('div', { style: CSS.hint },
            (settings.autoSave === true
              ? '自动保存 · ' + settings.autoSaveIntervalMs + 'ms'
              : (dirty ? '未保存（自动保存已关闭）' : '自动保存已关闭'))
            + '　·　Ctrl+V 粘贴 / 拖入文件'
            + (current.historyCount > 0 ? '　·　历史 ' + current.historyCount + ' 版' : '')
            + (current.sentAt > 0 ? '　·　上次发送 ' + fmtTime(current.sentAt) : '')),
          errorBar,
          modal)
      }

      // --------------------------------------------------------------- list

      return h('div', { style: CSS.root },
        h('div', { style: CSS.bar },
          h('span', { style: CSS.barTitle }, '备忘' + (loading ? '' : ' · ' + visible.length + (visible.length === memos.length ? '' : '/' + memos.length))),
          h('button', {
            type: 'button', style: CSS.btn, disabled: loading,
            onClick: () => { void refresh() },
          }, '刷新'),
          h('button', {
            type: 'button', style: CSS.btnPrimary, disabled: busy || loading,
            onClick: () => { void createMemo() },
          }, '新建')),
        h('div', { style: CSS.filters },
          h('input', {
            style: CSS.input,
            value: query,
            placeholder: '搜索标题和正文',
            'aria-label': '搜索备忘',
            onChange: (event) => setQuery(event.target.value),
          }),
          h('select', {
            style: CSS.select,
            value: statusFilter,
            'aria-label': '按状态筛选',
            onChange: (event) => setStatusFilter(event.target.value),
          }, [h('option', { key: 'all', value: 'all' }, '全部状态')].concat(
            STATUS_ORDER.map((status) => h('option', { key: status, value: status }, STATUS[status].label)),
          )),
          h('select', {
            style: CSS.select,
            value: sortKey,
            'aria-label': '排序',
            onChange: (event) => setSortKey(event.target.value),
          }, SORTS.map((sort) => h('option', { key: sort.key, value: sort.key }, sort.label)))),
        loading
          ? h('div', { style: { ...CSS.empty, opacity: 0.5 } }, '读取中…')
          : (memos.length === 0
            ? h('div', { style: CSS.empty },
              '还没有备忘。',
              h('br'),
              '新建后正文存在工作目录的 .dsh/memo/ 下，可以直接用编辑器或 git 查看。')
            : (visible.length === 0
              ? h('div', { style: CSS.empty }, '没有符合条件的备忘。')
              : h('div', { style: CSS.list }, visible.map((memo) => h('div', {
                key: memo.key,
                role: 'button',
                tabIndex: 0,
                'aria-label': memo.title + '（' + (STATUS[memo.status] ?? STATUS.note).label + '）',
                style: { ...CSS.row, background: memo.key === openKey ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent' },
                onClick: () => open(memo),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    open(memo)
                  }
                },
              },
              h('div', { style: CSS.rowInner },
                h('div', { style: CSS.titleLine },
                  h('div', { style: CSS.rowTitle, title: memo.title }, memo.title),
                  // Its own non-shrinking cell: the old layout truncated it.
                  h('span', { style: CSS.time }, fmtTime(memo.updatedAt || memo.createdAt))),
                memo.excerpt !== '' ? h('div', { style: CSS.rowExcerpt }, memo.excerpt) : null,
                h('div', { style: CSS.rowMeta },
                  h(StatusSelect, {
                    status: memo.status,
                    onChange: (status) => { void changeStatus(memo.key, status) },
                  }),
                  memo.assets.length > 0
                    ? h('span', { style: CSS.badge }, memo.assets.length + ' 附件')
                    : null,
                  memo.historyCount > 0
                    ? h('span', { style: CSS.badge }, memo.historyCount + ' 历史')
                    : null,
                  // Row-level actions, tucked under the timestamp.
                  h(ActionMenu, {
                    title: '操作',
                    label: '⋯',
                    triggerStyle: CSS.btnIcon,
                    items: [
                      {
                        key: 'send',
                        label: '执行',
                        onSelect: () => { void sendMemo(memo) },
                      },
                      {
                        key: 'delete',
                        label: '删除',
                        danger: true,
                        onSelect: () => deleteMemo(memo),
                      },
                    ],
                  })))))))),
        h('div', { style: CSS.hint },
          settings.autoSave === true
            ? '自动保存已开启（' + settings.autoSaveIntervalMs + 'ms）'
            : '自动保存已关闭'),
        errorBar,
        modal)
    }

    function MemoTitle() {
      return '备忘'
    }

    function MemoIcon(props) {
      const size = props && props.size ? props.size : 36
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', role: 'img', 'aria-label': '备忘',
      },
      h('rect', { x: 2, y: 2, width: 32, height: 32, rx: 8, fill: 'var(--dsw-alias-state-business-primary)' }),
      h('path', { d: 'M11 10h10l4 4v12H11z', fill: 'var(--dsw-alias-label-on-color)' }),
      h('path', { d: 'M21 10l4 4h-4z', fill: 'var(--dsw-alias-state-business-tertiary)' }),
      h('rect', { x: 14, y: 18, width: 8, height: 1.8, rx: 0.9, fill: 'var(--dsw-alias-state-business-primary)' }),
      h('rect', { x: 14, y: 22, width: 6, height: 1.8, rx: 0.9, fill: 'var(--dsw-alias-label-tertiary)' }))
    }

    // ---------------------------------------------------------- registration

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        // Panel-local styles, tagged so the module loader attributes them here
        // instead of handing them to whichever plugin materializes next.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', 'dsh-memo')
          style.textContent = [
            '[data-dsh-memo] textarea::placeholder{opacity:.45}',
            '[data-dsh-memo] button:disabled{opacity:.5;cursor:default}',
            '[data-dsh-memo] ::-webkit-scrollbar{width:8px;height:8px}',
            '[data-dsh-memo] ::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2);border-radius:4px}',
            '[data-dsh-memo] button:hover:not(:disabled){filter:brightness(.96)}',
            '[data-dsh-memo] [role="button"]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}',
            '[data-dsh-memo] a:hover{opacity:.8}',
          ].join('\n')
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-memo: styles')

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          // Keep the body mounted while the tab is hidden: switching to 文件 and
          // back must not drop an unsaved draft or the selected memo.
          keepMounted: true,
          title: () => '备忘',
          guide: [{
            id: 'dsh-memo',
            order: 40,
            title: () => '备忘',
            description: () => '会话内的 Markdown 备忘，存在工作目录 .dsh/memo/ 下',
            icon: MemoIcon,
          }],
        }), 'dsh-memo: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: TAB_ID },
          (props) => h('div', { 'data-dsh-memo': 'panel', style: { height: '100%' } }, h(MemoBody, props)),
        )), 'dsh-memo: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: TAB_ID },
          MemoTitle,
        )), 'dsh-memo: tab title')

        // The panel's preferences get their own Settings tab.
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'dsh-memo', order: 60, label: () => '备忘' },
          MemoSettingsPage,
        )), 'dsh-memo: settings section')
      },
    }
  },
})