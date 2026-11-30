// 9단계 Q8 로그에 남는 것. 서버 로그를 모아 세 설정(plain·hash·off) 모두에서 문서 내용(문서 글자·편집 글자·메모 글)과
// 토큰·키(만들기·초대 토큰, 관리 키, 웹훅 비밀)가 한 줄도 없음을 고정한다. hash 는 방 이름·sub·표시 이름을 열쇠 붙은 해시로만
// 남기고(같은 값은 같은 해시 — 운영자가 이어 볼 수 있게), off 는 남기지 않는다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { hs256Auth } from '../auth.mjs';
import { createLogIds, logHash, logIdsFromEnv } from '../log-ids.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
// 찾아볼 표지 — 로그에 나오면 안 된다
const DOC_TEXT = '문서본문표지Q8';
const OP_TEXT = '편집글자표지Q8';
const BAD_OP_TEXT = '틀린편집표지Q8';
const MEMO_TEXT = '메모글표지Q8';
const DOC = (() => { const d = wasm.HwpDocument.createEmpty(); d.createBlankDocument(); d.insertText(0, 0, 0, DOC_TEXT); const b = Buffer.from(d.exportHwp()); d.free(); return b; })();
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const ADMIN = randomBytes(32).toString('base64url');
const HOOK_SECRET = randomBytes(32).toString('base64url');
const SALT = randomBytes(16).toString('base64url');
const auth = hs256Auth(randomBytes(32).toString('base64url'));
const now = () => Math.floor(Date.now() / 1000);
const SUB = 'q8-maker-sub';
const NAME = 'Q8표시이름';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-q8-')); dirs.push(d); return d; };
const api = (server, pathname, { method = 'GET', token, body } = {}) => fetch(`http://127.0.0.1:${server.port}${pathname}`, { method, body, headers: token ? { authorization: `Bearer ${token}` } : {} });

async function client(server, room, clientId, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => { const m = JSON.parse(data.toString()); const w = waiters.shift(); if (w) w(m); else queue.push(m); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const c = {
    send: (msg) => ws.send(JSON.stringify(msg)),
    until: async (type, ms = 15_000) => {
      for (;;) {
        const m = queue.length ? queue.shift() : await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${clientId}: ${type} 없음`)), ms);
          waiters.push((x) => { clearTimeout(timer); resolve(x); });
        });
        if (m.type === type) return m;
      }
    },
  };
  c.send({ type: 'hello', room, clientId, name: clientId, engine: ENGINE_FINGERPRINT, token });
  return c;
}

/** 한 설정으로 서버를 띄워 방 만들기·편집·틀린 편집·남의 이름 메모·커서·내려받기·손실 끝점·끊기·지우기·저장 알림을 지나며 로그를 모은다 */
async function run(mode) {
  const hookGot = [];
  const hook = http.createServer((req, res) => { req.resume(); req.on('end', () => { hookGot.push(1); res.writeHead(200).end(); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const lines = [];
  const store = new LocalDocStore(tempDir());
  const server = startServer({
    port: 0, log: (m) => lines.push(String(m)), delayMs: 0, auth, adminKey: ADMIN, store, docSaveIdleMs: 30,
    webhook: { url: `http://127.0.0.1:${hook.address().port}/h`, secret: HOOK_SECRET }, logIds: { mode, salt: SALT },
  });
  await server.ready;
  const createToken = auth.issue({ sub: SUB, name: NAME, room: '*', scope: 'create', exp: now() + 600 });
  let room;
  let tokens;
  try {
    const created = await (await api(server, '/rooms', { method: 'POST', token: createToken, body: DOC })).json();
    room = created.room;
    tokens = [createToken, ...Object.values(created.invite)];
    await server.settle(room);
    const personal = auth.issue({ sub: SUB, name: NAME, room, scope: 'edit comment', exp: now() + 600 });
    tokens.push(personal);
    const a = await client(server, room, 'A', personal);
    await a.until('welcome');
    a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, OP_TEXT] }] });
    assert.equal((await a.until('ops')).seq, 1);
    a.send({ type: 'ops', base: 1, entries: [{ kind: 'op', m: 'insertMemo', a: [0, 0, 0, 1, JSON.stringify({ author: '남의이름Q8', text: MEMO_TEXT })], ctx: { memoTime: '134000000000000000' } }] });
    assert.equal((await a.until('forbidden')).reason, 'author');
    a.send({ type: 'ops', base: 1, entries: [{ kind: 'op', m: 'insertText', a: [0, 99_999, 0, BAD_OP_TEXT] }] });
    await a.until('invalid');
    a.send({ type: 'cursor', seq: 1, caret: { sec: 0, para: 0, offset: 1 } });
    await sleep(80);
    await api(server, `/rooms/${room}/document`, { token: created.invite.view });
    await api(server, `/rooms/${room}/document/content-loss`, { token: created.invite.view });
    await api(server, '/rooms/%E0%A4%A/document', { token: created.invite.view }); // 잘못된 경로
    await api(server, '/admin/disconnect', { method: 'POST', token: ADMIN, body: JSON.stringify({ sub: SUB }) });
    await sleep(80);
    await api(server, `/rooms/${room}`, { method: 'DELETE', token: ADMIN });
    await server.webhookIdle();
  } finally {
    await server.close();
    await new Promise((r) => hook.close(r));
  }
  return { lines, room, tokens, hookGot };
}

