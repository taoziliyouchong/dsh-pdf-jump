/**
 * 浏览器半边：把侧栏「文档预览」里的 PDF 换成 dsh-pdf-jump 的查看页，
 * 并把查看页里「引用」的那段内容送进本会话的提示词输入框。
 *
 * 侧栏文件树打开 PDF 时，DSH 的原生文档预览会按扩展名挑渲染器；这里注册一个
 * `priority: 'extension'` 的 PDF 实现，压过内置 PDF 预览。正文是一个 iframe，
 * 指向宿主注册的同源入口 `/dsh-pdf-jump/view?path=…`；宿主把它 302 到
 * 本地查看页（端口只有宿主知道），因此客户端不需要硬编码 127.0.0.1:8731。
 *
 * 查看页与 DSH 不同源，所以选中文字点「引用」时由查看页 postMessage 过来，
 * 这里插进输入框（原生 quote 语义）：文档正文用座位给的 inputActions，
 * pdf-view 打开的浏览器标签则按地址里带的会话 id 找那个会话的输入框。
 * 页内「问答」完全在查看页里完成，不经过这个客户端半边。
 *
 * 没有 `documentPreviews` 服务的旧版本：只保留宿主工具，不做替换。
 */

import { useEffect, useRef } from 'react'

/** 本实现的唯一 id，也是文档正文座位的 key。 */
const ID = 'dsh-pdf-jump/pdf'
/** 宿主 index.js 注册的同源入口。 */
const ROUTE = '/dsh-pdf-jump/view'
/** 查看页发消息时的来源标记，以及它认的回执来源标记。 */
const VIEWER_SOURCE = 'dsh-pdf-jump'
const HOST_SOURCE = 'dsh-pdf-jump-host'

/** 挂载中的 PDF 文档正文：一条记录对应一个 iframe，记录它属于哪个会话。 */
const mounts = new Set()
/** 插件根上下文：消息没对上 iframe 时，用会话服务找输入框。 */
let rootContext = null

/** 消息只认本地查看服务发来的，别的一概不接。 */
function isViewerOrigin(origin) {
  return typeof origin === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/u.test(origin)
}

/** 找这条消息是哪个文档正文发来的。 */
function mountFor(frame) {
  if (!frame) return undefined
  for (const mount of mounts) {
    if (mount.window() === frame) return mount
  }
  return undefined
}

/** 输入框里显示的那条引用的摘要：文件名 · 第 N 页。 */
function quoteSummary(data, text) {
  const name = typeof data.name === 'string' && data.name ? data.name : 'PDF'
  const page = Number(data.page) > 0 ? Math.round(Number(data.page)) : 0
  return {
    label: page > 0 ? `${name} · 第 ${page} 页` : name,
    title: typeof data.file === 'string' && data.file ? data.file : name,
    detail: page > 0 ? `第 ${page} 页` : '',
    body: text,
  }
}

/** 发给模型的内容：出处一行（文件名、页码、可点开的文件链接）+ 选中的原文。 */
function quoteText(data, text) {
  const file = typeof data.file === 'string' ? data.file : ''
  const name = typeof data.name === 'string' && data.name ? data.name : 'PDF'
  const page = Number(data.page) > 0 ? Math.round(Number(data.page)) : 0
  if (!file) return text
  const title = page > 0 ? `📄 ${name} · 第 ${page} 页` : `📄 ${name}`
  return `[${title}](<${file}>)\n\n${text}`
}

/** 页面上所有引用块（`data-composer-quote`）：插入前后各记一份，用来认出新插入的那一个。 */
function quoteChips() {
  return Array.from(document.querySelectorAll('[data-composer-quote]'))
}

/**
 * 把光标放到刚插入的引用块后面——接着打字就接在引用之后，不用再点一下。
 * 编辑器没有「设置光标」的接口，只能按 DOM 定位：引用块后面的空格之后就是续写位置。
 */
function placeCaretAfterQuote(before) {
  const fresh = quoteChips().find((element) => !before.includes(element))
  if (!fresh) return
  const editor = fresh.closest('[contenteditable="true"]')
  if (!editor) return
  try { editor.focus({ preventScroll: true }) } catch { /* 老浏览器没有参数 */ }
  const range = document.createRange()
  const next = fresh.nextSibling
  if (next && next.nodeType === 3 && next.textContent && next.textContent.length > 0) {
    range.setStart(next, Math.min(1, next.textContent.length))
  } else {
    range.setStartAfter(fresh)
  }
  range.collapse(true)
  const selection = window.getSelection()
  if (!selection) return
  selection.removeAllRanges()
  selection.addRange(range)
}

