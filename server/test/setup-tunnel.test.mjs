// 12단계 T2 터널(cloudflared): 출력에서 빠른 터널 주소 읽기, 릴리스 자산 고르기, 체크섬 확인(릴리스 본문·GitHub digest, macOS .tgz 는
// 풀어낸 실행 파일), 가짜 자식 프로세스로 외부 연결 방식을 끝까지(터널 주소 → 운영 꼴 서버의 출처 목록 → 관리자 링크로 방 만들기).
// 네트워크와 실제 cloudflared 는 쓰지 않는다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { startServer } from '../server.mjs';
import {
  Tunnel, cloudflaredAsset, ensureCloudflared, isRegisteredLine, namedTunnelArgs, parseChecksums, parseQuickTunnelUrl, quickTunnelArgs, tarEntry,
} from '../setup/cloudflared.mjs';
import { dataPaths } from '../setup/config.mjs';
import { SetupController } from '../setup/controller.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-tunnel-')); dirs.push(d); return d; };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));

/** cloudflared 2026.12 의 빠른 터널 출력(시각만 바꿈) */
const QUICK_LINES = (url) => [
  '2026-12-16T00:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out.',
  '2026-12-16T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
  '2026-12-16T00:00:01Z INF +--------------------------------------------------------------------------------------------+',
  '2026-12-16T00:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
  `2026-12-16T00:00:01Z INF |  ${url}                                     |`,
  '2026-12-16T00:00:01Z INF +--------------------------------------------------------------------------------------------+',
  '2026-12-16T00:00:01Z INF Version 2026.12.0',
  '2026-12-16T00:00:02Z INF Registered tunnel connection connIndex=0 connection=00000000-0000-0000-0000-000000000000 event=0 ip=198.51.100.1 location=test01 protocol=quic',
];

test('parseQuickTunnelUrl: 상자 안의 주소를 읽고, 요청에 쓰는 api.trycloudflare.com 과 다른 도메인은 버린다', () => {
  assert.equal(parseQuickTunnelUrl(QUICK_LINES('https://river-paper-lamp-ocean.trycloudflare.com')[4]), 'https://river-paper-lamp-ocean.trycloudflare.com');
  assert.equal(parseQuickTunnelUrl('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: timeout'), null);
  assert.equal(parseQuickTunnelUrl('INF Requesting new quick Tunnel on trycloudflare.com...'), null);
  assert.equal(parseQuickTunnelUrl('see https://evil.trycloudflare.com.example.net/'), null);
  assert.equal(parseQuickTunnelUrl('see https://ABC-def.trycloudflare.com'), 'https://abc-def.trycloudflare.com');
  assert.ok(isRegisteredLine(QUICK_LINES('x').at(-1)));
  assert.ok(!isRegisteredLine('INF Unregistered tunnel connection connIndex=0'.replace('Unregistered', 'Lost')));
});

test('quickTunnelArgs·namedTunnelArgs: 사용자 설정을 읽지 않고, 스스로 판을 올리지 않으며, 토큰은 파일로만', () => {
  assert.deepEqual(quickTunnelArgs({ port: 8787, configFile: '/d/bin/c.yml' }), ['tunnel', '--config', '/d/bin/c.yml', '--no-autoupdate', '--url', 'http://127.0.0.1:8787']);
  assert.deepEqual(namedTunnelArgs({ tokenFile: '/d/secrets/t', configFile: '/d/bin/c.yml' }), ['tunnel', '--config', '/d/bin/c.yml', '--no-autoupdate', 'run', '--token-file', '/d/secrets/t']);
});

test('cloudflaredAsset: 운영체제·아키텍처마다 공식 자산 이름', () => {
  assert.deepEqual(cloudflaredAsset('win32', 'x64'), { name: 'cloudflared-windows-amd64.exe', archive: null });
  assert.deepEqual(cloudflaredAsset('win32', 'arm64'), { name: 'cloudflared-windows-amd64.exe', archive: null });
  assert.deepEqual(cloudflaredAsset('darwin', 'arm64'), { name: 'cloudflared-darwin-arm64.tgz', archive: 'tgz' });
  assert.deepEqual(cloudflaredAsset('darwin', 'x64'), { name: 'cloudflared-darwin-amd64.tgz', archive: 'tgz' });
  assert.deepEqual(cloudflaredAsset('linux', 'x64'), { name: 'cloudflared-linux-amd64', archive: null });
  assert.deepEqual(cloudflaredAsset('linux', 'arm64'), { name: 'cloudflared-linux-arm64', archive: null });
  assert.throws(() => cloudflaredAsset('freebsd', 'x64'), /맞는 cloudflared 가 없습니다/);
});

