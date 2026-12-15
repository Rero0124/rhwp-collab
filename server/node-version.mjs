// 9단계 Q6: 서버가 도는 Node.js 판. 서버는 collab-client 의 TypeScript 파일(분류표 catalog.ts·엔진 engine.ts)을 그대로
// import 한다 — Node 가 타입을 벗겨 읽는 판이어야 한다. 그 판이 기본이 된 것은 22.18.0(22 판)과 23.6.0 이다. 그 앞 판은
// .ts import 에서 ERR_UNKNOWN_FILE_EXTENSION 으로 멈춰 까닭을 알기 어렵다 — 그래서 서버가 .ts 를 읽기 전에 판을 보고 분명한
// 말로 멈춘다. server/package.json·collab-client/package.json 의 engines 와 README 의 "필요한 것"이 같은 범위다.
// (f6 이 잰 것: 22.18.0·23.6.0 통과, 22.17.1·23.5.0 은 .ts import 에서 멈춤 — docs/collab-stage9.md Q6)

export const NODE_RANGE = '^22.18.0 || >=23.6.0';

/** 판 문자열("22.18.0", "v24.1.0")이 범위 안인가 */
export function nodeVersionOk(version = process.versions.node) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major >= 24;
}

/**
 * 판이 맞아도 TypeScript 벗기기를 빼고 지은 Node 가 있다(배포판 꾸러미 — 예: Ubuntu 의 apt nodejs 는
 * `process.features.typescript` 가 false). 그 Node 도 .ts import 에서 ERR_UNKNOWN_FILE_EXTENSION 으로 멈추므로 기능을 직접 본다.
 * 이 값이 없는 옛 판은 판 검사에 맡긴다.
 */
export function nodeTypeScriptOk(features = process.features) {
  const ts = features?.typescript;
  return ts === undefined || (ts !== false && ts !== null);
}

/** 범위 밖이거나 TypeScript 를 읽지 못하는 빌드면 까닭을 담은 Error 를 던진다 */
export function assertNodeVersion(version = process.versions.node, features = process.features) {
  const shown = `v${String(version).replace(/^v/, '')}`;
  if (!nodeVersionOk(version)) {
    throw new Error(`이 서버는 Node.js ${NODE_RANGE} 에서 돈다(TypeScript 파일을 그대로 읽는 판) — 지금 ${shown}. Node.js 를 올린 뒤 다시 띄운다`);
  }
  if (!nodeTypeScriptOk(features)) {
    throw new Error(`이 Node.js(${shown})는 TypeScript 파일을 읽는 기능을 빼고 지은 빌드다(process.features.typescript 가 false — 배포판 패키지에 흔함). nodejs.org 의 공식 빌드로 띄운다`);
  }
}
