// 9단계 P5: 한 사람이 방·서버를 붙잡지 못하게 하는 한도(규약 docs/collab-protocol.md §3.4).
// server.mjs 가 업그레이드·연결·메시지 처리에서 부른다. 여기 함수는 상태가 없거나(꼴 검사·주소) 자기 상태만 든다(횟수 창·연결 수).

/** 커서 메시지 상한(바이트). 정상 캐럿 메시지는 이보다 훨씬 작다 */
export const MAX_CURSOR_BYTES = 1024;
/** hello 를 받기 전(인증 전) 메시지 상한(바이트) — 토큰을 실은 hello 하나가 넉넉히 들어간다 */
export const MAX_PRE_HELLO_BYTES = 64 * 1024;
/** 연결마다 정본 처리를 기다리는 편집 묶음 수의 상한. 정상 클라이언트는 확정을 받기 전에 다음 묶음을 보내지 않는다(1개) */
export const MAX_QUEUED_BATCHES = 4;
/** 연결 수 한도에 걸린 연결에 알리는, 다시 붙기까지 기다릴 시간 */
export const CONNECTION_RETRY_MS = 30_000;
/** 한도에 걸려 서버가 닫는 코드(HTTP 429 에 맞춤) */
export const CLOSE_LIMITED = 4429;
/** hello 를 정한 시간 안에 보내지 않아 닫는 코드 */
export const CLOSE_HELLO_TIMEOUT = 4408;

/** 한도 설정의 기본값. 0 이면 그 한도를 끈다(wsPath 는 null 이면 아무 경로나) */
export const LIMIT_DEFAULTS = Object.freeze({
  /** 연결마다 1분에 받는 resync 수 — 클라이언트는 스스로 1분 3회에서 멈춘다(§4.5) */
  resyncPerMinute: 6,
  /** 주소마다 동시에 열린 연결 수 */
  connectionsPerAddress: 64,
  /** 사람(자기 sub 가 있는 토큰)마다 동시에 들어와 있는 연결 수 */
  connectionsPerUser: 16,
  /** 주소마다 1분에 받는 새 연결(업그레이드) 수 */
  connectPerMinute: 120,
  /** 서버 핑 주기(ms). 한 주기 동안 퐁이 없으면 그 연결을 끊는다 */
  pingIntervalMs: 30_000,
  /** 연결한 뒤 hello 를 기다리는 시간(ms) */
  helloTimeoutMs: 60_000,
  /** 앞단 프록시 수 — 0 이 아니면 X-Forwarded-For 에서 그만큼 안쪽의 주소를 연결한 쪽으로 본다 */
  trustProxy: 0,
  /** 웹소켓을 받는 경로(예: /collab). null 이면 아무 경로나 */
  wsPath: null,
});

const NUMERIC = ['resyncPerMinute', 'connectionsPerAddress', 'connectionsPerUser', 'connectPerMinute', 'pingIntervalMs', 'helloTimeoutMs', 'trustProxy'];
const ENV = {
  resyncPerMinute: 'COLLAB_RESYNC_PER_MINUTE',
  connectionsPerAddress: 'COLLAB_MAX_CONNECTIONS_PER_ADDRESS',
  connectionsPerUser: 'COLLAB_MAX_CONNECTIONS_PER_USER',
  connectPerMinute: 'COLLAB_CONNECT_PER_MINUTE',
  pingIntervalMs: 'COLLAB_PING_INTERVAL_MS',
  helloTimeoutMs: 'COLLAB_HELLO_TIMEOUT_MS',
  trustProxy: 'COLLAB_TRUST_PROXY',
  wsPath: 'COLLAB_WS_PATH',
};

/** 환경 변수 → 한도 설정(없는 값은 기본값). 검사는 checkLimits 가 한다. */
export function limitsFromEnv(env) {
  const out = { ...LIMIT_DEFAULTS };
  for (const key of NUMERIC) if (env[ENV[key]] !== undefined && env[ENV[key]] !== '') out[key] = Number(env[ENV[key]]);
  if (env.COLLAB_WS_PATH) out.wsPath = env.COLLAB_WS_PATH;
  return out;
}

