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
function viaActions(inputActions, body, summary) {
  if (!inputActions || typeof inputActions.insertQuote !== "function") return false;
  try {
    if (!inputActions.insertQuote(body, summary)) return false;
    try {
      inputActions.focus?.();
    } catch {
    }
    return true;
  } catch {
    return false;
  }
}
function viaSession(sessionId, body, summary) {
  if (!sessionId || !rootContext) return false;
  try {
    const sessions = rootContext.get?.("sessions");
    const scope = sessions && typeof sessions.scope === "function" ? sessions.scope(sessionId) : void 0;
    const conversation = scope && typeof scope.get === "function" ? scope.get("conversation") : void 0;
    const resolver = conversation && conversation.input;
    if (!resolver || typeof resolver.for !== "function") return false;
    const input = resolver.for(scope);
    if (!input || typeof input.insertQuote !== "function") return false;
    if (!input.insertQuote(body, summary)) return false;
    try {
      input.focus?.();
    } catch {
    }
    return true;
  } catch {
    return false;
  }
}
function deliver(mount, data, text) {
  const summary = quoteSummary(data, text);
  const body = quoteText(data, text);
  if (mount && viaActions(mount.actions(), body, summary)) return true;
  const sessionId = mount && mount.sessionId() || (typeof data.session === "string" ? data.session : "");
  return viaSession(sessionId, body, summary);
}
function onMessage(event) {
  if (!isViewerOrigin(event.origin)) return;
  const data = event.data;
  if (!data || data.source !== VIEWER_SOURCE || data.kind !== "quote") return;
  if (typeof data.text !== "string" || data.text.trim() === "") return;
  const ok = deliver(mountFor(event.source), data, data.text);
  try {
    event.source?.postMessage({ source: HOST_SOURCE, kind: "quote-ack", ok }, "*");
  } catch {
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
  window.__dshPdfJumpBridge = { dispose: () => window.removeEventListener("message", listener) };
}
function PdfJumpBody(props) {
  const meta = props.useResource(props.resourceAddress);
  const absolutePath = meta && meta.value ? meta.value.absolutePath : void 0;
  const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
  const frameRef = (0, import_react.useRef)(null);
  const latest = (0, import_react.useRef)({ sessionId, inputActions: props.inputActions });
  latest.current = { sessionId, inputActions: props.inputActions };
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
  loading: "bytes-complete",
  wrap: false
};
var inject = ["slots"];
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
}

		return module.exports;
	}
});
