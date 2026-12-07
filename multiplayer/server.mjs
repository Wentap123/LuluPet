import http from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = '/api/group';
const INVITE_MS = 10 * 60_000;
const ONLINE_MS = 75_000;
const CLAIM_MS = 45_000;
const MAX_BODY = 16 * 1024;
const MAX_MESSAGES = 20_000;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const code = () => randomBytes(12).toString('hex').toUpperCase();
const blank = () => ({ version: 1, rooms: {}, tokens: {}, invites: {}, deviceInvites: {} });

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function fail(status, code, message) { throw new ApiError(status, code, message); }
function cleanText(value, key, max, { empty = false, multiline = false } = {}) {
  if (typeof value !== 'string') fail(400, 'invalid_input', `${key} must be a string`);
  const result = value.trim();
  if ((!empty && !result) || result.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(result)) {
    fail(400, 'invalid_input', `${key} must contain ${empty ? '0' : '1'}–${max} valid characters`);
  }
  return result;
}
function deviceId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) fail(400, 'invalid_input', 'Invalid deviceId');
  return value;
}
function appearance(value) {
  if (!['lulu', 'lumei'].includes(value)) fail(400, 'invalid_input', 'character must be lulu or lumei');
  return value;
}
function uuid(value, key) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) fail(400, 'invalid_input', `${key} must be a UUID`);
  return value.toLowerCase();
}
function invitation(value, key) {
  if (typeof value !== 'string') fail(400, 'invalid_input', `${key} is required`);
  const normalized = value.replace(/\s/g, '').toUpperCase();
  if (!/^[A-F0-9]{24}$/.test(normalized)) fail(400, 'invalid_invite', 'Invalid invitation code');
  return sha(normalized);
}
function publicMessage(message) {
  const { claim, ...visible } = message;
  return visible;
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function readBody(req) {
  if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) fail(415, 'content_type', 'Use application/json');
  const announced = Number(req.headers['content-length']);
  if (announced > MAX_BODY) fail(413, 'body_too_large', 'Request body is too large');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY) fail(413, 'body_too_large', 'Request body is too large');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail(400, 'invalid_json', 'Invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_json', 'JSON body must be an object');
  return body;
}
function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') fail(403, 'origin_denied', 'Cross-site requests are not allowed');
  const origin = req.headers.origin;
  if (!origin) return; // Native Mac clients and command-line clients have no Origin.
  let parsed;
  try { parsed = new URL(origin); } catch { fail(403, 'origin_denied', 'Invalid Origin'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host.toLowerCase() !== String(req.headers.host ?? '').toLowerCase()) {
    fail(403, 'origin_denied', 'Use the same origin as this server');
  }
}
function bearer(req) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
  if (!match) fail(401, 'invalid_token', 'A valid Bearer token is required');
  return sha(match[1]);
}
function principal(db, tokenHash) {
  const record = db.tokens[tokenHash];
  if (!record) fail(401, 'invalid_token', 'Session token is invalid');
  const room = db.rooms[record.roomId];
  const member = room?.members[record.memberId];
  if (record.revokedAt || !member || member.removedAt) fail(401, 'revoked', 'This membership has been revoked');
  return { ...record, room, member };
}
function owner(p) { if (!p.member.owner) fail(403, 'owner_required', 'Only the room owner can do this'); }

