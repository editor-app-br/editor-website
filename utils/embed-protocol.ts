/**
 * Thin-embed protocol between a host app and editor.app.br /embed.
 * Host exchanges document bytes and JSON commands only (AGPL isolation).
 */

export const EMBED_PROTOCOL_VERSION = "1.2.0";

export type EmbedDocumentType =
  | "docx"
  | "xlsx"
  | "pptx"
  | "pdf"
  | "doc"
  | "xls"
  | "ppt"
  | "txt"
  | "csv"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "docm"
  | "xlsm"
  | "pptm";

export type EmbedTheme = "dark" | "light" | "system";
export type EmbedVariant = "editor" | "preview";
export type EmbedPluginMode = "agent" | "none";

export type HostToEditorMessage =
  | {
      type: "open";
      requestId: string;
      fileName: string;
      fileType: EmbedDocumentType | string;
      editing: boolean;
      theme?: EmbedTheme;
      lang?: string;
      bytes?: ArrayBuffer;
      /** Fallback when WKWebView drops structured-clone ArrayBuffer on postMessage. */
      bytesB64?: string;
      variant?: EmbedVariant;
      hideChrome?: boolean;
      plugins?: EmbedPluginMode;
      /**
       * Optional co-editing session for a Word document (since 1.2.0). The host gets it from
       * the workspace relay endpoint; the editor ignores it for other document types.
       */
      coedit?: {
        origin: string;
        path: string;
        docid: string;
        token: string;
      };
    }
  | {
      type: "compare";
      requestId: string;
      fileName: string;
      fileType: EmbedDocumentType | string;
      bytes?: ArrayBuffer;
      bytesB64?: string;
    }
  | {
      type: "save";
      requestId: string;
    }
  | {
      type: "setTheme";
      theme: "dark" | "light";
    }
  | {
      type: "print";
    }
  | {
      type: "find";
    }
  | {
      type: "destroy";
    }
  | {
      type: "command";
      requestId: string;
      name: string;
      payload?: Record<string, unknown>;
    };

const HOST_TO_EDITOR_TYPES = new Set([
  "open",
  "compare",
  "save",
  "setTheme",
  "print",
  "find",
  "destroy",
  "command",
]);

/** True for workspace/host commands. OnlyOffice frame messages are strings or other shapes. */
export function isHostToEditorMessage(data: unknown): data is HostToEditorMessage {
  if (!data || typeof data !== "object") return false;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" && HOST_TO_EDITOR_TYPES.has(type);
}

/** Debug fields for Agent plugin mount failures (third-party /embed). */
export type EmbedPluginDiag = {
  crossOriginIsolated: boolean;
  sab: string;
  topSameOrigin: boolean;
  jiPatched: boolean;
  frameEditor: boolean;
  frameDoc: boolean;
  pluginFrames: number;
  pluginReady: boolean;
  forceRun?: string;
  /** Snapshot of Agent iframe Asc.plugin handshake inside frameEditor. */
  pluginHs?: string;
};

export type EditorToHostMessage =
  | {
      type: "ready";
      version: string;
      diag?: EmbedPluginDiag;
    }
  | {
      type: "compareReady";
      requestId: string;
    }
  | {
      type: "compareError";
      requestId?: string;
      message: string;
    }
  | {
      type: "dirty";
      value: boolean;
      /** edit = modified, undo = OnlyOffice reports no changes, save = bytes were stored. */
      reason?: "edit" | "undo" | "save";
    }
  | {
      type: "saved";
      requestId?: string;
      fileName: string;
      fileType: string;
      mime: string;
      bytes: ArrayBuffer;
    }
  | {
      type: "error";
      message: string;
      requestId?: string;
    }
  | {
      type: "escape";
    }
  | {
      type: "print";
    }
  | {
      type: "commandResult";
      requestId: string;
      result?: unknown;
      error?: string;
    }
  | {
      type: "completionRequest";
      prefix: string;
      suffix?: string;
    }
  | {
      type: "ghost";
      shown: boolean;
      text?: string;
      accepted?: boolean;
    }
  | {
      type: "openAck";
      requestId: string;
    }
  | {
      type: "openPhase";
      phase: string;
      requestId?: string;
    }
  | {
      type: "appReady";
    }
  | {
      type: "documentReady";
      diag?: EmbedPluginDiag;
    }
  | {
      type: "warmed";
      cached: number;
      failed: number;
      /** Critical assets (api.js + x2t) are present in Cache Storage. */
      ready?: boolean;
    };

export const WARMUP_CACHE_PREFIX = "editor-static-";

export function embedMimeForType(fileType: string): string {
  const ext = fileType.replace(/^\./, "").toLowerCase();
  if (ext === "docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (ext === "xlsx") {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (ext === "pptx") {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  if (ext === "pdf") return "application/pdf";
  if (ext === "odt") return "application/vnd.oasis.opendocument.text";
  if (ext === "ods") return "application/vnd.oasis.opendocument.spreadsheet";
  if (ext === "odp") return "application/vnd.oasis.opendocument.presentation";
  if (ext === "csv") return "text/csv";
  if (ext === "txt") return "text/plain";
  return "application/octet-stream";
}
