// 접속 인증 (docs/collab-stage5.md D0·D1, 규약 docs/collab-protocol.md §2).
//
// 서버의 인증은 `verify(token, room) → {sub, name, scope}` 하나로 모은다. 확인 방식(COLLAB_AUTH)은 이것의 구현이다.
//   none   확인하지 않는다(루프백 기본값). 모두 edit 권한, sub 없음
//   hs256  JWT HS256 을 공유 비밀키로 확인한다(COLLAB_AUTH_SECRET 또는 COLLAB_AUTH_SECRET_FILE)
//   url    바깥 시스템(COLLAB_AUTH_URL)에 {token, room} 을 POST 하고 {ok, sub, name, scope} 를 받는다
// 바깥 시스템이 자기 검증 함수를 끼우려면 `startServer({ auth: { mode: '이름', verify } })` 로 넘긴다.
//
// 실패는 `AuthError(reason)` 로 던진다. reason 은 규약의 이유 코드(UNAUTHORIZED_REASONS)다.
// room 이 null 이면 방을 확인하지 않는다(방 만들기 API — 방 이름은 서버가 정한다).
//
// 9단계 P3: 확인 결과의 exp(초)까지만 연결을 둔다. url 방식은 연결 중에도 주기적으로 다시 묻는다(recheck). 바깥 시스템이
// 연결을 끊는 관리 API 는 관리 키(COLLAB_ADMIN_KEY)로 부른다(adminKeyFromEnv·adminKeyMatches).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';

/**
 * 규약의 `unauthorized.reason` (docs/collab-protocol.md §2.4). 9단계 P3: revoked(바깥 시스템이 관리 API 로 끊음),
 * changed(다시 물은 확인 결과의 권한·사용자가 바뀜 — 클라이언트는 곧바로 다시 붙어 새 권한으로 들어온다)
 */
export const UNAUTHORIZED_REASONS = ['missing', 'invalid', 'expired', 'room', 'scope', 'no-room', 'unavailable', 'revoked', 'changed'];
/**
 * 권한(scope, 공백으로 구분한 목록 — 함께 줄 수 있다). 클레임이 없으면 edit. docs/collab-protocol.md §2.2
 *   view     문서·다른 사람 커서를 받고 자기 커서를 보낸다. 편집은 못 한다
 *   form     view + 양식만 채운다(누름틀 안 글자, 양식 개체 값) — 서버 정본이 결과로 확인한다(D4)
 *   comment  view + 메모만 단다 — 서버 정본이 결과로 확인한다(D4)
 *   edit     모든 편집
 *   create   방 만들기 API(POST /rooms)
 */
export const SCOPES = ['view', 'form', 'comment', 'edit', 'create'];
/** 방에 들어갈 수 있는 권한(하나라도 있어야 hello 가 통과한다) */
export const JOIN_SCOPES = ['view', 'form', 'comment', 'edit'];
/** 편집을 허용된 부분으로만 좁히는 권한 — 정본이 결과로 확인한다 */
export const CONFINED_SCOPES = ['form', 'comment'];

/**
 * 연결의 편집 권한: 'edit'(모든 편집) | 'confined'(form·comment — kinds 만) | 'none'(view).
 * @param {string[]} scope
 */
export function editPermission(scope) {
  if (scope.includes('edit')) return { level: 'edit', kinds: [] };
  const kinds = CONFINED_SCOPES.filter((s) => scope.includes(s));
  return kinds.length ? { level: 'confined', kinds } : { level: 'none', kinds: [] };
}
/** exp·nbf 의 시계 오차 허용(초) */
export const CLOCK_TOLERANCE_SEC = 30;
/** HS256 비밀키 최소 길이(바이트) — 짧은 키는 시작을 거부한다. 9단계 P3 관리 키도 같다 */
export const MIN_SECRET_BYTES = 32;

export class AuthError extends Error {
  /** hint: 거절을 받은 쪽(바깥 시스템)이 고칠 길 — HTTP 거절 본문에 싣는다(9단계 Q13). 토큰·비밀은 넣지 않는다 */
  constructor(reason, message = reason, { hint = null } = {}) {
    super(message);
    this.reason = UNAUTHORIZED_REASONS.includes(reason) ? reason : 'invalid';
    if (hint) this.hint = hint;
  }
}

