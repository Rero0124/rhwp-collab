// 12단계 T3 공개 데모 꼴(COLLAB_DEMO=1, server/demo.mjs). 데모 끝점(POST /demo/rooms 견본·/demo/upload 내 파일)으로 방을 만들고
// 링크(편집 둘 — 다른 이름, 보기 하나)를 받는다. 견본 문서는 이 저장소가 만든 것(scripts/make-demo-samples.mjs)이고 운영 꼴 기본의
// 왕복 점검(block)을 통과해야 한다. 묶음: 동시 방 수(503 demo-full), 올리는 크기(413), 주소마다 방 만들기(429), 방마다 참여자(limited
// room). 방 수명(가짜 시계): 비고 idle 이 지나면, 만든 지 maxAge 가 지나면 지우고 들어와 있는 사람은 no-room 으로 끝난다. 데이터 폴더를
// 쓰지 않고(주면 시작 거절), welcome 에 데모 표시가 실리며, 데모 꼴 밖에서는 /demo 끝점이 없다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { checkProfile } from '../profile.mjs';
import { DEMO_DEFAULTS, DEMO_EDIT_NAMES, DEMO_SAMPLES, DEMO_VIEW_NAME, demoConfig, demoFromEnv } from '../demo.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const SAMPLE_HWP = readFileSync(new URL('../demo/samples/field-trip.hwp', import.meta.url));

