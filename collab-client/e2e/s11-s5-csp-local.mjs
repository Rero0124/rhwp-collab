// 11단계 S5 브라우저 확인: 바깥 출처가 없는 CSP 꼴(COLLAB_CSP=recommended-local)과 웹폰트를 끈 빌드의 짝.
//  ① 웹폰트를 끈 빌드(RHWP_DISABLE_EXTERNAL_WEBFONTS=1) + recommended-local: 편집기 HTML 의 정책에 바깥 출처가 없고, 공동편집에 들어가
//     치고 찾기 창을 여는 동안 CSP 위반 0, 다른 출처로 가는 요청 0, 정본과 같다. 업로드 페이지로 방을 만드는 동안에도 위반 0
//  ② 웹폰트를 쓰는 빌드(기본) + recommended-local: 브라우저가 외부 웹폰트를 막는다(위반이 생기고 대체 글꼴) — README 가 둘을 짝지어
//     쓰라고 하는 근거
// 편집기 서버(PORT, 기본 8797)를 이 스크립트가 띄운다.
//
// 준비: scripts/build-wasm.sh, scripts/build-studio.sh (target/studio), 웹폰트를 끈 빌드:
//   STUDIO_OUT_DIR="$PWD/target/studio-nowebfont" RHWP_DISABLE_EXTERNAL_WEBFONTS=1 scripts/build-studio.sh
// 실행: node collab-client/e2e/s11-s5-csp-local.mjs        환경 변수: PORT, CHROME_PATH, HEADFUL=1
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { hs256Auth } = await import(path.join(root, 'server/auth.mjs'));
const PORT = Number(process.env.PORT ?? 8797);
const EDITOR = `http://127.0.0.1:${PORT}`;
const WITH_WEBFONTS = path.join(root, 'target/studio');
const NO_WEBFONTS = path.join(root, 'target/studio-nowebfont');
const SAMPLE = path.join(root, 'upstream/rhwp/samples/biz_plan.hwp');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
for (const d of [WITH_WEBFONTS, NO_WEBFONTS]) if (!existsSync(path.join(d, 'index.html'))) throw new Error(`${path.relative(root, d)} 가 없습니다 — 맨 위 준비를 보세요`);

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const token = (claims) => auth.issue({ room: '*', exp: now() + 600, ...claims });

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
const contexts = [];
/** CSP 위반(문서 사건·콘솔)과 이 서버 밖으로 나가려던 요청을 모은다 */
async function newPage() {
  const ctx = await browser.createBrowserContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.cspConsole = [];
  page.external = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) page.cspConsole.push(m.text().slice(0, 200)); });
  page.on('request', (r) => { const u = r.url(); if (/^https?:/.test(u) && !u.startsWith(EDITOR)) page.external.push(u.slice(0, 120)); });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.evaluateOnNewDocument(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.effectiveDirective} ${e.blockedURI}`));
  });
  return page;
}
const violations = async (page) => [...(await page.evaluate(() => window.__csp ?? [])), ...page.cspConsole];
async function waitFor(fn, ms = 60_000, step = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* 아직 */ }
    if (Date.now() > deadline) return null;
    await sleep(step);
  }
}
const isReady = async (target) => Boolean(await target.evaluate(() => window.__collab?.status().ready && document.querySelector('#scroll-content canvas')));
async function placeCaret(page) {
  await page.bringToFront();
  const r = await page.evaluate(() => {
    const c = document.querySelector('#scroll-content canvas');
    c.scrollIntoView({ block: 'start' });
    const b = c.getBoundingClientRect();
    return { x: b.left, y: b.top, w: b.width, h: b.height };
  });
  await page.mouse.click(r.x + r.w * 0.3, r.y + Math.min(r.h, 860) * 0.12);
  await sleep(200);
  await page.keyboard.press('End');
}
const SAMPLE_BYTES = readFileSync(SAMPLE);
const makeRoom = async () => {
  const post = () => fetch(`${EDITOR}/rooms`, { method: 'POST', body: SAMPLE_BYTES, headers: { authorization: `Bearer ${token({ sub: 'host', scope: 'create' })}` } });
  const res = await post().catch(() => sleep(300).then(post));
  return (await res.json()).room;
};
/** 공동편집에 들어가 치고 찾기 창을 연 뒤 늦게 오는 글꼴·작업자까지 기다린다 → {ready, st, digest, canon} */
async function editSession(srv, page, room) {
  await page.goto(`${EDITOR}/?collab#room=${room}&name=A&token=${token({ sub: 'a', name: 'A', scope: 'edit' })}`, { waitUntil: 'domcontentloaded' });
  const ready = await waitFor(() => isReady(page), 90_000);
  let st = null;
  if (ready) {
    await placeCaret(page);
    for (const ch of 'CSP') { await page.keyboard.sendCharacter(ch); await sleep(120); }
    await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control');
    await sleep(800);
    await page.keyboard.press('Escape');
    await sleep(3000); // 늦게 오는 글꼴·작업자
    st = await waitFor(async () => { const s = await page.evaluate(() => window.__collab.status()); return s.connection === 'open' && !s.inflight && !s.pending ? s : null; }, 30_000);
  }
  const r = srv.rooms.get(room);
  await r.queue;
  const canon = r.canonDigests.get(r.seq);
  const digest = (await page.evaluate(() => window.__collab?.digest?.() ?? '').catch(() => '')) || '';
  return { ready: Boolean(ready), st, digest, canon };
}

