// 9단계 P7 끼워 쓰기 기본값: 편집기 HTML 의 Content-Security-Policy (docs/collab-protocol.md §6·§7, README "끼워 쓰기").
//
// - 끼워 쓰기 출처 목록(COLLAB_EMBED_ORIGINS): 편집기를 iframe 으로 넣을 수 있는 페이지. 주면 편집기 HTML 에
//   `frame-ancestors` 로 싣는다(부품 전용 모드가 아니어도). 출처 말고 `self`(같은 출처만), `none`(어디에도 넣지 못함)도 받는다.
//   업스트림 embed 통로는 처음 붙은 부모의 출처에 묶을 뿐이라, 다른 페이지가 편집기를 넣는 것을 막는 것은 이것 하나다.
//   운영 꼴에서는 반드시 준다(server/profile.mjs).
// - 전체 정책(COLLAB_CSP): `recommended` 면 아래 RECOMMENDED_CSP(빌드한 studio 가 쓰는 것만 — 브라우저 시험으로 위반 0 을 본
//   것), `recommended-local` 이면 거기서 바깥 출처(웹폰트)를 뺀 RECOMMENDED_LOCAL_CSP(11단계 S5 — 웹폰트를 끈 빌드
//   RHWP_DISABLE_EXTERNAL_WEBFONTS=1 과 짝지어 쓴다), 그 밖의 값이면 그 문자열을 그대로 싣는다. 어느 쪽이든 frame-ancestors 는 끼워 쓰기 출처 목록으로 덧붙인다(정책
//   문자열에 frame-ancestors 를 직접 쓰면 시작하지 않는다 — 한 곳에서만 정한다).
// - 업로드 페이지(server/public/upload.html)는 따로: frame-ancestors 를 같이 싣고, recommended 면 그 페이지의 인라인 스크립트·
//   스타일 해시로 만든 정책을 싣는다.
import { createHash } from 'node:crypto';

/** 끼워 쓰기 출처 목록에 쓸 수 있는 낱말 */
export const EMBED_KEYWORDS = { self: "'self'", none: "'none'" };

/**
 * 편집기(빌드한 studio)가 쓰는 것만 허용하는 정책. frame-ancestors 는 따로 붙인다.
 * - script: 같은 출처의 파일만(인라인 없음), WASM 실행('wasm-unsafe-eval')
 * - style: 같은 출처 + 인라인 style 속성(편집기와 공동편집 화면이 쓴다), 외부 웹폰트의 CSS
 * - font·connect: 같은 출처(공동편집 웹소켓 포함) + 외부 웹폰트(cdn.jsdelivr.net — RHWP_DISABLE_EXTERNAL_WEBFONTS=1 로 빌드하면
 *   쓰지 않는다), 붙여 넣은 그림·글꼴 바이트의 blob:·data:
 * - worker: 양식 단추 명령 작업자·서비스 워커(같은 출처), frame: 인쇄용 iframe(같은 출처·blob:)
 */
export const RECOMMENDED_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' data: blob: https://cdn.jsdelivr.net",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** 11단계 S5: recommended 가 허용하는 바깥 출처(외부 웹폰트) — 웹폰트를 끈 빌드에는 없다 */
export const RECOMMENDED_EXTERNAL_ORIGINS = ['https://cdn.jsdelivr.net'];

/**
 * 11단계 S5: 바깥 출처가 없는 꼴 — RECOMMENDED_CSP 에서 바깥 출처만 뺀다(같은 정책에서 지어 둘이 어긋나지 않게). 글꼴·스타일·연결이
 * 같은 출처(와 blob:·data:)뿐이라, 외부 웹폰트를 쓰는 빌드면 그 글꼴은 브라우저가 막고 대체 글꼴로 보인다.
 */
export const RECOMMENDED_LOCAL_CSP = RECOMMENDED_CSP.split('; ')
  .map((d) => d.split(' ').filter((s) => !RECOMMENDED_EXTERNAL_ORIGINS.includes(s)).join(' '))
  .join('; ');

