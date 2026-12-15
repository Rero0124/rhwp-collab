// cc-rhwp 공동편집 서버. **규약(메시지 형식·토큰·이유 코드·재접속 절차)은 docs/collab-protocol.md 가 정본이다.**
// 메시지를 바꾸면 그 문서를 함께 고친다.
//
// 서버는 순서를 정하고(seq), 정본으로 먼저 검사하고(S3-2), 기록을 디스크에 남긴다(S3-3).
// 한 포트에서 HTTP(S) 와 WebSocket 을 함께 받는다(5단계 D2·D3):
//   WebSocket          공동편집 규약(아무 경로나)
//   POST /rooms        파일로 방 만들기 (scope create)
//   GET  /rooms/{room}/document   방의 최신 문서 파일 (room 이 맞는 토큰)
//   GET  /upload       업로드 페이지(server/public/upload.html)
//   GET  /healthz      {ok, auth: 확인 방식, encryptedAllowed, distributionAllowed, hwp3Allowed, demo?}
//   12단계 T3 데모 꼴(COLLAB_DEMO=1, server/demo.mjs): GET / 와 /demo 데모 첫 화면, GET /demo/info, POST /demo/rooms {sample},
//   POST /demo/upload (본문 = 파일) — 방은 이것으로만 만든다(POST /rooms 는 404)
//   GET  그 밖          COLLAB_STATIC_DIR 의 정적 파일(빌드한 studio)
// 접속 인증(5단계 D1)은 hello 에서 `auth.verify(token, room)`(server/auth.mjs)로 하고, 실패하면 unauthorized 후 닫는다.
// 권한(scope)이 view 인 연결은 편집(ops·base)을 보낼 수 없다 — forbidden 으로 거절하고 연결은 둔다. form·comment 연결은
// base 와 결과 전송(state 가 든 묶음)을 보낼 수 없고(forbidden scope), op 묶음은 정본이 결과로 판정한다(D4).
//
// S3-2 서버 정본(docs/collab-stage3.md): 방마다 워커(`canonical.mjs`)에 같은 엔진으로 정본 문서를 두고, base·ops 를
// 기록하기 전에 정본에 먼저 적용해 본다. rhwp 가 오류를 내면 거절(invalid), 패닉(WASM trap)하면 거절하고 워커를
// 버린 뒤 기준점 + 기록으로 새로 만든다. 정본은 seq 마다 digest 를 가지므로 클라이언트 digest 는 정본 값과
// 비교하고, 다르면 **그 클라이언트에만** diverged 를 보낸다. 끄려면 COLLAB_CANONICAL=0 (또는 canonical: false).
//
// S3-3 영속 저장(COLLAB_DATA_DIR 또는 store, 결정 2026-11-26 "계보 보존"): 방마다 기준점 파일(base) + 그 뒤 기록 전부
// (`doc-store.mjs`). 묶음은 정본 적용 → 디스크에 덧붙이고 fsync → 방송 순서라, 방송했는데 디스크에 없는 기록이 생기지
// 않는다. welcome·재시작 복원은 **마지막 기준점 + 그 뒤 기록** — 기준점은 모두가 같은 바이트를 다시 읽은 지점(처음
// base, 기록 안의 state, 세대 전환 base)뿐이다(다시 읽지 않은 문서를 내보낸 파일은 기준점이 아니다: 편집된 문서는
// 내보내기→다시 읽기가 항등이 아니다). 기록은 세대 전환 때만 비운다 — 방이 10분 빈 뒤 정본을 내보내 새 base 로 쓰고
// 정본도 그 바이트를 다시 읽는다. 사용자 저장본(doc)은 5초 잠잠·마지막 참여자가 나갈 때·종료 때 정본을 내보내 쓴다.
// 엔진 업그레이드: 방의 지문이 다르면 세대 전환으로 시작한다(저장본이 마지막 seq 까지 덮으면 그것을, 아니면 남은
// 기록을 새 엔진으로 재생해 보고 경고).
import { WebSocketServer } from 'ws';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { LocalDocStore, formatOf, isHwp3 } from './doc-store.mjs';
import { Canonical, DEFAULT_PKG } from './canonical.mjs';
import { AuthError, JOIN_SCOPES, adminKeyFromEnv, adminKeyMatches, authFromEnv, editPermission, noneAuth, normalizeUser, parseDuration } from './auth.mjs';
import { createHttpHandler, HttpError, UPLOAD_PAGE } from './http.mjs';
import { RECOMMENDED_EXTERNAL_ORIGINS, editorCsp, embedSources, uploadCsp } from './csp.mjs';
import { PROFILES, checkProfile } from './profile.mjs';
import { CheckSlots, parseRoundtripWorkers } from './check-slots.mjs';
import { createWebhook, webhookFromEnv } from './webhook.mjs';
import { createLogIds, logIdsFromEnv } from './log-ids.mjs';
import {
  CLOSE_HELLO_TIMEOUT, CLOSE_LIMITED, CONNECTION_RETRY_MS, ConcurrentCount, KeyedRate, MAX_CURSOR_BYTES, MAX_PRE_HELLO_BYTES,
  MAX_QUEUED_BATCHES, RateWindow, checkLimits, clientAddress, cursorFields, limitsFromEnv, wsPathMatches,
} from './limits.mjs';
import { assertNodeVersion } from './node-version.mjs';
import { DEMO_DEFAULTS, DEMO_PAGE, DEMO_SAMPLES, demoAuth, demoConfig, demoFromEnv, demoLinks, loadDemoSamples } from './demo.mjs';

// 9단계 Q6: .ts 를 읽기 전에 Node 판을 본다(범위 밖이면 .ts import 의 알기 어려운 오류 대신 분명한 말로 멈춘다)
assertNodeVersion();
const { CATALOG, ENGINE_FINGERPRINT } = await import('../collab-client/src/engine/catalog.ts');

/** digest 를 보관하는 최근 seq 수 (§5 digest 규칙) */
const DIGEST_WINDOW = 64;

function createRoom(name) {
  return {
    name,
    /** 엔진 지문 — 방의 첫 참여자가 정한다. 버전이 다른 클라이언트는 같은 기록을 다르게 재생할 수 있다. */
    engine: undefined,
    seq: 0,
    /** @type {string|null} base64 */
    base: null,
    /** base 를 보내기로 한 참여자. base 가 정해지면 null */
    baseOwner: null,
    /**
     * 9단계 Q2: 메모의 주인 — 메모 id → {key: 만든 사람(memoKey), author: 만들 때의 작성자}. comment 권한의 "자기 메모"는 이것으로
     * 판정한다(표시 이름이 아니라). 저장소가 있으면 meta.json 의 memoOwners 로 남는다.
     * @type {Map<number, {key: string, author: string}>}
     */
    memoOwners: new Map(),
    /** welcome 을 기다리는 참여자 (base 대기) */
    waiting: [],
    /** 기준점(base 또는 마지막 state) 이후의 항목. @type {Array<{seq:number, clientId:string, entries:unknown[]}>} */
    log: [],
    clients: new Set(),
    /** @type {Map<number, {digest:string, clientId:string}>} */
    digests: new Map(),
    /** diverged 를 이미 방송한 seq */
    diverged: new Set(),
    /** S3-2 정본(없으면 순서만 정하는 중계) */
    canonical: null,
    /** 정본 적용을 방 안에서 차례로 — base·ops 처리 사슬 */
    queue: Promise.resolve(),
    /** 정본 digest (seq → digest), 최근 DIGEST_WINDOW 개 */
    canonDigests: new Map(),
    /** S3-3: 세대 — 세대 전환(기록 비움)마다 하나씩. 다른 세대에서 끊긴 참여자는 따라잡지 못한다 */
    generation: 0,
    /** S3-3: 사용자 저장본(doc)이 덮은 seq */
    docSeq: null,
    /**
     * 10단계 R10: 잃음 보고로 저장본을 쓰지 않은 상태(COLLAB_CONTENT_LOSS=block) — {seq, count, codes}. 방에 알린 것이고 welcome 에
     * 싣는다. 뒤의 저장이 되면 null
     */
    lossNotice: null,
    /** 저장본 쓰기·세대 전환 타이머 */
    docTimer: null,
    generationTimer: null,
    /** S3-4: base 가 나타내는 seq — 기록(log)은 이 seq 뒤의 묶음이다. 이 seq 이상에서 끊긴 참여자는 따라잡기 가능 */
    baseSeq: 0,
    /** 이 세대의 기준점(저장소 base)이 덮는 seq — 그 뒤로 편집이 없으면 빈 방이 되어도 세대를 바꾸지 않는다 */
    generationSeq: 0,
    /** 쓸 수 없는 방(복원 실패·업그레이드 절차 위반)의 사유 */
    broken: null,
    /** 5단계 D5: 원래 암호 문서였다(COLLAB_ALLOW_ENCRYPTED 로 받음) — 방의 문서는 암호 없이 오가고 저장된다 */
    encryptedSource: false,
    /** 6단계 S2: 방을 열 때의 왕복 점검 결과 {ok, lost, irDiff} — 못 했으면 {ok: null, reason}(시간 초과·오류). 점검하지 않았거나 도는 중이면 null */
    roundtrip: null,
    /** 6단계 S2: 뒤에서 도는 왕복 점검(warn) — 끝나면 풀린다 */
    roundtripCheck: null,
  };
}

export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
/** 문서 암호의 길이 상한(글자 수 — 인코딩을 푼 뒤) */
const MAX_DOCUMENT_PASSWORD = 256;
/**
 * 요청 머리의 문서 암호(5단계 D5 방 만들기·7단계 C 내려받기). HTTP 머리에는 Latin-1 밖 문자(한글 등)를 실을 수 없으므로
 * `X-Collab-Document-Password-Encoding: uri` 가 있으면 값을 UTF-8 퍼센트 인코딩으로 보고 푼다. 그 머리가 없으면 날 값 그대로
 * (옛 클라이언트, '%' 가 든 ASCII 암호와 헷갈리지 않게). 없거나 빈 값이면 null. 잘못된 인코딩·모르는 인코딩 이름·너무 긴
 * 암호는 400 bad-password. 암호는 저장하지도 기록하지도 않는다.
 */
/** 10단계 R9: 편집기의 "공동편집 시작"이 다시 쓴 바이트를 올린다는 표시(`X-Collab-Start: editor`) */
const fromEditor = (req) => String(req.headers['x-collab-start'] ?? '').trim().toLowerCase() === 'editor';

function documentPassword(req) {
  const raw = req.headers['x-collab-document-password'];
  if (typeof raw !== 'string' || raw === '') return null;
  const encoding = req.headers['x-collab-document-password-encoding'];
  let value = raw;
  if (encoding !== undefined) {
    if (String(encoding).trim().toLowerCase() !== 'uri') {
      throw new HttpError(400, 'bad-password', '모르는 문서 암호 인코딩이다(X-Collab-Document-Password-Encoding 은 uri 만)', { reason: 'bad-password' });
    }
    try {
      value = decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'bad-password', '문서 암호의 퍼센트 인코딩이 잘못됐다', { reason: 'bad-password' });
    }
  }
  if ([...value].length > MAX_DOCUMENT_PASSWORD) {
    throw new HttpError(400, 'bad-password', `문서 암호가 너무 길다(${MAX_DOCUMENT_PASSWORD}자까지)`, { reason: 'bad-password' });
  }
  return value === '' ? null : value;
}

/**
 * 6단계 S2: 왕복 점검 결과를 방 메타·응답·welcome 에 실을 모양으로 — {ok, lost: [{kind, count, detail}], irDiff}.
 * 보조의 결과를 믿되 모양만 다듬는다(detail 은 짧게, 목록은 32개까지).
 */
/** 7단계 B: 배치 점검 항목의 숫자 필드(쪽 수 [원본, 다시 쓴 것], 최대 변위 px, 가장 많이 움직인 쪽 — 1부터) */
function layoutFields(l) {
  const n = (v) => (Number.isFinite(v) ? v : undefined);
  const pages = Array.isArray(l?.pages) && l.pages.length === 2 && l.pages.every(Number.isFinite) ? { pages: [l.pages[0], l.pages[1]] } : {};
  return { ...pages, ...(n(l?.maxDisp) !== undefined ? { maxDisp: l.maxDisp } : {}), ...(n(l?.worstPage) !== undefined ? { worstPage: l.worstPage } : {}) };
}
/**
 * COLLAB_ROUNDTRIP=block 이 방을 만들지 않는 까닭(만들면 null): 점검을 끝내지 못함(`roundtrip-<reason>`), 배치(layout) 말고
 * 잃음이 있음(`roundtrip`), 10단계 R1 — 올린 원본과 견주지 못했거나(sourceSkipped, 원본 없이 부른 no-source 밖) 일부만
 * 견줌(sourceWeak)(`roundtrip-uncompared`). 원본 대조의 빈틈은 roundtripSource 가 optional 이거나, 따로 받기로 한 원래 암호
 * 문서(allowEncrypted 일 때의 encrypted — 기준점이 rhwp 가 풀어 낸 저장본이라 견줄 원본이 없다)·HWP3(10단계 R3 — allowHwp3 일 때의
 * format, 서버에 오는 format 은 HWP3 뿐이다)면 막지 않는다.
 */
export function roundtripBlockReason(rt, { roundtripSource = 'require', allowEncrypted = false, allowHwp3 = false } = {}) {
  if (!rt) return null;
  if (rt.ok === null) return `roundtrip-${rt.reason}`;
  if ((rt.lost ?? []).some((l) => l.kind !== 'layout')) return 'roundtrip';
  if (roundtripSource === 'optional') return null;
  const skipped = rt.sourceSkipped;
  const allowed = (skipped === 'encrypted' && allowEncrypted) || (skipped === 'format' && allowHwp3);
  if (skipped && skipped !== 'no-source' && !allowed) return 'roundtrip-uncompared';
  if (rt.sourceWeak) return 'roundtrip-uncompared';
  return null;
}
function summarizeRoundtrip(r) {
  const lost = Array.isArray(r?.lost) ? r.lost.slice(0, 32).map((l) => ({
    kind: String(l?.kind ?? '?'), count: Number.isFinite(l?.count) ? l.count : 1, ...(l?.detail ? { detail: String(l.detail).slice(0, 200) } : {}),
    ...(l?.kind === 'layout' ? layoutFields(l) : {}),
  })) : [];
  const irDiff = Number.isFinite(r?.irDiff) ? r.irDiff : 0;
  // 9단계 P1: 원본 대조를 하지 못했거나(sourceSkipped — format·unreadable·encrypted·unsupported, 원본 없이 부르면 no-source —
  // 점검 워커는 늘 원본을 넘기고 암호 문서는 encrypted 로 덮는다) 약하게 했다(sourceWeak)
  const word = (v) => (typeof v === 'string' && v ? v.slice(0, 40) : undefined);
  const source = {
    ...(word(r?.sourceSkipped) ? { sourceSkipped: word(r.sourceSkipped) } : {}),
    ...(typeof r?.sourceReason === 'string' && r.sourceReason ? { sourceReason: r.sourceReason.slice(0, 200) } : {}),
    ...(word(r?.sourceWeak) ? { sourceWeak: word(r.sourceWeak) } : {}),
    // 10단계 R2: 엄격한 읽기가 거절해 관대하게 읽어 센 원본 XML 조각 — "원본은 읽혔는가"
    ...(Array.isArray(r?.sourceLenient) && r.sourceLenient.length ? { sourceLenient: r.sourceLenient.slice(0, 8).map((n) => String(n).slice(0, 200)) } : {}),
  };
  return { ok: r?.ok === true && lost.length === 0, lost, irDiff, ...source };
}
/**
 * 9단계 P2: 워커의 손실 보고를 응답·meta 에 실을 모양으로 — {count, losses: [{code, subject, path, reason, resourceId?, text}], known}.
 * 보고가 없는 빌드면 null. 목록은 32개까지, 글은 짧게.
 */
/** 10단계 R10: 잃음 보고의 code 들(겹치지 않게, 8개까지) — 방 알림에 싣는다 */
const lossCodes = (losses) => [...new Set((Array.isArray(losses) ? losses : []).map((l) => l?.code).filter((c) => typeof c === 'string' && c))].slice(0, 8);
/** 10단계 R10: 저장소의 meta 로 "마지막 저장이 잃음 보고로 막혔는가"를 되살린다 — meta.docLoss 가 저장본(docSeq)보다 뒤면 막힌 것 */
function blockedLossNotice(meta) {
  const d = meta?.docLoss;
  if (!d || !Number.isInteger(d.seq) || !(d.count > 0) || d.seq === meta.docSeq) return null;
  return { seq: d.seq, count: d.count, codes: lossCodes(d.losses) };
}
export function summarizeContentLoss(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.losses)) return null;
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const losses = r.losses.slice(0, 32).map((l) => ({
    code: str(l?.code, 40) ?? '?', subject: str(l?.subject, 40) ?? '?', path: str(l?.path, 200) ?? '', reason: str(l?.reason, 60) ?? '?',
    ...(Number.isInteger(l?.resourceId) ? { resourceId: l.resourceId } : {}), ...(str(l?.text, 300) ? { text: str(l.text, 300) } : {}),
  }));
  // 11단계 S3: 엔진이 끝내 모으지 못한 자리의 필드가 있으면 "필드 대조 일부만"(fieldCheck) — 잃음 수에는 넣지 않는다(붙이는 쪽이 고른다)
  const partial = r.fieldCheck?.partial === true ? { fieldCheck: { partial: true, uncovered: Number.isInteger(r.fieldCheck.uncovered) ? r.fieldCheck.uncovered : 0 } } : {};
  return { count: Number.isInteger(r.count) ? r.count : losses.length, losses, known: Number.isInteger(r.known) ? r.known : 0, ...partial };
}

/** 6단계 S2: 점검을 끝내지 못했다(시간 초과·워커 오류) — 결과를 모르므로 통과가 아니다 */
const roundtripUnknown = (reason) => ({ ok: null, reason, lost: [], irDiff: 0 });

/** 5단계 D6: 메모를 만드는 함수와 그 작성자 인자(`json` = {author, text}) */
const MEMO_CREATE = ['insertMemo', 'insertMemoByPath', 'insertMemoReply'];
const memoJsonIndex = (m) => { const i = CATALOG[m]?.params?.indexOf('json') ?? -1; return i >= 0 ? i : { insertMemo: 4, insertMemoByPath: 5, insertMemoReply: 1 }[m]; };
/** 묶음의 메모 만들기 op 중 작성자가 name 과 다른 것이 있으면 그 까닭. 작성자를 읽을 수 없어도 거절한다. */
function memoAuthorViolation(entries, name, shown = (n) => JSON.stringify(n)) {
  for (const e of entries) {
    if (e?.kind !== 'op' || !MEMO_CREATE.includes(e.m) || !Array.isArray(e.a)) continue;
    let author;
    try { author = JSON.parse(e.a[memoJsonIndex(e.m)])?.author; } catch { author = undefined; }
    // 로그에만 쓰는 말 — 이름은 9단계 Q8 COLLAB_LOG_IDS 꼴(shown)로
    if (author !== name) return `${e.m} 의 작성자 ${shown(author ?? null)} ≠ 연결의 이름 ${shown(name)}`;
  }
  return null;
}

/**
 * 9단계 Q2: 메모 주인을 가리는 사람의 열쇠. 자기 sub 가 있는 토큰이면 `sub:<sub>`. 여럿이 나눠 쓰는 토큰(이름 없는 초대 토큰 —
 * 서버가 sub 에 연결마다 꼬리를 붙인다)은 같은 사람을 가릴 수 없으므로 `shared:<토큰의 sub>:<입장 이름>` — 같은 초대 토큰에서
 * 같은 이름으로 들어온 사람끼리만 같은 주인이다. 인증을 끈 서버는 null(모두 edit 라 주인을 볼 일이 없다).
 */
export function memoKeyOf({ sub, authSub, name, shared }) {
  if (shared) return `shared:${authSub ?? 'anonymous'}:${name ?? ''}`;
  return typeof sub === 'string' && sub ? `sub:${sub}` : null;
}
/** 9단계 Q2: 그 사람(memoKey)이 만든 메모 → {id: 만들 때의 작성자} (정본 워커의 memoOwner.owned) */
function ownedMemos(room, key) {
  const out = {};
  if (!key) return out;
  for (const [id, o] of room.memoOwners) if (o.key === key) out[id] = o.author;
  return out;
}
/** 저장소 meta 의 memoOwners({id: {key, author}}) → Map */
const memoOwnersFrom = (obj) => new Map(Object.entries(obj ?? {}).map(([id, o]) => [Number(id), o]).filter(([id, o]) => Number.isInteger(id) && typeof o?.key === 'string'));

