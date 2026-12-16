// 6단계 N1: 플랫폼 중립 세션(CollabSession)을 가짜 Transport·Host·Clock 과 진짜 rhwp 문서로 Node 에서 돌린다.
// 지금까지 브라우저로만 보던 재접속·reject·replaced·unauthorized·세대 전환·재동기화 상한·조합 중 보류를 단위 시험으로 덮는다.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadWasm, blankBytes, paragraphs, routeCalls } from './support/harness.mjs';
import { CollabSession, randomClientId, noticeTexts, leftBanner, resyncCauseText, contentLossText, CONTENT_LOSS_CLEARED_NOTICE, DEMO_NOTICE, DEFERRED_PAGINATION_OPS, leavesLayoutStale } from '../src/session/index.ts';
import { utf8Length } from '../src/session/collab-session.ts';
import { bytesToBase64 } from '../src/engine/codec.ts';
import { ENGINE_FINGERPRINT } from '../src/engine/catalog.ts';

let wasm;
before(async () => { wasm = await loadWasm(); });

/** 마이크로태스크·즉시 작업을 여러 바퀴 돌린다(hello 토큰·메시지 줄·문서 열기가 비동기) */
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

class FakeClock {
  t = 1_000_000;
  seq = 0;
  timers = new Map();
  now() { return this.t; }
  /** 건 setTimeout 의 대기(ms) — 시험이 타이머가 얼마나 자주 걸리는지 본다 */
  waits = [];
  setTimeout(fn, ms) { const id = ++this.seq; this.waits.push(ms); this.timers.set(id, { at: this.t + ms, fn }); return id; }
  clearTimeout(id) { this.timers.delete(id); }
  setInterval(fn, ms) { const id = ++this.seq; this.timers.set(id, { at: this.t + ms, fn, every: ms }); return id; }
  clearInterval(id) { this.timers.delete(id); }
  async advance(ms) {
    const end = this.t + ms;
    let fired = 0;
    for (;;) {
      if (++fired > 5000) throw new Error(`타이머가 멈추지 않습니다(${this.t})`);
      let next = null;
      for (const [id, tm] of this.timers) if (tm.at <= end && (!next || tm.at < next[1].at)) next = [id, tm];
      if (!next) break;
      const [id, tm] = next;
      this.t = tm.at;
      if (tm.every) tm.at += tm.every; else this.timers.delete(id);
      tm.fn();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

/** 가짜 연결들: 보낸 것을 기록하고, 시험이 서버 메시지를 넣고 연다·끊는다 */
class FakeNet {
  conns = [];
  factory = (events) => {
    const c = {
      events, sent: [], isOpen: false, closed: false,
      send(text) { if (this.isOpen) this.sent.push(JSON.parse(text)); },
      close() { if (this.closed) return; this.closed = true; this.isOpen = false; queueMicrotask(() => events.close()); },
    };
    this.conns.push(c);
    return c;
  };
  get last() { return this.conns.at(-1); }
  async open(c = this.last) { c.isOpen = true; c.events.open(); await settle(); }
  async deliver(msg, c = this.last) { c.events.message(JSON.stringify(msg)); await settle(); }
  /** 서버 쪽에서 끊김 */
  async drop(c = this.last, code = undefined) { c.isOpen = false; c.closed = true; c.events.close(code); await settle(); }
  sentOf(type, c = this.last) { return c.sent.filter((m) => m.type === type); }
}

function fakeHost() {
  const h = {
    doc: null, events: [], external: [], composing: false, caret: null, encrypted: false, opened: [],
    notices: () => h.events.filter((e) => e.type === 'notice').map((e) => e.notice.code),
    of: (type) => h.events.filter((e) => e.type === type),
  };
  h.host = {
    doc: () => h.doc,
    ensureDoc: async () => { if (!h.doc) h.doc = new wasm.HwpDocument(blankBytes()); },
    isEncrypted: () => h.encrypted,
    exportState: () => h.doc.collabExportState(),
    openDoc: async (bytes, info) => { h.opened.push(info); h.doc = new wasm.HwpDocument(bytes[0] === 0x1f ? gunzipSync(bytes) : bytes); h.onDoc?.(h.doc); },
    layoutPolicyHolds: () => true,
    applyExternal: (kind, fn) => { h.external.push(kind); return fn(); },
    captureCaret: () => (h.caret ? { text: h.caret } : null),
    restoreCaret: (snap, moved) => { h.caret = moved ?? snap.text; },
    isComposing: () => h.composing,
    event: (e) => h.events.push(e),
    log: () => {},
  };
  return h;
}

/** 빈 문서에 글을 넣은 상태(gzip, base64) — welcome.base·state 기록의 data */
function stateWith(text = '') {
  const d = new wasm.HwpDocument(blankBytes());
  if (text) d.insertText(0, 0, 0, text);
  const s = bytesToBase64(d.collabExportState());
  d.free();
  return s;
}
const op = (text) => ({ kind: 'op', m: 'insertText', a: [0, 0, 0, text] });
/** 기록 비교는 이름·인자만(엔진이 meta·ctx 를 붙일 수 있다) */
const shape = (entries) => entries.map((e) => (e.kind === 'op' ? { kind: e.kind, m: e.m, a: e.a } : e));
const USER = { sub: 'u-a', name: 'A', scope: ['edit'] };

/**
 * 세션을 띄우고 방에 들어간 상태까지. `layout`(12단계): 호스트가 미룬 쪽 나누기를 끝낼 줄 알고(flushLayout — 부른 횟수
 * h.layoutFlushes), 문서 호출이 studio 플러그인처럼 `session.intercept` 를 지난다.
 */
async function joined({ generation = 1, user = USER, getToken, maxMessageBytes = 1_000_000, base = stateWith(), layout = false, fast } = {}) {
  const clock = new FakeClock();
  const net = new FakeNet();
  const h = fakeHost();
  const tokens = [];
  const s = new CollabSession({
    room: 'r', name: 'anon', clientId: 'A', transport: net.factory, host: h.host, clock, ...(fast === undefined ? {} : { fast }),
    getToken: getToken ?? (({ reason }) => { tokens.push(reason); return `t-${reason}`; }),
  });
  if (layout) {
    h.layoutFlushes = 0;
    h.host.flushLayout = () => { h.layoutFlushes += 1; h.doc.collabFlushLayout(); };
    h.onDoc = (doc) => routeCalls(doc, (name, args, invoke, target) => s.intercept(name, args, invoke, target));
  }
  s.start();
  await net.open();
  await net.deliver({ type: 'welcome', seq: 0, base, log: [], generation, user, maxMessageBytes });
  return { s, clock, net, h, tokens };
}
/** 내 편집 하나(studio 의 문서 호출 가로채기와 같은 길) */
function edit(s, h, text) {
  return s.engine.intercept('insertText', [0, 0, 0, text], () => h.doc.insertText(0, 0, 0, text), h.doc);
}

test('들어오기: hello(토큰 connect) → welcome → 문서 열기·joined·권한·이름, digest 보고와 커서 보내기', async () => {
  const { s, clock, net, h } = await joined();
  const [hello] = net.sentOf('hello');
  assert.deepEqual(hello, { type: 'hello', room: 'r', clientId: 'A', name: 'anon', engine: ENGINE_FINGERPRINT, token: 't-connect' });
  const st = s.status();
  assert.equal(st.ready, true);
  assert.equal(s.phase, 'synced');
  assert.equal(s.name, 'A', 'welcome.user.name 으로 바뀜');
  assert.deepEqual(h.notices(), ['joined']);
  assert.deepEqual(h.of('admitted').map((e) => e.user?.sub), ['u-a']);
  assert.ok(h.doc, '문서를 열었다');
  await clock.advance(1000);
  const [digest] = net.sentOf('digest');
  assert.equal(digest.seq, 0);
  assert.equal(digest.digest, h.doc.collabDigest());
  h.caret = { section: 0, para: 0, offset: 0 };
  await clock.advance(150);
  assert.deepEqual(net.sentOf('cursor').at(-1), { type: 'cursor', seq: 0, caret: { section: 0, para: 0, offset: 0 } });
  // status 는 studio __collab.status() 의 필드를 그대로 갖는다
  for (const k of ['room', 'name', 'clientId', 'lastSeq', 'inflight', 'ready', 'resyncing', 'left', 'desynced', 'desyncReason', 'connection',
    'pending', 'unsent', 'sentEntries', 'droppedTotal', 'replacedAcks', 'lastDigest', 'digestSentSeq', 'resyncCount', 'engine', 'cursors',
    'reconnects', 'disconnectedAt', 'inflightBatch', 'user', 'fast']) assert.ok(k in st, k);
  s.dispose();
});

test('digest: 바쁜 동안은 한 간격마다만 다시 보고(0ms 로 다시 걸지 않음), 한가해지면(확정) 곧 보고한다', async () => {
  const { s, clock, net, h } = await joined();
  await clock.advance(1000);
  assert.equal(net.sentOf('digest').length, 1, '들어온 뒤 한 번');
  edit(s, h, 'a');
  await settle();
  // 내 묶음이 확정되기 전에 남의 묶음이 온다 → 보고를 잡지만 바쁘다(inflight). 예전에는 여기서 0ms 로 계속 다시 걸렸다.
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [op('X')] });
  let before = clock.waits.length;
  await clock.advance(10_000);
  let waits = clock.waits.slice(before);
  assert.ok(waits.length <= 12 && waits.filter((w) => w === 0).length === 0, `10초 동안 타이머 [${waits.join(',')}]`);
  assert.equal(net.sentOf('digest').length, 1, '바쁜 동안 보고하지 않음');
  await clock.advance(300);
  await net.deliver({ type: 'ops', seq: 2, clientId: 'A', entries: [op('a')], batchId: 'A:1' });
  await clock.advance(0);
  const reports = net.sentOf('digest');
  assert.equal(reports.length, 2, '확정되자 1초 뒤로 걸어 둔 타이머를 당겨 곧 보고');
  assert.deepEqual([reports[1].seq, reports[1].digest], [2, h.doc.collabDigest()]);
  // 끊긴 동안도 같다: 남의 묶음으로 보고를 잡은 뒤 끊김
  edit(s, h, 'b');
  await settle();
  await net.deliver({ type: 'ops', seq: 3, clientId: 'B', entries: [op('Y')] });
  await net.drop();
  before = clock.waits.length;
  await clock.advance(10_000);
  waits = clock.waits.slice(before);
  assert.ok(waits.length <= 14 && waits.filter((w) => w === 0).length === 0, `끊긴 10초 동안 타이머 [${waits.join(',')}]`);
  s.dispose();
});

test('내 편집: 묶음(batchId) 보내기 → reject 면 미확정 앞에 되돌려 다시 보냄, 늦은 옛 reject 는 무시, 확정(ops 메아리)', async () => {
  const { s, net, h } = await joined();
  edit(s, h, 'a');
  await settle();
  let ops = net.sentOf('ops');
  assert.equal(ops.length, 1);
  assert.deepEqual([ops[0].base, ops[0].batchId, shape(ops[0].entries)], [0, 'A:1', [op('a')]]);
  assert.equal(s.status().inflight, 1);
  assert.equal(s.hasUnconfirmedEdits(), true);
  await net.deliver({ type: 'reject', seq: 0, batchId: 'A:1' });
  ops = net.sentOf('ops');
  assert.equal(ops.length, 2);
  assert.deepEqual([ops[1].batchId, shape(ops[1].entries)], ['A:2', [op('a')]]);
  await net.deliver({ type: 'reject', seq: 0, batchId: 'A:1' }); // 늦게 온 옛 묶음의 reject
  assert.equal(net.sentOf('ops').length, 2);
  await net.deliver({ type: 'ops', seq: 1, clientId: 'A', entries: [op('a')], batchId: 'A:2' });
  assert.deepEqual([s.lastSeq, s.status().inflight, s.phase, s.hasUnconfirmedEdits()], [1, 0, 'synced', false]);
  assert.equal(paragraphs(h.doc)[0], 'a');
  s.dispose();
});

test('원격 묶음: 되감기·보정으로 반영하고 캐럿을 옮김 / seq 가 건너뛰면 재동기화 → welcome(resync) 로 제자리 맞춤', async () => {
  const { s, net, h } = await joined();
  h.caret = { section: 0, para: 0, offset: 0 };
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [op('XY')] });
  assert.equal(paragraphs(h.doc)[0], 'XY');
  assert.ok(h.external.includes('remote'));
  assert.equal(s.lastSeq, 1);
  await net.deliver({ type: 'ops', seq: 3, clientId: 'B', entries: [op('Q')] });
  assert.equal(net.sentOf('resync').length, 1);
  assert.equal(s.phase, 'resyncing');
  const docBefore = h.doc;
  await net.deliver({ type: 'welcome', seq: 3, base: stateWith('서버'), log: [], resync: true, generation: 1 });
  assert.equal(h.doc, docBefore, '문서 객체는 그대로(제자리)');
  assert.equal(paragraphs(h.doc)[0], '서버');
  assert.deepEqual([s.lastSeq, s.phase], [3, 'synced']);
  assert.ok(h.notices().includes('resynced'));
  s.dispose();
});

