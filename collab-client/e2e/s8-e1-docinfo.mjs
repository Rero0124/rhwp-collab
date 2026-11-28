// 8단계 E1 브라우저 확인 (docs/collab-stage8.md E1): 덧붙인 서식 항목 번호 다시 매기기. 같은 headless Chrome 의 두 탭(A, B)이
// 지연 서버(300ms)에서 studio 명령(글머리표·번호 단추, 되돌리기·다시 하기)을 쓴다.
// ① 두 사람이 동시에 서로 다른 글머리표·번호를 만들어 켜도 양쪽이 남는다(취소·재동기화 0).
// ② A 가 글머리표를 켠 뒤 확정 전에 B 의 덧붙임이 먼저 간다 → A 가 되돌리기 → 다시 하기: A 의 문단은 A 의 글머리표, B 의 문단은
//    그대로(다시 하기가 남의 모양을 쓰지 않는다).
//
// 준비: COLLAB_DELAY_MS=300 PORT=8807 node server/server.mjs + (cd upstream/rhwp/rhwp-studio && npx vite --port 7720 --strictPort)
// 실행: STUDIO_URL=http://127.0.0.1:7720 COLLAB_URL=ws://127.0.0.1:8807 node collab-client/e2e/s8-e1-docinfo.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const studioDir = path.resolve(here, '../../upstream/rhwp/rhwp-studio');
const puppeteer = createRequire(path.join(studioDir, 'package.json'))('puppeteer-core');

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7720';
const COLLAB = process.env.COLLAB_URL ?? 'ws://127.0.0.1:8807';
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openTab(host, room, name) {
  const page = await host.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (error) => console.log(`    [${name} pageerror] ${error.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') console.log(`    [${name} console.error] ${msg.text()}`); });
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(COLLAB)}&room=${encodeURIComponent(room)}&name=${name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 90_000 });
  return page;
}
const status = (page) => page.evaluate(() => window.__collab.status());
const digest = (page) => page.evaluate(() => window.__collab.digest());
const notices = (page) => page.evaluate(() => [...document.querySelectorAll('[data-collab="undo"]')].map((e) => e.textContent));

let lastSeq = -1;
async function settle(pages, timeoutMs = 30_000) {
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
async function same(pages) {
  const st = await settle(pages);
  const ds = await Promise.all(pages.map(digest));
  return { ok: st.every((s) => !s.desynced && !s.left && s.resyncCount === 0) && ds.every((d) => d === ds[0]), st, ds };
}
async function caretAt(page, para, offset = 0) {
  await page.bringToFront();
  await page.evaluate((p, o) => {
    const ih = window.__inputHandler;
    ih.cursor.clearSelection();
    ih.cursor.moveTo({ sectionIndex: 0, paragraphIndex: p, charOffset: o });
    ih.textarea.focus();
  }, para, offset);
}
const exec = (page, id, params) => page.evaluate((id, params) => {
  const r = window.rhwpStudio.automation.execute(id, params);
  window.__inputHandler.textarea.focus();
  return r;
}, id, params);
const typeAtEnd = async (page, para, text) => {
  const len = await page.evaluate((p) => window.__wasm.getParagraphLength(0, p), para);
  await caretAt(page, para, len);
  await page.keyboard.type(text, { delay: 20 });
};
/** 문단 머리: 글머리표면 그 문자, 번호면 'N', 없으면 null */
const heads = (page, paras) => page.evaluate((ps) => ps.map((p) => {
  const w = window.__wasm;
  const pp = w.getParaPropertiesAt(0, p);
  if (pp.headType === 'Bullet') return w.getBulletList().find((b) => b.id === pp.numberingId)?.char ?? `?${pp.numberingId}`;
  if (pp.headType === 'Number') return 'N';
  return null;
}), paras);
const dropped = (st) => st.map((x) => x.droppedTotal);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
try {
  const room = `s8e1-${Date.now().toString(36)}`;
  const A = await openTab(browser, room, 'A');
  const B = await openTab(browser, room, 'B');
  const tabs = [A, B];
  for (let i = 0; i < 7; i += 1) {
    await typeAtEnd(A, i, `문단${i}`);
    if (i < 6) await A.keyboard.press('Enter');
  }
  let s = await same(tabs);
  record('준비: 문단 7 개', s.ok, `${(await A.evaluate(() => window.__wasm.getParagraphCount(0)))} 문단`);

  // ① 동시에: B 가 문단 4 에 ■ 글머리표·문단 5 에 번호, 곧바로(서버 지연 안) A 가 문단 1 에 ◆ 글머리표·문단 2 에 번호
  await caretAt(B, 4);
  await exec(B, 'format:toggle-bullet', { bulletChar: '■' });
  await caretAt(B, 5);
  await exec(B, 'format:toggle-numbering');
  await caretAt(A, 1);
  await exec(A, 'format:toggle-bullet', { bulletChar: '◆' });
  await caretAt(A, 2);
  await exec(A, 'format:toggle-numbering');
  s = await same(tabs);
  let st = await Promise.all(tabs.map(status));
  let hs = await Promise.all(tabs.map((t) => heads(t, [1, 2, 4, 5])));
  record('① 동시에 서로 다른 글머리표·번호를 켜도 양쪽이 남는다: 두 탭 일치, 취소·재동기화 0',
    s.ok && st.every((x) => x.droppedTotal === 0) && hs.every((h) => JSON.stringify(h) === JSON.stringify(['◆', 'N', '■', 'N'])),
    `머리 ${JSON.stringify(hs)}, 취소 ${dropped(st)}`);

  // ② A 가 문단 3 에 ★ 글머리표(확정 전) — 그사이 B 가 문단 6 에 ▶ 글머리표를 먼저 켠다(B 가 먼저 보냄)
  await caretAt(B, 6);
  await exec(B, 'format:toggle-bullet', { bulletChar: '▶' });
  await caretAt(A, 3);
  await exec(A, 'format:toggle-bullet', { bulletChar: '★' });
  s = await same(tabs);
  st = await Promise.all(tabs.map(status));
  hs = await Promise.all(tabs.map((t) => heads(t, [3, 6])));
  record('② 준비: A 의 ★ 확정 전에 B 의 ▶ 가 먼저 — 수렴, 취소 0',
    s.ok && st.every((x) => x.droppedTotal === 0) && hs.every((h) => JSON.stringify(h) === JSON.stringify(['★', '▶'])),
    `머리 ${JSON.stringify(hs)}, 취소 ${dropped(st)}`);
  await exec(A, 'edit:undo');
  s = await same(tabs);
  hs = await Promise.all(tabs.map((t) => heads(t, [1, 3, 4, 6])));
  record('② 되돌리기: A 의 문단 3 만 돌아가고 나머지(남의 것 포함)는 그대로',
    s.ok && hs.every((h) => JSON.stringify(h) === JSON.stringify(['◆', null, '■', '▶'])),
    `머리 ${JSON.stringify(hs)}, 알림 ${JSON.stringify(await notices(A))}`);
  await exec(A, 'edit:redo');
  s = await same(tabs);
  st = await Promise.all(tabs.map(status));
  hs = await Promise.all(tabs.map((t) => heads(t, [1, 3, 4, 6])));
  record('② 다시 하기: A 의 문단 3 은 A 의 ★(남의 ▶ 가 아님), B 의 문단은 그대로, 취소·재동기화 0',
    s.ok && st.every((x) => x.droppedTotal === 0) && hs.every((h) => JSON.stringify(h) === JSON.stringify(['◆', '★', '■', '▶'])),
    `머리 ${JSON.stringify(hs)}, 알림 ${JSON.stringify(await notices(A))}, 취소 ${dropped(st)}`);
  const left = await Promise.all(tabs.map((t) => t.evaluate(() => {
    const h = window.__wasm.borrowDocumentHandle();
    return [h.collabSnapshotCount(), h.collabUndoRecipeCount(), h.collabRenumKeepCount()];
  })));
  record('끝: 남은 스냅샷·재료·떠 둔 서식 항목 0, 재동기화 0', left.every((x) => x.every((n) => n === 0)) && st.every((x) => x.resyncCount === 0),
    `남은 것 ${JSON.stringify(left)}, 재동기화 ${st.map((x) => x.resyncCount)}`);
} catch (error) {
  record('시나리오 실행', false, error.stack ?? String(error));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
