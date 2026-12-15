// 12단계 T2: 설정 화면 뒤의 실행기 — 고른 방식으로 공동편집 서버(같은 프로세스의 startServer)와 터널을 띄우고, 상태와 들어갈
// 주소를 설정 화면에 준다.
//
// 상태(phase): idle(아직 고르지 않음) | starting | downloading(cloudflared 받는 중) | tunnel(터널 연결 중) | running | failed | stopped
// 방식을 다시 고르면 지금 실행을 취소하고(받기·터널 기다림도) 서버와 터널을 끈 뒤 새로 띄운다. 실행은 한 번에 하나씩 차례로 한다.
//
// 비밀값(서명 키·관리 키·터널 토큰)은 상태·기록에 싣지 않는다. 기록 줄은 모두 scrub 을 거친다(값이 섞여 들어와도 가린다).
// 상태에 싣는 비밀은 관리자 링크의 만들기 토큰 하나다(설정 화면이 보여 주라고 있는 것 — 루프백 + 일회용 열쇠 뒤에서만 나간다).
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { ensureLanCert } from './cert.mjs';
import { Tunnel, ensureCloudflared, namedTunnelArgs, quickTunnelArgs } from './cloudflared.mjs';
import {
  PRODUCTION_MODES, SetupInputError, ensureSecrets, extractTunnelToken, modeOrigins, normalizeConfig, optionsFromEnv, readConfig,
  serverEnv, writeConfig,
} from './config.mjs';
import { readTrimmed, writeFileAtomic, writePrivateFile } from './files.mjs';
import { currentLanAddresses, lanNames } from './lan.mjs';

/** 관리자 링크(만들기 토큰)의 수명(초). 설정 화면을 보는 동안 남은 시간이 한 시간 아래로 내려가면 새로 만든다 */
export const ADMIN_LINK_TTL_SEC = 24 * 3600;
const ADMIN_LINK_RENEW_SEC = 3600;
/** 기록으로 보여 줄 줄 수 */
const LOG_LINES = 120;
export const MASK = '[가림]';

/** 시작 오류 → 읽을 수 있는 까닭 */
export function friendlyError(error, port) {
  switch (error?.code) {
    case 'EADDRINUSE': return `포트 ${port} 을(를) 다른 프로그램이 쓰고 있습니다. 그 프로그램을 끄거나 아래 '자세히'에서 포트를 바꾸세요`;
    case 'EACCES': return `포트 ${port} 을(를) 쓸 권한이 없습니다. 아래 '자세히'에서 다른 포트를 고르세요`;
    case 'EADDRNOTAVAIL': return '이 PC 의 주소에서 받을 수 없습니다. 네트워크 연결을 확인하세요';
    default: return String(error?.message ?? error);
  }
}

export class SetupController {
  /**
   * @param {{
   *   paths: ReturnType<typeof import('./config.mjs').dataPaths>, staticDir?: string|null, out?: (line: string) => void,
   *   startServerFn: (opts: object) => any, lanFn?: () => Promise<string[]> | string[], hostnameFn?: () => string, spawnFn?: typeof spawn,
   *   cloudflaredFn?: typeof ensureCloudflared, now?: () => number, tunnelTimeoutMs?: number, baseEnv?: object,
   * }} opts
   */
  constructor({ paths, staticDir = null, out = console.log, startServerFn, lanFn = currentLanAddresses, hostnameFn = () => os.hostname(), spawnFn = spawn,
    cloudflaredFn = ensureCloudflared, now = () => Date.now(), tunnelTimeoutMs = 60_000, baseEnv = process.env }) {
    this.paths = paths;
    this.staticDir = staticDir && existsSync(staticDir) && statSync(staticDir).isDirectory() ? staticDir : null;
    this.staticMissing = Boolean(staticDir) && !this.staticDir;
    this.out = out;
    this.startServerFn = startServerFn;
    this.lanFn = lanFn;
    this.hostnameFn = hostnameFn;
    this.spawnFn = spawnFn;
    this.cloudflaredFn = cloudflaredFn;
    this.now = now;
    this.tunnelTimeoutMs = tunnelTimeoutMs;
    this.baseEnv = baseEnv;
    this.config = readConfig(paths);
    this.phase = 'idle';
    this.message = this.config ? '' : '아직 방식을 고르지 않았습니다';
    this.progress = null;
    this.runningMode = null;
    this.origins = [];
    this.certCreated = false;
    this.tunnelVersion = null;
    this.logLines = [];
    this.secrets = new Set();
    this.server = null;
    this.tunnel = null;
    this.auth = null;
    this.admin = null;
    this.abort = null;
    this.chain = Promise.resolve();
  }

  /** 비밀값을 가린다(16자 이상인 값만 — 짧은 값이 낱말을 지우지 않게) */
  scrub(text) {
    let s = String(text);
    for (const secret of this.secrets) if (secret && secret.length >= 16) s = s.split(secret).join(MASK);
    return s;
  }

  log(line) {
    const s = this.scrub(line);
    this.logLines.push(s);
    if (this.logLines.length > LOG_LINES) this.logLines.shift();
    this.out(s);
  }

