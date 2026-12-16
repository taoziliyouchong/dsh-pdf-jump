window.__ModuleLoader__.load({
	id: "dsh-pdf-jump",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/entry.jsx
var entry_exports = {};
__export(entry_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(entry_exports);
var import_react = require("react");
var import_jsx_runtime = require("react/jsx-runtime");
var ID = "dsh-pdf-jump/pdf";
var ROUTE = "/dsh-pdf-jump/view";
var VIEWER_SOURCE = "dsh-pdf-jump";
var HOST_SOURCE = "dsh-pdf-jump-host";
var mounts = /* @__PURE__ */ new Set();
var rootContext = null;
function isViewerOrigin(origin) {
  return typeof origin === "string" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/u.test(origin);
}
function mountFor(frame) {
  if (!frame) return void 0;
  for (const mount of mounts) {
    if (mount.window() === frame) return mount;
  }
  return void 0;
}
function quoteSummary(data, text) {
  const name = typeof data.name === "string" && data.name ? data.name : "PDF";
  const page = Number(data.page) > 0 ? Math.round(Number(data.page)) : 0;
  return {
    label: page > 0 ? `${name} · 第 ${page} 页` : name,
    title: typeof data.file === "string" && data.file ? data.file : name,
    detail: page > 0 ? `第 ${page} 页` : "",
    body: text
  };
}
function quoteText(data, text) {
  const file = typeof data.file === "string" ? data.file : "";
  const name = typeof data.name === "string" && data.name ? data.name : "PDF";
  const page = Number(data.page) > 0 ? Math.round(Number(data.page)) : 0;
  if (!file) return text;
  const title = page > 0 ? `📄 ${name} · 第 ${page} 页` : `📄 ${name}`;
  return `[${title}](<${file}>)

${text}`;
}
function quoteChips() {
  return Array.from(document.querySelectorAll("[data-composer-quote]"));
}
function placeCaretAfterQuote(before) {
  const fresh = quoteChips().find((element) => !before.includes(element));
  if (!fresh) return;
  const editor = fresh.closest('[contenteditable="true"]');
  if (!editor) return;
  try {
    editor.focus({ preventScroll: true });
  } catch {
  }
  const range = document.createRange();
  const next = fresh.nextSibling;
  if (next && next.nodeType === 3 && next.textContent && next.textContent.length > 0) {
    range.setStart(next, Math.min(1, next.textContent.length));
  } else {
    range.setStartAfter(fresh);
  }
  range.collapse(true);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
}
function insertVia(input, body, summary) {
  if (!input || typeof input.insertQuote !== "function") return "no-input";
  const before = quoteChips();
  try {
    if (input.insertQuote(body, summary)) {
      try {
        input.focus?.();
      } catch {
      }
      setTimeout(() => placeCaretAfterQuote(before), 0);
      return "";
    }
    return "insert-false";
  } catch (error) {
    return "error:" + (error && error.message ? error.message : String(error));
  }
}
function viaActions(inputActions, body, summary) {
  return insertVia(inputActions, body, summary);
}
function viaSession(sessionId, body, summary) {
  if (!rootContext) return "no-service";
  const sessions = typeof rootContext.get === "function" ? rootContext.get("sessions") : void 0;
  if (!sessions || typeof sessions.scope !== "function") return "no-service";
  if (!sessionId) return "no-session";
  try {
    const scope = sessions.scope(sessionId);
    if (!scope) return "no-session";
    const conversation = typeof scope.get === "function" ? scope.get("conversation") : void 0;
    const resolver = conversation && conversation.input;
    if (!resolver || typeof resolver.for !== "function") return "no-input";
    return insertVia(resolver.for(scope), body, summary);
  } catch (error) {
    return "error:" + (error && error.message ? error.message : String(error));
  }
}
function deliverOnce(mount, data, text) {
  const summary = quoteSummary(data, text);
  const body = quoteText(data, text);
  const fromActions = viaActions(mount && mount.actions(), body, summary);
  if (fromActions === "") return "";
  const sessionId = mount && mount.sessionId() || (typeof data.session === "string" ? data.session : "");
  const fromSession = viaSession(sessionId, body, summary);
  if (fromSession === "") return "";
  if (fromActions === "insert-false" || fromSession === "insert-false") return "insert-false";
  return fromActions !== "no-input" ? fromActions : fromSession;
}
function replyQuote(source, ok, reason) {
  try {
    source?.postMessage({ source: HOST_SOURCE, kind: "quote-ack", ok, reason: reason ?? "" }, "*");
  } catch {
  }
}
function onMessage(event) {
  if (!isViewerOrigin(event.origin)) return;
  const data = event.data;
  if (!data || data.source !== VIEWER_SOURCE || data.kind !== "quote") return;
  if (typeof data.text !== "string" || data.text.trim() === "") return;
  const mount = mountFor(event.source);
  const reason = deliverOnce(mount, data, data.text);
  if (reason === "") {
    replyQuote(event.source, true);
    return;
  }
  if (reason === "insert-false") {
    setTimeout(() => {
      const again = deliverOnce(mount, data, data.text);
      replyQuote(event.source, again === "", again);
    }, 400);
    return;
  }
  replyQuote(event.source, false, reason);
}
var pendingQuotes = [];
function drainHostQuotes() {
  if (typeof fetch !== "function") return;
  fetch("/dsh-pdf-jump/pending", { cache: "no-store" }).then((res) => res.ok ? res.json() : null).then((data) => {
    const items = data && Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
      pendingQuotes.push({ item, tries: 0 });
    }
    flushPendingQuotes();
  }).catch(() => {
  });
}
function flushPendingQuotes() {
  for (let index = pendingQuotes.length - 1; index >= 0; index -= 1) {
    const entry = pendingQuotes[index];
    const reason = deliverOnce(null, entry.item, entry.item.text);
    if (reason === "") {
      pendingQuotes.splice(index, 1);
      continue;
    }
    const retryable = reason === "insert-false" || reason === "no-service";
    if (retryable && entry.tries < 8) {
      entry.tries += 1;
      continue;
    }
    pendingQuotes.splice(index, 1);
  }
}
function installBridge(ctx) {
  rootContext = ctx;
  const previous = typeof window === "undefined" ? void 0 : window.__dshPdfJumpBridge;
  if (previous && typeof previous.dispose === "function") {
    try {
      previous.dispose();
    } catch {
    }
  }
  const listener = (event) => onMessage(event);
  window.addEventListener("message", listener);
  let timer;
  if (typeof window !== "undefined") {
    if (window.__dshPdfJumpPoll) clearInterval(window.__dshPdfJumpPoll);
    drainHostQuotes();
    timer = setInterval(drainHostQuotes, 250);
    window.__dshPdfJumpPoll = timer;
  }
  window.__dshPdfJumpBridge = {
    dispose: () => {
      window.removeEventListener("message", listener);
      if (typeof timer !== "undefined") clearInterval(timer);
    }
  };
}
function sessionIdFromAddress(address) {
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\//u.exec(String(address ?? ""));
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
function PdfJumpBody(props) {
  const meta = props.useResource(props.resourceAddress);
  const absolutePath = meta && meta.value ? meta.value.absolutePath : void 0;
  const sourceVersion = meta && meta.value ? meta.value.version : void 0;
  const revision = props.content && props.content.kind === "renderer" ? props.content.revision : void 0;
  const sessionId = typeof props.sessionId === "string" && props.sessionId ? props.sessionId : sessionIdFromAddress(props.resourceAddress);
  const frameRef = (0, import_react.useRef)(null);
  const latest = (0, import_react.useRef)({ sessionId, inputActions: props.inputActions });
  latest.current = { sessionId, inputActions: props.inputActions };
  (0, import_react.useEffect)(() => {
    const content = props.content;
    if (!content || content.kind !== "renderer") return;
    if (absolutePath) content.loaded(sourceVersion);
    else if (meta && meta.status === "error") content.failed();
  }, [revision, absolutePath, sourceVersion, meta && meta.status]);
  (0, import_react.useEffect)(() => {
    if (!absolutePath) return void 0;
    const mount = {
      window: () => frameRef.current ? frameRef.current.contentWindow : null,
      sessionId: () => latest.current.sessionId,
      actions: () => latest.current.inputActions
    };
    mounts.add(mount);
    return () => {
      mounts.delete(mount);
    };
  }, [absolutePath]);
  if (!absolutePath) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { padding: 16, font: "13px/1.6 system-ui, sans-serif", opacity: 0.7 }, children: "正在读取 PDF 路径…" });
  }
  const src = ROUTE + "?path=" + encodeURIComponent(absolutePath) + (sessionId ? "&session=" + encodeURIComponent(sessionId) : "");
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { ref: props.scrollportRef, style: { height: "100%", width: "100%", background: "#2b2b2b" }, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "iframe",
    {
      ref: frameRef,
      src,
      title: "PDF",
      style: { display: "block", width: "100%", height: "100%", border: 0, background: "#2b2b2b" }
    }
  ) });
}
var DEFINITION = {
  id: ID,
  extensions: ["pdf"],
  binaryExtensions: ["pdf"],
  priority: "extension",
  title: () => "PDF（pdf-jump）",
  // 共享读取器的 bytes-complete 会整份读取 PDF，超过单页 32 MB 上限时预览直接失败；
  // renderer 模式先挂载正文，由插件的本地查看服务按页读取和渲染。
  loading: "renderer",
  wrap: false
};
var inject = ["slots", "sidebarRight"];
function fileAddress(path) {
  const normalized = String(path).replace(/\\/g, "/");
  const unc = normalized.startsWith("//");
  const absolute = normalized.replace(/^\/+/, "");
  const encoded = absolute.split("/").map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ":")).join("/");
  return `dsh-resource://file/absolute/${unc ? "/" : ""}${encoded}`;
}
function startAutoOpen(ctx) {
  const right = ctx.sidebarRight;
  if (!right || typeof right.openResource !== "function" || typeof right.mounted?.getSnapshot !== "function") {
    return () => {
    };
  }
  const opened = /* @__PURE__ */ new Set();
  let timer;
  const tick = async () => {
    let sessionId;
    try {
      sessionId = right.mounted.getSnapshot();
    } catch (_unavailable) {
      return;
    }
    if (typeof sessionId !== "string" || sessionId === "") return;
    try {
      const res = await fetch("/dsh-pdf-jump/auto-open?session=" + encodeURIComponent(sessionId), { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const item = data && data.item;
      if (!item || typeof item.file !== "string" || item.file === "") return;
      const key = `dsh-pdf-jump:auto:${sessionId}:${item.file}`;
      if (opened.has(key)) return;
      try {
        if (window.sessionStorage.getItem(key) === "1") return;
      } catch (_noStorage) {
      }
      right.openResource(fileAddress(item.file));
      try {
        window.sessionStorage.setItem(key, "1");
      } catch (_noStorage) {
      }
      opened.add(key);
      if (ctx.layout && typeof ctx.layout.openRightbar === "function") ctx.layout.openRightbar(true, false);
    } catch (_notReady) {
    }
  };
  tick();
  timer = setInterval(tick, 1200);
  return () => clearInterval(timer);
}
function apply(ctx) {
  installBridge(ctx);
  try {
    ctx.slots.inject("sidebar.right.tab.document", () => ctx.slots.register(
      { name: "sidebar.right.tab.document", key: ID },
      PdfJumpBody
    ));
  } catch (error) {
  }
  const registerDefinition = () => {
    try {
      const previews = typeof ctx.get === "function" ? ctx.get("documentPreviews") : void 0;
      if (!previews || typeof previews.register !== "function") return false;
      previews.register(DEFINITION);
      return true;
    } catch (error) {
      return true;
    }
  };
  if (!registerDefinition()) {
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (registerDefinition() || tries > 600) clearInterval(timer);
    }, 500);
    try {
      if (typeof ctx.effect === "function") ctx.effect(() => () => clearInterval(timer));
    } catch (error) {
    }
  }
  try {
    if (typeof ctx.effect === "function") ctx.effect(() => startAutoOpen(ctx));
    else startAutoOpen(ctx);
  } catch (error) {
  }
}

		return module.exports;
	}
});
