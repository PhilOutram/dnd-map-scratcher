// Peer-to-peer transport.
//
// The GM's device is the host and holds the only copy of the map. Players connect
// straight to it over a WebRTC data channel, so the map and the fog travel device to
// device - on the same wifi that means they never leave the room. The only thing a
// server does is introduce the two peers (signalling), after which it is out of the
// loop entirely. We use PeerJS's public broker for that, which is why this app needs
// no backend of its own.
//
// To move signalling onto your own PeerServer later, pass { host, port, path } in
// PEER_OPTIONS below. Nothing else changes.

const PEER_OPTIONS = {};

// Namespaces our room codes on the shared public broker so a 4-letter code cannot
// collide with some other app's peer id.
const PEER_PREFIX = "dnd-map-scratcher-";

// Codes are read aloud and typed on phones, so: letters only (a digit forces a keyboard
// switch), and no I or O to confuse with 1 and 0. Parsing stays liberal.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 4;

// Map bytes are sent in chunks so a big map cannot stall the channel and so we can show
// real progress. 16KB sits well inside every browser's data-channel message limit.
const CHUNK_SIZE = 16 * 1024;

// Strokes are batched rather than sent per pointer sample. At 60Hz a drag would be 60
// messages a second; batching cuts that to ~11 without any visible lag.
const OPS_FLUSH_MS = 90;

// How long to wait before retrying a dropped broker connection.
const RECONNECT_DELAY_MS = 1500;

export function generateRoomCode() {
  const values = new Uint32Array(CODE_LENGTH);
  crypto.getRandomValues(values);
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[values[i] % CODE_ALPHABET.length];
  }
  return code;
}

// Liberal on input: strips spaces and punctuation, uppercases, and keeps digits even
// though we never generate them, so a code someone mis-hears as "0" still resolves.
export function parseRoomCode(input) {
  return (input || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LENGTH);
}

export function isCompleteCode(code) {
  return parseRoomCode(code).length === CODE_LENGTH;
}

function peerIdFor(code) {
  return PEER_PREFIX + code;
}

function waitForPeerJs() {
  if (window.Peer) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.getElementById("peerjs-lib");
    if (!script) {
      reject(new Error("PeerJS failed to load."));
      return;
    }
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => reject(new Error("PeerJS failed to load.")), {
      once: true,
    });
  });
}

//// Host: the Games Master's device /////////////////////////////////////////////////

export class HostSession {
  // handlers: { onCode, onPeerCount, onStatus, onError }
  constructor(handlers) {
    this.handlers = handlers;
    this.peer = null;
    this.code = null;
    this.connections = new Map();
    this.pendingOps = [];
    this.flushTimer = null;
    this.snapshot = null; // () => { mapBytes, mapMime, maskBytes }
    this.destroyed = false;
  }

  // `snapshot` is called whenever a new player joins, to get the current map and fog.
  async start(snapshot) {
    this.snapshot = snapshot;
    await waitForPeerJs();
    this.openWithFreshCode();
  }

  openWithFreshCode(attempt = 0) {
    if (this.destroyed) return;
    const code = generateRoomCode();
    const peer = new window.Peer(peerIdFor(code), PEER_OPTIONS);
    this.peer = peer;

    peer.on("open", () => {
      this.code = code;
      this.handlers.onCode?.(code);
      this.handlers.onStatus?.("ready");
    });

    peer.on("connection", (conn) => this.acceptConnection(conn));

    peer.on("disconnected", () => {
      if (this.destroyed) return;
      this.handlers.onStatus?.("reconnecting");
      setTimeout(() => {
        if (!this.destroyed && this.peer === peer) peer.reconnect();
      }, RECONNECT_DELAY_MS);
    });

    peer.on("error", (err) => {
      // A taken id just means two tables drew the same 4 letters. Try another.
      if (err?.type === "unavailable-id" && attempt < 5) {
        peer.destroy();
        this.openWithFreshCode(attempt + 1);
        return;
      }
      if (err?.type === "peer-unavailable") return; // a player vanished mid-handshake
      this.handlers.onError?.(describePeerError(err));
    });
  }

  acceptConnection(conn) {
    conn.on("open", async () => {
      this.connections.set(conn.peer, conn);
      this.handlers.onPeerCount?.(this.connections.size);
      await this.sendStateTo(conn);
    });

    const drop = () => {
      if (this.connections.delete(conn.peer)) {
        this.handlers.onPeerCount?.(this.connections.size);
      }
    };
    conn.on("close", drop);
    conn.on("error", drop);
  }

  // Full state for a joining player: the map, then the fog as it stands.
  async sendStateTo(conn) {
    const state = this.snapshot?.();
    if (!state) return;

    if (state.mapBytes) {
      conn.send({
        t: "map-begin",
        mime: state.mapMime,
        total: state.mapBytes.byteLength,
      });
      for (let offset = 0; offset < state.mapBytes.byteLength; offset += CHUNK_SIZE) {
        const slice = state.mapBytes.subarray(offset, offset + CHUNK_SIZE);
        conn.send({ t: "map-chunk", bytes: new Uint8Array(slice) });
        // Yield between chunks so a large map does not block the UI thread.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!this.connections.has(conn.peer)) return;
      }
      conn.send({ t: "map-end" });
    }

    if (state.maskBytes) conn.send({ t: "mask", bytes: state.maskBytes });
  }

