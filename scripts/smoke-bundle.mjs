#!/usr/bin/env node
// 풀어 놓은 배포 꾸러미가 이 운영체제에서 도는가(12단계 T1 — release.yml 이 운영체제마다 돌린다).
//
//   <꾸러미>/node/node(.exe) scripts/smoke-bundle.mjs <꾸러미 폴더>
//
// 꾸러미의 node 로 돌린다(그 node 가 이 운영체제에서 뜨는지도 본다). 확인하는 것:
//   - 시작 파일이 있고 꾸러미의 node 로 server/start.mjs 를 부른다. 맥·리눅스는 시작 파일과 node 에 실행 권한이 있다
//   - 꾸러미의 server/server.mjs 를 편집기와 함께 띄우면(루프백, 개발 꼴) /healthz·편집기(/)·WASM 이 나오고, 꾸러미의 견본
//     문서로 방을 만들어(정본 워커 = 꾸러미의 WASM + TypeScript 엔진) 문서를 다시 받을 수 있다
//   - server/start.mjs(12단계 T2)가 있으면: 시작 파일을 그대로(다른 폴더에서, Windows 는 cmd 로) 실행해 설정 화면이 뜨고, 설정
//     화면의 API 로 "나만 쓰기"를 고르면 편집기가 열린다(브라우저는 열지 않고 설정 폴더는 임시 폴더 — --no-browser --data)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? '');
let out = ''; // 서버 출력(실패하면 함께 보인다)
const fail = (message) => { console.error(`smoke-bundle: 실패 — ${message}${out ? `\n서버 출력:\n${out}` : ''}`); process.exit(1); };
const ok = (message) => console.log(`smoke-bundle: ${message}`);

const info = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
const windows = info.target.startsWith('windows');
if (windows !== (process.platform === 'win32')) fail(`${info.target} 꾸러미를 ${process.platform} 에서 돌렸다`);
const node = path.join(dir, 'node', windows ? 'node.exe' : 'node');
const same = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
if (!existsSync(node) || !same(realpathSync(process.execPath), realpathSync(node))) fail(`꾸러미의 node 로 돌린다: ${node} (지금 ${process.execPath})`);
ok(`${info.name} ${info.version} ${info.target}, Node.js ${process.version}`);

// 시작 파일
const startFile = { 'windows-x64': 'start.bat', 'macos-arm64': 'start.command', 'linux-x64': 'start.sh' }[info.target];
if (!startFile) fail(`모르는 대상 ${info.target}`);
const start = readFileSync(path.join(dir, startFile), 'utf8');
const calls = windows ? /"%~dp0node\\node\.exe" "%~dp0server\\start\.mjs"/ : /\.\/node\/node server\/start\.mjs/;
if (!calls.test(start)) fail(`${startFile} 가 꾸러미의 node 로 server/start.mjs 를 부르지 않는다`);
if (windows && /[^\x00-\x7f]/.test(start)) fail(`${startFile} 에 ASCII 가 아닌 글자가 있다(cmd 가 콘솔 코드 페이지로 읽는다)`);
if (!windows) {
  for (const f of [startFile, 'node/node']) if (!(statSync(path.join(dir, f)).mode & 0o100)) fail(`${f} 에 실행 권한이 없다`);
}
ok(`${startFile} → node → ${info.start}${existsSync(path.join(dir, info.start)) ? '' : ' (아직 없음 — 12단계 T2)'}`);

