// 8단계 E2-b 브라우저 확인 (docs/collab-stage8.md E2-b): rhwp 관리 구역(`/RhwpLineSegTags` 표지 — rhwp 가 모델에서 쓴 구역)이
// 있는 문서에서 다른 구역의 범위 표시 state 가 거절되지 않는다. 보낸 쪽 내보내기는 편집하지 않은 관리 구역의 칸 줄을 지금
// 메트릭으로 다시 재고(업스트림 #9566 과 같은 뿌리), 정본(Node)의 확인도 그 구역을 같게 다시 재어야 한다. 그 다시 재기가 글꼴
// 환경과 무관한지 보려고 보내는 쪽을 서로 다른 브라우저 엔진으로 섞는다(Chromium·WebKit·Firefox).
//
// 문서: multi-table-001(업스트림 샘플, 읽기만)의 구역 0 을 문단 16 에서 나눠 rhwp 로 저장한 것(Node 에서 만들어 파일로 방을
// 만든다 — 저장소에 두지 않는다). 두 구역 모두 표지가 있고 한/글이 저장한 칸 줄 값이 남아 있다. E2-b (2′) 부터 공동편집 빌드는
// 관리 줄 캐시를 꺼 두어 표지가 있어도 관리 구역이 생기지 않는다 — 모든 탭의 관리 구역 수가 0 인지도 본다. 고치기 전(E2-b 이전)
// 에는 구역 0 덧말이 거절되어 보낸 탭만 재동기화됐다(§기록 E2-b).
// 순서: A(Chromium) 구역 1 덧말 → B(WebKit) 구역 0 덧말 → C(Firefox) 구역 1 덧말 → A 구역 0 덧말. 매번 모든 탭 digest 일치,
// 재동기화 0, 보낸 쪽이 자기 범위 표시를 붙였고(stateHints.hinted), 처음부터 붙어 있던 관찰자가 받은 방송의 state 4 개 모두
// 범위 표시가 있다(서버가 받아 기록했다). 각 탭과 Node 의 dpi 도 적는다.
//
// 준비: COLLAB_DELAY_MS=300 PORT=8788 node server/server.mjs + (cd upstream/rhwp/rhwp-studio && npx vite) (7700) + WASM 빌드(pkg/)
// 실행: PLAYWRIGHT_CORE=<playwright-core 경로> [E2B_BROWSERS=chromium,webkit,firefox] node collab-client/e2e/e2b-managed-section.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const { WebSocket } = createRequire(path.join(root, 'server/package.json'))('ws');
const { loadWasm } = await import(path.join(root, 'collab-client/test/support/harness.mjs'));
const { ENGINE_FINGERPRINT } = await import(path.join(root, 'collab-client/src/engine/catalog.ts'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7700';
const COLLAB = process.env.COLLAB_URL ?? 'ws://127.0.0.1:8788';
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SPECS = (process.env.E2B_BROWSERS ?? 'chromium,webkit,firefox').split(',').map((s) => s.trim()).filter(Boolean);

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 문서: 구역을 나눠 rhwp 로 저장 → 파일로 방 만들기 ──
const wasm = await loadWasm();
const seedDoc = new wasm.HwpDocument(readFileSync(path.join(root, 'upstream/rhwp/samples/multi-table-001.hwp')));
seedDoc.splitSection(0, 16, 0);
const docBytes = gunzipSync(Buffer.from(seedDoc.collabExportState()));
seedDoc.free();
const nodeDoc = new wasm.HwpDocument(docBytes);
const nodeDpi = nodeDoc.getDpi();
const sections = nodeDoc.getSectionCount();
nodeDoc.free();
const made = await fetch(`${COLLAB.replace(/^ws/, 'http')}/rooms`, { method: 'POST', body: docBytes });
const room = (await made.json()).room;

function launch(spec) {
  if (spec === 'chromium') return pw.chromium.launch({ executablePath: CHROME, headless: true });
  if (spec === 'webkit') return pw.webkit.launch({ headless: true });
  if (spec === 'firefox') return pw.firefox.launch({ headless: true });
  throw new Error(`모르는 브라우저: ${spec}`);
}

async function openTab(browser, name) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('pageerror', (error) => console.log(`    [${name} pageerror] ${error.message}`));
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}&room=${encodeURIComponent(room)}&name=${name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, null, { timeout: 120_000 });
  page.tabName = name;
  return page;
}
const status = (page) => page.evaluate(() => window.__collab.status());
const digest = (page) => page.evaluate(() => window.__collab.digest());

