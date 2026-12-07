import { VisitQueue, messageLabel, conversation, sessionKey, secureUUID } from "./core.mjs";
import { GroupConnection, request } from "./network.mjs";
import { SpritePlayer } from "../ui/world/sprite.js";
import { createCatalog } from "../ui/world/catalog.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const profile = (params.get("profile") || "default").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "default";
const storageKey = `lulupet.group.session.${profile}`;
const deviceKey = `lulupet.group.device.${profile}`;
let deviceId = sessionStorage.getItem(deviceKey);
if (!deviceId) { deviceId = secureUUID(); sessionStorage.setItem(deviceKey, deviceId); }
let session, connection, visits, state, selectedId, pending = [], mode = "create", closeVisit;
let share = {}, removeId, toastTimer, paintKey = "", sceneEpoch = 0;
const players = new Map();
const timers = { after: (ms, fn) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };
const assetBase = new URL("assets/", location.href);
const catalogPromise = fetch(new URL("manifest.json", assetBase)).then((r) => {
  if (!r.ok) throw new Error("素材尚未就绪"); return r.json();
}).then((manifest) => createCatalog(manifest, assetBase.href)).catch(() => null);

function text(id, value) { $(id).textContent = value ?? ""; }
function toast(message) { text("toast", message); $("toast").hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $("toast").hidden = true; }, 4200); }
function errorMessage(e) { return e?.message || "暂时没能连上，请稍后再试。"; }
function member(id) { return state?.members.find((m) => m.id === id); }
function memberName(id) { return member(id)?.name || "已离开的好友"; }
function el(tag, className, content) { const n = document.createElement(tag); if (className) n.className = className; if (content != null) n.textContent = content; return n; }
function connectionState(status) {
  $("connection").dataset.state = status;
  $("connection").querySelector("span").textContent = ({ connected: "小院已连接", connecting: "正在连接小院…", offline: "连接中断 · 正在重连" })[status] || "好友一起住";
}

async function pet(canvasId, character = "lulu", action = "idle") {
  const canvas = $(canvasId);
  const generation = (Number(canvas.dataset.generation) || 0) + 1;
  canvas.dataset.generation = generation;
  const catalog = await catalogPromise;
  if (Number(canvas.dataset.generation) !== generation) return;
  const clips = catalog?.outfit(character);
  if (!clips?.idle) { canvas.hidden = true; return; }
  let player = players.get(canvasId);
  if (!player) {
    player = new SpritePlayer(canvas, timers, (file) => new URL(file, assetBase).href);
    player.onClip = () => { canvas.hidden = false; const fallback = canvas.parentElement.querySelector(".fallback-pet"); if (fallback) fallback.hidden = true; };
    players.set(canvasId, player);
  }
  const clip = clips.action(action) || clips.idle;
  await player.play(clip, { loop: action === "idle" || action === "run", ...(action !== "idle" && action !== "run" ? { onEnd: () => pet(canvasId, character) } : {}) });
}
pet("welcome-canvas");

function setMode(next) {
  mode = next;
  for (const button of document.querySelectorAll("[data-mode]")) { const chosen = button.dataset.mode === next; button.classList.toggle("selected", chosen); button.setAttribute("aria-selected", String(chosen)); }
  $("room-field").hidden = next !== "create";
  $("invite-field").hidden = next !== "join";
  $("device-field").hidden = next !== "attach";
  $("name-field").hidden = $("character-field").hidden = next === "attach";
  const form = $("entry-form");
  form.elements.roomName.required = next === "create";
  form.elements.name.required = next !== "attach";
  form.elements.inviteCode.required = next === "join";
  form.elements.deviceCode.required = next === "attach";
  text("form-title", next === "create" ? "先给自己留个位置" : next === "join" ? "你的位置，已经留好啦" : "把自己的水豚接过来");
  text("form-description", next === "create" ? "创建后，把邀请发给你在意的人。" : next === "join" ? "填上邀请和昵称，就能和好友见面。" : "在已登录设备里选择「连接我的另一台设备」。");
  $("entry-error").hidden = true;
}
for (const button of document.querySelectorAll("[data-mode]")) button.addEventListener("click", () => setMode(button.dataset.mode));
$("entry-form").addEventListener("change", (e) => { if (e.target.name === "character") pet("welcome-canvas", e.target.value); });
$("entry-form").addEventListener("submit", async (event) => {
  event.preventDefault(); $("entry-submit").disabled = true; $("entry-error").hidden = true;
  const form = new FormData(event.currentTarget);
  try {
    const body = mode === "attach" ? { deviceCode: form.get("deviceCode").trim(), deviceId } : {
      name: form.get("name").trim(), character: form.get("character"), deviceId,
      ...(mode === "create" ? { roomName: form.get("roomName").trim() } : { inviteCode: form.get("inviteCode").trim() }),
    };
    const data = await request(mode === "create" ? "/rooms" : mode === "join" ? "/join" : "/attach", { body });
    const invite = data.inviteCode || data.session?.inviteCode;
    await enter(data.session || data);
    if (invite) showShare("invite", invite);
  } catch (e) { text("entry-error", errorMessage(e)); $("entry-error").hidden = false; }
  finally { $("entry-submit").disabled = false; }
});

