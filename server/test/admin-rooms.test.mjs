// 10단계 R12 방 목록: GET /admin/rooms(관리 키만)는 저장 알림을 놓쳤을 때 맞춰 볼 수 있게 메모리의 방과 저장소에만 있는 방을
// {room, loaded, seq, generation, savedSeq, docLoss?} 로 준다. 저장소에만 있는 방의 seq 는 기록 파일의 마지막 줄(쓰다 만 줄은
// 건너뜀, 한 줄이 커도 끝에서부터 창을 넓혀 읽음)이다. 견본은 업스트림 samples 와 그림 조각을 뺀 HWPX(시험 안에서 짓는다).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';
import { unzipEntries, zipEntries } from './support/hwp-forge.mjs';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const HAS_REPORT = typeof wasm.HwpDocument.prototype.collabExportStateWithReport === 'function';
const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const PICTURE = readFileSync(new URL('../../upstream/rhwp/samples/issue5595_rotated_picture_topbottom.hwpx', import.meta.url));
const MISSING_IMAGE = zipEntries(unzipEntries(PICTURE).filter(([n]) => n !== 'BinData/image1.png'));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const ADMIN = randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-r12-')); dirs.push(d); return d; };

async function withServer(opts, fn) {
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, auth, adminKey: ADMIN, roundtripMode: 'off', ...opts });
  await server.ready;
  try { return await fn(server, `http://127.0.0.1:${server.port}`); } finally { await server.close(); }
}
const create = async (base, body = RAW) => (await (await fetch(`${base}/rooms`, { method: 'POST', body, headers: { authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` } })).json()).room;
const list = async (base, headers = { authorization: `Bearer ${ADMIN}` }, method = 'GET') => fetch(`${base}/admin/rooms`, { method, headers });

test('관리 키만: 없으면 401 missing, 사용자 토큰·틀린 키는 401 invalid, GET 이 아니면 405, 출처 목록 밖이면 403', async () => {
  await withServer({ allowedOrigins: ['https://docs.example.com'] }, async (_server, base) => {
    let res = await list(base, {});
    assert.equal(res.status, 401);
    assert.equal((await res.json()).reason, 'missing');
    res = await list(base, { authorization: `Bearer ${auth.issue({ sub: 'u', room: '*', scope: 'create edit', exp: now() + 600 })}` });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).reason, 'invalid');
    assert.equal((await list(base, { authorization: `Bearer ${ADMIN}` }, 'POST')).status, 405);
    assert.equal((await list(base, { authorization: `Bearer ${ADMIN}`, origin: 'https://evil.example' })).status, 403);
    res = await list(base);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { rooms: [] });
  });
});

test('메모리의 방과 저장소에만 있는 방: seq·세대·savedSeq(받아 갈 수 있는 저장본)·참여자 — 다시 띄우면 저장소에서', async () => {
  const store = new LocalDocStore(tempDir());
  let a;
  let b;
  await withServer({ store }, async (server, base) => {
    a = await create(base);
    b = await create(base);
    await server.saveDoc(b);
    const { rooms } = await (await list(base)).json();
    const byName = Object.fromEntries(rooms.map((r) => [r.room, r]));
    assert.deepEqual(byName[a], { room: a, loaded: true, seq: 0, generation: 0, savedSeq: null, participants: 0 }, '저장본이 아직 없다');
    assert.deepEqual(byName[b], { room: b, loaded: true, seq: 0, generation: 0, savedSeq: 0, participants: 0 });
  });
  // 저장소에만 있는 방: 기록 파일의 마지막 줄 — 쓰다 만 줄은 건너뛰고, 64KiB 창보다 큰 줄도 끝에서부터 찾는다
  const logA = path.join(store.dir(a), 'log.jsonl');
  appendFileSync(logA, `${JSON.stringify({ seq: 1, clientId: 'c', entries: [] })}\n`);
  appendFileSync(logA, `${JSON.stringify({ seq: 2, clientId: 'c', entries: [], pad: 'x'.repeat(200_000) })}\n`);
  appendFileSync(logA, '{"seq": 3, "clientId": "c", "entr');
  await withServer({ store }, async (server, base) => {
    const { rooms } = await (await list(base)).json();
    assert.equal(server.rooms.size, 0, '목록은 방을 메모리로 올리지 않는다');
    // 서버를 닫을 때 메모리의 방은 저장본을 쓴다(seq 0) — 그 뒤 기록이 seq 2 까지 있으니 바깥 시스템은 아직 받지 못한 편집이 있음을 안다
    assert.deepEqual(rooms.find((r) => r.room === a), { room: a, loaded: false, seq: 2, generation: 0, savedSeq: 0 });
    assert.deepEqual(rooms.find((r) => r.room === b), { room: b, loaded: false, seq: 0, generation: 0, savedSeq: 0 });
  });
});

test('잃음 보고: COLLAB_CONTENT_LOSS=block 이라 저장본을 쓰지 않은 판은 docLoss {seq, count} — savedSeq 없음(다시 띄워도)', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const store = new LocalDocStore(tempDir());
  let room;
  await withServer({ store, contentLossMode: 'block' }, async (server, base) => {
    room = await create(base, MISSING_IMAGE);
    await server.saveDoc(room);
    const got = (await (await list(base)).json()).rooms.find((r) => r.room === room);
    assert.deepEqual(got, { room, loaded: true, seq: 0, generation: 0, savedSeq: null, docLoss: { seq: 0, count: 1 }, participants: 0 });
  });
  await withServer({ store, contentLossMode: 'block' }, async (_server, base) => {
    const got = (await (await list(base)).json()).rooms.find((r) => r.room === room);
    assert.deepEqual(got, { room, loaded: false, seq: 0, generation: 0, savedSeq: null, docLoss: { seq: 0, count: 1 } });
  });
});
