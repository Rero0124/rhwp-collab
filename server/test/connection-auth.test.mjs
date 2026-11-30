// 9단계 P3 서버 검증: 열린 연결에도 토큰·권한이 닿는다(규약 §2.4).
//   - 연결마다 토큰 exp(+ 확인 방식의 허용 오차)에 unauthorized expired 로 끊고, 새 토큰으로 다시 붙으면 따라잡는다
//   - url 확인은 연결 중에도 주기적으로 다시 묻는다: 거절이면 그 이유, 권한·사용자가 바뀌면 changed, 닿지 못하면 연결을 둔다
//   - 관리 API(POST /admin/disconnect, 관리 키)로 방·sub 단위로 끊는다(revoked). 관리 키 꼴(adminKeyFromEnv·adminKeyMatches)
// 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { adminKeyFromEnv, adminKeyMatches, hs256Auth, signHs256, urlAuth } from '../auth.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const ADMIN = randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const tok = (claims = {}) => signHs256({ sub: 'u1', name: '가나', room: '*', exp: now() + 600, ...claims }, SECRET);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dirs = [];
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function serve(opts) {
  const s = startServer({ port: 0, log: () => {}, delayMs: 0, ...opts });
  servers.push(s);
  await s.ready;
  return s;
}

const api = (server, pathname, { method = 'GET', token, body, headers = {} } = {}) => fetch(`http://127.0.0.1:${server.port}${pathname}`, {
  method, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
});

async function makeRoom(server, token) {
  const res = await api(server, '/rooms', { method: 'POST', token, body: RAW });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).room;
}

