/**
 * 类型：工具；解决：侧栏 iframe 不渲染 PDF，手册要按页翻、按页跳；
 * 作用：本地把页面渲成图，给出带翻页 / 跳页 / 整本浏览的网页地址（页码按 PDF 页序）。
 *
 * 不 import 任何 DSH 包：工具定义按 ctx.tools.register 的形状直接写，换 DSH 版本不受影响。
 */

import { basename, resolve } from 'node:path'

import { resolvePdf } from './lib/resolve.mjs'
import { createViewer, registerFile, drainQuotes, rememberViewState } from './lib/server.mjs'
import { documentInfo } from './lib/pdf.mjs'
import { documentMap, parsePageSpec, readPages, searchPdf } from './lib/text-tools.mjs'

/** Cordis 插件名。 */
export const name = 'dsh-pdf-jump'
/** 报错尾行：插件出问题时，使用者第一眼看的就是错误文本。 */
const FEEDBACK_HINT = '遇到问题：加 QQ 号 2171960697，或开 Issue https://github.com/taoziliyouchong/dsh-pdf-jump/issues'
/** 需要的服务：工具注册表 + 系统提示（让模型知道什么时候该用它）+ 命令注册表（/pdf）。 */
export const inject = ['tools', 'systemPrompt', 'commands']

/**
 * 每轮都在模型上下文里的使用说明。工具描述只在工具列表里出现一次，
 * 这段公告把「什么时候用 / 什么时候不用」说清楚，保证模型选得对。
 */
const GUIDANCE = [
  '本机装了 dsh-pdf-jump（在侧栏里看 PDF；另有一个 pdf-text 工具查正文）：',
  '- 硬规则：凡是跟 PDF 有关的答复——打开、翻页、读手册某章、按页查内容、提取文字、比对字体——先把页码定位准（查内容用 pdf-text），再调 pdf-view 打开相关页，并把页链接给用户。只贴文字、只渲染图片、只给摘录，都算没做完。',
  '- 默认用 pdf-view（单页跳转模式）：带页码打开，页面带「上一页/下一页/跳页码/整本浏览」。用户只说「打开/看一眼某本 PDF」「打开第 N 页」也一律用它。',
  '- 用户要在手册里自己找某个词：pdf-view 打开的页面里按 Ctrl+F（或点工具栏「搜索」）就能全篇搜，命中列页码与上下文、回车跳下一处；这条是用户自己的入口，照常保留，不用让模型代搜。',
  '- 你自己查内容：调 pdf-text（一次调用返回命中页＋上下文；读某几页用它的 pages 参数），拿页码再用 pdf-view 跳到该页；dsh-pdf 的 pdf_extract_text 只留给要坐标或 pdf-text 取不到字的时候。',
  '- 放大后按住滚轮（中键）拖动就能平移画面，上下左右都跟手；左键仍然是选字。用户说「拖不动 / 移不了视野」时，先确认他按的是不是滚轮键。',
  '- 用户在查看页里选一段正文，会浮出「引用」「复制」「问答」：点「引用」把这段文字连同文件名、页码放进提示词输入框（输入框里是一条引用块，发出后你在消息里直接看到这段内容与出处）；点「问答」在 PDF 页面右下角弹出一个页内面板，输入问题回车（留空＝解释这段内容），答案直接流在面板里，可以继续追问；不建会话、不进主对话、不跳窗口。右键菜单同样有「引用选中到输入框」「问答选中内容」「引用本页文字到输入框」。用户说「我引用了这一段」「我在旁边问答了」时，分别指这两件事。',
  '- 还不知道页码时：先用 pdf-text 搜关键词拿到页码与上下文，再立刻用 pdf-view 跳到该页；同一份文件的第二次查询走缓存，不再建索引。',
  '- 用户说「放到对应的页」「给我看第 N 页」时：必须给 pdf-view 的页链接，不许用图片或摘录替代。',
  '- pdf-open 只在明确要求「原生预览、不生成图片、最快」时才用，不作为默认。',
  '- 取页码与正文一律先走 pdf-text；dsh-pdf 的 pdf_info 只用于元数据、页面尺寸、字体内嵌，pdf_extract_text 只用于要坐标（withPosition）或 pdf-text 拿不到文字时；取完仍要给 pdf-view 页链接。',
  '- 不要绕过这两个工具自己用 sidebar_open 打开 PDF 文件：那样没有跳页、没有整本浏览。pdf-open 会自己调 sidebar_open 用原生预览打开——本会话没有 sidebar_open（第三方侧栏插件没装、或它的「模型打开侧栏」开关没开）时，它会回落到 pdf-view 的渲染查看器并给一个可点的链接。',
  '- 两个工具都返回本机路径或本地 url：不要把裸路径/裸 url 贴给用户，用「📄 文件名」做链接文字。pdf-view 的 url 要 sidebar_open 打开才落到侧栏；没有 sidebar_open 时直接在回复里给可点的链接。',
  '- 只给了文件名片段、不知道路径时直接传进去：先按会话工作目录找，再按片段搜。',
  '- 用户说「点了链接没反应 / 打不开」时，说明是侧栏浏览器默认拦截本机地址：建议把「网页链接默认打开方式」改成默认浏览器，或把 127.0.0.1:<端口> 加进侧栏设置里的本机地址白名单。',
  '- 旧对话里的 url 在服务空闲退出后会失效，不要复用；每次重新调用取新地址。',
].join('\n')