test('replaced: 서버가 내 묶음의 state 를 다시 쓴 바이트로 확정 → 확정 상태를 S 로 두고 뒤 미확정을 그대로 다시 얹음', async () => {
  const { s, net, h } = await joined();
  edit(s, h, 'a');
  await settle();
  edit(s, h, 'b'); // inflight 동안 쌓인 미확정
  await settle();
  assert.equal(net.sentOf('ops').length, 1);
  await net.deliver({ type: 'ops', seq: 1, clientId: 'A', entries: [{ kind: 'state', data: stateWith('a') }], batchId: 'A:1', replaced: true });
  assert.equal(s.status().replacedAcks, 1);
  assert.ok(h.external.includes('replaced'));
  assert.equal(paragraphs(h.doc)[0], 'ba', 'R(S) 위에 b 를 다시 얹음');
  const ops = net.sentOf('ops');
  assert.deepEqual([ops.length, ops[1].base, shape(ops[1].entries)], [2, 1, [op('b')]], '남은 미확정을 이어 보냄');
  s.dispose();
});

test('끊김: 지수 백오프로 다시 붙고 hello 에 lastSeq·generation, 따라잡기 안의 내 묶음(batchId)은 확정', async () => {
  const { s, clock, net, h, tokens } = await joined({ generation: 7 });
  edit(s, h, 'a');
  await settle();
  await net.drop();
  assert.equal(s.phase, 'closed');
  assert.equal(h.of('disconnected').length, 1);
  await clock.advance(499);
  assert.equal(net.conns.length, 1);
  await clock.advance(1);
  assert.equal(net.conns.length, 2, '500ms 뒤 다시 연결');
  await net.drop(); // 열리기 전에 또 끊김 → 1000ms
  await clock.advance(999);
  assert.equal(net.conns.length, 2);
  await clock.advance(1);
  assert.equal(net.conns.length, 3);
  edit(s, h, 'b'); // 끊긴 동안 쌓인 편집
  await settle();
  await net.open();
  const [hello] = net.sentOf('hello');
  assert.deepEqual([hello.lastSeq, hello.generation, hello.token], [0, 7, 't-reconnect']);
  assert.deepEqual(tokens, ['connect', 'reconnect']);
  assert.equal(net.sentOf('ops').length, 0, '서버 답 전에는 보내지 않음(resuming)');
  await net.deliver({ type: 'catchup', seq: 2, log: [
    { seq: 1, clientId: 'B', entries: [op('X')] },
    { seq: 2, clientId: 'A', batchId: 'A:1', entries: [op('a')] },
  ] });
  assert.deepEqual([s.lastSeq, s.status().reconnects], [2, 1]);
  assert.deepEqual(h.of('reconnected').length, 1);
  assert.ok(h.notices().includes('reconnected'));
  const ops = net.sentOf('ops');
  assert.deepEqual([ops.length, ops[0].base, ops[0].entries.length, ops[0].entries[0].a.at(-1)], [1, 2, 1, 'b'], '끊긴 동안의 편집만(남의 X 뒤로 보정) 이어 보냄');
  assert.equal(paragraphs(h.doc)[0].length, 3);
  s.dispose();
});

