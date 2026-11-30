// 11단계 S1: 왕복 점검 워커의 동시 실행 상한과 기다림 상한(docs/collab-protocol.md §5 POST /rooms, README COLLAB_ROUNDTRIP_WORKERS).
//
// 방 만들기마다 왕복 점검 워커(정본과 같은 rhwp WASM 을 띄우는 worker thread)가 하나씩 뜬다. 그 메모리는 서버 프로세스의
// 메모리라, 한꺼번에 여럿이 뜨면 프로세스가 버티지 못할 수 있다. 그래서 표(ticket)를 나눠 준다.
//   - 실행: 동시에 workers 개까지. 넘으면 들어온 차례대로 기다린다.
//   - 기다림: queue 개까지. 표를 받은 것(실행 중 + 기다림 + 아직 문서를 여는 중)이 workers + queue 에 닿으면 새 표를 주지 않는다 —
//     서버는 503 busy(Retry-After)로 답한다.
// 표는 방 만들기 요청이 문서를 열기 전에 받는다(붐비면 문서를 열지도 않는다). warn 모드는 방을 만든 뒤 뒤에서 점검하므로 표가
// 그 점검으로 넘어간다.

/** "N" 또는 "N,Q" → {workers, queue}. 기다림을 주지 않으면 실행 상한의 네 배 */
export function parseRoundtripWorkers(value) {
  const m = /^\s*(\d+)\s*(?:,\s*(\d+)\s*)?$/.exec(String(value ?? ''));
  const workers = m ? Number(m[1]) : NaN;
  const queue = m && m[2] !== undefined ? Number(m[2]) : workers * 4;
  if (!(Number.isInteger(workers) && workers >= 1 && workers <= 64) || !(Number.isInteger(queue) && queue >= 0 && queue <= 1024)) {
    throw new Error(`COLLAB_ROUNDTRIP_WORKERS 는 "실행 상한[,기다림 상한]"(실행 1~64, 기다림 0~1024) 꼴이다 (지금 ${value})`);
  }
  return { workers, queue };
}

export class CheckSlots {
  constructor({ workers, queue }) {
    this.workers = workers;
    this.queue = queue;
    /** 받은 표(실행 중 + 기다림 + 여는 중) */
    this.held = 0;
    this.running = 0;
    /** 실행을 기다리는 표(차례대로) */
    this.waiting = [];
  }

  /** 새 표를 줄 수 없는가 */
  get full() { return this.held >= this.workers + this.queue; }

  stats() { return { workers: this.workers, queue: this.queue, running: this.running, waiting: this.held - this.running }; }

  /**
   * 표를 하나 받는다 → {start(), release(), waited} | null(가득). start() 는 실행 차례가 오면 풀린다. release() 는 끝났거나 실행 전에
   * 그만둘 때 — 여러 번 불러도 한 번만 친다.
   */
  reserve() {
    if (this.full) return null;
    this.held += 1;
    let phase = 'held'; // held → (queued) → running → done
    const ticket = {
      waited: false,
      start: () => new Promise((resolve) => {
        if (phase !== 'held') { resolve(); return; }
        const go = () => {
          if (phase === 'done') return false; // 기다리는 동안 그만둠 — 다음 차례로
          phase = 'running';
          this.running += 1;
          resolve();
          return true;
        };
        if (this.running < this.workers) { go(); return; }
        phase = 'queued';
        ticket.waited = true;
        this.waiting.push(go);
      }),
      release: () => {
        if (phase === 'done') return;
        const wasRunning = phase === 'running';
        phase = 'done';
        this.held -= 1;
        if (wasRunning) {
          this.running -= 1;
          while (this.waiting.length) if (this.waiting.shift()()) break;
        }
      },
    };
    return ticket;
  }
}
