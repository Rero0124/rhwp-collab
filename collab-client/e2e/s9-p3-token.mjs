// 9단계 P3 브라우저 확인 (docs/collab-protocol.md §2.4): 열린 연결에도 토큰·권한이 닿을 때 정상 사용자가 어떻게 되는가.
//  ① 부품 전용(부모가 토큰을 줌): 연결 중 토큰이 만료되면 서버가 끊고, 플러그인이 부모에게 새 토큰을 받아 곧바로 다시 붙는다.
//     그동안 계속 친 글자가 하나도 빠지지 않고 정본·다른 참여자와 같다. 끊김 배너·대화상자가 뜨지 않는다
//  ② 링크로 연 studio(새 토큰을 받을 길이 없음): 만료되면 "인증이 만료되었습니다" 안내로 멈춘다
//  ③ 관리 API(POST /admin/disconnect, 관리 키): 그 방의 탭은 "접속 권한이 거두어져" 안내로 멈추고 다른 방은 그대로
//  ④ url 확인: 연결 중 다시 물은 권한이 edit → view 로 바뀌면 같은 토큰으로 곧바로 다시 붙어 읽기 전용이 되고, view → edit 면 풀린다
//  ⑤ 서버가 웹소켓 경로를 정했을 때(COLLAB_WS_PATH) 빈 ?collab 링크가 그 경로로 들어간다
// 편집기 서버(PORT, 기본 8797)와 부모·바깥 인증 서버(PARENT_PORT, 기본 8798)를 이 스크립트가 띄운다. 빌드한 studio 를 같은 출처로 낸다.
//
// 준비: scripts/build-wasm.sh, scripts/build-studio.sh (target/studio)
// 실행: node collab-client/e2e/s9-p3-token.mjs        환경 변수: PORT, PARENT_PORT, CHROME_PATH, HEADFUL=1
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { hs256Auth, urlAuth } = await import(path.join(root, 'server/auth.mjs'));
const PORT = Number(process.env.PORT ?? 8797);
const PARENT_PORT = Number(process.env.PARENT_PORT ?? 8798);
const EDITOR = `http://127.0.0.1:${PORT}`;
const PARENT = `http://127.0.0.1:${PARENT_PORT}`;
const STATIC = path.join(root, 'target/studio');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(path.join(STATIC, 'index.html'))) throw new Error('target/studio 가 없습니다 — scripts/build-studio.sh');

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const ADMIN = randomBytes(32).toString('base64url');
// 허용 오차 0: exp 에 곧바로 끊긴다(운영 기본은 30초)
const auth = hs256Auth(SECRET, { tolerance: 0 });

const wasm = await import(pathToFileURL(path.join(root, 'upstream/rhwp/pkg/rhwp.js')).href);
wasm.initSync({ module: readFileSync(path.join(root, 'upstream/rhwp/pkg/rhwp_bg.wasm')) });
const blank = wasm.HwpDocument.createEmpty();
blank.createBlankDocument();
blank.insertText(0, 0, 0, 'P3 시험');
const DOC = gunzipSync(Buffer.from(blank.collabExportState()));
blank.free();

