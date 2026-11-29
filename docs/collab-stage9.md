# 공동편집 9단계: 다른 시스템에 붙이기 위한 고침

8단계(`docs/collab-stage8.md`)까지로 기능은 갖췄다. 9단계는 이 저장소를 다른 문서 시스템의 편집기로 끼워 쓰려는 쪽의 검토에서
나온 요청을 다룬다(2026-11-29, 사용자 결정: 전부 진행). 붙이는 쪽에서는 파일·버전·권한·휴지통을 그 시스템이 정본으로 들고,
편집기는 그 시스템 화면의 iframe 으로 따로 선 출처에서 뜬다.

- 차례: **붙이기 전에 반드시(P)** → **붙인 뒤(Q)**. 같은 차례 안에서는 세션마다 병렬로 한다.
- 공개 저장소다. 보안 항목(P3·P4·P5)은 고치기 전에 재현 방법·수치를 커밋 글·문서·이슈에 적지 않는다. 고친 뒤에는 고친 동작만 적는다.
- 검토 쪽의 견본은 받지 않는다. 비교 도구와 지어낸 견본 둘은 받을 수 있다고 했다(받으면 저장소 밖에서 비교 기준으로만 쓴다).

## P 붙이기 전에 반드시

### P1 방 열 때 왕복 점검의 기준을 올린 원본으로 (cc-rhwp-3b)

- 지금 `roundtrip_check` 의 기준은 올린 바이트가 아니라 rhwp 가 한 번 저장한 것이다. 그래서 rhwp 가 첫 저장에서 이미 버리는 것
  (모르는 조각·이력·서명·변경 추적·구역 수 어긋남·깊은 중첩, hwp 의 추적 스트림 등)이 기준에도 없어 `ok: true` 가 된다.
- 바라는 꼴: 올린 원본과 같은 형식으로 내보낸 것을 구조 단위로 견준다.
  - hwpx: 조각이 있는지, XML 조각마다 요소 이름별 수(`<hp:t>` 는 이웃 토막을 합치므로 글자 합)
  - hwp: 스트림이 있는지, 스트림마다 레코드 태그별 수, 머리 속성 비트
  - 빠진 것은 `lost` 에 새 종류(`source`)로 넣는다. 지금 점검(원본 바이트 캐시로만 살아 있어 편집하면 사라질 것)은 그대로 두고,
    둘이 서로 메운다.
  - rhwp 가 왕복 보존을 위해 일부러 더하는 것(예: `META-INF/rhwp-table-row-grids.json`)과 정상적인 정규화는 잃음이 아니다.
    업스트림 samples(441)로 오탐을 재서 허용 목록을 정하고, 그 목록과 근거를 문서에 남긴다.
- `COLLAB_ROUNDTRIP=block` 에서 `source` 잃음은 방을 만들지 않는다.

### P2 서버가 문서를 쓸 때 rhwp 의 잃음 보고를 본다 (cc-rhwp-3b)

- 정본이 `doc.*` 를 쓸 때와 `GET …/document` 때 rhwp 의 `export*WithReport` 잃음 보고를 함께 만든다.
- 보고가 있으면 쓰지 않거나(설정), 응답 머리 또는 별도 끝점으로 붙이는 쪽에 알린다.
- rhwp 가 왕복 보존을 위해 내는 알려진 보고(표 행 격자 `metadataReduced` + 그 json)는 잃음으로 보지 않는다.
- 방 열 때 BinData 검사도 원본 기준(P1)으로 본다.

### P3 열린 연결에도 토큰·권한이 닿게 (cc-rhwp-68)

- 지금 규약 §2.4 는 "연결된 뒤에는 만료 시각이 지나도 끊지 않는다"이다. 권한을 거두거나 계정을 막아도 열린 편집이 이어진다.
- 바라는 꼴(규약 §2.4 를 바꾼다):
  - 연결마다 토큰 `exp` 에 끊는다. 클라이언트에는 `expired` → `getToken` 다시 받기 길이 이미 있다.
  - `url` 확인이면 주기적으로 다시 묻는다(주기 설정).
  - 바깥 시스템이 부르는 끊기 API(방·sub 단위). 서버끼리 인증으로 부른다.

### P4 운영 꼴의 기본값을 닫힌 쪽으로 (cc-rhwp-68)

- 운영 꼴(설정 하나, 예: `COLLAB_PROFILE=production`)을 둔다. 운영 꼴에서는 다음과 같다.
  - `COLLAB_AUTH` 가 없으면 시작을 거절한다.
  - scope 도 roles 도 없는 토큰·확인 답은 거절한다(지금은 `edit` 으로 본다).
  - `COLLAB_ROUNDTRIP=block` 인데 점검 보조가 없는 빌드면 시작을 거절한다.
  - `COLLAB_ALLOWED_ORIGINS`(Q4)와 끼워 쓰기 출처 목록(P7)을 반드시 받는다.
- 초대 토큰을 끄는 설정을 둔다.
- 개발 꼴(지금 기본)은 그대로 두되, 열린 설정으로 시작하면 시작 줄에 경고를 낸다.

### P5 한 사람이 방·서버를 붙잡지 못하게 (cc-rhwp-f6)

- 커서 메시지의 꼴 검사와 크기 제한(1KiB 안팎)
- `resync` 횟수 한도
- `POST /rooms` 는 본문을 읽기 전에 머리의 토큰부터 확인
- ws `maxPayload` 를 메시지 상한과 같게
- 사람·주소당 연결 수 한도
- 서버 핑(주기 설정)으로 죽은 연결을 걷음, 고정 웹소켓 경로 설정(앞단 프록시용)

### P6 문서 사본·편집 기록을 지울 수 있게 (cc-rhwp-3b)

