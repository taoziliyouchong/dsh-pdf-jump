/**
 * 本地 PDF 查看服务：只绑 127.0.0.1。
 *
 * 页图都是渲染出来的图片，浏览器自带的 Ctrl+F 搜不到里面的字，所以这里自己做了一套：
 * 全书抽文字 → 建索引 → 命中列表 → 命中处画高亮框（坐标按页宽比例缩放，与渲染倍率无关）。
 *
 *   /v/<id>/<页>        单页查看器（翻页 / 跳页 / 全文搜索 Ctrl+F）
 *   /d/<id>             整本浏览（缩略图先铺，滚到哪页换高清；同样带搜索）
 *   /p/<id>/<n>.png     该页 PNG（单页查看器，倍率 2）
 *   /h/<id>/<n>.png     该页 PNG（整本浏览的清晰版，倍率 1.5，省一半字节）
 *   /t/<id>/<n>.jpg     缩略图
 *   /x/<id>/<页>?q=     该页的命中矩形（画高亮用）
 *   /l/<id>/<页>        该页的文字版面（前端铺透明文本层，供拖选与复制）
 *   /o/<id>             目录（PDF 书签）：[{t,d,p}]，点条目跳页用
 *   /search/<id>?q=     全书搜索，NDJSON 流式返回：先索引进度、再一页一页吐命中
 *   /f/<id>             原始 PDF
 *   /health             健康标识
 *
 * URL 用短 id（路径注册表存在系统临时目录），页面地址不带查询串。
 */

import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, get as httpGet } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'

import {
  cancelPrefetch, closeDocuments, documentInfo, documentOutline, documentTexts, isPageCached,
  isThumbCached, pageLayout, prewarm, readCachedPage, readCachedThumb, renderPage, renderThumb, THUMB_SCALE,
} from './pdf.mjs'
import { PRIORITY } from './worker-host.mjs'
import { countInText, findInLayout, normalizeQuery, snippetOf } from './search.mjs'
import { buildAskContext } from './ask-context.mjs'
import { isRemoteSource, loadSourceBytes, sourceName } from './remote.mjs'

const require = createRequire(import.meta.url)
const VERSION = (() => {
  try {
    return require('../package.json').version
  } catch {
    return '0.0.0'
  }
})()

export const SERVICE = 'dsh-pdf-jump'
const MAX_PORT_TRIES = 20
const REGISTRY = join(tmpdir(), 'dsh-pdf-jump-paths.json')
const MAX_REGISTRY = 300
/** 整本浏览里一页的清晰版倍率：760px 显示宽度下 1.5 倍（≈893px）已经够锐，字节只有 2 倍版的三分之一。 */
const DOC_SCALE = 1.5

function send(res, code, type, body, extraHeaders = {}) {
  res.writeHead(code, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function sendJson(res, code, value) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(value))
}

function readRegistry() {
  try {
    const value = JSON.parse(readFileSync(REGISTRY, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

const known = new Map()

/**
 * 「引用」的排队箱：查看页在独立标签（Electron webview）里时 postMessage 到不了 DSH，
 * 改由查看页 POST /q 放到这里，DSH 客户端轮询 /dsh-pdf-jump/pending 取走并插进输入框。
 * 同进程共享（查看服务与插件的宿主代码在同一个 Node 进程里）。
 */
const quoteInbox = []

/** 客户端取走待插入的引用；给了 sessionId 就只取那条会话的。 */
export function drainQuotes(sessionId) {
  const now = Date.now()
  const keep = []
  const taken = []
  for (const item of quoteInbox) {
    if (now - item.at > 60_000) continue
    if (sessionId && item.session && item.session !== sessionId) { keep.push(item); continue }
    taken.push(item)
  }
  quoteInbox.length = 0
  quoteInbox.push(...keep)
  return taken.map(({ at, ...rest }) => rest)
}

/**
 * 查看状态：按文件 id 记住最后一次的页码与模式。查看页自己写、自己读——
 * 文档预览重开（切会话回来）时不依赖 DSH 客户端，也不怕 iframe 被重建。
 */
const viewStates = new Map()

export function rememberViewState(id, mode, page) {
  viewStates.set(id, { mode, page, at: Date.now() })
  if (viewStates.size > 100) {
    const first = viewStates.keys().next().value
    if (first !== undefined) viewStates.delete(first)
  }
}

/**
 * 把 PDF 路径登记成一个短 id；返回的 id 用来拼 /v/<id>/<页>、/d/<id> 这类地址。
 * @param {string} file PDF 绝对路径
 * @returns {string} 12 位十六进制 id
 */
export function registerFile(file) {
  const id = createHash('sha1').update(file).digest('hex').slice(0, 12)
  known.set(id, file)
  try {
    const map = readRegistry()
    map[id] = file
    const keys = Object.keys(map)
    if (keys.length > MAX_REGISTRY) {
      for (const key of keys.slice(0, keys.length - MAX_REGISTRY)) delete map[key]
    }
    writeFileSync(REGISTRY, JSON.stringify(map), 'utf8')
  } catch { /* 写不了注册表就靠进程内缓存 */ }
  return id
}

function isPdf(file) {
  if (isRemoteSource(file)) {
    try {
      new URL(file)
      return true
    } catch {
      return false
    }
  }
  if (!file || extname(file).toLowerCase() !== '.pdf') return false
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function resolveId(id) {
  const cached = known.get(id)
  if (cached && isPdf(cached)) return cached
  const file = readRegistry()[id]
  if (typeof file === 'string' && isPdf(file)) {
    known.set(id, file)
    return file
  }
  return null
}

/** 探测一个端口：ours＝本服务；free＝没人监听；busy＝别的服务。 */
function probe(port) {
  return new Promise((done) => {
    const req = httpGet({ host: '127.0.0.1', port, path: '/health', timeout: 800 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { if (body.length < 4096) body += chunk })
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const info = JSON.parse(body)
            if (info && info.service === SERVICE) return done('ours')
          } catch { /* 非本服务的响应 */ }
        }
        done('busy')
      })
    })
    req.on('timeout', () => { req.destroy(); done('busy') })
    req.on('error', (err) => done(err && err.code === 'ECONNREFUSED' ? 'free' : 'busy'))
  })
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

/**
 * 外观：一套颜色变量同时供两个查看器与错误页使用。深色是默认值（与原来的观感一致），
 * 浅色挂 html[data-theme="light"]；组件样式只引用变量，不各写一份颜色。
 * PDF 页图是白纸，页码徽标、单页按钮、命中高亮这些覆盖在纸面上的东西跟着纸走，不进主题。
 */
const THEME_CSS = `
:root{color-scheme:dark;--bg:#2b2b2b;--fg:#ddd;--bar:#1e1e1e;--bar-line:#3a3a3a;--bar-shadow:0 2px 8px rgba(0,0,0,.25);--btn:#333;--btn-hover:#414141;--btn-line:#4a4a4a;--input:#111;--link:#8cc4ff;--panel:#1c1c1c;--panel-line:#3a3a3a;--item-hover:#2a2a2a;--item-cur:#233042;--item-cur-fg:#cfe3ff;--muted-line:#303030;--toast-bg:#111;--toast-line:#555;--toast-warn:#ffb4b4;--toast-ok:#b7f0c0;--toast-ok-line:#3d6b4a;--page-shadow:0 3px 18px rgba(0,0,0,.55);--float-shadow:rgba(0,0,0,.55);--hit:#ffd479;--card:#242424;--code-bg:#111;--code-fg:#ffc9c9}
html[data-theme="light"]{color-scheme:light;--bg:#e9edf2;--fg:#26292e;--bar:#ffffff;--bar-line:#d9dde3;--bar-shadow:0 2px 8px rgba(0,0,0,.08);--btn:#f4f5f7;--btn-hover:#e7eaf0;--btn-line:#cdd3db;--input:#ffffff;--link:#1f6feb;--panel:#ffffff;--panel-line:#d9dde3;--item-hover:#eef1f6;--item-cur:#dbe7ff;--item-cur-fg:#17439c;--muted-line:#e4e7ec;--toast-bg:#ffffff;--toast-line:#e2c4c4;--toast-warn:#b3261e;--toast-ok:#1f7a3d;--toast-ok-line:#a8d8b5;--page-shadow:0 3px 14px rgba(0,0,0,.16);--float-shadow:rgba(0,0,0,.16);--hit:#b26a00;--card:#ffffff;--code-bg:#f4f5f7;--code-fg:#a4282a}
`

/** 外观存 DSH 数据目录：不跟查看端口走，重启、换端口都还在。 */
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const THEME_FILE = join(DSH_HOME, 'pdf-jump', 'theme.json')

/** 读外观：默认夜间；没写过或文件坏了也按夜间。 */
function readTheme(path = THEME_FILE) {
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    return saved && saved.theme === 'light' ? 'light' : 'dark'
  } catch { return 'dark' }
}

/** 写外观；写不了只影响下次打开，不挡当前页。 */
function writeTheme(theme, path = THEME_FILE) {
  const value = theme === 'light' ? 'light' : 'dark'
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ theme: value }))
  } catch { /* 写不了就只影响下次打开 */ }
  return value
}

/** 首屏前定主题：服务端读文件写进页面，避免加载后再闪一下。 */
function themeBootScript(theme) {
  return theme === 'light' ? `<script>document.documentElement.setAttribute('data-theme','light')</script>` : ''
}

/** 「更多」菜单里的一行：外观切换；图标省了，文字随当前外观改。 */
const THEME_BTN_HTML = `<button id="themeBtn" type="button" data-more="theme">切换为白天外观</button>`

/** 切换逻辑：图标随外观走，点一下换另一边并记住；记不住（隐私模式）只影响下次打开。 */
const THEME_JS = `
(function () {
  var root = document.documentElement;
  var btn = document.getElementById('themeBtn');
  function isLight() { return root.getAttribute('data-theme') === 'light'; }
  function sync() {
    if (!btn) return;
    var label = isLight() ? '当前白天外观，点击切换为夜间' : '当前夜间外观，点击切换为白天';
    btn.textContent = isLight() ? '切换为夜间外观' : '切换为白天外观';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  sync();
  if (btn) {
    btn.addEventListener('click', function () {
      var light = isLight();
      var next = light ? 'dark' : 'light';
      if (next === 'light') root.setAttribute('data-theme', 'light');
      else root.removeAttribute('data-theme');
      try {
        fetch('/theme', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ theme: next })
        }).catch(function () {});
      } catch (e) { /* 存不了只影响下次打开 */ }
      sync();
    });
  }
})();
`

/** 两个查看器共用的样式：搜索栏、命中列表、命中高亮框。 */
const FIND_CSS = `
.findbar{flex:1 1 100%;display:flex;align-items:center;gap:6px}
.findbar[hidden]{display:none}
.findbar input{flex:1 1 auto;min-width:110px;height:30px;padding:0 10px;border:1px solid var(--btn-line);border-radius:6px;background:var(--input);color:var(--fg);font:inherit}
.fcount{opacity:.65;white-space:nowrap;font-size:12px}
.findlist{flex:1 1 100%;max-height:38vh;overflow:auto;border-top:1px solid var(--bar-line)}
.findlist[hidden]{display:none}
.findlist .hit{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;width:100%;min-width:0;height:auto;padding:5px 2px;border:0;border-bottom:1px solid var(--muted-line);border-radius:0;background:none;color:var(--fg);font:inherit;text-align:left;cursor:pointer}
.findlist .hit:hover{background:var(--item-hover)}
.findlist .hit.cur{background:var(--item-cur)}
.hit .hn{color:var(--link);white-space:nowrap}
.hit .hc{opacity:.55;font-size:12px;margin-left:auto;white-space:nowrap}
.hit .hs{flex:1 1 100%;opacity:.78;font-size:12px;line-height:1.45;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hit b{color:var(--hit);font-weight:600}
.findempty{padding:10px 2px;opacity:.6;font-size:12px}
.pdfhl-layer{position:absolute;inset:0;z-index:3;pointer-events:none}
.pdfhl{position:absolute;background:rgba(255,214,10,.32);border-radius:2px;box-shadow:inset 0 0 0 1px rgba(255,214,10,.5)}
.pdfhl.cur{background:rgba(255,150,20,.6);box-shadow:inset 0 0 0 1px rgba(255,190,70,.95)}
`

/**
 * 两个查看器共用的搜索逻辑：Ctrl+F 打开、边打边搜、命中列表、上下条、高亮。
 * 视图相关的三件事由调用方给：showPage(page)、currentPage()、layerFor(page)。
 */
const FIND_JS = `
function createFinder(view) {
  var bar = document.getElementById('findbar');
  var list = document.getElementById('findList');
  var input = document.getElementById('findInput');
  var countEl = document.getElementById('findCount');
  var S = { q: '', flat: [], idx: -1, ctl: null, cache: {}, timer: null };

  function setCount(text) { countEl.textContent = text; }
  function empty(text) {
    list.textContent = '';
    var d = document.createElement('div');
    d.className = 'findempty';
    d.textContent = text;
    list.appendChild(d);
  }

  function open() {
    bar.hidden = false;
    list.hidden = false;
    input.focus();
    input.select();
  }

  function close() {
    if (S.ctl) { S.ctl.abort(); S.ctl = null; }
    clearTimeout(S.timer);
    bar.hidden = true;
    list.hidden = true;
    list.textContent = '';
    view.clearHighlights();
    S.q = ''; S.flat = []; S.idx = -1; S.cache = {};
    input.value = '';
    setCount('0 处');
    input.blur();
  }

  function renderRow(msg) {
    var row = document.createElement('button');
    row.className = 'hit';
    row.setAttribute('data-page', msg.page);
    var head = document.createElement('span');
    head.className = 'hn';
    head.textContent = '第 ' + msg.page + ' 页';
    var num = document.createElement('span');
    num.className = 'hc';
    num.textContent = msg.count + ' 处';
    var snip = document.createElement('span');
    snip.className = 'hs';
    if (msg.snippet) {
      // 摘要两头的空格会被行内元素吃掉，换成不换行空格，命中词才不贴着前后文。
      snip.appendChild(document.createTextNode(msg.snippet.before.replace(/ $/, '\\u00a0')));
      var mark = document.createElement('b');
      mark.textContent = msg.snippet.match;
      snip.appendChild(mark);
      snip.appendChild(document.createTextNode(msg.snippet.after.replace(/^ /, '\\u00a0')));
    }
    row.appendChild(head);
    row.appendChild(snip);
    row.appendChild(num);
    row.addEventListener('click', function () {
      var at = 0;
      for (var i = 0; i < S.flat.length; i++) { if (S.flat[i].page === msg.page) { at = i; break; } }
      go(at);
    });
    list.appendChild(row);
  }

  function markRows() {
    var current = S.idx >= 0 && S.flat[S.idx] ? S.flat[S.idx].page : -1;
    var rows = list.querySelectorAll('.hit');
    for (var i = 0; i < rows.length; i++) {
      var on = Number(rows[i].getAttribute('data-page')) === current;
      rows[i].classList[on ? 'add' : 'remove']('cur');
    }
  }

  function paint(page, k) {
    var q = S.q;
    var key = q + '|' + page;
    var ready = S.cache[key]
      ? Promise.resolve(S.cache[key])
      : fetch('/x/' + ID + '/' + page + '?q=' + encodeURIComponent(q), { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (data) { S.cache[key] = data; return data; });
    return ready.then(function (data) {
      if (!data || q !== S.q) return;
      var layer = view.layerFor(page);
      if (!layer) return;
      layer.textContent = '';
      if (data.empty) { view.showToast('第 ' + page + ' 页没有文字层（多半是扫描件），搜不到也画不出高亮'); return; }
      var hits = data.hits || [];
      for (var i = 0; i < hits.length; i++) {
        var rects = hits[i].rects || [];
        for (var j = 0; j < rects.length; j++) {
          var r = rects[j];
          var box = document.createElement('div');
          box.className = 'pdfhl' + (i === k ? ' cur' : '');
          box.style.left = (r[0] / data.width * 100) + '%';
          box.style.top = (r[1] / data.height * 100) + '%';
          box.style.width = (r[2] / data.width * 100) + '%';
          box.style.height = (r[3] / data.height * 100) + '%';
          layer.appendChild(box);
        }
      }
      var cur = layer.querySelector('.pdfhl.cur');
      if (cur) {
        // 命中已经在视野里就不动滚动——只有看不见时滚过去。
        var box = cur.getBoundingClientRect();
        var vh = window.innerHeight;
        if (box.top < 56 || box.bottom > vh - 24) cur.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    }).catch(function (err) {
      if (err && err.name === 'AbortError') return;
      view.showToast('高亮取不到：' + err.message);
    });
  }

  function go(i) {
    if (!S.flat.length) return;
    if (i < 0) i = S.flat.length - 1;
    if (i >= S.flat.length) i = 0;
    S.idx = i;
    var hit = S.flat[i];
    setCount((i + 1) + '/' + S.flat.length);
    markRows();
    view.clearHighlights();
    Promise.resolve(view.showPage(hit.page)).then(function () { return paint(hit.page, hit.k); });
  }

  function next() { if (S.flat.length) go(S.idx + 1); }
  function prev() { if (S.flat.length) go(S.idx - 1); }

  function onLine(msg) {
    if (msg.type === 'indexing') { setCount('建索引 ' + msg.page + '/' + msg.total); return; }
    if (msg.type === 'progress') { setCount('搜索 ' + msg.page + '/' + msg.total + ' 页'); return; }
    if (msg.type === 'page') {
      for (var i = 0; i < msg.count; i++) S.flat.push({ page: msg.page, k: i });
      renderRow(msg);
      setCount(S.flat.length + ' 处');
      return;
    }
    if (msg.type === 'error') { setCount('搜索失败'); empty('搜索失败：' + msg.message); return; }
    if (msg.type !== 'done') return;
    if (!S.flat.length) {
      setCount('0 处');
      empty(msg.scanned ? ('没找到「' + S.q + '」（查了 ' + msg.scanned + ' 页）') : ('没找到「' + S.q + '」'));
      return;
    }
    var cur = view.currentPage();
    var at = 0;
    for (var j = 0; j < S.flat.length; j++) { if (S.flat[j].page >= cur) { at = j; break; } }
    go(at);
  }

  function start(q) {
    if (S.ctl) { S.ctl.abort(); S.ctl = null; }
    S.q = q; S.flat = []; S.idx = -1; S.cache = {};
    view.clearHighlights();
    list.textContent = '';
    if (!q) { setCount('0 处'); list.hidden = true; return; }
    list.hidden = false;
    setCount('搜索中…');
    var ctl = new AbortController();
    S.ctl = ctl;
    fetch('/search/' + ID + '?q=' + encodeURIComponent(q), { signal: ctl.signal, cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.done) return;
            buffer += decoder.decode(chunk.value, { stream: true });
            var nl;
            while ((nl = buffer.indexOf('\\n')) >= 0) {
              var line = buffer.slice(0, nl);
              buffer = buffer.slice(nl + 1);
              if (!line.trim()) continue;
              try { onLine(JSON.parse(line)); } catch (e) { /* 半行 */ }
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') return;
        setCount('搜索失败');
        empty('搜索失败：' + err.message);
      })
      .then(function () { if (S.ctl === ctl) S.ctl = null; });
  }

  input.addEventListener('input', function () {
    clearTimeout(S.timer);
    var q = input.value.trim();
    S.timer = setTimeout(function () { start(q); }, 220);
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) prev(); else next(); return; }
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  document.getElementById('findPrev').addEventListener('click', function () { prev(); input.focus(); });
  document.getElementById('findNext').addEventListener('click', function () { next(); input.focus(); });
  document.getElementById('findClose').addEventListener('click', function () { close(); });
  var btn = document.getElementById('findBtn');
  if (btn) btn.addEventListener('click', function () { open(); });

  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      open();
      return;
    }
    if (e.key === 'F3') { e.preventDefault(); if (e.shiftKey) prev(); else next(); }
  });

  return { open: open, close: close, next: next, prev: prev, start: start };
}
`

