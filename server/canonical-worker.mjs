// S3-2 서버 정본 워커 (docs/collab-stage3.md S3-2). 방 하나의 정본 문서를 들고, 클라이언트와 같은 엔진
// (TS CollabEngine + rhwp WASM)으로 기록을 먼저 적용해 본다. 조판 환경은 엔진 기본(글꼴 정책 bundled-only 와
// 같다, S3-1) — 브라우저 참여자의 digest 와 구성상 같다.
//
// 메시지(주 스레드 ↔ 워커): {id, op, ...} → {id, ok, ...}
//   load   {base, keepSource?}  base = gzip 으로 감싼 문서(base64). 정본을 새로 연다 → {digest, distribution?}
//                     keepSource(9단계 P1, 점검 워커)면 연 바이트를 들고 있다가 roundtrip 의 원본 대조에 쓴다.
//                     distribution: true 는 배포용(복사·인쇄 제한) HWP — rhwp 는 저장할 때 이 보호를 푼다
//   apply  {entries, confine?}  기록 열을 적용한다. 실패하면 적용 전으로 되돌린다 → {digest} | {reason}
//                     rhwp 가 오류 대신 패닉(WASM trap)하면 {panic: true} — 이 인스턴스는 더 믿을 수 없다(주 스레드가 버림)
//                     confine(5단계 D4, form·comment 연결)이 있으면 적용 뒤 checkConfined 로 결과를 판정하고, 벗어나면
//                     되돌리고 {forbidden: true, reason: 'confined' | 'unsupported'}
//                     memoOwner(comment 연결, 9단계 Q2: {owned: {메모 id: 만들 때의 작성자}} — 서버가 그 연결의 사람(sub)이
//                     만든 메모로 정한 목록)가 있으면 setMemoText·removeMemo 의 대상 메모가 그 목록에 있고 작성자도 그대로인지
//                     정본의 메모 목록으로 본다(묶음 안에서 먼저 만든 메모도 차례대로). 아니면 되돌리고
//                     {forbidden: true, reason: 'author'}
//                     9단계 Q2: 메모를 만드는 op 가 든 묶음이면 새로 생긴 메모를 {memoCreated: [{id, author}]} 로 알린다(서버가 주인을 적는다)
//                     state 항목(6단계 S1)은 받은 바이트 C 를 그대로 두지 않고, 바뀐 부분만 모델에서 다시 쓴 바이트 S 로
//                     바꿔 정본도 S 를 다시 읽는다 → {replaced: [{index, data}]}(묶음 안 위치와 S, base64(gzip))
//                     범위 표시가 붙은 state(4단계 U3, `range: {section, lo, before, after}`)는 C 를 읽은 뒤 그 범위 밖이
//                     적용 전과 같은지 확인한다(collabCheckRangeHint). 아니면 되돌리고 {reason: 'range', detail}
//                     8단계: 범위 밖 문단 중 내보내기 조판 값만 다른 것은 정본이 적용 전 쪽에서 받아 S′ 를 만든다 — 그러면
//                     replaced 에 S 대신 S′ 가 간다(collabTakeAdoptedState)
//   roundtrip {}      6단계 S2: 모든 부분을 모델에서 다시 쓴 결과를 원본과 견준다(collabRoundtripCheck) →
//                     {supported, result: {ok, lost: [{kind, count, detail}], irDiff}, ms}. 보조가 없으면 {supported: false}
//                     9단계 P1: load 에 keepSource 를 줬으면 올린 원본과 첫 저장도 견준다(lost 의 kind 'source',
//                     result.sourceSkipped·sourceWeak). 원본 대조가 없는 빌드면 result.sourceSkipped = 'unsupported'
//   decrypt {data, password}  암호 문서(원본 바이트, base64)를 암호로 열어 결과 전송 형식(암호 없음, gzip)으로 → {data}.
//                     정본은 건드리지 않는다(5단계 D5, COLLAB_ALLOW_ENCRYPTED 일 때만 부른다). 틀리면 {wrongPassword: true}
//   replayAll {log}   기록 여러 묶음을 한 번에(복원·재생성 — 이미 받아 둔 기록이라 되돌림 없음, 쪽 배치는 끝에 한 번) → {digest}
//   export {report?}  정본을 결과 전송 형식으로 → {data}. report(9단계 P2)면 rhwp 의 내용 손실 보고도 → {data, report:
//                     {count, losses, known} | null(보고가 없는 빌드)}
//                     12단계: 내보내기(export·exportReport·exportEncrypted) 전에 미룬 쪽 나누기를 끝낸다(settleLayout)
//   exportReport {}   9단계 P2: 손실 보고만(바이트는 돌려주지 않는다) → {report}
//   digest {}         → {digest}
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const wasm = await import(pathToFileURL(`${workerData.pkg}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${workerData.pkg}/rhwp_bg.wasm`) });
const { CollabEngine } = await import(new URL('../collab-client/src/engine/engine.ts', import.meta.url).href);
const { CATALOG } = await import(new URL('../collab-client/src/engine/catalog.ts', import.meta.url).href);

