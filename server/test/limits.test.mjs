// 9단계 P5: 한 사람이 방·서버를 붙잡지 못하게 하는 한도(규약 docs/collab-protocol.md §3.4, server/limits.mjs).
// 커서 꼴·크기, resync 한도, POST /rooms 의 본문 전 토큰 확인, 연결 수(주소·사람)·새 연결 수, 서버 핑, 고정 웹소켓 경로,
// hello 시간·크기, 확정 전 묶음 수. 정상 클라이언트가 한도에 걸렸을 때의 모습(알림·다시 붙기)은 collab-client 세션 시험이 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server.mjs';
import { hs256Auth } from '../auth.mjs';
import { LIMIT_DEFAULTS, checkLimits, clientAddress, cursorFields, limitsFromEnv, RateWindow } from '../limits.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 서버를 띄워 fn(server, url) 을 돌리고 닫는다 */
async function withServer(opts, fn) {
  const server = startServer({ port: 0, log: () => {}, delayMs: 0, canonical: false, ...opts });
  await server.ready;
  try {
    return await fn(server, `ws://127.0.0.1:${server.port}`);
  } finally {
    await server.close();
  }
}

/** 받은 메시지를 줄 세우는 원시 클라이언트. 닫히면 closed 가 그 코드로 풀린다. */
async function raw(url, { autoPong = true, headers } = {}) {
  const ws = new WebSocket(url, { autoPong, headers });
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const w = waiters.shift();
    if (w) w(msg); else queue.push(msg);
  });
  const closed = new Promise((r) => ws.once('close', (code) => r(code)));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws, closed,
    send: (msg) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    next: (ms = 2000) => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('메시지 없음')), ms);
      waiters.push((m) => { clearTimeout(timer); resolve(m); });
    })),
    /** 그 type 의 메시지가 올 때까지(다른 것은 버림) */
    until: async (type, ms = 2000) => { for (;;) { const m = await (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`${type} 없음`)), ms); waiters.push((x) => { clearTimeout(timer); resolve(x); }); })); if (m.type === type) return m; } },
    pending: () => queue.slice(),
    close: () => { ws.close(); return closed; },
  };
}
const hello = (c, room, clientId, extra = {}) => c.send({ type: 'hello', room, clientId, name: clientId, engine: 'E1', ...extra });

test('설정: 기본값·환경 변수·검사(0 = 끔, 웹소켓 경로는 / 로 시작)', () => {
  assert.deepEqual(checkLimits({}), { ...LIMIT_DEFAULTS });
  const env = limitsFromEnv({ COLLAB_RESYNC_PER_MINUTE: '2', COLLAB_MAX_CONNECTIONS_PER_ADDRESS: '0', COLLAB_WS_PATH: '/collab', COLLAB_TRUST_PROXY: '1' });
  assert.equal(env.resyncPerMinute, 2);
  assert.equal(env.connectionsPerAddress, 0);
  assert.equal(env.wsPath, '/collab');
  assert.equal(env.trustProxy, 1);
  assert.throws(() => checkLimits({ pingIntervalMs: -1 }), /COLLAB_PING_INTERVAL_MS/);
  assert.throws(() => checkLimits({ resyncPerMinute: 1.5 }), /COLLAB_RESYNC_PER_MINUTE/);
  assert.throws(() => checkLimits({ wsPath: 'collab' }), /COLLAB_WS_PATH/);
  assert.throws(() => checkLimits({ wsPath: '/a?b' }), /COLLAB_WS_PATH/);
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, limits: { connectPerMinute: 'x' } }), /COLLAB_CONNECT_PER_MINUTE/);
});

