// 9단계 Q5 검증: url 확인 호출의 자기 증명(공유 비밀 머리, 클라이언트 인증서 mTLS)과 시간 제한 설정.
// mTLS 시험은 시험 안에서 openssl 로 임시 CA·서버·클라이언트 인증서를 만든다(저장소 밖 임시 폴더, 끝나면 지움). openssl 이
// 없으면 그 시험만 건너뛴다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { tlsFetch, urlAuth, urlAuthOptionsFromEnv } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';

const dirs = [];
const closers = [];
after(async () => {
  for (const c of closers) await c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q5-')); dirs.push(d); return d; };
// 시험 안에서만 쓰는 무작위 비밀(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const reason = (p) => p.then(() => 'ok', (e) => e.reason ?? e.message);

/** 답을 정하는 바깥 인증 서버(본문과 머리를 기록) */
async function authServer({ delayMs = 0, server = null } = {}) {
  const seen = [];
  const handler = (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(body), cert: req.socket.getPeerCertificate?.()?.subject?.CN ?? null });
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, sub: 'ext-1', name: '바깥', scope: 'edit' }));
      }, delayMs);
    });
  };
  const srv = server ? server(handler) : http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  return { seen, port: srv.address().port };
}

test('urlAuthOptionsFromEnv: 시간 제한, 공유 비밀(기본 Authorization: Bearer, 다른 머리면 비밀 그대로), 파일, 잘못된 설정은 시작 거부', () => {
  assert.deepEqual(urlAuthOptionsFromEnv({}), {});
  assert.deepEqual(urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_TIMEOUT_MS: '1500' }), { timeoutMs: 1500 });
  assert.deepEqual(urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET }).headers, { authorization: `Bearer ${SECRET}` });
  assert.deepEqual(urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET, COLLAB_AUTH_URL_HEADER: 'X-Collab-Server-Key' }).headers, { 'x-collab-server-key': SECRET });
  const dir = tempDir();
  writeFileSync(path.join(dir, 'secret'), `${SECRET}\n`);
  assert.deepEqual(urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET_FILE: path.join(dir, 'secret') }).headers, { authorization: `Bearer ${SECRET}` }, '파일은 끝 줄바꿈을 뗀다');
  assert.throws(() => urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: 'short' }), /32바이트/);
  assert.throws(() => urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_HEADER: 'X-Key' }), /COLLAB_AUTH_URL_SECRET/, '머리만 있고 비밀이 없음');
  assert.throws(() => urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET, COLLAB_AUTH_URL_HEADER: 'bad header' }), /머리 이름/);
  assert.throws(() => urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET, COLLAB_AUTH_URL_HEADER: 'Content-Type' }), /머리 이름/);
  assert.throws(() => urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET, COLLAB_ADMIN_KEY: SECRET }), /COLLAB_ADMIN_KEY/);
});

test('urlAuth: 시간 제한 범위, 인증서는 https·cert 와 key 함께, 자기 증명·평문 표시', () => {
  assert.throws(() => urlAuth('https://auth.example.com/v', { timeoutMs: 50 }), /COLLAB_AUTH_URL_TIMEOUT_MS/);
  assert.throws(() => urlAuth('https://auth.example.com/v', { timeoutMs: 60_001 }), /COLLAB_AUTH_URL_TIMEOUT_MS/);
  assert.throws(() => urlAuth('https://auth.example.com/v', { timeoutMs: 1.5 }), /COLLAB_AUTH_URL_TIMEOUT_MS/);
  assert.throws(() => urlAuth('http://auth.example.com/v', { tls: { ca: 'x' } }), /https/);
  assert.throws(() => urlAuth('https://auth.example.com/v', { tls: { cert: 'x' } }), /함께/);
  assert.deepEqual(urlAuth('https://auth.example.com/v').selfProof, []);
  assert.deepEqual(urlAuth('https://auth.example.com/v', { headers: { authorization: 'Bearer x' } }).selfProof, ['header']);
  assert.deepEqual(urlAuth('https://auth.example.com/v', { tls: { cert: 'c', key: 'k' } }).selfProof, ['mtls']);
  assert.equal(urlAuth('http://auth.example.com/v').insecureUrl, true);
  assert.equal(urlAuth('http://127.0.0.1:9/v').insecureUrl, false, '이 컴퓨터 안의 주소');
  assert.equal(urlAuth('https://auth.example.com/v').insecureUrl, false);
});

