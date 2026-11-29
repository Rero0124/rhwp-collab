// 9단계 P7 브라우저 확인: 끼워 쓰기 기본값과 편집기 빌드 손잡이.
//  ① COLLAB_CSP=recommended: 빌드한 studio 로 공동편집에 들어가 치고 찾기 창을 여는 동안 CSP 위반이 하나도 없고 정본과 같다.
//     업로드 페이지(인라인 해시 정책)로 방을 만드는 동안에도 위반이 없다
//  ② 끼워 쓰기 출처 목록(부품 전용이 아님): 목록의 부모 페이지는 편집기를 iframe 으로 넣고, 목록 밖의 출처는 브라우저가 막는다
//  ③ 손잡이(CC_RHWP_NO_FORM_ACTIONS=1, CC_RHWP_NO_BROWSER_STORAGE=1)로 빌드한 studio: 양식 단추 실행을 다시 켜는 API 가 던지고,
//     문서를 열어 고쳐도 IndexedDB(되살리기 초안·AI 키 등)를 만들지 않는다. 손잡이 없는 빌드는 지금처럼 만든다(대조)
// 편집기 서버(PORT, 기본 8797)와 부모 페이지 서버(PARENT_PORT, 기본 8798)를 이 스크립트가 띄운다.
//
// 준비: scripts/build-wasm.sh, scripts/build-studio.sh (target/studio), 손잡이 빌드:
//   STUDIO_OUT_DIR=target/studio-locked CC_RHWP_NO_FORM_ACTIONS=1 CC_RHWP_NO_BROWSER_STORAGE=1 scripts/build-studio.sh
// 실행: node collab-client/e2e/s9-p7-embed.mjs        환경 변수: PORT, PARENT_PORT, CHROME_PATH, HEADFUL=1
import { createRequire } from 'node:module';
import http from 'node:http';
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
const PARENT_PORT = Number(process.env.PARENT_PORT ?? 8798);
const EDITOR = `http://127.0.0.1:${PORT}`;
const PARENT = `http://127.0.0.1:${PARENT_PORT}`;
const STRANGER = `http://localhost:${PARENT_PORT}`;
const STATIC = path.join(root, 'target/studio');
const LOCKED = path.join(root, 'target/studio-locked');
const SAMPLE = path.join(root, 'upstream/rhwp/samples/biz_plan.hwp');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
for (const d of [STATIC, LOCKED]) if (!existsSync(path.join(d, 'index.html'))) throw new Error(`${path.relative(root, d)} 가 없습니다 — 맨 위 준비를 보세요`);

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const token = (claims) => auth.issue({ room: '*', exp: now() + 600, ...claims });

const parentServer = http.createServer((req, res) => {
  const u = new URL(req.url, PARENT);
  if (u.pathname === '/parent.html') {
    const src = u.searchParams.get('src');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe id="f" style="width:1200px;height:820px;border:0" src="${src.replace(/"/g, '&quot;')}"></iframe>`);
  }
  res.writeHead(404).end();
});
await new Promise((r) => parentServer.listen(PARENT_PORT, '127.0.0.1', r));

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR', '--host-resolver-rules=MAP localhost 127.0.0.1'] });
const contexts = [];
/** CSP 위반을 문서 사건과 콘솔 두 곳에서 모은다(작업자 안의 위반은 콘솔로만 보인다) */
async function newPage() {
  const ctx = await browser.createBrowserContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.cspConsole = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) page.cspConsole.push(m.text().slice(0, 200)); });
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
const makeRoom = async (base) => {
  // 같은 포트에 서버를 다시 띄우면 앞 서버의 keep-alive 소켓이 죽어 있을 수 있다 — 한 번 더
  const post = () => fetch(`${base}/rooms`, { method: 'POST', body: SAMPLE_BYTES, headers: { authorization: `Bearer ${token({ sub: 'host', scope: 'create' })}` } });
  const res = await post().catch(() => sleep(300).then(post));
  return (await res.json()).room;
};

const servers = [];
const serve = async (opts) => {
  const srv = startServer({ port: PORT, host: '127.0.0.1', log: () => {}, auth, delayMs: 0, ...opts });
  servers.push(srv);
  await srv.ready;
  return srv;
};
const stop = async () => { const s = servers.pop(); await s?.close(); };

