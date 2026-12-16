/**
 * AI 取字工具的后端：多候选词检索、按页/按书签章节读正文、页数＋带印刷页码的书签目录。
 *
 * 两条路都走插件里已经有的 PDF 能力，不另开解析路径：
 * - 搜索、目录标签走整本索引（documentIndex）：第一次建索引落盘，之后查询只读文件；
 * - 按页取字走常驻渲染进程（pageLayout）：单页 0.15–0.3 秒，文档只解析一次。
 * 返回给模型的内容按页截断并显式标明少没少，模型要的是定位、原文与可续读的边界。
 */

import { matchesInNormalized, normalizeQuery, normalizeText, snippetOf } from './search.mjs'
import { documentIndex, documentOutline, pageLayout } from './pdf.mjs'
import { UNKNOWN_PRINTED_PAGE } from './page-label.mjs'

/** 单页正文最多给多少字（超出会在该页上标 truncated 与原始字数）。 */
export const PAGE_CHAR_LIMIT = 8000
/** 一次默认最多取多少页。 */
export const READ_PAGE_LIMIT = 12
/** 一次显式指定 limit 时最多取多少页。 */
export const READ_PAGE_MAX = 50
/** 搜索默认每批列多少命中页。 */
export const SEARCH_PAGE_LIMIT = 20
/** 搜索每批最多列多少命中页。 */
export const SEARCH_PAGE_MAX = 200
/** 每页默认给几段不同命中的摘要。 */
export const SNIPPET_COUNT_DEFAULT = 2
/** 每页最多给几段摘要。 */
export const SNIPPET_COUNT_MAX = 10
/** 单次搜索最多接受几个候选词。 */
export const QUERY_TERM_MAX = 24
/** 摘要命中点前后各取多少字符。 */
const SNIPPET_PAD = 36

function toInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function labelAt(printedPages, page) {
  const value = Array.isArray(printedPages) ? printedPages[page - 1] : ''
  return typeof value === 'string' && value.trim() ? value.trim() : UNKNOWN_PRINTED_PAGE
}

/**
 * 解析页码参数："12"、"12-18"、"1,3,5-7"（全角逗号、空格分隔也认）。
 * 超范围的页码钳到 [1, total]；反向范围自动交换。解析出全部页码，不在这里截断；预算由 planReadPages 管。
 * @param {string} spec 页码描述
 * @param {number} total 总页数；0 表示未知（不钳上界）
 * @returns {number[]} 按输入顺序去重后的页序
 */
export function parsePageSpec(spec, total = 0) {
  const raw = String(spec ?? '').replace(/[，、]/g, ',').trim()
  if (!raw) return []
  const upper = total > 0 ? total : Number.MAX_SAFE_INTEGER
  const out = []
  const seen = new Set()
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    const range = /^(\d+)\s*[-~–至]\s*(\d+)$/.exec(token)
    let from
    let to
    if (range) {
      from = Number(range[1])
      to = Number(range[2])
      if (from > to) [from, to] = [to, from]
    } else if (/^\d+$/.test(token)) {
      from = Number(token)
      to = from
    } else {
      throw new Error(`页码写法看不懂：${token}（用 12 / 12-18 / 1,3,5-7）`)
    }
    if (from > upper) continue
    for (let page = Math.max(1, from); page <= Math.min(upper, to); page += 1) {
      if (seen.has(page)) continue
      seen.add(page)
      out.push(page)
      if (out.length > 10000) throw new Error('一次解析的页码太多：请拆成几段再读')
    }
  }
  return out
}

/**
 * 把页序压成可读的续读参数：排序去重后把连续页并成区间，如 [72,73,109] → "72-73,109"。
 * @param {number[]} pages
 * @returns {string}
 */
export function formatPageSpec(pages) {
  const sorted = [...new Set((Array.isArray(pages) ? pages : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    .sort((a, b) => a - b)
  const parts = []
  for (let i = 0; i < sorted.length;) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1
    parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]))
    i = j + 1
  }
  return parts.join(',')
}