/** 8단계 E2: 범위 표시 확인 방식 — live(기본) | reload(옛 길). server.mjs 의 COLLAB_RANGE_CHECK → Canonical → workerData */
const RANGE_CHECK = workerData.rangeCheck === 'reload' ? 'reload' : 'live';

let doc = null;
let engine = null;
/** 정본의 원본 형식 계열(열 때 본 바이트로) — 7단계 C 암호를 걸어 내보낼 때 같은 계열로 쓴다. HWP3 는 HWP5 로 나간다. */
let docFormat = 'hwp';

const reasonOf = (e) => (typeof e === 'string' ? e : e?.message ?? String(e));
const TRAP = /memory access out of bounds|unreachable|recursive use of an object|null pointer passed to rust/i;
const isTrap = (e) => e instanceof WebAssembly.RuntimeError || TRAP.test(reasonOf(e));

/** 기록 형식 검사 — 분류표에서 `op` 인 기능만 정본에 부를 수 있다(그 밖의 메서드 이름은 거절). */
function validate(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 'entries 는 비어 있지 않은 배열이어야 한다';
  for (const e of entries) {
    if (e?.kind === 'state') {
      if (typeof e.data !== 'string' || !e.data) return 'state 기록에 data 가 없다';
      if (e.range !== undefined && !validRange(e.range)) return 'state 기록의 range 형식이 아니다';
      continue;
    }
    if (e?.kind !== 'op' || typeof e.m !== 'string' || !Array.isArray(e.a)) return '기록 형식이 아니다';
    if (!Object.hasOwn(CATALOG, e.m) || CATALOG[e.m].sync !== 'op') return `기록할 수 없는 기능: ${e.m}`;
  }
  return null;
}

/**
 * 4단계 U3 범위 표시 `{section, lo, before, after, relink?}`(문단 수, before·after ≥ 1)의 모양. 다른 키는 받지 않는다.
 * 8단계 `relink`(선택): 보낸 쪽이 범위 뒤 문단을 이은 방식 — 'edit'(없을 때와 같다) | 'shift'(되돌리기 복원의 평행 이동).
 */
function validRange(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const keys = Object.keys(r);
  const base = ['section', 'lo', 'before', 'after'];
  if (!base.every((k) => keys.includes(k)) || keys.some((k) => !base.includes(k) && k !== 'relink')) return false;
  if (r.relink !== undefined && r.relink !== 'edit' && r.relink !== 'shift') return false;
  const n = (v, min) => Number.isSafeInteger(v) && v >= min;
  return n(r.section, 0) && n(r.lo, 0) && n(r.before, 1) && n(r.after, 1);
}

/** 4단계 U3: 범위 표시가 거짓이다(범위 밖이 바뀜) — 묶음을 거절한다(`invalid {reason: 'range'}`). */
class RangeHintError extends Error {
  constructor(detail) {
    super(`범위 표시가 맞지 않음: ${detail}`);
    this.detail = detail;
  }
}

