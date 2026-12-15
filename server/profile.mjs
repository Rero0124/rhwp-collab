// 9단계 P4 운영 꼴 (docs/collab-protocol.md §6, README "운영 꼴").
//
// COLLAB_PROFILE=production 하나로 운영에 필요한 설정을 묶어 확인한다. 운영 꼴은 닫힌 쪽이 기본이고, 빠진 설정이 있으면
// 서버가 시작하지 않는다. 개발 꼴(기본)은 지금 동작 그대로이고, 열린 설정으로 시작하면 시작할 때 경고 한 줄을 남긴다.
//
//   운영 꼴에서 시작을 거절하는 것
//     - 인증이 꺼졌다(COLLAB_AUTH 가 없거나 none)
//     - 권한(scope)도 역할(roles)도 없는 토큰·확인 답을 edit 로 보는 확인 방식(서버가 만든 hs256·url 은 운영 꼴에서 거절로 만든다 —
//       직접 만든 hs256Auth·urlAuth 를 넘기면 { strict: true } 로 만들어야 한다)
//     - 출처 목록(COLLAB_ALLOWED_ORIGINS)이 없다
//     - url 확인인데 연결 중 다시 묻기를 껐다(COLLAB_AUTH_RECHECK=0)
//     - COLLAB_ROUNDTRIP=block 인데 정본이 꺼졌거나, 빌드에 왕복 점검 보조가 없다
//     - 끼워 쓰기 출처 목록(COLLAB_EMBED_ORIGINS — 편집기 HTML 의 frame-ancestors, 9단계 P7)이 없다. 넣지 않으면 none
//   운영 꼴의 기본값: 초대 토큰 끔(COLLAB_INVITES, 켜려면 on), 모든 방 토큰(room: *)은 방 만들기에만(COLLAB_WILDCARD_ROOM=create
//     — hs256 만, 9단계 Q13), 왕복 점검·잃음 보고가 막음(COLLAB_ROUNDTRIP=block·COLLAB_CONTENT_LOSS=block — 10단계 R6, warn·off 를
//     고르면 받아들인 위험으로 경고), 편집기에서 다시 쓴 바이트로 방을 시작하지 않음(COLLAB_EDITOR_START=off — 10단계 R9, on 을 고르면
//     받아들인 위험으로 경고), HWP3 받지 않음(COLLAB_ALLOW_HWP3=0 — 10단계 R3, 1 을 고르면 받아들인 위험으로 경고)
//   운영 꼴에서도 경고만 하는 것(받아들인 위험): 암호 문서·배포용 문서 받기, 원래 암호 문서를 암호 없이 내려받기,
//     url 확인 호출에 자기 증명(공유 비밀 머리·클라이언트 인증서) 없음, url 확인을 루프백이 아닌 http 로 부름(9단계 Q5), 저장소를 쓰는데
//     보존 기한이 없음(COLLAB_RETENTION_DAYS — 9단계 P6, 방을 지우는 것은 바깥 시스템의 DELETE /rooms 에 맡긴다는 뜻),
//     저장 알림 주소가 https 가 아님(COLLAB_WEBHOOK_URL — 9단계 Q1, 이 컴퓨터 안의 주소는 뺀다), 로그에 방 이름·sub·표시 이름을
//     그대로 남김(COLLAB_LOG_IDS=plain — 9단계 Q8, 운영 꼴 기본은 hash), 모든 방 토큰으로 방에 들어감(COLLAB_WILDCARD_ROOM=any — 9단계 Q13),
//     block 이 올린 원본과 견주지 못한 문서도 만듦(COLLAB_ROUNDTRIP_SOURCE=optional — 10단계 R1), HWP3 받음(COLLAB_ALLOW_HWP3=1 — 10단계 R3)
//   12단계 T3 데모 꼴(COLLAB_DEMO=1, server/demo.mjs)은 운영 꼴 위에 얹는다 — 위 검사를 그대로 받고, 출처 목록만 없어도 된다(없으면
//     같은 출처만 받는다 — 목록을 준 운영 꼴보다 좁다). 데모만의 거절(저장소·서버가 토큰을 만들 수 없는 확인 방식·정본 꺼짐)은 server.mjs 가 본다
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isLoopback } from './auth.mjs';

export const PROFILES = ['development', 'production'];

