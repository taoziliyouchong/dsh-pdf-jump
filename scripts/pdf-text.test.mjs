/**
 * pdf-text 的纯函数回归：写法折叠、多候选词 any/all、分页与多摘要、读页预算、章节解析、双页码识别。
 * 用法：node scripts/pdf-text.test.mjs
 */
import assert from 'node:assert/strict'

import { countInText, normalizeQuery } from '../lib/search.mjs'
import {
  detectFooterLabel, labelFromFooterText, pickPrintedPage, UNKNOWN_PRINTED_PAGE,
} from '../lib/page-label.mjs'
import {
  formatPageSpec, parsePageSpec, parseQuerySpec, planReadPages, resolveSection, searchTexts,
} from '../lib/text-tools.mjs'

// 1. 写法折叠：连字符、下划线、全角半角与括号都不影响命中
for (const raw of ['L6N1000', 'L6N-1000', 'l6n_1000', '（L6N－1000）']) {
  assert.equal(normalizeQuery(raw), 'l6n1000', `写法折叠失败：${raw}`)
}
const foldedText = '支持 L6N-1000；另见 L6N1000。'
assert.equal(countInText(foldedText, normalizeQuery('L6N1000')).count, 2, '不同写法应算同一口径的命中')

// 2. 页脚页码识别：只认底部唯一的纯页码；正文数字、左右分栏、无页码都标未知
assert.equal(labelFromFooterText('-66-'), '66')
assert.equal(labelFromFooterText('第 65 页'), '65')
assert.equal(labelFromFooterText('2025 年 5 月版'), null)
assert.equal(detectFooterLabel([{ s: '-66-', x: 100, y: 566.8, h: 12, w: 24 }], 595.3), '66')
assert.equal(detectFooterLabel([{ s: '65', x: 100, y: 789.3, h: 12, w: 12 }], 841.9), '65')
assert.equal(detectFooterLabel([{ s: '66', x: 100, y: 50, h: 12, w: 12 }], 595.3), null, '页面顶部数字不是页脚')
assert.equal(detectFooterLabel([
  { s: '1', x: 10, y: 790, h: 12, w: 5 }, { s: '2', x: 300, y: 790, h: 12, w: 5 },
], 841.9), null, '左右分栏的两组数字不能拼成一个页码')
assert.equal(detectFooterLabel([
  { s: '-', x: 100, y: 790, h: 12, w: 4 }, { s: '66', x: 107, y: 790, h: 12, w: 12 }, { s: '-', x: 122, y: 790, h: 12, w: 4 },
], 841.9), '66', '被拆成相邻片段的页码应能识别')
assert.deepEqual(pickPrintedPage({ pageLabels: ['Cover', 'i', '1'], pageIndex: 3 }), { printedPage: '1', source: 'page-labels' })
assert.deepEqual(pickPrintedPage({ pageLabels: null, pageIndex: 2, items: [{ s: '-66-', x: 100, y: 566.8, h: 12 }], pageHeight: 595.3 }), { printedPage: '66', source: 'footer' })
assert.deepEqual(pickPrintedPage({ pageLabels: null, pageIndex: 1, items: [], pageHeight: 595.3 }), { printedPage: UNKNOWN_PRINTED_PAGE, source: 'unknown' })

// 3. 多候选词：| / 换行分隔、any / all、去重、拒绝非法关系
const any = parseQuerySpec('节点地址 | 从站别名｜站点号\n从站别名')
assert.equal(any.match, 'any')
assert.deepEqual(any.terms.map((item) => item.term), ['节点地址', '从站别名', '站点号'])
assert.equal(parseQuerySpec('A | B', 'all').match, 'all')
assert.throws(() => parseQuerySpec(' | ', 'any'), /query 不能为空/)
assert.throws(() => parseQuerySpec('A', 'xor'), /match 只能是/)

// 4. 搜索：全量统计、offset/limit、每页多段不同摘要、候选同页、章节归属
const texts = [
  '节点地址看这里。',
  '这里有从站别名与站点号。\n第二处站点号。',
  '无关的一页。',
  'L6N-1000 参数；L6N-1000 重复；L6N1000 写法。',
]
const multi = parseQuerySpec('节点地址 | 从站别名 | 站点号')
const firstBatch = searchTexts(texts, multi, { limit: 1, snippetCount: 2, printedPages: ['i', 'ii', '3', '4'] })
assert.equal(firstBatch.matchedPages, 2)
assert.equal(firstBatch.totalHits, 4)
assert.equal(firstBatch.returned, 1)
assert.equal(firstBatch.hasMore, true)
assert.equal(firstBatch.nextOffset, 1)
assert.equal(firstBatch.hits[0].pdfPage, 1)
assert.equal(firstBatch.hits[0].printedPage, 'i')
assert.equal(firstBatch.hits[0].page, 1)
assert.deepEqual(firstBatch.termStats.map((item) => [item.term, item.matchedPages, item.totalHits]), [
  ['节点地址', 1, 1], ['从站别名', 1, 1], ['站点号', 1, 2],
])
const secondBatch = searchTexts(texts, multi, { offset: 1, limit: 1, snippetCount: 2, printedPages: ['i', 'ii', '3', '4'] })
assert.equal(secondBatch.hits[0].pdfPage, 2)
assert.equal(secondBatch.hits[0].printedPage, 'ii')
assert.equal(secondBatch.hasMore, false)
assert.equal(secondBatch.nextOffset, null)
assert.equal(secondBatch.hits[0].snippets.length, 2)
assert.notEqual(secondBatch.hits[0].snippets[0].match, secondBatch.hits[0].snippets[1].match, '同页多个命中要给不同摘要')
assert.equal(secondBatch.hits[0].snippets[0].term, '从站别名')
assert.equal(secondBatch.hits[0].snippets[1].term, '站点号')

