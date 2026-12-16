// S3-3 영속 저장 (docs/collab-stage3.md S3-3, 결정 2026-11-26 "계보 보존"). 저장소는 인터페이스(DocStore)로 두고
// 로컬 디스크 구현만 만든다.
//
// 방 디렉터리(`<root>/<방 이름을 안전하게 바꾼 것>/`):
//   base.hwp | base.hwpx  기준점 — 이 세대의 모든 문서가 출발한 바이트(처음 base 또는 세대 전환 때 정본을 내보내
//                         정본도 다시 읽은 바이트). 복원은 이것 + 기록만 쓴다.
//   log.jsonl             기준점 뒤 기록 전부, 한 줄에 한 묶음 {seq, clientId, entries, batchId?}. 세대 전환 때만 비운다.
//                         (기록 안의 state 항목도 기준점이지만 파일에서는 지우지 않는다 — 재생하면 같은 바이트를
//                         다시 읽으므로 결과가 같다. welcome 의 기준점은 메모리에서 고른다.)
//   doc.hwp | doc.hwpx    사용자 저장본("원본 파일에 저장"). 정본을 내보낸 것. 재생 기준으로 쓰지 않는다
//                         (엔진 업그레이드 때 마지막 seq 까지 덮고 있으면 새 기준점으로만).
//   meta.json             {room, generation, baseSeq, engine, baseFormat, docSeq, docFormat, encryptedSource?, roundtrip?,
//                         docLoss?(9단계 P2: 저장본을 쓸 때 rhwp 가 알린 잃음 {seq, count, losses, known}),
//                         lastActive?(9단계 P6: 방을 메모리에서 내린 때·서버를 닫은 때 — 보존 기한의 기준), savedAt}
//
// 쓰기 규칙: 기록은 매 묶음 덧붙이고 fsync 한 뒤에 돌아온다(방송은 그다음). 파일은 임시 파일에 쓰고 fsync →
// rename(원자적) → 디렉터리 fsync(Windows 는 바꾼 파일 fsync — 아래 syncRename). 세대 전환은 base → meta → 기록 비우기
// 순서라, 어느 단계에서 죽어도 다시 열면 (meta 의 baseSeq 와 기록의 seq 로) 일관된 상태가 나온다 — 기록 중 baseSeq
// 이하인 줄은 건너뛴다.
import { promises as fs, constants as FS } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * @typedef {{ seq: number, clientId: string, entries: unknown[], batchId?: string }} LogItem
 * @typedef {{ room: string, generation: number, baseSeq: number, engine: string, baseFormat: 'hwp'|'hwpx',
 *   docSeq: number|null, docFormat: 'hwp'|'hwpx'|null, encryptedSource?: true, roundtrip?: object, savedAt: string }} Meta
 * @typedef {{ meta: Meta, base: Buffer, log: LogItem[], doc: Buffer|null }} Saved
 *
 * @typedef {object} DocStore
 * @property {(room: string) => Promise<Saved|null>} load
 * @property {(room: string, item: LogItem) => Promise<void>} append
 * @property {(room: string, b: { baseSeq: number, data: Buffer, engine: string, generation: number }) => Promise<Meta>} setBase
 * @property {(room: string, d: { seq: number, data: Buffer, loss?: object|null }) => Promise<Meta>} saveDoc
 * @property {(room: string, docLoss: object) => Promise<Meta>} setDocLoss
 * @property {(room: string) => Promise<{seq: number, data: Buffer, docLoss?: object}|null>} [readDoc] 9단계 Q1 사용자 저장본 읽기
 * @property {(room: string) => Promise<boolean>} [remove] 9단계 P6 방 지우기
 * @property {(room: string) => Promise<Meta>} [touch] 9단계 P6 마지막 활동 시각
 * @property {() => Promise<string[]>} [rooms] 저장된 방 이름들(보존 기한이 훑는다)
 * @property {() => Promise<string[]>} rooms
 */

const HWP3_SIGNATURE = Buffer.from('HWP Document File');

/** 원본 바이트로 형식을 가린다 — HWPX 는 ZIP(PK), HWP 는 CFB, HWP3 는 "HWP Document File" 머리(HWP 계열로 둔다). */
/** 10단계 R3: HWP 3.0 문서인가(머리 글자). formatOf 는 HWP3 도 'hwp' 로 본다 — rhwp 가 HWP5 로 저장하는 계열이라 */
export const isHwp3 = (raw) => raw.length >= HWP3_SIGNATURE.length && Buffer.from(raw.buffer, raw.byteOffset, HWP3_SIGNATURE.length).equals(HWP3_SIGNATURE);