/** Small, single-process development service. All durable mutations are serialized and atomically committed. */
export async function createGroupServer({ dataDir = path.join(HERE, 'data'), webDir = path.join(HERE, '..', 'web'), now = Date.now, rateLimits = true } = {}) {
  dataDir = path.resolve(dataDir);
  webDir = await fs.realpath(path.resolve(webDir));
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.chmod(dataDir, 0o700);
  const databasePath = path.join(dataDir, 'state.json');
  const lockPath = path.join(dataDir, 'server.lock');
  // A single writer is essential: two processes must not silently overwrite each other's JSON state.
  let lock;
  try { lock = await fs.open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let oldPid;
    try { oldPid = Number(await fs.readFile(lockPath, 'utf8')); } catch {}
    // Another process may have created the lock and not written its PID yet.
    if (!Number.isInteger(oldPid) || oldPid <= 0) throw new Error('Data directory has an incomplete lock; confirm no server is running before removing server.lock');
    let alive = false;
    if (Number.isInteger(oldPid) && oldPid > 0) {
      try { process.kill(oldPid, 0); alive = true; } catch (e) { if (e.code !== 'ESRCH') alive = true; }
    }
    if (alive) throw new Error(`Data directory is already in use by PID ${oldPid}`);
    await fs.unlink(lockPath);
    lock = await fs.open(lockPath, 'wx', 0o600);
  }
  await lock.writeFile(String(process.pid));
  await lock.close();
  let db = blank();
  try {
    const stat = await fs.stat(databasePath);
    if (stat.size > 128 * 1024 * 1024) throw new Error('state.json exceeds the supported prototype size');
    db = JSON.parse(await fs.readFile(databasePath, 'utf8'));
    if (db.version !== 1 || !db.rooms || !db.tokens || !db.invites || !db.deviceInvites) throw new Error('Unsupported state.json schema');
    await fs.chmod(databasePath, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') { await fs.unlink(lockPath); throw error; }
  }
  const devices = new Map();
  const streams = new Set();
  const roomOnline = new Map();
  const rates = new Map();
  let queue = Promise.resolve();
  let closed = false;
  async function persist(next) {
    const tmp = path.join(dataDir, `.state-${randomUUID()}.tmp`);
    let file;
    try {
      file = await fs.open(tmp, 'wx', 0o600);
      await file.writeFile(JSON.stringify(next));
      await file.sync();
      await file.close(); file = null;
      await fs.rename(tmp, databasePath);
      // Flush the directory entry too, where supported.
      try { const dir = await fs.open(dataDir, 'r'); try { await dir.sync(); } finally { await dir.close(); } } catch {}
    } catch (error) {
      if (file) await file.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }
  function transact(operation) {
    const result = queue.then(async () => {
      const next = structuredClone(db);
      const value = operation(next);
      await persist(next);
      db = next;
      return value;
    });
    queue = result.catch(() => {});
    return result;
  }
  function limit(key, max, windowMs) {
    if (!rateLimits) return;
    const at = now();
    let bucket = rates.get(key);
    if (!bucket || at >= bucket.until) { bucket = { n: 0, until: at + windowMs }; rates.set(key, bucket); }
    if (++bucket.n > max) fail(429, 'rate_limited', 'Too many requests; try again later');
  }
  function memberDevices(roomId, memberId) {
    return [...devices.values()].filter(d => d.roomId === roomId && d.memberId === memberId && now() - d.at < ONLINE_MS);
  }
  function online(roomId, memberId) { return memberDevices(roomId, memberId).length > 0; }
  function touch(p, { active = true, visible = true } = {}) {
    const key = `${p.roomId}:${p.memberId}:${p.deviceId}`;
    const prev = devices.get(key);
    devices.set(key, { roomId: p.roomId, memberId: p.memberId, id: p.deviceId, at: now(), activeAt: active ? now() : prev?.activeAt ?? 0, visible });
  }
  function snapshot(p) {
    const room = db.rooms[p.roomId];
    return {
      roomId: room.id, roomName: room.name, selfId: p.memberId,
      members: Object.values(room.members).filter(m => !m.removedAt).map(m => ({ id: m.id, name: m.name, character: m.character, owner: m.owner, online: online(room.id, m.id) })),
      messages: room.messages.filter(m => m.from === p.memberId || m.to === p.memberId).map(publicMessage),
      seq: room.seq,
    };
  }
  function emit(stream, event, value) {
    if (stream.res.destroyed || stream.res.writableEnded) { streams.delete(stream); return; }
    if (stream.res.writableLength > 2 * 1024 * 1024) { stream.res.destroy(); streams.delete(stream); return; }
    stream.res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  }
  function broadcast(roomId) {
    for (const stream of streams) {
      if (stream.roomId !== roomId) continue;
      try { emit(stream, 'state', snapshot(principal(db, stream.tokenHash))); }
      catch { emit(stream, 'revoked', { reason: 'Membership revoked' }); stream.res.end(); streams.delete(stream); }
    }
    const room = db.rooms[roomId];
    if (room) roomOnline.set(roomId, Object.values(room.members).filter(m => !m.removedAt && online(roomId, m.id)).map(m => m.id).sort().join(','));
  }
  function session(next, roomId, memberId, id) {
    const token = secret();
    next.tokens[sha(token)] = { roomId, memberId, deviceId: id, createdAt: now() };
    return { roomId, memberId, token, deviceId: id };
  }
  function newInvite(next, roomId) {
    const inviteCode = code();
    next.invites[sha(inviteCode)] = { roomId, expiresAt: now() + INVITE_MS };
    return inviteCode;
  }
  function validInvite(record) {
    if (!record || record.usedAt || record.expiresAt <= now()) fail(410, 'invite_expired', 'Invitation is invalid, expired, or already used');
  }
  function cleanInvites(next) {
    for (const collection of [next.invites, next.deviceInvites]) {
      for (const [key, record] of Object.entries(collection)) if (record.expiresAt <= now()) delete collection[key];
    }
  }
  function noteSession(value) { touch(principal(db, sha(value.token))); broadcast(value.roomId); }
  async function api(req, res, endpoint) {
    sameOrigin(req);
    const ip = req.socket.remoteAddress ?? 'local';
    limit(`ip:${ip}`, 600, 60_000);
    const unauth = ['POST /rooms', 'POST /join', 'POST /attach'].includes(`${req.method} ${endpoint}`);
    let hash;
    if (!unauth) { hash = bearer(req); principal(db, hash); }
    const body = req.method === 'POST' ? await readBody(req) : null;
    if (unauth) limit(`entry:${ip}`, 20, 10 * 60_000);
    else if (req.method === 'POST') {
      limit(`write:${hash}`, 180, 60_000);
      if (endpoint === '/messages') limit(`message:${hash}`, 60, 60_000);
    }

    if (req.method === 'POST' && endpoint === '/rooms') {
      const name = cleanText(body.name, 'name', 40), roomName = cleanText(body.roomName, 'roomName', 60);
      const character = appearance(body.character), id = deviceId(body.deviceId);
      const result = await transact(next => {
        cleanInvites(next);
        const roomId = randomUUID(), memberId = randomUUID();
        next.rooms[roomId] = { id: roomId, name: roomName, createdAt: now(), seq: 0, members: { [memberId]: { id: memberId, name, character, owner: true, joinedAt: now() } }, messages: [] };
        return { ...session(next, roomId, memberId, id), inviteCode: newInvite(next, roomId) };
      });
      noteSession(result); return json(res, 201, result);
    }
    if (req.method === 'POST' && endpoint === '/join') {
      const name = cleanText(body.name, 'name', 40), character = appearance(body.character), id = deviceId(body.deviceId);
      const inviteHash = invitation(body.inviteCode, 'inviteCode');
      const result = await transact(next => {
        const invitation = next.invites[inviteHash]; validInvite(invitation);
        const room = next.rooms[invitation.roomId];
        if (!room) fail(410, 'invite_expired', 'Room no longer exists');
        if (Object.values(room.members).filter(m => !m.removedAt).length >= 10) fail(409, 'room_full', 'The room has reached its 10-member limit');
        const memberId = randomUUID();
        room.members[memberId] = { id: memberId, name, character, owner: false, joinedAt: now() };
        invitation.usedAt = now();
        return session(next, room.id, memberId, id);
      });
      noteSession(result); return json(res, 201, result);
    }
    if (req.method === 'POST' && endpoint === '/attach') {
      const invitationHash = invitation(body.deviceCode, 'deviceCode'), id = deviceId(body.deviceId);
      const result = await transact(next => {
        const invitation = next.deviceInvites[invitationHash]; validInvite(invitation);
        const member = next.rooms[invitation.roomId]?.members[invitation.memberId];
        if (!member || member.removedAt) fail(401, 'revoked', 'This membership has been revoked');
        invitation.usedAt = now();
        return session(next, invitation.roomId, invitation.memberId, id);
      });
      noteSession(result); return json(res, 201, result);
    }
    if (req.method === 'GET' && endpoint === '/state') return json(res, 200, snapshot(principal(db, hash)));
    if (req.method === 'GET' && endpoint === '/events') {
      const p = principal(db, hash);
      if ([...streams].filter(s => s.tokenHash === hash).length >= 3) fail(429, 'too_many_streams', 'Too many live streams for this device');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      const stream = { res, roomId: p.roomId, memberId: p.memberId, tokenHash: hash };
      streams.add(stream);
      res.on('close', () => streams.delete(stream));
      emit(stream, 'state', snapshot(p));
      return;
    }
    if (req.method === 'POST' && endpoint === '/messages') {
      const clientId = uuid(body.clientId, 'clientId'), to = uuid(body.to, 'to');
      if (!['text', 'poke', 'visit'].includes(body.kind)) fail(400, 'invalid_input', 'Unsupported message kind');
      const text = cleanText(body.text ?? '', 'text', 500, { empty: body.kind !== 'text', multiline: true });
      const result = await transact(next => {
        const p = principal(next, hash), room = p.room;
        const found = room.messages.find(m => m.from === p.memberId && m.clientId === clientId);
        if (found) {
          if (found.to !== to || found.kind !== body.kind || found.text !== text) fail(409, 'client_id_conflict', 'clientId has already been used for a different message');
          return { message: publicMessage(found), duplicate: true, roomId: p.roomId };
        }
        const recipient = room.members[to];
        if (!recipient || recipient.removedAt || to === p.memberId) fail(400, 'invalid_recipient', 'Choose another active member of this room');
        if (room.messages.length >= MAX_MESSAGES) fail(507, 'storage_limit', 'Prototype room message limit reached');
        const message = { id: randomUUID(), clientId, from: p.memberId, to: recipient.id, kind: body.kind, text, character: p.member.character, createdAt: now(), seq: ++room.seq, readAt: null };
        room.messages.push(message);
        return { message: publicMessage(message), duplicate: false, roomId: p.roomId };
      });
      if (!result.duplicate) broadcast(result.roomId);
      return json(res, result.duplicate ? 200 : 201, { message: result.message });
    }
    if (req.method === 'POST' && endpoint === '/read') {
      if (!Array.isArray(body.messageIds) || body.messageIds.length > 200 || body.messageIds.some(id => typeof id !== 'string' || id.length > 64)) fail(400, 'invalid_input', 'messageIds must be an array of up to 200 IDs');
      const result = await transact(next => {
        const p = principal(next, hash);
        const ids = new Set(body.messageIds);
        const messages = p.room.messages.filter(m => ids.has(m.id));
        if (messages.length !== ids.size || messages.some(m => m.to !== p.memberId)) fail(403, 'not_recipient', 'Only the recipient may mark these messages as read');
        for (const message of messages) { message.readAt ??= now(); delete message.claim; }
        return { roomId: p.roomId, read: messages.length };
      });
      broadcast(result.roomId); return json(res, 200, { read: result.read });
    }
    if (req.method === 'POST' && endpoint === '/presence') {
      const p = principal(db, hash);
      if (deviceId(body.deviceId) !== p.deviceId) fail(403, 'wrong_device', 'deviceId does not match this session');
      if (typeof body.active !== 'boolean' || typeof body.visible !== 'boolean') fail(400, 'invalid_input', 'active and visible must be booleans');
      const wasOnline = online(p.roomId, p.memberId);
      touch(p, body);
      if (!wasOnline) broadcast(p.roomId);
      return json(res, 200, { ok: true, serverTime: now() });
    }
    if (req.method === 'POST' && endpoint === '/claim') {
      const id = deviceId(body.deviceId);
      if (body.renew !== undefined && typeof body.renew !== 'boolean') fail(400, 'invalid_input', 'renew must be a boolean');
      const result = await transact(next => {
        const p = principal(next, hash);
        if (id !== p.deviceId) fail(403, 'wrong_device', 'deviceId does not match this session');
        const message = p.room.messages.find(m => m.id === body.messageId && m.to === p.memberId);
        if (!message) fail(403, 'not_recipient', 'Only the recipient may claim this message');
        if (message.readAt !== null) return { claimed: false };
        const candidates = memberDevices(p.roomId, p.memberId).sort((a, b) => Number(b.visible) - Number(a.visible) || b.activeAt - a.activeAt || b.at - a.at || a.id.localeCompare(b.id));
        if (candidates[0]?.id !== id) return { claimed: false };
        if (body.renew === true) {
          if (!message.claim || message.claim.deviceId !== id || message.claim.until <= now()) return { claimed: false };
          message.claim.until = now() + CLAIM_MS;
          return { claimed: true };
        }
        if (message.claim && message.claim.until > now()) return { claimed: false };
        message.claim = { deviceId: id, until: now() + CLAIM_MS };
        return { claimed: true };
      });
      return json(res, 200, result);
    }
    if (req.method === 'POST' && endpoint === '/invites') {
      const result = await transact(next => {
        const p = principal(next, hash); owner(p); cleanInvites(next);
        if (Object.values(next.invites).filter(i => i.roomId === p.roomId && !i.usedAt).length >= 10) fail(429, 'invite_limit', 'Use or wait for existing invitations to expire');
        return { inviteCode: newInvite(next, p.roomId) };
      });
      return json(res, 201, result);
    }
    if (req.method === 'POST' && endpoint === '/device-invites') {
      const result = await transact(next => {
        const p = principal(next, hash); cleanInvites(next);
        if (Object.values(next.deviceInvites).filter(i => i.roomId === p.roomId && i.memberId === p.memberId && !i.usedAt).length >= 10) fail(429, 'invite_limit', 'Too many outstanding device invitations');
        const deviceCode = code();
        next.deviceInvites[sha(deviceCode)] = { roomId: p.roomId, memberId: p.memberId, expiresAt: now() + INVITE_MS };
        return { deviceCode };
      });
      return json(res, 201, result);
    }
    const remove = /^\/members\/([0-9a-f-]{36})\/remove$/i.exec(endpoint);
    if (req.method === 'POST' && remove) {
      const result = await transact(next => {
        const p = principal(next, hash); owner(p);
        const member = p.room.members[remove[1]];
        if (!member || member.removedAt) fail(404, 'not_found', 'Member does not exist');
        if (member.owner) fail(409, 'owner_removal', 'The room owner cannot remove themselves');
        member.removedAt = now();
        for (const token of Object.values(next.tokens)) if (token.roomId === p.roomId && token.memberId === member.id) token.revokedAt = now();
        for (const [key, invite] of Object.entries(next.deviceInvites)) if (invite.roomId === p.roomId && invite.memberId === member.id) delete next.deviceInvites[key];
        return { roomId: p.roomId, memberId: member.id };
      });
      for (const [key, device] of devices) if (device.roomId === result.roomId && device.memberId === result.memberId) devices.delete(key);
      broadcast(result.roomId);
      return json(res, 200, { removed: true });
    }
    fail(404, 'not_found', 'Unknown API endpoint');
  }
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.woff2': 'font/woff2' };
  async function staticFile(req, res, pathname) {
    if (!['GET', 'HEAD'].includes(req.method)) fail(405, 'method_not_allowed', 'Method not allowed');
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { fail(400, 'invalid_path', 'Invalid URL encoding'); }
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some(part => part.startsWith('.'))) fail(403, 'invalid_path', 'Path is not allowed');
    let target = path.resolve(webDir, '.' + decoded);
    if (target !== webDir && !target.startsWith(webDir + path.sep)) fail(403, 'invalid_path', 'Path is not allowed');
    try {
      if ((await fs.stat(target)).isDirectory()) target = path.join(target, 'index.html');
      target = await fs.realpath(target);
      if (!target.startsWith(webDir + path.sep)) fail(403, 'invalid_path', 'Path is not allowed');
      const stat = await fs.stat(target);
      if (!stat.isFile()) fail(404, 'not_found', 'File not found');
      res.writeHead(200, { 'Content-Type': mime[path.extname(target)] ?? 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(target);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') fail(404, 'not_found', 'File not found');
      throw error;
    }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === API || url.pathname.startsWith(API + '/')) await api(req, res, url.pathname.slice(API.length) || '/');
      else await staticFile(req, res, url.pathname);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error.status === 429) res.setHeader('Retry-After', '60');
      const status = error instanceof ApiError ? error.status : 500;
      const message = error instanceof ApiError ? error.message : 'Server could not complete this request';
      if (status === 500) console.error('Group service request failed:', error.message);
      json(res, status, { error: { code: error.code && error instanceof ApiError ? error.code : 'internal_error', message }, message });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  const heartbeat = setInterval(() => {
    for (const stream of streams) if (!stream.res.destroyed) stream.res.write(': heartbeat\n\n');
    for (const [roomId, room] of Object.entries(db.rooms)) {
      const current = Object.values(room.members).filter(m => !m.removedAt && online(roomId, m.id)).map(m => m.id).sort().join(',');
      if (current !== roomOnline.get(roomId)) broadcast(roomId);
    }
    for (const [key, bucket] of rates) if (bucket.until <= now()) rates.delete(key);
    for (const [key, device] of devices) if (now() - device.at > 24 * 3600_000) devices.delete(key);
  }, 15_000);
  heartbeat.unref();
  return {
    server,
    async listen({ port = 8765, host = '127.0.0.1' } = {}) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.removeListener('error', reject); resolve(); }); });
      return server.address();
    },
    async close() {
      if (closed) return; closed = true;
      clearInterval(heartbeat);
      for (const stream of streams) stream.res.end();
      streams.clear();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await queue;
      await fs.unlink(lockPath).catch(() => {});
    },
  };
}

