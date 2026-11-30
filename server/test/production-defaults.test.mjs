// 10단계 R6 운영 꼴의 왕복 점검·잃음 보고 기본: 운영 꼴(COLLAB_PROFILE=production)에서 COLLAB_ROUNDTRIP·COLLAB_CONTENT_LOSS 를
// 주지 않으면 둘 다 block 이다. warn·off 를 고르면 시작 줄에 받아들인 위험으로 남는다. 개발 꼴 기본은 그대로 warn 이다.
// 견본은 그림 조각만 zip 에서 뺀 HWPX(업스트림 samples 에서 시험 안에서 짓는다) — 왕복 점검이 export 잃음을 알리고, 정본의 저장
// 보고도 잃음을 낸다. 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { hs256Auth } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';
import { unzipEntries, zipEntries } from './support/hwp-forge.mjs';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
const HAS_REPORT = typeof wasm.HwpDocument.prototype.collabExportStateWithReport === 'function';
const HAS_ROUNDTRIP = typeof wasm.HwpDocument.prototype.collabRoundtripCheck === 'function';

const PICTURE = readFileSync(new URL('../../upstream/rhwp/samples/issue5595_rotated_picture_topbottom.hwpx', import.meta.url));
/** 그림 조각만 뺀 것 — 목차의 그림 항목은 그대로 */
const MISSING_IMAGE = zipEntries(unzipEntries(PICTURE).filter(([n]) => n !== 'BinData/image1.png'));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'), { strict: true });
const now = () => Math.floor(Date.now() / 1000);
const PROD = { port: 0, delayMs: 0, profile: 'production', auth, allowedOrigins: ['https://docs.example.com'], embedOrigins: ['none'] };

async function withServer(opts, fn) {
  const lines = [];
  const server = startServer({ log: (m) => lines.push(String(m)), ...PROD, ...opts });
  await server.ready;
  try { return await fn(server, lines); } finally { await server.close(); }
}
const create = (port, body) => fetch(`http://127.0.0.1:${port}/rooms`, {
  method: 'POST', body, headers: { authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` },
});

test('checkProfile: 운영 꼴 기본(block)은 경고 없음, warn·off 를 고르면 받아들인 위험 줄, 개발 꼴은 그대로', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', embedOrigins: ['none'], hasRoundtripCheck: () => true };
  const warnings = (over) => checkProfile({ ...base, ...over }).warnings;
  assert.deepEqual(warnings({ roundtripMode: 'block' }), [], '두 기본이 block 이면 경고 없음(contentLossMode 를 주지 않으면 운영 꼴 기본 block)');
  assert.deepEqual(warnings({ roundtripMode: 'block', contentLossMode: 'block' }), []);
  for (const mode of ['warn', 'off']) {
    const w = warnings({ roundtripMode: mode, contentLossMode: 'block' });
    assert.equal(w.length, 1, JSON.stringify(w));
    assert.match(w[0], new RegExp(`COLLAB_ROUNDTRIP=${mode}`));
  }
  const loss = warnings({ roundtripMode: 'block', contentLossMode: 'warn' });
  assert.equal(loss.length, 1);
  assert.match(loss[0], /COLLAB_CONTENT_LOSS=warn/);
  // 개발 꼴: warn 이 기본이라 이 두 줄은 내지 않는다
  const dev = checkProfile({ ...base, profile: 'development', roundtripMode: 'warn', contentLossMode: 'warn', allowedOrigins: ['https://x.example'] }).warnings;
  assert.ok(!dev.some((l) => /COLLAB_ROUNDTRIP|COLLAB_CONTENT_LOSS/.test(l)), JSON.stringify(dev));
});

test('운영 꼴, COLLAB_ROUNDTRIP 을 주지 않음: 원본에서 빠지는 것이 있는 문서로는 방을 만들지 않는다(422 roundtrip)', { skip: !HAS_ROUNDTRIP && '왕복 점검이 없는 빌드' }, async () => {
  await withServer({}, async (server, lines) => {
    const res = await create(server.port, MISSING_IMAGE);
    const body = await res.json();
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.equal(body.error, 'roundtrip');
    assert.ok(body.roundtrip.lost.some((l) => l.kind === 'export'), JSON.stringify(body.roundtrip));
    assert.ok(!lines.some((l) => l.includes('COLLAB_ROUNDTRIP') || l.includes('COLLAB_CONTENT_LOSS')), '기본 block 은 위험 줄을 내지 않는다');
  });
});

test('운영 꼴, COLLAB_CONTENT_LOSS 를 주지 않음: 잃음 보고가 있는 문서는 내주지 않는다(422 content-loss)', { skip: !HAS_REPORT && '손실 보고가 없는 빌드' }, async () => {
  // 왕복 점검은 off 로 골라(받아들인 위험) 방을 만든다
  await withServer({ roundtripMode: 'off' }, async (server, lines) => {
    const res = await create(server.port, MISSING_IMAGE);
    const created = await res.json();
    assert.equal(res.status, 201, JSON.stringify(created));
    const view = auth.issue({ sub: 'reader', room: created.room, scope: 'view', exp: now() + 600 });
    const dl = await fetch(`http://127.0.0.1:${server.port}/rooms/${created.room}/document`, { headers: { authorization: `Bearer ${view}` } });
    const body = await dl.json();
    assert.equal(dl.status, 422, JSON.stringify(body));
    assert.equal(body.error, 'content-loss');
    assert.ok(lines.some((l) => l.startsWith('경고(운영 꼴)') && l.includes('COLLAB_ROUNDTRIP=off')), lines.join('\n'));
  });
});

test('운영 꼴 시작 줄: warn·off 를 고르면 받아들인 위험 한 줄, 정본이 꺼졌는데 기본 block 이면 시작하지 않고 고르는 법을 알린다', async () => {
  for (const [opts, re] of [[{ roundtripMode: 'warn' }, /COLLAB_ROUNDTRIP=warn/], [{ roundtripMode: 'off' }, /COLLAB_ROUNDTRIP=off/], [{ contentLossMode: 'warn' }, /COLLAB_CONTENT_LOSS=warn/]]) {
    await withServer(opts, async (_server, lines) => {
      const risky = lines.filter((l) => l.startsWith('경고(운영 꼴)'));
      assert.equal(risky.length, 1, lines.join('\n'));
      assert.match(risky[0], re);
    });
  }
  assert.throws(() => startServer({ log: () => {}, ...PROD, canonical: false }), /운영 꼴 기본은 block.*COLLAB_ROUNDTRIP=warn 또는 off/);
  // 정본을 끄고 점검 없이 띄우려면 고른다 — 그러면 받아들인 위험 줄
  await withServer({ canonical: false, roundtripMode: 'off' }, async (_server, lines) => {
    assert.ok(lines.some((l) => l.startsWith('경고(운영 꼴)') && l.includes('COLLAB_ROUNDTRIP=off')), lines.join('\n'));
  });
});