export function formatOf(raw) {
  if (raw.length >= 4 && raw[0] === 0x50 && raw[1] === 0x4b) return 'hwpx';
  if (raw.length >= 8 && raw.readUInt32BE(0) === 0xd0cf11e0) return 'hwp';
  if (raw.length >= HWP3_SIGNATURE.length && Buffer.from(raw.buffer, raw.byteOffset, HWP3_SIGNATURE.length).equals(HWP3_SIGNATURE)) return 'hwp';
  throw new Error('HWP·HWPX 가 아니다');
}

/** 방 이름 → 디렉터리 이름. 경로 문자를 쓰지 않고(탈출 방지), 사람이 알아보게 앞부분을 남긴다. */
export function roomDirName(room) {
  const readable = room.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 40);
  const hash = createHash('sha256').update(room).digest('hex').slice(0, 16);
  return `${readable || 'room'}-${hash}`;
}

async function fsyncPath(p, flags = FS.O_RDONLY) {
  const fh = await fs.open(p, flags);
  try { await fh.sync(); } finally { await fh.close(); }
}

// 12단계 T1: Windows 에서도 같은 약속(돌아오면 바꾼 것이 디스크에 남고, 중간 상태는 보이지 않는다)을 지킨다.
//  - Windows 는 디렉터리를 fsync 할 수 없다(EPERM). NTFS 는 이름 바꾸기를 메타데이터 저널에 쓰고, 파일을 fsync(FlushFileBuffers)
//    하면 그 파일의 메타데이터를 저널과 함께 디스크로 보낸다 — 그래서 바꾼 파일을 쓰기로 열어(읽기 핸들은 fsync 가 거절된다)
//    fsync 한다. 방 폴더를 지운 뒤에는 굳힐 파일이 없다 — 디렉터리 fsync 를 건너뛴다.
//  - Windows 는 바꿔칠 대상을 누가 열고 있으면(같은 때 내려받기·불러오기가 읽는 중) rename 을 EPERM·EACCES·EBUSY 로 거절한다.
//    읽기는 곧 끝나므로 잠깐씩 기다리며 다시 한다. POSIX 는 열려 있어도 바꾼다 — 다시 하지 않는다(그 오류는 진짜 권한 오류다).
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_WAITS_MS = [10, 20, 40, 80, 160, 320, 500, 1000];

/** 이름 바꾸기(file 로 바꾼 것)를 디스크에 굳힌다 */
export async function syncRename(file, { platform = process.platform, fsync = fsyncPath } = {}) {
  if (platform === 'win32') return fsync(file, FS.O_RDWR);
  return fsync(path.dirname(file));
}

/** 디렉터리 안의 지우기를 디스크에 굳힌다(Windows 는 할 수 없다 — 건너뜀) */
export async function syncDir(dir, { platform = process.platform, fsync = fsyncPath } = {}) {
  if (platform === 'win32') return undefined;
  return fsync(dir);
}

