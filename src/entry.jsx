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

/** 文档正文这条路：座位直接给了本会话的输入动作。 */
function viaActions(inputActions, body, summary) {
  if (!inputActions || typeof inputActions.insertQuote !== 'function') return false
  try {
    if (!inputActions.insertQuote(body, summary)) return false
    try { inputActions.focus?.() } catch { /* 焦点抢不到不影响内容已插入 */ }
    return true
  } catch {
    return false
  }
}

/** 浏览器标签这条路：按查看页地址里带的会话 id 找那个会话的输入框。 */
function viaSession(sessionId, body, summary) {
  if (!sessionId || !rootContext) return false
  try {
    const sessions = rootContext.get?.('sessions')
    const scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
    const conversation = scope && typeof scope.get === 'function' ? scope.get('conversation') : undefined
    const resolver = conversation && conversation.input
    if (!resolver || typeof resolver.for !== 'function') return false
    const input = resolver.for(scope)
    if (!input || typeof input.insertQuote !== 'function') return false
    if (!input.insertQuote(body, summary)) return false
    try { input.focus?.() } catch { /* 焦点抢不到不影响内容已插入 */ }
    return true
  } catch {
    return false
  }
}

/** 一条引用：先走本会话的输入动作，再退回会话服务。 */
function deliver(mount, data, text) {
  const summary = quoteSummary(data, text)
  const body = quoteText(data, text)
  if (mount && viaActions(mount.actions(), body, summary)) return true
  const sessionId = (mount && mount.sessionId()) || (typeof data.session === 'string' ? data.session : '')
  return viaSession(sessionId, body, summary)
}

/** 查看页 -> 输入框；无论成没成都回一条回执，查看页据此提示。 */
function onMessage(event) {
  if (!isViewerOrigin(event.origin)) return
  const data = event.data
  if (!data || data.source !== VIEWER_SOURCE || data.kind !== 'quote') return
  if (typeof data.text !== 'string' || data.text.trim() === '') return
  const ok = deliver(mountFor(event.source), data, data.text)
  try {
    event.source?.postMessage({ source: HOST_SOURCE, kind: 'quote-ack', ok }, '*')
  } catch { /* 页面已经关了 */ }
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
  window.__dshPdfJumpBridge = { dispose: () => window.removeEventListener('message', listener) }
}

/**
 * 文档正文：等文件元数据给出绝对路径，再用 iframe 装本地查看页。
 * @param props - 文档正文座位注入的 props（含 useResource / resourceAddress / sessionId / inputActions）。
 */
function PdfJumpBody(props) {
  const meta = props.useResource(props.resourceAddress)
  const absolutePath = meta && meta.value ? meta.value.absolutePath : undefined
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const frameRef = useRef(null)
  // 座位给的 sessionId / inputActions 每轮渲染都可能换新对象，用 ref 留给监听器读最新的。
  const latest = useRef({ sessionId, inputActions: props.inputActions })
  latest.current = { sessionId, inputActions: props.inputActions }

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
  loading: 'bytes-complete',
  wrap: false,
}

/** 需要的客户端服务：只声明座位；documentPreviews 用 ctx.get 探测，旧版本可降级。 */
export const inject = ['slots']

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
}