/** 메시지를 줄 세워 받는 시험 클라이언트. hello 는 바로 보낸다. */
async function client(server, room, clientId, { token, extra = {} } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const w = waiters.shift();
    if (w) w(msg); else queue.push(msg);
  });
  const closed = new Promise((r) => ws.once('close', (code) => r(code)));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const c = {
    ws,
    closed,
    send: (msg) => ws.send(JSON.stringify(msg)),
    next: (ms = 15_000) => {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${clientId}: 메시지 없음`)), ms);
        waiters.push((m) => { clearTimeout(timer); resolve(m); });
      });
    },
    /** type 이 맞는 메시지까지 넘긴다(커서·digest 같은 곁 메시지는 버린다) */
    until: async (type, ms = 15_000) => {
      for (;;) {
        const m = await c.next(ms);
        if (m.type === type) return m;
      }
    },
    silent: async (ms = 300) => {
      await sleep(ms);
      // 커서·나간 사람 알림은 곁 메시지다
      assert.deepEqual(queue.filter((m) => m.type !== 'cursor' && m.type !== 'cursor-leave'), [], `${clientId}: 예상 밖 메시지`);
    },
    open: () => ws.readyState === ws.OPEN,
    close: () => new Promise((r) => { if (ws.readyState === ws.CLOSED) return r(); ws.once('close', r); ws.close(); }),
  };
  c.send({ type: 'hello', room, clientId, name: clientId, engine: ENGINE_FINGERPRINT, ...(token ? { token } : {}), ...extra });
  return c;
}

// ── 관리 키 꼴 ─────────────────────────────────────────────────────────

test('adminKeyFromEnv: 없으면 null, 32바이트 미만·서명 키와 같으면 시작 거부, 파일은 끝 줄바꿈 하나를 뗌', () => {
  assert.equal(adminKeyFromEnv({}), null);
  assert.throws(() => adminKeyFromEnv({ COLLAB_ADMIN_KEY: 'short' }), /32바이트/);
  assert.throws(() => adminKeyFromEnv({ COLLAB_ADMIN_KEY: SECRET, COLLAB_AUTH_SECRET: SECRET }), /COLLAB_AUTH_SECRET/);
  const dir = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p3-'));
  dirs.push(dir);
  const secretFile = path.join(dir, 'secret');
  writeFileSync(secretFile, `${SECRET}\n`);
  assert.throws(() => adminKeyFromEnv({ COLLAB_ADMIN_KEY: SECRET, COLLAB_AUTH_SECRET_FILE: secretFile }), /COLLAB_AUTH_SECRET/, '서명 키 파일과도 견준다');
  const keyFile = path.join(dir, 'admin');
  writeFileSync(keyFile, `${ADMIN}\n`);
  assert.deepEqual(adminKeyFromEnv({ COLLAB_ADMIN_KEY_FILE: keyFile }), Buffer.from(ADMIN));
});

test('adminKeyMatches: Bearer 관리 키만, 다른 값·꼴·키 없음은 아니다', () => {
  const key = Buffer.from(ADMIN);
  assert.equal(adminKeyMatches(`Bearer ${ADMIN}`, key), true);
  assert.equal(adminKeyMatches(`bearer ${ADMIN}  `, key), true, '방식 이름은 대소문자 무관, 끝 공백 허용');
  assert.equal(adminKeyMatches(`Bearer ${ADMIN}x`, key), false);
  assert.equal(adminKeyMatches(`Bearer ${ADMIN.slice(0, -1)}`, key), false);
  assert.equal(adminKeyMatches(ADMIN, key), false, 'Bearer 없이');
  assert.equal(adminKeyMatches(undefined, key), false);
  assert.equal(adminKeyMatches(`Bearer ${ADMIN}`, null), false, '관리 키를 정하지 않음');
});

test('startServer: COLLAB_AUTH_RECHECK 는 0 이상', () => {
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, auth: 'none', authRecheckSec: -1 }), /COLLAB_AUTH_RECHECK/);
});

// ── 토큰 exp 에 끊기 ──────────────────────────────────────────────────

test('hs256: 연결 중 토큰이 만료되면 unauthorized expired 후 4401, 끝낸 연결의 편집은 받지 않고, 새 토큰으로 다시 붙으면 따라잡는다', async () => {
  const server = await serve({ auth: hs256Auth(SECRET, { tolerance: 0 }) });
  const room = await makeRoom(server, tok({ scope: 'create' }));
  const a = await client(server, room, 'A', { token: tok({ sub: 'a', exp: now() + 2 }) });
  const wa = await a.until('welcome');
  const b = await client(server, room, 'B', { token: tok({ sub: 'b' }) });
  await b.until('welcome');
  const t0 = Date.now();
  assert.deepEqual(await a.until('unauthorized', 5000), { type: 'unauthorized', reason: 'expired' });
  assert.ok(Date.now() - t0 < 3500, '만료 시각에 끊는다');
  // 끝낸 뒤 닫히기 전에 보낸 편집은 버린다(seq 그대로, B 에게 가지 않음)
  a.send({ type: 'ops', base: wa.seq, batchId: 'late', entries: [{ kind: 'op', method: 'insertText', args: [0, 0, 0, 'x'] }] });
  assert.equal(await a.closed, 4401);
  await b.silent(300);
  assert.equal(server.rooms.get(room).seq, wa.seq);
  assert.ok(b.open(), '만료되지 않은 연결은 그대로');
  // 새 토큰으로 다시 붙음 → 따라잡기
  const a2 = await client(server, room, 'A', { token: tok({ sub: 'a' }), extra: { lastSeq: wa.seq, generation: wa.generation ?? 0 } });
  const back = await a2.until('catchup');
  assert.equal(back.seq, wa.seq);
  assert.deepEqual(back.log, []);
  await Promise.all([a2.close(), b.close()]);
});

test('hs256 허용 오차: 연결은 exp + 허용 오차까지 둔다(확인이 통과하는 마지막 시각과 같게)', async () => {
  const server = await serve({ auth: hs256Auth(SECRET, { tolerance: 2 }) });
  const room = await makeRoom(server, tok({ scope: 'create' }));
  const a = await client(server, room, 'A', { token: tok({ exp: now() + 1 }) });
  await a.until('welcome');
  const t0 = Date.now();
  await a.silent(1500);
  assert.deepEqual(await a.until('unauthorized', 5000), { type: 'unauthorized', reason: 'expired' });
  assert.ok(Date.now() - t0 >= 1500, '허용 오차만큼 더 둔다');
  await a.closed;
});

// ── url 확인: 연결 중 다시 묻기 ───────────────────────────────────────

/** 답을 바꿀 수 있는 바깥 인증 서버 */
async function externalAuth() {
  const answers = new Map();
  const seen = [];
  const external = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { token, room } = JSON.parse(body);
      seen.push({ token, room });
      const a = answers.get(token) ?? { ok: false, reason: 'invalid' };
      if (a.status) { res.statusCode = a.status; return res.end('{}'); }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(a));
    });
  });
  await new Promise((r) => external.listen(0, '127.0.0.1', r));
  return {
    answers, seen,
    url: `http://127.0.0.1:${external.address().port}/verify`,
    close: () => new Promise((r) => external.close(r)),
  };
}

