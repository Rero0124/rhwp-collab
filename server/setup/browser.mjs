// 12단계 T2: 운영체제의 기본 브라우저로 주소를 연다(외부 패키지 없이 — 운영체제에 들어 있는 명령).
//   macOS open, Windows cmd 의 start, Linux xdg-open
import { spawn } from 'node:child_process';

/** 여는 명령 → { command, args, options } — 주소는 설정 화면의 것(http://127.0.0.1:<포트>/setup#key=<base64url>)만 받는다 */
export function browserCommand(url, platform = process.platform) {
  // cmd.exe 가 따로 읽는 글자(& | < > ^ " % 등)가 섞이지 않은 주소만 — 열쇠는 base64url 이다
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/[A-Za-z0-9/_.#=-]*$/.test(url)) throw new Error('열 수 없는 주소');
  if (platform === 'darwin') return { command: 'open', args: [url], options: {} };
  if (platform === 'win32') return { command: 'cmd.exe', args: ['/d', '/s', '/c', `start "" "${url}"`], options: { windowsVerbatimArguments: true, windowsHide: true } };
  return { command: 'xdg-open', args: [url], options: {} };
}

/** 연다 → 열었으면 true(명령을 띄운 것까지 — 브라우저가 떴는지는 모른다) */
export function openBrowser(url, { platform = process.platform, spawnFn = spawn } = {}) {
  let cmd;
  try { cmd = browserCommand(url, platform); } catch { return Promise.resolve(false); }
  return new Promise((resolve) => {
    try {
      const child = spawnFn(cmd.command, cmd.args, { stdio: 'ignore', detached: platform !== 'win32', ...cmd.options });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref?.(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}
