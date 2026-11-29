// 9단계 Q1 저장 알림(웹훅) — docs/collab-protocol.md §5 "저장 알림".
//
// 서버가 방의 문서를 저장하거나(쉼·모두 나감·서버 종료) 세대를 넘기거나 방을 지울 때, 바깥 시스템의 주소
// (COLLAB_WEBHOOK_URL)로 JSON 을 POST 한다. 문서 내용은 싣지 않는다 — 방·seq·sha256·형식·이유·잃음 수만. 바깥 시스템은
// 그 뒤 GET /rooms/{room}/document 로 받는다.
//
// 서명: 관리 키·JWT 서명 키와 따로 둔 웹훅 비밀(COLLAB_WEBHOOK_SECRET 또는 _FILE, 32바이트 이상)로
//   X-Collab-Signature: sha256=<hex HMAC-SHA256(비밀, `${X-Collab-Timestamp}.${본문}`)>
// 받는 쪽은 같은 계산으로 견주고(시간이 드러나지 않게), X-Collab-Timestamp 가 너무 오래면(예: 5분) 버린다(다시 보내기 막기).
// X-Collab-Delivery 는 알림 하나의 id(다시 보내도 같다 — 받는 쪽이 겹친 것을 거른다).
//
// 보내기: 2xx 면 끝. 아니면(또는 시간 초과·연결 실패) 몇 번 다시 보낸다. 그래도 안 되면 로그만 남긴다. 알림이 막혀도 편집·
// 저장은 기다리지 않는다(보내기는 방의 처리 사슬 밖에서 돈다). 넘겨주기(3xx)는 따라가지 않고 실패로 본다.
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const MIN_SECRET_BYTES = 32;

/** 서명 — `${timestamp}.${body}` 의 HMAC-SHA256(hex) */
export function signWebhook(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * 환경에서 웹훅 설정을 읽는다 → {url, secret: Buffer} | null(주소가 없으면 꺼짐). 주소는 http(s), 비밀은 반드시 있고 32바이트
 * 이상이며 관리 키·JWT 서명 키와 달라야 한다(어긋나면 시작 거부). 파일은 끝 줄바꿈 하나를 뗀다.
 */
export function webhookFromEnv(env = process.env, { adminKey = null } = {}) {
  const url = env.COLLAB_WEBHOOK_URL;
  if (!url) return null;
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`COLLAB_WEBHOOK_URL 이 주소가 아니다: ${url}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('COLLAB_WEBHOOK_URL 은 http(s) 주소다');
  let secret = env.COLLAB_WEBHOOK_SECRET;
  if (!secret && env.COLLAB_WEBHOOK_SECRET_FILE) secret = readFileSync(env.COLLAB_WEBHOOK_SECRET_FILE, 'utf8').replace(/\r?\n$/, '');
  if (!secret) throw new Error('COLLAB_WEBHOOK_URL 에는 COLLAB_WEBHOOK_SECRET(또는 _FILE)이 필요하다 — 받는 쪽이 알림이 진짜인지 확인한다');
  const buf = Buffer.from(secret, 'utf8');
  if (buf.length < MIN_SECRET_BYTES) throw new Error(`COLLAB_WEBHOOK_SECRET 은 ${MIN_SECRET_BYTES}바이트 이상이어야 한다 (지금 ${buf.length})`);
  let authSecret = env.COLLAB_AUTH_SECRET;
  if (!authSecret && env.COLLAB_AUTH_SECRET_FILE) {
    try { authSecret = readFileSync(env.COLLAB_AUTH_SECRET_FILE, 'utf8').replace(/\r?\n$/, ''); } catch { authSecret = ''; }
  }
  if (authSecret && Buffer.from(authSecret, 'utf8').equals(buf)) throw new Error('COLLAB_WEBHOOK_SECRET 이 COLLAB_AUTH_SECRET 과 같다 — 따로 정한다');
  if (adminKey && Buffer.from(adminKey).equals(buf)) throw new Error('COLLAB_WEBHOOK_SECRET 이 COLLAB_ADMIN_KEY 와 같다 — 따로 정한다');
  return { url, secret: buf };
}

/**
 * 웹훅 보내는 쪽. send(event) 는 곧바로 돌아온다(보내기는 뒤에서). idle() 은 지금 보내는 중·다시 보낼 차례인 것이 모두 끝날 때.
 * close() 는 다시 보내기를 멈추고 지금 보내는 것만 기다린다(서버를 닫을 때).
 * @param {{ url: string, secret: Buffer|string, log?: (m: string) => void, timeoutMs?: number, backoffMs?: number[],
 *   fetchFn?: typeof fetch }} opts backoffMs 의 길이가 다시 보내는 횟수다(기본 1초·5초·25초 — 처음 포함 네 번)
 */
export function createWebhook({ url, secret, log = () => {}, timeoutMs = 5000, backoffMs = [1000, 5000, 25_000], fetchFn = fetch }) {
  const pending = new Set();
  const timers = new Set();
  let closing = false;

  const attempt = async (id, body, n) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    let status = 0;
    let why = '';
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'rhwp-collab-server',
          'x-collab-delivery': id,
          'x-collab-timestamp': timestamp,
          'x-collab-signature': `sha256=${signWebhook(secret, timestamp, body)}`,
        },
      });
      status = res.status;
      await res.arrayBuffer().catch(() => {});
      if (status >= 200 && status < 300) return true;
      why = `HTTP ${status}`;
    } catch (error) {
      why = error?.name === 'TimeoutError' ? `시간 초과(${timeoutMs}ms)` : String(error?.cause?.code ?? error?.message ?? error);
    }
    if (n < backoffMs.length && !closing) {
      log(`웹훅 ${id} 실패(${why}) — ${backoffMs[n]}ms 뒤 다시 보냄(${n + 1}/${backoffMs.length})`);
      await new Promise((resolve) => {
        const t = setTimeout(() => { timers.delete(t); resolve(); }, backoffMs[n]);
        t.unref?.();
        timers.add(t);
        // close 가 기다림을 끊으면 바로 돈다(다시 보내지 않고 끝낸다)
        t.cancel = resolve;
      });
      if (closing) { log(`웹훅 ${id} 보내지 못함(${why}) — 서버를 닫는 중이라 다시 보내지 않음`); return false; }
      return attempt(id, body, n + 1);
    }
    log(`웹훅 ${id} 보내지 못함(${why}) — 그만둠`);
    return false;
  };

  return {
    /** 알림 하나 — 곧바로 돌아온다. 돌려주는 값은 id */
    send(event) {
      const id = randomUUID();
      if (closing) return id;
      const body = JSON.stringify({ id, ...event });
      const p = attempt(id, body, 0).finally(() => pending.delete(p));
      pending.add(p);
      return id;
    },
    async idle() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    async close() {
      closing = true;
      for (const t of timers) { clearTimeout(t); t.cancel?.(); }
      timers.clear();
      await Promise.allSettled([...pending]);
    },
  };
}
