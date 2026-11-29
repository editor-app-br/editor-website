import { io, type Socket } from "socket.io-client";

/**
 * Connection to the co-editing relay (co-editing-relay service) for one Word document.
 * The host (workspace) issues `docid` and `token`; the relay checks them on sdkjs `auth`.
 */
export type CoeditSession = {
  /** Origin of the workspace host that serves the relay, e.g. https://workspace.example.com */
  origin: string;
  /** Path prefix of the relay on that origin, e.g. /coedit (socket.io lives under it). */
  path: string;
  docid: string;
  token: string;
};

/**
 * sdkjs commands that the relay answers for a Word document. Everything else
 * (openDocument, getLock for cells and slides, ...) stays with the local server.
 */
export const RELAY_COMMANDS: ReadonlySet<string> = new Set([
  "auth",
  "authChangesAck",
  "saveChanges",
  "isSaveLock",
  "unLockDocument",
  "message",
]);

export function isCoeditSession(value: unknown): value is CoeditSession {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.origin === "string" &&
    /^https?:\/\//.test(v.origin) &&
    typeof v.path === "string" &&
    v.path.startsWith("/") &&
    typeof v.docid === "string" &&
    v.docid.length > 0 &&
    typeof v.token === "string" &&
    v.token.length > 0
  );
}

export class CoeditRelay {
  private socket: Socket | null = null;

  constructor(
    private readonly session: CoeditSession,
    private readonly onMessage: (msg: unknown) => void,
  ) {}

  connect() {
    if (this.socket) return;
    const namespace = `${this.session.origin.replace(/\/$/, "")}/doc/${encodeURIComponent(this.session.docid)}/c`;
    this.socket = io(namespace, {
      path: `${this.session.path.replace(/\/$/, "")}/socket.io`,
      transports: ["websocket"],
      reconnection: false,
    });
    this.socket.on("message", (msg: unknown) => this.onMessage(msg));
    this.socket.on("connect_error", (err: Error) => {
      this.onMessage({ type: "auth", result: 0, error: `relay_unreachable: ${err.message}` });
    });
  }

  /** Forwards a sdkjs command. `auth` carries the relay token, never the local one. */
  send(msg: Record<string, unknown>) {
    if (!this.socket) return;
    const outgoing = msg.type === "auth" ? { ...msg, token: this.session.token, docid: this.session.docid } : msg;
    this.socket.emit("message", outgoing);
  }

  close() {
    this.socket?.disconnect();
    this.socket = null;
  }
}