  // Queue a brush stroke. Mask-space coordinates, so every device replays it the same.
  queueOp(x, y, radius, value) {
    this.pendingOps.push([
      Math.round(x * 10) / 10,
      Math.round(y * 10) / 10,
      Math.round(radius * 10) / 10,
      value,
    ]);
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => this.flushOps(), OPS_FLUSH_MS);
    }
  }

  flushOps() {
    this.flushTimer = null;
    if (this.pendingOps.length === 0) return;
    const ops = this.pendingOps;
    this.pendingOps = [];
    this.broadcast({ t: "ops", ops });
  }

  // Whole-mask resend, for reset and reveal-all where a stroke list makes no sense.
  sendMask(maskBytes) {
    this.pendingOps.length = 0;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.broadcast({ t: "mask", bytes: maskBytes });
  }

  async sendMapToAll() {
    for (const conn of this.connections.values()) {
      await this.sendStateTo(conn);
    }
  }

  sendPing(x, y) {
    this.broadcast({ t: "ping", x, y });
  }

  broadcast(message) {
    for (const conn of this.connections.values()) {
      if (conn.open) conn.send(message);
    }
  }

  get playerCount() {
    return this.connections.size;
  }

  destroy() {
    this.destroyed = true;
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    for (const conn of this.connections.values()) conn.close();
    this.connections.clear();
    this.peer?.destroy();
  }
}

//// Guest: a player's device ////////////////////////////////////////////////////////

export class GuestSession {
  // handlers: { onStatus, onMapProgress, onMap, onMask, onOps, onPing, onError }
  constructor(handlers) {
    this.handlers = handlers;
    this.peer = null;
    this.conn = null;
    this.destroyed = false;
    this.incoming = null;
  }

  async join(code) {
    await waitForPeerJs();
    if (this.destroyed) return;

    const peer = new window.Peer(undefined, PEER_OPTIONS);
    this.peer = peer;
    this.handlers.onStatus?.("connecting");

    peer.on("open", () => {
      const conn = peer.connect(peerIdFor(code), { reliable: true });
      this.conn = conn;
      this.wireConnection(conn);
    });

    peer.on("disconnected", () => {
      if (this.destroyed) return;
      setTimeout(() => {
        if (!this.destroyed && this.peer === peer) peer.reconnect();
      }, RECONNECT_DELAY_MS);
    });

    peer.on("error", (err) => {
      if (err?.type === "peer-unavailable") {
        this.handlers.onError?.("No table with that code. Check it with your GM.");
        return;
      }
      this.handlers.onError?.(describePeerError(err));
    });
  }

  wireConnection(conn) {
    conn.on("open", () => this.handlers.onStatus?.("connected"));
    conn.on("data", (message) => this.receive(message));
    conn.on("close", () => {
      if (!this.destroyed) this.handlers.onStatus?.("lost");
    });
    conn.on("error", () => {
      if (!this.destroyed) this.handlers.onStatus?.("lost");
    });
  }

  receive(message) {
    if (!message || typeof message !== "object") return;

    switch (message.t) {
      case "map-begin":
        this.incoming = { mime: message.mime, total: message.total, parts: [], received: 0 };
        this.handlers.onMapProgress?.(0);
        break;

      case "map-chunk": {
        if (!this.incoming) return;
        const bytes = toUint8(message.bytes);
        this.incoming.parts.push(bytes);
        this.incoming.received += bytes.byteLength;
        const total = this.incoming.total || 1;
        this.handlers.onMapProgress?.(Math.min(1, this.incoming.received / total));
        break;
      }

      case "map-end": {
        if (!this.incoming) return;
        const joined = concatBytes(this.incoming.parts, this.incoming.received);
        const mime = this.incoming.mime;
        this.incoming = null;
        this.handlers.onMapProgress?.(1);
        this.handlers.onMap?.(joined, mime);
        break;
      }

      case "mask":
        this.handlers.onMask?.(toUint8(message.bytes));
        break;

      case "ops":
        if (Array.isArray(message.ops)) this.handlers.onOps?.(message.ops);
        break;

      case "ping":
        this.handlers.onPing?.(message.x, message.y);
        break;

      default:
        break;
    }
  }

  destroy() {
    this.destroyed = true;
    this.conn?.close();
    this.peer?.destroy();
  }
}

//// Helpers /////////////////////////////////////////////////////////////////////////

// PeerJS hands binary back as ArrayBuffer or Uint8Array depending on the path it took.
function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value && value.buffer instanceof ArrayBuffer) {
    return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
  }
  return new Uint8Array(0);
}

function concatBytes(parts, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function describePeerError(err) {
  switch (err?.type) {
    case "browser-incompatible":
      return "This browser cannot do peer-to-peer. Try Chrome, Edge or Safari.";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "Lost contact with the matchmaking service. Check your connection.";
    case "webrtc":
      return "The direct connection failed. If you are on different networks, try the same wifi.";
    default:
      return err?.message || "Something went wrong with the connection.";
  }
}
