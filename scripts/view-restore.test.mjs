/**
 * 会话切换回来恢复查看状态的测试：
 * ① 302 地址拼装（纯函数）；
 * ② 查看服务的 /state 存取。
 * 用法：node scripts/view-restore.test.mjs
 */

import { viewerLocation } from '../index.js'
import { createViewer } from '../lib/server.mjs'

const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}

let exitCode = 0
try {
  const single = viewerLocation({ port: 8731, id: 'abc123def456', page: 7, mode: 'single', session: 's1', restore: true })
  assert(single === 'http://127.0.0.1:8731/v/abc123def456/7?fast=1&session=s1&restore=1', '单页地址不对：' + single)
  console.log('ok 1  单页：页码、会话、restore 都带上')

  const book = viewerLocation({ port: 8731, id: 'abc123def456', page: 557, mode: 'book', session: 's1', restore: true })
  assert(book === 'http://127.0.0.1:8731/d/abc123def456?session=s1&restore=1#p557', '整本地址不对：' + book)
  console.log('ok 2  整本：模式 + 页码 hash + restore 都带上')

  const noSession = viewerLocation({ port: 8731, id: 'abc123def456', page: 0, mode: 'book', session: '', restore: true })
  assert(noSession === 'http://127.0.0.1:8731/d/abc123def456?restore=1#p1', '无会话/页码钳位不对：' + noSession)
  console.log('ok 3  无会话：页码钳到 1')

  const direct = viewerLocation({ port: 8731, id: 'abc123def456', page: 3, mode: 'single', session: '', restore: false })
  assert(direct === 'http://127.0.0.1:8731/v/abc123def456/3?fast=1', '直接打开地址不对：' + direct)
  console.log('ok 4  直接打开：不带 restore')

  // 5. 查看服务 /state 存取
  const viewer = createViewer({ port: 8796, prefetch: false, idleMinutes: 1 })
  try {
    const port = await viewer.start()
    const id = 'abcdef123456'
    const post = await fetch(`http://127.0.0.1:${port}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, mode: 'book', page: 557 }),
    })
    assert(post.status === 204, '/state 写入没返回 204')
    const get = await fetch(`http://127.0.0.1:${port}/state/${id}`)
    assert(get.status === 200, '/state 读取没返回 200')
    const state = await get.json()
    assert(state.mode === 'book' && state.page === 557, '/state 内容不对：' + JSON.stringify(state))
    console.log('ok 5  查看服务 /state：写进去能读回来')

    const bad = await fetch(`http://127.0.0.1:${port}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'x', mode: 'book', page: 1 }),
    })
    assert(bad.status === 400, '坏 id 没报 400')
    const empty = await fetch(`http://127.0.0.1:${port}/state/000000000000`)
    assert(empty.status === 404, '没有状态没报 404')
    console.log('ok 6  /state：坏输入 400、未记录 404')
  } finally {
    await viewer.stop()
  }

  // 7. 外观：写进文件、换端口仍读得到
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const themeFile = path.join(os.tmpdir(), 'dsh-pdf-jump-theme-test-' + process.pid + '.json')
  const viewer2 = createViewer({ port: 8795, prefetch: false, idleMinutes: 1, themePath: themeFile })
  try {
    const port = await viewer2.start()
    const before = await (await fetch(`http://127.0.0.1:${port}/theme`)).json()
    assert(before.theme === 'dark', '默认外观不是夜间：' + JSON.stringify(before))
    const post = await fetch(`http://127.0.0.1:${port}/theme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    })
    assert(post.status === 200, '外观写入没返回 200')
    const saved = await (await fetch(`http://127.0.0.1:${port}/theme`)).json()
    assert(saved.theme === 'light', '写进去的外观没读回来：' + JSON.stringify(saved))
    const disk = JSON.parse(fs.readFileSync(themeFile, 'utf8'))
    assert(disk.theme === 'light', '外观没落到文件')
    fs.rmSync(themeFile, { force: true })
    console.log('ok 7  外观：写进文件、读得回来')
  } finally {
    await viewer2.stop()
  }

  console.log('')
  console.log('view-restore tests ok')
} catch (error) {
  exitCode = 1
  console.error('FAIL', error.message)
}
process.exitCode = exitCode
