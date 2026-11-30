// 10단계 R10 잃음 보고로 저장이 막힐 때의 방 알림: COLLAB_CONTENT_LOSS=block 으로 사용자 저장본을 쓰지 않으면 그때 방에 있는
// 참여자에게 `content-loss {seq, count, codes}` 를 한 번 보낸다(막히기 시작했거나 잃는 것이 바뀌었을 때만 — 잠잠할 때마다 다시
// 보내지 않는다). 뒤에 들어오는 참여자는 welcome 의 `contentLoss` 로 받고, 서버를 다시 띄워도 저장소의 meta 로 되살린다. 뒤의
// 저장이 되면 `count: 0` 으로 풀렸다고 알린다. 견본은 업스트림 samples 의 HWPX — 편집 없이도 저장하면 표 칸 안 링크 범위가 바뀌어
// rhwp 의 손실 보고가 fieldListChanged 1건이다(R11). 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const HAS_REPORT = typeof wasm.HwpDocument.prototype.collabExportStateWithReport === 'function';
const sample = (name) => readFileSync(new URL(`../../upstream/rhwp/samples/${name}`, import.meta.url));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-r10-')); dirs.push(d); return d; };
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);

/** 저장하면 칸 안 링크 범위가 바뀌는 HWPX(편집 없이 손실 보고 fieldListChanged 1건) */
const LINK_RANGE = sample('정책연구용역사업 중간진도보고서(살아있는 간장 기증자의 의학적 선별기준 연구).hwpx');
const NOTICE = { seq: 0, count: 1, codes: ['fieldListChanged'] };

async function withServer(opts, fn) {
  const server = startServer({ port: 0, delayMs: 0, log: () => {}, auth, ...opts });
  await server.ready;
  try { return await fn(server); } finally { await server.close(); }
}
const create = async (port) => {
  const res = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: LINK_RANGE, headers: { authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` } });
  assert.equal(res.status, 201);
  return (await res.json()).room;
};

/** 방에 남아 있는 참여자: 받은 메시지를 모으고, 종류별로 기다린다 */
async function participant(port, room, name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const msgs = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const token = auth.issue({ sub: name, name, room, scope: 'edit', exp: now() + 600 });
  ws.send(JSON.stringify({ type: 'hello', room, clientId: `${name}-${randomBytes(3).toString('hex')}`, name, engine: ENGINE_FINGERPRINT, token }));
  const of = (type) => msgs.filter((m) => m.type === type);
  const wait = async (type, n = 1, ms = 15_000) => {
    const t = Date.now();
    while (of(type).length < n) {
      if (Date.now() - t > ms) throw new Error(`${name}: ${type} 를 받지 못함 — ${JSON.stringify(msgs.map((m) => m.type))}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return of(type)[n - 1];
  };
  return { ws, of, wait, send: (m) => ws.send(JSON.stringify(m)), close: () => ws.close() };
}

test('block: 편집 없이도 저장이 막히면 방에 content-loss {seq, count, codes} 를 한 번 — 뒤에 들어온 사람은 welcome, 다시 띄워도 welcome', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  let room;
  await withServer({ store, contentLossMode: 'block' }, async (server) => {
    room = await create(server.port);
    await server.settle(room);
    const a = await participant(server.port, room, 'A');
    assert.equal((await a.wait('welcome')).contentLoss, undefined, '아직 막힌 저장이 없다');
    await server.saveDoc(room);
    const got = await a.wait('content-loss');
    assert.deepEqual(got, { type: 'content-loss', ...NOTICE });
    // 같은 판을 다시 저장하려 해도(이미 거름) 다시 알리지 않는다
    await server.saveDoc(room);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(a.of('content-loss').length, 1);
    // 뒤에 들어온 참여자는 welcome 으로
    const b = await participant(server.port, room, 'B');
    assert.deepEqual((await b.wait('welcome')).contentLoss, NOTICE);
    a.close();
    b.close();
  });
  // 다시 띄움: 저장소의 meta.docLoss 가 저장본보다 뒤라 막힌 상태를 되살린다
  await withServer({ store, contentLossMode: 'block' }, async (server) => {
    const c = await participant(server.port, room, 'C');
    assert.deepEqual((await c.wait('welcome')).contentLoss, NOTICE);
    c.close();
  });
  // warn 으로 띄우면 막지 않으므로 알리지 않는다
  await withServer({ store }, async (server) => {
    const d = await participant(server.port, room, 'D');
    assert.equal((await d.wait('welcome')).contentLoss, undefined);
    d.close();
  });
});

test('block: 뒤의 저장이 되면 count 0 으로 풀렸다고 알리고 welcome 에서도 빠진다 / warn 은 알리지 않는다', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const store = new LocalDocStore(tempDir());
  await withServer({ store, contentLossMode: 'block' }, async (server) => {
    const room = await create(server.port);
    await server.settle(room);
    const a = await participant(server.port, room, 'A');
    await a.wait('welcome');
    await server.saveDoc(room);
    assert.deepEqual(await a.wait('content-loss'), { type: 'content-loss', ...NOTICE });
    // 편집으로 잃는 것이 없어진 셈 — 이 방의 정본이 손실 보고 없이 내보내게 바꾼다(시험 대역)
    const canonical = server.rooms.get(room).canonical;
    const real = canonical.export.bind(canonical);
    canonical.export = async (o) => ({ ...(await real(o)), report: null });
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '고침'] }] });
    await a.wait('ops');
    await server.saveDoc(room);
    assert.deepEqual(await a.wait('content-loss', 2), { type: 'content-loss', seq: 1, count: 0 });
    const b = await participant(server.port, room, 'B');
    assert.equal((await b.wait('welcome')).contentLoss, undefined);
    a.close();
    b.close();
  });
  await withServer({ store: new LocalDocStore(tempDir()) }, async (server) => {
    const room = await create(server.port);
    await server.settle(room);
    const a = await participant(server.port, room, 'A');
    await a.wait('welcome');
    await server.saveDoc(room);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(a.of('content-loss').length, 0, 'warn 은 저장본을 쓰고(머리·meta 로 알림) 방에는 알리지 않는다');
    a.close();
  });
});
