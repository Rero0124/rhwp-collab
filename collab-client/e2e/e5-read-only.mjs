// 8단계 E5 브라우저 확인 (docs/collab-stage8.md E5): 보기 권한(view)으로 들어온 studio 는 읽기 전용 화면이다(0002
// `setReadOnly`). 글자 입력(IME 글자 포함)·Enter·지우기·Tab·잘라내기·붙여넣기·서식 단축키·되돌리기·그림 끌어 놓기·더블클릭
// 편집 진입이 문서를 바꾸지 않고 안내만 뜨며, 편집 메뉴 항목은 비활성으로 보인다. 선택·복사·찾기·인쇄·확대는 된다.
// 다른 사람(edit)의 편집은 그대로 보인다. 화면을 우회해 문서 호출을 직접 해도 권한 문(엔진)이 막아 문서가 바뀌지 않는다.
// 양식·메모 권한은 지금 화면 그대로(읽기 전용 아님).
//
// 준비: hs256 서버 — 비밀키·토큰은 저장소 밖에서 만든다(server/token.mjs).
//   COLLAB_AUTH=hs256 COLLAB_AUTH_SECRET_FILE=<비밀키> PORT=8797 node server/server.mjs
//   + (cd upstream/rhwp/rhwp-studio && COLLAB_DEV_SERVER=http://127.0.0.1:8797 npx vite --port 7710 --strictPort)
// 실행: E5_CREATE_TOKEN=<create 토큰> COLLAB_HTTP=http://127.0.0.1:8797 STUDIO_URL=http://127.0.0.1:7710 \
//       node collab-client/e2e/e5-read-only.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const studioDir = path.resolve(here, '../../upstream/rhwp/rhwp-studio');
const puppeteer = createRequire(path.join(studioDir, 'package.json'))('puppeteer-core');

