// 10단계 R9 브라우저 확인: 편집기의 "공동편집 시작"은 연 원본 파일을 올린다(연 뒤 고치지 않았을 때). 서버는 편집기 시작을 끈 채
// (COLLAB_EDITOR_START=off) 띄운다.
//  ① 파일로 연 문서를 그대로 시작하면 서버의 방 기준점이 연 파일 바이트와 같다(업로드와 같은 길 — 원본 대조가 원본으로 돈다)
//  ② 연 뒤 고친 문서는 시작하지 않고 까닭을 보인다(방 만들기 단추 없음, 서버에 새 방 없음)
//  ③ 암호 문서의 연 원본: 대화상자가 문서 암호를 묻는다 — 틀리면 그 말, 맞으면 서버가 원래 암호 문서인 방(encryptedSource)으로
//     만들고, 암호 없이 내려받기는 거절된다(7단계 C)
//  ④ 큰 문서(편람 HWP)를 열었을 때 붙잡아 둔 원본의 메모리: 연 직후와 처음 고친 뒤(원본을 놓음)의 JS 힙 차이
// 서버는 이 스크립트가 띄운다(hs256 — 토큰은 시험 안의 무작위 키로 만든다, 저장소 없음).
//
// 준비: (cd upstream/rhwp/rhwp-studio && COLLAB_DEV_SERVER=http://127.0.0.1:8797 npx vite --port 7710 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7710 [COLLAB_PORT=8797] node collab-client/e2e/s10-r9-launcher.mjs
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { hs256Auth } = await import(path.join(root, 'server/auth.mjs'));
const { EDITED_TEXT, WRONG_PASSWORD_TEXT } = await import(path.join(root, 'collab-client/src/launcher.ts'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7710';
const PORT = Number(process.env.COLLAB_PORT ?? 8797);
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MENU = '[data-cmd="ext:collab.start"]';
const PLAIN = path.join(root, 'upstream/rhwp/samples/biz_plan.hwp');
const ENCRYPTED = path.join(root, 'upstream/rhwp/samples/HWP5-password-123456.hwpx');
const ENCRYPTED_PASSWORD = '123456';
const BIG = path.join(root, 'upstream/rhwp/samples/2025 행정업무운영 편람(최종).hwp');

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const sha = (b) => createHash('sha256').update(b).digest('hex');
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const serverLog = [];
const server = startServer({ port: PORT, host: '127.0.0.1', log: (m) => serverLog.push(String(m)), auth, delayMs: 0, editorStart: 'off', allowEncrypted: true, roundtripMode: 'warn' });
await server.ready;
const CREATE = auth.issue({ sub: 'maker', name: '만든이', room: '*', scope: 'create', exp: now() + 1800 });

const browser = await puppeteer.launch({
  headless: process.env.HEADFUL !== '1', executablePath: CHROME,
  args: ['--lang=ko-KR', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
});
async function tab(label) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${label} pageerror] ${e.message}`));
  page.on('dialog', (d) => { console.log(`    [${label} dialog] ${d.message()}`); void d.dismiss(); });
  await page.goto(`${STUDIO}/#create=${encodeURIComponent(CREATE)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__inputHandler, { timeout: 90_000, polling: 250 });
  await page.waitForSelector(MENU, { timeout: 30_000 });
  return page;
}
async function openFile(page, file, password = null) {
  await (await page.$('#file-input')).uploadFile(file);
  if (password !== null) {
    await page.waitForSelector('#hwp-password-input', { timeout: 30_000 });
    await page.type('#hwp-password-input', password);
    await page.keyboard.press('Enter');
  }
  await page.waitForFunction((name) => !document.querySelector('#hwp-password-input') && window.__wasm.fileName === name, { timeout: 120_000, polling: 250 }, path.basename(file));
  await sleep(500);
}
/** 대화상자를 제 닫기 단추로 닫는다(요소만 지우면 studio 의 모달 표시가 남아 키를 받지 않는다) */
const closeLauncher = async (page) => {
  await page.evaluate(() => {
    const d = document.querySelector('[data-collab="launcher"]');
    const close = d && [...d.querySelectorAll('button')].find((b) => b.textContent === '닫기');
    close?.click();
  });
  await page.waitForFunction(() => !document.querySelector('[data-collab="launcher"]'), { timeout: 5_000 }).catch(() => {});
};
const openLauncher = async (page) => {
  await closeLauncher(page);
  await page.evaluate((sel) => { document.querySelector(sel).click(); }, MENU);
  await page.waitForSelector('[data-collab="launcher"]', { timeout: 10_000 });
};
/**
 * 사용자처럼 한 글자를 친다 — 연 직후 studio 가 아직 그리는 동안은 키가 흘려질 수 있어, studio 가 "저장하지 않은 변경"으로 볼
 * 때까지 되풀이한다(그 판정이 연 원본을 놓는 조건이다).
 */
async function editLikeUser(page) {
  const deadline = Date.now() + 20_000;
  let tries = 0;
  while (Date.now() < deadline) {
    tries += 1;
    // 사용자가 문서를 눌러 캐럿을 놓는 것과 같다(연 직후에는 입력 처리기가 아직 켜지지 않았을 수 있다)
    await page.bringToFront();
    await page.evaluate(() => { window.__inputHandler.activateWithCaretPosition(); window.__inputHandler.textarea.focus(); });
    await sleep(300);
    await page.keyboard.type('x', { delay: 30 });
    await sleep(700);
    if (await page.evaluate(() => window.__documentState.isDirty())) return tries;
  }
  return 0;
}
const dialogState = (page) => page.evaluate(() => ({
  text: document.querySelector('[data-collab="launcher"] p')?.textContent ?? null,
  edited: document.querySelector('[data-collab="launcher-edited"]')?.textContent ?? null,
  note: Boolean(document.querySelector('[data-collab="launcher-edited-note"]')),
  password: Boolean(document.querySelector('[data-collab="launcher-password"]')),
  create: Boolean(document.querySelector('[data-collab="launcher-create"]')),
}));
async function createAndRoom(page) {
  await page.click('[data-collab="launcher-create"]');
  await page.waitForSelector('[data-collab="launcher-link"] code', { timeout: 60_000 });
  const url = await page.$eval('[data-collab="launcher-link"][data-scope="edit"] code, [data-collab="launcher-link"] code', (c) => c.textContent);
  return new URLSearchParams(url.slice(url.indexOf('#') + 1)).get('room');
}
const roomBase = (room) => gunzipSync(Buffer.from(server.rooms.get(room).base, 'base64'));

try {
  // ① 연 원본 그대로
  const A = await tab('A');
  await openFile(A, PLAIN);
  await openLauncher(A);
  const s1 = await dialogState(A);
  const room1 = s1.create ? await createAndRoom(A) : null;
  const original = readFileSync(PLAIN);
  const base1 = room1 ? roomBase(room1) : Buffer.alloc(0);
  record('① 파일로 연 문서는 연 원본을 올린다 — 서버의 방 기준점이 연 파일 바이트와 같다(편집기 시작 꺼진 서버에서도)',
    s1.create && !s1.note && /연 파일로/.test(s1.text ?? '') && room1 && sha(base1) === sha(original) && !serverLog.some((l) => l.includes('편집기에서 시작')),
    `방 ${room1 ? 'O' : 'X'}, 기준점 ${base1.length}B / 파일 ${original.length}B, sha ${sha(base1).slice(0, 10)} / ${sha(original).slice(0, 10)}`);

  // ② 연 뒤 고친 문서
  await closeLauncher(A);
  const editedTries = await editLikeUser(A);
  const roomsBefore = server.rooms.size;
  await openLauncher(A);
  const s2 = await dialogState(A);
  record('② 연 뒤 고친 문서는 시작하지 않고 까닭을 보인다(방 만들기 단추 없음, 서버에 새 방 없음)',
    editedTries > 0 && s2.edited === EDITED_TEXT && !s2.create && server.rooms.size === roomsBefore, `고침 ${editedTries ? `${editedTries}번째에` : '못 함'} ${JSON.stringify(s2)}`);

  // ③ 암호 문서의 연 원본
  const C = await tab('C');
  await openFile(C, ENCRYPTED, ENCRYPTED_PASSWORD);
  await openLauncher(C);
  const s3 = await dialogState(C);
  let wrong = null;
  let room3 = null;
  if (s3.password && s3.create) {
    await C.type('[data-collab="launcher-password"]', 'not-the-password');
    await C.click('[data-collab="launcher-create"]');
    wrong = await C.waitForFunction(() => document.querySelector('[data-collab="launcher-status"]')?.textContent || null, { timeout: 30_000, polling: 200 }).then((h) => h.jsonValue(), () => null);
    await C.evaluate(() => { const i = document.querySelector('[data-collab="launcher-password"]'); i.value = ''; });
    await C.type('[data-collab="launcher-password"]', ENCRYPTED_PASSWORD);
    room3 = await createAndRoom(C);
  }
  const enc = room3 ? server.rooms.get(room3).encryptedSource : null;
  const view = room3 ? auth.issue({ sub: 'reader', room: room3, scope: 'view', exp: now() + 600 }) : '';
  const dl = room3 ? await fetch(`http://127.0.0.1:${PORT}/rooms/${encodeURIComponent(room3)}/document`, { headers: { authorization: `Bearer ${view}` } }) : null;
  const dlBody = dl ? await dl.json().catch(() => ({})) : {};
  record('③ 암호 문서의 연 원본: 문서 암호를 묻고(틀리면 그 말), 맞으면 원래 암호 문서인 방 — 암호 없이 내려받기는 거절',
    s3.password && wrong === WRONG_PASSWORD_TEXT && enc === true && dl && dl.status !== 200,
    `암호 칸 ${s3.password}, 틀림 "${wrong}", encryptedSource ${enc}, 암호 없는 내려받기 ${dl?.status} ${dlBody.error ?? ''}`);

  // ④ 큰 문서의 붙잡은 원본 메모리
  const M = await tab('M');
  // 붙잡은 원본은 ArrayBuffer(JS 힙 밖의 backing store)라 performance.memory 에는 잡히지 않는다 — CDP 의 backingStorageSize 로 잰다
  const cdp = await M.createCDPSession();
  const heap = async () => {
    await M.evaluate(async () => { window.gc?.(); await new Promise((r) => setTimeout(r, 300)); window.gc?.(); });
    const u = await cdp.send('Runtime.getHeapUsage');
    return typeof u.backingStorageSize === 'number' ? u.backingStorageSize : null;
  };
  const t0 = Date.now();
  await openFile(M, BIG);
  // 여는 함수(loadBytes)가 끝날 때까지는 studio 자신이 그 바이트를 쥐고 있다 — 이 문서는 로컬 글꼴을 물어 사용자의 답을 기다린다.
  // 사용자처럼 "대체 글꼴로 보기"로 답하고, 상태 줄이 "<파일> — <N>페이지 (<ms>ms)" 가 된 뒤(여는 함수가 끝남)에 잰다
  const fontPrompt = await M.waitForFunction(() => [...document.querySelectorAll('.dialog-btn')].find((b) => b.textContent === '대체 글꼴로 보기') ?? null, { timeout: 15_000, polling: 250 }).catch(() => null);
  if (fontPrompt) await fontPrompt.asElement()?.click();
  await M.waitForFunction(() => /페이지 \(\d/.test(document.getElementById('sb-message')?.textContent ?? ''), { timeout: 180_000, polling: 500 });
  await sleep(1000);
  const openMs = Date.now() - t0;
  const held = await heap();
  const bigTries = await editLikeUser(M);
  const dropped = await heap();
  const fileBytes = readFileSync(BIG).length;
  const delta = held !== null && dropped !== null ? held - dropped : null;
  record('④ 큰 문서(편람 HWP)를 연 동안 붙잡은 원본은 파일 크기만큼이고, 처음 고치면 놓는다',
    bigTries > 0 && delta !== null && delta > fileBytes * 0.8 && delta < fileBytes * 1.5,
    `파일 ${(fileBytes / 1e6).toFixed(1)}MB, backing store 연 직후 ${(held / 1e6).toFixed(1)}MB → 고친 뒤 ${(dropped / 1e6).toFixed(1)}MB (차 ${delta !== null ? (delta / 1e6).toFixed(1) : '?'}MB), 고침 ${bigTries ? `${bigTries}번째에` : '못 함'}, 글꼴 질문 ${fontPrompt ? '답함' : '없음'}, 열기 ${openMs}ms`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
