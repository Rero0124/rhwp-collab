// 12단계 T2: 외부 연결·내 도메인 방식의 터널(cloudflared).
//
// 받기: 그 방식을 처음 고를 때 GitHub 의 공식 릴리스(cloudflare/cloudflared)에서 이 운영체제·아키텍처의 것을 받아 설정 폴더에
// 둔다. 체크섬은 두 가지로 본다.
//   1. 릴리스 본문의 "SHA256 Checksums" 목록(Cloudflare 의 릴리스 과정이 적는 것) — 반드시 있어야 한다. 실행 파일 그대로인
//      자산(Windows .exe, Linux)은 받은 바이트의 해시, macOS .tgz 는 풀어낸 실행 파일의 해시가 적혀 있다(2026.12.0 에서 확인 —
//      .tgz 자체의 해시와 같아도 받는다).
//   2. GitHub API 가 자산마다 주는 digest(sha256:…, GitHub 가 올라온 바이트로 계산) — 있으면 받은 바이트와 같아야 한다.
//   어느 것이든 맞지 않으면 파일을 쓰지 않는다. 받은 뒤에는 실행 파일의 해시를 곁에 적어 두고, 쓸 때마다 다시 견준다.
// 판은 받을 때의 최신 릴리스이고, 그 뒤로는 스스로 판을 올리지 않는다(--no-autoupdate).
//
// 실행: 빠른 터널 `cloudflared tunnel --url http://127.0.0.1:<포트>` — 출력에서 https://….trycloudflare.com 을 읽는다.
//       내 도메인 `cloudflared tunnel run --token-file <파일>` — 토큰을 명령줄에 싣지 않는다(다른 사용자의 프로세스 목록에 보임).
// 사용자의 ~/.cloudflared 설정을 읽지 않게 설정 폴더의 빈 설정 파일을 준다.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { writeFileAtomic } from './files.mjs';

export const RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
export const DOWNLOAD_PREFIX = 'https://github.com/cloudflare/cloudflared/releases/download/';
/** 받는 자산의 크기 상한(바이트) — 지금 가장 큰 것(Windows amd64)이 약 56MB */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * 이 운영체제·아키텍처에 맞는 릴리스 자산 → { name, archive: 'tgz' | null }. 맞는 것이 없으면 던진다.
 * Windows arm64 는 x64 판을 쓴다(Windows 11 의 x64 에뮬레이션).
 */
export function cloudflaredAsset(platform = process.platform, arch = process.arch) {
  const table = {
    win32: { x64: 'cloudflared-windows-amd64.exe', arm64: 'cloudflared-windows-amd64.exe', ia32: 'cloudflared-windows-386.exe' },
    darwin: { arm64: 'cloudflared-darwin-arm64.tgz', x64: 'cloudflared-darwin-amd64.tgz' },
    linux: { x64: 'cloudflared-linux-amd64', arm64: 'cloudflared-linux-arm64', arm: 'cloudflared-linux-arm', ia32: 'cloudflared-linux-386' },
  };
  const name = table[platform]?.[arch];
  if (!name) throw new Error(`이 운영체제(${platform} ${arch})에 맞는 cloudflared 가 없습니다`);
  return { name, archive: name.endsWith('.tgz') ? 'tgz' : null };
}

/** 설정 폴더 안의 실행 파일 이름 */
export const cloudflaredBinName = (platform = process.platform) => (platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

/** 릴리스 본문의 "이름: sha256" 줄들 → Map(이름 → 소문자 해시) */
export function parseChecksums(body) {
  const out = new Map();
  for (const m of String(body ?? '').matchAll(/^\s*([A-Za-z0-9._-]+)\s*:\s*([0-9a-fA-F]{64})\s*$/gm)) out.set(m[1], m[2].toLowerCase());
  return out;
}

/** tar 묶음에서 이름(마지막 경로 조각)이 wanted 인 보통 파일의 내용 → Buffer | null. ustar·GNU 긴 이름·pax path 를 안다. */
export function tarEntry(tar, wanted) {
  let off = 0;
  let longName = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => {
      const s = h.subarray(a, b);
      const z = s.indexOf(0);
      return s.subarray(0, z < 0 ? s.length : z).toString('utf8');
    };
    const size = parseInt(str(124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const prefix = str(257, 262) === 'ustar' ? str(345, 500) : '';
    const name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = body.toString('utf8').replace(/\0[\s\S]*$/, ''); continue; }
    if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); longName = m ? m[1] : null; continue; }
    longName = null;
    if ((type === '0' || type === '7') && name.split('/').pop() === wanted) return Buffer.from(body);
  }
  return null;
}

