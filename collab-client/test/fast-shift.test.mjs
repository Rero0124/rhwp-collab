// 8단계 E8: 빠른 경로가 문단 높이를 바꾼 기록을 뒤 문단 전체로 본다 (docs/collab-stage8.md E8).
// R5 `--docinfo --no-number --range-undo` 시드 304 의 확정 상태 S(시뮬레이션이 만든 합성 문서)와 그때의 미확정·원격을 그대로 쓴다.
// 앞 문단(1)의 글자 입력이 그 문단의 줄 높이를 줄였고, 뒤 문단(3)의 원격 입력과 순서를 바꾸면 뒤 문단들의 줄 세로 위치가
// 달라졌다(되감기 쪽은 앞 문단 편집의 다시 잇기가 문단 3 앞에서 멈춤). 빠른 경로는 이 쌍을 놓쳤다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWasm, blankBytes, Client, Server } from './support/harness.mjs';
import { CollabEngine } from '../src/engine/engine.ts';

const w = await loadWasm();

/** 시드 304 의 확정 상태 S (collabExportState, gzip base64) */
const S304 = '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';
const remote304 = { kind: 'op', m: 'insertText', a: [0, 3, 0, 'Qa'], meta: { len: 2 }, ctx: { activeField: null } };

function clientAtS() {
  const server = new Server(blankBytes());
  const c = new Client('A', blankBytes(), server, { verifyFast: true });
  c.engine.replay([{ kind: 'state', data: S304 }]); // 기록하지 않고 S 로
  return c;
}
/** 되감기 쪽 정답: S + 원격 + 미확정(서버 순서) */
function rewindDigest(pending) {
  const doc = w.HwpDocument.createEmpty();
  const e = new CollabEngine();
  e.attach(doc);
  e.replay([{ kind: 'state', data: S304 }, remote304, ...structuredClone(pending)]);
  const d = doc.collabDigest();
  e.detach();
  doc.free();
  return d;
}

test('E8 ① 시드 304: 앞 문단 높이를 바꾼 내 입력과 뒤 문단 원격 입력은 빠른 경로로 가지 않고, 결과가 되감기(서버 순서)와 같다', () => {
  const c = clientAtS();
  c.doc.deleteText(0, 0, 10, 1);
  c.doc.applyCharFormat(0, 1, 1, 3, JSON.stringify({ bold: false }));
  c.doc.insertText(0, 4, 0, '동입입');
  c.doc.applyCharFormat(0, 0, 6, 10, JSON.stringify({ underline: true }));
  c.doc.insertTextLogical(0, 1, 1, 'Qyc ');
  const pending = structuredClone(c.engine.unconfirmed);
  const shifted = pending.filter((e) => e.meta?.shift).map((e) => e.m);
  assert.ok(shifted.includes('insertTextLogical'), `문단 1 의 줄 높이를 바꾼 입력에 표지: ${JSON.stringify(shifted)}`);
  const res = c.engine.receiveRemote([structuredClone(remote304)], null);
  assert.ok(res.ok && !res.fast, '빠른 경로로 가지 않음');
  assert.deepEqual(c.engine.fastStats.mismatches, []);
  assert.equal(c.doc.collabDigest(), rewindDigest(pending), '서버 순서로 적용한 문서와 같다');
});

test('E8 ② 높이를 바꾸지 않는 입력끼리는 지금처럼 빠른 경로', () => {
  const c = clientAtS();
  c.doc.insertText(0, 4, 0, '편');
  assert.ok(!c.engine.unconfirmed[0].meta?.shift, '줄 높이 그대로면 표지 없음');
  const res = c.engine.receiveRemote([{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'b'], meta: { len: 1 }, ctx: { activeField: null } }], null);
  assert.ok(res.ok && res.fast, '빠른 경로');
  assert.deepEqual(c.engine.fastStats.mismatches, []);
});