/** 插一次引用：成功回空串，失败回一句原因（查看页据此说清是哪种没接上）。 */
function insertVia(input, body, summary) {
  if (!input || typeof input.insertQuote !== 'function') return 'no-input'
  const before = quoteChips()
  try {
    if (input.insertQuote(body, summary)) {
      try { input.focus?.() } catch { /* 焦点抢不到不影响内容已插入 */ }
      // 插完再摆光标：插入前不动光标，插入后落在引用块后面。
      setTimeout(() => placeCaretAfterQuote(before), 0)
      return ''
    }
    // 输入框只在这一轮生成结束、且不是命令态时才收引用。
    return 'insert-false'
  } catch (error) {
    return 'error:' + (error && error.message ? error.message : String(error))
  }
}

/** 文档正文这条路：座位直接给了本会话的输入动作。 */
function viaActions(inputActions, body, summary) {
  return insertVia(inputActions, body, summary)
}

/** 浏览器标签这条路：按查看页地址里带的会话 id 找那个会话的输入框。 */
function viaSession(sessionId, body, summary) {
  if (!rootContext) return 'no-service'
  const sessions = typeof rootContext.get === 'function' ? rootContext.get('sessions') : undefined
  if (!sessions || typeof sessions.scope !== 'function') return 'no-service'
  if (!sessionId) return 'no-session'
  try {
    const scope = sessions.scope(sessionId)
    if (!scope) return 'no-session'
    const conversation = typeof scope.get === 'function' ? scope.get('conversation') : undefined
    const resolver = conversation && conversation.input
    if (!resolver || typeof resolver.for !== 'function') return 'no-input'
    return insertVia(resolver.for(scope), body, summary)
  } catch (error) {
    return 'error:' + (error && error.message ? error.message : String(error))
  }
}

/** 一条引用：先走本会话的输入动作，再退回会话服务；两条都过不去就把原因带回去。 */
function deliverOnce(mount, data, text) {
  const summary = quoteSummary(data, text)
  const body = quoteText(data, text)
  const fromActions = viaActions(mount && mount.actions(), body, summary)
  if (fromActions === '') return ''
  const sessionId = (mount && mount.sessionId()) || (typeof data.session === 'string' ? data.session : '')
  const fromSession = viaSession(sessionId, body, summary)
  if (fromSession === '') return ''
  // 「输入框这会儿不收」比「没有输入框」更可操作，优先报前者。
  if (fromActions === 'insert-false' || fromSession === 'insert-false') return 'insert-false'
  return fromActions !== 'no-input' ? fromActions : fromSession
}

/** 回执：查看页只有收到它才说「引用了」，否则提示没接上及原因。 */
function replyQuote(source, ok, reason) {
  try {
    source?.postMessage({ source: HOST_SOURCE, kind: 'quote-ack', ok, reason: reason ?? '' }, '*')
  } catch { /* 页面已经关了 */ }
}

/** 查看页 -> 输入框；无论成没成都回一条回执，查看页据此提示。 */
function onMessage(event) {
  if (!isViewerOrigin(event.origin)) return
  const data = event.data
  if (!data || data.source !== VIEWER_SOURCE || data.kind !== 'quote') return
  if (typeof data.text !== 'string' || data.text.trim() === '') return
  const mount = mountFor(event.source)
  const reason = deliverOnce(mount, data, data.text)
  if (reason === '') {
    replyQuote(event.source, true)
    return
  }
  // 输入框在生成/命令态时暂时拒收：稍等再试一次，省得用户以为引用坏了。
  if (reason === 'insert-false') {
    setTimeout(() => {
      const again = deliverOnce(mount, data, data.text)
      replyQuote(event.source, again === '', again)
    }, 400)
    return
  }
  replyQuote(event.source, false, reason)
}

/** 服务端排队箱：独立标签（Electron webview）里 postMessage 到不了，引用只能靠轮询取。 */
const pendingQuotes = []

function drainHostQuotes() {
  if (typeof fetch !== 'function') return
  fetch('/dsh-pdf-jump/pending', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      const items = data && Array.isArray(data.items) ? data.items : []
      for (const item of items) {
        if (!item || typeof item.text !== 'string' || !item.text.trim()) continue
        pendingQuotes.push({ item, tries: 0 })
      }
      flushPendingQuotes()
    })
    .catch(() => { /* 网络不好就下次再取 */ })
}

