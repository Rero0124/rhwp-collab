# 공동편집 12단계: 쉬운 설치와 공개 데모

11단계까지는 다른 시스템에 붙이는 쪽(개발자)을 위한 일이었다. 저장소 이슈 #1 에 개발자가 아닌 쓰는 쪽(학교)의 문의가 왔다:
설치 없이 써 볼 데모, 윈도우 PC 를 서버로 쓰기, 쉬운 설치. 지금은 Rust 로 직접 빌드하고, 다른 PC 에서 들어오려면 HTTPS 인증서와
토큰을 손으로 마련해야 해서 개발자가 아니면 쓸 수 없다(2026-12-16, 사용자 결정: 데모와 쉬운 설치를 만든다).

- 공개 저장소다. 데모 서버의 기기 이름·주소·계정, Cloudflare 토큰, 도메인 비밀값은 저장소·커밋 글·이슈에 적지 않는다.
- 엔진(rhwp·collab-core)은 바꾸지 않는다. 서버·배포·문서만 바꾼다.

## T1 미리 빌드한 배포 꾸러미

- CI 가 서버, 빌드한 편집기(`target/studio`), 공동편집 WASM(`upstream/rhwp/pkg`)을 묶어 GitHub 릴리스에 올린다. 운영체제마다 하나씩
  (Windows x64, macOS arm64, Linux x64)이고, 그 운영체제의 Node.js 실행 파일을 함께 넣어 따로 설치할 것이 없게 한다.
- 꾸러미의 시작 파일(`시작.bat`·`start.command`·`start.sh`)은 T2 의 설정 시작점을 부른다.
- 서버가 Windows 에서 도는지 CI 의 Windows 러너에서 서버 시험으로 확인하고, 안 되는 곳(경로, 파일 바꿔치기, 신호 등)을 고친다.
- README 에 "미리 빌드한 꾸러미로 설치" 절을 둔다. 직접 빌드하는 길은 그대로 둔다.

## T2 설정 화면: 접속 방식을 고르면 주소를 보여 줌

- 처음 실행하면(또는 설정을 바꾸려 하면) 이 PC 에서만 열리는 설정 화면(`http://127.0.0.1:<포트>/setup`)을 브라우저로 연다.
  설정 화면은 루프백에서만 받고, 실행할 때 만든 일회용 열쇠가 있어야 하며, `Host` 머리가 루프백 이름이 아니면 거절한다(DNS 재바인딩).
- 고를 수 있는 방식(비개발자가 읽는 이름):
  | 방식 | 동작 |
  |---|---|
  | 나만 쓰기 | `127.0.0.1` 에서만 받는다. 인증 없이 이 PC 의 브라우저로 쓴다 |
  | 내부 연결(학교·회사 안) | 내부망 주소에서 받는다. HTTPS 자체 서명 인증서를 만들어 쓰고, 처음 들어올 때 브라우저 경고를 넘기는 법을 보여 준다 |
  | 외부 연결 | 무료 터널(Cloudflare 빠른 터널)로 `https://…` 주소를 받는다. 계정이 필요 없고, 실행할 때마다 주소가 바뀐다고 알린다 |
  | 내 도메인 | 도메인과 Cloudflare 터널 토큰을 넣으면 그 주소로 연다(토큰은 이 PC 의 설정 폴더에만 둔다) |
- 고른 방식 옆에 들어갈 수 있는 주소(여럿이면 모두)와 복사 단추, 방을 만들 업로드 페이지 링크(만들기 권한이 실린 관리자 링크)를 보여
  준다. 내부 연결은 이 PC 의 내부망 주소마다 보여 준다.
- 나만 쓰기 밖의 방식은 운영 꼴(`COLLAB_PROFILE=production`)로 띄운다: `hs256` 비밀키·관리 키를 처음에 만들어 설정 폴더에 두고,
  출처 목록은 고른 주소로, 초대 링크는 켜고, CSP 는 권장, 보존 기한은 기본값을 둔다. 사용자가 이 값을 손으로 정할 일이 없게 한다.