/** 把搜索栏与命中列表的 HTML 拼一次，两个查看器共用。 */
const FIND_HTML = `
<div id="findbar" class="findbar" hidden>
  <input id="findInput" type="search" placeholder="全篇搜索（Ctrl+F）" autocomplete="off" spellcheck="false" aria-label="全文搜索">
  <span id="findCount" class="fcount">0 处</span>
  <button id="findPrev" title="上一处（Shift+Enter）">‹</button>
  <button id="findNext" title="下一处（Enter）">›</button>
  <button id="findClose" title="关闭（Esc）">×</button>
</div>
<div id="findList" class="findlist" hidden></div>
`

/** 两个查看器共用的目录面板样式：左侧抽屉、可筛选、条目按层级缩进。 */
const TOC_CSS = `
.tocbtn[hidden]{display:none}
.toc-mask{position:fixed;inset:0;z-index:9990;background:rgba(0,0,0,.35)}
.toc-mask[hidden]{display:none}
.toc-panel{position:fixed;top:0;left:0;bottom:0;z-index:9991;display:flex;flex-direction:column;width:min(340px,86vw);background:var(--panel);border-right:1px solid var(--panel-line);box-shadow:6px 0 26px var(--float-shadow)}
.toc-panel[hidden]{display:none}
.toc-head{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--muted-line)}
.toc-head b{font-weight:600;white-space:nowrap}
.toc-head input{flex:1 1 auto;min-width:0;height:28px;padding:0 8px;border:1px solid var(--btn-line);border-radius:6px;background:var(--input);color:var(--fg);font:inherit}
.toc-head button{width:28px;height:28px;padding:0;border:1px solid var(--btn-line);border-radius:6px;background:var(--btn);color:var(--fg);font:inherit;cursor:pointer}
.toc-head button:hover{background:var(--btn-hover)}
.toc-list{flex:1 1 auto;overflow:auto;padding:6px 0 28px}
.toc-item{display:block;width:100%;padding:5px 10px;border:0;background:none;color:var(--fg);font:13px/1.5 system-ui,"Segoe UI",sans-serif;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toc-item:hover{background:var(--item-hover);color:var(--fg)}
.toc-item.cur{background:var(--item-cur);color:var(--item-cur-fg)}
.toc-item:disabled{opacity:.42;cursor:default}
.toc-item:disabled:hover{background:none;color:var(--fg)}
.toc-item .tp{margin-left:8px;opacity:.5;font-size:12px;font-variant-numeric:tabular-nums}
.toc-empty{padding:14px 12px;opacity:.6;font-size:12px;line-height:1.6}
`

/** 目录面板的 HTML：工具栏按钮由各页面自己放，这里只出抽屉本体。 */
const TOC_HTML = `
<div id="tocMask" class="toc-mask" hidden></div>
<aside id="tocPanel" class="toc-panel" hidden aria-label="目录">
  <div class="toc-head"><b>目录</b><input id="tocFilter" type="search" placeholder="筛选标题" autocomplete="off" spellcheck="false" aria-label="筛选目录标题"><button id="tocClose" title="关闭（Esc）">×</button></div>
  <div id="tocList" class="toc-list"></div>
</aside>
`

/**
 * 目录面板逻辑：书签来自 /o/<id>，点条目跳到对应 PDF 页。
 * 没有书签的 PDF 不显示「目录」按钮——空入口比没有入口更烦人。
 */
const TOC_JS = `
function createToc(options) {
  var btn = document.getElementById('tocBtn');
  var panel = document.getElementById('tocPanel');
  var mask = document.getElementById('tocMask');
  var list = document.getElementById('tocList');
  var filter = document.getElementById('tocFilter');
  var closeBtn = document.getElementById('tocClose');
  if (!btn || !panel || !mask || !list || !filter) {
    return { load: function () {}, close: function () {}, open: function () {} };
  }
  var all = [];
  var loaded = false;

  function close() {
    panel.hidden = true;
    mask.hidden = true;
  }
  function open() {
    panel.hidden = false;
    mask.hidden = false;
    filter.focus();
  }
  function pick(entry, node) {
    if (!entry.p) return;
    var cur = list.querySelector('.toc-item.cur');
    if (cur) cur.classList.remove('cur');
    node.classList.add('cur');
    options.jump(entry.p);
    close();
  }
  function matches(entry, needle) {
    if (!needle) return true;
    return entry.t.toLowerCase().replace(/\\s+/g, '').indexOf(needle) >= 0;
  }
  function render() {
    var needle = filter.value.trim().toLowerCase().replace(/\\s+/g, '');
    list.textContent = '';
    var frag = document.createDocumentFragment();
    var shown = 0;
    for (var i = 0; i < all.length; i += 1) {
      var entry = all[i];
      if (!matches(entry, needle)) continue;
      var node = document.createElement('button');
      node.type = 'button';
      node.className = 'toc-item';
      node.style.paddingLeft = (10 + entry.d * 14) + 'px';
      node.title = entry.t + (entry.p ? '（第 ' + entry.p + ' 页）' : '');
      node.appendChild(document.createTextNode(entry.t));
      if (entry.p) {
        var badge = document.createElement('span');
        badge.className = 'tp';
        badge.textContent = 'p' + entry.p;
        node.appendChild(badge);
      } else {
        node.disabled = true;
      }
      (function (item, element) {
        element.addEventListener('click', function () { pick(item, element); });
      })(entry, node);
      frag.appendChild(node);
      shown += 1;
    }
    if (!shown) {
      var empty = document.createElement('div');
      empty.className = 'toc-empty';
      empty.textContent = all.length ? '没有匹配的标题' : '这份 PDF 没有书签';
      frag.appendChild(empty);
    }
    list.appendChild(frag);
  }
  function load() {
    if (loaded) return;
    loaded = true;
    fetch(options.url)
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (data) {
        var items = data && data.items ? data.items : [];
        all = items.filter(function (entry) { return entry && typeof entry.t === 'string' && entry.t; });
        if (!all.length) return;
        btn.hidden = false;
        render();
      })
      .catch(function () { /* 目录读不到不影响翻页 */ });
  }

  btn.addEventListener('click', function () { if (panel.hidden) open(); else close(); });
  if (closeBtn) closeBtn.addEventListener('click', close);
  mask.addEventListener('click', close);
  filter.addEventListener('input', render);
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !panel.hidden) {
      event.preventDefault();
      close();
    }
  });
  return { load: load, close: close, open: open };
}
`

/** 两个查看器共用的透明文本层：只负责选中、复制与引用，不参与页图渲染。 */
const TEXTLAYER_CSS = `
.pdftext-layer{position:absolute;inset:0;z-index:2;line-height:1;text-align:left;cursor:text;user-select:text;-webkit-user-select:text;overflow:hidden}
.pdftext-layer span{position:absolute;color:transparent;white-space:pre;transform-origin:0 0;cursor:text;user-select:text;-webkit-user-select:text}
.pdftext-layer span::selection{background:rgba(47,129,247,.38);color:transparent}
.pdfsel-bar{position:fixed;z-index:9998;display:none;align-items:center;gap:2px;padding:3px;border:1px solid var(--panel-line);border-radius:9px;background:var(--panel);box-shadow:0 6px 20px var(--float-shadow)}
.pdfsel-bar.on{display:inline-flex}
.pdfsel-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border:0;border-radius:6px;background:none;color:var(--fg);font:13px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;white-space:nowrap}
.pdfsel-btn:hover{background:var(--btn-hover)}
.pdfsel-btn:active{transform:translateY(1px)}
.pdfsel-btn svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.pdfsel-sep{width:1px;height:14px;margin:0 1px;background:var(--muted-line)}
.pdfmenu{position:fixed;z-index:9999;min-width:168px;padding:4px;border:1px solid var(--panel-line);border-radius:9px;background:var(--panel);box-shadow:0 8px 24px var(--float-shadow)}
.pdfmenu button{display:block;width:100%;height:30px;padding:0 10px;border:0;border-radius:6px;background:none;color:var(--fg);font:13px/1 system-ui,sans-serif;text-align:left;cursor:pointer;white-space:nowrap}
.pdfmenu button:hover{background:var(--btn-hover)}
.pdfmenu button:disabled{opacity:.45;cursor:default}
.pdfmenu button:disabled:hover{background:none}
.pdfmenu-sep{height:1px;margin:4px 2px;background:var(--muted-line)}
.pdfask{position:fixed;right:12px;bottom:12px;z-index:10000;display:none;flex-direction:column;width:min(380px,calc(100vw - 24px));max-height:min(62vh,560px);border:1px solid var(--panel-line);border-radius:12px;background:var(--panel);box-shadow:0 12px 32px var(--float-shadow);overflow:hidden}
.pdfask.on{display:flex}
.pdfask-head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--muted-line);color:var(--fg);font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
.pdfask-head b{flex:1;min-width:0;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pdfask-close{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:none;color:var(--fg);font:16px/1 system-ui,sans-serif;cursor:pointer;opacity:.66}
.pdfask-close:hover{background:var(--btn-hover);opacity:1}
.pdfask-log{flex:1;min-height:64px;max-height:calc(min(62vh,560px) - 92px);overflow:auto;padding:10px;display:flex;flex-direction:column;gap:8px;scrollbar-width:thin}
.pdfask-q{align-self:flex-end;max-width:88%;padding:6px 9px;border-radius:9px 9px 2px 9px;background:var(--item-cur);color:var(--item-cur-fg);font:12px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;white-space:pre-wrap;word-break:break-word}
.pdfask-a{align-self:flex-start;max-width:92%;padding:6px 9px;border-radius:9px 9px 9px 2px;background:var(--card);color:var(--fg);font:12px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;white-space:pre-wrap;word-break:break-word}
.pdfask-a.waiting{opacity:.6}
.pdfask-a.error{padding:0 2px;background:none;color:var(--toast-warn)}
.pdfask-note{align-self:center;max-width:92%;padding:2px 7px;border-radius:6px;background:var(--btn-hover);color:var(--fg);font:11px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;opacity:.8}
.pdfask-foot{display:flex;gap:6px;padding:8px;border-top:1px solid var(--muted-line)}
.pdfask input{flex:1;min-width:0;height:30px;padding:0 8px;border:1px solid var(--panel-line);border-radius:7px;background:var(--input);color:var(--fg);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;outline:none}
.pdfask input:focus{border-color:var(--link)}
.pdfask button.pdfask-send{flex:none;height:30px;padding:0 12px;border:1px solid var(--btn-line);border-radius:7px;background:var(--btn);color:var(--fg);font:12px/1 system-ui,sans-serif;cursor:pointer}
.pdfask button.pdfask-send:hover{background:var(--btn-hover)}
.pdfask button.pdfask-send:disabled{opacity:.5;cursor:default}
`

/**
 * 文本层：拿服务端给出的 scale=1 版面坐标，在页图上铺一层透明文字。
 * 底图仍是渲染出来的页图，这一层只负责浏览器的拖选与复制；搜索高亮另有一层。
 * 字号按页宽比例换算；每段文字量一次自然宽度，再用 scaleX 对到 PDF 片段宽度，
 * 这样选中框和页图上的字对得齐（与 PDF.js TextLayer 是同一套做法）。
 */
