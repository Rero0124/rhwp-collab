// 9단계 Q6: 서버가 도는 Node.js 판 — TypeScript 파일을 그대로 읽는 판(^22.18.0 || >=23.6.0)만 받고, 아니면 .ts 를 읽기 전에
// 분명한 말로 멈춘다. 판 자체를 바꿔 띄울 수는 없어 판정 함수를 본다(실제 최소 판 22.18 은 CI 의 node 일이 돈다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NODE_RANGE, assertNodeVersion, nodeVersionOk } from '../node-version.mjs';

test('범위: 22.18 이상(22 판)·23.6 이상·24 이상만', () => {
  for (const v of ['22.18.0', 'v22.18.0', '22.20.1', '23.6.0', '23.11.0', '24.0.0', '26.12.1']) assert.equal(nodeVersionOk(v), true, v);
  for (const v of ['22.17.1', '23.5.0', '20.19.0', '21.7.3', '18.20.4', 'x']) assert.equal(nodeVersionOk(v), false, v);
  assert.equal(nodeVersionOk(), true, '시험을 돌리는 이 Node');
});

test('범위 밖이면 판과 필요한 범위를 담은 말로 멈춘다', () => {
  assert.throws(() => assertNodeVersion('23.5.0'), (e) => e.message.includes('v23.5.0') && e.message.includes(NODE_RANGE));
  assert.doesNotThrow(() => assertNodeVersion('22.18.0'));
});

test('package.json 의 engines 가 같은 범위다(서버·클라이언트)', () => {
  for (const p of ['../package.json', '../../collab-client/package.json']) {
    assert.equal(JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')).engines.node, NODE_RANGE, p);
  }
});

test('판이 맞아도 TypeScript 벗기기를 뺀 빌드(배포판 패키지)는 분명한 말로 멈춘다', () => {
  assert.doesNotThrow(() => assertNodeVersion('22.22.1', { typescript: 'strip' }));
  assert.doesNotThrow(() => assertNodeVersion('24.1.0', { typescript: 'transform' }));
  assert.doesNotThrow(() => assertNodeVersion('22.18.0', {})); // 기능 값이 없는 판은 판 검사에 맡긴다
  assert.throws(() => assertNodeVersion('22.22.1', { typescript: false }), /TypeScript 파일을 읽는 기능을 빼고 지은 빌드.*공식 빌드/);
  assert.throws(() => assertNodeVersion('22.17.1', { typescript: 'strip' }), /\^22\.18\.0/);
});
