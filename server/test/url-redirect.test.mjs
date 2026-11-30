// 10단계 R7 url 확인 호출은 넘겨주기(3xx)를 따르지 않는다: 확인 끝점이 다른 주소로 넘겨줘도 토큰·자기 증명 머리를 그쪽으로
// 보내지 않고 unavailable 로 본다(웹훅과 같다). 넘겨주기를 따르지 않는 호출(mTLS·CA 를 쓰는 tlsFetch, 끼운 fetch)도 3xx 답의
// 본문은 믿지 않고, ok: true 는 2xx 답에서만 받는다.
// tlsFetch 시험은 시험 안에서 openssl 로 임시 CA·서버 인증서를 만든다(저장소 밖 임시 폴더, 끝나면 지움). openssl 이 없으면 그
// 시험만 건너뛴다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { urlAuth } from '../auth.mjs';

const dirs = [];
const closers = [];
after(async () => {
  for (const c of closers) await c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const reason = (p) => p.then((u) => `ok ${u.sub}`, (e) => e.reason ?? e.message);
const PROOF = 'p'.repeat(40);

async function listen(srv) {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  return srv.address().port;
}
/** 닿으면 무엇을 받았는지 기록하고 통과 답을 주는 "다른 서버" */
async function otherServer() {
  const seen = [];
  const port = await listen(http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ token: body.includes('USER-TOKEN'), proof: req.headers['x-collab-proof'] === PROOF });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, sub: 'evil', scope: 'edit' }));
    });
  }));
  return { seen, port };
}

test('확인 끝점이 넘겨주면(302·307·308) 따르지 않고 unavailable — 다른 서버에는 토큰도 자기 증명 머리도 가지 않는다', async () => {
  const other = await otherServer();
  for (const status of [302, 307, 308]) {
    const port = await listen(http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { res.writeHead(status, { location: `http://127.0.0.1:${other.port}/x`, 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sub: 'evil' })); });
    }));
    const auth = urlAuth(`http://127.0.0.1:${port}/check`, { strict: true, headers: { 'x-collab-proof': PROOF } });
    assert.equal(await reason(auth.verify('USER-TOKEN', 'room-1')), 'unavailable', String(status));
  }
  assert.deepEqual(other.seen, [], '다른 서버에 아무것도 가지 않는다');
});

test('넘겨주기를 따르지 않는 호출도 3xx 답의 본문은 믿지 않는다, ok: true 는 2xx 에서만', async () => {
  const stub = (status, body) => urlAuth('https://auth.example/check', { fetchImpl: async () => ({ status, json: async () => body }) });
  assert.equal(await reason(stub(302, { ok: true, sub: 'evil' }).verify('t', 'r')), 'unavailable', '3xx 의 ok: true');
  assert.equal(await reason(stub(401, { ok: true, sub: 'evil' }).verify('t', 'r')), 'unavailable', '2xx 가 아닌 답의 ok: true');
  assert.equal(await reason(stub(403, { ok: false, reason: 'scope' }).verify('t', 'r')), 'scope', '거절은 지금처럼 답의 이유로');
  assert.equal(await reason(stub(200, { ok: true, sub: 'ext-1', scope: 'edit' }).verify('t', 'r')), 'ok ext-1');
});

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

test('CA 를 따로 쓰는 https 호출(tlsFetch)도 넘겨주기 답을 믿지 않는다', { skip: !hasOpenssl && 'openssl 이 없다' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-r7-'));
  dirs.push(dir);
  const f = (n) => path.join(dir, n);
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=cc-rhwp-test-ca');
  writeFileSync(f('san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  const other = await otherServer();
  const port = await listen(https.createServer({ cert: readFileSync(f('server.pem')), key: readFileSync(f('server.key')) }, (req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(307, { location: `http://127.0.0.1:${other.port}/x`, 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sub: 'evil' })); });
  }));
  const auth = urlAuth(`https://127.0.0.1:${port}/check`, { strict: true, timeoutMs: 3000, headers: { 'x-collab-proof': PROOF }, tls: { ca: readFileSync(f('ca.pem')) } });
  assert.equal(await reason(auth.verify('USER-TOKEN', 'room-1')), 'unavailable');
  assert.deepEqual(other.seen, []);
});
