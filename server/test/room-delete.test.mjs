// 9단계 P6 방 지우기·보존 기한. DELETE /rooms/{room} 과 받아 간 뒤 지우기(POST /admin/rooms/{room}/taken {seq})는 관리 키만
// 받는다(사용자 토큰은 create 권한이어도 아니다). 지우면 열린 연결은 no-room 으로 끊기고 저장 폴더가 통째로 사라지며, 같은
// 이름으로 다시 만들면 옛 기록이 섞이지 않은 새 방이다. 보존 기한(COLLAB_RETENTION_DAYS)은 메모리에 없는 방 중 마지막 활동
// (meta.lastActive·savedAt)이 기한 전인 것만 지운다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const BASE = (() => { const d = new wasm.HwpDocument(RAW); const b = Buffer.from(d.collabExportState()).toString('base64'); d.free(); return b; })();
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const ADMIN = randomBytes(32).toString('base64url');
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const createToken = () => auth.issue({ sub: 'maker', room: '*', scope: 'create', exp: now() + 600 });

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p6-')); dirs.push(d); return d; };

async function serve(opts) {
  const s = startServer({ port: 0, log: () => {}, delayMs: 0, ...opts });
  await s.ready;
  return s;
}
const api = (server, pathname, { method = 'GET', token, body } = {}) => fetch(`http://127.0.0.1:${server.port}${pathname}`, {
  method, body, headers: token ? { authorization: `Bearer ${token}` } : {},
});