const STUDIO = process.env.STUDIO_URL ?? 'http://127.0.0.1:7700';
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HTTP = process.env.COLLAB_HTTP ?? 'http://127.0.0.1:8787';
const WS = HTTP.replace(/^http/, 'ws') + '/';
const CREATE_TOKEN = process.env.E5_CREATE_TOKEN ?? '';
const SAMPLE = path.resolve(here, '../../upstream/rhwp/samples/HWP5-nopassword-123456.hwp');
const DENIED = '보기 권한이라 문서를 고칠 수 없습니다';
/** 1×1 PNG(끌어 놓기 시험용) */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openTab(browser, room, token, name) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.errors = [];
  page.on('pageerror', (error) => { page.errors.push(error.message); console.log(`    [${name} pageerror] ${error.message}`); });
  page.on('console', (msg) => { if (msg.type() === 'error') { page.errors.push(msg.text()); console.log(`    [${name} console.error] ${msg.text()}`); } });
  page.on('dialog', async (d) => { page.errors.push(`dialog ${d.type()}: ${d.message()}`); await d.dismiss().catch(() => {}); });
  await page.goto(`${STUDIO}/?collab=${encodeURIComponent(WS)}&name=${name}#room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collab?.status().ready && window.__inputHandler, { timeout: 90_000 });
  return page;
}

const status = (page) => page.evaluate(() => window.__collab.status());
const digest = (page) => page.evaluate(() => window.__collab.digest());
/** 구역 0 앞 문단들의 글 */
const paragraphs = (page, n = 6) => page.evaluate((count) => {
  const w = window.__wasm;
  const out = [];
  for (let i = 0; i < Math.min(count, w.getParagraphCount(0)); i += 1) out.push(w.getTextRange(0, i, 0, w.getParagraphLength(0, i)));
  return out;
}, n);
const toasts = (page) => page.evaluate(() => document.getElementById('rhwp-toast-container')?.textContent ?? '');
const panelText = (page) => page.evaluate(() => document.querySelector('[data-collab="status"]')?.textContent ?? '');
const hasSelection = (page) => page.evaluate(() => window.__inputHandler.hasSelection());
/** 본문 첫 줄 근처를 눌러 캐럿을 놓는다 */
async function clickBody(page) {
  await page.bringToFront();
  const box = await page.evaluate(() => {
    const r = window.__inputHandler.caretRectFor?.({ sectionIndex: 0, paragraphIndex: 0, charOffset: 0 });
    const sc = document.querySelector('#scroll-content')?.getBoundingClientRect();
    return r && sc ? { x: sc.left + r.left + 2, y: sc.top + r.top + r.height / 2 } : null;
  });
  if (box) await page.mouse.click(box.x, box.y);
  else await page.evaluate(() => window.__inputHandler.placeCaret?.({ sectionIndex: 0, paragraphIndex: 0, charOffset: 0 }));
  await page.evaluate(() => window.__inputHandler.focus?.());
}
const press = async (page, key, mods = []) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of [...mods].reverse()) await page.keyboard.up(m);
};
/**
 * 좌표로 누른다. page.click 은 누르기 전에 화면 안으로 끌어오는데(requestAnimationFrame), 뒤에 있는 탭에서는 그 프레임이
 * 오지 않아 멈춘다 — 앞으로 가져와 상자 가운데를 누른다.
 */
async function clickAt(page, selector) {
  await page.bringToFront();
  const box = await (await page.$(selector))?.boundingBox();
  if (!box) throw new Error(`없음: ${selector}`);
  await page.mouse.click(box.x + box.width / 2, Math.max(1, box.y + box.height / 2));
}
/** 메뉴를 열어 항목들의 비활성 여부를 읽고 닫는다 */
async function menuStates(page, menu, ids) {
  await clickAt(page, `.menu-item[data-menu="${menu}"] .menu-title`);
  await sleep(200);
  const got = await page.evaluate((list) => Object.fromEntries(list.map((id) => [id, document.querySelector(`.md-item[data-cmd="${id}"]`)?.classList.contains('disabled') ?? null])), ids);
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 880);
  await sleep(100);
  return got;
}

if (!CREATE_TOKEN) { console.error('E5_CREATE_TOKEN 이 필요합니다(server/token.mjs --scope create)'); process.exit(2); }
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
const pages = [];
try {
  const res = await fetch(`${HTTP}/rooms`, { method: 'POST', headers: { authorization: `Bearer ${CREATE_TOKEN}`, 'content-type': 'application/octet-stream' }, body: readFileSync(SAMPLE) });
  const made = await res.json();
  if (res.status !== 201) throw new Error(`방 만들기 ${res.status} ${JSON.stringify(made)}`);
  const { room, invite } = made;
  const a = await openTab(browser, room, invite.edit, 'A'); pages.push(a);
  const v = await openTab(browser, room, invite.view, 'V'); pages.push(v);

  // ── 1. 켜짐 ──────────────────────────────────────────────────────────
  const sv = await v.evaluate(() => ({ ro: document.documentElement.dataset.readOnly ?? null, ta: window.__inputHandler.textarea?.readOnly === true, scope: window.__collab.status().user?.scope }));
  const sa = await a.evaluate(() => ({ ro: document.documentElement.dataset.readOnly ?? null, ta: window.__inputHandler.textarea?.readOnly === true }));
  record('1 보기 권한 탭은 읽기 전용 화면(뿌리 표지·입력 칸 readOnly), 편집 권한 탭은 아님', sv.ro === 'true' && sv.ta && sa.ro === null && !sa.ta, JSON.stringify({ sv, sa }));

  const before = await paragraphs(v);
  const sentBefore = (await status(v)).sentEntries;
  // ── 2. 글자·지우기 키 ────────────────────────────────────────────────
  await clickBody(v);
  await v.keyboard.type('xyz');
  await v.keyboard.sendCharacter('가나');
  for (const k of ['Enter', 'Backspace', 'Delete', 'Tab', ' ']) await press(v, k);
  await press(v, 'Backspace', ['Control']);
  await sleep(500);
  const afterKeys = await paragraphs(v);
  const t2 = await toasts(v);
  record('2 글자(IME 글자 포함)·Enter·지우기·Tab·공백 키: 문서 그대로, 보낸 편집 없음, 읽기 전용 안내', JSON.stringify(afterKeys) === JSON.stringify(before) && (await status(v)).sentEntries === sentBefore && t2.includes(DENIED),
    `안내 "${t2.slice(0, 40)}"`);

  // ── 3. 선택·복사(됨) / 서식·되돌리기·잘라내기·붙여넣기 단축키(막힘) ─────
  await clickBody(v);
  for (let i = 0; i < 4; i += 1) await press(v, 'ArrowRight', ['Shift']);
  const selected = await hasSelection(v);
  const copied = await v.evaluate(() => {
    const dt = new DataTransfer();
    const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
    window.__inputHandler.textarea.dispatchEvent(ev);
    return dt.getData('text/plain');
  });
  record('3 선택(Shift+화살표)과 복사가 된다', selected && copied.length > 0 && before.join('\n').includes(copied.slice(0, 2)), `복사 "${copied}"`);
  const boldBefore = await v.evaluate(() => window.__wasm.getCharPropertiesAt(0, 0, 1).bold === true);
  await press(v, 'b', ['Control']);
  await press(v, 'z', ['Control']);
  await press(v, 'x', ['Control']);
  await v.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '붙여넣기');
    window.__inputHandler.textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await v.evaluate(() => window.__inputHandler.textarea.dispatchEvent(new ClipboardEvent('cut', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true })));
  await sleep(500);
  const boldAfter = await v.evaluate(() => window.__wasm.getCharPropertiesAt(0, 0, 1).bold === true);
  record('4 진하게·되돌리기·잘라내기·붙여넣기: 문서 그대로', boldAfter === boldBefore && JSON.stringify(await paragraphs(v)) === JSON.stringify(before) && (await status(v)).sentEntries === sentBefore);

  // ── 4. 메뉴 ──────────────────────────────────────────────────────────
  await clickBody(v);
  for (let i = 0; i < 3; i += 1) await press(v, 'ArrowRight', ['Shift']);
  const edit = await menuStates(v, 'edit', ['edit:copy', 'edit:paste', 'edit:cut', 'edit:undo', 'edit:find', 'edit:find-replace']);
  const file = await menuStates(v, 'file', ['file:print', 'file:save', 'file:page-setup']);
  const editA = await menuStates(a, 'edit', ['edit:paste']);
  record('5 메뉴: 복사·찾기·인쇄·저장은 켜짐, 붙이기·잘라내기·되돌리기·찾아 바꾸기·쪽 설정은 꺼짐(편집 탭의 붙이기는 켜짐)',
    edit['edit:copy'] === false && edit['edit:find'] === false && file['file:print'] === false && file['file:save'] === false
    && edit['edit:paste'] === true && edit['edit:cut'] === true && edit['edit:undo'] === true && edit['edit:find-replace'] === true && file['file:page-setup'] === true
    && editA['edit:paste'] === false, JSON.stringify({ edit, file }));

  // ── 5. 끌어 놓기·더블클릭 ────────────────────────────────────────────
  await v.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'dot.png', { type: 'image/png' }));
    document.getElementById('scroll-container').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, PNG_1PX);
  await sleep(600);
  const dropDialog = await v.evaluate(() => [...document.querySelectorAll('.dialog-wrap')].some((w) => w.offsetParent !== null));
  const box = await v.evaluate(() => { const r = document.querySelector('#scroll-content').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 60 }; });
  await v.mouse.click(box.x, box.y, { clickCount: 2 });
  await sleep(400);
  const hf = await v.evaluate(() => window.__inputHandler.cursor.isInHeaderFooter?.() === true);
  record('6 그림 끌어 놓기는 확인 창 없이 막히고, 쪽 위 더블클릭은 머리말 편집으로 들어가지 않는다', !dropDialog && !hf && JSON.stringify(await paragraphs(v)) === JSON.stringify(before),
    JSON.stringify({ dropDialog, hf }));

  // ── 6. 찾기·인쇄·확대 ────────────────────────────────────────────────
  const word = before.join(' ').split(/\s+/).find((w) => w.length >= 2) ?? before[0].slice(0, 2);
  await clickBody(v);
  await press(v, 'f', ['Control']);
  await v.waitForSelector('.find-dialog .find-dialog-input', { visible: true, timeout: 5_000 });
  const replaceHidden = await v.evaluate(() => {
    const rows = [...document.querySelectorAll('.find-dialog .find-dialog-row')];
    return rows.filter((r) => r.style.display === 'none').length >= 1;
  });
  await v.evaluate(() => document.querySelector('.find-dialog .find-dialog-input')?.focus());
  await v.keyboard.type(word);
  await v.keyboard.press('Enter');
  await sleep(500);
  const found = await hasSelection(v);
  await v.evaluate(() => document.querySelector('.find-dialog .dialog-close')?.click());
  record('7 찾기가 된다(찾은 곳을 선택), 바꾸기 칸은 감춤', found && replaceHidden, `찾은 말 "${word}"`);
  const zoomBefore = await v.evaluate(() => document.getElementById('sb-zoom-val')?.textContent);
  await clickAt(v, '#sb-zoom-in');
  await sleep(400);
  const zoomAfter = await v.evaluate(() => document.getElementById('sb-zoom-val')?.textContent);
  record('8 확대가 된다', zoomBefore !== zoomAfter, `${zoomBefore} → ${zoomAfter}`);
  const popup = browser.waitForTarget((t) => t.opener() === v.target(), { timeout: 15_000 }).catch(() => null);
  await clickBody(v);
  await press(v, 'p', ['Control']);
  const printTarget = await popup;
  record('9 인쇄(Ctrl+P)가 미리보기 창을 연다', Boolean(printTarget));
  if (printTarget) { const p = await printTarget.page(); await p?.close().catch(() => {}); }
  await v.bringToFront();

  // ── 7. 다른 사람의 편집은 보인다 ─────────────────────────────────────
  await a.bringToFront();
  await a.evaluate(() => window.__wasm.insertText(0, 0, 0, 'A편집'));
  await a.waitForFunction(() => window.__collab.status().inflight === 0 && window.__collab.status().pending === 0, { timeout: 15_000 });
  await v.waitForFunction(() => window.__wasm.getTextRange(0, 0, 0, 3) === 'A편집', { timeout: 15_000 }).catch(() => {});
  const vText = (await paragraphs(v, 1))[0];
  record('10 편집 권한 탭의 편집이 보기 탭에 반영된다(읽기 전용은 내 입력만 막음)', vText.startsWith('A편집'), vText.slice(0, 12));

  // ── 8. 화면을 우회한 호출도 권한 문이 막는다 ─────────────────────────
  const seqBefore = (await status(a)).lastSeq;
  const bypass = await v.evaluate(() => { try { window.__wasm.insertText(0, 0, 0, '우회'); return 'ok'; } catch (e) { return String(e?.message ?? e); } });
  await sleep(1200);
  const [va, vv] = [await paragraphs(a, 1), await paragraphs(v, 1)];
  const [da, dv] = [await digest(a), await digest(v)];
  const panel = await panelText(v);
  record('11 화면을 우회한 문서 호출(insertText)은 권한 문이 막는다 — 두 탭 문서·digest 같음, 서버 seq 그대로, 보기 권한 안내',
    bypass !== 'ok' && !vv[0].includes('우회') && va[0] === vv[0] && da === dv && (await status(a)).lastSeq === seqBefore && panel.includes(DENIED),
    `호출 결과 "${bypass.slice(0, 60)}"`);

  // ── 9. 양식·메모 권한은 지금 화면 ────────────────────────────────────
  const f = await openTab(browser, room, invite.form, 'F'); pages.push(f);
  const c = await openTab(browser, room, invite.comment, 'C'); pages.push(c);
  const sf = await f.evaluate(() => ({ ro: document.documentElement.dataset.readOnly ?? null, mode: document.documentElement.dataset.editMode ?? null }));
  const sc = await c.evaluate(() => ({ ro: document.documentElement.dataset.readOnly ?? null, ta: window.__inputHandler.textarea?.readOnly === true }));
  record('12 양식 권한은 양식 모드(읽기 전용 아님), 메모 권한도 읽기 전용 아님', sf.ro === null && sf.mode === 'form' && sc.ro === null && !sc.ta, JSON.stringify({ sf, sc }));

  const st = await Promise.all(pages.map(status));
  record('13 모든 탭 재동기화 0·나감 0', st.every((s) => s.resyncCount === 0 && !s.left && !s.desynced), JSON.stringify(st.map((s) => [s.name, s.resyncCount, s.left])));
  const errors = pages.flatMap((p) => p.errors);
  record('14 콘솔 오류·브라우저 대화상자 없음', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) {
  record('시험 중 예외', false, error.stack ?? String(error));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
process.exit(failed.length ? 1 : 0);
