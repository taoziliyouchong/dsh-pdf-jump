/**
 * 网络 PDF（内存解析，不把 PDF 本体落盘）的端到端测试：
 * 本地起一个 HTTP 服务提供临时生成的 PDF，验证重定向、HTML 拒绝、
 * 渲染、文字层、全书搜索与原始文件路由都走网络源。
 * 用法：node scripts/remote.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'

import { createViewer, registerFile } from '../lib/server.mjs'
import { fetchPdfBytes, isRemoteSource, normalizeRemoteUrl, sourceName } from '../lib/remote.mjs'
import { resolvePdfSource } from '../lib/resolve.mjs'

function makePdf(text) {
  const stream = `BT /F1 18 Tf 30 150 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(out))
    out += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'utf8')
}

const pdf = makePdf('Hello Remote PDF')
const server = http.createServer((req, res) => {
  if (req.url === '/doc.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length })
    res.end(pdf)
  } else if (req.url === '/redirect') {
    res.writeHead(302, { Location: '/doc.pdf' })
    res.end()
  } else if (req.url === '/notpdf') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><body>login</body></html>')
  } else if (req.url === '/fake.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end('<html><body>not a pdf</body></html>')
  } else {
    res.writeHead(404)
    res.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const viewer = createViewer({ port: 8798, prefetch: false, idleMinutes: 1 })
try {
  const resolved = await resolvePdfSource(`${origin}/redirect`, process.cwd())
  assert.ok(isRemoteSource(resolved) && resolved === `${origin}/redirect`, 'URL 没被识别为网络源')
  assert.equal(sourceName(`${origin}/redirect`), 'redirect')
  const bytes = await fetchPdfBytes(resolved)
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('latin1'), '%PDF-', '重定向后没拿到 PDF 字节')
  await assert.rejects(fetchPdfBytes(`${origin}/notpdf`), /HTML|PDF/, 'HTML 页面没被拒绝')
  await assert.rejects(fetchPdfBytes(`${origin}/fake.pdf`), /没有 %PDF|不是 PDF/, '伪造的 PDF 没被拒绝')
  await assert.rejects(fetchPdfBytes(`${origin}/missing`), /HTTP 404/, 'HTTP 404 报错不对')
  assert.equal(normalizeRemoteUrl(`${origin}/doc.pdf`), `${origin}/doc.pdf`)
  console.log('ok 1  网络源识别、重定向、HTML 拒绝')

  const port = await viewer.start()
  const base = `http://127.0.0.1:${port}`
  const id = registerFile(`${origin}/doc.pdf`)
  const png = await fetch(`${base}/p/${id}/1.png`)
  const pngBytes = new Uint8Array(await png.arrayBuffer())
  assert.equal(png.status, 200)
  assert.ok(pngBytes.length > 1000 && pngBytes[0] === 0x89, '网络 PDF 渲染页图失败')
  const layout = await fetch(`${base}/l/${id}/1`).then((r) => r.json())
  assert.ok(layout.items.some((item) => item.s.includes('Hello')), '网络 PDF 文字层没取到 Hello')
  const searchLines = (await fetch(`${base}/search/${id}?q=Hello`).then((r) => r.text()))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const done = searchLines.find((line) => line.type === 'done')
  assert.ok(done && done.matched >= 1, '网络 PDF 全书搜索没命中')
  const raw = Buffer.from(await (await fetch(`${base}/f/${id}`)).arrayBuffer())
  assert.equal(raw.subarray(0, 5).toString('latin1'), '%PDF-', '原始文件路由没代理回 PDF 字节')
  console.log('ok 2  网络源渲染、文字层、搜索、原始文件路由')
  console.log('remote tests ok')
} finally {
  await viewer.stop().catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}
