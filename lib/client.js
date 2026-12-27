window.__ModuleLoader__.load({
  id: "dsh-vrc-translator",
  factory: (require) => {
    const { createElement: h, useState, useEffect, useRef } = require("react");
    const { MarkdownText } = require("@deepseek-ai/dsh-client-ui-primitives");
    const CHANNEL = "/api";
    const RPC_PREFIX = "dsh-vrc-translate/";
    // Bundle version: proves which build this page actually loaded (package.json is the source of truth; a test keeps them equal).
    const VERSION = "0.6.13";
    const PANEL = "vrc-translator";
    const defaultPrompt = "用于 VRChat 实时聊天。使用自然、平辈之间交流的口吻，不刻意使用敬语、撒娇语气、卖萌或角色扮演。自称人称代词保持中性：需要出现自称时，一律使用目标语言中最常用且不区分性别的第一人称（如中文“我”、日语“私”、英语“I”），不要从头像、声音、昵称或上下文猜测说话者的性别、年龄或角色，也不要使用“人家”“俺”“僕”“あたし”等带性别、年龄或角色色彩的自称；即使原文用了这类自称，也不复制其色彩。VRChat 里多是口语短句，常有省略、错字、缺标点和重复：按最可能的意思自然翻译，不逐字照搬错字，不补充原文没有的信息；保留换行、颜文字、表情和重复。忠实保留原意和语气，不自行增加亲昵、情绪、敬称、爱称或语气词，不扩写。只输出译文，不添加解释。";
    const languages = [["zh-CN", "中文（简体）"], ["zh-TW", "中文（繁體）"], ["en", "英语"], ["ja", "日语"], ["ko", "韩语"], ["fr", "法语"], ["de", "德语"], ["es", "西班牙语"], ["ru", "俄语"], ["pt", "葡萄牙语"]];
    const defaults = { sourceLanguage: "zh-CN", targetLanguage: "en", prompt: defaultPrompt, port: 9000, previewBeforeSend: true };
    const effectiveSettings = value => {
      const settings = { ...defaults, ...value };
      if (!settings.prompt?.trim()) settings.prompt = defaultPrompt;
      return settings;
    };
    async function rpc(connection, endpoint, payload, signal) {
      const result = await connection.rpc.call(CHANNEL, RPC_PREFIX + endpoint, payload, signal);
      if (!result.ok) {
        if (result.error?.code === "vrc-translate/unknown-endpoint") throw new Error(`插件后台尚不支持 ${endpoint}，界面与后台版本可能不一致。请完全退出 DSH（包括托盘后台）后重新启动；仅刷新页面无效，无需删除插件数据。`);
        throw new Error(result.error?.message || "请求失败");
      }
      return result.value;
    }
    const clock = () => globalThis.performance?.now() ?? Date.now();
    const elapsed = start => Math.max(0, Math.round(clock() - start));
    const streamFailure = () => new Error("翻译流中断或响应无效；未自动重试或发送。请重新读取历史，确认是否已保存后再手动重试。");
    function streamFetch() {
      // Same carrier composition as DSH's createWebConnectionRpc. Never bypass a
      // custom RPC-only transport by accidentally calling the local page Host.
      const transport = globalThis.__DSH_TRANSPORT__;
      if (transport?.rpc) return null;
      if (transport !== undefined) return typeof transport.fetch === "function" ? transport.fetch.bind(transport) : null;
      return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
    }
    function requestId() {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
    }
    async function translateStream(send, payload, signal, onText) {
      const rpcId = requestId();
      const response = await send("api/" + RPC_PREFIX + "translate", {
        method: "POST", headers: { "content-type": "application/json", accept: "application/x-ndjson" },
        body: JSON.stringify({ type: "client-request", rpcId, method: RPC_PREFIX + "translate", payload }), signal,
      });
      if (!response.ok) throw new Error(`翻译请求失败：HTTP ${response.status}；未自动重试。`);
      // Older backend may answer this SAME request as unary JSON. Never resend.
      const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      function unpack(value) {
        if (value?.type !== "server-response" || value.rpcId !== rpcId || typeof value.result?.ok !== "boolean") throw streamFailure();
        if (!value.result.ok) throw new Error(value.result.error?.message || "翻译失败；未自动重试。");
        return value.result.value;
      }
      if (mime === "application/json") { const value = await response.json(); signal.throwIfAborted(); return unpack(value); }
      if (mime !== "application/x-ndjson" || !response.body) throw streamFailure();
      const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "", final, ended = false, complete = false;
      function line(text) {
        if (!text.trim() || ended) throw streamFailure();
        let value; try { value = JSON.parse(text); } catch { throw streamFailure(); }
        if (value.rpcId !== rpcId) throw streamFailure();
        if (value.type === "translation-text") {
          if (typeof value.text !== "string" || value.text.length > 16000 || !value.text.isWellFormed()
              || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value.text)) throw streamFailure();
          onText(value.text);
        } else { final = unpack(value); ended = true; }
      }
      try {
        while (true) {
          const next = await reader.read(); signal.throwIfAborted();
          buffer += next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
          // A final envelope includes saved display history, not merely the 16K
          // translation. Bound malformed unterminated input without limiting history
          // to the provisional-text cap.
          if (buffer.length > 32 * 1024 * 1024) throw streamFailure();
          if (next.done) { if (buffer || !ended) throw streamFailure(); complete = true; return final; }
        }
      } finally { if (!complete) await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    const keyOf = settings => JSON.stringify([settings.sourceLanguage, settings.targetLanguage, settings.prompt, String(settings.port), settings.previewBeforeSend]);
    const css = `
      .vrc-panel{--vrc-muted:#66645d;--vrc-primary:var(--dsw-alias-state-business-primary,#9172cf);--vrc-danger:#b03a3a;box-sizing:border-box;height:100%;min-height:0;display:flex;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font:14px/1.6 var(--dsw-font-family,system-ui,sans-serif);color-scheme:light}body[data-ds-dark-theme] .vrc-panel{color-scheme:dark;--vrc-muted:#a9a7a1;--vrc-danger:#ef8f8f}
      .vrc-panel *{box-sizing:border-box}.vrc-sessions{width:210px;flex-shrink:0;overflow:auto;padding:16px;border-right:1px solid var(--dsw-alias-border-l3)}.vrc-sessions h2{font-size:15px;margin:0 0 2px}.vrc-version{display:block;font-size:11px;color:var(--vrc-muted);margin:0 0 10px}.vrc-version[data-mismatch=true]{color:var(--vrc-danger)}.vrc-session-tab{position:relative;margin-top:8px;min-width:0}.vrc-session{display:block;width:100%;text-align:left;padding-right:38px!important;overflow-wrap:anywhere}.vrc-session-delete{position:absolute;right:4px;top:50%;transform:translateY(-50%);width:30px;height:30px;padding:6px!important;display:flex;align-items:center;justify-content:center;opacity:0;pointer-events:none}.vrc-session-tab:hover .vrc-session-delete,.vrc-session-tab:focus-within .vrc-session-delete{opacity:1;pointer-events:auto}.vrc-session-delete:hover{color:var(--dsw-alias-state-error-primary,#d65b5b)}@media(hover:none),(pointer:coarse){.vrc-session-delete{opacity:1;pointer-events:auto;min-width:36px;min-height:36px;right:2px}.vrc-session{min-height:44px;padding-right:42px!important}}.vrc-session[aria-current=true]{background:var(--dsw-alias-interactive-bg-hover);font-weight:600}.vrc-main{position:relative;min-width:0;min-height:0;flex:1;display:flex;flex-direction:column}.vrc-header{padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l3)}.vrc-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.vrc-head{justify-content:space-between}.vrc-history-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}.vrc-history{flex:1;min-height:0;overflow:auto;padding:16px}.vrc-jump{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:4;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);padding:4px 12px;font:inherit;font-size:12px;cursor:pointer;box-shadow:var(--dsw-shadow-lv2,0 4px 12px #0003)}.vrc-message{max-width:800px;margin:0 auto 24px;overflow-wrap:anywhere}.vrc-original{white-space:pre-wrap;margin:0 0 8px;padding:10px 14px;border-radius:12px;background:var(--dsw-alias-interactive-bg-hover)}.vrc-assistant{line-height:1.7;overflow-wrap:anywhere}.vrc-history-meta,.vrc-help{font-size:12px;color:var(--vrc-muted);margin:6px 0}.vrc-settings{flex:1;overflow:auto;padding:16px}.vrc-settings-inner{max-width:720px;margin:auto}.vrc-field{display:flex;flex:1;min-width:140px;flex-direction:column;gap:4px;margin:12px 0}.vrc-field label{font-size:12px}.vrc-control{width:100%;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base));color:inherit;padding:8px;font:inherit}.vrc-prompt{min-height:160px;resize:vertical}.vrc-button{border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:transparent;color:inherit;padding:6px 10px;font:inherit;cursor:pointer}.vrc-button:hover{background:var(--dsw-alias-interactive-bg-hover)}.vrc-button:disabled{opacity:.45;cursor:not-allowed}.vrc-button:focus-visible,.vrc-control:focus-visible{outline:2px solid var(--vrc-primary);outline-offset:2px}.vrc-button--primary{border-color:var(--vrc-primary);background:color-mix(in srgb,var(--vrc-primary) 16%,transparent);font-weight:600}.vrc-button--primary:hover:enabled{background:color-mix(in srgb,var(--vrc-primary) 26%,transparent)}.vrc-button--danger{color:var(--vrc-danger);border-color:color-mix(in srgb,var(--vrc-danger) 45%,transparent)}.vrc-button--danger:hover:enabled{background:color-mix(in srgb,var(--vrc-danger) 14%,transparent)}
      .vrc-composer{padding:12px 16px;flex-shrink:0;border-top:1px solid var(--dsw-alias-border-l3)}.vrc-composer-inner{max-width:800px;margin:auto;border:1px solid var(--dsw-alias-border-l3);border-radius:16px;background:var(--dsw-specific-input-major);box-shadow:var(--dsw-elevation-soft);padding:10px}.vrc-text{min-height:44px;max-height:180px;resize:none;overflow-y:auto;border:0;background:transparent;outline:0}.vrc-models{display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0}.vrc-models .vrc-language{max-width:280px}.vrc-models .vrc-language-trigger{font-size:12px;padding:4px 6px}.vrc-models .vrc-language-menu{inset:auto 0 calc(100% + 4px);width:320px;max-width:80vw}.vrc-preview{max-width:800px;margin:0 auto 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px}.vrc-preview-text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}.vrc-error{color:var(--vrc-danger);white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}.vrc-feedback{padding:0 16px}.vrc-language{position:relative;min-width:0}.vrc-language-trigger{text-align:left;display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer;overflow:hidden}.vrc-language-menu{position:absolute;z-index:100;inset:calc(100% + 4px) 0 auto;margin:0;padding:4px;list-style:none;max-height:240px;overflow:auto;background:var(--dsw-specific-menu,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:var(--dsw-shadow-lv2,0 4px 12px #0003)}.vrc-language-option{padding:7px 9px;border-radius:5px;cursor:pointer}.vrc-language-option:hover,.vrc-language-option[data-highlighted=true]{background:var(--dsw-alias-interactive-bg-hover)}.vrc-language-option[aria-selected=true]{font-weight:600}
      .vrc-ocr{flex-shrink:0;min-height:0;max-height:min(36%,300px);overflow:auto;overscroll-behavior:contain;margin:6px 16px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px}.vrc-ocr-toolbar{position:sticky;top:0;z-index:3;background:var(--dsw-alias-bg-base);padding:12px 0 6px;border-bottom:1px solid var(--dsw-alias-border-l3)}.vrc-ocr-toolbar .vrc-help{margin:0}.vrc-main.vrc-with-side>.vrc-ocr{position:absolute;top:0;right:0;bottom:0;width:360px;min-width:0;max-height:none;overflow:auto;overscroll-behavior:contain;margin:0;padding:0 14px 12px;border:0;border-left:1px solid var(--dsw-alias-border-l3);border-radius:0;background:var(--dsw-alias-bg-base)}.vrc-main.vrc-with-side>*:not(.vrc-ocr){margin-right:360px}.vrc-ocr-options{margin:4px 0}.vrc-ocr-options>summary,.vrc-ocr-settings>summary,.vrc-context>summary{cursor:pointer;font-size:12px;color:var(--vrc-muted)}.vrc-ocr-options>summary:focus-visible,.vrc-ocr-settings>summary:focus-visible,.vrc-context>summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}.vrc-ocr-options-body{padding:0 0 6px}.vrc-ocr-settings{margin:6px 0}.vrc-ocr-candidate,.vrc-ocr-entry{padding:6px 0;border-top:1px solid var(--dsw-alias-border-l3)}.vrc-ocr-count{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;font-size:12px;color:var(--vrc-muted);margin:10px 0 0}.vrc-ocr-candidate .vrc-ocr-text{margin:3px 0}.vrc-ocr-candidate .vrc-button{padding:3px 8px;font-size:12px}.vrc-ocr-text{white-space:pre-wrap;overflow-wrap:anywhere;margin:5px 0}.vrc-ocr-window{width:auto;max-width:100%;flex:1;min-width:120px}.vrc-ocr .vrc-field{min-width:0;margin:6px 0}.vrc-ocr-preferences{gap:8px 16px}.vrc-ocr-preferences .vrc-field{flex:0 1 220px}.vrc-ocr .vrc-language-menu{position:static;max-height:120px;margin-top:4px}.vrc-ocr-setup{margin:6px 0}.vrc-ocr-setup progress{display:block;width:100%;height:8px;margin:6px 0}.vrc-ocr-setup-status{overflow-wrap:anywhere}.vrc-context{flex-shrink:0;min-height:0;max-height:18%;overflow:auto;margin:4px 0}.vrc-context>summary{line-height:1.6}.vrc-context-metrics{margin-left:12px}.vrc-context p{margin:6px 0}
      .vrc-message-timing{margin:8px 0 14px;font-size:12px}.vrc-timing-toggle{font-size:12px!important;padding:4px 8px!important}.vrc-timing-body{margin-top:8px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;overflow-wrap:anywhere}.vrc-timing-body p{margin:5px 0}.vrc-timing-body dl{margin:0}.vrc-timing-body dl>div{display:flex;flex-wrap:wrap;gap:8px}.vrc-timing-body dt{min-width:180px}.vrc-timing-body dd{margin:0;font-variant-numeric:tabular-nums}
      .vrc-check{display:inline-flex;gap:8px;align-items:center;cursor:pointer}.vrc-check input{margin:0;accent-color:var(--vrc-primary)}
      .vrc-unsaved{flex-shrink:0;margin:10px 16px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base))}.vrc-unsaved p{margin:0 0 8px}
      @media(max-width:980px){.vrc-main.vrc-with-side>*:not(.vrc-ocr){margin-right:0}.vrc-main.vrc-with-side>.vrc-ocr{position:static;width:auto;max-height:min(36%,300px);margin:6px 16px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l3);border-left-width:1px;border-radius:10px}.vrc-ocr-toolbar{position:static;padding:0 0 6px;border-bottom:0}}
      @media(max-width:600px){.vrc-panel{flex-direction:column}.vrc-sessions{width:100%;max-height:170px;flex-shrink:0;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l3);padding:10px}.vrc-session-list{display:flex;gap:8px;overflow:auto}.vrc-session-tab{min-width:130px;max-width:220px;flex-shrink:0}.vrc-session{height:100%}.vrc-composer,.vrc-history,.vrc-header{padding:10px}}
    `;
    const markdownLabels = { code: { copyLabel: "复制", copiedLabel: "已复制", toolbarLabels: { codeLabel: "代码", wrapLabel: "自动换行", unwrapLabel: "不换行" } }, footnotes: "脚注" };
    function LanguageSelect({ id, label, value, options, disabled, onChange }) {
      const [open, setOpen] = useState(false);
      const [highlighted, setHighlighted] = useState(0);
      const root = useRef(null);
      useEffect(() => {
        if (!open) return;
        const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
        document.addEventListener("pointerdown", outside);
        return () => document.removeEventListener("pointerdown", outside);
      }, [open]);
      const current = Math.max(0, options.findIndex(([key]) => key === value));
      function choose(index) { if (disabled || !options[index]) return; onChange(options[index][0]); setOpen(false); }
      function keyDown(event) {
        if (disabled || !options.length) return;
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          let next = open ? highlighted : current;
          if (event.key === "Home") next = 0;
          else if (event.key === "End") next = options.length - 1;
          else if (open) next = (next + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
          setHighlighted(next); setOpen(true);
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault(); if (open) choose(highlighted); else { setHighlighted(current); setOpen(true); }
        } else if (event.key === "Escape") { event.preventDefault(); setOpen(false); }
        else if (event.key === "Tab") setOpen(false);
      }
      return h("div", { className: "vrc-language", ref: root, onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); } },
        h("button", { id, type: "button", className: "vrc-control vrc-language-trigger", role: "combobox", "aria-label": label, "aria-expanded": open, "aria-controls": id + "-options", "aria-haspopup": "listbox", "aria-activedescendant": open ? id + "-option-" + highlighted : undefined, disabled,
          onClick: () => { setHighlighted(current); setOpen(!open); }, onKeyDown: keyDown }, options[current]?.[1] || "暂无选项", h("span", { "aria-hidden": true }, "⌄")),
        open && !disabled ? h("ul", { id: id + "-options", className: "vrc-language-menu", role: "listbox", "aria-label": label },
          options.map(([key, name], index) => h("li", { id: id + "-option-" + index, key, role: "option", className: "vrc-language-option", "data-value": key, "aria-selected": key === value, "data-highlighted": index === highlighted, onMouseDown: event => event.preventDefault(), onMouseEnter: () => setHighlighted(index), onClick: () => choose(index) }, name))) : null);
    }

    const ocrDefaults = { pythonPath: "", runtimeRoot: "", readingLanguage: "zh-CN", inputGuard: false, drawBorder: false };
    const ocrConfigKey = value => JSON.stringify([value.pythonPath, value.runtimeRoot, value.readingLanguage, value.inputGuard, value.drawBorder ?? false]);
    // This component is mounted ONLY after explicit opt-in. In particular, no
    // OCR state/config RPC, process discovery or timer exists on the default path.
    function OcrReceiver({ connection, sessionId, control, outgoingBlocked }) {
      const [snapshot, setSnapshot] = useState(null), [ocrBusy, setOcrBusy] = useState("enable"), [ocrError, setOcrError] = useState("");
      const [config, setConfig] = useState({ ...ocrDefaults }), [savedKey, setSavedKey] = useState(null), [configured, setConfigured] = useState(false);
      const [windows, setWindows] = useState([]), [windowKey, setWindowKey] = useState(""), [expanded, setExpanded] = useState({});
      const [settingsExpanded, setSettingsExpanded] = useState(false);
      const manager = useRef({ alive: false, disposed: false, closing: false, seq: 0, lease: null, snapshot: null, operation: null, timer: null, pollPending: false, enablePromise: null, disablePromise: null,
        detectedConfigKey: null, configEdits: 0, setupEpoch: 0, setupRequested: false, setupRequestEpoch: 0, setupEditVersion: 0, setupJobId: null, appliedSetupKey: null, setupPreferences: null, suppressedSetupJobs: new Set() });
      const localConfig = useRef({ ...ocrDefaults });
      const life = manager.current, dirty = savedKey !== ocrConfigKey(config);
      const errorMessage = error => error?.message || String(error);
      const setup = snapshot?.setup || { state: "idle", stage: "", message: "", progress: null, jobId: null };
      const setupRunning = setup.state === "running";
      const idle = ["idle", "stopped", "error"].includes(snapshot?.state) && !setupRunning;
      function stopTimer() { if (life.timer !== null) { clearTimeout(life.timer); life.timer = null; } }
      function valid(value, lease = life.lease) {
        if (!value || value.enabled !== true || value.sessionId !== sessionId || typeof value.leaseId !== "string" || !value.leaseId
            || (lease && value.leaseId !== lease.leaseId) || !value.config || !Array.isArray(value.candidates) || !Array.isArray(value.history)) throw new Error("OCR 状态响应无效，请停止后重试。");
        return value;
      }
      function suppressSetup(jobId) {
        if (typeof jobId !== "string" || !jobId) return;
        life.suppressedSetupJobs.add(jobId);
        while (life.suppressedSetupJobs.size > 16) life.suppressedSetupJobs.delete(life.suppressedSetupJobs.values().next().value);
      }
      function present(value) {
        let next = value.setup || { state: "idle", stage: "", message: "", progress: null, jobId: null };
        if (!["idle", "running", "ready", "error", "cancelled"].includes(next.state)
            || (next.stage !== undefined && (typeof next.stage !== "string" || next.stage.length > 256))
            || (next.message !== undefined && (typeof next.message !== "string" || next.message.length > 2000))
            || (["running", "ready"].includes(next.state) && (typeof next.jobId !== "string" || !next.jobId))
            || (next.progress !== null && next.progress !== undefined && (!Number.isFinite(next.progress) || next.progress < 0 || next.progress > 1))
            || (next.jobId !== null && next.jobId !== undefined && (typeof next.jobId !== "string" || !next.jobId || next.jobId.length > 256))) throw new Error("OCR 初始化状态响应无效。");
        if (life.setupRequested && life.setupJobId && next.jobId && next.jobId !== life.setupJobId) {
          next = life.snapshot?.setup || { state: "running", stage: "", message: "正在等待本次初始化结果。", progress: null, jobId: life.setupJobId };
        } else if (life.suppressedSetupJobs.has(next.jobId) && next.state === "ready") {
          next = { ...next, state: "cancelled", stage: "cancelled", progress: null, message: "已忽略取消后的迟到初始化结果；未自动采用配置。" };
        }
        if (life.setupRequested && !life.setupJobId && next.jobId && !life.suppressedSetupJobs.has(next.jobId)) life.setupJobId = next.jobId;
        const readyKey = `${life.setupEpoch}:${next.jobId}`;
        if (next.state === "ready" && next.jobId && life.setupRequested && next.jobId === life.setupJobId
            && life.setupRequestEpoch === life.setupEpoch && life.setupEditVersion === life.configEdits && life.appliedSetupKey !== readyKey) {
          const saved = { ...ocrDefaults, ...value.config };
          // An initializer cannot silently opt into keyboard monitoring, even if
          // a stale/configured environment reports a remembered true value.
          const adopted = { ...saved, ...life.setupPreferences };
          if (typeof saved.pythonPath !== "string" || !saved.pythonPath.trim()) throw new Error("初始化已结束，但未返回有效的 Python 配置，请重试或使用高级手动配置。");
          localConfig.current = adopted; setConfig(adopted); setSavedKey(ocrConfigKey(saved)); setConfigured(true);
          if (ocrConfigKey(adopted) === ocrConfigKey(saved)) setSettingsExpanded(false);
          life.detectedConfigKey = null; setWindows([]); setWindowKey(""); life.appliedSetupKey = readyKey; setOcrError("");
        }
        const normalized = { ...value, setup: next };
        life.snapshot = normalized; setSnapshot(normalized);
      }
      function live(lease) { return life.alive && !life.disposed && !life.closing && life.lease === lease; }
      function schedule() {
        if (!life.alive || life.disposed || life.closing || !life.lease || life.timer !== null) return;
        life.timer = setTimeout(() => { life.timer = null; void poll(); }, 1000);
      }
      async function poll() {
        const lease = life.lease, seq = life.seq;
        if (!live(lease) || life.pollPending) { schedule(); return; }
        life.pollPending = true;
        try {
          const value = valid(await rpc(connection, "ocr-state", lease), lease);
          // A heartbeat may run during a long receive to preserve the lease, but
          // must not overwrite its state. Commits also invalidate older polls.
          if (live(lease) && life.seq === seq && !life.operation) present(value);
        } catch (error) {
          if (live(lease) && life.seq === seq && !life.operation) setOcrError("OCR 状态读取失败：" + errorMessage(error));
        } finally { life.pollPending = false; schedule(); }
      }
      async function enable() {
        if (life.operation || life.lease || life.disposed || life.closing) return;
        const op = { kind: "enable", seq: ++life.seq }; life.operation = op; setOcrBusy("enable"); setOcrError("");
        const pending = (async () => {
          try {
            const value = valid(await rpc(connection, "ocr-enable", { sessionId }), null);
            life.lease = { sessionId, leaseId: value.leaseId };
            if (life.alive && !life.disposed && !life.closing && life.operation === op) {
              present(value);
              // Starting a new capture requires an explicit checkbox decision;
              // never silently inherit a remembered keyboard-control opt-in.
              const initial = { ...ocrDefaults, ...value.config, inputGuard: false };
              localConfig.current = initial; setConfig(initial); setSavedKey(ocrConfigKey(value.config)); setConfigured(!!initial.pythonPath.trim());
              setSettingsExpanded(!initial.pythonPath.trim() || ocrConfigKey(initial) !== ocrConfigKey(value.config));
            }
          } catch (error) {
            if (life.alive && !life.disposed && !life.closing && life.operation === op) setOcrError("启用 OCR 失败：" + errorMessage(error));
          } finally {
            if (life.operation === op) { life.operation = null; if (life.alive && !life.disposed && !life.closing) setOcrBusy(""); }
            schedule();
          }
        })();
        life.enablePromise = pending;
        return pending;
      }
      function disable(silent = false) {
        if (life.disablePromise) return life.disablePromise;
        life.closing = true; ++life.seq; life.setupEpoch++; life.setupRequested = false; stopTimer();
        const op = { kind: "disable" }; life.operation = op;
        if (!silent && life.alive && !life.disposed) { setOcrBusy("disable"); setOcrError(""); }
        const pending = (async () => {
          try {
            await life.enablePromise;
            const lease = life.lease;
            if (lease) {
              const result = await rpc(connection, "ocr-disable", lease);
              if (result?.enabled !== false) throw new Error("后台未确认 OCR 已关闭。");
            }
            life.lease = null; life.snapshot = null;
          } catch (error) {
            life.closing = false; life.disablePromise = null;
            if (!silent && life.alive && !life.disposed) setOcrError("关闭 OCR 失败：" + errorMessage(error));
            schedule();
            throw error;
          } finally {
            if (life.operation === op) { life.operation = null; if (life.alive && !life.disposed) setOcrBusy(""); }
          }
        })();
        life.disablePromise = pending;
        return pending;
      }
      life.disable = disable;
      control.current = life;
      useEffect(() => {
        life.alive = true; void enable();
        return () => {
          life.alive = false; life.disposed = true; ++life.seq; stopTimer();
          // React cleanup cannot await; a late enable is drained before releasing
          // exactly our owner token. The Host lease remains the disconnect backup.
          void disable(true).catch(() => {});
          if (control.current === life) control.current = null;
        };
      }, []);
      async function act(kind, endpoint, payload = {}, { blocked = false, receive = false } = {}) {
        const lease = life.lease;
        if (!live(lease) || life.operation || blocked || (receive && outgoingBlocked())
            || (life.snapshot?.setup?.state === "running" && endpoint !== "ocr-cancel-initialize")) return;
        const op = { kind, seq: ++life.seq }; life.operation = op; setOcrBusy(kind); setOcrError("");
        // One discovery attempt per saved configuration, never a polling retry.
        if (endpoint === "ocr-windows") { life.detectedConfigKey = ocrConfigKey(localConfig.current); setWindows([]); setWindowKey(""); }
        try {
          const result = await rpc(connection, endpoint, { ...lease, ...payload });
          if (!live(lease) || life.operation !== op) return;
          ++life.seq;
          if (endpoint === "ocr-windows") {
            if (!Array.isArray(result?.windows)) throw new Error("OCR 窗口列表响应无效。");
            const usable = result.windows.filter(item => !item.minimized && item.width > 0 && item.height > 0);
            setWindows(result.windows); setWindowKey(usable.length === 1 ? `${usable[0].hwnd}:${usable[0].pid}` : "");
            if (!usable.length) setOcrError(result.windows.length ? "VRChat 窗口已最小化或没有有效画面，请展开后点击重新检测窗口。" : "未找到 VRChat 窗口，请启动游戏后点击重新检测窗口。");
          } else {
            const value = valid(receive ? result?.state : result, lease);
            present(value);
            if (endpoint === "ocr-config-save") {
              const saved = { ...ocrDefaults, ...value.config }; localConfig.current = saved; setConfig(saved); setSavedKey(ocrConfigKey(saved)); setConfigured(true); setSettingsExpanded(false); life.detectedConfigKey = null; setWindows([]); setWindowKey("");
            }
          }
        } catch (error) {
          if (live(lease) && life.operation === op) setOcrError(errorMessage(error));
        } finally {
          if (life.operation === op) { life.operation = null; if (life.alive && !life.disposed) setOcrBusy(""); }
          schedule();
        }
      }
      useEffect(() => {
        if (!configured || dirty || !idle || ocrBusy || !live(life.lease) || life.operation || life.detectedConfigKey === savedKey) return;
        void act("windows", "ocr-windows");
      }, [configured, dirty, idle, ocrBusy, savedKey]);
      function initialize() {
        const lease = life.lease;
        if (!live(lease) || life.operation || !idle || life.snapshot?.setup?.state === "running") return;
        suppressSetup(life.setupJobId || life.snapshot?.setup?.jobId);
        life.setupEpoch++; life.setupRequested = true; life.setupRequestEpoch = life.setupEpoch;
        life.setupEditVersion = life.configEdits; life.setupJobId = null; life.appliedSetupKey = null;
        const preferences = { readingLanguage: localConfig.current.readingLanguage, inputGuard: localConfig.current.inputGuard === true, drawBorder: localConfig.current.drawBorder === true };
        life.setupPreferences = preferences;
        return act("initialize", "ocr-initialize", preferences);
      }
      function cancelInitialize() {
        if (!live(life.lease) || life.operation || life.snapshot?.setup?.state !== "running") return;
        suppressSetup(life.setupJobId || life.snapshot?.setup?.jobId);
        life.setupEpoch++; life.setupRequested = false; life.setupJobId = null;
        return act("cancel-initialize", "ocr-cancel-initialize");
      }
      function editConfig(name, value) {
        if (!idle || life.operation || life.closing || life.snapshot?.setup?.state === "running") return;
        const next = { ...localConfig.current, [name]: value }; localConfig.current = next; life.configEdits++; life.detectedConfigKey = null; setConfig(next); setWindows([]); setWindowKey("");
      }
      function saveConfig() {
        if (!idle || life.operation) return;
        const value = localConfig.current;
        if (!value.pythonPath.trim()) { setOcrError("使用 OCR 需要填写 Python 可执行文件的绝对路径；不使用 OCR 无需配置。"); return; }
        for (const [key, label] of [["pythonPath", "Python"], ["runtimeRoot", "依赖根目录"]]) {
          if (value[key] && !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(value[key])) { setOcrError(label + " 必须是 Windows 绝对路径；留空使用本机默认值。"); return; }
        }
        return act("config", "ocr-config-save", { config: { ...value } });
      }
      function receive(candidate, translate) {
        return act("receive", "ocr-receive", { candidateId: candidate.id, revision: candidate.revision, translate }, { receive: true, blocked: candidate.status === "processing" });
      }
      function beginCapture() {
        const selected = windows.find(item => `${item.hwnd}:${item.pid}` === windowKey);
        if (!selected || selected.minimized || selected.width <= 0 || selected.height <= 0 || dirty || !configured || !idle) return;
        return act("start", "ocr-start", { hwnd: selected.hwnd, pid: selected.pid });
      }
      const button = (action, title, callback, disabled = false, className = "vrc-button") => h("button", { type: "button", className, "data-action": action, onClick: callback, disabled }, title);
      const unavailable = !!ocrBusy || life.closing;
      const receivingBlocked = unavailable || setupRunning || outgoingBlocked();
      const statusNames = { idle: "尚未开始采集", stopped: "采集已停止", starting: "正在启动", running: "识别中", paused: "已暂停", error: "识别异常" };
      return h("section", { className: "vrc-ocr", "aria-label": "OCR 可选接收区" },
        h("div", { className: "vrc-row vrc-head vrc-ocr-toolbar" },
          h("div", { className: "vrc-row" }, h("strong", null, "OCR 接收"), snapshot ? h("span", { className: "vrc-help", role: "status" }, statusNames[snapshot.state] || snapshot.state) : null),
          snapshot ? h("div", { className: "vrc-row" },
            button("ocr-start", "开始识别", beginCapture, unavailable || !idle || dirty || !configured || !windowKey),
            button("ocr-pause", snapshot.state === "paused" ? "继续识别" : "暂停识别", () => act("pause", "ocr-pause", { paused: snapshot.state !== "paused" }, { blocked: !["running", "paused"].includes(life.snapshot?.state) }), unavailable || !["running", "paused"].includes(snapshot.state)),
            button("ocr-stop", "停止采集", () => act("stop", "ocr-stop"), unavailable || setupRunning || ["idle", "stopped"].includes(snapshot.state))) : null),
        h("p", { className: "vrc-help" }, "需人工确认 · 点击翻译才调用模型 · 不会发送到 VRChat"),
        ocrError ? h("p", { className: "vrc-error", role: "alert" }, ocrError) : null,
        !snapshot ? h("div", null, ocrBusy === "enable" ? "正在启用 OCR…" : button("ocr-retry-enable", "重试启用 OCR", enable, unavailable)) : h("div", null,
          snapshot.message && !["idle", "stopped"].includes(snapshot.state) ? h("p", { className: "vrc-help" }, snapshot.message) : null,
          setup.state !== "idle" ? h("div", { className: "vrc-ocr-setup-status", role: "status", "aria-label": "OCR 初始化状态" },
            h("p", { className: setup.state === "error" ? "vrc-error" : "vrc-help" }, `${({ running: "正在初始化", ready: "环境已就绪", error: "初始化失败", cancelled: "初始化已取消" })[setup.state] || setup.state}${setup.state !== "ready" && setup.stage ? " · " + setup.stage : ""}${setupRunning && Number.isFinite(setup.progress) ? " · " + Math.round(setup.progress * 100) + "%" : ""}`),
            setup.message && setup.state !== "ready" ? h("p", { className: setup.state === "error" ? "vrc-error" : "vrc-help" }, setup.message) : null,
            setupRunning ? h("progress", { "aria-label": "OCR 初始化进度", max: 1, value: Number.isFinite(setup.progress) ? setup.progress : undefined }) : null) : null,
          setupRunning ? button("ocr-cancel-initialize", "取消初始化", cancelInitialize, unavailable) : null,
          h("details", { id: "vrc-ocr-options", className: "vrc-ocr-options", open: settingsExpanded, onToggle: event => setSettingsExpanded(event.currentTarget.open) },
            h("summary", null, `接收设置 · ${languages.find(([id]) => id === config.readingLanguage)?.[1] || config.readingLanguage}${!configured ? " · 待初始化" : ""}${dirty ? " · 未保存" : ""}`),
            h("div", { className: "vrc-ocr-options-body" },
              h("div", { className: "vrc-row vrc-ocr-preferences" },
                h("label", { className: "vrc-field", htmlFor: "vrc-ocr-language" }, "接收译为", h(LanguageSelect, { id: "vrc-ocr-language", label: "OCR 接收语言", value: config.readingLanguage, options: languages, disabled: unavailable || !idle, onChange: value => editConfig("readingLanguage", value) })),
                h("label", { className: "vrc-row", title: "仅检查游戏前台 Y / Esc / Enter，不记录键入文字；需本次明确勾选。" }, h("input", { id: "vrc-ocr-input-guard", type: "checkbox", checked: config.inputGuard, disabled: unavailable || !idle, onChange: event => editConfig("inputGuard", event.target.checked === true) }), "输入保护（本次启用）")),
              configured && dirty ? button("ocr-save-options", "保存接收选项", saveConfig, unavailable || !idle) : null,
              h("div", { className: "vrc-row" },
                h("select", { id: "vrc-ocr-window", className: "vrc-control vrc-ocr-window", "aria-label": "选择 VRChat 窗口", value: windowKey, disabled: unavailable || !idle || !windows.length, onChange: event => setWindowKey(event.target.value) }, h("option", { value: "" }, "选择 VRChat 窗口…"), windows.map(item => h("option", { key: `${item.hwnd}:${item.pid}`, value: `${item.hwnd}:${item.pid}`, disabled: !!item.minimized || item.width <= 0 || item.height <= 0 }, `${item.title} · PID ${item.pid} · ${item.width}×${item.height}${item.minimized ? "（最小化）" : ""}`))),
                button("ocr-windows", "重新检测窗口", () => act("windows", "ocr-windows", {}, { blocked: !idle || dirty || !configured }), unavailable || !idle || dirty || !configured)),
              h("div", { className: "vrc-ocr-setup", "aria-label": "OCR 一键初始化" },
                h("div", { className: "vrc-row" },
                  button("ocr-initialize", setupRunning || ocrBusy === "initialize" ? "初始化中…" : setup.state === "error" || setup.state === "cancelled" ? "重新一键初始化" : "一键初始化", initialize, unavailable || !idle),
                  h("span", { className: "vrc-help" }, configured ? "优先复用；缺失时联网下载并执行私有安装。" : "缺失时会联网下载并执行安装，仅写入插件私有目录。"))),
              h("details", { className: "vrc-ocr-settings" }, h("summary", null, "高级设置／手动配置"),
                h("label", { className: "vrc-field", htmlFor: "vrc-ocr-python" }, "Python 可执行文件绝对路径", h("input", { id: "vrc-ocr-python", className: "vrc-control", value: config.pythonPath, disabled: unavailable || !idle, onChange: event => editConfig("pythonPath", event.target.value) })),
                h("label", { className: "vrc-field", htmlFor: "vrc-ocr-runtime" }, "依赖根目录（可空；含 capture-deps / ocr-deps）", h("input", { id: "vrc-ocr-runtime", className: "vrc-control", value: config.runtimeRoot, disabled: unavailable || !idle, onChange: event => editConfig("runtimeRoot", event.target.value) })),
                h("label", { className: "vrc-row" }, h("input", { id: "vrc-ocr-draw-border", type: "checkbox", checked: config.drawBorder, disabled: unavailable || !idle, onChange: event => editConfig("drawBorder", event.target.checked === true) }), "显示采集彩色边框（默认关闭）"),
                h("p", { className: "vrc-help" }, "无边框由 Windows 采集接口控制；若系统不支持，请手动勾选边框后重试，不会自动开启。更改后需保存并重新开始识别。"),
                button("ocr-save-config", "保存 OCR 设置", saveConfig, unavailable || !idle || (configured && !dirty))),
              h("details", { className: "vrc-ocr-settings" }, h("summary", null, "使用与隐私说明"),
                h("p", { className: "vrc-help" }, "候选可能是场景文字。只有点击翻译才发送文字给当前模型；仅上下文不调用模型，但会用于后续模型请求。均不会发到 VRChat。"),
                h("p", { className: "vrc-help" }, "先检测并复用本地环境；缺失时从 Python 官网／PyPI 下载并执行安装工具，安装到插件私有目录，不修改全局 Python。只有点击一键初始化才会执行；不会开始采集或调用翻译模型。"),
                h("p", { className: "vrc-help" }, "输入保护仅检查游戏前台 Y / Esc / Enter，不记录键入文字，需本次明确勾选。Y 暂停；Enter 可能只是输入法确认，不自动恢复。关闭输入框后按 Esc 或手动继续。"),
                h("p", { className: "vrc-help" }, "环境就绪后自动检测窗口，只有一个可用 VRChat 窗口时自动选中；多个窗口请手动选择。点击开始识别才采集，不会切换到其他窗口或整屏。")))),
          windows.filter(item => !item.minimized && item.width > 0 && item.height > 0).length > 1 && !windowKey ? h("p", { className: "vrc-help", role: "status" }, "发现多个窗口，请展开接收设置选择 VRChat 窗口。") : null,
          h("div", { className: "vrc-ocr-candidates", "aria-label": "OCR 待接收候选" }, snapshot.candidates.length ? h("div", null, h("p", { className: "vrc-ocr-count", role: "status" }, `待确认 ${snapshot.candidates.length}${snapshot.candidates.length > 20 ? "（仅显示前 20 条）" : ""}`), snapshot.candidates.slice(0, 20).map(candidate => {
            const key = `${candidate.id}:${candidate.revision}`, show = !candidate.selfEcho || expanded[key];
            return h("article", { key, className: "vrc-ocr-candidate", "data-ocr-candidate-id": candidate.id, "data-ocr-revision": candidate.revision },
              candidate.selfEcho ? h("div", { className: "vrc-row" }, h("span", { className: "vrc-help" }, "疑似自身（非身份确认）"), button(`ocr-expand-${candidate.id}`, show ? "收起" : "展开确认", () => setExpanded(old => ({ ...old, [key]: !old[key] })), unavailable)) : null,
              show ? h("p", { className: "vrc-ocr-text" }, candidate.text) : null,
              candidate.error ? h("p", { className: "vrc-error" }, candidate.error) : null,
              h("div", { className: "vrc-row" }, show ? button(`ocr-receive-${candidate.id}`, candidate.status === "processing" ? "接收中…" : candidate.status === "failed" ? "已尝试，不重复调用" : "翻译", () => receive(candidate, true), receivingBlocked || ["processing", "failed"].includes(candidate.status)) : null,
                show ? button(`ocr-context-${candidate.id}`, "仅上下文", () => receive(candidate, false), receivingBlocked || ["processing", "failed"].includes(candidate.status)) : null,
                button(`ocr-ignore-${candidate.id}`, "忽略", () => act("ignore", "ocr-candidate-ignore", { candidateId: candidate.id, revision: candidate.revision }, { blocked: candidate.status === "processing" }), unavailable || candidate.status === "processing")));
          })) : h("p", { className: "vrc-help" }, "暂无待接收候选；不会自动翻译。")),
          h("div", { className: "vrc-ocr-history", "aria-label": "OCR 已接收历史" }, snapshot.history.length ? h("p", { className: "vrc-ocr-count" }, `已接收 ${snapshot.history.length}${snapshot.history.length > 50 ? "（仅显示最近 50 条）" : ""}`) : null, snapshot.history.slice(-50).map(entry => h("article", { key: entry.id, className: "vrc-ocr-entry", "data-ocr-entry-id": entry.id },
            h("p", { className: "vrc-help" }, `来源 OCR · ${entry.action === "context" ? "仅上下文，未调用模型" : `译文 · ${entry.route?.provider || ""}/${entry.route?.model || ""}`}`),
            h("p", { className: "vrc-ocr-text" }, entry.original), typeof entry.translation === "string" ? h("p", { className: "vrc-ocr-text" }, entry.translation) : null,
            entry.status === "pending" ? h("p", { className: "vrc-help" }, "处理尚未完成；不会自动重新调用模型。") : null,
            entry.status === "failed" ? h("p", { className: "vrc-error" }, entry.error || "此版本处理失败，未自动重试；接收原文仍保留。") : null)))));
    }

    function TimingDetails({ item, report, onRetry }) {
      const [open, setOpen] = useState(false);
      const host = item.timing?.host || report?.host;
      const client = item.timing?.client || report?.client;
      const reportStatus = item.timing?.client ? "saved" : report?.status;
      const ms = value => Number.isSafeInteger(value) && value >= 0 ? value + " ms" : "未记录";
      const summary = host ? `模型 ${ms(host.modelMs)}${client ? ` · 页面 ${ms(client.clientTotalMs)}` : " · 页面未记录"}` : "未记录";
      return h("div", { className: "vrc-message-timing", "data-timing-message-id": item.id },
        h("button", { type: "button", className: "vrc-button vrc-timing-toggle", "data-action": "timing-" + item.id, "aria-expanded": open, "aria-controls": "vrc-timing-" + item.id, onClick: () => setOpen(!open) }, `${open ? "▾" : "▸"} 耗时详情 · ${summary}`),
        reportStatus === "pending" ? h("span", { className: "vrc-help", role: "status" }, " 页面耗时保存中…") : null,
        reportStatus === "failed" ? h("span", { className: "vrc-error", role: "status" }, " 页面耗时回传失败，译文不受影响。", h("button", { type: "button", className: "vrc-button", "data-action": "retry-timing-" + item.id, onClick: onRetry }, "仅重试保存耗时")) : null,
        open ? h("div", { id: "vrc-timing-" + item.id, className: "vrc-timing-body" },
          !host ? h("p", null, "此条翻译未记录分段耗时（旧版本或记录未成功保存）；不能从历史内容还原，也不将缺失值当作零。") : h("dl", null,
            [["preflightMs", "后台前置处理"], ["prepareMs", "模型准备"], ["firstTextMs", "模型首字（含准备）"], ["modelMs", "模型完整返回（含准备/首字）"], ["saveMs", "历史保存（含排队）"], ["hostTotalMs", "后台总计（至历史保存）"]].map(([key, label]) => h("div", { key }, h("dt", null, label), h("dd", null, ms(host[key]))))),
          h("p", null, `页面就绪（客户端上报）：${ms(client?.clientTotalMs)} · 首字到达（客户端上报）：${ms(client?.clientFirstTextMs)}`),
          !item.timing && host ? h("p", { className: "vrc-error" }, "后台分段耗时仅本页可见，尚未持久保存；请确认前后台均已更新。") : null,
          !client ? h("p", null, "页面耗时尚未回传或未记录；后台数据仍可独立查看。") : reportStatus === "local" ? h("p", null, "页面耗时仅本页可见；当前后台不支持持久记录或本条后台记录未保存。") : null,
          h("p", { className: "vrc-help" }, "模型首字和完整返回包含准备时间，不能相加；网络、服务端排队和推理尚未拆分。页面就绪指译文进入 React 界面，不代表屏幕实际绘制，不等待 OSC。后台总计止于历史保存，不含随后保存诊断记录的时间。")) : null);
    }

    function Panel({ connection, getCatalog, memory, sessionRpc, closePanel }) {
      const [sessions, setSessions] = useState([]), [session, setSession] = useState(null), [text, setText] = useState("");
      const [settings, setSettings] = useState(memory.settings), [savedKey, setSavedKey] = useState(null), [savedSettings, setSavedSettings] = useState(null), [settingsLoaded, setSettingsLoaded] = useState(false);
      const [settingsOpen, setSettingsOpen] = useState(false), [preview, setPreview] = useState(null), [busy, setBusy] = useState("load");
      const [error, setError] = useState(""), [status, setStatus] = useState(""), [loaded, setLoaded] = useState(false);
      const [deleteTarget, setDeleteTarget] = useState(null);
      const [catalog, setCatalog] = useState(null), [catalogError, setCatalogError] = useState(""), [catalogBusy, setCatalogBusy] = useState(false);
      const alive = useRef(false), epoch = useRef(0), operation = useRef(null), active = useRef(null), catalogGeneration = useRef(0), catalogLoading = useRef(false), leaving = useRef(false);
      const historyRef = useRef(null), textRef = useRef(null), stickToBottom = useRef(true), scrollKey = useRef(null);
      const [jumpVisible, setJumpVisible] = useState(false);
      const [hostVersion, setHostVersion] = useState(null);
      const streamSupported = useRef(false), clearWork = useRef(new Map()), clearRevision = useRef(0);
      const [streaming, setStreaming] = useState(null), [timingReports, setTimingReports] = useState({});
      const timingSupported = useRef(false), reportWork = useRef(new Map());
      const pendingDisplay = useRef(null);
      const [ocrOpen, setOcrOpen] = useState(false), [ocrLeaving, setOcrLeaving] = useState(false);
      const ocrControl = useRef(null), ocrRequested = useRef(false), ocrClosePending = useRef(false);
      const dirty = savedKey !== keyOf(settings);
      const message = e => e.message || String(e);
      function scrollHistory(force) {
        const node = historyRef.current;
        if (!node || (!force && !stickToBottom.current)) return;
        node.scrollTop = node.scrollHeight; stickToBottom.current = true; setJumpVisible(false);
      }
      function onHistoryScroll(event) {
        const node = event.currentTarget, away = node.scrollHeight - node.scrollTop - node.clientHeight > 48;
        stickToBottom.current = !away; setJumpVisible(away);
      }
      function current(op) { return alive.current && !leaving.current && epoch.current === op.epoch; }
      function invalidate(cancel = true) {
        if (cancel) { ++epoch.current; operation.current?.controller?.abort(); }
        setPreview(null); setStreaming(null); setStatus("");
      }
      function clear(id, coalesce = false) {
        if (!id) return Promise.resolve();
        const previous = clearWork.current.get(id), revision = clearRevision.current;
        if (previous?.revision === revision && !previous.failed && (previous.pending || coalesce)) return previous.promise;
        const record = { revision, pending: true, failed: false };
        record.promise = sessionRpc(id, "preview-clear", {}).catch(e => {
          record.failed = true;
          if (alive.current && !leaving.current) setError("清除预览失败：" + message(e));
          throw e;
        }).finally(() => { record.pending = false; });
        clearWork.current.set(id, record); return record.promise;
      }
      async function drainClear(id) {
        const record = clearWork.current.get(id);
        if (record?.failed) await clear(id);
        else if (record?.pending) await record.promise;
      }
      function start(kind, replace = false) {
        if (leaving.current || (operation.current && !replace)) return null;
        invalidate(); setDeleteTarget(null); const op = { epoch: epoch.current, kind }; operation.current = op; setBusy(kind); setError(""); return op;
      }
      function finish(op) { if (operation.current === op) { operation.current = null; if (alive.current && !leaving.current) setBusy(""); } }
      function accept(value) {
        if (!value || typeof value.id !== "string" || !Array.isArray(value.messages)) throw new Error("翻译会话响应无效，请重试读取。");
        active.current = value.id; setSession(value); setText(memory.drafts.get(value.id) || "");
        setSessions(old => { const { messages, ocr, ...fields } = value; const summary = { ...fields, messageCount: messages.length }; return [summary, ...old.filter(item => item.id !== value.id)]; });

      }
      async function readSettings(op) {
        const result = await rpc(connection, "settings-get", {}); const stored = effectiveSettings(result.settings);
        if (!current(op)) return;
        setHostVersion(typeof result.version === "string" ? result.version : "");
        streamSupported.current = result.capabilities?.includes("translation-stream-v1") === true;
        timingSupported.current = result.capabilities?.includes("message-timings-v1") === true;
        setSavedKey(keyOf(stored)); setSavedSettings(stored); setSettingsLoaded(true);
        if (!memory.dirty) memory.settings = stored;
        setSettings(memory.settings);
      }
      async function load() {
        const op = start("load"); if (!op) return;
        try {
          await readSettings(op);
          if (!current(op)) return;
          const result = await rpc(connection, "sessions-list", {});
          if (!current(op)) return;
          if (!Array.isArray(result.sessions)) throw new Error("会话列表响应无效。");
          setSessions(result.sessions); setSession(null); active.current = null;
          if (result.activeSessionId) {
            if (!result.sessions.some(item => item.id === result.activeSessionId)) throw new Error("当前翻译会话不在列表中，请重试读取。");
            await clear(result.activeSessionId);
            const value = await sessionRpc(result.activeSessionId, "session-get", {});
            if (!current(op)) return; accept(value.session);
          }
          setLoaded(true);
        } catch (e) { if (current(op)) { setLoaded(false); setError(message(e)); } }
        finally { finish(op); }
      }
      async function loadCatalog() {
        if (catalogLoading.current) return;
        catalogLoading.current = true; const id = ++catalogGeneration.current; setCatalogBusy(true); setCatalogError("");
        try {
          const result = await getCatalog();
          if (!result.ok) throw new Error(result.error?.message || "模型目录读取失败");
          if (!Array.isArray(result.value?.groups)) throw new Error("模型目录响应无效。");
          if (alive.current && id === catalogGeneration.current) {
            setCatalog(result.value);
            if (result.value.failures?.length) setCatalogError("部分模型目录读取失败：" + result.value.failures.map(f => f.error?.message || f.message || f.provider || f.id || JSON.stringify(f)).join("；"));
          }
        } catch (e) { if (alive.current && id === catalogGeneration.current) setCatalogError(message(e)); }
        finally { if (id === catalogGeneration.current) { catalogLoading.current = false; if (alive.current) setCatalogBusy(false); } }
      }
      useEffect(() => {
        alive.current = true; void load(); void loadCatalog();
        return () => { alive.current = false; ++epoch.current; operation.current?.controller?.abort(); operation.current = null; ++catalogGeneration.current; catalogLoading.current = false; void clear(active.current).catch(() => {}); };
      }, []);
      function displayReport(report) {
        if (alive.current) setTimingReports(old => ({ ...old, [report.messageId]: { host: report.host, client: report.client, status: report.status } }));
      }
      async function saveTiming(report) {
        if (report.pending || report.status === "saved") return;
        report.pending = true; report.status = "pending"; displayReport(report);
        try {
          const value = await sessionRpc(report.sessionId, "message-timing", { messageId: report.messageId, client: report.client });
          if (value.sessionId !== report.sessionId || value.messageId !== report.messageId || !value.timing?.client) throw new Error("耗时回传响应无效");
          report.status = "saved";
          // Patch just this message, not the whole session: never replace a newer
          // draft, preview, model, context, or another session with a late reply.
          if (alive.current) setSession(previous => previous?.id !== report.sessionId ? previous : {
            ...previous, messages: previous.messages.map(item => item.id === report.messageId ? { ...item, timing: value.timing } : item),
          });
        } catch { report.status = "failed"; }
        finally { report.pending = false; displayReport(report); }
      }
      // Bind the measurement to the specific rendered message, not the preview
      // epoch. Confirm/cancel may change that epoch before a passive effect runs.
      useEffect(() => {
        const pending = pendingDisplay.current;
        if (!pending || session?.id !== pending.sessionId || !session.messages.some(item => item.id === pending.messageId)) return;
        pendingDisplay.current = null;
        if (!alive.current || leaving.current) return;
        const client = { clientTotalMs: elapsed(pending.started), ...(pending.clientFirstTextMs === undefined ? {} : { clientFirstTextMs: pending.clientFirstTextMs }) };
        const report = { sessionId: pending.sessionId, messageId: pending.messageId, host: pending.host, client, status: "local", pending: false };
        reportWork.current.set(report.messageId, report);
        displayReport(report);
        if (pending.persist) void saveTiming(report);
      }, [session]);
      // History follows the newest entry unless the reader scrolled away from it.
      useEffect(() => {
        const id = session?.id ?? null, count = session?.messages?.length ?? 0, key = id + ":" + count;
        if (scrollKey.current === key) return;
        const switched = scrollKey.current === null || !String(scrollKey.current).startsWith(id + ":");
        scrollKey.current = key; scrollHistory(switched);
      }, [session?.id, session?.messages?.length]);
      useEffect(() => {
        const node = textRef.current;
        if (!node) return;
        node.style.height = "auto";
        node.style.height = Math.min(Math.max(node.scrollHeight, 44), 180) + "px";
      }, [text]);
      async function stopOptionalOcr() {
        if (!ocrRequested.current && !ocrControl.current) return true;
        try {
          if (ocrControl.current) await ocrControl.current.disable();
          ocrRequested.current = false; setOcrOpen(false);
          return true;
        } catch { return false; } // The OCR area retains its owner/state and retry error.
      }
      function toggleOptionalOcr() {
        if (ocrRequested.current) return stopOptionalOcr();
        if (!loaded || !active.current || operation.current || leaving.current || ocrClosePending.current) return;
        ocrRequested.current = true; setOcrOpen(true);
      }
      async function navigate(id) {
        if (!loaded || leaving.current || ocrClosePending.current || ["load", "select", "create", "save", "model", "send", "delete", "context-reset"].includes(operation.current?.kind)) return;
        const previous = active.current, op = start(id ? "select" : "create", true); if (!op) return;
        try {
          if (ocrRequested.current && !(await stopOptionalOcr())) return;
          await clear(previous);
          const result = id ? await sessionRpc(id, "session-select", {}) : await rpc(connection, "session-create", {});
          if (!current(op)) return;
          await clear(result.session.id);
          if (!current(op)) return; accept(result.session);
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { finish(op); }
      }
      function requestDelete(item) {
        if (!loaded || !item || operation.current || leaving.current || ocrClosePending.current) return;
        invalidate(); setError(""); setDeleteTarget({ id: item.id, title: item.title });
        void clear(item.id).catch(() => {});
      }
      async function deleteSession() {
        const target = deleteTarget;
        if (!target || !sessions.some(item => item.id === target.id)) return;
        const op = start("delete"); if (!op) return;
        try {
          if (target.id === active.current && ocrRequested.current && !(await stopOptionalOcr())) return;
          const result = await sessionRpc(target.id, "session-delete", { confirmed: true });
          if (!current(op)) return;
          if (result.deletedSessionId !== target.id) throw new Error("删除响应无效，请重新读取会话列表。");
          memory.drafts.delete(target.id);
          if (result.timingWarning) setError(result.timingWarning);
          const deletedActive = active.current === target.id;
          if (deletedActive) { active.current = null; setSession(null); setText(""); }
          setSessions(old => old.filter(item => item.id !== target.id));
          setStatus(deletedActive ? "翻译会话及全部历史已永久删除。请选择或新建翻译会话。" : "翻译会话及全部历史已永久删除，当前会话未切换。");
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { finish(op); }
      }
      function edit(value) {
        if (operation.current?.kind === "delete" || (memory.drafts.get(active.current) || "") === value) return;
        // Draft edits cancel translation previews, not an unrelated model-save
        // response: the displayed route must continue to reflect Host storage.
        invalidate(!operation.current || operation.current.kind === "translate");
        memory.drafts.set(active.current, value); setText(value); setError(""); void clear(active.current, true).catch(() => {});
      }
      function changeSetting(name, value) {
        if (!settingsLoaded || operation.current) return;
        invalidate(); const next = { ...settings, [name]: value }; memory.settings = next; memory.dirty = true; setSettings(next); setError(""); void clear(active.current, true).catch(() => {});
      }
      async function save() {
        if (!settingsLoaded || !dirty) return;
        const port = String(settings.port);
        if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) { setError("OSC 端口必须是 1–65535 的整数。"); return; }
        const op = start("save"); if (!op) return;
        try {
          await clear(active.current);
          const value = await rpc(connection, "settings-save", { settings: effectiveSettings({ ...settings, port: Number(port) }) });
          if (!current(op)) return;
          memory.settings = effectiveSettings(value.settings); memory.dirty = false; setSettings(memory.settings); setSavedKey(keyOf(memory.settings)); setSavedSettings(memory.settings); setStatus("设置已保存，可以继续翻译；语言或 Prompt 改变后，下一次翻译使用新上下文段。");
          if (active.current) {
            const latest = await sessionRpc(active.current, "session-get", {});
            if (current(op)) accept(latest.session);
          }
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { finish(op); }
      }
      function discardSettings() {
        if (!settingsLoaded || !savedSettings || operation.current || leaving.current) return;
        invalidate(); memory.settings = { ...savedSettings }; memory.dirty = false;
        setSettings(memory.settings); setError(""); setStatus("已放弃未保存的设置，原文草稿保留。");
        void clear(active.current).catch(() => {});
      }
      async function chooseModel(selection) {
        const sid = active.current; if (!sid || !loaded) return;
        const op = start("model"); if (!op) return;
        try {
          await clear(sid); const result = await sessionRpc(sid, "session-model", { selection });
          if (current(op)) { accept(result.session); setStatus("翻译会话模型已保存；模型或推理强度改变后，下一次翻译使用新上下文段。"); }
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { finish(op); }
      }
      async function resetContext() {
        const sid = active.current;
        if (!loaded || !sid) return;
        const op = start("context-reset"); if (!op) return;
        try {
          const result = await sessionRpc(sid, "session-context-reset", {});
          if (current(op)) { accept(result.session); setStatus("上下文已重置；翻译历史和原文草稿保留，发送预览已清除。"); }
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { finish(op); }
      }
      async function translate() {
        const sid = active.current, source = text.trim();
        if (!loaded || !settingsLoaded || dirty || !sid || !source || settingsOpen) return;
        const started = clock(), op = start("translate"); if (!op) return;
        op.controller = new AbortController();
        try {
          // A translation already revokes the old Host preview atomically. Only
          // drain actual pending/failed revocations; do not add a serial RPC.
          await drainClear(sid);
          if (!current(op)) return;
          ++clearRevision.current;
          const send = streamSupported.current ? streamFetch() : null;
          setStreaming({ text: "", source, live: !!send });
          let clientFirstTextMs;
          const value = send ? await translateStream(send, { sessionId: sid, text: source }, op.controller.signal, text => {
            if (!current(op)) return;
            if (clientFirstTextMs === undefined && text.trim()) clientFirstTextMs = elapsed(started);
            setStreaming({ text, source, live: true });
          }) : await sessionRpc(sid, "translate", { text: source }, op.controller.signal);
          if (!current(op)) return;
          const timings = {};
          for (const key of ["preflightMs", "prepareMs", "firstTextMs", "modelMs", "saveMs", "hostTotalMs"]) {
            if (Number.isSafeInteger(value.timings?.[key]) && value.timings[key] >= 0) timings[key] = value.timings[key];
          }
          const messageId = value.messageId || value.session?.messages?.at(-1)?.id;
          pendingDisplay.current = { sessionId: sid, messageId, started, clientFirstTextMs, host: timings,
            persist: timingSupported.current && !value.timingWarning && !!value.session?.messages?.find(item => item.id === messageId)?.timing?.host };
          accept(value.session); setStreaming(null); memory.drafts.set(sid, ""); setText("");
          if (value.timingWarning) setError(value.timingWarning);
          if (settings.previewBeforeSend !== false) {
            setPreview(value.preview); setStatus("翻译已保存；仅在确认后发送到 VRChat。");
          } else if (!value.preview || ocrClosePending.current) {
            setStatus("翻译已保存，但发送已取消；未发送到 VRChat。");
            await clear(sid);
          } else if (!value.preview.valid) {
            setError(value.preview.error || "内容超过 VRChat 限制，未发送。");
            await clear(sid);
          } else {
            // Keep the same operation through translation and the one-shot send.
            // No intermediate preview UI, retries, or bypass of Host validation.
            op.kind = "send"; setBusy("send");
            await submit(op, sid, value.preview);
          }
        } catch (e) { if (current(op)) { pendingDisplay.current = null; setStreaming(null); setError(message(e)); } }
        finally { finish(op); }
      }
      async function submit(op, sid, value) {
        try {
          if (value.expiresAt <= Date.now()) throw new Error("预览已过期，请重新翻译。");
          const result = await sessionRpc(sid, "send", { previewId: value.id });
          if (current(op)) setStatus(result.message);
        } catch (e) { if (current(op)) setError(message(e)); }
        finally { await clear(sid).catch(() => {}); }
      }
      async function send() {
        const sid = active.current, value = preview;
        if (!sid || !value?.valid || text.trim() || dirty || settingsOpen) return;
        if (value.expiresAt <= Date.now()) { invalidate(); setError("预览已过期，请重新翻译。"); void clear(sid).catch(() => {}); return; }
        const op = start("send"); if (!op) return;
        try { await submit(op, sid, value); }
        finally { finish(op); }
      }
      function toggleSettings() { invalidate(); setSettingsOpen(!settingsOpen); void clear(active.current).catch(() => {}); }
      function cancelPreview() {
        if (!preview) return;
        invalidate(); setStatus("已取消发送预览，未发送任何内容。"); void clear(active.current).catch(() => {});
      }
      // Escape must work wherever focus sits inside the panel, not only on the section itself.
      useEffect(() => {
        if (!preview) return;
        const onKey = event => {
          if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
          event.preventDefault(); cancelPreview();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
      }, [preview]);
      function close() {
        if (leaving.current || ocrClosePending.current) return;
        const complete = () => { invalidate(); leaving.current = true; setBusy("close"); void clear(active.current).catch(() => {}); closePanel(); };
        // Preserve the original synchronous close behavior when OCR was never on.
        if (!ocrRequested.current && !ocrControl.current) { complete(); return; }
        // A close attempt cancels pending translation sends even if OCR shutdown fails.
        if (operation.current?.kind === "translate") { invalidate(); void clear(active.current).catch(() => {}); }
        ocrClosePending.current = true; setOcrLeaving(true);
        return (async () => {
          try { if (await stopOptionalOcr()) complete(); }
          finally { ocrClosePending.current = false; if (alive.current) setOcrLeaving(false); }
        })();
      }
      const versionMismatch = hostVersion !== null && hostVersion !== "" && hostVersion !== VERSION;
      const versionStale = versionMismatch || hostVersion === "";
      const versionLine = versionStale ? `v${VERSION} · 后台待重启` : `v${VERSION}`;
      const metrics = session?.metrics;
      const metricsText = metrics && Number.isFinite(metrics.durationMs)
        ? `上次翻译耗时 ${metrics.durationMs} ms · ${Number.isFinite(metrics.cacheReadTokens) ? `缓存读取 ${metrics.cacheReadTokens} token` : "缓存数据未报告"}`
        : "尚无翻译耗时报告 · 缓存数据未报告";
      const context = session?.context;
      const contextRounds = session && Number.isInteger(context?.start) && context.start >= 0 && context.start <= session.messages.length ? session.messages.length - context.start : null;
      const contextReasons = { initial: "初始上下文", manual: "手动重置", configuration: "配置改变", budget: "预算分段", legacy: "历史边界" };
      const selectedModel = session?.model;
      const modelOptions = (catalog?.groups || []).flatMap(group => (group.models || []).map(model => [JSON.stringify([group.id, model.id]), `${group.name || group.id} / ${model.name || model.id}`]));
      const modelValue = selectedModel ? JSON.stringify([selectedModel.provider, selectedModel.model]) : "";
      if (!modelOptions.some(([key]) => key === modelValue)) modelOptions.unshift([modelValue, selectedModel ? `${selectedModel.provider}/${selectedModel.model}（目录中不可用）` : "未设置翻译模型"]);
      const modelInfo = catalog?.groups.find(group => group.id === selectedModel?.provider)?.models.find(model => model.id === selectedModel?.model);
      const effortOptions = (modelInfo?.reasoning?.efforts || []).map(effort => [effort.id, effort.name || effort.id]);
      const effort = selectedModel?.reasoningEffort ?? modelInfo?.reasoning?.defaultEffort ?? "";
      if (effortOptions.length && !effortOptions.some(([id]) => id === effort)) effortOptions.unshift([effort, effort || "默认推理"]);
      const button = (action, title, onClick, disabled = false, className = "vrc-button") => h("button", { type: "button", className, "data-action": action, onClick, disabled }, title);
      const field = (name, label, child) => h("div", { className: "vrc-field" }, h("label", { htmlFor: "vrc-" + name }, label), child);
      const language = (name, label, options) => h(LanguageSelect, { id: "vrc-" + name, label, value: settings[name], options, disabled: !settingsLoaded || !!busy, onChange: value => changeSetting(name, value) });
      return h("section", { className: "vrc-panel", "aria-label": "VRChat 独立翻译会话" },
        h("nav", { className: "vrc-sessions", "aria-label": "翻译会话列表" }, h("h2", null, "VRChat 翻译"),
          h("span", { className: "vrc-version", "data-version": VERSION, "data-host-version": hostVersion ?? "", "data-mismatch": versionStale }, versionLine), button("new-session", "新建翻译会话", () => navigate(null), !loaded || (!!busy && busy !== "translate")),
          h("div", { className: "vrc-session-list" }, sessions.map(item => h("div", { key: item.id, className: "vrc-session-tab" },
            h("button", { type: "button", className: "vrc-button vrc-session", "data-session-id": item.id, "aria-current": item.id === session?.id, disabled: !loaded || (!!busy && busy !== "translate"), onClick: () => navigate(item.id) }, item.title || "新翻译会话", h("small", { className: "vrc-help" }, ` · ${item.messageCount ?? item.messages?.length ?? 0} 条`)),
            h("button", { type: "button", className: "vrc-button vrc-session-delete", "data-action": "delete-session", "data-delete-session-id": item.id, title: "删除会话", "aria-label": `删除会话：${item.title || "新翻译会话"}`, disabled: !loaded || !!busy, onClick: () => requestDelete(item) },
              h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, "aria-hidden": true }, h("path", { d: "M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6m4-6v6" }))))))),
        h("div", { className: ocrOpen && session ? "vrc-main vrc-with-side" : "vrc-main" },
          h("header", { className: "vrc-header vrc-row vrc-head" }, h("strong", null, session?.title || "独立翻译会话"), h("div", { className: "vrc-row" }, button("reset-context", busy === "context-reset" ? "重置中…" : "重置上下文（保留历史）", resetContext, !loaded || !session || !!busy), button("settings", settingsOpen ? "返回翻译" : "翻译设置", toggleSettings, !settingsLoaded || ["load", "save", "model", "select", "create", "send", "delete", "context-reset"].includes(busy)), button("ocr-toggle", ocrOpen ? "关闭 OCR" : "OCR（可选）", toggleOptionalOcr, !loaded || !session || ocrLeaving || (!!busy && !ocrRequested.current)), button("close", "返回普通聊天", close, busy === "close" || busy === "delete" || ocrLeaving))),
          ocrOpen && session ? h(OcrReceiver, { key: session.id, connection, sessionId: session.id, control: ocrControl, outgoingBlocked: () => !!operation.current || leaving.current || ocrClosePending.current }) : null,
          session ? h("details", { className: "vrc-feedback vrc-help vrc-context", "aria-label": "当前模型上下文" },
            h("summary", null,
              h("span", { role: "status" }, ocrOpen ? (contextRounds === null ? "原文字翻译上下文（关闭 OCR 时使用）状态不可用，请重新读取会话。" : `原文字翻译上下文（关闭 OCR 时使用）${contextRounds} 轮 · 原因：${contextReasons[context.reason] || "未知"}`) : (contextRounds === null ? "当前上下文状态不可用，请重新读取会话。" : `当前上下文 ${contextRounds} 轮 · 原因：${contextReasons[context.reason] || "未知"}`)),
              h("span", { className: "vrc-context-metrics", "aria-label": "最近翻译指标" }, metricsText)),
            h("p", null, ocrOpen ? "OCR 成功启用期间，仅参考本次开启后已确认接收与本机实际提交的内容；未确认候选不发送给模型。原文字翻译上下文保留，关闭 OCR 后恢复原路径。此处轮数不代表 OCR 交流条数；不保证提供商缓存命中。" : "每次向模型提交固定 system 指令、当前上下文历史和本次原文，以利用前缀缓存；是否命中由提供商决定，不保证缓存命中。配置改变会重置上下文，下一次翻译使用新段。重置仅隔离后续模型上下文，保留全部历史和草稿，清除发送预览。")) : null,
          session?.timingWarning ? h("p", { className: "vrc-feedback vrc-error", role: "status" }, session.timingWarning) : null,
          deleteTarget ? h("div", { className: "vrc-feedback", role: "alertdialog", "aria-label": "确认删除翻译会话" },
            h("p", null, `永久删除“${deleteTarget.title}”？全部翻译历史和本页草稿将一并删除，无法撤销；不影响普通聊天会话。`),
            h("div", { className: "vrc-row" }, button("confirm-delete-session", "永久删除", deleteSession, !!busy, "vrc-button vrc-button--danger"), button("cancel-delete-session", "取消", () => setDeleteTarget(null), !!busy))) : null,
          error ? h("div", { className: "vrc-feedback vrc-error", role: "alert" }, error) : null,
          (!loaded || error) && !busy ? h("div", { className: "vrc-feedback" }, button("retry-load", "重新读取会话与设置", load)) : null,
          catalogError ? h("div", { className: "vrc-feedback vrc-error", role: "alert" }, catalogError, button("retry-catalog", "重试读取模型", loadCatalog, catalogBusy)) : null,
          status ? h("p", { className: "vrc-feedback vrc-help", role: "status" }, status) : null,
          settingsLoaded && dirty && !settingsOpen ? h("div", { className: "vrc-unsaved", role: "status" },
            h("p", null, "翻译设置尚未保存，暂时不能翻译。请保存新 Prompt／设置，或放弃修改；原文草稿会保留。"),
            h("div", { className: "vrc-row" }, button("save-and-continue", busy === "save" ? "保存中…" : "保存设置并继续", save, !!busy), button("edit-settings", "返回设置", toggleSettings, !!busy), button("discard-settings", "放弃修改", discardSettings, !!busy))) : null,
          h("div", { className: "vrc-history-wrap" }, settingsOpen ? h("div", { className: "vrc-settings" }, h("div", { className: "vrc-settings-inner" }, h("h2", null, "翻译设置"),
            h("div", { className: "vrc-row" }, field("sourceLanguage", "原文语言", language("sourceLanguage", "原文语言", [["auto", "自动检测"], ...languages])), field("targetLanguage", "目标语言", language("targetLanguage", "目标语言", languages))),
            field("prompt", "翻译 Prompt", h("textarea", { id: "vrc-prompt", className: "vrc-control vrc-prompt", value: settings.prompt, maxLength: 4000, disabled: !!busy, onChange: e => changeSetting("prompt", e.target.value) })),
            button("reset-prompt", "恢复默认 Prompt", () => changeSetting("prompt", defaultPrompt), !!busy),
            field("port", "本机 OSC 端口", h("input", { id: "vrc-port", className: "vrc-control", type: "number", min: 1, max: 65535, value: settings.port, disabled: !!busy, onChange: e => changeSetting("port", e.target.value) })),
            h("p", { className: "vrc-help" }, "仅发送至 127.0.0.1，VRChat 默认端口为 9000。"),
            h("label", { className: "vrc-check" }, h("input", { id: "vrc-preview-before-send", type: "checkbox", checked: settings.previewBeforeSend !== false, disabled: !settingsLoaded || !!busy, onChange: e => changeSetting("previewBeforeSend", e.target.checked) }), "发送前预览译文"),
            h("p", { className: "vrc-help" }, "默认开启，检查双语预览后确认发送；关闭后，按 Enter 或点击翻译按钮将翻译并直接发送到 VRChat，不再二次确认。内容超限不会发送，发送失败不会自动重试。"),
            h("div", { className: "vrc-version-block", "data-version": VERSION, "data-host-version": hostVersion ?? "" },
              h("p", { className: "vrc-help" }, `插件版本：界面 v${VERSION} · 后台 ${hostVersion ? `v${hostVersion}` : "旧版"}`),
              versionStale ? h("p", { className: "vrc-error", role: "alert" }, "界面与后台不是同一版本：请完全退出 DSH（包括托盘后台）后重新打开；仅刷新页面无效，无需删除插件数据。") : null),
            button("save", busy === "save" ? "保存中…" : "保存设置", save, !settingsLoaded || !!busy || !dirty, "vrc-button vrc-button--primary"), dirty ? h("p", { className: "vrc-help" }, "修改尚未保存；保存后才可翻译。") : null)) :
          h("div", { className: "vrc-history", ref: historyRef, onScroll: onHistoryScroll, "aria-label": "翻译历史", "aria-busy": busy === "load" || busy === "translate" },
            !loaded ? h("p", { role: "status" }, busy ? "读取翻译会话…" : "请重试读取翻译会话。") : !session ? h("p", null, sessions.length ? "请选择或新建翻译会话。" : "尚无翻译会话，点击“新建翻译会话”开始。") : !session.messages.length ? h("p", { className: "vrc-help" }, "输入原文开始翻译，译文会保存在此会话中。") : session.messages.map(item => h("article", { key: item.id, className: "vrc-message", "data-message-id": item.id }, h("div", { className: "vrc-original" }, item.original), h("div", { className: "vrc-assistant" }, h(MarkdownText, { text: item.translation, streaming: false, labels: markdownLabels })), h("p", { className: "vrc-history-meta" }, `${item.route?.provider || ""}/${item.route?.model || ""} · ${new Date(item.createdAt).toLocaleString()}`, !item.valid ? ` · 不能发送：${item.error || "内容超过 VRChat 限制"}` : ""),
              h(TimingDetails, { key: item.id + "-timing", item, report: timingReports[item.id], onRetry: () => { const report = reportWork.current.get(item.id); if (report) void saveTiming(report); } })))),
          jumpVisible && !settingsOpen ? h("button", { type: "button", className: "vrc-jump", "data-action": "jump-latest", onClick: () => scrollHistory(true) }, "跳到最新 ↓") : null),
          !settingsOpen && session ? h("footer", { className: "vrc-composer" },
            streaming ? h("div", { className: "vrc-preview vrc-streaming", "aria-label": "临时流式译文", "aria-busy": true },
              h("p", { className: "vrc-help", role: "status" }, streaming.text ? "正在生成／校验并保存 · 临时译文，仅供查看，暂不可发送" : "翻译中…"),
              h("div", { className: "vrc-stream-text vrc-preview-text" }, streaming.text)) : null,
            preview ? h("div", { className: "vrc-preview", "aria-label": "VRChat 发送确认" }, h("div", { className: "vrc-preview-text", "aria-live": "polite" }, preview.message), h("div", { className: "vrc-row vrc-head" }, h("span", { className: "vrc-help" }, `${preview.message.length}/144 · ${preview.port} 端口`), h("div", { className: "vrc-row" }, button("cancel-preview", "取消", cancelPreview, !!busy), button("send", "确认发送到 VRChat", send, !preview.valid || !!busy || dirty, "vrc-button vrc-button--primary"))), !preview.valid ? h("p", { className: "vrc-error", role: "alert" }, preview.error || "内容超过 VRChat 限制") : null) : null,
            h("div", { className: "vrc-composer-inner" }, h("textarea", { id: "vrc-text", className: "vrc-control vrc-text", "aria-label": "要翻译的文字", placeholder: "输入要翻译的话…", rows: 1, ref: textRef, maxLength: 4000, value: text, disabled: !loaded || busy === "close" || busy === "delete", onChange: e => edit(e.target.value), onKeyDown: e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !e.nativeEvent?.isComposing && e.keyCode !== 229) { e.preventDefault(); void translate(); } } }),
              h("div", { className: "vrc-row vrc-head" }, h("div", { className: "vrc-models" }, h(LanguageSelect, { id: "vrc-model", label: "翻译模型", value: modelValue, options: modelOptions, disabled: !loaded || !!busy || catalogBusy || !catalog, onChange: value => { const [provider, model] = JSON.parse(value); if (provider && model) void chooseModel({ provider, model }); } }), effortOptions.length ? h(LanguageSelect, { id: "vrc-effort", label: "推理强度", value: effort, options: effortOptions, disabled: !!busy || catalogBusy, onChange: value => { if (selectedModel) void chooseModel({ provider: selectedModel.provider, model: selectedModel.model, ...(value ? { reasoningEffort: value } : {}) }); } }) : null), button("translate", dirty ? "请先保存设置" : busy === "translate" ? "翻译中…" : busy === "send" ? "发送中…" : settings.previewBeforeSend === false ? "翻译并发送" : "翻译并预览", translate, !loaded || !settingsLoaded || dirty || !text.trim() || !!busy, "vrc-button vrc-button--primary"))),
            h("p", { className: "vrc-help" }, `${settings.sourceLanguage === "auto" ? "自动检测" : languages.find(([id]) => id === settings.sourceLanguage)?.[1] || settings.sourceLanguage} → ${languages.find(([id]) => id === settings.targetLanguage)?.[1] || settings.targetLanguage} · ${settings.previewBeforeSend === false ? "Enter 翻译并直接发送，Shift+Enter 换行 · 不预览，翻译后立即发送" : "Enter 翻译，Shift+Enter 换行 · 确认后才发送"}`)) : null));
    }
    function Icon() { return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, "aria-hidden": true }, h("path", { d: "M4 5h11M9.5 3v2c0 5-2 8-5 10m1-7c1 3 4 6 8 8M14 20l3.5-9 3.5 9m-5.8-2.5h4.6" })); }
    function apply(ctx) {
      const memory = { settings: { ...defaults }, dirty: false, drafts: new Map() };
      // Keep dotted inject keys for 0.2/0.3; 0.4.0-alpha.1 normalizes them to
      // remote:models and remote:session. Older hosts may only expose session.
      let models;
      ctx.inject(["remote.models"], scope => {
        models = scope.remote.models;
        scope.effect(() => () => { models = undefined; }, "vrc model catalog");
      });
      const getCatalog = () => models ? models.catalog() : ctx.remote.session.modelCatalog();
      // Invalidation must reach Host immediately, including while its model is
      // translating. Host owns preview generations; never queue a clear/read
      // behind an in-flight translation or retry that translation automatically.
      function sessionRpc(sessionId, endpoint, payload, signal) {
        return rpc(ctx.connection, endpoint, { ...payload, sessionId }, signal);
      }
      ctx.effect(() => { const style = document.createElement("style"); style.textContent = css; style.dataset.plugin = "dsh-vrc-translator"; document.head.appendChild(style); return () => style.remove(); }, "vrc panel styles");
      ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL, inject: () => ({ connection: ctx.connection, getCatalog, memory, sessionRpc, closePanel: () => ctx.layout.selectPanel(null) }) }, Panel));
      ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL, order: 30, label: () => "VRChat 翻译" }, Icon));
    }
    return { inject: ["slots", "connection", "remote", "remote.session", "layout"], apply };
  },
});
