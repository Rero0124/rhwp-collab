// 10단계 R4 관리 API 로 끊은 사람: POST /admin/disconnect 가 sub 를 끊으면, 그 토큰이 통과하는 마지막 시각(exp + 허용 오차)까지
// 같은 sub 는 hello·HTTP 확인에서 revoked 로 거절된다(같은 토큰도, 같은 sub 의 다른 토큰도). room 을 주면 그 방에서만. 끊은
// 연결이 없으면 until 을 줄 때만 거둔다. 그 시각이 지나면 다시 들어온다. 메모리 목록이다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { hs256Auth } from '../auth.mjs';
import { ENGINE_FINGERPRINT } from '../../collab-client/src/engine/catalog.ts';

const RAW = readFileSync(new URL('../../upstream/rhwp/samples/biz_plan.hwp', import.meta.url));
// 시험 안에서만 쓰는 무작위 키(저장소에 남지 않는다)
const SECRET = randomBytes(32).toString('base64url');
const ADMIN = randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
after(async () => { for (const s of servers) await s.close(); });

async function serve(authOpts = {}) {
  const auth = hs256Auth(SECRET, authOpts);
  const s = startServer({ port: 0, log: () => {}, delayMs: 0, auth, adminKey: ADMIN, roundtripMode: 'off' });
  servers.push(s);
  await s.ready;
  const base = `http://127.0.0.1:${s.port}`;
  const create = auth.issue({ sub: 'svc', room: '*', scope: 'create', exp: now() + 600 });
  const makeRoom = async () => (await (await fetch(`${base}/rooms`, { method: 'POST', body: RAW, headers: { authorization: `Bearer ${create}` } })).json()).room;
  return { s, auth, base, makeRoom };
}
/** hello 를 보내고 첫 메시지와 연결 */
async function join(base, room, token) {
  const ws = new WebSocket(base.replace('http', 'ws'));
  const msgs = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'hello', room, clientId: randomBytes(6).toString('hex'), name: '시험', token, engine: ENGINE_FINGERPRINT }));
  const deadline = Date.now() + 5000;
  while (!msgs.length && Date.now() < deadline) await sleep(20);
  return { ws, first: msgs[0], msgs };
}
const disconnect = async (base, body) => {
  const res = await fetch(`${base}/admin/disconnect`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const getDoc = (base, room, token) => fetch(`${base}/rooms/${encodeURIComponent(room)}/document`, { headers: { authorization: `Bearer ${token}` } });

test('sub 를 끊으면 그 토큰의 exp + 허용 오차까지 같은 토큰·같은 sub 의 다른 토큰 모두 hello·HTTP 에서 revoked, 다른 sub 는 그대로', async () => {
  const { auth, base, makeRoom } = await serve();
  const room = await makeRoom();
  const exp = now() + 600;
  const token = auth.issue({ sub: 'person-1', name: '가', room, scope: 'edit', exp });
  const a = await join(base, room, token);
  assert.equal(a.first.type, 'welcome');
  const d = await disconnect(base, { sub: 'person-1' });
  assert.equal(d.status, 200);
  assert.equal(d.body.disconnected, 1);
  assert.deepEqual(d.body.revoked, { sub: 'person-1', until: exp + auth.tolerance }, '끊은 토큰이 통과하는 마지막 시각까지');
  await sleep(100);
  assert.ok(a.msgs.some((m) => m.type === 'unauthorized' && m.reason === 'revoked'), '끊긴 연결은 revoked');
  // 같은 토큰으로 곧바로 다시
  const again = await join(base, room, token);
  assert.equal(again.first.type, 'unauthorized', JSON.stringify(again.first));
  assert.equal(again.first.reason, 'revoked');
  // 같은 sub 의 새 토큰(더 늦은 exp)도, 다른 방에서도(room 없이 끊었다)
  const room2 = await makeRoom();
  const fresh = auth.issue({ sub: 'person-1', name: '가', room: room2, scope: 'edit', exp: now() + 3600 });
  assert.equal((await join(base, room2, fresh)).first.reason, 'revoked');
  // HTTP 확인도(문서 받기) — 403 revoked
  const dl = await getDoc(base, room, auth.issue({ sub: 'person-1', room, scope: 'view', exp: now() + 600 }));
  assert.equal(dl.status, 403);
  assert.equal((await dl.json()).reason, 'revoked');
  // 다른 사람은 그대로
  const other = await join(base, room, auth.issue({ sub: 'person-2', name: '나', room, scope: 'edit', exp: now() + 600 }));
  assert.equal(other.first.type, 'welcome');
  for (const c of [a, again, other]) c.ws.close();
});

test('room 을 주면 그 방에서만 거둔다, room 만 주면 거두지 않는다', async () => {
  const { auth, base, makeRoom } = await serve();
  const [r1, r2] = [await makeRoom(), await makeRoom()];
  const t1 = auth.issue({ sub: 'p', name: '가', room: r1, scope: 'edit', exp: now() + 600 });
  const c = await join(base, r1, t1);
  assert.equal(c.first.type, 'welcome');
  const d = await disconnect(base, { room: r1, sub: 'p' });
  assert.equal(d.body.revoked.room, r1);
  assert.equal((await join(base, r1, t1)).first.reason, 'revoked');
  const t2 = auth.issue({ sub: 'p', name: '가', room: r2, scope: 'edit', exp: now() + 600 });
  assert.equal((await join(base, r2, t2)).first.type, 'welcome', '다른 방은 그대로');
  // room 만 — 방을 비우는 것이지 사람을 거두는 것이 아니다
  const q = await join(base, r2, auth.issue({ sub: 'q', name: '나', room: r2, scope: 'edit', exp: now() + 600 }));
  assert.equal(q.first.type, 'welcome');
  const roomOnly = await disconnect(base, { room: r2 });
  assert.ok(roomOnly.body.disconnected >= 1);
  assert.equal(roomOnly.body.revoked, null);
  assert.equal((await join(base, r2, auth.issue({ sub: 'q', name: '나', room: r2, scope: 'edit', exp: now() + 600 }))).first.type, 'welcome');
});

test('그 시각이 지나면 다시 들어온다(허용 오차 0, 짧은 exp)', async () => {
  const { auth, base, makeRoom } = await serve({ tolerance: 0 });
  const room = await makeRoom();
  const exp = now() + 2;
  const c = await join(base, room, auth.issue({ sub: 'short', name: '가', room, scope: 'edit', exp }));
  assert.equal(c.first.type, 'welcome');
  const d = await disconnect(base, { sub: 'short' });
  assert.equal(d.body.revoked.until, exp);
  assert.equal((await join(base, room, auth.issue({ sub: 'short', name: '가', room, scope: 'edit', exp: now() + 600 }))).first.reason, 'revoked');
  await sleep((exp - Date.now() / 1000) * 1000 + 300);
  assert.equal((await join(base, room, auth.issue({ sub: 'short', name: '가', room, scope: 'edit', exp: now() + 600 }))).first.type, 'welcome', '거둔 시각이 지나면');
});

test('끊은 연결이 없으면 until 을 줄 때만 거두고, until 은 sub 와 함께·지금보다 뒤여야 한다', async () => {
  const { auth, base, makeRoom } = await serve();
  const room = await makeRoom();
  const none = await disconnect(base, { sub: 'absent' });
  assert.deepEqual(none.body, { disconnected: 0, revoked: null }, '언제까지 막을지 모르면 거두지 않는다');
  const until = now() + 120;
  const given = await disconnect(base, { sub: 'absent', until });
  assert.deepEqual(given.body, { disconnected: 0, revoked: { sub: 'absent', until } });
  assert.equal((await join(base, room, auth.issue({ sub: 'absent', name: '가', room, scope: 'edit', exp: now() + 600 }))).first.reason, 'revoked');
  for (const bad of [{ sub: 'x', until: now() - 1 }, { sub: 'x', until: 'tomorrow' }, { room, until: now() + 60 }]) {
    assert.equal((await disconnect(base, bad)).status, 400, JSON.stringify(bad));
  }
});
