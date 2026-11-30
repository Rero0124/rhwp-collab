// 9단계 Q13 모든 방 토큰(room: "*")의 쓰임: 운영 꼴(hs256, COLLAB_WILDCARD_ROOM 기본 create)은 모든 방 토큰을 방 만들기
// (POST /rooms — 방을 정하지 않는 확인)에만 받고, 방을 정한 확인(hello, GET …/document, …/document/content-loss)에서는
// `room` 으로 거절한다(HTTP 403 본문에 "방마다 토큰을 만든다" hint). COLLAB_WILDCARD_ROOM=any 면 지금까지처럼 받고 운영 꼴은
// "받아들인 위험" 경고 한 줄, 개발 꼴(기본 any)은 열린 설정 줄. url 확인은 바깥 시스템이 방마다 판단하므로 해당 없다.
// server/token.mjs 는 '*' 에 입장 권한을 주면 경고한다. 정본(실제 rhwp WASM)을 켠다 — build-wasm.sh 가 먼저다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { DEFAULT_PKG } from '../canonical.mjs';
import { AuthError, WILDCARD_ROOM_HINT, authFromEnv, hs256Auth, signHs256 } from '../auth.mjs';
import { checkProfile } from '../profile.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/hwpx/blank_hwpx.hwpx', import.meta.url));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const tok = (claims = {}) => signHs256({ sub: 'u1', name: '가나', room: '*', exp: now() + 600, ...claims }, SECRET);

const servers = [];
after(async () => { for (const s of servers) await s.close(); });
async function serve(opts) {
  const lines = [];
  const s = startServer({ port: 0, log: (m) => lines.push(m), delayMs: 0, ...opts });
  servers.push(s);
  await s.ready;
  s.lines = lines;
  return s;
}
const prodOpts = (auth = hs256Auth(SECRET, { strict: true })) => ({ profile: 'production', auth, allowedOrigins: ['https://docs.example.com'], embedOrigins: ['none'] });
function hello(port, room, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', room, clientId: `c-${randomBytes(3).toString('hex')}`, name: 'P', engine: ENGINE_FINGERPRINT, token })));
    ws.once('message', (d) => { ws.close(); resolve(JSON.parse(String(d))); });
  });
}
const create = async (port, token) => {
  const res = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};
const get = async (port, p, token) => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { authorization: `Bearer ${token}` } });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: type.includes('json') ? await res.json() : (await res.arrayBuffer(), null) };
};

test('hs256Auth: strict 면 모든 방 토큰은 방 만들기에만(방을 정한 확인은 room + hint), 개발 꼴은 지금처럼, 설정으로 바꿀 수 있다', async () => {
  const strict = hs256Auth(SECRET, { strict: true });
  assert.equal(strict.wildcardRoom, 'create', '운영 꼴(strict) 기본');
  assert.deepEqual((await strict.verify(tok({ scope: 'create' }), null)).scope, ['create'], '방 만들기(room 없음)는 받는다');
  await assert.rejects(strict.verify(tok({ scope: 'view' }), 'r1'), (e) => e instanceof AuthError && e.reason === 'room' && e.hint === WILDCARD_ROOM_HINT && /방마다 토큰/.test(e.message));
  assert.deepEqual((await strict.verify(tok({ room: 'r1', scope: 'view' }), 'r1')).scope, ['view'], '방 토큰은 그대로');
  await assert.rejects(strict.verify(tok({ room: 'r1', scope: 'view' }), 'r2'), (e) => e.reason === 'room' && !e.hint, '다른 방 토큰은 지금처럼(hint 없음)');
  const dev = hs256Auth(SECRET);
  assert.equal(dev.wildcardRoom, 'any', '개발 꼴 기본');
  assert.deepEqual((await dev.verify(tok({ scope: 'view' }), 'r1')).scope, ['view']);
  assert.deepEqual((await hs256Auth(SECRET, { strict: true, wildcardRoom: 'any' }).verify(tok({ scope: 'view' }), 'r1')).scope, ['view'], '운영 꼴에서 any 로 켬');
  await assert.rejects(hs256Auth(SECRET, { wildcardRoom: 'create' }).verify(tok({ scope: 'view' }), 'r1'), (e) => e.reason === 'room', '개발 꼴에서 create 로 닫음');
  assert.throws(() => hs256Auth(SECRET, { wildcardRoom: 'all' }), /COLLAB_WILDCARD_ROOM/);
});

test('authFromEnv: COLLAB_WILDCARD_ROOM — 운영 꼴 기본 create, 개발 꼴 기본 any, 모르는 값은 시작 거절, url 은 해당 없음', () => {
  const env = (extra = {}) => ({ COLLAB_AUTH: 'hs256', COLLAB_AUTH_SECRET: SECRET, ...extra });
  assert.equal(authFromEnv(env(), { profile: 'production' }).wildcardRoom, 'create');
  assert.equal(authFromEnv(env({ COLLAB_WILDCARD_ROOM: 'any' }), { profile: 'production' }).wildcardRoom, 'any');
  assert.equal(authFromEnv(env()).wildcardRoom, 'any');
  assert.equal(authFromEnv(env({ COLLAB_WILDCARD_ROOM: 'create' })).wildcardRoom, 'create');
  assert.throws(() => authFromEnv(env({ COLLAB_WILDCARD_ROOM: 'yes' })), /COLLAB_WILDCARD_ROOM/);
  assert.throws(() => authFromEnv({ COLLAB_AUTH: 'url', COLLAB_AUTH_URL: 'http://127.0.0.1:9/x', COLLAB_WILDCARD_ROOM: 'yes' }), /COLLAB_WILDCARD_ROOM/, '값은 어느 방식에서나 확인');
  assert.equal(authFromEnv({ COLLAB_AUTH: 'url', COLLAB_AUTH_URL: 'http://127.0.0.1:9/x' }, { profile: 'production' }).wildcardRoom, undefined, 'url 확인에는 없다');
});