test('따라잡기에 내 묶음이 없으면(서버에 닿지 않음) 미확정 앞에 되돌려 다시 보낸다', async () => {
  const { s, clock, net, h } = await joined();
  edit(s, h, 'a');
  await settle();
  await net.drop();
  await clock.advance(500);
  await net.open();
  await net.deliver({ type: 'catchup', seq: 1, log: [{ seq: 1, clientId: 'B', entries: [op('X')] }] });
  const ops = net.sentOf('ops');
  assert.equal(ops.length, 1);
  assert.deepEqual([ops[0].base, ops[0].batchId], [1, 'A:2']);
  s.dispose();
});

test('세대가 바뀌어 welcome 이 오면 resume-fallback: 미확정을 버리고 서버 문서로, 다음 hello 는 새 세대', async () => {
  const { s, clock, net, h } = await joined({ generation: 1 });
  edit(s, h, 'zz');
  await settle();
  await net.drop();
  await clock.advance(500);
  await net.open();
  await net.deliver({ type: 'welcome', seq: 5, base: stateWith('새 세대'), log: [], generation: 2, user: USER });
  assert.ok(h.notices().includes('resume-fallback'));
  assert.equal(h.of('reconnected').length, 1);
  assert.equal(paragraphs(h.doc)[0], '새 세대');
  assert.deepEqual([s.lastSeq, s.status().inflight, s.status().pending], [5, 0, 0]);
  await net.drop();
  await clock.advance(500);
  await net.open();
  assert.equal(net.sentOf('hello')[0].generation, 2);
  s.dispose();
});

test('9단계 P3: 연결 중 만료로 서버가 닫으면 끊김 안내 없이 곧바로 새 토큰으로 다시 붙어 따라잡고, 받은 것이 없으면 다시 연결 안내도 없다', async () => {
  const asked = [];
  const { s, clock, net, h } = await joined({ getToken: ({ reason }) => { asked.push(reason); return `t-${reason}`; } });
  edit(s, h, 'a');
  await settle();
  const [ops] = net.sentOf('ops');
  await net.deliver({ type: 'unauthorized', reason: 'expired' });
  await net.drop(net.last, 4401);
  assert.deepEqual(h.of('disconnected'), [], '끊김 배너를 띄우지 않는다');
  await clock.advance(0);
  assert.equal(net.conns.length, 2, '백오프 없이 곧바로 다시 연결');
  await net.open();
  const [hello] = net.sentOf('hello');
  assert.equal(hello.token, 't-expired', '받아 둔 새 토큰');
  assert.equal(hello.lastSeq, 0, '따라잡기로 다시 붙는다');
  await net.deliver({ type: 'catchup', seq: 1, log: [{ seq: 1, clientId: 'A', batchId: ops.batchId, entries: ops.entries }], user: USER, maxMessageBytes: 1_000_000 });
  assert.equal(s.hasUnconfirmedEdits(), false, '끊길 때 보낸 묶음은 확정');
  assert.equal(h.notices().includes('reconnected'), false, '내 묶음 확정뿐이면 다시 연결 안내도 없다');
  // 다음 만료도 같다(방에 들어가면 갱신 횟수를 되돌린다)
  await net.deliver({ type: 'unauthorized', reason: 'expired' });
  await net.drop(net.last, 4401);
  await clock.advance(0);
  await net.open();
  await net.deliver({ type: 'catchup', seq: 1, log: [], user: USER, maxMessageBytes: 1_000_000 });
  assert.equal(h.events.filter((e) => e.type === 'notice' && e.notice.code === 'reconnected' && e.notice.received === 0).length, 0, '받은 것 없는 따라잡기는 알리지 않음');
  assert.deepEqual(h.of('disconnected'), []);
  assert.deepEqual(asked, ['connect', 'expired', 'expired']);
  // 보통 끊김은 그대로 알리고 백오프한다
  await net.drop();
  assert.equal(h.of('disconnected').length, 1);
  const n = net.conns.length;
  await clock.advance(0);
  assert.equal(net.conns.length, n, '보통 끊김은 백오프');
  s.dispose();
});