function flushPendingQuotes() {
  for (let index = pendingQuotes.length - 1; index >= 0; index -= 1) {
    const entry = pendingQuotes[index]
    const reason = deliverOnce(null, entry.item, entry.item.text)
    if (reason === '') { pendingQuotes.splice(index, 1); continue }
    // 输入框忙、会话服务还没起来：留着下次再试，别把用户的引用吞掉。
    const retryable = reason === 'insert-false' || reason === 'no-service'
    if (retryable && entry.tries < 8) { entry.tries += 1; continue }
    pendingQuotes.splice(index, 1)
  }
}

/**
 * 装一次全局监听；插件热替换时先把上一代的拆掉，免得一条引用插两遍。
 * @param ctx - 客户端根上下文。
 */
function installBridge(ctx) {
  rootContext = ctx
  const previous = typeof window === 'undefined' ? undefined : window.__dshPdfJumpBridge
  if (previous && typeof previous.dispose === 'function') {
    try { previous.dispose() } catch { /* 上一代自己没拆干净不影响这一代 */ }
  }
  const listener = (event) => onMessage(event)
  window.addEventListener('message', listener)
  // 独立标签里的引用走排队箱，要靠轮询取；热替换时不叠加定时器。
  let timer
  if (typeof window !== 'undefined') {
    if (window.__dshPdfJumpPoll) clearInterval(window.__dshPdfJumpPoll)
    drainHostQuotes()
    timer = setInterval(drainHostQuotes, 250)
    window.__dshPdfJumpPoll = timer
  }
  window.__dshPdfJumpBridge = {
    dispose: () => {
      window.removeEventListener('message', listener)
      if (typeof timer !== 'undefined') clearInterval(timer)
    },
  }
}

/** 从文件资源地址里取会话 id：`dsh-resource://file/session/<sessionId>/<path>`。 */
function sessionIdFromAddress(address) {
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\//u.exec(String(address ?? ''))
  if (!match) return ''
  try { return decodeURIComponent(match[1]) } catch { return match[1] }
}

/**
 * 文档正文：等文件元数据给出绝对路径，再用 iframe 装本地查看页。
 * @param props - 文档正文座位注入的 props（含 useResource / resourceAddress / sessionId / inputActions）。
 */
function PdfJumpBody(props) {
  const meta = props.useResource(props.resourceAddress)
  const absolutePath = meta && meta.value ? meta.value.absolutePath : undefined
  const sourceVersion = meta && meta.value ? meta.value.version : undefined
  const revision = props.content && props.content.kind === 'renderer' ? props.content.revision : undefined
  // 座位不一定给 sessionId；资源地址里带着（dsh-resource://file/session/<id>/<path>），从那儿补。
  const sessionId = typeof props.sessionId === 'string' && props.sessionId
    ? props.sessionId
    : sessionIdFromAddress(props.resourceAddress)
  const frameRef = useRef(null)
  // 座位给的 sessionId / inputActions 每轮渲染都可能换新对象，用 ref 留给监听器读最新的。
  const latest = useRef({ sessionId, inputActions: props.inputActions })
  latest.current = { sessionId, inputActions: props.inputActions }

  // loading:'renderer' 由正文自己结束加载：元数据给出绝对路径后就交给 iframe，
  // 宿主直接按路径读 PDF，不经过 DSH 共享文件读取器的单页 32 MB 上限。
  useEffect(() => {
    const content = props.content
    if (!content || content.kind !== 'renderer') return
    if (absolutePath) content.loaded(sourceVersion)
    else if (meta && meta.status === 'error') content.failed()
  }, [revision, absolutePath, sourceVersion, meta && meta.status])

  useEffect(() => {
    if (!absolutePath) return undefined
    const mount = {
      window: () => (frameRef.current ? frameRef.current.contentWindow : null),
      sessionId: () => latest.current.sessionId,
      actions: () => latest.current.inputActions,
    }
    mounts.add(mount)
    return () => { mounts.delete(mount) }
  }, [absolutePath])

  if (!absolutePath) {
    return (
      <div style={{ padding: 16, font: '13px/1.6 system-ui, sans-serif', opacity: 0.7 }}>
        正在读取 PDF 路径…
      </div>
    )
  }
  const src = ROUTE + '?path=' + encodeURIComponent(absolutePath)
    + (sessionId ? '&session=' + encodeURIComponent(sessionId) : '')
  return (
    <div ref={props.scrollportRef} style={{ height: '100%', width: '100%', background: '#2b2b2b' }}>
      <iframe
        ref={frameRef}
        src={src}
        title="PDF"
        style={{ display: 'block', width: '100%', height: '100%', border: 0, background: '#2b2b2b' }}
      />
    </div>
  )
}

