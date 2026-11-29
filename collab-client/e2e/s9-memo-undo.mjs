// 9단계 확인: 남이 단 메모가 내 되돌리기·다시 하기로 지워지지 않는다(안전한 되돌리기 — 내 편집만, 남이 손댄 곳이면 막음).
// B 가 메모 일을 한 뒤 A 가 Ctrl+Z → Ctrl+Y. 메모 함수의 발자국은 메모가 든 문단이다(9단계 Q10 — 메모 넣기는 앵커 인자, 답글·
// 글 고치기·지우기는 기록 쪽이 메모 id 로 찾은 자리). 그 문단에 닿는 A 의 명령은 막히고(막힘 안내, 메모·글 그대로), 다른
// 문단의 A 의 명령은 그대로 되돌리고 다시 한다(남의 메모는 그대로). 모두 A·B·정본 일치.
//  ① A 가 친 글(한 문단) 위에 B 의 메모 — 막힘
//  ② 다른 문단에 B 의 메모 — 되돌려짐(9단계 Q10 전에는 같은 구역이라 막혔다)
//  ③ A 의 여러 문단 지우기(U3-b 조각) 뒤 합친 문단에 B 의 메모 — 막힘
//  ④ A 의 표 만들기(U3 스냅샷 범위) 뒤 그 문단 글에 B 의 메모 — 막힘
//  ⑤ 다른 문단의 B 의 메모에 B 가 답글·글 고치기 — 되돌려짐
// 같은 headless Chrome 의 탭 A·B. 서버는 이 스크립트가 띄운다(인증 없음, 저장소 없음).
//
// 준비: (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort) + WASM 빌드(pkg/)
// 실행: STUDIO_URL=http://127.0.0.1:7720 [COLLAB_PORT=8807] node collab-client/e2e/s9-memo-undo.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const puppeteer = createRequire(path.join(root, 'upstream/rhwp/rhwp-studio/package.json'))('puppeteer-core');
const { startServer } = await import(path.join(root, 'server/server.mjs'));

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const PORT = Number(process.env.COLLAB_PORT ?? 8807);
const COLLAB = `ws://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BLOCKED = '다른 사람이 이후에 고친 부분이라';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = startServer({ port: PORT, log: () => {} });
await server.ready;

async function openTab(ctx, name, room) {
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
/** 문단 글, 표 문단, 메모(작성자·글·자리) */
const view = (page) => page.evaluate(() => {
  const w = window.__wasm;
  const n = w.getParagraphCount(0);
  const paras = Array.from({ length: n }, (_, p) => w.getTextRange(0, p, 0, w.getParagraphLength(0, p)));
  const tables = [];
  for (let p = 0; p < n; p += 1) { try { w.getTableProperties(0, p, 0); tables.push(p); } catch { /* 표 없음 */ } }
  const memos = JSON.parse(w.borrowDocumentHandle().getMemoList()).map((m) => `${m.author}:${m.text}@${m.paraIndex}[${m.startCharIdx},${m.endCharIdx}]`);
  return JSON.stringify({ paras, tables, memos });
});
/** 이 탭에 막힘 안내가 새로 떴는가(안내 줄 수) */
const blockedNotices = (page) => page.evaluate((t) => [...document.querySelectorAll('[data-collab]')].filter((e) => e.children.length === 0 && e.textContent.includes(t)).length, BLOCKED);
const canonMatch = async (room, pages) => {
  const r = server.rooms.get(room);
  await r.queue;
  const canon = (await r.canonical.digest()).digest;
  const ds = await Promise.all(pages.map((p) => p.evaluate(() => window.__collab.digest())));
  return ds.every((d) => d === canon);
};
const memo = (page, para, start, end, text) => page.evaluate(([p, s, e, t]) => window.__wasm.borrowDocumentHandle().insertMemo(0, p, s, e, JSON.stringify({ author: 'B', text: t })), [para, start, end, text]);
const createTable = (page, para) => page.evaluate((p) => {
  const ih = window.__inputHandler;
  const len = window.__wasm.getParagraphLength(0, p);
  ih.executeOperation({
    kind: 'snapshot', operationType: 'createTable',
    operation: (wasm) => {
      const r = wasm.createTable(0, p, len, 2, 2);
      return r.ok ? { sectionIndex: 0, paragraphIndex: 0, charOffset: 0, parentParaIndex: r.paraIdx, controlIndex: r.controlIdx, cellIndex: 0, cellParaIndex: 0 } : null;
    },
  });
}, para);

const CASES = [
  ['① A 가 친 글 위에 B 의 메모 — 막힘', true, async (A, B) => {
    const len = await A.evaluate(() => window.__wasm.getParagraphLength(0, 0));
    await caretAt(A, 0, len);
    await A.keyboard.type(' 에이가 친 글', { delay: 10 });
    await settled([A, B]);
    await memo(B, 0, len + 1, len + 4, '친 글 위 메모');
  }],
  ['② 다른 문단에 B 의 메모 — 되돌려짐', false, async (A, B) => {
    const len = await A.evaluate(() => window.__wasm.getParagraphLength(0, 0));
    await caretAt(A, 0, len);
    await A.keyboard.type(' 에이가 친 글', { delay: 10 });
    await settled([A, B]);
    await memo(B, 2, 0, 2, '다른 문단 메모');
  }],
  ['③ A 의 여러 문단 지우기(조각) 뒤 합친 문단에 B 의 메모 — 막힘', true, async (A, B) => {
    await caretAt(A, 0, 2);
    await A.keyboard.down('Shift');
    await A.keyboard.press('ArrowDown');
    await A.keyboard.up('Shift');
    await A.keyboard.press('Delete');
    await settled([A, B]);
    await memo(B, 0, 0, 2, '합친 문단 메모');
  }],
  ['④ A 의 표 만들기(스냅샷 범위) 뒤 그 문단 글에 B 의 메모 — 막힘', true, async (A, B) => {
    await createTable(A, 1);
    await settled([A, B]);
    await memo(B, 1, 0, 2, '표 문단 메모');
  }],
  ['⑤ 다른 문단의 B 의 메모에 답글·글 고치기 — 되돌려짐', false, async (A, B) => {
    await memo(B, 2, 0, 2, '처음 메모');
    await settled([A, B]);
    const len = await A.evaluate(() => window.__wasm.getParagraphLength(0, 0));
    await caretAt(A, 0, len);
    await A.keyboard.type(' 에이가 친 글', { delay: 10 });
    await settled([A, B]);
    await B.evaluate(() => {
      const h = window.__wasm.borrowDocumentHandle();
      const id = JSON.parse(h.getMemoList())[0].id;
      h.insertMemoReply(id, JSON.stringify({ author: 'B', text: '답글' }));
      h.setMemoText(id, '고친 메모');
    });
  }],
];

const browser = await puppeteer.launch({ headless: process.env.HEADFUL !== '1', executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu', '--lang=ko-KR'] });
try {
  const ctx = await browser.createBrowserContext();
  for (const [name, expectBlocked, setup] of CASES) {
    const room = `s9mu-${Date.now().toString(36)}-${results.length}`;
    const A = await openTab(ctx, 'A', room);
    const B = await openTab(ctx, 'B', room);
    // 바탕 세 문단은 B 가 친다(A 의 되돌리기 기록에 없게)
    await caretAt(B, 0, 0);
    await B.keyboard.type('첫째 문단입니다', { delay: 5 });
    await B.keyboard.press('Enter');
    await B.keyboard.type('둘째 문단입니다', { delay: 5 });
    await B.keyboard.press('Enter');
    await B.keyboard.type('셋째 문단입니다', { delay: 5 });
    await settled([A, B]);
    await setup(A, B);
    await settled([A, B]);
    const before = await view(B);
    const n0 = await blockedNotices(A);
    await exec(A, 'edit:undo');
    await settled([A, B]);
    const n1 = await blockedNotices(A);
    const [ua, ub] = [await view(A), await view(B)];
    await exec(A, 'edit:redo');
    const st = await settled([A, B]);
    const [ra, rb] = [await view(A), await view(B)];
    const same = await canonMatch(room, [A, B]);
    const hasMemo = JSON.parse(before).memos.some((m) => m.startsWith('B:'));
    const quiet = st.every((s) => s.resyncCount === 0 && s.droppedTotal === 0);
    const memosOf = (v) => JSON.stringify(JSON.parse(v).memos);
    const ok = expectBlocked
      // 막힘: 안내, 되돌린 뒤·다시 한 뒤 문서 그대로
      ? n1 > n0 && ua === before && ub === before && ra === before && rb === before
      // 되돌려짐: 안내 없음, 되돌린 뒤 A 의 글만 빠지고(메모 그대로) 다시 한 뒤 원래대로
      : n1 === n0 && ua !== before && ua === ub && memosOf(ua) === memosOf(before) && ra === before && rb === before;
    record(name, hasMemo && ok && same && quiet,
      `막힘 안내 ${n1 - n0}, 되돌린 뒤 ${ua === before ? '그대로' : `달라짐(메모 ${memosOf(ua) === memosOf(before) ? '그대로' : '바뀜'})`}, 다시 한 뒤 ${ra === before ? '원래대로' : '다름'}, 메모 ${memosOf(rb)}, 정본 일치 ${same}`);
    await A.close();
    await B.close();
  }
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
