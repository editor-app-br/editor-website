"use client";

import { useLayoutEffect, useRef, useEffect, useState } from "react";
import { useResolvedLanguage } from "@/store";
import {
  API_JS,
  getAppRoot,
  getDocumentType,
  PRELOAD_HTML,
  toOnlyOfficeLang,
} from "@/utils/editor/utils";
import io, { MockSocket } from "@/utils/editor/socket";
import { createFetchProxy } from "@/utils/editor/fetch";
import { createXHRProxy } from "@/utils/editor/xhr";
import { DocEditor, PluginMode } from "@/utils/editor/types";
import { EditorServer } from "@/utils/editor/server";
import { converter as x2tConverter } from "@/utils/editor/x2t";
import {
  EMBED_PROTOCOL_VERSION,
  embedMimeForType,
  EmbedPluginDiag,
  EditorToHostMessage,
  HostToEditorMessage,
  isHostToEditorMessage,
} from "@/utils/embed-protocol";
import { hostOpenBytes } from "@/utils/embed-open-bytes";
import { compareWordDocument } from "@/utils/editor/compareLocal";
import { isAllowedEmbedHostOrigin, loadEmbedPartnerConfig } from "@/utils/embed-origins";
import { injectEmbedChrome, injectPreviewChrome } from "@/utils/embed-chrome";
import {
  ensureEditorAssets,
  installEditorAssetFetchHook,
  loadScriptCached,
} from "@/utils/editor/warmup";
import {
  AGENT_PLUGIN_GUID,
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginsData,
  isAgentPluginConfigPath,
  isPluginsJsonPath,
} from "@/utils/editor/plugins";
import {
  LEGAL_CONTACT,
  PUBLIC_ABOUT_URL,
  PUBLIC_CUBE_LOGO,
  PUBLIC_EDITOR_URL,
} from "@/utils/attribution";
import { Loader2 } from "lucide-react";

function isWordCompareType(fileType: string): boolean {
  return /^(docx|docm)$/i.test(fileType.replace(/^\./, ""));
}

/** iframe exceptions are not `instanceof Error` in the parent window. */
function messageFromThrown(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && "message" in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return "Falha ao comparar.";
}

type PluginHost = {
  onExternalPluginMessage?: (data: Record<string, unknown>) => void;
};

type PluginsController = {
  onPluginsInit?: (plugins: unknown, fromManager?: boolean) => void;
  parsePlugins?: (
    plugins: unknown[],
    uiCustomize?: boolean,
    forceUpdate?: boolean,
    fromManager?: boolean,
  ) => void;
  runAutoStartPlugins?: () => void;
  autostart?: string[];
  api?: { asc_pluginRun?: (guid: string, variation: number, data: string) => void };
  appOptions?: { canPlugins?: boolean; isEdit?: boolean };
};

type AscPluginRunObject = {
  K9?: string;
  E4?: { setAttribute?: (k: string, v: unknown) => void; serialize?: () => string };
  $na?: number;
  yzd?: boolean;
  y5b?: boolean;
  Bsa?: boolean;
};

type AscPluginManager = {
  plugins?: unknown[];
  e2?: Record<string, AscPluginEntry | undefined>;
  /** runnedPluginsMap — required for plugin_init / callCommand handshake */
  GH?: Record<string, AscPluginRunObject | undefined>;
  SNb?: unknown;
  f9i?: boolean;
  path?: string;
  wm?: (guid: string, variation: number, data: unknown, isOnlyResize?: boolean) => void;
  ZDi?: (plugin: AscPluginEntry, variation: number) => boolean;
  show?: (guid: string) => void;
  close?: (guid: string) => void;
  eOa?: (guid: string) => AscPluginEntry | undefined;
  Anc?: (data: unknown) => void;
};

type AscPluginEntry = {
  Dx?: string;
  $M?: string;
  Bsa?: boolean;
  OG?: Array<{
    url?: string;
    Bcc?: string[];
    get_Visual?: () => boolean;
  }>;
  y5b?: () => boolean;
};

type FrameEditorWindow = Window & {
  Asc?: {
    editor?: {
      asc_pluginRun?: (guid: string, variation: number, data: string) => void;
      t7?: AscPluginManager;
    };
    CPlugin?: new () => { deserialize: (raw: unknown) => void };
    /** Minified CPluginData used as GH[guid].E4 (must have serialize). */
    Ngf?: new () => {
      setAttribute: (k: string, v: unknown) => void;
      serialize: () => string;
    };
  };
  AscCommon?: { Dq?: { type?: string } };
  DE?: {
    getController?: (name: string) => PluginsController | undefined;
  };
  g_asc_plugins?: AscPluginManager;
};

/** Cross-realm safe: frameEditor nodes fail `instanceof HTMLIFrameElement` in embed. */
function isHtmlIframe(node: Element | null | undefined): node is HTMLIFrameElement {
  return !!node && node.tagName === "IFRAME";
}

function isAgentPluginFrame(node: Element | null | undefined): node is HTMLIFrameElement {
  if (!isHtmlIframe(node)) return false;
  const id = node.id || "";
  const src = node.getAttribute("src") || "";
  return id.includes("7E4A1C90") || src.includes("/office-plugins/agent");
}

