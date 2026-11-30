/**
 * 6단계 S2 방을 열 때 왕복 점검 결과의 모양과 안내 문구 — 플랫폼 중립(문자열만). 규약 docs/collab-protocol.md §5.
 * 서버는 `POST /rooms` 응답·방 메타에 결과를, welcome 에는 경고가 있을 때만 요약을 싣는다.
 * (서버의 업로드 페이지 server/public/upload.html 은 같은 규칙을 따로 쓴다 — 문구를 바꾸면 함께 바꾼다.)
 */

/**
 * 잃는 것 하나. 7단계 B 배치 점검(kind 'layout')은 숫자를 더 싣는다: pages = [원본 쪽 수, 다시 쓴 것의 쪽 수],
 * maxDisp = 가장 많이 움직인 노드의 변위(px), worstPage = 그 쪽(1부터).
 */
export interface RoundtripLost { kind: string; count: number; detail?: string; pages?: [number, number]; maxDisp?: number; worstPage?: number }
/**
 * ok: true 통과 · false 경고 · null 점검 못 함(reason: 'timeout' 시간 상한을 넘음 · 'error' 점검 워커 실패).
 * layoutUnknown: 배치 점검(COLLAB_ROUNDTRIP_LAYOUT=on)만 끝내지 못했다 — 왕복 점검 결과는 그대로다.
 */
export interface RoundtripResult {
  ok: boolean | null; lost: RoundtripLost[]; irDiff: number; reason?: string; layoutUnknown?: 'timeout' | 'error';
  /**
   * 9단계 P1: 올린 원본과 첫 저장을 견주지 못한 까닭(format·encrypted·unreadable·unsupported, 엔진을 원본 없이 부르면
   * no-source) · 약하게 견줌(lenient-cfb) · 10단계 R2: 엄격한 읽기가 거절해 rhwp 처럼 관대하게 읽어 센 원본 XML 조각(sourceLenient —
   * 선언하지 않은 이름공간 접두어, 요소는 모두 셌다. 안내하지 않는다)
   */
  sourceSkipped?: string; sourceReason?: string; sourceWeak?: string; sourceLenient?: string[];
}
/** POST /rooms 응답(warn): 점검이 뒤에서 도는 중 — 결과는 방에 들어가면 welcome·roundtrip 알림으로 온다 */
export interface RoundtripPending { pending: true }
export const isRoundtripPending = (rt: unknown): rt is RoundtripPending => (rt as { pending?: unknown } | null)?.pending === true;

export const ROUNDTRIP_OK_TEXT = 'rhwp 가 이 문서를 그대로 다룰 수 있습니다';
export const ROUNDTRIP_EDIT_WARNING = '이 부분이 있는 쪽을 편집하면 사라질 수 있습니다';
/** 9단계 P1 원본 대조 경고 — 편집하지 않아도 rhwp 가 저장하면(공동편집의 결과 전송·내려받기 포함) 사라진다 */
export const ROUNDTRIP_SOURCE_WARNING = 'rhwp 로 저장하면 편집하지 않아도 이 문서의 일부가 사라집니다';
/** 7단계 B 배치 점검 경고 — 내용을 잃는 것이 아니라 모양(줄 높이·위치)이 달라진다 */
export const ROUNDTRIP_LAYOUT_WARNING = 'rhwp 가 이 문서를 다시 쓰면 일부 쪽의 배치(줄 높이·위치)가 달라질 수 있습니다';
export const ROUNDTRIP_PENDING_TEXT = 'rhwp 가 이 문서를 다룰 수 있는지 점검하고 있습니다. 결과는 방에 들어가면 보입니다';
const UNKNOWN_REASON: Record<string, string> = { timeout: '시간 초과', error: '오류' };
const unknownReason = (rt: RoundtripResult) => UNKNOWN_REASON[rt.reason ?? ''] ?? rt.reason ?? '알 수 없음';