  #set(fields) { Object.assign(this, fields); }

  /** 설정 화면에 주는 상태(비밀값 없음 — 관리자 링크의 만들기 토큰만) */
  state() {
    const running = this.phase === 'running';
    if (running && this.auth?.issue && (!this.admin || this.admin.exp - this.now() / 1000 < ADMIN_LINK_RENEW_SEC)) this.#mintAdmin();
    const local = this.runningMode === 'local';
    const addresses = running ? this.origins.map((o) => ({
      url: local ? `${o}/?collab` : `${o}/`,
      upload: local || !this.admin ? `${o}/upload` : `${o}/upload#token=${this.admin.token}`,
    })) : [];
    return {
      config: this.config,
      hasTunnelToken: existsSync(this.paths.tunnelToken),
      phase: this.phase,
      message: this.message,
      progress: this.progress,
      mode: this.runningMode,
      addresses,
      adminExpiresAt: running && this.admin ? new Date(this.admin.exp * 1000).toISOString() : null,
      certCreated: this.certCreated,
      tunnelVersion: this.tunnelVersion,
      staticMissing: this.staticMissing,
      dataDir: this.paths.root,
      log: [...this.logLines],
    };
  }

  #mintAdmin() {
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + ADMIN_LINK_TTL_SEC;
    this.admin = { token: this.auth.issue({ sub: 'setup:admin', name: '관리자', room: '*', scope: 'create', iat, exp }), exp };
  }

  /**
   * 화면에서 고른 방식으로 바꾼다. 값이 틀리면 SetupInputError 를 던진다(아무것도 바꾸지 않음). 설정을 저장하고 실행을 시작한 뒤
   * 곧바로 돌아온다(실행은 settled() 로 기다린다).
   */
  apply(input) {
    const config = normalizeConfig(input ?? {}, this.config);
    let token = null;
    if (config.mode === 'domain') {
      if (typeof input.token === 'string' && input.token.trim()) token = extractTunnelToken(input.token);
      else if (!existsSync(this.paths.tunnelToken)) throw new SetupInputError('Cloudflare 터널 토큰을 넣으세요');
    }
    if (token) {
      this.secrets.add(token);
      writePrivateFile(this.paths.tunnelToken, token);
    }
    writeConfig(this.paths, config);
    this.config = config;
    this.#launch(config);
    return this.state();
  }

  /** 저장한 설정으로 다시 띄운다(처음 실행에 설정이 있으면, 또는 '다시 시작') */
  restart() {
    if (!this.config) throw new SetupInputError('먼저 방식을 고르세요');
    this.#launch(this.config);
    return this.state();
  }

  /** 서버와 터널을 끈다 */
  async stop({ quiet = false } = {}) {
    this.abort?.abort(new Error('멈춤'));
    this.abort = null;
    const done = this.chain.then(() => this.#teardown());
    this.chain = done.catch(() => {});
    await done;
    if (!quiet) this.#set({ phase: 'stopped', message: '멈췄습니다. 방식을 고르거나 다시 시작하면 다시 엽니다', progress: null });
  }

  /** 지금 실행이 끝날 때까지(시험용) */
  settled() { return this.chain; }

  /** 프로세스가 끝날 때(동기) — 터널 자식 프로세스를 남기지 않는다 */
  killNow() { this.tunnel?.killNow(); }

  #launch(config) {
    this.abort?.abort(new Error('다른 방식을 고름'));
    const ac = new AbortController();
    this.abort = ac;
    this.#set({ phase: 'starting', message: '시작하는 중입니다', progress: null, runningMode: config.mode, origins: [] });
    this.chain = this.chain.then(() => this.#run(config, ac.signal)).catch((error) => this.log(`설정 실행 오류: ${error?.stack ?? error}`));
  }

  async #teardown() {
    const { tunnel, server } = this;
    this.tunnel = null;
    this.server = null;
    this.auth = null;
    this.admin = null;
    this.origins = [];
    await tunnel?.stop();
    await server?.close();
  }

  async #run(config, signal) {
    await this.#teardown();
    if (signal.aborted) return;
    this.#set({ phase: 'starting', message: '서버를 시작하는 중입니다', progress: null, runningMode: config.mode, certCreated: false });
    try {
      let lanIps = [];
      let tunnelUrl = null;
      if (PRODUCTION_MODES.includes(config.mode)) {
        const s = ensureSecrets(this.paths);
        this.secrets.add(s.authSecret);
        this.secrets.add(s.adminKey);
      }
      if (config.mode === 'lan') {
        lanIps = await this.lanFn();
        if (lanIps.length === 0) throw new Error('이 PC 에 내부망 주소가 없습니다. 와이파이나 랜선 연결을 확인하세요');
        const cert = ensureLanCert({ certFile: this.paths.tlsCert, keyFile: this.paths.tlsKey }, { ips: [...lanIps, '127.0.0.1'], dnsNames: lanNames(this.hostnameFn()) });
        this.certCreated = cert.created;
        if (cert.created) this.log('내부 연결용 인증서를 새로 만들었습니다(브라우저 경고를 한 번 넘겨야 합니다)');
      }
      if (config.mode === 'quick' || config.mode === 'domain') {
        tunnelUrl = await this.#startTunnel(config, signal);
      }
      const env = serverEnv(config, { paths: this.paths, staticDir: this.staticDir, lanIps, tunnelUrl });
      const options = optionsFromEnv(env, { log: (m) => this.log(String(m)), baseEnv: this.baseEnv });
      const server = this.startServerFn(options);
      this.server = server;
      this.auth = options.auth;
      try {
        await server.ready;
      } catch (error) {
        throw new Error(friendlyError(error, config.port));
      }
      signal.throwIfAborted();
      if (this.tunnel) {
        this.#set({ phase: 'tunnel', message: '터널이 Cloudflare 에 붙기를 기다리는 중입니다' });
        try {
          await this.tunnel.waitFor('connected', { timeoutMs: this.tunnelTimeoutMs, signal });
        } catch (error) {
          if (signal.aborted) throw error;
          throw new Error(`터널이 Cloudflare 에 붙지 못했습니다: ${error?.message ?? error}${config.mode === 'domain' ? ' — 터널 토큰과 Cloudflare 의 터널 설정을 확인하세요' : ''}`);
        }
      }
      this.origins = modeOrigins(config, { lanIps, tunnelUrl });
      if (this.auth?.issue) this.#mintAdmin();
      this.#set({ phase: 'running', message: '열려 있습니다', progress: null });
      this.log(`열렸습니다 — 들어갈 주소: ${this.origins.map((o) => `${o}/`).join(', ')} (관리자 링크는 설정 화면에서 봅니다)`);
    } catch (error) {
      if (signal.aborted) return; // 다음 실행이 정리한다
      const message = error instanceof SetupInputError ? error.message : this.scrub(friendlyError(error, config.port));
      this.log(`시작하지 못했습니다: ${message}`);
      await this.#teardown();
      this.#set({ phase: 'failed', message, progress: null });
    }
  }

  /** cloudflared 를 마련하고 띄운다 → 빠른 터널 주소(내 도메인은 null) */
  async #startTunnel(config, signal) {
    this.#set({ phase: 'downloading', message: '터널 프로그램(cloudflared)을 확인하는 중입니다' });
    let got;
    try {
      got = await this.cloudflaredFn({
        binDir: this.paths.binDir,
        signal,
        onProgress: (p) => this.#set({ phase: 'downloading', message: '터널 프로그램(cloudflared)을 받는 중입니다', progress: p }),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(`터널 프로그램(cloudflared)을 마련하지 못했습니다: ${error?.message ?? error}`);
    }
    if (got.downloaded) this.log(`cloudflared ${got.version} 을(를) 받았습니다(체크섬 확인함)`);
    this.tunnelVersion = got.version ?? null;
    // 사용자의 ~/.cloudflared 설정을 읽지 않게 빈 설정 파일을 준다
    if (!existsSync(this.paths.tunnelConfig)) writeFileAtomic(this.paths.tunnelConfig, '# rhwp-collab: 이 PC 의 다른 cloudflared 설정을 읽지 않게 둔 빈 설정\n{}\n');
    signal.throwIfAborted();
    let args;
    if (config.mode === 'domain') {
      if (!existsSync(this.paths.tunnelToken)) throw new SetupInputError('Cloudflare 터널 토큰을 넣으세요');
      this.secrets.add(readTrimmed(this.paths.tunnelToken));
      args = namedTunnelArgs({ tokenFile: this.paths.tunnelToken, configFile: this.paths.tunnelConfig });
    } else {
      args = quickTunnelArgs({ port: config.port, configFile: this.paths.tunnelConfig });
    }
    this.#set({ phase: 'tunnel', message: '터널을 여는 중입니다', progress: null });
    // 터널 토큰이 자식 환경으로도 새지 않게 TUNNEL_* 는 넘기지 않는다
    const env = Object.fromEntries(Object.entries(this.baseEnv).filter(([k]) => !/^TUNNEL_/.test(k)));
    const tunnel = new Tunnel({ bin: got.path, args, spawnFn: this.spawnFn, scrub: (s) => this.scrub(s), env });
    this.tunnel = tunnel;
    tunnel.on('line', (line) => {
      if (/\s(ERR|WRN|FTL)\s/.test(line) || /Registered tunnel connection|trycloudflare\.com/.test(line)) this.log(`[터널] ${line}`);
      else { this.logLines.push(line); if (this.logLines.length > LOG_LINES) this.logLines.shift(); }
    });
    tunnel.on('exit', () => {
      if (this.tunnel !== tunnel || this.phase !== 'running') return;
      const message = `터널이 끊겼습니다${tunnel.reason() ? `: ${tunnel.reason()}` : ''}. '다시 시작'을 누르세요`;
      this.log(message);
      this.#set({ phase: 'failed', message });
    });
    tunnel.start();
    if (config.mode !== 'quick') return null;
    try {
      return await tunnel.waitFor('url', { timeoutMs: this.tunnelTimeoutMs, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(`터널을 열지 못했습니다: ${error?.message ?? error}`);
    }
  }
}
