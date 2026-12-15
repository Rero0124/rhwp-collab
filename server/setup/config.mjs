// 12단계 T2: 설정 화면의 설정 — 설정 폴더의 파일들, 고른 방식 → 서버 설정(환경 변수 꼴) → startServer 옵션.
//
// 방식(비개발자가 읽는 이름은 설정 화면에):
//   local   나만 쓰기 — 127.0.0.1, 인증 없음(개발 꼴 그대로). 방은 메모리에만
//   lan     내부 연결 — 0.0.0.0 에서 HTTPS(자체 서명 인증서), 운영 꼴
//   quick   외부 연결 — 127.0.0.1 http + Cloudflare 빠른 터널, 운영 꼴, 프록시 뒤(COLLAB_TRUST_PROXY=1)
//   domain  내 도메인 — 127.0.0.1 http + Cloudflare 터널(토큰), 운영 꼴, 프록시 뒤
// 운영 꼴의 값은 사용자가 정하지 않는다: hs256 비밀키·관리 키는 처음에 만들어 설정 폴더에 두고, 출처 목록은 보여 주는 주소,
// 끼워 쓰기 none, 초대 링크 켬, CSP 권장, 저장소는 설정 폴더 아래, 보존 기한 30일.
//
// 서버 설정은 먼저 환경 변수 꼴(serverEnv — 비밀값은 파일 경로로만 싣는다)로 만들고, server.mjs 가 같은 변수를 읽는 함수로 옵션을
// 짓는다(optionsFromEnv). 그래서 설정 화면으로 띄운 서버와 같은 변수로 `node server/server.mjs` 를 띄운 서버가 같다. 설정 화면이
// 정하지 않는 값(연결 한도, 로그 꼴, 저장 알림 등)은 프로세스의 환경 변수를 그대로 따른다.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { adminKeyFromEnv, authFromEnv } from '../auth.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { limitsFromEnv } from '../limits.mjs';
import { logIdsFromEnv } from '../log-ids.mjs';
import { readTrimmed, writeFileAtomic, writePrivateFile } from './files.mjs';

export const MODES = ['local', 'lan', 'quick', 'domain'];
/** 운영 꼴로 띄우는 방식 */
export const PRODUCTION_MODES = ['lan', 'quick', 'domain'];
export const DEFAULT_PORT = 8787;
export const DEFAULT_SETUP_PORT = 8790;
/**
 * 보존 기한(일). 학교 쓰임을 기준으로 정했다: 한 달 동안 아무도 열지 않은 방은 끝난 일로 보고 문서 사본과 편집 기록을 지운다 —
 * 학생 문서를 끝없이 쌓아 두지 않으면서, 몇 주 쉬었다 다시 여는 방은 남는다. 그 안에 내려받아 둔다(업로드 페이지 안내).
 */
export const RETENTION_DAYS = 30;

export class SetupInputError extends Error {}

/** 설정 폴더 안의 자리 */
export function dataPaths(dataDir) {
  const root = path.resolve(dataDir);
  const secrets = path.join(root, 'secrets');
  return {
    root,
    config: path.join(root, 'setup.json'),
    authSecret: path.join(secrets, 'auth-secret'),
    adminKey: path.join(secrets, 'admin-key'),
    tunnelToken: path.join(secrets, 'cloudflare-token'),
    tlsCert: path.join(root, 'tls', 'cert.pem'),
    tlsKey: path.join(secrets, 'tls-key.pem'),
    binDir: path.join(root, 'bin'),
    tunnelConfig: path.join(root, 'bin', 'cloudflared-config.yml'),
    rooms: path.join(root, 'rooms'),
  };
}

/** 저장한 설정 → { mode, port, domain? } | null(처음이거나 읽지 못함) */
export function readConfig(paths) {
  if (!existsSync(paths.config)) return null;
  try {
    const raw = JSON.parse(readFileSync(paths.config, 'utf8'));
    return normalizeConfig(raw, null);
  } catch {
    return null;
  }
}