- `DELETE /rooms/{room}`: 서버끼리 인증(관리 키)만 받는다. 사용자 토큰은 `create` 권한이어도 받지 않는다(남의 문서를 지우는 일이라 바깥 시스템만 부른다). 관리 키가 없으면 늘 거절한다. 열린 연결은 끊는다.
- 보존 기한 설정(N일 비면 폴더째 지움).
- "바깥 시스템이 받아 갔다"고 알리면 지우는 끝점.
- `COLLAB_ALLOW_ENCRYPTED` 는 지금처럼 기본 꺼짐.

### P7 끼워 쓰기 기본값과 편집기 빌드 손잡이 (cc-rhwp-68)

- 운영 꼴에서 끼워 쓰기 출처 목록을 반드시 받는다(`frame-ancestors`). 업스트림 embed 통로는 처음 붙은 출처에 묶을 뿐이라,
  막는 것은 `frame-ancestors` 하나다.
- 전체 CSP 를 낼 수 있게 한다(또는 정적 파일을 앞단이 내는 배포를 문서로).
- 빌드 손잡이 둘(0002):
  - 문서 양식 단추의 스크립트 실행 끄기(다시 켜는 API 도 닫음)
  - studio 브라우저 저장소(IndexedDB 의 되살리기 초안·이력·최근 문서) 끄기
- 손잡이는 붙이는 쪽이 0002 위에 자기 패치를 얹지 않아도 되게 하려는 것이다.

## Q 붙인 뒤

- **Q1 저장 알림(웹훅)** (cc-rhwp-3b): 방·seq·sha256 을 쉼·모두 나감·세대 넘김 때 알린다. 또는 seq 가 바뀔 때까지 기다리는 `HEAD`.
- **Q2 메모 주인을 sub 로** (cc-rhwp-68): `comment` 권한의 "자기 메모만"을 표시 이름이 아니라 `sub` 로 판정한다.
- **Q3 메모 시각을 서버가 정함** (cc-rhwp-f6): 지금 `ctx.memoTime` 은 기록하는 클라이언트가 정한다. 서버가 순서를 매길 때 정하거나 검사한다.
- **Q4 Origin 목록** (cc-rhwp-68): 운영 꼴에서 반드시 받는다(P4).
- **Q5 `url` 확인 호출의 자기 증명** (cc-rhwp-68): 공유 머리(또는 mTLS) 설정, 시간 제한 설정.
- **Q6 Node 판 표기** (cc-rhwp-f6): `server/package.json` engines 를 실제 최소 판(타입 벗기기가 기본인 판)으로, README 와 맞춤.
- **Q7 판을 바꿀 때 방에 사람이 있으면** (cc-rhwp-f6): "비우고 올리기" 차례(새 방 막기 → 모두 나가게 하거나 기다리기 → 올리기)와
  클라이언트 문구. 서버만 새 엔진으로 다시 띄웠을 때 참여자(미확정 편집 포함)가 어떻게 되는지 시험한다.
- **Q8 로그에 남는 것** (cc-rhwp-f6): 무엇이 남는지 규약에 적고, 줄이는 설정(예: 방 이름 해시).
- **Q9 커밋별 시험 결과** (cc-rhwp-f6): GitHub Actions(ubuntu)에서 client·server·Rust·무작위 동시 편집을 돌리고, 브라우저 e2e 는
  가능한 것부터. 8단계 E6 에서 Linux 컨테이너로 브라우저 시험이 도는 것을 확인했다.

## 물음에 대한 답

- 커밋별 시험 결과: Q9 로 한다.
- 규약 §2.4: 바꾼다(P3).
- rhwp 가 모르는 스트림이 든 hwp 견본: 업스트림 samples 에서 찾아 P1 시험에 쓴다. 없으면 지어낸 꼴을 만든다.
- P1·P2·P7 을 이 저장소에 넣을지: 넣는다.
- 메모 시각: Q3.

## 기록

