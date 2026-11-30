// 9단계 P4 운영 꼴 검증: COLLAB_PROFILE=production 이면 빠진 설정으로는 시작하지 않고(인증·출처 목록·url 다시 묻기·왕복 점검
// 보조), 권한·역할 없는 토큰을 거절하며, 초대 토큰은 기본으로 만들지 않는다. 개발 꼴은 열린 설정을 시작할 때 한 줄로 알리고,
// 관리 키가 없으면 "관리 API 꺼짐" 을 남긴다. 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { authFromEnv, hs256Auth, normalizeUser, signHs256, urlAuth } from '../auth.mjs';
import { checkProfile, pkgHasRoundtripCheck } from '../profile.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const tok = (claims = {}) => signHs256({ sub: 'u1', name: '가나', room: '*', exp: now() + 600, ...claims }, SECRET);
const ORIGINS = ['https://docs.example.com'];

const dirs = [];
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p4-')); dirs.push(d); return d; };

/** 운영 꼴의 최소 설정(시험용) */
const prodOpts = (extra = {}) => ({
  port: 0, log: () => {}, delayMs: 0, profile: 'production', auth: hs256Auth(SECRET, { strict: true }), allowedOrigins: ORIGINS, embedOrigins: ['none'], ...extra,
});
async function serve(opts) {
  const s = startServer(opts);
  servers.push(s);
  await s.ready;
  return s;
}
const refused = (opts) => {
  try { const s = startServer({ log: () => {}, ...opts }); servers.push(s); return null; } catch (error) { return error.message; }
};

// ── 꼴 판정(단위) ─────────────────────────────────────────────────────

test('checkProfile: 운영 꼴은 빠진 설정마다 오류, 개발 꼴은 열린 설정을 경고로', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true, issue: () => '' }, allowedOrigins: ORIGINS, roundtripMode: 'block', hasRoundtripCheck: () => true, canonical: true, pkg: DEFAULT_PKG, authRecheckSec: 300, invites: 'off', allowEncrypted: false, host: '127.0.0.1', embedOrigins: ['none'] };
  assert.deepEqual(checkProfile(base), { errors: [], warnings: [] });
  const err = (over) => checkProfile({ ...base, ...over }).errors;
  assert.match(err({ auth: { mode: 'none' } }).join(), /인증이 꺼져/);
  assert.match(err({ auth: { mode: 'hs256' } }).join(), /strict/, '권한 없는 토큰을 edit 로 보는 hs256');
  assert.match(err({ auth: { mode: 'url', recheck: true } }).join(), /strict/);
  assert.match(err({ allowedOrigins: null }).join(), /COLLAB_ALLOWED_ORIGINS/);
  assert.match(err({ allowedOrigins: [] }).join(), /COLLAB_ALLOWED_ORIGINS/);
  assert.match(err({ auth: { mode: 'url', recheck: true, strict: true }, authRecheckSec: 0 }).join(), /COLLAB_AUTH_RECHECK/);
  assert.deepEqual(err({ auth: { mode: 'url', recheck: true, strict: true }, authRecheckSec: 60 }), []);
  assert.match(err({ roundtripMode: 'block', canonical: false }).join(), /정본/);
  assert.match(err({ roundtripMode: 'block', hasRoundtripCheck: () => false }).join(), /왕복 점검 보조/);
  assert.deepEqual(err({ roundtripMode: 'block', hasRoundtripCheck: () => true }), []);
  assert.deepEqual(err({ auth: { mode: 'custom' } }), [], '끼운 검증 함수는 서버가 strict 로 정리한다');
  assert.match(err({ embedOrigins: [] }).join(), /COLLAB_EMBED_ORIGINS/, '9단계 P7: 끼워 쓰기 출처 목록'); 
  // 받아들인 위험은 운영 꼴에서도 시작하되 경고
  const risky = checkProfile({ ...base, allowEncrypted: true, allowDistribution: true, encryptedDownload: 'optional' });
  assert.deepEqual(risky.errors, []);
  assert.deepEqual(risky.warnings, ['암호 문서 받음(COLLAB_ALLOW_ENCRYPTED)', '배포용 문서 받음(COLLAB_ALLOW_DISTRIBUTION)', '원래 암호 문서를 암호 없이 내려받음(COLLAB_ENCRYPTED_DOWNLOAD=optional)']);
  const dev = checkProfile({ ...base, profile: 'development', auth: { mode: 'none' }, allowedOrigins: null, allowEncrypted: true });
  assert.deepEqual(dev.errors, []);
  assert.deepEqual(dev.warnings, ['인증 없음(이 컴퓨터만)', '출처 목록 없음', '암호 문서 받음(COLLAB_ALLOW_ENCRYPTED)']);
  assert.deepEqual(checkProfile({ ...base, profile: 'development', auth: { mode: 'none' }, embedOrigins: [] }).warnings, ['인증 없음(이 컴퓨터만)', '끼워 쓰기 출처 목록 없음(어느 페이지나 편집기를 iframe 으로 넣을 수 있음)']);
  const devHs = checkProfile({ ...base, profile: 'development', auth: { mode: 'hs256', issue: () => '' }, invites: 'on' });
  assert.deepEqual(devHs.warnings, ['권한 없는 토큰은 edit', '초대 토큰 켬']);
});

