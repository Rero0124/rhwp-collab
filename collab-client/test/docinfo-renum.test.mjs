// 8단계 E1 (2): DocInfo 덧붙이기(append)와 번호 다시 매기기 (docs/collab-stage8.md E1).
// 글머리표·번호·스타일·글꼴 만들기는 문단을 건드리지 않아 남의 편집과 겹치지 않는다(append). 그 항목의 번호를 인자에 담은 내
// 미확정 op 는 되감기 재적용 때 옮긴 번호로 고치고, 되돌리기 기록(studio 명령)이 들고 있는 번호도 같은 지도로 고친다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWasm, blankBytes, Client, Server, paragraphs } from './support/harness.mjs';
import { CollabUndo, UNDO_DOCINFO_NOTICE, REDO_DOCINFO_NOTICE } from '../src/undo.ts';
import { PermissionDenied } from '../src/engine/engine.ts';
import { describeCollabUndo } from '../../upstream/rhwp/rhwp-studio/src/engine/collab-undo.ts';

await loadWasm();

// ── 흉내 히스토리·명령 (undo.test.mjs 와 같은 틀, studio 명령과 같은 필드 이름) ──

class MiniHistory {
  constructor(doc) { this.doc = doc; this.undoStack = []; this.redoStack = []; this.hook = null; }
  execute(cmd) { cmd.execute(this.doc); this.undoStack.push(cmd); this.redoStack = []; this.hook?.recorded(cmd, null); }
  undo() {
    const cmd = this.undoStack.at(-1);
    if (!cmd) return 'empty';
    const why = this.hook?.blocked(cmd, 'undo') ?? null;
    if (why !== null) { this.undoStack.pop(); this.hook.rejected(cmd, 'undo', why); return why; }
    cmd.undo(this.doc); this.undoStack.pop(); this.redoStack.push(cmd); this.hook?.undone(cmd);
    return 'ok';
  }
  redo() {
    const cmd = this.redoStack.at(-1);
    if (!cmd) return 'empty';
    const why = this.hook?.blocked(cmd, 'redo') ?? null;
    if (why !== null) { this.redoStack.pop(); this.hook.rejected(cmd, 'redo', why); return why; }
    cmd.execute(this.doc); this.redoStack.pop(); this.undoStack.push(cmd); this.hook?.redone(cmd);
    return 'ok';
  }
  controller() {
    return {
      stacks: () => ({ undo: [...this.undoStack], redo: [...this.redoStack] }),
      remove: (set) => { this.undoStack = this.undoStack.filter((c) => !set.has(c)); this.redoStack = this.redoStack.filter((c) => !set.has(c)); },
      clear: () => { this.undoStack = []; this.redoStack = []; },
      describe: (cmd) => describeCollabUndo(cmd),
    };
  }
}

const shapeId = (doc, t) => JSON.parse(doc.getParaPropertiesAt(t.sec, t.para)).paraShapeId;
/** studio ApplyParaFormatCommand 와 같은 모양: 처음 실행은 서식 적용 + 앞뒤 문단 모양 번호 기억, 다시 하기·되돌리기는 그 번호로 */
const paraFormat = (para, props) => ({
  type: 'applyParaFormat', targets: [{ kind: 'body', sec: 0, para }], props, entries: [],
  cursorBefore: { sectionIndex: 0, paragraphIndex: para, charOffset: 0 },
  execute(doc) {
    if (this.entries.length > 0 && this.entries.every((e) => e.afterParaShapeId !== undefined)) {
      for (const e of this.entries) doc.setParaShapeId(e.target.sec, e.target.para, e.afterParaShapeId);
      return;
    }
    const entries = this.targets.map((target) => ({ target, beforeParaShapeId: shapeId(doc, target) }));
    for (const e of entries) doc.applyParaFormat(e.target.sec, e.target.para, JSON.stringify(this.props));
    for (const e of entries) e.afterParaShapeId = shapeId(doc, e.target);
    this.entries = entries;
  },
  undo(doc) { for (const e of this.entries) doc.setParaShapeId(e.target.sec, e.target.para, e.beforeParaShapeId); },
});

