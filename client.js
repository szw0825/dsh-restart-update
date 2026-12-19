/**
 * Browser half of the dsh-restart-update bundle.
 *
 * Two rows in the sidebar foot: "check for updates" and "restart". Both are
 * plain buttons over one authenticated Host route; the Host does the hourly npm
 * and GitHub work, so nothing here costs a model token.
 *
 * Dialogs are centered over the window, render the release notes through a tiny
 * local markdown reader (createElement only, never innerHTML), and stay open
 * across status refreshes so prefetched notes can appear while they are open.
 */
window.__ModuleLoader__.load({
  id: 'dsh-restart-update',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

    const NS = 'dsh-restart-update'
    const ROUTE = '/api/dsh-restart-update'
    /** Poll cadence while a restart or update is in flight. */
    const POLL_MS = 500
    /** Give a restart or an npm install five minutes before calling it failed. */
    const WAIT_MS = 300000
    /** Background status refresh. */
    const STATUS_MS = 60000
    /** A status read that hangs must not wedge the row. */
    const STATUS_TIMEOUT_MS = 15000
    /** Checking hits the registry plus GitHub, so allow more than a status read. */
    const ACTION_TIMEOUT_MS = 90000

    const zh = {
      'action.update': '检查更新',
      'action.updateReady': '立即更新',
      'action.checking': '检查中…',
      'action.updating': '更新中…',
      'action.restart': '重启',
      'action.updateAria': '检查并更新 dsh web',
      'action.restartAria': '重启 dsh web',
      'dialog.updateTitle': '更新 dsh web 到',
      'dialog.published': '发布于',
      'dialog.crossMinor': '跨次版本升级，已装插件可能需要适配',
      'dialog.engine': '该版本要求的 Node 版本为',
      'dialog.engineTail': '，当前运行的是',
      'dialog.link': '在 GitHub 查看完整说明',
      'dialog.cancel': '取消',
      'dialog.confirm': '确认更新',
      'dialog.busyTitle': '有任务正在运行',
      'dialog.busyBody': '更新会重启 dsh web，并中断正在进行的对话或任务。',
      'dialog.busyOk': '仍要更新',
      'dialog.restartTitle': '有任务正在运行',
      'dialog.restartBody': '重启会中断正在进行的对话或任务，确定继续吗？',
      'dialog.restartConfirm': '仍要重启',
      'notes.missing': '该版本还没有对应的 Release，暂时没有更新说明。',
      'notes.error': '更新说明加载失败，稍后会自动重试。',
      'notes.loading': '更新说明加载中…',
      'notes.none': '暂无更新说明。',
      'state.updating': '更新中…',
      'state.restarting': '重启中…',
      'state.failed': '操作失败',
      'state.timeout': '超时未完成，请手动刷新页面',
      'state.checkFailed': '检查失败',
      'state.not-npm-global': '需手动更新',
      'state.unknown-install': '找不到安装位置',
      'state.bad-version': '版本号无效',
    }

    const en = {
      'action.update': 'Check for updates',
      'action.updateReady': 'Update now',
      'action.checking': 'Checking…',
      'action.updating': 'Updating…',
      'action.restart': 'Restart',
      'action.updateAria': 'Check for and install dsh web updates',
      'action.restartAria': 'Restart dsh web',
      'dialog.updateTitle': 'Update dsh web to',
      'dialog.published': 'published',
      'dialog.crossMinor': 'Cross-minor upgrade — installed plugins may need attention',
      'dialog.engine': 'This version requires Node',
      'dialog.engineTail': ', running',
      'dialog.link': 'View full notes on GitHub',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Update now',
      'dialog.busyTitle': 'A task is running',
      'dialog.busyBody': 'Updating restarts dsh web and interrupts the running conversation or task.',
      'dialog.busyOk': 'Update anyway',
      'dialog.restartTitle': 'A task is running',
      'dialog.restartBody': 'Restarting interrupts the running conversation or task. Continue?',
      'dialog.restartConfirm': 'Restart anyway',
      'notes.missing': 'No release page exists for this version yet, so there are no notes.',
      'notes.error': 'Could not load the release notes. Retrying automatically.',
      'notes.loading': 'Loading release notes…',
      'notes.none': 'No release notes available.',
      'state.updating': 'Updating…',
      'state.restarting': 'Restarting…',
      'state.failed': 'Failed',
      'state.timeout': 'Timed out — reload the page manually',
      'state.checkFailed': 'Check failed',
      'state.not-npm-global': 'Update manually',
      'state.unknown-install': 'Install path unknown',
      'state.bad-version': 'Bad version',
    }

    /* ------------------------------------------------------------- styling */

    /** Failure codes with a label of their own; anything else is a plain "failed". */
    const FAILURE_LABELS = new Set(['timeout', 'not-npm-global', 'unknown-install', 'bad-version'])
    const failureLabel = (translate, code) => translate(
      FAILURE_LABELS.has(code) ? `state.${code}` : 'state.failed',
    )

    // Geometry and tokens copied from the shipped sidebar-foot action, the
    // settings trigger and the menu surface: 32px rows, 12px radius, 14/12px
    // type, elevation and backdrop from theme aliases only.
    const css = `
.rb-stack{display:flex;flex-direction:column;align-items:stretch;width:100%;gap:4px}
.rb-layer{position:relative;flex:none;display:flex;align-items:center;width:100%;height:32px;margin:0}
.rb-layer-rail{width:36px;height:36px;margin:0}
.rb-trigger{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;height:32px;padding:6px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:0;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:12px;background-color:transparent;background-clip:padding-box;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:14px;line-height:20px;text-align:left;cursor:pointer;overflow:hidden}
.rb-trigger:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover)}
.rb-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.rb-trigger:disabled{cursor:default}
.rb-trigger:disabled .rb-icon{opacity:.45}
.rb-layer-rail .rb-trigger{justify-content:center;gap:0;width:36px;height:36px;padding:0;border-inline:0;background-clip:border-box;border-radius:12px}
.rb-icon{position:relative;flex:none;display:block}
.rb-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rb-state{margin-left:auto;flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:16px;font-variant-numeric:tabular-nums}
.rb-state-ready{color:var(--dsw-alias-state-error-primary)}
.rb-state-error{color:var(--dsw-alias-state-error-primary)}
.rb-dot{position:absolute;top:-1px;left:-1px;width:6px;height:6px;border-radius:50%}
.rb-dot-ready{background:var(--dsw-alias-state-error-primary)}
.rb-dot-failed{background:var(--dsw-alias-label-tertiary)}
.rb-modal{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);isolation:isolate;z-index:1000;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;max-height:calc(100vh - 40px);padding:16px;border-radius:12px;--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent)}
.rb-modal::before{position:absolute;z-index:-1;inset:0;border-radius:inherit;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);content:'';pointer-events:none}
.rb-modal-notes{width:480px;max-width:calc(100vw - 32px)}
.rb-modal-confirm{width:420px;max-width:calc(100vw - 32px)}
.rb-title{display:flex;align-items:center;gap:6px;margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.rb-tag{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-business-primary);font-size:10px;font-weight:600;letter-spacing:.02em}
.rb-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.rb-sub b{font-weight:600;color:var(--dsw-alias-label-primary)}
.rb-hint{display:flex;align-items:flex-start;gap:6px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:17px}
.rb-hint-warn{color:var(--dsw-alias-state-warn-label)}
.rb-notes{max-height:min(52vh,400px);overflow:auto;padding-right:8px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);scrollbar-width:thin}
.rb-notes::-webkit-scrollbar{width:8px}
.rb-notes::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:8px}
.rb-note-version + .rb-note-version{margin-top:14px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2)}
.rb-note-version-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin:0 0 4px}
.rb-note-version-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.rb-note-version-date{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.rb-md-h{margin:12px 0 3px;font-size:12px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-primary)}
.rb-md-h:first-child{margin-top:0}
.rb-md-p{margin:6px 0}
.rb-md-ul{margin:4px 0 8px;padding-left:16px;list-style:disc}
.rb-md-ul .rb-md-ul{margin:2px 0;padding-left:16px}
.rb-md-li{margin:3px 0}
.rb-md-li::marker{color:var(--dsw-alias-label-tertiary)}
.rb-md-code-inline{padding:1px 4px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);font-family:var(--ds-font-family-code,'SF Mono',Menlo,Consolas,'PingFang SC','Microsoft YaHei');font-size:11px;color:var(--dsw-alias-label-primary);word-break:break-word}
.rb-md-code{margin:8px 0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover);font-family:var(--ds-font-family-code,'SF Mono',Menlo,Consolas,'PingFang SC','Microsoft YaHei');font-size:11px;line-height:1.5;overflow:auto;white-space:pre}
.rb-md-hr{margin:12px 0;border:none;border-top:1px solid var(--dsw-alias-border-l2)}
.rb-md-quote{margin:6px 0;padding:2px 0 2px 10px;border-left:2px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary)}
.rb-md-link{color:var(--dsw-alias-state-business-primary);text-decoration:none}
.rb-md-link:hover{text-decoration:underline}
.rb-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:9px;border-top:1px solid var(--dsw-alias-border-l2)}
.rb-link{display:inline-flex;align-items:center;gap:3px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);text-decoration:none}
.rb-link:hover{color:var(--dsw-alias-state-business-primary)}
.rb-actions{display:flex;justify-content:flex-end;gap:8px}
.rb-action{height:28px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}
.rb-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.rb-action:hover{background-color:var(--dsw-alias-interactive-bg-hover)}
.rb-action-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.rb-action-primary:hover{background-color:var(--dsw-alias-button-primary-hover)}
`

    /* -------------------------------------------------------------- icons */

    function RestartIcon({ size }) {
      return h('svg', {
        className: 'rb-icon', viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M23 4v6h-6' }),
      h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }))
    }

    // Download into a tray: reads as "bring the new build in", nothing like the
    // circular restart arrow beside it.
    function UpdateIcon({ size }) {
      return h('svg', {
        className: 'rb-icon', viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M12 3v12' }),
      h('path', { d: 'M7.5 10.5 12 15l4.5-4.5' }),
      h('path', { d: 'M4 20h16' }))
    }

    /* --------------------------------------------------------------- store */

    const statusStore = {
      current: undefined,
      listeners: new Set(),
      timer: undefined,
      inflight: undefined,
      publish(next) {
        statusStore.current = next
        for (const listener of statusStore.listeners) listener()
      },
      subscribe(listener) {
        statusStore.listeners.add(listener)
        startPolling()
        return () => {
          statusStore.listeners.delete(listener)
          if (statusStore.listeners.size === 0) stopPolling()
        }
      },
      snapshot() {
        return statusStore.current
      },
    }

    function startPolling() {
      if (statusStore.timer !== undefined) return
      void refreshStatus()
      statusStore.timer = setInterval(() => {
        if (document.hidden) return
        void refreshStatus()
      }, STATUS_MS)
    }

    function stopPolling() {
      if (statusStore.timer === undefined) return
      clearInterval(statusStore.timer)
      statusStore.timer = undefined
    }

    function refreshStatus() {
      if (statusStore.inflight !== undefined) return statusStore.inflight
      statusStore.inflight = fetch(ROUTE, { cache: 'no-store', signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) })
        .then(async (response) => {
          if (!response.ok) return undefined
          const data = await response.json()
          statusStore.publish(data)
          return data
        })
        .catch(() => undefined)
        .finally(() => { statusStore.inflight = undefined })
      return statusStore.inflight
    }

    function useStatus() {
      return useSyncExternalStore(statusStore.subscribe, statusStore.snapshot)
    }

    async function postJson(payload) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
      })
      let data = {}
      try { data = await response.json() } catch {}
      return { ok: response.ok, status: response.status, data }
    }

    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

    /** Wait until a different process answers, then reload onto it. */
    async function waitForRestart(previousPid, onFailure) {
      const deadline = Date.now() + WAIT_MS
      while (Date.now() < deadline) {
        await sleep(POLL_MS)
        try {
          const response = await fetch(ROUTE, { cache: 'no-store' })
          if (!response.ok) continue
          const data = await response.json()
          if (previousPid !== undefined && data.pid !== previousPid) {
            window.location.reload()
            return
          }
          if (typeof data.updateError === 'string' && data.updateError !== '') {
            onFailure(data.updateError)
            return
          }
        } catch {}
      }
      onFailure('timeout')
    }

    /* ------------------------------------------------------------ markdown */

    function normalizeNotes(source) {
      return String(source ?? '')
        .split('\n')
        .filter((line) => !(line.includes('](#cn-') && line.includes('](#en-')))
        .join('\n')
        .replace(/\r\n?/g, '\n')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, text) => `#### ${text.trim()}`)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
    }

    const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\((https:\/\/[^)\s]+)\))/g

    function inlineNodes(text) {
      const nodes = []
      let last = 0
      let index = 0
      let match
      INLINE.lastIndex = 0
      while ((match = INLINE.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index))
        if (match[1] !== undefined) {
          nodes.push(h('code', { key: `i${index++}`, className: 'rb-md-code-inline' }, match[1].slice(1, -1)))
        } else if (match[2] !== undefined) {
          nodes.push(h('strong', { key: `i${index++}` }, inlineNodes(match[2].slice(2, -2))))
        } else if (match[3] !== undefined) {
          nodes.push(h('em', { key: `i${index++}` }, inlineNodes(match[3].slice(1, -1))))
        } else {
          nodes.push(h('a', {
            key: `i${index++}`,
            className: 'rb-md-link',
            href: match[5],
            target: '_blank',
            rel: 'noopener noreferrer',
          }, match[4]))
        }
        last = INLINE.lastIndex
      }
      if (last < text.length) nodes.push(text.slice(last))
      return nodes
    }

    const isItem = (line) => /^(\s*)([-*+]|\d+\.)\s+\S/.test(line)

    function renderList(items) {
      return h('ul', { className: 'rb-md-ul' }, items.map((item, index) => h('li', {
        key: `l${index}`,
        className: 'rb-md-li',
      },
      inlineNodes(item.text),
      item.children.length === 0 ? null : renderList(item.children))))
    }

    function renderNotes(source) {
      const lines = normalizeNotes(source).split('\n')
      const out = []
      let index = 0
      let key = 0
      while (index < lines.length) {
        const line = lines[index]
        if (line.trim() === '') { index += 1; continue }

        if (/^```/.test(line.trim())) {
          const code = []
          index += 1
          while (index < lines.length && !/^```/.test(lines[index].trim())) code.push(lines[index++])
          index += 1
          out.push(h('pre', { key: `c${key++}`, className: 'rb-md-code' }, code.join('\n')))
          continue
        }

        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          out.push(h('div', { key: `h${key++}`, className: 'rb-md-h' }, inlineNodes(heading[2])))
          index += 1
          continue
        }

        if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
          out.push(h('hr', { key: `r${key++}`, className: 'rb-md-hr' }))
          index += 1
          continue
        }

        if (/^>\s?/.test(line)) {
          const quoted = []
          while (index < lines.length && /^>\s?/.test(lines[index])) {
            quoted.push(lines[index++].replace(/^>\s?/, ''))
          }
          out.push(h('blockquote', { key: `q${key++}`, className: 'rb-md-quote' }, inlineNodes(quoted.join(' '))))
          continue
        }

        if (isItem(line)) {
          const items = []
          while (index < lines.length && isItem(lines[index])) {
            const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[index])
            const level = Math.min(2, Math.floor(match[1].replace(/\t/g, '  ').length / 2))
            items.push({ level, text: match[3], children: [] })
            index += 1
            // Continuation lines belong to the item they follow.
            while (index < lines.length && lines[index].trim() !== '' && !isItem(lines[index])
              && !/^(#{1,6}\s|```|>\s?)/.test(lines[index])) {
              items[items.length - 1].text += ` ${lines[index].trim()}`
              index += 1
            }
          }
          const roots = []
          const stack = [{ level: -1, children: roots }]
          for (const item of items) {
            while (stack.length > 1 && stack[stack.length - 1].level >= item.level) stack.pop()
            const node = { level: item.level, text: item.text, children: [] }
            stack[stack.length - 1].children.push(node)
            stack.push(node)
          }
          out.push(h('div', { key: `u${key++}` }, renderList(roots)))
          continue
        }

        const paragraph = []
        while (index < lines.length && lines[index].trim() !== ''
          && !/^(#{1,6}\s|```|>\s?)/.test(lines[index]) && !isItem(lines[index])) {
          paragraph.push(lines[index++])
        }
        if (paragraph.length === 0) { index += 1; continue }
        out.push(h('p', { key: `p${key++}`, className: 'rb-md-p' }, inlineNodes(paragraph.join(' '))))
      }
      return out
    }

    /* ------------------------------------------------------------- helpers */

    function formatTime(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (value) => (value < 10 ? `0${value}` : String(value))
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Split the bilingual release body at its own language anchors. */
    function splitNotes(body) {
      // Split the *raw* body: normalizeNotes rewrites the <h3 id="cn-…"> anchors
      // into plain headings, which would erase the only language markers.
      const text = String(body ?? '').replace(/\r\n?/g, '\n')
      const cnAt = text.search(/<h[1-6][^>]*id="cn-/i)
      const enAt = text.search(/<h[1-6][^>]*id="en-/i)
      if (cnAt !== -1 && enAt !== -1 && cnAt < enAt) {
        return { zh: text.slice(cnAt, enAt), en: text.slice(enAt) }
      }
      if (cnAt !== -1 && enAt === -1) return { zh: text.slice(cnAt), en: text.slice(cnAt) }
      if (enAt !== -1 && cnAt === -1) return { zh: text.slice(enAt), en: text.slice(enAt) }
      return { zh: text, en: text }
    }

    function Modal({ variant, label, onClose, children, primaryRef }) {
      const rootRef = useRef(null)
      useEffect(() => {
        primaryRef?.current?.focus?.()
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          onClose()
        }
        const onPointer = (event) => {
          if (rootRef.current?.contains(event.target) !== true) onClose()
        }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('pointerdown', onPointer, true)
        }
      }, [onClose, primaryRef])
      return h('div', {
        ref: rootRef,
        className: `rb-modal ${variant}`,
        role: 'dialog',
        'aria-modal': true,
        'aria-label': label,
      }, children)
    }

    function Actions({ cancel, confirm, primaryRef, onCancel, onConfirm }) {
      return h('div', { className: 'rb-actions' },
        h('button', { type: 'button', className: 'rb-action', onClick: onCancel }, cancel),
        h('button', {
          type: 'button',
          ref: primaryRef,
          className: 'rb-action rb-action-primary',
          onClick: onConfirm,
        }, confirm))
    }

    /* --------------------------------------------------------- update row */

    function UpdateAction({ wide, useSessionStatus, t }) {
      const translate = typeof t === 'function' ? t : (key) => zh[key] ?? en[key] ?? key
      // The bound translator already follows the active locale; comparing one
      // string tells us which half of the bilingual release body to show.
      const chinese = translate('action.restart') === zh['action.restart']
      const status = useStatus()
      const localBusy = useSessionStatus((snapshot) => {
        for (const value of snapshot.values()) if (value.running === true) return true
        return false
      })
      const busy = localBusy || status?.busy === true
      const [dialog, setDialog] = useState('none')
      const [phase, setPhase] = useState('idle')
      const [failure, setFailure] = useState(undefined)
      const primaryRef = useRef(null)

      const updating = phase === 'updating'
        || (status?.updating === true && status?.updateError === undefined)
      const checking = status?.checking === true && phase !== 'checking'
      const ready = status?.updateAvailable === true
      const version = ready ? status?.latest : status?.installed
      const failed = status?.lastError !== undefined && status?.lastError !== null
      const failureText = failure ?? (typeof status?.updateError === 'string' && status.updateError !== ''
        ? status.updateError
        : undefined)

      const label = updating
        ? translate('action.updating')
        : ready
          ? translate('action.updateReady')
          : phase === 'checking' || checking
            ? translate('action.checking')
            : translate('action.update')

      const runUpdate = useCallback(async () => {
        setDialog('none')
        setPhase('updating')
        setFailure(undefined)
        const target = status?.latest
        let result
        try {
          result = await postJson({ action: 'update', version: target })
        } catch {
          setPhase('idle')
          setFailure('failed')
          return
        }
        if (!result.ok || result.data?.ok === false) {
          setPhase('idle')
          setFailure(result.data?.error ?? 'failed')
          void refreshStatus()
          return
        }
        await waitForRestart(result.data?.pid, (reason) => {
          setPhase('idle')
          setFailure(reason)
          void refreshStatus()
        })
      }, [status])

      const check = useCallback(async () => {
        setPhase('checking')
        try { await postJson({ action: 'check' }) } catch {}
        await refreshStatus()
        setPhase('idle')
      }, [])

      const onClick = () => {
        if (updating) return
        if (ready) { setDialog('notes'); return }
        void check()
      }

      const rawNotes = status?.notes
      const notesList = Array.isArray(rawNotes)
        ? rawNotes
        : rawNotes === undefined ? [] : [rawNotes]
      const notesState = status?.notesStatus
      const published = formatTime(status?.publishedAt)
      const engine = status?.engineWarning

      return h(React.Fragment, null,
        h('div', { key: 'layer', className: wide ? 'rb-layer' : 'rb-layer rb-layer-rail' },

        dialog === 'notes' && status !== undefined && h(Modal, {
          key: 'notes',
          variant: 'rb-modal-notes',
          label: translate('dialog.updateTitle'),
          onClose: () => { setDialog('none') },
          primaryRef,
        },
        h('div', { className: 'rb-title' },
          `${translate('dialog.updateTitle')} ${status.latest ?? ''}`,
          status.prerelease === undefined ? null : h('span', { className: 'rb-tag' }, status.prerelease)),
        h('div', { className: 'rb-sub' },
          h('b', null, status.installed ?? '?'),
          ' → ',
          h('b', null, status.latest ?? '?'),
          published === '' ? '' : ` · ${translate('dialog.published')} ${published}`),
        status.crossMinor ? h('div', { className: 'rb-hint' }, translate('dialog.crossMinor')) : null,
        engine === undefined ? null : h('div', { className: 'rb-hint rb-hint-warn' },
          `${translate('dialog.engine')} ${engine.wanted}${translate('dialog.engineTail')} ${engine.actual}`),
        h('div', { className: 'rb-notes' },
          notesList.length > 0
            ? notesList.map((note, index) => {
              const body = typeof note?.body === 'string' ? note.body : ''
              const sections = body === '' ? undefined : splitNotes(body)
              const section = sections === undefined ? undefined : (chinese ? sections.zh : sections.en)
              const hasBody = section !== undefined && section.trim() !== ''
              return h('section', {
                key: `note-${note?.version ?? index}`,
                className: 'rb-note-version',
              },
              h('div', { className: 'rb-note-version-head' },
                h('span', { className: 'rb-note-version-name' },
                  note?.version === undefined ? '' : `v${note.version}`),
                note?.publishedAt === undefined ? null : h('span', { className: 'rb-note-version-date' },
                  formatTime(note.publishedAt))),
              hasBody
                ? renderNotes(section)
                : h('p', { className: 'rb-md-p' }, translate(note?.missing === true || body === ''
                  ? 'notes.missing' : 'notes.none')))
            })
            : h('p', { className: 'rb-md-p' }, translate(
              notesState === 'missing' ? 'notes.missing'
                : notesState === 'error' ? 'notes.error'
                  : notesState === 'loading' ? 'notes.loading'
                    : 'notes.none'))),
        h('div', { className: 'rb-foot' },
          h('a', {
            className: 'rb-link',
            href: `https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${status.latest ?? ''}${chinese ? '#cn-' : '#en-'}dsh-v${status.latest ?? ''}`,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, `${translate('dialog.link')} ↗`),
          h(Actions, {
            cancel: translate('dialog.cancel'),
            confirm: translate('dialog.confirm'),
            primaryRef,
            onCancel: () => { setDialog('none') },
            onConfirm: () => {
              if (busy) { setDialog('busy'); return }
              void runUpdate()
            },
          }))),

        dialog === 'busy' && h(Modal, {
          key: 'busy',
          variant: 'rb-modal-confirm',
          label: translate('dialog.busyTitle'),
          onClose: () => { setDialog('none') },
          primaryRef,
        },
        h('p', { className: 'rb-title' }, translate('dialog.busyTitle')),
        status === undefined ? null : h('p', { className: 'rb-sub' },
          h('b', null, status.installed ?? '?'), ' → ', h('b', null, status.latest ?? '?')),
        h('p', { className: 'rb-sub' }, translate('dialog.busyBody')),
        h(Actions, {
          cancel: translate('dialog.cancel'),
          confirm: translate('dialog.busyOk'),
          primaryRef,
          onCancel: () => { setDialog(ready ? 'notes' : 'none') },
          onConfirm: () => { void runUpdate() },
        })),

        h('button', {
          type: 'button',
          className: 'rb-trigger',
          'aria-label': translate('action.updateAria'),
          'aria-busy': updating || undefined,
          'aria-expanded': dialog === 'notes' || undefined,
          title: wide ? undefined : `${label}${version === undefined ? '' : ` v${version}`}`,
          disabled: updating,
          onClick,
        },
        h('span', { className: 'rb-icon' },
          h(UpdateIcon, { size: wide ? 14 : 18 }),
          ready || failed
            ? h('span', { className: `rb-dot ${ready ? 'rb-dot-ready' : 'rb-dot-failed'}` })
            : null),
        wide ? h('span', { className: 'rb-label' }, label) : null,
        wide && failureText !== undefined
          ? h('span', { className: 'rb-state rb-state-error', title: String(failureText) },
            failureLabel(translate, failureText))
          : wide && version !== undefined
            ? h('span', { className: ready ? 'rb-state rb-state-ready' : 'rb-state' }, `v${version}`)
            : null)))
    }

    /* -------------------------------------------------------- restart row */

    function RestartAction({ wide, useSessionStatus, t }) {
      const translate = typeof t === 'function' ? t : (key) => zh[key] ?? en[key] ?? key
      const localBusy = useSessionStatus((snapshot) => {
        for (const value of snapshot.values()) if (value.running === true) return true
        return false
      })
      const status = useStatus()
      const busy = localBusy || status?.busy === true
      const [open, setOpen] = useState(false)
      const [phase, setPhase] = useState('idle')
      const [failure, setFailure] = useState(undefined)
      const primaryRef = useRef(null)
      const updating = status?.updating === true && status?.updateError === undefined

      const restart = useCallback(async () => {
        setOpen(false)
        setPhase('restarting')
        setFailure(undefined)
        let result
        try {
          result = await postJson({ action: 'restart' })
        } catch {
          setPhase('idle')
          setFailure('failed')
          return
        }
        if (!result.ok) {
          setPhase('idle')
          setFailure('failed')
          void refreshStatus()
          return
        }
        await waitForRestart(result.data?.pid, (reason) => {
          setPhase('idle')
          setFailure(reason)
          void refreshStatus()
        })
      }, [])

      const restarting = phase === 'restarting'
      const label = restarting ? translate('state.restarting') : translate('action.restart')

      return h(React.Fragment, null,
        h('div', { key: 'layer', className: wide ? 'rb-layer' : 'rb-layer rb-layer-rail' },
          open && h(Modal, {
            key: 'confirm',
            variant: 'rb-modal-confirm',
            label: translate('dialog.restartTitle'),
            onClose: () => { setOpen(false) },
            primaryRef,
          },
          h('p', { className: 'rb-title' }, translate('dialog.restartTitle')),
          h('p', { className: 'rb-sub' }, translate('dialog.restartBody')),
          h(Actions, {
            cancel: translate('dialog.cancel'),
            confirm: translate('dialog.restartConfirm'),
            primaryRef,
            onCancel: () => { setOpen(false) },
            onConfirm: () => { void restart() },
          })),
          h('button', {
            type: 'button',
            className: 'rb-trigger',
            'aria-label': translate('action.restartAria'),
            'aria-busy': restarting || undefined,
            'aria-expanded': open || undefined,
            title: wide ? undefined : translate('action.restartAria'),
            disabled: restarting || updating,
            onClick: () => {
              if (restarting || updating) return
              if (busy) setOpen(true)
              else void restart()
            },
          },
          h(RestartIcon, { size: wide ? 14 : 18 }),
          wide ? h('span', { className: 'rb-label' }, label) : null,
          wide && failure !== undefined
            ? h('span', { className: 'rb-state rb-state-error' },
              failureLabel(translate, failure))
            : null)))
    }

    /**
     * The footer slot lays its entries out in a row, so both rows live inside
     * one registration: a single column child of the slot container.
     */
    function FootActions(props) {
      return h('div', { className: 'rb-stack' },
        h('style', { key: 'css' }, css),
        h(UpdateAction, props),
        h(RestartAction, props))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-restart-update: dictionaries')
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-restart-update',
          order: 10,
          locale: NS,
        }, FootActions))
      },
    }
  },
})