| 날짜 | 항목 | 결과 |
|---|---|---|
| 2026-11-29 | **P1 원본 대조 — 잰 것과 허용 목록** (코드 세션 cc-rhwp-3b, `f730bd9` 위, 설계 세션 승인) | **잰 것**: 업스트림 samples 전부 485개(981ce66b, 16MB 넘는 것이 없어 7단계 B 의 441 보다 많다)에서 올린 원본과 rhwp 의 첫 저장(같은 형식)을 구조 단위로 견줬다 — HWPX 는 zip 조각 유무와 XML 조각마다 요소(이름공간 + 이름)별 수(`hp:t` 는 글자 합), HWP 는 CFB 스트림 유무와 DocInfo·BodyText·ViewText 구역의 레코드 태그별 수, FileHeader 비트. 견준 것 hwp 291·hwpx 167, HWP3 22 는 첫 저장이 HWP5 라 견주지 않음, 암호 3. FAT 가 망가진 hwp 2개는 엄격한 CFB 읽기로 열리지 않아 rhwp 처럼 관대한 읽기로 다시 견주게 했다. 허용 목록 없이: 458 중 365 줄어든 것 없음, 93 있음, **HWP 레코드가 줄어든 것은 0**(손대지 않은 스트림은 원본 바이트 그대로). 검토 쪽 비교 도구도 같은 485개에 돌려 대조했다 — drops 가 있는 122 와의 차이는 모두 도구 쪽 한계(확장자로 형식을 정함·DIFAT 를 읽지 않아 큰 hwp 의 "풀기?"·zip 디렉터리 항목·이름공간 접두어·안에 태그가 든 `hp:t` 를 세지 못함)였고 종류별 수는 같았다. **허용 목록**(근거·문서 수는 `collab-core/src/source_check.rs` 머리): 그림자 `type="NONE"` 23, 대각선 `type="NONE"` 2, 채우기 없음(빈 `fillBrush`·`winBrush faceColor="none"`) 2, 구역의 슬라이드 쇼 설정 `presentation`(한컴 기본값일 때만 — 24개 모두 그 값) 24, 표의 라벨 용지 설정 `label`(한컴 기본값일 때만 — 29건 모두 그 값) 14, 줄 배치 캐시 `linesegarray` 11, 개요 8~10 수준 `switch`(그 문단 모양을 쓰는 문단이 없을 때만 — 새 한컴 문서의 기본 스타일, 15개 모두 쓰는 문단 없음) 15, 한컴 hwpml 이름공간끼리 바뀐 요소(hwpx-02 의 `hh:intent` → `hc:intent`) 1, HWP 미리보기 `/PrvImage`·`/PrvText`, rhwp 자신의 곁 자료(HWPX `META-INF/rhwp-*`·HWP `/Rhwp*` — 업스트림 samples 에는 없고, rhwp 가 만든 문서를 다시 저장하면 `/RhwpLineSegTags` 를 다시 쓰지 않는 것을 서버 시험이 찾았다). **허용하지 않음(설계 세션 결정)**: 배포용 hwp(잃음 + 아래 설정으로도 막음), 그라데이션과 함께 있는 단색 `winBrush`(rhwp 가 그라데이션만 남김 — 보이는 결과가 같은지 확인하면 허용으로 옮긴다), 개요 8~10 수준을 쓰는 문단(detail "개요 번호 사라짐"). **허용 목록을 적용한 뒤(native·WASM 같음)**: 견준 460(관대한 읽기 2 포함) 중 **source 경고 32(7.0%)** — 차트·수식·한셀 OLE 의 대체 조각 `BinData/oleN.ole` 10, 배포용 4(배포용 비트·ViewText), 변경 추적 ViewText 1, 단색+그라데이션 3, 비표준 위치 책갈피 5·쪽 번호·단 컨트롤 중복 3(업스트림 시험 견본), 구역 수 어긋남 1, 그림 하이퍼링크 매개변수 1, 내장 글꼴 1, MS Word 호환 설정 1, FAT 가 망가진 hwp 의 요약 정보·스크립트·_LinkDoc 스트림 2. 개요 8~10 의 처리에 따라 31~46 이던 추정의 안쪽이다. **더하는 시간**(WASM, 점검 워커와 같은 호출, 원본 대조를 켠 것 − 끈 것, 견준 460): 중앙값 1.1ms·p90 37ms·p95 112ms·최대 1.2초(편람 HWPX 13.6MB, 점검 1,284 → 2,478ms). 첫 저장은 S2 의 것을 다시 쓰므로 더하는 것은 zip·XML 을 읽어 세는 몫이다. 새 시간 초과 없음(15초 상한을 넘는 것은 원본 대조 없이도 넘는 `issue2063_huge_cellbreak_table.hwp` 하나뿐 — 68초). **다시 재기**(rhwp 를 올리거나 허용 목록을 바꿀 때, 결과는 저장소 밖에): `scripts/build-wasm.sh` 뒤 `node scripts/roundtrip-survey.mjs --json <저장소 밖 결과.json>` — "원본 대조: 견줌 · source 경고 · 견주지 못함 · 약하게 견줌" 줄과 `source` 경고 목록을 본다(`--no-source` 는 옛 점검만, 더하는 시간을 견줄 때). 네이티브로 줄어든 것을 항목별로 보려면 `cd upstream/rhwp && COLLAB_SOURCE_SURVEY=<결과.jsonl> CARGO_TARGET_DIR=../../target cargo test -p rhwp --lib --locked --release collab::source_check::tests::survey_upstream_samples -- --ignored`(다른 폴더는 `COLLAB_SOURCE_SURVEY_DIR`) |
| 2026-11-29 | **P1 원본 대조 — 고친 것** (코드 세션 cc-rhwp-3b) | 새 `collab-core/src/source_check.rs`(비교·허용 규칙, 모듈 머리에 규칙표). `CollabCore::roundtrip_check_with_source(원본)` — 6단계 S2 결과에 원본 대조의 잃음을 `lost` 맨 앞 `{kind: "source", count: 줄어든 항목 수, detail: 무거운 것부터 넷("머리 비트 배포용(복사·인쇄 제한); 스트림 /ViewText/Section0", "조각 Contents/extra.xml; Contents/content.hpf 의 opf:item 4→3")}` 로 더하고, 견주지 못했으면 `sourceSkipped`(`format`·`unreadable`+`sourceReason`·서버가 다는 `encrypted`·워커가 다는 `unsupported`), 관대한 읽기면 `sourceWeak: "lenient-cfb"`. 첫 저장은 S2 의 것을 다시 쓴다(내보내기를 한 번 더 하지 않는다). WASM `collabRoundtripCheck(source?)`(주지 않으면 지금과 같다)·`collabIsDistribution()`. 워커 `load {keepSource}` 가 연 바이트를 들고 `roundtrip` 에 넘긴다(점검 워커만). 서버: `checkRoundtrip` 이 원래 암호 문서면 원본을 넘기지 않고 `sourceSkipped: "encrypted"`, `summarizeRoundtrip` 이 세 칸을 싣는다, block 은 지금 규칙(layout 말고는 막음)대로 `source` 도 막는다. **배포용 문서**: `COLLAB_ALLOW_DISTRIBUTION=1` 이 아니면(기본) `POST /rooms` 가 왕복 점검 전에 `422 {error: "distribution"}`, `GET /healthz` 에 `distributionAllowed`, 편집기의 "공동편집 시작"은 지금 문서가 배포용이면 서버가 허용하지 않는 한 만들지 않는다(편집기에서 올리는 바이트는 rhwp 가 이미 보호를 푼 것이라 서버가 알 수 없다). 안내 문구(`roundtrip.ts`·업로드 페이지): `source` 는 "rhwp 로 저장하면 편집하지 않아도 이 문서의 일부가 사라집니다(…)" 로 따로, 견주지 못했거나 일부만 견줬으면 덧붙임(`format` 은 알리지 않음). 규약 §5, README(`COLLAB_ROUNDTRIP` 설명·`COLLAB_ALLOW_DISTRIBUTION`·편집기에서 시작·알려진 한계), `scripts/roundtrip-survey.mjs` 가 원본을 넘긴다. **한계**: 원본 대조는 `POST /rooms` 로 올린 파일에만(편집기에서 시작하면 rhwp 가 다시 쓴 바이트), 원래 암호 문서·HWP3·HWPML 은 견주지 않는다, 늘어난 것과 속성 값의 차이는 보지 않는다. **시험**: Rust collab **161/161**(+7: rhwp 가 만든 HWPX 는 통과·원본을 안 주면 S2 그대로 / 시험 안에서 zip 으로 지은 모르는 조각(목차 올림·안 올림)·이력·서명·목차 밖 바탕쪽·구역 수 어긋남·zip 뒤 군더더기 / 허용 목록이 기본값일 때만 빠지고 기본값이 아니면 잡힘·글자 합 / 개요 8~10 을 쓰는 문단이 있을 때만 "개요 번호 사라짐" / 배포용 hwp 의 비트·ViewText·`is_distribution` / FAT 가 망가진 hwp 의 관대한 읽기·HWP3 `format` / rhwp 곁 자료는 빠지고 모르는 조각은 잡힘), 서버 **113 통과 + 2 건너뜀**(+3: 모르는 조각 HWPX 가 warn 은 만들고 welcome 에, block 은 422 / 원래 암호 문서는 `sourceSkipped: "encrypted"` / 배포용은 기본 422 distribution·healthz, 허용하면 만들고 source 가 배포용 비트를 알림. 6단계 S2 의 위조 레코드 시험은 rhwp 가 만든 문서의 `/RhwpLineSegTags` 를 잃음으로 잘못 잡아 곁 자료 허용을 더했다), collab-client **125/125**(+1 문구), studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-90d602d4a200-63e51224a7eb-5c4014f1ecd7` — 0001 주석과 WASM 표면이 바뀜) |
| 2026-11-29 | P1 검토 쪽 견본 대조 | 검토 쪽이 준 지어낸 견본 16개(처음 14개에 바탕쪽 표 중첩 2개가 더해짐, 저장소 밖에서만 씀)를 WASM 점검으로 돌린 결과 — **모두 검토 쪽 기대(want)와 같음**. 바탕은 통과, 모르는 조각(목차 올림: 조각·`opf:item` / 안 올림: 조각)·이력 조각·서명 조각·구역 수 어긋남(구역 조각·`opf:item`·`opf:itemref`)·목차 밖 바탕쪽·zip 뒤 군더더기(모르는 조각만 — 군더더기는 잃음 아님)는 그 조각, 한컴으로 저장한 변경 추적 HWPX 는 머리 추적 목록 넷과 본문 insert/delete Begin·End, 같은 문서의 HWP 는 `/ViewText/Section0`, 표 15겹은 통과·16겹은 바탕쪽 조각 셋과 본문 글자 2320→0 외, 바탕쪽 표 15겹은 통과·16겹은 바탕쪽 조각·글자, 차트의 대체 OLE 조각. 그림 조각이 빠진 HWPX 는 원본에도 그 조각이 없어 P1 로는 없음(P2 의 몫, 기대와 같음) |
| 2026-11-29 | **P2 rhwp 의 내용 손실 보고** (코드 세션 cc-rhwp-3b, `c1aa024` 위) | **잰 것**(저장소 밖, WASM): 보고 붙은 저장(`exportHwpWithReport`·`exportHwpxWithReport` — studio 의 명시 저장)과 결과 전송 형식의 저장(`collabExportState`)이 업스트림 samples HWP 293·HWPX 168 모두 **바이트가 같았고**, 보고를 낸 것은 0 — 검토 쪽 견본 2a(그림 조각이 빠진 HWPX) 하나만 `binaryContentEmptied`(`BinData/image1.png`)다. 그래서 서버의 사용자 저장본·내려받기를 보고 붙은 길로 바꿔도 파일은 그대로다. **고친 것**: collab-core `export_state_with_report`·`export_encrypted_with_report`(HWPX 는 `export_hwpx_native` 와 같은 문서, HWP 는 `export_hwp_with_adapter_snapshot`), `content_loss_summary` — `{count, losses: [{code, subject, path, reason, resourceId?, text}], known}`, rhwp 가 곁 자료로 왕복 보존하는 보고(표의 잠재 행 격자·글상자 텍스트 클립·정밀 문자 획·셀 테두리 그림 소유 — `metadataReduced`·`unsupportedByOutputFormat`, 설명에 "rhwp 왕복 보존")는 `known` 으로만 센다. 왕복 점검(S2)의 첫 저장도 이 길로 바꿔 보고를 `lost` 에 `{kind: "export", count, detail: rhwp 의 말}` 로 싣는다(원본 대조 다음, block 이 막음) — 목차에만 있는 그림처럼 원본 대조로 보이지 않는 것이 방을 열 때 보인다. P1 원본 대조에 "BinData 도 원본 기준"으로, XML 이 아닌 조각·스트림이 원본에는 내용이 있는데 저장본에서 비면 `emptied`("…의 내용이 비었음(N바이트 → 0)")를 더했다. WASM `collabExportStateWithReport`·`collabExportEncryptedWithReport`·`collabTakeExportReport`. 워커 `export {report}`·`exportEncrypted {report}`·`exportReport`. 서버 `COLLAB_CONTENT_LOSS=warn`(기본)\|`block`: 사용자 저장본(`saveDoc`)·내려받기(`downloadDocument`)가 보고를 받아 방에 남기고(`keepContentLoss` — 같은 seq 면 다시 내보내지 않음), warn 은 응답 머리 `X-Collab-Content-Loss: <수>`·`meta.json` 의 `docLoss`, block 은 내려받기 `422 content-loss`(보고를 싣는다)·저장본을 쓰지 않고 `docLoss` 만. 새 끝점 `GET /rooms/{room}/document/content-loss`(내려받기와 같은 권한, `{seq, count, losses, known}`). 업로드 페이지가 내려받을 때 잃음 수·block 거절을 알리고, 왕복 점검 문구는 `export` 를 원본 대조와 같은 "저장하면 편집하지 않아도 사라짐" 문장에 잇는다. 규약 §5·`GET …/document`·새 끝점, README(`COLLAB_CONTENT_LOSS`·문서 받기). **시험**: Rust collab **165/165**(+4: 보고 붙은 저장의 바이트 = 결과 전송 형식(HWP 둘·HWPX 둘) / 그림 조각을 뺀 HWPX 가 `binaryContentEmptied` 와 왕복 점검 `export` — 그대로면 없음 / 곁 자료 보고는 `known` 으로만 / 원본에 내용이 있던 그림 조각이 비면 `emptied`), 서버 **142 통과 + 2 건너뜀**(+2: warn — 방을 열 때 `export`, 내려받기 머리 1·끝점 보고·`docLoss`, 그대로인 문서는 머리 0·끝점 0·`docLoss` 없음, 끝점 권한 / block — 내려받기 422·저장본 안 씀·`docLoss`, 잃음이 없으면 그대로, 모르는 설정값은 시작 거부), collab-client **133/133**(문구 시험에 `export`), studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-90d602d4a200-f9e32d3bbe4c-5c4014f1ecd7`). 검토 쪽 견본 2a 는 WASM 점검에서 `export×1(BinData/image1.png … 빈 내용으로 저장했습니다)` — **검토 쪽 기대(want: 쓰기·내보내기 때 잃음 보고를 보고 막거나 알림)와 같음**. 업스트림 samples 485 다시 재기: 원본 대조 결과 그대로(source 32/460), `export` 경고 0 |
| 2026-11-29 | **P6 방 지우기·보존 기한** (코드 세션 cc-rhwp-3b, `97ba574` 위, 꼴은 설계 세션 결정 — 관리 키만) | **고친 것**: `DELETE /rooms/{room}` 과 받아 간 뒤 지우기 `POST /admin/rooms/{room}/taken {seq}` 는 **관리 키만** 받는다(P3 의 `authorizeManage(req, room)` 를 사용자 권한 없이 — `create` 토큰은 401, 관리 키가 없는 서버는 늘 거절). 본문을 읽기 전에 키를 본다(http.mjs 두 갈래). server.mjs `deleteRoom(name, why, {expectSeq})`: 방의 처리 사슬 안에서 seq 를 견주고(`taken`), 맞으면 지운 방 표시(`deleted`·`broken`) → 열린 연결·기다리는 연결을 `no-room` 으로 끊음(`disconnectWhere`) → 타이머·정본 워커를 내리고 메모리에서 내림 → 저장소 `remove`(방 폴더 통째로). 지우는 동안 `deleting` 에 이름을 두어 hello·내려받기가 저장소에서 되살리지 못하게 하고, 뒤에서 돌던 왕복 점검은 지운 방이면 결과를 meta 에 남기지 않는다. `taken` 은 seq 가 없거나 정수가 아니면 400(어느 판을 받았는지 늘 밝힌다), 지금 seq 와 다르면 `409 changed {seq}`, 메모리에 없는 방은 저장소에서 열어 본다. **보존 기한** `COLLAB_RETENTION_DAYS`(양수 일, 없으면 지우지 않음): 저장소의 방 중 메모리에 없고(열린 연결·정본 워커 없음) 마지막 활동이 기한 전인 것만 지운다 — 마지막 활동은 `meta.lastActive`(방을 메모리에서 내릴 때·서버를 닫을 때 남김, 새 `touch`), 없으면 `savedAt`. 뜰 때 한 번·하루마다 훑는다(`sweepRetention`). 운영 꼴에서 저장소를 쓰는데 보존 기한이 없으면 `checkProfile` 의 받아들인 위험 경고 "보존 기한 없음"(필수 아님, 개발 꼴은 알리지 않음). 클라이언트 `no-room` 문구를 지운 방에도 맞게 "방이 없습니다. 공동편집이 끝나 방이 정리되었거나 링크가 틀렸습니다"(e2e 의 `/방이 없습니다/` 는 그대로 맞음). doc-store `remove`·`touch`. 규약 §5(두 끝점·보존 기한)·§2.4 `no-room`, README(방 지우기·`COLLAB_RETENTION_DAYS`·운영 꼴 경고). **시험**: 서버 **155 통과 + 2 건너뜀**(+5, `room-delete.test.mjs`: 관리 키만 — 키 없음·`create` 토큰 401, GET 405, 거절은 아무것도 지우지 않음, 지우면 열린 편집이 `no-room`·4401, 폴더 없음, 내려받기 404, 다시 지우기 404, 지운 이름의 hello `no-room`, 관리 키가 없는 서버는 401 / `taken` — seq 없음·문자열 400, 사용자 토큰 401, 편집 뒤의 옛 seq 는 409 `changed {seq: 1}`·폴더 그대로, 서버를 다시 띄워 메모리에 없는 방을 seq 1 로 지움, 다시 하면 404 / 같은 이름으로 다시 만들면 새 방(인증 없는 서버의 첫 참여자 길 — welcome `base: null`·seq 0·기록 없음, meta 에 옛 저장본 없음·세대 0) / 보존 기한 — 서버를 닫을 때 `lastActive` 를 남김, 40일 전으로 고친 둘은 다시 띄울 때 지우고 최근 것은 그대로, 열린 방은 오래되어도 그대로, 0 은 시작 거부 / 운영 꼴 경고 — 저장소 + 기한 없음에만), collab-client 133/133, studio `tsc` 0. WASM 은 바뀌지 않았다(지문 그대로 `981ce66b4183-90d602d4a200-f9e32d3bbe4c-5c4014f1ecd7`) |
| 2026-11-29 | **Q1 저장 알림(웹훅)** (코드 세션 cc-rhwp-3b, `e945f8e` 위) | **고친 것**: 새 `server/webhook.mjs` — `webhookFromEnv`(`COLLAB_WEBHOOK_URL` http(s) + `COLLAB_WEBHOOK_SECRET`/`_FILE` 반드시, 32바이트 이상, 관리 키·JWT 서명 키와 같으면 시작 거부), `signWebhook`(HMAC-SHA256(비밀, `"<timestamp>.<본문>"`)), `createWebhook`(POST JSON, 머리 `X-Collab-Delivery`·`X-Collab-Timestamp`·`X-Collab-Signature: sha256=…`, 2xx 가 아니면 1·5·25초 뒤 같은 id 로 다시 — 서명은 그때 시각, 넘겨주기는 따라가지 않음, 시간 초과 5초, 그래도 안 되면 로그만, 닫을 때 다시 보내기를 멈추고 보내는 중인 것만 기다림). server.mjs: 알림 `{type: "document", id, reason, room, seq, generation, at, sha256?, format?, bytes?, contentLoss?, blocked?}` — 문서 내용 없음. `reason` 은 `idle`(쉼)·`empty`(모두 나감 — 그 seq 를 이미 저장했어도)·`generation`(세대 넘김)·`deleted`(지움, sha256 없음)·`shutdown`·`request`. `contentLoss` 는 P2 의 잃음 수, `COLLAB_CONTENT_LOSS=block` 으로 그 판을 내주지 않으면 `blocked: true`·sha256 없음. 보내기는 방의 처리 사슬 밖(`notifier.send` 는 곧바로 돌아온다). 저장소가 없어도 알림을 켰으면 쉼·모두 나감을 알린다(파일은 쓰지 않고 내보내 sha256 만). **sha256 이 내려받은 파일과 같게**: 정본은 세대를 넘기거나 방을 다시 열면 내보낸 바이트를 다시 읽는데 다시 읽기는 항등이 아니라, 같은 seq 라도 새로 내보낸 바이트가 다를 수 있다. 그래서 `GET …/document` 는 사용자 저장본이 지금 seq 를 덮으면 그 바이트를 준다(doc-store `readDoc`, 암호를 걸어 내려받기는 늘 새로 내보냄). 운영 꼴에서 알림 주소가 https 가 아니면(이 컴퓨터 안의 주소는 빼고) 받아들인 위험 경고. 규약 §5(저장 알림, 저장본을 준다), README(설정 둘·저장 알림). **기다리는 HEAD 는 두지 않았다**: (가) `url` 확인 방식이 이미 서버 → 바깥 시스템 길을 쓰므로 붙이는 쪽은 알림을 받을 수 있다, (나) seq 가 바뀔 때까지 붙잡는 요청은 방마다 기다리는 연결과 시간 상한·프록시 설정을 더 들여야 한다, (다) 알림을 놓쳐도 바깥 시스템은 `GET …/document` 의 `X-Collab-Seq` 로 따라잡을 수 있고, 다시 보내기·`empty` 알림(그 seq 를 이미 저장했어도 다시 알림)이 놓침을 줄인다. 필요해지면 `HEAD …/document?after=<seq>` 로 더한다. **시험**: 서버 **160 통과 + 2 건너뜀**(+5, `webhook.test.mjs`: 시험 안의 받는 서버로 — 편집 뒤 `idle` 알림의 내용·서명·id 머리, 넣은 글이 본문에 없음, 내려받은 파일의 sha256 = 알림, `empty` 는 같은 sha256, `generation` 은 seq 1·세대 1·같은 sha256 이고 다시 읽은 뒤의 내려받기도 같은 바이트, `deleted` 는 sha256 없음, 알림마다 다른 id / 500 두 번 뒤 200 — 같은 id 로 세 번·모두 서명이 맞음, 늘 늦는 받는 쪽 — 시간 초과·그만둠 로그, 그동안 편집 확정은 1초 안 / warn 은 `contentLoss: 1` + sha256, block 은 `blocked: true`·sha256 없음 / 설정 검사·서명 계산 / 운영 꼴 https 경고), collab-client 133/133, studio `tsc` 0. WASM 은 바뀌지 않았다 |
| 2026-11-29 | 8단계 이슈 7 번호 | 업스트림 이슈 #9593(여러 문단 지우기 뒤 표 간격). README 알려진 한계·패치 0001 주석(`text_editing.rs` 고친 곳 위 — bootstrap 확인 뒤 `scripts/update-patch.sh`, 주석 한 줄만 바뀜)·stage8 요약(올린 이슈로 옮김)·stage8 §기록 행에 채웠다 |
| 2026-11-29 | P5 한 사람이 방·서버를 붙잡지 못하게 (f6) | 서버가 거는 한도를 `server/limits.mjs` 에 모으고 규약 §3.4 에 표로 적었다. 커서 메시지는 1KiB 와 정한 꼴의 필드만 중계, `resync` 는 연결마다 1분 6회(넘으면 `limited` 로 미룸), `POST /rooms` 는 본문을 읽기 전에 토큰을 보고 거절하면 남은 본문을 받지 않고 닫음, ws `maxPayload` = 메시지 상한(넘으면 받는 도중 1009 — 클라이언트는 보내기 전에 UTF-8 바이트로 잰다), 주소마다 열린 연결 64·사람(자기 `sub`)마다 16·주소마다 새 연결 1분 120회, 서버 핑 30초로 죽은 연결을 걷음, 고정 웹소켓 경로(`COLLAB_WS_PATH`, `/healthz` 의 `wsPath` 로 링크에 실음), 앞단 프록시 주소(`COLLAB_TRUST_PROXY`). 같은 갈래로 hello 전 메시지 64KiB·hello 기다리기 60초·연결마다 확정 전 묶음 4개도 둔다. 연결 수 한도에 걸린 정상 클라이언트는 안내(`limited`)를 보이고 30초 뒤 스스로 다시 붙으며 미확정은 그대로 보낸다. 시험: 서버 `limits.test.mjs` 14, 세션 4, 브라우저 `s9-p5-limits.mjs` 4/4(고정 경로, 한도를 넘은 탭의 안내와 자리가 난 뒤 들어오기, 커서), 기존 브라우저 시험(커서·생애·동시 편집·되돌리기·재접속·표 되돌리기) 통과 |
| 2026-11-29 | Q3 메모 시각을 서버가 정함 (f6) | 서버가 메모를 만드는 op(`insertMemo`·`insertMemoByPath`·`insertMemoReply`)의 `ctx.memoTime` 을 받은 때의 서버 시각으로 바꾸고 그 묶음을 `replaced` 로 기록·방송한다(정본을 끈 서버도). 보낸 쪽은 6단계 S1 의 확정 길(`ackReplaced` — 되감고 서버 기록을 얹고 미확정을 다시 얹음)로 서버 값을 받으므로 클라이언트는 바꾸지 않았다. 기록에는 서버 값 하나만 남아 늦은 참여·재시작 복원·내려받기가 같은 시각이다. `replaced` 는 이제 서버만 붙인다(보낸 값은 버림). 한계: 편집 권한의 `state` 로 넣은 메모 시각은 검사하지 않는다(규약 §6). 시험: 서버 `memo-time.test.mjs` 3, 세션 1(내 메모 시각이 서버 값으로, 받는 쪽과 같은 문서), 브라우저 `s9-q3-memo-time.mjs` 4/4(서버 시계를 돌려 띄우고: 확정 뒤 보낸 쪽이 보는 메모 시각이 서버 값, B·정본 같음, 그 뒤 되돌리기·다시 하기 그대로, 내려받은 파일도 같은 시각). studio 에는 메모 시각을 보이는 화면이 없어(이 판의 studio 는 메모 위치만 쓴다) 메모 목록(`getMemoList` 의 `date`, 메모 창이 보일 값)으로 보았다. 문서 호출로 넣은 메모는 studio 되돌리기 기록에 없다(메모를 넣는 studio 명령이 없음 — Q3 와 무관, 고치기 전과 같음) |
| 2026-11-29 | 남의 메모와 내 되돌리기 (f6, Q3 시험에서 나온 물음) | 공동편집에서는 남의 메모가 내 되돌리기·다시 하기로 지워지지 않는다. 메모를 만드는 op(`insertMemo`·`insertMemoByPath`)는 분류표에 앵커 역할이 없는 구조 편집이라 U1 이 구역 전체에 닿은 것으로 보고(`collab-core` `ot.rs` `touches` 의 `Whole`), 그 구역에서 그 앞에 한 내 명령을 모두 막는다. 그래서 다른 문단의 메모도 막는다(안전하지만 넓다 — 좁히려면 분류표에 앵커 역할을 주는데, 엔진 지문이 바뀌므로 후보로만 둔다). 브라우저 `s9-memo-undo.mjs` 4/4: 내가 친 글 위, 다른 문단, 여러 문단 지우기(조각 복원) 뒤 합친 문단, 표 만들기(스냅샷 범위) 뒤 그 문단에 남이 단 메모 — 모두 막힘 안내, 메모·글 그대로, 정본 일치. 혼자 편집에서는 문서 호출로 넣은 메모가 그 앞 글의 되돌리기에 함께 지워지고 다시 하기로 돌아오지 않는다. 이것은 studio 되돌리기가 `executeOperation` 을 지난 변경만 기록한다는 업스트림의 계약이다(업스트림 devel `mutation-method-registry.ts` 의 설명: 기록하지 않은 변경은 되돌릴 수 없고 다시 하기를 무효화하지 않으며 스냅샷 복원에 함께 사라진다). 이 판의 studio 에는 메모를 넣는 명령이 없고, 업스트림 devel 은 메모 대화상자 명령(`insert:comment`, 기록되는 스냅샷 연산)을 더했다 — 새 결함이 아니므로 이슈로 올리지 않는다. 붙이는 쪽이 문서 호출로 메모를 넣으면 같은 일이 생긴다(그 사람 자신의 메모만) |
| 2026-11-29 | P3 열린 연결에도 토큰·권한이 닿게 (68) | 규약 §2.4 를 바꿨다. 방에 들어온 연결도 확인 결과의 `exp`(hs256 은 + 시계 오차 30초 — 확인이 통과하는 마지막 시각, url 은 답의 `exp`)에 `unauthorized expired` 로 끊는다. url 확인은 열린 연결마다 `COLLAB_AUTH_RECHECK`(기본 5분, 0 은 끔) 주기로 다시 묻고, 거절이면 그 이유, 들어갈 권한이 없어지면 `scope`, 권한·`sub`·이름이 바뀌면 새 이유 `changed` 로 끊는다(닿지 못하면 연결을 두고 다음 주기에). 바깥 시스템은 서버끼리 `POST /admin/disconnect {room?, sub?}` 로 끊는다(새 이유 `revoked`). 관리 키 꼴(`COLLAB_ADMIN_KEY`/`_FILE`, `Authorization: Bearer`, 32바이트 이상·서명 키와 다름, 다이제스트 비교, 본문을 읽기 전에 확인, 관리 키 전용은 `/admin/…`)을 정해 3b 의 P6 와 맞췄다(`server.mjs` 의 `authorizeManage`·`disconnectWhere`). 끝낸 연결의 메시지는 받지 않고 그 연결에 방송하지 않는다. 클라이언트: `changed` 는 지금 토큰으로 곧바로 다시 붙어 새 권한을 받고(읽기 전용이 걸리고 풀린다), `revoked` 는 포기·안내. 연결 중 `expired`·`changed` 의 닫힘은 끊김 배너 없이 백오프 없이 다시 붙고, 따라잡기에서 남의 편집이 없으면 "다시 연결" 안내도 내지 않는다. 같은 자리에서 f6 의 요청 둘: 플러그인이 닫는 코드를 세션에 넘김(`events.close(e.code)`), 빈 `?collab` 이 `/healthz` 의 `wsPath` 를 보고 그 경로로 붙음. 시험: 서버 `connection-auth.test.mjs` 10(서버 전체 137 + 2 건너뜀), 클라이언트 3(전체 132), 브라우저 `s9-p3-token.mjs` 8/8(부품 전용에서 연결 중 만료 → 부모의 새 토큰으로 이어 가며 12초 동안 친 48자 모두 정본·다른 참여자와 같음·배너 없음, 링크로 연 studio 는 만료 안내로 멈춤, 관리 API 로 그 방만 끊김, url 권한 edit→view→edit 에 읽기 전용이 걸리고 풀림, 고정 경로에 빈 `?collab`). 서버 쪽을 끄면 브라우저 시험 5/8 이 실패하고, 조용한 다시 붙기를 끄면 클라이언트 시험 2 가 실패한다. 기존 브라우저 시험 s5-deploy 16/16, s6-embed 8/8, s9-p5 4/4, s34 4/4, s9-q3 4/4, r7 10/10, t4 30/30, e5 14/14 통과. 끊기 직전에 미리 새 토큰을 받는 길(연결 안 토큰 갈아 끼우기)은 두지 않았다 — 끊은 뒤 다시 붙기가 화면에 드러나지 않아서다 |
| 2026-11-29 | P4 운영 꼴의 기본값을 닫힌 쪽으로 (68, Q4 함께) | `COLLAB_PROFILE=production` 하나로 묶었다(`server/profile.mjs`). 운영 꼴은 빠진 설정이 있으면 까닭을 모아 시작하지 않는다: 인증이 꺼짐(없음·`none`, 루프백이어도), 출처 목록 `COLLAB_ALLOWED_ORIGINS` 없음(Q4), url 확인인데 `COLLAB_AUTH_RECHECK=0`, `COLLAB_ROUNDTRIP=block` 인데 정본이 꺼졌거나 빌드에 점검 보조(`collabRoundtripCheck`)가 없음, 직접 넘긴 `hs256Auth`·`urlAuth` 가 `{strict: true}` 가 아님. 권한(`scope`)도 역할(`roles`)도 없는 토큰·url 답·끼운 검증 함수의 답은 운영 꼴에서 아무 권한도 없다(`unauthorized scope`, 방 만들기 403). 초대 토큰은 새 설정 `COLLAB_INVITES`(운영 꼴 기본 `off`, 개발 꼴 기본 `on`). 암호 문서·배포용 문서 받기와 `COLLAB_ENCRYPTED_DOWNLOAD=optional` 은 운영 꼴에서도 막지 않고 "경고(운영 꼴): 위험을 받아들인 설정" 한 줄. 개발 꼴은 동작 그대로이고 열린 설정(인증 없음, 출처 목록 없음, 권한 없는 토큰은 edit, 초대 토큰 켬 등)이면 "경고(개발 꼴): 열린 설정" 한 줄. 관리 키는 어느 꼴에서도 필수가 아니고, 없으면 "관리 API 꺼짐" 한 줄(`/admin/…` 는 401). `server/token.mjs` 는 `--scope` 가 없으면 `scope: edit` 를 토큰에 적는다(운영 꼴 서버에서도 쓰이게). 시험: 서버 `profile.test.mjs` 8(서버 전체 148 + 2 건너뜀), 클라이언트 133, 브라우저 `s9-p4-profile.mjs` 5/5(운영 꼴 업로드 페이지: 초대 토큰 없이 "만들지 않습니다" 안내와 편집기 링크 하나, 그 링크에 권한 있는 토큰은 들어가고 권한 없는 토큰은 "권한이 없습니다", `COLLAB_INVITES=on` 이면 권한별 링크 넷과 보기 링크의 읽기 전용). 권한 없는 토큰을 edit 로 보게 되돌리면 브라우저 1·단위 2 가 실패한다. 기존 s9-p3 8/8, s5-deploy 16/16, s6-embed 8/8 |
