/**
 * 6단계 N1: 서버 메시지 모양(규약 docs/collab-protocol.md §3.2) — 플랫폼 중립(타입만).
 */
import type { Entry, TextCaret } from '../engine/engine.ts';
import type { ForbiddenMessage, SessionUser, UnauthorizedMessage } from './auth.ts';
import type { RoundtripResult } from './roundtrip.ts';

/**
 * 10단계 R10: 잃음 보고로 서버가 사용자 저장본을 쓰지 않았다(COLLAB_CONTENT_LOSS=block) — seq 는 막힌 판, count 는 rhwp 가 알린
 * 잃음 수, codes 는 그 종류(rhwp 손실 보고의 code — 예 binaryContentEmptied·fieldListChanged). count 0 은 다시 저장한다는 알림
 */
export type ContentLossNotice = { seq: number; count: number; codes?: string[] };
export type LogItem = { seq: number; clientId: string; entries: Entry[]; batchId?: string; replaced?: boolean };
/**
 * 12단계 T3: 데모 서버의 방(COLLAB_DEMO=1) — expiresAt 은 늦어도 방을 지우는 때(ISO 8601), idleMs 는 모두 나간 뒤 지우기까지.
 * 참여자에게 "데모 서버입니다. 문서는 곧 지워집니다"를 한 번 알린다
 */
export type DemoInfo = { expiresAt?: string; idleMs?: number };
export type WelcomeMessage = {
  type: 'welcome'; seq: number; base: string | null; log: LogItem[]; resync?: boolean; maxMessageBytes?: number;
  generation?: number; user?: SessionUser; allowEncrypted?: boolean; encryptedSource?: boolean; roundtrip?: RoundtripResult;
  /** 10단계 R10: 저장본을 쓰지 않은 방(막힌 동안만) */
  contentLoss?: ContentLossNotice;
  /** 12단계 T3: 데모 서버의 방 */
  demo?: DemoInfo;
};
/** 12단계 T3: scope room — 데모 서버의 방마다 참여자 수 한도 */
export type LimitedMessage = { type: 'limited'; what: 'connections' | 'resync'; scope?: 'address' | 'user' | 'room'; retryAfterMs: number };
export type ServerMessage =
  | WelcomeMessage
  // 6단계 S1: `replaced` 면 서버가 그 묶음의 state 를 모델에서 다시 쓴 바이트로 바꿔 기록했다(entries 가 바뀐 것)
  | { type: 'ops'; seq: number; clientId: string; entries: Entry[]; batchId?: string; replaced?: boolean }
  | { type: 'catchup'; seq: number; log: LogItem[]; maxMessageBytes?: number; cont?: boolean; user?: SessionUser }
  | { type: 'reject'; seq: number; batchId?: string }
  | { type: 'diverged'; seq: number }
  | { type: 'incompatible'; engine: string }
  // 9단계 Q7: 서버가 판 올리기를 준비한다(새 입장을 막음) — 하던 편집을 마무리하라는 안내. 연결은 그대로
  | { type: 'draining' }
  | { type: 'too-large'; what: string; bytes: number; limit: number }
  | { type: 'invalid'; what: 'ops' | 'base'; reason: string; batchId?: string }
  | { type: 'cursor'; clientId: string; name: string; seq: number; caret: TextCaret | null }
  | { type: 'cursor-leave'; clientId: string }
  // 6단계 S2: 방을 연 뒤 뒤에서 끝난 왕복 점검이 통과가 아니다(경고 또는 점검 못 함) — 그때 방에 있던 참여자에게 한 번
  | { type: 'roundtrip'; roundtrip: RoundtripResult }
  // 10단계 R10: 잃음 보고로 저장본을 쓰지 않기 시작했거나 잃는 것이 바뀌었다(count 0 이면 다시 저장한다) — 그때 방에 있던 참여자에게
  | ({ type: 'content-loss' } & ContentLossNotice)
  // 9단계 P5: 서버 한도에 걸렸다 — connections 면 서버가 곧 닫는다(4429, retryAfterMs 뒤 다시 붙는다), resync 면 그때 다시 청한다
  | LimitedMessage
  | UnauthorizedMessage
  | ForbiddenMessage
  | { type: 'error'; error: string };