let srv = null;
try {
  // ── ① 웹폰트를 끈 빌드 + recommended-local ──
  srv = startServer({ port: PORT, host: '127.0.0.1', log: () => {}, auth, delayMs: 0, staticDir: NO_WEBFONTS, csp: 'recommended-local', embedOrigins: ['self'] });
  await srv.ready;
  {
    const room = await makeRoom();
    const head = await fetch(`${EDITOR}/`).then((r) => r.headers.get('content-security-policy'));
    const A = await newPage();
    const s = await editSession(srv, A, room);
    const v = await violations(A);
    record('①a 웹폰트를 끈 빌드 + recommended-local: 정책에 바깥 출처 없음, 공동편집에서 치고 찾기 창을 여는 동안 CSP 위반 0·다른 출처 요청 0, 정본과 같음',
      s.ready && !/https?:/.test(head ?? 'x') && /script-src 'self' 'wasm-unsafe-eval'/.test(head) && v.length === 0 && A.external.length === 0 && s.digest === s.canon && s.st?.lastSeq >= 3,
      `위반 ${JSON.stringify(v.slice(0, 5))}, 다른 출처 ${JSON.stringify(A.external.slice(0, 3))}, seq ${s.st?.lastSeq}, digest ${s.digest.slice(0, 10)} 정본 ${s.canon?.slice(0, 10)}`);
    const U = await newPage();
    await U.goto(`${EDITOR}/upload#token=${encodeURIComponent(token({ sub: 'host', scope: 'create' }))}`, { waitUntil: 'domcontentloaded' });
    await (await U.$('#file')).uploadFile(SAMPLE);
    await U.waitForFunction(() => !document.querySelector('#create').disabled, { timeout: 30_000 });
    await U.click('#create');
    const made = await U.waitForFunction(() => !document.querySelector('#result').hidden, { timeout: 120_000 }).then(() => true, () => false);
    const uv = await violations(U);
    record('①b 업로드 페이지(recommended-local 도 인라인 해시 정책): 방을 만드는 동안 CSP 위반 0', made && uv.length === 0 && U.external.length === 0, `위반 ${JSON.stringify(uv.slice(0, 5))}`);
  }
  await srv.close();
  srv = null;

  // ── ② 웹폰트를 쓰는 빌드 + recommended-local(짝이 맞지 않음) ──
  srv = startServer({ port: PORT, host: '127.0.0.1', log: () => {}, auth, delayMs: 0, staticDir: WITH_WEBFONTS, csp: 'recommended-local', embedOrigins: ['self'] });
  await srv.ready;
  {
    const room = await makeRoom();
    const B = await newPage();
    const s = await editSession(srv, B, room);
    const v = await violations(B);
    const blockedFonts = v.filter((x) => /cdn\.jsdelivr\.net/.test(x));
    record('② 웹폰트를 쓰는 빌드 + recommended-local: 브라우저가 외부 웹폰트를 막는다(위반) — 편집은 그대로 되고 정본과 같음',
      s.ready && blockedFonts.length > 0 && s.digest === s.canon,
      `막힌 웹폰트 ${blockedFonts.length}건(${JSON.stringify(blockedFonts.slice(0, 2))}), digest ${s.digest.slice(0, 10)} 정본 ${s.canon?.slice(0, 10)}`);
  }
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  for (const c of contexts) await c.close().catch(() => {});
  await browser.close();
  await srv?.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