/** FILETIME(1601-01-01 UTC 부터 100ns 틱)의 유닉스 기점 — 업스트림 `model/memo_time.rs` 와 같은 값 */
const UNIX_EPOCH_TICKS = 116_444_736_000_000_000n;
/** 9단계 Q3: ms 시각 → 메모 시각(FILETIME 틱, 10진 문자열 — `ctx.memoTime` 의 꼴) */
export const memoTimeOf = (ms) => (UNIX_EPOCH_TICKS + BigInt(Math.floor(ms)) * 10_000n).toString();
/**
 * 9단계 Q3: 메모를 만드는 op(분류표 ctx 에 memoTime)의 시각은 서버가 정한다 — 클라이언트가 보낸 값은 쓰지 않고 `ticks` 로
 * 바꾼다. 바꾼 op 가 있으면 changed(그 묶음은 replaced 로 기록·방송해 보낸 쪽이 서버 값을 받게 한다).
 */
function stampMemoTimes(entries, ticks) {
  let changed = false;
  const out = entries.map((e) => {
    if (e?.kind !== 'op' || !CATALOG[e.m]?.ctx?.includes('memoTime')) return e;
    changed = true;
    return { ...e, ctx: { ...(e.ctx && typeof e.ctx === 'object' ? e.ctx : {}), memoTime: ticks } };
  });
  return { entries: out, changed };
}

/**
 * 5단계 입장 이름: hello 때 한 번 정한다(토큰의 name, 없으면 hello 의 이름). rhwp 가 메모 작성자를 저장할 때 쓰는 규칙
 * (`sanitize_author`: 앞뒤 공백 자르기 → `/`·`\`·`;`·제어 문자(Cc) 빼기, 64 UTF-16 단위가 넘으면 실패)과 같게 다듬고
 * 64 단위로 자른다(서로게이트 쌍은 가르지 않는다). 자르기 뒤 앞뒤 공백이 다시 생길 수 있어 바뀌지 않을 때까지 되풀이한다 —
 * 그래서 이 이름은 rhwp 규칙의 고정점이고, 메모 작성자로 넣으면 그대로 저장된다. 비면 "손님".
 * 이 이름을 welcome.user.name 으로 알려 주고, 메모 작성자 비교·자기 메모 확인·커서 이름에 쓴다.
 */
export const ENTRY_NAME_MAX_UNITS = 64;
const RUST_WHITESPACE = /^[\s\u0085]+|[\s\u0085]+$/g;
const NOT_IN_AUTHOR = /[\/\\;\u0000-\u001f\u007f-\u009f]/g;
export function entryName(raw) {
  let name = typeof raw === 'string' ? raw : '';
  for (;;) {
    let next = name.replace(RUST_WHITESPACE, '').replace(NOT_IN_AUTHOR, '');
    if (next.length > ENTRY_NAME_MAX_UNITS) {
      next = next.slice(0, ENTRY_NAME_MAX_UNITS);
      const last = next.charCodeAt(next.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) next = next.slice(0, -1);
    }
    if (next === name) break;
    name = next;
  }
  return name || '손님';
}

