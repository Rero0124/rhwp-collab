// 9단계 P2 rhwp 의 내용 손실 보고: 정본이 사용자 저장본(doc.*)을 쓸 때와 GET …/document 때 export*WithReport 의 보고를 본다.
// 견본은 검토 쪽 2a 꼴 — 그림 조각만 zip 에서 뺀 HWPX(목차의 그림 항목은 그대로) — 를 업스트림 samples 에서 시험 안에서 짓는다.
// rhwp 는 그 그림을 빈 내용으로 저장하고 binaryContentEmptied 를 낸다. 방을 열 때의 왕복 점검도 그것을 kind 'export' 로 알린다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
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
const sample = (name) => readFileSync(new URL(`../../upstream/rhwp/samples/${name}`, import.meta.url));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p2-')); dirs.push(d); return d; };
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);
const admin = () => auth.issue({ sub: 'a', room: '*', scope: 'create', exp: now() + 600 });

const PICTURE = sample('issue5595_rotated_picture_topbottom.hwpx');
/** 그림 조각만 뺀 것 */
const MISSING_IMAGE = zipEntries(unzipEntries(PICTURE).filter(([n]) => n !== 'BinData/image1.png'));

const post = (port, body) => fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body, headers: { authorization: `Bearer ${admin()}` } });
const get = (port, url, token) => fetch(`http://127.0.0.1:${port}${url}`, { headers: { authorization: `Bearer ${token}` } });
async function withServer(opts, fn) {
  const server = startServer({ port: 0, log: () => {}, auth, ...opts });
  await server.ready;
  try { return await fn(server); } finally { await server.close(); }
}
const metaOf = (dir, room) => JSON.parse(readFileSync(path.join(dir, room, 'meta.json'), 'utf8'));
const roomDir = (store, room) => path.basename(store.dir(room));

test('warn(기본): 그림 조각이 빠진 문서 — 방을 열 때 export 경고, 내려받기 머리 X-Collab-Content-Loss, 손실 끝점, meta.docLoss', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  await withServer({ store }, async (server) => {
    const created = await (await post(server.port, MISSING_IMAGE)).json();
    await server.settle(created.room);
    const rt = server.rooms.get(created.room).roundtrip;
    const exp = rt.lost.find((l) => l.kind === 'export');
    assert.ok(exp && exp.count === 1 && exp.detail.includes('BinData/image1'), JSON.stringify(rt));
    // 내려받기: 파일은 그대로 주고 잃음의 수를 머리로
    const dl = await get(server.port, `/rooms/${created.room}/document`, created.invite.view);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('x-collab-content-loss'), '1');
    // 손실 끝점: 같은 seq 의 보고
    const loss = await (await get(server.port, `/rooms/${created.room}/document/content-loss`, created.invite.view)).json();
    assert.equal(loss.seq, 0);
    assert.equal(loss.count, 1);
    assert.equal(loss.known, 0);
    assert.equal(loss.losses[0].code, 'binaryContentEmptied');
    assert.match(loss.losses[0].path, /BinData\/image1/);
    assert.match(loss.losses[0].text, /빈 내용/);
    // 사용자 저장본: 쓰고 meta 에 보고
    await server.saveDoc(created.room);
    const dir = roomDir(store, created.room);
    const meta = metaOf(dataDir, dir);
    assert.equal(meta.docSeq, 0);
    assert.equal(meta.docLoss.seq, 0);
    assert.equal(meta.docLoss.count, 1);
    assert.ok(existsSync(path.join(dataDir, dir, 'doc.hwpx')));
    // 그대로인 문서는 0
    const clean = await (await post(server.port, PICTURE)).json();
    await server.settle(clean.room);
    assert.ok(!server.rooms.get(clean.room).roundtrip.lost.some((l) => l.kind === 'export'));
    const ok = await get(server.port, `/rooms/${clean.room}/document`, clean.invite.view);
    assert.equal(ok.headers.get('x-collab-content-loss'), '0');
    assert.deepEqual(await (await get(server.port, `/rooms/${clean.room}/document/content-loss`, clean.invite.view)).json(), { seq: 0, count: 0, losses: [], known: 0 });
    await server.saveDoc(clean.room);
    assert.equal(metaOf(dataDir, roomDir(store, clean.room)).docLoss, undefined);
    // 손실 끝점도 내려받기와 같은 권한
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/rooms/${clean.room}/document/content-loss`)).status, 401);
  });
});

test('block: 잃음이 있으면 내려받기는 422 content-loss, 사용자 저장본은 쓰지 않고 meta.docLoss 만 / 시작 설정 검사', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  await withServer({ store, contentLossMode: 'block' }, async (server) => {
    const created = await (await post(server.port, MISSING_IMAGE)).json();
    await server.settle(created.room);
    const dl = await get(server.port, `/rooms/${created.room}/document`, created.invite.view);
    assert.equal(dl.status, 422);
    const body = await dl.json();
    assert.equal(body.error, 'content-loss');
    assert.equal(body.contentLoss.count, 1);
    assert.equal(body.contentLoss.losses[0].code, 'binaryContentEmptied');
    await server.saveDoc(created.room);
    const dir = roomDir(store, created.room);
    const meta = metaOf(dataDir, dir);
    assert.equal(meta.docSeq, null, '저장본을 쓰지 않았다');
    assert.equal(meta.docLoss.count, 1);
    assert.ok(!existsSync(path.join(dataDir, dir, 'doc.hwpx')));
    // 잃음이 없으면 block 이어도 그대로
    const clean = await (await post(server.port, PICTURE)).json();
    assert.equal((await get(server.port, `/rooms/${clean.room}/document`, clean.invite.view)).status, 200);
  });
  assert.throws(() => startServer({ port: 0, log: () => {}, auth, contentLossMode: 'strict' }), /COLLAB_CONTENT_LOSS/);
});
