// 9단계 P4 브라우저 확인: 운영 꼴(COLLAB_PROFILE=production)로 띄운 서버를 사람이 쓰면 어떻게 되는가.
//  ① 초대 토큰 끔(운영 꼴 기본): 업로드 페이지가 방을 만들고 "초대 토큰을 만들지 않습니다" 안내와 토큰 없는 편집기 링크 하나를
//     보인다. 그 링크에 바깥 시스템이 권한 있는 토큰을 붙이면 들어가고, 권한(scope)도 역할도 없는 토큰이면 "권한이 없습니다"로 멈춘다.
//     모든 방 토큰(room '*')은 편집 권한이 있어도 "이 방에 들어갈 수 없습니다"로 멈춘다(9단계 Q13 — 운영 꼴은 방 만들기에만)
//  ② COLLAB_INVITES=on: 업로드 페이지가 권한별 링크 넷을 보이고, 보기 링크로 열면 읽기 전용으로 들어간다
// 편집기 서버(PORT, 기본 8797)를 이 스크립트가 띄운다(빌드한 studio 를 같은 출처로 냄, 출처 목록 = 그 주소).
//
// 준비: scripts/build-wasm.sh, scripts/build-studio.sh (target/studio)
// 실행: node collab-client/e2e/s9-p4-profile.mjs        환경 변수: PORT, CHROME_PATH, HEADFUL=1
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { hs256Auth } = await import(path.join(root, 'server/auth.mjs'));
const PORT = Number(process.env.PORT ?? 8797);
const EDITOR = `http://127.0.0.1:${PORT}`;
const STATIC = path.join(root, 'target/studio');
const SAMPLE = path.join(root, 'upstream/rhwp/samples/biz_plan.hwp');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(path.join(STATIC, 'index.html'))) throw new Error('target/studio 가 없습니다 — scripts/build-studio.sh');

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'), { strict: true });
const createToken = () => auth.issue({ sub: 'host', name: '관리자', room: '*', scope: 'create', exp: now() + 600 });

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
const contexts = [];
async function newPage() {
  const ctx = await browser.createBrowserContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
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
const status = (page) => page.evaluate(() => window.__collab?.status() ?? null);
/** 이름 없는 링크로 열면 studio 가 화면 안 칸으로 이름을 묻는다 — 답한다 */
async function openAs(page, url, name) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const input = await page.waitForSelector('[data-collab="name-input"]', { timeout: 60_000 }).catch(() => null);
  if (input) {
    await input.type(name);
    await page.click('[data-collab="name-submit"]');
  }
}
const bannerText = (page) => page.evaluate(() => [...document.querySelectorAll('[data-collab="desynced"],[data-collab="unauthorized"]')].map((e) => e.textContent).join(' | '));
/** 업로드 페이지로 방을 만든다 → { room, editor, links: [{scope, url}], noInvite } */
async function upload(page) {
  await page.goto(`${EDITOR}/upload#token=${encodeURIComponent(createToken())}`, { waitUntil: 'domcontentloaded' });
  await (await page.$('#file')).uploadFile(SAMPLE);
  await page.waitForFunction(() => !document.querySelector('#create').disabled, { timeout: 30_000 });
  await page.click('#create');
  await page.waitForFunction(() => !document.querySelector('#result').hidden, { timeout: 120_000 });
  const out = await page.evaluate(() => ({
    room: document.querySelector('#room').textContent,
    editor: document.querySelector('#editor').value,
    links: [...document.querySelectorAll('#links a[target="_blank"]')].map((a) => a.href),
    noInvite: !document.querySelector('#no-invite').hidden,
    expires: document.querySelector('#expires').textContent,
  }));
  // 링크의 권한은 붙은 토큰의 scope 로 본다(토큰 없는 링크는 null)
  const scopeOf = (url) => {
    const t = new URLSearchParams(new URL(url).hash.slice(1)).get('token');
    return t ? JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).scope : null;
  };
  return { ...out, links: out.links.map((url) => ({ url, scope: scopeOf(url) })) };
}