function saveSession(value) {
  session = { ...value, deviceId };
  sessionStorage.setItem(storageKey, JSON.stringify(session));
  localStorage.setItem(storageKey, JSON.stringify(session));
}
function clearSession() {
  sceneEpoch++;
  connection?.stop(); visits?.stop(); closeVisit?.();
  sessionStorage.removeItem(storageKey);
  try { const stored = JSON.parse(localStorage.getItem(storageKey)); if (stored?.memberId === session?.memberId) localStorage.removeItem(storageKey); } catch {}
  state = null; session = null; selectedId = null; pending = []; paintKey = "";
  players.get("self-canvas")?.stop(); players.get("visitor-canvas")?.stop();
  $("visitor-pet").hidden = true; $("visit-bubble").hidden = true;
  $("home").hidden = true; $("welcome").hidden = false; connectionState("");
}
async function enter(value) {
  sceneEpoch++;
  const epoch = sceneEpoch;
  connection?.stop(); visits?.stop(); closeVisit?.();
  saveSession(value);
  const clean = new URL(location.href); clean.searchParams.delete("invite"); clean.searchParams.delete("new"); history.replaceState(null, "", clean);
  $("welcome").hidden = true; $("home").hidden = false;
  players.get("welcome-canvas")?.stop();
  connection = new GroupConnection({ session, deviceId,
    onState: (s) => { if (epoch === sceneEpoch) renderState(s); }, onConnection: (s) => { if (epoch === sceneEpoch) connectionState(s); },
    onRevoke: (reason) => { if (epoch === sceneEpoch) { clearSession(); setMode("join"); toast(reason); } },
    onPending: (items) => { if (epoch !== sceneEpoch) return; pending = items; renderMessages(); text("pending-status", items.length ? `${items.filter((m) => !m.error).length} 条待发送${items.some((m) => m.error) ? " · 有消息未送出，请查看记录" : " · 连接恢复后会自动送达"}` : ""); },
    onError: (e) => { if (epoch === sceneEpoch) toast(errorMessage(e)); },
  });
  visits = new VisitQueue({ selfId: session.memberId,
    claim: async (msg) => { if (document.hidden) return false; return (await connection.api("/claim", { messageId: msg.id, deviceId })).claimed; },
    show: showVisit,
    markRead: (msg) => connection.api("/read", { messageIds: [msg.id] }),
    onChange: (count) => { if (epoch !== sceneEpoch) return; text("queue-status", count ? `${count} 条问候，正在依次送达` : "小院很安静"); renderMembers(); },
    onError: () => {},
  });
  connection.start();
}
setInterval(() => { if (visits && !document.hidden) visits.drain(); }, 2500);

