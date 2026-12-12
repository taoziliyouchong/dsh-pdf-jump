/**
 * AI 取字工具的后端：全书搜索、按页取正文、页数＋书签目录。
 *
 * 两条路都走插件里已经有的 PDF 能力，不另开解析路径：
 * - 搜索走整本正文索引（documentTexts）：第一次建索引落盘，之后每次查询只读文件；
 * - 按页取字走常驻渲染进程（pageLayout）：单页 0.15–0.3 秒，文档只解析一次。
 * 返回给模型的内容按页截断——模型要的是定位与原文，不是整本书。
 */

import { countInText, normalizeQuery, snippetOf } from './search.mjs'
import { documentInfo, documentOutline, documentTexts, pageLayout } from './pdf.mjs'

/** 单页正文最多给多少字。 */
export const PAGE_CHAR_LIMIT = 8000
/** 一次最多取多少页。 */
export const READ_PAGE_LIMIT = 12
/** 搜索最多列多少页命中（命中页更多时继续数总数，只列前面的）。 */
export const SEARCH_PAGE_LIMIT = 20

/**
 * 解析页码参数："12"、"12-18"、"1,3,5-7"（全角逗号、空格分隔也认）。
 * 超范围的页码钳到 [1, total]；反向范围自动交换。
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
      if (out.length >= READ_PAGE_LIMIT) return out
    }
    if (out.length >= READ_PAGE_LIMIT) return out
  }
  return out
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

/**
 * 全书关键词搜索：忽略空白、不区分大小写，和查看页里 Ctrl+F 同一套匹配。
 * @param {string} file PDF 绝对路径
 * @param {string} query 关键词
 * @param {number} [limit] 最多列多少页
 * @returns {Promise<{pages: number, hits: Array<{page: number, count: number, snippet: {before: string, match: string, after: string}|null}>, totalHits: number, matchedPages: number, truncated: boolean}>}
 */
export async function searchPdf(file, query, limit = SEARCH_PAGE_LIMIT) {
  const needle = normalizeQuery(query)
  if (!needle) throw new Error('query 不能为空')
  const texts = await documentTexts(file)
  const hits = []
  let totalHits = 0
  let matchedPages = 0
  for (let i = 0; i < texts.length; i += 1) {
    const text = texts[i] || ''
    const { count, first, end } = countInText(text, needle)
    if (count === 0) continue
    totalHits += count
    matchedPages += 1
    if (hits.length >= limit) continue
    hits.push({ page: i + 1, count, snippet: first >= 0 ? snippetOf(text, first, end, 36) : null })
  }
  return { pages: texts.length, hits, totalHits, matchedPages, truncated: matchedPages > hits.length }
}

/**
 * 按页取正文：逐页向常驻进程要版面，装在内存里拼成正文。
 * @param {string} file PDF 绝对路径
 * @param {number[]} pages 页序列表
 * @returns {Promise<Array<{page: number, text: string}>>}
 */
export async function readPages(file, pages) {
  const out = []
  for (const page of pages) {
    const layout = await pageLayout(file, page)
    const text = layoutToText(layout).slice(0, PAGE_CHAR_LIMIT)
    out.push({ page, text })
  }
  return out
}

/**
 * 文档地图：总页数 + 书签（目录）。没书签只给页数。
 * @param {string} file PDF 绝对路径
 * @param {number} [outlineLimit] 目录最多列多少条
 * @returns {Promise<{pages: number, outline: Array<{t: string, d: number, p: number}>}>}
 */
export async function documentMap(file, outlineLimit = 120) {
  const { pages } = await documentInfo(file)
  let outline = []
  try {
    outline = await documentOutline(file)
  } catch { /* 没书签或解不出目录：地图只给页数 */ }
  return { pages, outline: outline.slice(0, outlineLimit) }
}