/** 覆盖内置 PDF 预览的注册信息。 */
const DEFINITION = {
  id: ID,
  extensions: ['pdf'],
  binaryExtensions: ['pdf'],
  priority: 'extension',
  title: () => 'PDF（pdf-jump）',
  // 共享读取器的 bytes-complete 会整份读取 PDF，超过单页 32 MB 上限时预览直接失败；
  // renderer 模式先挂载正文，由插件的本地查看服务按页读取和渲染。
  loading: 'renderer',
  wrap: false,
}

/** 需要的客户端服务：只声明座位；documentPreviews 与 sessions 都用 ctx.get 探测，缺了就降级。 */
export const inject = ['slots', 'sidebarRight']

/**
 * 把绝对路径编成侧栏文件资源地址。
 * @param {string} path - PDF 绝对路径。
 * @returns {string} dsh-resource 地址。
 */
function fileAddress(path) {
  const normalized = String(path).replace(/\\/g, '/')
  const unc = normalized.startsWith('//')
  const absolute = normalized.replace(/^\/+/, '')
  const encoded = absolute.split('/').map(segment => encodeURIComponent(segment).replace(/%3A/gi, ':')).join('/')
  return `dsh-resource://file/absolute/${unc ? '/' : ''}${encoded}`
}

/**
 * 第一次用 pdf-view 打开某个 PDF 时，自动把它落到侧栏；同一个 PDF 本会话只开一次。
 * @param {object} ctx - 客户端根上下文。
 * @returns {() => void} 停止轮询。
 */
function startAutoOpen(ctx) {
  const right = ctx.sidebarRight
  if (!right || typeof right.openResource !== 'function' || typeof right.mounted?.getSnapshot !== 'function') {
    return () => {}
  }
  const opened = new Set()
  let timer
  const tick = async () => {
    let sessionId
    try {
      sessionId = right.mounted.getSnapshot()
    } catch (_unavailable) {
      return
    }
    if (typeof sessionId !== 'string' || sessionId === '') return
    try {
      const res = await fetch('/dsh-pdf-jump/auto-open?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
      if (!res.ok) return
      const data = await res.json().catch(() => null)
      const item = data && data.item
      if (!item || typeof item.file !== 'string' || item.file === '') return
      const key = `dsh-pdf-jump:auto:${sessionId}:${item.file}`
      if (opened.has(key)) return
      try {
        if (window.sessionStorage.getItem(key) === '1') return
      } catch (_noStorage) {
        /* 没存储就只在本次页面生命周期里记住 */
      }
      right.openResource(fileAddress(item.file))
      try { window.sessionStorage.setItem(key, '1') } catch (_noStorage) { /* 忽略 */ }
      opened.add(key)
      if (ctx.layout && typeof ctx.layout.openRightbar === 'function') ctx.layout.openRightbar(true, false)
    } catch (_notReady) {
      /* 路由或侧栏还没就绪：下一轮再试 */
    }
  }
  tick()
  timer = setInterval(tick, 1200)
  return () => clearInterval(timer)
}

/**
 * 注册正文座位、扩展名实现，以及查看页到输入框的消息桥。
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx) {
  installBridge(ctx)

  try {
    ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
      { name: 'sidebar.right.tab.document', key: ID },
      PdfJumpBody,
    ))
  } catch (error) {
    // 没有文档预览座位时，宿主工具仍然可用。
  }

  const registerDefinition = () => {
    try {
      const previews = typeof ctx.get === 'function' ? ctx.get('documentPreviews') : undefined
      if (!previews || typeof previews.register !== 'function') return false
      previews.register(DEFINITION)
      return true
    } catch (error) {
      return true
    }
  }
  if (!registerDefinition()) {
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (registerDefinition() || tries > 600) clearInterval(timer)
    }, 500)
    try {
      if (typeof ctx.effect === 'function') ctx.effect(() => () => clearInterval(timer))
    } catch (error) {
      // 定时器清理不掉也只是多一个轮询；注册成功后就停。
    }
  }

  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => startAutoOpen(ctx))
    else startAutoOpen(ctx)
  } catch (error) {
    // 没有侧栏服务时只保留原有预览，不影响打开入口。
  }
}
