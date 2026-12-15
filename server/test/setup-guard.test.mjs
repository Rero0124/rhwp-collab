// 12단계 T2 설정 화면의 거절과 비밀값: 루프백 밖·Host(DNS 재바인딩)·Origin·Sec-Fetch-Site·열쇠 없음은 거절하고, 내 도메인 방식의
// 터널 토큰은 응답·기록·자식 프로세스 명령줄 어디에도 나오지 않는다(설정 폴더의 0600 파일에만). 실제 cloudflared 는 쓰지 않는다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { startServer } from '../server.mjs';
import { dataPaths } from '../setup/config.mjs';
import { SetupController } from '../setup/controller.mjs';
import { SETUP_CSP, SETUP_KEY_HEADER, checkSetupRequest, createSetupHandler } from '../setup/handler.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-guard-')); dirs.push(d); return d; };
const KEY = 'test-key-not-secret-0123456789abcdefghij';
/** 시험용 가짜 터널 토큰(실제 계정·터널이 아니다) */
const FAKE_TOKEN = Buffer.from(JSON.stringify({ a: 'test-account-tag', t: '00000000-0000-4000-8000-000000000001', s: 'ZmFrZS10dW5uZWwtc2VjcmV0LWZvci10ZXN0cw==' })).toString('base64');

const fakeReq = ({ remote = '127.0.0.1', headers = {} } = {}) => ({ socket: { remoteAddress: remote }, headers });

test('checkSetupRequest: 루프백 밖·다른 Host·다른 Origin·다른 사이트·열쇠 없음은 거절', () => {
  const ok = { host: '127.0.0.1:8790' };
  const check = (req, needKey = false) => checkSetupRequest(req, { port: 8790, key: KEY, needKey });
  assert.equal(check(fakeReq({ headers: ok })), null);
  assert.equal(check(fakeReq({ remote: '::ffff:127.0.0.1', headers: { host: 'localhost:8790' } })), null);
  assert.equal(check(fakeReq({ remote: '::1', headers: { host: '[::1]:8790' } })), null);
  assert.deepEqual(check(fakeReq({ remote: '192.168.0.20', headers: ok })), { status: 403, error: 'not-loopback' });
  assert.deepEqual(check(fakeReq({ remote: '::ffff:10.0.0.2', headers: ok })), { status: 403, error: 'not-loopback' });
  // DNS 재바인딩: 다른 이름이 127.0.0.1 을 가리키게 한 페이지
  for (const host of ['evil.example:8790', 'evil.example', '127.0.0.1', '127.0.0.1:8791', 'localhost.evil.example:8790', '']) {
    assert.deepEqual(check(fakeReq({ headers: { host } })), { status: 403, error: 'host' }, host);
  }
  for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:8791', 'https://127.0.0.1:8790']) {
    assert.deepEqual(check(fakeReq({ headers: { ...ok, origin } })), { status: 403, error: 'origin' }, origin);
  }
  assert.equal(check(fakeReq({ headers: { ...ok, origin: 'http://127.0.0.1:8790' } })), null);
  assert.deepEqual(check(fakeReq({ headers: { ...ok, 'sec-fetch-site': 'cross-site' } })), { status: 403, error: 'cross-site' });
  assert.deepEqual(check(fakeReq({ headers: { ...ok, 'sec-fetch-site': 'same-site' } })), { status: 403, error: 'cross-site' });
  assert.equal(check(fakeReq({ headers: { ...ok, 'sec-fetch-site': 'same-origin' } })), null);
  // 열쇠
  assert.deepEqual(check(fakeReq({ headers: ok }), true), { status: 401, error: 'key' });
  assert.deepEqual(check(fakeReq({ headers: { ...ok, [SETUP_KEY_HEADER]: 'wrong' } }), true), { status: 401, error: 'key' });
  assert.equal(check(fakeReq({ headers: { ...ok, [SETUP_KEY_HEADER]: KEY } }), true), null);
});

