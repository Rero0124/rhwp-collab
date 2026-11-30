// 11단계 S1 왕복 점검 워커 상한: 방 만들기마다 뜨는 왕복 점검 워커를 동시에 COLLAB_ROUNDTRIP_WORKERS 의 실행 상한까지만 돌리고,
// 넘으면 차례대로 기다리게 하고, 기다림 상한도 차면 POST /rooms 를 503 busy(Retry-After)로 돌려보낸다. 표는 문서를 열기 전에
// 받으므로 붐비면 문서를 열지도 않는다. warn 모드는 방을 만든 뒤 뒤에서 도는 점검이 표를 쥔다.
// 오래 걸리는 점검은 업스트림 samples 의 큰 문서(편람)로 만든다 — 시간 상한을 짧게 둬 시험이 오래 걸리지 않게 한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startServer } from '../server.mjs';
import { hs256Auth } from '../auth.mjs';
import { CheckSlots, parseRoundtripWorkers } from '../check-slots.mjs';

const SMALL = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const BIG = readFileSync(new URL('../../upstream/rhwp/samples/2025 행정업무운영 편람(최종).hwp', import.meta.url));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'), { strict: true });
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withServer(opts, fn) {
  const lines = [];
  const server = startServer({ port: 0, delayMs: 0, log: (m) => lines.push(String(m)), auth, ...opts });
  await server.ready;
  try { return await fn(server, `http://127.0.0.1:${server.port}`, lines); } finally { await server.close(); }
}
const post = async (base, body) => {
  const t0 = Date.now();
  const res = await fetch(`${base}/rooms`, { method: 'POST', body, headers: { authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` } });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json(), ms: Date.now() - t0, at: Date.now() };
};

test('설정: "실행[,기다림]" — 기다림을 주지 않으면 실행의 네 배, 범위 밖·꼴이 틀리면 시작 거절 / 꼴마다 기본(운영 2, 개발 4)', async () => {
  assert.deepEqual(parseRoundtripWorkers('2'), { workers: 2, queue: 8 });
  assert.deepEqual(parseRoundtripWorkers(' 3 , 0 '), { workers: 3, queue: 0 });
  for (const bad of ['0', '65', 'x', '2,-1', '2,1025', '', '1.5']) assert.throws(() => parseRoundtripWorkers(bad), /COLLAB_ROUNDTRIP_WORKERS/, bad);
  await withServer({ canonical: false }, async (server) => { assert.deepEqual(server.roundtripSlots(), { workers: 4, queue: 16, running: 0, waiting: 0 }); });
  await withServer({ profile: 'production', allowedOrigins: ['https://x.example'], embedOrigins: ['none'] }, async (server) => {
    assert.deepEqual(server.roundtripSlots(), { workers: 2, queue: 8, running: 0, waiting: 0 });
  });
  await withServer({ canonical: false, roundtripWorkers: '3,1' }, async (server) => { assert.deepEqual(server.roundtripSlots(), { workers: 3, queue: 1, running: 0, waiting: 0 }); });
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, roundtripWorkers: '0' }), /COLLAB_ROUNDTRIP_WORKERS/);
});

test('표: 실행 상한까지 바로, 넘으면 차례대로 기다림, 기다리던 표를 그만두면 다음 차례로, 가득하면 null', async () => {
  const slots = new CheckSlots({ workers: 1, queue: 2 });
  const a = slots.reserve();
  const b = slots.reserve();
  const c = slots.reserve();
  assert.equal(slots.reserve(), null, '실행 1 + 기다림 2');
  assert.equal(slots.full, true);
  const order = [];
  await a.start(); order.push('a');
  const bTurn = b.start().then(() => order.push('b'));
  const cTurn = c.start().then(() => order.push('c'));
  assert.deepEqual(slots.stats(), { workers: 1, queue: 2, running: 1, waiting: 2 });
  b.release(); // 기다리던 b 를 그만둔다 — 차례가 오면 건너뛴다
  a.release();
  await cTurn;
  assert.deepEqual(order, ['a', 'c']);
  assert.deepEqual(slots.stats(), { workers: 1, queue: 2, running: 1, waiting: 0 });
  c.release();
  c.release(); // 두 번 불러도 한 번
  assert.deepEqual(slots.stats(), { workers: 1, queue: 2, running: 0, waiting: 0 });
  void bTurn;
});

test('block: 실행 1·기다림 0 이면 한꺼번에 온 둘 가운데 하나는 503 busy(Retry-After), 점검이 끝나면 다시 받는다', async () => {
  await withServer({ roundtripMode: 'block', roundtripWorkers: '1,0', roundtripTimeoutMs: 3000 }, async (server, base, lines) => {
    const got = await Promise.all([post(base, BIG), post(base, BIG)]);
    const busy = got.filter((r) => r.status === 503);
    assert.equal(busy.length, 1, JSON.stringify(got.map((r) => r.status)));
    assert.equal(busy[0].body.error, 'busy');
    assert.equal(busy[0].retryAfter, '3', '점검 시간 상한(초)');
    assert.equal(busy[0].body.retryAfter, 3);
    assert.ok(lines.some((l) => l.includes('왕복 점검이 붐벼')), lines.join('\n'));
    assert.deepEqual(server.roundtripSlots(), { workers: 1, queue: 0, running: 0, waiting: 0 }, '끝나면 표를 돌려준다');
    assert.notEqual((await post(base, SMALL)).status, 503);
  });
});

test('block: 실행 1·기다림 1 이면 한꺼번에 온 셋 가운데 둘째는 차례를 기다려 첫째 뒤에 끝나고, 셋째는 503', async () => {
  await withServer({ roundtripMode: 'block', roundtripWorkers: '1,1', roundtripTimeoutMs: 3000 }, async (server, base, lines) => {
    const got = await Promise.all([post(base, BIG), post(base, BIG), post(base, BIG)]);
    const statuses = got.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 503).length, 1, JSON.stringify(statuses));
    const done = got.filter((r) => r.status !== 503).sort((x, y) => x.at - y.at);
    assert.equal(done.length, 2, '기다림 안이면 돌려보내지 않는다');
    assert.ok(lines.some((l) => l.includes('왕복 점검 차례를 기다림')), lines.join('\n'));
    // 점검이 하나씩 돌았다 — 로그의 점검 끝 줄이 겹치지 않고 차례대로
    assert.ok(done[1].ms >= done[0].ms, '기다린 쪽이 더 오래 걸렸다');
    assert.deepEqual(server.roundtripSlots(), { workers: 1, queue: 1, running: 0, waiting: 0 });
  });
});

test('warn: 방은 먼저 만들고 뒤의 점검이 표를 쥔다 — 그동안 온 방 만들기는 503, 점검이 끝나면 받는다 / off 는 표를 쓰지 않는다', async () => {
  await withServer({ roundtripMode: 'warn', roundtripWorkers: '1,0', roundtripTimeoutMs: 3000 }, async (server, base) => {
    const first = await post(base, BIG);
    assert.equal(first.status, 201);
    assert.deepEqual(first.body.roundtrip, { pending: true });
    const busy = await post(base, SMALL);
    assert.equal(busy.status, 503, '뒤에서 도는 점검이 표를 쥐고 있다');
    await server.settle(first.body.room);
    assert.deepEqual(server.roundtripSlots(), { workers: 1, queue: 0, running: 0, waiting: 0 });
    assert.equal((await post(base, SMALL)).status, 201);
  });
  await withServer({ roundtripMode: 'off', roundtripWorkers: '1,0' }, async (server, base) => {
    const [a, b] = await Promise.all([post(base, SMALL), post(base, SMALL)]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.deepEqual(server.roundtripSlots(), { workers: 1, queue: 0, running: 0, waiting: 0 });
  });
});