test('주소(문서용 예시 주소): 프록시를 믿지 않으면 소켓 주소, 믿으면 X-Forwarded-For 의 오른쪽부터 그 수만큼 안쪽(지어 넣은 앞쪽 값은 안 씀)', () => {
  const req = (xff) => ({ socket: { remoteAddress: '192.0.2.9' }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
  assert.equal(clientAddress(req('198.51.100.1'), 0), '192.0.2.9');
  assert.equal(clientAddress(req('203.0.113.66, 198.51.100.2'), 1), '198.51.100.2', '프록시 하나가 덧붙인 값');
  assert.equal(clientAddress(req('203.0.113.66, 198.51.100.2, 198.51.100.3'), 2), '198.51.100.2');
  assert.equal(clientAddress(req(undefined), 1), '192.0.2.9', '머리가 없으면 소켓 주소');
  assert.equal(clientAddress(req('198.51.100.2'), 5), '198.51.100.2', '믿는 수가 사슬보다 길면 맨 앞');
});

test('커서 꼴: 알려진 필드만 새 객체로, 꼴이 틀리면 null', () => {
  assert.deepEqual(cursorFields({ seq: 3, caret: { section: 0, para: 1, offset: 2, extra: 'x' } }), { seq: 3, caret: { section: 0, para: 1, offset: 2 } });
  assert.deepEqual(cursorFields({ seq: 0, caret: { section: 0, para: 0, offset: 0, cell: { control: 1, cell: 2, cellPara: 3, x: 1 } } }),
    { seq: 0, caret: { section: 0, para: 0, offset: 0, cell: { control: 1, cell: 2, cellPara: 3 } } });
  assert.deepEqual(cursorFields({ seq: 0, caret: { section: 0, para: 0, offset: 0, cell: null } }), { seq: 0, caret: { section: 0, para: 0, offset: 0, cell: null } });
  assert.deepEqual(cursorFields({ seq: 1 }), { seq: 1, caret: null });
  for (const bad of [
    { caret: null }, { seq: -1, caret: null }, { seq: '1', caret: null }, { seq: 0, caret: 'x' }, { seq: 0, caret: [] },
    { seq: 0, caret: { section: 0, para: 0 } }, { seq: 0, caret: { section: 0, para: 0, offset: 1.5 } },
    { seq: 0, caret: { section: 0, para: 0, offset: 0, cell: { control: 1, cell: 2 } } }, { seq: 0, caret: { section: 0, para: 0, offset: 0, cell: 3 } },
  ]) assert.equal(cursorFields(bad), null, JSON.stringify(bad));
});

test('횟수 창: 한도 안이면 0, 넘으면 남은 시간, 창이 지나면 다시', () => {
  let t = 0;
  const w = new RateWindow(2, 1000, () => t);
  assert.equal(w.hit(), 0);
  t = 300;
  assert.equal(w.hit(), 0);
  t = 400;
  assert.equal(w.hit(), 600);
  t = 1000;
  assert.equal(w.hit(), 0, '처음 것이 창을 벗어남');
  assert.equal(new RateWindow(0).hit(), 0, '0 = 끔');
});

test('커서: 알려진 필드만 중계, 1KiB 를 넘거나 꼴이 틀리면 버림(연결은 둠)', () => withServer({}, async (server, url) => {
  const a = await raw(url);
  hello(a, 'c', 'A');
  await a.next();
  a.send({ type: 'base', data: 'QQ==' });
  const b = await raw(url);
  hello(b, 'c', 'B');
  await b.next();
  a.send({ type: 'cursor', seq: 0, caret: { section: 0, para: 0, offset: 1, cell: { control: 0, cell: 1, cellPara: 0 }, name: '가짜', html: '<b>' }, name: '가짜', clientId: 'Z' });
  assert.deepEqual(await b.next(), { type: 'cursor', clientId: 'A', name: 'A', seq: 0, caret: { section: 0, para: 0, offset: 1, cell: { control: 0, cell: 1, cellPara: 0 } } });
  a.send({ type: 'cursor', seq: 0, caret: { section: 0, para: 0, offset: 2 }, pad: 'x'.repeat(1100) });
  a.send({ type: 'cursor', seq: 0, caret: { section: 'x', para: 0, offset: 2 } });
  a.send({ type: 'cursor', seq: 0, caret: { section: 0, para: 0, offset: 3 } });
  assert.deepEqual((await b.next()).caret, { section: 0, para: 0, offset: 3 }, '버린 둘 다음의 정상 커서');
  a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'x'] }] });
  assert.equal((await a.next()).seq, 1, '연결은 그대로');
  await a.close();
  await b.close();
}));

