// 9단계 Q1 저장 알림(웹훅). 시험 안의 받는 서버(127.0.0.1)로 알림을 받아 본다: 쉼(idle)·모두 나감(empty)·세대 넘김
// (generation)·지움(deleted) 의 내용(방·seq·sha256·형식·잃음 수, 문서 내용 없음), HMAC 서명, 내려받은 파일의 sha256 이 알림과
// 같음, 실패하면 다시 보내고 그래도 안 되면 그만둠, 알림이 막혀도 편집은 기다리지 않음, 설정 검사.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';
import { webhookFromEnv, signWebhook } from '../webhook.mjs';
import { unzipEntries, zipEntries } from './support/hwp-forge.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const PICTURE = readFileSync(new URL('../../upstream/rhwp/samples/issue5595_rotated_picture_topbottom.hwpx', import.meta.url));
const MISSING_IMAGE = zipEntries(unzipEntries(PICTURE).filter(([n]) => n !== 'BinData/image1.png'));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const ADMIN = randomBytes(32).toString('base64url');
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);
const createToken = () => auth.issue({ sub: 'maker', room: '*', scope: 'create', exp: now() + 600 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q1-')); dirs.push(d); return d; };

/** 받는 서버: 들어온 알림을 모은다. answer(n) 이 n 번째 요청의 상태(와 늦추기)를 정한다 */
async function receiver(answer = () => ({ status: 200 })) {
  const got = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      got.push({ headers: req.headers, body, json: JSON.parse(body) });
      const a = answer(n++);
      if (a.delayMs) await sleep(a.delayMs);
      res.writeHead(a.status).end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${srv.address().port}/hook`, close: () => new Promise((r) => srv.close(r)) };
}

const verify = (h, body) => {
  const want = Buffer.from(`sha256=${createHmac('sha256', SECRET).update(`${h['x-collab-timestamp']}.${body}`).digest('hex')}`);
  const sig = Buffer.from(String(h['x-collab-signature']));
  return sig.length === want.length && timingSafeEqual(sig, want);
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
const api = (server, pathname, { method = 'GET', token, body } = {}) => fetch(`http://127.0.0.1:${server.port}${pathname}`, { method, body, headers: token ? { authorization: `Bearer ${token}` } : {} });

async function client(server, room, clientId, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => { const m = JSON.parse(data.toString()); const w = waiters.shift(); if (w) w(m); else queue.push(m); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const c = {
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
const waitFor = async (cond, ms = 15_000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error('기다림 시간 초과'); await sleep(20); }
};

test('쉼·모두 나감·세대 넘김·지움을 서명해 알리고, 내려받은 파일의 sha256 이 알림과 같다(문서 내용은 싣지 않는다)', async () => {
  const hook = await receiver();
  const store = new LocalDocStore(tempDir());
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, auth, adminKey: ADMIN, store, docSaveIdleMs: 100, generationIdleMs: 300, webhook: { url: hook.url, secret: SECRET, backoffMs: [50] } });
  await server.ready;
  try {
    const created = await (await api(server, '/rooms', { method: 'POST', token: createToken(), body: RAW })).json();
    const { room } = created;
    const a = await client(server, room, 'A', created.invite.edit);
    await a.until('welcome');
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '알림'] }] });
    assert.equal((await a.until('ops')).seq, 1);
    await waitFor(() => hook.got.some((g) => g.json.reason === 'idle'));
    const idle = hook.got.find((g) => g.json.reason === 'idle');
    assert.ok(verify(idle.headers, idle.body), '서명이 맞다');
    assert.equal(idle.headers['x-collab-delivery'], idle.json.id);
    assert.equal(idle.headers['content-type'], 'application/json');
    const { id, at, sha256, ...rest } = idle.json;
    assert.deepEqual(rest, { type: 'document', reason: 'idle', room, seq: 1, generation: 0, format: 'hwp', bytes: rest.bytes, contentLoss: 0 });
    assert.ok(Number.isInteger(rest.bytes) && rest.bytes > 1000);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    assert.ok(!/알림/.test(idle.body), '문서 내용(넣은 글)은 싣지 않는다');
    // 내려받기: 같은 파일
    const dl = await api(server, `/rooms/${room}/document`, { token: created.invite.view });
    assert.equal(dl.headers.get('x-collab-seq'), '1');
    assert.equal(sha(Buffer.from(await dl.arrayBuffer())), sha256);
    // 모두 나감: 이 seq 는 이미 저장했어도 알린다(같은 sha256)
    await a.close();
    await waitFor(() => hook.got.some((g) => g.json.reason === 'empty'));
    assert.equal(hook.got.find((g) => g.json.reason === 'empty').json.sha256, sha256);
    // 빈 방이 오래되면 세대를 넘긴다 — 같은 seq·같은 파일, 다시 읽은 뒤의 내려받기도 같은 바이트(저장본을 준다)
    await waitFor(() => hook.got.some((g) => g.json.reason === 'generation'));
    const gen = hook.got.find((g) => g.json.reason === 'generation').json;
    assert.equal(gen.seq, 1);
    assert.equal(gen.generation, 1);
    assert.equal(gen.sha256, sha256);
    const again = await api(server, `/rooms/${room}/document`, { token: created.invite.view });
    assert.equal(sha(Buffer.from(await again.arrayBuffer())), sha256, '세대를 넘긴 뒤에도 알린 파일과 같다');
    // 지움: sha256 없이
    assert.equal((await api(server, `/rooms/${room}`, { method: 'DELETE', token: ADMIN })).status, 200);
    await waitFor(() => hook.got.some((g) => g.json.reason === 'deleted'));
    const del = hook.got.find((g) => g.json.reason === 'deleted');
    assert.ok(verify(del.headers, del.body));
    assert.equal(del.json.room, room);
    assert.equal(del.json.sha256, undefined);
    assert.equal(new Set(hook.got.map((g) => g.json.id)).size, hook.got.length, '알림마다 다른 id');
  } finally {
    await server.close();
    await hook.close();
  }
});

