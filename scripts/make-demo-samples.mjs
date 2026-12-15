#!/usr/bin/env node
// 12단계 T3 공개 데모의 견본 문서: 공동편집 WASM(upstream/rhwp/pkg, 읽기만)의 API 로 빈 문서를 만들고 글·표·서식을 넣어
// server/demo/samples/ 에 저장한다. 이 저장소가 직접 만든 문서만 쓴다(업스트림 samples 나 남의 문서를 넣지 않는다).
//
//   node scripts/make-demo-samples.mjs [--out 디렉터리] [--check]
//
// 학교 문서 양식처럼 제목·안내 문단·표(부서/담당/내용 같은 칸)·간단한 서식(굵게·크기·가운데·색·칸 배경)이 있는 HWPX 하나와
// HWP 하나. 이름·연락처 같은 개인정보는 넣지 않는다(빈칸이나 역할 이름). 견본을 바꾸면 server/demo.mjs 의 DEMO_SAMPLES 와
// 서버 시험(server/test/demo.test.mjs — 견본이 왕복 점검 block 을 통과하는가)을 함께 본다.
// --check 는 쓰지 않고 지금 빌드로 다시 만든 결과가 저장된 파일과 같은 글을 담는지, 왕복 점검·배치 점검·잃음 보고가 깨끗한지만 본다.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' } } });
const outDir = path.resolve(values.out ?? path.join(root, 'server/demo/samples'));
const pkg = path.resolve(process.env.COLLAB_PKG ?? path.join(root, 'upstream/rhwp/pkg'));
const wasm = await import(pathToFileURL(path.join(pkg, 'rhwp.js')).href);
wasm.initSync({ module: readFileSync(path.join(pkg, 'rhwp_bg.wasm')) });

const ok = (raw, what) => {
  const r = JSON.parse(raw);
  if (r && r.ok === false) throw new Error(`${what}: ${raw}`);
  return r;
};
const len = (s) => [...s].length;

/**
 * 문서 하나를 짓는다. blocks: [{text, char?, para?}] 또는 {table: {rows, colWidths?, center?, fill?}}. 빈 문서의 첫 문단에서
 * 시작해 블록마다 문단 하나를 쓴다(표는 빈 문단에 만든다). 글과 표를 모두 넣은 뒤에 서식을 건다 — 문단을 나누면 캐럿의 글자·
 * 문단 모양이 새 문단으로 이어지므로, 먼저 걸면 뒤 문단까지 번진다.
 */