/**
 * 按读页预算分批：返回这一批读哪些页、哪些被留下、下一批从哪继续。
 * @param {number[]} requested 请求的页序（按输入顺序去重）
 * @param {{limit?: number}} [options] limit 为本次最多读多少页
 */
export function planReadPages(requested, options = {}) {
  const list = Array.isArray(requested) ? requested : []
  const limit = toInt(options.limit, READ_PAGE_LIMIT, 1, READ_PAGE_MAX)
  const returnedPages = list.slice(0, limit)
  const omittedPages = list.slice(limit)
  return {
    returnedPages,
    omittedPages,
    hasMore: omittedPages.length > 0,
    nextPages: omittedPages.length ? formatPageSpec(omittedPages) : null,
    limit,
  }
}

/**
 * 解析 query：一个候选词就是旧行为；多个候选用 | 或换行分隔，match 选 any（任一命中）或 all（同页全命中）。
 * 「全角/半角、连字符、下划线、括号」等写法差异由 normalizeQuery 折叠。
 * @param {string|string[]} raw
 * @param {'any'|'all'} [match]
 * @returns {{match: 'any'|'all', terms: Array<{term: string, normalized: string}>}}
 */
export function parseQuerySpec(raw, match = 'any') {
  const relation = String(match ?? 'any').trim().toLowerCase()
  if (relation !== 'any' && relation !== 'all') throw new Error('match 只能是 any（任一命中）或 all（同页全部命中）')
  const source = Array.isArray(raw) ? raw.map(String).join('|') : String(raw ?? '')
  const terms = []
  const seen = new Set()
  for (const part of source.split(/[|｜\r\n]+/)) {
    const term = part.trim()
    if (!term) continue
    const normalized = normalizeQuery(term)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    terms.push({ term, normalized })
  }
  if (terms.length === 0) throw new Error('query 不能为空：候选词至少要有一个有效字符')
  if (terms.length > QUERY_TERM_MAX) throw new Error(`query 的候选词太多（${terms.length} 个），一次最多 ${QUERY_TERM_MAX} 个`)
  return { match: relation, terms }
}

/**
 * 一页版面装回可读正文。
 * 版面里的文字片段带左上角坐标（y 向下增大），同行片段 y 相同：
 * 按 y 分行、行内按 x 排序，片段间距大于约半个字高时补一个空格（英文词间距），
 * 中文片段之间直接相连。
 * @param {{items: Array<{s: string, x: number, y: number, w: number, h: number}>}} layout 版面
 * @returns {string} 按行拼好的正文
 */
export function layoutToText(layout) {
  const items = (layout && Array.isArray(layout.items) ? layout.items : [])
    .filter((item) => item && typeof item.s === 'string' && item.s.length > 0)
  if (items.length === 0) return ''
  const sorted = [...items].sort((a, b) => (a.y - b.y) || (a.x - b.x))
  const lines = []
  let line = []
  let lineY = null
  let lineHeight = 10
  const flush = () => {
    if (line.length === 0) return
    line.sort((a, b) => a.x - b.x)
    let text = ''
    let right = null
    for (const item of line) {
      if (text && right !== null) {
        const gap = item.x - right
        const em = Math.max(item.h || 0, lineHeight) * 0.35
        if (gap > em) text += ' '
      }
      text += item.s
      right = item.x + (item.w || 0)
    }
    lines.push(text)
    line = []
  }
  for (const item of sorted) {
    const height = item.h > 0 ? item.h : lineHeight
    if (lineY === null) {
      lineY = item.y
      lineHeight = height
    } else if (Math.abs(item.y - lineY) > Math.max(1, Math.max(height, lineHeight) * 0.5)) {
      flush()
      lineY = item.y
      lineHeight = height
    }
    line.push(item)
  }
  flush()
  return lines.join('\n').replace(/[ \t\u00a0]+/g, ' ').trim()
}