function join(id, server, base) {
  const c = new Client(id, base, server);
  c.notices = [];
  c.history = new MiniHistory(c.doc);
  c.undo = new CollabUndo(c.engine, (t) => c.notices.push(t));
  c.undo.attach(c.history.controller());
  c.history.hook = c.undo.hook;
  const receive = c.engine.receiveRemote.bind(c.engine);
  c.engine.receiveRemote = (entries, caret) => {
    const res = receive(entries, caret);
    if (res.ok) c.undo.onRemote(res);
    return res;
  };
  return c;
}

/** 빈 문서에 문단 n 개(`p{i}`), 정본 + S1 다시 쓰기 서버 */
function room(n = 5) {
  const base = blankBytes();
  const server = new Server(base, { canonical: true, rewriteState: true });
  const a = join('A', server, base);
  const b = join('B', server, base);
  for (let i = 0; i < n; i += 1) {
    if (i > 0) a.doc.splitParagraph(0, i - 1, a.doc.getParagraphLength(0, i - 1));
    a.doc.insertText(0, i, 0, `p${i}`);
  }
  server.drain([a, b]);
  a.history.hook.settled();
  for (const c of [a, b]) c.history.controller().clear();
  return { server, a, b, all: [a, b] };
}
const converged = (r) => {
  r.server.drain(r.all);
  const ds = r.all.map((c) => c.digest());
  assert.ok(ds.every((d) => d === ds[0]), '수렴');
  assert.equal(r.server.replayDigest(), ds[0], '서버 기록 재생 = 참여자');
  assert.deepEqual(r.all.map((c) => c.errors), r.all.map(() => []));
};
/** 문단의 머리: 글머리표면 그 문자, 번호면 'N', 없으면 null */
const head = (doc, p) => {
  const pp = JSON.parse(doc.getParaPropertiesAt(0, p));
  if (pp.headType === 'Bullet') return JSON.parse(doc.getBulletList()).find((b) => b.id === pp.numberingId)?.char ?? `?${pp.numberingId}`;
  if (pp.headType === 'Number') return `N${pp.numberingId}`;
  return null;
};
const margin = (doc, p) => JSON.parse(doc.getParaPropertiesAt(0, p)).marginLeft;
/** 글머리표 단추(studio toggleBullet): 글머리표 정의를 찾거나 만들고(append) 그 번호로 문단 서식 명령 */
const toggleBullet = (c, p, ch) => {
  const bid = c.doc.ensureDefaultBullet(ch);
  c.history.execute(paraFormat(p, { headType: 'Bullet', numberingId: bid, paraLevel: 0 }));
};
const leftovers = (r) => r.all.map((c) => [c.doc.collabSnapshotCount(), c.engine.recipeCount(), c.doc.collabRenumKeepCount()]);