/** COLLAB_TLS_CERT·COLLAB_TLS_KEY(PEM 파일 경로) → { cert, key } | null. 하나만 있으면 시작을 거부한다. */
function tlsFromEnv(env) {
  const { COLLAB_TLS_CERT: cert, COLLAB_TLS_KEY: key } = env;
  if (!cert && !key) return null;
  if (!cert || !key) throw new Error('COLLAB_TLS_CERT 와 COLLAB_TLS_KEY 는 함께 정해야 한다');
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

export function startServer({
  port = 8787, host = '127.0.0.1', log = console.log,
  /**
   * 12단계 T3 공개 데모 꼴(server/demo.mjs): null | true | {idleMs, maxAgeMs, maxRooms, maxUploadBytes, createLimit, createWindowMs,
   * maxParticipants, sweepMs, clock?}. 주지 않으면 COLLAB_DEMO=1 과 COLLAB_DEMO_* 에서. 운영 꼴 위에 얹는다 — 아래 기본값 몇이 바뀐다
   */
  demo = demoFromEnv(process.env),
  /** 9단계 P4: 운영 꼴 — development(기본, 지금 동작) | production(닫힌 쪽이 기본, 빠진 설정이 있으면 시작하지 않음). 데모 꼴은 production */
  profile = process.env.COLLAB_PROFILE || (demo ? 'production' : 'development'),
  delayMs = Number(process.env.COLLAB_DELAY_MS ?? 0),
  maxMessageBytes = Number(process.env.COLLAB_MAX_MESSAGE_BYTES ?? (demo ? DEMO_DEFAULTS.maxMessageBytes : DEFAULT_MAX_MESSAGE_BYTES)),
  canonical = process.env.COLLAB_CANONICAL !== '0',
  pkg = process.env.COLLAB_PKG ?? DEFAULT_PKG,
  canonicalTimeoutMs = Number(process.env.COLLAB_CANONICAL_TIMEOUT_MS ?? 30_000),
  // 정본을 켜면 서버 자신의 엔진이 방의 엔진이다(정본이 그 엔진으로 재생한다). 시험용으로 바꿀 수 있다.
  engine: serverEngine = ENGINE_FINGERPRINT,
  // S3-3 영속 저장. 디렉터리를 주면 로컬 디스크 저장소를 쓴다. 정본이 있어야 한다(저장본·세대 전환 = 정본 내보내기).
  // 12단계 T3: 데모 꼴은 저장소를 쓰지 않는다(주면 아래에서 시작을 거절한다)
  store = process.env.COLLAB_DATA_DIR && !demo ? new LocalDocStore(process.env.COLLAB_DATA_DIR) : null,
  docSaveIdleMs = Number(process.env.COLLAB_DOC_SAVE_IDLE_MS ?? 5000),
  generationIdleMs = Number(process.env.COLLAB_GENERATION_IDLE_MS ?? 600_000),
  // 5단계 D1 접속 인증: { mode, verify(token, room), issue? } (server/auth.mjs). 기본은 환경 변수(COLLAB_AUTH 등) —
  // HOST 가 루프백이면 none, 아니면 설정이 없을 때 시작을 거부한다. 'none' 문자열도 받는다.
  // 12단계 T3: 데모 꼴에서 COLLAB_AUTH 가 없으면 실행할 때 메모리에서 만든 비밀키의 hs256
  auth = demo && !process.env.COLLAB_AUTH ? demoAuth() : authFromEnv(process.env, { host, warn: log, profile }),
  // WebSocket 업그레이드(와 POST /rooms)의 Origin 허용 목록. 같은 출처(Origin 의 호스트 = Host 헤더)는 언제나 허용.
  // 12단계 T3: 데모 꼴에서 주지 않으면 빈 목록 = 같은 출처만
  allowedOrigins = process.env.COLLAB_ALLOWED_ORIGINS ? process.env.COLLAB_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : (demo ? [] : null),
  // 5단계 D2: 빌드한 studio 를 같은 출처로 내준다
  staticDir = process.env.COLLAB_STATIC_DIR || null,
  // 5단계 D2: { cert, key } (PEM 바이트 또는 문자열) 이면 HTTPS/wss 로 뜬다
  tls = tlsFromEnv(process.env),
  // 5단계 D3: POST /rooms 가 만드는 초대 토큰의 수명(초)
  inviteTtlSec = parseDuration(process.env.COLLAB_INVITE_TTL, 86_400),
  // 9단계 P4: POST /rooms 가 초대 토큰을 만들지 — on | off. 운영 꼴의 기본은 off(토큰은 바깥 시스템이 발급)
  invites = process.env.COLLAB_INVITES || (profile === 'production' ? 'off' : 'on'),
  /**
   * 10단계 R9: 편집기에서 공동편집을 시작할지 — on(개발 꼴 기본) | off(운영 꼴 기본). 편집기가 올리는 것은 rhwp 가 이미 다시 쓴
   * 바이트라 원본에만 있던 것을 견줄 수 없다. off 면 그 표시(`X-Collab-Start: editor`)가 붙은 POST /rooms 는 422 editor-start,
   * 인증을 끈 서버의 hello 도 없는 방에는 no-room(인증을 켠 서버처럼 방은 POST /rooms 로만 생긴다). 편집기의 "공동편집 시작"이
   * 연 원본 바이트를 그대로 올리는 것은 업로드와 같아 받는다
   */
  editorStart = process.env.COLLAB_EDITOR_START || (profile === 'production' ? 'off' : 'on'),
  // 5단계 D5: 암호 문서를 받을지. 기본은 막는다(POST /rooms 400 encrypted, 플러그인은 base 를 올리지 않음)
  allowEncrypted = process.env.COLLAB_ALLOW_ENCRYPTED === '1',
  // 9단계 P1: 배포용(복사·인쇄 제한) HWP 를 받을지. 기본은 막는다(POST /rooms 422 distribution) — rhwp 는 저장할 때 이 보호를
  // 풀어 일반 문서로 쓴다(문서 주인이 건 제한이 사라진다)
  allowDistribution = process.env.COLLAB_ALLOW_DISTRIBUTION === '1',
  /**
   * 10단계 R3: HWP 3.0 문서를 받을지(COLLAB_ALLOW_HWP3=1|0). 주지 않으면 운영 꼴은 받지 않고(POST /rooms 422 hwp3 — 열기 전에),
   * 개발 꼴은 받는다. rhwp 는 HWP3 를 HWP5 로 저장하므로 올린 원본과 견주지 못한다(sourceSkipped: format) — 받기로 했으면
   * block 도 이것으로 막지 않는다
   */
  allowHwp3 = process.env.COLLAB_ALLOW_HWP3 ? process.env.COLLAB_ALLOW_HWP3 === '1' : profile !== 'production',
  /**
   * 9단계 P2: 정본이 사용자 저장본(doc.*)을 쓸 때와 GET …/document 때 rhwp 의 내용 손실 보고를 본다 — warn(개발 꼴 기본: 쓰고
   * 알린다 — 응답 머리 X-Collab-Content-Loss, GET …/document/content-loss, meta.docLoss) | block(운영 꼴 기본 — 10단계 R6: 잃음이
   * 있으면 doc.* 를 쓰지 않고 내려받기는 422 content-loss). rhwp 가 곁 자료로 왕복 보존하는 보고는 잃음이 아니다(collab-core
   * content_loss_summary)
   */
  contentLossMode = process.env.COLLAB_CONTENT_LOSS || (profile === 'production' ? 'block' : 'warn'),
  /**
   * 9단계 P6: 보존 기한(일) — 저장소의 방이 이만큼 비어 있으면(메모리에 없고 마지막 활동 meta.lastActive·savedAt 이 그 전)
   * 폴더째 지운다. 서버가 뜰 때와 retentionSweepMs(기본 하루)마다 훑는다. 없으면 지우지 않는다
   */
  retentionDays = process.env.COLLAB_RETENTION_DAYS ? Number(process.env.COLLAB_RETENTION_DAYS) : null,
  retentionSweepMs = 86_400_000,
  // 6단계 S2: 파일로 방을 만들 때 왕복 점검 — warn(결과를 알림, 개발 꼴 기본) | block(통과하지 못하면 422, 운영 꼴 기본 — 10단계 R6) | off
  roundtripMode = process.env.COLLAB_ROUNDTRIP || (profile === 'production' ? 'block' : 'warn'),
  /** 7단계 C: 원래 암호 문서였던 방(encryptedSource)의 내려받기 — require(암호를 걸어서만) | optional */
  encryptedDownload = process.env.COLLAB_ENCRYPTED_DOWNLOAD || 'require',
  /** 6단계 S2: 왕복 점검 시간 상한(ms). 넘으면 점검 워커를 버리고 {ok: null, reason: 'timeout'} */
  roundtripTimeoutMs = Number(process.env.COLLAB_ROUNDTRIP_TIMEOUT_MS ?? 15_000),
  /**
   * 11단계 S1: 왕복 점검 워커를 동시에 몇 개까지 돌릴지 "실행[,기다림]" — 운영 꼴 기본 2, 개발 꼴 기본 4, 기다림은 주지 않으면 실행의
   * 네 배. 넘으면 차례대로 기다리고, 기다림도 차면 POST /rooms 는 503 busy(Retry-After). server/check-slots.mjs
   */
  roundtripWorkers = process.env.COLLAB_ROUNDTRIP_WORKERS || (profile === 'production' ? '2' : '4'),
  /**
   * 7단계 B: 왕복 점검 다음에 배치 점검(모델에서 다시 쓴 뒤 쪽 수·문단·개체 위치가 같은가)도 할지 — on(기본) | off. 같은 시간
   * 상한 안에서. 기본 on 의 근거(업스트림 샘플 441개): 더하는 시간 p90 0.65초, 새 시간 초과 0, 경고 2.3% 모두 실제 차이
   */
  roundtripLayout = process.env.COLLAB_ROUNDTRIP_LAYOUT || 'on',
  /**
   * 10단계 R1: block 이 원본 대조의 빈틈도 막는가 — require(기본: 올린 원본과 견주지 못했거나(sourceSkipped — no-source 밖)
   * 일부만 견줬으면(sourceWeak) 422 roundtrip-uncompared) | optional(표시만 하고 만든다). 따로 받기로 한 원래 암호 문서
   * (COLLAB_ALLOW_ENCRYPTED)는 막지 않는다
   */
  roundtripSource = process.env.COLLAB_ROUNDTRIP_SOURCE || 'require',
  /**
   * 8단계 E2: 정본의 범위 표시 확인 방식 — live(기본: 적용 전 쪽을 S 설치 전에 지금 정본에서 만든다, collabLoadStateHinted) |
   * reload(옛 길: 스냅샷 → 적재 → 스냅샷을 다시 설치해 내보냄). 문제가 보이면 reload 로 바로 되돌릴 수 있게 남긴다
   */
  rangeCheck = process.env.COLLAB_RANGE_CHECK || 'live',
  // 6단계 S3 부품 전용 모드: 바깥 시스템의 iframe 안에서만 쓰인다(허용 출처 목록이 필요하다)
  embedOnly = process.env.COLLAB_EMBED_ONLY === '1',
  // 9단계 P7: 이 목록은 부품 전용이 아니어도 편집기 HTML 의 frame-ancestors 가 된다(self·none 도 받는다, 운영 꼴은 필수)
  // 12단계 T3: 데모 꼴에서 주지 않으면 self(같은 출처의 페이지만 편집기를 넣는다 — 인쇄 등 편집기 자신의 iframe)
  embedOrigins = process.env.COLLAB_EMBED_ORIGINS ? process.env.COLLAB_EMBED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : (demo ? ['self'] : []),
  /** 9단계 P7: 편집기 HTML 의 전체 Content-Security-Policy — null | 'recommended' | 정책 문자열(server/csp.mjs). 데모 꼴 기본은 recommended */
  csp = process.env.COLLAB_CSP || (demo ? 'recommended' : null),
  /** 9단계 P5: 연결·재동기화 한도, 서버 핑, 웹소켓 경로(server/limits.mjs LIMIT_DEFAULTS). 준 키만 기본값을 덮는다 */
  limits = limitsFromEnv(process.env),
  /** 9단계 Q3: 메모 시각에 쓰는 서버 시계(ms). 시험이 바꿔 끼운다 */
  memoClock = () => Date.now(),
  /** 9단계 P3: 관리 키(서버끼리 인증 — /admin/… API, 방 지우기). Buffer·문자열. 없으면 관리 키 길은 꺼진다 */
  adminKey = adminKeyFromEnv(process.env),
  /** 9단계 P3: 다시 묻는 확인 방식(url, 또는 recheck: true 인 끼운 함수)이면 연결 중에도 이 주기(초)마다 다시 묻는다. 0 이면 끔 */
  authRecheckSec = parseDuration(process.env.COLLAB_AUTH_RECHECK, 300),
  /**
   * 9단계 Q1: 저장 알림(웹훅) {url, secret, timeoutMs?, backoffMs?, fetchFn?} | null. 주지 않으면 COLLAB_WEBHOOK_URL·
   * COLLAB_WEBHOOK_SECRET(_FILE)에서(server/webhook.mjs). 없으면 알리지 않는다
   */
  webhook = undefined,
  /** 9단계 Q8: 로그의 식별자 꼴 {mode: plain|hash|off, salt?} — 주지 않으면 COLLAB_LOG_IDS·COLLAB_LOG_SALT(server/log-ids.mjs) */
  logIds = undefined,
} = {}) {
  const lim = checkLimits(limits);
  // 12단계 T3 데모 꼴: 운영 꼴 위에 얹는다. 문서는 메모리에만, 링크 토큰은 서버가 만든다
  const demoCfg = demo ? demoConfig(demo) : null;
  if (demoCfg) {
    if (profile !== 'production') throw new Error(`데모 꼴(COLLAB_DEMO=1)은 운영 꼴 위에서만 돈다 — COLLAB_PROFILE 을 비우거나 production 으로 둔다 (지금 ${profile})`);
    if (store || process.env.COLLAB_DATA_DIR) throw new Error('데모 꼴(COLLAB_DEMO=1)은 문서를 메모리에만 둔다 — COLLAB_DATA_DIR(저장소)을 주지 않는다');
    if (!canonical) throw new Error('데모 꼴(COLLAB_DEMO=1)에는 정본(COLLAB_CANONICAL)이 필요하다 — 올린 문서를 검사하고 방을 만든다');
  }
  if (store && !canonical) throw new Error('영속 저장(store)에는 정본(canonical)이 필요하다');
  if (auth === 'none') auth = noneAuth();
  if (!auth || typeof auth.verify !== 'function') throw new Error('auth 에는 verify(token, room) 가 있어야 한다');
  if (demoCfg && typeof auth.issue !== 'function') throw new Error(`데모 꼴(COLLAB_DEMO=1)에는 서버가 링크 토큰을 만드는 hs256 이 필요하다 — COLLAB_AUTH 를 비우면 실행할 때 비밀키를 만든다 (지금 ${auth.mode})`);
  const authOn = auth.mode !== 'none';
  if (typeof adminKey === 'string') adminKey = Buffer.from(adminKey, 'utf8');
  if (webhook === undefined) webhook = webhookFromEnv(process.env, { adminKey });
  const ids = createLogIds(logIds ?? logIdsFromEnv(process.env, { profile }));
  if (webhook && !(typeof webhook.url === 'string' && webhook.secret)) throw new Error('webhook 에는 url 과 secret 이 있어야 한다');
  if (!(Number.isFinite(authRecheckSec) && authRecheckSec >= 0)) throw new Error(`COLLAB_AUTH_RECHECK 는 0 이상의 기간이다 (지금 ${authRecheckSec})`);
  if (embedOnly) {
    if (embedOrigins.length === 0) throw new Error('COLLAB_EMBED_ONLY=1 에는 COLLAB_EMBED_ORIGINS(허용할 부모 페이지 출처, 쉼표로 구분)가 필요하다');
    for (const o of embedOrigins) {
      let u;
      try { u = new URL(o); } catch { u = null; }
      if (!u || !/^https?:$/.test(u.protocol) || u.origin !== o) throw new Error(`COLLAB_EMBED_ORIGINS 의 값이 출처(scheme://host[:port])가 아니다: ${o}`);
    }
  }
  if (retentionDays !== null && !(Number.isFinite(retentionDays) && retentionDays > 0)) throw new Error(`COLLAB_RETENTION_DAYS 는 양수(일)다 (지금 ${retentionDays})`);
  if (!['warn', 'block'].includes(contentLossMode)) throw new Error(`COLLAB_CONTENT_LOSS 는 warn | block 중 하나다 (지금 ${contentLossMode})`);
  if (!['warn', 'block', 'off'].includes(roundtripMode)) throw new Error(`COLLAB_ROUNDTRIP 은 warn | block | off 중 하나다 (지금 ${roundtripMode})`);
  if (!(Number.isFinite(roundtripTimeoutMs) && roundtripTimeoutMs > 0)) throw new Error(`COLLAB_ROUNDTRIP_TIMEOUT_MS 는 양수(ms)다 (지금 ${roundtripTimeoutMs})`);
  const checkSlots = new CheckSlots(typeof roundtripWorkers === 'object' ? roundtripWorkers : parseRoundtripWorkers(roundtripWorkers));
  /** 11단계 S1: 붐빌 때 다시 해 볼 때까지(초) — 점검 하나가 걸릴 수 있는 가장 긴 시간, 1~60 */
  const busyRetryAfterSec = Math.min(60, Math.max(1, Math.ceil(roundtripTimeoutMs / 1000)));
  if (!['on', 'off'].includes(roundtripLayout)) throw new Error(`COLLAB_ROUNDTRIP_LAYOUT 은 on | off 중 하나다 (지금 ${roundtripLayout})`);
  if (process.env.COLLAB_ALLOW_HWP3 && !['0', '1'].includes(process.env.COLLAB_ALLOW_HWP3)) throw new Error(`COLLAB_ALLOW_HWP3 은 1 | 0 중 하나다 (지금 ${process.env.COLLAB_ALLOW_HWP3})`);
  if (!['require', 'optional'].includes(roundtripSource)) throw new Error(`COLLAB_ROUNDTRIP_SOURCE 는 require | optional 중 하나다 (지금 ${roundtripSource})`);
  if (!['live', 'reload'].includes(rangeCheck)) throw new Error(`COLLAB_RANGE_CHECK 는 live | reload 중 하나다 (지금 ${rangeCheck})`);
  if (!['require', 'optional'].includes(encryptedDownload)) throw new Error(`COLLAB_ENCRYPTED_DOWNLOAD 는 require | optional 중 하나다 (지금 ${encryptedDownload})`);
  if (allowDistribution) log('경고: COLLAB_ALLOW_DISTRIBUTION=1 — 배포용 문서로 방을 열면 복사·인쇄 제한이 풀린 일반 문서로 저장된다');
  if (allowEncrypted) log('경고: COLLAB_ALLOW_ENCRYPTED=1 — 암호 문서로 방을 열면 암호가 풀린 상태로 서버 디스크·모든 참여자·내려받은 파일에 남는다');
  // 9단계 P7: 끼워 쓰기 출처 목록 → 편집기·업로드 페이지의 frame-ancestors, 전체 정책(COLLAB_CSP) — server/csp.mjs
  const embedSrc = embedSources(embedOrigins, { embedOnly });
  const htmlCsp = editorCsp({ csp, sources: embedSrc });
  const uploadPageCsp = uploadCsp(readFileSync(UPLOAD_PAGE, 'utf8'), { csp, sources: embedSrc });
  // 11단계 S5: 운영 꼴에서 recommended 는 바깥 출처(외부 웹폰트)를 허용한다는 것을 알린다 — 받아들인 위험은 아니다(그 출처는 글꼴·
  // 스타일만 받는다). 웹폰트를 끈 빌드면 recommended-local 을 쓴다
  if (profile === 'production' && csp === 'recommended') {
    log(`알림(운영 꼴): COLLAB_CSP=recommended 는 바깥 출처 ${RECOMMENDED_EXTERNAL_ORIGINS.join(' ')}(외부 웹폰트)를 허용한다 — 웹폰트를 끈 빌드(RHWP_DISABLE_EXTERNAL_WEBFONTS=1)면 COLLAB_CSP=recommended-local`);
  }
  // 9단계 P4: 운영 꼴은 빠진 설정이 있으면 시작하지 않고, 개발 꼴은 열린 설정을 한 줄로 알린다(server/profile.mjs)
  if (!PROFILES.includes(profile)) throw new Error(`COLLAB_PROFILE 은 ${PROFILES.join(' | ')} 중 하나다 (지금 ${profile})`);
  if (!['on', 'off'].includes(invites)) throw new Error(`COLLAB_INVITES 는 on | off 중 하나다 (지금 ${invites})`);
  if (!['on', 'off'].includes(editorStart)) throw new Error(`COLLAB_EDITOR_START 는 on | off 중 하나다 (지금 ${editorStart})`);
  const production = profile === 'production';
  /** 권한·역할 없는 토큰·확인 답을 edit 로 보지 않는다(운영 꼴, 또는 strict 로 만든 확인 방식) — 끼운 검증 함수의 답에도 */
  const strictScope = production || auth.strict === true;
  {
    const { errors, warnings } = checkProfile({ profile, demo: Boolean(demoCfg), auth, allowedOrigins, roundtripMode, canonical, pkg, authRecheckSec, invites, allowEncrypted, allowDistribution, encryptedDownload, host, stored: Boolean(store), retentionDays, webhookUrl: webhook?.url ?? null, logIdsMode: ids.mode, embedOrigins, contentLossMode, roundtripSource, editorStart, allowHwp3 });
    if (errors.length) throw new Error(`운영 꼴(COLLAB_PROFILE=production): ${errors.join('; ')}`);
    if (warnings.length && production) log(`경고(운영 꼴): 위험을 받아들인 설정 — ${warnings.join(', ')}`);
    else if (warnings.length) log(`경고(개발 꼴): 열린 설정 — ${warnings.join(', ')}. 운영은 COLLAB_PROFILE=production 으로 띄운다`);
  }
  if (!adminKey) log('관리 API 꺼짐(COLLAB_ADMIN_KEY 없음) — /admin/… 는 받지 않는다');
  // 12단계 T3: 데모 꼴의 견본·시계·주소마다 방 만들기 창
  const demoSamples = demoCfg ? loadDemoSamples() : null;
  const demoClock = demoCfg?.clock ?? (() => Date.now());
  const demoCreateRate = demoCfg ? new KeyedRate(demoCfg.createLimit, demoCfg.createWindowMs, demoClock) : null;
  /** 데모: 만들고 있는 방(본문을 받거나 점검하는 중) — 동시 방 수에 함께 센다 */
  let demoPending = 0;
  if (demoCfg) {
    const minutes = (ms) => `${Math.round(ms / 60_000)}분`;
    log(`데모 꼴: 문서는 메모리에만 — 빈 방은 ${minutes(demoCfg.idleMs)}, 만든 방은 ${minutes(demoCfg.maxAgeMs)} 뒤 지움. 방 ${demoCfg.maxRooms}개, 올리는 문서 ${demoCfg.maxUploadBytes}바이트, 주소마다 ${minutes(demoCfg.createWindowMs)}에 ${demoCfg.createLimit}개, 방마다 ${demoCfg.maxParticipants}명까지`);
    if (auth.generated) log('데모 꼴: 인증 비밀키를 실행할 때 메모리에서 만들었다(밖에 내지 않음 — 서버를 다시 띄우면 모든 링크가 무효)');
    if (!lim.trustProxy) log('알림(데모 꼴): COLLAB_TRUST_PROXY=0 — 앞단 터널·프록시 뒤라면 주소마다의 묶음(방 만들기·연결 수)이 모든 사람을 한 주소로 센다. 터널·프록시 하나 뒤에서는 1 로 둔다');
    if (!staticDir) log('경고(데모 꼴): COLLAB_STATIC_DIR 이 없어 데모 링크의 편집기가 열리지 않는다(scripts/build-studio.sh 의 target/studio)');
  }
  /** @type {Map<string, ReturnType<typeof createRoom>>} */
  const rooms = new Map();
  /** 닫는 중 — 그 뒤의 연결 끊김으로 저장본·세대 전환 타이머를 새로 만들지 않는다 */
  let closed = false;
  /** S1 보조가 없다는 경고를 한 번만 */
  let rewriteWarned = false;
  // 9단계 P5: 받는 메시지의 하드 상한 = 메시지 상한. 넘는 메시지는 ws 가 받는 도중에 1009 로 끊는다(그만큼 쌓아 두지 않는다).
  // 클라이언트는 보내기 전에 UTF-8 바이트로 상한을 잰다(규약 §3). HTTP(S) 서버 하나에 붙인다(업그레이드에서 경로·Origin 확인).
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes });
  /** P5: 주소마다 열린 연결 수, 사람(자기 sub)마다 들어와 있는 연결 수, 주소마다 새 연결 수 */
  const addressConns = new ConcurrentCount(lim.connectionsPerAddress);
  const userConns = new ConcurrentCount(lim.connectionsPerUser);
  const connectRate = new KeyedRate(lim.connectPerMinute);

  // 연결마다 모든 송신이 같은 경로(같은 지연)를 지나므로 순서가 지켜진다.
  const sendRaw = (ws, data) => {
    const go = () => { if (ws.readyState === ws.OPEN) ws.send(data); };
    if (delayMs > 0) setTimeout(go, delayMs); else go();
  };
  const send = (ws, msg) => sendRaw(ws, JSON.stringify(msg));
  const broadcast = (room, msg) => {
    const data = JSON.stringify(msg);
    for (const ws of room.clients) sendRaw(ws, data);
  };
  /** 로그의 참여자: 표시 이름(9단계 Q8 COLLAB_LOG_IDS 꼴) + clientId 앞 8자리(연결마다 무작위) */
  const who = (ws) => `${ids.name(ws.meta?.name)}(${(ws.meta?.clientId ?? '?').slice(0, 8)})`;

  /** 기록을 메시지 상한 안에 들어가는 조각으로 나눈다(조각마다 최소 한 묶음). */
  const chunkLog = (items, budget) => {
    const chunks = [[]];
    let size = 0;
    for (const item of items) {
      const n = JSON.stringify(item).length + 1;
      if (size + n > budget && chunks[chunks.length - 1].length > 0) { chunks.push([]); size = 0; }
      chunks[chunks.length - 1].push(item);
      size += n;
    }
    return chunks;
  };

  /**
   * welcome = 마지막 기준점 + 그 뒤 기록. 합쳐 메시지 상한을 넘으면 기록을 나눠 — 첫 조각은 welcome 에, 나머지는
   * catchup 과 같은 형식(`cont: true`)으로 잇는다.
   */
  const welcome = (room, ws, base, extra = {}) => {
    room.clients.add(ws);
    const logItems = base === null ? [] : room.log;
    const budget = Math.max(64 * 1024, Math.floor((maxMessageBytes - (base?.length ?? 0)) / 2));
    const chunks = chunkLog(logItems, budget);
    const first = chunks[0];
    const firstSeq = first.length ? first[first.length - 1].seq : (base === null ? room.seq : room.baseSeq);
    const seqOf = (chunk) => chunk[chunk.length - 1].seq;
    send(ws, { type: 'welcome', seq: chunks.length > 1 ? firstSeq : room.seq, base, log: first, ...(room.generation ? { generation: room.generation } : {}), maxMessageBytes, ...userOf(ws),
      // D5: 원래 암호 문서였으면 알린다(참여자가 경고를 한 번 띄운다). base 담당(base null)에게는 암호 문서를 받는지 알린다.
      ...(room.encryptedSource ? { encryptedSource: true } : {}),
      // S2: 왕복 점검에 경고가 있거나 점검을 끝내지 못한 방이면 결과를 싣는다(참여자가 처음 들어올 때 한 번 알린다)
      ...(room.roundtrip && room.roundtrip.ok !== true ? { roundtrip: room.roundtrip } : {}), ...(base === null && allowEncrypted ? { allowEncrypted: true } : {}),
      // 10단계 R10: 잃음 보고로 저장본을 쓰지 않은 방이면 그 알림을 싣는다(뒤에 들어온 참여자가 한 번 받는다)
      ...(room.lossNotice ? { contentLoss: room.lossNotice } : {}),
      // 12단계 T3: 데모 방 — 지우는 때를 싣는다(참여자에게 "데모 서버입니다. 문서는 곧 지워집니다"를 한 번)
      ...(room.demo ? { demo: { expiresAt: new Date(room.demo.expiresAt).toISOString(), idleMs: demoCfg.idleMs } } : {}), ...extra });
    for (const chunk of chunks.slice(1)) send(ws, { type: 'catchup', seq: seqOf(chunk), log: chunk, cont: true, maxMessageBytes });
    log(`[${ids.room(room.name)}] welcome${extra.resync ? '(resync)' : ''} ${who(ws)} seq=${room.seq} base=${base === null ? 'null (담당)' : `${base.length}B64`} log=${logItems.length}${chunks.length > 1 ? ` (${chunks.length}조각)` : ''} 세대 ${room.generation} 참여자=${room.clients.size}`);
  };

  /** S3-4: 다시 붙은 참여자에게 끊긴 동안의 묶음만 보낸다(그 참여자의 문서·미확정은 그대로). */
  const catchup = (room, ws, from) => {
    room.clients.add(ws);
    const missing = room.log.filter((item) => item.seq > from);
    send(ws, { type: 'catchup', seq: room.seq, log: missing, maxMessageBytes, ...userOf(ws) });
    log(`[${ids.room(room.name)}] catchup ${who(ws)} ${from} → ${room.seq} (${missing.length}건) 참여자=${room.clients.size}`);
  };

  /** 인증을 켠 서버는 welcome·catchup 에 확인된 사용자(sub·표시 이름·권한)를 싣는다. */
  const userOf = (ws) => ((authOn || ws.meta?.announce) && ws.meta?.user ? { user: ws.meta.user } : {});

  /** 방을 메모리에 연다(저장소가 있으면 복원을 사슬에 건다). */
  const openRoom = (name) => {
    const room = createRoom(name);
    if (canonical) room.canonical = new Canonical({ pkg, timeoutMs: canonicalTimeoutMs, rangeCheck, log: (m) => log(`[${ids.room(name)}] ${m}`) });
    rooms.set(name, room);
    log(`[${ids.room(room.name)}] 방 생성${canonical ? ' (정본)' : ''}${store ? ' (저장)' : ''}`);
    if (store) enqueue(room, () => restoreRoom(room));
    return room;
  };

  /** 9단계 Q1: 저장 알림 — 보내기는 방의 처리 사슬 밖에서(막혀도 편집·저장은 기다리지 않는다) */
  const notifier = webhook ? createWebhook({ ...webhook, log: (m) => log(m) }) : null;
  if (notifier) log(`저장 알림(웹훅) 켬: ${new URL(webhook.url).origin}`);
  // 9단계 Q8: 로그의 식별자 꼴
  if (ids.mode !== 'plain') log(`로그 식별자: ${ids.mode}${ids.mode === 'hash' && !ids.salted ? ' (COLLAB_LOG_SALT 없음 — 서버를 다시 띄우면 해시가 바뀐다)' : ''}`);
  const SAVE_REASON = { 잠잠함: 'idle', '마지막 참여자 나감': 'empty', '서버 종료': 'shutdown', 요청: 'request' };

  /**
   * 9단계 Q1: 그 seq 의 문서 파일 정보 {seq, sha256, format, bytes, contentLoss} — 방에 남긴 것(같은 seq), 아니면 저장소의
   * 사용자 저장본(docSeq 가 같으면). 없으면 null
   */
  const docInfo = async (room) => {
    if (room.lastDoc?.seq === room.seq) return room.lastDoc;
    if (store && typeof store.readDoc === 'function' && room.docSeq === room.seq) {
      const d = await store.readDoc(room.name).catch(() => null);
      if (d && d.seq === room.seq) return keepDoc(room, d.data, d.docLoss?.seq === room.seq ? d.docLoss.count : 0);
    }
    return null;
  };
  /** 방의 지금 seq 문서 바이트를 기억한다(알림의 sha256 — 내려받기가 같은 바이트를 준다) */
  const keepDoc = (room, raw, contentLoss) => {
    room.lastDoc = { seq: room.seq, sha256: createHash('sha256').update(raw).digest('hex'), format: formatOf(raw), bytes: raw.length, ...(Number.isInteger(contentLoss) ? { contentLoss } : {}) };
    return room.lastDoc;
  };
  /** 9단계 Q1: 알림 하나 — reason: idle·empty·shutdown·request·generation·deleted. 문서 내용은 싣지 않는다 */
  const notifyDoc = (room, reason, doc, extra = {}) => {
    if (!notifier) return;
    const id = notifier.send({
      type: 'document', reason, room: room.name, seq: room.seq, generation: room.generation, at: new Date().toISOString(),
      ...(doc ? { sha256: doc.sha256, format: doc.format, bytes: doc.bytes, ...(Number.isInteger(doc.contentLoss) ? { contentLoss: doc.contentLoss } : {}) } : {}),
      ...extra,
    });
    log(`[${ids.room(room.name)}] 저장 알림 ${reason} seq ${room.seq} (${id})`);
  };

  /** 9단계 P6: 지우는 중인 방 — 그동안 저장소에 있어도 없는 방으로 본다 */
  const deleting = new Set();

  /** 저장소에 방이 있는지(인증을 켜면 hello 로 방을 새로 만들 수 없다). */
  const storeHas = async (name) => {
    if (!store || deleting.has(name)) return false;
    if (typeof store.has === 'function') return store.has(name);
    return (await store.load(name)) !== null;
  };

  /** D1: unauthorized 를 보내고 닫는다(닫는 코드 4401). */
  const unauthorized = (ws, reason, detail = '') => {
    log(`[${ids.room(ws.helloRoom)}] unauthorized ${reason}${detail ? ` (${detail})` : ''}`);
    send(ws, { type: 'unauthorized', reason });
    setTimeout(() => { if (ws.readyState === ws.OPEN) ws.close(4401, reason); }, delayMs + 50);
  };

  // ── 9단계 P3: 열린 연결에도 토큰·권한이 닿게(규약 §2.4) ─────────────────
  // 연결마다 확인 결과의 exp(+ 확인 방식의 허용 오차 = 확인이 통과하는 마지막 시각)에 끊는다. 다시 묻는 확인 방식(url)은
  // authRecheckSec 마다 다시 묻고, 거절이면 그 이유로, 권한·사용자가 바뀌었으면 changed 로 끊는다(클라이언트는 곧바로 다시
  // 붙어 새 권한으로 들어온다). 닿지 못하면(unavailable) 연결을 두고 다음 주기에 다시 묻는다. 바깥 시스템은 관리 API 로
  // 방·sub 단위로 끊는다(revoked).

  /** setTimeout 이 받는 가장 긴 지연(약 24.8일) — 그보다 먼 시각은 나눠 기다린다 */
  const MAX_TIMER_MS = 2 ** 31 - 1;
  const scopeKey = (scope) => [...scope].sort().join(' ');

  /**
   * 방에 들어온 연결을 인증 이유로 끝낸다: 그 뒤로는 받지도 방송하지도 않고, unauthorized 를 보내고 4401 로 닫는다
   * (나머지 정리는 닫힘 처리 handleClose 가 한다). 이미 끝낸 연결이면 false.
   */
  const endConnection = (ws, reason, detail = '') => {
    if (ws.ended || ws.readyState !== ws.OPEN) return false;
    ws.ended = true;
    clearConnectionAuth(ws);
    rooms.get(ws.meta?.room)?.clients.delete(ws);
    unauthorized(ws, reason, detail);
    return true;
  };

  const clearConnectionAuth = (ws) => {
    if (!ws.auth) return;
    clearTimeout(ws.auth.expTimer);
    clearTimeout(ws.auth.recheckTimer);
    ws.auth.expTimer = null;
    ws.auth.recheckTimer = null;
  };

  /** hello 를 통과한 연결의 인증 타이머를 건다. user = authorizeHello 의 답 */
  const armConnectionAuth = (ws, token, user) => {
    ws.auth = { token, sub: user.authSub ?? null, name: user.authName ?? null, scope: scopeKey(user.scope), exp: typeof user.exp === 'number' ? user.exp : null, expTimer: null, recheckTimer: null };
    scheduleExpiry(ws, user.exp);
    if (auth.recheck && authRecheckSec > 0) scheduleRecheck(ws);
  };

  const scheduleExpiry = (ws, exp) => {
    clearTimeout(ws.auth.expTimer);
    ws.auth.expTimer = null;
    ws.auth.exp = typeof exp === 'number' ? exp : null;
    if (typeof exp !== 'number') return;
    const wait = (exp + (auth.tolerance ?? 0)) * 1000 - Date.now();
    ws.auth.expTimer = wait > MAX_TIMER_MS
      ? setTimeout(() => scheduleExpiry(ws, exp), MAX_TIMER_MS)
      : setTimeout(() => endConnection(ws, 'expired', '연결 중 토큰 만료'), Math.max(0, wait));
    ws.auth.expTimer.unref?.();
  };

  const scheduleRecheck = (ws) => {
    clearTimeout(ws.auth.recheckTimer);
    ws.auth.recheckTimer = setTimeout(() => { void recheckAuth(ws); }, authRecheckSec * 1000);
    ws.auth.recheckTimer.unref?.();
  };

  /** 연결 중 다시 묻기: 같은 토큰·방으로 확인 방식을 다시 부른다. */
  const recheckAuth = async (ws) => {
    if (ws.ended || ws.readyState !== ws.OPEN || closed) return;
    let user;
    try {
      user = normalizeUser(await auth.verify(ws.auth.token, ws.meta.room), auth.roleMap ?? null, { strict: strictScope });
    } catch (error) {
      if (ws.ended || ws.readyState !== ws.OPEN) return;
      if (!(error instanceof AuthError) || error.reason === 'unavailable') {
        log(`[${ids.room(ws.meta.room)}] 다시 묻기 실패 ${who(ws)} — 연결을 두고 다음 주기에 다시 묻는다 (${error?.message ?? error})`);
        scheduleRecheck(ws);
        return;
      }
      endConnection(ws, error.reason, `다시 묻기: ${error.message}`);
      return;
    }
    if (ws.ended || ws.readyState !== ws.OPEN) return;
    if (!JOIN_SCOPES.some((s) => user.scope.includes(s))) { endConnection(ws, 'scope', `다시 묻기: 방에 들어갈 권한이 없다 (${user.scope.join(' ') || '없음'})`); return; }
    if (user.sub !== ws.auth.sub || user.name !== ws.auth.name || scopeKey(user.scope) !== ws.auth.scope) {
      endConnection(ws, 'changed', `다시 묻기: 권한·사용자가 바뀜 (scope ${ws.auth.scope || '-'} → ${scopeKey(user.scope) || '-'})`);
      return;
    }
    scheduleExpiry(ws, user.exp);
    scheduleRecheck(ws);
  };

  /**
   * 방·sub 가 맞는 연결을 모두 끝낸다(관리 API, 방 지우기) → 끊은 수. 둘 다 null 이면 모든 연결. onEach 는 끊은 연결마다
   * (R4: 끊은 토큰의 exp 를 모은다).
   */
  const disconnectWhere = ({ room = null, sub = null } = {}, reason = 'revoked', onEach = null) => {
    let n = 0;
    for (const ws of wss.clients) {
      if (!ws.meta || ws.ended) continue;
      if (room !== null && ws.meta.room !== room) continue;
      if (sub !== null && ws.meta.sub !== sub && ws.auth?.sub !== sub) continue;
      const exp = ws.auth?.exp ?? null;
      if (endConnection(ws, reason, '관리 요청으로 끊음')) { n += 1; onEach?.({ exp }); }
    }
    return n;
  };

  /**
   * 10단계 R4: 관리 API 로 끊은 사람(sub)을 그 토큰이 통과하는 마지막 시각(exp + 확인 방식의 허용 오차)까지 hello·HTTP 확인에서
   * revoked 로 거절한다 — 그러지 않으면 끊긴 사람이 아직 유효한 같은 토큰으로 곧바로 다시 들어온다(서버가 토큰을 만드는
   * hs256 은 따로 거둘 길이 없다). 메모리 목록이라 서버를 다시 띄우면 빈다(토큰 수명을 짧게 두면 받아들일 만하다).
   * 열쇠 = (방 또는 '*', sub) → 그 시각(초). 지난 것은 볼 때마다 지운다.
   */
  const revoked = new Map();
  const revokeKey = (room, sub) => `${room ?? '*'}\u0000${sub}`;
  const pruneRevoked = (nowSec = Date.now() / 1000) => { for (const [k, until] of revoked) if (until <= nowSec) revoked.delete(k); };
  const revokeSub = (room, sub, until) => {
    const k = revokeKey(room, sub);
    revoked.set(k, Math.max(revoked.get(k) ?? 0, until));
    pruneRevoked();
  };
  /** sub 가 이 방(또는 모든 방)에서 거두어졌는가 → 거둔 시각까지면 그 시각(초), 아니면 null */
  const revokedUntil = (room, sub) => {
    if (!sub || revoked.size === 0) return null;
    pruneRevoked();
    const a = revoked.get(revokeKey(null, sub)) ?? 0;
    const b = room ? (revoked.get(revokeKey(room, sub)) ?? 0) : 0;
    const until = Math.max(a, b);
    return until > 0 ? until : null;
  };
  const checkRevoked = (room, sub) => {
    const until = revokedUntil(room, sub);
    if (until !== null) throw new AuthError('revoked', `관리 요청으로 거둔 권한이다(${new Date(until * 1000).toISOString()} 까지)`);
  };

  /**
   * 관리 요청(서버끼리)의 인증: `Authorization: Bearer <관리 키>` 면 {admin: true}. 아니면 userScopes 가 있을 때만 사용자
   * 토큰으로 확인한다(그 권한 중 하나가 있어야). 관리 키만 받는 끝점(/admin/…)은 userScopes 없이 부른다.
   */
  const authorizeManage = async (req, room, userScopes = []) => {
    if (adminKeyMatches(req.headers.authorization, adminKey)) return { admin: true };
    if (userScopes.length > 0) return authorizeHttp(req, room, userScopes);
    if (!/^Bearer\s+\S/i.test(req.headers.authorization ?? '')) throw new AuthError('missing', '관리 키가 없다');
    throw new AuthError('invalid', '관리 키가 맞지 않다');
  };

  /** POST /admin/disconnect 본문 {room?, sub?} — 하나 이상. 관리 키는 본문을 읽기 전에 확인했다(beforeAdmin). */
  /**
   * 9단계 Q7 판 올리기 준비(비우기): 켜면 새 입장(hello — `unauthorized unavailable` 로 돌려보내 클라이언트는 물러섰다 다시
   * 붙는다)·새 방(`POST /rooms` 503 draining)을 막고, 들어와 있는 참여자에게 `draining` 을 한 번 알린다(연결은 그대로 — 확정된
   * 편집은 서버에 남는다). 끄면 다시 받는다. 운영자는 답의 participants 가 0 이 되기를(또는 정한 시간을) 기다린 뒤 서버를 닫고
   * 새 판으로 띄운다 — 남아 있던 참여자는 다시 붙을 때 엔진 지문이 달라 `incompatible` 로 나가고 새로고침하라는 안내를 본다.
   */
  let draining = false;
  const participants = () => [...rooms.values()].reduce((n, r) => n + r.clients.size, 0);
  const setDraining = (on) => {
    const was = draining;
    draining = Boolean(on);
    if (draining && !was) for (const r of rooms.values()) broadcast(r, { type: 'draining' });
    const out = { draining, rooms: rooms.size, participants: participants() };
    if (draining !== was) log(`판 올리기 준비 ${draining ? '켬(새 입장·새 방을 막음)' : '끔'} — 방 ${out.rooms}, 참여자 ${out.participants}`);
    return out;
  };
  /**
   * 10단계 R12: GET /admin/rooms(관리 키만) — 저장 알림을 놓쳤을 때 맞춰 볼 방 목록. 메모리의 방과 저장소에만 있는 방.
   * → {rooms: [{room, loaded, seq, generation, savedSeq, docLoss?, participants?}]}. savedSeq 는 받아 갈 수 있는 사용자 저장본의 seq
   * (저장소가 없으면 그 방에서 마지막으로 내보낸 판), docLoss 는 마지막 저장의 잃음 보고 {seq, count}(block 이면 그 seq 의 저장본은
   * 없다 — savedSeq 보다 크다).
   */
  const adminRooms = async () => {
    const out = [];
    for (const room of rooms.values()) {
      const lossSeq = room.contentLoss?.seq ?? (room.docLossSeq ?? null);
      out.push({
        room: room.name, loaded: true, seq: room.seq, generation: room.generation ?? 0,
        savedSeq: store ? (Number.isInteger(room.docSeq) ? room.docSeq : null) : (room.lastDoc?.seq ?? null),
        ...(room.contentLoss?.count && Number.isInteger(lossSeq) ? { docLoss: { seq: lossSeq, count: room.contentLoss.count } } : {}),
        participants: room.clients.size,
      });
    }
    if (store && typeof store.rooms === 'function' && typeof store.summary === 'function') {
      for (const name of await store.rooms()) {
        if (rooms.has(name)) continue;
        const s = await store.summary(name).catch(() => null);
        if (!s) continue;
        out.push({ room: name, loaded: false, seq: s.seq, generation: s.generation, savedSeq: s.docSeq, ...(s.docLoss ? { docLoss: s.docLoss } : {}) });
      }
    }
    out.sort((a, b) => (a.room < b.room ? -1 : a.room > b.room ? 1 : 0));
    return { rooms: out };
  };

  /** POST /admin/drain 본문 {on: true|false}(관리 키만) → {draining, rooms, participants} */
  const adminDrain = async (req, raw) => {
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad-json', '본문이 JSON 이 아니다'); }
    if (typeof body?.on !== 'boolean') throw new HttpError(400, 'bad-request', 'on(true|false)이 필요하다');
    return setDraining(body.on);
  };

  /**
   * POST /admin/disconnect 본문 {room?, sub?, until?} — room·sub 하나 이상. 10단계 R4: sub 가 있으면 그 sub 를(room 이 있으면 그
   * 방에서만) 거둔다 — 끊은 연결의 토큰 exp + 허용 오차 가운데 가장 늦은 시각까지, 또는 until(초, NumericDate)을 주면 그것과
   * 견줘 늦은 쪽까지. 끊은 연결도 until 도 없으면 언제까지 막을지 몰라 거두지 않는다(revoked: null). room 만 주면 거두지 않는다.
   */
  const adminDisconnect = async (req, raw) => {
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad-json', '본문이 JSON 이 아니다'); }
    const room = body?.room ?? null;
    const sub = body?.sub ?? null;
    const given = body?.until ?? null;
    const bad = (v) => v !== null && (typeof v !== 'string' || v === '');
    if (bad(room) || bad(sub) || (room === null && sub === null)) throw new HttpError(400, 'bad-request', 'room 또는 sub(비지 않은 문자열)가 필요하다');
    const nowSec = Date.now() / 1000;
    if (given !== null && !(typeof given === 'number' && Number.isFinite(given) && given > nowSec)) throw new HttpError(400, 'bad-request', 'until 은 지금보다 뒤의 시각(초, NumericDate)이다');
    if (given !== null && sub === null) throw new HttpError(400, 'bad-request', 'until 은 sub 와 함께 준다');
    const out = disconnectPeople({ room, sub, until: given });
    log(`관리 요청(관리 키): 연결 끊기${room !== null ? ` room=${ids.room(room)}` : ''}${sub !== null ? ` sub=${ids.sub(sub)}` : ''} → ${out.disconnected}${out.revoked ? `, ${new Date(out.revoked.until * 1000).toISOString()} 까지 거둠` : ''}`);
    return out;
  };

  /** 관리 API 와 startServer(…).disconnect 가 함께 쓰는 끊기 + 거두기(R4) → {disconnected, revoked} */
  const disconnectPeople = ({ room = null, sub = null, until = null } = {}, reason = 'revoked') => {
    let latest = 0;
    const disconnected = disconnectWhere({ room, sub }, reason, ({ exp }) => {
      if (typeof exp === 'number') latest = Math.max(latest, exp + (auth.tolerance ?? 0));
    });
    let revokedOut = null;
    if (sub !== null && reason === 'revoked') {
      const at = Math.max(latest, typeof until === 'number' && Number.isFinite(until) ? until : 0);
      if (at > Date.now() / 1000) {
        revokeSub(room, sub, at);
        revokedOut = { sub, ...(room !== null ? { room } : {}), until: at };
      }
    }
    return { disconnected, revoked: revokedOut };
  };

  /**
   * D1: hello 의 토큰을 확인한다 → {sub, name, scope}. 토큰에 name 이 없으면(초대 토큰처럼 여럿이 나눠 쓰는 토큰)
   * 표시 이름은 hello.name(확인하지 않은 값)이고, sub 에는 연결마다 다른 꼬리를 붙여 구분한다.
   */
  const authorizeHello = async (msg) => {
    const token = typeof msg.token === 'string' ? msg.token : '';
    if (!token) throw new AuthError('missing', '토큰이 없다');
    const user = normalizeUser(await auth.verify(token, msg.room), auth.roleMap ?? null, { strict: strictScope });
    checkRevoked(msg.room, user.sub); // R4: 관리 API 로 거둔 사람(토큰의 sub 그대로 — 나눠 쓰는 토큰의 꼬리를 붙이기 전)
    if (!JOIN_SCOPES.some((s) => user.scope.includes(s))) throw new AuthError('scope', `방에 들어갈 권한이 없다 (${user.scope.join(' ') || '없음'})`);
    // 방은 서버가 만든다(D3) — 인증을 켜면 없는 방에 hello 로 들어갈 수 없다. 토큰을 확인한 뒤에 본다(방이 있는지 떠보지 못하게).
    if (!rooms.has(msg.room) && !(await storeHas(msg.room))) throw new AuthError('no-room', '없는 방');
    // P3: 연결 중 다시 묻기는 확인 결과 그대로(꼬리·hello 이름을 붙이기 전)와 견준다
    user.authSub = user.sub;
    user.authName = user.name;
    if (!user.name) {
      // 여럿이 나눠 쓰는 토큰(초대 토큰): 표시 이름은 hello 의 이름(확인되지 않은 값), sub 에는 연결마다 다른 꼬리
      user.name = typeof msg.name === 'string' ? msg.name : '';
      user.sub = `${user.sub ?? 'anonymous'}~${randomBytes(4).toString('hex')}`;
      // P5: 나눠 쓰는 토큰은 한 사람이 아니다 — 사람마다의 연결 수 한도는 걸지 않는다(주소마다의 한도만)
      user.shared = true;
    }
    user.name = entryName(user.name);
    user.memoKey = memoKeyOf(user); // Q2: 메모 주인 — 입장 이름을 다듬은 뒤
    return user;
  };

  const handleHello = (ws, msg) => {
    if (ws.meta || ws.helloRoom) return send(ws, { type: 'error', error: 'hello 는 한 번만 보낸다' });
    if (typeof msg.room !== 'string' || !msg.room || typeof msg.clientId !== 'string' || !msg.clientId) {
      return send(ws, { type: 'error', error: 'hello 에 room·clientId 가 필요하다' });
    }
    ws.helloRoom = msg.room;
    // 9단계 Q7: 판 올리기 준비 중 — 새 입장은 받지 않는다(물러섰다 다시 붙게)
    if (draining) return unauthorized(ws, 'unavailable', '판 올리기 준비 중(새 입장을 막음)');
    if (!authOn) {
      const raw = typeof msg.name === 'string' ? msg.name : '';
      const name = entryName(raw);
      // 인증을 끈 서버는 welcome.user 를 싣지 않는다 — 다만 입장 이름이 hello 의 이름과 다르면 알려 준다
      const join = () => joinRoom(ws, msg, { sub: null, name, scope: ['edit'], announce: name !== raw });
      // 10단계 R9: 편집기 시작을 끈 서버는 첫 참여자의 기준점으로 방을 만들지 않는다 — 인증을 켠 서버처럼 방은 POST /rooms 로만
      if (editorStart === 'off' && !rooms.has(msg.room)) {
        storeHas(msg.room).then((has) => {
          if (ws.readyState !== ws.OPEN || closed) return;
          if (!has) return unauthorized(ws, 'no-room', '없는 방(COLLAB_EDITOR_START=off — 방은 문서를 올려 만든다)');
          join();
        }, (error) => unauthorized(ws, 'unavailable', `저장소 확인 실패: ${error?.message ?? error}`));
        return;
      }
      return join();
    }
    authorizeHello(msg).then(
      (user) => {
        if (ws.readyState !== ws.OPEN || closed) return;
        joinRoom(ws, msg, user);
        if (ws.meta) armConnectionAuth(ws, msg.token, user); // P3: exp 에 끊기, 다시 묻기
      },
      (error) => {
        if (error instanceof AuthError) return unauthorized(ws, error.reason, error.message);
        unauthorized(ws, 'unavailable', `검증 함수 오류: ${error?.message ?? error}`);
      },
    );
  };

  const joinRoom = (ws, msg, user) => {
    // 12단계 T3: 데모 방은 데모 끝점으로만 생긴다 — 확인하는 사이 지운 방이면 새로 열지 않는다. 방마다 참여자 수 묶음(연결 수 한도처럼
    // limited 로 알리고 닫는다 — 편집기는 30초 뒤 다시 붙는다)
    if (demoCfg) {
      const target = rooms.get(msg.room);
      if (!target || target.deleted) return unauthorized(ws, 'no-room', '없는 방(데모 — 지운 방)');
      const inRoom = target.clients.size + target.waiting.length;
      if (inRoom >= demoCfg.maxParticipants) return limitConnection(ws, 'room', `방 참여자 ${inRoom}/${demoCfg.maxParticipants}`, msg.room);
    }
    // P5: 사람(자기 sub 가 있는 토큰)마다 들어와 있는 연결 수 — 방을 열기 전에
    const person = authOn && !user.shared && user.sub ? user.sub : null;
    if (!userConns.add(person)) return limitConnection(ws, 'user', `sub=${ids.sub(person)}`, msg.room);
    ws.countedUser = person;
    const room = rooms.get(msg.room) ?? openRoom(msg.room);
    const engine = typeof msg.engine === 'string' ? msg.engine : '';
    if (room.engine === undefined) {
      room.engine = room.canonical ? serverEngine : engine;
    }
    if (room.engine !== engine) {
      log(`[${ids.room(room.name)}] incompatible ${ids.name(msg.name)} 엔진 ${engine || '(없음)'} ≠ 방 ${room.engine || '(없음)'}`);
      send(ws, { type: 'incompatible', engine: room.engine });
      setTimeout(() => ws.close(), delayMs + 50);
      return;
    }
    ws.meta = {
      room: msg.room, clientId: msg.clientId, name: user.name ?? '',
      /** 기록 항목에 서버가 찍는 사용자 식별자(인증을 끄면 없음) — 클라이언트가 보낸 값은 쓰지 않는다 */
      sub: user.sub,
      perm: editPermission(user.scope),
      user: { sub: user.sub, name: user.name, scope: user.scope },
      /** 9단계 Q2: 메모 주인을 가리는 열쇠(memoKeyOf) */
      memoKey: user.memoKey ?? null,
      announce: user.announce === true,
    };
    if (authOn) log(`[${ids.room(room.name)}] 인증 ${who(ws)} sub=${ids.sub(user.sub)} scope=${user.scope.join(' ')}`);
    ws.resumeFrom = Number.isInteger(msg.lastSeq) && msg.lastSeq >= 0 ? msg.lastSeq : null;
    ws.resumeGeneration = Number.isInteger(msg.generation) ? msg.generation : 0;
    // 저장소가 있으면 복원(앞선 처리)이 끝난 뒤에 들인다.
    if (store) { const target = room; enqueue(room, () => admit(ws, target)); return; }
    admit(ws, room);
  };

  const admit = (ws, room) => {
    if (ws.readyState !== ws.OPEN) return;
    clearTimeout(room.generationTimer);
    room.generationTimer = null;
    if (room.demo) room.demo.emptySince = null; // 12단계 T3: 들어온 사람이 있다 — 빈 방 수명은 다시 나갈 때부터
    if (room.broken) {
      send(ws, { type: 'error', error: `이 방을 열 수 없습니다: ${room.broken}` });
      setTimeout(() => ws.close(), delayMs + 50);
      return;
    }
    if (room.base !== null) {
      const from = ws.resumeFrom;
      // 따라잡기는 같은 세대(같은 계보)이고 기준점 뒤에서 끊겼을 때만 — 아니면 welcome(재동기화).
      if (from !== null && ws.resumeGeneration === room.generation && from >= room.baseSeq && from <= room.seq) return catchup(room, ws, from);
      return welcome(room, ws, room.base);
    }
    // base 담당은 편집 권한(edit)이 있는 참여자만 — 보기·양식·메모 권한은 기다린다.
    if (room.baseOwner === null && ws.meta.perm.level === 'edit') {
      room.baseOwner = ws;
      return welcome(room, ws, null);
    }
    room.waiting.push(ws);
    log(`[${ids.room(room.name)}] ${who(ws)} base 대기 (담당 ${who(room.baseOwner)})`);
  };

  /** 정본 digest 를 seq 에 기록한다(최근 DIGEST_WINDOW 개). */
  const keepCanonDigest = (room, seq, digest) => {
    room.canonDigests.set(seq, digest);
    for (const key of room.canonDigests.keys()) if (key <= room.seq - DIGEST_WINDOW) room.canonDigests.delete(key);
  };

  /** 방 안에서 정본 처리를 차례로 잇는다(앞의 처리가 실패해도 사슬은 이어진다). */
  const enqueue = (room, job) => {
    room.queue = room.queue.then(job).catch((error) => log(`[${ids.room(room.name)}] 정본 처리 오류: ${error?.stack ?? error}`));
    return room.queue;
  };

  /** 메모리의 welcome 기준점: 기록 안의 마지막 state 묶음(그 state 를 기준점으로, 같은 묶음의 나머지와 뒤 묶음을 기록으로). */
  const pickBasePoint = (room, base, baseSeq, items) => {
    room.base = base;
    room.baseSeq = baseSeq;
    room.log = items;
    for (let k = items.length - 1; k >= 0; k -= 1) {
      const entries = items[k].entries;
      const last = entries.findLastIndex((e) => e?.kind === 'state' && typeof e.data === 'string');
      if (last < 0) continue;
      const rest = entries.slice(last + 1);
      room.base = entries[last].data;
      room.baseSeq = items[k].seq;
      room.log = [...(rest.length ? [{ ...items[k], entries: rest }] : []), ...items.slice(k + 1)];
      return;
    }
  };

  /** S3-3: 디스크에서 방을 복원한다(기준점 적재 → 기록 재생 → 정본 digest). 엔진이 다르면 세대 전환으로 시작. */
  const restoreRoom = async (room) => {
    let saved;
    try {
      saved = await store.load(room.name);
    } catch (error) {
      room.broken = `저장된 기록을 읽지 못함: ${error.message}`;
      log(`[${ids.room(room.name)}] 복원 실패: ${room.broken}`);
      return;
    }
    if (!saved) return;
    const lastSeq = saved.log.length ? saved.log[saved.log.length - 1].seq : saved.meta.baseSeq;
    if (saved.meta.engine !== serverEngine) {
      // 엔진 업그레이드: 기록은 옛 엔진으로만 재생할 수 있다 — 세대 전환으로 시작한다.
      let next = null;
      if (saved.doc && saved.meta.docSeq === lastSeq) {
        next = saved.doc;
        log(`[${ids.room(room.name)}] 엔진이 바뀜(${saved.meta.engine} → ${serverEngine}): 저장본(seq ${lastSeq})을 새 기준점으로`);
      } else {
        const res = await room.canonical.rebuild(gzipSync(saved.base).toString('base64'), saved.log);
        if (!res.ok) {
          room.broken = `엔진이 바뀌었고(${saved.meta.engine}) 저장본이 마지막 seq 를 덮지 못하며, 남은 기록을 새 엔진으로 재생하지 못함: ${res.reason}`;
          log(`[${ids.room(room.name)}] 복원 실패: ${room.broken}`);
          return;
        }
        const ex = await room.canonical.export();
        next = gunzipSync(Buffer.from(ex.data, 'base64'));
        log(`[${ids.room(room.name)}] 경고: 엔진이 바뀜(${saved.meta.engine} → ${serverEngine})인데 저장본이 seq ${saved.meta.docSeq ?? '-'} 까지만 덮음 — 남은 기록 ${saved.log.length}건을 새 엔진으로 재생해 새 기준점으로`);
      }
      const packed = gzipSync(next).toString('base64');
      const loaded = await room.canonical.load(packed);
      if (!loaded.ok) { room.broken = `새 기준점을 열지 못함: ${loaded.reason}`; return; }
      await store.setBase(room.name, { baseSeq: lastSeq, data: next, engine: serverEngine, generation: saved.meta.generation + 1 });
      room.generation = saved.meta.generation + 1;
      room.generationSeq = lastSeq;
      room.encryptedSource = Boolean(saved.meta.encryptedSource);
      room.roundtrip = saved.meta.roundtrip ?? null;
      room.memoOwners = memoOwnersFrom(saved.meta.memoOwners); // Q2
      room.seq = lastSeq;
      room.docSeq = saved.meta.docSeq;
      if (contentLossMode === 'block') room.lossNotice = blockedLossNotice(saved.meta); // 10단계 R10
      pickBasePoint(room, packed, lastSeq, []);
      keepCanonDigest(room, room.seq, loaded.digest);
      return;
    }
    const base = gzipSync(saved.base).toString('base64');
    const res = await room.canonical.rebuild(base, saved.log);
    if (!res.ok) {
      room.broken = `복원 중 정본 적용 실패: ${res.reason}`;
      log(`[${ids.room(room.name)}] 복원 실패: ${room.broken}`);
      return;
    }
    room.generation = saved.meta.generation;
    room.generationSeq = saved.meta.baseSeq;
    room.encryptedSource = Boolean(saved.meta.encryptedSource);
    room.roundtrip = saved.meta.roundtrip ?? null;
    room.memoOwners = memoOwnersFrom(saved.meta.memoOwners); // Q2
    room.seq = lastSeq;
    room.docSeq = saved.meta.docSeq;
    if (contentLossMode === 'block') room.lossNotice = blockedLossNotice(saved.meta); // 10단계 R10
    pickBasePoint(room, base, saved.meta.baseSeq, saved.log);
    keepCanonDigest(room, room.seq, res.digest);
    log(`[${ids.room(room.name)}] 복원: 세대 ${room.generation} 기준점 seq ${saved.meta.baseSeq} + 기록 ${saved.log.length} → seq ${room.seq} 정본 ${res.digest.slice(0, 12)}`);
  };

  /**
   * S3-3 사용자 저장본: 정본을 내보내 doc.<ext> 로(재생 기준이 아니다). 9단계 P2: rhwp 의 손실 보고를 같이 받아 meta.docLoss 에
   * 남기고(warn), block 이면 잃음이 있는 저장본은 쓰지 않는다(옛 doc.* 는 그대로, meta.docLoss 에 그 seq 의 보고).
   */
  const saveDoc = async (room, why) => {
    // 9단계 Q1: 저장소가 없어도 알림을 켰으면 내보내 알린다(파일은 쓰지 않는다)
    if ((!store && !notifier) || !room.canonical || room.base === null || room.broken) return;
    const reason = SAVE_REASON[why] ?? 'request';
    if (room.docSeq === room.seq || room.docLossSeq === room.seq) {
      // 이 seq 는 이미 저장(또는 block 으로 거름)했다 — 모두 나감·서버 종료는 그래도 알린다(받아 갈 때다)
      if (reason === 'empty' || reason === 'shutdown') {
        const doc = await docInfo(room);
        notifyDoc(room, reason, doc, doc ? {} : room.docLossSeq === room.seq ? { contentLoss: room.contentLoss?.count ?? 0, blocked: true } : {});
      }
      return;
    }
    clearTimeout(room.docTimer);
    room.docTimer = null;
    const ex = await room.canonical.export({ report: true });
    if (!ex.ok) { log(`[${ids.room(room.name)}] 저장본 실패(내보내기): ${ex.reason}`); return; }
    const loss = keepContentLoss(room, ex.report);
    if (loss?.count && contentLossMode === 'block') {
      room.docLossSeq = room.seq;
      if (store) await store.setDocLoss(room.name, { seq: room.seq, ...loss });
      log(`[${ids.room(room.name)}] 저장본 쓰지 않음 seq ${room.seq} (${why}): rhwp 가 저장하며 ${loss.count}건을 잃는다고 알림(COLLAB_CONTENT_LOSS=block)`);
      // 10단계 R10: 방에 한 번 알린다 — 막히기 시작했거나 잃는 것이 바뀌었을 때만(잠잠할 때마다 다시 보내지 않는다)
      const notice = { seq: room.seq, count: loss.count, codes: lossCodes(loss.losses) };
      const prev = room.lossNotice;
      room.lossNotice = notice;
      if (!prev || prev.count !== notice.count || prev.codes.join('\n') !== notice.codes.join('\n')) broadcast(room, { type: 'content-loss', ...notice });
      // 받아 갈 수 없는 판이다 — 알리되 sha256 없이(내려받기는 422)
      notifyDoc(room, reason, null, { contentLoss: loss.count, blocked: true });
      return;
    }
    const raw = gunzipSync(Buffer.from(ex.data, 'base64'));
    if (store) await store.saveDoc(room.name, { seq: room.seq, data: raw, loss: loss?.count ? loss : null });
    room.docSeq = room.seq;
    // 10단계 R10: 막혔던 저장이 다시 되면 풀렸다고 알린다(count 0)
    if (room.lossNotice) {
      room.lossNotice = null;
      broadcast(room, { type: 'content-loss', seq: room.seq, count: 0 });
    }
    const doc = keepDoc(room, raw, loss ? loss.count : undefined);
    if (store) log(`[${ids.room(room.name)}] 저장본 seq ${room.seq} (${why}, ${raw.length}B)${loss?.count ? ` — 경고: rhwp 가 저장하며 ${loss.count}건을 잃음` : ''}`);
    notifyDoc(room, reason, doc);
  };

  /** 9단계 P2: 내보내기의 손실 보고를 방에 남긴다(GET …/document/content-loss 가 같은 seq 면 다시 내보내지 않는다) */
  const keepContentLoss = (room, report) => {
    const loss = summarizeContentLoss(report);
    room.contentLoss = loss ? { seq: room.seq, ...loss } : null;
    return loss;
  };

  /** 편집 뒤 5초 잠잠하면 저장본을 쓴다. */
  const scheduleDocSave = (room) => {
    if ((!store && !notifier) || closed) return;
    clearTimeout(room.docTimer);
    room.docTimer = setTimeout(() => enqueue(room, () => saveDoc(room, '잠잠함')), docSaveIdleMs);
    room.docTimer.unref?.();
  };

  /**
   * S3-3 세대 전환(기록을 비우는 유일한 길): ① 정본을 내보내고(E) ② 그 바이트를 새 base 로 원자적으로 쓰고 ③ 정본도
   * 그 바이트를 다시 읽고(R — 빠지면 정본만 옛 계보) ④ 기록을 비우고 meta 에 세대·기준 seq. 방이 빈 동안에만.
   */
  const changeGeneration = async (room, why) => {
    if (!store || !room.canonical || room.base === null || room.broken) return;
    const ex = await room.canonical.export();
    if (!ex.ok) { log(`[${ids.room(room.name)}] 세대 전환 실패(내보내기): ${ex.reason}`); return; }
    const raw = gunzipSync(Buffer.from(ex.data, 'base64'));
    const generation = room.generation + 1;
    await store.setBase(room.name, { baseSeq: room.seq, data: raw, engine: serverEngine, generation });
    const reread = await room.canonical.load(ex.data);
    if (!reread.ok) { room.broken = `세대 전환 base 를 다시 읽지 못함: ${reread.reason}`; return; }
    room.generation = generation;
    room.generationSeq = room.seq;
    pickBasePoint(room, ex.data, room.seq, []);
    room.canonDigests.clear();
    keepCanonDigest(room, room.seq, reread.digest);
    log(`[${ids.room(room.name)}] 세대 전환 → ${generation} (${why}): 기준점 seq ${room.seq}, 정본 다시 읽음 ${reread.digest.slice(0, 12)}`);
    // 9단계 Q1: 세대를 넘겼다 — 이 seq 의 파일(사용자 저장본이 덮으면 그것, 아니면 새 기준점 바이트)
    notifyDoc(room, 'generation', (await docInfo(room)) ?? keepDoc(room, raw, room.contentLoss?.seq === room.seq ? room.contentLoss.count : undefined));
  };

  /** 9단계 P6: 마지막 활동 시각을 저장소 meta 에(보존 기한의 기준) — 방을 내릴 때·서버를 닫을 때 */
  const touchRoom = async (room) => {
    if (!store || typeof store.touch !== 'function' || room.base === null || room.deleted) return;
    try { await store.touch(room.name); } catch (error) { log(`[${ids.room(room.name)}] 마지막 활동 시각을 남기지 못함: ${error?.message ?? error}`); }
  };

  /**
   * 9단계 P6: 방을 지운다 — 열린 연결을 끊고(no-room — 클라이언트는 포기하고 안내한다), 정본 워커를 내리고, 저장소의 방
   * 폴더(기준점·기록·저장본·meta)를 통째로 지운다. 같은 이름으로 다시 만들면 새 방이다. expectSeq 가 있으면 그 방의 지금 seq
   * 가 같을 때만 지운다(받아 간 판 뒤로 편집이 있으면 지우지 않는다 — 확인과 지우기를 방의 처리 사슬 안에서 함께).
   * → {deleted: true, disconnected} | {changed: 지금 seq} | null(없는 방)
   */
  const deleteRoom = async (name, why, { expectSeq } = {}) => {
    let room = rooms.get(name);
    // 받아 간 판과 견주려면 seq 를 알아야 한다 — 메모리에 없으면 저장소에서 연다(복원이 처리 사슬에 먼저 걸린다)
    if (!room && expectSeq !== undefined && (await storeHas(name))) room = rooms.get(name) ?? openRoom(name);
    deleting.add(name);
    try {
      let disconnected = 0;
      let changed = null;
      if (room) {
        await enqueue(room, async () => {
          if (expectSeq !== undefined && room.seq !== expectSeq) { changed = room.seq; return; }
          room.deleted = true;
          room.broken = room.broken ?? '지운 방';
          disconnected = disconnectWhere({ room: name }, 'no-room');
          for (const ws of room.waiting.splice(0)) if (endConnection(ws, 'no-room', '방을 지움')) disconnected += 1;
          clearTimeout(room.docTimer);
          clearTimeout(room.generationTimer);
          await room.canonical?.terminate();
          if (rooms.get(name) === room) rooms.delete(name);
        });
      }
      if (changed !== null) return { changed };
      const stored = store && typeof store.remove === 'function' ? await store.remove(name) : false;
      if (!room && !stored) return null;
      log(`[${ids.room(name)}] 방 지움(${why}): 연결 ${disconnected} 끊음${stored ? ', 저장 폴더 지움' : ''}`);
      // 9단계 Q1: 지웠다 — 더는 받아 갈 수 없다(sha256 없이)
      notifyDoc(room ?? { name, seq: null, generation: null }, 'deleted', null);
      return { deleted: true, disconnected };
    } finally {
      deleting.delete(name);
    }
  };

  /** 9단계 P6 DELETE /rooms/{room}(관리 키만 — 본문을 읽기 전에 확인했다) */
  const adminDeleteRoom = async (req, name) => {
    const out = await deleteRoom(name, '관리 요청');
    if (!out) throw new HttpError(404, 'no-room', '없는 방');
    return { room: name, ...out };
  };

  /**
   * 9단계 P6 POST /admin/rooms/{room}/taken 본문 {seq}(관리 키만): 바깥 시스템이 그 seq 의 문서를 받아 갔다 — 그 뒤로 편집이
   * 없으면 방을 지운다. seq 는 늘 밝힌다(없으면 400 — 어느 판을 받았는지 모르고 지우지 않는다). 그 뒤로 편집이 있으면 409 changed.
   */
  const adminTaken = async (req, name, raw) => {
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad-json', '본문이 JSON 이 아니다'); }
    const seq = body?.seq;
    if (!Number.isInteger(seq) || seq < 0) throw new HttpError(400, 'bad-request', '받아 간 판의 seq(0 이상 정수)가 필요하다 — X-Collab-Seq 로 받은 값');
    const out = await deleteRoom(name, `바깥 시스템이 seq ${seq} 를 받아 감`, { expectSeq: seq });
    if (!out) throw new HttpError(404, 'no-room', '없는 방');
    if (out.changed !== undefined) throw new HttpError(409, 'changed', `받아 간 판(seq ${seq}) 뒤로 편집이 있어(지금 seq ${out.changed}) 지우지 않았다`, { seq: out.changed });
    return { room: name, seq, ...out };
  };

  /**
   * 9단계 P6 보존 기한: 저장소의 방 중 메모리에 없고(열린 연결·정본 워커가 없다) 마지막 활동(meta.lastActive, 없으면 savedAt)이
   * retentionDays 전인 것을 지운다. → 지운 방 이름들. 훑기는 한 번에 하나씩 돈다(앞 훑기가 끝난 뒤 다음) — 뜰 때의 훑기는 listen
   * 뒤에서 돌고(방이 많아도 시작을 늦추지 않는다), 그동안 지우는 방은 없는 방으로 본다(deleting). 부른 쪽은 앞 훑기까지 끝난
   * 뒤에 답을 받는다(9단계 Q9 첫 CI 실행: 뜰 때의 훑기와 시험이 부른 훑기가 겹쳐, 뒤의 것이 지우는 중인 방을 건너뛰고 먼저
   * 끝났다).
   */
  let sweeping = Promise.resolve([]);
  const sweepRetention = () => {
    const next = sweeping.catch(() => []).then(() => sweepRetentionOnce());
    sweeping = next;
    return next;
  };
  const sweepRetentionOnce = async () => {
    if (!store || retentionDays === null || closed || typeof store.rooms !== 'function' || typeof store.remove !== 'function') return [];
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const removed = [];
    for (const name of await store.rooms()) {
      if (closed || rooms.has(name) || deleting.has(name)) continue;
      let meta;
      try { meta = await store.readMeta(name); } catch { continue; }
      const last = Date.parse(meta.lastActive ?? meta.savedAt ?? '');
      if (!Number.isFinite(last) || last > cutoff) continue;
      deleting.add(name);
      try {
        if (rooms.has(name)) continue; // 훑는 사이 누가 열었다
        if (await store.remove(name)) { removed.push(name); log(`[${ids.room(name)}] 보존 기한(${retentionDays}일)이 지나 지움: 마지막 활동 ${new Date(last).toISOString()}`); }
      } finally {
        deleting.delete(name);
      }
    }
    return removed;
  };

  /** 참여자가 모두 나간 방: 저장본을 쓰고, 10분 동안 아무도 오지 않으면 세대 전환 뒤 메모리에서 내린다. */
  const onRoomEmpty = (room) => {
    if (closed) return; // 서버를 닫는 중(close 가 저장본을 쓴다)
    enqueue(room, () => saveDoc(room, '마지막 참여자 나감'));
    scheduleUnload(room);
  };

  /** 빈 방을 10분 뒤 세대 전환하고 메모리에서 내린다(참여자가 오면 admit 이 타이머를 지운다). */
  const scheduleUnload = (room) => {
    if (!store || closed) return;
    clearTimeout(room.generationTimer);
    room.generationTimer = setTimeout(() => enqueue(room, async () => {
      room.generationTimer = null;
      if (room.clients.size > 0 || room.waiting.length > 0 || rooms.get(room.name) !== room) return;
      // 이 세대의 기준점 뒤로 편집이 없으면(내려받기만 했거나 방을 만들기만 함) 세대를 바꾸지 않는다.
      if (room.seq !== room.generationSeq) await changeGeneration(room, `방이 ${Math.round(generationIdleMs / 1000)}초 빔`);
      if (room.clients.size > 0 || room.waiting.length > 0) return;
      clearTimeout(room.docTimer);
      await room.canonical?.terminate();
      rooms.delete(room.name);
      await touchRoom(room);
      log(`[${ids.room(room.name)}] 메모리에서 내림`);
    }), generationIdleMs);
    room.generationTimer.unref?.();
  };

  /** 권한이 모자란 메시지: 연결은 두고 그 메시지만 거절한다(D0·D4). reason = scope | unsupported | confined */
  const forbidden = (ws, room, what, reason, msg = {}, detail = '') => {
    log(`[${ids.room(room.name)}] forbidden ${who(ws)} ${what} ${reason}${detail ? ` (${detail})` : ''}`);
    send(ws, { type: 'forbidden', what, reason, ...(typeof msg.batchId === 'string' ? { batchId: msg.batchId } : {}) });
  };

  const handleBase = (ws, room, msg) => {
    if (ws.meta.perm.level !== 'edit') return forbidden(ws, room, 'base', 'scope');
    if (room.base !== null || room.baseOwner !== ws) {
      log(`[${ids.room(room.name)}] base 무시: ${who(ws)} 는 담당이 아니거나 이미 정해짐`);
      return send(ws, { type: 'error', error: 'base 를 보낼 차례가 아니다' });
    }
    if (typeof msg.data !== 'string' || !msg.data) {
      return send(ws, { type: 'error', error: 'base.data 가 비었다' });
    }
    // D5: 플러그인이 "원래 암호 문서"라고 알린 base. 서버는 바이트만으로는 알 수 없다(암호 없는 바이트) — 플러그인 확인은
    // 실수로 공유하는 것을 막는 장치다.
    if (msg.encryptedSource === true && !allowEncrypted) {
      log(`[${ids.room(room.name)}] base 거절 ${who(ws)}: 암호 문서(서버가 받지 않음)`);
      send(ws, { type: 'invalid', what: 'base', reason: 'encrypted' });
      setTimeout(() => ws.close(), delayMs + 50);
      return;
    }
    if (!room.canonical) return commitBase(ws, room, msg.data, null, msg.encryptedSource === true);
    enqueue(room, async () => {
      if (room.base !== null || room.baseOwner !== ws) return;
      const res = await room.canonical.load(msg.data);
      if (room.base !== null || room.baseOwner !== ws) return; // 적재하는 동안 담당이 나갔다
      if (!res.ok) {
        log(`[${ids.room(room.name)}] base 거절 ${who(ws)}: ${res.reason}`);
        send(ws, { type: 'invalid', what: 'base', reason: res.reason });
        setTimeout(() => ws.close(), delayMs + 50);
        return;
      }
      if (store) {
        // 첫 방 생성: 첫 참여자의 base 가 0세대 기준점(seq 0). 0세대는 welcome 에 싣지 않는다 — base 담당은 base 를
        // 정하기 전에 welcome 을 받으므로, 세대를 따로 알려 주지 않아도 0 으로 맞는다.
        await store.setBase(room.name, { baseSeq: room.seq, data: gunzipSync(Buffer.from(msg.data, 'base64')), engine: serverEngine, generation: 0, encryptedSource: msg.encryptedSource === true });
        room.generation = 0;
        room.generationSeq = room.seq;
      }
      commitBase(ws, room, msg.data, res.digest, msg.encryptedSource === true);
    });
  };

  const commitBase = (ws, room, data, digest, encryptedSource = false) => {
    room.base = data;
    room.encryptedSource = encryptedSource;
    room.baseSeq = room.seq;
    if (digest) keepCanonDigest(room, room.seq, digest);
    room.baseOwner = null;
    log(`[${ids.room(room.name)}] base 확정 by ${who(ws)} (${data.length}B64)${digest ? ` 정본 ${digest.slice(0, 12)}` : ''}`);
    const waiting = room.waiting.splice(0);
    for (const w of waiting) if (w.readyState === w.OPEN) welcome(room, w, room.base);
  };

  const handleOps = (ws, room, msg) => {
    if (!room.clients.has(ws)) return send(ws, { type: 'error', error: 'welcome 전에는 ops 를 보낼 수 없다' });
    if (!Array.isArray(msg.entries) || msg.entries.length === 0) {
      return send(ws, { type: 'error', error: 'entries 는 비어 있지 않은 배열이어야 한다' });
    }
    // D0·D4 권한: view 는 편집을 보낼 수 없다. form·comment 는 정본이 결과로 확인한다(정본이 없으면 판정할 수 없다).
    const { perm } = ws.meta;
    if (perm.level === 'none') return forbidden(ws, room, 'ops', 'scope', msg);
    // 좁은 권한(form·comment)은 결과 전송(state)을 보낼 수 없다 — 정본에 닿기 전에 거절한다. 판정은 파싱한 모델만 보므로,
    // rhwp 가 모델에 남기지 않는 레코드를 끼운 바이트가 판정을 지나 다른 참여자에게 그대로 갈 수 있기 때문이다.
    if (perm.level === 'confined' && msg.entries.some((e) => e?.kind === 'state')) return forbidden(ws, room, 'ops', 'scope', msg, '좁은 권한의 state');
    // D6: 메모 작성자는 그 연결의 이름(토큰의 name, 없으면 hello 의 표시 이름)이어야 한다 — 모든 권한
    const authorWhy = memoAuthorViolation(msg.entries, ws.meta.name, ids.name);
    if (authorWhy) return forbidden(ws, room, 'ops', 'author', msg, authorWhy);
    if (perm.level === 'confined' && !room.canonical) return forbidden(ws, room, 'ops', 'unsupported', msg, '정본이 꺼져 있음');
    // 4단계 U3: state 항목은 형식 필드(kind·data·range)만 남긴다. 정본이 없으면 범위 표시를 확인할 수 없으므로 뗀다 — 받는
    // 쪽은 보통 state 로 다룬다(안전 쪽).
    msg = { ...msg, entries: msg.entries.map((e) => (e?.kind === 'state' ? stateFields(e, Boolean(room.canonical)) : e)) };
    // 9단계 Q3: 메모를 만드는 op 의 시각은 서버가 정한다(정본 적용·기록 전에). 바꾼 묶음은 replaced 로 기록·방송한다 — 보낸
    // 쪽은 확정(ack)에서 서버 값으로 되감아 얹는다. replaced 는 서버만 붙인다(보낸 값은 버린다).
    const stamped = stampMemoTimes(msg.entries, memoTimeOf(memoClock()));
    msg = { ...msg, entries: stamped.entries, replaced: stamped.changed };
    if (!room.canonical) return commitOps(ws, room, msg, null);
    // P5: 정본 처리를 기다리는 이 연결의 묶음 수. 정상 클라이언트는 확정을 받은 뒤 다음 묶음을 보낸다 — 넘기면 닫는다.
    if ((ws.queuedBatches ?? 0) >= MAX_QUEUED_BATCHES) {
      log(`[${ids.room(room.name)}] 닫음 ${who(ws)}: 확정 전 묶음 ${MAX_QUEUED_BATCHES}개를 넘음`);
      send(ws, { type: 'error', error: `확정을 받기 전에 보낸 편집 묶음이 ${MAX_QUEUED_BATCHES}개를 넘었다` });
      setTimeout(() => ws.close(1008, 'too-many-batches'), delayMs + 50);
      return;
    }
    ws.queuedBatches = (ws.queuedBatches ?? 0) + 1;
    enqueue(room, async () => {
      ws.queuedBatches -= 1;
      if (!room.clients.has(ws)) return;
      if (room.base === null || msg.base !== room.seq) return commitOps(ws, room, msg, null); // reject 경로
      // D6·Q2: comment 권한(편집 권한 없음)은 자기 메모(그 사람이 만든 메모 — 서버가 적은 주인)만 고치고 지운다
      const res = await room.canonical.apply(msg.entries, perm.level === 'confined'
        ? { confine: perm.kinds, ...(perm.kinds.includes('comment') ? { memoOwner: { owned: ownedMemos(room, ws.meta.memoKey) } } : {}) } : {});
      if (!res.ok && res.forbidden) return forbidden(ws, room, 'ops', res.reason, msg, res.detail ?? '');
      if (!res.ok) {
        log(`[${ids.room(room.name)}] invalid ${who(ws)} base=${msg.base}: ${res.reason}${res.panic ? ' (패닉 — 정본 재생성)' : ''}`);
        send(ws, { type: 'invalid', what: 'ops', reason: res.reason, ...(typeof msg.batchId === 'string' ? { batchId: msg.batchId } : {}) });
        if (res.panic) {
          const rebuilt = await room.canonical.rebuild(room.base, room.log);
          const expect = room.canonDigests.get(room.seq);
          log(`[${ids.room(room.name)}] 정본 재생성 (세대 ${room.canonical.generation}) ${rebuilt.ok ? `digest ${rebuilt.digest.slice(0, 12)}${expect && expect !== rebuilt.digest ? ` ≠ 기대 ${expect.slice(0, 12)}` : ''}` : `실패: ${rebuilt.reason}`}`);
        }
        return;
      }
      // 6단계 S1: 정본이 state 를 다시 쓴 바이트 S 로 바꿨으면, 기록·방송·보낸 쪽 ack 모두 C 대신 S 를 쓴다.
      if (res.replaced?.length) {
        const byIndex = new Map(res.replaced.map((r) => [r.index, r.data]));
        // U3: 범위 표시는 그대로 넘긴다 — 정본이 확인했고, 다시 쓴 S 도 같은 모델이라 표시가 유효하다
        msg = { ...msg, entries: msg.entries.map((e, i) => (byIndex.has(i) ? { kind: 'state', data: byIndex.get(i), ...(e.range ? { range: e.range } : {}) } : e)), replaced: true };
      } else if (msg.entries.some((e) => e?.kind === 'state') && !rewriteWarned) {
        rewriteWarned = true;
        log('경고: 정본에 state 다시 쓰기 보조(collabRewriteState)가 없다 — 받은 state 바이트를 그대로 기록·방송한다(6단계 S1 전)');
      }
      if (store) {
        // 디스크에 덧붙이고 fsync 한 뒤에 방송한다. 쓰기에 실패하면 거절하고 정본을 디스크와 같은 상태로 되돌린다.
        const item = { seq: room.seq + 1, clientId: ws.meta.clientId, entries: msg.entries, ...stampOf(ws, msg) };
        try {
          await store.append(room.name, item);
        } catch (error) {
          log(`[${ids.room(room.name)}] 기록 쓰기 실패 ${who(ws)}: ${error.message} — 거절, 정본 재생성`);
          send(ws, { type: 'invalid', what: 'ops', reason: '서버가 편집을 저장하지 못했습니다', ...(typeof msg.batchId === 'string' ? { batchId: msg.batchId } : {}) });
          await room.canonical.rebuild(room.base, room.log);
          return;
        }
      }
      // 9단계 Q2: 이 묶음이 만든 메모의 주인을 적는다(방송 전에 — 저장소가 있으면 meta 에도). 같은 번호를 다시 쓰면 덮는다
      if (res.memoCreated?.length && ws.meta.memoKey) {
        for (const m of res.memoCreated) room.memoOwners.set(m.id, { key: ws.meta.memoKey, author: m.author });
        if (store) {
          try { await store.setMemoOwners(room.name, Object.fromEntries(room.memoOwners)); } catch (error) { log(`[${room.name}] 메모 주인을 저장하지 못함: ${error.message}`); }
        }
      }
      commitOps(ws, room, msg, res.digest);
    });
  };

  /** 4단계 U3: state 항목의 형식 필드. 범위 표시는 정본이 확인할 때만(`keepRange`) 남긴다. */
  const stateFields = (e, keepRange) => ({
    kind: 'state',
    data: e.data,
    ...(keepRange && e.range !== undefined ? { range: e.range } : {}),
  });

  /** 기록 항목의 덧붙임: 묶음 이름(클라이언트 값)과 sub(서버가 찍는 값 — 클라이언트가 보낸 sub 는 쓰지 않는다). */
  const stampOf = (ws, msg) => ({
    ...(typeof msg.batchId === 'string' ? { batchId: msg.batchId } : {}),
    ...(ws.meta.sub ? { sub: ws.meta.sub } : {}),
    // 6단계 S1: 정본이 state 를 다시 쓴 묶음 — 기록 항목 자체에 남겨 실시간·catchup·welcome 기록이 모두 같은 모양이 되게
    ...(msg.replaced ? { replaced: true } : {}),
  });

  const commitOps = (ws, room, msg, digest) => {
    if (room.base === null || msg.base !== room.seq) {
      log(`[${ids.room(room.name)}] reject ${who(ws)} base=${msg.base} room.seq=${room.seq}${room.base === null ? ' (base 없음)' : ''}`);
      return send(ws, { type: 'reject', seq: room.seq, ...(typeof msg.batchId === 'string' ? { batchId: msg.batchId } : {}) });
    }
    room.seq += 1;
    if (digest) keepCanonDigest(room, room.seq, digest);
    const entry = { seq: room.seq, clientId: ws.meta.clientId, entries: msg.entries, ...stampOf(ws, msg) };
    // state 기록은 새 기준점 — 그 앞의 로그는 늦은 참여·재동기화에 더 필요 없다.
    const lastState = msg.entries.findLastIndex((e) => e?.kind === 'state' && typeof e.data === 'string');
    if (lastState >= 0) {
      room.base = msg.entries[lastState].data;
      room.baseSeq = room.seq; // 이 묶음의 state 앞에서 끊긴 참여자는 따라잡지 못한다(state 가 기록에 없다)
      const rest = msg.entries.slice(lastState + 1);
      room.log = rest.length > 0 ? [{ seq: room.seq, clientId: ws.meta.clientId, entries: rest, ...stampOf(ws, msg) }] : [];
    } else {
      room.log.push(entry);
    }
    const kinds = msg.entries.map((e) => (e?.kind === 'state' ? 'STATE' : e?.m)).join(',');
    log(`[${ids.room(room.name)}] seq=${room.seq} ${who(ws)} entries=${msg.entries.length} [${kinds.length > 160 ? `${kinds.slice(0, 160)}…` : kinds}]${lastState >= 0 ? ' (새 기준점)' : ''}`);
    // replaced(기록 항목에 있음): 정본이 state 를 다시 쓴 묶음(6단계 S1) — 보낸 쪽은 자기 state 를 이 바이트로 바꿔 다시 읽는다
    broadcast(room, { type: 'ops', ...entry });
    scheduleDocSave(room);
  };

  const handleDigest = (ws, room, msg) => {
    if (!room.clients.has(ws)) return;
    const { seq, digest } = msg;
    if (!Number.isInteger(seq) || typeof digest !== 'string' || !digest) {
      return send(ws, { type: 'error', error: 'digest 에 seq·digest 가 필요하다' });
    }
    // 보관 범위 밖(지나간 seq)이나 아직 없는 seq 는 무시한다.
    if (seq > room.seq || seq <= room.seq - DIGEST_WINDOW) return;
    // S3-2: 정본 digest 가 있으면 그것이 기준 — 다르면 그 클라이언트에만 알린다(그 클라이언트만 재동기화).
    const canon = room.canonDigests.get(seq);
    if (canon !== undefined) {
      if (canon === digest) {
        log(`[${ids.room(room.name)}] digest seq=${seq} ${who(ws)} 정본과 일치`);
        return;
      }
      log(`[${ids.room(room.name)}] DIVERGED seq=${seq} ${who(ws)} ${digest.slice(0, 12)} ≠ 정본 ${canon.slice(0, 12)}`);
      return send(ws, { type: 'diverged', seq });
    }
    // 정본이 없으면 처음 보고가 기준이 되어 방 전체를 재동기화시킬 수 있다 — 편집 권한(edit)이 없는 연결의 보고는 쓰지 않는다.
    if (ws.meta.perm.level !== 'edit') return;
    const first = room.digests.get(seq);
    if (!first) {
      room.digests.set(seq, { digest, clientId: ws.meta.clientId });
      for (const key of room.digests.keys()) if (key <= room.seq - DIGEST_WINDOW) room.digests.delete(key);
      log(`[${ids.room(room.name)}] digest seq=${seq} ${who(ws)} ${digest.slice(0, 12)}`);
      return;
    }
    if (first.digest === digest) {
      log(`[${ids.room(room.name)}] digest seq=${seq} ${who(ws)} 일치`);
      return;
    }
    log(`[${ids.room(room.name)}] DIVERGED seq=${seq} ${who(ws)} ${digest.slice(0, 12)} ≠ ${first.digest.slice(0, 12)} (${first.clientId.slice(0, 8)})`);
    if (!room.diverged.has(seq)) {
      room.diverged.add(seq);
      broadcast(room, { type: 'diverged', seq });
    }
  };

  // ── 9단계 P5 한도(server/limits.mjs, 규약 §3.4) ─────────────────────────

  /** 연결 수 한도: `limited` 로 알리고 닫는다(4429). scope = address | user. 클라이언트는 retryAfterMs 뒤에 다시 붙는다. */
  const limitConnection = (ws, scope, detail, roomName = ws.helloRoom) => {
    log(`[${ids.room(roomName)}] limited connections(${scope}) ${detail}`);
    send(ws, { type: 'limited', what: 'connections', scope, retryAfterMs: CONNECTION_RETRY_MS });
    setTimeout(() => { if (ws.readyState === ws.OPEN) ws.close(CLOSE_LIMITED, 'limited'); }, delayMs + 50);
  };

  /** R10 캐럿 중계: 크기·꼴을 보고(넘거나 틀리면 버림) 알려진 필드만, 순서·저장 없이 참여자마다 초당 20회까지. */
  const handleCursor = (ws, room, msg, bytes) => {
    const fields = bytes <= MAX_CURSOR_BYTES ? cursorFields(msg) : null;
    if (!fields) {
      if (!ws.cursorDropLogged) { ws.cursorDropLogged = true; log(`[${ids.room(room.name)}] cursor 버림 ${who(ws)}: ${bytes > MAX_CURSOR_BYTES ? `${bytes}B > ${MAX_CURSOR_BYTES}B` : '꼴이 틀림'} (이 연결에서 한 번만 남김)`); }
      return;
    }
    const now = Date.now();
    const t = ws.cursorTimes ?? (ws.cursorTimes = []);
    while (t.length && now - t[0] > 1000) t.shift();
    if (t.length >= 20) return;
    t.push(now);
    const out = JSON.stringify({ type: 'cursor', clientId: ws.meta.clientId, name: ws.meta.name, seq: fields.seq, caret: fields.caret });
    for (const other of room.clients) if (other !== ws) sendRaw(other, out);
  };

  /** resync → welcome(resync). 연결마다 1분 한도를 넘으면 `limited` 로 다시 해도 되는 때를 알린다(연결은 둔다). */
  const handleResync = (ws, room) => {
    if (room.base === null) return send(ws, { type: 'error', error: '아직 base 가 없다' });
    const wait = (ws.resyncWindow ??= new RateWindow(lim.resyncPerMinute)).hit();
    if (wait > 0) {
      log(`[${ids.room(room.name)}] limited resync ${who(ws)} (1분 ${lim.resyncPerMinute}회, ${wait}ms 뒤)`);
      return send(ws, { type: 'limited', what: 'resync', retryAfterMs: wait });
    }
    return welcome(room, ws, room.base, { resync: true });
  };

  /** 연결이 닫힐 때 P5 의 셈을 푼다(방에 들어가기 전에 닫힌 연결도) */
  const releaseConnection = (ws) => {
    clearTimeout(ws.helloTimer);
    if (ws.countedAddress !== undefined) { addressConns.remove(ws.countedAddress); ws.countedAddress = undefined; }
    if (ws.countedUser) { userConns.remove(ws.countedUser); ws.countedUser = null; }
  };

  /** 서버 핑: 주기마다 핑을 보내고, 앞 주기의 핑에 퐁이 없던 연결은 끊는다(브라우저는 퐁을 스스로 보낸다). */
  const pingTimer = lim.pingIntervalMs ? setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.alive === false) {
        log(`[${ids.room(ws.meta?.room)}] 핑 응답 없음 ${who(ws)} — 끊음`);
        ws.terminate();
        continue;
      }
      ws.alive = false;
      try { ws.ping(); } catch { /* 닫히는 중 */ }
    }
  }, lim.pingIntervalMs) : null;
  pingTimer?.unref?.();

  const handleClose = (ws) => {
    clearConnectionAuth(ws); // P3
    const room = ws.meta && rooms.get(ws.meta.room);
    if (!room) return;
    room.clients.delete(ws);
    room.waiting = room.waiting.filter((w) => w !== ws);
    log(`[${ids.room(room.name)}] 나감 ${who(ws)} 참여자=${room.clients.size}`);
    broadcast(room, { type: 'cursor-leave', clientId: ws.meta.clientId });
    if (room.baseOwner === ws) {
      // base 를 보내기 전에 나갔다. 기다리던 다음 참여자에게 담당을 넘긴다.
      room.baseOwner = null;
      const k = room.waiting.findIndex((w) => w.meta.perm.level === 'edit');
      if (k >= 0) {
        const [next] = room.waiting.splice(k, 1);
        room.baseOwner = next;
        welcome(room, next, null);
      }
    }
    if (store && room.clients.size === 0 && room.waiting.length === 0) onRoomEmpty(room);
    // 12단계 T3: 데모 방이 비었다 — 빈 방 수명을 잰다(sweepDemo)
    if (room.demo && room.clients.size === 0 && room.waiting.length === 0 && room.demo.emptySince === null) room.demo.emptySince = demoClock();
  };

  // ── 5단계 D3: 파일로 방 열기 (HTTP API, server/http.mjs) ───────────────

  /** HTTP 요청의 `Authorization: Bearer` 토큰을 확인한다. scopes 중 하나가 있어야 한다. 인증을 끄면 누구나. */
  const authorizeHttp = async (req, room, scopes) => {
    if (!authOn) return { sub: null, name: null, scope: ['edit', 'create'] };
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
    if (!m) throw new AuthError('missing', '토큰이 없다');
    const user = normalizeUser(await auth.verify(m[1], room), auth.roleMap ?? null, { strict: strictScope });
    checkRevoked(room, user.sub); // R4: 관리 API 로 거둔 사람
    if (!scopes.some((s) => user.scope.includes(s))) throw new AuthError('scope', `권한이 없다 (${scopes.join('·')} 필요)`);
    return user;
  };

  /** hs256 처럼 서버가 토큰을 만들 수 있으면 새 방의 초대 토큰(권한마다 하나, name 없음)을 만든다. */
  const makeInvites = (room) => {
    if (invites !== 'on' || typeof auth.issue !== 'function') return {}; // P4: 초대 토큰을 끈 서버
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + inviteTtlSec;
    const invite = {};
    for (const scope of JOIN_SCOPES) invite[scope] = auth.issue({ sub: 'invite', room, scope, iat, exp });
    return { invite, inviteExpiresAt: new Date(exp * 1000).toISOString() };
  };

  // ── 6단계 S2 왕복 점검 ──
  /** 빌드에 점검 보조가 있는가(한 번 묻고 기억한다) */
  let roundtripSupported = null;
  const roundtripAvailable = async (room) => {
    if (roundtripSupported === null) {
      const caps = await room.canonical.call('capabilities');
      if (!caps.ok) return false;
      roundtripSupported = caps.roundtripCheck === true;
    }
    return roundtripSupported;
  };
  /** 돌고 있는 점검 워커(서버를 닫을 때 버린다) */
  const roundtripCheckers = new Set();
  /** 11단계 S1: 점검 표를 줄 수 없다(실행·기다림이 모두 참) — 503 busy */
  const roundtripBusy = () => {
    const s = checkSlots.stats();
    log(`왕복 점검이 붐벼 방 만들기를 받지 않음(실행 ${s.running}/${s.workers}, 기다림 ${s.waiting}/${s.queue}) — 503, ${busyRetryAfterSec}초 뒤`);
    return new HttpError(503, 'busy', `왕복 점검이 붐빈다 — 잠시 뒤 다시 만든다(서버 설정 COLLAB_ROUNDTRIP_WORKERS)`, { reason: 'busy', retryAfter: busyRetryAfterSec });
  };
  /**
   * 11단계 S1: 표(ticket)가 있으면 실행 차례를 기다린 뒤 점검하고, 끝나면 표를 돌려준다. 시간 상한은 차례가 온 뒤부터 잰다.
   * 기다리는 동안 서버를 닫으면 점검하지 않는다.
   */
  const checkRoundtrip = async (name, packed, { encrypted = false, ticket = null } = {}) => {
    try {
      if (ticket) {
        const s = checkSlots.stats();
        const turn = ticket.start();
        if (ticket.waited) log(`[${ids.room(name)}] 왕복 점검 차례를 기다림(실행 ${s.running}/${s.workers}, 기다림 ${s.waiting}/${s.queue})`);
        await turn;
      }
      if (closed) return roundtripUnknown('error');
      return await runRoundtripCheck(name, packed, { encrypted });
    } finally {
      ticket?.release();
    }
  };
  /**
   * 왕복 점검을 따로 둔 워커에서 돌린다 — 방의 정본 워커는 붙잡지 않는다(큰 표 문서는 수십 초 걸린다). 열기 + 점검이 상한
   * (roundtripTimeoutMs)을 넘으면 그 워커를 버리고 {ok: null, reason: 'timeout'}, 워커가 실패하면 {ok: null, reason: 'error'}.
   */
  const runRoundtripCheck = async (name, packed, { encrypted = false } = {}) => {
    const t0 = Date.now();
    // 워커 자체의 호출 시간 제한은 상한보다 길게 — 상한은 아래 deadline 이 지킨다
    const checker = new Canonical({ pkg, timeoutMs: roundtripTimeoutMs + 60_000, log: (m) => log(`[${ids.room(name)}] 점검 워커: ${m}`) });
    roundtripCheckers.add(checker);
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), roundtripTimeoutMs); });
    const work = (async () => {
      // 9단계 P1: 올린 원본과 첫 저장도 견준다. 원래 암호 문서면 packed 는 rhwp 가 풀어 낸 저장본이라 견주지 않는다
      const loaded = await checker.load(packed, { keepSource: !encrypted });
      return loaded.ok ? checker.roundtrip() : loaded;
    })();
    try {
      const rt = await Promise.race([work, deadline]);
      if (rt.timeout) {
        log(`[${ids.room(name)}] 왕복 점검 시간 초과(${roundtripTimeoutMs}ms) — 점검 워커를 버림`);
        return roundtripUnknown('timeout');
      }
      if (!rt.ok) {
        log(`[${ids.room(name)}] 왕복 점검 실패: ${rt.reason}`);
        return roundtripUnknown('error');
      }
      if (!rt.supported) return null;
      let result = summarizeRoundtrip(encrypted ? { ...rt.result, sourceSkipped: 'encrypted' } : rt.result);
      // 7단계 B: 배치 점검 — 같은 워커·같은 시간 상한(남은 시간). 넘거나 실패하면 왕복 점검 결과는 그대로 두고 배치만 모른다
      let layoutNote = '';
      if (roundtripLayout === 'on') {
        const lay = await Promise.race([checker.roundtripLayout(), deadline]);
        if (lay.timeout || !lay.ok) {
          result = { ...result, layoutUnknown: lay.timeout ? 'timeout' : 'error' };
          layoutNote = lay.timeout ? ', 배치 점검 시간 초과' : `, 배치 점검 실패: ${lay.reason}`;
        } else if (lay.supported) {
          if (lay.entry) result = summarizeRoundtrip({ ...result, ok: false, lost: [...result.lost, lay.entry] });
          layoutNote = `, 배치 ${lay.ms}ms`;
        }
      }
      log(`[${ids.room(name)}] 왕복 점검 ${result.ok ? '통과' : `경고 ${result.lost.map((l) => `${l.kind}×${l.count}`).join(', ') || `IR 차이 ${result.irDiff}`}`} (점검 ${rt.ms}ms${layoutNote}, 열기 포함 ${Date.now() - t0}ms)`);
      return result;
    } finally {
      clearTimeout(timer);
      roundtripCheckers.delete(checker);
      await checker.terminate();
    }
  };
  /**
   * warn: 방을 만든 뒤 뒤에서 점검한다. 결과는 방 메타에 남기고, 통과가 아니면(경고·점검 못 함) 지금 방에 있는 참여자에게
   * `roundtrip` 알림을 한 번 보낸다 — 그 뒤 들어오는 참여자는 welcome 에서 받는다. 그 사이 방을 메모리에서 내렸다 다시
   * 올렸어도 지금 방에 반영한다.
   */
  const roundtripInBackground = (room, packed, ticket = null) => checkRoundtrip(room.name, packed, { encrypted: room.encryptedSource, ticket }).then((result) => enqueue(room, async () => {
    room.roundtripCheck = null;
    // 9단계 P6: 점검이 도는 동안 방을 지웠으면 결과를 남기지 않는다(지운 폴더를 meta 로 되살리지 않게)
    if (!result || closed || room.deleted) return;
    const targets = new Set([room, rooms.get(room.name)].filter(Boolean));
    for (const r of targets) r.roundtrip = result;
    if (store) {
      try { await store.setRoundtrip(room.name, result); } catch (error) { log(`[${ids.room(room.name)}] 왕복 점검 결과를 저장하지 못함: ${error?.message ?? error}`); }
    }
    if (result.ok !== true) for (const r of targets) broadcast(r, { type: 'roundtrip', roundtrip: result });
  }));

  /**
   * POST /rooms 의 본문을 읽기 전(P5): 머리의 토큰(create 권한)과 서버 상태를 본다. 통과하면 확인된 사용자 — 본문은 그 뒤에만
   * 읽는다(권한 없는 요청이 큰 본문으로 서버를 붙잡지 못하게).
   */
  const beforeCreateRoom = async (req) => {
    // 12단계 T3: 데모 꼴은 데모 끝점으로만 방을 만든다(만들기 토큰을 밖에 주지 않는다)
    if (demoCfg) throw new HttpError(404, 'not-found', '데모 서버는 /demo/rooms·/demo/upload 로만 방을 만든다');
    const user = await authorizeHttp(req, null, ['create']);
    // 10단계 R9: 편집기가 다시 쓴 바이트(편집기의 표시 — 정직한 클라이언트의 표시일 뿐, 원본 대조는 올린 바이트에 대해 한다)
    if (editorStart === 'off' && fromEditor(req)) throw new HttpError(422, 'editor-start', '편집기에서 다시 쓴 문서로는 방을 만들지 않는다 — 원본 파일을 올린다(서버 설정 COLLAB_EDITOR_START)', { reason: 'editor-start' });
    if (!canonical) throw new HttpError(501, 'no-canonical', '정본(COLLAB_CANONICAL)이 꺼져 있어 파일을 검사할 수 없다');
    if (closed) throw new HttpError(503, 'closing', '서버를 닫는 중이다');
    // 11단계 S1: 점검이 붐비면 본문을 읽기 전에 돌려보낸다(표는 본문을 읽은 뒤 받는다 — 그 사이 바뀌면 거기서 다시 본다)
    if (roundtripMode !== 'off' && checkSlots.full) throw roundtripBusy();
    if (draining) throw new HttpError(503, 'draining', '서버를 새 판으로 올리려고 새 방을 받지 않는다 — 잠시 뒤 다시 만든다');
    return user;
  };

  /**
   * POST /rooms: 정본으로 열어 검사한 뒤 새 방(0세대 기준점 = 올린 바이트 그대로)을 만든다. user = beforeCreateRoom 의 답.
   * 12단계 T3: opts.demo 면 데모 방(수명을 잰다) — 데모 끝점이 부른다
   */
  const createRoomFromFile = async (req, raw, user, opts = {}) => {
    // 11단계 S1: 문서를 열기 전에 점검 표를 받는다(붐비면 열지도 않는다). 점검이 끝나면 돌려주고, warn 이면 뒤의 점검으로 넘긴다.
    // 그 전에 실패하면 여기서 돌려준다.
    const slot = { ticket: null };
    if (roundtripMode !== 'off') {
      slot.ticket = checkSlots.reserve();
      if (!slot.ticket) throw roundtripBusy();
    }
    try {
      return await createRoomFromFileWith(req, raw, user, slot, opts);
    } finally {
      slot.ticket?.release();
    }
  };
  const createRoomFromFileWith = async (req, raw, user, slot, opts = {}) => {
    if (closed) throw new HttpError(503, 'closing', '서버를 닫는 중이다');
    try { formatOf(raw); } catch { throw new HttpError(415, 'not-hwp', 'HWP·HWPX 파일이 아니다'); }
    // 10단계 R3: HWP3 는 rhwp 가 HWP5 로 저장해 올린 원본과 견주지 못한다 — 받지 않기로 했으면(운영 꼴 기본) 열기 전에 거절
    if (!allowHwp3 && isHwp3(raw)) throw new HttpError(422, 'hwp3', 'HWP 3.0 문서는 공동편집할 수 없다 — rhwp 는 HWP5 로 저장해 올린 원본과 견주지 못한다(서버 설정 COLLAB_ALLOW_HWP3)', { reason: 'hwp3' });
    let packed = gzipSync(raw).toString('base64');
    // WebSocket base 와 같은 규칙: welcome 에 실을 수 있어야 한다.
    const fits = (b64) => b64.length + 64 <= maxMessageBytes;
    if (!fits(packed)) throw new HttpError(413, 'too-large', `문서가 메시지 상한 ${maxMessageBytes}바이트를 넘는다`, { limit: maxMessageBytes });
    const name = randomBytes(16).toString('base64url');
    const room = createRoom(name);
    room.canonical = new Canonical({ pkg, timeoutMs: canonicalTimeoutMs, rangeCheck, log: (m) => log(`[${ids.room(name)}] ${m}`) });
    room.engine = serverEngine;
    let res = await room.canonical.load(packed);
    if (!res.ok && res.encrypted) {
      // 5단계 D5: 암호 문서는 기본으로 막는다. 허용(COLLAB_ALLOW_ENCRYPTED=1)이면 X-Collab-Document-Password 로 받은 암호로
      // 열어 암호 없는 바이트를 기준점으로 쓴다(방의 문서는 암호 없이 오간다 — encryptedSource 로 알린다).
      const fail = async (status, reason, message, extra = {}) => {
        await room.canonical.terminate();
        return new HttpError(status, reason, message, { reason, ...extra });
      };
      if (!allowEncrypted) throw await fail(400, 'encrypted', '암호가 걸린 문서는 공동편집할 수 없다(서버 설정 COLLAB_ALLOW_ENCRYPTED)', { allowed: false });
      let password;
      try {
        password = documentPassword(req);
      } catch (error) {
        if (error instanceof HttpError) throw await fail(400, 'bad-password', error.message, { allowed: true });
        throw error;
      }
      if (password === null) throw await fail(400, 'encrypted', '암호가 걸린 문서다 — X-Collab-Document-Password 로 문서 암호를 준다', { allowed: true });
      const dec = await room.canonical.decrypt(raw, password);
      if (!dec.ok) throw await fail(400, dec.wrongPassword ? 'wrong-password' : 'encrypted', dec.wrongPassword ? '문서 암호가 맞지 않다' : `암호 문서를 열지 못했다: ${dec.reason}`, { allowed: true });
      packed = dec.data;
      raw = gunzipSync(Buffer.from(packed, 'base64'));
      if (!fits(packed)) throw await fail(413, 'too-large', `문서가 메시지 상한 ${maxMessageBytes}바이트를 넘는다`, { limit: maxMessageBytes });
      room.encryptedSource = true;
      res = await room.canonical.load(packed);
    }
    if (!res.ok) {
      await room.canonical.terminate();
      // 여는 데 정본 워커 시간 제한(COLLAB_CANONICAL_TIMEOUT_MS)을 넘겼다 — 대개 문서가 커서다. 사람이 알아들을 까닭으로 따로 알린다.
      if (res.timeout) throw new HttpError(422, 'too-slow', `문서를 여는 데 ${canonicalTimeoutMs}ms 를 넘겼다(문서가 커서 공동편집으로 쓰기 어렵다)`, { reason: 'too-slow' });
      throw new HttpError(422, 'invalid-document', `문서를 열지 못했다: ${res.reason}`);
    }
    // 9단계 P1: 배포용 문서는 기본으로 막는다 — rhwp 는 저장할 때 복사·인쇄 제한을 풀어 일반 문서로 쓴다(왕복 점검도 source 로 잡는다)
    if (res.distribution && !allowDistribution) {
      await room.canonical.terminate();
      throw new HttpError(422, 'distribution', '배포용 문서는 공동편집할 수 없다 — rhwp 로 저장하면 복사·인쇄 제한이 풀린다(서버 설정 COLLAB_ALLOW_DISTRIBUTION)', { reason: 'distribution' });
    }
    // S2 왕복 점검: rhwp 가 모든 부분을 모델에서 다시 쓴 결과를 원본과 견준다. 손대지 않은 부분은 원본 바이트를 그대로 쓰므로
    // "저장 후 비교"로는 드러나지 않는 것(그 부분을 편집하면 사라질 것)을 방을 만들 때 알린다. 보조가 없으면 건너뛴다.
    // 점검은 따로 둔 워커에서(정본 워커를 붙잡지 않는다), 상한 COLLAB_ROUNDTRIP_TIMEOUT_MS. warn 은 방을 먼저 만들고 뒤에서,
    // block 은 상한까지 기다리고 내용 손실 경고·시간 초과·오류면 만들지 않는다. 7단계 B: 배치 경고(layout)만 있거나 배치 점검만
    // 못 했으면(layoutUnknown) 막지 않는다 — 내용은 그대로이고 모양만 달라진다. 경고는 응답·welcome 에 그대로 실린다.
    const roundtripLater = roundtripMode === 'warn' && await roundtripAvailable(room);
    if (roundtripMode === 'block' && await roundtripAvailable(room)) {
      room.roundtrip = await checkRoundtrip(name, packed, { encrypted: room.encryptedSource, ticket: slot.ticket });
      slot.ticket = null;
      const reason = roundtripBlockReason(room.roundtrip, { roundtripSource, allowEncrypted, allowHwp3 });
      if (reason) {
        await room.canonical.terminate();
        const why = room.roundtrip.ok === null ? `왕복 점검을 끝내지 못해(${room.roundtrip.reason})`
          : reason === 'roundtrip' ? 'rhwp 가 이 문서의 일부를 다루지 못해'
            : `올린 원본과 ${room.roundtrip.sourceSkipped ? '견주지 못해' : '일부만 견줘'}(${room.roundtrip.sourceSkipped ?? room.roundtrip.sourceWeak} — COLLAB_ROUNDTRIP_SOURCE)`;
        throw new HttpError(422, 'roundtrip', `${why} 방을 만들지 않았다(COLLAB_ROUNDTRIP=block)`, { reason, roundtrip: room.roundtrip });
      }
    }
    try {
      if (store) await store.setBase(name, { baseSeq: 0, data: raw, engine: serverEngine, generation: 0, encryptedSource: room.encryptedSource, roundtrip: room.roundtrip });
    } catch (error) {
      await room.canonical.terminate();
      throw error;
    }
    room.base = packed;
    room.baseSeq = 0;
    room.generationSeq = 0;
    keepCanonDigest(room, 0, res.digest);
    // 12단계 T3: 데모 방 — 만든 때와 빈 때(아직 아무도 없다)부터 수명을 잰다
    if (opts.demo) { const now = demoClock(); room.demo = { createdAt: now, expiresAt: now + demoCfg.maxAgeMs, emptySince: now }; }
    rooms.set(name, room);
    scheduleUnload(room);
    log(`[${ids.room(name)}] 방 생성(파일 ${raw.length}B, ${formatOf(raw)})${opts.demo ? ` 데모(${opts.demo})` : ''}${user.sub ? ` by ${ids.sub(user.sub)}` : ''} 정본 ${res.digest.slice(0, 12)}${store ? ' (저장)' : ''}${room.encryptedSource ? ' — 경고: 원래 암호 문서, 암호 없이 보관' : ''}${fromEditor(req) ? ' — 편집기에서 시작(다시 쓴 바이트라 원본 대조 없음)' : ''}`);
    if (roundtripLater) {
      room.roundtripCheck = roundtripInBackground(room, packed, slot.ticket);
      slot.ticket = null;
    }
    return { room: name, ...makeInvites(name), ...(roundtripLater ? { roundtrip: { pending: true } } : room.roundtrip ? { roundtrip: room.roundtrip } : {}),
      // 7단계 C: 원래 암호 문서였던 방 — 업로드 페이지가 내려받기에 암호 칸을 보인다
      ...(room.encryptedSource ? { encryptedSource: true } : {}) };
  };

  /** GET /rooms/{room}/document: 정본을 내보낸 최신 문서(원본 형식). 메모리에 없으면 저장소에서 연다. */
  const downloadDocument = async (req, name) => {
    await authorizeHttp(req, name, JOIN_SCOPES);
    // 7단계 C: 요청 머리의 문서 암호 — 있으면 정본을 원본 형식 계열로 암호를 걸어 내보낸다. 저장하지도 기록하지도 않는다.
    const password = documentPassword(req);
    let room = rooms.get(name);
    if (!room) {
      if (!(await storeHas(name))) throw new HttpError(404, 'no-room', '없는 방');
      room = rooms.get(name) ?? openRoom(name);
    }
    if (!room.canonical) throw new HttpError(501, 'no-canonical', '정본(COLLAB_CANONICAL)이 꺼져 있어 내보낼 수 없다');
    let out = null;
    await enqueue(room, async () => {
      if (room.broken) { out = new HttpError(409, 'broken', `이 방을 열 수 없다: ${room.broken}`); return; }
      if (room.base === null) { out = new HttpError(404, 'no-document', '아직 문서가 없다'); return; }
      // 원래 암호 문서였던 방: 작성자가 건 보호를 내려받을 때라도 되살린다(COLLAB_ENCRYPTED_DOWNLOAD=require 가 기본)
      if (room.encryptedSource && password === null && encryptedDownload === 'require') {
        out = new HttpError(403, 'password-required', '원래 암호 문서였던 방이라 암호를 걸어서만 내려받는다 — X-Collab-Document-Password 로 걸 암호를 준다(COLLAB_ENCRYPTED_DOWNLOAD=require)', { reason: 'password-required' });
        return;
      }
      // 9단계 P2: 손실 보고를 같이 받는다 — block 은 잃음이 있으면 422, warn 은 머리(X-Collab-Content-Loss)로 알린다
      const lossOut = (report) => {
        const loss = keepContentLoss(room, report);
        if (loss?.count && contentLossMode === 'block') {
          return new HttpError(422, 'content-loss', `rhwp 가 이 문서를 저장하며 ${loss.count}건을 잃어 내주지 않는다(COLLAB_CONTENT_LOSS=block)`, { reason: 'content-loss', contentLoss: { seq: room.seq, ...loss } });
        }
        return loss;
      };
      if (password !== null) {
        const ex = await room.canonical.exportEncrypted(password, { report: true });
        if (!ex.ok) { out = new HttpError(500, 'export-failed', `암호를 걸어 내보내지 못했다: ${ex.reason}`); return; }
        const loss = lossOut(ex.report);
        if (loss instanceof HttpError) { out = loss; return; }
        out = { raw: Buffer.from(ex.data, 'base64'), seq: room.seq, format: ex.format, encrypted: true, ...(loss ? { contentLoss: loss.count } : {}) };
        return;
      }
      // 9단계 Q1: 사용자 저장본이 지금 seq 를 덮으면 그 바이트를 준다 — 저장 알림의 sha256 과 같은 파일(정본을 다시 읽은 뒤
      // 내보내면 바이트가 달라질 수 있다)
      if (store && typeof store.readDoc === 'function' && room.docSeq === room.seq) {
        const d = await store.readDoc(room.name).catch(() => null);
        if (d && d.seq === room.seq) {
          out = { raw: d.data, seq: room.seq, contentLoss: d.docLoss?.seq === room.seq ? d.docLoss.count : 0 };
          return;
        }
      }
      const ex = await room.canonical.export({ report: true });
      if (!ex.ok) { out = new HttpError(500, 'export-failed', `내보내지 못했다: ${ex.reason}`); return; }
      const loss = lossOut(ex.report);
      if (loss instanceof HttpError) { out = loss; return; }
      out = { raw: gunzipSync(Buffer.from(ex.data, 'base64')), seq: room.seq, ...(loss ? { contentLoss: loss.count } : {}) };
    });
    if (room.clients.size === 0 && room.waiting.length === 0) scheduleUnload(room);
    if (out === null) throw new HttpError(500, 'export-failed', '내보내지 못했다');
    if (out instanceof HttpError) throw out;
    log(`[${ids.room(name)}] 문서 내려받기 seq ${out.seq} (${out.raw.length}B${out.encrypted ? ', 암호를 걸어' : ''}${out.contentLoss ? `, 경고: rhwp 가 저장하며 ${out.contentLoss}건을 잃음` : ''})`);
    return { ...out, format: out.format ?? formatOf(out.raw) };
  };

  /**
   * 9단계 P2 GET /rooms/{room}/document/content-loss: 지금 정본을 저장할 때 rhwp 가 알리는 내용 손실 — {seq, count, losses,
   * known}. 같은 seq 의 보고가 있으면(저장본·내려받기) 다시 내보내지 않는다. 권한은 내려받기와 같다.
   */
  const documentContentLoss = async (req, name) => {
    await authorizeHttp(req, name, JOIN_SCOPES);
    let room = rooms.get(name);
    if (!room) {
      if (!(await storeHas(name))) throw new HttpError(404, 'no-room', '없는 방');
      room = rooms.get(name) ?? openRoom(name);
    }
    if (!room.canonical) throw new HttpError(501, 'no-canonical', '정본(COLLAB_CANONICAL)이 꺼져 있어 내보낼 수 없다');
    let out = null;
    await enqueue(room, async () => {
      if (room.broken) { out = new HttpError(409, 'broken', `이 방을 열 수 없다: ${room.broken}`); return; }
      if (room.base === null) { out = new HttpError(404, 'no-document', '아직 문서가 없다'); return; }
      if (room.contentLoss?.seq === room.seq) { out = room.contentLoss; return; }
      const ex = await room.canonical.exportReport();
      if (!ex.ok) { out = new HttpError(500, 'export-failed', `내보내지 못했다: ${ex.reason}`); return; }
      const loss = keepContentLoss(room, ex.report);
      out = loss ? room.contentLoss : new HttpError(501, 'no-report', '이 서버 빌드는 손실 보고를 내지 않는다');
    });
    if (room.clients.size === 0 && room.waiting.length === 0) scheduleUnload(room);
    if (out instanceof HttpError) throw out;
    return out;
  };

  // ── 12단계 T3 데모 끝점(server/demo.mjs, 규약 §5 "데모 끝점") ─────────────────

  /**
   * 데모 방 만들기의 본문을 읽기 전: 서버 상태, 동시 방 수, 점검 붐빔, 주소마다 방 만들기 수를 본다. 통과하면 만들고 있는 방으로
   * 세는 표 — 요청이 끝나면 release(만든 방은 그때 이미 방 목록에 있다).
   */
  const demoBefore = async (req) => {
    if (closed) throw new HttpError(503, 'closing', '서버를 닫는 중이다');
    if (draining) throw new HttpError(503, 'draining', '서버를 새 판으로 올리려고 새 방을 받지 않는다 — 잠시 뒤 다시 만든다');
    if (rooms.size + demoPending >= demoCfg.maxRooms) {
      log(`데모 방이 모두 참(${rooms.size}+${demoPending}/${demoCfg.maxRooms}) — 503`);
      throw new HttpError(503, 'demo-full', `데모 방이 모두 찼다(${demoCfg.maxRooms}개) — 잠시 뒤 다시 만든다`, { reason: 'demo-full', retryAfter: 60 });
    }
    if (roundtripMode !== 'off' && checkSlots.full) throw roundtripBusy();
    // 주소마다의 창은 다른 묶음을 지난 시도만 센다(실패한 만들기도 센다 — 점검 워커를 붙잡는 시도라서)
    const wait = demoCreateRate.hit(clientAddress(req, lim.trustProxy));
    if (wait > 0) {
      log(`데모 방 만들기 거절: 주소마다 ${Math.round(demoCfg.createWindowMs / 60_000)}분에 ${demoCfg.createLimit}개를 넘음`);
      throw new HttpError(429, 'rate-limited', `이 주소에서 방을 너무 자주 만들었다(${Math.round(demoCfg.createWindowMs / 60_000)}분에 ${demoCfg.createLimit}개) — 잠시 뒤 다시 만든다`, { reason: 'rate-limited', retryAfter: Math.max(1, Math.ceil(wait / 1000)) });
    }
    demoPending += 1;
    let released = false;
    return { release: () => { if (!released) { released = true; demoPending -= 1; } } };
  };

  /** 데모 방을 만들고 링크를 돌려준다 → {room, sample?, expiresAt, idleMs, links: {edit: [둘], view}, roundtrip?} */
  const demoCreate = async (req, raw, label, extra = {}) => {
    const out = await createRoomFromFile(req, raw, { sub: null }, { demo: label });
    const room = rooms.get(out.room);
    // 링크 토큰은 방 수명보다 조금 길게 — 방을 지울 때(no-room "방이 없습니다…")가 토큰 만료("인증이 만료되었습니다")보다 먼저 오게
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + Math.ceil(demoCfg.maxAgeMs / 1000) + Math.ceil(demoCfg.sweepMs / 1000) + 300;
    const invite = { edit: auth.issue({ sub: 'demo', room: out.room, scope: 'edit', iat, exp }), view: auth.issue({ sub: 'demo', room: out.room, scope: 'view', iat, exp }) };
    return {
      room: out.room, ...extra,
      expiresAt: new Date(room?.demo?.expiresAt ?? demoClock() + demoCfg.maxAgeMs).toISOString(), idleMs: demoCfg.idleMs,
      links: demoLinks(out.room, invite),
      ...(out.roundtrip ? { roundtrip: out.roundtrip } : {}),
    };
  };

  /** POST /demo/rooms 본문 {sample} — 견본 문서로 방을 만든다 */
  const demoCreateSample = async (req, raw) => {
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad-json', '본문이 JSON 이 아니다'); }
    const sample = typeof body?.sample === 'string' ? demoSamples.get(body.sample) : undefined;
    if (!sample) throw new HttpError(400, 'no-sample', `견본 문서가 없다(${DEMO_SAMPLES.map((s) => s.id).join(' | ')})`, { reason: 'no-sample' });
    return demoCreate(req, sample.bytes, `견본 ${sample.id}`, { sample: sample.id });
  };

  /** POST /demo/upload 본문 = HWP/HWPX 파일 — 크기 상한은 본문을 읽을 때(http.mjs) */
  const demoUpload = async (req, raw) => demoCreate(req, raw, '올린 파일');

  /** GET /demo/info — 첫 화면이 견본 목록과 묶음을 보인다(비밀 없음) */
  const demoInfo = () => ({
    samples: [...demoSamples.values()].map(({ id, title, format }) => ({ id, title, format })),
    maxUploadBytes: demoCfg.maxUploadBytes, idleMs: demoCfg.idleMs, maxAgeMs: demoCfg.maxAgeMs, maxParticipants: demoCfg.maxParticipants,
  });

  /**
   * 데모 방 수명: 만든 지 maxAgeMs 가 지났거나, 비고 idleMs 가 지난 방을 지운다(들어와 있는 사람은 no-room 으로 끝난다) → 지운 방 이름들.
   * sweepMs 마다 돈다. 시험은 시계(demo.clock)를 바꿔 끼우고 부른다.
   */
  let demoSweeping = Promise.resolve([]);
  const sweepDemo = () => {
    const next = demoSweeping.catch(() => []).then(async () => {
      if (!demoCfg || closed) return [];
      const now = demoClock();
      const removed = [];
      for (const room of [...rooms.values()]) {
        if (!room.demo || room.deleted) continue;
        const old = now >= room.demo.expiresAt;
        const idle = room.clients.size === 0 && room.waiting.length === 0 && room.demo.emptySince !== null && now - room.demo.emptySince >= demoCfg.idleMs;
        if (!old && !idle) continue;
        const out = await deleteRoom(room.name, old ? `데모 방 수명 ${Math.round(demoCfg.maxAgeMs / 60_000)}분` : `데모 빈 방 ${Math.round(demoCfg.idleMs / 60_000)}분`);
        if (out?.deleted) removed.push(room.name);
      }
      return removed;
    });
    demoSweeping = next;
    return next;
  };
  const demoTimer = demoCfg ? setInterval(() => { sweepDemo().catch((error) => log(`데모 방 수명 훑기 실패: ${error?.message ?? error}`)); }, demoCfg.sweepMs) : null;
  demoTimer?.unref?.();

  /** Origin 확인: 목록이 없으면 통과. 같은 출처(Origin 의 호스트 = Host 헤더)와 Origin 이 없는 요청(브라우저 밖)도 통과. */
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (!allowedOrigins || !origin) return true;
    if (allowedOrigins.includes(origin)) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };

  const onRequest = createHttpHandler({
    api: {
      beforeCreate: beforeCreateRoom, createRoom: createRoomFromFile, download: downloadDocument, contentLoss: documentContentLoss,
      // 9단계 P3: 관리 API — 본문을 읽기 전에 관리 키를 본다
      beforeAdmin: (req) => authorizeManage(req, null), disconnect: adminDisconnect, drain: adminDrain, rooms: adminRooms,
      // 9단계 P6: 방 지우기·받아 간 뒤 지우기(관리 키만)
      deleteRoom: adminDeleteRoom, taken: adminTaken,
    },
    staticDir, maxBodyBytes: maxMessageBytes, originAllowed, log, logPath: ids.path,
    health: () => ({ auth: auth.mode, encryptedAllowed: allowEncrypted, distributionAllowed: allowDistribution, hwp3Allowed: allowHwp3, editorStart, ...(draining ? { draining: true } : {}), ...(lim.wsPath ? { wsPath: lim.wsPath } : {}), ...(embedOnly ? { embedOnly: true, embedOrigins } : {}), ...(demoCfg ? { demo: true } : {}) }),
    embedOnly: embedOnly ? { origins: embedOrigins } : null,
    // 9단계 P7: 편집기 HTML·업로드 페이지의 Content-Security-Policy
    htmlCsp, uploadCsp: uploadPageCsp,
    // 12단계 T3: 데모 끝점과 첫 화면(같은 꼴의 CSP — 그 페이지의 인라인 해시)
    demo: demoCfg ? {
      page: DEMO_PAGE, pageCsp: uploadCsp(readFileSync(DEMO_PAGE, 'utf8'), { csp, sources: embedSrc }), maxUploadBytes: demoCfg.maxUploadBytes,
      info: demoInfo, before: demoBefore, createSample: demoCreateSample, upload: demoUpload,
    } : null,
  });
  const httpServer = tls ? https.createServer({ cert: tls.cert, key: tls.key }, onRequest) : http.createServer(onRequest);
  httpServer.on('upgrade', (req, socket, head) => {
    const refuse = (status, extra = '') => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}Content-Length: 0\r\n\r\n`);
    // P5: 고정 웹소켓 경로(정했으면 그 경로만), 주소마다 1분 새 연결 수
    if (!wsPathMatches(req, lim.wsPath)) return refuse('404 Not Found');
    if (closed || !originAllowed(req)) {
      log(`업그레이드 거절: Origin ${req.headers.origin ?? '-'}${closed ? ' (닫는 중)' : ''}`);
      return refuse(closed ? '503 Service Unavailable' : '403 Forbidden');
    }
    const address = clientAddress(req, lim.trustProxy);
    const wait = connectRate.hit(address);
    if (wait > 0) {
      log(`업그레이드 거절: 새 연결이 주소마다 1분 ${lim.connectPerMinute}회를 넘음`);
      return refuse('429 Too Many Requests', `Retry-After: ${Math.ceil(wait / 1000)}\r\n`);
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, address));
  });
  const ready = new Promise((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  ready.catch(() => {}); // 실패는 ready 를 기다리는 쪽이 받는다
  httpServer.listen(port, host);
  // 9단계 P6: 보존 기한 — 뜰 때 한 번, 그 뒤 retentionSweepMs 마다
  let retentionTimer = null;
  if (store && retentionDays !== null) {
    ready.then(() => sweepRetention().catch((error) => log(`보존 기한 훑기 실패: ${error?.message ?? error}`)), () => {});
    retentionTimer = setInterval(() => sweepRetention().catch((error) => log(`보존 기한 훑기 실패: ${error?.message ?? error}`)), retentionSweepMs);
    retentionTimer.unref?.();
  }

  wss.on('connection', (ws, req, address = '') => {
    ws.on('error', (error) => log(`ws 오류 ${who(ws)}: ${error.code ?? ''} ${error.message}`));
    ws.on('close', () => releaseConnection(ws));
    // P5: 서버 핑에 답하는가, 주소마다 열린 연결 수, hello 를 기다리는 시간
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    if (!addressConns.add(address)) return limitConnection(ws, 'address', `열린 연결 ${addressConns.get(address)}`);
    ws.countedAddress = address;
    if (lim.helloTimeoutMs) {
      ws.helloTimer = setTimeout(() => {
        if (ws.helloRoom || ws.readyState !== ws.OPEN) return;
        log(`hello 없음 ${lim.helloTimeoutMs}ms — 닫음`);
        ws.close(CLOSE_HELLO_TIMEOUT, 'hello-timeout');
      }, lim.helloTimeoutMs);
      ws.helloTimer.unref?.();
    }
    ws.on('message', (data) => {
      if (ws.ended) return; // P3: 인증으로 끝낸 연결(닫히기 전)의 메시지는 버린다
      // P5: 방에 들기 전(인증 전)에는 작은 메시지만 받는다. 메시지 상한(maxMessageBytes)은 ws 가 받으면서 지킨다(1009).
      if (!ws.meta && data.length > MAX_PRE_HELLO_BYTES) {
        log(`닫음: hello 전 메시지 ${data.length}B > ${MAX_PRE_HELLO_BYTES}B`);
        ws.close(1009, 'too-large');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return send(ws, { type: 'error', error: 'JSON 이 아니다' });
      }
      if (msg?.type === 'hello') return handleHello(ws, msg);
      const room = ws.meta && rooms.get(ws.meta.room);
      if (!room) return send(ws, { type: 'error', error: 'hello 를 먼저 보낸다' });
      switch (msg.type) {
        case 'base': return handleBase(ws, room, msg);
        case 'ops': return handleOps(ws, room, msg);
        case 'digest': return handleDigest(ws, room, msg);
        case 'cursor': return handleCursor(ws, room, msg, data.length);
        case 'resync': return handleResync(ws, room);
        default: return send(ws, { type: 'error', error: `모르는 type: ${msg.type}` });
      }
    });
    ws.on('close', () => handleClose(ws));
  });

  return {
    wss,
    httpServer,
    rooms,
    /** 확인 방식 이름(none | hs256 | url | 끼운 함수의 이름) */
    authMode: auth.mode,
    /** 9단계 P4: development | production */
    profile,
    /** HTTPS/wss 로 떴는지 */
    secure: Boolean(tls),
    /** 실제로 열린 포트 (port: 0 으로 띄웠을 때) */
    get port() { return httpServer.address().port; },
    /** 9단계 P3: 방·sub 가 맞는 열린 연결을 끊는다(서버를 직접 띄우는 바깥 시스템용, 관리 API 와 같음) → 끊은 수 */
    /** 11단계 S1: 왕복 점검 표 — {workers, queue, running, waiting} */
    roundtripSlots: () => checkSlots.stats(),
    /** 관리 API 와 같다(R4: sub 를 주면 거둔다) → 끊은 연결 수 */
    disconnect: ({ room = null, sub = null, until = null } = {}, reason = 'revoked') => disconnectPeople({ room, sub, until }, reason).disconnected,
    /** 9단계 P6: 방을 지운다(관리 API 와 같음) → {deleted, disconnected} | {changed} | null */
    deleteRoom: (name, { expectSeq } = {}) => deleteRoom(name, '직접 부름', { expectSeq }),
    /** 9단계 Q7: 판 올리기 준비(관리 API POST /admin/drain 과 같음) → {draining, rooms, participants} */
    drain: (on) => setDraining(on),
    /** 9단계 Q1 시험용: 보내는 중·다시 보낼 알림이 모두 끝날 때까지 */
    webhookIdle: () => notifier?.idle() ?? Promise.resolve(),
    /** 9단계 P6: 보존 기한을 지금 훑는다 → 지운 방 이름들 */
    sweepRetention: () => sweepRetention(),
    /** 12단계 T3: 데모 꼴 설정(아니면 null) */
    demo: demoCfg,
    /** 12단계 T3: 데모 방 수명을 지금 훑는다 → 지운 방 이름들 */
    sweepDemo: () => sweepDemo(),
    ready,
    /** 서버를 닫는다. 저장소가 있으면 모든 방의 저장본을 쓴 뒤 닫는다(기록은 비우지 않는다 — 다시 붙는 참여자의 계보). */
    close: async () => {
      closed = true;
      if (pingTimer) clearInterval(pingTimer);
      for (const ws of wss.clients) ws.terminate();
      clearInterval(retentionTimer);
      clearInterval(demoTimer);
      if (store) await Promise.all([...rooms.values()].map((room) => enqueue(room, async () => { await saveDoc(room, '서버 종료'); await touchRoom(room); })));
      for (const room of rooms.values()) { clearTimeout(room.docTimer); clearTimeout(room.generationTimer); await room.canonical?.terminate(); }
      // 9단계 Q1: 다시 보내기는 멈추고 지금 보내는 것만 기다린다
      await notifier?.close();
      await Promise.all([...roundtripCheckers].map((c) => c.terminate()));
      await new Promise((resolve) => wss.close(() => resolve()));
      if (httpServer.listening) {
        const done = new Promise((resolve) => httpServer.close(() => resolve()));
        httpServer.closeAllConnections?.();
        await done;
      }
    },
    /** 시험용: 방의 처리 사슬이 빌 때까지 */
    settle: async (name) => {
      const room = rooms.get(name);
      if (!room) return;
      await room.roundtripCheck; // 6단계 S2: 뒤에서 도는 왕복 점검까지
      await room.queue;
    },
    /** 시험용: 지금 세대를 바꾼다(원래는 방이 10분 빈 뒤에만). 그 앞 세대에서 끊긴 참여자는 welcome 을 받는다. */
    changeGeneration: (name) => { const room = rooms.get(name); return room ? enqueue(room, () => changeGeneration(room, '요청')) : Promise.resolve(); },
    /** 시험용: 지금 저장본을 쓴다 */
    saveDoc: (name) => { const room = rooms.get(name); return room ? enqueue(room, () => saveDoc(room, '요청')) : Promise.resolve(); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  let server;
  try {
    server = startServer({ port, host });
  } catch (error) {
    // 설정 오류(루프백이 아닌데 인증 설정이 없음 등)는 시작을 거부한다.
    console.error(`시작하지 않음: ${error.message}`);
    process.exit(1);
  }
  server.ready.then(
    () => {
      const shown = host.includes(':') ? `[${host}]` : host;
      const [h, w] = server.secure ? ['https', 'wss'] : ['http', 'ws'];
      const entry = server.demo ? `, 데모 첫 화면 ${h}://${shown}:${server.port}/` : `${process.env.COLLAB_STATIC_DIR ? `, 편집기 ${h}://${shown}:${server.port}/` : ''}, 업로드 ${h}://${shown}:${server.port}/upload`;
      console.log(`cc-rhwp collab server: ${w}://${shown}:${server.port} (${server.demo ? '데모 꼴, ' : server.profile === 'production' ? '운영 꼴, ' : ''}인증 ${server.authMode}${entry})`);
    },
    (error) => { console.error(error.message); process.exit(1); },
  );
  // 서버 종료 때 저장본(S3-3). kill -9 는 여기를 지나지 않는다 — 그때는 fsync 한 기록으로 복원한다.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { server.close().finally(() => process.exit(0)); });
  }
}
