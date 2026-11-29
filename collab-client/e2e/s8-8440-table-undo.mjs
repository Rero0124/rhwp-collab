// 8단계 #8440 브라우저 확인 (docs/collab-stage8.md "U3 되살린 문단 뒤 #8440 점유"): 위아래 배치 표가 있는 문서에서 표 문단 바로 앞
// 문단을 선택해 지우고, 그사이 남이 다른 곳에 입력한 뒤 Ctrl+Z(되돌리기) — 범위 복원(U3-b 조각)이 쪽 수·표 문단 위치·첫 쪽 그림을
// 원래대로 둔다. 고치기 전에는 되살린 문단 뒤 표 문단이 표 높이만큼 올라가 첫 쪽 그림이 바뀌었고(쪽 수가 늘어나는 문서도 있었다),
// 그 배치가 모두에게 같이 저장됐다.
//
// 문서: hwp-multi-001(업스트림 샘플, 읽기만) — 구역 0 문단 14 가 위아래 배치 표를 가지고, 13 은 그 표 제목, 12 는 빈 문단이다.
// 같은 headless Chrome 의 탭 A·B.
// 서버는 이 스크립트가 지연 300ms 로 띄운다(저장소는 OS 임시 폴더).
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7720 [COLLAB_PORT=8807] node collab-client/e2e/s8-8440-table-undo.mjs
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { WebSocket } = createRequire(path.join(root, 'server/package.json'))('ws');
const { ENGINE_FINGERPRINT } = await import(path.join(root, 'collab-client/src/engine/catalog.ts'));
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { LocalDocStore } = await import(path.join(root, 'server/doc-store.mjs'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8807);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SAMPLE = path.join(root, 'upstream/rhwp/samples/hwp-multi-001.hwp');
const [SEC, HOST] = [0, 14];

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverLog = [];
const server = startServer({ port: PORT, log: (m) => serverLog.push(m), delayMs: 300, store: new LocalDocStore(mkdtempSync(path.join(tmpdir(), 'cc-rhwp-s8-8440-'))) });
await server.ready;
const made = await fetch(`http://127.0.0.1:${PORT}/rooms`, { method: 'POST', body: readFileSync(SAMPLE) });
const room = (await made.json()).room;

async function openTab(ctx, name) {
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${name} pageerror] ${e.message}`));
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}&room=${encodeURIComponent(room)}&name=${name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 120_000 });
  return page;
}
const status = (page) => page.evaluate(() => window.__collab.status());
const waitFor = async (page, pred, ms = 60_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await status(page);
    if (pred(s) || Date.now() > deadline) return s;
    await sleep(150);
  }
};
const settled = async (pages) => {
  await sleep(500);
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
/** 쪽 수, 표 문단과 그 다음 문단의 캐럿 자리, 첫 쪽 그림의 해시 */
const layout = async (page) => {
  const v = await page.evaluate(([sec, host]) => {
    const h = window.__wasm.borrowDocumentHandle();
    const rect = (p) => {
      for (let o = 0; o < 12; o += 1) {
        try { const r = JSON.parse(h.getCursorRect(sec, p, o)); return `${r.pageIndex}:${r.y.toFixed(1)}`; } catch { /* 글자 자리가 아님 */ }
      }
      return null;
    };
    return { pages: h.pageCount(), host: rect(host), next: rect(host + 1), svg: h.renderPageSvg(0) };
  }, [SEC, HOST]);
  return { pages: v.pages, host: v.host, next: v.next, svg0: createHash('sha256').update(v.svg).digest('hex').slice(0, 12) };
};
const show = (l) => `쪽 ${l.pages}, 표 문단 ${l.host}, 다음 문단 ${l.next}, 첫 쪽 ${l.svg0}`;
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
  const A = await openTab(ctx, 'A');
  const B = await openTab(ctx, 'B');
  await settled([A, B]);
  // 관찰자(원시 클라이언트): 서버가 방송한 묶음을 모은다(state 는 새 기준점이 되어 기록에서 빠지므로 방 기록으로는 볼 수 없다)
  const seen = [];
  const watcher = await new Promise((resolve, reject) => {
    const ws = new WebSocket(COLLAB);
    ws.once('error', reject);
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'welcome') resolve(ws);
      else if (msg.type === 'ops') seen.push(msg);
    });
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', room, clientId: `watch-${Date.now()}`, name: 'watch', engine: ENGINE_FINGERPRINT })));
  });
  const L0 = await layout(A);
  const hostHasTable = await A.evaluate(([sec, host]) => {
    try { window.__wasm.borrowDocumentHandle().getTableProperties(sec, host, 0); return true; } catch { return false; }
  }, [SEC, HOST]);
  record('준비: 표 문서(문단 14 에 표)', hostHasTable && L0.pages > 1, show(L0));

  // ① A: 빈 문단 12 첫머리부터 표 문단 바로 앞 문단 13(표 제목)의 두 글자까지 선택해 지운다 — 문단을 걸친 선택 삭제는 조각 삭제
  await caretAt(A, HOST - 2, 0);
  await A.keyboard.down('Shift');
  for (let i = 0; i < 3; i += 1) await A.keyboard.press('ArrowRight');
  await A.keyboard.up('Shift');
  await A.keyboard.press('Delete');
  await settled([A, B]);
  const L1 = await layout(A);
  // ② B: 다른 곳(구역 끝 문단)에 입력 — 남의 기록이 들어와 되돌리기가 범위 복원으로 간다
  const last = await B.evaluate((sec) => window.__wasm.getParagraphCount(sec) - 1, SEC);
  const lastLen = await B.evaluate(([sec, p]) => window.__wasm.getParagraphLength(sec, p), [SEC, last]);
  await caretAt(B, last, lastLen);
  await B.keyboard.type('B', { delay: 20 });
  await settled([A, B]);
  // ③ A: Ctrl+Z
  await exec(A, 'edit:undo');
  const st = await settled([A, B]);
  const [L2a, L2b] = await Promise.all([layout(A), layout(B)]);
  await sleep(1000);
  watcher.close();
  const restore = seen.flatMap((m) => m.entries).filter((e) => e.kind === 'state').at(-1);
  record('① 되돌리기는 범위 복원 state(잇기 종류 shift)', Boolean(restore?.range) && restore.range.relink === 'shift', JSON.stringify(restore?.range ?? null));
  const sameLayout = (l) => l.pages === L0.pages && l.host === L0.host && l.next === L0.next && l.svg0 === L0.svg0;
  record('② 되돌린 뒤 쪽 수·표 문단 위치·첫 쪽 그림이 원래대로(A·B)', sameLayout(L2a) && sameLayout(L2b),
    `원래 ${show(L0)} | 지운 뒤 ${show(L1)} | A ${show(L2a)} | B ${show(L2b)}`);
  const m = await canonMatch([A, B]);
  record('③ A·B·정본 일치, 재동기화·취소 0', m.ok && st.every((s) => s.resyncCount === 0 && s.droppedTotal === 0), `${m.detail}, 재동기화 ${st.map((s) => s.resyncCount)}, 취소 ${st.map((s) => s.droppedTotal)}`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