// A deployment's "current" directory may be a symlink to a release. Node normally resolves
// import.meta.url, while argv retains the launch path; compare real files, not those spellings.
const invokedFile = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => null) : null;
if (invokedFile && invokedFile === await fs.realpath(fileURLToPath(import.meta.url))) {
  const options = { host: '127.0.0.1', port: 8765 };
  try {
    for (let i = 2; i < process.argv.length; i++) {
      const flag = process.argv[i];
      if (flag === '--help') {
        console.log('node server.mjs [--host 127.0.0.1] [--port 8765] [--data ./data]\nFor LAN use --host 0.0.0.0. Use a TLS reverse proxy before untrusted-network access.');
        process.exit(0);
      }
      if (!['--host', '--port', '--data'].includes(flag) || !process.argv[i + 1]) throw new Error(`Unknown or incomplete option: ${flag}`);
      options[flag === '--data' ? 'dataDir' : flag.slice(2)] = process.argv[++i];
    }
    options.port = Number(options.port);
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('port must be 1–65535');
    const app = await createGroupServer(options);
    try { await app.listen(options); } catch (error) { await app.close(); throw error; }
    console.log(`LuluPet group prototype: http://${options.host === '0.0.0.0' ? '127.0.0.1' : options.host}:${options.port}/group.html`);
    console.log(`Data: ${path.resolve(options.dataDir ?? path.join(HERE, 'data'))}. Press Ctrl-C to stop.`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