test('9단계 Q7: draining 은 연결을 둔 채 안내만, 서버 판이 바뀌면(incompatible) 확정 안 된 편집 수를 싣고 나간다 — 다시 붙지 않는다', async () => {
  const { s, clock, net, h } = await joined();
  await net.deliver({ type: 'draining' });
  const lines = h.events.filter((e) => e.type === 'notice' && e.notice.code === 'draining').flatMap((e) => noticeTexts(e.notice));
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /새 판으로 올립니다/);
  assert.equal(s.phase === 'left', false, '연결은 그대로');
  // 서버가 내려간 동안 친 글(보내지 못함) → 새 엔진으로 다시 뜬 서버가 incompatible
  await net.drop();
  edit(s, h, 'q');
  await settle();
  await clock.advance(1000);
  await net.open();
  await net.deliver({ type: 'incompatible', engine: 'NEW-ENGINE' });
  const [left] = h.of('left');
  assert.deepEqual(left.reason, { code: 'incompatible', unsent: 1 });
  const banner = leftBanner(left.reason);
  assert.equal(banner.kind, 'incompatible');
  assert.match(banner.text, /판이 바뀌었습니다\. 새로고침하면 새 판으로 다시 들어옵니다/);
  assert.match(banner.text, /확정하지 않은 편집 1건은 이 화면에만 있고 새로고침하면 사라집니다\. 남기려면 먼저 파일로 저장하세요/);
  const n = net.conns.length;
  await clock.advance(60_000);
  assert.equal(net.conns.length, n, '나간 뒤에는 다시 붙지 않음');
  // 확정 안 된 편집이 없으면 그 말은 붙이지 않는다
  assert.equal(leftBanner({ code: 'incompatible', unsent: 0 }).text, '공동편집 서버의 판이 바뀌었습니다. 새로고침하면 새 판으로 다시 들어옵니다');
  s.dispose();
});

test('9단계 P3: changed 는 지금 토큰으로 곧바로 다시 붙어 새 권한(admitted)을 받고, revoked 는 나간다', async () => {
  const { s, clock, net, h, tokens } = await joined();
  await net.deliver({ type: 'unauthorized', reason: 'changed' });
  await net.drop(net.last, 4401);
  await clock.advance(0);
  await net.open();
  assert.equal(net.sentOf('hello')[0].token, 't-reconnect');
  await net.deliver({ type: 'catchup', seq: 0, log: [], user: { ...USER, scope: ['view'] }, maxMessageBytes: 1_000_000 });
  assert.deepEqual(h.of('admitted').map((e) => e.user?.scope), [USER.scope, ['view']], '새 권한');
  assert.deepEqual(h.of('disconnected'), []);
  assert.deepEqual(tokens, ['connect', 'reconnect']);
  await net.deliver({ type: 'unauthorized', reason: 'revoked' });
  const [left] = h.of('left');
  assert.deepEqual(left.reason, { code: 'unauthorized', reason: 'revoked', unsent: 0 });
  assert.match(leftBanner(left.reason).text, /거두어져/);
  const n = net.conns.length;
  await clock.advance(30_000);
  assert.equal(net.conns.length, n, '나간 뒤에는 다시 붙지 않음');
  s.dispose();
});

test('unauthorized: expired 는 한 번 새 토큰으로 다시 붙고, 또 오면 left{unauthorized, unsent} — 다시 붙지 않는다', async () => {
  const asked = [];
  const { s, clock, net, h } = await joined({ getToken: ({ reason }) => { asked.push(reason); return `t-${reason}-${asked.length}`; } });
  await net.deliver({ type: 'unauthorized', reason: 'expired' });
  assert.deepEqual(asked, ['connect', 'expired']);
  await net.drop();
  await clock.advance(500);
  await net.open();
  assert.equal(net.sentOf('hello')[0].token, 't-expired-2', '받아 둔 새 토큰');
  edit(s, h, 'q'); // resuming 이라 보내지 못한 편집
  await settle();
  await net.deliver({ type: 'unauthorized', reason: 'expired' });
  const [left] = h.of('left');
  assert.deepEqual(left.reason, { code: 'unauthorized', reason: 'expired', unsent: 1 });
  assert.equal(leftBanner(left.reason).kind, 'unauthorized');
  assert.match(leftBanner(left.reason).text, /보내지 못한 편집 1건/);
  assert.equal(s.phase, 'left');
  assert.equal(net.last.closed, true);
  const n = net.conns.length;
  await clock.advance(30_000);
  assert.equal(net.conns.length, n, '나간 뒤에는 다시 붙지 않음');
  assert.equal(s.hasUnconfirmedEdits(), false);
  s.dispose();
});

test('unauthorized: 고칠 수 없는 이유(missing)는 곧바로 left', async () => {
  const { s, net, h } = await joined();
  await net.deliver({ type: 'unauthorized', reason: 'missing' });
  assert.deepEqual(h.of('left')[0].reason, { code: 'unauthorized', reason: 'missing', unsent: 0 });
  s.dispose();
});

test('재동기화가 1분에 3회를 넘으면 desynced(멈춤), 1분이 지나면 다시 셈', async () => {
  const { s, clock, net, h } = await joined();
  for (let i = 1; i <= 3; i += 1) {
    await net.deliver({ type: 'diverged', seq: 0 });
    assert.equal(s.phase, 'resyncing');
    await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true });
    assert.equal(s.phase, 'synced');
  }
  await net.deliver({ type: 'diverged', seq: 0 });
  assert.equal(s.phase, 'desynced');
  const [d] = h.of('desynced');
  assert.equal(d.cause.code, 'limit');
  assert.equal(d.cause.last.code, 'diverged');
  assert.match(s.status().desyncReason, /재동기화가 1분에 3회를 넘었습니다 \(참여자 간 문서 지문이 다릅니다/);
  assert.equal(s.engine.pendingCount, 0);
  s.dispose();

  const b = await joined();
  for (let i = 0; i < 3; i += 1) {
    await b.net.deliver({ type: 'diverged', seq: 0 });
    await b.net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true });
  }
  await b.clock.advance(61_000);
  await b.net.deliver({ type: 'diverged', seq: 0 });
  assert.equal(b.s.phase, 'resyncing', '창 밖의 재동기화는 세지 않음');
  b.s.dispose();
});

test('조합 중에는 원격을 보류했다가 조합이 끝나면 순서대로 처리하고 내 편집을 보냄', async () => {
  const { s, net, h } = await joined();
  h.composing = true;
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [op('X')] });
  assert.equal(s.lastSeq, 0, '보류');
  edit(s, h, 'a');
  await settle();
  assert.equal(net.sentOf('ops').length, 0, '조합 중에는 보내지 않음');
  h.composing = false;
  s.compositionEnded();
  await settle();
  assert.equal(s.lastSeq, 1);
  const ops = net.sentOf('ops');
  assert.deepEqual([ops.length, ops[0].base], [1, 1]);
  s.dispose();
});

test('too-large: 편집 메시지가 상한을 넘으면 보내지 않고 안내와 재동기화 / 서버의 too-large base 면 나감', async () => {
  const { s, net, h } = await joined({ maxMessageBytes: 200 });
  edit(s, h, '가'.repeat(200));
  await settle();
  assert.equal(net.sentOf('ops').length, 0);
  assert.ok(h.notices().includes('too-large'));
  assert.equal(net.sentOf('resync').length, 1);
  assert.equal(s.phase, 'resyncing');
  assert.equal(resyncCauseText({ code: 'too-large', limit: 200, side: 'local' }), '편집이 메시지 상한 200바이트를 넘음');
  await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true });
  await net.deliver({ type: 'too-large', what: 'base', bytes: 1, limit: 1 });
  assert.equal(h.of('left')[0].reason.code, 'base-too-large');
  s.dispose();
});

