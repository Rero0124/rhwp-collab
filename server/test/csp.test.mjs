// 9단계 P7 검증: 끼워 쓰기 출처 목록(COLLAB_EMBED_ORIGINS)이 부품 전용이 아니어도 편집기 HTML 의 frame-ancestors 가 되고,
// 전체 정책(COLLAB_CSP=recommended 또는 문자열)을 낼 수 있으며, 업로드 페이지는 인라인 해시로 만든 정책을 받는다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../server.mjs';
import { UPLOAD_PAGE } from '../http.mjs';
import { RECOMMENDED_CSP, editorCsp, embedSources, uploadCsp } from '../csp.mjs';

const dirs = [];
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function fakeStudio() {
  const site = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-p7-'));
  dirs.push(site);
  writeFileSync(path.join(site, 'index.html'), '<!doctype html><title>studio</title>');
  mkdirSync(path.join(site, 'assets'));
  writeFileSync(path.join(site, 'assets', 'index-abc.js'), 'console.log(1)');
  return site;
}
async function serve(opts) {
  const s = startServer({ port: 0, log: () => {}, canonical: false, ...opts });
  servers.push(s);
  await s.ready;
  return `http://127.0.0.1:${s.port}`;
}
const cspOf = async (url, headers = {}) => (await fetch(url, { headers })).headers.get('content-security-policy');

test('embedSources: 출처와 self·none, none 은 혼자만, 출처가 아니면 거부, 부품 전용은 낱말을 받지 않음', () => {
  assert.deepEqual(embedSources(['https://docs.example.com', 'http://127.0.0.1:7710']), ['https://docs.example.com', 'http://127.0.0.1:7710']);
  assert.deepEqual(embedSources(['self', 'https://docs.example.com']), ["'self'", 'https://docs.example.com']);
  assert.deepEqual(embedSources(['NONE']), ["'none'"]);
  assert.throws(() => embedSources(['none', 'self']), /혼자만/);
  assert.throws(() => embedSources(['https://docs.example.com/path']), /출처/);
  assert.throws(() => embedSources(['*']), /출처/);
  assert.throws(() => embedSources(['self'], { embedOnly: true }), /부모 페이지의 출처/);
});

test('editorCsp: 목록만이면 frame-ancestors, recommended 면 권장 정책 + frame-ancestors, 문자열은 그대로, frame-ancestors 를 직접 쓰면 거부', () => {
  assert.equal(editorCsp(), null);
  assert.equal(editorCsp({ sources: ["'none'"] }), "frame-ancestors 'none'");
  assert.equal(editorCsp({ csp: 'recommended' }), RECOMMENDED_CSP);
  assert.equal(editorCsp({ csp: 'recommended', sources: ['https://docs.example.com'] }), `${RECOMMENDED_CSP}; frame-ancestors https://docs.example.com`);
  assert.equal(editorCsp({ csp: "default-src 'self'", sources: ["'self'"] }), "default-src 'self'; frame-ancestors 'self'");
  assert.throws(() => editorCsp({ csp: "default-src 'self'; Frame-Ancestors 'none'" }), /frame-ancestors/);
  assert.match(RECOMMENDED_CSP, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(RECOMMENDED_CSP, /script-src[^;]*'unsafe-inline'/, '스크립트는 인라인을 받지 않는다');
});

test('uploadCsp: recommended 면 업로드 페이지의 인라인 스크립트·스타일 해시로, 아니면 frame-ancestors 만', () => {
  const html = readFileSync(UPLOAD_PAGE, 'utf8');
  const policy = uploadCsp(html, { csp: 'recommended', sources: ['https://docs.example.com'] });
  const hashes = (tag) => [...html.matchAll(new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi'))]
    .filter((m) => !/\bsrc\s*=/.test(m[1] ?? ''))
    .map((m) => `'sha256-${createHash('sha256').update(m[2]).digest('base64')}'`);
  assert.ok(hashes('script').length >= 1 && hashes('style').length >= 1, '업로드 페이지에는 인라인 스크립트·스타일이 있다');
  for (const h of [...hashes('script'), ...hashes('style')]) assert.ok(policy.includes(h), h);
  assert.match(policy, /^default-src 'none'; /);
  assert.match(policy, /frame-ancestors https:\/\/docs\.example\.com$/);
  assert.equal(uploadCsp(html, { sources: ["'none'"] }), "frame-ancestors 'none'");
  assert.equal(uploadCsp(html), null);
});

test('HTTP: 부품 전용이 아니어도 끼워 쓰기 출처 목록이면 편집기 HTML 에 frame-ancestors(다른 파일에는 없음), 업로드 페이지도', async () => {
  const site = fakeStudio();
  const base = await serve({ staticDir: site, embedOrigins: ['https://docs.example.com'] });
  assert.equal(await cspOf(`${base}/`, { 'sec-fetch-dest': 'document' }), 'frame-ancestors https://docs.example.com', '최상위로 열어도 편집기는 열린다(부품 전용이 아님)');
  assert.equal((await fetch(`${base}/`, { headers: { 'sec-fetch-dest': 'document' } })).status, 200);
  assert.equal(await cspOf(`${base}/assets/index-abc.js`), null, 'HTML 이 아닌 파일');
  assert.equal(await cspOf(`${base}/upload`), 'frame-ancestors https://docs.example.com');
  const none = await serve({ staticDir: site, embedOrigins: ['none'] });
  assert.equal(await cspOf(`${none}/`), "frame-ancestors 'none'");
  const plain = await serve({ staticDir: site });
  assert.equal(await cspOf(`${plain}/`), null, '목록이 없으면 지금처럼 아무것도 싣지 않음');
});

test('HTTP: COLLAB_CSP=recommended 면 편집기 HTML 에 권장 정책 + frame-ancestors, 업로드 페이지는 해시 정책, 직접 준 정책 문자열도', async () => {
  const site = fakeStudio();
  const base = await serve({ staticDir: site, embedOrigins: ['self'], csp: 'recommended' });
  assert.equal(await cspOf(`${base}/`), `${RECOMMENDED_CSP}; frame-ancestors 'self'`);
  assert.match(await cspOf(`${base}/upload`), /^default-src 'none'; script-src 'sha256-/);
  const custom = await serve({ staticDir: site, csp: "default-src 'self'" });
  assert.equal(await cspOf(`${custom}/index.html`), "default-src 'self'");
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, csp: "frame-ancestors 'none'" }), /COLLAB_EMBED_ORIGINS/);
  assert.throws(() => startServer({ port: 0, log: () => {}, canonical: false, embedOrigins: ['https://x.example/a'] }), /출처/);
});
