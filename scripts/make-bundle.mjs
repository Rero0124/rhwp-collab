#!/usr/bin/env node
// 미리 빌드한 배포 꾸러미를 만든다(12단계 T1, docs/collab-stage12.md). 개발자가 아닌 사람이 Rust·Node.js 없이 받아 풀고
// 시작 파일만 누르면 되게, 서버·편집기·공동편집 WASM 과 그 운영체제의 Node.js 실행 파일을 한 파일로 묶는다.
//
//   node scripts/make-bundle.mjs [--target windows-x64,macos-arm64,linux-x64] [--node 24] [--version v0.12.0]
//                                [--out target/bundles] [--cache target/node-cache] [--allow-missing-start]
//                                [--allow-engine-mismatch]
//
// 입력(먼저 빌드해 둔다)
//   - upstream/rhwp/pkg        공동편집 WASM(scripts/build-wasm.sh). 왕복 점검이 든 빌드인지 본다(운영 꼴이 요구)
//   - target/studio            편집기(scripts/build-studio.sh)
//   - server/, collab-client/  git 이 추적하는 파일만(시험 빼고 — 로컬의 data·비밀값 파일이 섞이지 않게). 서버 의존성은 여기서
//                              npm ci --omit=dev 로 따로 받는다(런타임 의존성만)
//   - Node.js                  nodejs.org/dist 의 공식 실행 파일. --node 가 주 판(24)이면 그 줄의 가장 새 판. 서버가 받는 판
//                              (server/node-version.mjs)인지 보고, SHASUMS256.txt 의 sha256 으로 확인한다(받은 것은 --cache 에 둔다)
//
// 꾸러미 안(저장소와 같은 배치다 — 서버의 기본 경로(../upstream/rhwp/pkg)가 그대로 맞고, server/start.mjs 가 저장소에서도
// 꾸러미에서도 같은 상대 경로로 편집기(target/studio)를 찾는다):
//   rhwp-collab-<판>-<대상>/
//     start.bat | start.command | start.sh   꾸러미의 node 로 server/start.mjs(12단계 T2 의 설정 시작점)를 부른다
//     node/node(.exe), node/LICENSE
//     server/ (+ node_modules), collab-client/package.json, collab-client/src/engine/
//     upstream/rhwp/pkg/, upstream/rhwp/LICENSE, upstream/rhwp/THIRD_PARTY_LICENSES.md
//     target/studio/
//     LICENSE, NOTICE.md, README.txt, bundle.json(판·대상·Node 판·커밋)
//
// 결과: --out 에 windows-x64 는 zip, macos-arm64 는 zip(Finder 가 바로 푼다), linux-x64 는 tar.gz. SHA256SUMS.txt 도 쓴다.
// 묶는 것은 이 스크립트가 한다(zip·tar 쓰기, 받은 Node 압축 풀기) — 바깥 도구(zip, tar)의 판·플랫폼 차이 없이 어디서나 같다.
// 시작 파일과 실행 파일의 실행 권한(zip 은 유닉스 속성, tar 는 mode)을 싣고, 파일 이름은 UTF-8 로 적는다.
//
// 편집기가 묶은 WASM(target/studio/assets/rhwp_bg-*.wasm)이 서버의 것(upstream/rhwp/pkg/rhwp_bg.wasm)과 다르면 멈춘다 — WASM 을
// 다시 빌드한 뒤 편집기를 다시 빌드하지 않은 것이고, 그 꾸러미는 편집기와 서버의 엔진이 갈린다. --allow-engine-mismatch 는 그때도
// 만들되 bundle.json 에 engineMatch: false 를 적는다(로컬 시험용 — 릴리스는 쓰지 않는다).
//
// server/start.mjs 가 없으면(또는 git 이 추적하지 않으면) 멈춘다 — 시작 파일이 부를 것이 없는 꾸러미다. --allow-missing-start 는
// 그때도 만든다(태그가 아닌 시험 빌드용).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { NODE_RANGE, nodeVersionOk } from '../server/node-version.mjs';
import { pkgHasRoundtripCheck } from '../server/profile.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = 'https://nodejs.org/dist';
// ci.yml 의 NODE_VERSION 과 같은 주 판(CI 가 서버 시험을 돌리는 판)
const DEFAULT_NODE = '24';
const START = 'server/start.mjs';