test('실패하면 같은 id 로 다시 보내고(서명은 그때 시각으로), 그래도 안 되면 로그만 — 알림이 막혀도 편집은 기다리지 않는다', async () => {
  // 처음 두 번 500, 세 번째 200
  const flaky = await receiver((n) => ({ status: n < 2 ? 500 : 200 }));
  const lines = [];
  const server = startServer({ port: 0, log: (m) => lines.push(m), delayMs: 0, docSaveIdleMs: 50, webhook: { url: flaky.url, secret: SECRET, backoffMs: [30, 30, 30] } });
  await server.ready;
  try {
    const a = await client(server, 'r1', 'A');
    await a.until('welcome');
    a.send({ type: 'base', data: gzipSync(RAW).toString('base64') });
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '가'] }] });
    assert.equal((await a.until('ops')).seq, 1);
    await waitFor(() => flaky.got.length >= 3);
    await server.webhookIdle();
    assert.equal(flaky.got.length, 3);
    assert.equal(new Set(flaky.got.map((g) => g.json.id)).size, 1, '같은 알림');
    assert.ok(flaky.got.every((g) => verify(g.headers, g.body)));
    assert.ok(lines.some((l) => /웹훅 .* 실패\(HTTP 500\)/.test(l)));
    await a.close();
  } finally {
    await server.close();
    await flaky.close();
  }
  // 늘 늦게 답하는(시간 초과) 받는 쪽: 몇 번 보내고 그만둔다 — 그동안 편집은 바로 확정된다
  const slow = await receiver(() => ({ status: 200, delayMs: 1000 }));
  const lines2 = [];
  const server2 = startServer({ port: 0, log: (m) => lines2.push(m), delayMs: 0, docSaveIdleMs: 20, webhook: { url: slow.url, secret: SECRET, timeoutMs: 100, backoffMs: [20] } });
  await server2.ready;
  try {
    const a = await client(server2, 'r2', 'A');
    await a.until('welcome');
    a.send({ type: 'base', data: gzipSync(RAW).toString('base64') });
    for (let i = 1; i <= 3; i += 1) {
      a.send({ type: 'ops', base: i - 1, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, String(i)] }] });
      const t0 = Date.now();
      assert.equal((await a.until('ops')).seq, i);
      assert.ok(Date.now() - t0 < 1000, '편집 확정은 알림을 기다리지 않는다');
      await sleep(60); // 쉼 알림이 나가게
    }
    await server2.webhookIdle();
    assert.ok(lines2.some((l) => /시간 초과\(100ms\)/.test(l)), lines2.join('\n'));
    assert.ok(lines2.some((l) => /보내지 못함\(.*\) — 그만둠/.test(l)));
    await a.close();
  } finally {
    await server2.close();
    await slow.close();
  }
});