test('url: 연결 중 주기적으로 다시 묻는다 — 같으면 그대로, 권한이 바뀌면 changed(다시 붙으면 새 권한), 거절이면 그 이유', async () => {
  const ext = await externalAuth();
  ext.answers.set('creator', { ok: true, sub: 'maker', scope: 'create' });
  ext.answers.set('t-a', { ok: true, sub: 'a', name: '에이', scope: 'edit' });
  ext.answers.set('t-b', { ok: true, sub: 'b', name: '비', scope: 'edit' });
  const server = await serve({ auth: urlAuth(ext.url, { timeoutMs: 2000 }), authRecheckSec: 0.3 });
  const room = await makeRoom(server, 'creator');
  const a = await client(server, room, 'A', { token: 't-a' });
  assert.deepEqual((await a.until('welcome')).user, { sub: 'a', name: '에이', scope: ['edit'] });
  const b = await client(server, room, 'B', { token: 't-b' });
  await b.until('welcome');
  // 같은 답 — 연결은 그대로(다시 물었는지 확인)
  const asked = ext.seen.length;
  await a.silent(800);
  assert.ok(ext.seen.filter((s) => s.token === 't-a').length >= 2 && ext.seen.length > asked, '연결 중 다시 물었다');
  assert.deepEqual(ext.seen.at(-1).room, room, '같은 방으로 묻는다');
  // 권한이 edit → view 로 바뀜 → changed
  ext.answers.set('t-a', { ok: true, sub: 'a', name: '에이', scope: 'view' });
  assert.deepEqual(await a.until('unauthorized', 3000), { type: 'unauthorized', reason: 'changed' });
  assert.equal(await a.closed, 4401);
  const a2 = await client(server, room, 'A', { token: 't-a' });
  assert.deepEqual((await a2.until('welcome')).user, { sub: 'a', name: '에이', scope: ['view'] }, '같은 토큰으로 다시 붙으면 새 권한');
  // 바깥 시스템이 거절 → 그 이유
  ext.answers.set('t-b', { ok: false, reason: 'invalid' });
  assert.deepEqual(await b.until('unauthorized', 3000), { type: 'unauthorized', reason: 'invalid' });
  assert.equal(await b.closed, 4401);
  // 이름이 바뀌어도 changed
  ext.answers.set('t-a', { ok: true, sub: 'a', name: '에이2', scope: 'view' });
  assert.deepEqual(await a2.until('unauthorized', 3000), { type: 'unauthorized', reason: 'changed' });
  await a2.closed;
  await ext.close();
});

test('url: 다시 물을 때 인증 서버에 닿지 못하면 연결을 두고 다음 주기에 다시 묻는다, 답의 exp 에 끊는다', async () => {
  const ext = await externalAuth();
  ext.answers.set('creator', { ok: true, sub: 'maker', scope: 'create' });
  ext.answers.set('t-a', { ok: true, sub: 'a', scope: 'edit' });
  const server = await serve({ auth: urlAuth(ext.url, { timeoutMs: 1000 }), authRecheckSec: 0.3 });
  const room = await makeRoom(server, 'creator');
  const a = await client(server, room, 'A', { token: 't-a' });
  await a.until('welcome');
  ext.answers.set('t-a', { status: 503 });
  await a.silent(1000);
  assert.ok(a.open(), '닿지 못해도 끊지 않는다');
  // 다시 닿고, 답에 exp 가 생김 → 그 시각에 끊는다
  ext.answers.set('t-a', { ok: true, sub: 'a', scope: 'edit', exp: now() + 1 });
  assert.deepEqual(await a.until('unauthorized', 4000), { type: 'unauthorized', reason: 'expired' });
  await a.closed;
  await ext.close();
});

test('url: 다시 묻기를 끌 수 있다(COLLAB_AUTH_RECHECK=0), hs256 은 다시 묻지 않는다', async () => {
  const ext = await externalAuth();
  ext.answers.set('creator', { ok: true, sub: 'maker', scope: 'create' });
  ext.answers.set('t-a', { ok: true, sub: 'a', scope: 'edit' });
  const server = await serve({ auth: urlAuth(ext.url, { timeoutMs: 1000 }), authRecheckSec: 0 });
  const room = await makeRoom(server, 'creator');
  const a = await client(server, room, 'A', { token: 't-a' });
  await a.until('welcome');
  const asked = ext.seen.length;
  ext.answers.set('t-a', { ok: false, reason: 'invalid' });
  await a.silent(800);
  assert.equal(ext.seen.length, asked, '다시 묻지 않음');
  await a.close();
  await ext.close();
});