// ── 부모 페이지·바깥 인증 서버(바깥 시스템 흉내) ──
// /token: 부모가 자기 사용자에게 토큰을 만들어 주는 자리. 첫 토큰은 ttl 초 짜리, 그 뒤는 길게.
// /verify: url 확인 방식의 바깥 인증. scopes 에 토큰별 지금 권한을 둔다(시험이 바꾼다).
const scopes = new Map();
const tokenRequests = [];
const PARENT_HTML = `<!doctype html><meta charset="utf-8"><title>부모</title><body style="margin:0">
<script>
const qs = new URLSearchParams(location.search);
const EDITOR = ${JSON.stringify(EDITOR)};
const room = qs.get('room'), name = qs.get('name'), ttl = qs.get('ttl') || '600';
const state = window.__parent = { requests: [], invokeResults: [] };
const frame = document.createElement('iframe');
frame.src = EDITOR + '/?chrome=embed&collab#room=' + encodeURIComponent(room) + '&name=' + encodeURIComponent(name);
frame.style.cssText = 'width:1200px;height:820px;border:0';
document.body.append(frame);
const channel = new MessageChannel();
const sessionId = 'parent-' + Math.random().toString(36).slice(2);
let nextId = 1;
const pending = new Map();
channel.port1.onmessage = ({ data }) => { if (data?.type === 'rhwp-response') { const p = pending.get(data.id); pending.delete(data.id); p?.(data); } };
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  channel.port1.postMessage({ type: 'rhwp-request', version: 1, sessionId, id, method, params });
});
frame.addEventListener('load', () => {
  frame.contentWindow.postMessage({ type: 'rhwp-connect', version: 1, sessionId, capabilities: ['transferable-array-buffer', 'plugin-loader-v1'] }, EDITOR, [channel.port2]);
}, { once: true });
window.addEventListener('message', async (e) => {
  if (e.origin !== EDITOR || e.source !== frame.contentWindow || e.data?.type !== 'rhwp-collab-token-request') return;
  state.requests.push(e.data.reason);
  const res = await fetch('/token?room=' + encodeURIComponent(room) + '&name=' + encodeURIComponent(name) + '&n=' + state.requests.length + '&ttl=' + ttl);
  const { token } = await res.json();
  state.invokeResults.push(await request('plugin.invoke', { id: 'collab', method: 'setToken', args: [token] }));
});
</script></body>`;
const parentServer = http.createServer((req, res) => {
  const u = new URL(req.url, PARENT);
  if (u.pathname === '/parent.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PARENT_HTML); }
  if (u.pathname === '/token') {
    const first = u.searchParams.get('n') === '1';
    const ttl = first ? Number(u.searchParams.get('ttl')) : 600;
    tokenRequests.push({ n: Number(u.searchParams.get('n')), ttl });
    const token = auth.issue({ sub: `host-${u.searchParams.get('name')}`, name: u.searchParams.get('name'), room: u.searchParams.get('room'), exp: now() + ttl });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ token }));
  }
  if (u.pathname === '/verify' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { token } = JSON.parse(body);
      const scope = scopes.get(token);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(scope ? { ok: true, sub: `url-${token}`, name: token, scope } : { ok: false, reason: 'invalid' }));
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => parentServer.listen(PARENT_PORT, '127.0.0.1', r));

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
const contexts = [];
async function newPage() {
  const ctx = await browser.createBrowserContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.dialogCount = 0;
  page.on('dialog', (d) => { page.dialogCount += 1; d.dismiss().catch(() => {}); });
  page.on('pageerror', (e) => console.log(`    [pageerror] ${e.message}`));
  return page;
}
async function waitFor(fn, ms = 60_000, step = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* 아직 */ }
    if (Date.now() > deadline) return null;
    await sleep(step);
  }
}
const status = (target) => target.evaluate(() => window.__collab?.status() ?? null);
const isReady = async (target) => Boolean(await target.evaluate(() => window.__collab?.status().ready && document.querySelector('#scroll-content canvas')));
const bannerText = (target) => target.evaluate(() => [...document.querySelectorAll('[data-collab="desynced"],[data-collab="unauthorized"]')].map((e) => e.textContent).join(' | '));
/** 끊김 배너가 한 번이라도 뜨는지 지켜본다(MutationObserver) */
const watchBanners = (target) => target.evaluate(() => {
  window.__seenBanners = [];
  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && n.dataset?.collab && n.dataset.collab !== 'cursor') window.__seenBanners.push(`${n.dataset.collab}:${n.textContent}`);
  }).observe(document.body, { childList: true });
});
const seenBanners = (target) => target.evaluate(() => window.__seenBanners ?? []);
/**
 * 첫 줄을 눌러 캐럿을 두고 End 로 줄 끝에(배포 빌드에는 개발용 전역이 없다 — 실제 화면을 누르고 키보드로 친다).
 * target 이 iframe 안이면 부모 페이지에서 그 iframe 의 자리만큼 옮겨 누른다.
 */