const parameters = {
  type: 'object',
  properties: {
    file: { type: 'string', description: 'PDF 绝对/相对路径，或文件名片段（如 "VFD-EL-W 手册"）' },
    page: { type: 'number', description: 'PDF 页序（从 1 开始），不是页脚印的印刷页码' },
    cwd: { type: 'string', description: '搜索根目录；默认用当前会话的工作目录' },
  },
  required: ['file', 'page'],
}

/** 会话 → 最近一次 pdf-view 打开的 PDF；客户端轮询后自动落到侧栏。 */
const openNotices = new Map()

/**
 * 记一次待自动打开的 PDF。
 * 同时把这一页写进查看状态：文档预览打开时按文件恢复页码，侧栏就直接落在这里。
 * @param {string} sessionId - 会话 id。
 * @param {string} file - PDF 绝对路径。
 * @param {number} page - 页序。
 * @returns {void}
 */
function rememberOpen(sessionId, file, page) {
  if (!sessionId || !file) return
  openNotices.set(sessionId, { file, page, stamp: Date.now() })
  const target = Math.max(1, Math.round(Number(page) || 1))
  try {
    rememberViewState(registerFile(file), 'single', target)
  } catch {
    // 写不进状态就只自动打开文件，页码不跟过去。
  }
}

const output = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      url: { type: 'string' },
      file: { type: 'string' },
      page: { type: 'number' },
    },
    required: ['ok', 'url', 'file', 'page'],
  },
  render: (_args, value) => [{
    type: 'text',
    text: `[📄 ${basename(value.file)} · 第 ${value.page} 页](<${value.url}>)`,
  }],
}

/** 当前会话的工作目录；取不到时退回进程目录。 */
async function sessionCwd(ctx, exec) {
  try {
    const workingDirectory = ctx.get?.('workingDirectory')
    if (workingDirectory && exec?.agent) {
      // ensure() 按 Agent 取会话目录（get() 要的是 Session 对象，工具上下文只有 Agent）。
      return await workingDirectory.ensure(exec.agent, exec?.signal)
    }
    if (workingDirectory?.defaultDirectory) return workingDirectory.defaultDirectory
  } catch { /* 服务不可用或目录已被删除，用进程目录 */ }
  return process.cwd()
}

/**
 * 当前会话 id：查看页把它带在地址里，客户端半边据此把「引用」送回这个会话的输入框。
 * 取不到就不带，页面照常能看，只是引用会回落到文档页自己的会话。
 * @param {object} agent 工具 / 命令拿到的 Agent
 * @returns {string} 会话 id，或空串
 */