test('parseChecksums: 릴리스 본문의 "이름: sha256" 줄', () => {
  const body = ' \n### SHA256 Checksums:\n```\ncloudflared-darwin-arm64.tgz: 95B34A85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc\ncloudflared-linux-amd64: 55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef\nnot a line\n```';
  const m = parseChecksums(body);
  assert.equal(m.size, 2);
  assert.equal(m.get('cloudflared-darwin-arm64.tgz'), '95b34a85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc');
});

/** ustar 묶음 하나(시험용) */
function tarOf(entries) {
  const parts = [];
  for (const [name, data, type = '0'] of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000755\0', 100);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\0', 257);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

test('tarEntry: 이름이 맞는 보통 파일을 꺼낸다(GNU 긴 이름도)', () => {
  const bin = Buffer.from('#!fake cloudflared\n'.repeat(40));
  assert.deepEqual(tarEntry(tarOf([['README', Buffer.from('x')], ['cloudflared', bin]]), 'cloudflared'), bin);
  const long = `${'d/'.repeat(60)}cloudflared`;
  assert.deepEqual(tarEntry(tarOf([['././@LongLink', Buffer.from(`${long}\0`), 'L'], ['short', bin]]), 'cloudflared'), bin);
  assert.equal(tarEntry(tarOf([['other', bin]]), 'cloudflared'), null);
});

/** 가짜 GitHub(릴리스 API + 내려받기). 바꿔 끼울 값을 받는다 */
function fakeGithub({ assetName, assetBytes, bodySha, digest = `sha256:${sha(assetBytes)}`, url }) {
  const calls = [];
  const fetchFn = async (target) => {
    calls.push(String(target));
    if (String(target).startsWith('https://api.github.com/')) {
      return new Response(JSON.stringify({
        tag_name: '2026.12.0',
        body: `### SHA256 Checksums:\n\`\`\`\n${assetName}: ${bodySha}\n\`\`\``,
        assets: [{ name: assetName, digest, browser_download_url: url ?? `https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/${assetName}` }],
      }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(assetBytes, { headers: { 'content-length': String(assetBytes.length) } });
  };
  return { fetchFn, calls };
}

test('ensureCloudflared: 실행 파일 그대로인 자산(Linux·Windows)은 받은 바이트의 해시가 릴리스 본문·digest 와 같아야 쓴다', async () => {
  const bin = Buffer.from('fake linux cloudflared');
  const binDir = path.join(tempDir(), 'bin');
  const progress = [];
  const gh = fakeGithub({ assetName: 'cloudflared-linux-amd64', assetBytes: bin, bodySha: sha(bin) });
  const got = await ensureCloudflared({ binDir, platform: 'linux', arch: 'x64', fetchFn: gh.fetchFn, onProgress: (p) => progress.push(p) });
  assert.deepEqual(got, { path: path.join(binDir, 'cloudflared'), version: '2026.12.0', downloaded: true });
  assert.deepEqual(readFileSync(got.path), bin);
  assert.equal(progress.at(-1).received, bin.length);
  // 다시 부르면 받지 않는다(곁에 적은 해시와 같으면)
  const again = await ensureCloudflared({ binDir, platform: 'linux', arch: 'x64', fetchFn: async () => assert.fail('받지 않는다') });
  assert.equal(again.downloaded, false);
  const win = await ensureCloudflared({ binDir: path.join(tempDir(), 'bin'), platform: 'win32', arch: 'x64', fetchFn: fakeGithub({ assetName: 'cloudflared-windows-amd64.exe', assetBytes: bin, bodySha: sha(bin) }).fetchFn });
  assert.equal(path.basename(win.path), 'cloudflared.exe');
});

test('ensureCloudflared: macOS .tgz 는 digest 로 묶음을, 릴리스 본문으로 풀어낸 실행 파일을 본다', async () => {
  const bin = Buffer.from('fake darwin cloudflared\n'.repeat(100));
  const tgz = gzipSync(tarOf([['cloudflared', bin]]));
  const binDir = path.join(tempDir(), 'bin');
  const got = await ensureCloudflared({ binDir, platform: 'darwin', arch: 'arm64', fetchFn: fakeGithub({ assetName: 'cloudflared-darwin-arm64.tgz', assetBytes: tgz, bodySha: sha(bin) }).fetchFn });
  assert.deepEqual(readFileSync(got.path), bin);
  assert.equal(JSON.parse(readFileSync(path.join(binDir, 'cloudflared.json'), 'utf8')).sha256, sha(bin));
});

test('ensureCloudflared: 체크섬이 다르거나 없거나, 공식 주소가 아니면 쓰지 않는다', async () => {
  const bin = Buffer.from('fake');
  const cases = [
    ['본문 해시가 다름', { bodySha: sha(Buffer.from('other')) }, /릴리스에 적힌 것과 달라/],
    ['digest 가 다름', { bodySha: sha(bin), digest: `sha256:${sha(Buffer.from('other'))}` }, /GitHub 의 것과 달라/],
    ['본문에 체크섬이 없음', { bodySha: 'not-a-hash' }, /체크섬이 없어/],
    ['공식 주소가 아님', { bodySha: sha(bin), url: 'https://example.com/cloudflared-linux-amd64' }, /이 없습니다/],
  ];
  for (const [label, over, pattern] of cases) {
    const binDir = path.join(tempDir(), 'bin');
    await assert.rejects(ensureCloudflared({ binDir, platform: 'linux', arch: 'x64', fetchFn: fakeGithub({ assetName: 'cloudflared-linux-amd64', assetBytes: bin, ...over }).fetchFn }), pattern, label);
    assert.ok(!existsSync(path.join(binDir, 'cloudflared')), `${label}: 파일을 남기지 않는다`);
  }
  const tgz = gzipSync(tarOf([['cloudflared', bin]]));
  await assert.rejects(ensureCloudflared({ binDir: path.join(tempDir(), 'bin'), platform: 'darwin', arch: 'arm64', fetchFn: fakeGithub({ assetName: 'cloudflared-darwin-arm64.tgz', assetBytes: tgz, bodySha: sha(Buffer.from('x')) }).fetchFn }), /릴리스에 적힌 것과 달라/);
});

/** 가짜 cloudflared 자식 프로세스. script(child, args) 가 출력을 흉내 낸다 */
function fakeSpawn(script) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = (signal) => {
      if (child.killed) return true;
      child.killed = true;
      setImmediate(() => { child.emit('exit', null, signal); child.emit('close', null, signal); });
      return true;
    };
    calls.push({ bin, args, opts, child });
    setImmediate(() => script(child, args));
    return child;
  };
  return { spawnFn, calls };
}
const say = (child, lines) => { for (const l of lines) child.stderr.write(`${l}\n`); };

test('Tunnel: 주소와 연결을 기다리고, 먼저 끝나면 마지막 오류 줄을 까닭으로 던진다', async () => {
  const url = 'https://sample-words-for-test.trycloudflare.com';
  const ok = fakeSpawn((child) => say(child, QUICK_LINES(url)));
  const t = new Tunnel({ bin: '/x/cloudflared', args: ['tunnel'], spawnFn: ok.spawnFn }).start();
  assert.equal(await t.waitFor('url'), url);
  assert.equal(await t.waitFor('connected'), true);
  await t.stop();
  assert.ok(ok.calls[0].child.killed);

  const bad = fakeSpawn((child) => {
    say(child, ['2026-12-16T00:00:00Z ERR failed to request quick Tunnel: 429 Too Many Requests']);
    setImmediate(() => child.emit('close', 1, null));
  });
  const t2 = new Tunnel({ bin: '/x/cloudflared', args: [], spawnFn: bad.spawnFn }).start();
  await assert.rejects(t2.waitFor('url'), /failed to request quick Tunnel: 429/);

  const silent = fakeSpawn(() => {});
  const t3 = new Tunnel({ bin: '/x/cloudflared', args: [], spawnFn: silent.spawnFn }).start();
  await assert.rejects(t3.waitFor('url', { timeoutMs: 50 }), /주소를 받지 못했습니다/);
  await t3.stop();
});

/** 빈 포트 하나 */
const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('외부 연결(가짜 cloudflared): 터널 주소가 출처 목록·들어갈 주소가 되고, 관리자 링크의 토큰으로 방을 만든다', async () => {
  const url = 'https://sample-words-for-test.trycloudflare.com';
  const fake = fakeSpawn((child) => say(child, QUICK_LINES(url)));
  const paths = dataPaths(tempDir());
  const out = [];
  let options = null;
  const controller = new SetupController({
    paths, startServerFn: (o) => { options = o; return startServer(o); }, spawnFn: fake.spawnFn, out: (l) => out.push(l), baseEnv: {},
    cloudflaredFn: async ({ binDir }) => ({ path: path.join(binDir, 'cloudflared'), version: '2026.12.0', downloaded: true }),
  });
  const port = await freePort();
  controller.apply({ mode: 'quick', port });
  await controller.settled();
  try {
    const s = controller.state();
    assert.equal(s.phase, 'running', s.message);
    assert.equal(s.mode, 'quick');
    assert.equal(s.tunnelVersion, '2026.12.0');
    assert.equal(s.addresses.length, 1);
    assert.equal(s.addresses[0].url, `${url}/`);
    assert.match(s.addresses[0].upload, new RegExp(`^${url.replace(/\./g, '\\.')}/upload#token=[\\w-]+\\.[\\w-]+\\.[\\w-]+$`));
    assert.deepEqual(fake.calls[0].args, quickTunnelArgs({ port, configFile: paths.tunnelConfig }));
    assert.ok(existsSync(paths.tunnelConfig), '빈 설정 파일을 둔다');
    assert.deepEqual(options.allowedOrigins, [url]);
    assert.equal(options.limits.trustProxy, 1);
    assert.equal(options.host, '127.0.0.1');
    // 터널이 넘겨주는 꼴(같은 Host, 프록시 머리)로 방을 만든다 — 만들기 토큰은 방 만들기에만
    const token = s.addresses[0].upload.split('#token=')[1];
    const headers = { authorization: `Bearer ${token}`, origin: url, 'x-forwarded-for': '203.0.113.9' };
    const created = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: RAW, headers });
    const body = await created.json();
    assert.equal(created.status, 201, JSON.stringify(body));
    assert.ok(body.invite?.edit, '초대 링크를 만든다(COLLAB_INVITES=on)');
    const evil = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: RAW, headers: { ...headers, origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    const join = await fetch(`http://127.0.0.1:${port}/rooms/${encodeURIComponent(body.room)}/document`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(join.status, 403, '만들기 토큰(room *)으로는 방 문서를 받지 못한다');
    // 터널이 끊기면 실패와 까닭
    fake.calls[0].child.stderr.write('2026-12-16T00:10:00Z ERR no more connections active and exiting\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    fake.calls[0].child.emit('close', 1, null);
    await new Promise((resolve) => setImmediate(resolve));
    const dropped = controller.state();
    assert.equal(dropped.phase, 'failed');
    assert.match(dropped.message, /터널이 끊겼습니다: no more connections active/);
  } finally {
    await controller.stop();
  }
  assert.equal(controller.state().phase, 'stopped');
});

test('외부 연결: cloudflared 가 주소 없이 끝나면 실패와 까닭, 서버는 띄우지 않는다', async () => {
  const fake = fakeSpawn((child) => {
    say(child, ['2026-12-16T00:00:00Z ERR failed to request quick Tunnel: 429 Too Many Requests']);
    setImmediate(() => child.emit('close', 1, null));
  });
  let started = 0;
  const controller = new SetupController({
    paths: dataPaths(tempDir()), startServerFn: () => { started++; throw new Error('부르지 않는다'); }, spawnFn: fake.spawnFn, out: () => {}, baseEnv: {},
    cloudflaredFn: async () => ({ path: '/x/cloudflared', version: '2026.12.0', downloaded: false }),
  });
  controller.apply({ mode: 'quick', port: await freePort() });
  await controller.settled();
  const s = controller.state();
  assert.equal(s.phase, 'failed');
  assert.match(s.message, /^터널을 열지 못했습니다: failed to request quick Tunnel: 429/);
  assert.equal(started, 0);
  assert.deepEqual(s.addresses, []);
});

test('외부 연결: cloudflared 를 받지 못하면 실패와 까닭', async () => {
  const controller = new SetupController({
    paths: dataPaths(tempDir()), startServerFn: startServer, out: () => {}, baseEnv: {},
    cloudflaredFn: async () => { throw new Error('받은 cloudflared 의 체크섬이 릴리스에 적힌 것과 달라 쓰지 않았습니다'); },
  });
  controller.apply({ mode: 'quick', port: await freePort() });
  await controller.settled();
  assert.equal(controller.state().phase, 'failed');
  assert.match(controller.state().message, /터널 프로그램\(cloudflared\)을 마련하지 못했습니다: 받은 cloudflared 의 체크섬이/);
});
