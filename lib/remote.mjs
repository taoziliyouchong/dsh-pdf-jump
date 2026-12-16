/**
 * 网络 PDF 源：把 http(s) 直链在内存里拉成字节，不把 PDF 本体写进本地文件。
 *
 * 只有「可直接访问的公共 PDF 直链」走这里：需要登录、Cookie、验证码，
 * 或者返回 HTML 落地页的网址会在取字节时被拒绝，并给出能看懂的报错。
 * 页图、文字索引仍走插件原有的临时缓存（派生产物，不是 PDF 原件）。
 */
import { readFileSync } from 'node:fs'

/** 单份网络 PDF 最大字节数：防止误贴超大文件把进程内存吃满。 */
export const MAX_REMOTE_BYTES = 200 * 1024 * 1024
/** 默认拉取超时。 */
export const DEFAULT_REMOTE_TIMEOUT_MS = 45_000

/** 判断一个源是网络地址还是本地路径。 */
export function isRemoteSource(source) {
  return /^https?:\/\//i.test(String(source || '').trim())
}

/** 校验并归一化网络地址；不是合法的 http(s) 地址会抛错。 */
export function normalizeRemoteUrl(input) {
  const raw = String(input || '').trim()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`网址写法看不懂：${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只支持 http 或 https 网址：${raw}`)
  }
  return parsed.href
}

/** 展示名：本地路径取文件名；网址取路径最后一段，没有就退到主机名。 */
export function sourceName(source) {
  const raw = String(source || '')
  if (isRemoteSource(raw)) {
    try {
      const parsed = new URL(raw)
      const last = parsed.pathname.split('/').filter(Boolean).pop() || ''
      let name = last
      try { name = decodeURIComponent(last) } catch { /* 保留原编码 */ }
      return name || parsed.hostname || 'network.pdf'
    } catch {
      return 'network.pdf'
    }
  }
  return raw.replace(/^.*[\\/]/, '') || 'PDF'
}

/**
 * 拉取网络 PDF 的字节。先看 HTTP 状态和内容类型，再确认前面确实有 %PDF 头，
 * 避免把登录页或错误页当 PDF 交给解析器。
 * @param {string} input http(s) 地址
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function fetchPdfBytes(input, options = {}) {
  const url = normalizeRemoteUrl(input)
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_REMOTE_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/pdf,application/octet-stream;q=0.9,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 dsh-pdf-jump',
      },
    })
    if (!res.ok) {
      throw new Error(`下载网络 PDF 失败：HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`)
    }
    const type = String(res.headers.get('content-type') || '').toLowerCase()
    if (type.includes('text/html')) {
      throw new Error(`这个网址返回的是 HTML 网页而不是 PDF（Content-Type: ${type}）；请换成 PDF 直链，或需要登录的页面改用 Edge 打开`)
    }
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_REMOTE_BYTES) {
      throw new Error(`网络 PDF 太大（${Math.round(declared / 1024 / 1024)} MB），超过 ${Math.round(MAX_REMOTE_BYTES / 1024 / 1024)} MB 上限`)
    }
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length > MAX_REMOTE_BYTES) {
      throw new Error(`网络 PDF 太大（${Math.round(buffer.length / 1024 / 1024)} MB），超过 ${Math.round(MAX_REMOTE_BYTES / 1024 / 1024)} MB 上限`)
    }
    const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1')
    if (!head.includes('%PDF-')) {
      throw new Error('这个网址返回的内容不是 PDF（没有 %PDF 文件头）；可能是网页、登录页或下载跳转页，请换成可直接访问的 PDF 直链')
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`下载网络 PDF 超时（${Math.round(timeoutMs / 1000)} 秒）；网址可能不可达或响应太慢`)
    }
    if (error instanceof Error) {
      const cause = error.cause && (error.cause.message || error.cause.code)
      if (error.message === 'fetch failed' && cause) throw new Error(`下载网络 PDF 失败：${cause}`)
      throw error
    }
    throw new Error(`下载网络 PDF 失败：${String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

/** 读源字节：网络源在内存里拉，本地源按原样读文件。 */
export async function loadSourceBytes(source, options = {}) {
  if (isRemoteSource(source)) return fetchPdfBytes(source, options)
  return new Uint8Array(readFileSync(source))
}