function renderState(next) {
  if (!session) return;
  const first = !state;
  state = next;
  if (!state.members.some((m) => m.id === state.selfId)) { clearSession(); toast("你已离开这个小院。"); return; }
  if (!selectedId || !state.members.some((m) => m.id === selectedId && m.id !== state.selfId)) selectedId = state.members.find((m) => m.id !== state.selfId)?.id || null;
  text("room-title", state.roomName); text("member-count", `${state.members.length} / 10 位朋友 · ${state.members.filter((m) => m.online).length} 位在线`);
  const self = member(state.selfId);
  text("self-name", `${self.name} · 我的小水豚`);
  $("invite-button").hidden = !self.owner;
  $("invite-button").disabled = state.members.length >= 10;
  if (first) pet("self-canvas", self.character);
  renderMembers(); renderMessages();
  visits.receive(state.messages || []);
}
function renderMembers() {
  if (!state) return;
  const root = $("members"); root.replaceChildren();
  const self = member(state.selfId);
  for (const m of state.members) {
    const mine = m.id === state.selfId;
    const row = el("div", `member-row${m.id === selectedId ? " selected" : ""}`);
    const button = el("button", "member-select"); button.type = "button"; button.disabled = mine;
    button.setAttribute("aria-pressed", String(m.id === selectedId)); button.setAttribute("aria-label", `${m.name}${mine ? "（我）" : "，选择传话"}`);
    button.append(el("span", `member-avatar ${m.character}`, m.character === "lumei" ? "🌸" : "🍊"));
    const info = el("div", "member-info"); info.append(el("div", "member-name", `${m.name}${mine ? " · 我" : ""}`));
    const meta = el("div", "member-meta"); meta.append(el("span", m.online ? "online" : "", m.online ? "● 在线" : "○ 暂时不在"));
    if (m.owner) meta.append(document.createTextNode(" · 院主")); info.append(meta); button.append(info);
    const unread = state.messages.filter((msg) => msg.to === state.selfId && msg.from === m.id && !msg.readAt).length;
    if (unread) button.append(el("span", "member-badge", String(unread)));
    button.addEventListener("click", () => { selectedId = m.id; paintKey = ""; renderMembers(); renderMessages(); }); row.append(button);
    if (self.owner && !mine) { const remove = el("button", "remove-member", "×"); remove.title = `移除 ${m.name}`; remove.setAttribute("aria-label", `移除 ${m.name}`); remove.addEventListener("click", () => { removeId = m.id; text("remove-description", `${m.name} 将无法继续查看小院、收发新消息。若想回来，需要新的邀请。`); $("remove-dialog").showModal(); }); row.append(remove); }
    root.append(row);
  }
}
function renderMessages() {
  if (!state) return;
  const peer = member(selectedId);
  text("peer-title", peer ? `给 ${peer.name}` : "邀请朋友来坐坐");
  text("peer-status", peer ? (peer.online ? "在线，可以去串门" : "暂时不在 · 留言会等 TA 回来") : "");
  for (const id of ["compose-text", "send-button", "poke-button", "visit-button"]) $(id).disabled = !peer;
  const messages = conversation(state.messages || [], state.selfId, selectedId);
  const draft = pending.filter((m) => m.to === selectedId);
  const key = JSON.stringify([selectedId, messages.map((m) => [m.id, m.readAt]), draft.map((m) => [m.clientId, m.error])]);
  if (key === paintKey) return; paintKey = key;
  const root = $("messages"); const nearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 60; root.replaceChildren();
  if (!messages.length && !draft.length) root.append(el("p", "empty", peer ? "还没有说过话。\n送一颗爱心，让今天从一个小小的问候开始。" : "好朋友来了，小院才热闹。\n把邀请发出去，留一个位置给 TA。"));
  for (const m of [...messages, ...draft]) {
    const own = m.from === state.selfId, isPending = !m.id;
    const row = el("div", `message${own ? " own" : ""}${isPending ? " pending" : ""}${m.error ? " failed" : ""}`);
    const time = new Date(m.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const delivery = m.error ? `未送出：${m.error}` : isPending ? "等待重连后送出" : own ? (m.readAt ? "已收到" : "已送达小院") : "";
    row.append(el("div", "message-meta", `${own ? "我" : memberName(m.from)} · ${time}${delivery ? ` · ${delivery}` : ""}`), el("div", "message-body", messageLabel(m)));
    root.append(row);
  }
  if (nearBottom || draft.length) root.scrollTop = root.scrollHeight;
}
function send(kind, value = "") {
  if (!selectedId || !connection) return;
  connection.enqueue({ to: selectedId, kind, text: value });
  pet("self-canvas", member(state.selfId).character, "happy");
  text("garden-caption", `小水豚正把${kind === "text" ? "你的话" : kind === "poke" ? "爱心" : "问候"}送给 ${memberName(selectedId)}。`);
}
$("compose-form").addEventListener("submit", (event) => { event.preventDefault(); const value = $("compose-text").value.trim(); if (!value) { $("compose-text").focus(); return; } send("text", value); $("compose-text").value = ""; });
$("compose-text").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("compose-form").requestSubmit(); } });
$("poke-button").addEventListener("click", () => send("poke"));
$("visit-button").addEventListener("click", () => send("visit"));

async function showVisit(msg) {
  const epoch = sceneEpoch;
  const channel = connection;
  const visitor = $("visitor-pet"), bubble = $("visit-bubble");
  const character = msg.character || member(msg.from)?.character || "lulu";
  text("visitor-name", `${memberName(msg.from)} 的水豚`);
  text("visit-from", `来自 ${memberName(msg.from)}`); text("visit-text", messageLabel(msg));
  text("garden-caption", `${memberName(msg.from)} 的问候到了。每一次串门，都有自己的名字。`);
  visitor.hidden = false; visitor.classList.remove("leaving"); visitor.classList.add("arriving");
  bubble.hidden = true;
  pet("visitor-canvas", character, "run");
  await new Promise((resolve) => setTimeout(resolve, 800));
  if (!session || epoch !== sceneEpoch) return false;
  visitor.classList.remove("arriving"); pet("visitor-canvas", character, "happy"); bubble.hidden = false;
  const acknowledged = await new Promise((resolve) => {
    let settled = false, renewing = false;
    const clicked = () => done(true);
    const hidden = () => { if (document.hidden) done(false); };
    const done = (ack) => {
      if (settled) return; settled = true;
      clearInterval(timer); $("visit-done").removeEventListener("click", clicked); document.removeEventListener("visibilitychange", hidden);
      closeVisit = null; resolve(ack);
    };
    const timer = setInterval(async () => {
      if (renewing || settled) return; renewing = true;
      try { const lease = await channel.api("/claim", { messageId: msg.id, deviceId, renew: true }); if (!lease.claimed) done(false); }
      catch { done(false); }
      finally { renewing = false; }
    }, 10_000);
    closeVisit = () => done(false);
    $("visit-done").addEventListener("click", clicked); document.addEventListener("visibilitychange", hidden);
    hidden();
  });
  if (epoch !== sceneEpoch) return false;
  bubble.hidden = true; visitor.classList.add("leaving"); pet("visitor-canvas", character, "run");
  await new Promise((resolve) => setTimeout(resolve, 650));
  if (epoch !== sceneEpoch) return false;
  visitor.hidden = true; visitor.classList.remove("leaving"); players.get("visitor-canvas")?.stop();
  return acknowledged;
}