test('url 확인 호출이 공유 비밀 머리를 싣는다(바깥 인증 서버가 이 서버를 가린다)', async () => {
  const ext = await authServer();
  const auth = urlAuth(`http://127.0.0.1:${ext.port}/verify`, { timeoutMs: 2000, ...urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET, COLLAB_AUTH_URL_HEADER: 'X-Collab-Server-Key' }) });
  assert.deepEqual(await auth.verify('tok', 'r1'), { sub: 'ext-1', name: '바깥', scope: ['edit'] });
  assert.equal(ext.seen.at(-1).headers['x-collab-server-key'], SECRET);
  assert.equal(ext.seen.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(ext.seen.at(-1).body, { token: 'tok', room: 'r1' });
  const bearer = urlAuth(`http://127.0.0.1:${ext.port}/verify`, { timeoutMs: 2000, ...urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_SECRET: SECRET }) });
  await bearer.verify('tok', 'r1');
  assert.equal(ext.seen.at(-1).headers.authorization, `Bearer ${SECRET}`);
});

test('url 확인 호출의 시간 제한: 넘으면 unavailable(시간 제한 안에)', async () => {
  const ext = await authServer({ delayMs: 3000 });
  const auth = urlAuth(`http://127.0.0.1:${ext.port}/verify`, { ...urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_TIMEOUT_MS: '300' }) });
  assert.equal(auth.timeoutMs, 300);
  const t0 = Date.now();
  assert.equal(await reason(auth.verify('tok', 'r1')), 'unavailable');
  assert.ok(Date.now() - t0 < 2000, `시간 제한 300ms 안팎 (${Date.now() - t0}ms)`);
});

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

test('mTLS: 클라이언트 인증서를 요구하는 인증 서버 — 인증서로 부르면 통과, 없거나 CA 를 모르면 unavailable', { skip: !hasOpenssl && 'openssl 이 없다' }, async () => {
  const dir = tempDir();
  const f = (n) => path.join(dir, n);
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=cc-rhwp-test-ca');
  writeFileSync(f('san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'client.key', '-out', 'client.csr', '-subj', '/CN=collab-server');
  ssl('x509', '-req', '-in', 'client.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'client.pem', '-days', '1');
  const ext = await authServer({
    server: (handler) => https.createServer({ cert: readFileSync(f('server.pem')), key: readFileSync(f('server.key')), ca: readFileSync(f('ca.pem')), requestCert: true, rejectUnauthorized: true }, handler),
  });
  const url = `https://127.0.0.1:${ext.port}/verify`;
  const env = { COLLAB_AUTH_URL_CERT: f('client.pem'), COLLAB_AUTH_URL_KEY: f('client.key'), COLLAB_AUTH_URL_CA: f('ca.pem'), COLLAB_AUTH_URL_TIMEOUT_MS: '3000' };
  const auth = urlAuth(url, urlAuthOptionsFromEnv(env));
  assert.deepEqual(auth.selfProof, ['mtls']);
  assert.deepEqual(await auth.verify('tok', 'r1'), { sub: 'ext-1', name: '바깥', scope: ['edit'] });
  assert.equal(ext.seen.at(-1).cert, 'collab-server', '인증 서버가 본 클라이언트 인증서');
  const noCert = urlAuth(url, urlAuthOptionsFromEnv({ COLLAB_AUTH_URL_CA: f('ca.pem'), COLLAB_AUTH_URL_TIMEOUT_MS: '3000' }));
  assert.equal(await reason(noCert.verify('tok', 'r1')), 'unavailable', '클라이언트 인증서 없음 → 인증 서버가 거절');
  const unknownCa = urlAuth(url, { timeoutMs: 3000, tls: { cert: readFileSync(f('client.pem')), key: readFileSync(f('client.key')) } });
  assert.equal(await reason(unknownCa.verify('tok', 'r1')), 'unavailable', '인증 서버의 CA 를 모름');
  // tlsFetch 는 https 만
  await assert.rejects(tlsFetch({})('http://127.0.0.1:1/', { body: '{}' }), /https/);
});

test('꼴 판정: url 확인에 자기 증명이 없거나 루프백이 아닌 http 면 경고(운영 꼴에서도 막지 않음)', () => {
  const base = { profile: 'production', allowedOrigins: ['https://docs.example.com'], embedOrigins: ['none'], roundtripMode: 'block', hasRoundtripCheck: () => true, canonical: true, pkg: '.', authRecheckSec: 300, invites: 'off', allowEncrypted: false, host: '127.0.0.1' };
  const bare = checkProfile({ ...base, auth: urlAuth('http://auth.example.com/v', { strict: true }) });
  assert.deepEqual(bare.errors, []);
  assert.ok(bare.warnings.includes('url 확인 호출에 자기 증명 없음(COLLAB_AUTH_URL_SECRET 또는 COLLAB_AUTH_URL_CERT)'), JSON.stringify(bare.warnings));
  assert.ok(bare.warnings.includes('url 확인을 http 로 부름(토큰이 평문으로 감)'));
  const proven = checkProfile({ ...base, auth: urlAuth('https://auth.example.com/v', { strict: true, headers: { authorization: `Bearer ${SECRET}` } }) });
  assert.ok(!proven.warnings.some((w) => w.startsWith('url 확인')), JSON.stringify(proven.warnings));
});