function topIsSameOrigin(): boolean {
  try {
    return window.top === window || window.top?.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

function collectPluginDiag(extra?: Partial<EmbedPluginDiag>): EmbedPluginDiag {
  const iframe = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
  let frameDoc = false;
  let pluginFrames = 0;
  let pluginHs = "no-frame";
  try {
    const doc = iframe?.contentDocument || null;
    const win = iframe?.contentWindow as FrameEditorWindow | null;
    frameDoc = !!doc;
    if (doc) {
      pluginFrames = countAgentPluginFrames(doc);
    }
    if (win) {
      pluginHs = String(
        (win as Window & { eval: (code: string) => unknown }).eval(`
          (function () {
            var g = ${JSON.stringify(AGENT_PLUGIN_GUID)};
            var st = window.__jiAgentHsStatus && window.__jiAgentHsStatus[g];
            var f = document.getElementById("iframe_" + g);
            if (!f) return "missing-frame|" + (st || "");
            try {
              var pw = f.contentWindow;
              if (!pw) return "no-cw|" + (st || "");
              var href = "";
              try { href = String(pw.location && pw.location.href || "").slice(-60); } catch (e) { href = "href-err"; }
              var hasAsc = !!(pw.Asc && pw.Asc.plugin);
              var cc = hasAsc && typeof pw.Asc.plugin.callCommand === "function";
              var spa = typeof pw.startPluginApi === "function";
              var ii = hasAsc && !!pw.Asc.plugin._initInternal;
              var guid = hasAsc ? String(pw.Asc.plugin.guid || "") : "";
              return [
                "href=" + href,
                "asc=" + (hasAsc ? 1 : 0),
                "cc=" + (cc ? 1 : 0),
                "spa=" + (spa ? 1 : 0),
                "ii=" + (ii ? 1 : 0),
                "guid=" + guid,
                "st=" + (st || "")
              ].join(",");
            } catch (err) {
              return "access-err:" + (err && err.message ? err.message : String(err)) + "|" + (st || "");
            }
          })()
        `),
      );
    }
  } catch (err) {
    frameDoc = false;
    pluginHs = err instanceof Error ? `diag-err:${err.message}` : "diag-err";
  }
  return {
    crossOriginIsolated: window.crossOriginIsolated === true,
    sab: typeof SharedArrayBuffer,
    topSameOrigin: topIsSameOrigin(),
    jiPatched: iframe?.dataset.jiPatched === "1",
    frameEditor: !!iframe,
    frameDoc,
    pluginFrames,
    pluginReady: false,
    pluginHs,
    ...extra,
  };
}

/** Build values inside frameEditor's realm — parent Arrays fail `instanceof Array` there. */
function frameEvalJson<T>(win: Window, value: unknown): T {
  return (win as Window & { eval: (code: string) => T }).eval(`(${JSON.stringify(value)})`);
}

function agentPluginFrameId(): string {
  return `iframe_${AGENT_PLUGIN_GUID}`;
}

function countAgentPluginFrames(doc: Document | null | undefined): number {
  if (!doc) return 0;
  const seen = new Set<Element>();
  const direct = doc.getElementById(agentPluginFrameId());
  if (direct) seen.add(direct);
  for (const node of Array.from(doc.querySelectorAll("iframe"))) {
    if (isAgentPluginFrame(node)) seen.add(node);
  }
  return seen.size;
}

/**
 * Ensure Agent is in g_asc_plugins.GH (runnedPluginsMap) with a real CPluginData
 * as E4, then create the iframe via show().
 *
 * A DOM stub for E4 was wrong: initialize may still send plugin_init, but
 * initialize_internal → init needs E4.serialize(), so callCommand never lands.
 * All of this must run inside frameEditor (Asc.Ngf / Array realm).
 */
function ensureAgentPluginRun(win: FrameEditorWindow): string {
  const origin = location.origin;
  return String(
    (win as Window & { eval: (code: string) => unknown }).eval(`
      (function () {
        var g = ${JSON.stringify(AGENT_PLUGIN_GUID)};
        var origin = ${JSON.stringify(origin)};
        var mgr = window.g_asc_plugins;
        if (!mgr) return "no-mgr";
        if (!mgr.e2 || !mgr.e2[g]) return "no-e2";
        mgr.SNb = null;

        function hasFrame() {
          return !!document.getElementById("iframe_" + g);
        }
        function hasGoodGh() {
          var ro = mgr.GH && mgr.GH[g];
          return !!(
            ro &&
            ro.E4 &&
            typeof ro.E4.serialize === "function" &&
            typeof ro.E4.setAttribute === "function"
          );
        }

        // Other non-system plugins make wm queue+return when f9i is false.
        try {
          for (var id in mgr.GH) {
            if (id === g) continue;
            var entry = mgr.e2[id];
            if (
              entry &&
              typeof entry.y5b === "function" &&
              !entry.y5b() &&
              typeof mgr.close === "function"
            ) {
              mgr.close(id);
            }
          }
          mgr.SNb = null;
        } catch (err) {}

        // 4th arg is isOnlyResize (skips the "close other plugin" early return).
        try {
          if (typeof mgr.wm === "function" && !hasGoodGh()) {
            mgr.wm(g, 0, "", true);
          }
        } catch (err) {}

        var path = hasGoodGh() && hasFrame() ? "wm-ok" : "manual";

        if (!(hasGoodGh() && hasFrame())) {
          try {
            var Ctor = window.Asc && window.Asc.Ngf;
            if (!Ctor) return "no-Ngf";
            var startData = new Ctor();
            startData.setAttribute("guid", g);
            if (typeof mgr.Anc === "function") mgr.Anc(startData);
            try {
              if (window.AscCommon && window.AscCommon.Dq) {
                startData.setAttribute("theme", window.AscCommon.Dq);
              }
            } catch (err) {}

            var plugin = typeof mgr.eOa === "function" ? mgr.eOa(g) : mgr.e2[g];
            var isSystem = false;
            try {
              isSystem = !!(mgr.e2[g].y5b && mgr.e2[g].y5b());
            } catch (err) {}

            if (!mgr.GH) mgr.GH = {};
            // Drop a broken prior entry (DOM stub from older fallbacks).
            if (mgr.GH[g] && !hasGoodGh()) {
              try {
                var bad = document.getElementById("iframe_" + g);
                if (bad && bad.parentNode) bad.parentNode.removeChild(bad);
              } catch (err) {}
              delete mgr.GH[g];
            }

            if (!mgr.GH[g]) {
              mgr.GH[g] = {
                K9: "iframe_" + g,
                $na: 0,
                yzd: false,
                y5b: isSystem,
                E4: startData,
                n0b: -1,
                $Ze: false,
                Bsa: !!(plugin && plugin.Bsa),
              };
            }

            if (!hasFrame() && typeof mgr.show === "function") {
              mgr.show(g);
            }

            if (!hasFrame()) {
              var base =
                (plugin && plugin.$M && String(plugin.$M).length
                  ? plugin.$M
                  : origin + "/office-plugins/agent/");
              var rel =
                (plugin && plugin.OG && plugin.OG[0] && plugin.OG[0].url) ||
                "index.html";
              var theme = "light";
              try {
                if (window.AscCommon && window.AscCommon.Dq && window.AscCommon.Dq.type) {
                  theme = String(window.AscCommon.Dq.type);
                }
              } catch (err) {}
              var ifr = document.createElement("iframe");
              ifr.name = "iframe_" + g;
              ifr.id = "iframe_" + g;
              ifr.src = base + rel + "?lang=en&theme-type=" + theme;
              ifr.style.cssText =
                "position:absolute;top:-100px;left:0;width:10000px;height:100px;overflow:hidden;z-index:-1000";
              ifr.setAttribute("frameBorder", "0");
              ifr.setAttribute("allow", "autoplay");
              document.body.appendChild(ifr);
            }
            path = "manual";
          } catch (err) {
            return "manual-err:" + (err && err.message ? err.message : String(err));
          }
        }

        // Drive plugin_init from the plugin side once Asc.plugin exists.
        // Always (re)start the poll — earlier attempts may have timed out.
        try {
          if (!window.__jiAgentHsStatus) window.__jiAgentHsStatus = {};
          window.__jiAgentHsStatus[g] = "polling";
          if (window.__jiAgentHsTimer && window.__jiAgentHsTimer[g]) {
            clearInterval(window.__jiAgentHsTimer[g]);
          }
          if (!window.__jiAgentHsTimer) window.__jiAgentHsTimer = {};
          var tries = 0;
          window.__jiAgentHsTimer[g] = setInterval(function () {
            tries++;
            var frameEl = document.getElementById("iframe_" + g);
            if (!frameEl || !frameEl.contentWindow) {
              window.__jiAgentHsStatus[g] = "no-cw@" + tries;
              if (tries > 120) clearInterval(window.__jiAgentHsTimer[g]);
              return;
            }
            var pw = frameEl.contentWindow;
            try {
              if (!pw.Asc || !pw.Asc.plugin) {
                window.__jiAgentHsStatus[g] = "no-asc@" + tries;
                if (tries > 120) clearInterval(window.__jiAgentHsTimer[g]);
                return;
              }
              if (typeof pw.Asc.plugin.callCommand === "function") {
                window.__jiAgentHsStatus[g] = "ready@" + tries;
                clearInterval(window.__jiAgentHsTimer[g]);
                return;
              }
              if (typeof pw.startPluginApi === "function") {
                window.__jiAgentHsStatus[g] = "spa@" + tries;
                try {
                  pw.Asc.plugin.isStarted = false;
                  pw.startPluginApi();
                } catch (err) {
                  window.__jiAgentHsStatus[g] = "spa-err:" + (err && err.message ? err.message : String(err));
                }
                if (typeof pw.Asc.plugin.callCommand === "function") {
                  window.__jiAgentHsStatus[g] = "ready-spa@" + tries;
                  clearInterval(window.__jiAgentHsTimer[g]);
                  return;
                }
              }
              if (pw.Asc.plugin._initInternal) {
                window.__jiAgentHsStatus[g] = "resent@" + tries;
                pw.parent.postMessage(
                  JSON.stringify({
                    type: "initialize",
                    guid: pw.Asc.plugin.guid || g,
                  }),
                  "*",
                );
              } else {
                window.__jiAgentHsStatus[g] = "wait-ii@" + tries;
              }
            } catch (err) {
              window.__jiAgentHsStatus[g] =
                "access-err@" + tries + ":" + (err && err.message ? err.message : String(err));
            }
            if (tries > 120) clearInterval(window.__jiAgentHsTimer[g]);
          }, 250);
        } catch (err) {}

        return [
          path,
          hasGoodGh() ? "gh=1" : "gh=0",
          hasFrame() ? "frame=1" : "frame=0",
          "e4=" + (hasGoodGh() ? "ok" : "bad"),
          "hs=" + (window.__jiAgentHsStatus && window.__jiAgentHsStatus[g] ? window.__jiAgentHsStatus[g] : ""),
        ].join(",");
      })()
    `),
  );
}

function forceAgentPluginRun(): string {
  const iframe = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
  const win = iframe?.contentWindow as FrameEditorWindow | null | undefined;
  const doc = iframe?.contentDocument || null;
  if (!win) return "no-frame";
  try {
    const pluginsCtrl = win.DE?.getController?.("Common.Controllers.Plugins");
    const baseUrl = `${location.origin}/office-plugins/agent/`;
    // Must be frame-local: OnlyOffice parsePlugins uses `pluginsdata instanceof Array`
    // against frameEditor's Array ctor; a parent-window array always fails that check,
    // leaves canPlugins=false, and never calls asc_pluginsRegister.
    const manifestList = frameEvalJson<unknown[]>(win, [
      { ...AGENT_PLUGIN_MANIFEST, baseUrl },
    ]);
    const parts: string[] = [];

    if (pluginsCtrl) {
      parts.push("ctrl");
      if (typeof pluginsCtrl.onPluginsInit === "function") {
        pluginsCtrl.onPluginsInit(manifestList, true);
        parts.push("init");
      } else if (typeof pluginsCtrl.parsePlugins === "function") {
        pluginsCtrl.parsePlugins(manifestList as unknown[], false, true, true);
        parts.push("parse");
      }
      pluginsCtrl.autostart = frameEvalJson<string[]>(win, [AGENT_PLUGIN_GUID]);
      if (typeof pluginsCtrl.runAutoStartPlugins === "function") {
        pluginsCtrl.runAutoStartPlugins();
        parts.push("autostart");
      }
      if (pluginsCtrl.appOptions) {
        parts.push(`canPlugins=${String(pluginsCtrl.appOptions.canPlugins)}`);
      }
    } else {
      parts.push("no-ctrl");
    }

    const mgr: AscPluginManager | undefined =
      win.g_asc_plugins || win.Asc?.editor?.t7 || undefined;
    // Stuck SNb makes every later wm() a no-op.
    if (mgr && mgr.SNb) {
      mgr.SNb = null;
      parts.push("clearSNb");
    }

    const api = win.Asc?.editor || pluginsCtrl?.api;
    const run = api?.asc_pluginRun;
    if (typeof run === "function" && api) {
      run.call(api, AGENT_PLUGIN_GUID, 0, "");
      parts.push("run");
    } else {
      parts.push("no-api");
    }

    // Run wm entirely inside frameEditor so `this` / closures match the SDK.
    const wmDiag = (win as Window & { eval: (code: string) => unknown }).eval(`
      (function(){
        var g = ${JSON.stringify(AGENT_PLUGIN_GUID)};
        var mgr = window.g_asc_plugins;
        if (!mgr) return "no-mgr";
        try {
          mgr.SNb = null;
          if (typeof mgr.wm === "function") mgr.wm(g, 0, "", true);
          var ro = mgr.GH && mgr.GH[g];
          var e4ok = !!(ro && ro.E4 && typeof ro.E4.serialize === "function");
          return [
            "e2=" + (mgr.e2 && mgr.e2[g] ? 1 : 0),
            "gh=" + (ro ? 1 : 0),
            "e4=" + (e4ok ? "ok" : "bad"),
            "frame=" + (document.getElementById("iframe_" + g) ? 1 : 0)
          ].join(",");
        } catch (err) {
          return "wm-err:" + (err && err.message ? err.message : String(err));
        }
      })()
    `);
    parts.push(`inframe:${String(wmDiag)}`);

    const plugin = mgr?.e2?.[AGENT_PLUGIN_GUID];
    const bcc = plugin?.OG?.[0]?.Bcc;
    const zdi =
      mgr && plugin && typeof mgr.ZDi === "function" ? mgr.ZDi(plugin, 0) : null;
    parts.push(
      `bcc=${Array.isArray(bcc) ? bcc.join("|") : "?"}`,
      `base=${plugin?.$M ? "1" : "0"}`,
      `zdi=${zdi === null ? "?" : String(zdi)}`,
      `frames=${countAgentPluginFrames(doc)}`,
    );

    // Always ensure a valid GH.E4 + iframe — wm often no-ops under third-party
    // /embed, and a DOM-stub E4 leaves callCommand permanently missing.
    parts.push(`ensure=${ensureAgentPluginRun(win)}`);
    parts.push(`frames2=${countAgentPluginFrames(doc)}`);

    parts.push(`gPlugins=${mgr?.plugins?.length ?? "?"}`);
    return parts.join(",");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function parseAgentPayload(raw: unknown): {
  type?: string;
  event?: string;
  requestId?: string;
  result?: unknown;
  error?: string;
} | null {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const row = data as { type?: string };
  if (row.type !== "agent-doc") return null;
  return data as {
    type?: string;
    event?: string;
    requestId?: string;
    result?: unknown;
    error?: string;
  };
}

export default function EmbedPage() {
  const defaultLanguage = useResolvedLanguage();
  const [loading, setLoading] = useState(true);
  const [appRoot, setAppRoot] = useState<string>(() => getAppRoot());
  const [warmupLabel, setWarmupLabel] = useState<string | null>(null);
  const isDirty = useRef(false);
  const editorRef = useRef<DocEditor | null>(null);
  const serverRef = useRef<EditorServer | null>(null);
  const pluginModeRef = useRef<PluginMode>("agent");
  const fileMetaRef = useRef({ fileName: "document.docx", fileType: "docx" });
  const saveRequestIdRef = useRef<string | null>(null);
  const hostSaveUntilRef = useRef(0);
  /** Ignore editor dirty/error events caused by applying a comparison. */
  const compareQuietUntilRef = useRef(0);
  /** OnlyOffice may autosave right after open; do not push bytes to the host yet. */
  const documentOpenQuietUntilRef = useRef(0);
  const comparingRef = useRef(false);
  const hideChromeRef = useRef(false);
  const readyTimerRef = useRef<number | null>(null);
  const openingRef = useRef(false);
  const openingStartedAtRef = useRef(0);
  const OPEN_STALL_MS = 45_000;
  const pluginReadyFromChild = useRef(false);
  const pluginSourceRef = useRef<MessageEventSource | null>(null);

  const stopReadyPing = () => {
    if (readyTimerRef.current != null) {
      window.clearInterval(readyTimerRef.current);
      readyTimerRef.current = null;
    }
  };

  const postToHost = (msg: EditorToHostMessage, transferables?: Transferable[]) => {
    if (typeof window === "undefined" || !window.parent || window.parent === window) return;
    // Always "*": OnlyOffice frameEditor is same-origin (editor.app.br). Using
    // that origin as postMessage targetOrigin dropped dirty/saved while
    // handshake still reached the Tauri parent via "*".
    const target = "*";
    try {
      if (transferables && transferables.length > 0) {
        window.parent.postMessage(msg, target, transferables);
      } else {
        window.parent.postMessage(msg, target);
      }
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const isWarmup = searchParams.get("warmup") === "1";
    void loadEmbedPartnerConfig();
    if (!isWarmup) {
      const pingReady = () =>
        postToHost({
          type: "ready",
          version: EMBED_PROTOCOL_VERSION,
          diag: collectPluginDiag({ pluginReady: pluginReadyFromChild.current }),
        });
      pingReady();
      readyTimerRef.current = window.setInterval(pingReady, 500);
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        postToHost({ type: "print" });
        return;
      }
      if (e.key === "Escape") postToHost({ type: "escape" });
    };
    window.addEventListener("keydown", handleKeyDown);

    const onAgentMessage = (event: MessageEvent) => {
      const body = parseAgentPayload(event.data);
      if (!body) return;
      if (body.event === "completion/request") {
        const row =
          body.result && typeof body.result === "object"
            ? (body.result as { prefix?: string; suffix?: string })
            : {};
        postToHost({
          type: "completionRequest",
          prefix: String(row.prefix || ""),
          suffix: String(row.suffix || ""),
        });
        return;
      }
      if (body.event === "ghost") {
        const row =
          body.result && typeof body.result === "object"
            ? (body.result as { shown?: boolean; text?: string; accepted?: boolean })
            : {};
        postToHost({
          type: "ghost",
          shown: row.shown === true,
          text: row.text,
          accepted: row.accepted,
        });
        return;
      }
      if (body.requestId === "ready") {
        pluginReadyFromChild.current = true;
        if (event.source) pluginSourceRef.current = event.source;
        return;
      }
      if (body.requestId) {
        postToHost({
          type: "commandResult",
          requestId: String(body.requestId),
          result: body.result,
          error: body.error || undefined,
        });
      }
    };
    window.addEventListener("message", onAgentMessage);

    return () => {
      stopReadyPing();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("message", onAgentMessage);
    };
  }, []);

  useLayoutEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const resolvedAppRoot = getAppRoot(searchParams.get("v") || searchParams.get("version"));
    setAppRoot(resolvedAppRoot);
    const apiUrl = resolvedAppRoot + API_JS;
    const isWarmup = searchParams.get("warmup") === "1";
    installEditorAssetFetchHook(window);

    if (isWarmup) {
      setWarmupLabel("Preparando cache do editor…");
      void ensureEditorAssets(resolvedAppRoot, (done, total) => {
        setWarmupLabel(`Preparando cache do editor… ${done}/${total}`);
      })
        .then((result) => {
          postToHost({
            type: "warmed",
            cached: result.cached,
            failed: result.failed,
            ready: result.ready,
          });
          setLoading(false);
          setWarmupLabel(result.ready ? "Cache do editor pronto." : "Cache incompleto — tentaremos de novo.");
        })
        .catch((err: unknown) => {
          postToHost({
            type: "error",
            message: err instanceof Error ? err.message : "Warmup failed",
          });
          setLoading(false);
        });
      return;
    }

    const server = new EditorServer({
      getState: () => ({ plugins: pluginModeRef.current }),
      persistFile: async (blob, fileName) => {
        const hostRequested = Boolean(saveRequestIdRef.current);
        const pastOpenQuiet = Date.now() >= documentOpenQuietUntilRef.current;
        const pastCompareQuiet = Date.now() >= compareQuietUntilRef.current;
        if (
          !hostRequested &&
          (!isDirty.current || !pastOpenQuiet || !pastCompareQuiet)
        ) {
          return;
        }
        const bytes = await blob.arrayBuffer();
        const requestId = saveRequestIdRef.current || undefined;
        saveRequestIdRef.current = null;
        isDirty.current = false;
        // Clone, do not transfer: WKWebView often delivers a detached buffer to the host.
        postToHost({
          type: "saved",
          requestId,
          fileName: fileName || fileMetaRef.current.fileName,
          fileType: fileMetaRef.current.fileType,
          mime: embedMimeForType(fileMetaRef.current.fileType),
          bytes,
        });
        postToHost({ type: "dirty", value: false, reason: "save" });
      },
      onSaveFailed: (message) => {
        const requestId = saveRequestIdRef.current || undefined;
        saveRequestIdRef.current = null;
        postToHost({ type: "error", message, requestId });
      },
    });
    serverRef.current = server;

    MockSocket.on("connect", server.handleConnect);
    MockSocket.on("disconnect", server.handleDisconnect);

    const applyEditorChrome = (doc: Document | null | undefined) => {
      if (hideChromeRef.current) injectPreviewChrome(doc);
      else injectEmbedChrome(doc);
    };

    const patchEditorFrame = () => {
      const iframe = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
      const win = iframe?.contentWindow as typeof window | undefined;
      const iframeDoc = iframe?.contentDocument;
      if (!iframe || !iframeDoc || !win) throw new Error("Iframe not loaded");
      if (iframe.dataset.jiPatched === "1") {
        applyEditorChrome(iframeDoc);
        return;
      }

      const xhr = createXHRProxy(win.XMLHttpRequest, win);
      const fetchProxy = createFetchProxy(win);
      const NativeWorker = win.Worker;

      xhr.use((request: Request) => server.handleRequest(request));
      xhr.useSync((url) => {
        try {
          const u = new URL(url, location.origin);
          if (isPluginsJsonPath(u.pathname)) {
            const state = pluginModeRef.current;
            if (state === "none") {
              return {
                body: JSON.stringify({ url: "", pluginsData: [], autostart: [] }),
                contentType: "application/json",
              };
            }
            if (state === "agent") {
              return {
                body: JSON.stringify(getAgentPluginsData(location.origin)),
                contentType: "application/json",
              };
            }
            return null;
          }
          if (isAgentPluginConfigPath(u.pathname)) {
            const baseUrl = `${location.origin}/office-plugins/agent/`;
            return {
              body: JSON.stringify({ ...AGENT_PLUGIN_MANIFEST, baseUrl }),
              contentType: "application/json",
            };
          }
        } catch {
          return null;
        }
        return null;
      });
      fetchProxy.use((request: Request) => server.handleRequest(request));
      server.setObjectUrlFactory((blob) => win.URL.createObjectURL(blob));

      Object.assign(win, {
        io,
        XMLHttpRequest: xhr,
        fetch: fetchProxy,
        Worker: function WorkerProxy(url: string, options?: WorkerOptions) {
          const parsed = new URL(url, location.origin);
          return new NativeWorker(
            parsed.href.replace(parsed.origin, location.origin),
            options,
          );
        },
      });

      win.addEventListener("keydown", (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
          e.preventDefault();
          e.stopPropagation();
          postToHost({ type: "print" });
          return;
        }
        if (e.key === "Escape") postToHost({ type: "escape" });
      }, true);

      applyEditorChrome(iframeDoc);
      iframe.dataset.jiPatched = "1";

      // Unblock OnlyOffice mergePlugins if the async plugins.json fetch stalls
      // (observed when /embed is a third-party iframe under workspace).
      const ensurePluginLoadConfig = () => {
        const common = (win as Window & { Common?: { Utils?: { loadConfig?: unknown } } }).Common;
        if (!common?.Utils || typeof common.Utils.loadConfig !== "function") return false;
        if ((common.Utils as { __jiAgentLoadConfig?: boolean }).__jiAgentLoadConfig) return true;
        const nativeLoad = common.Utils.loadConfig.bind(common.Utils) as (
          url: string,
          cb: (obj: unknown) => void,
        ) => void;
        common.Utils.loadConfig = (url: string, cb: (obj: unknown) => void) => {
          try {
            const resolved = new URL(url, win.location.href);
            if (isPluginsJsonPath(resolved.pathname) && pluginModeRef.current === "agent") {
              cb(getAgentPluginsData(location.origin));
              return;
            }
            if (isPluginsJsonPath(resolved.pathname) && pluginModeRef.current === "none") {
              cb({ url: "", pluginsData: [], autostart: [] });
              return;
            }
          } catch {
            /* fall through */
          }
          nativeLoad(url, cb);
        };
        (common.Utils as { __jiAgentLoadConfig?: boolean }).__jiAgentLoadConfig = true;
        return true;
      };
      if (!ensurePluginLoadConfig()) {
        let n = 0;
        const iv = win.setInterval(() => {
          if (ensurePluginLoadConfig() || ++n > 200) win.clearInterval(iv);
        }, 25);
      }
    };

    const watchEditorFrame = () => {
      const tryPatch = () => {
        try {
          patchEditorFrame();
          return true;
        } catch {
          return false;
        }
      };
      if (tryPatch()) return;
      const root = document.getElementById("placeholder") || document.body;
      const observer = new MutationObserver(() => {
        if (tryPatch()) observer.disconnect();
      });
      observer.observe(root, { childList: true, subtree: true });
      // Sync plugins.json XHR races ahead of MutationObserver; poll hard for 2s.
      let n = 0;
      const poll = window.setInterval(() => {
        if (tryPatch() || ++n > 200) {
          window.clearInterval(poll);
          if (tryPatch()) observer.disconnect();
        }
      }, 10);
      window.setTimeout(() => {
        window.clearInterval(poll);
        observer.disconnect();
      }, 30_000);
    };

    const destroyEditor = () => {
      pluginReadyFromChild.current = false;
      pluginSourceRef.current = null;
      try {
        editorRef.current?.destroyEditor?.();
      } catch {
        /* already torn down */
      }
      editorRef.current = null;
      x2tConverter.reset();
      const placeholder = document.getElementById("placeholder");
      if (placeholder) placeholder.innerHTML = "";
    };

    const createEditorInstance = (options: {
      editing: boolean;
      lang: string;
      uiTheme: string;
      fileName: string;
      hideChrome: boolean;
    }) => {
      const doc = server.getDocument();
      const user = server.getUser();
      const documentType = getDocumentType(doc.fileType);
      const canEdit = options.editing && doc.fileType !== "pdf";
      const isPreview = options.hideChrome || !options.editing;

      server.setClient({
        buildVersion: window.DocsAPI?.DocEditor?.version() || "9.3.0",
      });

      // Start observing before DocEditor creates frameEditor — otherwise the
      // first sync plugins.json XHR misses our proxy and the Agent never mounts.
      watchEditorFrame();

      const editor = new window.DocsAPI!.DocEditor("placeholder", {
        document: {
          fileType: doc.fileType,
          key: doc.key,
          title: options.fileName || doc.title,
          url: doc.url,
          permissions: {
            edit: canEdit,
            chat: false,
            rename: canEdit,
            protect: canEdit,
            review: false,
            print: false,
            download: !isPreview,
            plugins: pluginModeRef.current === "agent",
          },
        },
        documentType,
        editorConfig: {
          mode: canEdit ? "edit" : "view",
          lang: toOnlyOfficeLang(options.lang || defaultLanguage),
          coEditing: {
            mode: "fast",
            change: false,
          },
          user: {
            ...user,
          },
          ...(pluginModeRef.current === "agent" ? { plugins: getAgentPluginsData(location.origin) } : {}),
          customization: {
            uiTheme: options.uiTheme,
            autosave: false,
            compactHeader: true,
            toolbarHideFileName: true,
            hideRightMenu: true,
            review: {
              hideReviewDisplay: false,
              showReviewChanges: false,
              reviewDisplay: "markup",
            },
            hideToolbar: isPreview,
            zoom: isPreview ? -1 : 100,
            layout: {
              header: isPreview ? false : { user: false, users: false },
              leftMenu: false,
              rightMenu: false,
              statusBar: !isPreview,
              toolbar: !isPreview,
            },
            features: {
              spellcheck: {
                change: false,
              },
              // Multipage-view "Novo" balloon (and other first-load feature tips).
              // Entendi is stored in iframe localStorage and does not persist in
              // third-party / Tauri embeds, so the tip otherwise repeats every open.
              featuresTips: false,
            },
            plugins: pluginModeRef.current === "agent",
            about: !isPreview,
            feedback: false,
            customer: isPreview
              ? undefined
              : {
                  name: "EDITOR GRATUITO (editor.app.br / editor.com.br)",
                  www: PUBLIC_EDITOR_URL,
                  mail: LEGAL_CONTACT,
                  info: "Software livre GNU AGPL v3. Motor ONLYOFFICE Community Edition © Ascensio System SIA. Código-fonte: editor.app.br/source",
                  logo: `${location.origin}${PUBLIC_CUBE_LOGO}`,
                  logoDark: `${location.origin}${PUBLIC_CUBE_LOGO}`,
                },
            logo: {
              visible: false,
              url: PUBLIC_ABOUT_URL,
            },
          },
        },
        events: {
          onAppReady: async () => {
            try {
              patchEditorFrame();
            } catch (err) {
              console.error(err);
            }
            setLoading(false);
            postToHost({ type: "appReady" });
          },
          onDocumentReady: () => {
            openingRef.current = false;
            documentOpenQuietUntilRef.current = Date.now() + 12_000;
            isDirty.current = false;
            setLoading(false);
            const iframe = document.querySelector<HTMLIFrameElement>(
              'iframe[name="frameEditor"]',
            );
            applyEditorChrome(iframe?.contentDocument);
            if (pluginModeRef.current !== "agent") {
              postToHost({ type: "documentReady" });
              return;
            }
            // Host already shows the UI on appReady. Only advertise documentReady
            // once the Agent plugin can receive commands — an early soft ready made
            // the workspace bind tools while iframe_asc.* never existed, then
            // retries remounted the host and hit the 45s handshake sad-pane.
            let finished = false;
            let forceAttempted = false;
            let forceResult: string | undefined;
            const finish = (forceRun?: string) => {
              if (finished) return;
              finished = true;
              postToHost({
                type: "documentReady",
                diag: collectPluginDiag({
                  // Frames alone are not enough — callCommand may still be missing.
                  pluginReady: pluginCanReceive(),
                  forceRun: forceRun ?? forceResult,
                }),
              });
            };
            // Agent tools need Asc.plugin.callCommand (ready ping), not just iframe_asc.*.
            const pluginLive = () => pluginCanReceive();
            if (pluginLive()) {
              finish();
              return;
            }
            const tick = window.setInterval(() => {
              if (!pluginLive()) return;
              window.clearInterval(tick);
              finish(forceAttempted ? forceResult || "ran" : undefined);
            }, 200);
            // Third-party /embed (workspace): OnlyOffice autostart sometimes never
            // mounts iframe_asc.* — register Agent + nudge asc_pluginRun.
            window.setTimeout(() => {
              if (finished || forceAttempted || pluginLive()) return;
              forceAttempted = true;
              forceResult = forceAgentPluginRun();
              console.warn("[embed] forceAgentPluginRun@1.5s:", forceResult);
            }, 1_500);
            // Second attempt if the controller was not ready yet.
            window.setTimeout(() => {
              if (finished || pluginLive()) return;
              forceAttempted = true;
              forceResult = forceAgentPluginRun();
              console.warn("[embed] forceAgentPluginRun@5s:", forceResult);
            }, 5_000);
            // Keep nudging while waiting for the Agent ready ping (callCommand).
            window.setTimeout(() => {
              if (finished || pluginLive()) return;
              forceResult = forceAgentPluginRun();
              console.warn("[embed] forceAgentPluginRun@15s:", forceResult);
            }, 15_000);
            // Safety: never fatal-error the human editor. After 45s still notify
            // so Agent tools can surface a clear timeout instead of hanging forever.
            window.setTimeout(() => {
              window.clearInterval(tick);
              finish(forceAttempted ? `timeout-after-force:${forceResult || "?"}` : "timeout");
            }, 45_000);
          },
          onDocumentStateChange: (e: { data: boolean }) => {
            // OnlyOffice: data true means the document has unsaved changes.
            // data false means there are no changes (including a full undo).
            // Comparison rewrites the open buffer with review marks. That is a
            // view, not an edit the host should autosave.
            if (Date.now() < compareQuietUntilRef.current) {
              isDirty.current = false;
              return;
            }
            isDirty.current = e.data === true;
            postToHost({
              type: "dirty",
              value: e.data === true,
              reason: e.data ? "edit" : "undo",
            });
          },
          onError: (e: unknown) => {
            console.error("Editor error", e);
            if (comparingRef.current || Date.now() < compareQuietUntilRef.current) {
              postToHost({
                type: "compareError",
                message: "Não foi possível mostrar as diferenças.",
              });
              return;
            }
            postToHost({ type: "error", message: String(e) });
          },
          onDownloadAs: () => {
            if (saveRequestIdRef.current || Date.now() < hostSaveUntilRef.current) return;
            postToHost({ type: "print" });
          },
        },
        type: "desktop",
        width: "100%",
        height: "100%",
      });

      editorRef.current = editor;
      // watchEditorFrame already started before DocEditor; patch again in case
      // the frame appeared synchronously during construction.
      watchEditorFrame();
      setLoading(false);
      postToHost({ type: "appReady" });
      return editor;
    };

    const loadEditorScript = (callback: () => void) => {
      if (window.DocsAPI && window.DocsAPI.DocEditor) {
        callback();
        return;
      }
      void (async () => {
        try {
          const ensured = await ensureEditorAssets(resolvedAppRoot, (done, total) => {
            setWarmupLabel(`Preparando cache do editor… ${done}/${total}`);
          });
          if (!ensured.skipped) {
            setWarmupLabel("Preparando cache do editor…");
            postToHost({
              type: "warmed",
              cached: ensured.cached,
              failed: ensured.failed,
              ready: ensured.ready,
            });
          }
          await loadScriptCached(apiUrl);
          setWarmupLabel(null);
          callback();
        } catch (err) {
          openingRef.current = false;
          setWarmupLabel(null);
          postToHost({
            type: "error",
            message: err instanceof Error ? err.message : "Failed to load DocsAPI script",
          });
        }
      })();
    };

    const findPluginFrames = (): HTMLIFrameElement[] => {
      const editor = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
      let doc: Document | null = null;
      try {
        doc = editor?.contentDocument || null;
      } catch {
        doc = null;
      }
      if (!doc) return [];
      const guid = AGENT_PLUGIN_GUID;
      const shortGuid = guid.replace(/^asc\./, "");
      const nodes = [
        doc.getElementById(`iframe_${guid}`),
        doc.getElementById(`iframe_${shortGuid}`),
        doc.getElementById(guid),
        ...Array.from(doc.querySelectorAll("iframe")),
      ];
      const seen = new Set<HTMLIFrameElement>();
      for (const node of nodes) {
        // Do not use instanceof — frameEditor nodes are a different realm.
        if (!isHtmlIframe(node)) continue;
        const id = node.id || "";
        const src = node.getAttribute("src") || "";
        if (
          id.includes("7E4A1C90") ||
          id.startsWith("iframe_asc.") ||
          src.includes("/office-plugins/agent") ||
          node === doc.getElementById(`iframe_${guid}`)
        ) {
          seen.add(node);
        }
      }
      return [...seen];
    };

    const deliverPluginCommand = (data: Record<string, unknown>): boolean => {
      const targets = new Set<Window>();
      const source = pluginSourceRef.current;
      if (source && typeof (source as Window).postMessage === "function") {
        targets.add(source as Window);
      }
      for (const plugin of findPluginFrames()) {
        if (plugin.contentWindow) targets.add(plugin.contentWindow);
      }
      if (!targets.size) return false;
      let delivered = false;
      for (const win of targets) {
        try {
          // Prefer postMessage (same path as the ready ping). Direct
          // onExternalPluginMessage across windows can leave callCommand hanging.
          win.postMessage(data, "*");
          delivered = true;
        } catch {
          /* cross-origin / detached */
        }
      }
      return delivered;
    };

    const pluginCanReceive = () => pluginReadyFromChild.current;

    const deliverPluginCommandWhenReady = (data: Record<string, unknown>, requestId?: string) => {
      if (deliverPluginCommand(data)) return;
      const started = Date.now();
      const tick = window.setInterval(() => {
        if (deliverPluginCommand(data)) {
          window.clearInterval(tick);
          return;
        }
        if (Date.now() - started < 20_000) return;
        window.clearInterval(tick);
        postToHost({
          type: "commandResult",
          requestId: requestId || "",
          error: "OnlyOffice agent plugin is not loaded.",
        });
      }, 250);
    };

    const openOnlyOfficeFind = () => {
      const iframe = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
      const win = iframe?.contentWindow as
        | (Window & {
            Asc?: { editor?: { asc_findText?: (text: string, next?: boolean, matchCase?: boolean) => void } };
          })
        | null;
      const doc = iframe?.contentDocument;
      const labels = ["search", "buscar", "pesquisar", "encontrar", "find"];
      const button = doc
        ? Array.from(doc.querySelectorAll<HTMLElement>("button, [role='button']")).find((node) => {
            const id = (node.id || "").toLowerCase();
            const hint = (
              node.getAttribute("data-hint") ||
              node.getAttribute("title") ||
              node.getAttribute("aria-label") ||
              ""
            ).toLowerCase();
            return id.includes("search") || labels.some((label) => hint.includes(label));
          })
        : undefined;
      if (button) button.click();
      else {
        try {
          win?.Asc?.editor?.asc_findText?.("", true, false);
        } catch {
          /* search panel is optional */
        }
      }
      win?.focus();
    };

    const handleHostMessage = async (event: MessageEvent<HostToEditorMessage>) => {
      const data = event.data;
      // OnlyOffice posts stringified JSON from frameEditor (same origin). Those
      // must not replace the Tauri/workspace host origin or dirty/saved never arrive.
      if (!isHostToEditorMessage(data)) return;
      if (!isAllowedEmbedHostOrigin(event.origin)) {
        await loadEmbedPartnerConfig();
        if (!isAllowedEmbedHostOrigin(event.origin)) return;
      }

      if (data.type === "open") {
        if (openingRef.current || editorRef.current) {
          const stalled =
            openingRef.current &&
            !editorRef.current &&
            openingStartedAtRef.current > 0 &&
            Date.now() - openingStartedAtRef.current > OPEN_STALL_MS;
          if (!stalled) return;
          destroyEditor();
          openingRef.current = false;
          openingStartedAtRef.current = 0;
        }
        postToHost({ type: "openAck", requestId: data.requestId });
        const openPhase = (phase: string) =>
          postToHost({ type: "openPhase", phase, requestId: data.requestId });
        try {
          stopReadyPing();
          setLoading(true);
          destroyEditor();
          openingRef.current = true;
          openingStartedAtRef.current = Date.now();
          pluginModeRef.current = data.plugins === "none" || data.variant === "preview" ? "none" : "agent";
          hideChromeRef.current = data.hideChrome === true || data.variant === "preview";
          fileMetaRef.current = { fileName: data.fileName, fileType: String(data.fileType) };
          const openBuffer = hostOpenBytes(data);
          if (!openBuffer || openBuffer.byteLength === 0) {
            throw new Error("Invalid or empty document bytes from host");
          }
          const blob = new Blob([openBuffer]);
          const file = new File([blob], data.fileName, { type: "application/octet-stream" });
          const uiTheme =
            data.theme === "dark" ? "theme-dark" : data.theme === "light" ? "theme-light" : "theme-white";

          await Promise.race([
            (async () => {
              openPhase("x2t");
              await server.open(file, {
                fileName: data.fileName,
                fileType: data.fileType,
                coedit: data.coedit,
              });
              openPhase("docsapi");
              await new Promise<void>((resolve, reject) => {
                loadEditorScript(() => {
                  try {
                    openPhase("doceditor");
                    createEditorInstance({
                      editing: data.editing,
                      lang: toOnlyOfficeLang(data.lang || "pt"),
                      uiTheme,
                      fileName: data.fileName,
                      hideChrome: hideChromeRef.current,
                    });
                    resolve();
                  } catch (err) {
                    reject(err);
                  }
                });
              });
            })(),
            new Promise<never>((_, reject) => {
              window.setTimeout(
                () => reject(new Error("Open pipeline timed out (x2t or DocsAPI)")),
                90_000,
              );
            }),
          ]);
        } catch (err: unknown) {
          openingRef.current = false;
          openingStartedAtRef.current = 0;
          const message = err instanceof Error ? err.message : "Failed to open document";
          postToHost({ type: "error", message, requestId: data.requestId });
          setLoading(false);
        }
        return;
      }

      if (data.type === "save") {
        const editor = editorRef.current;
        if (!editor) {
          postToHost({ type: "error", message: "Editor is not ready.", requestId: data.requestId });
          return;
        }
        saveRequestIdRef.current = data.requestId;
        hostSaveUntilRef.current = Date.now() + 20_000;
        try {
          editor.downloadAs(fileMetaRef.current.fileType);
        } catch (err: unknown) {
          saveRequestIdRef.current = null;
          postToHost({
            type: "error",
            message: err instanceof Error ? err.message : "Failed to save",
            requestId: data.requestId,
          });
        }
        return;
      }

      if (data.type === "compare") {
        const requestId = data.requestId;
        void (async () => {
          comparingRef.current = true;
          try {
            const editor = editorRef.current;
            const server = serverRef.current;
            if (!editor || !server) throw new Error("Abra o documento antes de comparar.");
            const fileType = String(data.fileType || "").replace(/^\./, "").toLowerCase();
            if (!isWordCompareType(fileType)) throw new Error("A comparação vale para documentos Word.");
            const buffer = hostOpenBytes(data);
            if (!buffer || buffer.byteLength === 0) throw new Error("Versão vazia.");
            compareQuietUntilRef.current = Date.now() + 8_000;
            await compareWordDocument({ bytes: buffer, fileType, server });
            postToHost({ type: "compareReady", requestId });
          } catch (err) {
            compareQuietUntilRef.current = 0;
            postToHost({
              type: "compareError",
              requestId,
              message: messageFromThrown(err),
            });
          } finally {
            comparingRef.current = false;
          }
        })();
        return;
      }

      if (data.type === "setTheme") {
        const theme = data.theme === "dark" ? "theme-dark" : "theme-light";
        try {
          editorRef.current?.serviceCommand?.("theme", theme);
        } catch {
          /* theme applies on next open */
        }
        return;
      }

      if (data.type === "find") {
        openOnlyOfficeFind();
        return;
      }

      if (data.type === "print") {
        postToHost({ type: "print" });
        return;
      }

      if (data.type === "destroy") {
        openingRef.current = false;
        destroyEditor();
        return;
      }

      if (data.type === "command") {
        deliverPluginCommandWhenReady(
          {
            type: data.name,
            requestId: data.requestId,
            payload: data.payload || {},
          },
          data.requestId,
        );
      }
    };

    window.addEventListener("message", handleHostMessage);

    return () => {
      window.removeEventListener("message", handleHostMessage);
      MockSocket.off("connect", server.handleConnect);
      MockSocket.off("disconnect", server.handleDisconnect);
      destroyEditor();
      serverRef.current = null;
    };
  }, [defaultLanguage]);

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-background m-0 p-0">
      {loading && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-background/80 backdrop-blur-xs">
          <Loader2 className="w-8 h-8 animate-spin text-emerald-600 mb-2" />
          <p className="text-xs text-text-secondary">
            {warmupLabel || "Carregando editor seguro..."}
          </p>
        </div>
      )}
      <div id="placeholder" className="w-full h-full">
        <iframe className="w-0 h-0 hidden" src={appRoot + PRELOAD_HTML} />
      </div>
    </div>
  );
}
