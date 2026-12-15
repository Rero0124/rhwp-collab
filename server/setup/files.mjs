// 12단계 T2: 설정 폴더의 파일 쓰기. 비밀값(서명 키·관리 키·터널 토큰·인증서 키)은 이 사용자만 읽게 둔다 —
// POSIX 는 0600, Windows 는 icacls 로 물려받은 권한을 끊고 지금 사용자에게만 준다(운영체제에 들어 있는 명령, 실패해도 계속).
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmpSeq = 0;
/** 같은 폴더의 임시 파일에 쓴 뒤 바꿔 넣는다(쓰다 끊겨도 반쪽 파일이 남지 않게) */
export function writeFileAtomic(file, data, { mode = 0o644 } = {}) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${tmpSeq++}.tmp`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode); // umask 와 상관없이
  renameSync(tmp, file);
}

/** Windows: 이 파일의 권한을 지금 사용자 하나로 좁힌다(가능한 만큼 — icacls 가 없거나 실패하면 그대로 둔다) */
export function restrictToUser(file, { platform = process.platform, run = spawnSync } = {}) {
  if (platform !== 'win32') return true;
  let user = process.env.USERNAME;
  try { user ||= os.userInfo().username; } catch { /* 없음 */ }
  if (!user) return false;
  const domain = process.env.USERDOMAIN;
  const who = domain ? `${domain}\\${user}` : user;
  try {
    const r = run('icacls', [file, '/inheritance:r', '/grant:r', `${who}:F`], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 비밀값 파일: 0600(POSIX) + 사용자 하나로 좁힘(Windows) */
export function writePrivateFile(file, data, opts = {}) {
  writeFileAtomic(file, data, { mode: 0o600 });
  restrictToUser(file, opts);
}

/** 파일을 읽어 끝 줄바꿈 하나를 뗀다(서버의 *_FILE 과 같은 규칙) */
export const readTrimmed = (file) => readFileSync(file, 'utf8').replace(/\r?\n$/, '');