test('E1 ① 동시에 서로 다른 글머리표·번호·스타일·글꼴을 만들어 적용해도 양쪽 입력이 취소되지 않는다(append)', () => {
  const r = room(6);
  const { a, b } = r;
  // B 먼저 보낸다 — A 의 것은 거절되고 B 의 항목 뒤로 다시 매긴다
  const bb = b.doc.ensureDefaultBullet('■');
  b.doc.applyParaFormat(0, 4, JSON.stringify({ headType: 'Bullet', numberingId: bb, paraLevel: 0 }));
  const bs = b.doc.createStyle(JSON.stringify({ name: 'B 스타일' }));
  b.doc.applyStyle(0, 5, bs);
  const bf = b.doc.findOrCreateFontId('B글꼴');
  b.doc.applyCharFormat(0, 3, 0, 2, JSON.stringify({ fontId: bf }));
  b.doc.insertText(0, 2, 0, 'B');
  b.flush();
  const ab = a.doc.ensureDefaultBullet('◆');
  a.doc.applyParaFormat(0, 1, JSON.stringify({ headType: 'Bullet', numberingId: ab, paraLevel: 0 }));
  const an = a.doc.createNumbering(JSON.stringify({ levelFormats: ['^1)', '^2.'], numberFormats: [0, 8], startNumber: 3 }));
  a.doc.applyParaFormat(0, 0, JSON.stringify({ headType: 'Number', numberingId: an, paraLevel: 0 }));
  const as = a.doc.createStyle(JSON.stringify({ name: 'A 스타일' }));
  a.doc.applyStyle(0, 1, as);
  const af = a.doc.findOrCreateFontId('A글꼴');
  a.doc.applyCharFormat(0, 1, 0, 2, JSON.stringify({ fontId: af }));
  assert.ok(ab === bb && as === bs && af === bf, '두 사람이 같은 번호를 받았다(밀릴 자리)');
  r.server.drain([b, a]);
  converged(r);
  assert.deepEqual([a.dropped, b.dropped], [0, 0], `${a.drops.join(' / ')} | ${b.drops.join(' / ')}`);
  for (const c of r.all) {
    assert.equal(head(c.doc, 1), '◆', `${c.id}: A 의 글머리표`);
    assert.equal(head(c.doc, 4), '■', `${c.id}: B 의 글머리표`);
    assert.match(head(c.doc, 0), /^N/, `${c.id}: A 의 번호`);
    const num = JSON.parse(c.doc.getNumberingList()).find((n) => `N${n.id}` === head(c.doc, 0));
    assert.equal(num.levelFormats[0], '^1)', `${c.id}: 번호는 A 가 만든 모양`);
    assert.equal(JSON.parse(c.doc.getStyleAt(0, 1)).name, 'A 스타일');
    assert.equal(JSON.parse(c.doc.getStyleAt(0, 5)).name, 'B 스타일');
    assert.equal(JSON.parse(c.doc.getCharPropertiesAt(0, 1, 0)).fontFamily, 'A글꼴');
    assert.equal(JSON.parse(c.doc.getCharPropertiesAt(0, 3, 0)).fontFamily, 'B글꼴');
    assert.equal(paragraphs(c.doc)[2], 'Bp2');
  }
  assert.equal(r.server.rangeRejects ?? 0, 0);
  assert.deepEqual(leftovers(r), [[0, 0, 0], [0, 0, 0]]);
});

test('E1 ② 글머리표를 켠 뒤 확정 전에 B 의 덧붙임이 먼저 가도, 되돌리기 → 다시 하기에서 A 의 문단은 A 의 모양, B 의 문단은 그대로', () => {
  const r = room(5);
  const { a, b } = r;
  toggleBullet(b, 3, '■');
  b.flush();
  toggleBullet(a, 1, '◆'); // A 의 문단 모양 #k — B 의 모양이 먼저 확정되면 #k+1 로 밀린다
  const cmd = a.history.undoStack.at(-1);
  const after0 = cmd.entries[0].afterParaShapeId;
  r.server.drain([b, a]);
  converged(r);
  assert.equal(a.dropped, 0, a.drops.join(' / '));
  assert.equal(cmd.entries[0].afterParaShapeId, after0 + 1, '명령이 든 다시 하기 번호를 옮긴 자리로 고쳤다');
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), head(c.doc, 3)], ['◆', '■'], c.id);
  assert.equal(a.history.undo(), 'ok');
  converged(r);
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), head(c.doc, 3)], [null, '■'], `${c.id}: 되돌리면 A 의 문단만 돌아감`);
  assert.equal(a.history.redo(), 'ok');
  converged(r);
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), head(c.doc, 3)], ['◆', '■'], `${c.id}: 다시 하면 A 의 문단은 A 의 글머리표(남의 모양이 아님)`);
  assert.deepEqual(a.notices, []);
  assert.deepEqual(leftovers(r), [[0, 0, 0], [0, 0, 0]]);
});

