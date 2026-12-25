/**
 * dsh-session-delete — browser half.
 *
 * 手写的 DSH 客户端模块：执行这个文件只做一件事 —— 注册一个惰性工厂
 * （`window.__ModuleLoader__.load`）。模块体的副作用都待在工厂闭包里，
 * 等 materialize 时才跑。不经过打包器，所以这个包不需要构建脚本就能安装。
 *
 * 两处注册：
 *   - `sidebar.workspaces.session.menu.item` —— 会话「...」菜单里的「删除会话」。
 *     这是个 list slot，官方已经在里面放了 pin(100) / rename(200) / fork(300) /
 *     archive(400) 四行，本插件用 order 500 排在归档之后：删除是这一组里唯一
 *     不可撤销的动作，放在末尾是它该在的位置。
 *   - `shell.overlay` —— 二次确认浮层。做成整帧浮层而不是就地弹小框，是因为
 *     点菜单项的瞬间菜单就关了，浮层必须活在菜单之外。
 *
 * 两处之间的通信用一个模块级的极小订阅器，而不是 React context：菜单项和浮层
 * 挂在两棵不同的 slot 子树上，没有共同的 provider。
 *
 * Host 端点（绝对路径，浏览器与 Electron 下都是同一串）：
 *   POST /dsh-session-delete/delete   { sessionId } → 删除
 *   GET  /dsh-session-delete/status   健康与路径信息
 *
 * @module dsh-session-delete/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')

    /** 简写，省掉满屏的 React.createElement。 */
    const h = React.createElement

    const BASE = '/dsh-session-delete'
    const DELETE_URL = `${BASE}/delete`
    const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
    const OVERLAY_SLOT = 'shell.overlay'
    const ROW_ID = 'dsh-session-delete'

    /** 确认浮层的层叠级别：与 DSH 自己的最高层浮层同级，靠后渲染压在上面。 */
    const TOP_Z = 2147483000

    /** UI 文案。 */
    const TEXT = {
      zh: {
        menu: '删除会话',
        title: '删除会话',
        question: '确定要永久删除这个会话吗？',
        warning: '会话的全部消息记录、工具调用与投影缓存都会被删除，无法恢复。这与「归档」不同 —— 归档只是把它藏起来，删除是真的从磁盘上抹掉。',
        cancel: '取消',
        confirm: '删除',
        deleting: '正在删除…',
        done: '已删除',
        failed: '删除失败',
        activeTitle: '这个会话正在运行',
        activeBody: '它还有正在进行的工作，删除会中断并可能留下半截日志。请先停止这次回答，等它结束后再删。',
        notFound: '在磁盘上没有找到这个会话的日志，可能已经被删除了。',
        noSession: '没有可删除的会话。',
        close: '关闭',
        retryHint: '如果侧边栏没有立刻更新，刷新一次页面即可。',
      },
      en: {
        menu: 'Delete session',
        title: 'Delete session',
        question: 'Permanently delete this session?',
        warning: 'Every message, tool call and projection cache entry of this session will be removed and cannot be recovered. This differs from archiving — archiving only hides it, deleting wipes it from disk.',
        cancel: 'Cancel',
        confirm: 'Delete',
        deleting: 'Deleting…',
        done: 'Deleted',
        failed: 'Delete failed',
        activeTitle: 'This session is running',
        activeBody: 'It still has work in flight; deleting now would interrupt it and may leave a half-written log. Stop the current answer first, then delete.',
        notFound: 'No log for this session was found on disk — it may already be gone.',
        noSession: 'No session to delete.',
        close: 'Close',
        retryHint: 'If the sidebar does not refresh immediately, reload the page once.',
      },
    }

    /** @returns 当前语言的文案表。 */
    function strings() {
      const lang = String((typeof navigator !== 'undefined' && navigator.language) || 'en').toLowerCase()
      return lang.startsWith('zh') ? TEXT.zh : TEXT.en
    }

    /**
     * 待确认会话的模块级状态。
     *
     * 菜单项和浮层分别挂在两个 slot 上，没有共同的 React 祖先，所以用一个最小的
     * 订阅器把它们接起来；订阅者就是浮层组件自己。
     */
    let pending = null
    const listeners = new Set()

    /**
     * 设置待确认的会话；传 null 表示关闭浮层。
     * @param value - `{ sessionId, title }` 或 null。
     */
    function setPending(value) {
      pending = value
      for (const listener of listeners) listener(value)
    }

    /** @returns 当前待确认的会话，并随变化重渲染。 */
    function usePending() {
      const [value, setValue] = React.useState(pending)
      React.useEffect(() => {
        listeners.add(setValue)
        // 订阅建立之前状态可能已经变过，同步一次再交给订阅。
        setValue(pending)
        return () => {
          listeners.delete(setValue)
        }
      }, [])
      return value
    }

    /**
     * 把节点挂到 `<body>` 下。
     *
     * slot 的出口包一层 `display: contents`，但它的祖先都还在。任何创建了层叠
     * 上下文的祖先（transform / filter / contain / isolation）都会把后代的
     * z-index 关进去，所以最高层浮层必须挂到 body，让数字落在根上下文里。
     * @param node - 要放置的元素。
     * @returns portal，或在还没有 body 时原样返回。
     */
    function topLayer(node) {
      if (typeof document === 'undefined' || document.body === null) return node
      return createPortal(node, document.body)
    }

    /** 注入一次性的样式（hover / focus 这些伪类没法用内联样式表达）。 */
    function injectStyles() {
      if (typeof document === 'undefined' || document.head === null) return
      if (document.getElementById('dsh-session-delete-styles') !== null) return
      const style = document.createElement('style')
      style.id = 'dsh-session-delete-styles'
      style.textContent = [
        '.dsh-sd-item{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;',
        'padding:6px 10px;background:transparent;border:0;cursor:pointer;text-align:left;',
        'font-size:13px;font-family:inherit;border-radius:var(--dsw-radius-sm,4px);',
        'color:var(--dsw-alias-state-error-primary,#ff5d5d)}',
        '.dsh-sd-item:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(255,93,93,.16))}',
        '.dsh-sd-item:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary,#ff5d5d);outline-offset:-2px}',
        '.dsh-sd-btn{font-family:inherit;font-size:13px;cursor:pointer;border-radius:var(--dsw-radius-sm,4px);',
        'padding:7px 15px;border:1px solid transparent}',
        '.dsh-sd-btn-ghost{background:transparent;color:var(--dsw-alias-label-primary,#e8f2f8);',
        'border-color:var(--dsw-alias-border-l2,rgba(120,120,120,.4))}',
        '.dsh-sd-btn-ghost:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,120,.12))}',
        '.dsh-sd-btn-danger{background:var(--dsw-alias-state-error-primary,#ff5d5d);color:#fff;font-weight:600}',
        '.dsh-sd-btn-danger:hover{filter:brightness(1.1)}',
        '.dsh-sd-btn:disabled{opacity:.55;cursor:default}',
      ].join('')
      document.head.appendChild(style)
    }

    /** @returns 一个垃圾桶图标。 */
    function trashIcon(size) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false', style: { flex: '0 0 auto' },
      },
        h('path', {
          d: 'M3 4.6h10M6.4 4.6V3.1a.5.5 0 0 1 .5-.5h2.2a.5.5 0 0 1 .5.5v1.5'
            + 'M4.6 4.6l.55 8.05c.05.75.68 1.34 1.44 1.34h2.82c.76 0 1.39-.59 1.44-1.34l.55-8.05',
          stroke: 'currentColor', strokeWidth: '1.25', strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
      )
    }

    /**
     * 会话「...」菜单里的一行。
     *
     * ownerProps 提供 `sessionId` 与 `displayTitle`；`useMenuOpenState` 由 slot 的
     * 属主（ui-workspace 在声明这个 slot 时）注入，用来在动作后把菜单关掉。
     * 渲染成 `role="menuitem"` 的 button，这样列表的键盘走查与焦点归位会自动把它
     * 算进去 —— 那套逻辑读的是 DOM。
     *
     * @param props - 属主份额、菜单开合状态。
     * @returns 菜单行。
     */
    function DeleteSessionMenuItem(props) {
      const { sessionId, displayTitle, useMenuOpenState } = props
      const t = strings()
      // 只调用一次。这个条件在组件的整个生命周期里恒定（slot 属主的注入是固定的），
      // 所以虽然形式上是个条件调用，运行时并不会让 hook 顺序发生变化。
      const menuState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : null
      const setMenuOpen = Array.isArray(menuState) ? menuState[1] : undefined

      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'dsh-sd-item',
        onClick: () => {
          if (typeof setMenuOpen === 'function') setMenuOpen(false)
          setPending({
            sessionId,
            title: typeof displayTitle === 'string' && displayTitle.trim() !== '' ? displayTitle : sessionId,
          })
        },
      }, trashIcon(14), h('span', null, t.menu))
    }

    /** 浮层里的一行正文。 */
    function DialogText({ children, muted }) {
      return h('div', {
        style: {
          fontSize: '12px',
          lineHeight: 1.65,
          color: muted === true
            ? 'var(--dsw-alias-label-secondary,#93aabd)'
            : 'var(--dsw-alias-label-primary,#e8f2f8)',
        },
      }, children)
    }

    /**
     * 二次确认浮层。
     *
     * 永远挂载在 `shell.overlay`（没有待确认会话时返回 null），因为它是唯一能
     * 收到确认请求的地方。
     *
     * @returns 浮层，或 null。
     */
    function DeleteConfirmDialog() {
      const target = usePending()
      const t = strings()
      const [phase, setPhase] = React.useState('idle')
      const [detail, setDetail] = React.useState(null)

      // 换一个待确认会话（或关闭再打开）时，把上一次的进度与结果清干净。
      React.useEffect(() => {
        setPhase('idle')
        setDetail(null)
      }, [target?.sessionId])

      // Esc 关闭：只在没有正在进行的删除时生效。
      React.useEffect(() => {
        if (target === null) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape' && phase !== 'deleting') setPending(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [target, phase])

      if (target === null) return null

      const busy = phase === 'deleting'

      const confirm = () => {
        setPhase('deleting')
        setDetail(null)
        fetch(DELETE_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: target.sessionId }),
        })
          .then(async (response) => {
            let payload = null
            try {
              payload = await response.json()
            } catch { /* 非 JSON 响应按状态码解释 */ }
            if (response.ok && payload !== null && payload.ok === true) {
              setPhase('done')
              return
            }
            // 409 = 会话正在运行，404 = 磁盘上已经没有它。两者都值得单独措辞，
            // 因为它们各自指向不同的下一步动作。
            const kind = response.status === 409 ? 'active' : response.status === 404 ? 'notFound' : 'failed'
            setPhase(kind === 'active' ? 'active' : kind === 'notFound' ? 'notFound' : 'failed')
            setDetail(payload?.error ?? payload?.message ?? `http-${response.status}`)
          })
          .catch((cause) => {
            setPhase('failed')
            setDetail(String((cause && cause.message) || cause))
          })
      }

      const accent = phase === 'done'
        ? 'var(--dsw-alias-state-success-primary,#34d399)'
        : phase === 'idle' || phase === 'deleting'
          ? 'var(--dsw-alias-state-error-primary,#ff5d5d)'
          : 'var(--dsw-alias-state-warn-primary,#f5b942)'

      const body = []
      if (phase === 'idle') {
        body.push(h(DialogText, { key: 'q' }, h('strong', null, t.question)))
        body.push(h(DialogText, { key: 'w', muted: true }, t.warning))
      } else if (phase === 'deleting') {
        body.push(h(DialogText, { key: 'd', muted: true }, t.deleting))
      } else if (phase === 'done') {
        body.push(h(DialogText, { key: 's' }, `${t.done} · ${target.title}`))
        body.push(h(DialogText, { key: 'h', muted: true }, t.retryHint))
      } else if (phase === 'active') {
        body.push(h(DialogText, { key: 'a' }, h('strong', null, t.activeTitle)))
        body.push(h(DialogText, { key: 'ab', muted: true }, t.activeBody))
      } else if (phase === 'notFound') {
        body.push(h(DialogText, { key: 'n', muted: true }, t.notFound))
      } else {
        body.push(h(DialogText, { key: 'f' }, h('strong', null, t.failed)))
        body.push(h(DialogText, { key: 'fd', muted: true }, String(detail ?? '')))
      }

      const footer = []
      if (phase === 'idle') {
        footer.push(h('button', {
          key: 'cancel', type: 'button', className: 'dsh-sd-btn dsh-sd-btn-ghost',
          onClick: () => setPending(null),
        }, t.cancel))
        footer.push(h('button', {
          key: 'ok', type: 'button', className: 'dsh-sd-btn dsh-sd-btn-danger', onClick: confirm,
        }, t.confirm))
      } else if (phase === 'deleting') {
        footer.push(h('button', {
          key: 'busy', type: 'button', className: 'dsh-sd-btn dsh-sd-btn-danger', disabled: true,
        }, t.deleting))
      } else {
        footer.push(h('button', {
          key: 'close', type: 'button', className: 'dsh-sd-btn dsh-sd-btn-ghost',
          onClick: () => setPending(null),
        }, t.close))
      }

      const dialog = h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: TOP_Z,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(4,8,12,.58)', padding: '24px',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !busy) setPending(null)
        },
      },
        h('div', {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t.title,
          style: {
            width: 'min(460px, 100%)',
            background: 'var(--dsw-alias-bg-overlay, rgba(12,18,26,.98))',
            color: 'var(--dsw-alias-label-primary,#e8f2f8)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(120,120,120,.3))',
            borderRadius: 'var(--dsw-radius-lg, 8px)',
            boxShadow: '0 24px 64px rgba(0,0,0,.5)',
            padding: '18px 20px 16px',
            display: 'flex', flexDirection: 'column', gap: '10px',
          },
        },
          h('div', {
            style: {
              fontSize: '14px', fontWeight: 600, color: accent,
              display: 'flex', alignItems: 'center', gap: '8px',
            },
          }, trashIcon(15), h('span', null, t.title)),
          h('div', {
            style: {
              fontSize: '12px',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              color: 'var(--dsw-alias-label-secondary,#93aabd)',
              background: 'var(--dsw-alias-bg-layer-2, rgba(20,26,34,.8))',
              border: '1px solid var(--dsw-alias-border-l1, rgba(120,120,120,.2))',
              borderRadius: 'var(--dsw-radius-sm, 4px)',
              padding: '6px 9px',
              wordBreak: 'break-all',
            },
          }, target.title),
          ...body,
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' } }, footer),
        ),
      )

      return topLayer(dialog)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        injectStyles()

        // 会话「...」菜单里的一行。
        ctx.slots.inject(MENU_SLOT, () => ctx.slots.register(
          { name: MENU_SLOT, id: ROW_ID, order: 500 },
          DeleteSessionMenuItem,
        ))

        // 二次确认浮层。它必须注册在菜单之外：点菜单项的瞬间菜单就卸载了。
        ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register(
          { name: OVERLAY_SLOT, id: ROW_ID, order: 950 },
          DeleteConfirmDialog,
        ))
      },
    }
  },
})
