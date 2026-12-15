// 12단계 T2: 설정 화면의 HTTP 쪽 — 정적 페이지(server/setup/public)와 작은 JSON API.
//
//   GET  /setup                 설정 화면(열쇠는 주소 조각 #key= 로 받는다 — 서버로 가지 않는다)
//   GET  /setup/setup.js|.css   화면의 스크립트·모양
//   GET  /setup/api/state       상태와 들어갈 주소(열쇠)
//   POST /setup/api/apply       {mode, port?, domain?, token?} → 202 상태 | 400 {error: 'input', message}(열쇠)
//   POST /setup/api/restart     저장한 방식으로 다시 띄운다(열쇠)
//   POST /setup/api/stop        서버와 터널을 끈다(열쇠)
//
// 이 PC 에서만 쓴다: 127.0.0.1 에만 붙고(start.mjs), 요청마다 아래를 본다.
//   - 연결한 쪽이 루프백이 아니면 403
//   - Host 머리가 127.0.0.1·localhost·[::1] + 이 포트가 아니면 403(DNS 재바인딩 — 다른 이름이 이 주소를 가리키게 해서 들어오는 길)
//   - Origin 머리가 있으면 이 화면의 출처여야 한다(다른 페이지의 요청 거절). Sec-Fetch-Site 가 있으면 same-origin·none 만
//   - API 는 실행할 때 만든 일회용 열쇠가 X-Setup-Key 머리에 있어야 한다(없거나 다르면 401). 보내는 본문은 application/json 만
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopback } from '../auth.mjs';
import { SetupInputError } from './config.mjs';

export const SETUP_KEY_HEADER = 'x-setup-key';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const FILES = {
  '/setup': ['index.html', 'text/html; charset=utf-8'],
  '/setup/': ['index.html', 'text/html; charset=utf-8'],
  '/setup/setup.js': ['setup.js', 'text/javascript; charset=utf-8'],
  '/setup/setup.css': ['setup.css', 'text/css; charset=utf-8'],
};
export const SETUP_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const MAX_BODY = 64 * 1024;

const COMMON_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
};

const digest = (s) => createHash('sha256').update(String(s)).digest();

/**
 * 설정 화면 요청을 받을지 → null(받음) | {status, error}. needKey 면 열쇠 머리도 본다.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ port: number, key: string, needKey: boolean }} opts
 */
export function checkSetupRequest(req, { port, key, needKey }) {
  if (!isLoopback(req.socket?.remoteAddress ?? '')) return { status: 403, error: 'not-loopback' };
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!LOOPBACK_NAMES.some((name) => host === `${name}:${port}`)) return { status: 403, error: 'host' };
  const origin = req.headers.origin;
  if (origin !== undefined && !LOOPBACK_NAMES.some((name) => origin.toLowerCase() === `http://${name}:${port}`)) return { status: 403, error: 'origin' };
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return { status: 403, error: 'cross-site' };
  if (needKey) {
    const given = req.headers[SETUP_KEY_HEADER];
    if (typeof given !== 'string' || !given || !timingSafeEqual(digest(given), digest(key))) return { status: 401, error: 'key' };
  }
  return null;
}

function send(res, status, body, headers = {}) {
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    ...COMMON_HEADERS,
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'content-length': data.length,
    ...headers,
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('본문이 너무 큽니다'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('JSON 이 아닙니다'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * @param {{ controller: import('./controller.mjs').SetupController, key: string, port: () => number, log?: (m: string) => void }} opts
 */
export function createSetupHandler({ controller, key, port, log = () => {} }) {
  return async (req, res) => {
    let pathname;
    try { pathname = new URL(req.url ?? '/', 'http://x').pathname; } catch { return send(res, 400, { error: 'bad-url' }); }
    const api = pathname.startsWith('/setup/api/');
    const refused = checkSetupRequest(req, { port: port(), key, needKey: api });
    if (refused) {
      // 본문을 읽지 않고 닫는다
      return send(res, refused.status, { error: refused.error }, { connection: 'close' });
    }
    try {
      if (!api) {
        if (pathname === '/') return send(res, 302, '', { location: '/setup' });
        const file = FILES[pathname];
        if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) return send(res, file ? 405 : 404, { error: file ? 'method' : 'not-found' });
        const data = readFileSync(path.join(PUBLIC_DIR, file[0]));
        res.writeHead(200, { ...COMMON_HEADERS, 'content-type': file[1], 'content-length': data.length, ...(file[0] === 'index.html' ? { 'content-security-policy': SETUP_CSP } : {}) });
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      if (pathname === '/setup/api/state') {
        if (req.method !== 'GET') return send(res, 405, { error: 'method' }, { allow: 'GET' });
        return send(res, 200, controller.state());
      }
      const action = { '/setup/api/apply': 'apply', '/setup/api/restart': 'restart', '/setup/api/stop': 'stop' }[pathname];
      if (!action) return send(res, 404, { error: 'not-found' });
      if (req.method !== 'POST') return send(res, 405, { error: 'method' }, { allow: 'POST' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'content-type' }, { connection: 'close' });
      const body = await readJson(req);
      if (action === 'apply') return send(res, 202, controller.apply(body));
      if (action === 'restart') return send(res, 202, controller.restart());
      await controller.stop();
      return send(res, 200, controller.state());
    } catch (error) {
      if (error instanceof SetupInputError) return send(res, 400, { error: 'input', message: error.message });
      if (error?.status) return send(res, error.status, { error: 'request', message: error.message });
      log(`설정 화면 오류: ${controller.scrub(error?.message ?? error)}`);
      return send(res, 500, { error: 'internal', message: '설정 화면 오류' });
    }
  };
}
