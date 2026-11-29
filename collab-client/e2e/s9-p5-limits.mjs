// 9단계 P5 브라우저 확인 (docs/collab-protocol.md §3.4): 한도에 걸린 정상 클라이언트가 어떻게 되는가.
//  ① 고정 웹소켓 경로(/collab)로 띄운 서버에 그 경로로 들어간다(다른 경로는 받지 않는다)
//  ② 주소마다 열린 연결 한도(2)를 넘은 탭 C 는 안내(limited)를 보이고 연결되지 않는다 — A·B 는 그대로
//  ③ 탭 B 를 닫으면 C 는 안내한 시간(30초) 뒤 스스로 다시 붙어 방에 들어온다. A·C 의 편집이 서로에게 가고 정본과 같다
//  ④ 캐럿이 서버의 커서 꼴 검사를 지나 다른 탭에 보인다(표 칸 안 포함)
// 같은 headless Chrome 의 탭 A·B·C. 서버는 이 스크립트가 띄운다(인증 없음 — 주소 한도만, 저장소 없음).
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7720 [COLLAB_PORT=8807] node collab-client/e2e/s9-p5-limits.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { WebSocket: NodeWebSocket } = createRequire(path.join(root, 'server/package.json'))('ws');

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8807);
const WS_PATH = '/collab';
const COLLAB = `ws://127.0.0.1:${PORT}${WS_PATH}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverLog = [];
const server = startServer({ port: PORT, log: (m) => serverLog.push(m), limits: { wsPath: WS_PATH, connectionsPerAddress: 2 } });
await server.ready;
const room = `s9p5-${Date.now().toString(36)}`;

async function openTab(ctx, name, collab = COLLAB, wait = true) {
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${name} pageerror] ${e.message}`));
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(collab)}&room=${room}&name=${name}`, { waitUntil: 'domcontentloaded' });
  if (wait) await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 90_000 });
  else await page.waitForFunction(() => window.__collab && window.__inputHandler, { timeout: 90_000 });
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
const text = (page) => page.evaluate(() => window.__wasm.getTextRange(0, 0, 0, window.__wasm.getParagraphLength(0, 0)));
const noticeText = (page, kind) => page.evaluate((k) => document.querySelector(`[data-collab="${k}"]`)?.textContent ?? null, kind);
const canonMatch = async (pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return { ok: ds.every((d) => d === canon), detail: `정본 ${canon.slice(0, 10)} 탭 ${ds.map((d) => d.slice(0, 10)).join(' ')}` };
};

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();
  // ① 고정 경로
  const A = await openTab(ctx, 'A');
  const B = await openTab(ctx, 'B');
  await caretAt(A, 0, 0);
  await A.keyboard.type('경로 ', { delay: 20 });
  await settled([A, B]);
  const wrongPath = await new Promise((resolve) => {
    const ws = new NodeWebSocket(`ws://127.0.0.1:${PORT}/`);
    ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.on('open', () => { resolve(101); ws.close(); });
    ws.on('error', () => resolve('error'));
  });
  const health = await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json();
  record('① 고정 웹소켓 경로로 A·B 가 들어옴(다른 경로는 404), /healthz 에 경로', health.wsPath === WS_PATH && wrongPath === 404 && (await text(B)).startsWith('경로'),
    `wsPath ${health.wsPath}, / → ${wrongPath}, B "${await text(B)}"`);

  // ② 주소 한도(2)를 넘은 C: 안내, 연결 안 됨
  const C = await openTab(ctx, 'C', COLLAB, false);
  await C.waitForFunction(() => Boolean(document.querySelector('[data-collab="limited"]')), { timeout: 30_000 }).catch(() => {});
  const cNotice = await noticeText(C, 'limited');
  const cSt = await status(C);
  const abSt = await Promise.all([status(A), status(B)]);
  record('② 한도를 넘은 C 는 안내를 보이고 들어오지 않음, A·B 는 그대로', Boolean(cNotice) && /30초 뒤 다시 연결/.test(cNotice) && !cSt.ready && abSt.every((s) => s.connection === 'open'),
    `C 안내 "${cNotice}", C ready=${cSt.ready} 연결 ${cSt.connection}, A·B ${abSt.map((s) => s.connection)}`);

  // ③ B 를 닫으면 C 가 30초 뒤 스스로 들어온다
  await B.close();
  const t0 = Date.now();
  await C.waitForFunction(() => window.__collab.status().ready, { timeout: 60_000 }).catch(() => {});
  const waited = Date.now() - t0;
  const cReady = (await status(C)).ready;
  if (cReady) {
    await caretAt(C, 0, 0);
    await C.keyboard.type('C ', { delay: 20 });
    await caretAt(A, 0, 0);
    await A.keyboard.type('A ', { delay: 20 });
  }
  const st = cReady ? await settled([A, C]) : [];
  const m = cReady ? await canonMatch([A, C]) : { ok: false, detail: 'C 가 들어오지 못함' };
  const [ta, tc] = cReady ? [await text(A), await text(C)] : ['', ''];
  record('③ 자리가 나면 C 가 안내한 시간 뒤 스스로 들어오고 A·C·정본 일치', cReady && waited < 45_000 && ta === tc && ta.includes('C ') && ta.includes('A ') && m.ok && st.every((s) => s.resyncCount === 0),
    `기다림 ${Math.round(waited / 1000)}초, A "${ta}" C "${tc}", ${m.detail}`);

  // ④ 커서 꼴 검사를 지나 보임
  if (cReady) {
    await caretAt(A, 0, 2);
    await sleep(800);
    const seen = await C.evaluate(() => window.__collab.status().cursors.map((c) => ({ name: c.name, caret: c.caret })));
    record('④ 캐럿이 커서 꼴 검사를 지나 다른 탭에 보임', seen.some((c) => c.name === 'A' && c.caret && c.caret.para === 0 && c.caret.offset === 2), JSON.stringify(seen));
  } else record('④ 캐럿이 커서 꼴 검사를 지나 다른 탭에 보임', false, 'C 가 들어오지 못함');
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
