// 9단계 Q3 브라우저 확인 (docs/collab-protocol.md §4.9): 메모 시각은 서버가 정한다.
// 서버 시계를 2020-02-02 로 돌려 띄우고(클라이언트 시계와 확실히 다르게), 탭 A 가 메모·답글을 넣는다.
//  ① A 의 확정은 replaced — A 가 보는 자기 메모의 시각(getMemoList 의 date, 메모 창이 보이는 값)이 서버 값으로 바뀐다
//  ② B 도 같은 시각, A·B·정본 일치, 재동기화·취소 0
//  ③ replaced 확정 뒤에도 되돌리기·다시 하기가 그대로다(메모 뒤에 친 글) — 메모와 시각은 그대로
//  ④ 내려받은 파일을 다시 열어도 같은 시각
// 같은 headless Chrome 의 탭 A·B. 서버는 이 스크립트가 띄운다(인증 없음, 저장소 없음).
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7720 [COLLAB_PORT=8807] node collab-client/e2e/s9-q3-memo-time.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { DEFAULT_PKG } = await import(path.join(root, 'server/canonical.mjs'));
const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8807);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SERVER_MS = Date.UTC(2020, 1, 2, 2, 2, 2);

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = startServer({ port: PORT, log: () => {}, memoClock: () => SERVER_MS });
await server.ready;
const room = `s9q3-${Date.now().toString(36)}`;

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
const exec = (page, id) => page.evaluate((id) => {
  const r = window.rhwpStudio.automation.execute(id);
  window.__inputHandler.textarea.focus();
  return r;
}, id);
const memos = (page) => page.evaluate(() => JSON.parse(window.__wasm.borrowDocumentHandle().getMemoList()).map((m) => ({ id: m.id, parentId: m.parentId ?? null, author: m.author, text: m.text, date: m.date })));
const canonMatch = async (pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return { ok: ds.every((d) => d === canon), detail: `정본 ${canon.slice(0, 10)} 탭 ${ds.map((d) => d.slice(0, 10)).join(' ')}` };
};
const serverYear = (date) => typeof date === 'string' && date.startsWith('2020-02-0');

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();
  const A = await openTab(ctx, 'A');
  const B = await openTab(ctx, 'B');
  await caretAt(A, 0, 0);
  await A.keyboard.type('메모를 달 문단입니다', { delay: 10 });
  await settled([A, B]);

  // ① A 가 메모를 넣는다(편집기가 부르는 문서 호출 — 공동편집 가로채기를 지난다). 넣은 직후는 A 의 시계, 확정 뒤는 서버 시계
  const localDate = await A.evaluate(() => {
    const h = window.__wasm.borrowDocumentHandle();
    h.insertMemo(0, 0, 0, 3, JSON.stringify({ author: 'A', text: '서버 시각 메모' }));
    return JSON.parse(h.getMemoList())[0]?.date ?? null;
  });
  let st = await settled([A, B]);
  const afterA = await memos(A);
  record('① 확정(replaced) 뒤 A 가 보는 자기 메모의 시각이 서버 값', afterA.length === 1 && serverYear(afterA[0].date) && !serverYear(localDate) && st[0].replacedAcks >= 1,
    `넣은 직후 ${localDate} → 확정 뒤 ${afterA[0]?.date}, replaced 확정 ${st[0].replacedAcks}`);

  // 답글도
  await A.evaluate((id) => window.__wasm.borrowDocumentHandle().insertMemoReply(id, JSON.stringify({ author: 'A', text: '답글' })), afterA[0].id);
  st = await settled([A, B]);
  const [ma, mb] = [await memos(A), await memos(B)];
  let m = await canonMatch([A, B]);
  record('② B 도 같은 시각(메모·답글), A·B·정본 일치, 재동기화·취소 0',
    ma.length === 2 && JSON.stringify(ma) === JSON.stringify(mb) && ma.every((x) => serverYear(x.date)) && m.ok && st.every((s) => s.resyncCount === 0 && s.droppedTotal === 0),
    `A ${JSON.stringify(ma.map((x) => x.date))} B ${JSON.stringify(mb.map((x) => x.date))}, ${m.detail}`);

  // ③ replaced 확정 뒤에도 되돌리기가 그대로 — 메모 뒤에 친 글을 되돌리고 다시 하면 그 글만 빠졌다 돌아오고 메모·시각은 그대로
  // (studio 는 메모를 넣는 명령이 없어 문서 호출로 넣은 메모는 되돌리기 기록에 없다 — 메모 되돌리기는 여기서 보지 않는다)
  const textOf = (page) => page.evaluate(() => window.__wasm.getTextRange(0, 0, 0, window.__wasm.getParagraphLength(0, 0)));
  const before = await textOf(A);
  await caretAt(A, 0, before.length);
  await A.keyboard.type(' 뒤에 친 글', { delay: 10 });
  await settled([A, B]);
  const typed = await textOf(A);
  await exec(A, 'edit:undo');
  await settled([A, B]);
  const [undoneA, undoneB] = [await textOf(A), await textOf(B)];
  const memosUndone = await memos(B);
  await exec(A, 'edit:redo');
  st = await settled([A, B]);
  const [redoneA, redoneB] = [await textOf(A), await textOf(B)];
  const [ra, rb] = [await memos(A), await memos(B)];
  m = await canonMatch([A, B]);
  record('③ replaced 확정 뒤에도 되돌리기·다시 하기가 그대로(친 글만), 메모와 시각은 그대로, 정본 일치',
    typed !== before && undoneA === before && undoneB === before && redoneA === typed && redoneB === typed
      && JSON.stringify(memosUndone) === JSON.stringify(ma) && JSON.stringify(ra) === JSON.stringify(ma) && JSON.stringify(rb) === JSON.stringify(ma)
      && m.ok && st.every((x) => x.resyncCount === 0 && x.droppedTotal === 0),
    `되돌린 뒤 "${undoneA}", 다시 한 뒤 "${redoneA}", 메모 ${JSON.stringify(ra.map((x) => x.date))}, ${m.detail}`);

  // ④ 내려받아 다시 열기
  const res = await fetch(`http://127.0.0.1:${PORT}/rooms/${encodeURIComponent(room)}/document`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const d = new wasm.HwpDocument(bytes);
  const reopened = JSON.parse(d.getMemoList()).map((x) => x.date);
  d.free();
  record('④ 내려받은 파일을 다시 열어도 같은 시각', res.ok && reopened.length === 2 && reopened.every(serverYear), `${res.status} ${JSON.stringify(reopened)}`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