/** 页面所属章节：书签里阅读顺序中最后一个起始页不晚于本页的条目。 */
function sectionForPage(outline, page, total, printedPages) {
  let active = null
  if (!Array.isArray(outline)) return null
  for (const entry of outline) {
    if (!entry || typeof entry.t !== 'string' || !entry.t.trim()) continue
    const p = Number(entry.p)
    if (Number.isInteger(p) && p > 0 && p <= page && (!total || p <= total)) active = entry
  }
  if (!active) return null
  return {
    title: active.t.trim(),
    level: Number.isInteger(active.d) ? active.d : 0,
    pdfPage: active.p,
    printedPage: labelAt(printedPages, active.p),
  }
}

/**
 * 在已抽好的每页正文上做多候选词检索（纯函数，方便回归）。
 * - any：至少一个候选词出现；all：所有候选词都在同一页出现。
 * - 命中页按 PDF 页序排列；offset/limit 是命中的「页」游标，不是 PDF 页码。
 * - 每页返回最多 snippetCount 段不同摘要：先轮询各候选词，再取该词后续不同位置的命中。
 * - termStats 是每个候选词在全书的命中分布；totalHits/matchedPages 只算最终命中的页。
 * @param {string[]} texts 每页正文
 * @param {{match: 'any'|'all', terms: Array<{term: string, normalized: string}>}} spec
 * @param {{offset?: number, limit?: number, snippetCount?: number, printedPages?: string[], outline?: Array<object>}} [options]
 */
export function searchTexts(texts, spec, options = {}) {
  const list = Array.isArray(texts) ? texts : []
  const total = list.length
  const offset = toInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = toInt(options.limit, SEARCH_PAGE_LIMIT, 1, SEARCH_PAGE_MAX)
  const snippetCount = toInt(options.snippetCount, SNIPPET_COUNT_DEFAULT, 1, SNIPPET_COUNT_MAX)
  const pad = toInt(options.pad, SNIPPET_PAD, 0, 200)
  const printedPages = Array.isArray(options.printedPages) ? options.printedPages : []
  const outline = Array.isArray(options.outline) ? options.outline : []
  const terms = spec.terms
  const positionLimit = Math.min(200, Math.max(20, snippetCount * 4))
  const termStats = terms.map((item) => ({ term: item.term, matchedPages: 0, totalHits: 0 }))
  const records = []
  let grandHits = 0

  for (let i = 0; i < total; i += 1) {
    const text = typeof list[i] === 'string' ? list[i] : ''
    if (!text) continue
    const { norm, offsets } = normalizeText(text)
    if (!norm) continue
    const perTerm = terms.map((item, ti) => {
      const found = matchesInNormalized(norm, offsets, item.normalized, positionLimit)
      if (found.count > 0) {
        termStats[ti].matchedPages += 1
        termStats[ti].totalHits += found.count
      }
      return found
    })
    const qualifies = spec.match === 'all'
      ? perTerm.every((found) => found.count > 0)
      : perTerm.some((found) => found.count > 0)
    if (!qualifies) continue

    let count = 0
    const byTerm = []
    perTerm.forEach((found, ti) => {
      if (found.count > 0) {
        count += found.count
        byTerm.push({ term: terms[ti].term, count: found.count })
      }
    })

    // 每个候选词先各备一队不同的摘要（同词重复上下文去重），再按词轮询取满 snippetCount 段。
    const queues = perTerm.map((found, ti) => {
      const queue = []
      const localSeen = new Set()
      for (const pos of found.positions) {
        const sn = snippetOf(text, pos.start, pos.end, pad)
        const key = `${sn.before}\u0001${sn.match}\u0001${sn.after}`
        if (localSeen.has(key)) continue
        localSeen.add(key)
        queue.push({ term: terms[ti].term, ...sn })
      }
      return queue
    })
    const cursors = queues.map(() => 0)
    const snippets = []
    const seen = new Set()
    while (snippets.length < snippetCount) {
      let progressed = false
      for (let ti = 0; ti < terms.length && snippets.length < snippetCount; ti += 1) {
        while (cursors[ti] < queues[ti].length) {
          const item = queues[ti][cursors[ti]]
          cursors[ti] += 1
          progressed = true
          const key = `${item.before}\u0001${item.match}\u0001${item.after}`
          if (seen.has(key)) continue
          seen.add(key)
          snippets.push(item)
          break
        }
      }
      if (!progressed) break
    }

    const pdfPage = i + 1
    const printedPage = labelAt(printedPages, pdfPage)
    const first = snippets[0] || null
    const record = {
      page: pdfPage,
      pdfPage,
      printedPage,
      count,
      byTerm,
      snippets,
      section: sectionForPage(outline, pdfPage, total, printedPages),
      highlight: first ? first.match : '',
    }
    if (first) {
      record.before = first.before
      record.match = first.match
      record.after = first.after
    }
    records.push(record)
    grandHits += count
  }

  const hits = records.slice(offset, offset + limit)
  const hasMore = offset + hits.length < records.length
  return {
    match: spec.match,
    terms: terms.map((item) => item.term),
    termStats,
    hits,
    matchedPages: records.length,
    totalHits: grandHits,
    offset,
    limit,
    returned: hits.length,
    hasMore,
    nextOffset: hasMore ? offset + hits.length : null,
    truncated: hasMore,
  }
}