// ── 관리 API: POST /admin/disconnect ─────────────────────────────────

test('POST /admin/disconnect: 관리 키만(없음 401 missing, 틀림·사용자 토큰 401 invalid), 본문 검사, 방·sub 단위로 revoked', async () => {
  const server = await serve({ auth: hs256Auth(SECRET), adminKey: ADMIN, allowedOrigins: ['https://ok.example'] });
  const room1 = await makeRoom(server, tok({ scope: 'create' }));
  const room2 = await makeRoom(server, tok({ scope: 'create' }));
  const post = (body, token = ADMIN, headers = {}) => api(server, '/admin/disconnect', { method: 'POST', token, body: JSON.stringify(body), headers });
  let res = await post({ room: room1 }, null);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized', reason: 'missing' });
  res = await post({ room: room1 }, `${ADMIN}x`);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).reason, 'invalid');
  res = await post({ room: room1 }, tok({ scope: 'create edit' }));
  assert.equal(res.status, 401, '사용자 토큰으로는 부를 수 없다');
  res = await post({ room: room1 }, ADMIN, { origin: 'https://evil.example' });
  assert.equal(res.status, 403, 'Origin 목록 밖');
  for (const bad of [{}, { room: '' }, { sub: 5 }, { room: null, sub: null }]) {
    res = await post(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  res = await api(server, '/admin/disconnect', { method: 'POST', token: ADMIN, body: '{x' });
  assert.equal(res.status, 400);
  res = await api(server, '/admin/disconnect', { token: ADMIN });
  assert.equal(res.status, 405);

  // 방 단위: room1 의 둘만
  const a = await client(server, room1, 'A', { token: tok({ sub: 'a' }) });
  const b = await client(server, room1, 'B', { token: tok({ sub: 'b' }) });
  const c = await client(server, room2, 'C', { token: tok({ sub: 'a' }) });
  for (const x of [a, b, c]) await x.until('welcome');
  res = await post({ room: room1 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { disconnected: 2, revoked: null }, '방만 주면 사람을 거두지 않는다(10단계 R4)');
  for (const x of [a, b]) {
    assert.deepEqual(await x.until('unauthorized'), { type: 'unauthorized', reason: 'revoked' });
    assert.equal(await x.closed, 4401);
  }
  assert.ok(c.open(), '다른 방은 그대로');
  // sub 단위: 방을 가리지 않음
  const a2 = await client(server, room1, 'A2', { token: tok({ sub: 'a' }) });
  const d = await client(server, room1, 'D', { token: tok({ sub: 'd' }) });
  await a2.until('welcome');
  await d.until('welcome');
  res = await post({ sub: 'a' });
  const bySub = await res.json();
  assert.equal(bySub.disconnected, 2);
  assert.equal(bySub.revoked?.sub, 'a', 'sub 를 주면 끊은 토큰의 exp + 허용 오차까지 거둔다(10단계 R4 — revoke.test.mjs)');
  assert.equal(typeof bySub.revoked?.until, 'number');
  for (const x of [a2, c]) assert.deepEqual(await x.until('unauthorized'), { type: 'unauthorized', reason: 'revoked' });
  assert.ok(d.open());
  // 방과 sub 를 함께 주면 둘 다 맞는 것만
  res = await post({ room: room2, sub: 'd' });
  assert.deepEqual(await res.json(), { disconnected: 0, revoked: null }, '끊은 연결도 until 도 없으면 거두지 않는다');
  await d.close();
});

test('관리 키를 정하지 않은 서버는 관리 API 를 받지 않는다(401), 서버를 띄운 쪽은 disconnect() 로 끊는다', async () => {
  const server = await serve({ auth: hs256Auth(SECRET), adminKey: null });
  const room = await makeRoom(server, tok({ scope: 'create' }));
  const res = await api(server, '/admin/disconnect', { method: 'POST', token: ADMIN, body: JSON.stringify({ room }) });
  assert.equal(res.status, 401);
  // 초대 토큰(이름 없음, sub 에 연결마다 꼬리)도 확인한 sub(invite)로 끊는다
  const a = await client(server, room, 'A', { token: tok({ sub: 'invite', name: undefined }) });
  const wa = await a.until('welcome');
  assert.match(wa.user.sub, /^invite~[0-9a-f]{8}$/);
  assert.equal(server.disconnect({ sub: 'invite' }), 1);
  assert.deepEqual(await a.until('unauthorized'), { type: 'unauthorized', reason: 'revoked' });
  await a.closed;
});