async function readBody(res, { signal, onProgress, maxBytes }) {
  const total = Number(res.headers.get('content-length')) || null;
  if (total && total > maxBytes) throw new Error(`받을 파일이 너무 큽니다(${total}바이트)`);
  const chunks = [];
  let got = 0;
  for await (const chunk of res.body) {
    signal?.throwIfAborted();
    got += chunk.length;
    if (got > maxBytes) throw new Error('받을 파일이 너무 큽니다');
    chunks.push(Buffer.from(chunk));
    onProgress({ received: got, total });
  }
  return Buffer.concat(chunks);
}

/**
 * 설정 폴더에 cloudflared 가 있으면(곁에 적은 해시와 같으면) 그것을, 없으면 받아서 → { path, version, downloaded }.
 * @param {{ binDir: string, platform?: string, arch?: string, fetchFn?: typeof fetch, signal?: AbortSignal,
 *   onProgress?: (p: {received: number, total: number|null}) => void, releaseUrl?: string }} opts
 */
export async function ensureCloudflared({ binDir, platform = process.platform, arch = process.arch, fetchFn = fetch, signal, onProgress = () => {}, releaseUrl = RELEASE_API }) {
  const asset = cloudflaredAsset(platform, arch);
  const binPath = path.join(binDir, cloudflaredBinName(platform));
  const metaPath = path.join(binDir, 'cloudflared.json');
  if (existsSync(binPath) && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (meta.asset === asset.name && meta.sha256 === sha256(readFileSync(binPath))) return { path: binPath, version: meta.version, downloaded: false };
    } catch { /* 다시 받는다 */ }
  }
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'rhwp-collab-setup' };
  const relRes = await fetchFn(releaseUrl, { headers, signal });
  if (!relRes.ok) throw new Error(`릴리스 정보를 받지 못했습니다(HTTP ${relRes.status})`);
  const release = await relRes.json();
  const version = String(release.tag_name ?? '');
  const expected = parseChecksums(release.body).get(asset.name);
  if (!expected) throw new Error(`릴리스 ${version} 에 ${asset.name} 의 체크섬이 없어 받지 않았습니다`);
  const meta = (release.assets ?? []).find((a) => a.name === asset.name);
  const url = meta?.browser_download_url;
  if (typeof url !== 'string' || !url.startsWith(DOWNLOAD_PREFIX)) throw new Error(`릴리스 ${version} 에 ${asset.name} 이 없습니다`);
  const res = await fetchFn(url, { headers: { 'user-agent': headers['user-agent'] }, signal, redirect: 'follow' });
  if (!res.ok) throw new Error(`cloudflared 를 받지 못했습니다(HTTP ${res.status})`);
  const bytes = await readBody(res, { signal, onProgress, maxBytes: MAX_DOWNLOAD_BYTES });
  const assetHash = sha256(bytes);
  const digest = typeof meta.digest === 'string' ? meta.digest.toLowerCase() : null;
  if (digest && digest.startsWith('sha256:') && digest !== `sha256:${assetHash}`) throw new Error('받은 cloudflared 의 체크섬이 GitHub 의 것과 달라 쓰지 않았습니다');
  let bin = bytes;
  if (asset.archive === 'tgz') {
    bin = tarEntry(gunzipSync(bytes), 'cloudflared');
    if (!bin) throw new Error('받은 묶음에 cloudflared 가 없습니다');
    if (expected !== sha256(bin) && expected !== assetHash) throw new Error('받은 cloudflared 의 체크섬이 릴리스에 적힌 것과 달라 쓰지 않았습니다');
  } else if (expected !== assetHash) {
    throw new Error('받은 cloudflared 의 체크섬이 릴리스에 적힌 것과 달라 쓰지 않았습니다');
  }
  writeFileAtomic(binPath, bin, { mode: 0o755 });
  writeFileAtomic(metaPath, `${JSON.stringify({ version, asset: asset.name, sha256: sha256(bin), downloadedAt: new Date().toISOString() }, null, 2)}\n`);
  return { path: binPath, version, downloaded: true };
}

// ── 실행 ───────────────────────────────────────────────────────────────────

