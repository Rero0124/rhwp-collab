// 10단계 R11: 저장 결과의 필드·메모 목록이 메모리와 다르면 rhwp 의 내용 손실 보고(P2)에 fieldListChanged 가 실린다.
// 견본은 업스트림 samples 의 HWPX 하나 — 표 칸 안 하이퍼링크의 범위가 HWPX 저장 뒤 9..54 → 9..63 으로 늘어난다(편집 없이도,
// 업스트림 결함). 편집으로 필드가 사라지는 꼴(#9630 ②·③)은 collab-core 시험이 본다. 여기서는 서버의 길(방을 열 때의 왕복 점검,
// 내려받기 머리, 손실 끝점, 사용자 저장본, block)에 그 항목이 그대로 실리는지 본다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startServer, summarizeContentLoss } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const HAS_REPORT = typeof wasm.HwpDocument.prototype.collabExportStateWithReport === 'function';
const sample = (name) => readFileSync(new URL(`../../upstream/rhwp/samples/${name}`, import.meta.url));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-r11-')); dirs.push(d); return d; };
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);
const admin = () => auth.issue({ sub: 'a', room: '*', scope: 'create', exp: now() + 600 });

/** 저장하면 칸 안 링크 범위가 바뀌는 HWPX */
const LINK_RANGE = sample('정책연구용역사업 중간진도보고서(살아있는 간장 기증자의 의학적 선별기준 연구).hwpx');

const post = (port, body) => fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body, headers: { authorization: `Bearer ${admin()}` } });
const get = (port, url, token) => fetch(`http://127.0.0.1:${port}${url}`, { headers: { authorization: `Bearer ${token}` } });
async function withServer(opts, fn) {
  const server = startServer({ port: 0, log: () => {}, auth, ...opts });
  await server.ready;
  try { return await fn(server); } finally { await server.close(); }
}
const metaOf = (dir, room) => JSON.parse(readFileSync(path.join(dir, room, 'meta.json'), 'utf8'));
const roomDir = (store, room) => path.basename(store.dir(room));

test('warn: 저장하면 필드 범위가 바뀌는 문서 — 왕복 점검 export, 내려받기 머리, 손실 끝점의 fieldListChanged, meta.docLoss', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  await withServer({ store }, async (server) => {
    const created = await (await post(server.port, LINK_RANGE)).json();
    await server.settle(created.room);
    const exp = server.rooms.get(created.room).roundtrip.lost.find((l) => l.kind === 'export');
    assert.ok(exp && exp.count === 1 && exp.detail.includes('9..54 → 9..63'), JSON.stringify(server.rooms.get(created.room).roundtrip));
    const dl = await get(server.port, `/rooms/${created.room}/document`, created.invite.view);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('x-collab-content-loss'), '1');
    const loss = await (await get(server.port, `/rooms/${created.room}/document/content-loss`, created.invite.view)).json();
    assert.equal(loss.count, 1);
    assert.equal(loss.losses[0].code, 'fieldListChanged');
    assert.equal(loss.losses[0].subject, 'field');
    assert.equal(loss.losses[0].reason, 'rangeChanged');
    assert.match(loss.losses[0].path, /^section\[0\]\/para\[798\]\/table\[0\]\/cell\[0\]\/para\[4\]$/);
    await server.saveDoc(created.room);
    const meta = metaOf(dataDir, roomDir(store, created.room));
    assert.equal(meta.docSeq, 0, 'warn 은 저장본을 쓴다');
    assert.equal(meta.docLoss.count, 1);
    assert.equal(meta.docLoss.losses[0].code, 'fieldListChanged');
  });
});

test('block: fieldListChanged 도 잃음으로 센다 — 내려받기 422, 사용자 저장본은 쓰지 않음', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  await withServer({ store, contentLossMode: 'block' }, async (server) => {
    const created = await (await post(server.port, LINK_RANGE)).json();
    await server.settle(created.room);
    const dl = await get(server.port, `/rooms/${created.room}/document`, created.invite.view);
    assert.equal(dl.status, 422);
    const body = await dl.json();
    assert.equal(body.error, 'content-loss');
    assert.equal(body.contentLoss.losses[0].code, 'fieldListChanged');
    await server.saveDoc(created.room);
    const dir = roomDir(store, created.room);
    assert.equal(metaOf(dataDir, dir).docSeq, null, '저장본을 쓰지 않았다');
    assert.ok(!existsSync(path.join(dataDir, dir, 'doc.hwpx')));
  });
});

test('11단계 S3: 엔진이 끝내 모으지 못한 자리가 있으면 fieldCheck 를 그대로 넘긴다(잃음 수에는 넣지 않음)', () => {
  const base = { count: 0, losses: [], known: 0 };
  assert.deepEqual(summarizeContentLoss(base), { count: 0, losses: [], known: 0 }, '다 모았으면 싣지 않는다');
  assert.deepEqual(summarizeContentLoss({ ...base, fieldCheck: { partial: true, uncovered: 2 } }), { count: 0, losses: [], known: 0, fieldCheck: { partial: true, uncovered: 2 } });
  assert.deepEqual(summarizeContentLoss({ ...base, fieldCheck: { partial: false } }), base, 'partial 이 아니면 싣지 않는다');
});