function showShare(kind, code) {
  share = { kind, code };
  text("share-title", kind === "invite" ? "给好友留了一个位置" : "让你的水豚，多一个家");
  text("share-eyebrow", kind === "invite" ? "YOU'RE INVITED" : "SAME YOU, ANOTHER DEVICE");
  text("share-description", kind === "invite" ? "把邀请码发给好友。对方选好昵称和水豚，就可以来小院找你。" : "在另一台设备打开小院，选择「我的新设备」，填入下面的连接码。");
  text("share-code", code); text("copy-code", kind === "invite" ? "复制邀请码" : "复制设备连接码");
  $("copy-link").hidden = kind !== "invite";
  text("share-note", "此码仅能使用一次，10 分钟后失效。请只交给你信任的人。");
  $("share-dialog").showModal();
}
$("invite-button").addEventListener("click", async () => { try { const data = await connection.api("/invites", {}); showShare("invite", data.inviteCode); } catch (e) { toast(errorMessage(e)); } });
$("device-button").addEventListener("click", async () => { try { const data = await connection.api("/device-invites", {}); showShare("device", data.deviceCode); } catch (e) { toast(errorMessage(e)); } });
$("dialog-close").addEventListener("click", () => $("share-dialog").close());
async function copy(value) { try { await navigator.clipboard.writeText(value); toast("复制好了，发给 TA 吧。"); } catch { toast("浏览器未允许复制，请长按或选中上方的码手动复制。"); } }
$("copy-code").addEventListener("click", () => copy(share.code));
$("copy-link").addEventListener("click", () => { const url = new URL("group.html", location.href); url.searchParams.set("invite", share.code); copy(url.href); });
$("switch-button").addEventListener("click", () => { clearSession(); setMode("join"); });
$("remove-cancel").addEventListener("click", () => $("remove-dialog").close());
$("remove-confirm").addEventListener("click", async () => { const id = removeId; $("remove-confirm").disabled = true; try { await connection.api(`/members/${encodeURIComponent(id)}/remove`, {}); $("remove-dialog").close(); toast("已请这位好友离开小院。"); } catch (e) { toast(errorMessage(e)); } finally { $("remove-confirm").disabled = false; } });

async function boot() {
  if (params.has("invite")) { setMode("join"); $("entry-form").elements.inviteCode.value = params.get("invite"); return; }
  if (params.has("new")) return;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(storageKey) || localStorage.getItem(storageKey) || "null"); } catch {}
  if (!saved?.token) return;
  try {
    if (saved.deviceId !== deviceId) {
      const oldPending = localStorage.getItem(`lulupet.group.outbox.${sessionKey(saved)}:${saved.deviceId}`);
      const { deviceCode } = await request("/device-invites", { token: saved.token, body: {} });
      const attached = await request("/attach", { body: { deviceCode, deviceId } });
      saved = attached.session || attached;
      // Reopening a closed tab keeps its pending client IDs. If the old tab is
      // still alive, the server's idempotency rule deduplicates both retries.
      const newKey = `lulupet.group.outbox.${sessionKey(saved)}:${deviceId}`;
      if (oldPending && !localStorage.getItem(newKey)) localStorage.setItem(newKey, oldPending);
    }
    await enter(saved);
  } catch (e) {
    // Keep recoverable session credentials on transient network failure.
    if (e.status === 401) { sessionStorage.removeItem(storageKey); localStorage.removeItem(storageKey); }
    text("entry-error", e.status === 401 ? "之前的位置已失效，请重新加入小院。" : "暂时连不上小院。恢复网络后刷新页面即可。\n" + errorMessage(e)); $("entry-error").hidden = false;
  }
}
boot();