/** 빠른 터널 주소(https://<낱말들>.trycloudflare.com). 요청에 쓰는 api.trycloudflare.com 은 빼고 */
export function parseQuickTunnelUrl(line) {
  for (const m of String(line).matchAll(/https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.trycloudflare\.com(?![a-z0-9.-])/gi)) {
    if (m[1].toLowerCase() !== 'api') return `https://${m[1].toLowerCase()}.trycloudflare.com`;
  }
  return null;
}
/** 터널 연결 하나가 Cloudflare 에 붙었다는 줄 */
export const isRegisteredLine = (line) => /Registered tunnel connection/i.test(line);
/** 줄 앞의 시각·수준을 뗀다 */
const bare = (line) => String(line).replace(/^\S+\s+(?:ERR|WRN|INF|DBG)\s+/, '').trim();

export const quickTunnelArgs = ({ port, configFile }) => ['tunnel', '--config', configFile, '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
export const namedTunnelArgs = ({ tokenFile, configFile }) => ['tunnel', '--config', configFile, '--no-autoupdate', 'run', '--token-file', tokenFile];

/**
 * cloudflared 자식 프로세스 하나. 출력 줄은 scrub(비밀값 가림)을 거친 뒤에만 보관·전달한다.
 * 이벤트: url(빠른 터널 주소), connected(연결 하나 붙음), line(가린 줄), exit({code, signal})
 */
export class Tunnel extends EventEmitter {
  constructor({ bin, args, spawnFn = spawn, scrub = (s) => s, env = process.env }) {
    super();
    this.bin = bin;
    this.args = args;
    this.spawnFn = spawnFn;
    this.scrub = scrub;
    this.env = env;
    this.url = null;
    this.connections = 0;
    this.lines = [];
    this.lastError = null;
    this.exited = null;
    this.child = null;
  }

  start() {
    const child = this.spawnFn(this.bin, this.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: this.env });
    this.child = child;
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', (l) => this.#line(l));
    }
    child.on('error', (error) => {
      this.lastError = this.scrub(`실행하지 못했습니다: ${error.message}`);
      this.#exit({ code: null, signal: null });
    });
    // close 는 출력 통로가 다 닫힌 뒤에 온다(exit 는 마지막 줄보다 먼저 올 수 있다 — 까닭 줄을 놓치지 않게)
    child.on('close', (code, signal) => this.#exit({ code, signal }));
    return this;
  }

  #line(raw) {
    const line = this.scrub(String(raw));
    this.lines.push(line);
    if (this.lines.length > 80) this.lines.shift();
    if (/\s(ERR|FTL)\s/.test(line) || /^(ERR|FTL)\s/.test(line)) this.lastError = bare(line);
    const url = parseQuickTunnelUrl(line);
    if (url && !this.url) { this.url = url; this.emit('url', url); }
    if (isRegisteredLine(line)) { this.connections++; this.emit('connected'); }
    this.emit('line', line);
  }

  #exit(info) {
    if (this.exited) return;
    this.exited = info;
    this.emit('exit', info);
  }

  /** 까닭 한 줄(마지막 오류 줄, 없으면 끝난 꼴) */
  reason() {
    if (this.lastError) return this.lastError;
    if (this.exited) return `cloudflared 가 끝났습니다(${this.exited.code ?? this.exited.signal ?? '?'})`;
    return '';
  }

  /** what 이 'url' 이면 주소를, 'connected' 면 연결을 기다린다. 끝나거나 시간이 지나거나 취소되면 던진다. */
  waitFor(what, { timeoutMs = 60_000, signal } = {}) {
    const done = what === 'url' ? () => this.url : () => (this.connections > 0 ? true : null);
    if (done()) return Promise.resolve(done());
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.off(what, onEvent); this.off('exit', onExit); signal?.removeEventListener('abort', onAbort); };
      const onEvent = () => { cleanup(); resolve(done()); };
      const onExit = () => { cleanup(); reject(new Error(this.reason() || 'cloudflared 가 끝났습니다')); };
      const onAbort = () => { cleanup(); reject(signal.reason ?? new Error('취소')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`터널이 ${Math.round(timeoutMs / 1000)}초 안에 ${what === 'url' ? '주소를 받지' : '연결되지'} 못했습니다${this.lastError ? `: ${this.lastError}` : ''}`)); }, timeoutMs);
      if (this.exited) { onExit(); return; }
      this.on(what, onEvent);
      this.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 끈다(SIGTERM, 5초 안에 끝나지 않으면 SIGKILL) */
  stop() {
    const child = this.child;
    if (!child || this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 이미 끝남 */ } }, 5000);
      this.once('exit', () => { clearTimeout(timer); resolve(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
    });
  }

  /** 프로세스가 끝날 때(동기) — 남기지 않는다 */
  killNow() {
    if (this.child && !this.exited) { try { this.child.kill('SIGKILL'); } catch { /* 이미 끝남 */ } }
  }
}