test('checkProfile: any 는 운영 꼴에서 받아들인 위험, 개발 꼴에서 열린 설정 — create·url 은 알리지 않는다', () => {
  const base = { profile: 'production', auth: { mode: 'hs256', strict: true, wildcardRoom: 'create' }, allowedOrigins: ['https://x.example'], roundtripMode: 'block', hasRoundtripCheck: () => true, canonical: true, pkg: DEFAULT_PKG, authRecheckSec: 300, invites: 'off', allowEncrypted: false, host: '127.0.0.1', embedOrigins: ['none'] };
  assert.deepEqual(checkProfile(base), { errors: [], warnings: [] });
  const prodAny = checkProfile({ ...base, auth: { ...base.auth, wildcardRoom: 'any' } });
  assert.deepEqual(prodAny.errors, []);
  assert.ok(prodAny.warnings.some((w) => /모든 방 토큰.*COLLAB_WILDCARD_ROOM=any/.test(w)), JSON.stringify(prodAny));
  const devAny = checkProfile({ ...base, profile: 'development', auth: { mode: 'hs256', wildcardRoom: 'any' } });
  assert.ok(devAny.warnings.includes('모든 방 토큰(room: *)으로 입장'), JSON.stringify(devAny));
  const devCreate = checkProfile({ ...base, profile: 'development', auth: { mode: 'hs256', wildcardRoom: 'create' } });
  assert.ok(!devCreate.warnings.some((w) => /모든 방 토큰/.test(w)));
  assert.ok(!checkProfile({ ...base, auth: { mode: 'url', recheck: true, strict: true } }).warnings.some((w) => /모든 방 토큰/.test(w)));
});

test('운영 꼴 서버: 모든 방 토큰으로 방은 만들지만 들어가거나 문서·잃음 보고를 받지 못한다(403 + hint), 방 토큰은 된다', async () => {
  const server = await serve(prodOpts());
  const made = await create(server.port, tok({ scope: 'create' }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const room = made.body.room;
  await server.settle(room);
  assert.deepEqual(await hello(server.port, room, tok({ scope: 'view' })), { type: 'unauthorized', reason: 'room' });
  assert.deepEqual(await hello(server.port, room, tok({ scope: 'edit view' })), { type: 'unauthorized', reason: 'room' }, 'edit 도');
  assert.ok(server.lines.some((l) => l.includes('unauthorized room') && l.includes('방마다 토큰')), '로그에 고칠 길');
  const welcome = await hello(server.port, room, tok({ room, scope: 'view' }));
  assert.equal(welcome.type, 'welcome', JSON.stringify(welcome).slice(0, 200));
  for (const p of [`/rooms/${room}/document`, `/rooms/${room}/document/content-loss`]) {
    const star = await get(server.port, p, tok({ scope: 'view' }));
    assert.equal(star.status, 403, p);
    assert.deepEqual(star.body, { error: 'unauthorized', reason: 'room', hint: WILDCARD_ROOM_HINT }, p);
    assert.equal((await get(server.port, p, tok({ room, scope: 'view' }))).status, 200, `${p} 방 토큰`);
  }
});

test('COLLAB_WILDCARD_ROOM=any 인 운영 꼴은 지금처럼 받고 경고 한 줄, 개발 꼴 기본은 지금처럼', async () => {
  const anyProd = await serve(prodOpts(hs256Auth(SECRET, { strict: true, wildcardRoom: 'any' })));
  assert.ok(anyProd.lines.some((l) => /경고\(운영 꼴\).*모든 방 토큰\(room: \*\)으로 방에 들어가고 문서를 받음/.test(l)), anyProd.lines.join('\n'));
  const room = (await create(anyProd.port, tok({ scope: 'create' }))).body.room;
  await anyProd.settle(room);
  assert.equal((await hello(anyProd.port, room, tok({ scope: 'view' }))).type, 'welcome');
  assert.equal((await get(anyProd.port, `/rooms/${room}/document`, tok({ scope: 'view' }))).status, 200);
  const dev = await serve({ auth: hs256Auth(SECRET) });
  assert.ok(dev.lines.some((l) => /경고\(개발 꼴\).*모든 방 토큰\(room: \*\)으로 입장/.test(l)), dev.lines.join('\n'));
  const devRoom = (await create(dev.port, tok({ scope: 'create' }))).body.room;
  await dev.settle(devRoom);
  assert.equal((await hello(dev.port, devRoom, tok({ scope: 'view' }))).type, 'welcome');
});

test("token.mjs: room '*' 에 입장 권한을 주면 경고(토큰은 찍는다), 만들기만이거나 방 이름이면 조용하다", () => {
  const script = fileURLToPath(new URL('../token.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, COLLAB_AUTH_SECRET: SECRET, COLLAB_AUTH_SECRET_FILE: '' }, encoding: 'utf8' });
  const star = run('--room', '*', '--scope', 'view comment');
  assert.equal(star.status, 0, star.stderr);
  assert.match(star.stdout.trim(), /^[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.match(star.stderr, /경고 — room '\*' 에 입장 권한\(view comment\).*--room <방 이름>/);
  for (const args of [['--room', '*', '--scope', 'create'], ['--room', 'r1', '--scope', 'view']]) {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '', args.join(' '));
  }
  assert.match(run('--room', '*').stderr, /입장 권한\(edit\)/, '--scope 없으면 edit 를 적는다');
});