function agentSessionId(agent) {
  try {
    const id = agent?.session?.id
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/** 把会话 id 拼成查看页的查询串（没有就空串）。 */
function sessionQuery(sessionId) {
  return sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''
}

/** 页内问答的系统提示：依据选中文字与随附文档内容回答，不知道就说不知道。 */
const ASK_SYSTEM = '你在帮用户读 PDF。用户会给出选中的文字，可能还附上整本文档或与问题相关的页（带页码标记）。优先依据这些内容回答，能标出依据页码就标；内容里没有的信息就说不知道，不编造。回答简洁、直接、可操作，默认用中文。'

/** 把过长的文本截断，避免一次问答把整页塞满上下文。 */
function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) + '\n…（已截断）' : text
}

/**
 * 页内问答的模型消息：出处 + 文档内容（整本或相关页）+ 选中原文 +（可选）之前的问答 + 这次的问题。
 * 追问不建会话，历史直接铺在用户消息里，一次请求就够。
 * @param {{ text: string, question: string, page: number, file: string, name: string, context?: string, contextMode?: string, contextPages?: number, contextTotal?: number, history?: Array<{q: string, a: string}> }} payload
 * @returns {Array<{role: 'user', content: Array<{type: 'text', text: string}>}>}
 */
export function buildAskMessages(payload) {
  const page = Math.max(0, Math.round(Number(payload.page) || 0))
  const name = typeof payload.name === 'string' && payload.name ? payload.name : 'PDF'
  const file = typeof payload.file === 'string' ? payload.file : ''
  const where = page > 0 ? `第 ${page} 页` : ''
  const source = file ? `📄 ${name}${where ? ' · ' + where : ''}（${file}）` : `📄 ${name}${where ? ' · ' + where : ''}`
  const history = Array.isArray(payload.history) ? payload.history.slice(-6) : []
  const turns = history
    .filter(item => item && typeof item.q === 'string' && typeof item.a === 'string')
    .map(item => `问：${clip(item.q, 2000)}\n答：${clip(item.a, 4000)}`)
  const question = (typeof payload.question === 'string' && payload.question.trim()) || '解释这段内容'
  const context = typeof payload.context === 'string' ? payload.context : ''
  const total = Math.max(0, Math.round(Number(payload.contextTotal) || 0))
  const pages = Math.max(0, Math.round(Number(payload.contextPages) || 0))
  const parts = [`出处：${source}`]
  if (context) {
    const label = payload.contextMode === 'excerpt'
      ? `文档内容（全书 ${total || pages} 页；这里按相关度给了 ${pages} 页）：`
      : `文档内容（全书 ${total || pages} 页）：`
    parts.push(label + '\n' + clip(context, 140000))
  }
  parts.push(`选中的内容：\n${clip(payload.text, 20000)}`)
  if (turns.length) parts.push(`之前的问答：\n${turns.join('\n\n')}`)
  parts.push(`用户的问题：${question}`)
  return [{ role: 'user', content: [{ type: 'text', text: parts.join('\n\n') }] }]
}

/**
 * 页内问答：直接调当前会话用的模型，按增量吐文本。
 * 不建会话、不落盘；模型取当前会话的，取不到用默认模型。
 * @param {object} ctx - 宿主插件上下文。
 * @param {object} payload - 选中原文、问题与追问历史。
 * @param {AbortSignal} [signal] - 客户端关闭面板时取消。
 * @returns {AsyncGenerator<{type: 'delta', text: string} | {type: 'done'} | {type: 'error', message: string}>}
 */