/** 메시지를 줄 세워 받는 시험 클라이언트(hello 는 바로 보낸다) */
async function client(server, room, clientId, token) {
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
    closed,
    send: (msg) => ws.send(JSON.stringify(msg)),
    until: async (type, ms = 15_000) => {
      for (;;) {
        const m = queue.length ? queue.shift() : await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${clientId}: ${type} 없음`)), ms);
          waiters.push((x) => { clearTimeout(timer); resolve(x); });
        });
        if (m.type === type) return m;
      }
    },
    close: () => new Promise((r) => { if (ws.readyState === ws.CLOSED) return r(); ws.once('close', r); ws.close(); }),
  };
  c.send({ type: 'hello', room, clientId, name: clientId, engine: ENGINE_FINGERPRINT, ...(token ? { token } : {}) });
  return c;
}

test('DELETE /rooms/{room}: 관리 키만 — 열린 연결은 no-room 으로 끊고 저장 폴더를 지운다, 없는 방은 404', async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  const server = await serve({ auth, adminKey: ADMIN, store });
  try {
    const created = await (await api(server, '/rooms', { method: 'POST', token: createToken(), body: RAW })).json();
    const { room } = created;
    const a = await client(server, room, 'A', created.invite.edit);
    await a.until('welcome');
    assert.ok(existsSync(store.dir(room)));
    // 사용자 토큰은 create 권한이어도 받지 않는다
    assert.equal((await api(server, `/rooms/${room}`, { method: 'DELETE' })).status, 401);
    const user = await api(server, `/rooms/${room}`, { method: 'DELETE', token: createToken() });
    assert.equal(user.status, 401);
    assert.equal((await user.json()).reason, 'invalid');
    assert.equal((await api(server, `/rooms/${room}`, { method: 'GET', token: ADMIN })).status, 405);
    assert.ok(existsSync(store.dir(room)), '거절한 요청은 아무것도 지우지 않았다');
    const res = await api(server, `/rooms/${room}`, { method: 'DELETE', token: ADMIN });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { room, deleted: true, disconnected: 1 });
    assert.equal((await a.until('unauthorized')).reason, 'no-room');
    assert.equal(await a.closed, 4401);
    assert.ok(!existsSync(store.dir(room)), '저장 폴더가 사라졌다');
    assert.equal(server.rooms.has(room), false);
    assert.equal((await api(server, `/rooms/${room}/document`, { token: created.invite.view })).status, 404);
    assert.equal((await api(server, `/rooms/${room}`, { method: 'DELETE', token: ADMIN })).status, 404);
    // 지운 방에는 다시 들어갈 수 없다(인증을 켜면 방은 서버가 만든다)
    const late = await client(server, room, 'L', created.invite.edit);
    assert.equal((await late.until('unauthorized')).reason, 'no-room');
  } finally {
    await server.close();
  }
  // 관리 키를 정하지 않은 서버는 늘 거절한다
  const closedServer = await serve({ auth, store: new LocalDocStore(tempDir()) });
  try {
    assert.equal((await api(closedServer, '/rooms/x', { method: 'DELETE', token: ADMIN })).status, 401);
  } finally {
    await closedServer.close();
  }
});

test('받아 간 뒤 지우기: seq 가 없으면 400, 그 뒤로 편집이 있으면 409 changed, 같으면 지움 — 메모리에 없는 방도', async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  let server = await serve({ auth, adminKey: ADMIN, store });
  let room;
  try {
    const created = await (await api(server, '/rooms', { method: 'POST', token: createToken(), body: RAW })).json();
    room = created.room;
    const a = await client(server, room, 'A', created.invite.edit);
    await a.until('welcome');
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '받아 감'] }] });
    assert.equal((await a.until('ops')).seq, 1);
    const taken = (body, token = ADMIN) => api(server, `/admin/rooms/${room}/taken`, { method: 'POST', token, body: JSON.stringify(body) });
    assert.equal((await taken({})).status, 400, 'seq 없이는 지우지 않는다');
    assert.equal((await taken({ seq: '1' })).status, 400);
    assert.equal((await taken({ seq: 1 }, createToken())).status, 401, '사용자 토큰은 받지 않는다');
    const stale = await taken({ seq: 0 });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: 'changed', message: '받아 간 판(seq 0) 뒤로 편집이 있어(지금 seq 1) 지우지 않았다', seq: 1 });
    assert.ok(existsSync(store.dir(room)));
    await a.close();
  } finally {
    await server.close();
  }
  // 서버를 다시 띄우면 방은 메모리에 없다 — 저장소에서 열어 seq 를 보고 지운다
  server = await serve({ auth, adminKey: ADMIN, store });
  try {
    const res = await api(server, `/admin/rooms/${room}/taken`, { method: 'POST', token: ADMIN, body: JSON.stringify({ seq: 1 }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { room, seq: 1, deleted: true, disconnected: 0 });
    assert.ok(!existsSync(store.dir(room)));
    assert.equal((await api(server, `/admin/rooms/${room}/taken`, { method: 'POST', token: ADMIN, body: JSON.stringify({ seq: 1 }) })).status, 404);
  } finally {
    await server.close();
  }
});

test('지운 뒤 같은 이름으로 다시 만들면 새 방이다(옛 기록·저장본이 섞이지 않는다)', async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  const server = await serve({ store, adminKey: ADMIN });
  try {
    const name = 'same-name';
    const a = await client(server, name, 'A');
    assert.equal((await a.until('welcome')).base, null);
    a.send({ type: 'base', data: BASE });
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '옛 글'] }] });
    assert.equal((await a.until('ops')).seq, 1);
    await server.saveDoc(name);
    assert.equal((await server.deleteRoom(name)).deleted, true);
    assert.equal((await a.until('unauthorized')).reason, 'no-room');
    const b = await client(server, name, 'B');
    const w = await b.until('welcome');
    assert.equal(w.base, null, '새 방 — 첫 참여자가 base 를 올린다');
    assert.equal(w.seq, 0);
    assert.deepEqual(w.log, []);
    b.send({ type: 'base', data: BASE });
    const c = await client(server, name, 'C');
    const wc = await c.until('welcome');
    assert.equal(wc.seq, 0);
    assert.deepEqual(wc.log, [], '옛 기록이 없다');
    const meta = JSON.parse(readFileSync(path.join(store.dir(name), 'meta.json'), 'utf8'));
    assert.equal(meta.docSeq ?? null, null, '옛 저장본도 없다');
    assert.equal(meta.generation, 0);
    await b.close();
    await c.close();
  } finally {
    await server.close();
  }
});

test('보존 기한: 메모리에 없고 마지막 활동이 기한 전인 방만 지운다 — 열린 방·최근 방은 그대로, 다시 띄운 직후에는 meta 기준', async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  let server = await serve({ auth, store });
  const rooms = [];
  try {
    for (let i = 0; i < 3; i += 1) rooms.push((await (await api(server, '/rooms', { method: 'POST', token: createToken(), body: RAW })).json()));
  } finally {
    await server.close(); // 닫을 때 마지막 활동 시각을 남긴다
  }
  const setLast = (room, iso) => {
    const file = path.join(store.dir(room), 'meta.json');
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(meta.lastActive, '서버를 닫을 때 lastActive 를 남겼다');
    writeFileSync(file, JSON.stringify({ ...meta, lastActive: iso }));
  };
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  setLast(rooms[0].room, old);
  setLast(rooms[1].room, old);
  // 다시 띄우면 뜰 때 한 번 훑는다(listen 뒤에서). 지우기를 느리게 한 저장소로 — 뜰 때의 훑기가 아직 지우는 중에 시험이
  // 부른 훑기가 겹치게(9단계 Q9 첫 CI 실행의 실패: 뒤의 훑기가 지우는 중인 방을 건너뛰고 먼저 끝났다). 훑기는 한 번에 하나씩
  // 돌고 부른 쪽은 앞 훑기까지 끝난 뒤에 답을 받는다
  // 첫 지우기(뜰 때의 훑기가 맨 먼저 지우는 방 — 디렉터리 차례는 OS 마다 다르다)만 늦춘다
  let removes = 0;
  let removing;
  const firstRemoving = new Promise((r) => { removing = r; });
  const slow = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
    remove: async (room) => { if (removes++ === 0) { removing(); await sleep(400); } return store.remove(room); },
  });
  server = await serve({ auth, store: slow, retentionDays: 30 });
  try {
    await firstRemoving; // 뜰 때의 훑기가 첫 방을 지우는 중에
    await server.sweepRetention();
    assert.ok(!existsSync(store.dir(rooms[0].room)), '오래 빈 방은 지웠다');
    assert.ok(existsSync(store.dir(rooms[2].room)), '최근 방은 그대로');
    assert.ok(!existsSync(store.dir(rooms[1].room)), '[1] 도 오래 비었다 — 뜰 때 지웠다');
    // 열린 방은 마지막 활동이 오래여도 지우지 않는다
    const a = await client(server, rooms[2].room, 'A', rooms[2].invite.edit);
    await a.until('welcome');
    setLast(rooms[2].room, old);
    assert.deepEqual(await server.sweepRetention(), []);
    assert.ok(existsSync(store.dir(rooms[2].room)), '열린 방은 그대로');
    await a.close();
  } finally {
    await server.close();
  }
  assert.throws(() => startServer({ port: 0, log: () => {}, store, retentionDays: 0 }), /COLLAB_RETENTION_DAYS/);
});

test('운영 꼴: 저장소를 쓰는데 보존 기한이 없으면 시작 경고(필수는 아님)', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], roundtripMode: 'block', canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', hasRoundtripCheck: () => true, embedOrigins: ['none'] };
  const none = checkProfile({ ...base, stored: true });
  assert.deepEqual(none.errors, []);
  assert.ok(none.warnings.some((w) => /보존 기한 없음/.test(w)), JSON.stringify(none.warnings));
  assert.ok(!checkProfile({ ...base, stored: true, retentionDays: 30 }).warnings.some((w) => /보존 기한/.test(w)));
  assert.ok(!checkProfile({ ...base, stored: false }).warnings.some((w) => /보존 기한/.test(w)), '저장소가 없으면 지울 것도 없다');
  assert.ok(!checkProfile({ ...base, profile: 'development', stored: true }).warnings.some((w) => /보존 기한/.test(w)), '개발 꼴에서는 알리지 않는다');
});
