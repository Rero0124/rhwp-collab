// 9단계 Q3: 메모 시각은 서버가 정한다. 메모를 만드는 op(insertMemo·insertMemoByPath·insertMemoReply)의 ctx.memoTime 을
// 서버가 자기 시계로 바꾸고, 그 묶음을 replaced 로 기록·방송한다(보낸 쪽은 확정에서 서버 값으로 되감아 얹는다). 기록에 남는
// 값은 서버 값 하나라 늦은 참여·재시작 복원·정본이 모두 같은 문서가 된다. 보낸 쪽 세션의 되감기는 collab-client 세션 시험이 본다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { startServer, memoTimeOf } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { CollabEngine } from '../../collab-client/src/engine/engine.ts';
import { CATALOG, ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });

/** 메모 함수가 op 이고 시각을 ctx 로 담는가 — 아니면 건너뛴다 */
const READY = ['insertMemo', 'insertMemoReply'].every((m) => CATALOG[m]?.sync === 'op' && CATALOG[m]?.ctx?.includes('memoTime'));
const SKIP = !READY && '메모 함수가 분류표에서 ctx memoTime op 가 아니다';

/** 서버 시계: 2020-02-02 02:02:02 UTC — 클라이언트 시계(지금)와 확실히 다르다 */
const SERVER_MS = Date.UTC(2020, 1, 2, 2, 2, 2);
/** 클라이언트가 지어 보낸 시각(1601 년 근처) */
const FORGED = '1000';

function documentBytes() {
  const d = wasm.HwpDocument.createEmpty();
  d.createBlankDocument();
  d.insertText(0, 0, 0, '메모를 달 본문 문단입니다.');
  const raw = gunzipSync(Buffer.from(d.collabExportState()));
  d.free();
  return raw;
}

