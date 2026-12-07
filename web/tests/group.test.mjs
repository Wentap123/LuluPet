import test from "node:test";
import assert from "node:assert/strict";
import { VisitQueue, SSEDecoder, conversation, reconcileOutbox, secureUUID } from "../js/group/core.mjs";
import { GroupConnection } from "../js/group/network.mjs";

const msg = (id, from, seq, extra = {}) => ({ id, from, to: "alice", seq, character: "lulu", kind: "text", text: from, ...extra });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));
const memory = () => { const data = new Map(); return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }; };

test("LAN HTTP generates secure UUIDv4 when crypto.randomUUID is unavailable", () => {
  let calls = 0;
  const id = secureUUID({ getRandomValues(bytes) { calls++; for (let i = 0; i < bytes.length; i++) bytes[i] = i; return bytes; } });
  assert.equal(id, "00010203-0405-4607-8809-0a0b0c0d0e0f");
  assert.equal(calls, 1);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(secureUUID({ randomUUID: () => "native-uuid" }), "native-uuid");
  assert.throws(() => secureUUID({}), /安全随机数/);
});

test("two senders with the same pet remain distinct and are presented serially", async () => {
  const first = deferred(), shown = [], reads = [];
  let active = 0, maximum = 0;
  const queue = new VisitQueue({ selfId: "alice", claim: async () => true,
    show: async (m) => { active++; maximum = Math.max(maximum, active); shown.push(m.from); if (m.id === "one") await first.promise; active--; },
    markRead: async (m) => reads.push(m.id),
  });
  const batch = [msg("one", "bob", 1), msg("two", "carol", 2)];
  const running = queue.receive(batch);
  await tick(); assert.deepEqual(shown, ["bob"]);
  queue.receive(batch); // a repeated SSE snapshot while an animation is in progress
  first.resolve(); await running;
  assert.deepEqual(shown, ["bob", "carol"]); assert.deepEqual(reads, ["one", "two"]); assert.equal(maximum, 1);
  await queue.receive(batch); assert.equal(shown.length, 2);
});

test("only addressed unread messages enter the visitor queue", async () => {
  const shown = [];
  const queue = new VisitQueue({ selfId: "alice", claim: async () => true, show: async (m) => shown.push(m.id), markRead: async () => {} });
  await queue.receive([msg("mine", "bob", 1), msg("other", "bob", 2, { to: "carol" }), msg("read", "carol", 3, { readAt: 10 }), msg("sent", "alice", 4, { to: "bob" })]);
  assert.deepEqual(shown, ["mine"]);
});

test("a different active device's claim is respected, with retry after a later handover", async () => {
  let canClaim = false; const shown = [];
  const queue = new VisitQueue({ selfId: "alice", claim: async () => canClaim, show: async (m) => shown.push(m.id), markRead: async () => {} });
  await queue.receive([msg("one", "bob", 1)]); assert.equal(shown.length, 0);
  canClaim = true; await queue.drain(); assert.deepEqual(shown, ["one"]);
});

test("another device's read removes an unclaimed pending visit", async () => {
  let canClaim = false; const shown = [];
  const queue = new VisitQueue({ selfId: "alice", claim: async () => canClaim, show: async (m) => shown.push(m.id), markRead: async () => {} });
  await queue.receive([msg("one", "bob", 1)]);
  canClaim = true; await queue.receive([msg("one", "bob", 1, { readAt: 42 })]);
  assert.deepEqual(shown, []);
});

test("losing a presentation lease keeps the message unread and eligible for retry", async () => {
  const reads = []; let acknowledge = false;
  const queue = new VisitQueue({ selfId: "alice", claim: async () => true, show: async () => acknowledge, markRead: async (m) => reads.push(m.id) });
  await queue.receive([msg("one", "bob", 1)]);
  assert.deepEqual(reads, []); assert.equal(queue.finished.size, 0);
  acknowledge = true; await queue.drain();
  assert.deepEqual(reads, ["one"]); assert.equal(queue.finished.size, 1);
});