/** 대상마다: Node 공식 배포 파일, 그 안의 실행 파일, 꾸러미의 시작 파일과 묶는 꼴 */
const TARGETS = {
  'windows-x64': { dist: (v) => `node-${v}-win-x64.zip`, exe: 'node.exe', start: 'start.bat', archive: 'zip', eol: '\r\n' },
  'macos-arm64': { dist: (v) => `node-${v}-darwin-arm64.tar.gz`, exe: 'node', start: 'start.command', archive: 'zip', eol: '\n' },
  'linux-x64': { dist: (v) => `node-${v}-linux-x64.tar.gz`, exe: 'node', start: 'start.sh', archive: 'tar.gz', eol: '\n' },
};

const die = (message) => { console.error(`make-bundle: ${message}`); process.exit(1); };
const log = (message) => console.log(`make-bundle: ${message}`);

// ── 시작 파일 ─────────────────────────────────────────────────────────
// start.bat 은 ASCII 만 쓴다: cmd 는 배치 파일을 콘솔 코드 페이지(한국어 Windows 는 CP949)로 읽어 UTF-8 한글이 깨지고, 한글 파일
// 이름(시작.bat)은 zip 을 푸는 도구에 따라 이름이 깨질 수 있다. 한글 안내는 node(서버)가 찍는다 — node 는 콘솔에 유니코드로 쓴다.
// 창을 닫으면 서버가 끝난다. 서버가 오류로 끝나면 창이 바로 닫히지 않게 멈춰 안내를 읽게 한다.
const START_BAT = [
  '@echo off',
  'rem rhwp-collab: starts the server with the bundled Node.js (server\\start.mjs).',
  'rem Close this window to stop the server.',
  'setlocal',
  'title rhwp-collab',
  'cd /d "%~dp0"',
  `"%~dp0node\\node.exe" "%~dp0${START.replaceAll('/', '\\')}" %*`,
  'if errorlevel 1 pause',
  'endlocal',
  '',
];
// macOS 의 .command 는 터미널 창에서 돈다(작업 폴더는 홈 — 꾸러미 폴더로 옮긴다). start.sh 도 같은 내용이다.
const START_SH = [
  '#!/bin/sh',
  `# rhwp-collab: 꾸러미의 Node.js 로 서버(${START})를 띄운다. 끄려면 이 창을 닫거나 Ctrl+C 를 누른다.`,
  'cd "$(dirname "$0")" || exit 1',
  `./node/node ${START} "$@"`,
  'status=$?',
  'if [ "$status" -ne 0 ]; then',
  '  printf \'\\n서버가 멈췄습니다(종료 코드 %s). 위의 안내를 확인하세요. Enter 를 누르면 끝납니다.\\n\' "$status"',
  '  read -r _',
  'fi',
  'exit "$status"',
  '',
];