export async function* streamAsk(ctx, payload, signal) {
  const text = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (!text) {
    yield { type: 'error', message: '没有选中文字' }
    return
  }
  const agent = payload.sessionId ? ctx.get?.('agents')?.get?.(payload.sessionId) : undefined
  let provider = agent?.options?.provider
  let model = agent?.options?.model
  let reasoningEffort = agent?.options?.reasoningEffort
  if (!provider || !model) {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    provider = provider || selection?.provider
    model = model || selection?.model
    reasoningEffort = reasoningEffort || selection?.reasoningEffort
  }
  if (!provider || !model) {
    yield { type: 'error', message: '没有可用模型：先在设置里选一个模型，再点「问答」' }
    return
  }
  const llm = ctx.get?.('llm')
  if (!llm || typeof llm.stream !== 'function') {
    yield { type: 'error', message: 'LLM 服务没起来：重启 DSH 再试' }
    return
  }
  try {
    const stream = llm.stream({
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      system: ASK_SYSTEM,
      messages: buildAskMessages(payload),
      ...(signal ? { signal } : {}),
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
        yield { type: 'delta', text: chunk.text }
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason && (reason.kind === 'error' || reason.kind === 'aborted')) {
          if (signal?.aborted) return
          const message = reason.failure?.message || (reason.kind === 'aborted' ? '问答被中断了' : '模型调用失败')
          yield { type: 'error', message: '问答没成功：' + message }
          return
        }
        yield { type: 'done' }
        return
      }
    }
    yield { type: 'done' }
  } catch (error) {
    if (signal?.aborted) return
    yield { type: 'error', message: '问答没成功：' + (error && error.message ? error.message : String(error)) }
  }
}

/**
 * 把「哪一页、哪种模式」拼成查看页地址：侧栏文档预览重开会话时按这个恢复。
 * @param {{port: number, id: string, page: number, mode: string, session: string, restore?: boolean}} target
 * @returns {string} 302 的目标地址
 */
export function viewerLocation({ port, id, page, mode, session, restore }) {
  const requested = Math.max(1, Math.round(Number(page) || 1))
  const query = []
  if (session) query.push('session=' + encodeURIComponent(session))
  if (restore) query.push('restore=1')
  const qs = query.length ? '?' + query.join('&') : ''
  if (mode === 'book') {
    return `http://127.0.0.1:${port}/d/${id}${qs}#p${requested}`
  }
  return `http://127.0.0.1:${port}/v/${id}/${requested}?fast=1${query.length ? '&' + query.join('&') : ''}`
}

