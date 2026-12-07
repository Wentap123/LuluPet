import { SSEDecoder, reconcileOutbox, sessionKey, secureUUID } from "./core.mjs";

export async function request(path, { token, body, signal } = {}) {
  const response = await fetch(`/api/group${path}`, {
    method: body === undefined ? "GET" : "POST", signal,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const e = new Error(data.error?.message || `请求未完成（${response.status}）`);
    e.status = response.status; e.code = data.error?.code; throw e;
  }
  return data;
}

export class GroupConnection {
  constructor({ session, deviceId, onState, onConnection, onRevoke, onPending, onError, storage = localStorage }) {
    Object.assign(this, { session, deviceId, onState, onConnection, onRevoke, onPending, onError, storage });
    this.outboxKey = `lulupet.group.outbox.${sessionKey(session)}:${deviceId}`;
    try { this.pending = JSON.parse(storage.getItem(this.outboxKey) || "[]"); } catch { this.pending = []; }
    if (!Array.isArray(this.pending)) this.pending = [];
    this.running = false;
    this.activeAt = Date.now();
    this.reportedInputAt = 0;
  }
  api(path, body) { return request(path, { token: this.session.token, body }); }
  save() { this.storage.setItem(this.outboxKey, JSON.stringify(this.pending)); this.onPending?.(this.pending); }
  enqueue({ to, kind, text = "" }) {
    const msg = { clientId: secureUUID(), from: this.session.memberId, to, kind, text, createdAt: Date.now() };
    this.pending.push(msg); this.save(); this.flush(); return msg;
  }
  snapshot(data) {
    this.pending = reconcileOutbox(this.pending, data.messages || []);
    this.save(); this.onState(data);
  }
  async flush() {
    if (this.flushing || !this.running) return;
    this.flushing = true;
    try {
      for (const pending of [...this.pending]) {
        if (pending.error || !this.running) continue;
        try {
          await this.api("/messages", { clientId: pending.clientId, to: pending.to, kind: pending.kind, text: pending.text });
          this.pending = this.pending.filter((p) => p.clientId !== pending.clientId); this.save();
          // State polling also covers environments whose SSE proxy buffers events.
          this.snapshot(await this.api("/state"));
        } catch (e) {
          if (e.status === 401) { this.revoke(e.message); break; }
          if (e.status && e.status < 500 && e.status !== 429) { pending.error = e.message; this.save(); this.onError?.(e); continue; }
          this.onConnection("offline"); break;
        }
      }
    } finally { this.flushing = false; }
  }
  async presence() {
    const inputAt = this.activeAt;
    const active = !document.hidden && inputAt > this.reportedInputAt && Date.now() - inputAt < 60_000;
    try {
      await this.api("/presence", { deviceId: this.deviceId, active, visible: !document.hidden });
      if (active) this.reportedInputAt = Math.max(this.reportedInputAt, inputAt);
    }
    catch (e) { if (e.status === 401) this.revoke(e.message); }
  }
  async start() {
    this.running = true; this.save();
    this.input = () => { this.activeAt = Date.now(); };
    this.visibility = () => { if (!document.hidden) this.activeAt = Date.now(); this.presence(); };
    for (const name of ["pointerdown", "keydown"]) document.addEventListener(name, this.input);
    document.addEventListener("visibilitychange", this.visibility);
    this.timer = setInterval(() => { this.presence(); this.flush(); }, 10_000);
    this.presence(); this.flush();
    let delay = 700;
    while (this.running) {
      this.onConnection("connecting");
      this.controller = new AbortController();
      try {
        this.snapshot(await this.api("/state"));
        const response = await fetch("/api/group/events", { headers: { Authorization: `Bearer ${this.session.token}` }, signal: this.controller.signal });
        if (response.status === 401) { this.revoke("你已离开这个小院，请重新加入。"); break; }
        if (!response.ok || !response.body) throw new Error("连接暂时中断");
        this.onConnection("connected"); delay = 700; this.flush();
        const decoder = new TextDecoder();
        const parser = new SSEDecoder((event, raw) => {
          let value; try { value = JSON.parse(raw); } catch { return; }
          if (event === "state") this.snapshot(value);
          if (event === "revoked") this.revoke(value.reason || "你已离开这个小院。");
        });
        const reader = response.body.getReader();
        while (this.running) { const part = await reader.read(); if (part.done) break; parser.push(decoder.decode(part.value, { stream: true })); }
      } catch (e) {
        if (e.status === 401) { this.revoke(e.message); break; }
      }
      if (!this.running) break;
      this.onConnection("offline");
      await new Promise((resolve) => { this.retryResolve = resolve; this.retryTimer = setTimeout(resolve, delay); });
      delay = Math.min(10_000, delay * 2);
    }
  }
  revoke(reason) { if (!this.running) return; this.stop(); this.onRevoke(reason); }
  stop() {
    this.running = false; clearInterval(this.timer); clearTimeout(this.retryTimer); this.retryResolve?.(); this.controller?.abort();
    for (const name of ["pointerdown", "keydown"]) document.removeEventListener(name, this.input);
    document.removeEventListener("visibilitychange", this.visibility);
  }
}
