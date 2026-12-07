// Group identity and delivery rules are independent of the pet's visual character.
// randomUUID requires a secure browser context; getRandomValues remains available
// on trusted-LAN HTTP pages and provides the same cryptographic entropy for UUIDv4.
export function secureUUID(source = globalThis.crypto) {
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  if (typeof source?.getRandomValues !== "function") throw new Error("浏览器不支持安全随机数，请使用新版浏览器。");
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const messageLabel = (m) => m.kind === "poke" ? "送来了一颗爱心 ♥" : m.kind === "visit" ? "来你的小院串门啦" : m.text;
export const sessionKey = (s) => `${s.roomId}:${s.memberId}`;
export const sameMessage = (a, b) => a.id === b.id || (!!a.clientId && a.clientId === b.clientId && a.from === b.from);

export function reconcileOutbox(pending, messages) {
  return pending.filter((p) => !messages.some((m) => m.clientId === p.clientId && m.from === p.from));
}

export function conversation(messages, selfId, peerId) {
  return messages.filter((m) => (m.from === selfId && m.to === peerId) || (m.to === selfId && m.from === peerId))
    .sort((a, b) => a.seq - b.seq);
}

// Keep sender identity on every queued entry. A single actor is occupied by exactly
// one message until its presentation settles; equal characters never merge users.
export class VisitQueue {
  constructor({ selfId, claim, show, markRead, onChange = () => {}, onError = () => {} }) {
    Object.assign(this, { selfId, claim, show, markRead, onChange, onError });
    this.messages = new Map();
    this.finished = new Set();
    this.busy = false;
    this.stopped = false;
    this.current = null;
  }
  receive(messages) {
    const unread = new Set(messages.filter((m) => m.to === this.selfId && !m.readAt).map((m) => m.id));
    for (const id of this.messages.keys()) if (!unread.has(id) && this.current?.id !== id) this.messages.delete(id);
    for (const m of messages) {
      if (m.to === this.selfId && !m.readAt && !this.finished.has(m.id)) this.messages.set(m.id, m);
    }
    this.onChange(this.messages.size);
    return this.drain();
  }
  async drain() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      // Snapshot one pass: an unclaimed item may belong to another active device.
      for (const msg of [...this.messages.values()].sort((a, b) => a.seq - b.seq)) {
        if (this.stopped) break;
        if (!this.messages.has(msg.id) || this.finished.has(msg.id)) continue;
        let claimed;
        try { claimed = await this.claim(msg); } catch (e) { this.onError(e); break; }
        if (!claimed || this.stopped) continue;
        this.current = msg;
        this.onChange(this.messages.size);
        try {
          const acknowledged = await this.show(msg);
          if (this.stopped) break;
          if (acknowledged === false) { this.current = null; continue; }
          await this.markRead(msg);
          this.finished.add(msg.id);
          this.messages.delete(msg.id);
        } catch (e) { this.onError(e); }
        this.current = null;
        this.onChange(this.messages.size);
      }
    } finally { this.busy = false; }
  }
  stop() { this.stopped = true; this.messages.clear(); }
}

// SSE frames may split in the middle of JSON or a CRLF sequence.
export class SSEDecoder {
  constructor(onEvent) { this.buffer = ""; this.onEvent = onEvent; }
  push(chunk) {
    this.buffer += chunk;
    let match;
    while ((match = /\r?\n\r?\n/.exec(this.buffer))) {
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      let event = "message";
      const data = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) this.onEvent(event, data.join("\n"));
    }
  }
}