test('9단계 P5 바이트 잣대: 글자 수로는 상한 안이어도 UTF-8 바이트로 넘으면 보내지 않고 재동기화, ASCII 는 그대로 보냄', async () => {
  for (const sample of ['abc', '가나다', 'a😀b', JSON.stringify('\ud800x'), '\u07ff\u0800\uffff', '😀'.repeat(50) + '가'.repeat(50)]) {
    assert.equal(utf8Length(sample), Buffer.byteLength(sample), sample);
  }
  assert.equal(utf8Length('\ud800'), Buffer.byteLength('\ud800'), '짝 없는 서로게이트(U+FFFD 3바이트)');
  assert.equal(utf8Length('\ud800a'), Buffer.byteLength('\ud800a'));
  const { s, net, h } = await joined({ maxMessageBytes: 600 });
  edit(s, h, 'a'.repeat(300));
  await settle();
  assert.equal(net.sentOf('ops').length, 1, 'ASCII 300자 묶음은 상한 안');
  const [sent] = net.sentOf('ops');
  await net.deliver({ type: 'ops', seq: 1, clientId: 'A', entries: sent.entries, batchId: sent.batchId });
  edit(s, h, '가'.repeat(200));
  await settle();
  const payload = JSON.stringify({ type: 'ops', base: 1, entries: [op('가'.repeat(200))], batchId: 'A:2' });
  assert.ok(payload.length < 600 && Buffer.byteLength(payload) > 600, '글자 수로는 안, 바이트로는 밖');
  assert.equal(net.sentOf('ops').length, 1, '한글 200자 묶음은 보내지 않음');
  assert.ok(h.notices().includes('too-large'));
  assert.equal(s.phase, 'resyncing');
  s.dispose();
});

test('9단계 P5 연결 수 한도: limited(connections) → 안내, 서버가 닫으면 retryAfterMs 뒤 다시 붙고 미확정은 그대로 보냄', async () => {
  const { s, clock, net, h } = await joined();
  await net.deliver({ type: 'limited', what: 'connections', scope: 'user', retryAfterMs: 30_000 });
  const [line] = noticeTexts(h.events.filter((e) => e.type === 'notice').at(-1).notice);
  assert.match(line.text, /다른 창을 닫으면 30초 뒤 다시 연결/);
  const first = net.last;
  await net.drop(first, 4429);
  edit(s, h, '끊긴 동안');
  await settle();
  assert.equal(s.status().pending, 1);
  await clock.advance(29_000);
  assert.equal(net.last, first, '30초 전에는 다시 붙지 않는다');
  await clock.advance(1_000);
  assert.notEqual(net.last, first, '30초 뒤 다시 붙는다');
  await net.open();
  const [hello] = net.sentOf('hello');
  assert.equal(hello.lastSeq, 0, '다시 붙음(따라잡기)');
  await net.deliver({ type: 'catchup', seq: 0, log: [], maxMessageBytes: 1_000_000, user: USER });
  assert.equal(net.sentOf('ops').length, 1, '미확정을 보냄');
  // 한도로 늦춘 것은 한 번만 — 다음 끊김은 보통 백오프
  await net.drop();
  assert.ok(clock.waits.at(-1) <= 1000, `다음 끊김은 보통 백오프 (${clock.waits.at(-1)})`);
  s.dispose();
});

test('9단계 P5 resync 한도: limited(resync) → 재동기화 상태로 기다렸다가 그때 다시 청함(내 1분 3회 셈에는 안 넣음)', async () => {
  const { s, clock, net } = await joined();
  await net.deliver({ type: 'diverged', seq: 0 });
  assert.equal(net.sentOf('resync').length, 1);
  await net.deliver({ type: 'limited', what: 'resync', retryAfterMs: 5_000 });
  assert.equal(s.phase, 'resyncing');
  await clock.advance(4_900);
  assert.equal(net.sentOf('resync').length, 1);
  await clock.advance(100);
  assert.equal(net.sentOf('resync').length, 2, '알린 때에 다시 청함');
  assert.equal(s.status().resyncCount, 1);
  await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true });
  assert.equal(s.phase, 'synced');
  s.dispose();
});

test('9단계 P5 1009: 서버가 메시지 상한으로 끊으면 같은 묶음을 다시 보내지 않고 재동기화(lastSeq 없이 hello → welcome 제자리)', async () => {
  const { s, clock, net, h } = await joined();
  edit(s, h, '보낸 묶음');
  await settle();
  assert.equal(net.sentOf('ops').length, 1);
  await net.drop(net.last, 1009);
  assert.ok(h.notices().includes('too-large'));
  assert.equal(s.phase, 'closed');
  await clock.advance(1000);
  await net.open();
  const [hello] = net.sentOf('hello');
  assert.equal(hello.lastSeq, undefined, '따라잡기가 아니라 다시 받기');
  await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], user: USER, maxMessageBytes: 1_000_000 });
  assert.equal(s.phase, 'synced');
  assert.equal(s.status().pending, 0, '미확정을 버림');
  assert.equal(net.sentOf('ops').length, 0, '같은 묶음을 다시 보내지 않음');
  s.dispose();
});

test('9단계 Q3 메모 시각: 서버가 시각을 바꾼 확정(replaced)을 받으면 내 메모의 시각이 서버 값이 되고 문서가 받는 쪽과 같다', async () => {
  const { s, net, h } = await joined({ base: stateWith('메모를 달 문단') });
  const json = JSON.stringify({ author: 'A', text: '내 메모' });
  s.engine.intercept('insertMemo', [0, 0, 0, 3, json], () => h.doc.insertMemo(0, 0, 0, 3, json), h.doc);
  await settle();
  const [sent] = net.sentOf('ops');
  const mine = sent.entries[0];
  assert.equal(mine.m, 'insertMemo');
  assert.equal(typeof mine.ctx?.memoTime, 'string', '보낸 쪽이 정한 시각을 싣는다');
  const localDate = JSON.parse(h.doc.getMemoList())[0].date;
  // 서버: 2020-02-02 02:02:02 UTC 로 바꿔 replaced 확정
  const serverTicks = (116_444_736_000_000_000n + BigInt(Date.UTC(2020, 1, 2, 2, 2, 2)) * 10_000n).toString();
  const confirmed = [{ ...mine, ctx: { ...mine.ctx, memoTime: serverTicks } }];
  await net.deliver({ type: 'ops', seq: 1, clientId: 'A', entries: confirmed, batchId: sent.batchId, replaced: true });
  const memos = JSON.parse(h.doc.getMemoList());
  assert.equal(memos.length, 1, '메모 하나(겹쳐 넣지 않음)');
  assert.ok(memos[0].date.startsWith('2020-02-0'), `내 메모 시각이 서버 값으로 (${localDate} → ${memos[0].date})`);
  assert.notEqual(memos[0].date, localDate);
  assert.equal(s.status().replacedAcks, 1);
  assert.equal(s.status().pending, 0);
  // 받는 쪽: 기준점 + 서버 기록
  const other = new wasm.HwpDocument(gunzipSync(Buffer.from(stateWith('메모를 달 문단'), 'base64')));
  other.collabSetMemoTime(serverTicks);
  other.insertMemo(0, 0, 0, 3, json);
  other.collabSetMemoTime('');
  assert.equal(h.doc.collabDigest(), other.collabDigest(), '보낸 쪽 = 받는 쪽');
  other.free();
  s.dispose();
});

