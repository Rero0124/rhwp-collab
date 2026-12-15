// 12단계 T2 내부 연결의 자체 서명 인증서: 외부 실행 파일 없이 지은 X.509 를 node:crypto 가 읽고 서명을 확인하며, SAN 에 주소·이름이
// 들어 있고, 브라우저가 받는 조건(cA=false, serverAuth, 398일 이하)에 맞다. 주소가 바뀌거나 만료가 가까우면 새로 만들고, 그 인증서로
// TLS 연결이 SAN 확인까지 통과한다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { CERT_DAYS, certCovers, ensureLanCert, isDnsName, makeSelfSignedCert } from '../setup/cert.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempFiles = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-cert-'));
  dirs.push(d);
  return { certFile: path.join(d, 'tls', 'cert.pem'), keyFile: path.join(d, 'secrets', 'tls-key.pem') };
};
const DAY = 86_400_000;

test('makeSelfSignedCert: SAN 에 IPv4·DNS 이름, 자기 키로 서명, cA 아님, 유효 기간 398일 이하', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  const { cert, key } = makeSelfSignedCert({ ips: ['192.168.0.10', '10.0.0.5', '127.0.0.1'], dnsNames: ['test-pc', 'test-pc.local', 'localhost', '교무실'], now });
  const x = new X509Certificate(cert);
  assert.equal(x.subjectAltName, 'DNS:test-pc, DNS:test-pc.local, DNS:localhost, IP Address:192.168.0.10, IP Address:10.0.0.5, IP Address:127.0.0.1');
  assert.ok(x.verify(x.publicKey), '자체 서명이 맞다');
  assert.equal(x.ca, false);
  assert.equal(x.checkIP('192.168.0.10'), '192.168.0.10');
  assert.equal(x.checkIP('192.168.0.11'), undefined);
  assert.equal(x.checkHost('test-pc.local'), 'test-pc.local');
  assert.deepEqual(x.keyUsage, ['1.3.6.1.5.5.7.3.1'], '확장 키 용도 serverAuth');
  const days = (new Date(x.validTo) - new Date(x.validFrom)) / DAY;
  assert.ok(days <= 398 && days >= CERT_DAYS, `유효 기간 ${days}일`);
  assert.ok(new Date(x.validFrom) < now, '다른 기기의 시계가 조금 늦어도');
  assert.equal(x.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.ok(x.checkPrivateKey(createPrivateKey(key)), '키 짝이 맞다');
  assert.throws(() => makeSelfSignedCert({ ips: [], dnsNames: [] }), /주소가 없다/);
});

test('isDnsName: ASCII 레이블만', () => {
  for (const ok of ['localhost', 'test-pc', 'a.b-c.local']) assert.ok(isDnsName(ok), ok);
  for (const bad of ['', '-x', 'x-', 'a..b', '교무실', 'a b', 'x'.repeat(64)]) assert.ok(!isDnsName(bad), bad);
});

test('certCovers·ensureLanCert: 주소가 같으면 그대로, 새 주소·만료 30일 안이면 새로 만든다(키는 0600)', () => {
  const files = tempFiles();
  const now = new Date();
  const first = ensureLanCert(files, { ips: ['192.168.0.10', '127.0.0.1'], dnsNames: ['test-pc', 'localhost'], now });
  assert.equal(first.created, true);
  if (process.platform !== 'win32') assert.equal(statSync(files.keyFile).mode & 0o777, 0o600);
  const again = ensureLanCert(files, { ips: ['192.168.0.10'], dnsNames: ['localhost'], now });
  assert.equal(again.created, false, '가진 주소의 일부면 그대로');
  assert.equal(again.cert, first.cert);
  const moved = ensureLanCert(files, { ips: ['192.168.0.20', '127.0.0.1'], dnsNames: ['test-pc', 'localhost'], now });
  assert.equal(moved.created, true, '새 주소가 생기면 새로');
  assert.ok(new X509Certificate(moved.cert).checkIP('192.168.0.20'));
  assert.equal(certCovers(moved.cert, { ips: ['192.168.0.20'], now: new Date(now.getTime() + (CERT_DAYS - 31) * DAY) }), true);
  assert.equal(certCovers(moved.cert, { ips: ['192.168.0.20'], now: new Date(now.getTime() + (CERT_DAYS - 29) * DAY) }), false, '만료 30일 안');
  assert.equal(certCovers('not a cert', { ips: [] }), false);
});

test('지은 인증서로 HTTPS 서버를 띄우면 SAN 의 IP 로 확인이 통과하고, SAN 에 없는 이름은 거절된다', async () => {
  const { cert, key } = makeSelfSignedCert({ ips: ['127.0.0.1'], dnsNames: ['localhost'] });
  const server = https.createServer({ cert, key }, (req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const get = (opts) => new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port, path: '/', ca: cert, agent: false, ...opts }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d)); }).on('error', reject);
  });
  try {
    assert.equal(await get({}), 'ok');
    assert.equal(await get({ servername: 'localhost' }), 'ok');
    await assert.rejects(get({ servername: 'other.example' }), /altnames|Hostname|ERR_TLS_CERT_ALTNAME_INVALID/);
    await assert.rejects(get({ ca: undefined }), /self[- ]signed|SELF_SIGNED|unable to verify/i, 'CA 로 주지 않으면 브라우저처럼 믿지 않는다');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