/** 빌드한 rhwp 패키지에 왕복 점검 보조(collabRoundtripCheck)가 있는가 — 정본 워커의 capabilities 와 같은 기준(그 메서드가 있는가) */
export function pkgHasRoundtripCheck(pkg) {
  try {
    return /\bcollabRoundtripCheck\s*\(/.test(readFileSync(path.join(pkg, 'rhwp.js'), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * 설정을 꼴에 비춰 본다 → { errors, warnings }. errors 가 있으면 서버는 시작하지 않는다(운영 꼴). warnings 는 개발 꼴의 열린
 * 설정, 운영 꼴에서는 받아들인 위험(둘 다 시작할 때 한 줄로 남긴다). 값은 startServer 가 받은 그대로다.
 */
export function checkProfile({
  profile, demo = false, auth, allowedOrigins, roundtripMode, canonical, pkg, authRecheckSec, invites, allowEncrypted, host,
  roundtripSource = 'require', allowHwp3 = profile !== 'production',
  allowDistribution = false, encryptedDownload = 'require', stored = false, retentionDays = null, webhookUrl = null, logIdsMode = null, embedOrigins = [],
  contentLossMode = profile === 'production' ? 'block' : 'warn',
  editorStart = profile === 'production' ? 'off' : 'on',
  hasRoundtripCheck = () => pkgHasRoundtripCheck(pkg),
}) {
  const errors = [];
  const open = [];
  const authOn = auth.mode !== 'none';
  const originsGiven = Array.isArray(allowedOrigins) && allowedOrigins.length > 0;
  const builtIn = auth.mode === 'hs256' || auth.mode === 'url';
  const recheckOff = auth.recheck === true && !(authRecheckSec > 0);
  const roundtripBlockBroken = roundtripMode === 'block' && (!canonical || !hasRoundtripCheck());
  // 받아들인 위험 — 운영 꼴에서도 시작은 하되 경고한다
  const risky = [];
  if (allowEncrypted) risky.push('암호 문서 받음(COLLAB_ALLOW_ENCRYPTED)');
  if (allowDistribution) risky.push('배포용 문서 받음(COLLAB_ALLOW_DISTRIBUTION)');
  if (encryptedDownload === 'optional') risky.push('원래 암호 문서를 암호 없이 내려받음(COLLAB_ENCRYPTED_DOWNLOAD=optional)');
  // 9단계 Q5: url 확인 호출 — 바깥 인증 서버가 이 서버인지 가릴 길이 없거나, 토큰이 평문으로 간다
  if (auth.mode === 'url' && Array.isArray(auth.selfProof) && auth.selfProof.length === 0) risky.push('url 확인 호출에 자기 증명 없음(COLLAB_AUTH_URL_SECRET 또는 COLLAB_AUTH_URL_CERT)');
  if (auth.mode === 'url' && auth.insecureUrl === true) risky.push('url 확인을 http 로 부름(토큰이 평문으로 감)');
  // 9단계 P6: 운영 꼴에서만 — 필수는 아니다(바깥 시스템이 DELETE /rooms 로 지울 수도 있다)
  const noRetention = stored && !(retentionDays > 0);
  // 9단계 Q13: 모든 방 토큰(room: *)으로 방에 들어가고 문서를 받는다(hs256 만 — url 확인은 바깥 시스템이 방마다 판단)
  const wildcardJoin = auth.mode === 'hs256' && auth.wildcardRoom === 'any';
  // 9단계 Q1: 알림은 서명했지만 본문(방·seq·sha256)이 그대로 보인다 — 운영 꼴에서만 알린다
  const plainWebhook = (() => { try { const u = new URL(webhookUrl); return u.protocol === 'http:' && !isLoopback(u.hostname.replace(/^\[|\]$/g, '')); } catch { return false; } })();
  if (profile === 'production') {
    // 10단계 R1: block 은 원본 대조의 빈틈(견주지 못함·일부만 견줌)도 막는다 — optional 은 표시만 하고 만든다
    if (roundtripMode === 'block' && roundtripSource === 'optional') risky.push('block 이 올린 원본과 견주지 못한 문서도 만듦(COLLAB_ROUNDTRIP_SOURCE=optional)');
    // 10단계 R3: HWP3 는 rhwp 가 HWP5 로 저장해 올린 원본과 견주지 못한다 — 운영 꼴 기본은 받지 않는다
    if (allowHwp3) risky.push('HWP3 받음(COLLAB_ALLOW_HWP3=1 — rhwp 가 HWP5 로 저장해 올린 원본과 견주지 못함)');
    if (plainWebhook) risky.push('저장 알림 주소가 https 가 아님(COLLAB_WEBHOOK_URL)');
    if (logIdsMode === 'plain') risky.push('로그에 방 이름·sub·표시 이름을 그대로 남김(COLLAB_LOG_IDS=plain)');
    if (noRetention) risky.push('보존 기한 없음(COLLAB_RETENTION_DAYS — 방 사본·편집 기록이 지울 때까지 남음)');
    if (wildcardJoin) risky.push('모든 방 토큰(room: *)으로 방에 들어가고 문서를 받음(COLLAB_WILDCARD_ROOM=any)');
    // 10단계 R6: 운영 꼴 기본은 둘 다 block — 따로 고른 warn·off 는 원본에서 빠지는 것을 알리기만 하거나 보지 않는다
    if (roundtripMode !== 'block') risky.push(`왕복 점검이 막지 않음(COLLAB_ROUNDTRIP=${roundtripMode} — 원본에서 빠지는 것이 있어도 방을 만듦)`);
    if (contentLossMode !== 'block') risky.push(`잃음 보고가 막지 않음(COLLAB_CONTENT_LOSS=${contentLossMode} — rhwp 가 저장하며 잃는 것이 있어도 저장본·내려받기를 냄)`);
    // 10단계 R9: 편집기가 연 뒤 고친 문서는 rhwp 가 다시 쓴 바이트로만 올라가 원본 대조가 없다
    if (editorStart === 'on') risky.push('편집기에서 고친 문서로 공동편집을 시작함(COLLAB_EDITOR_START=on — 원본 대조 없이 방이 됨)');
    if (!authOn) errors.push('인증이 꺼져 있다 — COLLAB_AUTH(hs256 | url)를 정한다');
    if (builtIn && auth.strict !== true) errors.push('권한도 역할도 없는 토큰을 edit 로 보는 확인 방식이다 — 직접 만든 hs256Auth·urlAuth 는 { strict: true } 로 만든다');
    if (!originsGiven && !demo) errors.push('COLLAB_ALLOWED_ORIGINS(편집기를 여는 페이지의 출처, 쉼표로 구분)가 없다');
    if (recheckOff) errors.push('url 확인인데 연결 중 다시 묻기를 껐다 — COLLAB_AUTH_RECHECK 를 0 보다 크게 둔다');
    if (roundtripBlockBroken) errors.push(`${canonical ? 'COLLAB_ROUNDTRIP=block 인데 이 빌드에 왕복 점검 보조가 없다' : 'COLLAB_ROUNDTRIP=block 인데 정본(COLLAB_CANONICAL)이 꺼져 있다'} — 운영 꼴 기본은 block 이다. 점검 없이 띄우려면 COLLAB_ROUNDTRIP=warn 또는 off 를 받아들인 위험으로 고른다`);
    if (embedOrigins.length === 0) errors.push('COLLAB_EMBED_ORIGINS(편집기를 iframe 으로 넣을 페이지의 출처 — 넣지 않으면 none, 같은 출처만이면 self)가 없다');
    return { errors, warnings: risky };
  }
  if (!authOn) open.push(isLoopback(host) ? '인증 없음(이 컴퓨터만)' : '인증 없음');
  if (authOn && auth.strict !== true) open.push('권한 없는 토큰은 edit');
  if (!originsGiven) open.push('출처 목록 없음');
  if (embedOrigins.length === 0) open.push('끼워 쓰기 출처 목록 없음(어느 페이지나 편집기를 iframe 으로 넣을 수 있음)');
  if (authOn && typeof auth.issue === 'function' && invites === 'on') open.push('초대 토큰 켬');
  if (wildcardJoin) open.push('모든 방 토큰(room: *)으로 입장');
  if (recheckOff) open.push('url 다시 묻기 꺼짐');
  if (roundtripBlockBroken) open.push('COLLAB_ROUNDTRIP=block 이지만 점검 보조 없음(점검 없이 방을 만듦)');
  open.push(...risky);
  return { errors: [], warnings: open };
}
