// 12단계 T1: 저장소가 Windows 에서도 POSIX 와 같은 약속을 지키는가(server/doc-store.mjs 의 syncRename·syncDir·renameReplacing).
// Windows 러너에서 처음 돌렸을 때 저장소를 쓰는 시험이 모두 실패했다 — 디렉터리 fsync 가 EPERM 이고, 바꿔칠 파일을 누가 열고
// 있으면 rename 이 EPERM 이다. 운영체제 갈래는 platform 을 넣어 어디서나 두 갈래를 다 보고, 실제 파일 시험은 지금 운영체제에서 돈다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, constants as FS } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalDocStore, renameReplacing, syncDir, syncRename } from '../doc-store.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'cc-rhwp-t1-')); dirs.push(d); return d; };
const failure = (code) => Object.assign(new Error(code), { code });

test('syncRename·syncDir: POSIX 는 디렉터리를 fsync, Windows 는 바꾼 파일을 쓰기로 열어 fsync 하고 지운 뒤에는 건너뛴다', async () => {
  const file = path.join('room', 'meta.json');
  for (const platform of ['linux', 'darwin']) {
    const calls = [];
    await syncRename(file, { platform, fsync: async (...a) => { calls.push(a); } });
    await syncDir('rooms', { platform, fsync: async (...a) => { calls.push(a); } });
    assert.deepEqual(calls, [['room'], ['rooms']], platform);
  }
  const calls = [];
  await syncRename(file, { platform: 'win32', fsync: async (...a) => { calls.push(a); } });
  await syncDir('rooms', { platform: 'win32', fsync: async (...a) => { calls.push(a); } });
  assert.deepEqual(calls, [[file, FS.O_RDWR]], '디렉터리는 fsync 하지 않는다(EPERM)');
});

test('renameReplacing: Windows 는 대상이 열려 있어 거절되면(EPERM·EACCES·EBUSY) 기다렸다 다시, 그 밖의 오류와 POSIX 는 바로 던진다', async () => {
  const flaky = (codes) => {
    const seen = [];
    return { seen, rename: async (a, b) => { seen.push([a, b]); const code = codes.shift(); if (code) throw failure(code); } };
  };
  const waits = [1, 1, 1];
  const ok = flaky(['EPERM', 'EBUSY', 'EACCES']);
  await renameReplacing('a.tmp', 'a', { platform: 'win32', rename: ok.rename, waits });
  assert.equal(ok.seen.length, 4, '세 번 거절된 뒤 네 번째에 바꾼다');
  const never = flaky(['EPERM', 'EPERM', 'EPERM', 'EPERM']);
  await assert.rejects(renameReplacing('a.tmp', 'a', { platform: 'win32', rename: never.rename, waits }), { code: 'EPERM' });
  assert.equal(never.seen.length, 4, '정한 만큼만 기다린다');
  const other = flaky(['ENOENT']);
  await assert.rejects(renameReplacing('a.tmp', 'a', { platform: 'win32', rename: other.rename, waits }), { code: 'ENOENT' });
  assert.equal(other.seen.length, 1);
  const posix = flaky(['EPERM']);
  await assert.rejects(renameReplacing('a.tmp', 'a', { platform: 'linux', rename: posix.rename, waits }), { code: 'EPERM' });
  assert.equal(posix.seen.length, 1, 'POSIX 의 EPERM 은 진짜 권한 오류다');
});

test('LocalDocStore: 저장본·meta 를 누가 읽는 중이어도(파일이 열려 있어도) 저장·세대 전환·방 지우기가 된다', async () => {
  const store = new LocalDocStore(tempDir());
  const hwpx = (text) => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(text)]);
  await store.setBase('r1', { baseSeq: 0, data: hwpx('base-1'), engine: 'e', generation: 0 });
  await store.saveDoc('r1', { seq: 1, data: hwpx('doc-1') });
  const dir = store.dir('r1');
  // 내려받기·불러오기가 읽는 중인 것처럼 저장본·meta·기준점을 열어 두고, 조금 뒤 닫는다
  const held = await Promise.all(['doc.hwpx', 'meta.json', 'base.hwpx'].map((f) => open(path.join(dir, f), 'r')));
  const release = new Promise((r) => setTimeout(r, 150)).then(() => Promise.all(held.map((h) => h.close())));
  await store.saveDoc('r1', { seq: 2, data: hwpx('doc-2') });
  await store.setBase('r1', { baseSeq: 2, data: hwpx('base-2'), engine: 'e', generation: 1 });
  await release;
  const doc = await store.readDoc('r1');
  assert.equal(doc.seq, 2);
  assert.equal(doc.data.toString('latin1').slice(4), 'doc-2');
  const saved = await store.load('r1');
  assert.equal(saved.meta.generation, 1);
  assert.equal(saved.base.toString('latin1').slice(4), 'base-2');
  // 방 지우기도 안의 파일이 잠깐 열려 있어도 된다
  const reader = await open(path.join(dir, 'meta.json'), 'r');
  setTimeout(() => reader.close(), 150);
  assert.equal(await store.remove('r1'), true);
  assert.equal(await store.load('r1'), null);
});
