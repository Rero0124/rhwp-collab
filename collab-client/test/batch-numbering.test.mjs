// 8단계 E7: 번호·개요 문단이 있을 때 묶음 적용(배치 괄호)이 하나씩 적용과 같다 (docs/collab-stage8.md E7).
// rhwp 는 번호 문자열을 쪽 나누기에서 정하고, 배치 괄호는 쪽 나누기를 끝까지 미룬다 — 번호 문단을 나눈 새 문단은 번호 폭 없이
// 줄을 나눈다. 엔진은 배치 안에서 기록마다 번호를 다시 정해(collabAssignNumbering) 묶음 재생(늦은 참여·재동기화·정본 복원)과
// 기록하는 쪽의 runInBatch 가 받는 쪽(하나씩 적용)과 같은 문서가 되게 한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWasm, blankBytes, Client, Server } from './support/harness.mjs';
import { CollabEngine } from '../src/engine/engine.ts';

const w = await loadWasm();

/** 첫 문단에 글자 `len` 개, 머리 `head`(Number·Outline·Bullet) */
function headBase(len, head) {
  const d = new w.HwpDocument(blankBytes());
  d.insertText(0, 0, 0, 'ab 가나 '.repeat(40).slice(0, len));
  const id = head === 'Bullet' ? d.ensureDefaultBullet('●') : d.createNumbering(JSON.stringify({ levelFormats: ['^1)'], numberFormats: [2], startNumber: 1 }));
  d.applyParaFormat(0, 0, JSON.stringify({ headType: head, numberingId: id, paraLevel: 0 }));
  const bytes = d.exportHwp();
  d.free();
  return bytes;
}
const ins = (p, o, t) => ({ kind: 'op', m: 'insertText', a: [0, p, o, t], meta: { len: [...t].length }, ctx: { activeField: null } });
const split = (p, o) => ({ kind: 'op', m: 'splitParagraph', a: [0, p, o], meta: {} });
function replayDigest(base, entries, batched) {
  const doc = new w.HwpDocument(base);
  const e = new CollabEngine();
  e.attach(doc);
  if (batched) e.replayAll([{ entries: structuredClone(entries) }]);
  else for (const x of entries) e.replay([structuredClone(x)]);
  const d = doc.collabDigest();
  e.detach();
  doc.free();
  return d;
}

test('E7 ① 번호·개요·글머리표 문단을 나눈 뒤 새 문단에 글자: 묶음 재생(replayAll) = 하나씩 재생', () => {
  for (const head of ['Number', 'Outline', 'Bullet']) {
    const differ = [];
    for (let len = 50; len <= 70; len += 1) {
      const base = headBase(len, head);
      for (const at of [1, 3]) {
        const entries = [split(0, at), ins(1, 6, '시집가'), ins(0, 0, 'x')];
        if (replayDigest(base, entries, true) !== replayDigest(base, entries, false)) differ.push(`${len}/${at}`);
      }
    }
    assert.deepEqual(differ, [], `${head}: 갈린 사례`);
  }
});

test('E7 ② 기록하는 쪽이 배치 괄호(runInBatch) 안에서 번호 문단을 나누고 글자를 넣어도, 하나씩 적용하는 받는 쪽·서버 기록 재생과 같다', () => {
  const base = headBase(58, 'Number');
  const server = new Server(base, { canonical: true });
  const a = new Client('A', base, server);
  const b = new Client('B', base, server);
  a.doc.beginBatch();
  a.doc.splitParagraph(0, 0, 1);
  a.doc.insertText(0, 1, 6, '시집가');
  a.doc.endBatch();
  server.drain([a, b]);
  assert.equal(a.digest(), b.digest(), '보낸 쪽 = 받는 쪽');
  assert.equal(server.replayDigest(), a.digest(), '서버 기록 재생 = 참여자');
  assert.equal(server.canonicalDigest(), a.digest(), '정본 = 참여자');
  assert.deepEqual([a.errors, b.errors], [[], []]);
});

test('E7 ③ 번호 문단이 없는 문서에서는 배치 안에서 번호를 다시 정하지 않는다(문단을 걷지 않음)', () => {
  const base = blankBytes();
  const doc = new w.HwpDocument(base);
  let assigns = 0;
  const orig = doc.collabAssignNumbering.bind(doc);
  doc.collabAssignNumbering = () => { assigns += 1; orig(); };
  const e = new CollabEngine();
  e.attach(doc);
  e.replayAll([{ entries: [ins(0, 0, '가나다'), split(0, 1), ins(1, 0, '라')] }]);
  assert.equal(assigns, 0);
  e.detach();
  doc.free();
});