const allSpec = parseQuerySpec('从站 | 站点号', 'all')
const allResult = searchTexts(texts, allSpec, {
  printedPages: ['i', 'ii', '3', '4'],
  outline: [{ t: '第1章', d: 0, p: 1 }, { t: '1.1 测试小节', d: 1, p: 2 }, { t: '第2章', d: 0, p: 3 }],
})
assert.equal(allResult.matchedPages, 1)
assert.equal(allResult.hits[0].pdfPage, 2)
assert.equal(allResult.hits[0].section.title, '1.1 测试小节')
assert.equal(allResult.hits[0].section.printedPage, 'ii')

const foldResult = searchTexts(texts, parseQuerySpec('L6N1000'), { snippetCount: 3 })
assert.equal(foldResult.matchedPages, 1)
assert.equal(foldResult.hits[0].count, 3)
assert.deepEqual(foldResult.hits[0].snippets.map((item) => item.match), ['L6N-1000', 'L6N-1000', 'L6N1000'])
assert.equal(foldResult.hits[0].highlight, 'L6N-1000')

// 5. 页码解析与读页预算：不再静默截断，漏的页与续读参数明示
const requested = parsePageSpec('22-27,66-75,109-110', 414)
assert.equal(requested.length, 18)
const plan = planReadPages(requested, { limit: 12 })
assert.deepEqual(plan.returnedPages, [22, 23, 24, 25, 26, 27, 66, 67, 68, 69, 70, 71])
assert.deepEqual(plan.omittedPages, [72, 73, 74, 75, 109, 110])
assert.equal(plan.hasMore, true)
assert.equal(plan.nextPages, '72-75,109-110')
assert.equal(formatPageSpec([110, 109, 75, 72, 72, 73, 74]), '72-75,109-110')
const planAll = planReadPages(requested, { limit: 20 })
assert.equal(planAll.returnedPages.length, 18)
assert.equal(planAll.hasMore, false)
assert.equal(planAll.nextPages, null)
assert.equal(planReadPages(requested, { limit: 999 }).limit, 50, '读页上限 50')

// 6. 章节读取：编号边界、完整标题、模糊标题、同级下一节作为结束界、歧义不猜
const outline = [
  { t: '第7章 EtherCAT通信', d: 0, p: 298 },
  { t: '7.1 EtherCAT通信原理', d: 1, p: 298 },
  { t: '7.1.1 EtherCAT从站别名设定', d: 2, p: 298 },
  { t: '7.2 同步模式', d: 1, p: 299 },
  { t: '第8章 控制模式', d: 0, p: 305 },
  { t: '6.4.EtherCAT轴设置', d: 1, p: 175 },
  { t: '6.4.1.通用参数的设置', d: 2, p: 176 },
  { t: '6.5.轴常用变量', d: 1, p: 186 },
]
const section71 = resolveSection(outline, '7.1', 414, [])
assert.deepEqual([section71.title, section71.startPage, section71.endPage, section71.totalPages], ['7.1 EtherCAT通信原理', 298, 298, 1])
const chapter7 = resolveSection(outline, '第7章 EtherCAT通信', 414, [])
assert.deepEqual([chapter7.startPage, chapter7.endPage], [298, 304])
const section64 = resolveSection(outline, '6.4 EtherCAT轴设置', 414, [])
assert.deepEqual([section64.title, section64.startPage, section64.endPage], ['6.4.EtherCAT轴设置', 175, 185])
assert.throws(() => resolveSection(outline, 'EtherCAT', 414, []), (error) => {
  assert.ok(Array.isArray(error.candidates))
  assert.ok(error.candidates.length > 1)
  assert.match(error.message, /不猜/)
  return true
})
assert.throws(() => resolveSection(outline, '第9章', 414, []), /没有找到章节/)
assert.throws(() => resolveSection(outline, '7.4', 414, []), /没有找到章节/)

console.log('pdf-text pure tests ok')
