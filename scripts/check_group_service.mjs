#!/usr/bin/env node
// Minimal deployment acceptance check. Node.js >= 22, no third-party dependencies.
// Default mode issues GET requests only. Credentials from --exercise remain in memory and are never printed.
import { randomUUID } from 'node:crypto';

const TIMEOUT_MS = 15_000;
const BODY_LIMIT = 1_048_576;
const usage = `Usage: node scripts/check_group_service.mjs <baseURL> [--exercise]

baseURL: 服务根地址或完整 /api/group 地址，可包含反向代理路径前缀。
默认只读：检查 group.html，以及 /state、/events 无凭据返回 401。
--exercise：额外新建测试小院及三名成员，验证私信、已读和撤权。
             会留下测试小院；当前 API 没有删除房间的接口。
HTTPS 使用 Node 的正常证书校验；不跟随重定向，不提供跳过校验选项。
退出码：0 全部通过；1 验收失败；2 参数或运行环境错误。
`;

class CheckFailure extends Error {}
function requireCheck(condition, reason) {
  if (!condition) throw new CheckFailure(reason);
}

function configuration(args) {
  if (args.includes('--help') || args.includes('-h')) return { help: true };
  let raw, exercise = false;
  for (const arg of args) {
    if (arg === '--exercise') exercise = true;
    else if (arg.startsWith('-') || raw !== undefined) throw new CheckFailure('参数不正确。只接受一个 baseURL 和可选的 --exercise。');
    else raw = arg;
  }
  if (!raw) throw new CheckFailure('缺少 baseURL。');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new CheckFailure('baseURL 不是有效的绝对 URL。'); }
  requireCheck(['http:', 'https:'].includes(parsed.protocol), 'baseURL 只支持 http:// 或 https://。');
  requireCheck(!parsed.username && !parsed.password && !parsed.search && !parsed.hash,
    'baseURL 不应包含账号、密码、查询参数或片段。请只提供服务地址。');
  let prefix = parsed.pathname.replace(/\/+$/, '');
  if (prefix.endsWith('/api/group')) prefix = prefix.slice(0, -'/api/group'.length);
  parsed.pathname = prefix + '/';
  return { site: parsed, api: new URL('api/group/', parsed), exercise };
}

async function readText(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      requireCheck(length <= BODY_LIMIT, '响应超过 1 MiB，未通过最小验收。');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function responseAt(url, { session, body, status = 200, label } = {}) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Accept: 'application/json, text/html;q=0.8',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status !== status) {
    await response.body?.cancel().catch(() => {});
    throw new CheckFailure(`${label}：预期 HTTP ${status}，实际 HTTP ${response.status}。`);
  }
  return response;
}

function validSession(value, label) {
  requireCheck(value && ['roomId', 'memberId', 'token'].every(key => typeof value[key] === 'string' && value[key].length > 0),
    `${label}：会话响应缺少必要字段。`);
  return value;
}

function safeFailure(error) {
  if (error instanceof CheckFailure) return error.message;
  // Never print raw responses, request objects, server error messages, URLs or stacks: they may contain credentials.
  const code = error?.cause?.code ?? error?.code;
  const suffix = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,70}$/.test(code) ? `（${code}）` : '';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求超时或已中止。';
  return `网络、HTTPS 证书或响应读取失败${suffix}。请检查地址、证书和反向代理配置。`;
}