/**
 * 점검이 알려 주는 종류(collab-core `roundtrip_check`)의 이름. 모르는 종류는 그대로 보인다.
 * - ir: 모델에서 다시 쓴 결과를 다시 읽은 모델의 차이 · record(HWP): 파서가 모델에 남기지 않는 레코드
 * - bindata: 그림·첨부 데이터 · ole-clsid(HWP): OLE 개체의 정체(CLSID) · cfb(HWP)·package(HWPX): 파일 구조
 * - layout(7단계 B): 모델에서 다시 쓴 뒤 쪽 수·문단·개체 위치가 달라지는 쪽(count 는 쪽 수)
 * - source(9단계 P1): 올린 원본에 있고 rhwp 의 첫 저장에 없는 것(조각·요소·글자, 스트림·레코드·머리 비트). detail 이 무엇인지
 * - export(9단계 P2): rhwp 가 첫 저장에서 스스로 알린 잃음(그림을 읽지 못해 빈 내용으로 저장 등). detail 은 rhwp 의 말
 */
const KIND_LABELS: Record<string, string> = {
  ir: '내용 차이',
  record: 'rhwp 가 모르는 레코드',
  bindata: '그림·첨부 데이터',
  'ole-clsid': 'OLE 개체',
  cfb: '파일 구조',
  package: '파일 구조',
  layout: '조판(쪽·위치)',
  source: '저장하면 사라지는 부분',
  export: '저장하면 빈 내용이 되는 부분',
};
/** 편집하지 않아도 저장하면 사라지는 종류(원본 대조·rhwp 의 손실 보고) — 문장을 따로 쓴다 */
const SAVE_KINDS = new Set(['source', 'export']);
/** 원본 대조를 못 했거나 일부만 했을 때 덧붙이는 말. format(HWP3·HWPML — 저장 형식이 다름)은 알리지 않는다 */
const SOURCE_NOTE: Record<string, string> = {
  encrypted: '원래 암호 문서라 올린 원본과는 견주지 못함',
  unreadable: '올린 원본의 파일 구조를 읽지 못해 견주지 못함',
  unsupported: '이 서버는 올린 원본과 견주지 않음',
  'no-source': '올린 원본을 받지 못해 견주지 못함',
  'lenient-cfb': '올린 원본의 파일 구조가 망가져 일부만 견줌',
};
const sourceNote = (rt: RoundtripResult) => {
  const why = rt.sourceSkipped && rt.sourceSkipped !== 'format' ? rt.sourceSkipped : rt.sourceWeak;
  return why ? ` (${SOURCE_NOTE[why] ?? why})` : '';
};
const UNIT: Record<string, string> = { ir: '곳', layout: '쪽' };

/** 잃는 것 목록을 한 줄로: "OLE 개체 2개, rhwp 가 모르는 레코드 5개" (없으면 내용 차이 수). ir 의 count 는 차이 수(곳). */
export function roundtripLostText(rt: RoundtripResult): string {
  const parts = (rt.lost ?? []).map((l) => `${KIND_LABELS[l.kind] ?? l.kind} ${l.count}${UNIT[l.kind] ?? '개'}`);
  if (parts.length === 0 && rt.irDiff > 0) parts.push(`내용 차이 ${rt.irDiff}곳`);
  return parts.join(', ');
}

/** 배치 점검만 끝내지 못했을 때 덧붙이는 말 */
const layoutUnknownNote = (rt: RoundtripResult) => (rt.layoutUnknown ? ` (조판 점검 못 함: ${UNKNOWN_REASON[rt.layoutUnknown] ?? rt.layoutUnknown})` : '');

/** 원본 대조·손실 보고 경고 한 문장: "rhwp 로 저장하면 …사라집니다(조각 Contents/extra.xml; … — 2곳)". 여럿이면 detail 을 잇는다 */
export function roundtripSourceText(l: RoundtripLost | RoundtripLost[]): string {
  const all = Array.isArray(l) ? l : [l];
  const count = all.reduce((n, x) => n + (x.count ?? 0), 0);
  const detail = all.map((x) => x.detail).filter(Boolean).join('; ');
  return `${ROUNDTRIP_SOURCE_WARNING}(${detail ? `${detail}${count > 1 ? ` — ${count}곳` : ''}` : `${count}곳`})`;
}

