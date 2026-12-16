#!/usr/bin/env node
/**
 * 一次性全文抽取：把每页的文字、印刷页码按行吐给宿主，宿主攒成索引文件（搜索与目录用）。
 *
 * 单独一个进程、不是常驻：建索引要把全书逐页读一遍（几百页 3–8 秒），
 * 放进常驻渲染进程会把翻页请求一起堵住；一次性进程跑完就退出，互不干扰。
 *
 * 用法：node text-child.mjs --file <pdf>
 * 输出（stdout 每行一条）：{"page":12,"total":522,"text":"…","printedPage":"11","printedPageSource":"footer"}
 * printedPage 取 PDF 的 PageLabels；没有或该页为空时只看页面底部区域，识别不出为「未知」。
 * 出错：stderr 写原因、退出码 1。
 */
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { loadSourceBytes } from './remote.mjs'
import { pickPrintedPage } from './page-label.mjs'

const require = createRequire(import.meta.url)
const PDFJS_ROOT = dirname(require.resolve('pdfjs-dist/package.json')).replaceAll('\\', '/')

const argv = process.argv.slice(2)
const at = argv.indexOf('--url') >= 0 ? argv.indexOf('--url') : argv.indexOf('--file')
const source = at >= 0 ? argv[at + 1] : null
if (!source) {
  process.stderr.write('text-child: 缺少 --file 或 --url\n')
  process.exit(2)
}

/** 页内文字：逐项拼接，空白压成一个空格——搜索与摘要都按这份正文。 */
function joinItems(items) {
  const parts = []
  for (const item of items) {
    if (typeof item.str !== 'string') continue
    if (item.hasEOL) parts.push('\n')
    parts.push(item.str)
  }
  return parts.join('').replace(/[ \t\u00a0]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
}

/** 取带坐标的文字片段（scale=1 视口坐标）仅供页脚定位；正文仍用 joinItems 的结果。 */
function layoutItems(content, viewport) {
  const out = []
  for (const item of content.items) {
    const str = typeof item.str === 'string' ? item.str : ''
    if (!str.trim() || !Array.isArray(item.transform)) continue
    const tx = pdfjs.Util.transform(viewport.transform, item.transform)
    const width = (item.width || 0) * viewport.scale
    const rawHeight = (item.height || 0) * viewport.scale
    const height = rawHeight > 0.5 ? rawHeight : 10
    out.push({ s: str, x: tx[4], y: tx[5] - height, w: width, h: height })
  }
  return out
}

let task = null
try {
  task = pdfjs.getDocument({
    data: await loadSourceBytes(source),
    isEvalSupported: false,
    verbosity: 0,
    useSystemFonts: true,
    cMapUrl: `${PDFJS_ROOT}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_ROOT}/standard_fonts/`,
  })
  const doc = await task.promise
  const total = doc.numPages
  let pageLabels = null
  try {
    if (typeof doc.getPageLabels === 'function') {
      const raw = await doc.getPageLabels()
      if (Array.isArray(raw)) pageLabels = raw.map((value) => (value === null || value === undefined ? '' : String(value).trim()))
    }
  } catch { /* 读不到 PageLabels 就走页脚识别 */ }

  for (let n = 1; n <= total; n += 1) {
    const page = await doc.getPage(n)
    let text = ''
    let printedPage = '未知'
    let printedPageSource = 'unknown'
    try {
      const content = await page.getTextContent()
      text = joinItems(content.items)
      const hasLabel = Array.isArray(pageLabels) && Boolean(pageLabels[n - 1])
      let items = []
      let pageHeight = 0
      if (!hasLabel) {
        try {
          const viewport = page.getViewport({ scale: 1 })
          pageHeight = viewport.height
          items = layoutItems(content, viewport)
        } catch { /* 量不到位就标未知 */ }
      }
      const picked = pickPrintedPage({ pageLabels, pageIndex: n, items, pageHeight })
      printedPage = picked.printedPage
      printedPageSource = picked.source
    } finally {
      page.cleanup()
    }
    process.stdout.write(JSON.stringify({ page: n, total, text, printedPage, printedPageSource }) + '\n')
  }
  await task.destroy().catch(() => {})
  process.exit(0)
} catch (error) {
  process.stderr.write(String(error && error.message ? error.message : error) + '\n')
  await task?.destroy().catch(() => {})
  process.exit(1)
}
