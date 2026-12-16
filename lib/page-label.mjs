/**
 * 印刷页码（页脚页码）识别。
 *
 * 优先级：PDF 自带的 PageLabels → 页脚区域里的纯页码文本 → 未知。
 * 页脚识别只认页面最底部、同一基线整行只有一个纯页码的文本；有多处候选、同行另有文字或只有正文数字时一律返回未知。
 */

/** 识别不出的印刷页码统一用这个值，调用方不猜。 */
export const UNKNOWN_PRINTED_PAGE = '未知'

/** 页脚候选区：条目顶边 y（自页面顶向下）至少落在页面高度的这比例以下。 */
const FOOTER_ZONE_RATIO = 0.93

/** 整行就是一个页码的写法（NFKC 之后、去掉空白再匹配）。 */
const PURE_LABEL_PATTERNS = [
  /^(\d{1,4})$/,
  /^[\-–—―−~～](\d{1,4})[\-–—―−~～]$/,
  /^第(\d{1,4})页$/,
  /^page(\d{1,4})$/i,
]

/**
 * 把一行文字识别成纯页码；不是纯页码返回 null。
 * @param {string} raw
 * @returns {string|null}
 */
export function labelFromFooterText(raw) {
  const text = String(raw ?? '').normalize('NFKC').replace(/\s+/g, '')
  if (!text) return null
  for (const pattern of PURE_LABEL_PATTERNS) {
    const hit = pattern.exec(text)
    if (hit) return hit[1]
  }
  return null
}

/**
 * 从一页带坐标的文字片段里识别页脚页码。只在最底部区域找，并且只接受唯一一个纯页码段所在的整行。
 * @param {Array<{s?: string, x?: number, y?: number, w?: number, h?: number}>} items 左上角为原点的视口坐标（y 向下）
 * @param {number} pageHeight 页面高度（与 items 同一坐标系）
 * @returns {string|null}
 */
export function detectFooterLabel(items, pageHeight) {
  const height = Number(pageHeight)
  if (!Array.isArray(items) || !(height > 0)) return null
  const bottom = items
    .filter((item) => item && typeof item.s === 'string' && item.s.trim()
      && Number.isFinite(item.x) && Number.isFinite(item.y)
      && item.y >= height * FOOTER_ZONE_RATIO && item.y <= height * 1.05)
    .slice()
    .sort((a, b) => (a.y - b.y) || (a.x - b.x))
  if (bottom.length === 0) return null

  // 同一基线的片段归成一行。
  const lines = []
  for (const item of bottom) {
    const itemHeight = Number.isFinite(item.h) && item.h > 0 ? item.h : 12
    const last = lines[lines.length - 1]
    if (last && Math.abs(item.y - last.y) <= Math.max(1.5, Math.min(itemHeight, last.h) * 0.45)) {
      last.items.push(item)
    } else {
      lines.push({ y: item.y, h: itemHeight, items: [item] })
    }
  }

  const labels = []
  for (const line of lines) {
    const ordered = line.items.slice().sort((a, b) => a.x - b.x)
    // 同一行里隔得远的片段是左右分栏（如表格末行、左边页码右边其它数字），不算纯页码行。
    // 页码被 PDF 拆成「-」「66」「-」这类相邻片段时间距很小，仍算同一段。
    const groups = []
    let current = ''
    let right = null
    for (const item of ordered) {
      if (right !== null) {
        const gap = item.x - right
        const itemHeight = Number.isFinite(item.h) && item.h > 0 ? item.h : line.h
        if (gap > Math.max(12, Math.max(itemHeight, line.h) * 1.5)) {
          groups.push(current)
          current = ''
        }
      }
      current += item.s
      right = item.x + (Number.isFinite(item.w) && item.w > 0 ? item.w : 0)
    }
    groups.push(current)
    if (groups.length !== 1) continue
    const label = labelFromFooterText(groups[0])
    if (label !== null) labels.push(label)
  }
  return labels.length === 1 ? labels[0] : null
}

/**
 * 指定页的印刷页码与来源：PageLabels 优先，其次页脚识别，否则未知。
 * @param {{pageLabels?: string[]|null, pageIndex: number, items?: Array<object>, pageHeight?: number}} input
 *   pageIndex 从 1 起；pageLabels 是整本的标签数组。
 * @returns {{printedPage: string, source: 'page-labels'|'footer'|'unknown'}}
 */
export function pickPrintedPage({ pageLabels = null, pageIndex, items = [], pageHeight = 0 } = {}) {
  if (Array.isArray(pageLabels)) {
    const raw = pageLabels[pageIndex - 1]
    const value = raw === null || raw === undefined ? '' : String(raw).trim()
    if (value) return { printedPage: value, source: 'page-labels' }
  }
  const footer = detectFooterLabel(items, pageHeight)
  if (footer !== null) return { printedPage: footer, source: 'footer' }
  return { printedPage: UNKNOWN_PRINTED_PAGE, source: 'unknown' }
}