test('resync: 연결마다 1분 한도를 넘으면 limited(resync, retryAfterMs) — welcome 은 보내지 않고 연결은 둔다', () => withServer({ limits: { resyncPerMinute: 2 } }, async (server, url) => {
  const a = await raw(url);
  hello(a, 'r', 'A');
  await a.next();
  a.send({ type: 'base', data: 'QQ==' });
  a.send({ type: 'resync' });
  assert.equal((await a.next()).resync, true);
  a.send({ type: 'resync' });
  assert.equal((await a.next()).resync, true);
  a.send({ type: 'resync' });
  const lim = await a.next();
  assert.equal(lim.type, 'limited');
  assert.equal(lim.what, 'resync');
  assert.ok(lim.retryAfterMs > 0 && lim.retryAfterMs <= 60_000, String(lim.retryAfterMs));
  a.send({ type: 'ops', base: 0, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'x'] }] });
  assert.equal((await a.next()).seq, 1, '연결은 그대로');
  // 다른 연결은 따로 센다
  const b = await raw(url);
  hello(b, 'r', 'B');
  await b.next();
  b.send({ type: 'resync' });
  assert.equal((await b.until('welcome')).resync, true);
  await a.close();
  await b.close();
}));

test('POST /rooms: 토큰이 없거나 틀리면 본문을 읽기 전에 401 로 답하고 연결을 닫는다', async () => {
  const auth = hs256Auth(randomBytes(32).toString('base64url'));
  await withServer({ auth, canonical: true }, async (server) => {
    // 머리만 보내고 큰 본문을 아주 조금만 보낸다 — 서버가 본문을 기다리면 답이 오지 않는다
    const answer = (headers) => new Promise((resolve, reject) => {
      const sock = net.connect(server.port, '127.0.0.1');
      let text = '';
      sock.on('data', (d) => { text += d.toString(); });
      sock.on('close', () => resolve(text));
      sock.on('error', () => {});
      void reject;
      sock.write(`POST /rooms HTTP/1.1\r\nHost: x\r\nContent-Length: ${50 * 1024 * 1024}\r\n${headers}\r\n`);
      sock.write(Buffer.alloc(1024));
      // 서버는 답한 뒤 오고 있는 본문을 상한(2초·1MiB)까지만 버리며 기다리다 끊는다 — 50MB 를 다 받지 않는다
      const t0 = Date.now();
      const pump = setInterval(() => { if (sock.writable) sock.write(Buffer.alloc(64 * 1024)); }, 5);
      sock.on('close', () => { clearInterval(pump); sent.push(Date.now() - t0); });
      setTimeout(() => { clearInterval(pump); sock.destroy(); resolve(`시간 초과: ${text}`); }, 8000);
    });
    const sent = [];
    const none = await answer('');
    assert.match(none, /^HTTP\/1\.1 401/, none.slice(0, 80));
    assert.match(none, /connection: close/i);
    const wrong = await answer('Authorization: Bearer 틀린토큰\r\n'.replace('틀린토큰', 'x.y.z'));
    assert.match(wrong, /^HTTP\/1\.1 401/, wrong.slice(0, 80));
    const view = await answer(`Authorization: Bearer ${auth.issue({ sub: 'v', room: '*', scope: 'view', exp: Math.floor(Date.now() / 1000) + 60 })}\r\n`);
    assert.match(view, /^HTTP\/1\.1 403/, 'create 권한이 없으면 403');
    assert.ok(sent.every((ms) => ms < 4000), `본문을 끝까지 기다리지 않고 끊음 (${sent.join(', ')}ms)`);
  });
});

// 12단계 T1: 답한 뒤 곧바로 끊으면(Node 의 Connection: close 처리) 받지 않은 본문 때문에 RST 가 나가고, Windows 클라이언트는 이미
// 받은 답까지 버린다(Windows 러너에서 위 시험의 답이 비었다). 서버 쪽에서 본다 — 운영체제와 관계없이, 답한 뒤에도 오고 있는
// 본문을 상한(1MiB)을 넘을 때까지 읽다가 닫고, 상한(2초)보다 오래 붙잡지 않는다.
test('POST /rooms: 본문을 읽기 전에 답한 연결은 곧바로 끊지 않고 오는 본문을 상한(1MiB·2초)까지 버리다 닫는다', async () => {
  const auth = hs256Auth(randomBytes(32).toString('base64url'));
  await withServer({ auth }, async (server) => {
    const closed = new Promise((resolve) => {
      server.httpServer.once('connection', (s) => {
        const t0 = Date.now();
        s.once('close', () => resolve({ bytesRead: s.bytesRead, ms: Date.now() - t0 }));
      });
    });
    const sock = net.connect({ port: server.port, host: '127.0.0.1', allowHalfOpen: true });
    let text = '';
    sock.on('data', (d) => { text += d; });
    sock.on('error', () => {});
    sock.write(`POST /rooms HTTP/1.1\r\nHost: x\r\nContent-Length: ${50 * 1024 * 1024}\r\n\r\n`);
    sock.write(Buffer.alloc(1024));
    const pump = setInterval(() => { if (sock.writable) sock.write(Buffer.alloc(64 * 1024)); }, 5);
    try {
      const { bytesRead, ms } = await closed;
      assert.match(text, /^HTTP\/1\.1 401/);
      assert.ok(bytesRead > 1024 * 1024, `답한 뒤에도 본문을 읽다가 닫는다(읽은 것 ${bytesRead}바이트)`);
      assert.ok(ms < 4000, `상한보다 오래 붙잡지 않는다(${ms}ms)`);
    } finally {
      clearInterval(pump);
      sock.destroy();
    }
  });
});