try {
  // ── ① 권장 정책 ──
  {
    const srv = await serve({ staticDir: STATIC, csp: 'recommended', embedOrigins: [PARENT] });
    const room = await makeRoom(EDITOR);
    const head = await fetch(`${EDITOR}/`).then((r) => r.headers.get('content-security-policy'));
    const A = await newPage();
    await A.goto(`${EDITOR}/?collab#room=${room}&name=A&token=${token({ sub: 'a', name: 'A', scope: 'edit' })}`, { waitUntil: 'domcontentloaded' });
    const ready = await waitFor(() => isReady(A), 90_000);
    let st = null;
    if (ready) {
      await placeCaret(A);
      for (const ch of 'CSP') { await A.keyboard.sendCharacter(ch); await sleep(120); }
      await A.keyboard.down('Control'); await A.keyboard.press('f'); await A.keyboard.up('Control');
      await sleep(800);
      await A.keyboard.press('Escape');
      await sleep(2500); // 늦게 오는 글꼴·작업자
      st = await waitFor(async () => { const s = await A.evaluate(() => window.__collab.status()); return s.connection === 'open' && !s.inflight && !s.pending ? s : null; }, 30_000);
    }
    const r = srv.rooms.get(room);
    await r.queue;
    const canon = r.canonDigests.get(r.seq);
    const digest = (await A.evaluate(() => window.__collab?.digest?.() ?? '').catch(() => '')) || '';
    const v = await violations(A);
    record('①a COLLAB_CSP=recommended: 편집기 HTML 에 권장 정책 + frame-ancestors, 공동편집에 들어가 치고 찾기 창을 여는 동안 CSP 위반 0, 정본과 같음',
      Boolean(ready) && /script-src 'self' 'wasm-unsafe-eval'/.test(head ?? '') && head.endsWith(`frame-ancestors ${PARENT}`) && v.length === 0 && digest === canon && st?.lastSeq >= 3,
      `ready ${Boolean(ready)}, 위반 ${JSON.stringify(v.slice(0, 5))}, seq ${st?.lastSeq}, digest ${digest.slice(0, 10)} 정본 ${canon?.slice(0, 10)}`);
    // 업로드 페이지(해시 정책)
    const U = await newPage();
    await U.goto(`${EDITOR}/upload#token=${encodeURIComponent(token({ sub: 'host', scope: 'create' }))}`, { waitUntil: 'domcontentloaded' });
    await (await U.$('#file')).uploadFile(SAMPLE);
    await U.waitForFunction(() => !document.querySelector('#create').disabled, { timeout: 30_000 });
    await U.click('#create');
    const made = await U.waitForFunction(() => !document.querySelector('#result').hidden, { timeout: 120_000 }).then(() => true, () => false);
    const uv = await violations(U);
    record('①b 업로드 페이지(인라인 해시 정책): 방을 만들고 링크를 보이는 동안 CSP 위반 0', made && uv.length === 0, `위반 ${JSON.stringify(uv.slice(0, 5))}`);
    await stop();
  }

  // ── ② 끼워 쓰기 출처 목록(부품 전용이 아님) ──
  {
    await serve({ staticDir: STATIC, embedOrigins: [PARENT] });
    const room = await makeRoom(EDITOR);
    const src = `${EDITOR}/?collab#room=${room}&name=F&token=${token({ sub: 'f', name: 'F', scope: 'edit' })}`;
    const P = await newPage();
    await P.goto(`${PARENT}/parent.html?src=${encodeURIComponent(src)}`, { waitUntil: 'domcontentloaded' });
    const frame = await waitFor(() => P.frames().find((f) => f.url().startsWith(EDITOR)), 30_000);
    const inFrame = frame && await waitFor(() => isReady(frame), 90_000);
    record('②a 목록의 부모 페이지는 편집기를 iframe 으로 넣어 공동편집에 들어감', Boolean(inFrame));
    const S = await newPage();
    await S.goto(`${STRANGER}/parent.html?src=${encodeURIComponent(src)}`, { waitUntil: 'domcontentloaded' });
    await sleep(5000);
    const fs = S.frames().find((f) => f.url().startsWith(EDITOR));
    const blocked = !fs || !(await fs.evaluate(() => Boolean(window.__collab)).catch(() => false));
    record('②b 목록 밖의 출처(localhost)가 넣으면 frame-ancestors 로 브라우저가 막음', blocked, `콘솔 ${S.cspConsole.find((l) => /frame-ancestors/.test(l))?.slice(0, 90) ?? '-'}`);
    await stop();
  }

  // ── ③ 빌드 손잡이 ──
  const probe = async (dir) => {
    await serve({ staticDir: dir, auth: 'none' });
    const page = await newPage();
    await page.goto(`${EDITOR}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.rhwpStudio && document.querySelector('#file-input'), { timeout: 90_000 });
    const reenable = await page.evaluate(() => { try { window.rhwpStudio.forms.setActionsEnabled(true); return 'ok'; } catch (e) { return String(e.message); } });
    await (await page.$('#file-input')).uploadFile(SAMPLE);
    await page.waitForFunction(() => document.querySelector('#scroll-content canvas'), { timeout: 90_000 });
    await sleep(1500);
    await placeCaret(page);
    await page.keyboard.sendCharacter('x');
    await sleep(12_500); // 되살리기 초안: 10초 쉬면 저장
    const dbs = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n) => /^rhwp/.test(n ?? '')).sort());
    await stop();
    return { reenable, dbs };
  };
  const normal = await probe(STATIC);
  const locked = await probe(LOCKED);
  // 최근 문서는 파일 핸들로 연 문서만 남는다(시험의 파일 입력으로는 남지 않음) — 대조는 되살리기 초안으로 본다
  record('③a 손잡이 없는 빌드(대조): 단추 실행을 다시 켤 수 있고, 문서를 열어 고치면 되살리기 초안 IndexedDB 를 만든다',
    normal.reenable === 'ok' && normal.dbs.includes('rhwpStudioAutosave'), `${normal.reenable}, DB ${JSON.stringify(normal.dbs)}`);
  record('③b CC_RHWP_NO_FORM_ACTIONS=1: 양식 단추 실행을 다시 켜는 API 가 던짐', /FORM_ACTION_DISABLED_BY_BUILD/.test(locked.reenable), locked.reenable);
  record('③c CC_RHWP_NO_BROWSER_STORAGE=1: 같은 일을 해도 studio 의 IndexedDB 가 하나도 없음', locked.dbs.length === 0, `DB ${JSON.stringify(locked.dbs)}`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  for (const c of contexts) await c.close().catch(() => {});
  await browser.close();
  for (const s of servers) await s.close().catch(() => {});
  await new Promise((r) => parentServer.close(r));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