/** COLLAB_CSP 의 이름 있는 꼴 → 정책 문자열(이름이 아니면 null) */
const NAMED_POLICIES = { recommended: RECOMMENDED_CSP, 'recommended-local': RECOMMENDED_LOCAL_CSP };
const namedPolicy = (csp) => (typeof csp === 'string' && Object.hasOwn(NAMED_POLICIES, csp) ? NAMED_POLICIES[csp] : null);

/**
 * 끼워 쓰기 출처 목록을 확인한다 → frame-ancestors 의 원천 목록(문자열들). 출처는 scheme://host[:port] 꼴이어야 한다.
 * `none` 은 혼자만. 부품 전용 모드는 실제 부모 출처가 있어야 하므로 낱말을 받지 않는다.
 */
export function embedSources(list, { embedOnly = false } = {}) {
  const sources = [];
  for (const raw of list) {
    const word = String(raw).toLowerCase();
    if (Object.hasOwn(EMBED_KEYWORDS, word)) {
      if (embedOnly) throw new Error(`COLLAB_EMBED_ONLY=1 의 COLLAB_EMBED_ORIGINS 에는 부모 페이지의 출처를 적는다(${raw} 는 받지 않는다)`);
      sources.push(EMBED_KEYWORDS[word]);
      continue;
    }
    let u;
    try { u = new URL(raw); } catch { u = null; }
    if (!u || !/^https?:$/.test(u.protocol) || u.origin !== raw) throw new Error(`COLLAB_EMBED_ORIGINS 의 값이 출처(scheme://host[:port]) 또는 self·none 이 아니다: ${raw}`);
    sources.push(raw);
  }
  if (sources.includes("'none'") && sources.length > 1) throw new Error('COLLAB_EMBED_ORIGINS 의 none 은 혼자만 쓴다');
  return sources;
}

/** 정책 문자열의 지시문 이름들 */
const directiveNames = (policy) => policy.split(';').map((d) => d.trim().split(/\s+/)[0]?.toLowerCase()).filter(Boolean);

/**
 * 편집기 HTML 의 정책 → 머리 값 또는 null. csp: null | 'recommended' | 'recommended-local' | 정책 문자열. sources: embedSources 의
 * 답(없으면 []).
 */
export function editorCsp({ csp = null, sources = [] } = {}) {
  const base = namedPolicy(csp) ?? csp;
  if (base && directiveNames(base).includes('frame-ancestors')) {
    throw new Error('COLLAB_CSP 에 frame-ancestors 를 쓰지 않는다 — 끼워 쓰기 출처 목록(COLLAB_EMBED_ORIGINS)으로 정한다');
  }
  const ancestors = sources.length ? `frame-ancestors ${sources.join(' ')}` : '';
  const parts = [base, ancestors].filter(Boolean);
  return parts.length ? parts.join('; ') : null;
}

/** 인라인 <script>·<style> 의 sha256 원천 */
function inlineHashes(html, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  for (const m of html.matchAll(re)) {
    if (tag === 'script' && /\bsrc\s*=/.test(m[1] ?? '')) continue;
    out.push(`'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

/** 업로드 페이지의 정책: recommended·recommended-local 이면 그 페이지의 인라인 해시로(바깥 출처 없음), 아니면 frame-ancestors 만(없으면 null) */
export function uploadCsp(html, { csp = null, sources = [] } = {}) {
  const ancestors = sources.length ? `frame-ancestors ${sources.join(' ')}` : '';
  if (namedPolicy(csp) === null) return ancestors || null;
  const scripts = inlineHashes(html, 'script');
  const styles = inlineHashes(html, 'style');
  return [
    "default-src 'none'",
    `script-src ${scripts.join(' ') || "'none'"}`,
    `style-src ${styles.join(' ') || "'none'"}`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    ancestors,
  ].filter(Boolean).join('; ');
}
