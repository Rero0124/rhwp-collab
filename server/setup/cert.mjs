// 12단계 T2: 내부 연결(학교·회사 안)의 자체 서명 인증서.
//
// Windows 에는 openssl 이 없어서 외부 실행 파일 없이 만든다. 의존성을 더하지 않으려고 X.509 v3 인증서의 DER 을 여기서 직접 짓고
// Node 의 crypto 로 서명한다(ECDSA P-256 + SHA-256 — 지금의 크롬·엣지·사파리·파이어폭스가 모두 받는다). 지은 인증서는
// node:crypto 의 X509Certificate 로 다시 읽어 확인한다(시험: server/test/setup-cert.test.mjs).
//
// 브라우저가 받는 조건에 맞춘다:
//   - 주소는 SAN 에만 둔다(크롬은 CN 을 보지 않는다). 이 PC 의 내부망 IPv4 주소들, 호스트 이름, 루프백
//   - 기본 제약 cA=false(파이어폭스는 CA 인증서를 서버 인증서로 쓰면 넘길 수도 없게 막는다), 키 용도 digitalSignature,
//     확장 키 용도 serverAuth
//   - 유효 기간 398일 이하(애플: 825일을 넘는 TLS 인증서는 사파리가 받지 않는다 — 넉넉히 짧게)
// 주소가 바뀌었거나(새 주소가 SAN 에 없음) 만료가 30일 안이면 새로 만든다. 새로 만들면 브라우저 경고를 다시 넘겨야 한다.
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { writePrivateFile } from './files.mjs';

/** 인증서 유효 기간(일) — 시작을 하루 앞당기므로 모두 398일 */
export const CERT_DAYS = 397;
/** 만료가 이만큼 남으면 새로 만든다(일) */
export const CERT_RENEW_DAYS = 30;

// ── DER ────────────────────────────────────────────────────────────────────
const derLength = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
/** 양의 정수(큰 끝 바이트) */
const integer = (bytes) => {
  let b = Buffer.from(bytes);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
};
const oid = (dotted) => {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
};
const utf8String = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const octetString = (b) => tlv(0x04, b);
const bitString = (b, unusedBits = 0) => tlv(0x03, Buffer.from([unusedBits]), b);
const boolean = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
/** 2050년 앞은 UTCTime, 그 뒤는 GeneralizedTime(RFC 5280 4.1.2.5) */
const time = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y).slice(2)}${rest}`)) : tlv(0x18, Buffer.from(`${y}${rest}`));
};
const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [boolean(true)] : []), octetString(value));

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

/** SAN 에 넣을 수 있는 DNS 이름(ASCII 레이블만 — 한글 컴퓨터 이름 등은 뺀다) */
export const isDnsName = (name) => typeof name === 'string' && name.length <= 253
  && /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name);

const ipBytes = (ip) => Buffer.from(ip.split('.').map(Number));

/**
 * 자체 서명 서버 인증서를 짓는다 → { cert, key } (PEM). ips 는 IPv4 주소, dnsNames 는 DNS 이름.
 * @param {{ ips?: string[], dnsNames?: string[], commonName?: string, days?: number, now?: Date }} opts
 */
export function makeSelfSignedCert({ ips = [], dnsNames = [], commonName = 'rhwp-collab', days = CERT_DAYS, now = new Date() } = {}) {
  const v4 = [...new Set(ips)].filter((ip) => isIP(ip) === 4);
  const names = [...new Set(dnsNames.map((n) => n.toLowerCase()))].filter(isDnsName);
  if (v4.length + names.length === 0) throw new Error('인증서에 넣을 주소가 없다');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01; // 양수, 0 이 아닌 첫 바이트
  const notBefore = new Date(now.getTime() - 86_400_000); // 다른 기기의 시계가 조금 늦어도
  const notAfter = new Date(now.getTime() + days * 86_400_000);
  const name = seq(
    set(seq(oid(OID.organization), utf8String('rhwp-collab'))),
    set(seq(oid(OID.commonName), utf8String(commonName))),
  );
  const altNames = seq(
    ...names.map((n) => tlv(0x82, Buffer.from(n, 'ascii'))), // dNSName [2] IA5String
    ...v4.map((ip) => tlv(0x87, ipBytes(ip))), // iPAddress [7] OCTET STRING
  );
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  const tbs = seq(
    tlv(0xa0, integer([2])), // v3
    integer(serial),
    algorithm,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    tlv(0xa3, seq(
      extension(OID.basicConstraints, seq(), true), // cA 기본값 false
      extension(OID.keyUsage, bitString(Buffer.from([0x80]), 7), true), // digitalSignature
      extension(OID.extKeyUsage, seq(oid(OID.serverAuth))),
      extension(OID.subjectAltName, altNames),
      extension(OID.subjectKeyIdentifier, octetString(createHash('sha1').update(spki).digest())),
    )),
  );
  const signature = sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, algorithm, bitString(signature));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** 이 인증서를 그대로 쓸 수 있는가 — 모든 주소·이름이 SAN 에 있고, 만료가 CERT_RENEW_DAYS 넘게 남았다 */
export function certCovers(pem, { ips = [], dnsNames = [], now = new Date() } = {}) {
  let x509;
  try { x509 = new X509Certificate(pem); } catch { return false; }
  if (new Date(x509.validTo).getTime() - now.getTime() < CERT_RENEW_DAYS * 86_400_000) return false;
  if (new Date(x509.validFrom).getTime() > now.getTime()) return false;
  if (!ips.every((ip) => x509.checkIP(ip) === ip)) return false;
  return dnsNames.filter(isDnsName).every((n) => x509.checkHost(n, { wildcards: false }) !== undefined);
}

/**
 * 설정 폴더의 인증서를 쓰거나(주소가 맞고 만료가 멀면) 새로 만든다 → { cert, key, created }. 키 파일은 이 사용자만 읽게 둔다.
 * @param {{ certFile: string, keyFile: string }} files
 */
export function ensureLanCert({ certFile, keyFile }, { ips, dnsNames, now = new Date() }) {
  if (existsSync(certFile) && existsSync(keyFile)) {
    const cert = readFileSync(certFile, 'utf8');
    if (certCovers(cert, { ips, dnsNames, now })) return { cert, key: readFileSync(keyFile, 'utf8'), created: false };
  }
  const made = makeSelfSignedCert({ ips, dnsNames, now });
  writePrivateFile(keyFile, made.key);
  writePrivateFile(certFile, made.cert);
  return { ...made, created: true };
}
