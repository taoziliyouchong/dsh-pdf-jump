/**
 * 页内问答的文档上下文：整本在预算内就给整本，超了按问题相关度选页并标出范围。
 *
 * 为什么不另做抽取：全文索引已经为 Ctrl+F 搜索建好并落盘（pdf.mjs 的 documentTexts），
 * 问答复用同一份即可；这里只负责「给哪些页、给多少」。
 */

const PAGE_MARK = (n) => `[第 ${n} 页]\n`

/**
 * 生成问答用的文档上下文。
 * @param {{texts: string[], question?: string, page?: number, budget?: number}} input
 *   texts 每页正文；page 当前页（1 起）；budget 字符预算。
 * @returns {{text: string, mode: 'full'|'excerpt'|'none', pages: number, total: number}}
 */
export function buildAskContext({ texts, question = '', page = 0, budget = 80000 } = {}) {
  const list = Array.isArray(texts) ? texts.map((t) => (typeof t === 'string' ? t : '')) : []
  const total = list.length
  if (!total) return { text: '', mode: 'none', pages: 0, total: 0 }

  const full = list.map((t, i) => PAGE_MARK(i + 1) + t).join('\n\n')
  if (full.length <= budget) return { text: full, mode: 'full', pages: total, total }

  const clean = (s) => String(s || '').replace(/\s+/g, '').toLowerCase()
  const pageNorm = list.map(clean)
  const questionNorm = clean(question)

  // 中文不切词：按 4～8 字滑窗取候选词，文档出现得太多（太常见）的丢掉。
  const terms = new Set()
  for (let n = 4; n <= 8; n += 2) {
    for (let i = 0; i + n <= questionNorm.length; i += 1) terms.add(questionNorm.slice(i, i + n))
  }
  if (questionNorm.length >= 2 && questionNorm.length < 4) terms.add(questionNorm)
  const df = new Map()
  for (const term of terms) {
    let count = 0
    for (const text of pageNorm) if (text.includes(term)) count += 1
    df.set(term, count)
  }
  const maxDf = Math.max(2, Math.floor(total * 0.4))
  const score = new Array(total).fill(0)
  for (const term of terms) {
    const count = df.get(term) || 0
    if (count <= 0 || count > maxDf) continue
    const weight = Math.min(term.length, 8)
    for (let i = 0; i < total; i += 1) if (pageNorm[i].includes(term)) score[i] += weight
  }

  // 必带：当前页往前三页 + 开头两页（封面/目录/概要通常在前面）。
  const picked = new Set()
  if (page > 0) for (let i = page - 3; i < page; i += 1) if (i >= 0 && i < total) picked.add(i)
  for (let i = 0; i < Math.min(2, total); i += 1) picked.add(i)

  let size = 0
  for (const i of picked) size += list[i].length + PAGE_MARK(i + 1).length
  const order = Array.from({ length: total }, (_, i) => i)
    .sort((a, b) => score[b] - score[a] || a - b)
  for (const i of order) {
    if (picked.has(i)) continue
    const cost = list[i].length + PAGE_MARK(i + 1).length
    if (size + cost > budget) continue
    picked.add(i)
    size += cost
    if (size >= budget * 0.92) break
  }

  const pages = [...picked].sort((a, b) => a - b)
  const text = pages.map((i) => PAGE_MARK(i + 1) + list[i]).join('\n\n')
  return { text, mode: 'excerpt', pages: pages.length, total }
}