function build(blocks) {
  const d = wasm.HwpDocument.createEmpty();
  d.createBlankDocument();
  let para = 0;
  const formats = [];
  blocks.forEach((b, i) => {
    if (b.table) {
      const t = b.table;
      const rows = t.rows.length;
      const cols = t.rows[0].length;
      const made = ok(d.createTable(0, para, 0, rows, cols), '표 만들기');
      const parent = made.paraIdx;
      const control = made.controlIdx;
      // 열 너비(HWPUNIT): 표는 같은 너비로 만들어진다 — 칸마다 차이만큼 넓히거나 좁힌다(합은 그대로)
      if (t.colWidths) {
        const deltas = [];
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) {
            const cell = r * cols + c;
            const now = JSON.parse(d.getCellProperties(0, parent, control, cell)).width;
            if (t.colWidths[c] !== now) deltas.push({ cellIdx: cell, widthDelta: t.colWidths[c] - now });
          }
        }
        if (deltas.length) ok(d.resizeTableCells(0, parent, control, JSON.stringify(deltas)), '열 너비');
      }
      t.rows.forEach((row, r) => row.forEach((text, c) => {
        const cell = r * cols + c;
        if (text) ok(d.insertTextInCell(0, parent, control, cell, 0, 0, text), `칸 ${cell}`);
        formats.push(() => {
          const header = r === 0;
          if (header || t.center?.includes(c)) ok(d.applyParaFormatInCell(0, parent, control, cell, 0, JSON.stringify({ alignment: 'center' })), '칸 가운데');
          if (!header) return;
          if (text) ok(d.applyCharFormatInCell(0, parent, control, cell, 0, 0, len(text), JSON.stringify({ bold: true })), '칸 굵게');
          ok(d.setCellProperties(0, parent, control, cell, JSON.stringify({ fillType: 'solid', fillColor: t.fill ?? '#e8eef7' })), '칸 배경');
        });
      }));
      // 표 문단 뒤에 이어 쓸 문단 — 표를 만들면 뒤에 빈 문단이 생긴다(없으면 만든다)
      para = parent + 1;
      if (para >= d.getParagraphCount(0)) ok(d.insertParagraph(0, para), '표 뒤 문단');
      return;
    }
    const text = b.text ?? '';
    const at = para;
    if (text) ok(d.insertText(0, at, 0, text), `글 ${at}`);
    formats.push(() => {
      if (b.char && text) ok(d.applyCharFormat(0, at, 0, len(text), JSON.stringify(b.char)), `글자 서식 ${at}`);
      if (b.para) ok(d.applyParaFormat(0, at, JSON.stringify(b.para)), `문단 서식 ${at}`);
    });
    if (i < blocks.length - 1) para = ok(d.splitParagraph(0, at, len(text)), `문단 나누기 ${at}`).paraIdx;
  });
  for (const apply of formats) apply();
  return d;
}

const TITLE = { bold: true, fontSize: 1600 };
const NOTE = { textColor: '#b3261e' };

/**
 * 견본 둘. 파일 이름은 server/demo.mjs 의 DEMO_SAMPLES 와 같다. 이름 칸은 비워 둔다(데모에서 채워 보게) — 실제 사람 이름을 넣지 않는다.
 */
const SAMPLES = [
  {
    file: 'school-duties.hwpx',
    format: 'hwpx',
    blocks: [
      { text: '2027학년도 학교 행사 업무 분장(안)', char: TITLE, para: { alignment: 'center' } },
      { text: '○○중학교 교무기획부', para: { alignment: 'center' } },
      { text: '' },
      { text: '봄 체육대회를 준비하며 부서별 담당과 할 일을 정리했습니다. 담당 칸에 이름을 적고, 내용 칸의 할 일을 함께 고쳐 주세요.' },
      { text: '※ 공동편집 데모용 견본입니다. 실제 이름이나 연락처는 적지 마세요.', char: NOTE },
      { text: '' },
      { table: { rows: [
        ['부서', '담당', '내용', '마감'],
        ['교무기획부', '', '행사 일정 확정, 가정통신문 발송', '3월 13일'],
        ['학생생활부', '', '안전 교육 자료, 당일 안전 지도', '3월 20일'],
        ['체육부', '', '종목 정하기, 경기 진행표 만들기', '3월 20일'],
        ['행정실', '', '예산 집행, 물품 구입', '3월 24일'],
        ['보건실', '', '구급 물품 점검, 응급 대응 안내', '3월 27일'],
      ], colWidths: [8488, 8488, 17488, 7488], center: [0, 1, 3] } },
      { text: '' },
      { text: '작성일: 2027. 3. 2.', para: { alignment: 'right' } },
    ],
  },
  {
    file: 'field-trip.hwp',
    format: 'hwp',
    blocks: [
      { text: '가정통신문', char: { bold: true, fontSize: 1200, textColor: '#2f6fdb' }, para: { alignment: 'center' } },
      { text: '현장 체험 학습 참가 신청서', char: TITLE, para: { alignment: 'center' } },
      { text: '' },
      { text: '학부모님, 안녕하십니까. 다음 달에 학년별 현장 체험 학습을 갑니다. 아래 표에 참가 여부를 적어 담임 선생님께 알려 주세요.' },
      { text: '• 날짜: 2027년 5월 14일(금)   • 장소: 과학관   • 준비물: 도시락, 물, 필기도구' },
      { text: '※ 공동편집 데모용 견본입니다. 실제 이름이나 연락처는 적지 마세요.', char: NOTE },
      { text: '' },
      { table: { rows: [
        ['학년·반', '번호', '학생 이름', '참가 여부', '보호자 확인'],
        ['3학년 1반', '1', '', '', ''],
        ['3학년 1반', '2', '', '', ''],
        ['3학년 2반', '1', '', '', ''],
        ['3학년 2반', '2', '', '', ''],
      ], colWidths: [8390, 5390, 11390, 8390, 8390], center: [0, 1, 3, 4], fill: '#eef6ee' } },
      { text: '' },
      { text: '○○초등학교장', char: { bold: true }, para: { alignment: 'center' } },
    ],
  },
];