let dataDir;
before(() => { dataDir = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q3-')); });
after(() => rmSync(dataDir, { recursive: true, force: true }));

/** 원시 클라이언트 + 받은 묶음을 재생하는 사본 */
async function client(port, room, label) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'cursor' || msg.type === 'cursor-leave') return;
    const w = waiters.shift();
    if (w) w(msg); else queue.push(msg);
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const c = {
    label, seq: 0, batch: 0,
    next: (ms = 15_000) => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label}: 메시지 없음`)), ms);
      waiters.push((m) => { clearTimeout(timer); resolve(m); });
    })),
    send: (msg) => ws.send(JSON.stringify(msg)),
    ops: async (entries) => {
      c.send({ type: 'ops', base: c.seq, entries, batchId: `${label}:${++c.batch}` });
      const res = await c.next();
      if (res.type === 'ops') { c.seq = res.seq; c.apply(res); }
      return res;
    },
    apply: (msg) => c.engine.replayAll([{ seq: msg.seq, clientId: msg.clientId, entries: msg.entries }]),
    memos: () => JSON.parse(c.doc.getMemoList()),
    close: () => new Promise((r) => { c.engine?.detach(); c.doc?.free(); ws.once('close', r); ws.close(); }),
  };
  c.send({ type: 'hello', room, clientId: `${label}-id`, name: label, engine: ENGINE_FINGERPRINT });
  const w = await c.next();
  assert.equal(w.type, 'welcome', `${label}: ${JSON.stringify(w)}`);
  c.seq = w.seq;
  if (w.base === null) {
    c.send({ type: 'base', data: gzipSync(documentBytes()).toString('base64') });
    c.doc = new wasm.HwpDocument(documentBytes());
  } else {
    c.doc = new wasm.HwpDocument(gunzipSync(Buffer.from(w.base, 'base64')));
  }
  c.engine = new CollabEngine({ onLocal() {}, onWarn() {} });
  c.engine.attach(c.doc);
  if (w.log.length) c.engine.replayAll(w.log);
  return c;
}
const memoOp = (author, text, memoTime = FORGED) => ({ kind: 'op', m: 'insertMemo', a: [0, 0, 0, 3, JSON.stringify({ author, text })], ctx: { memoTime } });
const insertText = (t) => ({ kind: 'op', m: 'insertText', a: [0, 0, 0, t] });

test('memoTimeOf: ms → FILETIME 틱(10진 문자열), 업스트림 memo_time 과 같은 기점', () => {
  assert.equal(memoTimeOf(0), '116444736000000000');
  assert.equal(memoTimeOf(1), '116444736000010000');
  // 1601-01-01 은 0 틱
  assert.equal(memoTimeOf(Date.UTC(1601, 0, 1)), '0');
});

test('메모를 만드는 op 의 시각은 서버 값 — 보낸 값은 버리고 replaced 로 기록·방송, 받는 쪽·정본·늦은 참여·재시작 복원이 같은 문서', { skip: SKIP }, async () => {
  const store = new LocalDocStore(dataDir);
  const opts = { port: 0, log: () => {}, delayMs: 0, auth: 'none', store, memoClock: () => SERVER_MS };
  let server = startServer(opts);
  await server.ready;
  const room = 'q3';
  try {
    const A = await client(server.port, room, 'A');
    await server.settle(room);
    const B = await client(server.port, room, 'B');
    const ack = await A.ops([memoOp('A', '서버 시각 메모')]);
    assert.equal(ack.type, 'ops', JSON.stringify(ack));
    assert.equal(ack.replaced, true, '보낸 쪽 확정에 replaced');
    assert.equal(ack.entries[0].ctx.memoTime, memoTimeOf(SERVER_MS), '확정에 서버 시각');
    const got = await B.next();
    assert.equal(got.entries[0].ctx.memoTime, memoTimeOf(SERVER_MS), '방송에 서버 시각');
    B.apply(got);
    B.seq = got.seq;
    const r = server.rooms.get(room);
    assert.equal(r.log.at(-1).entries[0].ctx.memoTime, memoTimeOf(SERVER_MS), '기록에 서버 시각');
    assert.equal(r.log.at(-1).replaced, true);
    const date = A.memos()[0].date;
    assert.ok(typeof date === 'string' && date.startsWith('2020-02-0'), `메모 날짜는 서버 시각(${date})`);
    assert.equal(B.memos()[0].date, date);
    const canon = (await r.canonical.digest()).digest;
    assert.equal(A.doc.collabDigest(), canon, '보낸 쪽 사본 = 정본');
    assert.equal(B.doc.collabDigest(), canon, '받는 쪽 = 정본');

    // 답글도
    const replyAck = await A.ops([{ kind: 'op', m: 'insertMemoReply', a: [A.memos()[0].id, JSON.stringify({ author: 'A', text: '답글' })], ctx: { memoTime: FORGED } }]);
    assert.equal(replyAck.entries[0].ctx.memoTime, memoTimeOf(SERVER_MS));
    B.apply(await B.next());

    // 메모가 아닌 묶음: replaced 없음(보낸 쪽이 replaced 를 실어도 서버만 붙인다)
    A.send({ type: 'ops', base: A.seq, entries: [insertText('가')], batchId: 'A:x', replaced: true });
    const plain = await A.next();
    assert.equal(plain.replaced, undefined, '메모가 아닌 묶음에는 replaced 없음');
    A.seq = plain.seq;
    A.apply(plain);
    B.apply(await B.next());

    // 늦은 참여: 기록(서버 값)으로 재생해 같은 문서
    const C = await client(server.port, room, 'C');
    assert.equal(C.doc.collabDigest(), (await r.canonical.digest()).digest, '늦은 참여 = 정본');
    assert.equal(C.memos()[0].date, date);
    const before = (await r.canonical.digest()).digest;
    await Promise.all([A.close(), B.close(), C.close()]);

    // 재시작 복원: 기준점 + 기록(서버 값) 재생
    await server.close();
    server = startServer({ ...opts, memoClock: () => SERVER_MS + 86_400_000 });
    await server.ready;
    const D = await client(server.port, room, 'D');
    await server.settle(room);
    assert.equal((await server.rooms.get(room).canonical.digest()).digest, before, '재시작 복원 정본 = 전과 같음');
    assert.equal(D.doc.collabDigest(), before);
    assert.equal(D.memos()[0].date, date, '복원 뒤에도 처음 서버 시각');
    await D.close();
  } finally {
    await server.close();
  }
});

test('정본을 끈 서버도 메모 시각을 서버 값으로 바꾸고 replaced 로 방송', { skip: SKIP }, async () => {
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, canonical: false, memoClock: () => SERVER_MS });
  await server.ready;
  try {
    const A = await client(server.port, 'q3-plain', 'A');
    const ack = await A.ops([memoOp('A', '정본 없음')]);
    assert.equal(ack.replaced, true);
    assert.equal(ack.entries[0].ctx.memoTime, memoTimeOf(SERVER_MS));
    await A.close();
  } finally {
    await server.close();
  }
});