function readme(target, { version, node }) {
  const t = TARGETS[target];
  const how = {
    'windows-x64': [
      '먼저 압축을 풉니다(오른쪽 단추 → "모두 압축 풀기"). 압축 파일 안에서 바로 실행하면 뜨지 않습니다.',
      '시작: start.bat 을 두 번 누릅니다. 검은 창(서버)이 뜨고 브라우저에 설정 화면이 열립니다.',
      '끄기: 서버 창을 닫습니다.',
      'Windows 가 경고 창을 띄우면 "실행"을 누릅니다("추가 정보"가 보이면 그것을 먼저 누릅니다. 서명하지 않은 시작 파일이라 뜹니다).',
      '방화벽이 묻는 창이 뜨면, 다른 PC 에서 들어오게 할 때만 허용합니다.',
    ],
    'macos-arm64': [
      '시작: start.command 를 두 번 누릅니다. 터미널 창(서버)이 뜨고 브라우저에 설정 화면이 열립니다.',
      '끄기: 터미널 창을 닫거나 Ctrl+C 를 누릅니다.',
      '"확인되지 않은 개발자" 또는 "Apple 이 확인할 수 없습니다" 창이 뜨면: 시스템 설정 → 개인정보 보호 및 보안 → 아래의',
      '"그래도 열기"를 누른 뒤 다시 엽니다(서명하지 않은 시작 파일이라 뜹니다. Apple 실리콘 Mac 용입니다).',
    ],
    'linux-x64': [
      '시작: 터미널에서 이 폴더로 가서 ./start.sh 를 실행합니다. 브라우저에 설정 화면이 열립니다.',
      '끄기: Ctrl+C 를 누릅니다.',
    ],
  }[target];
  return [
    `rhwp-collab ${version} (${target}) — 한글 문서(HWP/HWPX) 공동편집 서버`,
    '',
    ...how,
    '',
    `Node.js ${node} 가 node 폴더에 들어 있어 따로 설치할 것이 없습니다.`,
    '설명서: https://github.com/Rero0124/rhwp-collab',
    '라이선스: LICENSE, NOTICE.md, upstream/rhwp/LICENSE, upstream/rhwp/THIRD_PARTY_LICENSES.md, node/LICENSE',
    '',
  ].join(t.eol);
}