/**
 * 9단계 Q13 모든 방 토큰(`room: "*"`)을 어디에 쓰나(COLLAB_WILDCARD_ROOM, hs256 만): `create` 는 방 만들기(방을 정하지 않는 확인 —
 * POST /rooms)에만, `any` 는 방에 들어가기·방 문서 받기에도. 운영 꼴(strict) 기본은 create, 개발 꼴 기본은 any.
 * url 확인은 서버가 방 이름을 바깥 시스템에 넘기고 바깥 시스템이 방마다 판단하므로 해당 없다.
 */
export const WILDCARD_ROOM_MODES = ['create', 'any'];
export const WILDCARD_ROOM_HINT = '모든 방 토큰(room: *)은 방 만들기에만 쓴다 — 방에 들어가거나 문서를 받으려면 방마다 토큰(room: 방 이름)을 만든다(COLLAB_WILDCARD_ROOM)';

/**
 * 6단계 S3 권한 매핑(COLLAB_ROLE_MAP): 바깥 시스템의 역할 이름 → 우리 권한 목록. 값은 공백 구분 문자열 또는 배열.
 * 모르는 권한 이름이 있으면 서버 시작을 거부한다(표 오타로 권한이 조용히 사라지거나 넓어지지 않게).
 * @param {Record<string, string | string[]>} table
 * @returns {Map<string, string[]>}
 */
export function parseRoleMap(table) {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('COLLAB_ROLE_MAP 은 {"역할": "권한 목록"} 꼴의 JSON 객체여야 한다');
  const map = new Map();
  for (const [role, value] of Object.entries(table)) {
    const list = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/\s+/).filter(Boolean);
    const unknown = list.filter((s) => !SCOPES.includes(s));
    if (unknown.length) throw new Error(`COLLAB_ROLE_MAP 의 역할 ${JSON.stringify(role)}: 모르는 권한 ${unknown.join(', ')} (${SCOPES.join(' | ')})`);
    map.set(role, [...new Set(list)]);
  }
  return map;
}
export function loadRoleMap(file) {
  let table;
  try { table = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { throw new Error(`COLLAB_ROLE_MAP 파일을 읽지 못했다: ${error.message}`); }
  return parseRoleMap(table);
}

/**
 * 확인 결과를 규약 모양으로 맞춘다. scope 는 공백으로 구분한 문자열 또는 배열.
 * roles(바깥 시스템의 역할 이름 — 배열, 또는 문자열 하나)는 권한 매핑표로 바꿔 scope 와 합친다. 표에 없는 역할은 아무 권한도
 * 주지 않는다(기본 거부). scope 도 roles 도 없으면 edit. 모르는 권한 이름은 버린다(앞으로 생길 권한을 옛 서버가 넓게
 * 해석하지 않게). 역할 이름은 결과에 남기지 않는다(기록·로그에 가지 않게 — 최종 권한만 welcome.user.scope 로 알린다).
 * 9단계 P3: exp(초 단위 NumericDate)가 있으면 그대로 싣는다 — 서버가 그 시각에 연결을 끊는다(없으면 싣지 않는다).
 * 9단계 P4: strict(운영 꼴)면 scope 도 roles 도 없을 때 edit 로 보지 않는다(아무 권한도 없음 → 방에 들어가지 못함).
 * @param {Map<string, string[]> | null} [roleMap]
 * @param {{ strict?: boolean }} [opts]
 */
export function normalizeUser({ sub, name, scope, roles, exp } = {}, roleMap = null, { strict = false } = {}) {
  const hasScope = scope !== undefined && scope !== null;
  const hasRoles = roles !== undefined && roles !== null;
  let list = [];
  if (hasScope) list.push(...(Array.isArray(scope) ? scope : String(scope).split(/\s+/)));
  if (hasRoles) {
    for (const role of Array.isArray(roles) ? roles : [roles]) list.push(...(roleMap?.get(String(role)) ?? []));
  }
  if (!hasScope && !hasRoles) list = strict ? [] : ['edit'];
  return {
    sub: typeof sub === 'string' && sub ? sub : null,
    name: typeof name === 'string' && name ? name : null,
    scope: [...new Set(list.filter((s) => SCOPES.includes(s)))],
    ...(typeof exp === 'number' && Number.isFinite(exp) ? { exp } : {}),
  };
}

/** 토큰의 room 클레임이 요청한 방을 덮는지. room 이 null 이면 확인하지 않는다. */
export function roomAllowed(claim, room) {
  if (room === null || room === undefined) return true;
  return claim === '*' || claim === room;
}

// ── JWT HS256 ─────────────────────────────────────────────────────────
// 직접 구현한다(설계 결정 Q2): alg 는 정확히 HS256, base64url 은 엄격히, 서명 비교는 길이를 먼저 맞춘 뒤
// timingSafeEqual, exp 필수, nbf 는 있으면, 시계 오차 30초.

const B64URL = /^[A-Za-z0-9_-]*$/;

/** 엄격한 base64url: 알파벳 밖 문자·채움(=)·길이 나머지 1 은 거절, 다시 인코딩해 같아야 한다. */
function b64urlDecode(part) {
  if (typeof part !== 'string' || !B64URL.test(part) || part.length % 4 === 1) throw new AuthError('invalid', 'base64url 이 아니다');
  const buf = Buffer.from(part, 'base64url');
  if (buf.toString('base64url') !== part) throw new AuthError('invalid', 'base64url 이 정규형이 아니다');
  return buf;
}

function jsonPart(part) {
  let value;
  try { value = JSON.parse(b64urlDecode(part).toString('utf8')); } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError('invalid', 'JSON 이 아니다');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AuthError('invalid', '객체가 아니다');
  return value;
}

const hmac = (secret, data) => createHmac('sha256', secret).update(data).digest();

/** 시험·발급 도구용 서명. 서버는 초대 토큰(POST /rooms)을 만들 때만 쓴다. */
export function signHs256(claims, secret) {
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${head}.${body}.${hmac(secret, `${head}.${body}`).toString('base64url')}`;
}

/** HS256 토큰을 확인하고 클레임을 돌려준다(방·권한은 보지 않는다). */
export function verifyHs256(token, secret, { now = Date.now() / 1000, tolerance = CLOCK_TOLERANCE_SEC } = {}) {
  if (typeof token !== 'string' || !token) throw new AuthError('missing', '토큰이 없다');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('invalid', 'JWT 형식이 아니다');
  const [h, p, s] = parts;
  const header = jsonPart(h);
  if (header.alg !== 'HS256') throw new AuthError('invalid', `alg 가 HS256 이 아니다 (${String(header.alg)})`);
  if (header.crit !== undefined) throw new AuthError('invalid', 'crit 헤더는 받지 않는다');
  const given = b64urlDecode(s);
  const expected = hmac(secret, `${h}.${p}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AuthError('invalid', '서명이 맞지 않다');
  const claims = jsonPart(p);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw new AuthError('invalid', 'exp 가 없다');
  if (now >= claims.exp + tolerance) throw new AuthError('expired', '토큰이 만료되었다');
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) throw new AuthError('invalid', 'nbf 가 숫자가 아니다');
    if (now < claims.nbf - tolerance) throw new AuthError('invalid', '아직 쓸 수 없는 토큰이다(nbf)');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) throw new AuthError('invalid', 'sub 가 없다');
  if (typeof claims.room !== 'string' || !claims.room) throw new AuthError('invalid', 'room 이 없다');
  return claims;
}

