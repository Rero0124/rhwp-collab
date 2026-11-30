// 10단계 R9 편집기에서 시작한 방: 편집기가 올리는 것은 rhwp 가 이미 다시 쓴 바이트라 원본에만 있던 것을 견줄 수 없다.
// COLLAB_EDITOR_START=off(운영 꼴 기본)면 그 표시(X-Collab-Start: editor)가 붙은 POST /rooms 는 422 editor-start, 인증을 끈 서버의
// hello 도 없는 방에는 no-room(인증을 켠 서버처럼 방은 POST /rooms 로만 생긴다). 표시 없이 올린 파일(편집기의 "공동편집 시작"이
// 올리는 연 원본 포함)은 업로드와 같이 받는다. /healthz 가 그 설정을 알리고, 운영 꼴에서 on 을 고르면 받아들인 위험 경고.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { hs256Auth } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';
import { LocalDocStore } from '../doc-store.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-r9-')); dirs.push(d); return d; };
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const auth = hs256Auth(randomBytes(32).toString('base64url'), { strict: true });
const now = () => Math.floor(Date.now() / 1000);

async function withServer(opts, fn) {
  const lines = [];
  const server = startServer({ port: 0, delayMs: 0, log: (m) => lines.push(String(m)), roundtripMode: 'off', ...opts });
  await server.ready;
  try { return await fn(server, lines); } finally { await server.close(); }
}
const post = (port, headers = {}) => fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: RAW, headers });
const createHeader = () => ({ authorization: `Bearer ${auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 })}` });
/** hello 를 보내고 첫 메시지 */
async function hello(port, room) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const first = new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
  ws.send(JSON.stringify({ type: 'hello', room, clientId: randomBytes(6).toString('hex'), name: '시험', engine: ENGINE_FINGERPRINT }));
  const msg = await first;
  ws.close();
  return msg;
}

test('checkProfile: 운영 꼴 기본(off)은 경고 없음, on 을 고르면 받아들인 위험 줄, 개발 꼴은 알리지 않음', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true }, allowedOrigins: ['https://x.example'], roundtripMode: 'block', canonical: true, pkg: '', authRecheckSec: 60, invites: 'off', allowEncrypted: false, host: '0.0.0.0', embedOrigins: ['none'], hasRoundtripCheck: () => true };
  assert.deepEqual(checkProfile(base).warnings, [], '주지 않으면 운영 꼴 기본 off');
  assert.deepEqual(checkProfile({ ...base, editorStart: 'off' }).warnings, []);
  const on = checkProfile({ ...base, editorStart: 'on' }).warnings;
  assert.equal(on.length, 1, JSON.stringify(on));
  assert.match(on[0], /COLLAB_EDITOR_START=on/);
  const dev = checkProfile({ ...base, profile: 'development', editorStart: 'on' }).warnings;
  assert.ok(!dev.some((l) => l.includes('COLLAB_EDITOR_START')), JSON.stringify(dev));
});

test('/healthz 의 editorStart: 개발 꼴 기본 on, 운영 꼴 기본 off, 설정을 따른다 / 모르는 값은 시작 거절', async () => {
  const health = async (server) => (await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json()).editorStart;
  await withServer({ canonical: false }, async (server) => { assert.equal(await health(server), 'on'); });
  await withServer({ canonical: false, editorStart: 'off' }, async (server) => { assert.equal(await health(server), 'off'); });
  await withServer({ profile: 'production', auth, allowedOrigins: ['https://x.example'], embedOrigins: ['none'] }, async (server, lines) => {
    assert.equal(await health(server), 'off');
    assert.ok(!lines.some((l) => l.includes('COLLAB_EDITOR_START')), lines.join('\n'));
  });
  await withServer({ profile: 'production', auth, allowedOrigins: ['https://x.example'], embedOrigins: ['none'], editorStart: 'on' }, async (server, lines) => {
    assert.equal(await health(server), 'on');
    assert.ok(lines.some((l) => l.startsWith('경고(운영 꼴)') && l.includes('COLLAB_EDITOR_START=on')), lines.join('\n'));
  });
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, editorStart: 'maybe' }), /COLLAB_EDITOR_START/);
});

test('POST /rooms: off 면 편집기 표시가 붙은 요청은 422 editor-start(토큰을 확인한 뒤), 표시 없는 파일은 그대로 / on 이면 받고 로그에 남긴다', async () => {
  await withServer({ auth, editorStart: 'off' }, async (server, lines) => {
    const refused = await post(server.port, { ...createHeader(), 'x-collab-start': 'editor' });
    const body = await refused.json();
    assert.equal(refused.status, 422, JSON.stringify(body));
    assert.equal(body.error, 'editor-start');
    // 토큰이 없으면 먼저 401 — 설정을 떠보지 못한다
    assert.equal((await post(server.port, { 'x-collab-start': 'editor' })).status, 401);
    const plain = await post(server.port, createHeader());
    assert.equal(plain.status, 201, '표시 없이 올린 파일(연 원본)은 업로드와 같다');
    assert.ok(!lines.some((l) => l.includes('편집기에서 시작')));
  });
  await withServer({ auth, editorStart: 'on' }, async (server, lines) => {
    const res = await post(server.port, { ...createHeader(), 'X-Collab-Start': 'Editor' });
    assert.equal(res.status, 201);
    assert.ok(lines.some((l) => l.includes('편집기에서 시작(다시 쓴 바이트라 원본 대조 없음)')), lines.join('\n'));
  });
});

test('인증을 끈 서버: off 면 없는 방의 hello 는 no-room(첫 참여자의 기준점으로 방을 만들지 않음), 저장소에 있는 방은 들어간다 / on 이면 지금처럼 base 담당', async () => {
  const dataDir = tempDir();
  const store = new LocalDocStore(dataDir);
  let made;
  await withServer({ editorStart: 'off', store }, async (server) => {
    const first = await hello(server.port, 'never-made');
    assert.equal(first.type, 'unauthorized', JSON.stringify(first));
    assert.equal(first.reason, 'no-room');
    assert.equal(server.rooms.has('never-made'), false, '방을 열지 않는다');
    made = (await (await post(server.port)).json()).room;
  });
  // 다시 띄운 뒤(메모리에 없고 저장소에만 있는 방)도 들어간다
  await withServer({ editorStart: 'off', store }, async (server) => {
    const msg = await hello(server.port, made);
    assert.equal(msg.type, 'welcome', JSON.stringify(msg).slice(0, 200));
    assert.ok(typeof msg.base === 'string' && msg.base.length > 0);
  });
  await withServer({ canonical: false }, async (server) => {
    const msg = await hello(server.port, 'fresh-room');
    assert.equal(msg.type, 'welcome');
    assert.equal(msg.base, null, 'on(개발 꼴 기본): 첫 참여자가 base 담당');
  });
});
