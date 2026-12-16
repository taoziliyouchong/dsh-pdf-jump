/**
 * 官方兜底文案的单元测试：取字失败与渲染失败两条出口都要把
 * dsh-pdf 的工具名、用途和这个文件的绝对路径说全。
 * 用法：node scripts/fallback.test.mjs
 */
import assert from 'node:assert/strict'
import { officialFallbackHint } from '../index.js'

const file = 'D:\\path\\to\\manual.pdf'
for (const kind of ['text', 'render']) {
  const hint = officialFallbackHint(file, kind)
  for (const tool of ['pdf_info', 'pdf_extract_text', 'pdf_render_page']) {
    assert.ok(hint.includes(tool), `${kind} 兜底缺工具名：${tool}`)
  }
  assert.ok(hint.includes(file), `${kind} 兜底缺文件绝对路径`)
  assert.ok(hint.includes('仍失败就如实说读不出来'), `${kind} 兜底缺失败收口`)
}
assert.ok(officialFallbackHint(file, 'text').includes('仍取不到字就多半是扫描件'), '取字兜底缺扫描件分支')
assert.ok(officialFallbackHint(file, 'render').startsWith('改用 dsh-pdf 官方工具继续：先用 pdf_render_page'), '渲染兜底没先指向出图')
const remoteHint = officialFallbackHint('https://example.com/manual.pdf', 'text')
assert.ok(remoteHint.includes('官方工具只接受本地文件'), '网络源兜底没说明官方工具只接受本地文件')
assert.ok(!remoteHint.includes('path 传这个绝对路径：https://'), '网络源不能冒充本地绝对路径传给官方工具')
console.log('fallback tests ok')