// ── 확인 방식 ──────────────────────────────────────────────────────────

/** 확인하지 않는다. 누구나 edit·create. 토큰을 실어 와도 보지 않는다. */
export function noneAuth() {
  return { mode: 'none', verify: async () => ({ sub: null, name: null, scope: ['edit', 'create'] }) };
}

/**
 * HS256 공유 비밀키. `issue` 로 초대 토큰을 만들 수 있다. strict(9단계 P4): 권한·역할 없는 토큰은 아무 권한도 없음.
 * wildcardRoom(9단계 Q13): 모든 방 토큰을 방을 정한 확인(hello·방 문서)에도 받는가 — 기본은 strict 면 create(받지 않음)
 */
export function hs256Auth(secret, { tolerance = CLOCK_TOLERANCE_SEC, roleMap = null, strict = false, wildcardRoom = strict ? 'create' : 'any' } = {}) {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8');
  if (key.length < MIN_SECRET_BYTES) throw new Error(`COLLAB_AUTH_SECRET 는 ${MIN_SECRET_BYTES}바이트 이상이어야 한다 (지금 ${key.length})`);
  if (!WILDCARD_ROOM_MODES.includes(wildcardRoom)) throw new Error(`COLLAB_WILDCARD_ROOM 은 ${WILDCARD_ROOM_MODES.join(' | ')} 중 하나다 (지금 ${wildcardRoom})`);
  return {
    mode: 'hs256',
    roleMap,
    /** 9단계 P3: 연결을 끊는 시각 = exp + 이 값(확인이 통과하는 마지막 시각과 같게) */
    tolerance,
    strict,
    wildcardRoom,
    verify: async (token, room) => {
      const claims = verifyHs256(token, key, { tolerance });
      if (!roomAllowed(claims.room, room)) throw new AuthError('room', '토큰의 방이 다르다');
      // Q13: 방을 정한 확인(room 이 있음)에 모든 방 토큰 — create 면 거절(방 만들기는 room 이 null 이라 그대로)
      if (claims.room === '*' && room !== null && room !== undefined && wildcardRoom === 'create') {
        throw new AuthError('room', WILDCARD_ROOM_HINT, { hint: WILDCARD_ROOM_HINT });
      }
      return normalizeUser(claims, roleMap, { strict });
    },
    /** 서명한 토큰을 만든다(초대 토큰·시험). */
    issue: (claims) => signHs256(claims, key),
  };
}