- 터널 실행 파일(`cloudflared`)은 그 방식을 고를 때 공식 릴리스에서 받아 설정 폴더에 두고 체크섬을 확인한다.

## T3 공개 데모

- 데모 꼴(`COLLAB_DEMO=1`): 문서는 메모리에만 두고(저장소 없음), 방은 비면 곧, 길어도 몇 시간 뒤 지운다. 방 수·문서 크기·주소마다
  방 만들기 수를 낮게 묶는다. 화면에 "데모: 문서는 곧 지워집니다. 개인정보가 든 문서를 올리지 마세요"를 띄운다.
- 첫 화면에서 견본 문서(학교 문서 양식처럼 표가 있는 것 — 이 저장소가 만든 것)로 바로 방을 만들고, 편집 링크 둘을 보여 줘 창 두 개로
  함께 편집해 보게 한다. 내 파일을 올리는 길은 크기를 낮게 묶어 둔다.
- 데모 서버는 저장소 밖의 기기에서 Cloudflare 터널로 연다. 기기와 도메인 정보는 저장소에 적지 않는다.

## 기록

| 날짜 | 무엇 | 결과 |
|---|---|---|
| 2026-12-16 | **T3 공개 데모 꼴** (`COLLAB_DEMO=1`, `server/demo.mjs`) | 운영 꼴 위에 얹는다(데모면 꼴 기본이 production, 개발 꼴을 주면 시작 거절). 운영 꼴 검사는 그대로 받고 출처 목록만 없어도 된다 — 없으면 같은 출처만(목록보다 좁다). 끼워 쓰기 출처 기본 `self`, CSP 기본 `recommended`, 메시지 상한 기본 16MB. **문서는 메모리에만** — `COLLAB_DATA_DIR`·store 를 주면 시작 거절(무시하면 "문서는 곧 지워집니다" 약속과 달리 디스크에 남는 것을 운영자가 모른다). 인증: `COLLAB_AUTH` 가 없으면 hs256 비밀키를 실행할 때 메모리에서 만든다(밖에 내지 않음), 서버가 토큰을 만들 수 없는 방식(url·none)은 거절. 방은 데모 끝점으로만 — `POST /demo/rooms {sample}`·`POST /demo/upload`(본문 = 파일), `POST /rooms`·`/upload` 는 404. 응답은 방·지우는 때·상대 링크(편집 둘 — 같은 방에 `참여자1`·`참여자2`, 보기 하나; 이름 없는 초대 토큰, 방 수명보다 조금 길게). 첫 화면 `server/public/demo.html`(`/`(?collab 없이)·`/demo`, 바깥 출처 없음, 인라인 해시 CSP): 견본으로 바로 해 보기, 내 파일로 해 보기(개인정보 안내·크기 상한), "데모" 표시·저장소·설치 안내 링크. 수명: 모두 나가고 10분, 만든 지 3시간 → 지우고 들어와 있던 사람은 기존 `no-room`("방이 없습니다…") — 30초마다 훑는다. 묶음: 방 30개(503 demo-full), 3MB(413), 주소마다 10분에 5개(429 rate-limited, 만들지 못한 시도도 셈), 방마다 10명(`limited` connections `scope: room` → 편집기 "이 방에 들어온 사람이 많아…" 뒤 30초 뒤 다시). welcome 에 `demo: {expiresAt, idleMs}` → 세션 안내 `demo`(한 번, 20초 표시). 견본: `scripts/make-demo-samples.mjs` 가 공동편집 WASM 으로 빈 문서에 글·표·서식을 넣어 `server/demo/samples/`(업무 분장 HWPX·현장 체험 학습 신청서 HWP — 이름 칸은 비움, 빈 서식 파일에서 온 작성자 계정·임시 경로는 지움), 왕복·배치 점검·잃음 보고 깨끗(`--check`). 시험 `server/test/demo.test.mjs` 12개(견본 둘 block 통과·링크·토큰, 첫 화면 CSP, welcome 표시, 올리기 413·415, 주소마다 429·다른 주소·창 지난 뒤, 방 수 503, 참여자 4429, 수명 — 가짜 시계, 데이터 폴더·개발 꼴·url 확인 시작 거절, 데모 밖 끝점 없음), 세션 시험 1개 |
| 2026-12-16 | **T2 설정 화면** (`server/start.mjs`, `server/setup/`) | 시작점 `node server/start.mjs [--data 폴더] [--setup-port 포트] [--no-browser]`: 설정 폴더(기본 꾸러미 옆 `data/` — `.gitignore`)의 `setup.json` 을 읽어 고른 방식으로 `startServer` 를 같은 프로세스에서 띄우고, `http://127.0.0.1:<설정 포트, 기본 8790 — 쓰고 있으면 빈 포트>/setup#key=<실행마다 만드는 열쇠>` 를 기본 브라우저로 연다(`open`·`cmd start`·`xdg-open`). 처음이면 설정 화면만. 설정 화면은 127.0.0.1 에만 붙고 요청마다 연결한 쪽 루프백, `Host` = 루프백 이름 + 이 포트(DNS 재바인딩), `Origin`·`Sec-Fetch-Site` 같은 출처, API 는 `X-Setup-Key` 열쇠와 JSON 본문을 본다. 페이지는 바깥 출처 없이 `script-src 'self'` CSP. 방식 → 서버 설정은 환경 변수 꼴(`serverEnv` — 비밀값은 파일 경로로만)로 만든 뒤 서버가 같은 변수를 읽는 함수로 옵션을 짓는다(설정 화면으로 띄운 서버 = 같은 변수로 `server.mjs` 를 띄운 서버, 데모 꼴은 끔). 나만 쓰기: 127.0.0.1·`none`·개발 꼴, 방은 메모리(지금 그대로), 주소 `/?collab`. 나머지 셋은 운영 꼴: hs256 비밀키·관리 키를 처음에 0600 파일로(Windows 는 `icacls` 로 사용자 하나에게만 — 시험 못 함), 출처 목록 = 보여 주는 주소, `COLLAB_EMBED_ORIGINS=none`·`COLLAB_INVITES=on`·`COLLAB_CSP=recommended`·저장소 `data/rooms`·**보존 기한 30일**(학교 쓰임: 한 달 아무도 열지 않은 방은 끝난 일로 보고 지운다 — 학생 문서를 끝없이 쌓지 않으면서 몇 주 쉰 방은 남는다). 관리자 링크 = `/upload#token=<room *, scope create, 24시간>`(남은 시간이 한 시간 아래면 새로). **내부 연결**: 0.0.0.0 HTTPS, 자체 서명 인증서를 외부 실행 파일·npm 패키지 없이 직접 짓는다(`setup/cert.mjs` — X.509 v3 DER + `crypto.sign`, ECDSA P-256, SAN = 내부망 IPv4·호스트 이름(ASCII 만)·`.local`·localhost·127.0.0.1, cA=false, serverAuth, 398일 — 애플 825일 상한 안, 새 주소가 생기거나 만료 30일 안이면 새로). 주소는 기본 경로의 주소(UDP connect 로 알아냄, 패킷 없음) → 사설망 → 가상 망(bridge·utun·docker 등) 차례로, 화면은 첫 주소를 크게·나머지를 접어 둔다. 크롬·엣지·사파리·파이어폭스 경고 넘기는 법, 방화벽 안내. **외부 연결**: cloudflared 를 처음 고를 때 GitHub 최신 릴리스에서 받는다 — 체크섬은 릴리스 본문의 "SHA256 Checksums"(필수)와 API 의 자산 `digest`(있으면) 둘 다 맞아야 쓴다. macOS `.tgz` 는 본문 해시가 묶음이 아니라 풀어낸 실행 파일의 것이라(2026.12.0 에서 확인) digest 로 묶음을, 본문으로 실행 파일을 본다(tar 는 직접 읽음). 받은 실행 파일의 해시를 곁에 적고 쓸 때마다 견준다. `cloudflared tunnel --config <빈 설정> --no-autoupdate --url http://127.0.0.1:<포트>` 의 출력에서 `https://….trycloudflare.com` 을 읽어(api.trycloudflare.com 은 뺌) 출처 목록에 넣고 서버를 띄운 뒤 "Registered tunnel connection" 을 기다린다. 서버는 127.0.0.1 http + `COLLAB_TRUST_PROXY=1`. 주소가 바뀐다는 안내. **내 도메인**: 도메인 + 터널 토큰(대시보드의 설치 명령을 통째로 붙여 넣어도 `eyJ…` 만 고르고 {a,t,s} JSON 인지 본다) → `cloudflared tunnel … run --token-file <0600 파일>`(명령줄·`TUNNEL_*` 환경에 싣지 않음). 토큰은 상태·응답에 싣지 않고 기록 줄은 모두 비밀값을 `[가림]` 으로. 대시보드 순서 안내(Networking → Tunnels → Create a tunnel, Routes → Published application(예전 Public Hostname) → `http://127.0.0.1:<포트>`). 상태: 시작 중·받는 중(진행)·터널 연결 중·열림·실패(포트를 씀 등 까닭)·멈춤, 다시 고르면 지금 실행(받기·기다림)을 취소하고 바꾼다. 시험 `server/test/setup-*.test.mjs` 33개(방식 넷의 매핑, 운영 꼴 검사·실제 기동 경고 없음, 입력 다듬기, 주소 차례, 브라우저 명령, 인증서 SAN·서명·TLS SAN 확인, 체크섬 — 본문·digest·tgz·없음·공식 주소 밖, 가짜 cloudflared 로 주소 읽기·끝남·시간 초과·끊김, 외부 연결 끝까지(관리자 토큰으로 방 만들기, 다른 출처 403), 거절 — 루프백 밖·Host·Origin·Sec-Fetch-Site·열쇠·JSON, 토큰이 응답·상태·기록·명령줄·환경에 없음). 로컬 확인(macOS): 나만 쓰기·내부 연결을 curl 로(내부 연결은 만든 인증서를 CA 로 준 curl 의 SAN 확인 통과, 관리자 토큰으로 방 만들기 201), 외부 연결은 빠른 터널을 한 번 띄워 받은 주소의 `/healthz`·`/upload` 200 을 본 뒤 껐다 — **새 주소의 DNS 가 4분쯤 뒤에야 풀렸다**(그동안 NXDOMAIN, 터널 연결은 곧바로 됨 — 화면에 "몇 분 걸릴 수 있다"). 내 도메인은 실제 토큰 없이 단위 시험까지. 남은 것: Windows 에서 띄워 보기(브라우저 열기·icacls·방화벽 창·cloudflared.exe), 받은 cloudflared 의 판 올리기(지금은 처음 받은 판을 계속 씀), 사내 HTTP 프록시 뒤에서 받기 |
| 2026-12-16 | 공개 데모 열기 | 저장소 밖의 서버에서 데모 꼴(`COLLAB_DEMO=1`, 방 20개)로 띄우고 Cloudflare 터널로 공개 주소를 붙였다(README 맨 위). 서버는 루프백에서만 받고 바깥으로 여는 포트는 없다. 서비스에 메모리·CPU 상한을 걸어 같은 기기의 다른 서비스와 나눈다. 터널 뒤에서 주소마다 묶음이 사용자 주소로 세어지는 것(`COLLAB_TRUST_PROXY=1`), 두 브라우저 창의 동시 편집과 데모 안내를 공개 주소로 확인했다. 배포판 Node(Ubuntu apt)는 TypeScript 벗기기를 빼고 지어 서버가 뜨지 않아 공식 빌드를 썼다 — 서버 시작 검사가 이것을 분명한 말로 알리게 고쳤다 |
| 2026-12-16 | **표 칸 줄바꿈이 남의 화면에 반영되지 않음** (`collab-client/src/session/collab-session.ts`·`plugin.ts`, `server/canonical-worker.mjs`) | 원인: studio 는 표 칸 입력을 `insert`·`delete`·`replaceTextInCellDeferredPagination` 으로 해 쪽 나누기를 미루고, 잠잠할 때 자기 InputHandler 가 끝낸다(`flushDeferredPagination`). 원격 반영(`applyExternal` → `afterEdit`)은 InputHandler 의 미룸 표시가 서 있을 때만 끝내므로, 받는 쪽에서는 아무도 끝내지 않아 표 행 높이·뒤 문단 위치가 옛 그대로였다(표 구조 편집은 그 자리에서 전체를 다시 나눠 바로잡혔다). 보내는 쪽도 자기 InputHandler 가 끝낸 뒤 남의 묶음을 받아 되감고 자기 미확정(미룸 op)을 다시 얹으면 같았다. 서버 정본은 끝내지 않은 채 내보내 저장본·세대 전환 기준점에 옛 표 크기(HWPX `hp:sz height`)가 실렸다(digest 는 모델만 보므로 같다). 고침(0002·엔진은 그대로, **엔진 지문 바뀌지 않음** — 세션·플러그인·서버는 지문 밖): 세션이 원격 반영 구역(remote·replaced·replay·resync)을 세고, 그 안에서 불린 미룸 op(분류표 `*DeferredPagination` 중 기록하는 op 셋)의 결과가 칸 안 줄 흐름을 바꿨으면(`cellFlowChanged`, 모르면 바꿨다고 본다) 표시해 둔다 — studio 기록 훅은 `session.intercept` 를 거친다. 잠잠하면(마지막 반영 뒤 120ms, 이어지면 처음 미룬 때부터 1초 상한) 한 번 `host.flushLayout`(= `applyExternal('collab:layout', collabFlushLayout)` — 같은 자리의 `afterEdit` 가 내 InputHandler 의 미룸·재개형 작업도 함께 거둔다), 조합 중이면 조합이 끝난 뒤. rhwp 의 끝내기는 언제 불러도 전체를 맞게 나누고(재개형 작업은 구역에 표 하나뿐인 문서만, 그 밖은 전체 나누기), 미룬 것이 없으면 값싸다(215쪽 문서 Node 측정: 미룬 것 있을 때 약 96ms, 없을 때 1ms 아래). 정본은 export·exportReport·exportEncrypted 전에 `collabFlushLayout`(studio 가 저장·인쇄 전에 끝내는 것과 같다). 같은 미룸을 쓰는 다른 op: 분류표·studio 에서 미룸 표시를 남기는 것은 이 셋뿐이다(배치 괄호 `beginBatch`·`endBatch` 는 기록하지 않는 none 이고 받는 쪽은 op 를 하나씩 적용, 칸 서식의 `pending_cell_format_vpos` 는 배치 밖에서 곧바로 끝남, 찾아 바꾸기의 칸 바꾸기는 같은 `replaceTextInCellDeferredPagination`). 시험: 세션 단위 6(목록·판정, 몰아서 한 번, 줄 흐름 그대로면 하지 않음, 1초 상한, 조합 뒤, 되감은 보내는 쪽·내 입력은 InputHandler 몫), 서버 `deferred-layout.test.mjs`(내보낸 바이트 = 끝낸 문서 — 고치기 전 실패), 브라우저 새 `e2e/s12-cell-wrap.mjs` 13/13(숫자로: 표 상자 높이·행 높이·표 다음 문단 y·쪽 수를 그 자리에서 끝낸 배치와 견줌. 고치기 전 10개 중 5개 실패 — 받는 쪽 표 102.6 행[17.1×6] 다음 문단 y 404.5 vs 보내는 쪽 145.2 행 2 = 59.8 y 447.2, 되감은 보내는 쪽 145.2 → 102.6, 정본 hp:sz 7692 vs 10892. 고친 뒤 모두 통과, 두 칸 동시 입력 3개를 더함), collab-client 149/149, 서버 277 + 건너뜀 2, 브라우저 회귀 u1-undo 10/10·u3-undo-range 14/14·s8-8440-table-undo 4/4, studio tsc, `gen-catalog --check`. 남은 것: 원격 줄바꿈 뒤 잠잠함(최대 1초) 안에 studio 의 저장·인쇄를 누르면 InputHandler 가 미룸을 몰라 그 저장본에 옛 표 크기가 실린다 — 막으려면 0002 에서 InputHandler 가 바깥 미룸을 알아야 한다(지문이 바뀐다) |