/** 가짜 cloudflared: 내 도메인 방식(연결 줄만). 토큰이 섞인 줄도 낸다(가림 시험) */
function fakeSpawn() {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { setImmediate(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); }); return true; };
    calls.push({ bin, args, opts });
    setImmediate(() => {
      const token = readFileSync(args[args.indexOf('--token-file') + 1], 'utf8');
      child.stderr.write(`2026-12-16T00:00:00Z ERR debug dump token=${token} (가림 시험)\n`);
      child.stderr.write('2026-12-16T00:00:01Z INF Registered tunnel connection connIndex=0 location=test01 protocol=quic\n');
    });
    return child;
  };
  return { spawnFn, calls };
}

const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** 원시 HTTP 요청(머리를 그대로 보낸다 — fetch 는 Host 를 바꾸지 못한다) */
function request(port, { method = 'GET', path: p = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function setupServer(controller) {
  const server = http.createServer();
  server.on('request', createSetupHandler({ controller, key: KEY, port: () => server.address().port }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('설정 화면 HTTP: 페이지는 CSP 와 함께, API 는 열쇠·Host·Origin·JSON 이 맞아야 답한다', async () => {
  const controller = new SetupController({ paths: dataPaths(tempDir()), startServerFn: startServer, out: () => {}, baseEnv: {} });
  const server = await setupServer(controller);
  const port = server.address().port;
  const key = { [SETUP_KEY_HEADER]: KEY };
  try {
    const page = await request(port, { path: '/setup' });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], SETUP_CSP);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.match(page.text, /접속 방식 고르기/);
    assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[^"'\s<]*\.(js|css)/.test(page.text), '바깥 스크립트·모양을 쓰지 않는다');
    assert.equal((await request(port, { path: '/setup/setup.js' })).status, 200);
    assert.equal((await request(port, { path: '/setup/../server.mjs' })).status, 404);
    assert.equal((await request(port, { path: '/' })).headers.location, '/setup');

    assert.equal((await request(port, { path: '/setup/api/state' })).status, 401, '열쇠 없음');
    assert.equal((await request(port, { path: '/setup/api/state', headers: { [SETUP_KEY_HEADER]: 'nope' } })).status, 401);
    assert.equal((await request(port, { path: '/setup', headers: { host: `evil.example:${port}` } })).status, 403, 'DNS 재바인딩 — 페이지도');
    assert.equal((await request(port, { path: '/setup/api/state', headers: { ...key, host: `evil.example:${port}` } })).status, 403, '열쇠가 맞아도 Host 가 다르면');
    const post = (headers, body = '{"mode":"local"}') => request(port, { method: 'POST', path: '/setup/api/apply', headers: { 'content-type': 'application/json', ...headers }, body });
    assert.equal((await post({ ...key, origin: 'https://evil.example' })).status, 403, '다른 출처');
    assert.equal((await post({ ...key, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ ...key, 'content-type': 'text/plain' })).status, 415, '폼처럼 보낸 본문');
    const badInput = await post({ ...key, origin: `http://127.0.0.1:${port}` }, '{"mode":"nope"}');
    assert.equal(badInput.status, 400);
    assert.equal(badInput.json().error, 'input');
    const state = await request(port, { path: '/setup/api/state', headers: key });
    assert.equal(state.status, 200);
    assert.equal(state.json().phase, 'idle');
    assert.equal(state.headers['cache-control'], 'no-store');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await controller.stop();
  }
});

test('내 도메인: 터널 토큰은 설정 폴더의 0600 파일에만 — 응답·상태·기록·자식 명령줄·환경에 나오지 않는다', async () => {
  const paths = dataPaths(tempDir());
  const fake = fakeSpawn();
  const out = [];
  const controller = new SetupController({
    paths, startServerFn: startServer, spawnFn: fake.spawnFn, out: (l) => out.push(l), baseEnv: { PATH: process.env.PATH, TUNNEL_TOKEN: 'leaked-from-env' },
    cloudflaredFn: async () => ({ path: '/x/cloudflared', version: '2026.12.0', downloaded: false }),
  });
  const server = await setupServer(controller);
  const port = server.address().port;
  const collabPort = await freePort();
  const headers = { [SETUP_KEY_HEADER]: KEY, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` };
  try {
    // 대시보드의 설치 명령을 통째로 붙여 넣는다
    const res = await request(port, { method: 'POST', path: '/setup/api/apply', headers, body: JSON.stringify({ mode: 'domain', port: collabPort, domain: 'collab.example.com', token: `cloudflared.exe service install ${FAKE_TOKEN}` }) });
    assert.equal(res.status, 202, res.text);
    assert.ok(!res.text.includes(FAKE_TOKEN));
    await controller.settled();
    const state = await request(port, { path: '/setup/api/state', headers });
    const s = state.json();
    assert.equal(s.phase, 'running', s.message);
    assert.equal(s.hasTunnelToken, true);
    assert.equal(s.addresses[0].url, 'https://collab.example.com/');
    assert.ok(!state.text.includes(FAKE_TOKEN), '상태 응답');
    assert.ok(s.log.some((l) => l.includes('token=[가림]')), '섞여 들어온 토큰은 가린다');
    assert.ok(!out.join('\n').includes(FAKE_TOKEN), '기록');
    assert.equal(readFileSync(paths.tunnelToken, 'utf8'), FAKE_TOKEN, '토큰만 골라 저장');
    if (process.platform !== 'win32') assert.equal(statSync(paths.tunnelToken).mode & 0o777, 0o600);
    const { args, opts } = fake.calls[0];
    assert.ok(!args.join(' ').includes(FAKE_TOKEN), '명령줄에 싣지 않는다(--token-file)');
    assert.deepEqual(args.slice(-3), ['run', '--token-file', paths.tunnelToken]);
    assert.ok(!('TUNNEL_TOKEN' in opts.env), 'TUNNEL_* 환경 변수는 넘기지 않는다');
    // 토큰 없이 다시 고르면 저장한 것을 쓴다, 틀린 토큰은 넣은 값을 싣지 않고 거절
    const again = await request(port, { method: 'POST', path: '/setup/api/apply', headers, body: JSON.stringify({ mode: 'domain', port: collabPort, domain: 'collab.example.com' }) });
    assert.equal(again.status, 202);
    await controller.settled();
    const wrong = await request(port, { method: 'POST', path: '/setup/api/apply', headers, body: JSON.stringify({ mode: 'domain', domain: 'collab.example.com', token: 'my-secret-typo-value' }) });
    assert.equal(wrong.status, 400);
    assert.ok(!wrong.text.includes('my-secret-typo-value'));
    assert.equal(readFileSync(paths.tunnelToken, 'utf8'), FAKE_TOKEN, '틀린 값으로 덮지 않는다');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await controller.stop();
  }
});

test('나만 쓰기(설정 화면으로): 127.0.0.1 에서 인증 없이 뜨고 편집기 주소는 ?collab, 다시 고르면 서버를 바꿔 띄운다', async () => {
  const paths = dataPaths(tempDir());
  const staticDir = tempDir();
  const controller = new SetupController({ paths, staticDir, startServerFn: startServer, out: () => {}, baseEnv: {} });
  const port = await freePort();
  try {
    controller.apply({ mode: 'local', port });
    await controller.settled();
    const s = controller.state();
    assert.equal(s.phase, 'running', s.message);
    assert.deepEqual(s.addresses, [{ url: `http://127.0.0.1:${port}/?collab`, upload: `http://127.0.0.1:${port}/upload` }]);
    assert.equal(s.adminExpiresAt, null);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).auth, 'none');
    const port2 = await freePort();
    controller.apply({ mode: 'local', port: port2 });
    await controller.settled();
    assert.equal(controller.state().addresses[0].url, `http://127.0.0.1:${port2}/?collab`);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), '앞 서버는 껐다');
    // 포트를 다른 프로그램이 쓰면 까닭을 보인다
    const blocker = http.createServer();
    const port3 = await freePort();
    await new Promise((resolve) => blocker.listen(port3, '127.0.0.1', resolve));
    controller.apply({ mode: 'local', port: port3 });
    await controller.settled();
    await new Promise((resolve) => blocker.close(resolve));
    assert.equal(controller.state().phase, 'failed');
    assert.match(controller.state().message, new RegExp(`포트 ${port3} 을\\(를\\) 다른 프로그램이 쓰고 있습니다`));
  } finally {
    await controller.stop();
  }
});
