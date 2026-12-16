// 12단계: 표 칸 입력 op(`*DeferredPagination`)는 쪽 나누기를 미룬다. 정본은 기록을 적용만 하므로 내보내기 전에 끝내야 저장본
// (사용자 저장본·세대 전환 기준점·내려받기)에 지금 표 크기가 실린다 — studio 가 저장·인쇄 전에 끝내는 것과 같다.
// 실제 rhwp WASM(upstream/rhwp/pkg)과 TS 엔진으로 돈다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { Canonical, DEFAULT_PKG } from '../canonical.mjs';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
/** 이 저장소가 만든 견본(HWPX) — 구역 0 문단 6 에 표, 칸 5 는 좁은 칸 */
const SAMPLE = readFileSync(new URL('../demo/samples/school-duties.hwpx', import.meta.url));
const WRAP = 'cell text that wraps across several lines';
const ENTRY = { kind: 'op', m: 'insertTextInCellDeferredPagination', a: [0, 6, 0, 5, 0, 0, WRAP] };

let canon;
let base;
before(() => {
  const d = new wasm.HwpDocument(SAMPLE);
  base = Buffer.from(d.collabExportState()).toString('base64');
  d.free();
  canon = new Canonical();
});
after(() => canon.terminate());

/** 같은 base 에 같은 op 를 적용한 참조 문서의 내보내기 — flush 면 쪽 나누기를 끝낸 뒤 */
function reference(flush) {
  const d = new wasm.HwpDocument(gunzipSync(Buffer.from(base, 'base64')));
  d.insertTextInCellDeferredPagination(...ENTRY.a);
  if (flush) d.flushDeferredPagination();
  const out = Buffer.from(d.collabExportState());
  d.free();
  return out;
}
/** 결과 전송 형식(gzip)을 푼 파일 바이트 — 미룬 채 내보낸 것과 끝낸 뒤 내보낸 것은 표 크기(HWPX hp:sz height)가 다르다 */
const fileBytes = (gz) => gunzipSync(gz);

test('정본 내보내기 전에 미룬 쪽 나누기를 끝낸다 — 저장본이 쪽 나누기를 끝낸 문서와 같은 바이트', async () => {
  assert.equal((await canon.load(base)).ok, true);
  const applied = await canon.apply([ENTRY]);
  assert.equal(applied.ok, true, applied.reason);
  const flushed = reference(true);
  const deferred = reference(false);
  assert.notDeepEqual(fileBytes(flushed), fileBytes(deferred), '전제: 미룬 채 내보내면 바이트가 다르다(옛 표 크기)');
  const ex = await canon.export();
  assert.equal(ex.ok, true);
  assert.deepEqual(fileBytes(Buffer.from(ex.data, 'base64')), fileBytes(flushed), 'export');
  const withReport = await canon.export({ report: true });
  assert.deepEqual(fileBytes(Buffer.from(withReport.data, 'base64')), fileBytes(flushed), 'export(report)');
  // 끝내기는 문서 모델을 바꾸지 않는다 — digest 그대로
  assert.equal((await canon.digest()).digest, applied.digest);
});