test('첫 참여자: 빈 방(base null)이면 지금 문서를 base 로 올리고 같은 바이트로 다시 연다 / 암호 문서는 허용될 때만', async () => {
  const clock = new FakeClock();
  const net = new FakeNet();
  const h = fakeHost();
  const s = new CollabSession({ room: 'r', name: 'A', clientId: 'A', transport: net.factory, host: h.host, clock });
  s.start();
  await net.open();
  assert.equal(net.sentOf('hello')[0].token, undefined, '토큰 공급자가 없으면 토큰 없음');
  await net.deliver({ type: 'welcome', seq: 0, base: null, log: [] });
  const [base] = net.sentOf('base');
  assert.ok(base.data.length > 0);
  assert.equal(base.encryptedSource, undefined);
  assert.equal(s.status().ready, true);
  s.dispose();

  const h2 = fakeHost();
  h2.encrypted = true;
  const net2 = new FakeNet();
  const s2 = new CollabSession({ room: 'r', name: 'A', clientId: 'A2', transport: net2.factory, host: h2.host, clock: new FakeClock() });
  s2.start();
  await net2.open();
  await net2.deliver({ type: 'welcome', seq: 0, base: null, log: [] });
  assert.equal(h2.of('left')[0].reason.code, 'encrypted');
  assert.equal(net2.sentOf('base').length, 0);
  s2.dispose();
});

test('8단계 E4: 원래 암호 문서였던 방이면 문서를 열 때 encryptedSource 를 넘긴다 — welcome 의 표시, 또는 내가 암호 문서로 연 방', async () => {
  const enter = async (welcome, encrypted = false) => {
    const net = new FakeNet();
    const h = fakeHost();
    h.encrypted = encrypted;
    if (welcome.base === null) h.doc = new wasm.HwpDocument(blankBytes());
    const s = new CollabSession({ room: 'r', name: 'A', clientId: 'A', transport: net.factory, host: h.host, clock: new FakeClock() });
    s.start();
    await net.open();
    await net.deliver({ type: 'welcome', seq: 0, log: [], generation: 1, user: USER, ...welcome });
    return { s, net, h };
  };
  // welcome 에 표시가 있는 방: 열 때 넘기고, 상태에도 남고, 안내는 그대로 한 번
  const a = await enter({ base: stateWith('가'), encryptedSource: true });
  assert.deepEqual(a.h.opened, [{ encryptedSource: true }]);
  assert.equal(a.s.status().encryptedSource, true);
  assert.equal(a.h.notices().filter((c) => c === 'encrypted-source').length, 1);
  a.s.dispose();
  // 표시 없는 방
  const b = await enter({ base: stateWith('가') });
  assert.deepEqual(b.h.opened, [{ encryptedSource: false }]);
  assert.equal(b.s.status().encryptedSource, false);
  b.s.dispose();
  // 첫 참여자가 암호 문서로 연 방(서버가 허용): base 에 표시를 싣고, 같은 바이트로 다시 열 때도 넘긴다
  const c = await enter({ base: null, allowEncrypted: true }, true);
  assert.equal(c.net.sentOf('base')[0].encryptedSource, true);
  assert.deepEqual(c.h.opened, [{ encryptedSource: true }]);
  assert.equal(c.s.status().encryptedSource, true);
  c.s.dispose();
  // 첫 참여자가 평문 문서로 연 방
  const d = await enter({ base: null });
  assert.equal(d.net.sentOf('base')[0].encryptedSource, undefined);
  assert.deepEqual(d.h.opened, [{ encryptedSource: false }]);
  d.s.dispose();
});

test('편집기가 문서를 바꾸면(세션이 일으킨 것이 아니면) swapped 로 나감, 호스트가 나가게 할 수도 있음', async () => {
  const { s, h } = await joined();
  s.documentSwapped();
  assert.deepEqual(h.of('left').map((e) => e.reason), [{ code: 'swapped' }]);
  const b = await joined();
  b.s.leave({ code: 'host', detail: '바깥 시스템에서 접속 정보를 받지 못했습니다' });
  assert.equal(leftBanner(b.h.of('left')[0].reason).text, '공동편집에서 나왔습니다 (바깥 시스템에서 접속 정보를 받지 못했습니다)');
  s.dispose();
  b.s.dispose();
});

test('다른 사람 커서: 받으면 목록에, 원격 편집 지도로 옮기고, cursor-leave·끊김에 지움', async () => {
  const { s, net, h } = await joined({ base: stateWith('hello') });
  await net.deliver({ type: 'cursor', clientId: 'B', name: 'B', seq: 0, caret: { section: 0, para: 0, offset: 2 } });
  assert.deepEqual([...s.cursors.keys()], ['B']);
  await net.deliver({ type: 'ops', seq: 1, clientId: 'C', entries: [op('XYZ')] });
  assert.equal(s.cursors.get('B').caret.offset, 5, '앞에 넣은 글만큼 옮김');
  await net.deliver({ type: 'cursor-leave', clientId: 'B' });
  assert.equal(s.cursors.size, 0);
  await net.deliver({ type: 'cursor', clientId: 'D', name: 'D', seq: 1, caret: null });
  await net.drop();
  assert.equal(s.cursors.size, 0);
  assert.ok(h.of('cursors').length >= 4);
  s.dispose();
});

test('왕복 점검 알림: 방에 있는 동안 뒤에서 끝난 결과(경고·점검 못 함)를 roundtrip 메시지로 받아 한 번 알림, 통과면 무시', async () => {
  const { s, net, h } = await joined();
  await net.deliver({ type: 'roundtrip', roundtrip: { ok: true, lost: [], irDiff: 0 } });
  assert.equal(h.notices().filter((c) => c === 'roundtrip').length, 0);
  const timeout = { ok: null, reason: 'timeout', lost: [], irDiff: 0 };
  await net.deliver({ type: 'roundtrip', roundtrip: timeout });
  await net.deliver({ type: 'roundtrip', roundtrip: timeout });
  const notes = h.events.filter((e) => e.type === 'notice' && e.notice.code === 'roundtrip');
  assert.equal(notes.length, 1, '한 번만');
  assert.match(noticeTexts(notes[0].notice)[0].text, /^왕복 점검 못 함\(시간 초과\)/);
  s.dispose();
  // welcome 에서 이미 받았으면 알림 메시지로 다시 알리지 않는다
  const b = await joined({ });
  await b.net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true, roundtrip: timeout });
  await b.net.deliver({ type: 'roundtrip', roundtrip: timeout });
  assert.equal(b.h.notices().filter((c) => c === 'roundtrip').length, 1);
  b.s.dispose();
});

