// 12단계 브라우저 확인: 표 칸 글이 칸 안에서 줄을 바꾸면 다른 참여자 화면의 표도 바뀐다.
//
// studio 는 표 칸 입력을 `*TextInCellDeferredPagination` 으로 해 쪽 나누기를 미루고, 잠잠해지면 자기 InputHandler 가 몰아서
// 끝낸다. 받는 쪽은 같은 op 를 원격 반영으로 적용하므로 InputHandler 의 미룸 표시가 서지 않아, 고치기 전에는 아무도 끝내지 않았다
// — 받는 쪽 표의 행 높이·뒤 문단 위치가 옛 그대로였다. 보내는 쪽도 남의 묶음을 받아 되감고 다시 얹으면(`collabFast=0` 으로 되감기
// 길을 강제) 같은 일이 생겼다. 서버 정본은 쪽 나누기를 끝내지 않은 채 내보내 저장본에 옛 표 크기가 실렸다. ③ 은 둘이 같은 표의
// 다른 칸에 동시에 치는 경우(받는 쪽 InputHandler 도 자기 미룸·재개형 작업을 돌리고 있다)가 서로 깨지지 않는지 본다.
//
// 판정은 숫자로: 탭마다 표 상자 높이·행 높이·표 다음 문단의 캐럿 y·쪽 수를 재고, 그 자리에서 쪽 나누기를 끝낸 뒤(flushDeferredPagination)
// 다시 잰 값과 같은지(= 화면 배치가 끝낸 배치인지), 두 탭이 같은지 본다. 정본은 내보낸 HWPX 의 표 크기(hp:sz height)를 쪽 나누기를
// 끝낸 탭의 것과 견준다.
//
// 문서: server/demo/samples/school-duties.hwpx(이 저장소가 만든 견본) — 구역 0 문단 6 에 6행 4열 표.
// 서버는 이 스크립트가 띄운다(①·③은 지연 300ms, ②는 1000ms — COLLAB_PORT 와 그 다음 포트, 저장소는 OS 임시 폴더). 같은 headless
// Chrome 의 탭들.
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7720 [COLLAB_PORT=8812] node collab-client/e2e/s12-cell-wrap.mjs
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));
const { LocalDocStore } = await import(path.join(root, 'server/doc-store.mjs'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8812);
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SAMPLE = path.join(root, 'server/demo/samples/school-duties.hwpx');
/** 표: 구역 0 문단 6 의 첫 개체. 칸 5 = 2행 2열, 칸 9 = 3행 2열(좁은 칸) */
const [SEC, HOST, CTRL, CELL, CELL2] = [0, 6, 0, 5, 9];
/** 칸 폭(약 113px)에서 여러 줄로 감기는 글 */
const WRAP_TEXT = 'cell text that wraps across several lines';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-s12-cell-wrap-'));
/** ① 받는 쪽은 보통 지연, ② 보내는 쪽 되감기는 남의 묶음이 내 쪽 나누기가 끝난 뒤에 오도록 긴 지연 */
const servers = [300, 1000].map((delayMs, i) => startServer({ port: PORT + i, log: () => {}, delayMs, store: new LocalDocStore(path.join(work, `store-${i}`)) }));
await Promise.all(servers.map((s) => s.ready));
const newRoom = async (server) => ({ server, room: (await (await fetch(`http://127.0.0.1:${server.port}/rooms`, { method: 'POST', body: readFileSync(SAMPLE) })).json()).room });

async function openTab(ctx, { server, room }, name, extra = '') {
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => console.log(`    [${name} pageerror] ${e.message}`));
  const collab = `ws://127.0.0.1:${server.port}`;
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(collab)}&room=${encodeURIComponent(room)}&name=${name}${extra}`, { waitUntil: 'domcontentloaded' });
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
  const out = await Promise.all(pages.map((p) => waitFor(p, (s) => s.lastSeq === seq && !s.inflight && !s.pending && s.digestSentSeq === s.lastSeq)));
  // 원격 반영 뒤 미룬 쪽 나누기는 잠잠할 때 끝난다 — 그 여유
  await sleep(1500);
  return out;
};
async function caretInCell(page, offset, cell = CELL) {
  await page.bringToFront();
  await page.evaluate(([sec, host, ctrl, cell, o]) => {
    const ih = window.__inputHandler;
    ih.cursor.clearSelection();
    ih.cursor.moveTo({ sectionIndex: sec, paragraphIndex: 0, charOffset: o, parentParaIndex: host, controlIndex: ctrl, cellIndex: cell, cellParaIndex: 0 });
    ih.textarea.focus();
  }, [SEC, HOST, CTRL, cell, offset]);
}
const cellText = (page, cell) => page.evaluate(([sec, host, ctrl, c]) => {
  const h = window.__wasm.borrowDocumentHandle();
  return h.getTextInCell(sec, host, ctrl, c, 0, 0, h.getCellParagraphLength(sec, host, ctrl, c, 0));
}, [SEC, HOST, CTRL, cell]);
async function caretAt(page, para, offset) {
  await page.bringToFront();
  await page.evaluate(([p, o]) => {
    const ih = window.__inputHandler;
    ih.cursor.clearSelection();
    ih.cursor.moveTo({ sectionIndex: 0, paragraphIndex: p, charOffset: o });
    ih.textarea.focus();
  }, [para, offset]);
}
/**
 * 지금 화면 배치(표 상자 높이·행 높이·표 다음 문단 캐럿 y·쪽 수·칸 글)와, 그 자리에서 쪽 나누기를 끝낸 뒤의 배치.
 * `settle` 이 false 면 끝내지 않고 지금 것만.
 */
const layout = (page, settle = true) => page.evaluate(([sec, host, ctrl, cell, doSettle]) => {
  const h = window.__wasm.borrowDocumentHandle();
  const measure = () => {
    const box = JSON.parse(h.getTableBBox(sec, host, ctrl));
    const rows = {};
    for (const c of JSON.parse(h.getTableCellBboxes(sec, host, ctrl))) rows[c.row] = Math.max(rows[c.row] ?? 0, c.h);
    let next = null;
    try { next = JSON.parse(h.getCursorRect(sec, host + 1, 0)).y; } catch { /* 글자 자리가 아님 */ }
    return {
      table: Number(box.height.toFixed(1)), rows: Object.values(rows).map((v) => Number(v.toFixed(1))),
      next: next === null ? null : Number(next.toFixed(1)), pages: h.pageCount(),
      text: h.getTextInCell(sec, host, ctrl, cell, 0, 0, h.getCellParagraphLength(sec, host, ctrl, cell, 0)),
    };
  };
  const now = measure();
  if (!doSettle) return { now };
  h.flushDeferredPagination();
  return { now, settled: measure() };
}, [SEC, HOST, CTRL, CELL, settle]);
const same = (a, b) => a.table === b.table && a.next === b.next && a.pages === b.pages && a.rows.join() === b.rows.join();
const show = (m) => `표 ${m.table} 행 [${m.rows.join(',')}] 다음 문단 y ${m.next} 쪽 ${m.pages}`;
/** HWPX 바이트(gzip 감싼 결과 전송 형식)에서 첫 표의 저장 크기(hp:sz height, HWPUNIT) */
const storedTableHeight = (gz) => {
  const file = path.join(work, `x-${Date.now()}-${Math.random().toString(36).slice(2)}.hwpx`);
  writeFileSync(file, gunzipSync(gz));
  const xml = execFileSync('unzip', ['-p', file, 'Contents/section0.xml'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const tbl = xml.indexOf('<hp:tbl');
  const m = tbl >= 0 ? /<hp:sz\b[^>]*\bheight="(\d+)"/.exec(xml.slice(tbl)) : null;
  return m ? Number(m[1]) : null;
};
const tabExport = async (page) => Buffer.from(await page.evaluate(() => Array.from(window.__wasm.borrowDocumentHandle().collabExportState())));
const canonMatch = async ({ server, room }, pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return { ok: ds.every((d) => d === canon), detail: `정본 ${canon.slice(0, 10)} 탭 ${ds.map((d) => d.slice(0, 10)).join(' ')}` };
};

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();

  // ── ① 받는 쪽: A 가 칸에 글을 쳐 줄이 바뀌면 B 의 표도 바뀐다 ─────────────────────────
  {
    const room = await newRoom(servers[0]);
    const A = await openTab(ctx, room, 'A');
    const B = await openTab(ctx, room, 'B');
    await settled([A, B]);
    const L0 = (await layout(B, false)).now;
    await caretInCell(A, 0);
    await A.keyboard.type(WRAP_TEXT, { delay: 30 });
    const st = await settled([A, B]);
    const [a, b] = await Promise.all([layout(A, false), layout(B, false)]);
    record('① 준비: A 가 친 글이 칸에 들어가 표가 커짐(A)', a.now.text === WRAP_TEXT && a.now.table > L0.table, `처음 ${show(L0)} | A ${show(a.now)} 칸 "${a.now.text}"`);
    record('① B 의 표가 A 와 같은 배치(행 높이·표 높이·뒤 문단 위치)', b.now.text === WRAP_TEXT && same(a.now, b.now), `A ${show(a.now)} | B ${show(b.now)}`);
    const [aS, bS] = await Promise.all([layout(A), layout(B)]);
    record('① B 의 화면 배치가 쪽 나누기를 끝낸 배치와 같음', same(bS.now, bS.settled), `지금 ${show(bS.now)} | 끝낸 뒤 ${show(bS.settled)}`);
    record('① A 의 화면 배치도 끝낸 배치와 같음', same(aS.now, aS.settled), `지금 ${show(aS.now)} | 끝낸 뒤 ${show(aS.settled)}`);
    const m = await canonMatch(room, [A, B]);
    record('① A·B·정본 digest 일치, 재동기화·취소 0', m.ok && st.every((s) => s.resyncCount === 0 && s.droppedTotal === 0), `${m.detail}, 재동기화 ${st.map((s) => s.resyncCount)}, 취소 ${st.map((s) => s.droppedTotal)}`);
    // 정본이 내보낸 결과(저장본·세대 전환 기준점)의 표 크기 = 쪽 나누기를 끝낸 탭의 표 크기
    const r = room.server.rooms.get(room.room);
    await r.queue;
    const ex = await r.canonical.export();
    const canonHeight = storedTableHeight(Buffer.from(ex.data, 'base64'));
    const tabHeight = storedTableHeight(await tabExport(A));
    record('① 정본이 내보낸 표 크기 = 쪽 나누기를 끝낸 탭의 표 크기', canonHeight !== null && canonHeight === tabHeight, `정본 hp:sz height ${canonHeight}, A ${tabHeight}`);
    await A.close();
    await B.close();
  }

  // ── ② 보내는 쪽 되감기: 쪽 나누기를 끝낸 뒤 남의 묶음이 와 내 미확정을 다시 얹어도 내 표가 맞다 ─────────────
  {
    const room = await newRoom(servers[1]);
    // A 는 언제나 되감는다(빠른 경로를 끈다) — 미확정을 스냅샷에서 다시 얹는 길
    const A = await openTab(ctx, room, 'A', '&collabFast=0');
    const B = await openTab(ctx, room, 'B');
    await settled([A, B]);
    const L0 = (await layout(A, false)).now;
    // B 가 본문 끝에 한 글자를 먼저 보내고 곧 A 가 칸에 친다. 서버 지연(1000ms) 동안 A 의 InputHandler 는 쪽 나누기를 끝내고,
    // A 는 자기 묶음이 모두 확정되기 전에 B 의 묶음을 받아 되감고 자기 미확정(칸 글 전부)을 다시 얹는다.
    const lastPara = await B.evaluate(() => window.__wasm.getParagraphCount(0) - 1);
    const lastLen = await B.evaluate((p) => window.__wasm.getParagraphLength(0, p), lastPara);
    await caretAt(B, lastPara, lastLen);
    await B.keyboard.type('B', { delay: 0 });
    await caretInCell(A, 0);
    await A.keyboard.type(WRAP_TEXT, { delay: 0 });
    const beforeRemote = await layout(A, false);
    await sleep(300);
    const flushedBeforeRemote = await layout(A, false);
    const st = await settled([A, B]);
    const [aS, bS] = await Promise.all([layout(A), layout(B)]);
    record('② 준비: A 의 글이 칸에, A 가 쪽 나누기를 끝낸 뒤 B 의 묶음을 받아 되감음', aS.now.text === WRAP_TEXT && st[0].fast.slow > 0 && flushedBeforeRemote.now.table > L0.table,
      `A 되감기 ${st[0].fast.slow}회, 칸 "${aS.now.text}", 처음 ${show(L0)} | 친 직후 ${show(beforeRemote.now)} | 받기 전 ${show(flushedBeforeRemote.now)}`);
    record('② A(되감은 쪽)의 화면 배치가 쪽 나누기를 끝낸 배치와 같음', same(aS.now, aS.settled), `지금 ${show(aS.now)} | 끝낸 뒤 ${show(aS.settled)}`);
    record('② B 의 화면 배치도 끝낸 배치와 같음, A 와 같음', same(bS.now, bS.settled) && same(aS.settled, bS.settled), `B 지금 ${show(bS.now)} | B 끝낸 뒤 ${show(bS.settled)}`);
    const m = await canonMatch(room, [A, B]);
    record('② A·B·정본 digest 일치, 재동기화 0', m.ok && st.every((s) => s.resyncCount === 0), `${m.detail}, 재동기화 ${st.map((s) => s.resyncCount)}, 취소 ${st.map((s) => s.droppedTotal)}`);
    await A.close();
    await B.close();
  }

  // ── ③ 둘이 같은 표의 다른 칸에 동시에 친다: 받는 쪽도 자기 칸 입력의 미룸(InputHandler 의 idle·재개형 작업)이 돌고 있다 ──────
  {
    const room = await newRoom(servers[0]);
    const A = await openTab(ctx, room, 'A');
    const B = await openTab(ctx, room, 'B');
    await settled([A, B]);
    const L0 = (await layout(A, false)).now;
    await caretInCell(A, 0, CELL);
    await caretInCell(B, 0, CELL2);
    const textA = `${WRAP_TEXT} from A`;
    const textB = `${WRAP_TEXT} from B`;
    await Promise.all([A.keyboard.type(textA, { delay: 40 }), B.keyboard.type(textB, { delay: 55 })]);
    const st = await settled([A, B]);
    const [aS, bS] = await Promise.all([layout(A), layout(B)]);
    const texts = await Promise.all([A, B].flatMap((p) => [cellText(p, CELL), cellText(p, CELL2)]));
    record('③ 준비: 두 칸에 각자 친 글이 양쪽에 같게', texts.join('|') === [textA, textB, textA, textB].join('|') && aS.now.table > L0.table, `A [${texts.slice(0, 2).join(' / ')}] B [${texts.slice(2).join(' / ')}]`);
    record('③ A·B 의 화면 배치가 쪽 나누기를 끝낸 배치와 같고 서로 같음', same(aS.now, aS.settled) && same(bS.now, bS.settled) && same(aS.settled, bS.settled),
      `A 지금 ${show(aS.now)} | B 지금 ${show(bS.now)} | 끝낸 뒤 ${show(aS.settled)}`);
    const m = await canonMatch(room, [A, B]);
    record('③ A·B·정본 digest 일치, 재동기화·취소 0', m.ok && st.every((s) => s.resyncCount === 0 && s.droppedTotal === 0), `${m.detail}, 재동기화 ${st.map((s) => s.resyncCount)}, 취소 ${st.map((s) => s.droppedTotal)}, 끝냄 ${st.map((s) => s.layout?.flushes)}`);
  }
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await Promise.all(servers.map((s) => s.close()));
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
