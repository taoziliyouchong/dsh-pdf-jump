/**
 * 页内问答的单元测试：
 * ① streamAsk 的模型选择、消息拼装、增量与错误；
 * ② 查看服务 /ask 的 NDJSON 流与参数检查。
 *
 * 用法：node scripts/quick-ask.test.mjs
 */

import { streamAsk } from '../index.js'
import { buildAskContext } from '../lib/ask-context.mjs'
import { createViewer } from '../lib/server.mjs'

const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}

const basePayload = {
  sessionId: 'session-1',
  text: '变频器过载保护参数为 150%。',
  question: '这个参数是什么意思？',
  page: 3,
  file: 'D:\\path\\to\\manual.pdf',
  name: 'VFD.pdf',
  context: '[第 1 页]\n整本手册的第一页。\n\n[第 3 页]\n整本手册的第三页，含参数说明。',
  contextMode: 'full',
  contextPages: 3,
  contextTotal: 3,
  history: [{ q: '上一问', a: '上一答' }],
}

async function collect(ctx, payload, signal) {
  const chunks = []
  for await (const chunk of streamAsk(ctx, payload, signal || new AbortController().signal)) chunks.push(chunk)
  return chunks
}

function ctxWith({ agent, selection, llm } = {}) {
  return {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === 'session-1' ? agent : undefined) }
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      if (name === 'llm') return llm
      return undefined
    },
  }
}