/**
 * 4단계 U3: 범위 표시가 붙은 state 를 읽는다 — 적용 전 스냅샷을 뜨고, 다시 쓴 S(없으면 받은 C)를 읽은 뒤 그 문서가 스냅샷에서
 * 그 범위 밖이 그대로인지 확인한다. 범위 표시가 거짓이면 다른 참여자의 미확정을 잘못 보정하게 된다(받는 쪽은 그 state 를 그
 * 범위의 구조 편집으로 보고 범위 밖 미확정을 번호만 옮겨 살린다). 7단계 A: 확인은 C 가 아니라 **S 를 읽은 문서**로 한다 —
 * 받는 쪽이 모두 읽는 것이 S 이고(표시가 S 위에서 참이어야 한다), 정상 클라이언트는 S 와 C 의 모델이 같으며, 끼운 날 바이트가
 * 있는 C 는 S 에서 이미 걸러졌다. C 를 따로 읽던 한 번이 빠진다. 거짓이면 던진다(부른 쪽이 묶음 스냅샷으로 되돌린다).
 */
function loadHinted(e, bytes) {
  // 8단계 E2: 적재와 확인을 한 번에 — 적용 전 쪽을 S 를 설치하기 전에 지금 정본에서 만든다(옛 길이 스냅샷을 다시 설치해 문서
  // 전체를 두 번 다시 조판하던 몫이 빠진다). 판정·오류는 옛 길과 같다. COLLAB_RANGE_CHECK=reload 이거나 보조가 없으면 옛 길.
  if (RANGE_CHECK === 'live' && typeof doc.collabLoadStateHinted === 'function') {
    const res = JSON.parse(doc.collabLoadStateHinted(bytes, JSON.stringify(e.range)));
    if (res.ok !== true) throw new RangeHintError(String(res.detail ?? res.reason ?? ''));
    return adoptedOf(res);
  }
  if (typeof doc.collabCheckRangeHint !== 'function') throw new RangeHintError('collabCheckRangeHint 가 없다');
  const pre = doc.collabSnapshotSave();
  try {
    doc.collabLoadState(bytes);
    const res = JSON.parse(doc.collabCheckRangeHint(pre, JSON.stringify(e.range)));
    if (res.ok !== true) throw new RangeHintError(String(res.detail ?? res.reason ?? ''));
    return adoptedOf(res);
  } finally {
    doc.collabSnapshotDiscard(pre);
  }
}

/**
 * 8단계: 범위 확인이 범위 밖 문단을 적용 전 쪽에서 받아 S′ 를 만들었으면(`adopted`) 그 바이트 — 정본은 이미 S′ 를 다시 읽었다.
 * 보낸 쪽·참여자·저장소가 모두 S′ 를 받아야 정본과 같다. 아니면 null(S 를 그대로 쓴다).
 */
function adoptedOf(res) {
  if (res.adopted !== true) return null;
  const S2 = doc.collabTakeAdoptedState?.();
  if (!S2) throw new Error('범위 확인이 S′ 를 만들었다는데 바이트가 없다');
  return S2;
}

/**
 * 5단계 D4 판정 자리: 스냅샷(snap) 뒤 적용한 결과가 허용된 부분(kinds = ['form'] | ['comment'] | 둘 다)만 바꿨는지.
 * 판정은 Rust 보조 `collabCheckConfined(snapshotId, kind)` 가 한다(함수 이름·state 바이트를 믿지 않고 결과로 — 우회 불가).
 * 그 보조가 합쳐지기 전에는 판정할 수 없으므로 언제나 unsupported 다.
 * @returns {{ ok: true } | { ok: false, reason: 'confined' | 'unsupported', detail?: string }}
 */
function checkConfined(snap, kinds) {
  if (typeof doc.collabCheckConfined !== 'function') return { ok: false, reason: 'unsupported', detail: 'collabCheckConfined 가 없다' };
  // 권한 목록을 한 번에 넘긴다(`"form comment"`) — 보조가 두 권한의 허용 부분을 함께 가리고 비교하므로, 한 묶음이
  // 양식과 메모를 함께 바꿔도 판정된다. 반환은 {"ok":true} | {"ok":false,"reason":"confined","detail":".."}(JSON 문자열).
  const res = JSON.parse(doc.collabCheckConfined(snap, kinds.join(' ')));
  return res.ok === true ? { ok: true } : { ok: false, reason: res.reason ?? 'confined', detail: String(res.detail ?? '') };
}