let lastSeq = -1;
async function settle(pages, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  await sleep(400);
  while (Date.now() < deadline) {
    last = await Promise.all(pages.map(status));
    if (last.some((s) => s.desynced || s.left)) return last;
    const seqs = new Set(last.map((s) => s.lastSeq));
    if (seqs.size === 1 && last[0].lastSeq > lastSeq && last.every((s) => !s.inflight && !s.pending && !s.resyncing && s.digestSentSeq === s.lastSeq)) {
      await sleep(700);
      last = await Promise.all(pages.map(status));
      lastSeq = last[0].lastSeq;
      return last;
    }
    await sleep(100);
  }
  return last;
}
/** 덧말 넣기(구역 sec 의 첫 글 문단 맨 앞) — 문서 핸들로 부르면 공동편집 엔진이 state 로 기록한다 */
const ruby = (page, sec) => page.evaluate((s) => {
  const h = window.__wasm.borrowDocumentHandle();
  let p = 0;
  while (p < h.getParagraphCount(s) - 1 && h.getParagraphLength(s, p) <= 2) p += 1;
  h.insertRuby(s, p, 0, JSON.stringify({ mainText: '漢', rubyText: '한', below: false, styleId: null }));
  return p;
}, sec);

const browsers = [];
try {
  const tabs = [];
  for (const [i, spec] of SPECS.entries()) {
    const b = await launch(spec);
    browsers.push(b);
    const page = await openTab(b, String.fromCharCode(65 + i));
    page.engine = spec;
    tabs.push(page);
  }
  let st = await settle(tabs);
  const dpis = await Promise.all(tabs.map((t) => t.evaluate(() => window.__wasm.borrowDocumentHandle().getDpi())));
  record('준비: 두 구역 문서 방, 모든 탭 같은 문서', sections === 2 && st.every((s) => s.ready && !s.desynced),
    `구역 ${sections}, dpi Node ${nodeDpi} / ${tabs.map((t, i) => `${t.engine} ${dpis[i]}`).join(', ')}`);

  // 관찰자(원시 클라이언트): 서버가 방송한 묶음을 모은다 — 받아 기록한 state 가 범위 표시를 단 채인지 본다(state 는 새 기준점이
  // 되어 기록에서 빠지므로 늦은 참여자로는 볼 수 없다)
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

  const managed = await Promise.all(tabs.map((t) => t.evaluate(() => window.__wasm.borrowDocumentHandle().collabManagedSectionCount())));
  record('E2-b (2′): 표지가 든 방 문서에서도 모든 탭의 관리 구역 수 0(첫 렌더부터)', managed.every((n) => n === 0), `관리 구역 ${managed.join('/')}`);

  const steps = [[0, 1], [1, 0], [2, 1], [0, 0]].map(([t, sec]) => [tabs[t % tabs.length], sec]);
  for (const [k, [page, sec]] of steps.entries()) {
    const before = (await status(page)).stateHints.hinted;
    const p = await ruby(page, sec);
    st = await settle(tabs);
    const ds = await Promise.all(tabs.map(digest));
    const hinted = (await status(page)).stateHints.hinted - before;
    record(`${k + 1}. ${page.tabName}(${page.engine}) 구역 ${sec} 문단 ${p} 덧말: 범위 표시를 붙여 보냄, 모든 탭 일치, 재동기화 0`,
      hinted === 1 && ds.every((d) => d === ds[0]) && st.every((s) => s.resyncCount === 0 && !s.desynced && s.droppedTotal === 0),
      `표시 ${hinted}, digest ${ds.map((d) => d.slice(0, 8)).join(' ')}, 재동기화 ${st.map((s) => s.resyncCount).join('/')}, 취소 ${st.map((s) => s.droppedTotal).join('/')}`);
  }

  await sleep(1000);
  watcher.close();
  const states = seen.flatMap((m) => m.entries).filter((e) => e.kind === 'state');
  record('서버가 받은 기록: 덧말 state 4 개 모두 범위 표시를 단 채 방송', states.length === steps.length && states.every((e) => e.range),
    `state ${states.length}, 범위 ${states.map((e) => (e.range ? `구역${e.range.section}` : '없음')).join(' ')}`);
} finally {
  for (const b of browsers) await b.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
