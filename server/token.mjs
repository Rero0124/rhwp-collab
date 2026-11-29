#!/usr/bin/env node
// HS256 토큰 발급 도구 (5단계 D1, 규약 docs/collab-protocol.md §2). 시험과 혼자·소규모 사용을 위한 것이다 —
// 바깥 시스템은 자기 JWT 라이브러리로 같은 클레임의 토큰을 만든다.
//
//   node server/token.mjs --new-secret                     32바이트 무작위 비밀키(base64url)를 찍는다
//   node server/token.mjs --room <방|*> [--scope "edit"] [--name 이름] [--sub 식별자] [--ttl 24h]
//
// 비밀키는 COLLAB_AUTH_SECRET 또는 COLLAB_AUTH_SECRET_FILE(또는 --secret-file)에서 읽는다(서버와 같은 변수).
// 토큰만 표준 출력에 찍는다. 비밀키·토큰을 저장소 안에 두지 않는다(공개 저장소).
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { JOIN_SCOPES, MIN_SECRET_BYTES, SCOPES, parseDuration, signHs256 } from './auth.mjs';

const usage = `쓰는 법:
  node server/token.mjs --new-secret
  node server/token.mjs --room <방|*> [--scope "edit"] [--name 이름] [--sub 식별자] [--ttl 24h] [--secret-file 경로]
권한(--scope, 공백으로 구분): ${SCOPES.join(', ')} — 없으면 edit(토큰에 scope 로 적는다 — 운영 꼴 서버는 권한 없는 토큰을 받지 않는다)`;

const { values } = parseArgs({
  options: {
    'new-secret': { type: 'boolean' },
    room: { type: 'string' },
    scope: { type: 'string' },
    name: { type: 'string' },
    sub: { type: 'string' },
    ttl: { type: 'string', default: '24h' },
    'secret-file': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const fail = (message) => { console.error(`token: ${message}\n${usage}`); process.exit(2); };

if (values.help) { console.log(usage); process.exit(0); }
if (values['new-secret']) {
  console.log(randomBytes(32).toString('base64url'));
  process.exit(0);
}
if (!values.room) fail('--room 이 필요합니다');

const file = values['secret-file'] ?? process.env.COLLAB_AUTH_SECRET_FILE;
const secret = process.env.COLLAB_AUTH_SECRET || (file ? readFileSync(file, 'utf8').replace(/\r?\n$/, '') : '');
if (!secret) fail('비밀키가 없습니다 (COLLAB_AUTH_SECRET 또는 COLLAB_AUTH_SECRET_FILE)');
if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) fail(`비밀키는 ${MIN_SECRET_BYTES}바이트 이상이어야 합니다`);

// 9단계 P4: 권한을 주지 않으면 edit 를 토큰에 적는다(운영 꼴 서버는 scope·roles 없는 토큰을 거절한다)
const scopes = values.scope ? values.scope.split(/\s+/).filter(Boolean) : ['edit'];
const unknown = scopes.filter((s) => !SCOPES.includes(s));
if (unknown.length) fail(`모르는 권한: ${unknown.join(', ')}`);

// 9단계 Q13: 모든 방 토큰에 입장 권한 — 운영 꼴 서버(COLLAB_WILDCARD_ROOM=create)는 방에 들어가거나 문서를 받는 데 받지 않는다
if (values.room === '*' && scopes.some((s) => JOIN_SCOPES.includes(s))) {
  console.error(`token: 경고 — room '*' 에 입장 권한(${scopes.filter((s) => JOIN_SCOPES.includes(s)).join(' ')})을 줬다. 운영 꼴 서버는 모든 방 토큰을 방 만들기(create)에만 받는다 — 방에 들어갈 토큰은 --room <방 이름> 으로 만든다`);
}

const now = Math.floor(Date.now() / 1000);
const claims = {
  sub: values.sub ?? (values.name ? `user:${values.name}` : `user:${randomBytes(4).toString('hex')}`),
  ...(values.name ? { name: values.name } : {}),
  room: values.room,
  scope: scopes.join(' '),
  iat: now,
  exp: now + parseDuration(values.ttl, 86_400),
};
console.log(signHs256(claims, secret));
