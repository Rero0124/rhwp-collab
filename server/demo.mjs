// 12단계 T3 공개 데모 꼴(COLLAB_DEMO=1 — docs/collab-stage12.md T3, 규약 docs/collab-protocol.md §5 "데모 끝점", README "공개 데모").
//
// 누구나 설치 없이 들어와 공동편집을 해 볼 수 있게 하되, 인터넷에 여는 서버라 남용을 막는 쪽으로 묶는다. 데모는 운영 꼴 위에 얹는다
// (server/profile.mjs 의 운영 꼴 검사를 그대로 받는다). 데모가 바꾸는 것만 여기 모은다.
//
//   - 문서는 메모리에만 둔다. 저장소(COLLAB_DATA_DIR)를 주면 시작하지 않는다 — "문서는 곧 지워집니다"라는 약속과 어긋나므로.
//   - 방은 데모 끝점(POST /demo/rooms 견본, POST /demo/upload 내 파일)으로만 만든다. POST /rooms 는 없는 끝점(404)이고, 만들기
//     토큰을 밖에 주지 않는다. 링크의 토큰(편집·보기, 이름 없는 초대 토큰)은 서버가 방을 만들 때 만들고 방 수명이 끝날 때 함께 끝난다.
//   - 인증: COLLAB_AUTH 가 없으면 hs256 비밀키를 실행할 때 메모리에서 만든다(서버를 다시 띄우면 모든 링크가 무효 — 방도 메모리에만
//     있으니 같이 사라진다). COLLAB_AUTH=hs256 과 비밀키를 주면 그것을 쓴다. 서버가 토큰을 만들 수 없는 방식(url·none)은 시작하지 않는다.
//   - 운영 꼴에서 반드시 줘야 하는 값 가운데 데모가 스스로 정하는 것: 출처 목록(주지 않으면 같은 출처만 — 운영 꼴의 목록보다 좁다),
//     끼워 쓰기 출처(주지 않으면 self), CSP(주지 않으면 recommended), 메시지 상한(주지 않으면 16MB — 운영 꼴 기본 64MB 보다 낮게).
//   - 방 수명: 참여자가 모두 나가고 idle 이 지나면, 또 만든 지 maxAge 가 지나면 방을 지우고 들어와 있는 사람은 no-room 으로 끝낸다
//     ("방이 없습니다. 공동편집이 끝나 방이 정리되었거나…"). 서버가 sweepMs 마다 훑는다.
//   - 묶음: 동시 방 수(503 demo-full), 올리는 문서 크기(413 too-large), 주소마다 방 만들기 수(429 rate-limited), 방마다 참여자 수
//     (limited connections scope room — 편집기는 안내 뒤 30초 뒤 다시 붙는다).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hs256Auth, parseDuration } from './auth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 데모 첫 화면(외부 CDN 없음 — 인라인 스크립트·스타일, CSP 는 그 해시로) */
export const DEMO_PAGE = path.join(here, 'public', 'demo.html');
/** 견본 문서 — scripts/make-demo-samples.mjs 가 만든다(이 저장소가 만든 문서만) */
export const DEMO_SAMPLE_DIR = path.join(here, 'demo', 'samples');
export const DEMO_SAMPLES = Object.freeze([
  Object.freeze({ id: 'school-duties', title: '학교 행사 업무 분장(HWPX)', file: 'school-duties.hwpx' }),
  Object.freeze({ id: 'field-trip', title: '현장 체험 학습 참가 신청서(HWP)', file: 'field-trip.hwp' }),
]);
/** 데모 링크의 입장 이름 — 편집 링크 둘(같은 방에 다른 이름, 창 두 개로 열어 보게)과 보기 링크 */
export const DEMO_EDIT_NAMES = Object.freeze(['참여자1', '참여자2']);
export const DEMO_VIEW_NAME = '보는 사람';

export const DEMO_DEFAULTS = Object.freeze({
  /** 참여자가 모두 나간 뒤 방을 지우기까지(ms) — COLLAB_DEMO_ROOM_IDLE */
  idleMs: 10 * 60_000,
  /** 방을 만든 뒤 지우기까지(ms) — COLLAB_DEMO_ROOM_MAX_AGE */
  maxAgeMs: 3 * 3_600_000,
  /** 동시에 있을 수 있는 방 수 — COLLAB_DEMO_MAX_ROOMS. 방마다 정본 워커(rhwp WASM)가 하나씩 떠 메모리를 쓴다 */
  maxRooms: 30,
  /** 올리는 문서 크기 상한(바이트) — COLLAB_DEMO_MAX_UPLOAD_BYTES */
  maxUploadBytes: 3 * 1024 * 1024,
  /** 주소마다 createWindowMs 안에 만들 수 있는 방 수 — COLLAB_DEMO_CREATE_LIMIT·COLLAB_DEMO_CREATE_WINDOW */
  createLimit: 5,
  createWindowMs: 10 * 60_000,
  /** 방마다 동시에 들어와 있을 수 있는 연결 수 — COLLAB_DEMO_MAX_PARTICIPANTS */
  maxParticipants: 10,
  /** 데모 꼴의 메시지 상한 기본값(COLLAB_MAX_MESSAGE_BYTES 가 없을 때) — 3MB 문서의 결과 전송이 넉넉히 들어간다 */
  maxMessageBytes: 16 * 1024 * 1024,
  /** 방 수명을 훑는 주기(ms) */
  sweepMs: 30_000,
});