/** 문서의 본문 글(문단 순서대로) — 다시 만든 것과 저장된 것이 같은 글인지 본다 */
const textOf = (doc) => {
  const out = [];
  for (let i = 0; i < doc.getParagraphCount(0); i += 1) out.push(doc.getTextRange(0, i, 0, doc.getParagraphLength(0, i)));
  return out.join('\n');
};

/**
 * HWP 의 메타 스트림에서 서식 파일을 만든 사람의 흔적을 그 자리에서 지운다. rhwp 의 빈 문서는 내장 서식 파일에서 오므로 그 파일의
 * 문서 요약(`\u0005HwpSummaryInformation` — 작성자·마지막 저장한 사람 등)과 연결 문서 경로(`_LinkDoc` — 그 PC 의 임시 경로)가
 * 그대로 남는다. 요약은 글 값만 같은 길이의 NUL(빈 글)로, 연결 문서는 통째로 0 으로 채운다. 파일 구조(길이·섹터)는 바꾸지 않는다.
 * rhwp 는 이 스트림들을 그대로 다시 쓰므로 왕복 점검의 원본 대조와도 맞는다.
 */
function scrubHwpMeta(input) {
  const buf = Buffer.from(input);
  const u16 = (o) => buf.readUInt16LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  const sectorSize = 1 << u16(0x1e);
  const miniSize = 1 << u16(0x20);
  const at = (sid) => (sid + 1) * sectorSize;
  const fat = [];
  for (let i = 0; i < 109; i += 1) { const sid = u32(0x4c + i * 4); if (sid >= 0xfffffffa) break; fat.push(sid); }
  const next = (table, sid) => u32(at(table[Math.floor((sid * 4) / sectorSize)]) + ((sid * 4) % sectorSize));
  const chain = (start, table = fat) => { const out = []; for (let sid = start; sid < 0xfffffffa; sid = next(table, sid)) out.push(sid); return out; };
  const entries = chain(u32(0x30)).flatMap((sid) => Array.from({ length: sectorSize / 128 }, (_, k) => at(sid) + k * 128));
  const nameOf = (o) => buf.subarray(o, o + Math.max(0, u16(o + 0x40) - 2)).toString('utf16le');
  /** 스트림의 바이트마다 파일 안 위치(작은 스트림은 미니 스트림을 거쳐) — 없으면 null */
  const streamOffsets = (name) => {
    const entry = entries.find((o) => buf[o + 0x42] === 2 && nameOf(o) === name);
    if (entry === undefined) return null;
    const [start, size] = [u32(entry + 0x74), u32(entry + 0x78)];
    if (size >= u32(0x38)) return chain(start).flatMap((s) => Array.from({ length: sectorSize }, (_, i) => at(s) + i)).slice(0, size);
    const miniStream = chain(u32(entries[0] + 0x74));
    return chain(start, chain(u32(0x3c)))
      .flatMap((m) => Array.from({ length: miniSize }, (_, i) => { const pos = m * miniSize + i; return at(miniStream[Math.floor(pos / sectorSize)]) + (pos % sectorSize); }))
      .slice(0, size);
  };
  const summary = streamOffsets('\u0005HwpSummaryInformation');
  if (summary) {
    const s = Buffer.from(summary.map((o) => buf[o]));
    // 속성 집합: 머리 28바이트(끝 4바이트가 집합 수), (FMTID 16 + 위치 4) × 수. 집합마다: 크기 4, 속성 수 4, (id 4 + 위치 4) × 수
    const sets = s.readUInt32LE(24);
    for (let k = 0; k < sets; k += 1) {
      const base = s.readUInt32LE(28 + k * 20 + 16);
      const count = s.readUInt32LE(base + 4);
      for (let p = 0; p < count; p += 1) {
        const off = base + s.readUInt32LE(base + 8 + p * 8 + 4);
        const type = s.readUInt32LE(off);
        if (type === 0x1f) s.fill(0, off + 8, off + 8 + s.readUInt32LE(off + 4) * 2); // VT_LPWSTR: 글자 수(NUL 포함) × 2
        else if (type === 0x1e) s.fill(0, off + 8, off + 8 + s.readUInt32LE(off + 4)); // VT_LPSTR
      }
    }
    summary.forEach((o, i) => { buf[o] = s[i]; });
  }
  for (const o of streamOffsets('_LinkDoc') ?? []) buf[o] = 0;
  return buf;
}

