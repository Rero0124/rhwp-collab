// 12단계 T2 설정 화면: 고른 방식(넷) → 서버 설정(환경 변수 꼴) → startServer 옵션 매핑, 운영 꼴 검사 통과, 입력 다듬기
// (포트·도메인·터널 토큰), 내부망 주소의 차례, 브라우저 여는 명령. 운영 꼴 서버를 실제로 띄운다(정본 — build-wasm.sh 가 먼저다).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { startServer } from '../server.mjs';
import { checkProfile } from '../profile.mjs';
import {
  DEFAULT_PORT, RETENTION_DAYS, SetupInputError, dataPaths, ensureSecrets, extractTunnelToken, modeOrigins, normalizeConfig,
  normalizeDomain, optionsFromEnv, readConfig, serverEnv, writeConfig,
} from '../setup/config.mjs';
import { ensureLanCert } from '../setup/cert.mjs';
import { lanAddresses, lanNames } from '../setup/lan.mjs';
import { browserCommand } from '../setup/browser.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempPaths = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-setup-')); dirs.push(d); return dataPaths(d); };
/** 시험용 가짜 터널 토큰(실제 계정·터널이 아니다) — base64 로 된 {a, t, s} */
const FAKE_TOKEN = Buffer.from(JSON.stringify({ a: 'test-account', t: '00000000-0000-4000-8000-000000000000', s: 'dGVzdC1zZWNyZXQtbm90LXJlYWw=' })).toString('base64');
const QUICK = 'https://sample-words-for-test.trycloudflare.com';

test('serverEnv: 나만 쓰기는 127.0.0.1·인증 없음·개발 꼴, 저장소·TLS 없음', () => {
  const paths = tempPaths();
  const env = serverEnv({ mode: 'local', port: 8787 }, { paths, staticDir: '/pkg/target/studio' });
  assert.deepEqual(env, { HOST: '127.0.0.1', PORT: '8787', COLLAB_STATIC_DIR: '/pkg/target/studio', COLLAB_PROFILE: 'development', COLLAB_AUTH: 'none' });
});

test('serverEnv: 내부 연결·외부 연결·내 도메인은 운영 꼴 — 비밀값은 파일 경로로만, 출처 목록은 보여 줄 주소', () => {
  const paths = tempPaths();
  const common = {
    PORT: '8787', COLLAB_PROFILE: 'production', COLLAB_AUTH: 'hs256', COLLAB_AUTH_SECRET_FILE: paths.authSecret, COLLAB_ADMIN_KEY_FILE: paths.adminKey,
    COLLAB_EMBED_ORIGINS: 'none', COLLAB_INVITES: 'on', COLLAB_CSP: 'recommended', COLLAB_DATA_DIR: paths.rooms, COLLAB_RETENTION_DAYS: String(RETENTION_DAYS),
  };
  const lan = serverEnv({ mode: 'lan', port: 8787 }, { paths, lanIps: ['192.168.0.10', '10.0.0.5'] });
  assert.deepEqual(lan, {
    HOST: '0.0.0.0', ...common, COLLAB_ALLOWED_ORIGINS: 'https://192.168.0.10:8787,https://10.0.0.5:8787', COLLAB_TLS_CERT: paths.tlsCert, COLLAB_TLS_KEY: paths.tlsKey,
  });
  const quick = serverEnv({ mode: 'quick', port: 8787 }, { paths, tunnelUrl: QUICK });
  assert.deepEqual(quick, { HOST: '127.0.0.1', ...common, COLLAB_ALLOWED_ORIGINS: QUICK, COLLAB_TRUST_PROXY: '1' });
  const domain = serverEnv({ mode: 'domain', port: 8787, domain: 'collab.example.com' }, { paths });
  assert.deepEqual(domain, { HOST: '127.0.0.1', ...common, COLLAB_ALLOWED_ORIGINS: 'https://collab.example.com', COLLAB_TRUST_PROXY: '1' });
  assert.equal(RETENTION_DAYS, 30);
  // 주소가 없으면 띄우지 않는다
  assert.throws(() => serverEnv({ mode: 'lan', port: 8787 }, { paths, lanIps: [] }), /내부망 주소가 없습니다/);
  assert.throws(() => serverEnv({ mode: 'quick', port: 8787 }, { paths }), /터널 주소/);
  assert.deepEqual(modeOrigins({ mode: 'local', port: 9000 }), ['http://127.0.0.1:9000']);
});

/** 방식마다 실제로 띄워 본다 — 운영 꼴은 경고·오류 없이 떠야 한다 */
async function startFor(config, ctx, { hostOverride } = {}) {
  const lines = [];
  const env = serverEnv(config, ctx);
  // 프로세스 환경에 COLLAB_DEMO 가 있어도 데모 꼴로 뜨지 않는다
  const options = optionsFromEnv(env, { log: (m) => lines.push(String(m)), baseEnv: { COLLAB_DEMO: '1' } });
  const server = startServer({ ...options, ...(hostOverride ? { host: hostOverride } : {}), port: 0 });
  await server.ready;
  return { server, options, lines };
}