const TEXTLAYER_JS = `
/** 首次加载先别写状态：等恢复查询读完，免得刚开页就把上一次的位置盖掉。 */
var stateReady = true;

/** 把当前查看状态记到查看服务：文档预览重开时按这个恢复页码与模式。 */
function pdfPostState(mode, page) {
  try {
    var n = Math.round(Number(page) || 0);
    if (!stateReady || !(n > 0)) return;
    fetch('/state', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ID, mode: mode === 'book' ? 'book' : 'single', page: n })
    }).catch(function () {});
  } catch (error) {}
}

var pdfText = (function () {
  var layers = [];
  var copyButton = null;
  var quoteButton = null;
  var bar = null;
  var quoteLength = 0;
  var quoteWait = null;
  /** 按下「引用」那一刻的选区：按钮 click 前焦点变化可能把选区收掉。 */
  var pendingQuote = null;
  var menu = null;
  var copyTimer = null;
  var suppressUntil = 0;
  /** 页内问答面板：选中文字后点「问答」弹出，直接流式回答，可追问。 */
  var askPanel = null;
  var askInput = null;
  var askCaption = null;
  var askLog = null;
  var askSend = null;
  var askText = '';
  var askPage = 0;
  var askFile = '';
  var askName = '';
  var askSession = '';
  var askHistory = [];
  var askBusy = false;
  var askController = null;
  var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i].target.__pdfTextEntry;
      if (entry) layoutEntry(entry);
    }
  }) : null;

  function layoutEntry(entry) {
    var host = entry.layer.parentElement;
    var shown = host ? host.clientWidth : entry.layer.clientWidth;
    if (!shown || !entry.baseWidth) return;
    // 文字层保持建好时的固定版面，改宽度只换一个缩放：不重排、不重写字形。
    entry.layer.style.transform = 'scale(' + (shown / entry.baseWidth).toFixed(5) + ')';
  }

  function forget(layer) {
    var entry = layer.__pdfText;
    if (!entry) return;
    var at = layers.indexOf(entry);
    if (at >= 0) layers.splice(at, 1);
    var host = layer.parentElement;
    if (host && host.__pdfTextEntry === entry) host.__pdfTextEntry = null;
    layer.__pdfText = null;
  }

  function build(layer, data) {
    layer.textContent = '';
    forget(layer);
    if (!data || !data.items || !data.items.length || !(data.width > 0) || !(data.height > 0)) return false;
    var fragment = document.createDocumentFragment();
    var spans = [];
    for (var i = 0; i < data.items.length; i += 1) {
      var item = data.items[i];
      if (!item || typeof item.s !== 'string' || !item.s) continue;
      var span = document.createElement('span');
      span.textContent = item.s.replace(/[\\r\\n]+/g, ' ');
      span.setAttribute('role', 'presentation');
      span.__height = item.h > 0 ? item.h : 10;
      span.__width = item.w > 0 ? item.w : 0;
      span.style.left = (100 * item.x / data.width).toFixed(3) + '%';
      span.style.top = (100 * item.y / data.height).toFixed(3) + '%';
      // 字号写成页面宽度的百分点：父层字号一换，整层自动缩放。
      span.style.fontSize = (100 * span.__height / data.width).toFixed(4) + '%';
      fragment.appendChild(span);
      spans.push(span);
    }
    if (!spans.length) return false;
    // 版面固定在建好时的那把尺上（字号＝像素、位置＝百分比）；之后页面缩放只改整层
    // 的一个 scale，浏览器不用重新排版、也不用重写字形。文字层因此不再吃掉缩放时间。
    var fontWidth = layer.clientWidth
      || (layer.parentElement ? layer.parentElement.clientWidth : 0)
      || data.width;
    var fontScale = fontWidth / data.width;
    layer.style.fontSize = fontWidth + 'px';
    layer.style.width = Math.round(fontWidth) + 'px';
    layer.style.height = Math.round(fontWidth * data.height / data.width) + 'px';
    layer.style.transformOrigin = '0 0';
    layer.style.transform = 'scale(1)';
    layer.appendChild(fragment);
    // 先全部量、再全部写：边量边写会逼出几百次重排，这是首屏卡顿的大头。
    var naturals = new Array(spans.length);
    for (var r = 0; r < spans.length; r += 1) naturals[r] = spans[r].getBoundingClientRect().width;
    for (var k = 0; k < spans.length; k += 1) {
      var sp = spans[k];
      var natural = naturals[k];
      if (natural > 0.01 && sp.__width > 0.01) {
        var sx = (sp.__width * fontScale) / natural;
        if (sx > 0.05 && sx < 20) sp.style.transform = 'scaleX(' + sx.toFixed(4) + ')';
      }
    }
    var entry = { layer: layer, data: data, spans: spans, baseWidth: fontWidth };
    layer.__pdfText = entry;
    var host = layer.parentElement;
    if (host) host.__pdfTextEntry = entry;
    layers.push(entry);
    if (observer && host) observer.observe(host);
    layoutEntry(entry);
    return true;
  }

  function clear(layer) {
    if (!layer) return;
    if (layer.__pdfTextAbort) {
      try { layer.__pdfTextAbort.abort(); } catch (error) {}
      layer.__pdfTextAbort = null;
    }
    forget(layer);
    layer.textContent = '';
    hideCopy();
    hideMenu();
  }

  function load(layer, id, page, callbacks) {
    callbacks = callbacks || {};
    clear(layer);
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    layer.__pdfTextAbort = controller;
    return fetch('/l/' + id + '/' + page, { cache: 'no-store', signal: controller ? controller.signal : undefined })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (controller && controller.signal.aborted) return;
        if (!build(layer, data) && callbacks.onEmpty) callbacks.onEmpty(page);
      })
      .catch(function (error) {
        if (error && error.name === 'AbortError') return;
        if (callbacks.onError) callbacks.onError(page, error);
      })
      .then(function () {
        if (layer.__pdfTextAbort === controller) layer.__pdfTextAbort = null;
      });
  }

  function selectAll() {
    var first = null;
    var last = null;
    for (var i = 0; i < layers.length; i += 1) {
      var spans = layers[i].spans;
      if (!spans.length || !spans[0].isConnected) continue;
      if (!first) first = spans[0];
      last = spans[spans.length - 1];
    }
    if (!first || !last || !first.firstChild || !last.firstChild) return false;
    var range = document.createRange();
    range.setStart(first.firstChild, 0);
    range.setEnd(last.firstChild, last.firstChild.length);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function layerOf(node) {
    var element = node && (node.nodeType === 1 ? node : node.parentElement);
    return element && element.closest ? element.closest('.pdftext-layer') : null;
  }

  function selectionIn(layer) {
    var selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return '';
    var anchorLayer = layerOf(selection.anchorNode);
    if (!anchorLayer) return '';
    if (layer && anchorLayer !== layer) return '';
    return selection.toString().replace(/\\u0000/g, '');
  }

  function notify(name, text) {
    try {
      document.dispatchEvent(new CustomEvent(name, { detail: { length: text ? text.length : 0 } }));
    } catch (error) {}
  }

  function notifyLength(name, length) {
    try {
      document.dispatchEvent(new CustomEvent(name, { detail: { length: length || 0 } }));
    } catch (error) {}
  }

  function copied(text) {
    suppressUntil = Date.now() + 500;
    hideCopy();
    hideMenu();
    notify('pdf-text-copied', text);
  }

  function failed() {
    suppressUntil = Date.now() + 500;
    hideCopy();
    hideMenu();
    notify('pdf-text-copy-failed', '');
  }

  function fallbackCopy(text) {
    var selection = window.getSelection();
    var saved = [];
    for (var i = 0; selection && i < selection.rangeCount; i += 1) saved.push(selection.getRangeAt(i).cloneRange());
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
    if (area.parentNode) area.parentNode.removeChild(area);
    try {
      if (selection) {
        selection.removeAllRanges();
        for (var j = 0; j < saved.length; j += 1) selection.addRange(saved[j]);
      }
    } catch (error) {}
    if (ok) copied(text); else failed();
  }

  function copyText(text) {
    if (!text) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () { copied(text); }, function () { fallbackCopy(text); });
      return;
    }
    fallbackCopy(text);
  }

  /** 页码：选区落在哪一页。整本浏览每页带 data-page，单页查看器的页面容器也带。 */
  function pageOfNode(node) {
    var layer = layerOf(node);
    var host = layer && layer.closest ? layer.closest('[data-page]') : null;
    if (host) {
      var n = Number(host.getAttribute('data-page'));
      if (n > 0) return n;
    }
    return layer && layer.__pdfPage ? (Number(layer.__pdfPage) || 0) : 0;
  }

  /** 当前选区：文字与所属页；空选中返回 null。 */
  function quotedSelection() {
    var text = selectionIn(null);
    if (!text || !text.trim()) return null;
    var selection = window.getSelection();
    return { text: text, page: pageOfNode(selection && selection.anchorNode) };
  }

  /**
   * 交给 DSH 输入框：先试 postMessage（文档预览里的同进程框），宿主插进草稿后回 ack；
   * 1.2 秒没回执就改投服务端排队箱——独立标签是 Electron webview，postMessage 到不了 DSH。
   */
  function quoteTextBlock(text, node) {
    if (!text || !text.trim()) return;
    suppressUntil = Date.now() + 600;
    hideCopy();
    hideMenu();
    clearTimeout(quoteWait);
    quoteLength = text.length;
    var payload = {
      source: 'dsh-pdf-jump',
      kind: 'quote',
      text: text,
      page: pageOfNode(node),
      file: typeof PDF_PATH === 'string' ? PDF_PATH : '',
      name: typeof PDF_NAME === 'string' ? PDF_NAME : '',
      // 带上会话 id：就算宿主没记住这条 iframe，也能按会话找到输入框。
      session: typeof PDF_SESSION === 'string' ? PDF_SESSION : ''
    };
    // 独立标签（Electron webview）是顶层窗口，没有能喊话的宿主窗口：直接投递排队，
    // 别等 postMessage 超时——那 1 秒多就是「插入慢」的来源。
    var isTopFrame = false;
    try { isTopFrame = window.parent === window } catch (error) { isTopFrame = true }
    function postQuote() {
      fetch('/q', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        showToast('引用已送出，正在插进输入框…', true);
      }).catch(function () {
        notifyLength('pdf-text-quote-failed', 0);
      });
    }
    if (isTopFrame) { postQuote(); return; }
    // 文档预览的 iframe：直接喊话，回执通常几十毫秒；600ms 没回执再退回排队。
    quoteWait = setTimeout(function () {
      quoteWait = null;
      postQuote();
    }, 600);
    try {
      // 侧栏阅读器可能是两层框（查看页 ← 浏览器壳 ← DSH 窗口），只发给 parent 会丢在中间那层。
      // 往 parent 和 top 都发一次；同一个窗口只发一次。
      var sent = [];
      [window.parent, window.top].forEach(function (win) {
        if (!win || sent.indexOf(win) >= 0) return;
        sent.push(win);
        try { win.postMessage(payload, '*'); } catch (error) {
          // 跨源被拒就换下一个目标
        }
      });
    } catch (error) {
      clearTimeout(quoteWait);
      quoteWait = null;
      notifyLength('pdf-text-quote-failed', 0);
    }
  }

  function quoteSelection() {
    var quote = quotedSelection();
    if (quote) quoteTextBlock(quote.text, window.getSelection() && window.getSelection().anchorNode);
  }

  /** 面板里的提示：与页面 toast 共用。 */
  function askToast(message, ok) {
    showToast(message, !!ok);
  }

  function ensureAskPanel() {
    if (askPanel && askPanel.isConnected) return askPanel;
    askPanel = document.createElement('div');
    askPanel.className = 'pdfask';
    askPanel.setAttribute('role', 'dialog');
    askPanel.setAttribute('aria-label', '对选中的文字提问');

    var head = document.createElement('div');
    head.className = 'pdfask-head';
    askCaption = document.createElement('b');
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'pdfask-close';
    close.setAttribute('aria-label', '关闭问答面板');
    close.textContent = '×';
    close.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      hideAsk();
    });
    head.appendChild(askCaption);
    head.appendChild(close);

    askLog = document.createElement('div');
    askLog.className = 'pdfask-log';

    var foot = document.createElement('div');
    foot.className = 'pdfask-foot';
    askInput = document.createElement('input');
    askInput.type = 'text';
    askInput.setAttribute('maxlength', '500');
    askInput.placeholder = '问这段内容，回车发送；留空＝解释这段内容';
    askInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitAsk();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideAsk();
      }
    });
    askSend = document.createElement('button');
    askSend.type = 'button';
    askSend.className = 'pdfask-send';
    askSend.textContent = '发送';
    askSend.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      submitAsk();
    });
    foot.appendChild(askInput);
    foot.appendChild(askSend);

    askPanel.appendChild(head);
    askPanel.appendChild(askLog);
    askPanel.appendChild(foot);
    askPanel.addEventListener('mousedown', function (event) { event.stopPropagation(); });
    document.body.appendChild(askPanel);
    return askPanel;
  }

  function askScrollToEnd() {
    if (askLog) askLog.scrollTop = askLog.scrollHeight;
  }

  function askBubble(text, kind) {
    var el = document.createElement('div');
    el.className = kind === 'q' ? 'pdfask-q' : 'pdfask-a';
    el.textContent = text;
    askLog.appendChild(el);
    askScrollToEnd();
    return el;
  }

  /** 面板里一行小字：这次问答带的是整本、节选还是只有选中内容。 */
  function noteAskContext(info) {
    if (!askLog) return;
    var note = document.createElement('div');
    note.className = 'pdfask-note';
    if (info.mode === 'full') note.textContent = '已带整本手册 ' + info.total + ' 页';
    else if (info.mode === 'excerpt') note.textContent = '文档 ' + info.total + ' 页；按问题相关度带了 ' + info.pages + ' 页';
    else note.textContent = '没取到文档文字，只按选中内容回答';
    askLog.appendChild(note);
    askScrollToEnd();
  }

  function hideAsk() {
    if (askController) {
      try { askController.abort(); } catch (error) {}
      askController = null;
    }
    askBusy = false;
    if (askSend) askSend.disabled = false;
    if (askPanel) askPanel.classList.remove('on');
  }

  /** 打开问答面板：先把选区与出处固定下来；输入框拿焦点后选区收掉也不影响发送。 */
  function showAsk(text, page) {
    if (!text || !text.trim()) return;
    askText = text;
    askPage = page || 0;
    askFile = typeof PDF_PATH === 'string' ? PDF_PATH : '';
    askName = typeof PDF_NAME === 'string' ? PDF_NAME : '';
    askSession = typeof PDF_SESSION === 'string' ? PDF_SESSION : '';
    suppressUntil = Date.now() + 600;
    hideCopy();
    hideMenu();
    var panel = ensureAskPanel();
    askCaption.textContent = (askName || 'PDF')
      + (askPage > 0 ? ' · 第 ' + askPage + ' 页' : '')
      + ' · 选中 ' + text.length + ' 字';
    askLog.textContent = '';
    // 面板关过再开，前面的问答还在：按顺序铺回日志，接着问。
    for (var i = 0; i < askHistory.length; i += 1) {
      askBubble(askHistory[i].q, 'q');
      askBubble(askHistory[i].a, 'a');
    }
    askInput.value = '';
    askInput.placeholder = askHistory.length ? '接着问整本文档，回车发送' : '问这段内容，回车发送；留空＝解释这段内容';
    askSend.disabled = false;
    panel.classList.add('on');
    askScrollToEnd();
    try { askInput.focus({ preventScroll: true }); } catch (error) { askInput.focus(); }
  }

  function submitAsk() {
    if (askBusy) return;
    if (!askText) { hideAsk(); return; }
    var raw = askInput ? askInput.value.trim() : '';
    var question = raw || (askHistory.length === 0 ? '解释这段内容' : '');
    if (!question) {
      if (askInput) askInput.focus();
      return;
    }
    askInput.value = '';
    askBusy = true;
    askSend.disabled = true;
    var staleNotes = askLog ? askLog.querySelectorAll('.pdfask-note') : [];
    for (var n = 0; n < staleNotes.length; n += 1) staleNotes[n].remove();
    askBubble(question, 'q');
    var answerEl = askBubble('思考中…', 'a');
    answerEl.classList.add('waiting');
    var answer = '';
    var failed = false;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    askController = controller;

    function handleChunk(chunk) {
      if (!chunk) return;
      if (chunk.type === 'context') { noteAskContext(chunk); return; }
      if (chunk.type === 'delta' && typeof chunk.text === 'string' && chunk.text) {
        if (!answer) {
          answerEl.classList.remove('waiting');
          answerEl.textContent = '';
        }
        answer += chunk.text;
        answerEl.textContent = answer;
        askScrollToEnd();
        return;
      }
      if (chunk.type === 'error') {
        failed = true;
        answerEl.classList.remove('waiting');
        var message = typeof chunk.message === 'string' ? chunk.message : '问答没成功';
        if (answer) {
          askBubble(message, 'a').classList.add('error');
        } else {
          answerEl.classList.add('error');
          answerEl.textContent = message;
        }
      }
    }

    function finish() {
      answerEl.classList.remove('waiting');
      if (answer && !failed) {
        askHistory.push({ q: question, a: answer });
        if (askHistory.length > 6) askHistory.shift();
      }
      askBusy = false;
      askSend.disabled = false;
      if (askInput) {
        try { askInput.focus({ preventScroll: true }); } catch (error) { askInput.focus(); }
      }
      askScrollToEnd();
    }

    function fail(error) {
      if (error && error.name === 'AbortError') return;
      var message = '问答没成功：' + (error && error.message ? error.message : String(error));
      if (!answer) {
        answerEl.classList.remove('waiting');
        answerEl.classList.add('error');
        answerEl.textContent = message;
      } else {
        answerEl.classList.remove('waiting');
        askBubble(message, 'a').classList.add('error');
      }
      askToast(message);
      finish();
    }

    fetch('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller ? controller.signal : undefined,
      body: JSON.stringify({
        sessionId: askSession,
        id: ID,
        text: askText,
        question: question,
        page: askPage,
        file: askFile,
        name: askName,
        history: askHistory
      })
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return null; }).then(function (body) {
          var message = body && typeof body.message === 'string' ? body.message : ('HTTP ' + res.status);
          throw new Error(message);
        });
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        return res.text().then(function (text) {
          text.split('\\n').forEach(function (line) {
            if (!line.trim()) return;
            try { handleChunk(JSON.parse(line)); } catch (error) {}
          });
          finish();
        });
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      function pump() {
        return reader.read().then(function (result) {
          if (result.done) {
            if (buffer.trim()) {
              try { handleChunk(JSON.parse(buffer)); } catch (error) {}
            }
            finish();
            return;
          }
          buffer += decoder.decode(result.value, { stream: true });
          var lines = buffer.split('\\n');
          buffer = lines.pop();
          lines.forEach(function (line) {
            if (!line.trim()) return;
            try { handleChunk(JSON.parse(line)); } catch (error) {}
          });
          return pump();
        });
      }
      return pump();
    }).catch(fail).then(function () {
      if (askController === controller) askController = null;
      if (askBusy) {
        askBusy = false;
        askSend.disabled = false;
      }
    });
  }

  /** 图标走 currentColor，和标签一个颜色；两个按钮同一套线宽。 */
  var ICON_QUOTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 7.5H7.2A2.2 2.2 0 0 0 5 9.7v2.1A2.2 2.2 0 0 0 7.2 14h2.3V7.5Z"/><path d="M9.5 14c0 1.9-1 3.1-2.6 3.8"/><path d="M18.5 7.5h-2.3A2.2 2.2 0 0 0 14 9.7v2.1a2.2 2.2 0 0 0 2.2 2.2h2.3V7.5Z"/><path d="M18.5 14c0 1.9-1 3.1-2.6 3.8"/></svg>'
  var ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M15 5.6A2.6 2.6 0 0 0 12.4 3H5.6A2.6 2.6 0 0 0 3 5.6v6.8A2.6 2.6 0 0 0 5.6 15"/></svg>'
  var ICON_ASK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 5.5h15v10h-9.2l-3.6 3.4v-3.4H4.5Z"/><path d="M10.3 9.2a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.6-.8 1.2v.4"/><circle cx="12.1" cy="14.2" r=".5" fill="currentColor" stroke="none"/></svg>'

  function ensureBar() {
    if (bar && bar.isConnected) return bar;
    bar = document.createElement('div');
    bar.className = 'pdfsel-bar';
    quoteButton = document.createElement('button');
    quoteButton.type = 'button';
    quoteButton.className = 'pdfsel-btn';
    quoteButton.innerHTML = ICON_QUOTE + '<span>引用</span>';
    quoteButton.setAttribute('aria-label', '把选中的文字引用到 DSH 输入框');
    quoteButton.addEventListener('mousedown', function (event) {
      event.preventDefault();
      event.stopPropagation();
      // 先记下这段选区：点按钮时焦点一动，有的浏览器会把选区收掉。
      pendingQuote = quotedSelection();
    });
    quoteButton.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var quote = quotedSelection() || pendingQuote;
      pendingQuote = null;
      if (quote) quoteTextBlock(quote.text, window.getSelection() && window.getSelection().anchorNode);
    });
    copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'pdfsel-btn';
    copyButton.innerHTML = ICON_COPY + '<span>复制</span>';
    copyButton.setAttribute('aria-label', '复制选中的文字');
    copyButton.addEventListener('mousedown', function (event) {
      event.preventDefault();
      event.stopPropagation();
    });
    copyButton.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      copyText(selectionIn(null));
    });
    var askButton = document.createElement('button');
    askButton.type = 'button';
    askButton.className = 'pdfsel-btn';
    askButton.innerHTML = ICON_ASK + '<span>问答</span>';
    askButton.setAttribute('aria-label', '对选中的文字提问，在侧栏开一个临时问答会话');
    askButton.addEventListener('mousedown', function (event) {
      event.preventDefault();
      event.stopPropagation();
      // 先记下选区：点按钮时焦点一动，有的浏览器会把选区收掉。
      pendingQuote = quotedSelection();
    });
    askButton.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var quote = quotedSelection() || pendingQuote;
      pendingQuote = null;
      if (quote) showAsk(quote.text, quote.page);
    });
    var sep = document.createElement('span');
    sep.className = 'pdfsel-sep';
    var sep2 = document.createElement('span');
    sep2.className = 'pdfsel-sep';
    bar.appendChild(quoteButton);
    bar.appendChild(sep);
    bar.appendChild(copyButton);
    bar.appendChild(sep2);
    bar.appendChild(askButton);
    document.body.appendChild(bar);
    return bar;
  }

  function hideCopy() {
    if (bar) bar.classList.remove('on');
  }

  function hideMenu() {
    if (!menu) return;
    if (menu.parentNode) menu.parentNode.removeChild(menu);
    menu = null;
  }

  function updateCopyButton() {
    if (Date.now() < suppressUntil) { hideCopy(); return; }
    if (menu) { hideCopy(); return; }
    if (!quotedSelection()) { hideCopy(); return; }
    var selection = window.getSelection();
    var rects = selection.getRangeAt(0).getClientRects();
    var rect = null;
    for (var i = rects.length - 1; i >= 0; i -= 1) {
      var box = rects[i];
      if (box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight) { rect = box; break; }
    }
    if (!rect) { hideCopy(); return; }
    var element = ensureBar();
    element.classList.add('on');
    var width = element.offsetWidth > 0 ? element.offsetWidth : 150;
    var left = rect.right + 8;
    var top = rect.bottom + 8;
    if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8);
    if (top + 36 > window.innerHeight) top = Math.max(8, rect.top - 36);
    element.style.left = left + 'px';
    element.style.top = top + 'px';
  }

  function showMenu(x, y, layer) {
    hideMenu();
    hideCopy();
    var selected = selectionIn(layer);
    var quoteItem = document.createElement('button');
    quoteItem.type = 'button';
    quoteItem.textContent = '引用选中到输入框';
    quoteItem.disabled = selected.length === 0;
    quoteItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    quoteItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (selected) quoteTextBlock(selected, layer);
      hideMenu();
    });

    var askItem = document.createElement('button');
    askItem.type = 'button';
    askItem.textContent = '问答选中内容';
    askItem.disabled = selected.length === 0;
    askItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    askItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (selected) {
        var selection = window.getSelection();
        showAsk(selected, pageOfNode(selection && selection.anchorNode) || pageOfNode(layer));
      }
      hideMenu();    });

    var copyItem = document.createElement('button');
    copyItem.type = 'button';
    copyItem.textContent = '复制';
    copyItem.disabled = selected.length === 0;
    copyItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    copyItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (selected) copyText(selected);
      hideMenu();
    });

    var pageItem = document.createElement('button');
    pageItem.type = 'button';
    pageItem.textContent = '复制本页文字';
    pageItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    pageItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var pageText = layer ? layer.textContent.replace(/\\u0000/g, '') : '';
      if (pageText) copyText(pageText); else failed();
      hideMenu();
    });

    var quotePageItem = document.createElement('button');
    quotePageItem.type = 'button';
    quotePageItem.textContent = '引用本页文字到输入框';
    quotePageItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    quotePageItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var quoted = layer ? layer.textContent.replace(/\\u0000/g, '') : '';
      if (quoted.trim()) quoteTextBlock(quoted, layer); else notifyLength('pdf-text-quote-failed', 0);
      hideMenu();
    });

    var allItem = document.createElement('button');
    allItem.type = 'button';
    allItem.textContent = '全选';
    allItem.addEventListener('mousedown', function (event) { event.preventDefault(); event.stopPropagation(); });
    allItem.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      selectAll();
      hideMenu();
    });

    var sep = document.createElement('div');
    sep.className = 'pdfmenu-sep';
    menu = document.createElement('div');
    menu.className = 'pdfmenu';
    menu.appendChild(quoteItem);
    menu.appendChild(askItem);
    menu.appendChild(quotePageItem);
    menu.appendChild(sep);
    menu.appendChild(copyItem);
    menu.appendChild(pageItem);
    menu.appendChild(allItem);
    document.body.appendChild(menu);
    var left = Math.min(x + 2, window.innerWidth - menu.offsetWidth - 8);
    var top = Math.min(y + 2, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  }

  document.addEventListener('selectionchange', function () {
    clearTimeout(copyTimer);
    copyTimer = setTimeout(updateCopyButton, 80);
  });
  document.addEventListener('mouseup', function () {
    clearTimeout(copyTimer);
    copyTimer = setTimeout(updateCopyButton, 30);
  });
  document.addEventListener('mousedown', function (event) {
    if (bar && bar.contains(event.target)) return;
    if (menu && menu.contains(event.target)) return;
    if (askPanel && askPanel.contains(event.target)) return;
    hideCopy();
    hideMenu();
  });

  // 宿主插进草稿后回的 ack：有了它才说「引用了」，回执是 false 或超时就报没接上。
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.source !== 'dsh-pdf-jump-host') return;
    if (data.kind !== 'quote-ack') return;
    if (!quoteWait) return;
    clearTimeout(quoteWait);
    quoteWait = null;
    if (data.ok) { notifyLength('pdf-text-quoted', quoteLength); return; }
    var reason = typeof data.reason === 'string' ? data.reason : '';
    if (reason === 'insert-false') showToast('输入框这会儿不收引用：等这一轮生成完，或把输入框清空后再点一次');
    else if (reason === 'no-service') showToast('引用通路没起来：重启 DSH 后再试一次');
    else if (reason === 'no-session') showToast('没接上会话：请在会话里重新打开这个 PDF，再选字点「引用」');
    else if (reason === 'no-input') showToast('没找到输入框接口：把这条提示告诉我，我按它定位');
    else if (reason.indexOf('error:') === 0) showToast('引用失败：' + reason.slice(6));
    else showToast('引用没送到输入框，再点一次试试');
  });
  document.addEventListener('contextmenu', function (event) {
    var layer = layerOf(event.target);
    if (!layer) return;
    event.preventDefault();
    showMenu(event.clientX, event.clientY, layer);
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    hideCopy();
    hideMenu();
    hideAsk();
  });
  window.addEventListener('scroll', function () { hideCopy(); hideMenu(); }, true);
  document.addEventListener('scroll', function () { hideCopy(); hideMenu(); }, true);
  window.addEventListener('resize', function () { hideCopy(); hideMenu(); });

  document.addEventListener('copy', function (event) {
    var selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    var node = selection.anchorNode;
    var element = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!element || !element.closest || !element.closest('.pdftext-layer')) return;
    var text = selection.toString().replace(/\\u0000/g, '');
    if (!text) return;
    try {
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
      copied(text);
    } catch (error) { /* 交回浏览器默认复制 */ }
  });

  document.addEventListener('keydown', function (event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.key !== 'a' && event.key !== 'A') return;
    var tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (selectAll()) event.preventDefault();
  });

  return { load: load, clear: clear, build: build, selectAll: selectAll, hideCopy: hideCopy };
})();
`