test('잃음 보고가 있으면 수를 싣는다 — block 이면 받아 갈 수 없는 판이라 sha256 없이 blocked', async () => {
  for (const mode of ['warn', 'block']) {
    const hook = await receiver();
    const server = startServer({ port: 0, log: () => {}, delayMs: 0, auth, store: new LocalDocStore(tempDir()), contentLossMode: mode, docSaveIdleMs: 50, webhook: { url: hook.url, secret: SECRET } });
    await server.ready;
    try {
      const created = await (await api(server, '/rooms', { method: 'POST', token: createToken(), body: MISSING_IMAGE })).json();
      await server.saveDoc(created.room);
      await waitFor(() => hook.got.length >= 1);
      const ev = hook.got[0].json;
      assert.equal(ev.reason, 'request');
      assert.equal(ev.contentLoss, 1, mode);
      if (mode === 'warn') { assert.match(ev.sha256, /^[0-9a-f]{64}$/); assert.equal(ev.blocked, undefined); } else { assert.equal(ev.sha256, undefined); assert.equal(ev.blocked, true); }
    } finally {
      await server.close();
      await hook.close();
    }
  }
});

test('설정: 주소가 있으면 비밀이 반드시 있고 32바이트 이상·다른 키와 달라야 한다, 서명은 timestamp.본문 의 HMAC', () => {
  assert.equal(webhookFromEnv({}), null);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'http://x.test/h' }), /COLLAB_WEBHOOK_SECRET/);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'http://x.test/h', COLLAB_WEBHOOK_SECRET: 'short' }), /32바이트/);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'ftp://x.test/h', COLLAB_WEBHOOK_SECRET: SECRET }), /http\(s\)/);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'not a url', COLLAB_WEBHOOK_SECRET: SECRET }), /주소가 아니다/);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'http://x.test/h', COLLAB_WEBHOOK_SECRET: SECRET, COLLAB_AUTH_SECRET: SECRET }), /COLLAB_AUTH_SECRET/);
  assert.throws(() => webhookFromEnv({ COLLAB_WEBHOOK_URL: 'http://x.test/h', COLLAB_WEBHOOK_SECRET: ADMIN }, { adminKey: Buffer.from(ADMIN) }), /COLLAB_ADMIN_KEY/);
  const dir = tempDir();
  writeFileSync(path.join(dir, 'secret'), `${SECRET}\n`);
  assert.deepEqual(webhookFromEnv({ COLLAB_WEBHOOK_URL: 'https://x.test/h', COLLAB_WEBHOOK_SECRET_FILE: path.join(dir, 'secret') }), { url: 'https://x.test/h', secret: Buffer.from(SECRET) });
  assert.equal(signWebhook('k', '1', '{}'), createHmac('sha256', 'k').update('1.{}').digest('hex'));
  assert.throws(() => startServer({ port: 0, log: () => {}, webhook: { url: 'http://x.test/h' } }), /url 과 secret/);
});

test('운영 꼴: 저장 알림 주소가 https 가 아니면 경고(이 컴퓨터 안의 주소는 빼고), 개발 꼴은 알리지 않는다', async () => {
  const { checkProfile } = await import('../profile.mjs');
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], roundtripMode: 'block', canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', hasRoundtripCheck: () => true };
  const warns = (o) => checkProfile({ ...base, ...o }).warnings.filter((w) => /저장 알림/.test(w));
  assert.equal(warns({ webhookUrl: 'http://hooks.example/collab' }).length, 1);
  assert.equal(warns({ webhookUrl: 'https://hooks.example/collab' }).length, 0);
  assert.equal(warns({ webhookUrl: 'http://127.0.0.1:9000/h' }).length, 0);
  assert.equal(warns({ webhookUrl: 'http://[::1]:9000/h' }).length, 0);
  assert.equal(warns({ profile: 'development', webhookUrl: 'http://hooks.example/collab' }).length, 0);
});