async function placeCaret(page, target) {
  await page.bringToFront();
  const r = await target.evaluate(() => {
    const c = document.querySelector('#scroll-content canvas');
    c.scrollIntoView({ block: 'start' });
    const b = c.getBoundingClientRect();
    return { x: b.left, y: b.top, w: b.width, h: b.height };
  });
  const off = target === page ? { x: 0, y: 0 } : await page.$eval('iframe', (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top }; });
  await page.mouse.click(off.x + r.x + r.w * 0.3, off.y + r.y + Math.min(r.h, 860) * 0.12);
  await sleep(200);
  await page.keyboard.press('End');
  await sleep(100);
}
const typeChar = async (page, ch) => { await page.keyboard.sendCharacter(ch); };
const digest = (target) => target.evaluate(() => window.__collab.digest());
const settledStatus = (target) => waitFor(async () => { const s = await status(target); return s && s.connection === 'open' && !s.inflight && !s.pending && !s.resyncing ? s : null; }, 30_000);
const roomOf = async (srv, ttlToken) => {
  const post = () => fetch(`http://127.0.0.1:${srv.port}/rooms`, { method: 'POST', body: DOC, headers: { authorization: `Bearer ${ttlToken}` } });
  // 같은 포트에 서버를 다시 띄우면 앞 서버에 붙어 있던 keep-alive 소켓이 죽어 있을 수 있다 — 한 번 더
  const res = await post().catch(() => sleep(300).then(post));
  if (res.status !== 201) throw new Error(`방 만들기 ${res.status} ${await res.text()}`);
  return (await res.json()).room;
};
const canonText = async (srv, room) => {
  const r = srv.rooms.get(room);
  await r.queue;
  const ex = await r.canonical.export();
  const doc = new wasm.HwpDocument(gunzipSync(Buffer.from(ex.data, 'base64')));
  const t = doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0));
  doc.free();
  return t;
};