/** 两个查看器共用：按住滚轮拖动时的手型与「别把这一下当选择」的临时样式。 */
const PAN_CSS = `
body.pdf-panning{cursor:grabbing;user-select:none;-webkit-user-select:none}
body.pdf-panning *{cursor:grabbing !important}
`

/**
 * 按住滚轮（中键）拖动平移：画面就在滚动容器里，平移＝改 scrollLeft / scrollTop。
 * 只认中键按下，左键的拖选、引用、复制一点不动；中键同时掐掉浏览器自带的自动滚动圈。
 */
const PAN_JS = `
function enableWheelPan(scroller) {
  if (!scroller || scroller.__pdfPan) return;
  scroller.__pdfPan = true;
  var panning = false;
  var pointerId = null;
  var lastX = 0;
  var lastY = 0;

  function stop() {
    if (!panning) return;
    panning = false;
    document.body.classList.remove('pdf-panning');
    if (pointerId !== null) {
      try { scroller.releasePointerCapture(pointerId); } catch (error) {}
      pointerId = null;
    }
  }

  scroller.addEventListener('mousedown', function (event) {
    if (event.button === 1) event.preventDefault();
  });

  scroller.addEventListener('pointerdown', function (event) {
    if (event.button !== 1) return;
    event.preventDefault();
    panning = true;
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    try { scroller.setPointerCapture(pointerId); } catch (error) {}
    document.body.classList.add('pdf-panning');
    var selection = window.getSelection && window.getSelection();
    if (selection && selection.removeAllRanges) selection.removeAllRanges();
  });

  scroller.addEventListener('pointermove', function (event) {
    if (!panning) return;
    var dx = event.clientX - lastX;
    var dy = event.clientY - lastY;
    if (!dx && !dy) return;
    lastX = event.clientX;
    lastY = event.clientY;
    scroller.scrollLeft -= dx;
    scroller.scrollTop -= dy;
    event.preventDefault();
  });

  scroller.addEventListener('pointerup', stop);
  scroller.addEventListener('pointercancel', stop);
  scroller.addEventListener('auxclick', function (event) {
    if (event.button === 1) event.preventDefault();
  });
  // 指针在窗口外松开时也要恢复，别让抓手光标卡住。
  window.addEventListener('blur', stop);
}
`

/** 两个查看器共用：把一次重活排到首屏之后，页面先出来、细节随后补。 */
const IDLE_JS = `
function whenIdle(fn) {
  if (typeof requestIdleCallback === 'function') { requestIdleCallback(fn, { timeout: 500 }); return; }
  setTimeout(fn, 16);
}
`

/** 两个查看器共用：缩放读数与「更多」菜单的样式，窄侧栏里工具栏收成一行。 */
const TOOLBAR_CSS = `
.zoomchip{min-width:46px;padding:0 8px;font-variant-numeric:tabular-nums}
.more{position:relative;display:inline-flex}
.morebtn{min-width:26px;padding:0 6px;font-size:15px;line-height:1;letter-spacing:1px}
.moremenu{position:absolute;right:0;top:calc(100% + 6px);z-index:30;min-width:136px;padding:4px;border:1px solid var(--panel-line);border-radius:9px;background:var(--panel);box-shadow:0 8px 24px var(--float-shadow)}
.moremenu[hidden]{display:none}
.moremenu button{display:block;width:100%;height:30px;padding:0 10px;border:0;border-radius:6px;background:none;color:var(--fg);font:13px/1 system-ui,sans-serif;text-align:left;cursor:pointer;white-space:nowrap}
.moremenu button:hover{background:var(--btn-hover)}
.barrow{display:flex;align-items:center;gap:4px;min-width:0;flex:1 1 100%}
.barrow>*{flex:0 0 auto}
.barrow>b{flex:0 1 auto;min-width:0}
.barrow button,.barrow input,.barrow .total,.barrow .jump{white-space:nowrap}
@media (max-width:400px){.barrow .total{display:none}}
`

/**
 * 「更多」菜单：放大、缩小、重置缩放、整本浏览 / 单页模式、切换外观都收在这里，
 * 工具栏只留翻页、搜索、目录和缩放读数，窄侧栏里不再换行。
 */
const TOOLBAR_JS = `
function enableMoreMenu(handlers) {
  var wrap = document.getElementById('moreWrap');
  var btn = document.getElementById('moreBtn');
  var menu = document.getElementById('moreMenu');
  if (!wrap || !btn || !menu) return;
  function close() {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }
  btn.addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    if (menu.hidden) {
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    } else {
      close();
    }
  });
  menu.addEventListener('click', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('button[data-more]') : null;
    if (!target) return;
    var action = target.getAttribute('data-more');
    if (action === 'zoomIn') handlers.zoom(0.1);
    else if (action === 'zoomOut') handlers.zoom(-0.1);
    else if (action === 'zoomReset') handlers.zoom(0);
    else if (action === 'view') { handlers.view(); close(); }
    else if (action === 'theme') close();
  });
  document.addEventListener('mousedown', function (event) {
    if (wrap.contains(event.target)) return;
    close();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') close();
  });
}
`