async function readNdjson(response) {
  const text = await response.text()
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

async function main() {
  const agent = { options: { provider: 'p', model: 'm', reasoningEffort: 'low' } }

  // 1. 模型、消息、增量都按预期
  let captured
  const llm = {
    async *stream(options) {
      captured = options
      yield { type: 'text-delta', text: '第一句' }
      yield { type: 'text-delta', text: '第二句' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  let chunks = await collect(ctxWith({ agent, llm }), basePayload)
  assert(chunks.map((chunk) => chunk.type).join(',') === 'delta,delta,done', '增量序列不对')
  assert(captured.provider === 'p' && captured.model === 'm', '没有用会话的模型')
  assert(captured.reasoningEffort === 'low', '没有带推理档位')
  assert(captured.sessionId === undefined, '不应把 sessionId 传给 llm.stream（会写进会话）')
  const prompt = captured.messages[0].content[0].text
  assert(prompt.includes('这个参数是什么意思？'), '消息缺用户问题')
  assert(prompt.includes('变频器过载保护参数为 150%。'), '消息缺选中原文')
  assert(prompt.includes('VFD.pdf') && prompt.includes('第 3 页'), '消息缺文件名或页码')
  assert(prompt.includes('上一问') && prompt.includes('上一答'), '追问历史没带上')
  assert(prompt.includes('文档内容（全书 3 页）') && prompt.includes('整本手册的第一页'), '消息缺整本文档内容')
  assert(typeof captured.system === 'string' && captured.system.includes('PDF'), '缺系统提示')
  console.log('ok 1  streamAsk：会话模型 + 出处原文 + 追问历史')

  // 2. 空问题落到默认「解释这段内容」
  captured = undefined
  await collect(ctxWith({ agent, llm }), { ...basePayload, question: '' })
  assert(captured.messages[0].content[0].text.includes('用户的问题：解释这段内容'), '空问题没落到默认问题')
  console.log('ok 2  空问题＝解释这段内容')

  // 3. 会话不在时退回默认模型
  captured = undefined
  await collect(ctxWith({ agent: undefined, selection: { provider: 'dp', model: 'dm' }, llm }), basePayload)
  assert(captured.provider === 'dp' && captured.model === 'dm', '没退回默认模型')
  console.log('ok 3  会话不在：用默认模型')

  // 4. 没有可用模型：给可操作提示
  chunks = await collect(ctxWith({ agent: undefined, selection: {}, llm: {} }), basePayload)
  assert(chunks[0].type === 'error' && chunks[0].message.includes('没有可用模型'), '缺模型提示不对')
  console.log('ok 4  缺模型：可操作提示')

  // 5. 没有 LLM 服务
  chunks = await collect(ctxWith({ agent, llm: undefined }), basePayload)
  assert(chunks[0].type === 'error' && chunks[0].message.includes('LLM 服务'), '缺 LLM 服务提示不对')
  console.log('ok 5  缺 LLM 服务：可操作提示')

  // 6. 模型调用抛错
  const broken = { async *stream() { throw new Error('网络断了') } }
  chunks = await collect(ctxWith({ agent, llm: broken }), basePayload)
  assert(chunks[0].type === 'error' && chunks[0].message.includes('网络断了'), '调用抛错没转成 error')
  console.log('ok 6  调用失败：错误进面板')

  // 7. 模型返回 error 结束原因
  const rejected = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { message: '模型不可用' } } } } }
  chunks = await collect(ctxWith({ agent, llm: rejected }), basePayload)
  assert(chunks[0].type === 'error' && chunks[0].message.includes('模型不可用'), 'error 结束原因没转成 error')
  console.log('ok 7  模型 error 结束：错误进面板')

  // 8. 查看服务 /ask：NDJSON 流
  let received
  const viewer = createViewer({
    port: 8797,
    prefetch: false,
    idleMinutes: 1,
    askStream: async function* (payload) {
      received = payload
      yield { type: 'delta', text: '答' }
      yield { type: 'done' }
    },
  })
  try {
    const port = await viewer.start()
    const res = await fetch(`http://127.0.0.1:${port}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's', text: '选中的字', question: '问什么', page: 2, file: 'x.pdf', name: 'x.pdf' }),
    })
    assert(res.status === 200, '/ask 没返回 200')
    const lines = await readNdjson(res)
    assert(lines.length === 3 && lines[0].type === 'context' && lines[0].mode === 'none', '/ask 没先报上下文状态')
    assert(lines[1].type === 'delta' && lines[1].text === '答', '/ask 增量不对')
    assert(lines[2].type === 'done', '/ask 没有 done')
    assert(received.text === '选中的字' && received.question === '问什么' && received.page === 2, '/ask 参数没传到宿主')
    assert(received.context === '' && received.contextMode === 'none', '没认到文件时不该带文档上下文')
    console.log('ok 8  查看服务 /ask：NDJSON 增量')

    const bad = await fetch(`http://127.0.0.1:${port}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '没选字' }),
    })
    assert(bad.status === 400, '缺选中文字没报 400')
    console.log('ok 9  查看服务 /ask：缺选中文字 400')
  } finally {
    await viewer.stop()
  }

  // 9. 没有挂 askStream：501
  const bare = createViewer({ port: 8798, prefetch: false, idleMinutes: 1 })
  try {
    const port = await bare.start()
    const res = await fetch(`http://127.0.0.1:${port}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '字' }),
    })
    assert(res.status === 501, '没有 askStream 没报 501')
    console.log('ok 10 查看服务 /ask：没接宿主 501')
  } finally {
    await bare.stop()
  }

  // 11. 文档上下文：整本够小给整本；超预算按相关页选并标范围
  const full = buildAskContext({ texts: ['第一页正文', '第二页正文'], question: '参数', page: 1 })
  assert(full.mode === 'full' && full.pages === 2, '整本上下文模式不对')
  assert(full.text.includes('[第 1 页]') && full.text.includes('第二页正文'), '整本上下文缺页')
  const none = buildAskContext({ texts: [], question: '参数' })
  assert(none.mode === 'none' && !none.text, '没有正文时应返回 none')
  const bigTexts = Array.from({ length: 40 }, (_, i) => ('第' + (i + 1) + '页的普通内容。').repeat(60) + (i === 24 ? '目标参数在这里。' : ''))
  const excerpt = buildAskContext({ texts: bigTexts, question: '目标参数是什么', page: 10, budget: 6000 })
  assert(excerpt.mode === 'excerpt', '超预算没转节选')
  assert(excerpt.pages > 0 && excerpt.pages < 40, '节选页数不对')
  assert(excerpt.text.length <= 6500, '节选超出预算')
  assert(excerpt.text.includes('[第 25 页]') && excerpt.text.includes('目标参数'), '相关页没被选中')
  assert(excerpt.text.includes('[第 10 页]'), '当前页没被带上')
  console.log('ok 11 buildAskContext：整本／节选／无正文')
}

try {
  await main()
  console.log('')
  console.log('quick-ask tests ok')
} catch (error) {
  console.error('FAIL', error.message)
  process.exitCode = 1
}