test('optionsFromEnv + startServer: 나만 쓰기는 개발 꼴·인증 none 으로 뜬다', async () => {
  const paths = tempPaths();
  const { server, options } = await startFor({ mode: 'local', port: 8787 }, { paths });
  try {
    assert.equal(options.host, '127.0.0.1');
    assert.equal(server.profile, 'development');
    assert.equal(server.authMode, 'none');
    assert.equal(options.store, null);
    assert.equal(options.adminKey, null);
    assert.equal(options.tls, null);
    const health = await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json();
    assert.equal(health.auth, 'none');
  } finally { await server.close(); }
});

for (const mode of ['lan', 'quick', 'domain']) {
  test(`운영 꼴 검사 통과: ${mode} — checkProfile 오류·경고 없음, 서버가 경고 줄 없이 뜬다`, async () => {
    const paths = tempPaths();
    ensureSecrets(paths);
    const ctx = { paths, lanIps: ['127.0.0.1'], tunnelUrl: QUICK };
    const config = { mode, port: 8787, domain: 'collab.example.com' };
    if (mode === 'lan') ensureLanCert({ certFile: paths.tlsCert, keyFile: paths.tlsKey }, { ips: ['127.0.0.1'], dnsNames: ['localhost'] });
    // 시험에서는 루프백에만 붙인다(내부 연결의 0.0.0.0 은 위 매핑 시험이 본다)
    const { server, options, lines } = await startFor(config, ctx, { hostOverride: '127.0.0.1' });
    try {
      const { errors, warnings } = checkProfile({
        profile: options.profile, auth: options.auth, allowedOrigins: options.allowedOrigins, roundtripMode: 'block', canonical: true, pkg: undefined,
        authRecheckSec: 300, invites: options.invites, allowEncrypted: false, host: options.host, stored: Boolean(options.store),
        retentionDays: options.retentionDays, logIdsMode: options.logIds.mode, embedOrigins: options.embedOrigins, hasRoundtripCheck: () => true,
      });
      assert.deepEqual(errors, []);
      assert.deepEqual(warnings, []);
      assert.equal(server.profile, 'production');
      assert.equal(server.authMode, 'hs256');
      assert.equal(options.auth.strict, true);
      assert.equal(options.auth.wildcardRoom, 'create');
      assert.ok(Buffer.isBuffer(options.adminKey) && options.adminKey.length >= 32);
      assert.equal(options.invites, 'on');
      assert.equal(options.csp, 'recommended');
      assert.deepEqual(options.embedOrigins, ['none']);
      assert.equal(options.retentionDays, RETENTION_DAYS);
      assert.equal(options.store.root, paths.rooms);
      assert.equal(options.logIds.mode, 'hash');
      assert.equal(options.limits.trustProxy, mode === 'lan' ? 0 : 1);
      assert.equal(options.demo, null, '데모 꼴이 아니다');
      assert.ok(!lines.some((l) => /^경고/.test(l) || /시작하지 않음/.test(l)), lines.join('\n'));
      assert.ok(!lines.some((l) => l.includes('관리 API 꺼짐')), '관리 키가 있다');
      // 응답이 운영 꼴인지
      const url = `${server.secure ? 'https' : 'http'}://127.0.0.1:${server.port}/healthz`;
      const body = server.secure
        ? await new Promise((resolve, reject) => https.get(url, { ca: options.tls.cert }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(JSON.parse(d))); }).on('error', reject))
        : await (await fetch(url)).json();
      assert.equal(body.auth, 'hs256');
      assert.equal(body.editorStart, 'off');
      assert.equal(server.secure, mode === 'lan');
    } finally { await server.close(); }
  });
}

test('ensureSecrets: 처음에 만들고(0600) 다시 부르면 그대로, 서명 키와 관리 키는 다르다', { skip: process.platform === 'win32' && 'POSIX 권한' }, () => {
  const paths = tempPaths();
  const a = ensureSecrets(paths);
  const b = ensureSecrets(paths);
  assert.deepEqual(a, b);
  assert.notEqual(a.authSecret, a.adminKey);
  assert.ok(Buffer.byteLength(a.authSecret) >= 32 && Buffer.byteLength(a.adminKey) >= 32);
  for (const f of [paths.authSecret, paths.adminKey]) assert.equal(statSync(f).mode & 0o777, 0o600, f);
});

test('normalizeConfig: 방식·포트를 확인하고 앞 설정의 포트·도메인을 잇는다', () => {
  assert.deepEqual(normalizeConfig({ mode: 'local' }), { mode: 'local', port: DEFAULT_PORT });
  assert.deepEqual(normalizeConfig({ mode: 'lan', port: '9443' }), { mode: 'lan', port: 9443 });
  assert.deepEqual(normalizeConfig({ mode: 'quick' }, { mode: 'lan', port: 9443 }), { mode: 'quick', port: 9443 });
  assert.deepEqual(normalizeConfig({ mode: 'domain', domain: 'https://Collab.Example.com/' }), { mode: 'domain', port: DEFAULT_PORT, domain: 'collab.example.com' });
  // 다른 방식으로 바꿔도 도메인은 기억한다
  assert.deepEqual(normalizeConfig({ mode: 'local' }, { mode: 'domain', port: 8787, domain: 'collab.example.com' }), { mode: 'local', port: 8787, domain: 'collab.example.com' });
  for (const bad of [{}, { mode: 'all' }, { mode: 'local', port: 80 }, { mode: 'local', port: 70000 }, { mode: 'local', port: 'x' }, { mode: 'domain' }]) {
    assert.throws(() => normalizeConfig(bad), SetupInputError, JSON.stringify(bad));
  }
});