/** rhwp 의 "암호 필요"·"암호 틀림" 오류(일반 오류와 구분한다 — 5단계 D5) */
const NEEDS_PASSWORD = /비밀번호가 필요한 암호 문서/;
const WRONG_PASSWORD = /비밀번호가 일치하지 않/;

/**
 * 5단계 D6 → 9단계 Q2: comment 연결은 자기 메모만 고치고 지운다. 자기 메모 = 서버가 그 연결의 사람(sub)이 만든 것으로 적은
 * 메모(owned: id → 만들 때의 작성자)이고, 작성자도 그때 그대로인 것(지워진 번호를 다른 메모가 다시 쓴 경우를 거른다).
 * 표시 이름이 같은 다른 사람의 메모는 자기 메모가 아니다.
 * 반환: 어긋난 까닭(문자열) 또는 null. 이 묶음에서 아직 없는 메모(id)는 `pending` 으로 돌려 차례대로 다시 본다.
 * (메모 모양 setMemoShape 는 구역 전체의 문서 설정이라 edit 전용이다 — 분류표·결과 판정이 막는다.)
 */
const OWNED_MEMO_OPS = new Set(['setMemoText', 'removeMemo']);
/** 메모를 만드는 op(서버 MEMO_CREATE 와 같다) */
const MEMO_CREATE_OPS = new Set(['insertMemo', 'insertMemoByPath', 'insertMemoReply']);
const memoList = () => JSON.parse(doc.getMemoList());
function memoOwnerViolation(e, owned, { allowMissing = false } = {}) {
  if (e?.kind !== 'op' || !OWNED_MEMO_OPS.has(e.m)) return null;
  const target = memoList().find((m) => m.id === e.a[0]);
  if (!target) return allowMissing ? 'pending' : `메모 ${e.a[0]} 없음`;
  return Object.hasOwn(owned, target.id) && owned[target.id] === target.author ? null : `메모 ${e.a[0]} 은 이 사람이 만든 메모가 아님`;
}

/**
 * 6단계 S1: 받은 state 바이트 C 를 정본의 지금 문서와 견주어, 바뀐 부분(구역·DocInfo)만 모델에서 다시 쓴 바이트 S 를 만든다.
 * 파서가 모델에 남기지 않는 레코드를 끼운 C 가 원본 바이트 캐시를 타고 저장본·다른 참여자에게 가는 길을 막는다.
 * 보조(collab-core)의 이름·인자는 기존 코드 세션이 정한다 — 이 두 함수만 맞추면 된다.
 *   기대하는 모양: doc.collabRewriteState(C: Uint8Array /* collabExportState 와 같은 gzip 감싸기 *\/) → S(같은 감싸기).
 *   정본 문서는 바꾸지 않고(지금 문서와 비교만), 정본은 그 뒤 S 를 collabLoadState 로 다시 읽는다(R(S)).
 * 보조가 없으면 null — 예전처럼 C 를 그대로 쓴다(서버가 한 번 경고).
 */
const REWRITE_STATE = 'collabRewriteState';
const rewriteSupported = () => typeof doc?.[REWRITE_STATE] === 'function';
const b64ToBytes = (s) => new Uint8Array(Buffer.from(s, 'base64'));
function rewriteState(dataB64) {
  if (!rewriteSupported()) return null;
  return doc[REWRITE_STATE](b64ToBytes(dataB64));
}

/** 판정 보조가 있는지 — 없으면 적용해 보지도 않고 거절한다. */
const confinedSupported = () => typeof doc?.collabCheckConfined === 'function';

/**
 * 6단계 결과 다시 쓰기 강화(결정 3): op 인자로 들어오는 날 바이트(문단 나누기의 removedParaMeta 등)를 적용하기 전에 본다 —
 * 결과(state) 다시 쓰기로는 막지 못한다(op 는 모든 참여자가 그대로 적용한다). 걸리면 그 까닭, 보조가 없으면 null.
 */
function opArgsViolation(entries) {
  if (typeof doc?.collabCheckOpArgs !== 'function') return null;
  for (const e of entries) {
    if (e?.kind !== 'op') continue;
    const verdict = JSON.parse(doc.collabCheckOpArgs(String(e.m), JSON.stringify(Array.isArray(e.a) ? e.a : [])));
    if (!verdict.ok) return `op 인자: ${verdict.reason}`;
  }
  return null;
}