const servers = [];
try {
  // ── ① 부품 전용: 연결 중 만료 → 부모의 새 토큰으로 곧바로 다시 ──
  {
    const log = [];
    const srv = startServer({ port: PORT, host: '127.0.0.1', log: (m) => log.push(m), auth, staticDir: STATIC, embedOnly: true, embedOrigins: [PARENT], delayMs: 0 });
    servers.push(srv);
    await srv.ready;
    const room = await roomOf(srv, auth.issue({ sub: 'host', room: '*', scope: 'create', exp: now() + 600 }));
    const A = await newPage();
    await A.goto(`${PARENT}/parent.html?${new URLSearchParams({ room, name: 'A', ttl: '8' })}`, { waitUntil: 'domcontentloaded' });
    const fa = await waitFor(() => A.frames().find((f) => f.url().startsWith(EDITOR)), 30_000);
    const B = await newPage();
    await B.goto(`${PARENT}/parent.html?${new URLSearchParams({ room, name: 'B' })}`, { waitUntil: 'domcontentloaded' });
    const fb = await waitFor(() => B.frames().find((f) => f.url().startsWith(EDITOR)), 30_000);
    const ready = fa && fb && await waitFor(async () => (await isReady(fa)) && (await isReady(fb)), 90_000);
    await watchBanners(fa);
    await placeCaret(A, fa);
    // 첫 토큰(8초)이 만료되는 동안 0.25초마다 글자를 친다
    const typed = [];
    const t0 = Date.now();
    for (let i = 0; Date.now() - t0 < 12_000; i += 1) {
      const ch = String.fromCharCode(0x61 + (i % 26));
      await typeChar(A, ch);
      typed.push(ch);
      await sleep(250);
    }
    await settledStatus(fa);
    await settledStatus(fb);
    await sleep(800);
    const tc = await canonText(srv, room);
    const canon = srv.rooms.get(room).canonDigests.get(srv.rooms.get(room).seq);
    const [da, db] = [await digest(fa), await digest(fb)];
    const reqs = await A.evaluate(() => window.__parent.requests);
    const st = await status(fa);
    const banners = await seenBanners(fa);
    const cut = log.filter((l) => l.includes('unauthorized expired')).length;
    record('①a 연결 중 토큰 만료: 서버가 끊고(unauthorized expired), 플러그인이 부모에게 expired 로 새 토큰을 받아 다시 붙음',
      Boolean(ready) && cut >= 1 && reqs.includes('expired') && st.connection === 'open' && !st.left && st.reconnects >= 1,
      `서버 만료 끊기 ${cut}, 부모 알림 ${JSON.stringify(reqs)}, 다시 붙음 ${st.reconnects}`);
    record('①b 그동안 친 글자가 하나도 빠지지 않고(정본에 친 차례 그대로) A·B·정본 digest 가 같음',
      tc.includes(typed.join('')) && tc.length === 'P3 시험'.length + typed.length && da === db && da === canon,
      `친 글자 ${typed.length}, 정본 "${tc}", digest A ${da.slice(0, 10)} B ${db.slice(0, 10)} 정본 ${canon?.slice(0, 10)}`);
    record('①c 끊김 배너·안내·대화상자가 뜨지 않음', banners.length === 0 && A.dialogCount === 0 && (await bannerText(fa)) === '',
      `본 것 ${JSON.stringify(banners)}`);
    await srv.close();
    servers.pop();
  }

  // ── ②③⑤ 링크로 연 studio: 고정 웹소켓 경로, 만료 안내, 관리 API ──
  {
    const log = [];
    const srv = startServer({ port: PORT, host: '127.0.0.1', log: (m) => log.push(m), auth, staticDir: STATIC, adminKey: ADMIN, limits: { wsPath: '/collab' }, delayMs: 0 });
    servers.push(srv);
    await srv.ready;
    const create = auth.issue({ sub: 'host', room: '*', scope: 'create', exp: now() + 600 });
    const r1 = await roomOf(srv, create);
    const r2 = await roomOf(srv, create);
    const link = (room, name, exp) => `${EDITOR}/?collab#room=${room}&name=${name}&token=${auth.issue({ sub: `link-${name}`, name, room, exp })}`;
    // ⑤ 빈 ?collab → /healthz 의 wsPath(/collab)로
    const L = await newPage();
    await L.goto(link(r1, 'L', now() + 6), { waitUntil: 'domcontentloaded' });
    const readyL = await waitFor(() => isReady(L), 90_000);
    record('⑤ 서버가 웹소켓 경로를 정했으면(/collab) 빈 ?collab 링크가 그 경로로 들어감', Boolean(readyL) && log.some((l) => l.includes('인증 ') && l.includes('link-L')),
      `ready ${Boolean(readyL)}`);
    // ② 링크 토큰 만료 → 안내로 멈춤
    const leftL = await waitFor(async () => (await status(L))?.left, 20_000);
    const lText = await bannerText(L);
    record('② 링크로 연 studio 는 만료되면 "인증이 만료되었습니다" 안내로 멈춤(새 토큰을 받을 길이 없음)', Boolean(leftL) && lText.includes('인증이 만료되었습니다'), lText);
    // ③ 관리 API: r1 의 두 탭은 revoked, r2 는 그대로
    const P = await newPage();
    await P.goto(link(r1, 'P', now() + 600), { waitUntil: 'domcontentloaded' });
    const Q = await newPage();
    await Q.goto(link(r1, 'Q', now() + 600), { waitUntil: 'domcontentloaded' });
    const R = await newPage();
    await R.goto(link(r2, 'R', now() + 600), { waitUntil: 'domcontentloaded' });
    await waitFor(async () => (await isReady(P)) && (await isReady(Q)) && (await isReady(R)), 90_000);
    const res = await fetch(`${EDITOR}/admin/disconnect`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ room: r1 }) });
    const out = await res.json();
    const leftPQ = await waitFor(async () => (await status(P))?.left && (await status(Q))?.left, 20_000);
    const pText = await bannerText(P);
    await sleep(1500);
    const sR = await status(R);
    record('③ POST /admin/disconnect {room}: 그 방의 두 탭은 "접속 권한이 거두어져" 안내로 멈추고 다시 붙지 않음, 다른 방은 그대로',
      res.status === 200 && out.disconnected === 2 && Boolean(leftPQ) && pText.includes('거두어져') && sR.connection === 'open' && !sR.left,
      `${res.status} ${JSON.stringify(out)}, P "${pText}", R ${sR.connection}`);
    await srv.close();
    servers.pop();
  }

  // ── ④ url 확인: 연결 중 권한이 바뀜 → 곧바로 다시 붙어 새 권한 ──
  {
    const log = [];
    const srv = startServer({ port: PORT, host: '127.0.0.1', log: (m) => log.push(m), auth: urlAuth(`${PARENT}/verify`, { timeoutMs: 2000 }), authRecheckSec: 1, staticDir: STATIC, delayMs: 0 });
    servers.push(srv);
    await srv.ready;
    scopes.set('maker', 'create');
    scopes.set('u1', 'edit');
    scopes.set('u2', 'edit');
    const room = await roomOf(srv, 'maker');
    const U = await newPage();
    await U.goto(`${EDITOR}/?collab#room=${room}&name=U&token=u1`, { waitUntil: 'domcontentloaded' });
    const V = await newPage();
    await V.goto(`${EDITOR}/?collab#room=${room}&name=V&token=u2`, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => (await isReady(U)) && (await isReady(V)), 90_000);
    await watchBanners(U);
    await placeCaret(U, U);
    await typeChar(U, 'e');
    await settledStatus(U);
    scopes.set('u1', 'view');
    const ro = await waitFor(async () => (await U.evaluate(() => document.documentElement.dataset.readOnly ?? null)) && (await status(U))?.user?.scope?.join(' ') === 'view', 15_000);
    await placeCaret(U, U);
    await typeChar(U, 'k');
    await sleep(1200);
    const afterView = await canonText(srv, room);
    scopes.set('u1', 'edit');
    const rw = await waitFor(async () => !(await U.evaluate(() => document.documentElement.dataset.readOnly ?? null)) && (await status(U))?.user?.scope?.join(' ') === 'edit', 15_000);
    await placeCaret(U, U);
    await typeChar(U, 'm');
    await settledStatus(U);
    await settledStatus(V);
    await sleep(800);
    const final = await canonText(srv, room);
    const [du, dv] = [await digest(U), await digest(V)];
    const banners = await seenBanners(U);
    const changed = log.filter((l) => l.includes('unauthorized changed')).length;
    record('④a 다시 물은 권한이 edit → view: 같은 토큰으로 곧바로 다시 붙어 읽기 전용이 되고, 친 글자는 문서에 들어가지 않음',
      Boolean(ro) && afterView.includes('e') && !afterView.includes('k') && changed >= 1, `서버 changed ${changed}, 정본 "${afterView}"`);
    record('④b view → edit: 다시 붙어 읽기 전용이 풀리고 편집이 정본·다른 참여자에게 감, 끊김 배너 없음',
      Boolean(rw) && final.includes('m') && !final.includes('k') && du === dv && !banners.some((b) => b.startsWith('desynced') || b.startsWith('unauthorized')),
      `정본 "${final}", digest U ${du.slice(0, 10)} V ${dv.slice(0, 10)}, 본 것 ${JSON.stringify(banners)}`);
    await srv.close();
    servers.pop();
  }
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
