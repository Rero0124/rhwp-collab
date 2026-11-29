// 9단계 Q2 브라우저 확인 (docs/collab-protocol.md §4.9): comment 권한의 "자기 메모"는 표시 이름이 아니라 만든 사람(sub)이다.
// 같은 이름("김철수")으로 들어온 두 메모 권한 탭 A·B 와 편집 탭 E.
//  ① A 가 메모를 넣으면 모두에게 가고 정본과 같다
//  ② B 가 A 의 메모를 고치면(이름이 같아 화면 문은 지난다) 서버가 거절하고, B 에게 "내가 만든 메모만" 안내가 뜨며 B 의 화면도
//     서버 문서로 되돌아간다 — A·E·정본의 메모는 그대로
//  ③ A 는 자기 메모를 고치고, B 는 자기가 만든 메모를 고친다 — 모두 같다
// 서버는 이 스크립트가 띄운다(hs256 — 토큰은 시험 안의 무작위 키로 만든다, 저장소 없음).
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7710 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7710 [COLLAB_PORT=8797] node collab-client/e2e/s9-q2-memo-owner.mjs
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { hs256Auth } = await import(path.join(root, 'server/auth.mjs'));
const { DEFAULT_PKG } = await import(path.join(root, 'server/canonical.mjs'));
const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
/** 메모를 달 본문 문단이 있는 문서 */
const DOC = (() => {
  const d = wasm.HwpDocument.createEmpty();
  d.createBlankDocument();
  d.insertText(0, 0, 0, '메모를 달 본문 문단입니다. 앞과 뒤에 메모를 단다.');
  const raw = gunzipSync(Buffer.from(d.collabExportState()));
  d.free();
  return raw;
})();

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7710';
const PORT = Number(process.env.COLLAB_PORT ?? 8797);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const serverLog = [];
const server = startServer({ port: PORT, log: (m) => serverLog.push(m), auth, delayMs: 0 });
await server.ready;
const made = await (await fetch(`http://127.0.0.1:${PORT}/rooms`, {
  method: 'POST', body: DOC,
  headers: { authorization: `Bearer ${auth.issue({ sub: 'host', room: '*', scope: 'create', exp: now() + 600 })}` },
})).json();
const room = made.room;

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
async function openTab(label, claims) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${label} pageerror] ${e.message}`));
  const token = auth.issue({ room, exp: now() + 600, ...claims });
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}#room=${room}&name=${encodeURIComponent(claims.name)}&token=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__wasm, { timeout: 90_000 });
  page.ctx = ctx;
  return page;
}
const status = (page) => page.evaluate(() => window.__collab.status());
const memos = (page) => page.evaluate(() => JSON.parse(window.__wasm.borrowDocumentHandle().getMemoList()).map((m) => ({ id: m.id, author: m.author, text: m.text })));
const notices = (page) => page.evaluate(() => [...document.querySelectorAll('[data-collab="status"] > div')].map((e) => e.textContent));
async function settled(pages) {
  await sleep(400);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const st = await Promise.all(pages.map(status));
    const seq = Math.max(...st.map((s) => s.lastSeq));
    if (st.every((s) => s.lastSeq === seq && !s.inflight && !s.pending && !s.resyncing && s.digestSentSeq === s.lastSeq) || Date.now() > deadline) return st;
    await sleep(150);
  }
}
const canonMatch = async (pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return { ok: ds.every((d) => d === canon), detail: `정본 ${canon.slice(0, 10)} 탭 ${ds.map((d) => d.slice(0, 10)).join(' ')}` };
};
const call = (page, fn, ...args) => page.evaluate((src, a) => {
  const h = window.__wasm.borrowDocumentHandle();
  return new Function('h', 'a', src)(h, a);
}, fn, args);

try {
  const A = await openTab('A', { sub: 'person-a', name: '김철수', scope: 'comment' });
  const B = await openTab('B', { sub: 'person-b', name: '김철수', scope: 'comment' });
  const E = await openTab('E', { sub: 'person-e', name: '편집자', scope: 'edit' });
  const all = [A, B, E];

  // ①
  await call(A, "return h.insertMemo(0, 0, 0, 3, JSON.stringify({ author: '김철수', text: 'A 가 만든 메모' }));");
  await settled(all);
  const m1 = await Promise.all(all.map(memos));
  const aMemo = m1[0].find((m) => m.text === 'A 가 만든 메모');
  const c1 = await canonMatch(all);
  record('① A 가 넣은 메모가 모두에게 가고 정본과 같음', Boolean(aMemo) && m1.every((l) => l.some((m) => m.id === aMemo?.id)) && c1.ok, c1.detail);

  // ②
  const before = server.rooms.get(room).seq;
  await call(B, 'return h.setMemoText(a[0], "B 가 고침");', aMemo.id);
  const sawNotice = await (async () => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const n = await notices(B);
      if (n.some((t) => t.includes('내가 만든 메모만'))) return n.find((t) => t.includes('내가 만든 메모만'));
      if (Date.now() > deadline) return null;
      await sleep(150);
    }
  })();
  await settled(all);
  const m2 = await Promise.all(all.map(memos));
  const c2 = await canonMatch(all);
  record('② 이름이 같은 B 가 A 의 메모를 고치면 서버가 거절 — B 에게 안내, B 화면도 되돌아가고 A·E·정본 그대로',
    Boolean(sawNotice) && m2.every((l) => l.find((m) => m.id === aMemo.id)?.text === 'A 가 만든 메모') && server.rooms.get(room).seq === before && c2.ok && serverLog.some((l) => l.includes('forbidden') || l.includes('author')),
    `안내 "${sawNotice ?? '-'}", seq ${before}→${server.rooms.get(room).seq}, ${c2.detail}`);

  // ③
  await call(A, 'return h.setMemoText(a[0], "A 가 고침");', aMemo.id);
  await settled(all);
  await call(B, "return h.insertMemo(0, 0, 5, 8, JSON.stringify({ author: '김철수', text: 'B 가 만든 메모' }));");
  await settled(all);
  const bMemo = (await memos(B)).find((m) => m.text === 'B 가 만든 메모');
  await call(B, 'return h.setMemoText(a[0], "B 가 자기 것 고침");', bMemo.id);
  await settled(all);
  const m3 = await Promise.all(all.map(memos));
  const c3 = await canonMatch(all);
  const st = await Promise.all(all.map(status));
  record('③ A 는 자기 메모를, B 는 자기가 만든 메모를 고친다 — 모두 같고 정본과 같음',
    m3.every((l) => l.find((m) => m.id === aMemo.id)?.text === 'A 가 고침' && l.find((m) => m.id === bMemo?.id)?.text === 'B 가 자기 것 고침') && c3.ok && st.every((s) => !s.desynced && !s.left),
    `${c3.detail}, resync ${st.map((s) => s.resyncCount).join('/')}`);
  for (const p of all) await p.ctx.close();
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