/**
 * 12단계: 미룬 쪽 나누기를 끝낸다. 표 칸 입력 op(`*DeferredPagination`)는 쪽 나누기를 미루고, 정본은 기록을 적용만 하므로
 * 끝내는 이가 없다 — 그대로 내보내면 저장본에 옛 표 크기(HWPX `hp:sz`, HWP 개체 높이)가 실린다. studio 가 저장·인쇄 전에
 * 끝내는 것과 같다. digest(모델)는 바뀌지 않고, 미룬 것이 없으면 바뀐 구역만 다시 나눈다(값싸다).
 */
const settleLayout = () => doc.collabFlushLayout();

/** 9단계 P2: 바로 앞 보고 붙은 내보내기의 손실 보고 */
const takeReport = () => { const r = doc.collabTakeExportReport?.(); return r ? JSON.parse(r) : null; };

/** 9단계 P1: 점검 워커가 연 원본 바이트(load 의 keepSource) — roundtrip 의 원본 대조에 쓴다 */
let source = null;

function open(base, keepSource = false) {
  const raw = gunzipSync(Buffer.from(base, 'base64'));
  const next = new wasm.HwpDocument(raw);
  docFormat = raw[0] === 0x50 && raw[1] === 0x4b ? 'hwpx' : 'hwp';
  // 결과 다시 쓰기 강화(결정 2): 정본은 열자마자(기록 재생 전) 본 날 바이트를 모은다 — 되돌리기가 되살린 옛 바이트를 받으려고
  next.collabTrackRawSeen?.();
  engine?.detach();
  doc?.free();
  doc = next;
  source = keepSource ? raw : null;
  engine = new CollabEngine({ onLocal() {}, onWarn() {} });
  engine.attach(doc);
}

