// 10단계 R3 HWP 3.0 문서: rhwp 는 HWP3 를 HWP5 로 저장하므로 올린 원본과 첫 저장을 견주지 못한다(sourceSkipped: format).
// COLLAB_ALLOW_HWP3=1|0 — 주지 않으면 운영 꼴은 받지 않고(POST /rooms 422 hwp3, 열기 전에), 개발 꼴은 받는다. 받기로 했으면
// block 도 format 으로 막지 않는다(R1 의 원본 대조 빈틈 막기의 예외). 운영 꼴에서 받으면 받아들인 위험 줄. 견본은 업스트림 samples
// 의 HWP3 를 제자리에서 읽는다. 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startServer } from '../server.mjs';
import { hs256Auth } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';
import { isHwp3 } from '../doc-store.mjs';

const sample = (name) => readFileSync(new URL(`../../upstream/rhwp/samples/${name}`, import.meta.url));
const HWP3 = sample('hwp3-ellipse-empty-textbox.hwp');
const HWP5 = sample('hwpers_test4_complex_table.hwp');
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'), { strict: true });
const now = () => Math.floor(Date.now() / 1000);
const PROD = { profile: 'production', auth, allowedOrigins: ['https://docs.example.com'], embedOrigins: ['none'] };

async function withServer(opts, fn) {
  const lines = [];
  const server = startServer({ port: 0, delayMs: 0, log: (m) => lines.push(String(m)), auth, ...opts });
  await server.ready;
  try { return await fn(server, lines); } finally { await server.close(); }
}
const create = (port, body) => fetch(`http://127.0.0.1:${port}/rooms`, {
  method: 'POST', body, headers: { authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` },
});
const health = async (port) => (await fetch(`http://127.0.0.1:${port}/healthz`)).json();

test('isHwp3: 머리 글자로 가린다(HWP5·HWPX 는 아니다)', () => {
  assert.equal(isHwp3(HWP3), true);
  assert.equal(isHwp3(HWP5), false);
  assert.equal(isHwp3(Buffer.from('PK\x03\x04')), false);
});

test('운영 꼴: 주지 않으면 HWP3 는 열기 전에 422 hwp3(방을 만들지 않음), healthz 에 hwp3Allowed: false — HWP5 는 그대로 만든다', async () => {
  await withServer(PROD, async (server) => {
    assert.equal((await health(server.port)).hwp3Allowed, false);
    const res = await create(server.port, HWP3);
    const body = await res.json();
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.deepEqual([body.error, body.reason], ['hwp3', 'hwp3']);
    assert.match(body.message, /COLLAB_ALLOW_HWP3/);
    assert.equal(server.rooms.size, 0, '방이 생기지 않음');
    assert.equal((await create(server.port, HWP5)).status, 201, 'HWP5 는 막지 않음');
  });
});

test('운영 꼴 COLLAB_ALLOW_HWP3=1: 만든다 — 기본 block 이어도 format 으로 막지 않고, 시작 줄에 받아들인 위험', async () => {
  await withServer({ ...PROD, allowHwp3: true }, async (server, lines) => {
    assert.equal((await health(server.port)).hwp3Allowed, true);
    const res = await create(server.port, HWP3);
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.roundtrip.sourceSkipped, 'format', '원본 대조는 하지 못했다고 남긴다');
    assert.ok(lines.some((l) => l.includes('경고(운영 꼴)') && l.includes('COLLAB_ALLOW_HWP3=1')), lines.join('\n'));
  });
});

test('개발 꼴: 주지 않으면 받는다(block 이어도), COLLAB_ALLOW_HWP3=0 이면 422 hwp3, 모르는 값이면 시작 거부', async () => {
  await withServer({ roundtripMode: 'block' }, async (server) => {
    assert.equal((await health(server.port)).hwp3Allowed, true);
    const res = await create(server.port, HWP3);
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.roundtrip.sourceSkipped, 'format');
  });
  const prev = process.env.COLLAB_ALLOW_HWP3;
  try {
    process.env.COLLAB_ALLOW_HWP3 = '0';
    await withServer({}, async (server) => assert.equal((await create(server.port, HWP3)).status, 422));
    process.env.COLLAB_ALLOW_HWP3 = 'yes';
    assert.throws(() => startServer({ port: 0, log: () => {} }), /COLLAB_ALLOW_HWP3/);
  } finally {
    if (prev === undefined) delete process.env.COLLAB_ALLOW_HWP3; else process.env.COLLAB_ALLOW_HWP3 = prev;
  }
});

test('checkProfile: 운영 꼴은 HWP3 를 받을 때만 받아들인 위험 한 줄(주지 않으면 받지 않음), 개발 꼴은 줄 없음', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', embedOrigins: ['none'], roundtripMode: 'block', hasRoundtripCheck: () => true };
  assert.deepEqual(checkProfile(base).warnings, []);
  assert.deepEqual(checkProfile({ ...base, allowHwp3: true }).warnings, ['HWP3 받음(COLLAB_ALLOW_HWP3=1 — rhwp 가 HWP5 로 저장해 올린 원본과 견주지 못함)']);
  const dev = checkProfile({ ...base, profile: 'development', roundtripMode: 'warn' }).warnings;
  assert.ok(!dev.some((l) => l.includes('HWP3')), JSON.stringify(dev));
});