test('normalizeDomain: 호스트 이름만 받는다', () => {
  assert.equal(normalizeDomain(' collab.example.com '), 'collab.example.com');
  assert.equal(normalizeDomain('https://collab.example.com'), 'collab.example.com');
  assert.equal(normalizeDomain('문서.예시.한국'), new URL('https://문서.예시.한국').hostname);
  for (const bad of ['', 'localhost', 'collab.example.com:8443', 'https://collab.example.com/path', '192.168.0.1', 'a b.com', 'x.trycloudflare.com', 'ftp://x.example.com', 'https://u:p@x.example.com']) {
    assert.throws(() => normalizeDomain(bad), SetupInputError, bad);
  }
});

test('extractTunnelToken: 토큰이나 설치 명령 전체에서 토큰만 고른다, 아니면 넣은 값을 싣지 않고 거절', () => {
  assert.equal(extractTunnelToken(FAKE_TOKEN), FAKE_TOKEN);
  assert.equal(extractTunnelToken(`cloudflared.exe service install ${FAKE_TOKEN}`), FAKE_TOKEN);
  assert.equal(extractTunnelToken(`sudo cloudflared service install ${FAKE_TOKEN}\n`), FAKE_TOKEN);
  const notToken = Buffer.from(JSON.stringify({ hello: 'x' })).toString('base64');
  for (const bad of ['', 'abc', notToken, 'eyJ!!!']) {
    try {
      extractTunnelToken(bad);
      assert.fail(`받으면 안 된다: ${bad}`);
    } catch (error) {
      assert.ok(error instanceof SetupInputError);
      if (bad) assert.ok(!error.message.includes(bad), '거절하는 말에 넣은 값을 싣지 않는다');
    }
  }
});

test('readConfig·writeConfig: 저장한 설정을 다시 읽고, 망가진 파일은 처음으로 본다', () => {
  const paths = tempPaths();
  assert.equal(readConfig(paths), null);
  writeConfig(paths, { mode: 'lan', port: 9443 });
  assert.deepEqual(readConfig(paths), { mode: 'lan', port: 9443 });
  writeConfig(paths, { mode: 'nope' });
  assert.equal(readConfig(paths), null);
});

test('lanAddresses: 루프백·링크 로컬을 빼고 기본 경로 → 사설망 → 그 밖 → 가상 망 차례', () => {
  const ifaces = {
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    bridge100: [{ family: 'IPv4', address: '192.168.64.1', internal: false }],
    utun4: [{ family: 'IPv4', address: '100.100.1.2', internal: false }],
    en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '192.168.0.10', internal: false }],
    en5: [{ family: 'IPv4', address: '169.254.3.4', internal: false }],
    eth1: [{ family: 'IPv4', address: '203.0.113.7', internal: false }],
    Ethernet: [{ family: 4, address: '10.1.2.3', internal: false }],
  };
  assert.deepEqual(lanAddresses(ifaces, null), ['192.168.0.10', '10.1.2.3', '203.0.113.7', '192.168.64.1', '100.100.1.2']);
  assert.deepEqual(lanAddresses(ifaces, '10.1.2.3'), ['10.1.2.3', '192.168.0.10', '203.0.113.7', '192.168.64.1', '100.100.1.2']);
  assert.deepEqual(lanNames('Test-PC'), ['test-pc', 'test-pc.local', 'localhost']);
  assert.deepEqual(lanNames('test-pc.local'), ['test-pc.local', 'localhost']);
  assert.deepEqual(lanNames('교무실-PC'), ['localhost'], 'ASCII 가 아닌 이름은 인증서에 넣지 않는다');
});

test('browserCommand: 운영체제마다 기본 브라우저를 여는 명령, 설정 화면 주소가 아니면 열지 않는다', () => {
  const url = 'http://127.0.0.1:8790/setup#key=AbC_-123';
  assert.deepEqual(browserCommand(url, 'darwin'), { command: 'open', args: [url], options: {} });
  assert.deepEqual(browserCommand(url, 'linux'), { command: 'xdg-open', args: [url], options: {} });
  const win = browserCommand(url, 'win32');
  assert.equal(win.command, 'cmd.exe');
  assert.equal(win.args.at(-1), `start "" "${url}"`);
  for (const bad of ['http://evil.example/setup', 'http://127.0.0.1:8790/setup#key=a&calc', 'http://127.0.0.1:8790/setup#key="x"', 'file:///etc/passwd']) {
    assert.throws(() => browserCommand(bad, 'win32'), /열 수 없는 주소/, bad);
  }
});