const servers = [];
try {
  // ── ① 운영 꼴, 초대 토큰 끔 ──
  {
    const log = [];
    const srv = startServer({ port: PORT, host: '127.0.0.1', log: (m) => log.push(m), profile: 'production', auth, allowedOrigins: [EDITOR], embedOrigins: ['none'], staticDir: STATIC, delayMs: 0 });
    servers.push(srv);
    await srv.ready;
    const U = await newPage();
    const made = await upload(U);
    record('①a 운영 꼴 기본(초대 토큰 끔): 업로드 페이지가 방을 만들고, "초대 토큰을 만들지 않습니다" 안내와 토큰 없는 편집기 링크 하나',
      Boolean(made.room) && made.noInvite && made.links.length === 1 && !made.links[0].url.includes('token=') && made.expires === '',
      `방 ${made.room.slice(0, 6)}…, 링크 ${made.links.length}, 안내 ${made.noInvite}`);
    // 바깥 시스템이 토큰을 붙인 링크
    const withToken = (claims) => `${made.links[0].url}&token=${encodeURIComponent(auth.issue({ sub: claims.sub, name: claims.name, room: claims.room ?? made.room, exp: now() + 600, ...(claims.scope ? { scope: claims.scope } : {}) }))}`;
    const E = await newPage();
    await openAs(E, withToken({ sub: 'u-edit', name: '편집', scope: 'edit' }), '편집');
    const readyE = await waitFor(async () => (await status(E))?.ready, 90_000);
    const sE = await status(E);
    record('①b 그 링크에 권한 있는 토큰을 붙이면 들어감', Boolean(readyE) && sE?.user?.scope?.join(' ') === 'edit', `권한 ${sE?.user?.scope?.join(' ')}`);
    const N = await newPage();
    await openAs(N, withToken({ sub: 'u-none', name: '없음' }), '없음');
    const leftN = await waitFor(async () => (await status(N))?.left, 60_000);
    const nText = await bannerText(N);
    record('①c 권한(scope)도 역할도 없는 토큰은 "이 링크에는 방에 들어갈 권한이 없습니다"로 멈춤(개발 꼴이면 편집으로 들어감)',
      Boolean(leftN) && nText.includes('권한이 없습니다') && log.some((l) => l.includes('unauthorized scope')), nText);
    // 9단계 Q13: 모든 방 토큰(room '*')은 운영 꼴에서 방 만들기에만 — 편집 권한이 있어도 방에 들어가지 못한다
    const W = await newPage();
    await openAs(W, withToken({ sub: 'u-star', name: '모든방', scope: 'edit', room: '*' }), '모든방');
    const leftW = await waitFor(async () => (await status(W))?.left, 60_000);
    const wText = await bannerText(W);
    record('①d 모든 방 토큰(room \'*\')은 편집 권한이 있어도 "이 링크로는 이 방에 들어갈 수 없습니다"로 멈춤(개발 꼴이면 들어감)',
      Boolean(leftW) && wText.includes('이 방에 들어갈 수 없습니다') && log.some((l) => l.includes('unauthorized room') && l.includes('방마다 토큰')), wText);
    await srv.close();
    servers.pop();
  }

  // ── ② 운영 꼴 + COLLAB_INVITES=on ──
  {
    const srv = startServer({ port: PORT, host: '127.0.0.1', log: () => {}, profile: 'production', auth, allowedOrigins: [EDITOR], embedOrigins: ['none'], staticDir: STATIC, invites: 'on', delayMs: 0 });
    servers.push(srv);
    await srv.ready;
    const U = await newPage();
    const made = await upload(U);
    const scopes = made.links.map((l) => l.scope).sort();
    record('②a COLLAB_INVITES=on: 업로드 페이지가 권한별 링크 넷(편집·보기·양식·메모)과 만료 시각을 보임',
      !made.noInvite && scopes.join(',') === 'comment,edit,form,view' && made.links.every((l) => l.url.includes('token=')) && made.expires !== '',
      `링크 ${scopes.join(',')}`);
    const V = await newPage();
    await openAs(V, made.links.find((l) => l.scope === 'view').url, '보기');
    const readyV = await waitFor(async () => (await status(V))?.ready, 90_000);
    const ro = await V.evaluate(() => document.documentElement.dataset.readOnly ?? null);
    record('②b 보기 링크로 열면 읽기 전용으로 들어감', Boolean(readyV) && ro === 'true', `ready ${Boolean(readyV)}, 읽기 전용 ${ro}`);
    await srv.close();
    servers.pop();
  }
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  for (const c of contexts) await c.close().catch(() => {});
  await browser.close();
  for (const s of servers) await s.close().catch(() => {});
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