const INTEGER_KEYS = ['idleMs', 'maxAgeMs', 'maxRooms', 'maxUploadBytes', 'createLimit', 'createWindowMs', 'maxParticipants', 'sweepMs'];

/**
 * 데모 설정을 채우고 검사한다. true 면 기본값, 객체면 준 키만 덮는다(clock: 시험이 끼우는 시계 — ms 를 돌려주는 함수). 틀리면 던진다
 * (시작 거부).
 */
export function demoConfig(input) {
  const given = input === true ? {} : { ...input };
  const out = { ...DEMO_DEFAULTS, ...given };
  for (const key of INTEGER_KEYS) {
    if (!Number.isSafeInteger(out[key]) || out[key] <= 0) throw new Error(`데모 꼴 설정 ${key} 는 양의 정수다 (지금 ${out[key]})`);
  }
  if (out.clock !== undefined && typeof out.clock !== 'function') throw new Error('데모 꼴 설정 clock 은 함수다');
  return Object.freeze(out);
}

/** 환경 변수 → 데모 설정(COLLAB_DEMO=1 이 아니면 null). 기간은 30m·3h·초 단위 숫자(parseDuration) */
export function demoFromEnv(env = process.env) {
  const flag = env.COLLAB_DEMO ?? '';
  if (flag === '' || flag === '0') return null;
  if (flag !== '1') throw new Error(`COLLAB_DEMO 는 1 | 0 중 하나다 (지금 ${flag})`);
  const out = {};
  const ms = (name, key) => { if (env[name]) out[key] = parseDuration(env[name], 0) * 1000; };
  const int = (name, key) => { if (env[name] !== undefined && env[name] !== '') out[key] = Number(env[name]); };
  ms('COLLAB_DEMO_ROOM_IDLE', 'idleMs');
  ms('COLLAB_DEMO_ROOM_MAX_AGE', 'maxAgeMs');
  ms('COLLAB_DEMO_CREATE_WINDOW', 'createWindowMs');
  int('COLLAB_DEMO_MAX_ROOMS', 'maxRooms');
  int('COLLAB_DEMO_MAX_UPLOAD_BYTES', 'maxUploadBytes');
  int('COLLAB_DEMO_CREATE_LIMIT', 'createLimit');
  int('COLLAB_DEMO_MAX_PARTICIPANTS', 'maxParticipants');
  return demoConfig(out);
}

/** COLLAB_AUTH 가 없을 때의 확인 방식: 실행할 때 메모리에서 만든 비밀키의 hs256(운영 꼴 규칙 — strict). 비밀키는 밖에 내지 않는다 */
export function demoAuth() {
  const auth = hs256Auth(randomBytes(32), { strict: true });
  return Object.assign(auth, { generated: true });
}

/** 견본 문서를 읽는다 → Map(id → {id, title, format, bytes}). 없으면 던진다(시작 거부) */
export function loadDemoSamples(dir = DEMO_SAMPLE_DIR) {
  const out = new Map();
  for (const s of DEMO_SAMPLES) {
    let bytes;
    try { bytes = readFileSync(path.join(dir, s.file)); } catch (error) { throw new Error(`데모 견본 문서를 읽지 못했다(${s.file} — scripts/make-demo-samples.mjs): ${error.message}`); }
    out.set(s.id, { id: s.id, title: s.title, format: path.extname(s.file).slice(1), bytes });
  }
  return out;
}

/**
 * 방의 링크들(같은 출처 기준의 상대 주소 — 데모 첫 화면이 자기 출처로 푼다. 서버는 앞단 터널 뒤의 바깥 주소를 모른다).
 * 편집기는 빈 ?collab 이면 같은 출처의 웹소켓(서버가 경로를 정했으면 /healthz 의 wsPath)으로 붙는다.
 */
export function demoLinks(room, invite) {
  const link = (token, name) => `/?collab#${new URLSearchParams({ token, room, name })}`;
  return { edit: DEMO_EDIT_NAMES.map((name) => link(invite.edit, name)), view: link(invite.view, DEMO_VIEW_NAME) };
}
