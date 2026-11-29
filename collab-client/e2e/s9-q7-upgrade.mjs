// 9단계 Q7 브라우저 시험: 판을 바꿀 때 방에 사람이 있으면(docs/collab-stage9.md Q7). 브라우저 하나로 —
//  1. 들어와 친 글이 확정된다
//  2. 운영자가 판 올리기 준비(POST /admin/drain, 관리 키)를 켜면 편집기에 "곧 … 새 판으로 올립니다" 안내가 뜨고 연결은 그대로다
//  3. 서버를 닫은 동안 친 글은 확정되지 않는다 → 같은 저장소로 새 엔진(다른 지문)의 서버를 띄우면 편집기가 다시 붙다가
//     incompatible 로 나가고 "판이 바뀌었습니다. 새로고침하면 … — 서버가 확정하지 않은 편집 N건은 이 화면에만 있고 …" 를 보인다.
//     화면의 문서에는 그 글이 남아 있고(파일로 저장할 수 있다), 새 서버의 문서에는 확정된 글만 있다
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite) (7700). 서버는 이 스크립트가 8788 에 정본 + 저장소 + 관리 키로 띄운다.
// 실행: node collab-client/e2e/s9-q7-upgrade.mjs   (CHROME_PATH 로 Chrome 경로를 바꿀 수 있다)
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { LocalDocStore } = await import(path.join(root, 'server/doc-store.mjs'));
const { DEFAULT_PKG } = await import(path.join(root, 'server/canonical.mjs'));
const { ENGINE_FINGERPRINT } = await import(path.join(root, 'collab-client/src/engine/catalog.ts'));
const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7700';
const PORT = Number(process.env.COLLAB_PORT ?? 8788);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DATA = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q7-'));
// 시험 안에서만 쓰는 무작위 관리 키
const ADMIN = randomBytes(32).toString('base64url');

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverLog = [];
const store = new LocalDocStore(DATA);
const launch = (engine) => startServer({ port: PORT, log: (m) => serverLog.push(m), delayMs: 0, store, adminKey: ADMIN, ...(engine ? { engine } : {}) });
let server = launch();
await server.ready;
const room = `q7-${Date.now()}`;

async function type(page, para, offset, text) {
  await page.bringToFront();
  await page.evaluate(([p, o]) => {
    const ih = window.__inputHandler;
    ih.cursor.clearSelection();
    ih.cursor.moveTo({ sectionIndex: 0, paragraphIndex: p, charOffset: o });
    ih.textarea.focus();
  }, [para, offset]);
  await page.keyboard.type(text);
}
const text0 = (page) => page.evaluate(() => {
  const d = window.__wasm.doc;
  const out = [];
  for (let p = 0; p < d.getParagraphCount(0); p += 1) out.push(d.getTextRange(0, p, 0, d.getParagraphLength(0, p)));
  return out.join('\n');
});
const status = (page) => page.evaluate(() => window.__collab.status());
const waitFor = async (page, pred, ms = 30_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await status(page);
    if (pred(s) || Date.now() > deadline) return s;
    await sleep(150);
  }
};
const textOf = (page, kind) => page.evaluate((k) => document.querySelector(`[data-collab="${k}"]`)?.textContent ?? null, kind);
const serverText = async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/rooms/${room}/document`);
  const d = new wasm.HwpDocument(new Uint8Array(await res.arrayBuffer()));
  const out = [];
  for (let p = 0; p < d.getParagraphCount(0); p += 1) out.push(d.getTextRange(0, p, 0, d.getParagraphLength(0, p)));
  d.free();
  return out.join('\n');
};

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();
  const A = await ctx.newPage();
  await A.setViewport({ width: 1280, height: 900 });
  A.on('pageerror', (e) => console.log(`    [A pageerror] ${e.message}`));
  await A.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}&room=${room}&name=A`, { waitUntil: 'domcontentloaded' });
  await A.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 90_000 });

  // 1. 친 글이 확정된다
  await type(A, 0, 0, 'CONFIRMED ');
  const s1 = await waitFor(A, (s) => s.pending === 0 && s.inflight === 0 && s.lastSeq > 0);
  record('1. 들어와 친 글이 확정된다', s1.pending === 0 && s1.inflight === 0 && s1.lastSeq > 0, `seq ${s1.lastSeq}`);

  // 2. 판 올리기 준비 — 안내, 연결은 그대로
  const drain = await (await fetch(`http://127.0.0.1:${PORT}/admin/drain`, { method: 'POST', body: JSON.stringify({ on: true }), headers: { authorization: `Bearer ${ADMIN}` } })).json();
  await A.waitForFunction(() => document.querySelector('[data-collab="draining"]'), { timeout: 10_000 }).catch(() => {});
  const notice = await textOf(A, 'draining');
  const s2 = await status(A);
  record('2. 판 올리기 준비를 켜면 편집기에 안내가 뜨고 연결은 그대로', drain.draining === true && drain.participants === 1 && /새 판으로 올립니다/.test(notice ?? '') && s2.connection === 'open' && !s2.left,
    `관리 답 ${JSON.stringify(drain)}, 안내 "${notice}", 연결 ${s2.connection}`);

  // 3. 서버를 닫고(저장본을 쓴다) 그동안 친 글 → 새 엔진으로 다시 띄운다
  await server.close();
  await waitFor(A, (s) => s.connection !== 'open', 10_000);
  await type(A, 0, 0, 'UNSENT ');
  const pendingBefore = (await status(A)).pending;
  const NEW = `${ENGINE_FINGERPRINT}-next`;
  server = launch(NEW);
  await server.ready;
  const s3 = await waitFor(A, (s) => s.left, 60_000);
  await A.waitForFunction(() => document.querySelector('[data-collab="incompatible"]'), { timeout: 10_000 }).catch(() => {});
  const banner = await textOf(A, 'incompatible');
  const shown = await text0(A);
  const onServer = await serverText();
  const n = /확정하지 않은 편집 (\d+)건/.exec(banner ?? '')?.[1];
  record('3. 새 엔진으로 다시 띄우면 편집기가 나가며 판이 바뀌었다·새로고침·확정 안 된 편집 수를 안내한다',
    s3.left && /판이 바뀌었습니다\. 새로고침하면 새 판으로 다시 들어옵니다/.test(banner ?? '') && Number(n) === pendingBefore && pendingBefore > 0 && /남기려면 먼저 파일로 저장하세요/.test(banner ?? ''),
    `나감 ${s3.left}, 안내 "${banner}", 확정 안 된 편집(나가기 전) ${pendingBefore}`);
  record('3-1. 화면의 문서에는 확정 안 된 글이 남고, 새 서버의 문서에는 확정된 글만 있다',
    shown.includes('UNSENT CONFIRMED') && onServer.includes('CONFIRMED') && !onServer.includes('UNSENT'),
    `화면 ${JSON.stringify(shown.slice(0, 40))}, 서버 ${JSON.stringify(onServer.slice(0, 40))}`);
  record('3-2. 서버 로그: 엔진이 바뀌어 새 기준점, 옛 지문은 incompatible',
    serverLog.some((l) => /엔진이 바뀜/.test(l)) && serverLog.some((l) => /incompatible/.test(l)),
    serverLog.filter((l) => /엔진이 바뀜|incompatible|판 올리기/.test(l)).map((l) => l.slice(0, 90)).join(' / '));
  await ctx.close();
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
  rmSync(DATA, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
if (failed.length) for (const line of serverLog.slice(-16)) console.log(`    [server] ${line.slice(0, 200)}`);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exitCode = failed.length ? 1 : 0;