test('연결 수: 주소마다 한도 — 넘으면 limited(connections, address) 뒤 4429 로 닫고, 하나가 나가면 다시 받는다', () => withServer({ limits: { connectionsPerAddress: 2 } }, async (server, url) => {
  const a = await raw(url);
  const b = await raw(url);
  const c = await raw(url);
  const lim = await c.next();
  assert.deepEqual(lim, { type: 'limited', what: 'connections', scope: 'address', retryAfterMs: 30_000 });
  assert.equal(await c.closed, 4429);
  await a.close();
  await sleep(50);
  const d = await raw(url);
  hello(d, 'n', 'D');
  assert.equal((await d.next()).type, 'welcome', '자리가 나면 받는다');
  await b.close();
  await d.close();
}));

test('연결 수: 사람(자기 sub)마다 한도 — 나눠 쓰는 초대 토큰은 사람 한도를 걸지 않는다', async () => {
  const auth = hs256Auth(randomBytes(32).toString('base64url'));
  const exp = Math.floor(Date.now() / 1000) + 600;
  await withServer({ auth, canonical: true, limits: { connectionsPerUser: 2 } }, async (server, url) => {
    const created = await (await fetch(`http://127.0.0.1:${server.port}/rooms`, {
      method: 'POST', body: await blank(),
      headers: { authorization: `Bearer ${auth.issue({ sub: 'admin', room: '*', scope: 'create', exp })}` },
    })).json();
    const room = created.room;
    const mine = auth.issue({ sub: 'u1', name: '갑', room, scope: 'edit', exp });
    const { ENGINE_FINGERPRINT } = await import('../../collab-client/src/engine/catalog.ts');
    const engineHello = async (token, id) => {
      const c = await raw(url);
      c.send({ type: 'hello', room, clientId: id, name: id, engine: ENGINE_FINGERPRINT, token });
      return c;
    };
    const a = await engineHello(mine, 'A');
    assert.equal((await a.until('welcome', 15_000)).type, 'welcome');
    const b = await engineHello(mine, 'B');
    assert.equal((await b.until('welcome', 15_000)).type, 'welcome');
    const c = await engineHello(mine, 'C');
    const lim = await c.until('limited', 15_000);
    assert.deepEqual(lim, { type: 'limited', what: 'connections', scope: 'user', retryAfterMs: 30_000 });
    assert.equal(await c.closed, 4429);
    // 초대 토큰(name 없음)은 연결마다 다른 사람이다
    const invite = created.invite.edit;
    const i1 = await engineHello(invite, 'I1');
    const i2 = await engineHello(invite, 'I2');
    const i3 = await engineHello(invite, 'I3');
    for (const i of [i1, i2, i3]) assert.equal((await i.until('welcome', 15_000)).type, 'welcome');
    // 하나가 나가면 같은 사람이 다시 들어올 수 있다
    await a.close();
    await sleep(50);
    const d = await engineHello(mine, 'D');
    assert.equal((await d.until('welcome', 15_000)).type, 'welcome');
    for (const x of [b, d, i1, i2, i3]) await x.close();
  });
});

/** 빈 HWP 문서 바이트(방 만들기용) */
async function blank() {
  const { readFileSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const { gunzipSync } = await import('node:zlib');
  const { DEFAULT_PKG } = await import('../canonical.mjs');
  const wasm = await import(pathToFileURL(`${DEFAULT_PKG}/rhwp.js`).href);
  wasm.initSync({ module: readFileSync(`${DEFAULT_PKG}/rhwp_bg.wasm`) });
  const d = wasm.HwpDocument.createEmpty();
  d.createBlankDocument();
  const bytes = gunzipSync(Buffer.from(d.collabExportState()));
  d.free();
  return bytes;
}

test('새 연결 수: 주소마다 1분 한도를 넘는 업그레이드는 HTTP 429(Retry-After)', () => withServer({ limits: { connectPerMinute: 2 } }, async (server, url) => {
  const a = await raw(url);
  const b = await raw(url);
  const status = await new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.on('unexpected-response', (req, res) => { resolve({ code: res.statusCode, retry: res.headers['retry-after'] }); ws.terminate(); });
    ws.on('open', () => resolve({ code: 101 }));
    ws.on('error', () => {});
  });
  assert.equal(status.code, 429);
  assert.ok(Number(status.retry) > 0 && Number(status.retry) <= 60, String(status.retry));
  await a.close();
  await b.close();
}));