test('E1 ③ 되돌리기의 앞 번호가 확정 전의 내 항목이어도(내 서식 위에 글머리표) 옮긴 번호로 되돌린다', () => {
  const r = room(5);
  const { a, b } = r;
  b.history.execute(paraFormat(3, { marginLeft: 999 })); // B 의 문단 모양 덧붙임
  b.flush();
  const m999 = margin(b.doc, 3);
  a.history.execute(paraFormat(1, { marginLeft: 1234 })); // A 의 #k(확정 전)
  const m1234 = margin(a.doc, 1); // 읽는 값은 화면 단위 — 적용 직후 값과 견준다
  assert.notEqual(m999, m1234);
  toggleBullet(a, 1, '◆'); // before = #k, after = #k+1
  const cmd = a.history.undoStack.at(-1);
  const before0 = cmd.entries[0].beforeParaShapeId;
  r.server.drain([b, a]);
  converged(r);
  assert.equal(a.dropped, 0, a.drops.join(' / '));
  assert.equal(cmd.entries[0].beforeParaShapeId, before0 + 1, '되돌리기 쪽 번호도 고쳤다');
  assert.equal(a.history.undo(), 'ok');
  converged(r);
  for (const c of r.all) {
    assert.deepEqual([head(c.doc, 1), margin(c.doc, 1)], [null, m1234], `${c.id}: A 의 여백만 남은 문단(B 의 모양이 아님)`);
    assert.equal(margin(c.doc, 3), m999);
  }
  assert.equal(a.history.redo(), 'ok');
  converged(r);
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), margin(c.doc, 1), head(c.doc, 3)], ['◆', m1234, null], c.id);
  // 연달아 되돌리기 두 번 — 처음 상태
  assert.equal(a.history.undo(), 'ok');
  assert.equal(a.history.undo(), 'ok');
  converged(r);
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), margin(c.doc, 1), margin(c.doc, 3)], [null, 0, m999], c.id);
});

test('E1 ④ 확정 전에 되감기가 여러 번 일어나도 마지막 번호로 고친다', () => {
  const r = room(5);
  const { a, b } = r;
  toggleBullet(a, 1, '◆'); // 보내지 않음 — B 의 덧붙임 두 묶음이 차례로 먼저 확정되고 A 는 두 번 되감는다
  const cmd = a.history.undoStack.at(-1);
  const after0 = cmd.entries[0].afterParaShapeId;
  const step = (para, marginLeft) => {
    b.history.execute(paraFormat(para, { marginLeft }));
    b.flush();
    while (r.server.deliverOne(b)) { /* B 의 확정 */ }
    while (r.server.deliverOne(a)) { /* A 의 되감기 */ }
    return margin(b.doc, para);
  };
  const m111 = step(2, 111);
  assert.equal(cmd.entries[0].afterParaShapeId, after0 + 1, '첫 되감기');
  const m222 = step(4, 222);
  assert.equal(cmd.entries[0].afterParaShapeId, after0 + 2, '둘째 되감기는 첫 번째에서 이어 고친다');
  r.server.drain([a, b]);
  converged(r);
  assert.equal(a.dropped, 0, a.drops.join(' / '));
  const shape = (c) => JSON.parse(c.doc.getParaPropertiesAt(0, 1)).paraShapeId;
  assert.equal(cmd.entries[0].afterParaShapeId, shape(a), '지금 문단의 모양 번호와 같다');
  assert.equal(a.history.undo(), 'ok');
  assert.equal(a.history.redo(), 'ok');
  converged(r);
  for (const c of r.all) assert.deepEqual([head(c.doc, 1), margin(c.doc, 2), margin(c.doc, 4)], ['◆', m111, m222], c.id);
});

test('E1 ⑤ 지도에서 지금 문서에 없는 번호(만든 기록이 버려짐)를 든 단계는 막고 서식 목록 안내 — 틀린 번호로 보내지 않는다', () => {
  const r = room(4);
  const { a } = r;
  toggleBullet(a, 1, '◆');
  const cmd = a.history.undoStack.at(-1);
  const sent = a.server.log.length;
  // 엔진이 낸 지도: 이 명령의 다시 하기 번호가 지금 문서에 없다
  a.undo.onRemote({ ok: true, rebased: true, dropped: 0, droppedLids: [], remap: [], remapLocal: [], remapComplete: true, caret: null,
    renumbered: [{ list: 'paraShape', old: cmd.entries[0].afterParaShapeId, new: null }] });
  assert.equal(a.history.undo(), UNDO_DOCINFO_NOTICE);
  assert.equal(r.server.log.length, sent, '아무것도 보내지 않음');
  // 다시 하기 쪽도
  const r2 = room(4);
  toggleBullet(r2.a, 1, '■');
  const c2 = r2.a.history.undoStack.at(-1);
  r2.server.drain(r2.all);
  assert.equal(r2.a.history.undo(), 'ok');
  r2.a.undo.onRemote({ ok: true, rebased: true, dropped: 0, droppedLids: [], remap: [], remapLocal: [], remapComplete: true, caret: null,
    renumbered: [{ list: 'paraShape', old: c2.entries[0].afterParaShapeId, new: null }] });
  assert.equal(r2.a.history.redo(), REDO_DOCINFO_NOTICE);
});