async function run(config) {
  const { site, api, exercise } = config;
  let passed = 0, step = '开始检查', roomMayRemain = false;
  const pass = label => { passed += 1; console.log(`PASS ${label}`); };
  const json = async (endpoint, options = {}) => {
    const response = await responseAt(new URL(endpoint, api), { ...options, label: step });
    requireCheck((response.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json'), `${step}：API 未返回 JSON Content-Type。`);
    const text = await readText(response);
    try { return JSON.parse(text); } catch { throw new CheckFailure(`${step}：API 响应不是有效 JSON。`); }
  };
  console.log(exercise ? '执行功能验收：将新建测试小院和三名成员，写入一条测试消息并移除其中一名成员；测试小院会保留。' : '执行只读验收：仅发送 GET，不创建小院、不发送消息。');
  console.log(site.protocol === 'https:' ? 'HTTPS 使用 Node 的正常证书与主机名校验。' : '本次使用 HTTP，不涉及 TLS 证书校验；公网验收请使用 HTTPS 地址。');
  try {
    step = 'group.html';
    const page = await responseAt(new URL('group.html', site), { label: step });
    requireCheck((page.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html'), 'group.html：未返回 HTML Content-Type。');
    const html = await readText(page);
    requireCheck(html.includes('js/group/app.js') && /id=["']entry-form["']/.test(html), 'group.html：页面不包含预期的多人入口。');
    pass('多人入口页面可达且内容匹配');

    for (const endpoint of ['state', 'events']) {
      step = `无凭据 GET /${endpoint}`;
      const error = await json(endpoint, { status: 401 });
      requireCheck(error && typeof error.error === 'object' && typeof error.error.code === 'string', `${step}：401 响应缺少结构化错误信息。`);
      pass(`/${endpoint} 无凭据返回 401`);
    }

    if (exercise) {
      step = '创建三人测试小院';
      const device = () => 'deploy-smoke-' + randomUUID();
      roomMayRemain = true; // A timeout may occur after the server committed the creation.
      const alice = validSession(await json('rooms', {
        status: 201,
        body: { roomName: '上线验收 ' + new Date().toISOString(), name: 'Smoke Alice', character: 'lulu', deviceId: device() },
      }), step);
      requireCheck(typeof alice.inviteCode === 'string' && alice.inviteCode.length > 0, '创建小院没有返回邀请口令。');
      const bob = validSession(await json('join', {
        status: 201,
        body: { inviteCode: alice.inviteCode, name: 'Smoke Bob', character: 'lulu', deviceId: device() },
      }), step);
      const invitation = await json('invites', { session: alice, body: {}, status: 201 });
      requireCheck(typeof invitation.inviteCode === 'string' && invitation.inviteCode.length > 0, '生成邀请口令的响应不完整。');
      const carol = validSession(await json('join', {
        status: 201,
        body: { inviteCode: invitation.inviteCode, name: 'Smoke Carol', character: 'lulu', deviceId: device() },
      }), step);
      const roster = await json('state', { session: alice });
      requireCheck(alice.roomId === bob.roomId && alice.roomId === carol.roomId && new Set([alice.memberId, bob.memberId, carol.memberId]).size === 3,
        '三人会话未保持同房间、独立成员身份。');
      requireCheck(Array.isArray(roster.members) && roster.members.length === 3 && new Set(roster.members.map(member => member.id)).size === 3,
        '测试小院的成员列表不正确。');
      pass('同外观三名成员成功加入新测试小院');

      step = '私信投递与第三人隔离';
      const sent = await json('messages', {
        session: alice, status: 201,
        body: { clientId: randomUUID(), to: bob.memberId, kind: 'text', text: 'LuluPet 部署验收：只给 Bob 的测试消息。' },
      });
      requireCheck(sent.message?.from === alice.memberId && sent.message?.to === bob.memberId && typeof sent.message.id === 'string', '私信发送确认的身份不正确。');
      const bobState = await json('state', { session: bob });
      const carolState = await json('state', { session: carol });
      requireCheck(Array.isArray(bobState.messages) && bobState.messages.some(message => message.id === sent.message.id), '收件人没有收到测试消息。');
      requireCheck(Array.isArray(carolState.messages) && carolState.messages.length === 0, '第三位成员的快照泄漏了私信。');
      pass('收件人收到私信，第三人无法读取');

      step = '已读回执';
      const read = await json('read', { session: bob, body: { messageIds: [sent.message.id] } });
      const senderState = await json('state', { session: alice });
      const receipt = senderState.messages?.find(message => message.id === sent.message.id);
      requireCheck(read.read === 1 && Number.isInteger(receipt?.readAt) && receipt.readAt > 0, '发送者未看到服务端已读回执。');
      pass('已读回执能够写入并被发送者读取');

      step = '移除成员与撤权';
      const removed = await json(`members/${encodeURIComponent(carol.memberId)}/remove`, { session: alice, body: {} });
      requireCheck(removed.removed === true, '服务未确认移除测试成员。');
      await json('state', { session: carol, status: 401 });
      pass('被移除成员的原令牌立即返回 401');
    }

    console.log(`验收通过：${passed}/${exercise ? 7 : 3} 项。`);
    return 0;
  } catch (error) {
    console.error(`FAIL ${step}：${safeFailure(error)}`);
    console.error(`已通过 ${passed} 项；验收未完成。`);
    return 1;
  } finally {
    if (roomMayRemain) console.log('测试小院及其中的验收数据可能已保留在服务端；当前没有房间删除接口。脚本不保存或输出令牌及邀请口令。');
  }
}

try {
  const config = configuration(process.argv.slice(2));
  if (config.help) console.log(usage);
  else {
    requireCheck(Number(process.versions.node.split('.')[0]) >= 22, '需要 Node.js 22 或更新版本。');
    requireCheck(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', '检测到 NODE_TLS_REJECT_UNAUTHORIZED=0；请恢复正常证书校验后再运行。');
    process.exitCode = await run(config);
  }
} catch (error) {
  console.error(`参数或环境错误：${safeFailure(error)}`);
  console.error('使用 --help 查看用法。');
  process.exitCode = 2;
}