/** 배치 경고 한 문장: "…달라질 수 있습니다(5쪽 등)", 쪽 수가 달라지면 "(쪽 수 12 → 13)" */
export function roundtripLayoutText(l: RoundtripLost): string {
  const where = l.pages && l.pages[0] !== l.pages[1] ? `쪽 수 ${l.pages[0]} → ${l.pages[1]}`
    : l.worstPage ? `${l.worstPage}쪽${l.count > 1 ? ' 등' : ''}` : `${l.count}쪽`;
  return `${ROUNDTRIP_LAYOUT_WARNING}(${where})`;
}

/**
 * 방을 만든 사람에게 보이는 결과 문구. 원본 대조(source — 저장하면 사라짐), 내용 손실(ir·record·bindata·ole-clsid·cfb·package
 * — 편집하면 사라질 수 있음), 배치(layout)는 문장을 나눈다 — 여럿이면 모두 보인다.
 */
export function roundtripText(rt: RoundtripResult): string {
  if (rt.ok) return `${ROUNDTRIP_OK_TEXT}${layoutUnknownNote(rt)}${sourceNote(rt)}`;
  if (rt.ok === null) return `왕복 점검 못 함(${unknownReason(rt)}) — rhwp 가 이 문서의 모든 부분을 다룰 수 있는지 확인하지 못했습니다. ${ROUNDTRIP_EDIT_WARNING}`;
  const layout = (rt.lost ?? []).find((l) => l.kind === 'layout');
  const saved = (rt.lost ?? []).filter((l) => SAVE_KINDS.has(l.kind));
  const lost = roundtripLostText({ ...rt, lost: (rt.lost ?? []).filter((l) => l.kind !== 'layout' && !SAVE_KINDS.has(l.kind)) });
  const sentences: string[] = [];
  if (saved.length) sentences.push(roundtripSourceText(saved));
  if (lost || (!layout && !saved.length)) sentences.push(`이 문서에는 rhwp 가 다 다루지 못하는 부분이 있습니다${lost ? `: ${lost}` : ''}. ${ROUNDTRIP_EDIT_WARNING}`);
  if (layout) sentences.push(roundtripLayoutText(layout));
  return `${sentences.join('. ')}${layoutUnknownNote(rt)}${sourceNote(rt)}`;
}

/** 막힌 까닭으로 알리는 원본 대조의 빈틈 — format(HWP3)도 알린다 */
const BLOCKED_SOURCE_NOTE: Record<string, string> = { ...SOURCE_NOTE, format: 'HWP3 문서는 HWP5 로 저장해 올린 원본과 견주지 못함' };

/**
 * COLLAB_ROUNDTRIP=block 서버가 방을 만들지 않았을 때. 10단계 R1: 잃음이 없는데 막혔으면 원본 대조를 못 했거나 일부만 한
 * 것이다(서버 reason roundtrip-uncompared, COLLAB_ROUNDTRIP_SOURCE=require) — 그 까닭을 알린다.
 */
export function roundtripBlockedText(rt: RoundtripResult | null | undefined): string {
  if (rt?.ok === null) return `왕복 점검을 끝내지 못해(${unknownReason(rt)}) 방을 만들지 않았습니다`;
  const lost = rt ? roundtripLostText(rt) : '';
  const skipped = rt?.sourceSkipped && rt.sourceSkipped !== 'no-source' ? rt.sourceSkipped : undefined;
  const gap = skipped ?? rt?.sourceWeak;
  const note = gap ? (BLOCKED_SOURCE_NOTE[gap] ?? gap) : '';
  if (gap && !(rt?.lost ?? []).some((l) => l.kind !== 'layout')) return `원본 대조를 ${skipped ? '하지 못해' : '일부만 해'} 방을 만들지 않았습니다: ${note}`;
  return `rhwp 가 이 문서의 일부를 다루지 못해 방을 만들지 않았습니다${lost ? `: ${lost}` : ''}${note ? ` (${note})` : ''}`;
}
