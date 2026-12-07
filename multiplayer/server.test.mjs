import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createGroupServer } from './server.mjs';

test('CLI entry point runs through a symlinked release directory', async t => {
  const base = await fs.mkdtemp(path.join(tmpdir(), 'lulupet-cli-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const current = path.join(base, 'current');
  await fs.symlink(path.dirname(fileURLToPath(import.meta.url)), current, 'dir');
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    [path.join(current, 'server.mjs'), '--help'], { timeout: 5_000 });
  assert.match(stdout, /node server\.mjs \[--host 127\.0\.0\.1\]/);
  assert.equal(stderr, '');
});

async function fixture(t, { rateLimits = false } = {}) {
  const base = await fs.mkdtemp(path.join(tmpdir(), 'lulupet-group-'));
  const dataDir = path.join(base, 'data'), webDir = path.join(base, 'web');
  await fs.mkdir(webDir);
  await fs.writeFile(path.join(webDir, 'group.html'), '<h1>Group fixture</h1>');
  await fs.writeFile(path.join(base, 'secret.txt'), 'must never be served');
  await fs.symlink(path.join(base, 'secret.txt'), path.join(webDir, 'outside.txt'));
  let clock = 1_800_000_000_000;
  let app, url;
  async function start() {
    app = await createGroupServer({ dataDir, webDir, now: () => clock, rateLimits });
    const address = await app.listen({ port: 0 });
    url = `http://127.0.0.1:${address.port}`;
  }
  await start();
  t.after(async () => { await app.close(); await fs.rm(base, { recursive: true, force: true }); });
  async function request(endpoint, { session, body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    const response = await fetch(url + '/api/group' + endpoint, {
      method,
      headers: { ...(session ? { Authorization: `Bearer ${session.token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  const good = async (endpoint, options) => {
    const response = await request(endpoint, options);
    assert.ok(response.status < 300, JSON.stringify(response));
    return response.body;
  };
  const create = (name = 'Alice') => good('/rooms', { body: { roomName: 'Three friends', name, character: 'lulu', deviceId: `device-${name}` } });
  const join = (inviteCode, name = 'Bob') => good('/join', { body: { inviteCode, name, character: 'lulu', deviceId: `device-${name}` } });
  const invite = async session => (await good('/invites', { session, body: {} })).inviteCode;
  const message = (session, to, text = 'hello', clientId = randomUUID()) => good('/messages', { session, body: { clientId, to, kind: 'text', text } });
  return { request, good, create, join, invite, message, dataDir, webDir, get url() { return url; }, tick(ms) { clock += ms; }, async restart() { await app.close(); await start(); } };
}

async function openEvents(f, session) {
  const controller = new AbortController();
  const response = await fetch(f.url + '/api/group/events', { headers: { Authorization: `Bearer ${session.token}` }, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
          if (event && data) return { event, data: JSON.parse(data) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close() { controller.abort(); },
  };
}

test('three same-character members have distinct identities and private messages across HTTP and SSE', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode), carol = await f.join(await f.invite(alice), 'Carol');
  assert.equal(new Set([alice.memberId, bob.memberId, carol.memberId]).size, 3);
  const roster = await f.good('/state', { session: alice });
  assert.equal(roster.members.length, 3);
  assert.ok(roster.members.every(m => m.character === 'lulu' && m.online));
  const events = await openEvents(f, carol); t.after(() => events.close());
  assert.equal((await events.next()).data.messages.length, 0);
  const sent = await f.message(alice, bob.memberId, 'Only Bob can see this');
  assert.equal(sent.message.from, alice.memberId);
  assert.equal(sent.message.character, 'lulu');
  assert.equal((await f.good('/state', { session: bob })).messages.length, 1);
  assert.equal((await f.good('/state', { session: carol })).messages.length, 0);
  const event = await events.next();
  assert.equal(event.event, 'state');
  assert.equal(event.data.messages.length, 0);
  const outsider = await f.create('Outsider');
  assert.equal((await f.request('/messages', { session: alice, body: { clientId: randomUUID(), to: outsider.memberId, kind: 'poke' } })).status, 400);
  assert.equal((await f.request('/read', { session: carol, body: { messageIds: [sent.message.id] } })).status, 403);
  assert.equal((await f.request('/invites', { session: bob, body: {} })).status, 403);
});

test('concurrent UUID retries create one message and one sequence; conflicting reuse fails', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode);
  const clientId = randomUUID(), body = { clientId, to: bob.memberId, kind: 'text', text: 'idempotent' };
  const replies = await Promise.all(Array.from({ length: 8 }, () => f.request('/messages', { session: alice, body })));
  assert.equal(replies.filter(r => r.status === 201).length, 1);
  assert.equal(replies.filter(r => r.status === 200).length, 7);
  assert.equal(new Set(replies.map(r => r.body.message.id)).size, 1);
  const state = await f.good('/state', { session: bob });
  assert.equal(state.seq, 1); assert.equal(state.messages.length, 1);
  assert.equal((await f.request('/messages', { session: alice, body: { ...body, text: 'changed' } })).status, 409);
  const second = await f.message(bob, alice.memberId, 'reply');
  assert.equal(second.message.seq, 2);
});

test('JSON restart restores tokens, messages, read receipts and idempotency; raw tokens are not stored', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode);
  const { message } = await f.message(alice, bob.memberId);
  await f.good('/read', { session: bob, body: { messageIds: [message.id] } });
  const saved = await fs.readFile(path.join(f.dataDir, 'state.json'), 'utf8');
  assert.equal(saved.includes(alice.token), false);
  assert.equal(saved.includes(alice.inviteCode), false);
  assert.equal((await fs.stat(path.join(f.dataDir, 'state.json'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(f.dataDir)).mode & 0o777, 0o700);
  await f.restart();
  const state = await f.good('/state', { session: bob });
  assert.equal(state.messages.length, 1);
  assert.ok(Number.isInteger(state.messages[0].readAt));
  assert.ok(state.members.every(m => !m.online));
  const retry = await f.request('/messages', { session: alice, body: { clientId: message.clientId, to: bob.memberId, kind: message.kind, text: message.text } });
  assert.equal(retry.status, 200); assert.equal(retry.body.message.id, message.id);
  await f.good('/presence', { session: bob, body: { deviceId: bob.deviceId, active: true, visible: true } });
  assert.deepEqual(await f.good('/claim', { session: bob, body: { deviceId: bob.deviceId, messageId: message.id } }), { claimed: false });
});

test('invites are single-use, expire after ten minutes, and room membership is capped at ten', async t => {
  const f = await fixture(t), alice = await f.create();
  await f.join(alice.inviteCode);
  assert.equal((await f.request('/join', { body: { inviteCode: alice.inviteCode, name: 'Again', character: 'lulu', deviceId: 'again' } })).status, 410);
  const expired = await f.invite(alice); f.tick(10 * 60_000 + 1);
  assert.equal((await f.request('/join', { body: { inviteCode: expired, name: 'Late', character: 'lulu', deviceId: 'late' } })).status, 410);
  for (let i = 0; i < 8; i++) await f.join(await f.invite(alice), `Member${i}`);
  const full = await f.invite(alice);
  assert.equal((await f.request('/join', { body: { inviteCode: full, name: 'Eleven', character: 'lulu', deviceId: 'eleven' } })).status, 409);
});

test('removal revokes every device and closes an already-open SSE stream', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode);
  const { deviceCode } = await f.good('/device-invites', { session: bob, body: {} });
  const phone = await f.good('/attach', { body: { deviceCode, deviceId: 'bob-phone' } });
  assert.equal(phone.memberId, bob.memberId); assert.notEqual(phone.token, bob.token);
  const pendingCode = (await f.good('/device-invites', { session: bob, body: {} })).deviceCode;
  const events = await openEvents(f, phone); t.after(() => events.close());
  assert.equal((await events.next()).event, 'state');
  assert.equal((await f.request(`/members/${alice.memberId}/remove`, { session: alice, body: {} })).status, 409);
  await f.good(`/members/${bob.memberId}/remove`, { session: alice, body: {} });
  assert.equal((await events.next()).event, 'revoked');
  assert.equal(await events.next(), null);
  assert.equal((await f.request('/state', { session: bob })).status, 401);
  assert.equal((await f.request('/presence', { session: phone, body: { deviceId: phone.deviceId, active: true, visible: true } })).status, 401);
  assert.equal((await f.request('/attach', { body: { deviceCode: pendingCode, deviceId: 'new-phone' } })).status, 410);
  await f.restart();
  assert.equal((await f.request('/state', { session: bob })).status, 401);
});

test('device claims choose one visible active device, enforce leases, then permanently stop after read', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode);
  const { deviceCode } = await f.good('/device-invites', { session: bob, body: {} });
  const phone = await f.good('/attach', { body: { deviceCode, deviceId: 'bob-phone' } });
  assert.equal((await f.request('/attach', { body: { deviceCode, deviceId: 'bob-third' } })).status, 410);
  await f.good('/presence', { session: bob, body: { deviceId: bob.deviceId, active: false, visible: false } });
  f.tick(100);
  await f.good('/presence', { session: phone, body: { deviceId: phone.deviceId, active: true, visible: true } });
  const { message } = await f.message(alice, bob.memberId);
  assert.equal((await f.request('/claim', { session: bob, body: { deviceId: phone.deviceId, messageId: message.id } })).status, 403);
  assert.equal((await f.good('/claim', { session: bob, body: { deviceId: bob.deviceId, messageId: message.id } })).claimed, false);
  const attempts = await Promise.all(Array.from({ length: 5 }, () => f.good('/claim', { session: phone, body: { deviceId: phone.deviceId, messageId: message.id } })));
  assert.equal(attempts.filter(r => r.claimed).length, 1);
  f.tick(45_001);
  assert.equal((await f.good('/claim', { session: phone, body: { deviceId: phone.deviceId, messageId: message.id } })).claimed, true);
  assert.equal((await f.request('/read', { session: alice, body: { messageIds: [message.id] } })).status, 403);
  await f.good('/read', { session: phone, body: { messageIds: [message.id] } });
  f.tick(45_001);
  await f.good('/presence', { session: phone, body: { deviceId: phone.deviceId, active: true, visible: true } });
  assert.equal((await f.good('/claim', { session: phone, body: { deviceId: phone.deviceId, messageId: message.id } })).claimed, false);
});

test('HTTP validates origins and input, keeps tokens out of URLs, and confines static files', async t => {
  const f = await fixture(t), alice = await f.create();
  assert.equal((await f.request('/state')).status, 401);
  assert.equal((await fetch(`${f.url}/api/group/state?token=${alice.token}`)).status, 401);
  assert.equal((await f.request('/invites', { session: alice, body: {}, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/invites', { session: alice, body: {}, headers: { Origin: f.url } })).status, 201);
  assert.equal((await f.request('/rooms', { body: { roomName: 'test', name: 'a', character: 'third', deviceId: 'x' } })).status, 400);
  assert.equal((await f.request('/messages', { session: alice, body: { clientId: randomUUID(), to: '__proto__', kind: 'poke' } })).status, 400);
  assert.equal((await f.request('/rooms', { body: { roomName: 'x'.repeat(20_000), name: 'a', character: 'lulu', deviceId: 'x' } })).status, 413);
  assert.equal((await fetch(f.url + '/group.html')).status, 200);
  assert.equal((await fetch(f.url + '/outside.txt')).status, 403);
  assert.equal((await fetch(f.url + '/%2e%2e%2fsecret.txt')).status, 403);
  assert.equal((await fetch(f.url + '/.env')).status, 403);
  assert.equal((await fetch(f.url + '/data/state.json')).status, 404);
});

test('only the selected lease owner may renew; renewal extends the lease and read stops it', async t => {
  const f = await fixture(t), alice = await f.create(), bob = await f.join(alice.inviteCode);
  const { deviceCode } = await f.good('/device-invites', { session: bob, body: {} });
  f.tick(100);
  const phone = await f.good('/attach', { body: { deviceCode, deviceId: 'bob-phone' } });
  const { message } = await f.message(alice, bob.memberId);
  const claim = (session, renew = false) => f.good('/claim', { session, body: { deviceId: session.deviceId, messageId: message.id, renew } });
  assert.equal((await claim(phone, true)).claimed, false); // A renewal cannot acquire a fresh lease.
  assert.equal((await claim(phone)).claimed, true);
  assert.equal((await claim(bob, true)).claimed, false);
  f.tick(30_000);
  assert.equal((await claim(phone, true)).claimed, true);
  f.tick(20_000);
  assert.equal((await claim(phone)).claimed, false); // Original 45 s ended, renewed lease still protects the animation.
  await f.good('/presence', { session: bob, body: { deviceId: bob.deviceId, active: true, visible: true } });
  assert.equal((await claim(phone, true)).claimed, false); // A more recently active visible device is now selected.
  assert.equal((await claim(bob, true)).claimed, false); // Selection does not confer someone else's lease.
  assert.equal((await claim(bob)).claimed, false);
  f.tick(25_001);
  assert.equal((await claim(bob)).claimed, true);
  await f.good('/read', { session: bob, body: { messageIds: [message.id] } });
  assert.equal((await claim(bob, true)).claimed, false);
});

test('a second writer cannot open a data directory already in use', async t => {
  const f = await fixture(t);
  await assert.rejects(createGroupServer({ dataDir: f.dataDir, webDir: f.webDir }), /already in use/);
});

test('unauthenticated room creation is rate limited', async t => {
  const f = await fixture(t, { rateLimits: true });
  for (let i = 0; i < 20; i++) await f.create(`Alice${i}`);
  const response = await f.request('/rooms', { body: { roomName: 'too many', name: 'Alice', character: 'lulu', deviceId: 'rate' } });
  assert.equal(response.status, 429);
  assert.equal(response.body.error.code, 'rate_limited');
});
