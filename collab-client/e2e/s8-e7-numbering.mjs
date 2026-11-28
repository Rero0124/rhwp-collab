// 8단계 E7 브라우저 확인 (docs/collab-stage8.md E7): 번호 문단이 있는 방의 늦은 참여·서버 재시작.
// 같은 headless Chrome 의 탭 A·B 가 번호 문단을 만들고, 번호 문단을 나눈 뒤 새 문단에 글자를 친다(번호 폭 경계의 글자 수).
// 늦게 들어온 탭 C(welcome — 기준점 + 기록을 묶음 재생)와, 같은 저장소로 다시 띄운 서버의 정본(기준점 + 기록 묶음 재생)이
// 하나씩 적용한 A·B 와 같아야 한다 — 재동기화 0.
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort). 서버는 이 스크립트가 8807 에 정본 + 저장소로 띄운다
//       (저장소는 OS 임시 폴더).
// 실행: STUDIO_URL=http://127.0.0.1:7720 node collab-client/e2e/s8-e7-numbering.mjs
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { LocalDocStore } = await import(path.join(root, 'server/doc-store.mjs'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8807);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DATA = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-s8e7-'));

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverLog = [];
const store = new LocalDocStore(DATA);
const launch = () => startServer({ port: PORT, log: (m) => serverLog.push(m), store });
let server = launch();
await server.ready;
const room = `s8e7-${Date.now().toString(36)}`;

async function openTab(ctx, name) {
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${name} pageerror] ${e.message}`));
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}&room=${room}&name=${name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 90_000 });
  return page;
}
const status = (page) => page.evaluate(() => window.__collab.status());
const waitFor = async (page, pred, ms = 30_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await status(page);
    if (pred(s) || Date.now() > deadline) return s;
    await sleep(150);
  }
};
const settled = async (pages) => {
  await sleep(400);
  const st = await Promise.all(pages.map((p) => waitFor(p, (s) => s.connection === 'open' && !s.inflight && !s.pending && !s.resyncing && s.digestSentSeq === s.lastSeq)));
  const seq = Math.max(...st.map((s) => s.lastSeq));
  return Promise.all(pages.map((p) => waitFor(p, (s) => s.lastSeq === seq && !s.inflight && !s.pending && s.digestSentSeq === s.lastSeq)));
};
async function caretAt(page, para, offset) {
  await page.bringToFront();
  await page.evaluate(([p, o]) => {
    const ih = window.__inputHandler;
    ih.cursor.clearSelection();
    ih.cursor.moveTo({ sectionIndex: 0, paragraphIndex: p, charOffset: o });
    ih.textarea.focus();
  }, [para, offset]);
}
const exec = (page, id, params) => page.evaluate((id, params) => {
  const r = window.rhwpStudio.automation.execute(id, params);
  window.__inputHandler.textarea.focus();
  return r;
}, id, params);
const canonMatch = async (pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return { ok: ds.every((d) => d === canon), detail: `seq ${r.seq} 정본 ${canon.slice(0, 10)} 탭 ${ds.map((d) => d.slice(0, 10)).join(' ')}` };
};
const heads = (page) => page.evaluate(() => {
  const w = window.__wasm;
  return Array.from({ length: w.getParagraphCount(0) }, (_, p) => w.getParaPropertiesAt(0, p).headType);
});
const resyncs = (st) => st.map((s) => s.resyncCount);

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();
  const A = await openTab(ctx, 'A');
  const B = await openTab(ctx, 'B');
  // A: 번호 경계 글자 수(58)의 문단 둘, 번호 켜기
  const line = 'ab 가나 '.repeat(40).slice(0, 58);
  await caretAt(A, 0, 0);
  await A.keyboard.type(line, { delay: 2 });
  await A.keyboard.press('Enter');
  await A.keyboard.type(line, { delay: 2 });
  await caretAt(A, 0, 0);
  await exec(A, 'format:toggle-numbering');
  await caretAt(A, 1, 0);
  await exec(A, 'format:toggle-numbering');
  let st = await settled([A, B]);
  record('준비: 번호 문단 둘', JSON.stringify(await heads(B)) === JSON.stringify(['Number', 'Number']), JSON.stringify(await heads(B)));

  // 번호 문단을 나누고 새 문단에 글자(A), 다른 번호 문단도 나누고 글자(B)
  await caretAt(A, 0, 1);
  await A.keyboard.press('Enter');
  await caretAt(A, 1, 6);
  await A.keyboard.type('시집가', { delay: 20 });
  await caretAt(B, 2, 3);
  await B.keyboard.press('Enter');
  await caretAt(B, 3, 4);
  await B.keyboard.type('편동', { delay: 20 });
  st = await settled([A, B]);
  let m = await canonMatch([A, B]);
  record('① 번호 문단을 나누고 친 뒤 A·B·정본 일치, 재동기화 0', m.ok && st.every((s) => s.resyncCount === 0), `${m.detail}, 재동기화 ${resyncs(st)}`);

  // ② 늦게 들어온 C: welcome(기준점 + 기록)을 묶음 재생 — 하나씩 적용한 A·B 와 같아야 한다
  const C = await openTab(ctx, 'C');
  st = await settled([A, B, C]);
  m = await canonMatch([A, B, C]);
  record('② 늦게 들어온 C(묶음 재생)가 A·B·정본과 같다, 재동기화 0', m.ok && st.every((s) => s.resyncCount === 0), `${m.detail}, 재동기화 ${resyncs(st)}`);

  // ③ 서버 재시작: 같은 저장소로 다시 띄우면 정본은 기준점 + 기록을 묶음 재생해 복원한다
  await server.close();
  server = launch();
  await server.ready;
  await Promise.all([A, B, C].map((p) => waitFor(p, (s) => s.connection === 'open', 30_000)));
  await caretAt(A, 3, 0);
  await A.keyboard.type('재시작 뒤 ', { delay: 20 });
  st = await settled([A, B, C]);
  m = await canonMatch([A, B, C]);
  record('③ 서버 재시작(정본 묶음 재생 복원) 뒤에도 A·B·C·정본 일치, 재동기화 0', m.ok && st.every((s) => s.resyncCount === 0), `${m.detail}, 재동기화 ${resyncs(st)}`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