export function writeConfig(paths, config) {
  writeFileAtomic(paths.config, `${JSON.stringify(config, null, 2)}\n`);
}

/** collab.example.com, https://collab.example.com/ 등 → 호스트 이름(소문자, 국제 도메인은 punycode) */
export function normalizeDomain(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new SetupInputError('도메인 주소를 넣으세요(예: collab.example.com)');
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { u = null; }
  const bad = !u || !['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash;
  const host = u?.hostname ?? '';
  if (bad || !host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[') || !/^[a-z0-9.-]+$/.test(host) || host.endsWith('.trycloudflare.com')) {
    throw new SetupInputError('도메인 주소는 collab.example.com 처럼 넣습니다(https://, 포트, 경로 없이)');
  }
  return host;
}

/**
 * Cloudflare 터널 토큰(대시보드의 설치 명령에 있는 eyJ… 글자)을 골라낸다. 명령 전체를 붙여 넣어도 토큰만 쓴다. 토큰은 base64 로 된
 * {a: 계정, t: 터널, s: 비밀} JSON 이다. 맞지 않으면 던진다(던지는 말에 넣은 값을 싣지 않는다).
 */
export function extractTunnelToken(input) {
  const candidates = String(input ?? '').match(/eyJ[A-Za-z0-9+/_-]+={0,2}/g) ?? [];
  for (const c of candidates.sort((a, b) => b.length - a.length)) {
    try {
      const obj = JSON.parse(Buffer.from(c.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      if (obj && typeof obj.a === 'string' && typeof obj.t === 'string' && typeof obj.s === 'string') return c;
    } catch { /* 다음 */ }
  }
  throw new SetupInputError('터널 토큰이 아닙니다. Cloudflare 대시보드의 설치 명령에 있는 eyJ 로 시작하는 긴 글자를 넣으세요');
}

/** 화면에서 받은 값 → 저장할 설정. 앞 설정의 포트·도메인을 이어 받는다. */
export function normalizeConfig(input = {}, previous = null) {
  const mode = input?.mode;
  if (!MODES.includes(mode)) throw new SetupInputError('방식을 고르세요');
  const rawPort = input.port ?? previous?.port ?? DEFAULT_PORT;
  const port = typeof rawPort === 'string' && rawPort.trim() === '' ? (previous?.port ?? DEFAULT_PORT) : Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new SetupInputError('포트는 1024 에서 65535 사이의 수입니다');
  const out = { mode, port };
  const domainInput = typeof input.domain === 'string' && input.domain.trim() ? input.domain : previous?.domain;
  if (mode === 'domain') out.domain = normalizeDomain(domainInput);
  else if (domainInput) {
    try { out.domain = normalizeDomain(domainInput); } catch { /* 다른 방식에서는 기억만 — 틀리면 버린다 */ }
  }
  return out;
}

/** 무작위 비밀값(base64url 43자 = 43바이트 — 서버의 최소 32바이트를 넘는다) */
const newSecret = () => randomBytes(32).toString('base64url');

/** hs256 비밀키와 관리 키를 처음에 만든다(있으면 그대로). 둘은 달라야 한다(서버가 같으면 시작하지 않음). */
export function ensureSecrets(paths) {
  if (!existsSync(paths.authSecret)) writePrivateFile(paths.authSecret, newSecret());
  if (!existsSync(paths.adminKey) || readTrimmed(paths.adminKey) === readTrimmed(paths.authSecret)) writePrivateFile(paths.adminKey, newSecret());
  return { authSecret: readTrimmed(paths.authSecret), adminKey: readTrimmed(paths.adminKey) };
}

/** 방식마다 보여 줄 주소의 출처(scheme://host[:port]) */
export function modeOrigins(config, { lanIps = [], tunnelUrl = null } = {}) {
  switch (config.mode) {
    case 'local': return [`http://127.0.0.1:${config.port}`];
    case 'lan': return lanIps.map((ip) => `https://${ip}:${config.port}`);
    case 'quick': return tunnelUrl ? [new URL(tunnelUrl).origin] : [];
    case 'domain': return [`https://${config.domain}`];
    default: return [];
  }
}

/**
 * 고른 방식 → 서버의 환경 변수 꼴(값은 모두 문자열, 비밀값은 파일 경로로만).
 * @param {{mode: string, port: number, domain?: string}} config
 * @param {{ paths: ReturnType<typeof dataPaths>, staticDir?: string|null, lanIps?: string[], tunnelUrl?: string|null }} ctx
 */
export function serverEnv(config, { paths, staticDir = null, lanIps = [], tunnelUrl = null }) {
  const env = { PORT: String(config.port), ...(staticDir ? { COLLAB_STATIC_DIR: staticDir } : {}) };
  if (config.mode === 'local') return { HOST: '127.0.0.1', ...env, COLLAB_PROFILE: 'development', COLLAB_AUTH: 'none' };
  const origins = modeOrigins(config, { lanIps, tunnelUrl });
  if (origins.length === 0) throw new Error(config.mode === 'lan' ? '이 PC 에 내부망 주소가 없습니다' : '터널 주소가 아직 없습니다');
  const production = {
    ...env,
    COLLAB_PROFILE: 'production',
    COLLAB_AUTH: 'hs256',
    COLLAB_AUTH_SECRET_FILE: paths.authSecret,
    COLLAB_ADMIN_KEY_FILE: paths.adminKey,
    COLLAB_ALLOWED_ORIGINS: origins.join(','),
    COLLAB_EMBED_ORIGINS: 'none',
    COLLAB_INVITES: 'on',
    COLLAB_CSP: 'recommended',
    COLLAB_DATA_DIR: paths.rooms,
    COLLAB_RETENTION_DAYS: String(RETENTION_DAYS),
  };
  if (config.mode === 'lan') return { HOST: '0.0.0.0', ...production, COLLAB_TLS_CERT: paths.tlsCert, COLLAB_TLS_KEY: paths.tlsKey };
  // 터널(cloudflared)이 이 PC 안에서 http 로 넘겨준다 — 프록시 하나 뒤
  return { HOST: '127.0.0.1', ...production, COLLAB_TRUST_PROXY: '1' };
}

const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

/**
 * 환경 변수 꼴 → startServer 옵션. server.mjs 가 같은 변수를 읽는 함수(authFromEnv·adminKeyFromEnv·limitsFromEnv·logIdsFromEnv)를
 * 쓴다. 설정 화면이 정하는 값은 프로세스 환경 변수보다 앞선다.
 */
export function optionsFromEnv(env, { log = console.log, baseEnv = process.env } = {}) {
  const profile = env.COLLAB_PROFILE;
  const host = env.HOST;
  const merged = { ...baseEnv, ...env };
  const production = profile === 'production';
  return {
    port: Number(env.PORT),
    host,
    profile,
    // 12단계 T3 데모 꼴은 설정 화면이 쓰지 않는다 — 프로세스 환경의 COLLAB_DEMO 로 바뀌지 않게
    demo: null,
    log,
    auth: authFromEnv(env, { host, profile, warn: log }),
    adminKey: adminKeyFromEnv(env),
    allowedOrigins: env.COLLAB_ALLOWED_ORIGINS ? list(env.COLLAB_ALLOWED_ORIGINS) : null,
    embedOrigins: list(env.COLLAB_EMBED_ORIGINS),
    invites: env.COLLAB_INVITES || (production ? 'off' : 'on'),
    csp: env.COLLAB_CSP || null,
    store: env.COLLAB_DATA_DIR ? new LocalDocStore(env.COLLAB_DATA_DIR) : null,
    retentionDays: env.COLLAB_RETENTION_DAYS ? Number(env.COLLAB_RETENTION_DAYS) : null,
    staticDir: env.COLLAB_STATIC_DIR || null,
    tls: env.COLLAB_TLS_CERT ? { cert: readFileSync(env.COLLAB_TLS_CERT), key: readFileSync(env.COLLAB_TLS_KEY) } : null,
    limits: limitsFromEnv(merged),
    logIds: logIdsFromEnv(merged, { profile }),
  };
}