/** 9단계 Q5: url 확인 호출의 시간 제한 범위(ms) */
export const URL_AUTH_TIMEOUT_RANGE = [100, 60_000];
/** 9단계 Q5: 바깥 인증 서버의 답 본문 상한(바이트) — mTLS 호출(https.request)에서 */
const URL_AUTH_MAX_BODY = 1024 * 1024;

/**
 * 9단계 Q5: 클라이언트 인증서(mTLS)·따로 둔 CA 로 부르는 fetch 꼴 함수 — 전역 fetch 는 클라이언트 인증서를 받지 않는다.
 * POST 와 JSON 답만 다룬다(url 확인 호출용). tls = {cert?, key?, ca?} (PEM 바이트·문자열)
 */
export function tlsFetch(tls) {
  return (target, { method = 'POST', headers = {}, body = '', signal } = {}) => new Promise((resolve, reject) => {
    const u = new URL(target);
    if (u.protocol !== 'https:') { reject(new Error('mTLS·CA 설정에는 https 주소가 필요하다')); return; }
    const data = Buffer.from(body);
    const req = https.request(u, {
      method, headers: { ...headers, 'content-length': data.length },
      ...(tls.cert ? { cert: tls.cert } : {}), ...(tls.key ? { key: tls.key } : {}), ...(tls.ca ? { ca: tls.ca } : {}),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > URL_AUTH_MAX_BODY) { req.destroy(new Error('인증 서버 답이 너무 크다')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) req.destroy(signal.reason ?? new Error('취소'));
      else signal.addEventListener('abort', () => req.destroy(signal.reason ?? new Error('시간 초과')), { once: true });
    }
    req.end(data);
  });
}

/**
 * 바깥 시스템에 묻는다: POST url {token, room} → {ok: true, sub, name?, scope?, roles?, exp?} | {ok: false, reason}.
 * 닿지 못하거나(네트워크·시간 초과·5xx) 답이 형식에 맞지 않으면 unavailable — 클라이언트는 다시 붙는다.
 * 10단계 R7: 넘겨주기(3xx)는 따르지 않고 unavailable 로 본다. 통과(ok: true)는 2xx 답에서만 받는다.
 * 9단계 P3: 연결 중에도 서버가 주기적으로 다시 묻는다(recheck). 답의 exp(초)가 있으면 그 시각에 연결을 끊는다.
 * 9단계 Q5 자기 증명: headers(공유 비밀 머리 등)를 호출마다 싣고, tls({cert, key, ca?})면 클라이언트 인증서로 부른다(https 만).
 * timeoutMs 는 URL_AUTH_TIMEOUT_RANGE 안.
 */
export function urlAuth(url, { timeoutMs = 5000, fetchImpl, roleMap = null, strict = false, headers = {}, tls = null } = {}) {
  if (!/^https?:\/\//.test(String(url ?? ''))) throw new Error(`COLLAB_AUTH_URL 이 http(s) 주소가 아니다: ${url}`);
  const [lo, hi] = URL_AUTH_TIMEOUT_RANGE;
  if (!(Number.isInteger(timeoutMs) && timeoutMs >= lo && timeoutMs <= hi)) throw new Error(`COLLAB_AUTH_URL_TIMEOUT_MS 는 ${lo}~${hi} 사이의 정수(ms)다 (지금 ${timeoutMs})`);
  if (tls && !/^https:\/\//.test(url)) throw new Error('COLLAB_AUTH_URL_CERT·_KEY·_CA 는 https 주소(COLLAB_AUTH_URL)에만 쓴다');
  if (tls && Boolean(tls.cert) !== Boolean(tls.key)) throw new Error('COLLAB_AUTH_URL_CERT 와 COLLAB_AUTH_URL_KEY 는 함께 정한다');
  const doFetch = fetchImpl ?? (tls ? tlsFetch(tls) : globalThis.fetch);
  const extra = { ...headers };
  const selfProof = [...(Object.keys(extra).length ? ['header'] : []), ...(tls?.cert ? ['mtls'] : [])];
  let host = '';
  try { host = new URL(url).hostname; } catch { /* 위에서 걸렀다 */ }
  return {
    mode: 'url',
    roleMap,
    /** 9단계 P3: 연결 중에도 주기적으로 다시 묻는다(주기는 서버 설정 COLLAB_AUTH_RECHECK) */
    recheck: true,
    tolerance: 0,
    strict,
    /** 9단계 Q5: 바깥 인증 서버에 이 서버를 증명하는 길(header·mtls) — 비면 증명 없음(꼴 판정이 경고) */
    selfProof,
    /** 9단계 Q5: 루프백이 아닌 http 로 부른다(토큰·비밀이 평문으로 간다) */
    insecureUrl: /^http:\/\//.test(url) && !isLoopback(host),
    timeoutMs,
    verify: async (token, room) => {
      if (typeof token !== 'string' || !token) throw new AuthError('missing', '토큰이 없다');
      let res;
      let body;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { ...extra, 'content-type': 'application/json' },
          body: JSON.stringify({ token, room: room ?? null }),
          // 10단계 R7: 넘겨주기(3xx)를 따르지 않는다 — 따르면 토큰과 자기 증명 머리가 넘겨준 곳으로 가고, 그곳의 답으로 통과한다
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new AuthError('unavailable', `인증 서버에 닿지 못함: ${error?.message ?? error}`);
      }
      // 따르지 않는 호출(mTLS·CA 의 tlsFetch, 끼운 fetch)도 넘겨주기 답의 본문은 보지 않는다
      if (res.status >= 300 && res.status < 400) throw new AuthError('unavailable', `인증 서버가 넘겨주기(${res.status})로 답함 — 따르지 않는다`);
      try {
        body = await res.json();
      } catch (error) {
        throw new AuthError('unavailable', `인증 서버 답을 읽지 못함: ${error?.message ?? error}`);
      }
      if (res.status >= 500) throw new AuthError('unavailable', `인증 서버 오류 ${res.status}`);
      if (!body || typeof body !== 'object') throw new AuthError('unavailable', '인증 서버 답이 객체가 아니다');
      if (body.ok !== true) throw new AuthError(typeof body.reason === 'string' ? body.reason : 'invalid', '인증 서버가 거절함');
      // 통과는 2xx 답에서만(R7)
      if (!(res.status >= 200 && res.status < 300)) throw new AuthError('unavailable', `인증 서버의 통과 답이 2xx 가 아니다(${res.status})`);
      const user = normalizeUser(body, roleMap, { strict });
      if (!user.sub) throw new AuthError('unavailable', '인증 서버 답에 sub 가 없다');
      return user;
    },
  };
}

/** HOST 가 루프백인지(127.0.0.0/8, ::1, localhost). */
export function isLoopback(host) {
  const h = String(host ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost') return true;
  if (isIP(h) === 4) return h.startsWith('127.');
  if (isIP(h) === 6) return h === '::1' || h === '0:0:0:0:0:0:0:1' || /^::ffff:127\./.test(h);
  return false;
}

/**
 * 환경 변수로 확인 방식을 정한다. 기본값: HOST 가 루프백이면 none, 아니면 설정이 없을 때 시작을 거부한다.
 * 루프백이 아닌데 COLLAB_AUTH=none 을 명시하면 허용하고 경고를 남긴다.
 * 9단계 P4: 운영 꼴(profile = production)은 인증이 꺼지면(없음·none) 시작을 거부하고, 권한·역할 없는 토큰을 거절한다(strict).
 */
export function authFromEnv(env = process.env, { host = '127.0.0.1', warn = console.warn, profile = 'development' } = {}) {
  const mode = env.COLLAB_AUTH ?? '';
  const strict = profile === 'production';
  const wildcardRoom = env.COLLAB_WILDCARD_ROOM || null;
  if (wildcardRoom !== null && !WILDCARD_ROOM_MODES.includes(wildcardRoom)) throw new Error(`COLLAB_WILDCARD_ROOM 은 ${WILDCARD_ROOM_MODES.join(' | ')} 중 하나다 (지금 ${wildcardRoom})`);
  if (strict && (mode === '' || mode === 'none')) throw new Error('운영 꼴(COLLAB_PROFILE=production)에는 인증이 필요하다 — COLLAB_AUTH(hs256 | url)를 정한다');
  // 6단계 S3: 바깥 시스템의 역할 → 우리 권한 매핑표(JSON 파일). 표가 잘못되면 시작하지 않는다.
  const roleMap = env.COLLAB_ROLE_MAP ? loadRoleMap(env.COLLAB_ROLE_MAP) : null;
  if (mode === '') {
    if (!isLoopback(host)) throw new Error(`HOST=${host} 는 루프백이 아니다 — COLLAB_AUTH(hs256 | url | none)를 정해야 한다`);
    return noneAuth();
  }
  if (mode === 'none') {
    if (!isLoopback(host)) warn(`경고: HOST=${host} 에서 인증 없이(COLLAB_AUTH=none) 받는다 — 주소를 아는 누구나 들어올 수 있다`);
    return noneAuth();
  }
  if (mode === 'hs256') {
    let secret = env.COLLAB_AUTH_SECRET;
    if (!secret && env.COLLAB_AUTH_SECRET_FILE) secret = readFileSync(env.COLLAB_AUTH_SECRET_FILE, 'utf8').replace(/\r?\n$/, '');
    if (!secret) throw new Error('COLLAB_AUTH=hs256 에는 COLLAB_AUTH_SECRET 또는 COLLAB_AUTH_SECRET_FILE 이 필요하다');
    // 9단계 Q13: 모든 방 토큰의 쓰임(없으면 꼴의 기본 — 운영 create, 개발 any)
    return hs256Auth(secret, { roleMap, strict, ...(wildcardRoom ? { wildcardRoom } : {}) });
  }
  if (mode === 'url') {
    if (!env.COLLAB_AUTH_URL) throw new Error('COLLAB_AUTH=url 에는 COLLAB_AUTH_URL 이 필요하다');
    return urlAuth(env.COLLAB_AUTH_URL, { roleMap, strict, ...urlAuthOptionsFromEnv(env) });
  }
  throw new Error(`모르는 COLLAB_AUTH: ${mode} (none | hs256 | url)`);
}

// ── 9단계 P3 관리 키(서버끼리 인증) ───────────────────────────────────────
// 바깥 시스템이 서버끼리 부르는 관리 API(/admin/…, 방 지우기 등)는 `Authorization: Bearer <관리 키>` 로 부른다. 관리 키는
// COLLAB_ADMIN_KEY 또는 COLLAB_ADMIN_KEY_FILE(끝 줄바꿈 하나를 뗀다). 32바이트 이상이고, JWT 서명 키(COLLAB_AUTH_SECRET)와
// 같으면 시작하지 않는다. 없으면 관리 키 길은 꺼진다.

const digest256 = (value) => createHash('sha256').update(value).digest();

/** 환경 변수의 관리 키 → Buffer | null. 짧거나 서명 키와 같으면 던진다(시작 거부). */
export function adminKeyFromEnv(env = process.env) {
  let key = env.COLLAB_ADMIN_KEY;
  if (!key && env.COLLAB_ADMIN_KEY_FILE) key = readFileSync(env.COLLAB_ADMIN_KEY_FILE, 'utf8').replace(/\r?\n$/, '');
  if (!key) return null;
  const buf = Buffer.from(key, 'utf8');
  if (buf.length < MIN_SECRET_BYTES) throw new Error(`COLLAB_ADMIN_KEY 는 ${MIN_SECRET_BYTES}바이트 이상이어야 한다 (지금 ${buf.length})`);
  let secret = env.COLLAB_AUTH_SECRET;
  if (!secret && env.COLLAB_AUTH_SECRET_FILE) {
    try { secret = readFileSync(env.COLLAB_AUTH_SECRET_FILE, 'utf8').replace(/\r?\n$/, ''); } catch { secret = ''; }
  }
  if (secret && Buffer.from(secret, 'utf8').equals(buf)) throw new Error('COLLAB_ADMIN_KEY 가 COLLAB_AUTH_SECRET 과 같다 — 따로 정한다');
  return buf;
}

/**
 * `Authorization` 머리가 `Bearer <관리 키>` 인지. 다이제스트끼리 견준다(길이·내용이 시간으로 드러나지 않게).
 * @param {string | undefined} header
 * @param {Buffer | null} key
 */
export function adminKeyMatches(header, key) {
  if (!key) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return false;
  return timingSafeEqual(digest256(Buffer.from(m[1], 'utf8')), digest256(key));
}

// ── 9단계 Q5 url 확인 호출의 자기 증명·시간 제한(환경 변수) ───────────────────

/** NAME 또는 NAME_FILE(끝 줄바꿈 하나를 뗀다)의 값. 없으면 null */
function secretFromEnv(env, name) {
  if (env[name]) return env[name];
  const file = env[`${name}_FILE`];
  return file ? readFileSync(file, 'utf8').replace(/\r?\n$/, '') : null;
}
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'host', 'connection', 'transfer-encoding']);

/**
 * url 확인 호출의 설정 → urlAuth 의 {timeoutMs, headers, tls}.
 *   COLLAB_AUTH_URL_TIMEOUT_MS    시간 제한(ms, 기본 5000)
 *   COLLAB_AUTH_URL_SECRET(_FILE) 호출마다 싣는 공유 비밀(32바이트 이상, 관리 키와 달라야 함)
 *   COLLAB_AUTH_URL_HEADER        그 비밀을 실을 머리 이름(기본 authorization — 그때 값은 `Bearer <비밀>`, 그 밖이면 비밀 그대로)
 *   COLLAB_AUTH_URL_CERT·_KEY     클라이언트 인증서·키(PEM 파일, mTLS — https 만), COLLAB_AUTH_URL_CA 는 인증 서버를 확인할 CA(PEM 파일)
 */
export function urlAuthOptionsFromEnv(env = process.env) {
  const out = {};
  if (env.COLLAB_AUTH_URL_TIMEOUT_MS !== undefined && env.COLLAB_AUTH_URL_TIMEOUT_MS !== '') out.timeoutMs = Number(env.COLLAB_AUTH_URL_TIMEOUT_MS);
  const secret = secretFromEnv(env, 'COLLAB_AUTH_URL_SECRET');
  const headerName = (env.COLLAB_AUTH_URL_HEADER || 'authorization').trim();
  if (env.COLLAB_AUTH_URL_HEADER && !secret) throw new Error('COLLAB_AUTH_URL_HEADER 에는 COLLAB_AUTH_URL_SECRET(_FILE) 이 필요하다');
  if (secret) {
    if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) throw new Error(`COLLAB_AUTH_URL_SECRET 은 ${MIN_SECRET_BYTES}바이트 이상이어야 한다`);
    if (!HEADER_NAME.test(headerName) || RESERVED_HEADERS.has(headerName.toLowerCase())) throw new Error(`COLLAB_AUTH_URL_HEADER 가 쓸 수 있는 머리 이름이 아니다: ${headerName}`);
    let admin = null;
    try { admin = secretFromEnv(env, 'COLLAB_ADMIN_KEY'); } catch { admin = null; }
    if (admin && admin === secret) throw new Error('COLLAB_AUTH_URL_SECRET 이 COLLAB_ADMIN_KEY 와 같다 — 방향이 다른 비밀이라 따로 정한다');
    out.headers = { [headerName.toLowerCase()]: headerName.toLowerCase() === 'authorization' ? `Bearer ${secret}` : secret };
  }
  const read = (name) => (env[name] ? readFileSync(env[name]) : null);
  const cert = read('COLLAB_AUTH_URL_CERT');
  const key = read('COLLAB_AUTH_URL_KEY');
  const ca = read('COLLAB_AUTH_URL_CA');
  if (cert || key || ca) out.tls = { ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(ca ? { ca } : {}) };
  return out;
}

/** "24h"·"30m"·"86400" 같은 기간 → 초. */
export function parseDuration(value, fallbackSec) {
  if (value === undefined || value === null || value === '') return fallbackSec;
  const m = /^(\d+)\s*([smhd]?)$/.exec(String(value).trim());
  if (!m) throw new Error(`기간 형식이 아니다: ${value} (예: 86400, 30m, 24h, 7d)`);
  return Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}