test('서버 핑: 한 주기 동안 퐁이 없으면 끊고, 퐁을 보내는 연결은 둔다', () => withServer({ limits: { pingIntervalMs: 80 } }, async (server, url) => {
  const alive = await raw(url);
  hello(alive, 'p', 'A');
  await alive.next();
  const dead = await raw(url, { autoPong: false });
  hello(dead, 'p', 'B');
  const t0 = Date.now();
  const code = await dead.closed;
  assert.equal(code, 1006, '서버가 끊음(terminate)');
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0}ms`);
  await sleep(250);
  assert.equal(alive.ws.readyState, WebSocket.OPEN, '퐁을 보내는 연결은 그대로');
  await alive.close();
}));

test('웹소켓 경로: 정하면 그 경로만 업그레이드(다른 경로 404), /healthz 에 wsPath', () => withServer({ limits: { wsPath: '/collab' } }, async (server, url) => {
  const status = await new Promise((resolve) => {
    const ws = new WebSocket(`${url}/`);
    ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.on('open', () => resolve(101));
    ws.on('error', () => {});
  });
  assert.equal(status, 404);
  const ok = await raw(`${url}/collab?x=1`);
  hello(ok, 'w', 'A');
  assert.equal((await ok.next()).type, 'welcome');
  await ok.close();
  const health = await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json();
  assert.equal(health.wsPath, '/collab');
}));

test('hello 전: 정한 시간 안에 hello 가 없으면 4408 로 닫고, 64KiB 를 넘는 메시지는 1009 로 닫는다', () => withServer({ limits: { helloTimeoutMs: 100 } }, async (server, url) => {
  const idle = await raw(url);
  assert.equal(await idle.closed, 4408);
  const big = await raw(url);
  big.send({ type: 'hello', room: 'h', clientId: 'X', engine: 'E1', token: 'x'.repeat(70 * 1024) });
  assert.equal(await big.closed, 1009);
  const ok = await raw(url);
  hello(ok, 'h', 'A', { token: 'x'.repeat(8 * 1024) });
  assert.equal((await ok.next()).type, 'welcome', '보통 크기의 토큰은 받는다');
  await sleep(150);
  assert.equal(ok.ws.readyState, WebSocket.OPEN, 'hello 를 보낸 연결은 시간 제한에 걸리지 않는다');
  await ok.close();
}));

test('확정 전 묶음 수: 정본 처리를 기다리는 묶음이 한도를 넘으면 닫는다(정상 클라이언트는 하나씩)', async () => {
  const auth = 'none';
  await withServer({ auth, canonical: true }, async (server, url) => {
    const { ENGINE_FINGERPRINT } = await import('../../collab-client/src/engine/catalog.ts');
    const { gzipSync } = await import('node:zlib');
    const a = await raw(url);
    a.send({ type: 'hello', room: 'q', clientId: 'A', name: 'A', engine: ENGINE_FINGERPRINT });
    assert.equal((await a.next()).base, null);
    a.send({ type: 'base', data: gzipSync(await blank()).toString('base64') });
    await server.settle('q');
    // 하나씩(확정을 받고 다음) — 몇 번이든 된다
    for (let i = 0; i < 6; i += 1) {
      a.send({ type: 'ops', base: i, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'x'] }] });
      assert.equal((await a.until('ops', 15_000)).seq, i + 1);
    }
    // 확정을 기다리지 않고 몰아 보냄
    for (let i = 0; i < 8; i += 1) a.send({ type: 'ops', base: 6, entries: [{ kind: 'op', m: 'insertText', a: [0, 0, 0, 'y'] }] });
    const err = await a.until('error', 15_000);
    assert.match(err.error, /확정을 받기 전에 보낸 편집 묶음/);
    assert.equal(await a.closed, 1008);
  });
});