test('pkgHasRoundtripCheck: 이 빌드에는 왕복 점검 보조가 있고, 없는 패키지는 false', () => {
  assert.equal(pkgHasRoundtripCheck(DEFAULT_PKG), true);
  const dir = tempDir();
  writeFileSync(path.join(dir, 'rhwp.js'), 'export class HwpDocument { collabDigest() {} }');
  assert.equal(pkgHasRoundtripCheck(dir), false);
  assert.equal(pkgHasRoundtripCheck(path.join(dir, 'none')), false, '패키지가 없음');
});

test('normalizeUser strict: 권한도 역할도 없으면 아무 권한도 없음(개발 꼴은 edit)', () => {
  assert.deepEqual(normalizeUser({ sub: 's' }).scope, ['edit']);
  assert.deepEqual(normalizeUser({ sub: 's' }, null, { strict: true }).scope, []);
  assert.deepEqual(normalizeUser({ sub: 's', scope: 'view' }, null, { strict: true }).scope, ['view'], '권한을 주면 그대로');
});

test('authFromEnv 운영 꼴: 인증이 없거나 none 이면 시작 거부(루프백이어도), hs256·url 은 strict', () => {
  assert.throws(() => authFromEnv({}, { profile: 'production' }), /인증이 필요/);
  assert.throws(() => authFromEnv({ COLLAB_AUTH: 'none' }, { profile: 'production' }), /인증이 필요/);
  assert.equal(authFromEnv({ COLLAB_AUTH: 'hs256', COLLAB_AUTH_SECRET: SECRET }, { profile: 'production' }).strict, true);
  assert.equal(authFromEnv({ COLLAB_AUTH: 'url', COLLAB_AUTH_URL: 'https://auth.example.com/verify' }, { profile: 'production' }).strict, true);
  assert.equal(authFromEnv({ COLLAB_AUTH: 'hs256', COLLAB_AUTH_SECRET: SECRET }).strict, false, '개발 꼴은 지금 그대로');
  assert.equal(authFromEnv({}).mode, 'none', '개발 꼴의 루프백 기본은 none 그대로');
});

// ── 서버 시작 ──────────────────────────────────────────────────────────

test('startServer 운영 꼴: 빠진 설정이면 시작하지 않는다(이유를 모아 한 번에)', () => {
  assert.match(refused({ ...prodOpts(), auth: 'none' }), /인증이 꺼져/);
  assert.match(refused({ ...prodOpts(), auth: hs256Auth(SECRET) }), /strict/);
  assert.match(refused({ ...prodOpts(), allowedOrigins: null }), /COLLAB_ALLOWED_ORIGINS/);
  assert.match(refused({ ...prodOpts(), auth: urlAuth('https://auth.example.com/verify', { strict: true }), authRecheckSec: 0 }), /COLLAB_AUTH_RECHECK/);
  assert.match(refused({ ...prodOpts(), roundtripMode: 'block', canonical: false }), /정본/);
  const noCheck = tempDir();
  writeFileSync(path.join(noCheck, 'rhwp.js'), 'export class HwpDocument {}');
  assert.match(refused({ ...prodOpts(), roundtripMode: 'block', pkg: noCheck }), /왕복 점검 보조/);
  const both = refused({ ...prodOpts(), auth: hs256Auth(SECRET), allowedOrigins: null });
  assert.match(both, /strict.*COLLAB_ALLOWED_ORIGINS/s, '여러 이유를 함께');
  assert.match(refused({ ...prodOpts(), profile: 'prod' }), /COLLAB_PROFILE/);
  assert.match(refused({ ...prodOpts(), invites: 'maybe' }), /COLLAB_INVITES/);
});

