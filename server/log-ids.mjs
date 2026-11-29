// 9단계 Q8 로그에 남는 식별자 (docs/collab-protocol.md §6 "로그에 남는 것").
//
// 서버 로그는 방 이름·사용자 식별자(sub)·표시 이름을 남긴다. COLLAB_LOG_IDS 로 줄인다:
//   plain  그대로(개발 꼴 기본)
//   hash   열쇠 붙은 해시(HMAC-SHA256 앞 10자리)로 — `r:…`(방)·`u:…`(sub)·`n:…`(표시 이름). 같은 값은 같은 해시라 운영자가
//          한 사람·한 방의 줄을 이어 볼 수 있다(운영 꼴 기본). 열쇠는 COLLAB_LOG_SALT(또는 _FILE, 16바이트 이상) — 주면 서버를
//          다시 띄워도 같은 해시다. 없으면 프로세스마다 새로 만든다(그 프로세스 안에서만 이어진다 — 시작할 때 알린다).
//          운영자가 찾을 값의 해시: `COLLAB_LOG_SALT=… node server/log-ids.mjs sub <값>`
//   off    남기지 않는다(`r:-`·`u:-`·`n:-`)
// 문서 내용(글자·그림 등)과 토큰·키는 어느 설정에서도 남기지 않는다(server/test/log-ids.test.mjs 가 지킨다).
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LOG_ID_MODES = ['plain', 'hash', 'off'];
const MIN_SALT_BYTES = 16;
const PREFIX = { room: 'r', sub: 'u', name: 'n' };

/** 해시 하나 — 운영자가 찾을 값의 해시를 만들 때도 같은 계산 */
export function logHash(salt, kind, value) {
  return `${PREFIX[kind]}:${createHmac('sha256', salt).update(`${PREFIX[kind]}\0${String(value)}`).digest('hex').slice(0, 10)}`;
}

/** 환경 → {mode, salt: Buffer|null}. mode 는 COLLAB_LOG_IDS, 없으면 운영 꼴은 hash·개발 꼴은 plain */
export function logIdsFromEnv(env = process.env, { profile = 'development' } = {}) {
  const mode = env.COLLAB_LOG_IDS || (profile === 'production' ? 'hash' : 'plain');
  let salt = env.COLLAB_LOG_SALT;
  if (!salt && env.COLLAB_LOG_SALT_FILE) salt = readFileSync(env.COLLAB_LOG_SALT_FILE, 'utf8').replace(/\r?\n$/, '');
  return { mode, salt: salt ? Buffer.from(salt, 'utf8') : null };
}

/**
 * 로그에 쓸 식별자 꼴 → { mode, salted, room(v), sub(v), name(v), path(p) }. path 는 URL 경로의 `/rooms/<방>` 을 방 꼴로 바꾼다.
 * 값이 null·undefined 면 '-'(꼴 그대로).
 */
export function createLogIds({ mode = 'plain', salt = null } = {}) {
  if (!LOG_ID_MODES.includes(mode)) throw new Error(`COLLAB_LOG_IDS 는 ${LOG_ID_MODES.join(' | ')} 중 하나다 (지금 ${mode})`);
  if (salt !== null && Buffer.from(salt).length < MIN_SALT_BYTES) throw new Error(`COLLAB_LOG_SALT 는 ${MIN_SALT_BYTES}바이트 이상이어야 한다`);
  const key = salt ? Buffer.from(salt) : randomBytes(32);
  const one = (kind) => (v) => {
    if (v === null || v === undefined) return '-';
    if (mode === 'plain') return String(v);
    if (mode === 'off') return `${PREFIX[kind]}:-`;
    return logHash(key, kind, v);
  };
  const room = one('room');
  return {
    mode,
    salted: salt !== null,
    room,
    sub: one('sub'),
    name: one('name'),
    path: (p) => (mode === 'plain' ? p : String(p).replace(/^\/((?:admin\/)?rooms)\/([^/]+)/, (_, head, r) => {
      let name = r;
      try { name = decodeURIComponent(r); } catch { /* 그대로 */ }
      return `/${head}/${room(name)}`;
    })),
  };
}

// 운영자용: 찾을 값의 해시를 찍는다 — COLLAB_LOG_SALT=… node server/log-ids.mjs <room|sub|name> <값>
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [kind, value] = process.argv.slice(2);
  const { salt } = logIdsFromEnv(process.env);
  if (!PREFIX[kind] || value === undefined || !salt) {
    console.error('쓰는 법: COLLAB_LOG_SALT=<서버와 같은 값> node server/log-ids.mjs <room|sub|name> <값>');
    process.exit(2);
  }
  console.log(logHash(salt, kind, value));
}