/** 가짜 시계 — 방 수명·주소마다 창이 이것으로 잰다(토큰의 exp 는 실제 시계) */
function fakeClock() {
  const c = { t: Date.UTC(2027, 2, 2, 9, 0, 0), now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
}

/** 데모 꼴 서버(훑기 타이머는 시험 동안 돌지 않게 길게 — 시험이 sweepDemo 를 부른다) */
async function serveDemo(demo = {}, opts = {}) {
  const clock = demo.clock ?? fakeClock().now;
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, demo: { sweepMs: 3_600_000, ...demo, clock }, ...opts });
  await server.ready;
  return server;
}
const url = (server, p) => `http://127.0.0.1:${server.port}${p}`;
const post = (server, p, body, headers = {}) => fetch(url(server, p), {
  method: 'POST', body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  headers: { 'content-type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'application/octet-stream', ...headers },
});
const sample = (server, id = 'school-duties', headers = {}) => post(server, '/demo/rooms', { sample: id }, headers);
/** 상대 링크(/?collab#token=…&room=…&name=…) → 조각의 값들 */
const fragment = (link) => Object.fromEntries(new URLSearchParams(new URL(link, 'http://x').hash.slice(1)));
const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

/** 메시지를 줄 세워 받는 시험 클라이언트(hello 는 바로 보낸다) */
async function client(server, link) {
  const { token, room, name } = fragment(link);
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
  ws.send(JSON.stringify({ type: 'hello', room, clientId: `${name}-${Math.random().toString(36).slice(2, 8)}`, name, engine: ENGINE_FINGERPRINT, token }));
  return {
    closed,
    until: async (type, ms = 15_000) => {
      for (;;) {
        const m = queue.length ? queue.shift() : await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${name}: ${type} 없음`)), ms);
          waiters.push((x) => { clearTimeout(timer); resolve(x); });
        });
        if (m.type === type) return m;
      }
    },
    close: () => { if (ws.readyState !== ws.CLOSED) ws.close(); return closed; },
  };
}

test('설정: COLLAB_DEMO=1 과 COLLAB_DEMO_* → 데모 설정(기간은 30m·3h), 틀리면 시작 거부, 0·없음은 꺼짐', () => {
  assert.equal(demoFromEnv({}), null);
  assert.equal(demoFromEnv({ COLLAB_DEMO: '0' }), null);
  assert.throws(() => demoFromEnv({ COLLAB_DEMO: 'yes' }), /COLLAB_DEMO 는 1 \| 0/);
  const d = demoFromEnv({ COLLAB_DEMO: '1', COLLAB_DEMO_ROOM_IDLE: '5m', COLLAB_DEMO_ROOM_MAX_AGE: '2h', COLLAB_DEMO_MAX_ROOMS: '7', COLLAB_DEMO_MAX_UPLOAD_BYTES: '1000', COLLAB_DEMO_CREATE_LIMIT: '3', COLLAB_DEMO_CREATE_WINDOW: '15m', COLLAB_DEMO_MAX_PARTICIPANTS: '4' });
  assert.deepEqual({ ...d }, { ...DEMO_DEFAULTS, idleMs: 300_000, maxAgeMs: 7_200_000, maxRooms: 7, maxUploadBytes: 1000, createLimit: 3, createWindowMs: 900_000, maxParticipants: 4 });
  assert.deepEqual({ ...demoFromEnv({ COLLAB_DEMO: '1' }) }, { ...DEMO_DEFAULTS });
  assert.throws(() => demoConfig({ maxRooms: 0 }), /maxRooms/);
  assert.throws(() => demoFromEnv({ COLLAB_DEMO: '1', COLLAB_DEMO_MAX_PARTICIPANTS: '많이' }), /maxParticipants/);
  // 기본값(설계): 빈 방 10분, 만든 지 3시간, 방 30개, 3MB, 주소마다 10분에 5개, 방마다 10명
  assert.deepEqual([DEMO_DEFAULTS.idleMs, DEMO_DEFAULTS.maxAgeMs, DEMO_DEFAULTS.maxRooms, DEMO_DEFAULTS.maxUploadBytes, DEMO_DEFAULTS.createLimit, DEMO_DEFAULTS.createWindowMs, DEMO_DEFAULTS.maxParticipants],
    [600_000, 10_800_000, 30, 3 * 1024 * 1024, 5, 600_000, 10]);
});

test('운영 꼴 위에 얹는다: 데모는 출처 목록 없이도(같은 출처만) 운영 꼴 검사를 통과하고, 데모가 아니면 그대로 필요하다', () => {
  const auth = { mode: 'hs256', strict: true, issue: () => 't', verify: async () => ({}) };
  const base = { profile: 'production', auth, allowedOrigins: [], roundtripMode: 'block', canonical: true, pkg: '', authRecheckSec: 300, invites: 'off', allowEncrypted: false, host: '0.0.0.0', embedOrigins: ['self'], hasRoundtripCheck: () => true };
  assert.deepEqual(checkProfile({ ...base, demo: true }).errors, []);
  assert.match(checkProfile(base).errors.join('\n'), /COLLAB_ALLOWED_ORIGINS/);
  // 다른 운영 꼴 검사는 데모에도 그대로(끼워 쓰기 출처 목록)
  assert.match(checkProfile({ ...base, demo: true, embedOrigins: [] }).errors.join('\n'), /COLLAB_EMBED_ORIGINS/);
});

test('시작 거절: 데이터 폴더(COLLAB_DATA_DIR·store)를 주면, 개발 꼴이면, 서버가 토큰을 만들 수 없는 확인 방식이면', () => {
  const saved = process.env.COLLAB_DATA_DIR;
  process.env.COLLAB_DATA_DIR = '/nonexistent/collab-demo-data';
  try {
    assert.throws(() => startServer({ port: 0, log: () => {}, demo: true }), /메모리에만.*COLLAB_DATA_DIR/);
  } finally {
    if (saved === undefined) delete process.env.COLLAB_DATA_DIR; else process.env.COLLAB_DATA_DIR = saved;
  }
  assert.throws(() => startServer({ port: 0, log: () => {}, demo: true, store: { load: async () => null } }), /메모리에만/);
  assert.throws(() => startServer({ port: 0, log: () => {}, demo: true, profile: 'development' }), /운영 꼴 위에서만/);
  assert.throws(() => startServer({ port: 0, log: () => {}, demo: true, auth: { mode: 'url', strict: true, verify: async () => ({}) } }), /hs256 이 필요하다/);
  assert.throws(() => startServer({ port: 0, log: () => {}, demo: true, canonical: false }), /정본/);
});

test('견본으로 방 만들기: 링크(편집 둘 — 다른 이름, 보기 하나)와 수명, 견본 둘 다 왕복 점검(block)을 통과', async () => {
  const logs = [];
  const server = await serveDemo({}, { log: (m) => logs.push(m) });
  try {
    assert.equal(server.profile, 'production');
    assert.equal(server.authMode, 'hs256');
    assert.ok(logs.some((l) => l.includes('인증 비밀키를 실행할 때 메모리에서 만들었다')));
    const info = await (await fetch(url(server, '/demo/info'))).json();
    assert.deepEqual(info.samples.map((s) => s.id), DEMO_SAMPLES.map((s) => s.id));
    assert.equal(info.maxUploadBytes, DEMO_DEFAULTS.maxUploadBytes);
    for (const s of DEMO_SAMPLES) {
      const res = await sample(server, s.id);
      const body = await res.json();
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.sample, s.id);
      // 운영 꼴 기본 block: 기다린 점검 결과가 실린다 — 잃음도 배치 경고도 없다
      assert.deepEqual(body.roundtrip, { ok: true, lost: [], irDiff: 0 }, `${s.file} 왕복 점검`);
      assert.equal(body.idleMs, DEMO_DEFAULTS.idleMs);
      assert.equal(Date.parse(body.expiresAt), Date.UTC(2027, 2, 2, 9, 0, 0) + DEMO_DEFAULTS.maxAgeMs);
      assert.equal(body.links.edit.length, 2);
      const edits = body.links.edit.map(fragment);
      const view = fragment(body.links.view);
      assert.deepEqual(edits.map((f) => f.name), [...DEMO_EDIT_NAMES]);
      assert.equal(view.name, DEMO_VIEW_NAME);
      for (const f of [...edits, view]) assert.equal(f.room, body.room);
      assert.ok(body.links.edit.every((l) => l.startsWith('/?collab#')), '같은 출처 상대 링크');
      // 이름 없는 초대 토큰(나눠 쓰는 토큰) — 그 방, 그 권한, 방 수명보다 조금 길게
      const [e, v] = [claims(edits[0].token), claims(view.token)];
      assert.equal(edits[0].token, edits[1].token);
      assert.deepEqual([e.room, e.scope, e.name], [body.room, 'edit', undefined]);
      assert.deepEqual([v.room, v.scope], [body.room, 'view']);
      assert.ok(e.exp - e.iat > DEMO_DEFAULTS.maxAgeMs / 1000);
    }
    assert.equal(server.rooms.size, 2);
    // 만들기 토큰 길은 없다: POST /rooms 404, 업로드 페이지 없음
    assert.equal((await post(server, '/rooms', SAMPLE_HWP)).status, 404);
    assert.equal((await fetch(url(server, '/upload'))).status, 404);
    // 모르는 견본·JSON 아님
    assert.equal((await (await sample(server, 'nope')).json()).error, 'no-sample');
    assert.equal((await (await post(server, '/demo/rooms', 'x{')).json()).error, 'bad-json');
  } finally {
    await server.close();
  }
});

test('첫 화면: / (?collab 없이)와 /demo 는 데모 페이지(인라인 해시 CSP), ?collab 이 붙은 / 는 편집기 쪽, healthz 에 demo', async () => {
  const server = await serveDemo();
  try {
    for (const p of ['/', '/demo']) {
      const res = await fetch(url(server, p));
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /<span class="badge">데모<\/span>/);
      assert.match(html, /github\.com\/Rero0124\/rhwp-collab/);
      assert.match(html, /개인정보/);
      assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href="https?:/, '바깥 스크립트·스타일 없음');
      const policy = res.headers.get('content-security-policy');
      assert.match(policy, /script-src 'sha256-/);
      assert.match(policy, /default-src 'none'/);
      assert.match(policy, /frame-ancestors 'self'/);
    }
    // 편집기 링크(?collab)는 정적 파일(편집기) 쪽으로 간다 — 이 시험은 정적 폴더가 없어 404
    assert.equal((await fetch(url(server, '/?collab'))).status, 404);
    const health = await (await fetch(url(server, '/healthz'))).json();
    assert.equal(health.demo, true);
  } finally {
    await server.close();
  }
});

test('welcome 에 데모 표시(지우는 때·빈 방 수명)가 실린다', async () => {
  const server = await serveDemo();
  try {
    const body = await (await sample(server)).json();
    const a = await client(server, body.links.edit[0]);
    const w = await a.until('welcome');
    assert.ok(w.base, '견본 문서가 기준점');
    assert.deepEqual(w.demo, { expiresAt: body.expiresAt, idleMs: DEMO_DEFAULTS.idleMs });
    assert.equal(w.user.name, DEMO_EDIT_NAMES[0]);
    assert.deepEqual(w.user.scope, ['edit']);
    const v = await client(server, body.links.view);
    const vw = await v.until('welcome');
    assert.deepEqual(vw.demo, w.demo);
    assert.deepEqual(vw.user.scope, ['view']);
    await a.close();
    await v.close();
  } finally {
    await server.close();
  }
});

test('내 파일 올리기: HWP 로 방, 크기 상한을 넘으면 413(본문을 다 받지 않고 답), HWP 가 아니면 415', async () => {
  const server = await serveDemo({ maxUploadBytes: 20_000 });
  try {
    const res = await post(server, '/demo/upload', SAMPLE_HWP);
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.sample, undefined);
    assert.equal(body.links.edit.length, 2);
    const big = await post(server, '/demo/upload', Buffer.alloc(30_000, 1));
    assert.equal(big.status, 413);
    assert.equal((await big.json()).error, 'too-large');
    const notHwp = await post(server, '/demo/upload', Buffer.from('그냥 글'));
    assert.equal(notHwp.status, 415);
    assert.equal((await notHwp.json()).error, 'not-hwp');
    assert.equal(server.rooms.size, 1);
  } finally {
    await server.close();
  }
});

test('주소마다 방 만들기 묶음: 창 안에서 넘으면 429(Retry-After), 다른 주소는 따로, 창이 지나면 다시', async () => {
  const clock = fakeClock();
  const server = await serveDemo({ clock: clock.now, createLimit: 2, createWindowMs: 600_000, maxRooms: 10 }, { limits: { trustProxy: 1 } });
  try {
    const from = (ip) => ({ 'x-forwarded-for': ip });
    assert.equal((await sample(server, 'field-trip', from('203.0.113.5'))).status, 201);
    // 실패한 만들기도 센다(점검 워커를 붙잡는 시도)
    assert.equal((await post(server, '/demo/upload', Buffer.from('그냥 글'), from('203.0.113.5'))).status, 415);
    const third = await sample(server, 'field-trip', from('203.0.113.5'));
    assert.equal(third.status, 429);
    const body = await third.json();
    assert.equal(body.error, 'rate-limited');
    assert.equal(third.headers.get('retry-after'), '600');
    assert.equal((await sample(server, 'field-trip', from('198.51.100.7'))).status, 201, '다른 주소');
    clock.advance(600_001);
    assert.equal((await sample(server, 'field-trip', from('203.0.113.5'))).status, 201, '창이 지난 뒤');
  } finally {
    await server.close();
  }
});

test('동시 방 수 묶음: 차면 503 demo-full, 방이 지워지면 다시 만든다', async () => {
  const clock = fakeClock();
  const server = await serveDemo({ clock: clock.now, maxRooms: 1 });
  try {
    assert.equal((await sample(server, 'field-trip')).status, 201);
    const full = await sample(server, 'field-trip');
    assert.equal(full.status, 503);
    assert.equal((await full.json()).error, 'demo-full');
    assert.ok(Number(full.headers.get('retry-after')) > 0);
    clock.advance(DEMO_DEFAULTS.idleMs);
    assert.equal((await server.sweepDemo()).length, 1);
    assert.equal((await sample(server, 'field-trip')).status, 201);
  } finally {
    await server.close();
  }
});

test('방마다 참여자 묶음: 넘으면 limited(connections, room) 뒤 4429 로 닫고, 하나가 나가면 다시 받는다', async () => {
  const server = await serveDemo({ maxParticipants: 2 });
  try {
    const body = await (await sample(server, 'field-trip')).json();
    const a = await client(server, body.links.edit[0]);
    await a.until('welcome');
    const b = await client(server, body.links.edit[1]);
    await b.until('welcome');
    const c = await client(server, body.links.view);
    assert.deepEqual(await c.until('limited'), { type: 'limited', what: 'connections', scope: 'room', retryAfterMs: 30_000 });
    assert.equal(await c.closed, 4429);
    await a.close();
    await new Promise((r) => setTimeout(r, 50));
    const d = await client(server, body.links.view);
    await d.until('welcome');
    await b.close();
    await d.close();
  } finally {
    await server.close();
  }
});

test('방 수명(가짜 시계): 빈 방은 idle 뒤 지우고(들어온 동안은 재지 않음), 만든 지 maxAge 가 지나면 들어와 있어도 지워 no-room 으로 끝낸다', async () => {
  const clock = fakeClock();
  const server = await serveDemo({ clock: clock.now, idleMs: 600_000, maxAgeMs: 3 * 3_600_000 });
  try {
    // 아무도 들어오지 않은 방: 만든 때부터 잰다
    const lonely = (await (await sample(server, 'field-trip')).json()).room;
    clock.advance(599_000);
    assert.deepEqual(await server.sweepDemo(), []);
    clock.advance(1_000);
    assert.deepEqual(await server.sweepDemo(), [lonely]);
    assert.equal(server.rooms.has(lonely), false);

    // 들어와 있는 동안은 빈 방 수명을 재지 않고, 나간 때부터 다시 잰다
    const body = await (await sample(server, 'field-trip')).json();
    const a = await client(server, body.links.edit[0]);
    await a.until('welcome');
    clock.advance(3_600_000);
    assert.deepEqual(await server.sweepDemo(), []);
    await a.close();
    await new Promise((r) => setTimeout(r, 50));
    clock.advance(599_000);
    assert.deepEqual(await server.sweepDemo(), []);
    clock.advance(1_000);
    assert.deepEqual(await server.sweepDemo(), [body.room]);

    // 만든 지 maxAge: 들어와 있어도 지운다 — 들어와 있던 사람은 unauthorized no-room(편집기: "방이 없습니다…")
    const old = await (await sample(server, 'field-trip')).json();
    const b = await client(server, old.links.edit[1]);
    await b.until('welcome');
    clock.advance(3 * 3_600_000 - 1);
    assert.deepEqual(await server.sweepDemo(), []);
    clock.advance(1);
    assert.deepEqual(await server.sweepDemo(), [old.room]);
    assert.deepEqual(await b.until('unauthorized'), { type: 'unauthorized', reason: 'no-room' });
    assert.equal(await b.closed, 4401);
    // 지운 방의 링크로 다시 들어오면 no-room
    const again = await client(server, old.links.edit[0]);
    assert.deepEqual(await again.until('unauthorized'), { type: 'unauthorized', reason: 'no-room' });
    assert.equal(server.rooms.size, 0);
  } finally {
    await server.close();
  }
});

test('데모 꼴 밖에서는 /demo 끝점·첫 화면이 없다', async () => {
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, demo: null, canonical: false });
  await server.ready;
  try {
    assert.equal(server.demo, null);
    assert.equal((await fetch(url(server, '/demo'))).status, 404);
    assert.equal((await fetch(url(server, '/demo/info'))).status, 404);
    assert.equal((await fetch(url(server, '/'))).status, 404);
    const res = await post(server, '/demo/rooms', { sample: 'school-duties' });
    assert.notEqual(res.status, 201);
    assert.equal((await post(server, '/demo/upload', SAMPLE_HWP)).status === 201, false);
    const health = await (await fetch(url(server, '/healthz'))).json();
    assert.equal(health.demo, undefined);
    assert.equal(server.rooms.size, 0);
  } finally {
    await server.close();
  }
});