/** 대상을 바꿔치는 rename — Windows 에서 대상이 잠깐 열려 있으면 기다렸다 다시(모두 합쳐 약 2초) */
export async function renameReplacing(from, to, { platform = process.platform, rename = fs.rename, waits = RENAME_WAITS_MS } = {}) {
  for (let i = 0; ; i += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (platform !== 'win32' || !RENAME_RETRY_CODES.has(error?.code) || i >= waits.length) throw error;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** 임시 파일에 쓰고 fsync → rename → 디렉터리 fsync(Windows 는 바꾼 파일 fsync). */
async function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  const fh = await fs.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await renameReplacing(tmp, file);
  await syncRename(file);
}

/** @implements {DocStore} */
export class LocalDocStore {
  constructor(root) {
    this.root = path.resolve(root);
  }

  dir(room) { return path.join(this.root, roomDirName(room)); }

  async rooms() {
    let names = [];
    try { names = await fs.readdir(this.root); } catch { return []; }
    const out = [];
    for (const name of names) {
      try {
        const meta = JSON.parse(await fs.readFile(path.join(this.root, name, 'meta.json'), 'utf8'));
        if (typeof meta.room === 'string') out.push(meta.room);
      } catch { /* 기준점이 없는 디렉터리 */ }
    }
    return out;
  }

  async readMeta(room) {
    return JSON.parse(await fs.readFile(path.join(this.dir(room), 'meta.json'), 'utf8'));
  }

  /**
   * 10단계 R12: 메모리에 없는 방의 요약 → {generation, baseSeq, seq, docSeq, docLoss?} | null(기준점이 없으면). seq 는 기록의 마지막
   * 줄(쓰다 만 줄은 건너뜀)의 seq, 기록이 없으면 baseSeq. 기록 파일은 끝에서부터 읽는다(한 줄이 커도 창을 넓혀 가며).
   */
  async summary(room) {
    let meta;
    try { meta = await this.readMeta(room); } catch { return null; }
    let seq = meta.baseSeq;
    let fh = null;
    try {
      fh = await fs.open(path.join(this.dir(room), 'log.jsonl'), 'r');
      const { size } = await fh.stat();
      for (let span = Math.min(size, 64 * 1024); span > 0; span = Math.min(size, span * 4)) {
        const buf = Buffer.alloc(span);
        await fh.read(buf, 0, span, size - span);
        const lines = buf.toString('utf8').split('\n');
        // 창의 첫 줄은 앞이 잘렸을 수 있다(창이 파일 전체일 때만 온전) — 뒤에서부터 읽을 수 있는 줄을 찾는다
        const first = span === size ? 0 : 1;
        let found = null;
        for (let i = lines.length - 1; i >= first && found === null; i -= 1) {
          if (!lines[i]) continue;
          try { const item = JSON.parse(lines[i]); if (Number.isInteger(item?.seq)) found = item.seq; } catch { /* 쓰다 만 마지막 줄 */ }
        }
        if (found !== null) { seq = Math.max(seq, found); break; }
        if (span === size) break;
      }
    } catch { /* 기록 없음 */ } finally {
      await fh?.close();
    }
    return {
      generation: meta.generation ?? 0, baseSeq: meta.baseSeq, seq,
      docSeq: Number.isInteger(meta.docSeq) ? meta.docSeq : null,
      ...(meta.docLoss ? { docLoss: { seq: meta.docLoss.seq, count: meta.docLoss.count } } : {}),
    };
  }

  /** @returns {Promise<Saved|null>} 기준점이 없으면 null */
  async load(room) {
    const dir = this.dir(room);
    let meta;
    try { meta = await this.readMeta(room); } catch { return null; }
    const base = await fs.readFile(path.join(dir, `base.${meta.baseFormat}`));
    let doc = null;
    if (meta.docFormat) { try { doc = await fs.readFile(path.join(dir, `doc.${meta.docFormat}`)); } catch { doc = null; } }
    let text = '';
    try { text = await fs.readFile(path.join(dir, 'log.jsonl'), 'utf8'); } catch { /* 기록 없음 */ }
    const log = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      let item;
      try {
        item = JSON.parse(line);
      } catch (error) {
        // 마지막 줄이 쓰다 만 것이면(fsync 전 죽음) 버린다 — 그 묶음은 방송되지 않았다. 중간 줄이 깨졌으면 오류.
        if (lines.slice(i + 1).every((l) => !l)) break;
        throw new Error(`${room}: 기록 ${i + 1}번째 줄이 깨졌다 (${error.message})`);
      }
      if (item.seq <= meta.baseSeq) continue; // 세대 전환 뒤 기록을 비우기 전에 죽은 경우
      if (log.length && item.seq !== log[log.length - 1].seq + 1) throw new Error(`${room}: 기록 seq 가 끊겼다 (${log[log.length - 1].seq} → ${item.seq})`);
      if (!log.length && item.seq !== meta.baseSeq + 1) throw new Error(`${room}: 기록이 기준점 seq ${meta.baseSeq} 다음부터가 아니다 (${item.seq})`);
      log.push(item);
    }
    return { meta, base, log, doc };
  }

  async append(room, item) {
    const fh = await fs.open(path.join(this.dir(room), 'log.jsonl'), 'a');
    try {
      await fh.appendFile(`${JSON.stringify(item)}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /** 새 기준점(방 생성·세대 전환): base 를 원자적으로 쓰고 meta 를 바꾼 뒤 기록을 비운다. 저장본 정보는 유지. */
  async setBase(room, { baseSeq, data, engine, generation, encryptedSource, roundtrip }) {
    const dir = this.dir(room);
    await fs.mkdir(dir, { recursive: true });
    const baseFormat = formatOf(data);
    await writeAtomic(path.join(dir, `base.${baseFormat}`), data);
    await fs.rm(path.join(dir, `base.${baseFormat === 'hwp' ? 'hwpx' : 'hwp'}`), { force: true });
    let prev = null;
    try { prev = await this.readMeta(room); } catch { /* 새 방 */ }
    /** @type {Meta} */
    // encryptedSource(5단계 D5): 원래 암호 문서였다 — 주지 않으면 앞 세대의 값을 잇는다(세대 전환)
    const enc = encryptedSource ?? prev?.encryptedSource ?? false;
    // roundtrip(6단계 S2): 방을 열 때의 왕복 점검 결과 — 주지 않으면 앞 세대의 값을 잇는다
    const rt = roundtrip ?? prev?.roundtrip ?? null;
    // memoOwners(9단계 Q2): 메모 id → 만든 사람 — 메모 번호는 문서에 남으므로 세대 전환에도 앞 세대의 값을 잇는다
    const owners = prev?.memoOwners ?? null;
    const meta = { room, generation, baseSeq, engine, baseFormat, docSeq: prev?.docSeq ?? null, docFormat: prev?.docFormat ?? null, ...(enc ? { encryptedSource: true } : {}), ...(rt ? { roundtrip: rt } : {}), ...(owners ? { memoOwners: owners } : {}), savedAt: new Date().toISOString() };
    await writeAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
    await writeAtomic(path.join(dir, 'log.jsonl'), '');
    return meta;
  }

  /** 9단계 Q2: 메모 주인({id: {key, author}})을 meta 에(메모를 만든 묶음을 기록한 뒤, 방송 전에) */
  async setMemoOwners(room, memoOwners) {
    const meta = { ...(await this.readMeta(room)), memoOwners, savedAt: new Date().toISOString() };
    await writeAtomic(path.join(this.dir(room), 'meta.json'), JSON.stringify(meta, null, 1));
    return meta;
  }

  /** 6단계 S2: 뒤에서 끝난 왕복 점검 결과를 meta 에(방을 만든 뒤에 온다) */
  async setRoundtrip(room, roundtrip) {
    const meta = { ...(await this.readMeta(room)), roundtrip, savedAt: new Date().toISOString() };
    await writeAtomic(path.join(this.dir(room), 'meta.json'), JSON.stringify(meta, null, 1));
    return meta;
  }

  /**
   * 사용자 저장본: 정본을 내보낸 바이트를 doc.<ext> 로, 덮은 seq 를 meta 에. 9단계 P2: loss(rhwp 의 손실 보고 — 잃음이 있을
   * 때만)를 meta.docLoss 에 {seq, count, losses, known} 로, 없으면 지운다.
   */
  async saveDoc(room, { seq, data, loss = null }) {
    const dir = this.dir(room);
    const docFormat = formatOf(data);
    await writeAtomic(path.join(dir, `doc.${docFormat}`), data);
    await fs.rm(path.join(dir, `doc.${docFormat === 'hwp' ? 'hwpx' : 'hwp'}`), { force: true });
    const { docLoss: _old, ...prev } = await this.readMeta(room);
    const meta = { ...prev, docSeq: seq, docFormat, ...(loss ? { docLoss: { seq, ...loss } } : {}), savedAt: new Date().toISOString() };
    await writeAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
    return meta;
  }

  /** 9단계 Q1: 사용자 저장본 → {seq, data, docLoss?} | null(없으면) — 내려받기가 저장 알림과 같은 바이트를 준다 */
  async readDoc(room) {
    let meta;
    try { meta = await this.readMeta(room); } catch { return null; }
    if (!meta.docFormat || !Number.isInteger(meta.docSeq)) return null;
    try {
      const data = await fs.readFile(path.join(this.dir(room), `doc.${meta.docFormat}`));
      return { seq: meta.docSeq, data, ...(meta.docLoss ? { docLoss: meta.docLoss } : {}) };
    } catch { return null; }
  }

  /** 9단계 P6: 방 폴더(기준점·기록·저장본·meta)를 통째로 지운다 → 지웠으면 true, 없었으면 false */
  async remove(room) {
    const dir = this.dir(room);
    try { await fs.access(dir); } catch { return false; }
    // Windows 는 안의 파일을 누가 열고 있으면 EBUSY·EPERM — 잠깐씩 다시(POSIX 는 그럴 일이 없다)
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    await syncDir(this.root);
    return true;
  }

  /** 9단계 P6: 마지막 활동 시각(방을 메모리에서 내릴 때·서버를 닫을 때) — 보존 기한(COLLAB_RETENTION_DAYS)이 이것을 본다 */
  async touch(room) {
    const meta = { ...(await this.readMeta(room)), lastActive: new Date().toISOString() };
    await writeAtomic(path.join(this.dir(room), 'meta.json'), JSON.stringify(meta, null, 1));
    return meta;
  }

  /** 9단계 P2(COLLAB_CONTENT_LOSS=block): 잃음 때문에 쓰지 않은 저장본의 보고만 meta.docLoss 에(doc.* 와 docSeq 는 그대로) */
  async setDocLoss(room, docLoss) {
    const meta = { ...(await this.readMeta(room)), docLoss, savedAt: new Date().toISOString() };
    await writeAtomic(path.join(this.dir(room), 'meta.json'), JSON.stringify(meta, null, 1));
    return meta;
  }
}
