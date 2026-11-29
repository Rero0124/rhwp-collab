// 9단계 Q7 판을 바꿀 때 방에 사람이 있으면. 판 올리기 준비(POST /admin/drain, 관리 키)는 새 입장·새 방을 막고 들어와 있는
// 참여자에게 draining 을 알린다. 그 뒤 서버만 새 엔진(다른 지문)으로 다시 띄우면, 남아 있던 참여자는 다시 붙을 때 incompatible
// 로 나가고(클라이언트는 확정되지 않은 편집 수와 새로고침 안내를 보인다 — collab-client 시험), 서버에 확정된 편집은 새 엔진의
// 새 세대 기준점에 그대로 있다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const BASE = (() => { const d = new wasm.HwpDocument(RAW); const b = Buffer.from(d.collabExportState()).toString('base64'); d.free(); return b; })();
// 시험 안에서만 쓰는 무작위 관리 키
const ADMIN = randomBytes(32).toString('base64url');
const NEW_ENGINE = `${ENGINE_FINGERPRINT}-next`;

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q7-')); dirs.push(d); return d; };

async function client(port, room, clientId, engine = ENGINE_FINGERPRINT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => { const m = JSON.parse(data.toString()); const w = waiters.shift(); if (w) w(m); else queue.push(m); });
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
  };
  c.send({ type: 'hello', room, clientId, name: clientId, engine });
  return c;
}
const admin = (port, body, token = ADMIN) => fetch(`http://127.0.0.1:${port}/admin/drain`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${token}` } });

test('판 올리기 준비: 새 입장·새 방을 막고 참여자에게 알림 — 새 엔진으로 다시 띄우면 남은 참여자는 incompatible, 확정된 편집은 남는다', async () => {
  const store = new LocalDocStore(tempDir());
  let server = startServer({ port: 0, log: () => {}, delayMs: 0, store, adminKey: ADMIN });
  await server.ready;
  let port = server.port;
  const room = 'upgrade-room';
  try {
    const a = await client(port, room, 'A');
    assert.equal((await a.until('welcome')).base, null);
    a.send({ type: 'base', data: BASE });
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '확정된 글'] }] });
    assert.equal((await a.until('ops')).seq, 1);
    // 관리 키만
    assert.equal((await admin(port, { on: true }, 'not-the-key')).status, 401);
    assert.equal((await admin(port, {})).status, 400);
    const on = await admin(port, { on: true });
    assert.equal(on.status, 200);
    assert.deepEqual(await on.json(), { draining: true, rooms: 1, participants: 1 });
    assert.equal((await a.until('draining')).type, 'draining', '들어와 있는 참여자에게 알림');
    // 알림 뒤에도 연결은 그대로 — 편집은 계속 확정된다
    a.send({ type: 'ops', base: 1, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, '알림 뒤 글 '] }] });
    assert.equal((await a.until('ops')).seq, 2);
    // 새 입장은 물러서게(unavailable — 클라이언트는 다시 붙는다), 새 방은 503
    const late = await client(port, room, 'L');
    assert.equal((await late.until('unauthorized')).reason, 'unavailable');
    const res = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: RAW });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'draining');
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).draining, true);
    // 한 번만 알린다(다시 켜도)
    assert.deepEqual(await (await admin(port, { on: true })).json(), { draining: true, rooms: 1, participants: 1 });
    // 끄면 다시 받는다
    assert.deepEqual(await (await admin(port, { on: false })).json(), { draining: false, rooms: 1, participants: 1 });
    const b = await client(port, room, 'B');
    assert.equal((await b.until('welcome')).seq, 2);
    // 다시 켜고, 서버를 닫는다(저장본을 쓴다) → 새 엔진으로 같은 저장소에서 다시 띄운다
    server.drain(true);
    await server.close();
    assert.equal(await a.closed, 1006);
    server = startServer({ port: 0, log: () => {}, delayMs: 0, store, adminKey: ADMIN, engine: NEW_ENGINE });
    await server.ready;
    port = server.port;
    // 옛 엔진으로 다시 붙은 참여자: incompatible 로 닫힘(새 엔진 지문을 알린다)
    const old = await client(port, room, 'A');
    const inc = await old.until('incompatible');
    assert.equal(inc.engine, NEW_ENGINE);
    await old.closed;
    // 새 판 참여자: 새 세대의 기준점에 확정된 편집이 있다(seq 그대로, 새로 다시 띄운 서버는 준비 상태가 아니다)
    const fresh = await client(port, room, 'N', NEW_ENGINE);
    const w = await fresh.until('welcome');
    assert.equal(w.seq, 2);
    assert.equal(w.generation, 1, '엔진이 바뀌어 새 세대');
    const d = new wasm.HwpDocument(gunzipSync(Buffer.from(w.base, 'base64')));
    const text = d.getTextRange(0, 0, 0, d.getParagraphLength(0, 0));
    d.free();
    assert.match(String(text), /알림 뒤 글 확정된 글/, `확정된 편집이 남았다: ${text}`);
  } finally {
    await server.close();
  }
});