for (const mode of ['plain', 'hash', 'off']) {
  test(`${mode}: 문서 내용·토큰·키는 로그에 없다${mode === 'plain' ? '' : ', 방 이름·sub·표시 이름도 그대로는 없다'}`, async () => {
    const { lines, room, tokens, hookGot } = await run(mode);
    assert.ok(lines.length > 15, '로그가 남았다');
    assert.ok(hookGot.length >= 1, '저장 알림이 나갔다');
    const all = lines.join('\n');
    for (const secret of [DOC_TEXT, OP_TEXT, BAD_OP_TEXT, MEMO_TEXT, ADMIN, HOOK_SECRET, SALT, ...tokens]) {
      assert.ok(!all.includes(secret), `${mode}: 로그에 ${secret.length > 20 ? `${secret.slice(0, 12)}…` : secret} 가 있다`);
    }
    // 토큰의 서명 부분만 따로 떼어 나와도 안 된다
    for (const t of tokens) assert.ok(!all.includes(t.split('.').at(-1)), `${mode}: 토큰 서명이 로그에 있다`);
    const ids = createLogIds({ mode: 'hash', salt: SALT });
    if (mode === 'plain') {
      assert.ok(all.includes(room) && all.includes(SUB) && all.includes(NAME), 'plain 은 식별자를 그대로 남긴다');
    } else {
      assert.ok(!all.includes(room), `${mode}: 방 이름이 있다`);
      assert.ok(!all.includes(SUB), `${mode}: sub 가 있다`);
      assert.ok(!all.includes(NAME), `${mode}: 표시 이름이 있다`);
      assert.ok(!all.includes('남의이름Q8'), `${mode}: 메모의 작성자 이름이 있다`);
    }
    if (mode === 'hash') {
      assert.ok(all.includes(`[${ids.room(room)}]`), '방은 같은 해시로 이어진다');
      assert.ok(all.includes(`sub=${ids.sub(SUB)}`), 'sub 해시');
      assert.ok(all.includes(ids.name(NAME)), '표시 이름 해시');
      assert.equal(lines.filter((l) => l.includes(`[${ids.room(room)}]`)).length > 5, true);
    }
    if (mode === 'off') assert.ok(all.includes('[r:-]') && !/\br:[0-9a-f]{10}\b/.test(all));
  });
}

test('해시는 열쇠가 같으면 같고(다시 띄워도), 열쇠가 없으면 프로세스마다 다르다 — 운영자는 CLI 로 찾을 값의 해시를 만든다', () => {
  const a = createLogIds({ mode: 'hash', salt: SALT });
  const b = createLogIds({ mode: 'hash', salt: SALT });
  assert.equal(a.room('방1'), b.room('방1'));
  assert.equal(a.sub('u1'), logHash(Buffer.from(SALT), 'sub', 'u1'));
  assert.notEqual(a.room('x'), a.sub('x'), '종류마다 다르다');
  assert.match(a.room('방1'), /^r:[0-9a-f]{10}$/);
  assert.notEqual(createLogIds({ mode: 'hash' }).room('방1'), createLogIds({ mode: 'hash' }).room('방1'));
  assert.equal(a.path('/rooms/%EB%B0%A91/document'), `/rooms/${a.room('방1')}/document`);
  assert.equal(a.path('/admin/rooms/x/taken'), `/admin/rooms/${a.room('x')}/taken`);
  assert.equal(createLogIds({ mode: 'off' }).sub('u1'), 'u:-');
  assert.equal(createLogIds({ mode: 'plain' }).sub(undefined), '-');
  assert.throws(() => createLogIds({ mode: 'mask' }), /COLLAB_LOG_IDS/);
  assert.throws(() => createLogIds({ mode: 'hash', salt: 'short' }), /COLLAB_LOG_SALT/);
  assert.deepEqual(logIdsFromEnv({}, { profile: 'production' }).mode, 'hash', '운영 꼴 기본은 hash');
  assert.deepEqual(logIdsFromEnv({}, {}).mode, 'plain', '개발 꼴 기본은 plain');
  assert.deepEqual(logIdsFromEnv({ COLLAB_LOG_IDS: 'off' }, { profile: 'production' }).mode, 'off');
  const cli = fileURLToPath(new URL('../log-ids.mjs', import.meta.url));
  assert.equal(execFileSync(process.execPath, [cli, 'sub', 'u1'], { env: { ...process.env, COLLAB_LOG_SALT: SALT } }).toString().trim(), a.sub('u1'));
});

test('운영 꼴: COLLAB_LOG_IDS=plain 이면 받아들인 위험 경고(기본 hash 는 아님)', async () => {
  const { checkProfile } = await import('../profile.mjs');
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], roundtripMode: 'block', canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', hasRoundtripCheck: () => true };
  const warns = (o) => checkProfile({ ...base, ...o }).warnings.filter((w) => /COLLAB_LOG_IDS/.test(w));
  assert.equal(warns({ logIdsMode: 'plain' }).length, 1);
  assert.equal(warns({ logIdsMode: 'hash' }).length, 0);
  assert.equal(warns({ logIdsMode: 'off' }).length, 0);
  assert.equal(warns({ profile: 'development', logIdsMode: 'plain' }).length, 0);
});