export function apply(ctx, config = {}) {
  const viewer = createViewer({
    port: config.port,
    scale: config.scale,
    idleMinutes: config.idleMinutes,
    prefetch: config.prefetch,
    prefetchWindow: config.prefetchWindow,
    // 查看页点「问答」时由这里直接调模型，把增量流回页面；不建会话。
    askStream: (payload, signal) => streamAsk(ctx, payload, signal),
  })
  const extraRoots = Array.isArray(config.roots) ? config.roots.map(String) : []

  let starting = null
  const ensureViewer = () => {
    // start() 自己会复用已在跑的服务；服务因空闲退出后再次调用会重新拉起。
    if (!starting) starting = viewer.start().finally(() => { starting = null })
    return starting
  }

  ctx.effect?.(() => () => { viewer.stop().catch(() => {}) })

  // 插件加载就把服务起起来。DSH 重启后还是同一个默认端口、同一份路径注册表，
  // 旧对话里的 /v、/d 链接可以直接重新打开；端口被占用时工具调用会再试。
  viewer.start().catch(() => {})

  // 侧栏文档预览里的 PDF 由客户端半边换成 iframe；iframe 用这个同源入口
  // 拿到本地查看页地址（127.0.0.1 的端口只有宿主知道，客户端不能硬编码）。
  // webServer 不是每个宿主都有：拿不到就跳过，工具本身照常可用。
  let previewRouteDispose = null
  const registerPreviewRoute = () => {
    try {
      const webServer = ctx.get?.('webServer')
      if (!webServer || typeof webServer.register !== 'function') return false
      previewRouteDispose = webServer.register({
        kind: 'prefix',
        path: '/dsh-pdf-jump',
        handler: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://dsh.internal')
          // 独立标签里的查看页投递的引用：客户端轮询这里取走再插进输入框。
          if (url.pathname === '/dsh-pdf-jump/pending') {
            const session = String(url.searchParams.get('session') || '').trim()
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ items: drainQuotes(session) }))
            return
          }
          if (url.pathname === '/dsh-pdf-jump/auto-open') {
            const session = String(url.searchParams.get('session') || '').trim()
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ ok: true, item: openNotices.get(session) || null }))
            return
          }
          if (url.pathname !== '/dsh-pdf-jump/view') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('not found')
            return
          }
          try {
            const target = String(url.searchParams.get('path') || '')
            const pdf = resolvePdf(target, process.cwd(), extraRoots)
            const port = await ensureViewer()
            const requested = Math.max(1, Math.round(Number(url.searchParams.get('page')) || 1))
            const mode = url.searchParams.get('mode') === 'book' ? 'book' : 'single'
            const id = registerFile(pdf)
            const session = String(url.searchParams.get('session') || '').trim()
            // 不在这里等页数：先把外壳和页图给出去，页数由页面自己补（/n/<id>）。
            res.writeHead(302, {
              Location: viewerLocation({ port, id, page: requested, mode, session, restore: true }),
              'Cache-Control': 'no-store',
            })
            res.end()
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end(message)
          }
        },
      })
      return true
    } catch (error) {
      console.warn(`[dsh-pdf-jump] 未注册侧栏预览入口：${error.message}`)
      return true
    }
  }
  if (!registerPreviewRoute()) {
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (registerPreviewRoute() || tries > 600) clearInterval(timer)
    }, 500)
    ctx.effect?.(() => () => {
      clearInterval(timer)
      if (previewRouteDispose) previewRouteDispose()
    })
  } else {
    ctx.effect?.(() => () => { if (previewRouteDispose) previewRouteDispose() })
  }

  const hasTool = (name) => {
    try {
      return typeof ctx.tools.get === 'function' && ctx.tools.get(name) !== undefined
    } catch {
      return false
    }
  }

  if (!hasTool('pdf-view')) {
    try {
      ctx.tools.register({
        name: 'pdf-view',
        description:
          '在侧栏里看本地 PDF（默认入口）：单页跳转模式，页面带「上一页/下一页/跳页码/整本浏览」，'
          + '页面里按 Ctrl+F 可全篇搜索（命中列页码与上下文、回车跳下一处，整本浏览页同样支持）；正文可拖选，选中后浮出「引用」「复制」「问答」（引用＝把这段文字连文件名、页码放进提示词输入框；问答＝在页面右下角弹面板直接问这段内容，不建会话），右键菜单有引用选中／问答选中内容／引用本页文字／复制／全选；按住滚轮（中键）拖动可平移画面；Ctrl+滚轮可缩放。'
          + '打开某本 PDF、翻到第 N 页、整本浏览都用它。pdf-open 只在明确要原生预览时用；要搜内容、找关键词、读某页原文用同插件的 pdf-text（一次调用返回命中页与上下文，读某几页用它的 pages）。'
          + '本地服务把该页渲染成图，返回带「上一页/下一页/跳页码/整本浏览」的侧栏网页地址。'
          + 'file 给 PDF 路径或文件名片段（相对路径按会话工作目录解析），page 给 PDF 页序（从 1 开始，不从页脚推断印刷页码）。'
          + '返回 url：有 sidebar_open 就交给它打开；不要把裸 url 贴给用户。首次调用自动拉起本地服务（只绑 127.0.0.1）。',
        parameters,
        output,
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const cwd = args.cwd ? resolve(String(args.cwd)) : await sessionCwd(ctx, exec)
          const pdf = resolvePdf(args.file, cwd, extraRoots)
          const port = await ensureViewer()
          const requested = Math.max(1, Math.round(Number(args.page) || 1))
          // 超出总页数时钳到最后一页——和查看器里显示的一致，返回文案不报一个看不到的页码。
          const total = await viewer.pageCount(pdf).catch(() => 0)
          const page = total > 0 ? Math.min(total, requested) : requested
          const id = registerFile(pdf)
          // 工具一返回就在后台把这一页和附近几页渲进缓存，用户点开时直接取图。
          if (config.prefetch !== false) viewer.prefetch(pdf, page)
          const url = `http://127.0.0.1:${port}/v/${id}/${page}${sessionQuery(agentSessionId(exec?.agent))}`
          rememberOpen(agentSessionId(exec?.agent), pdf, page)
          return { ok: true, url, file: pdf, page }
        },
      })
    } catch (err) {
      console.warn(`[dsh-pdf-jump] 未注册 pdf-view：${err.message}`)
    }
  }

  if (!hasTool('pdf-text')) {
    try {
      ctx.tools.register({
        name: 'pdf-text',
        description:
          '直接读本地 PDF 的文字，不渲染图片：给 query 全书搜索，一次返回命中页与上下文；给 pages 读那几页正文（12 / 12-18 / 1,3,5-7）；都不给返回页数与书签目录。'
          + '走插件已建好的全文索引与常驻渲染进程，同一文件第二次查询毫秒级，比 pdf_extract_text 全篇提取快。'
          + '查手册内容、找某个词在哪页、读某页原文时先用它；要坐标、字体或元数据再用 dsh-pdf 的工具。',
        parameters: {
          type: 'object',
          properties: {
            file: { type: 'string', description: 'PDF 绝对/相对路径，或文件名片段（如 "VFD-EL-W 手册"）' },
            query: { type: 'string', description: '关键词（忽略空白、不区分大小写）；给了就搜全书' },
            pages: { type: 'string', description: '页码：12 / 12-18 / 1,3,5-7，一次最多 12 页；给了就取这几页正文' },
            cwd: { type: 'string', description: '搜索根目录；默认用当前会话的工作目录' },
          },
          required: ['file'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              file: { type: 'string' },
              mode: { type: 'string' },
              total: { type: 'number' },
              query: { type: 'string' },
              hits: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    page: { type: 'number' },
                    count: { type: 'number' },
                    before: { type: 'string' },
                    match: { type: 'string' },
                    after: { type: 'string' },
                  },
                },
              },
              matchedPages: { type: 'number' },
              totalHits: { type: 'number' },
              truncated: { type: 'boolean' },
              text: {
                type: 'array',
                items: { type: 'object', properties: { page: { type: 'number' }, text: { type: 'string' } } },
              },
              outline: {
                type: 'array',
                items: { type: 'object', properties: { t: { type: 'string' }, d: { type: 'number' }, p: { type: 'number' } } },
              },
              url: { type: 'string' },
              note: { type: 'string' },
              error: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => {
            if (value.error) return [{ type: 'text', text: 'error: ' + value.error }]
            const lines = [`📄 ${basename(value.file)} · 共 ${value.total} 页`]
            if (value.mode === 'search') {
              lines.push(`「${value.query}」命中 ${value.matchedPages} 页 / ${value.totalHits} 处${value.truncated ? `（只列前 ${value.hits.length} 页）` : ''}`)
              for (const hit of value.hits || []) {
                const context = [hit.before, hit.match, hit.after].filter(Boolean).join('')
                lines.push(`第 ${hit.page} 页（${hit.count} 处）：${context}`)
              }
            } else if (value.mode === 'read') {
              lines.push(`第 ${(value.text || []).map((item) => item.page).join(', ')} 页`)
              for (const item of value.text || []) {
                lines.push(`========== 第 ${item.page} 页 ==========\n${item.text || '（这一页没有文字层）'}`)
              }
            } else {
              lines.push(value.outline && value.outline.length ? '目录：' : '（这份 PDF 没有书签目录）')
              for (const item of value.outline || []) {
                lines.push(`${'  '.repeat(Math.max(0, item.d || 0))}${item.t} — 第 ${item.p} 页`)
              }
            }
            if (value.note) lines.push(value.note)
            return [{ type: 'text', text: lines.join('\n') }]
          },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          try {
            const cwd = args.cwd ? resolve(String(args.cwd)) : await sessionCwd(ctx, exec)
            const file = resolvePdf(args.file, cwd, extraRoots)
            const query = typeof args.query === 'string' ? args.query.trim() : ''
            const pagesSpec = typeof args.pages === 'string' ? args.pages.trim() : ''
            const { pages: total } = await documentInfo(file)
            // 结果带一个 pdf-view 页链接：模型拿页码跳页只花一次调用。
            const link = async (page) => {
              try {
                const port = await ensureViewer()
                return `http://127.0.0.1:${port}/v/${registerFile(file)}/${page}`
              } catch { return '' }
            }
            if (!query && !pagesSpec) {
              const map = await documentMap(file)
              const url = await link(1)
              return { ok: true, file, mode: 'map', total: map.pages, outline: map.outline, ...(url ? { url } : {}) }
            }
            if (pagesSpec) {
              const pages = parsePageSpec(pagesSpec, total)
              if (pages.length === 0) return { ok: false, error: `页码超出范围：这份 PDF 共 ${total} 页` }
              const text = await readPages(file, pages)
              const url = await link(pages[0])
              const blank = text.every((item) => !item.text.trim())
              return {
                ok: true, file, mode: 'read', total, text,
                ...(url ? { url } : {}),
                ...(blank ? { note: '这几页没有文字层，可能是扫描件：用 pdf-view 打开看页面图。' } : {}),
              }
            }
            const result = await searchPdf(file, query)
            if (result.matchedPages === 0) {
              return {
                ok: true, file, mode: 'search', total: result.pages, query,
                hits: [], matchedPages: 0, totalHits: 0, truncated: false,
                note: '没有命中：换更短的词，或换同义词再搜。',
              }
            }
            const hits = result.hits.map((hit) => ({
              page: hit.page,
              count: hit.count,
              ...(hit.snippet ? { before: hit.snippet.before, match: hit.snippet.match, after: hit.snippet.after } : {}),
            }))
            const url = await link(hits[0].page)
            return {
              ok: true, file, mode: 'search', total: result.pages, query,
              hits, matchedPages: result.matchedPages, totalHits: result.totalHits, truncated: result.truncated,
              ...(url ? { url } : {}),
            }
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
      })
    } catch (err) {
      console.warn(`[dsh-pdf-jump] 未注册 pdf-text：${err.message}`)
    }
  }

  // 常驻说明：描述两个工具的分工；没有 systemPrompt 服务时静默跳过。
  const systemPrompt = ctx.get?.('systemPrompt')
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    ctx.effect?.(
      () => systemPrompt.section({ name: 'plugin:dsh-pdf-jump', order: 161, text: GUIDANCE }),
      'dsh-pdf-jump: guidance',
    )
  }

  // 命令层：完全不经过模型判断，用户输入 /pdf 就一定走这两个工具。
  try {
    const commands = ctx.commands ?? ctx.get?.('commands')
    if (commands && typeof commands.register === 'function') {
      commands.register({
        name: 'pdf',
        description: '在侧栏打开 PDF（参数：<路径或文件名片段> [页码]）；默认走 pdf-view 单页跳转模式，页码省略时从第 1 页起',
        input: { hint: '<PDF 路径或文件名片段> [页码]' },
        handler: async ({ rawInput, agent }) => {
          try {
            const raw = String(rawInput ?? '').trim()
            if (!raw) return { kind: 'error', text: '用法：/pdf <PDF 路径或文件名片段> [页码]' }
            const matched = raw.match(/^(.*?)\s+(\d+)$/)
            const target = matched ? matched[1].trim() : raw
            const requested = matched ? Math.max(1, Math.round(Number(matched[2]))) : 1
            const pdf = resolvePdf(target, process.cwd(), extraRoots)
            const port = await ensureViewer()
            const total = await viewer.pageCount(pdf).catch(() => 0)
            const page = total > 0 ? Math.min(total, requested) : requested
            const id = registerFile(pdf)
            if (config.prefetch !== false) viewer.prefetch(pdf, page)
            rememberOpen(agentSessionId(agent), pdf, page)
            return { kind: 'success', text: `[📄 ${basename(pdf)} · 第 ${page} 页](<http://127.0.0.1:${port}/v/${id}/${page}${sessionQuery(agentSessionId(agent))}>)` }
          } catch (error) {
            return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
          }
        },
      })
    }
  } catch (err) {
    console.warn(`[dsh-pdf-jump] 未注册 /pdf 命令：${err.message}`)
  }
}
