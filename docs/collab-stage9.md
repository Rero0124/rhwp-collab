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

- `DELETE /rooms/{room}`(서버끼리 인증 또는 `create` 권한). 열린 연결은 끊는다.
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
| 2026-11-29 | 8단계 이슈 7 번호 | 업스트림 이슈 #9593(여러 문단 지우기 뒤 표 간격). README 알려진 한계·패치 0001 주석(`text_editing.rs` 고친 곳 위 — bootstrap 확인 뒤 `scripts/update-patch.sh`, 주석 한 줄만 바뀜)·stage8 요약(올린 이슈로 옮김)·stage8 §기록 행에 채웠다 |