// 서버
const data = mkdtempSync(path.join(os.tmpdir(), 'rhwp-collab-smoke-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COLLAB_') && k !== 'HOST' && k !== 'PORT'));
const child = spawn(node, [path.join(dir, 'server', 'server.mjs')], {
  cwd: dir,
  env: { ...env, HOST: '127.0.0.1', PORT: '0', COLLAB_STATIC_DIR: path.join(dir, 'target', 'studio'), COLLAB_DATA_DIR: data },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
child.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
// Windows 는 서버가 끝나기 전에 연 파일을 지우지 못한다(EBUSY) — 지우기는 끝난 뒤에, 실패해도 결과를 바꾸지 않는다
const clean = () => { try { rmSync(data, { recursive: true, force: true }); } catch { /* 임시 폴더 */ } };
process.on('exit', () => { stop(); clean(); });
const timer = setTimeout(() => fail('시간 넘김'), 120_000);

try {
  const port = await new Promise((resolve, reject) => {
    const look = () => { const m = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(Number(m[1])); };
    child.stdout.on('data', look);
    child.once('exit', (code) => reject(new Error(`서버가 일찍 끝남(${code})`)));
  });
  const base = `http://127.0.0.1:${port}`;
  ok(`서버: ${base}`);

  const health = await fetch(`${base}/healthz`);
  if (health.status !== 200 || !(await health.json()).ok) fail(`/healthz ${health.status}`);
  const page = await fetch(`${base}/`);
  const html = await page.text();
  if (page.status !== 200 || !/<html/i.test(html)) fail(`편집기(/) ${page.status}`);
  // 편집기가 묶은 WASM(vite 가 assets/ 에 해시 이름으로 낸다)은 서버의 WASM 과 같은 바이트여야 한다
  const wasmName = readdirSync(path.join(dir, 'target', 'studio', 'assets')).find((f) => /^rhwp_bg-.*\.wasm$/.test(f));
  if (!wasmName) fail('편집기 빌드에 rhwp WASM(target/studio/assets/rhwp_bg-*.wasm)이 없다');
  const wasm = await fetch(`${base}/assets/${wasmName}`);
  if (wasm.status !== 200 || wasm.headers.get('content-type') !== 'application/wasm') fail(`/assets/${wasmName} ${wasm.status} ${wasm.headers.get('content-type')}`);
  const served = Buffer.from(await wasm.arrayBuffer());
  const identical = served.equals(readFileSync(path.join(dir, 'upstream', 'rhwp', 'pkg', 'rhwp_bg.wasm')));
  if (!identical && info.engineMatch !== false) fail('편집기의 WASM 이 서버(upstream/rhwp/pkg)의 것과 다르다');
  ok(`편집기·WASM 을 내준다${identical ? '(서버와 같은 엔진)' : ' — 경고: 서버와 다른 엔진(engineMatch: false 로 만든 시험 꾸러미)'}`);

  // 꾸러미의 견본 문서 중 가장 작은 HWP
  const samples = path.join(dir, 'target', 'studio', 'samples');
  const sample = readdirSync(samples).filter((f) => f.endsWith('.hwp')).map((f) => path.join(samples, f)).sort((a, b) => statSync(a).size - statSync(b).size)[0];
  if (!sample) fail('견본 문서(target/studio/samples/*.hwp)가 없다');
  const created = await fetch(`${base}/rooms`, { method: 'POST', body: readFileSync(sample), headers: { 'content-type': 'application/octet-stream' } });
  const body = await created.json();
  if (created.status !== 201 || !body.room) fail(`방 만들기 ${created.status} ${JSON.stringify(body)}`);
  const doc = await fetch(`${base}/rooms/${encodeURIComponent(body.room)}/document`);
  const bytes = Buffer.from(await doc.arrayBuffer());
  if (doc.status !== 200 || bytes.length === 0) fail(`문서 받기 ${doc.status}`);
  ok(`방 만들기·문서 받기(${path.basename(sample)} → ${bytes.length} 바이트)`);
} catch (error) {
  fail(error.message);
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    stop();
    await exited;
  }
  clean();
}

if (existsSync(path.join(dir, info.start))) {
  out = '';
  await checkStartFile();
}
clearTimeout(timer);
ok('통과');

async function waitFor(what, ms, check) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what}: 시간 넘김`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 시작 파일 → server/start.mjs → 설정 화면 → 나만 쓰기 → 편집기 */
async function checkStartFile() {
  const setupData = mkdtempSync(path.join(os.tmpdir(), 'rhwp-collab-smoke-setup-'));
  const args = ['--no-browser', '--data', setupData, '--setup-port', '0'];
  const file = path.join(dir, startFile);
  // Windows 는 cmd 로 배치 파일을 부른다(바깥 따옴표는 /s 가 벗긴다). 맥·리눅스는 시작 파일을 그대로 — 끝낼 때 프로세스 묶음째
  const launcher = windows
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${file}" ${args.map((a) => `"${a}"`).join(' ')}"`], { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: true, windowsHide: true })
    : spawn(file, args, { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  launcher.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  launcher.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
  const running = () => launcher.exitCode === null && launcher.signalCode === null;
  const killTree = () => {
    if (!running()) return;
    if (windows) spawnSync('taskkill', ['/pid', String(launcher.pid), '/t', '/f'], { stdio: 'ignore' });
    else try { process.kill(-launcher.pid, 'SIGTERM'); } catch { /* 이미 끝남 */ }
  };
  process.on('exit', killTree);
  let failure = null;
  try {
    const m = await waitFor('설정 화면 주소', 60_000, () => {
      if (!running()) throw new Error(`${startFile} 가 일찍 끝남(${launcher.exitCode})`);
      return /(http:\/\/127\.0\.0\.1:\d+)\/setup#key=([A-Za-z0-9_-]+)/.exec(out);
    });
    const [, setupBase, key] = m;
    const page = await fetch(`${setupBase}/setup`);
    if (page.status !== 200 || !/<html/i.test(await page.text())) throw new Error(`설정 화면 ${page.status}`);
    const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const applied = await fetch(`${setupBase}/setup/api/apply`, { method: 'POST', headers: { 'x-setup-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'local', port }) });
    if (applied.status !== 200 && applied.status !== 202) throw new Error(`설정 화면에서 나만 쓰기 ${applied.status} ${await applied.text()}`);
    await waitFor('나만 쓰기로 연 편집기', 60_000, async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/`); return r.status === 200 && /<html/i.test(await r.text()); } catch { return false; }
    });
    ok(`${startFile}(다른 폴더에서) → 설정 화면 → 나만 쓰기 → 편집기 http://127.0.0.1:${port}/`);
  } catch (error) {
    failure = error;
  } finally {
    if (running()) {
      const exited = once(launcher, 'exit');
      killTree();
      await exited;
    }
    try { rmSync(setupData, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 임시 폴더 */ }
  }
  if (failure) fail(failure.message);
}