test("revocation stops queued visits and does not mark an interrupted visit as read", async () => {
  const showing = deferred(), shown = [], reads = [];
  const queue = new VisitQueue({ selfId: "alice", claim: async () => true, show: async (m) => { shown.push(m.id); await showing.promise; }, markRead: async (m) => reads.push(m.id) });
  const running = queue.receive([msg("one", "bob", 1), msg("two", "carol", 2)]);
  await tick(); queue.stop(); showing.resolve(); await running;
  assert.deepEqual(shown, ["one"]); assert.deepEqual(reads, []);
});

test("conversation routing and pending reconciliation use member identity, not pet or client id alone", () => {
  const messages = [msg("a", "bob", 3), msg("b", "carol", 2), msg("c", "alice", 1, { to: "bob", clientId: "abc" })];
  assert.deepEqual(conversation(messages, "alice", "bob").map((m) => m.id), ["c", "a"]);
  const pending = [{ from: "alice", clientId: "abc" }, { from: "carol", clientId: "abc" }];
  assert.deepEqual(reconcileOutbox(pending, messages), [pending[1]]);
});

test("SSE decoding handles split CRLF, JSON, multiple frames, heartbeat and revoke", () => {
  const events = [], decoder = new SSEDecoder((name, data) => events.push([name, JSON.parse(data)]));
  for (const part of [": heartbeat\n\n", "event: state\r\ndata: {\"seq\":", "1}\r", "\n\r", "\nevent: revoked\ndata: {\"reason\":\"removed\"}\n\n"]) decoder.push(part);
  assert.deepEqual(events, [["state", { seq: 1 }], ["revoked", { reason: "removed" }]]);
});

test("a timed-out send retries the same client id and survives page reload", async () => {
  const storage = memory(), states = [], posts = [];
  const options = { session: { roomId: "r", memberId: "alice", token: "t" }, deviceId: "dev", onState: (s) => states.push(s), onConnection: () => {}, onRevoke: () => {}, storage };
  const first = new GroupConnection(options);
  const queued = first.enqueue({ to: "bob", kind: "text", text: "hello" });
  first.running = true;
  first.api = async (_path, body) => { posts.push(body.clientId); throw new Error("offline"); };
  await first.flush(); assert.equal(first.pending.length, 1);
  const restored = new GroupConnection(options); restored.running = true;
  restored.api = async (path, body) => { if (path === "/messages") { posts.push(body.clientId); return { message: { id: "saved" } }; } return { messages: [{ ...queued, id: "saved" }] }; };
  await restored.flush();
  assert.deepEqual(posts, [queued.clientId, queued.clientId]); assert.equal(restored.pending.length, 0); assert.equal(states.length, 1);
});

test("an echoed server message clears pending without resending it", () => {
  const connection = new GroupConnection({ session: { roomId: "r", memberId: "alice", token: "t" }, deviceId: "dev", onState: () => {}, storage: memory() });
  const queued = connection.enqueue({ to: "bob", kind: "visit" });
  connection.snapshot({ messages: [{ ...queued, id: "delivered" }] });
  assert.equal(connection.pending.length, 0);
});

test("idle heartbeats do not steal active-device priority from real input elsewhere", async () => {
  const original = globalThis.document; globalThis.document = { hidden: false };
  try {
    const reports = [];
    const connection = new GroupConnection({ session: { roomId: "r", memberId: "alice", token: "t" }, deviceId: "dev", storage: memory() });
    connection.api = async (_path, body) => { reports.push(body.active); };
    await connection.presence(); await connection.presence();
    connection.activeAt++;
    await connection.presence();
    assert.deepEqual(reports, [true, false, true]);
  } finally { if (original === undefined) delete globalThis.document; else globalThis.document = original; }
});