test('10단계 R10 잃음 보고로 저장본을 쓰지 않음: welcome·content-loss 로 받아 바뀔 때만 알리고, count 0 이면 풀렸다고 한 번', async () => {
  // 뒤에 들어온 참여자: welcome 에 실려 온다
  const a = await joined();
  await a.net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true, contentLoss: { seq: 0, count: 1, codes: ['fieldListChanged'] } });
  // 같은 것을 다시 받으면(재동기화 welcome·알림) 다시 알리지 않는다
  await a.net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], resync: true, contentLoss: { seq: 0, count: 1, codes: ['fieldListChanged'] } });
  await a.net.deliver({ type: 'content-loss', seq: 3, count: 1, codes: ['fieldListChanged'] });
  let notes = a.h.events.filter((e) => e.type === 'notice' && e.notice.code === 'content-loss');
  assert.equal(notes.length, 1, '한 번만');
  assert.deepEqual(notes[0].notice, { code: 'content-loss', count: 1, codes: ['fieldListChanged'] });
  assert.equal(noticeTexts(notes[0].notice)[0].text, contentLossText(1));
  assert.match(contentLossText(1), /일부\(1곳\)를 잃어 서버가 저장본을 쓰지 않습니다/);
  // 잃는 것이 바뀌면 다시 알린다
  await a.net.deliver({ type: 'content-loss', seq: 5, count: 2, codes: ['fieldListChanged', 'binaryContentEmptied'] });
  notes = a.h.events.filter((e) => e.type === 'notice' && e.notice.code === 'content-loss');
  assert.equal(notes.length, 2);
  // 풀림 — 한 번, 알린 것이 없으면 알리지 않는다
  await a.net.deliver({ type: 'content-loss', seq: 6, count: 0 });
  await a.net.deliver({ type: 'content-loss', seq: 7, count: 0 });
  assert.equal(a.h.notices().filter((c) => c === 'content-loss-cleared').length, 1);
  assert.equal(noticeTexts({ code: 'content-loss-cleared' })[0].text, CONTENT_LOSS_CLEARED_NOTICE);
  a.s.dispose();
  const b = await joined();
  await b.net.deliver({ type: 'content-loss', seq: 1, count: 0 });
  assert.equal(b.h.notices().filter((c) => c.startsWith('content-loss')).length, 0, '막힌 적이 없으면 풀림도 없다');
  b.s.dispose();
});

test('12단계 T3 데모 방: welcome 의 demo 로 "데모 서버입니다. 문서는 곧 지워집니다"를 한 번(재동기화·다시 붙어도 되풀이 않음), 방 참여자 한도 안내', async () => {
  const net = new FakeNet();
  const h = fakeHost();
  const clock = new FakeClock();
  const s = new CollabSession({ room: 'r', name: '참여자1', clientId: 'A', transport: net.factory, host: h.host, clock });
  s.start();
  await net.open();
  const expiresAt = new Date(2027, 2, 2, 12, 5).toISOString();
  const demo = { expiresAt, idleMs: 600_000 };
  await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], user: USER, demo });
  await net.deliver({ type: 'welcome', seq: 0, base: stateWith(), log: [], user: USER, demo, resync: true });
  const notes = h.events.filter((e) => e.type === 'notice' && e.notice.code === 'demo');
  assert.equal(notes.length, 1, '한 번만');
  assert.deepEqual(notes[0].notice, { code: 'demo', demo });
  const [line] = noticeTexts(notes[0].notice);
  assert.equal(line.kind, 'demo');
  assert.equal(line.text, '데모 서버입니다. 문서는 곧 지워집니다(모두 나가고 10분이 지나면, 늦어도 12시 05분에 방과 문서를 지웁니다) — 개인정보가 든 문서를 올리지 말고, 고친 문서를 남기려면 내 컴퓨터로 저장하세요');
  // 데모 방의 참여자 수 한도(limited connections scope room) — 다른 한도와 같이 안내하고 30초 뒤 다시 붙는다
  await net.deliver({ type: 'limited', what: 'connections', scope: 'room', retryAfterMs: 30_000 });
  const limited = h.events.filter((e) => e.type === 'notice' && e.notice.code === 'limited').at(-1).notice;
  assert.equal(limited.scope, 'room');
  assert.match(noticeTexts(limited)[0].text, /^이 방에 들어온 사람이 많아 .* 30초 뒤 다시 연결합니다$/);
  s.dispose();
  // 데모가 아닌 방은 알리지 않고, 시각·수명을 모르는 표시면 기본 문구
  const b = await joined();
  assert.equal(b.h.notices().filter((c) => c === 'demo').length, 0);
  b.s.dispose();
  assert.equal(noticeTexts({ code: 'demo', demo: {} })[0].text, DEMO_NOTICE);
});

test('기본 문구: 안내 코드마다 줄이 있고(joined 는 두 줄), clientId 대체 생성기', () => {
  assert.deepEqual(noticeTexts({ code: 'joined' }).map((l) => l.kind), ['notice', 'font-policy']);
  assert.equal(noticeTexts({ code: 'forbidden', reason: '모름' })[0].text, noticeTexts({ code: 'forbidden', reason: 'scope' })[0].text);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    const id = randomClientId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.notEqual(id, randomClientId());
  } finally {
    Object.defineProperty(globalThis, 'crypto', saved);
  }
});