test('E1 ⑥ 내 글자 모양 구간 op(setCharShapeRuns)가 내 덧붙인 모양을 가리키면 옮긴 번호로 다시 보낸다 — 남의 모양을 칠하지 않는다', () => {
  const r = room(4);
  const { a, b } = r;
  b.doc.applyCharFormat(0, 3, 0, 2, JSON.stringify({ italic: true })); // B: #k
  b.flush();
  a.doc.applyCharFormat(0, 1, 0, 2, JSON.stringify({ bold: true })); // A: #k (B 뒤로 가면 #k+1)
  const k = JSON.parse(a.doc.getCharShapeRuns(0, 1, 0, 1))[0].charShapeId;
  a.doc.setCharShapeRuns(0, 2, 0, 2, JSON.stringify([{ startOffset: 0, endOffset: 2, charShapeId: k }]));
  r.server.drain([b, a]);
  converged(r);
  assert.equal(a.dropped, 0, a.drops.join(' / '));
  for (const c of r.all) {
    const at = (p) => JSON.parse(c.doc.getCharPropertiesAt(0, p, 0));
    assert.ok(at(2).bold && !at(2).italic, `${c.id}: 문단 2 는 A 의 굵게`);
    assert.ok(at(3).italic && !at(3).bold, `${c.id}: B 의 기울임`);
  }
});

test('E1 ⑦ 번호를 가리키던 내 항목이 사라지면(그 서식이 남의 삭제로 없어짐) 그 op 는 틀린 번호로 보내지 않고 버린다', () => {
  const r = room(4);
  const { a, b } = r;
  b.doc.applyCharFormat(0, 3, 0, 1, JSON.stringify({ italic: true })); // B: #k
  b.doc.deleteText(0, 1, 0, 2); // B 가 A 가 굵게 할 글자를 지움 → A 의 굵게 op 는 사라진다
  b.flush();
  a.doc.applyCharFormat(0, 1, 0, 2, JSON.stringify({ bold: true, fontSize: 1500 })); // A: #k
  const k = JSON.parse(a.doc.getCharShapeRuns(0, 1, 0, 1))[0].charShapeId;
  a.doc.setCharShapeId(0, 2, 0, 1, k);
  r.server.drain([b, a]);
  converged(r);
  assert.ok(a.drops.some((d) => /찾지 못함/.test(d)), a.drops.join(' / '));
  for (const c of r.all) assert.ok(!JSON.parse(c.doc.getCharPropertiesAt(0, 2, 0)).italic, `${c.id}: B 의 기울임을 칠하지 않음`);
});

test('E1 ⑧ 권한 문: form·comment 권한은 서식 항목 만들기(append)도 엔진에서 막힌다(문서 그대로)', () => {
  const r = room(2);
  for (const scope of ['form', 'comment']) {
    const { a } = r;
    a.engine.setScope(scope);
    const before = a.doc.collabDigest();
    for (const call of [() => a.doc.ensureDefaultBullet('◆'), () => a.doc.createStyle(JSON.stringify({ name: 'x' })), () => a.doc.findOrCreateFontId('x글꼴'), () => a.doc.createNumbering('{}')]) {
      assert.throws(call, (e) => e instanceof PermissionDenied, scope);
    }
    assert.equal(a.doc.collabDigest(), before, `${scope}: 문서 그대로`);
    a.engine.setScope(null);
  }
});