parentPort.on('message', ({ id, op, ...p }) => {
  const reply = (r) => parentPort.postMessage({ id, ...r });
  try {
    switch (op) {
      case 'load':
        try {
          open(p.base, p.keepSource === true);
        } catch (e) {
          if (isTrap(e)) throw e;
          const reason = reasonOf(e);
          return reply({ ok: false, reason, ...(NEEDS_PASSWORD.test(reason) ? { encrypted: true } : {}) });
        }
        return reply({ ok: true, digest: doc.collabDigest(), ...(doc.collabIsDistribution?.() === true ? { distribution: true } : {}) });
      case 'decrypt': {
        let plain;
        try {
          plain = wasm.HwpDocument.openWithPassword(Buffer.from(p.data, 'base64'), String(p.password ?? ''));
        } catch (e) {
          if (isTrap(e)) throw e;
          const reason = reasonOf(e);
          return reply({ ok: false, reason, ...(WRONG_PASSWORD.test(reason) ? { wrongPassword: true } : {}) });
        }
        try {
          return reply({ ok: true, data: Buffer.from(plain.collabExportState()).toString('base64') });
        } finally {
          plain.free();
        }
      }
      case 'apply': {
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        // D6·Q2: 다른 사람의 메모를 고치거나 지우려는 묶음은 형식 검사보다 먼저 거절한다(이미 있는 메모만 여기서 본다)
        const owner = p.memoOwner && typeof p.memoOwner === 'object' ? { ...(p.memoOwner.owned ?? {}) } : null;
        if (owner !== null) {
          for (const e of p.entries) {
            const why = memoOwnerViolation(e, owner, { allowMissing: true });
            if (why && why !== 'pending') return reply({ ok: false, forbidden: true, reason: 'author', detail: why });
          }
        }
        // Q2: 메모를 만드는 묶음이면 적용 뒤 새로 생긴 메모를 알린다(서버가 보낸 사람을 주인으로 적는다)
        const creates = p.entries.some((e) => e?.kind === 'op' && MEMO_CREATE_OPS.has(e.m));
        const memoIdsBefore = creates ? new Set(memoList().map((m) => m.id)) : null;
        const bad = validate(p.entries);
        if (bad) return reply({ ok: false, reason: bad });
        const argsBad = opArgsViolation(p.entries);
        if (argsBad) return reply({ ok: false, reason: argsBad });
        const confine = Array.isArray(p.confine) && p.confine.length ? p.confine : null;
        if (confine && !confinedSupported()) return reply({ ok: false, forbidden: true, reason: 'unsupported', detail: 'collabCheckConfined 가 없다' });
        // D4: 스냅샷 → 적용 → 판정 → 벗어나면 복원. 복원 뒤 정본 digest 가 적용 전과 같은지 확인한다.
        const before = confine ? doc.collabDigest() : null;
        const snap = doc.collabSnapshotSave();
        let ownerWhy = null;
        const replaced = [];
        try {
          const hinted = p.entries.some((e) => e?.kind === 'state' && e.range);
          if ((rewriteSupported() || hinted) && p.entries.some((e) => e?.kind === 'state')) {
            // S1: 하나씩 적용하며 state 는 다시 쓴 S 로 읽는다 — 뒤의 op 는 R(S) 위에 얹힌다(다른 참여자도 S 위에 얹는다).
            // U3·7단계 A: 범위 표시가 있으면 S 를 만든 뒤(적용 전 정본 기준) S 를 읽고, 그 문서가 범위 밖이 그대로인지 확인한다.
            p.entries.forEach((e, index) => {
              if (e?.kind !== 'state') return engine.replay([e]);
              const S = rewriteState(e.data);
              const bytes = S ?? b64ToBytes(e.data);
              // 8단계: 범위 확인이 S′ 를 만들었으면 S 대신 S′ 를 기록·방송한다(정본은 S′ 를 읽은 상태)
              const out = (e.range ? loadHinted(e, bytes) : (doc.collabLoadState(bytes), null)) ?? S;
              if (out) replaced.push({ index, data: Buffer.from(out).toString('base64') });
            });
          } else if (owner !== null && p.entries.some((e) => OWNED_MEMO_OPS.has(e?.m))) {
            // 묶음 안에서 만든 메모를 바로 고치는 경우도 보려고 하나씩 적용하며 확인한다(이 묶음이 만든 메모는 이 사람의 것)
            for (const e of p.entries) {
              ownerWhy = memoOwnerViolation(e, owner);
              if (ownerWhy) break;
              const ids = MEMO_CREATE_OPS.has(e?.m) ? new Set(memoList().map((m) => m.id)) : null;
              engine.replay([e]);
              if (ids) for (const m of memoList()) if (!ids.has(m.id)) owner[m.id] = m.author;
            }
          } else {
            engine.replay(p.entries);
          }
        } catch (e) {
          if (isTrap(e)) return reply({ ok: false, panic: true, reason: reasonOf(e) });
          doc.collabSnapshotRestore(snap);
          doc.collabSnapshotDiscard(snap);
          if (e instanceof RangeHintError) return reply({ ok: false, reason: 'range', detail: e.detail });
          return reply({ ok: false, reason: reasonOf(e) });
        }
        if (ownerWhy) {
          doc.collabSnapshotRestore(snap);
          doc.collabSnapshotDiscard(snap);
          return reply({ ok: false, forbidden: true, reason: 'author', detail: ownerWhy });
        }
        if (confine) {
          let verdict;
          try {
            verdict = checkConfined(snap, confine);
          } catch (e) {
            if (isTrap(e)) return reply({ ok: false, panic: true, reason: reasonOf(e) });
            verdict = { ok: false, reason: 'confined', detail: `판정 오류: ${reasonOf(e)}` };
          }
          if (!verdict.ok) {
            doc.collabSnapshotRestore(snap);
            doc.collabSnapshotDiscard(snap);
            const after = doc.collabDigest();
            // 되돌린 정본이 적용 전과 다르면 이 인스턴스를 더 믿을 수 없다 — 패닉처럼 버리고 다시 만든다.
            if (after !== before) return reply({ ok: false, panic: true, reason: `판정 뒤 복원한 정본 digest 가 다름 (${before} → ${after})` });
            return reply({ ok: false, forbidden: true, reason: verdict.reason, detail: verdict.detail });
          }
        }
        doc.collabSnapshotDiscard(snap);
        const memoCreated = memoIdsBefore ? memoList().filter((m) => !memoIdsBefore.has(m.id)).map((m) => ({ id: m.id, author: m.author })) : [];
        return reply({ ok: true, digest: doc.collabDigest(), ...(replaced.length ? { replaced } : {}), ...(memoCreated.length ? { memoCreated } : {}) });
      }
      case 'replayAll': {
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        for (const item of p.log) {
          const bad = validate(item.entries);
          if (bad) return reply({ ok: false, reason: `seq ${item.seq}: ${bad}` });
        }
        engine.replayAll(p.log);
        return reply({ ok: true, digest: doc.collabDigest() });
      }
      case 'export': {
        settleLayout();
        // 9단계 P2: 보고를 바라면 같은 바이트를 보고 붙은 길로(collab-core export_state_with_report — 바이트는 같다)
        if (p.report && typeof doc.collabExportStateWithReport === 'function') {
          const data = Buffer.from(doc.collabExportStateWithReport()).toString('base64');
          return reply({ ok: true, data, report: takeReport() });
        }
        return reply({ ok: true, data: Buffer.from(doc.collabExportState()).toString('base64'), ...(p.report ? { report: null } : {}) });
      }
      case 'exportReport': {
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        if (typeof doc.collabExportStateWithReport !== 'function') return reply({ ok: true, report: null });
        settleLayout();
        doc.collabExportStateWithReport();
        return reply({ ok: true, report: takeReport() });
      }
      case 'exportEncrypted': {
        // 7단계 C: 정본을 원본 형식 계열로 암호를 걸어 내보낸다(파일 바이트 그대로, gzip 아님). 암호는 기록하지 않는다.
        // 9단계 P2: report 면 손실 보고도(같은 저장 길의 보고판)
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        const password = String(p.password ?? '');
        settleLayout();
        if (p.report && typeof doc.collabExportEncryptedWithReport === 'function') {
          const bytes = doc.collabExportEncryptedWithReport(password);
          return reply({ ok: true, data: Buffer.from(bytes).toString('base64'), format: docFormat, report: takeReport() });
        }
        const bytes = docFormat === 'hwpx' ? doc.exportHwpxWithPassword(password) : doc.exportHwpWithPassword(password);
        return reply({ ok: true, data: Buffer.from(bytes).toString('base64'), format: docFormat, ...(p.report ? { report: null } : {}) });
      }
      case 'digest':
        return reply({ ok: true, digest: doc.collabDigest() });
      case 'roundtrip': {
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        if (typeof doc.collabRoundtripCheck !== 'function') return reply({ ok: true, supported: false });
        const t0 = performance.now();
        // 원본 대조가 있는 빌드는 collabIsDistribution 도 있다(같이 들어왔다) — 없는 빌드는 source 를 무시하므로 알린다
        const withSource = source !== null && typeof doc.collabIsDistribution === 'function';
        const raw = doc.collabRoundtripCheck(withSource ? source : undefined);
        const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (source !== null && !withSource) result.sourceSkipped = 'unsupported';
        return reply({ ok: true, supported: true, result, ms: Math.round(performance.now() - t0) });
      }
      case 'roundtripLayout': {
        // 7단계 B: 배치 점검(왕복 점검 다음, 같은 두 바이트) — 모델에서만 다시 쓴 결과의 조판이 같은가. 통과면 entry 는 null
        if (!doc) return reply({ ok: false, reason: '정본 문서가 없다' });
        if (typeof doc.collabLayoutCheck !== 'function') return reply({ ok: true, supported: false });
        const t0 = performance.now();
        const raw = doc.collabLayoutCheck();
        const entry = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return reply({ ok: true, supported: true, entry, ms: Math.round(performance.now() - t0) });
      }
      case 'capabilities':
        // 서버가 시작 로그·경고에 쓴다: 다시 쓰기 보조가 있는지(6단계 S1)
        return reply({ ok: true, rewriteState: typeof wasm.HwpDocument.prototype[REWRITE_STATE] === 'function', roundtripCheck: typeof wasm.HwpDocument.prototype.collabRoundtripCheck === 'function', layoutCheck: typeof wasm.HwpDocument.prototype.collabLayoutCheck === 'function' });
      default:
        return reply({ ok: false, reason: `모르는 op: ${op}` });
    }
  } catch (e) {
    reply({ ok: false, panic: isTrap(e), reason: reasonOf(e) });
  }
});