/** 한도 설정을 채우고 검사한다. 틀리면 시작을 거부한다(던진다). */
export function checkLimits(limits = {}) {
  const out = { ...LIMIT_DEFAULTS, ...limits };
  for (const key of NUMERIC) {
    if (!Number.isSafeInteger(out[key]) || out[key] < 0) throw new Error(`${ENV[key]} 는 0 이상의 정수다 (지금 ${out[key]})`);
  }
  if (out.wsPath !== null && (typeof out.wsPath !== 'string' || !/^\/[\x21-\x7e]*$/.test(out.wsPath) || /[?#]/.test(out.wsPath))) {
    throw new Error(`COLLAB_WS_PATH 는 / 로 시작하는 경로다(물음표·조각 없이) (지금 ${out.wsPath})`);
  }
  return out;
}

/** 요청 경로가 웹소켓 경로인가(경로가 정해지지 않았으면 언제나) */
export function wsPathMatches(req, wsPath) {
  if (wsPath === null) return true;
  let pathname;
  try { pathname = new URL(req.url ?? '/', 'http://x').pathname; } catch { return false; }
  return pathname === wsPath;
}

/**
 * 연결한 쪽의 주소. 앞단 프록시를 trustProxy 개 믿으면 X-Forwarded-For 의 오른쪽 끝(프록시가 덧붙인 것)부터 그만큼
 * 안쪽 값을 쓴다 — 클라이언트가 머리에 지어 넣은 앞쪽 값은 쓰지 않는다. 믿지 않으면(0) 소켓 주소.
 */
export function clientAddress(req, trustProxy = 0) {
  const direct = req.socket?.remoteAddress ?? '';
  if (!trustProxy) return direct;
  const header = req.headers?.['x-forwarded-for'];
  const chain = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  chain.push(direct);
  return chain[Math.max(0, chain.length - 1 - trustProxy)];
}

const isIndex = (v) => Number.isSafeInteger(v) && v >= 0;
const isPlain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 커서 메시지 → 중계할 `{seq, caret}`. 알려진 필드만 새 객체로 옮긴다(규약 §3.1 의 caret 꼴). 꼴이 틀리면 null(버린다).
 * caret 이 없으면 null 캐럿(보이지 않음)이다.
 */
export function cursorFields(msg) {
  if (!isIndex(msg.seq)) return null;
  const c = msg.caret;
  if (c === null || c === undefined) return { seq: msg.seq, caret: null };
  if (!isPlain(c) || !isIndex(c.section) || !isIndex(c.para) || !isIndex(c.offset)) return null;
  const caret = { section: c.section, para: c.para, offset: c.offset };
  if (c.cell === null) caret.cell = null;
  else if (c.cell !== undefined) {
    const k = c.cell;
    if (!isPlain(k) || !isIndex(k.control) || !isIndex(k.cell) || !isIndex(k.cellPara)) return null;
    caret.cell = { control: k.control, cell: k.cell, cellPara: k.cellPara };
  }
  return { seq: msg.seq, caret };
}

/** 최근 windowMs 안의 횟수 창. limit 0 이면 늘 받는다. */
export class RateWindow {
  constructor(limit, windowMs = 60_000, now = Date.now) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.times = [];
  }
  /** 한 번 센다. 한도 안이면 0, 넘으면 세지 않고 다시 해도 되기까지 남은 ms */
  hit() {
    if (!this.limit) return 0;
    const t = this.now();
    while (this.times.length && t - this.times[0] >= this.windowMs) this.times.shift();
    if (this.times.length >= this.limit) return Math.max(1, this.times[0] + this.windowMs - t);
    this.times.push(t);
    return 0;
  }
  /** 창이 비었나(지운 것으로 봐도 되나) */
  idle() { return this.times.length === 0 || this.now() - this.times[this.times.length - 1] >= this.windowMs; }
}

/** 열쇠(주소 등)마다의 횟수 창. 오래 쓰지 않은 열쇠는 창 길이마다 한 번 걷는다. */
export class KeyedRate {
  constructor(limit, windowMs = 60_000, now = Date.now) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.windows = new Map();
    this.sweptAt = now();
  }
  hit(key) {
    if (!this.limit) return 0;
    const t = this.now();
    if (t - this.sweptAt >= this.windowMs) {
      this.sweptAt = t;
      for (const [k, w] of this.windows) if (w.idle()) this.windows.delete(k);
    }
    let w = this.windows.get(key);
    if (!w) { w = new RateWindow(this.limit, this.windowMs, this.now); this.windows.set(key, w); }
    return w.hit();
  }
}

/** 열쇠마다 동시에 열린 수. limit 0 이거나 열쇠가 없으면 세지 않고 받는다. */
export class ConcurrentCount {
  constructor(limit) {
    this.limit = limit;
    this.counts = new Map();
  }
  /** 하나 더 받을 수 있으면 세고 true, 한도에 닿았으면 세지 않고 false */
  add(key) {
    if (!this.limit || !key) return true;
    const n = this.counts.get(key) ?? 0;
    if (n >= this.limit) return false;
    this.counts.set(key, n + 1);
    return true;
  }
  /** add 가 센 것 하나를 뺀다 */
  remove(key) {
    if (!this.limit || !key) return;
    const n = (this.counts.get(key) ?? 0) - 1;
    if (n > 0) this.counts.set(key, n); else this.counts.delete(key);
  }
  get(key) { return this.counts.get(key) ?? 0; }
}