function buildHtml({ id, file, printed, total, session, restore }) {
  const title = `${sourceName(file)} · 第 ${printed} 页`
  const src = `/p/${id}/${printed}.png`
  const suffix = session ? `?session=${encodeURIComponent(session)}` : ''
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
${themeBootScript(readTheme())}
<style>
${THEME_CSS}
html,body{margin:0;height:100%;overflow:hidden}
*{box-sizing:border-box}
body{background:var(--bg);color:var(--fg);font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.bar{position:relative;z-index:9;display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 9px;background:var(--bar);border-bottom:1px solid var(--bar-line);box-shadow:var(--bar-shadow)}
.bar b{font-weight:600;min-width:0;max-width:34%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button,.btn{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:26px;padding:0 7px;border:1px solid var(--btn-line);border-radius:6px;background:var(--btn);color:var(--fg);font:inherit;cursor:pointer}
button:hover,.btn:hover{background:var(--btn-hover)}
button:active{transform:translateY(1px)}
#page{width:56px;height:26px;text-align:center;border:1px solid var(--btn-line);border-radius:6px;background:var(--input);color:var(--fg);font:inherit}
.total{opacity:.65}
main{display:block;overflow:auto;overflow-anchor:none;padding:14px 12px 40px;height:calc(100vh - 48px)}
.wrap{position:relative;width:100%;max-width:100%;margin:0 auto}
img{display:block;width:100%;max-width:none;height:auto;background:#fff;box-shadow:var(--page-shadow);border-radius:2px}
#spinner{position:absolute;top:10px;left:50%;transform:translateX(-50%);padding:4px 12px;border-radius:999px;background:rgba(0,0,0,.7);color:#eee;font-size:12px;display:none}
#spinner.on{display:block}
#toast{position:fixed;left:50%;bottom:18px;z-index:10000;transform:translateX(-50%);max-width:80%;padding:8px 14px;border-radius:8px;background:var(--toast-bg);border:1px solid var(--toast-line);color:var(--toast-warn);font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;display:none}
#toast.on{display:block}
#toast.ok{color:var(--toast-ok);border-color:var(--toast-ok-line)}
${FIND_CSS}
${TEXTLAYER_CSS}
${PAN_CSS}
${TOOLBAR_CSS}
${TOC_CSS}
@media (max-width:640px){.bar b{max-width:18%}}
</style></head><body>
<header class="bar">
  <div class="barrow">
    <b title="${escapeHtml(sourceName(file))}">${escapeHtml(sourceName(file))}</b>
    <button id="prev" title="上一页（←）">‹</button>
    <input id="page" inputmode="numeric" value="${printed}" aria-label="页码（回车跳到该页）" title="输入页码后回车跳到该页">
    <span class="total">/ ${total || '…'}</span>
    <button id="next" title="下一页（→）">›</button>
    <button id="findBtn" title="全文搜索（Ctrl+F）">搜索</button>
    <button id="tocBtn" class="tocbtn" hidden title="目录（PDF 书签）">目录</button>
    <button id="viewBtn" class="viewbtn" type="button" title="整本浏览：在侧栏里连续翻阅">整本</button>
    <button id="zoomReset" class="zoomchip" type="button" title="当前缩放；点一下回到 100%（Ctrl+0）">100%</button>
    <div class="more" id="moreWrap">
      <button id="moreBtn" type="button" aria-haspopup="true" aria-expanded="false" title="更多：缩放与外观">⋯</button>
      <div class="moremenu" id="moreMenu" hidden>
        <button type="button" data-more="zoomIn">放大</button>
        <button type="button" data-more="zoomOut">缩小</button>
        <button type="button" data-more="zoomReset">重置缩放</button>
        ${THEME_BTN_HTML}
      </div>
    </div>
  </div>
  ${FIND_HTML}
</header>
${TOC_HTML}
<main><div class="wrap" data-page="${printed}"><img id="img" decoding="async" src="${src}" alt="第 ${printed} 页"><div id="text" class="pdftext-layer"></div><div id="hl" class="pdfhl-layer"></div><div id="spinner" class="on">渲染中…</div></div></main>
<div id="toast"></div>
<script>
${TEXTLAYER_JS}
${PAN_JS}
${IDLE_JS}
${TOOLBAR_JS}
${TOC_JS}
var ID = ${JSON.stringify(id)};
var TOTAL = ${total};
var printed = ${printed};
var PDF_PATH = ${JSON.stringify(file)};
var PDF_NAME = ${JSON.stringify(sourceName(file))};
var PDF_SESSION = ${JSON.stringify(session || '')};
var SUFFIX = ${JSON.stringify(suffix)};
var RESTORE = ${restore ? 'true' : 'false'};
var img = document.getElementById('img');
var input = document.getElementById('page');
var spinner = document.getElementById('spinner');
var toast = document.getElementById('toast');
var hlLayer = document.getElementById('hl');
var textEl = document.getElementById('text');
var textPage = 0;
var zoom = 1;
var wrapEl = document.querySelector('.wrap');
var mainEl = document.querySelector('main');
enableWheelPan(mainEl);
var zoomLabel = document.getElementById('zoomReset');
var loadToken = 0;
var pendingLoad = null;

function showToast(text, ok) {
  toast.textContent = text;
  toast.classList.toggle('ok', !!ok);
  toast.classList.add('on');
  clearTimeout(showToast.t);
  showToast.t = setTimeout(function () { toast.classList.remove('on'); }, 4000);
}

document.addEventListener('pdf-text-copied', function (event) {
  showToast('已复制 ' + event.detail.length + ' 字', true);
});
document.addEventListener('pdf-text-copy-failed', function () {
  showToast('复制没成功：按 Ctrl+C 复制选中的文字');
});
document.addEventListener('pdf-text-quoted', function (event) {
  showToast('已引用到输入框 · ' + event.detail.length + ' 字', true);
});
document.addEventListener('pdf-text-quote-failed', function () {
  showToast('宿主没回执：没收到 DSH 的回执（这一页可能不是从会话里打开的，或插件客户端没加载）');
});

function load() {
  clearZoomPreview();
  clearResizePreview();
  if (printed < 1) printed = 1;
  if (TOTAL > 0 && printed > TOTAL) printed = TOTAL;
  input.value = printed;
  var token = ++loadToken;
  var url = '/p/' + ID + '/' + printed + '.png';
  hlLayer.textContent = '';
  pdfText.clear(textEl);
  textPage = 0;
  spinner.classList.add('on');
  var job = new Promise(function (resolve) {
    var probe = new Image();
    probe.onload = function () {
      if (token !== loadToken) return resolve();
      img.src = url;
      img.setAttribute('data-page', String(printed));
      // 跳回同一页时 img.src 不变、load 事件不会再发；这时图片已经完整，直接补文字层。
      if (img.complete && img.naturalWidth > 0) { applyZoom(); loadTextLayer(); }
      spinner.classList.remove('on');
      var metaEl = document.getElementById('meta');
      if (metaEl) metaEl.textContent = TOTAL > 0 ? ('第 ' + printed + ' 页 / 共 ' + TOTAL + ' 页') : ('第 ' + printed + ' 页');
      history.replaceState(null, '', '/v/' + ID + '/' + printed + SUFFIX + (RESTORE ? (SUFFIX ? '&restore=1' : '?restore=1') : ''));
      pdfPostState('single', printed);
      resolve();
    };
    probe.onerror = function () {
      if (token === loadToken) { spinner.classList.remove('on'); showToast('第 ' + printed + ' 页没渲染出来，点上一页/下一页重试一次'); }
      resolve();
    };
    probe.src = url;
  });
  pendingLoad = job;
  job.then(function () { if (pendingLoad === job) pendingLoad = null; });
  return job;
}

function step(delta) { printed += delta; load(); }
function jump() {
  var n = parseInt(input.value, 10);
  if (isFinite(n) && n >= 1 && n <= TOTAL) { printed = n; load(); } else { input.value = printed; }
}

function fitWidth() {
  var available = Math.max(160, mainEl.clientWidth - 24);
  var natural = img.naturalWidth || 0;
  return natural > 0 ? Math.min(natural, available) : available;
}

function fitViewport() {
  var bar = document.querySelector('.bar');
  mainEl.style.height = Math.max(120, window.innerHeight - bar.offsetHeight) + 'px';
}

function applyZoom() {
  var base = fitWidth();
  wrapEl.style.width = Math.round(base * zoom) + 'px';
  wrapEl.style.maxWidth = 'none';
  zoomLabel.textContent = Math.round(zoom * 100) + '%';
}

/**
 * 连续缩放先用变换预览：只让合成器把已画好的页放大／缩小，不重新排版、不重新栅格、
 * 不动文字层；手停下来（140ms 没有新滚轮）再把宽度真正落下去，只排一次。
 */
var zoomPending = null;
var ZOOM_SETTLE_MS = 140;

function startZoomPreview(next, clientX, clientY) {
  next = Math.max(0.5, Math.min(4, next));
  if (Math.abs(next - zoom) < 0.001) return;
  if (resizePending) finishResizePreview();
  zoomLabel.textContent = Math.round(next * 100) + '%';
  var rect = wrapEl.getBoundingClientRect();
  if (!zoomPending) {
    var inside = clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
    if (!inside) { clientX = rect.left + rect.width / 2; clientY = rect.top + rect.height / 2; }
    zoomPending = {
      ox: clientX - rect.left,
      oy: clientY - rect.top,
      cx: clientX,
      cy: clientY,
      next: next,
      timer: null,
    };
    wrapEl.style.willChange = 'transform';
  }
  zoomPending.next = next;
  wrapEl.style.transformOrigin = zoomPending.ox.toFixed(2) + 'px ' + zoomPending.oy.toFixed(2) + 'px';
  wrapEl.style.transform = 'scale(' + (next / zoom).toFixed(4) + ')';
  clearTimeout(zoomPending.timer);
  zoomPending.timer = setTimeout(finishZoomPreview, ZOOM_SETTLE_MS);
}

function clearZoomPreview() {
  if (!zoomPending) return;
  clearTimeout(zoomPending.timer);
  zoomPending = null;
  wrapEl.style.transform = '';
  wrapEl.style.transformOrigin = '';
  wrapEl.style.willChange = '';
}

function finishZoomPreview() {
  if (!zoomPending) return;
  var pending = zoomPending;
  clearZoomPreview();
  commitZoom(pending.next, pending.cx, pending.cy);
}

function commitZoom(next, clientX, clientY) {
  next = Math.max(0.5, Math.min(4, next));
  if (Math.abs(next - zoom) < 0.001) return;
  var rect = wrapEl.getBoundingClientRect();
  var mainRect = mainEl.getBoundingClientRect();
  var inside = clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  if (!inside) { clientX = rect.left + rect.width / 2; clientY = rect.top + rect.height / 2; }
  var ratioX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
  var ratioY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
  var aspect = rect.width > 0 ? rect.height / rect.width : 1;
  // 落位后的几何直接算：宽度、左右留白、上边距都是已知量，少一次强制重排。
  // 横向要减掉当前滚动量，否则每放一次都会多偏一截（越放越漂）。
  var viewW = fitWidth() * next;
  var viewH = viewW * aspect;
  // 区块宽过容器时 margin:auto 归零，不会出现负偏移；这里跟 CSS 同一口径。
  var viewLeft = mainRect.left + 12 + Math.max(0, (mainEl.clientWidth - 24 - viewW) / 2) - mainEl.scrollLeft;
  var top = mainRect.top + 14 - mainEl.scrollTop;
  zoom = next;
  applyZoom();
  var dx = (viewLeft + ratioX * viewW) - clientX;
  var dy = (top + ratioY * viewH) - clientY;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) mainEl.scrollBy(dx, dy);
}

/**
 * 侧栏拉宽拉窄：先把画面按比例做变换预览（不重排），手停 150ms 再按新宽度真正排版，
 * 并把原本在画面中心的那一点放回中心——拉窄拉宽时看到的还是同一处。
 */
var resizePending = null;
var RESIZE_SETTLE_MS = 150;

function startResizePreview() {
  if (resizePending) return true;
  var rect = wrapEl.getBoundingClientRect();
  var mainRect = mainEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  resizePending = {
    base: rect.width / zoom,
    rx: Math.max(0, Math.min(1, (mainRect.left + mainEl.clientWidth / 2 - rect.left) / rect.width)),
    ry: Math.max(0, Math.min(1, (mainRect.top + mainEl.clientHeight / 2 - rect.top) / rect.height)),
    ox: mainEl.clientWidth / 2 - (rect.left - mainRect.left),
    oy: mainEl.clientHeight / 2 - (rect.top - mainRect.top),
    timer: null,
  };
  wrapEl.style.willChange = 'transform';
  return true;
}

function updateResizePreview() {
  if (!resizePending) return;
  var scale = fitWidth() / resizePending.base;
  wrapEl.style.transformOrigin = resizePending.ox.toFixed(2) + 'px ' + resizePending.oy.toFixed(2) + 'px';
  wrapEl.style.transform = 'scale(' + scale.toFixed(4) + ')';
  clearTimeout(resizePending.timer);
  resizePending.timer = setTimeout(finishResizePreview, RESIZE_SETTLE_MS);
}

function clearResizePreview() {
  if (!resizePending) return;
  clearTimeout(resizePending.timer);
  resizePending = null;
  wrapEl.style.transform = '';
  wrapEl.style.transformOrigin = '';
  wrapEl.style.willChange = '';
}

function finishResizePreview() {
  if (!resizePending) return;
  var pending = resizePending;
  clearResizePreview();
  applyZoom();
  var rect = wrapEl.getBoundingClientRect();
  var mainRect = mainEl.getBoundingClientRect();
  var dx = (rect.left + pending.rx * rect.width) - (mainRect.left + mainEl.clientWidth / 2);
  var dy = (rect.top + pending.ry * rect.height) - (mainRect.top + mainEl.clientHeight / 2);
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) mainEl.scrollBy(dx, dy);
}

function setZoom(next, clientX, clientY) {
  if (zoomPending) finishZoomPreview();
  commitZoom(next, clientX, clientY);
}

/** 一次性步进（按钮、菜单、快捷键共用）：走同一条预览管线，连点会并成一次落位。 */
function zoomStep(delta) {
  var base = zoomPending ? zoomPending.next : zoom;
  var next = delta === 0 ? 1 : base + delta;
  startZoomPreview(next, window.innerWidth / 2, window.innerHeight / 2);
}

function loadTextLayer() {
  if (textPage === printed) return;
  var page = printed;
  textPage = page;
  // 首屏先画出来，文字层等页面空下来再铺：几百个 span 的构建不该挡住页面出现。
  whenIdle(function () {
    if (page !== printed) return;
    pdfText.load(textEl, ID, page, {
      onError: function (n, error) { showToast('第 ' + n + ' 页文字层取不到，暂时不能选中复制：' + error.message); }
    });
  });
}

img.addEventListener('load', function () {
  spinner.classList.remove('on');
  applyZoom();
  loadTextLayer();
});
img.addEventListener('error', function () {
  spinner.classList.remove('on');
  fetch(img.src).then(function (r) { return r.text(); }).then(function (t) { showToast('这一页没渲染出来：' + t); })
    .catch(function () { showToast('这一页没渲染出来（请求失败）'); });
});
// 首屏：图片可能比脚本先加载完，complete 时直接补一次文字层。
if (img.complete && img.naturalWidth > 0) { applyZoom(); loadTextLayer(); }
document.getElementById('prev').addEventListener('click', function () { step(-1); });
document.getElementById('next').addEventListener('click', function () { step(1); });
input.addEventListener('keydown', function (e) { if (e.key === 'Enter') jump(); });

document.addEventListener('keydown', function (e) {
  var tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === 'Home') { printed = 1; load(); }
  else if (e.key === 'End') { printed = TOTAL; load(); }
});

${FIND_JS}
var finder = createFinder({
  currentPage: function () { return printed; },
  showPage: function (page) {
    if (page === printed) return pendingLoad || Promise.resolve();
    printed = page;
    return load();
  },
  layerFor: function (page) { return page === printed ? hlLayer : null; },
  clearHighlights: function () { hlLayer.textContent = ''; },
  showToast: showToast
});

document.addEventListener('wheel', function (event) {
  if (!(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  var base = zoomPending ? zoomPending.next : zoom;
  startZoomPreview(base * Math.exp(-event.deltaY * 0.0012), event.clientX, event.clientY);
}, { passive: false });

document.addEventListener('keydown', function (event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  var tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  var key = event.key;
  if (key === '=' || key === '+') { event.preventDefault(); zoomStep(0.1); }
  else if (key === '-' || key === '_') { event.preventDefault(); zoomStep(-0.1); }
  else if (key === '0') { event.preventDefault(); zoomStep(0); }
});

document.getElementById('zoomReset').addEventListener('click', function () { zoomStep(0); });
document.getElementById('viewBtn').addEventListener('click', function () { pdfPostState('book', printed); location.href = '/d/' + ID + SUFFIX + (SUFFIX ? '&restore=1' : '?restore=1') + '#p' + printed; });
enableMoreMenu({
  zoom: function (delta) { zoomStep(delta); }
});
window.addEventListener('resize', function () {
  if (zoomPending) finishZoomPreview();
  fitViewport();
  if (resizePending || startResizePreview()) updateResizePreview();
  else applyZoom();
});
// 会话切换回来时侧栏要先撑开才有宽度：容器宽度一变就重新按 100% 落位，
// 不然首帧按 0 宽算出来的小页会一直停在那里。
var lastFitWidth = mainEl.clientWidth || 0;
function refitOnWidth() {
  var width = mainEl.clientWidth;
  if (!width || width === lastFitWidth) return;
  lastFitWidth = width;
  if (zoomPending) finishZoomPreview();
  fitViewport();
  if (resizePending || startResizePreview()) updateResizePreview();
  else applyZoom();
}
if (typeof ResizeObserver === 'function') new ResizeObserver(refitOnWidth).observe(mainEl);
if (typeof ResizeObserver === 'function') new ResizeObserver(fitViewport).observe(document.querySelector('.bar'));
fitViewport();
applyZoom();

// 侧栏直接打开时页数还没解析完：外壳与页图先走，页数到了再补页码与上限。
if (!TOTAL) {
  fetch('/n/' + ID, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (data) {
    var total = Math.round(Number(data && data.total) || 0);
    if (!(total > 0)) return;
    TOTAL = total;
    var totalEl = document.querySelector('.total');
    if (totalEl) totalEl.textContent = '/ ' + TOTAL;
    if (printed > TOTAL) { printed = TOTAL; load(); return; }
    var metaEl = document.getElementById('meta');
    if (metaEl) metaEl.textContent = '第 ' + printed + ' 页 / 共 ' + TOTAL + ' 页';
  }).catch(function () {});
}

// 目录：书签读到了才出现「目录」按钮；点条目直接跳到那一页。
var toc = createToc({
  url: '/o/' + ID,
  jump: function (page) {
    if (page === printed) { load(); return; }
    printed = page;
    load();
  }
});
toc.load();

// 带 ?q=词 打开时直接开搜：链接可以带着搜索词分享，也方便验证。
var initialQuery = new URLSearchParams(location.search).get('q');
if (initialQuery) { finder.open(); document.getElementById('findInput').value = initialQuery; finder.start(initialQuery); }

// 文档预览重开：按离开时的页码与模式恢复；恢复完再允许写状态。
if (RESTORE) {
  stateReady = false;
  fetch('/state/' + ID, { cache: 'no-store' }).then(function (res) {
    return res.ok ? res.json() : null;
  }).then(function (state) {
    stateReady = true;
    if (!state || !(state.page > 0)) { pdfPostState('single', printed); return; }
    if (state.mode === 'book') { location.replace('/d/' + ID + SUFFIX + '#p' + state.page); return; }
    if (state.page !== printed) { printed = state.page; load(); }
  }).catch(function () { stateReady = true; });
}
${THEME_JS}
</script></body></html>`
}

/**
 * 渲染/读取失败时给人看的说明页。白屏和裸报错都等于没说清原因，
 * 所以这里按错误内容给「原因 + 怎么办」，原始错误折叠在下面备查。
 */
function buildErrorHtml({ file, printed, message }) {
  const raw = String(message || '未知错误')
  const name = sourceName(file)
  const cause = /does not match the Worker version/i.test(raw)
    ? {
      title: '渲染库版本冲突',
      why: '这台 DSH 里还有另一个插件带着不同版本的 pdf.js。两个版本在同一个进程里共用「渲染器」登记位，后加载的那份会把它改写成自己的版本，本插件再渲染时两边版本对不上。',
      todo: '重启 DSH（渲染在独立进程里跑，重启后不会再撞）。重启后仍报这句，就把下面的原始错误一起发出来。',
    }
    : /ENOENT|no such file|cannot find|找不到/i.test(raw)
      ? {
        title: '文件不在了或读不了',
        why: '按这个路径找不到 PDF，或者当前用户没有读权限。',
        todo: '确认文件还在原位置；被移动过就重新用 pdf-view 打开一次。',
      }
      : /下载网络 PDF|HTTP \d{3}|HTML 网页|不是 PDF|返回的内容不是 PDF|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(raw)
        ? {
          title: '这个网络 PDF 没取到',
          why: raw,
          todo: '确认网址是可直接访问的 PDF 直链；需要登录、Cookie 或返回 HTML 网页的链接改用 Edge 打开或另存到本地再解析。把下面的原始错误一起发出来。',
        }
        : /超时|timeout/i.test(raw)
          ? {
            title: '渲染超时',
            why: '这一页在限定时间内没渲染完，通常是大页面或字体缺失拖慢的。渲染进程已换掉，下一页会重新起一个。',
            todo: '点「重试」再翻一次；仍失败就在对话里改用 dsh-pdf 官方工具：pdf_render_page（path、page、scale、outDir）出这一页的图，文字用 pdf_extract_text，页数与字体内嵌用 pdf_info。把下面的原始错误一起发出来。',
          }
        : {
          title: '这一页没渲染出来',
          why: '渲染进程返回了错误。',
          todo: '点「重试」；仍失败就在对话里改用 dsh-pdf 官方工具：pdf_render_page（path、page、scale、outDir）出这一页的图，文字用 pdf_extract_text，页数与字体内嵌用 pdf_info。把下面的原始错误一起发出来。',
        }
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)} · 渲染失败</title>
${themeBootScript(readTheme())}
<style>
${THEME_CSS}
*{box-sizing:border-box}
body{margin:0;min-height:100%;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;padding:28px 22px}
.card{max-width:720px;margin:0 auto;background:var(--card);border:1px solid var(--panel-line);border-radius:10px;padding:18px 20px}
h1{font-size:16px;margin:0 0 10px;color:var(--toast-warn)}
.meta{opacity:.65;font-size:12px;margin-bottom:14px}
h2{font-size:13px;margin:16px 0 4px;color:var(--link);font-weight:600}
p{margin:0;white-space:pre-wrap}
details{margin-top:16px;border-top:1px dashed var(--bar-line);padding-top:10px}
summary{cursor:pointer;opacity:.75;font-size:12px}
code{display:block;margin-top:8px;padding:8px 10px;border-radius:6px;background:var(--code-bg);color:var(--code-fg);font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all}
button{margin-top:16px;height:32px;padding:0 14px;border:1px solid var(--btn-line);border-radius:6px;background:var(--btn);color:var(--fg);font:inherit;cursor:pointer}
button:hover{background:var(--btn-hover)}
</style></head><body><div class="card">
<h1>${escapeHtml(cause.title)}</h1>
<div class="meta">${escapeHtml(name)}${printed ? ` · 第 ${printed} 页` : ''}</div>
<h2>原因</h2><p>${escapeHtml(cause.why)}</p>
<h2>怎么办</h2><p>${escapeHtml(cause.todo)}</p>
<details><summary>原始错误</summary><code>${escapeHtml(raw)}</code></details>
<button onclick="location.reload()">重试</button>
</div></body></html>`
}

/**
 * 整本浏览页：先用缩略图铺满（每页几十毫秒），滚到哪页再把那页换成清晰版。
 * 点某页进单页查看器；全部在侧栏里完成，不打开外部浏览器。
 */
function buildDocumentHtml({ id, file, total, session, aspect, restore }) {
  const title = `${sourceName(file)} · 整本`
  const suffix = session ? `?session=${encodeURIComponent(session)}` : ''
  // 缩略图是懒加载的：先按页面比例把每页的高度占住，没下完的页也是整页白底，
  // 不会缩成一条细条（放大后尤其明显）。
  const placeholder = aspect ? ` style="aspect-ratio:${aspect}"` : ''
  const pages = []
  for (let n = 1; n <= total; n += 1) {
    pages.push(
      `<div class="page" id="p${n}" data-page="${n}" data-hd="/h/${id}/${n}.png"${placeholder}>`
      + `<img class="thumb" loading="lazy" decoding="async" src="/t/${id}/${n}.jpg" alt="第 ${n} 页">`
      + `<span class="pn">第 ${n} 页</span></div>`,
    )
  }
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
${themeBootScript(readTheme())}
<style>
${THEME_CSS}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden;background:var(--bg);color:var(--fg);font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.bar{position:relative;z-index:9;display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 10px;background:var(--bar);border-bottom:1px solid var(--bar-line);box-shadow:var(--bar-shadow)}
.bar b{font-weight:600;min-width:0;max-width:34%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar .total{opacity:.65}
.bar .jump{display:inline-flex;gap:4px;align-items:center}
.bar input{width:56px;height:26px;text-align:center;border:1px solid var(--btn-line);border-radius:6px;background:var(--input);color:var(--fg);font:inherit}
.bar button{height:26px;padding:0 8px;border:1px solid var(--btn-line);border-radius:6px;background:var(--btn);color:var(--fg);font:inherit;cursor:pointer}
.bar button:hover{background:var(--btn-hover)}
main{display:block;overflow:auto;overflow-anchor:none;padding:16px 12px 48px;height:calc(100vh - 48px)}
#docZoom{transform-origin:0 0}
.page{display:block;width:var(--page-w,min(760px,100%));margin:0 auto 18px;color:#bbb;position:relative;background:#fff;border-radius:2px;box-shadow:var(--page-shadow);scroll-margin-top:8px}
.page img{display:block;width:100%;height:auto;border-radius:2px}
.page img.thumb{min-height:120px}
.page img.hd{position:absolute;left:0;top:0;opacity:0;transition:opacity .12s}
.page img.hd.ok{opacity:1}
.page .pn{position:sticky;bottom:8px;float:right;margin-top:-30px;margin-right:8px;padding:2px 10px;border-radius:999px;background:rgba(0,0,0,.7);color:#e6e6e6;font-size:12px;z-index:2}
.page:hover{outline:2px solid #2f81f7;outline-offset:-2px}
.page.miss::after{content:"可单独打开";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:4px 10px;border-radius:6px;background:rgba(0,0,0,.7);font-size:12px}
@media (max-width:640px){.bar b{max-width:18%}}
${FIND_CSS}
${TEXTLAYER_CSS}
${PAN_CSS}
${TOOLBAR_CSS}
${TOC_CSS}
.page{-webkit-user-drag:none;user-drag:none}
.page img{-webkit-user-drag:none}
.bar .findbar input{width:auto;text-align:left}
#toast{position:fixed;left:50%;bottom:18px;z-index:10000;transform:translateX(-50%);max-width:80%;padding:8px 14px;border-radius:8px;background:var(--toast-bg);border:1px solid var(--toast-line);color:var(--toast-warn);font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;display:none}
#toast.on{display:block}
#toast.ok{color:var(--toast-ok);border-color:var(--toast-ok-line)}
</style></head><body>
<header class="bar">
  <div class="barrow">
    <b>${escapeHtml(sourceName(file))}</b>
    <span class="jump"><input id="jumpPage" inputmode="numeric" placeholder="页码" aria-label="页码（回车跳到该页）" title="输入页码后回车跳到该页"><span class="total">/ ${total}</span></span>
    <button id="findBtn" title="全文搜索（Ctrl+F）">搜索</button>
    <button id="tocBtn" class="tocbtn" hidden title="目录（PDF 书签）">目录</button>
    <button id="viewBtn" class="viewbtn" type="button" title="单页模式：切到单页查看，停在当前页">单页</button>
    <button id="zoomReset" class="zoomchip" type="button" title="当前缩放；点一下回到 100%（Ctrl+0）">100%</button>
    <div class="more" id="moreWrap">
      <button id="moreBtn" type="button" aria-haspopup="true" aria-expanded="false" title="更多：缩放与外观">⋯</button>
      <div class="moremenu" id="moreMenu" hidden>
        <button type="button" data-more="zoomIn">放大</button>
        <button type="button" data-more="zoomOut">缩小</button>
        <button type="button" data-more="zoomReset">重置缩放</button>
        ${THEME_BTN_HTML}
      </div>
    </div>
  </div>
  ${FIND_HTML}
</header>
${TOC_HTML}
<main><div id="docZoom">${pages.join('')}</div></main>
<div id="toast"></div>
<script>
${TEXTLAYER_JS}
${PAN_JS}
${IDLE_JS}
${TOOLBAR_JS}
${TOC_JS}
var ID = ${JSON.stringify(id)};
var TOTAL = ${total};
var PDF_PATH = ${JSON.stringify(file)};
var PDF_NAME = ${JSON.stringify(sourceName(file))};
var PDF_SESSION = ${JSON.stringify(session || '')};
var SUFFIX = ${JSON.stringify(suffix)};
var RESTORE = ${restore ? 'true' : 'false'};
var toast = document.getElementById('toast');
var zoom = 1;
var mainEl = document.querySelector('main');
enableWheelPan(mainEl);
function showToast(text, ok) {
  toast.textContent = text;
  toast.classList.toggle('ok', !!ok);
  toast.classList.add('on');
  clearTimeout(showToast.t);
  showToast.t = setTimeout(function () { toast.classList.remove('on'); }, 4000);
}
document.addEventListener('pdf-text-copied', function (event) {
  showToast('已复制 ' + event.detail.length + ' 字', true);
});
document.addEventListener('pdf-text-copy-failed', function () {
  showToast('复制没成功：按 Ctrl+C 复制选中的文字');
});
document.addEventListener('pdf-text-quoted', function (event) {
  showToast('已引用到输入框 · ' + event.detail.length + ' 字', true);
});
document.addEventListener('pdf-text-quote-failed', function () {
  showToast('宿主没回执：没收到 DSH 的回执（这一页可能不是从会话里打开的，或插件客户端没加载）');
});

function swap(link) {
  if (!link || link.querySelector('img.hd')) return;
  var hd = document.createElement('img');
  hd.className = 'hd';
  hd.alt = '';
  hd.decoding = 'async';
  hd.addEventListener('load', function () { hd.classList.add('ok'); });
  hd.addEventListener('error', function () {
    hd.remove();
    link.classList.add('miss');
  });
  hd.src = link.getAttribute('data-hd');
  link.appendChild(hd);
}

// 文字层按页懒建：页进入视口时才取这一页的版面，翻到哪取到哪；扫描件返回空，不建层。
function textLayerIn(link) {
  if (!link || link.querySelector('.pdftext-layer')) return;
  var layer = document.createElement('div');
  layer.className = 'pdftext-layer';
  link.appendChild(layer);
  var page = Number(link.id.slice(1));
  // 这一页先显示，文字层等空下来再补。
  whenIdle(function () {
    if (!layer.isConnected) return;
    pdfText.load(layer, ID, page, {
      onError: function (n, error) { console.warn('[pdf-jump] 第 ' + n + ' 页文字层失败：' + error.message); }
    });
  });
}

var links = Array.prototype.slice.call(document.querySelectorAll('.page'));
if ('IntersectionObserver' in window) {
  // 提前 400px 开始换清晰版，滚到该页时通常已经换好。
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      io.unobserve(entry.target);
      swap(entry.target);
      textLayerIn(entry.target);
    });
  }, { rootMargin: '400px 0px' });
  links.forEach(function (link) { io.observe(link); });
} else {
  links.forEach(function (link) { swap(link); textLayerIn(link); });
}
// 缩略图没出来（渲染失败）时给个提示，别留一块白。
links.forEach(function (link) {
  var thumb = link.querySelector('img.thumb');
  if (!thumb) return;
  thumb.addEventListener('error', function () { link.classList.add('miss'); });
});

// 页本身不是链接：拖选、双击选词、点空白处都不会离开整本；要单页看这一页，点右上角「单页」。

function layerIn(link) {
  var layer = link.querySelector('.pdfhl-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'pdfhl-layer';
    link.appendChild(layer);
  }
  return layer;
}

function currentPage() {
  var mid = mainEl.getBoundingClientRect().top + mainEl.clientHeight / 2;
  for (var i = 0; i < links.length; i += 1) {
    var rect = links[i].getBoundingClientRect();
    if (rect.bottom > mid) return i + 1;
  }
  return 1;
}

function fitPageWidth() {
  var available = Math.max(180, mainEl.clientWidth - 24);
  return Math.min(760, available);
}

function fitViewport() {
  var bar = document.querySelector('.bar');
  mainEl.style.height = Math.max(120, window.innerHeight - bar.offsetHeight) + 'px';
}

function applyZoom() {
  var width = Math.round(fitPageWidth() * zoom);
  mainEl.style.setProperty('--page-w', width + 'px');
  document.getElementById('zoomReset').textContent = Math.round(zoom * 100) + '%';
}

function pageAt(x, y) {
  var element = document.elementFromPoint(x, y);
  var page = element && element.closest ? element.closest('.page') : null;
  if (page) return page;
  var mid = mainEl.getBoundingClientRect().top + mainEl.clientHeight / 2;
  for (var i = 0; i < links.length; i += 1) {
    var rect = links[i].getBoundingClientRect();
    if (rect.bottom >= mid) return links[i];
  }
  return links[0] || null;
}

/**
 * 连续缩放先用变换预览：整列页图交给合成器缩放，不重排、不重新栅格、不动文字层；
 * 手停下 140ms 才把页宽真正落下去，只排一次。
 */
var zoomPending = null;
var ZOOM_SETTLE_MS = 140;

function startZoomPreview(next, clientX, clientY) {
  next = Math.max(0.5, Math.min(4, next));
  if (Math.abs(next - zoom) < 0.001) return;
  if (resizePending) finishResizePreview();
  document.getElementById('zoomReset').textContent = Math.round(next * 100) + '%';
  var col = document.getElementById('docZoom');
  if (!col) return;
  if (!zoomPending) {
    var colRect = col.getBoundingClientRect();
    var page = pageAt(clientX, clientY);
    var rect = page ? page.getBoundingClientRect() : null;
    zoomPending = {
      ox: clientX - colRect.left,
      oy: clientY - colRect.top,
      cx: clientX,
      cy: clientY,
      pageId: page ? page.id : '',
      ratioX: rect && rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0.5,
      ratioY: rect && rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0.5,
      next: next,
      timer: null,
    };
    col.style.willChange = 'transform';
  }
  zoomPending.next = next;
  col.style.transformOrigin = zoomPending.ox.toFixed(2) + 'px ' + zoomPending.oy.toFixed(2) + 'px';
  col.style.transform = 'scale(' + (next / zoom).toFixed(4) + ')';
  clearTimeout(zoomPending.timer);
  zoomPending.timer = setTimeout(finishZoomPreview, ZOOM_SETTLE_MS);
}

function clearZoomPreview() {
  if (!zoomPending) return;
  clearTimeout(zoomPending.timer);
  zoomPending = null;
  var col = document.getElementById('docZoom');
  if (col) {
    col.style.transform = '';
    col.style.transformOrigin = '';
    col.style.willChange = '';
  }
}

function finishZoomPreview() {
  if (!zoomPending) return;
  var pending = zoomPending;
  clearZoomPreview();
  commitZoom(pending.next, pending.cx, pending.cy, pending);
}

function commitZoom(next, clientX, clientY, pending) {
  next = Math.max(0.5, Math.min(4, next));
  if (Math.abs(next - zoom) < 0.001) return;
  var page = pending && pending.pageId ? document.getElementById(pending.pageId) : pageAt(clientX, clientY);
  var rect = page ? page.getBoundingClientRect() : null;
  var mainRect = mainEl.getBoundingClientRect();
  var ratioX = pending ? pending.ratioX
    : (rect && rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0.5);
  var ratioY = pending ? pending.ratioY
    : (rect && rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0.5);
  var aspect = rect && rect.width > 0 ? rect.height / rect.width : 1.41;
  var index = page && page.id ? Number(page.id.slice(1)) || 1 : 1;
  // 落位后的几何直接算，少一次强制重排：页宽、留白、页间距都是已知量。
  var pageW = fitPageWidth() * next;
  var pageH = pageW * aspect;
  // 页宽超过容器时 margin:auto 归零；横向同样要减掉当前滚动量，否则每放一次多偏一截。
  var pageLeft = mainRect.left + 12 + Math.max(0, (mainEl.clientWidth - 24 - pageW) / 2) - mainEl.scrollLeft;
  var top = mainRect.top + 14 - mainEl.scrollTop + (index - 1) * (pageH + 18);
  zoom = next;
  applyZoom();
  if (!page) return;
  var dx = (pageLeft + ratioX * pageW) - clientX;
  var dy = (top + ratioY * pageH) - clientY;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) mainEl.scrollBy(dx, dy);
}

/**
 * 侧栏拉宽拉窄：整列页图先按比例做变换预览，手停 150ms 再按新宽度排版，
 * 并把原本在画面中心那一页的那一点放回中心——调宽窄时读的还是同一页。
 */
var resizePending = null;
var RESIZE_SETTLE_MS = 150;

function startResizePreview() {
  if (resizePending) return true;
  var col = document.getElementById('docZoom');
  if (!col) return false;
  var colRect = col.getBoundingClientRect();
  var mainRect = mainEl.getBoundingClientRect();
  var cx = mainRect.left + mainEl.clientWidth / 2;
  var cy = mainRect.top + mainEl.clientHeight / 2;
  var page = pageAt(cx, cy);
  var rect = page ? page.getBoundingClientRect() : colRect;
  if (!rect.width || !rect.height) return false;
  resizePending = {
    base: fitPageWidth(),
    pageId: page ? page.id : '',
    rx: Math.max(0, Math.min(1, (cx - rect.left) / rect.width)),
    ry: Math.max(0, Math.min(1, (cy - rect.top) / rect.height)),
    ox: mainEl.clientWidth / 2 - (colRect.left - mainRect.left),
    oy: mainEl.clientHeight / 2 - (colRect.top - mainRect.top),
    col: col,
    timer: null,
  };
  col.style.willChange = 'transform';
  return true;
}

function updateResizePreview() {
  if (!resizePending) return;
  var scale = fitPageWidth() / resizePending.base;
  resizePending.col.style.transformOrigin = resizePending.ox.toFixed(2) + 'px ' + resizePending.oy.toFixed(2) + 'px';
  resizePending.col.style.transform = 'scale(' + scale.toFixed(4) + ')';
  clearTimeout(resizePending.timer);
  resizePending.timer = setTimeout(finishResizePreview, RESIZE_SETTLE_MS);
}

function clearResizePreview() {
  if (!resizePending) return;
  clearTimeout(resizePending.timer);
  var col = resizePending.col;
  resizePending = null;
  col.style.transform = '';
  col.style.transformOrigin = '';
  col.style.willChange = '';
}

function finishResizePreview() {
  if (!resizePending) return;
  var pending = resizePending;
  clearResizePreview();
  applyZoom();
  var page = pending.pageId ? document.getElementById(pending.pageId) : null;
  if (!page) return;
  var rect = page.getBoundingClientRect();
  var mainRect = mainEl.getBoundingClientRect();
  var dx = (rect.left + pending.rx * rect.width) - (mainRect.left + mainEl.clientWidth / 2);
  var dy = (rect.top + pending.ry * rect.height) - (mainRect.top + mainEl.clientHeight / 2);
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) mainEl.scrollBy(dx, dy);
}

function setZoom(next, clientX, clientY) {
  if (zoomPending) finishZoomPreview();
  commitZoom(next, clientX, clientY);
}

/** 一次性步进（按钮、菜单、快捷键共用）：走同一条预览管线，连点会并成一次落位。 */
function zoomStep(delta) {
  var base = zoomPending ? zoomPending.next : zoom;
  var next = delta === 0 ? 1 : base + delta;
  startZoomPreview(next, window.innerWidth / 2, window.innerHeight / 2);
}

var input = document.getElementById('jumpPage');
function jumpTo(n) {
  clearZoomPreview();
  if (!isFinite(n) || n < 1 || n > TOTAL) { input.value = ''; return; }
  var target = document.getElementById('p' + n);
  if (!target) return;
  target.scrollIntoView({ block: 'start', behavior: 'auto' });
  swap(target);
  var a = document.getElementById('p' + (n - 1));
  var b = document.getElementById('p' + (n + 1));
  if (a) swap(a);
  if (b) swap(b);
  history.replaceState(null, '', '#p' + n);
  pdfPostState('book', n);
}
input.addEventListener('keydown', function (e) { if (e.key === 'Enter') jumpTo(parseInt(input.value, 10)); });

// 跳到某页后等这一页的图有尺寸，再画高亮——图没撑开时百分比坐标会算错。
function pageReady(n) {
  var link = document.getElementById('p' + n);
  if (!link) return Promise.resolve();
  var thumb = link.querySelector('img.thumb');
  return new Promise(function (resolve) {
    var tries = 0;
    function check() {
      var ready = thumb && thumb.complete && thumb.naturalWidth > 0;
      if (ready || tries >= 80) {
        requestAnimationFrame(function () { requestAnimationFrame(resolve); });
        return;
      }
      tries += 1;
      setTimeout(check, 40);
    }
    check();
  });
}

${FIND_JS}
var finder = createFinder({
  currentPage: currentPage,
  showPage: function (page) {
    jumpTo(page);
    return pageReady(page);
  },
  layerFor: function (page) {
    var link = document.getElementById('p' + page);
    return link ? layerIn(link) : null;
  },
  clearHighlights: function () {
    var layers = document.querySelectorAll('.pdfhl-layer');
    for (var i = 0; i < layers.length; i += 1) layers[i].textContent = '';
  },
  showToast: showToast
});

if (RESTORE) stateReady = false;
var entry = /^#p\\d+$/.test(location.hash) ? document.getElementById(location.hash.slice(1)) : null;
if (entry) {
  entry.scrollIntoView({ block: 'start', behavior: 'auto' });
  pdfPostState('book', Number(location.hash.slice(2)));
} else {
  pdfPostState('book', currentPage());
}
var stateTimer = null;
mainEl.addEventListener('scroll', function () {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(function () { pdfPostState('book', currentPage()); }, 250);
}, { passive: true });

document.addEventListener('wheel', function (event) {
  if (!(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  var base = zoomPending ? zoomPending.next : zoom;
  startZoomPreview(base * Math.exp(-event.deltaY * 0.0012), event.clientX, event.clientY);
}, { passive: false });

document.addEventListener('keydown', function (event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  var tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  var key = event.key;
  if (key === '=' || key === '+') { event.preventDefault(); zoomStep(0.1); }
  else if (key === '-' || key === '_') { event.preventDefault(); zoomStep(-0.1); }
  else if (key === '0') { event.preventDefault(); zoomStep(0); }
});

document.getElementById('zoomReset').addEventListener('click', function () { zoomStep(0); });
document.getElementById('viewBtn').addEventListener('click', function () { pdfPostState('single', currentPage()); location.href = '/v/' + ID + '/' + currentPage() + SUFFIX + (SUFFIX ? '&restore=1' : '?restore=1'); });
enableMoreMenu({
  zoom: function (delta) { zoomStep(delta); }
});
window.addEventListener('resize', function () {
  if (zoomPending) finishZoomPreview();
  fitViewport();
  if (resizePending || startResizePreview()) updateResizePreview();
  else applyZoom();
});
// 会话切换回来时侧栏要先撑开才有宽度：容器宽度一变就重新按 100% 落位，
// 不然首帧按 0 宽算出来的小页会一直停在那里。
var lastFitWidth = mainEl.clientWidth || 0;
function refitOnWidth() {
  var width = mainEl.clientWidth;
  if (!width || width === lastFitWidth) return;
  lastFitWidth = width;
  if (zoomPending) finishZoomPreview();
  fitViewport();
  if (resizePending || startResizePreview()) updateResizePreview();
  else applyZoom();
}
if (typeof ResizeObserver === 'function') new ResizeObserver(refitOnWidth).observe(mainEl);
if (typeof ResizeObserver === 'function') new ResizeObserver(fitViewport).observe(document.querySelector('.bar'));
fitViewport();
applyZoom();

// 目录：书签读到了才出现「目录」按钮；点条目滚到那一页。
var toc = createToc({ url: '/o/' + ID, jump: function (page) { jumpTo(page); } });
toc.load();

// 带 ?q=词 打开时直接开搜。
var initialQuery = new URLSearchParams(location.search).get('q');
if (initialQuery) { finder.open(); document.getElementById('findInput').value = initialQuery; finder.start(initialQuery); }

// 文档预览重开：按离开时的页码与模式恢复；恢复完再允许写状态。
if (RESTORE) {
  fetch('/state/' + ID, { cache: 'no-store' }).then(function (res) {
    return res.ok ? res.json() : null;
  }).then(function (state) {
    stateReady = true;
    if (!state || !(state.page > 0)) { pdfPostState('book', currentPage()); return; }
    if (state.mode !== 'book') { location.replace('/v/' + ID + '/' + state.page + SUFFIX); return; }
    if (state.page !== currentPage()) jumpTo(state.page);
  }).catch(function () { stateReady = true; });
}
${THEME_JS}
</script>
</body></html>`
}

const HELP_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>dsh-pdf-jump</title>
<style>body{margin:0;padding:32px;background:#2b2b2b;color:#ddd;font:14px/1.6 system-ui,sans-serif}code{background:#111;padding:2px 6px;border-radius:4px}</style>
</head><body><h3>dsh-pdf-jump 本地查看服务</h3>
<p>这个地址是给 pdf-view 工具生成的链接用的。请让 agent 打开某本 PDF：它会返回 <code>/v/&lt;id&gt;/&lt;页码&gt;</code> 形式的地址。</p>
<p>直接访问根路径没有 PDF 可看。</p></body></html>`

/**
 * 创建查看服务。start() 会先复用本机已在跑的同款服务，没有再拉起新端口。
 * @param {{port?: number, scale?: number, docScale?: number, idleMinutes?: number, prefetch?: boolean, prefetchWindow?: number, askStream?: Function}} options
 */
export function createViewer(options = {}) {
  const basePort = Number(options.port) > 0 ? Number(options.port) : 8731
  const scale = Number(options.scale) > 0 ? Number(options.scale) : 2
  const docScale = Number(options.docScale) > 0 ? Number(options.docScale) : DOC_SCALE
  const idleMs = Number(options.idleMinutes) >= 0 ? Number(options.idleMinutes) * 60_000 : 0
  const prefetchWindow = Number(options.prefetchWindow) >= 0 ? Number(options.prefetchWindow) : 3
  const allowWarm = options.prefetch !== false
  // 页内问答：查看页 POST /ask，宿主直接调模型，把增量按 NDJSON 流回页面。
  const askStream = typeof options.askStream === 'function' ? options.askStream : undefined
  // 外观设置落盘位置；测试可传临时文件，正常运行就用 DSH 数据目录。
  const themePath = typeof options.themePath === 'string' && options.themePath ? options.themePath : THEME_FILE

  let server = null
  let port = 0
  let owned = false
  let idleTimer = null
  let prefetch = null
  const pageCounts = new Map()

  const touch = () => {
    if (idleMs <= 0) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { stop().catch(() => {}) }, idleMs)
    idleTimer.unref?.()
  }

  /** 页数缓存：同一个文件只问一次，请求页数时不用等渲染。 */
  async function pagesOf(file) {
    const knownPages = pageCounts.get(file)
    if (knownPages) return knownPages
    const info = await documentInfo(file)
    const total = Math.max(1, info.pages)
    pageCounts.set(file, total)
    return total
  }

  /**
   * 后台预渲染：以当前页为中心，按「中心 → +1 → -1 → +2 → -2 …」向外扩散。
   * 用户一翻页，上一轮的预渲染任务立刻作废，队列里只留正在画的那一页。
   */
  function warmAround(file, center, radius = prefetchWindow) {
    if (!allowWarm) return
    const job = { file, center }
    prefetch = job
    cancelPrefetch()
    ;(async () => {
      try {
        const total = await pagesOf(file)
        const current = Math.max(1, Math.min(total, center))
        const order = []
        const push = (page) => {
          if (page >= 1 && page <= total && !order.includes(page)) order.push(page)
        }
        push(current)
        for (let distance = 1; distance <= radius; distance += 1) {
          push(current + distance)
          push(current - distance)
        }
        for (const page of order) {
          if (prefetch !== job) return
          touch()
          if (isPageCached(file, page, scale)) continue
          await renderPage(file, page, scale, { priority: PRIORITY.prefetch, group: 'prefetch' })
        }
      } catch { /* 预渲染失败不影响按需渲染 */ }
    })()
  }

  /** 用户主动翻页：停掉这一轮预渲染，队列让给用户要的页。 */
  function stopWarm() {
    prefetch = null
    cancelPrefetch()
  }

  /** 全书搜索：NDJSON 流式返回，索引进度、逐页命中、结束各一行。 */
  async function streamSearch(req, res, file, rawQuery) {
    const needle = normalizeQuery(rawQuery)
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    let closed = false
    res.on('close', () => { closed = true })
    const write = (value) => { if (!closed) res.write(JSON.stringify(value) + '\n') }
    try {
      if (!needle) { write({ type: 'done', scanned: 0, matched: 0 }); return }
      const texts = await documentTexts(file, (done, total) => write({ type: 'indexing', page: done, total }))
      const total = texts.length
      write({ type: 'start', pages: total })
      let matched = 0
      for (let i = 0; i < total; i += 1) {
        if (closed) return
        const text = texts[i] || ''
        const { count, first, end } = countInText(text, needle)
        if (count > 0) {
          matched += count
          write({
            type: 'page',
            page: i + 1,
            count,
            snippet: first >= 0 ? snippetOf(text, first, end) : null,
          })
        }
        if (i % 40 === 39) write({ type: 'progress', page: i + 1, total })
      }
      write({ type: 'done', scanned: total, matched, pages: total })
    } catch (error) {
      write({ type: 'error', message: String(error && error.message ? error.message : error) })
    } finally {
      if (!closed) res.end()
    }
  }

  const handler = async (req, res) => {
    touch()
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/health') {
      sendJson(res, 200, { ok: true, service: SERVICE, version: VERSION, pid: process.pid })
      return
    }
    if (pathname === '/') {
      // 只有 Host 指向本服务自身时才给帮助页。别的进程会拿 GET / 判断
      // 「这个端口是不是 DSH 工作台」（dsh-phone-remote 的桥接就是这么探测的），
      // 这里回 200 会被它误认成工作台，把它引到 PDF 服务上。
      const host = String(req.headers.host || '')
      if (host && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        send(res, 404, 'text/plain; charset=utf-8', 'not found')
        return
      }
      send(res, 200, 'text/html; charset=utf-8', HELP_HTML)
      return
    }

    // 外观：白天／夜间是唯一一项用户设置，存 DSH 数据目录，换端口、重启都还在。
    if (pathname === '/theme') {
      if (req.method === 'GET') {
        sendJson(res, 200, { theme: readTheme(themePath) })
        return
      }
      if (req.method === 'POST') {
        let raw = ''
        try {
          for await (const chunk of req) {
            raw += chunk
            if (raw.length > 2000) break
          }
        } catch { /* 读不完按默认处理 */ }
        let next = 'dark'
        try {
          const data = JSON.parse(raw || '{}')
          next = data.theme === 'light' ? 'light' : 'dark'
        } catch { /* 坏 JSON 按夜间 */ }
        writeTheme(next, themePath)
        sendJson(res, 200, { ok: true, theme: readTheme(themePath) })
        return
      }
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }

    // 独立标签里的查看页 postMessage 到不了 DSH，把引用投进排队箱，由客户端轮询取走。
    if (pathname === '/q' && req.method === 'POST') {
      let raw = ''
      try {
        for await (const chunk of req) {
          raw += chunk
          if (raw.length > 200_000) break
        }
        const data = JSON.parse(raw || '{}')
        const text = typeof data.text === 'string' ? data.text : ''
        if (text.trim()) {
          quoteInbox.push({
            text,
            page: Math.round(Number(data.page) || 0),
            file: typeof data.file === 'string' ? data.file : '',
            name: typeof data.name === 'string' ? data.name : '',
            session: typeof data.session === 'string' ? data.session : '',
            at: Date.now(),
          })
          while (quoteInbox.length > 20) quoteInbox.shift()
        }
        res.writeHead(204, { 'Cache-Control': 'no-store' })
        res.end()
      } catch (error) {
        sendJson(res, 400, { error: String(error && error.message ? error.message : error) })
      }
      return
    }

    // 页内问答：查看页 POST 到这里，宿主直接调模型，按 NDJSON 把增量流回页面。
    if (pathname === '/ask' && req.method === 'POST') {
      if (!askStream) {
        sendJson(res, 501, { ok: false, reason: 'no-ask', message: '问答没接上宿主：重启 DSH 再试' })
        return
      }
      let data
      try {
        let raw = ''
        for await (const chunk of req) {
          raw += chunk
          if (raw.length > 400_000) throw new Error('请求太大')
        }
        data = JSON.parse(raw || '{}')
      } catch (error) {
        sendJson(res, 400, { ok: false, reason: 'bad-json', message: '请求格式不对：' + (error && error.message ? error.message : String(error)) })
        return
      }
      const text = typeof data.text === 'string' ? data.text : ''
      if (!text.trim()) {
        sendJson(res, 400, { ok: false, reason: 'empty', message: '没有选中文字' })
        return
      }
      const payload = {
        sessionId: String(data.sessionId || data.session || '').trim(),
        text,
        question: typeof data.question === 'string' ? data.question : '',
        page: Math.round(Number(data.page) || 0),
        file: typeof data.file === 'string' ? data.file : '',
        name: typeof data.name === 'string' ? data.name : '',
        history: Array.isArray(data.history) ? data.history.slice(-6) : [],
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      res.flushHeaders?.()
      const controller = new AbortController()
      req.on('close', () => controller.abort())
      // 文档上下文：用现成的全文索引；取不到就只按选中内容回答，不影响问答本身。
      let contextInfo = { text: '', mode: 'none', pages: 0, total: 0 }
      try {
        const fileId = String(data.id || '').trim()
        const pdfFile = /^[a-f0-9]{12}$/.test(fileId) ? resolveId(fileId) : undefined
        if (pdfFile) {
          const texts = await documentTexts(pdfFile)
          contextInfo = buildAskContext({ texts, question: payload.question, page: payload.page })
        }
      } catch { /* 抽不到正文就退回收选中内容 */ }
      payload.context = contextInfo.text
      payload.contextMode = contextInfo.mode
      payload.contextPages = contextInfo.pages
      payload.contextTotal = contextInfo.total
      res.write(JSON.stringify({ type: 'context', mode: contextInfo.mode, pages: contextInfo.pages, total: contextInfo.total }) + '\n')
      try {
        for await (const chunk of askStream(payload, controller.signal)) {
          if (controller.signal.aborted) break
          if (!chunk || typeof chunk !== 'object') continue
          res.write(JSON.stringify(chunk) + '\n')
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          res.write(JSON.stringify({ type: 'error', message: '问答没成功：' + (error && error.message ? error.message : String(error)) }) + '\n')
        }
      } finally {
        res.end()
      }
      return
    }

    // 查看状态：查看页写进来，文档预览重开时自己读回去。
    if (pathname === '/state' && req.method === 'POST') {
      let raw = ''
      try {
        for await (const chunk of req) {
          raw += chunk
          if (raw.length > 20_000) break
        }
        const data = JSON.parse(raw || '{}')
        const id = typeof data.id === 'string' ? data.id : ''
        const mode = data.mode === 'book' ? 'book' : 'single'
        const page = Math.round(Number(data.page) || 0)
        if (!/^[a-f0-9]{12}$/.test(id) || !(page > 0)) {
          sendJson(res, 400, { error: 'bad state' })
          return
        }
        rememberViewState(id, mode, page)
        res.writeHead(204, { 'Cache-Control': 'no-store' })
        res.end()
      } catch (error) {
        sendJson(res, 400, { error: String(error && error.message ? error.message : error) })
      }
      return
    }
    const stateRoute = /^\/state\/([a-f0-9]{12})$/.exec(pathname)
    if (stateRoute) {
      const state = viewStates.get(stateRoute[1])
      if (!state) {
        sendJson(res, 404, { error: 'no state' })
        return
      }
      sendJson(res, 200, { mode: state.mode, page: state.page })
      return
    }

    const single = /^\/v\/([a-f0-9]{12})\/(\d+)$/.exec(pathname)
    const document = /^\/d\/([a-f0-9]{12})$/.exec(pathname)
    const tocRoute = /^\/o\/([a-f0-9]{12})$/.exec(pathname)
    const countRoute = /^\/n\/([a-f0-9]{12})$/.exec(pathname)
    const png = /^\/p\/([a-f0-9]{12})\/(\d+)\.png$/.exec(pathname)
    const hd = /^\/h\/([a-f0-9]{12})\/(\d+)\.png$/.exec(pathname)
    const thumb = /^\/t\/([a-f0-9]{12})\/(\d+)\.jpg$/.exec(pathname)
    const layout = /^\/x\/([a-f0-9]{12})\/(\d+)$/.exec(pathname)
    const textLayer = /^\/l\/([a-f0-9]{12})\/(\d+)$/.exec(pathname)
    const search = /^\/search\/([a-f0-9]{12})$/.exec(pathname)
    const raw = /^\/f\/([a-f0-9]{12})$/.exec(pathname)
    if (!single && !document && !tocRoute && !countRoute && !png && !hd && !thumb && !layout && !textLayer && !search && !raw) {
      send(res, 404, 'text/plain; charset=utf-8', 'not found')
      return
    }
    const id = (single ?? document ?? tocRoute ?? countRoute ?? png ?? hd ?? thumb ?? layout ?? textLayer ?? search ?? raw)[1]
    const file = resolveId(id)
    if (!file) {
      send(res, 404, 'text/plain; charset=utf-8', '这个链接已失效：请重新调用 pdf-view 取新地址')
      return
    }

    if (raw) {
      if (isRemoteSource(file)) {
        try {
          const bytes = await loadSourceBytes(file)
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Length': bytes.byteLength,
            'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(sourceName(file))}`,
            'Cache-Control': 'no-store',
          })
          res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
        } catch (error) {
          send(res, 502, 'text/plain; charset=utf-8', String(error && error.message ? error.message : error))
        }
        return
      }
      const stat = statSync(file)
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': stat.size,
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(sourceName(file))}`,
        'Cache-Control': 'no-store',
      })
      createReadStream(file).pipe(res)
      return
    }

    if (search) {
      await streamSearch(req, res, file, url.searchParams.get('q') || '')
      return
    }

    // 页数：先看缓存，没有才让渲染进程解析。侧栏直接打开时页面先出外壳，再来问这个。
    if (countRoute) {
      try {
        sendJson(res, 200, { total: await pagesOf(file) })
      } catch (error) {
        sendJson(res, 500, { total: 0, error: String(error && error.message ? error.message : error) })
      }
      return
    }

    // 目录（书签）：前端拿它铺目录面板。没有书签返回空表，不报错——查看器据此藏掉入口。
    if (tocRoute) {
      try {
        const total = await pagesOf(file)
        const items = await documentOutline(file)
        sendJson(res, 200, { pages: total, items })
      } catch (error) {
        sendJson(res, 200, { pages: 0, items: [], error: String(error && error.message ? error.message : error) })
      }
      return
    }

    // 文字层：页面坐标 + 每段文字，前端按页宽比例铺透明文字，供拖选与复制。
    if (textLayer) {
      const n = Math.max(1, Math.round(Number(textLayer[2]) || 1))
      try {
        const total = await pagesOf(file)
        const page = Math.max(1, Math.min(total, n))
        const prepared = await pageLayout(file, page)
        const items = prepared.items
          .filter((item) => !item.v)
          .map((item) => ({ s: item.s, x: item.x, y: item.y, w: item.w, h: item.h }))
        sendJson(res, 200, {
          page, width: prepared.width, height: prepared.height,
          empty: items.length === 0, items,
        })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
      }
      return
    }

    // 命中矩形：搜索时给当前页画高亮用。
    if (layout) {
      const n = Math.max(1, Math.round(Number(layout[2]) || 1))
      try {
        const total = await pagesOf(file)
        const page = Math.max(1, Math.min(total, n))
        const prepared = await pageLayout(file, page)
        const hits = findInLayout(prepared, url.searchParams.get('q') || '')
        sendJson(res, 200, {
          page, width: prepared.width, height: prepared.height,
          empty: prepared.items.length === 0, hits,
        })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
      }
      return
    }

    // 缩略图：整本列表先铺这一层。优先级高于预渲染，滚动时新进视口的页不会被排队拖住。
    if (thumb) {
      const n = Math.max(1, Math.round(Number(thumb[2]) || 1))
      try {
        const total = await pagesOf(file)
        const page = Math.max(1, Math.min(total, n))
        const cached = readCachedThumb(file, page, THUMB_SCALE)
        if (cached) {
          send(res, 200, 'image/jpeg', cached, { 'Cache-Control': 'public, max-age=3600' })
          return
        }
        const jpg = await renderThumb(file, page, THUMB_SCALE, 0.8, { priority: PRIORITY.thumb, group: 'thumb' })
        if (!jpg) { send(res, 503, 'text/plain; charset=utf-8', '缩略图任务被取消，重载即可'); return }
        send(res, 200, 'image/jpeg', jpg, { 'Cache-Control': 'public, max-age=3600' })
      } catch (error) {
        send(res, 500, 'text/html; charset=utf-8', buildErrorHtml({ file, printed: n, message: error && error.message ? error.message : error }))
      }
      return
    }

    const printed = single ? Math.max(1, Math.round(Number(single[2]) || 1))
      : png ? Math.max(1, Math.round(Number(png[2]) || 1))
        : hd ? Math.max(1, Math.round(Number(hd[2]) || 1))
          : 1

    // 整本浏览页：先出缩略图，清晰版按视口补。
    if (document) {
      try {
        const total = await pagesOf(file)
        // 第一页的比例就是整本的占位比例：绝大多数手册每页同尺寸。
        let aspect = ''
        try {
          const layout = await pageLayout(file, 1)
          if (layout && layout.width > 0 && layout.height > 0) {
            aspect = `${Math.round(layout.width * 10) / 10} / ${Math.round(layout.height * 10) / 10}`
          }
        } catch (layoutError) { /* 拿不到比例就退回最小高度，不影响使用 */ }
        send(res, 200, 'text/html; charset=utf-8', buildDocumentHtml({
          id, file, total, aspect, session: (url.searchParams.get('session') || '').trim(),
          restore: url.searchParams.get('restore') === '1',
        }))
      } catch (error) {
        send(res, 500, 'text/html; charset=utf-8', buildErrorHtml({ file, printed, message: error && error.message ? error.message : error }))
      }
      return
    }

    if (single) {
      try {
        const session = (url.searchParams.get('session') || '').trim()
        // 侧栏直接打开（fast=1）：页数还没缓存时先把页面外壳给出去，页图请求当场就发，
        // 页数在后台解析、页面拿到后再补页码与上限——不用先等一次整份解析。
        if (url.searchParams.get('fast') === '1' && !pageCounts.get(file)) {
          pagesOf(file).catch(() => {})
          setTimeout(() => { warmAround(file, printed, prefetchWindow) }, 600)
          send(res, 200, 'text/html; charset=utf-8', buildHtml({ id, file, printed, total: 0, session, restore: url.searchParams.get('restore') === '1' }))
          return
        }
        const total = await pagesOf(file)
        const page = Math.max(1, Math.min(total, printed))
        // 预渲染晚一点起步：先把这一页的 HTML 与页图给出去，别让后台烘页抢 CPU。
        setTimeout(() => { warmAround(file, page, prefetchWindow) }, 600)
        send(res, 200, 'text/html; charset=utf-8', buildHtml({
          id, file, printed: page, total, session,
          restore: url.searchParams.get('restore') === '1',
        }))
      } catch (error) {
        send(res, 500, 'text/html; charset=utf-8', buildErrorHtml({ file, printed, message: error && error.message ? error.message : error }))
      }
      return
    }

    // 页图：清晰版给整本浏览，普通版给单页查看器。已缓存直接回，不进渲染队列。
    const isDoc = Boolean(hd)
    const pageScale = isDoc ? docScale : scale
    const pageNo = printed
    const cached = readCachedPage(file, pageNo, pageScale)
    if (cached) {
      send(res, 200, 'image/png', cached, { 'Cache-Control': 'public, max-age=3600' })
      return
    }
    if (!isDoc) stopWarm()
    renderPage(file, pageNo, pageScale, {
      priority: isDoc ? PRIORITY.doc : PRIORITY.user,
      group: isDoc ? 'doc' : 'user',
    }).then((data) => {
      if (!data) { if (!res.headersSent) send(res, 503, 'text/plain; charset=utf-8', '渲染任务被取消，重载即可'); return }
      if (!res.headersSent) send(res, 200, 'image/png', data, { 'Cache-Control': 'public, max-age=3600' })
    }).catch((error) => {
      if (!res.headersSent) send(res, 500, 'text/html; charset=utf-8', buildErrorHtml({ file, printed: pageNo, message: error && error.message ? error.message : error }))
    })
  }

  let startPromise = null

  async function startOnce() {
    const firstFree = []
    for (let candidate = basePort; candidate < basePort + MAX_PORT_TRIES; candidate += 1) {
      const state = await probe(candidate)
      if (state === 'ours') {
        port = candidate
        owned = false
        touch()
        prewarm()
        return port
      }
      if (state === 'free') firstFree.push(candidate)
    }
    for (const candidate of firstFree) {
      const ok = await new Promise((done) => {
        const next = createHttpServer(handler)
        next.once('error', () => done(false))
        next.listen(candidate, '127.0.0.1', () => {
          server = next
          port = candidate
          owned = true
          done(true)
        })
      })
      if (ok) {
        touch()
        prewarm()
        return port
      }
    }
    throw new Error(`端口 ${basePort}-${basePort + MAX_PORT_TRIES - 1} 全被占用，PDF 查看服务起不来`)
  }

  /** 幂等启动：并发调用（插件加载时的预启动 + 工具调用）共用同一个启动过程。 */
  function start() {
    if (server) return Promise.resolve(port)
    if (!startPromise) startPromise = startOnce().finally(() => { startPromise = null })
    return startPromise
  }

  async function stop() {
    prefetch = null
    pageCounts.clear()
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
    if (server) {
      const closing = new Promise((done) => server.close(() => done()))
      server.closeAllConnections?.()
      await closing
      server = null
    }
    port = 0
    owned = false
    await closeDocuments()
  }

  return {
    start,
    stop,
    /** 页数（与查看器同一份缓存）；工具层用它把超出范围的页码钳到最后一页。 */
    pageCount: (file) => pagesOf(file),
    prefetch: (file, page) => warmAround(file, page, Math.min(2, prefetchWindow)),
    get port() { return port },
    get owned() { return owned },
  }
}