test('플랫폼 중립: session/ 아래에서 window·document·location·localStorage·sessionStorage·DecompressionStream 을 쓰지 않는다', () => {
  const dir = new URL('../src/session/', import.meta.url);
  const banned = /(?<![\w$.'"`-])(window|document|location|localStorage|sessionStorage|DecompressionStream)(?![\w$-])/;
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const code = readFileSync(new URL(f, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    const hit = code.split('\n').find((line) => banned.test(line));
    assert.equal(hit, undefined, `${f}: ${hit}`);
  }
});

// ── 12단계: 원격 반영이 미룬 쪽 나누기(표 칸 입력) ─────────────────────────────────────────────────
// 문서: server/demo/samples/school-duties.hwpx(이 저장소가 만든 견본) — 구역 0 문단 6 에 6행 4열 표, 칸 5 는 좁은 칸.
const TABLE_DOC = readFileSync(new URL('../../server/demo/samples/school-duties.hwpx', import.meta.url));
const tableBase = () => {
  const d = new wasm.HwpDocument(TABLE_DOC);
  const b = bytesToBase64(d.collabExportState());
  d.free();
  return b;
};
const WRAP = 'cell text that wraps across several lines';
const cellOp = (cell, offset, text) => ({ kind: 'op', m: 'insertTextInCellDeferredPagination', a: [0, 6, 0, cell, 0, offset, text] });
const tableHeight = (doc) => JSON.parse(doc.getTableBBox(0, 6, 0)).height;
/** 쪽 나누기를 곧바로 하는 길(insertTextInCell)로 같은 글을 넣은 표 높이 — 기대값 */
const settledHeight = (edits) => {
  const d = new wasm.HwpDocument(TABLE_DOC);
  for (const [cell, offset, text] of edits) d.insertTextInCell(0, 6, 0, cell, 0, offset, text);
  const height = tableHeight(d);
  d.free();
  return height;
};

test('12단계 미룸 op 목록: 분류표의 *DeferredPagination 중 기록하는 op 셋, 결과의 cellFlowChanged 로 판정', () => {
  assert.deepEqual([...DEFERRED_PAGINATION_OPS].sort(), ['deleteTextInCellDeferredPagination', 'insertTextInCellDeferredPagination', 'replaceTextInCellDeferredPagination']);
  assert.equal(leavesLayoutStale('{"ok":true,"charOffset":3,"cellFlowChanged":false}'), false);
  assert.equal(leavesLayoutStale('{"ok":true,"charOffset":3,"cellFlowChanged":true}'), true);
  assert.equal(leavesLayoutStale('{"ok":true}'), true, '모르면 남긴다고 본다');
  assert.equal(leavesLayoutStale(undefined), true);
});

test('12단계 받는 쪽: 원격 묶음의 칸 글이 줄을 바꾸면 쪽 나누기를 미룬 채 두지 않고, 잠잠할 때 몰아서 한 번 끝낸다', async () => {
  const { s, clock, net, h } = await joined({ base: tableBase(), layout: true });
  const h0 = tableHeight(h.doc);
  const expected = settledHeight([[5, 0, WRAP], [5, WRAP.length, ' more'], [5, WRAP.length + 5, ' and more']]);
  assert.ok(expected > h0, `글이 칸에서 줄을 바꿔 표가 커진다 (${h0} → ${expected})`);
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [cellOp(5, 0, WRAP)] });
  assert.equal(tableHeight(h.doc), h0, '원격 반영 직후: 미룸 op 라 표 배치는 아직 옛 것(고치기 전에는 이대로 남았다)');
  assert.equal(h.layoutFlushes, 0, '원격 글자마다 끝내지 않는다');
  // 잠잠해지기 전에 더 온 묶음은 함께 몬다
  await clock.advance(60);
  await net.deliver({ type: 'ops', seq: 2, clientId: 'B', entries: [cellOp(5, WRAP.length, ' more')] });
  await clock.advance(60);
  await net.deliver({ type: 'ops', seq: 3, clientId: 'B', entries: [cellOp(5, WRAP.length + 5, ' and more')] });
  await clock.advance(100);
  assert.equal(h.layoutFlushes, 0, '마지막 묶음 뒤 120ms 가 지나기 전');
  await clock.advance(30);
  assert.equal(h.layoutFlushes, 1, '잠잠해지면 한 번');
  assert.equal(tableHeight(h.doc), expected, '끝낸 표 = 곧바로 나눈 표');
  await clock.advance(2000);
  assert.equal(h.layoutFlushes, 1, '더 할 것이 없으면 다시 하지 않는다');
  assert.deepEqual(s.status().layout, { flushes: 1, stale: false });
  s.dispose();
});

test('12단계 받는 쪽: 칸 안 줄 흐름이 그대로인 원격 글(cellFlowChanged false)과 미룸 op 가 아닌 원격 글은 끝낼 것이 없다', async () => {
  const { s, clock, net, h } = await joined({ base: tableBase(), layout: true });
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [cellOp(5, 0, 'ab')] });
  await net.deliver({ type: 'ops', seq: 2, clientId: 'B', entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'X'] }] });
  await clock.advance(2000);
  assert.equal(h.layoutFlushes, 0);
  s.dispose();
});

test('12단계 받는 쪽: 원격 입력이 쉬지 않고 이어져도 처음 미룬 때부터 1초 안에 한 번 끝낸다', async () => {
  const { s, clock, net, h } = await joined({ base: tableBase(), layout: true });
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [cellOp(5, 0, WRAP)] });
  // 100ms 마다(잠잠함 120ms 보다 짧게) 다른 칸에 한 글자씩
  for (let i = 0; i < 9; i += 1) {
    await clock.advance(100);
    await net.deliver({ type: 'ops', seq: i + 2, clientId: 'B', entries: [cellOp(6, i, 'x')] });
  }
  assert.equal(h.layoutFlushes, 0, '900ms: 아직 잠잠한 적이 없다');
  await clock.advance(100);
  assert.equal(h.layoutFlushes, 1, '1초 상한');
  assert.equal(tableHeight(h.doc), settledHeight([[5, 0, WRAP], [6, 0, 'xxxxxxxxx']]));
  s.dispose();
});

test('12단계 받는 쪽: 내가 조합 중이면 끝내기를 조합이 끝난 뒤로 미룬다', async () => {
  const { s, clock, net, h } = await joined({ base: tableBase(), layout: true });
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [cellOp(5, 0, WRAP)] });
  h.composing = true;
  await clock.advance(500);
  assert.equal(h.layoutFlushes, 0, '조합 중');
  h.composing = false;
  s.compositionEnded();
  await settle();
  await clock.advance(120);
  assert.equal(h.layoutFlushes, 1, '조합이 끝난 뒤');
  assert.equal(tableHeight(h.doc), settledHeight([[5, 0, WRAP]]));
  s.dispose();
});

test('12단계 보내는 쪽: 내 InputHandler 가 끝낸 뒤 남의 묶음을 받아 내 칸 글을 되감고 다시 얹으면 그것도 끝낸다, 내 입력만으로는 세션이 끝내지 않는다', async () => {
  const { s, clock, net, h } = await joined({ base: tableBase(), layout: true, fast: false });
  const h0 = tableHeight(h.doc);
  const expected = settledHeight([[5, 0, WRAP]]);
  // 내 입력(studio 기록 훅과 같은 길) — 쪽 나누기는 내 InputHandler 가 끝낸다(여기서는 직접)
  h.doc.insertTextInCellDeferredPagination(0, 6, 0, 5, 0, 0, WRAP);
  await settle();
  await clock.advance(500);
  assert.equal(h.layoutFlushes, 0, '내 입력의 미룸은 내 InputHandler 몫');
  h.doc.collabFlushLayout();
  assert.equal(tableHeight(h.doc), expected);
  assert.equal(net.sentOf('ops').length, 1, '내 묶음을 보냄(확정 전)');
  // 내 묶음이 확정되기 전에 남의 묶음 — 되감기(빠른 경로 끔): 스냅샷 → 남의 것 → 내 미확정(미룸 op)을 다시 얹음
  await net.deliver({ type: 'ops', seq: 1, clientId: 'B', entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'X'] }] });
  assert.equal(s.status().fast.slow, 1, '되감았다');
  assert.equal(tableHeight(h.doc), h0, '다시 얹은 미룸 op 가 표 배치를 옛 것으로 남겼다(고치기 전에는 이대로 남았다)');
  await clock.advance(120);
  assert.equal(h.layoutFlushes, 1);
  assert.equal(tableHeight(h.doc), expected);
  s.dispose();
});
