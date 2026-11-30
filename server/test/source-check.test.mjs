// 9단계 P1 방을 열 때 원본 대조와 배포용 문서. 점검 워커가 올린 원본과 첫 저장을 견준 잃음은 lost 의 kind 'source'(맨 앞),
// block 은 그것도 막는다. 원래 암호 문서는 견주지 않고(sourceSkipped 'encrypted'), 배포용 문서는 COLLAB_ALLOW_DISTRIBUTION
// 없이는 422 distribution. 견본은 시험 안에서 rhwp 가 만든 HWPX 를 zip 으로 고쳐 짓고, 배포용·암호는 업스트림 samples 를
// 제자리에서 읽는다.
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
import { hs256Auth } from '../auth.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';
import { unzipEntries, zipEntries } from './support/hwp-forge.mjs';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const HAS_SOURCE = typeof wasm.HwpDocument.prototype.collabIsDistribution === 'function';
const sample = (name) => readFileSync(new URL(`../../upstream/rhwp/samples/${name}`, import.meta.url));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p1-')); dirs.push(d); return d; };
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);

/** rhwp 가 만든 HWPX 바탕 — 첫 저장에서 빠지는 것이 없다 */
const BASE = (() => { const d = new wasm.HwpDocument(sample('hwpx/blank_hwpx.hwpx')); const x = Buffer.from(d.exportHwpx()); d.free(); return x; })();
/** 바탕에 rhwp 가 모르는 XML 조각을 더한 것(목차에는 올리지 않음) */
const UNKNOWN_PART = zipEntries([...unzipEntries(BASE), ['Contents/extra.xml', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><x:extra xmlns:x="urn:x-test:unknown"><x:keep>보존할 내용</x:keep></x:extra>')]]);

const post = (port, body, headers = {}) => fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body, headers: { authorization: `Bearer ${auth.issue({ sub: 'a', room: '*', scope: 'create', exp: now() + 600 })}`, ...headers } });
function welcome(port, room, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', room, clientId: `c-${randomBytes(3).toString('hex')}`, name: 'P', engine: ENGINE_FINGERPRINT, token })));
    ws.once('message', (d) => { ws.close(); resolve(JSON.parse(String(d))); });
  });
}
async function withServer(opts, fn) {
  const server = startServer({ port: 0, log: () => {}, auth, ...opts });
  await server.ready;
  try { return await fn(server); } finally { await server.close(); }
}

test('원본 대조: rhwp 가 첫 저장에서 버리는 조각은 source 잃음(warn 은 만들고 welcome 에, block 은 422), rhwp 가 만든 문서는 통과', { skip: !HAS_SOURCE && '원본 대조가 없는 빌드' }, async () => {
  await withServer({}, async (server) => {
    const clean = await (await post(server.port, BASE)).json();
    await server.settle(clean.room);
    assert.deepEqual(server.rooms.get(clean.room).roundtrip, { ok: true, lost: [], irDiff: 0 });
    const res = await post(server.port, UNKNOWN_PART);
    assert.equal(res.status, 201);
    const warned = await res.json();
    await server.settle(warned.room);
    const rt = server.rooms.get(warned.room).roundtrip;
    assert.equal(rt.ok, false);
    assert.deepEqual(rt.lost[0], { kind: 'source', count: 1, detail: '조각 Contents/extra.xml' }, JSON.stringify(rt));
    assert.deepEqual((await welcome(server.port, warned.room, warned.invite.edit)).roundtrip, rt);
  });
  await withServer({ roundtripMode: 'block' }, async (server) => {
    const res = await post(server.port, UNKNOWN_PART);
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error, 'roundtrip');
    assert.equal(body.roundtrip.lost[0].kind, 'source');
    assert.equal((await post(server.port, BASE)).status, 201, '깨끗한 문서는 block 이어도 만든다');
  });
});

test('원래 암호 문서는 원본과 견주지 않는다(sourceSkipped: encrypted — 기준점이 rhwp 가 풀어 낸 저장본)', { skip: !HAS_SOURCE && '원본 대조가 없는 빌드' }, async () => {
  await withServer({ allowEncrypted: true }, async (server) => {
    const res = await post(server.port, sample('HWP5-password-123456.hwpx'), { 'x-collab-document-password': '123456' });
    assert.equal(res.status, 201);
    const { room } = await res.json();
    await server.settle(room);
    assert.equal(server.rooms.get(room).roundtrip.sourceSkipped, 'encrypted', JSON.stringify(server.rooms.get(room).roundtrip));
  });
});

test('배포용 문서: 기본은 422 distribution(block·warn 상관없이), COLLAB_ALLOW_DISTRIBUTION 이면 만들고 원본 대조가 배포용 비트를 알린다', { skip: !HAS_SOURCE && '원본 대조가 없는 빌드' }, async () => {
  const doc = sample('20250130-hongbo-no.hwp');
  await withServer({}, async (server) => {
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json(), { ok: true, auth: 'hs256', encryptedAllowed: false, distributionAllowed: false, editorStart: 'on' });
    const res = await post(server.port, doc);
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: 'distribution', reason: 'distribution', message: '배포용 문서는 공동편집할 수 없다 — rhwp 로 저장하면 복사·인쇄 제한이 풀린다(서버 설정 COLLAB_ALLOW_DISTRIBUTION)' });
    assert.equal(server.rooms.size, 0, '방을 만들지 않았다');
  });
  await withServer({ allowDistribution: true }, async (server) => {
    assert.equal((await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json()).distributionAllowed, true);
    const res = await post(server.port, doc);
    assert.equal(res.status, 201);
    const { room } = await res.json();
    await server.settle(room);
    const src = server.rooms.get(room).roundtrip.lost.find((l) => l.kind === 'source');
    assert.ok(src && src.detail.includes('스트림 /ViewText/Section0') && src.detail.includes('머리 비트 배포용'), JSON.stringify(server.rooms.get(room).roundtrip));
  });
});