/**
 * 全书检索（读缓存索引）。
 * @param {string} file PDF 绝对路径
 * @param {string} query 关键词；多个候选词用 | 或换行分隔
 * @param {{match?: 'any'|'all', offset?: number, limit?: number, snippetCount?: number}|number} [options] 传数字等价于旧接口的 limit
 */
export async function searchPdf(file, query, options = {}) {
  const opts = typeof options === 'number' ? { limit: options } : (options || {})
  const spec = parseQuerySpec(query, opts.match)
  const index = await documentIndex(file)
  let outline = []
  try { outline = await documentOutline(file) } catch { /* 没书签只是没有章节归属 */ }
  const result = searchTexts(index.texts, spec, {
    offset: opts.offset,
    limit: opts.limit,
    snippetCount: opts.snippetCount,
    printedPages: index.printedPages,
    outline,
  })
  return {
    pages: index.pages ?? index.texts.length,
    textPages: index.texts.reduce((n, text) => n + (text && text.trim() ? 1 : 0), 0),
    ...result,
  }
}

/**
 * 按页取正文：逐页向常驻进程要版面，装在内存里拼成正文；同时带 PDF 页序、印刷页码与截断状态。
 * @param {string} file PDF 绝对路径
 * @param {number[]} pages 页序列表
 * @param {{charLimit?: number}} [options] 每页取多少字（默认 PAGE_CHAR_LIMIT）
 * @returns {Promise<Array<{page: number, pdfPage: number, printedPage: string, text: string, totalChars: number, returnedChars: number, truncated: boolean}>>}
 */
export async function readPages(file, pages, options = {}) {
  const charLimit = toInt(options.charLimit, PAGE_CHAR_LIMIT, 1, 40000)
  const index = await documentIndex(file)
  const out = []
  for (const page of pages) {
    const layout = await pageLayout(file, page)
    const full = layoutToText(layout)
    const text = full.slice(0, charLimit)
    out.push({
      page,
      pdfPage: page,
      printedPage: labelAt(index.printedPages, page),
      text,
      totalChars: full.length,
      returnedChars: text.length,
      truncated: full.length > text.length,
    })
  }
  return out
}

/**
 * 文档地图：总页数 + 书签（目录）。每条书签同时给 PDF 页序与页脚印刷页码；默认列全部书签（上限由抽取端控制）。
 * @param {string} file PDF 绝对路径
 * @param {number} [outlineLimit] 目录最多列多少条；默认全部
 * @returns {Promise<{pages: number, outline: Array<{t: string, d: number, p: number, pdfPage: number, printedPage: string}>}>}
 */
export async function documentMap(file, outlineLimit = Infinity) {
  const index = await documentIndex(file)
  let outline = []
  try {
    outline = await documentOutline(file)
  } catch { /* 没书签或解不出目录：地图只给页数 */ }
  return {
    pages: index.pages ?? index.texts.length,
    outline: outline.slice(0, outlineLimit).map((item) => ({
      t: item.t,
      d: item.d,
      p: item.p,
      pdfPage: item.p,
      printedPage: item.p > 0 ? labelAt(index.printedPages, item.p) : UNKNOWN_PRINTED_PAGE,
    })),
  }
}