// ── 인자 ──────────────────────────────────────────────────────────────
const { values: opts } = parseArgs({
  options: {
    target: { type: 'string', default: Object.keys(TARGETS).join(',') },
    node: { type: 'string', default: DEFAULT_NODE },
    version: { type: 'string' },
    out: { type: 'string', default: 'target/bundles' },
    cache: { type: 'string', default: 'target/node-cache' },
    'allow-missing-start': { type: 'boolean', default: false },
    'allow-engine-mismatch': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (opts.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}
const targets = opts.target.split(',').map((s) => s.trim()).filter(Boolean);
for (const t of targets) if (!TARGETS[t]) die(`모르는 대상 ${t} (${Object.keys(TARGETS).join(', ')})`);
const outDir = path.resolve(root, opts.out);
const cacheDir = path.resolve(root, opts.cache);

function git(...args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) die(`git ${args.join(' ')} 실패: ${r.stderr || r.error?.message}`);
  return r.stdout;
}
const version = (opts.version ?? git('describe', '--tags', '--always', '--dirty').trim()).replace(/^refs\/tags\//, '');
if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)) die(`판 이름에 쓸 수 없는 글자: ${version}`);

// ── 받기 ──────────────────────────────────────────────────────────────
async function get(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      if (attempt >= 3) die(`받지 못함 ${url}: ${error.message}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function resolveNode(spec) {
  let v;
  if (/^\d+$/.test(spec)) {
    const index = JSON.parse(await get(`${DIST}/index.json`));
    v = index.find((r) => r.version.startsWith(`v${spec}.`))?.version;
    if (!v) die(`nodejs.org 에 ${spec} 줄의 판이 없다`);
  } else if (/^v?\d+\.\d+\.\d+$/.test(spec)) {
    v = spec.startsWith('v') ? spec : `v${spec}`;
  } else {
    die(`--node 는 주 판(24) 또는 판(24.11.1): ${spec}`);
  }
  if (!nodeVersionOk(v)) die(`Node.js ${v} 는 서버가 받는 판(${NODE_RANGE})이 아니다`);
  return v;
}

/** SHASUMS256.txt 로 확인한 Node 배포 파일(받은 것은 cacheDir 에 두고 다시 쓴다 — 쓸 때마다 다시 확인) */
async function nodeDist(v, file, sums) {
  const want = sums.get(file);
  if (!want) die(`SHASUMS256.txt 에 ${file} 이 없다`);
  const local = path.join(cacheDir, v, file);
  if (existsSync(local)) {
    const buf = readFileSync(local);
    if (sha256(buf) === want) return buf;
    log(`캐시의 ${file} 가 SHASUMS256 과 달라 다시 받는다`);
  }
  log(`받기: ${DIST}/${v}/${file}`);
  const buf = await get(`${DIST}/${v}/${file}`);
  const got = sha256(buf);
  if (got !== want) die(`${file} 의 sha256 이 SHASUMS256.txt 와 다르다(받은 것 ${got}, 적힌 것 ${want})`);
  mkdirSync(path.dirname(local), { recursive: true });
  writeFileSync(local, buf);
  return buf;
}

// ── 받은 Node 풀기(tar.gz·zip 에서 파일 몇 개만) ─────────────────────
function tarFiles(gz, wanted) {
  const buf = zlib.gunzipSync(gz);
  const found = new Map();
  let off = 0;
  let longName = null;
  let paxPath = null;
  const field = (h, a, b) => { const s = h.subarray(a, b); const z = s.indexOf(0); return s.subarray(0, z < 0 ? s.length : z).toString('utf8'); };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(field(h, 124, 136).trim() || '0', 8);
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    let name = field(h, 0, 100);
    const prefix = field(h, 345, 500);
    if (h.subarray(257, 263).toString('latin1') === 'ustar\0' && prefix) name = `${prefix}/${name}`;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1] ?? null; continue; }
    if (type === 'L') { longName = field(data, 0, data.length); continue; }
    if (type === 'g') continue;
    name = paxPath ?? longName ?? name;
    paxPath = null;
    longName = null;
    if (type === '0' && wanted.includes(name)) found.set(name, Buffer.from(data));
  }
  return found;
}

function zipFiles(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip 끝 기록이 없다');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error('zip64 는 읽지 못한다');
  const found = new Map();
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 가운데 목록이 깨졌다');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const n = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + n).toString('utf8');
    p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!wanted.includes(name)) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? Buffer.from(raw) : null;
    if (!data) throw new Error(`${name}: 모르는 압축 방식 ${method}`);
    if (zlib.crc32(data) !== crc) throw new Error(`${name}: crc 가 맞지 않다`);
    found.set(name, data);
  }
  return found;
}

/** 대상의 Node 실행 파일과 LICENSE */
async function nodeFiles(target, v, sums) {
  const t = TARGETS[target];
  const file = t.dist(v);
  const archive = await nodeDist(v, file, sums);
  const top = file.replace(/\.(zip|tar\.gz)$/, '');
  const exe = target === 'windows-x64' ? `${top}/node.exe` : `${top}/bin/node`;
  const license = `${top}/LICENSE`;
  const found = file.endsWith('.zip') ? zipFiles(archive, [exe, license]) : tarFiles(archive, [exe, license]);
  for (const name of [exe, license]) if (!found.has(name)) die(`${file} 안에 ${name} 이 없다`);
  return { exe: found.get(exe), license: found.get(license) };
}

// ── 꾸러미에 넣을 것 ──────────────────────────────────────────────────
/** @typedef {{path: string, mode: number, data?: Buffer, file?: string}} Entry */

/** dir 아래 파일 전부(심볼릭 링크는 거절 — 꾸러미 밖을 가리킬 수 있다) */
function walk(dir, prefix, out, { skip = () => false } = {}) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = `${prefix}/${name}`;
    if (skip(rel)) continue;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) die(`심볼릭 링크는 넣지 않는다: ${full}`);
    if (st.isDirectory()) walk(full, rel, out, { skip });
    else if (st.isFile()) out.push({ path: rel, mode: st.mode & 0o111 ? 0o755 : 0o644, file: full });
  }
  return out;
}

/** git 이 추적하는 파일(작업 트리의 내용) */
function trackedFiles() {
  const list = git('ls-files', '-z', '--', 'server', 'collab-client/package.json', 'collab-client/src/engine', 'LICENSE', 'NOTICE.md')
    .split('\0').filter(Boolean)
    .filter((p) => !p.startsWith('server/test/') && !p.startsWith('server/node_modules/'));
  return list.map((p) => {
    const full = path.join(root, p);
    if (!existsSync(full)) die(`git 이 추적하는 파일이 작업 트리에 없다: ${p}`);
    return { path: p, mode: 0o644, file: full };
  });
}

/** 서버의 런타임 의존성(npm ci --omit=dev — 임시 폴더에서) */
function serverModules() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'rhwp-collab-bundle-'));
  try {
    for (const f of ['package.json', 'package-lock.json']) writeFileSync(path.join(tmp, f), readFileSync(path.join(root, 'server', f)));
    const r = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tmp, stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) die('서버 의존성(npm ci --omit=dev) 실패');
    const out = [];
    const nm = path.join(tmp, 'node_modules');
    if (existsSync(nm)) walk(nm, 'server/node_modules', out, { skip: (rel) => rel.split('/').includes('.bin') });
    // 임시 폴더를 지우기 전에 읽어 둔다
    for (const e of out) { e.data = readFileSync(e.file); delete e.file; }
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function engineFiles() {
  const pkg = path.join(root, 'upstream/rhwp/pkg');
  for (const f of ['rhwp.js', 'rhwp_bg.wasm']) if (!existsSync(path.join(pkg, f))) die(`${f} 가 없다 — scripts/build-wasm.sh 를 먼저 실행한다`);
  if (!pkgHasRoundtripCheck(pkg)) die('upstream/rhwp/pkg 가 공동편집 빌드가 아니다(왕복 점검이 없다) — scripts/bootstrap.sh 뒤 scripts/build-wasm.sh 로 다시 빌드한다');
  const out = [];
  for (const f of ['rhwp.js', 'rhwp_bg.wasm', 'package.json', 'LICENSE']) {
    if (existsSync(path.join(pkg, f))) out.push({ path: `upstream/rhwp/pkg/${f}`, mode: 0o644, file: path.join(pkg, f) });
  }
  for (const f of ['LICENSE', 'THIRD_PARTY_LICENSES.md']) {
    const full = path.join(root, 'upstream/rhwp', f);
    if (!existsSync(full)) die(`upstream/rhwp/${f} 가 없다 — scripts/bootstrap.sh 를 먼저 실행한다`);
    out.push({ path: `upstream/rhwp/${f}`, mode: 0o644, file: full });
  }
  return out;
}

function studioFiles() {
  const dir = path.join(root, 'target/studio');
  if (!existsSync(path.join(dir, 'index.html'))) die('target/studio 가 없다 — scripts/build-studio.sh 를 먼저 실행한다');
  return walk(realpathSync(dir), 'target/studio', []);
}

/** 편집기가 묶은 WASM 이 서버의 WASM 과 같은 바이트인가(vite 는 @wasm(../pkg)의 rhwp_bg.wasm 을 assets/ 에 해시 이름으로 낸다) */
function engineMatches() {
  const assets = path.join(root, 'target/studio/assets');
  const found = existsSync(assets) ? readdirSync(assets).filter((f) => /^rhwp_bg-[^/]*\.wasm$/.test(f)) : [];
  if (found.length !== 1) die(`편집기 빌드의 rhwp WASM(target/studio/assets/rhwp_bg-*.wasm)이 ${found.length}개다`);
  return sha256(readFileSync(path.join(assets, found[0]))) === sha256(readFileSync(path.join(root, 'upstream/rhwp/pkg/rhwp_bg.wasm')));
}

// ── 묶기 ──────────────────────────────────────────────────────────────
const read = (e) => (e.data ? Promise.resolve(e.data) : readFile(e.file));

function dosTime(date) {
  const d = date.getFullYear() < 1980 ? new Date(1980, 0, 1) : date;
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** zip(deflate). 이름은 UTF-8(플래그 11), 유닉스 속성(실행 권한)을 바깥 속성에 싣는다 — macOS 의 아카이브 유틸리티·unzip 이 따른다 */
async function writeZip(file, entries, mtime) {
  const fh = await open(file, 'w');
  const { time, date } = dosTime(mtime);
  const central = [];
  let offset = 0;
  try {
    for (const e of entries) {
      const data = await read(e);
      const crc = zlib.crc32(data);
      const deflated = zlib.deflateRawSync(data, { level: 9 });
      const [method, body] = deflated.length < data.length ? [8, deflated] : [0, data];
      const name = Buffer.from(e.path, 'utf8');
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(0x0800, 6);
      h.writeUInt16LE(method, 8);
      h.writeUInt16LE(time, 10);
      h.writeUInt16LE(date, 12);
      h.writeUInt32LE(crc, 14);
      h.writeUInt32LE(body.length, 18);
      h.writeUInt32LE(data.length, 22);
      h.writeUInt16LE(name.length, 26);
      await fh.write(h);
      await fh.write(name);
      await fh.write(body);
      central.push({ name, method, crc, csize: body.length, usize: data.length, offset, mode: e.mode });
      offset += h.length + name.length + body.length;
      if (offset > 0xffffffff) die('zip 이 4GB 를 넘는다');
    }
    const start = offset;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE((3 << 8) | 20, 4); // 만든 곳: 유닉스(바깥 속성의 위 16비트가 mode)
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(c.method, 10);
      h.writeUInt16LE(time, 12);
      h.writeUInt16LE(date, 14);
      h.writeUInt32LE(c.crc, 16);
      h.writeUInt32LE(c.csize, 20);
      h.writeUInt32LE(c.usize, 24);
      h.writeUInt16LE(c.name.length, 28);
      h.writeUInt32LE((0o100000 | c.mode) * 0x10000, 38);
      h.writeUInt32LE(c.offset, 42);
      await fh.write(h);
      await fh.write(c.name);
      offset += h.length + c.name.length;
    }
    if (central.length > 0xfffe) die('zip 의 파일이 너무 많다');
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    await fh.write(end);
  } finally {
    await fh.close();
  }
}

const octal = (n, width) => `${n.toString(8).padStart(width, '0')}\0`;

function tarHeader(name, { size, mode, mtime, type }) {
  const h = Buffer.alloc(512);
  name.copy(h, 0, 0, Math.min(name.length, 100));
  h.write(octal(mode, 7), 100, 'latin1');
  h.write(octal(0, 7), 108, 'latin1');
  h.write(octal(0, 7), 116, 'latin1');
  h.write(octal(size, 11), 124, 'latin1');
  h.write(octal(mtime, 11), 136, 'latin1');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  h.write('root', 265, 'latin1');
  h.write('root', 297, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

/** pax 기록 "길이 키=값\n"(길이는 자기 자릿수를 포함) */
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const b = Buffer.byteLength(body);
  let n = b + 1;
  while (n !== b + String(n).length) n = b + String(n).length;
  return Buffer.from(`${n}${body}`, 'utf8');
}

/** tar.gz(ustar, 100 바이트를 넘거나 ASCII 가 아닌 이름은 pax 머리) */
async function writeTarGz(file, entries, mtime) {
  const gz = zlib.createGzip({ level: 9 });
  const out = createWriteStream(file);
  gz.pipe(out);
  const write = async (buf) => { if (!gz.write(buf)) await once(gz, 'drain'); };
  const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
  const secs = Math.floor(mtime.getTime() / 1000);
  for (const e of entries) {
    const data = await read(e);
    const name = Buffer.from(e.path, 'utf8');
    if (name.length > 100 || /[^\x20-\x7e]/.test(e.path)) {
      const rec = paxRecord('path', e.path);
      await write(tarHeader(Buffer.from('PaxHeader'), { size: rec.length, mode: 0o644, mtime: secs, type: 'x' }));
      await write(rec);
      await write(pad(rec.length));
    }
    await write(tarHeader(name, { size: data.length, mode: e.mode, mtime: secs, type: '0' }));
    await write(data);
    await write(pad(data.length));
  }
  await write(Buffer.alloc(1024));
  gz.end();
  await finished(out);
}

// ── 실행 ──────────────────────────────────────────────────────────────
const tracked = trackedFiles();
if (!tracked.some((e) => e.path === START)) {
  const why = existsSync(path.join(root, START)) ? `${START} 를 git 이 추적하지 않는다(커밋한다)` : `${START} 가 없다`;
  if (!opts['allow-missing-start']) die(`${why} — 시작 파일이 부를 설정 시작점(12단계 T2)이다. 시험 빌드는 --allow-missing-start`);
  log(`경고: ${why} — 시작 파일이 부를 것이 없는 꾸러미다(시험 빌드)`);
}
const nodeVersion = await resolveNode(opts.node);
log(`Node.js ${nodeVersion}, 판 ${version}, 대상 ${targets.join(', ')}`);
const sums = new Map(
  (await get(`${DIST}/${nodeVersion}/SHASUMS256.txt`)).toString('utf8').split('\n')
    .map((l) => /^([0-9a-f]{64})\s+(\S+)$/.exec(l.trim())).filter(Boolean).map((m) => [m[2], m[1]]),
);
const common = [...tracked, ...serverModules(), ...engineFiles(), ...studioFiles()];
const engineMatch = engineMatches();
if (!engineMatch) {
  const why = '편집기의 WASM 이 upstream/rhwp/pkg 의 것과 다르다(WASM 을 다시 빌드한 뒤 scripts/build-studio.sh 를 돌리지 않았다)';
  if (!opts['allow-engine-mismatch']) die(`${why} — 편집기와 서버의 엔진이 갈린다`);
  log(`경고: ${why} — 로컬 시험용 꾸러미다(bundle.json engineMatch: false)`);
}
const commit = git('rev-parse', 'HEAD').trim();
const upstreamRev = /^rev=(\S+)$/m.exec(readFileSync(path.join(root, 'upstream.lock'), 'utf8'))?.[1] ?? null;
const mtime = process.env.SOURCE_DATE_EPOCH ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000) : new Date();

mkdirSync(outDir, { recursive: true });
const made = [];
for (const target of targets) {
  const t = TARGETS[target];
  const name = `rhwp-collab-${version}-${target}`;
  const { exe, license } = await nodeFiles(target, nodeVersion, sums);
  const startText = (t.start === 'start.bat' ? START_BAT : START_SH).join(t.eol);
  const info = { name: 'rhwp-collab', version, target, node: nodeVersion, commit, upstream: upstreamRev, start: START, ...(engineMatch ? {} : { engineMatch }) };
  const entries = [
    ...common,
    { path: `node/${t.exe}`, mode: 0o755, data: exe },
    { path: 'node/LICENSE', mode: 0o644, data: license },
    { path: t.start, mode: t.start === 'start.bat' ? 0o644 : 0o755, data: Buffer.from(startText, 'utf8') },
    { path: 'README.txt', mode: 0o644, data: Buffer.from(readme(target, { version, node: nodeVersion }), 'utf8') },
    { path: 'bundle.json', mode: 0o644, data: Buffer.from(`${JSON.stringify(info, null, 2)}\n`, 'utf8') },
  ].map((e) => ({ ...e, path: `${name}/${e.path}` })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seen = new Set();
  for (const e of entries) { if (seen.has(e.path)) die(`같은 경로가 둘: ${e.path}`); seen.add(e.path); }
  const file = path.join(outDir, `${name}.${t.archive}`);
  log(`묶기: ${path.basename(file)} (파일 ${entries.length}개)`);
  if (t.archive === 'zip') await writeZip(file, entries, mtime);
  else await writeTarGz(file, entries, mtime);
  const size = statSync(file).size;
  made.push({ file, size, sha: sha256(readFileSync(file)) });
  log(`  ${(size / 1024 / 1024).toFixed(1)} MiB`);
}
const sumsFile = path.join(outDir, 'SHA256SUMS.txt');
writeFileSync(sumsFile, made.map((m) => `${m.sha}  ${path.basename(m.file)}\n`).join(''));
for (const m of made) console.log(`${m.file}\t${m.size}`);
console.log(sumsFile);
