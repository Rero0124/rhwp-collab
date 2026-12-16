#!/usr/bin/env node
// 12단계 T2: 꾸러미의 시작 파일(start.bat·start.command·start.sh)이 부르는 시작점.
//
//   node server/start.mjs [--data <설정 폴더>] [--setup-port <포트>] [--no-browser]
//
// 설정 폴더(기본: 꾸러미 옆 data/)의 설정을 읽어 고른 방식으로 공동편집 서버를 이 프로세스에서 띄우고(server.mjs 의 startServer),
// 이 PC 에서만 열리는 설정 화면(http://127.0.0.1:<설정 포트>/setup)을 기본 브라우저로 연다. 처음 실행이면 설정 화면만 띄운다.
// 설정 화면의 열쇠는 실행할 때마다 새로 만든다(주소 조각 #key= 로 넘긴다 — 브라우저 밖으로 나가지 않는다).
// 편집기 정적 파일은 꾸러미의 target/studio 를 쓴다. 이 창을 닫거나 Ctrl+C 를 누르면 서버와 터널이 함께 멈춘다.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startServer } from './server.mjs';
import { openBrowser } from './setup/browser.mjs';
import { DEFAULT_SETUP_PORT, dataPaths } from './setup/config.mjs';
import { SetupController } from './setup/controller.mjs';
import { createSetupHandler } from './setup/handler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

const usage = `쓰는 법: node server/start.mjs [--data <설정 폴더>] [--setup-port <포트>] [--no-browser]
  --data        설정·문서를 둘 폴더(기본: ${path.join(packageRoot, 'data')})
  --setup-port  설정 화면의 포트(기본: ${DEFAULT_SETUP_PORT}, 쓰고 있으면 빈 포트)
  --no-browser  브라우저를 열지 않고 설정 화면 주소만 찍는다`;

let values;
try {
  ({ values } = parseArgs({
    options: {
      data: { type: 'string' },
      'setup-port': { type: 'string' },
      'no-browser': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (error) {
  console.error(`${error.message}\n${usage}`);
  process.exit(2);
}
if (values.help) { console.log(usage); process.exit(0); }

const dataDir = path.resolve(values.data ?? path.join(packageRoot, 'data'));
const setupPort = values['setup-port'] === undefined ? DEFAULT_SETUP_PORT : Number(values['setup-port']);
if (!Number.isInteger(setupPort) || setupPort < 0 || setupPort > 65535) { console.error(`--setup-port 는 0~65535 의 수입니다\n${usage}`); process.exit(2); }
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const paths = dataPaths(dataDir);
const controller = new SetupController({
  paths,
  staticDir: path.join(packageRoot, 'target', 'studio'),
  startServerFn: startServer,
  out: (line) => console.log(line),
});
const key = randomBytes(32).toString('base64url');
const setupServer = http.createServer();
setupServer.on('request', createSetupHandler({ controller, key, port: () => setupServer.address().port, log: (m) => console.log(m) }));

/** 설정 화면을 연다 — 포트를 쓰고 있으면 빈 포트로 */
function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { setupServer.off('listening', onListening); reject(error); };
    const onListening = () => { setupServer.off('error', onError); resolve(); };
    setupServer.once('error', onError);
    setupServer.once('listening', onListening);
    setupServer.listen(port, '127.0.0.1');
  });
}
try {
  await listen(setupPort);
} catch (error) {
  if (error.code !== 'EADDRINUSE' || setupPort === 0) { console.error(`설정 화면을 열지 못했습니다: ${error.message}`); process.exit(1); }
  await listen(0);
}

const setupUrl = `http://127.0.0.1:${setupServer.address().port}/setup#key=${key}`;
console.log(`rhwp-collab 설정 화면: ${setupUrl}`);
console.log('브라우저가 열리지 않으면 위 주소를 브라우저 주소창에 붙여 넣으세요. 이 창을 닫으면 공동편집 서버도 멈춥니다.');
if (controller.config) controller.restart();
else console.log('처음 실행입니다 — 설정 화면에서 접속 방식을 고르세요.');
if (!values['no-browser']) {
  const opened = await openBrowser(setupUrl);
  if (!opened) console.log('브라우저를 열지 못했습니다. 위 주소를 직접 여세요.');
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('멈추는 중입니다…');
  setupServer.close();
  setupServer.closeAllConnections?.();
  try { await controller.stop({ quiet: true }); } finally { process.exit(0); }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.once(signal, shutdown); } catch { /* 이 운영체제에 없는 신호 */ }
}
process.once('exit', () => controller.killNow());