test('운영 꼴: 권한·역할 없는 토큰은 hello·방 만들기에서 거절, 초대 토큰은 기본으로 만들지 않고 COLLAB_INVITES=on 이면 만든다', async () => {
  const server = await serve(prodOpts());
  assert.equal(server.profile, 'production');
  const post = (token) => fetch(`http://127.0.0.1:${server.port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${token}` } });
  let res = await post(tok());
  assert.equal(res.status, 403, '권한 없는 토큰은 create 가 아니다');
  assert.equal((await res.json()).reason, 'scope');
  res = await post(tok({ scope: 'create' }));
  assert.equal(res.status, 201);
  const made = await res.json();
  assert.equal(made.invite, undefined, '운영 꼴은 초대 토큰을 만들지 않음');
  // hello: 권한 없는 토큰은 unauthorized scope(방 토큰으로 — 운영 꼴은 모든 방 토큰으로 들어가지 못한다, 9단계 Q13)
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  await new Promise((r) => ws.once('open', r));
  const msg = new Promise((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
  ws.send(JSON.stringify({ type: 'hello', room: made.room, clientId: 'x', name: 'x', engine: ENGINE_FINGERPRINT, token: tok({ room: made.room }) }));
  assert.deepEqual(await msg, { type: 'unauthorized', reason: 'scope' });
  ws.close();
  // 끼운 검증 함수의 답도 같은 규칙(권한 없음 → 거절)
  const custom = await serve(prodOpts({ auth: { mode: 'custom', verify: async () => ({ sub: 'c1', name: '끼움' }) } }));
  res = await fetch(`http://127.0.0.1:${custom.port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: 'Bearer x' } });
  assert.equal(res.status, 403);
  // 초대 토큰을 켬
  const withInvites = await serve(prodOpts({ invites: 'on' }));
  res = await fetch(`http://127.0.0.1:${withInvites.port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${tok({ scope: 'create' })}` } });
  assert.deepEqual(Object.keys((await res.json()).invite).sort(), ['comment', 'edit', 'form', 'view']);
});

test('개발 꼴: 초대 토큰은 지금처럼 켜짐, COLLAB_INVITES=off 면 끔', async () => {
  const on = await serve({ port: 0, log: () => {}, auth: hs256Auth(SECRET) });
  let res = await fetch(`http://127.0.0.1:${on.port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${tok({ scope: 'create' })}` } });
  assert.ok((await res.json()).invite?.edit);
  const off = await serve({ port: 0, log: () => {}, auth: hs256Auth(SECRET), invites: 'off' });
  res = await fetch(`http://127.0.0.1:${off.port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${tok({ scope: 'create' })}` } });
  assert.equal((await res.json()).invite, undefined);
});

test('시작 줄: 개발 꼴의 열린 설정 한 줄, 관리 키가 없으면 "관리 API 꺼짐", 운영 꼴·관리 키가 있으면 없음', async () => {
  const lines = (opts) => { const out = []; const s = startServer({ port: 0, canonical: false, ...opts, log: (m) => out.push(m) }); servers.push(s); return out; };
  const dev = lines({ auth: 'none' });
  assert.equal(dev.filter((l) => l.startsWith('경고(개발 꼴): 열린 설정 — ')).length, 1);
  assert.match(dev.find((l) => l.startsWith('경고(개발 꼴)')), /인증 없음\(이 컴퓨터만\), 출처 목록 없음, 끼워 쓰기 출처 목록 없음.*COLLAB_PROFILE=production/);
  assert.ok(dev.includes('관리 API 꺼짐(COLLAB_ADMIN_KEY 없음) — /admin/… 는 받지 않는다'));
  const prod = lines({ ...prodOpts(), canonical: true, log: undefined, adminKey: randomBytes(32).toString('base64url') });
  assert.deepEqual(prod.filter((l) => l.startsWith('경고(개발 꼴)') || l.startsWith('관리 API 꺼짐')), []);
  const prodNoKey = lines({ ...prodOpts(), canonical: true, log: undefined, adminKey: null });
  assert.ok(prodNoKey.some((l) => l.startsWith('관리 API 꺼짐')), '운영 꼴에서도 관리 키는 필수가 아니다 — 꺼짐만 알린다');
  const prodRisky = lines({ ...prodOpts(), canonical: true, log: undefined, allowDistribution: true });
  assert.ok(prodRisky.includes('경고(운영 꼴): 위험을 받아들인 설정 — 배포용 문서 받음(COLLAB_ALLOW_DISTRIBUTION)'), '운영 꼴에서도 시작하되 경고');
});