function normHeading(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
}

function looseHeading(value) {
  return normHeading(value).replace(/[.。．\-_—–:：、]/g, '')
}

/**
 * 按 PDF 书签解析章节 -> PDF 页码区间。编号（如 6.4）按编号层级严格匹配；标题按全等→前缀→包含逐级匹配。
 * 找到多个候选时抛错并带 candidates，不替调用方猜。
 * @param {Array<{t: string, d: number, p: number}>} outline 摊平的书签
 * @param {string} section 书签编号或标题（如 "6.4"、"6.4 EtherCAT轴设置"、"6.4.EtherCAT轴设置"）
 * @param {number} totalPages 全文总页数（作为最后一节的结束页）
 * @param {string[]} [printedPages] 全书印刷页码
 */
export function resolveSection(outline, section, totalPages, printedPages = []) {
  const raw = String(section ?? '').trim()
  if (!raw) throw new Error('section 不能为空：给书签编号或标题')
  const entries = []
  for (let i = 0; i < (Array.isArray(outline) ? outline.length : 0); i += 1) {
    const entry = outline[i]
    if (!entry || typeof entry.t !== 'string' || !entry.t.trim()) continue
    const p = Number(entry.p)
    if (!Number.isInteger(p) || p <= 0) continue
    if (totalPages > 0 && p > totalPages) continue
    entries.push({ e: entry, i })
  }
  if (entries.length === 0) throw new Error('这份 PDF 没有可用的书签章节')
  const clean = raw.normalize('NFKC').replace(/\s+/g, '')
  const numeric = /^(\d+(?:\.\d+)*)\.?$/.exec(clean)
  let matched = []
  if (numeric) {
    const code = numeric[1].replace(/\./g, '\\.')
    const pattern = new RegExp(`^${code}(?=$|[.．、:：]?[^0-9.．])`)
    matched = entries.filter(({ e }) => pattern.test(normHeading(e.t)))
  } else {
    const loose = looseHeading(raw)
    const exact = entries.filter(({ e }) => looseHeading(e.t) === loose)
    const prefix = exact.length ? [] : entries.filter(({ e }) => looseHeading(e.t).startsWith(loose))
    const contain = exact.length || prefix.length ? [] : entries.filter(({ e }) => looseHeading(e.t).includes(loose))
    matched = exact.length ? exact : (prefix.length ? prefix : contain)
  }
  if (matched.length === 0) throw new Error(`书签里没有找到章节「${raw}」：不给 query/pages/section 可看目录，或写更完整的书签标题`)
  if (matched.length > 1) {
    const candidates = matched.slice(0, 10).map(({ e }) => ({ title: e.t, pdfPage: e.p, printedPage: labelAt(printedPages, e.p) }))
    const text = candidates.map((item) => `《${item.title}》（PDF第${item.pdfPage}页）`).join('；')
    const error = new Error(`章节「${raw}」匹配到 ${matched.length} 节，不猜：${text}。请写更完整的标题或编号`)
    error.candidates = candidates
    throw error
  }
  const chosen = matched[0]
  const startPage = chosen.e.p
  let endPage = totalPages > 0 ? totalPages : startPage
  for (let j = chosen.i + 1; j < outline.length; j += 1) {
    const next = outline[j]
    if (!next || typeof next.t !== 'string' || !next.t.trim()) continue
    const p = Number(next.p)
    if (!Number.isInteger(p) || p <= 0) continue
    if (Number.isInteger(next.d) && next.d <= chosen.e.d) {
      endPage = Math.max(startPage, p - 1)
      break
    }
  }
  if (totalPages > 0) endPage = Math.min(endPage, totalPages)
  return {
    title: chosen.e.t.trim(),
    level: Number.isInteger(chosen.e.d) ? chosen.e.d : 0,
    startPage,
    endPage,
    totalPages: endPage - startPage + 1,
    pdfPage: startPage,
    printedPage: labelAt(printedPages, startPage),
  }
}