/** 서버의 방 만들기와 같은 점검: 연 바이트를 원본으로 왕복 점검, 배치 점검, 잃음 보고 → 문제 목록 */
function problems(bytes) {
  const doc = new wasm.HwpDocument(bytes);
  try {
    const out = [];
    if (typeof doc.collabRoundtripCheck === 'function') {
      const rt = JSON.parse(doc.collabRoundtripCheck(bytes));
      if (!rt.ok || (rt.lost ?? []).length) out.push(`왕복 점검: ${JSON.stringify(rt)}`);
    }
    if (typeof doc.collabLayoutCheck === 'function') {
      const lay = doc.collabLayoutCheck();
      const entry = typeof lay === 'string' ? JSON.parse(lay) : lay;
      if (entry) out.push(`배치 점검: ${JSON.stringify(entry)}`);
    }
    if (typeof doc.collabExportStateWithReport === 'function') {
      doc.collabExportStateWithReport();
      const report = doc.collabTakeExportReport?.();
      const r = report ? JSON.parse(report) : null;
      if (r?.count) out.push(`잃음 보고: ${JSON.stringify(r)}`);
    }
    return out;
  } finally {
    doc.free();
  }
}

let failed = false;
if (!values.check) mkdirSync(outDir, { recursive: true });
for (const s of SAMPLES) {
  const doc = build(s.blocks);
  const bytes = s.format === 'hwpx' ? doc.exportHwpx() : scrubHwpMeta(doc.exportHwp());
  const text = textOf(doc);
  doc.free();
  const target = path.join(outDir, s.file);
  if (values.check) {
    if (!existsSync(target)) { console.error(`${s.file}: 없음`); failed = true; continue; }
    const saved = new wasm.HwpDocument(readFileSync(target));
    const same = textOf(saved) === text;
    saved.free();
    if (!same) { console.error(`${s.file}: 저장된 파일의 글이 지금 만든 것과 다름 — 다시 만든다`); failed = true; }
  }
  const found = problems(values.check ? readFileSync(target) : bytes);
  if (found.length) { console.error(`${s.file}: ${found.join('; ')}`); failed = true; }
  if (!values.check) {
    writeFileSync(target, bytes);
    console.log(`${path.relative(root, target)} ${bytes.length}B${found.length ? ' (점검 경고 — 위)' : ''}`);
  } else if (!found.length) console.log(`${s.file}: 점검 통과`);
}
process.exit(failed ? 1 : 0);
