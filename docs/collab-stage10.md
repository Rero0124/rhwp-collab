# 공동편집 10단계: 끼워 쓰기 검토의 두 번째 요청

9단계(`docs/collab-stage9.md`)를 마친 판을 다른 문서 시스템에 붙이려는 쪽이 다시 검토했다. 그 뒤에 남은 것 가운데 이 저장소에서
고칠 것 12건이 왔다(2026-11-30, 사용자 결정: 전부 고침). 9단계의 막이가 말없이 지나가는 길이 대부분이다.

- 차례: **붙이기 전(R1·R2·R3·R6·R9·R11)** → **그다음(R4·R5·R7·R8·R10·R12)**.
- 공개 저장소다. 보안 항목(R4·R6·R7)은 고치기 전에 재현 방법·수치를 커밋 글·문서·이슈에 적지 않는다. 고친 뒤에는 고친 동작만
  적는다. 검토 쪽 재현 자료는 저장소 밖에서만 쓴다.
- 끝나면 검토 쪽 재현 시험(서버 수준·엔진 수준)이 모두 고친 쪽으로 판정되는지 본다.

## 붙이기 전

### R1 원본 대조를 하지 못했거나 약하게 했으면 block 이 막는다 (cc-rhwp-3b)

- 지금 원본 zip 의 한 조각이라도 못 읽으면 원본 대조 전체가 `sourceSkipped: "unreadable"` 이 되고 `ok: true` 로 남아, block 이
  방을 만든다.
- (가) block 은 `sourceSkipped`(`no-source` 밖 — 서버는 늘 원본을 넘긴다)와 `sourceWeak` 도 막는다. 풀고 싶은 쪽은 설정으로 연다.
- (나) 못 읽는 조각 하나 때문에 원본 대조 전체를 버리지 않는다. 그 조각은 `lost` 에 `unreadable` 줄임으로 세고, 나머지 조각은
  그대로 견준다.

### R2 원본 XML 조각을 엄격한 읽기가 못 읽어도 건너뛰지 않는다 (cc-rhwp-3b)

- 지금 원본 조각을 이름공간까지 보는 엄격한 읽기가 거절하면 그 조각의 요소 견줌이 표시 없이 빠진다(rhwp 는 그 조각을 연다).
- 원본 조각이 엄격한 읽기에 실패하면 `unreadable` 로 센다(R1 로 막힘). 또는 요소 수를 rhwp 와 같은 관대한 읽기로 센다.
  어느 쪽이든 결과에 "원본은 읽혔는가"를 남긴다.

### R3 HWP3 은 원본 대조를 하지 않는다 (cc-rhwp-3b)

- HWP3 은 첫 저장이 HWP5 라 `sourceSkipped: "format"` 이다. R1 (가)로 block 이 막는다.
- 운영 꼴에서 HWP3 을 받을지 설정으로 두고(예: `COLLAB_ALLOW_HWP3`), 운영 꼴 기본은 거절한다(cc-rhwp-68 의 꼴 판정과 맞춤).

### R6 운영 꼴의 왕복 점검·잃음 보고 기본을 block 으로 (cc-rhwp-68)

- 지금 운영 꼴에서도 `COLLAB_ROUNDTRIP`·`COLLAB_CONTENT_LOSS` 기본이 warn 이고, warn·off 를 골라도 경고가 없다.
- 운영 꼴 기본은 둘 다 block. warn·off 를 고르면 "받아들인 위험" 경고 한 줄.

### R9 편집기에서 시작한 방은 원본 대조를 하지 않는다 (cc-rhwp-68)

- 원본 대조는 `POST /rooms` 로 올린 파일에만 한다. 편집기의 공동편집 시작(첫 참여자의 기준점)이 올리는 것은 rhwp 가 이미 다시 쓴
  바이트라, 원본에만 있던 것이 빠진 채 기준점이 된다.
- 둘 중 하나(또는 둘 다):
  - 운영 꼴에서 편집기 시작(첫 참여자 기준점, launcher)을 기본으로 끈다(설정 하나).
  - 편집기 시작에서도 연 원본 바이트를 함께 올려 점검 워커가 원본 대조를 하게 한다.

### R11 편집 중 필드가 사라지는 업스트림 결함을 잃음 보고로 잡는다 (cc-rhwp-f6)

- 업스트림 #9630 의 ②·③(패치 0001 은 ① 만 고침)은 저장하면 필드가 사라지거나 범위가 바뀐다. rhwp 는 이것을 잃음 보고에 넣지
  않아 `COLLAB_CONTENT_LOSS` 가 막지 못한다.
- 정본이 저장본·내려받기를 쓸 때 "메모리의 필드·메모 목록(종류·이름·문단·범위) = 내보낸 바이트를 다시 읽은 목록"인지 대조하고,
  다르면 P2 보고에 새 code 로 넣는다(block 이면 막힘, warn 이면 머리·끝점).
- 편집하지 않은 문서에서 거짓 막힘이 없는지 업스트림 samples 로 잰다.

## 그다음

### R4 hs256 에서 끊은 사람이 같은 토큰으로 다시 들어오지 못하게 (cc-rhwp-68)

- 관리 API 로 끊은 sub(또는 그 토큰)를 그 토큰의 exp(+허용 오차)까지 hello 와 HTTP 확인에서 `revoked` 로 거절한다. 메모리 목록이면
  된다(다시 띄우면 비어도 exp 가 짧으면 받아들일 만하다).

### R5 문서: hs256 끊기가 무엇을 하는지 (cc-rhwp-68)

- R4 의 동작과 한계(다시 띄우면 목록이 빔)를 README "권한 거두기"와 규약 §5 에 적는다.

### R7 url 확인 호출은 넘겨주기를 따르지 않는다 (cc-rhwp-68)

- 확인 호출의 `redirect` 를 따르지 않게 하고(웹훅처럼), 3xx 는 `unavailable` 로 본다.

### R8 원본의 `META-INF/rhwp-*` 는 rhwp 가 실제로 쓰는 것만 뺀다 (cc-rhwp-3b)

- 지금은 `META-INF/rhwp-` 로 시작하는 원본 조각을 모두 견주지 않는다. rhwp 가 실제로 쓰고 다시 만드는 곁 자료 이름만 목록으로
  빼고, 그 밖은 다른 조각처럼 견준다.

### R10 잃음 보고로 저장이 막히면 방 참여자에게 알린다 (cc-rhwp-3b)

- `COLLAB_CONTENT_LOSS=block` 으로 저장본을 쓰지 않을 때 방에 한 번 알리는 메시지(예: `content-loss {seq, count}`)와 클라이언트 문구.
  뒤에 들어오는 사람은 `welcome` 으로 받는다.

### R12 저장 알림을 놓쳤을 때 맞춰 볼 길, README 한계 (cc-rhwp-68)

- 관리 키로 부르는 방 목록 `GET /admin/rooms` → `[{room, seq, generation, savedSeq, docLoss?}]`, 또는 다시 보내기 횟수·간격 설정.
- README 알려진 한계에 업스트림 #9564(HWPX 글머리표 문자)·#9620·#9622(편집 뒤 배치)를 더한다.

## 기록

| 날짜 | 항목 | 결과 |
|---|---|---|
| 2026-11-30 | R6 | 운영 꼴에서 `COLLAB_ROUNDTRIP`·`COLLAB_CONTENT_LOSS` 를 주지 않으면 둘 다 `block`(개발 꼴은 그대로 `warn`). `warn`·`off` 를 고르면 "경고(운영 꼴): 위험을 받아들인 설정" 줄에 남는다. 정본이 꺼졌는데 기본 `block` 이면 시작하지 않고 고르는 법을 알린다. 서버 시험 194 통과·2 건너뜀(새 `production-defaults` 4개) |
| 2026-11-30 | **R1 원본 대조의 빈틈을 block 이 막음** (코드 세션 cc-rhwp-3b, `41cb9a5` 위) | **(나) 엔진**: 원본 zip 의 한 항목을 읽지 못하면(CRC 틀림·모르는 압축 방식) 원본 대조 전체를 `sourceSkipped: "unreadable"` 로 버리던 것을, 그 조각만 `source` 잃음 "원본의 Contents/extra.xml 를 읽지 못함"으로 세고 나머지 조각은 그대로 견주게 했다. HWP 도 같다 — 원본의 레코드 스트림을 풀지 못하거나 레코드로 읽지 못하면 그 스트림을 세고(엄격한 읽기일 때, 관대한 읽기에서 경로를 못 찾는 것은 `sourceWeak` 가 알린다), 지금까지는 말없이 건너뛰었다. `unreadable` 은 이제 zip 의 가운데 목록·CFB 자체를 읽지 못할 때만이다. **(가) 서버**: `COLLAB_ROUNDTRIP=block` 이 잃음이 없어도 원본 대조를 못 했거나(`sourceSkipped`, `no-source` 밖) 일부만 했으면(`sourceWeak`) `422 {error: "roundtrip", reason: "roundtrip-uncompared"}` 로 막는다. 새 설정 `COLLAB_ROUNDTRIP_SOURCE=require`(기본)\|`optional`(표시만 — 운영 꼴에서 block 과 함께면 받아들인 위험 줄). 따로 받기로 한 원래 암호 문서(`COLLAB_ALLOW_ENCRYPTED` → `encrypted`)는 견줄 원본이 없어 막지 않는다. HWP3(`format`)은 R3 전까지 막힌다. 판정은 `roundtripBlockReason`(server.mjs, 내보냄). 안내 문구(`roundtrip.ts`·업로드 페이지): 잃음 없이 막혔으면 "원본 대조를 하지 못해(일부만 해) 방을 만들지 않았습니다: …", 잃음과 함께면 까닭을 덧붙인다. 규약 §5(block 판정·원본의 한 조각을 못 읽을 때·`unreadable` 의 뜻), README(운영 꼴 줄·`COLLAB_ROUNDTRIP` 설명·새 `COLLAB_ROUNDTRIP_SOURCE` 줄). **업스트림 samples 485 다시 재기**(WASM 점검 워커와 같은 호출, 고치기 전은 네이티브 전수 측정과 문서별로 대조): source 경고 32/460(7.0%) 그대로, 문서별 차이 0 — samples 에는 한 조각만 못 읽는 문서가 없다(오탐 늘지 않음). 견주지 못함 format 22(HWP3)·약하게 견줌 lenient-cfb 2(FAT 가 망가진 hwp — 둘 다 source 잃음이 있어 지금도 막힘)는 그대로다. **시험**: Rust collab **188/188**(+1: 시험 안에서 지은 HWPX 의 한 조각을 CRC·압축 방식 99 로 망가뜨리면 그 조각만 "원본의 … 를 읽지 못함", 원본 대조는 버리지 않고 다른 모르는 조각도 잡는다 — 고치기 전 코드에서는 `sourceSkipped: unreadable` 로 실패), 서버 **200 통과 + 2 건너뜀**(+4: 대역 보조로 unreadable·format·lenient-cfb 가 block 에서 422 roundtrip-uncompared·optional 이면 201·warn 은 201·no-source 는 막지 않음·모르는 값이면 시작 거부 / `roundtripBlockReason` 판정 / 운영 꼴 optional 경고 줄 / 진짜 엔진으로 CRC·압축 방식 99 가 block 422 roundtrip 이고 원래 암호 문서는 block 이어도 201), collab-client **139/139**(문구 4줄), studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-3ac7d88ccebd-124041abfdfc-8632b512a799` — collab-core 가 바뀜). |
| 2026-11-30 | **R2 엄격한 읽기가 거절한 원본 XML 조각** (코드 세션 cc-rhwp-3b, `ac99562` 위) | **까닭**: 원본 XML 조각을 이름공간까지 보는 엄격한 읽기(roxmltree)가 거절하면 그 조각의 요소 견줌이 표시 없이 빠졌다. rhwp 의 HWPX 읽기는 요소를 이름공간 없이 로컬 이름으로 보므로, 선언하지 않은 접두어가 든 조각도 rhwp 는 연다 — 그 조각에서 rhwp 가 버리는 것(변경 추적 등)이 보이지 않았다. **고친 것**(`source_check.rs`): 엄격한 읽기가 선언하지 않은 접두어로만 거절하면 그 접두어를 뿌리 요소에 선언해 다시 읽는다(관대한 읽기, rhwp 와 같은 것을 센다). 접두어의 이름공간은 맞은편 조각(원본이면 저장본의 같은 조각)의 뿌리 선언에서 — 한컴 접두어(`hp` 등)의 선언만 빠진 조각도 저장본과 같은 열쇠로 세져 거짓 잃음이 없다. 없으면 자리표시 이름공간. 저장본도 같은 방법으로 읽는다 — rhwp 는 알아보지 못한 머리 조각의 요소를 접두어 선언 없이 그대로 다시 쓴다(그래서 지금까지는 저장본 쪽을 "읽지 못함"으로 셌다). 다른 까닭(같은 속성 둘 등)으로 못 읽는 원본 조각은 "원본의 … 를 읽지 못함"으로 센다(R1 처럼 block 이 막는다). **"원본은 읽혔는가"**: 관대하게 읽은 원본 조각은 결과의 `sourceLenient: [조각 이름…]`(앞의 8개, 서버가 응답·meta·welcome 에 그대로 싣고, 안내 문구는 없다). 그래서 결과로 원본이 어떻게 읽혔는지 안다 — `sourceLenient` 가 없으면 모두 엄격하게 읽었고, 못 읽은 조각은 `source` 잃음에, 원본 전체를 못 읽었으면 `sourceSkipped` 에 있다. 규약 §5 에 이 문단과, 조정 세션 요청대로 "원래 암호 문서로 만든 방은 원본 대조를 하지 않는다(block 이어도 `COLLAB_ALLOW_ENCRYPTED` 면 이것으로 막지 않음)" 한 줄. **업스트림 samples 485 다시 재기**: source 경고 32/460(7.0%) 그대로, R1 판과 문서별 차이 0, `sourceLenient` 0 — samples 에는 엄격한 읽기가 거절하는 원본 조각이 없다(저장소 밖에서 따로 훑어 본 것도 암호 HWPX 의 조각 셋뿐 — 그 문서는 견주지 않는다). 관대한 읽기는 엄격한 읽기가 거절할 때만 돌아 더하는 시간이 없다. **시험**: Rust collab **189/189**(+1: 시험 안에서 rhwp 바탕을 고쳐 — 구역 조각 끝에 선언하지 않은 `<zz:note/>` 는 "zz:note 1→0" 과 `sourceLenient`, 머리 조각의 같은 요소는 rhwp 가 그대로 쓰므로 잃음 없음, 구역 조각의 `xmlns:hp` 선언만 뺀 것은 잃음 없음, version.xml 에 같은 속성 둘은 "원본의 version.xml 를 읽지 못함" — 고치기 전 코드에서는 첫 꼴이 `{ok: true, lost: []}` 로 실패), 서버 **199 통과 + 2 건너뜀**(+1: 진짜 엔진으로 같은 꼴이 block 422 roundtrip, 응답에 `sourceLenient`), collab-client **139/139**, studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-3ac7d88ccebd-4a7d5bdf6879-8632b512a799`). |
| 2026-11-30 | R9 | 편집기의 "공동편집 시작"은 연 원본 파일을 그대로 올린다(0002 의 `openedSource` — 사용자가 연 바이트를 연 뒤 고치지 않은 동안만, 처음 고치거나 문서가 바뀌면 놓음). 업로드와 같은 길이라 원본 대조·배포용·암호 판정을 서버가 한다. 암호 문서면 문서 암호를 물어 함께 보내 원래 암호 문서인 방이 된다. 연 뒤 고친 문서는 다시 쓴 바이트를 `X-Collab-Start: editor` 와 함께 올리고, 새 설정 `COLLAB_EDITOR_START`(개발 꼴 `on`, 운영 꼴 `off`)가 `off` 면 422 `editor-start`(편집기는 미리 막고 까닭을 보임). `off` 면 인증을 끈 서버도 없는 방의 hello 를 `no-room` 으로. `/healthz` 의 `editorStart`. 운영 꼴에서 `on` 은 받아들인 위험 경고. 큰 문서(편람 HWP 10.7MB)에서 붙잡은 원본은 파일 크기만큼이고 처음 고치면 놓음(브라우저 e2e). 시험: 서버 `editor-start` 4, 편집기 시작 단위 2, studio 2, e2e `s10-r9-launcher` 4/4, `d3-launcher` 9/9 |
| 2026-11-30 | R4 | 관리 API 가 `sub` 를 끊으면 끊은 토큰이 통과하는 마지막 시각(`exp` + 허용 오차)까지, 또는 `until` 과 견줘 늦은 쪽까지 그 `sub` 를 `hello`(`unauthorized revoked`)와 HTTP 확인(`403 revoked`)에서 거절한다(같은 토큰·새 토큰 모두, `room` 을 주면 그 방에서만). 끊은 연결도 `until` 도 없거나 `room` 만 주면 거두지 않는다. 메모리 목록. 답에 `revoked: {sub, room?, until}`. 서버 시험 새 `revoke` 4개(같은 토큰·새 토큰·HTTP, 방 단위, 시각이 지나면 다시 들어옴, `until`) |
| 2026-11-30 | R5 | README "권한 거두기"와 규약 §5 `POST /admin/disconnect`·§2.4 에 R4 의 동작과 한계(메모리 목록이라 다시 띄우면 빔 — `hs256` 토큰 수명을 짧게, url 확인은 바깥 시스템이 거둠)를 적었다 |
| 2026-11-30 | R7 | url 확인 호출은 넘겨주기를 따르지 않는다(`redirect: 'error'`) — 3xx 는 `unavailable` 로 보고 본문을 보지 않는다(따르지 않는 mTLS·CA 호출과 끼운 fetch 도). 통과(`ok: true`)는 2xx 답에서만. 규약 §2.3·README 설정 표. 서버 시험 새 `url-redirect` 3개(302·307·308 에 다른 서버로 아무것도 가지 않음, 3xx·2xx 아닌 답의 `ok: true`, CA 를 쓰는 https 호출) |
| 2026-11-30 | R12 | 관리 키로 부르는 방 목록 `GET /admin/rooms` → `{rooms: [{room, loaded, seq, generation, savedSeq, docLoss?, participants?}]}` — 메모리의 방과 저장소에만 있는 방(목록은 방을 메모리로 올리지 않음, 저장소의 seq 는 기록의 마지막 줄을 끝에서부터 읽음). 다시 보내기 설정 대신 이 길을 골랐다(바깥 시스템이 멈춰 있던 동안의 알림도 맞출 수 있다). 규약 §5·저장 알림, README 저장 알림. README 알려진 한계에 업스트림 #9564·#9620·#9622 를 더했다. 서버 시험 새 `admin-rooms` 3개(관리 키·405·Origin, 메모리·저장소의 방과 쓰다 만 줄·64KiB 보다 큰 줄, block 의 docLoss) |
| 2026-11-30 | R11 편집 중 필드가 사라지는 업스트림 결함을 잃음 보고로 (f6) | **고친 것**: collab-core `field_check.rs`. 정본이 저장본·내려받기·암호 내려받기를 쓸 때(`export_state_with_report`·`export_encrypted_with_report`) 내보낸 바이트를 다시 읽어 편집기의 필드 목록(`collect_all_fields` — 본문·표 칸·글상자, 메모 포함: 종류·셀 필드·이름·자리·범위)이 메모리와 같은지 보고, 다르면 P2 보고에 `fieldListChanged`(reason `missingAfterSave`·`rangeChanged`·`addedOnSave`, 다시 읽지 못하면 `unreadableAfterSave`)를 더한다 — `COLLAB_CONTENT_LOSS=block` 이면 막고 warn 이면 머리·끝점. 방을 열 때의 왕복 점검은 이미 다시 읽은 문서로 견준다(더 읽지 않음). 자리의 표·글상자는 그 문단의 몇 번째로 센다. 서버(`summarizeContentLoss`)는 바꾸지 않았다(모양이 같다, 3b 와 맞춤 — R10 알림은 count 만 쓴다). **다시 읽기**: 문서 열기 전체(쪽 나누기·조판까지)는 WASM 에서 최대 7.3초라, 먼저 가볍게(파싱 + 미기입 누름틀 안내문 지우기 — 0001 에서 `clear_initial_field_texts` 를 `pub(crate)` 로) 읽고 어긋날 때만 전체로 한 번 더 읽어 둘 다 어긋날 때만 보고한다. 필드 있는 견본 407 개에서 가벼운 목록 = 전체 목록. 메모리에 필드가 없으면 다시 읽지 않는다. **잼**(편집 없이, 정본 길): pin samples 485(482 열림, 필드 있는 문서 92) 중 1, devel samples 2,078(2,075 열림, 407) 중 2 가 잡힌다 — 둘 다 HWPX 저장이 실제로 필드를 바꾸는 업스트림 결함이다(업스트림 #9684: 같은 자리에서 시작하는 누름틀 둘 가운데 둘째의 fieldBegin 이 fieldEnd 뒤에 쓰여 사라짐, #9685: 형광펜으로 시작하는 문단의 링크 범위가 읽을 때 9글자 밀리고 HWPX 저장마다 9글자씩 늘어남). addedOnSave 만 있는 문서는 0. 처음 잰 열쇠(컨트롤 번호)로는 issue6465 도 잡혔는데, HWPX 저장이 겹친 쪽 번호 위치 컨트롤을 하나로 줄여 뒤 표 번호가 밀린 것이라 순번 열쇠로 고쳤다. P1 원본 대조가 이 둘을 못 잡은 까닭: 원본 대조는 조각의 요소 수를 견주는데, 두 결함은 요소 수가 그대로이고 범위·짝(시작·끝 순서)만 바뀐다. **비용**(WASM, 보고 붙은 내보내기 − 보고 없는 내보내기): 필드 있는 문서 중앙값 2.4ms·p95 16ms, 편람 383쪽 HWPX 78ms(전체 읽기였으면 456ms), 최대 335ms(진짜 어긋남이 있어 전체로 한 번 더 읽은 문서), 필드 없는 문서 0.02ms. **시험**: collab-core 새 8(#9630 ③ 글 지우기·② 도형 뒤 메모가 잡힘 — 대조를 끄면 실패함을 확인, 편집 안 한 문서·보통 편집 0, 암호 길, 왕복 점검 export 항목, 가벼운 어긋남은 전체가 같으면 버림, 표 앞 컨트롤이 늘어도 같은 자리, 지킴: 견본 6 개에서 가벼운 목록 = 전체 목록), server 새 2(warn·block 에 fieldListChanged). Rust collab 195, client 139, server 192+2 |
| 2026-12-01 | **R3 HWP 3.0 문서를 받을지** (코드 세션 cc-rhwp-3b, `b077123` 위) | **까닭**: rhwp 는 HWP3 를 HWP5 로 저장하므로 올린 원본과 첫 저장을 견주지 못한다(`sourceSkipped: "format"`). R1 이후 block 은 이것을 막아, 운영 꼴에서 HWP3 를 쓰려면 원본 대조의 빈틈을 모두 여는(`COLLAB_ROUNDTRIP_SOURCE=optional`) 수밖에 없었다. **고친 것**: 새 설정 `COLLAB_ALLOW_HWP3=1\|0` — 주지 않으면 운영 꼴 `0`, 개발 꼴 `1`(지금 동작), 모르는 값이면 시작 거부. `0` 이면 `POST /rooms` 가 문서를 열기 전에(머리 글자 `HWP Document File` 로 가린다, `doc-store.mjs` `isHwp3`) `422 {error: "hwp3", reason: "hwp3"}` — 모드와 상관없이(배포용과 같은 꼴). `1` 이면 만들고 block 도 `format` 으로는 막지 않는다(`roundtripBlockReason` 의 `allowHwp3` — 서버에 오는 `format` 은 HWP3 뿐이다, R1 의 원래 암호 문서와 같은 꼴). 운영 꼴에서 `1` 이면 받아들인 위험 줄 "HWP3 받음(COLLAB_ALLOW_HWP3=1 — rhwp 가 HWP5 로 저장해 올린 원본과 견주지 못함)"(68 과 정한 자리, `checkProfile` 의 `allowHwp3`). `GET /healthz` 에 `hwp3Allowed`. 편집기: R9 로 고치지 않은 문서는 연 원본을 올려 서버가 가리지만, 연 뒤 고친 문서는 rhwp 가 HWP5 로 다시 쓴 바이트라 서버가 모른다 — 그래서 WASM `collabIsHwp3()`(collab-core `is_hwp3` — 연 형식이 HWP3 인가, 업스트림 `getSourceFormat` 은 HWP3 를 "hwp" 로 돌려준다)로 "공동편집 시작" 대화상자가 먼저 보고 서버가 받지 않으면 시작하지 않는다(배포용과 같은 꼴), `422 hwp3` 문구도 둔다("한글에서 HWP 나 HWPX 로 다시 저장한 파일로 시작하세요"). 업로드 페이지도 같은 문구. 규약 §5(HWP 3.0 문단·`/healthz`)·§6(운영 꼴), README(운영 꼴 줄·편집기에서 시작·설정 표·알려진 한계). **시험**: Rust collab **197/197**, 서버 **220 통과 + 2 건너뜀**(+5 새 `hwp3.test.mjs` — 업스트림 HWP3 견본으로: 운영 꼴 기본 422 hwp3·방 없음·HWP5 는 201·healthz `false` / 운영 꼴 `1` 은 기본 block 이어도 201·`sourceSkipped: format`·경고 줄 / 개발 꼴 기본 201(block)·`0` 이면 422·모르는 값 시작 거부 / `checkProfile` 경고 줄 / `isHwp3`. R1 시험을 개발 꼴 기본에 맞춤(`format` 은 `allowHwp3: false` 일 때만 막힘, 받기로 했으면 201), `roundtripBlockReason` 에 `format` 줄 셋, healthz 를 통째로 견주는 시험 넷에 `hwp3Allowed`), collab-client **141/141**(`parseHealth` — 옛 서버는 `hwp3Allowed: true` — 와 `422 hwp3` 문구), studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-de0d4a0b2aa2-b45e0097ed9b-8632b512a799` — WASM 표면에 `collabIsHwp3`) |
| 2026-12-01 | **R8 rhwp 곁 자료는 실제로 쓰는 이름만 뺌** (코드 세션 cc-rhwp-3b, `45587b6` 위) | **까닭**: 원본 대조가 `META-INF/rhwp-` 로 시작하는 HWPX 조각과 `/Rhwp` 로 시작하는 HWP 스트림을 모두 견주지 않아, 그 머리로 이름만 붙인 조각은 rhwp 가 첫 저장에서 버려도 보이지 않았다. **고친 것**(`source_check.rs`): 빼는 것을 rhwp 가 실제로 쓰고 다시 만드는 곁 자료 이름만으로 — 업스트림의 그 상수를 그대로 쓴다. HWPX 조각 10개(`rhwp-cell-border-paint.bin`·`rhwp-hwp3-external-realign`·`rhwp-hwp3-origin`·`rhwp-hwp3-paragraph-axis`·`rhwp-hwp5-origin`·`rhwp-hyperlink-format.json`·`rhwp-native-font-programs.json`·`rhwp-table-row-grids.json`·`rhwp-text-clips.json`·`rhwp-text-paint.json`), HWP 스트림 9개(`/RhwpCellBorderPaint`·`/RhwpHwp3ExternalRealign`·`/RhwpHwp3Origin`·`/RhwpHwpxOrigin`·`/RhwpHyperlinkFormat`·`/RhwpLineSegTags`·`/RhwpNativeFontPrograms`·`/RhwpTextClips`·`/RhwpTextPaint`). 같은 머리의 다른 이름은 다른 조각·스트림처럼 견준다(원본 쪽 읽지 못한 조각의 R1 셈도 같은 목록). 설계는 HWPX 만 적었지만 HWP 스트림도 같은 꼴이라 함께 고쳤다 — 다만 rhwp 는 모르는 HWP 스트림을 저장할 때 그대로 두므로(시험으로 확인) HWP 쪽은 지금 rhwp 로는 잃음이 생기지 않는다. rhwp 를 올려 곁 자료가 늘면 목록에 더한다(늘지 않으면 rhwp 가 만든 문서를 다시 저장할 때 그 조각이 잃음으로 보인다 — 시험·samples 다시 재기에서 드러난다). 규약 §5 에 한 줄, 모듈 머리 허용 목록 표. **업스트림 samples 485 다시 재기**: source 경고 32/460(7.0%) 그대로, R2 판과 문서별 차이 0 — samples 에서 `META-INF/rhwp-*` 가 든 HWPX 는 하나(`rhwp-hwp5-origin`, 목록 안)다. 경고 수가 하나 는 것은 R11 의 `export`(합친 판에 이미 있음)다. **시험**: Rust collab **198/198**(+1: 시험 안에서 rhwp 바탕에 `META-INF/rhwp-note.xml` 을 더하면 "조각 META-INF/rhwp-note.xml" — 고치기 전 코드에서는 `{ok: true, lost: []}` 로 실패 / rhwp 가 만든 HWP 에 지어낸 `/RhwpNote` 스트림을 더하면 rhwp 가 그대로 쓰므로 잃음 없음, 바이트 둘을 바로 견주면 "스트림 /RhwpNote" 이고 rhwp 의 `/RhwpLineSegTags` 가 빠지는 것은 잃음 아님. 곁 자료 시험은 지어낸 이름 대신 rhwp 가 쓰는 `rhwp-table-row-grids.json` 으로 바꿈), 서버 **220 통과 + 2 건너뜀**, collab-client **141/141**, studio `tsc` 0, 분류표 `--check`(지문 `981ce66b4183-de0d4a0b2aa2-8669118dac6b-8632b512a799`). |
| 2026-12-01 | **R10 잃음 보고로 저장이 막히면 방에 알림** (코드 세션 cc-rhwp-3b, `2f8676f` 위) | **까닭**: `COLLAB_CONTENT_LOSS=block` 이 사용자 저장본을 쓰지 않아도 방의 참여자는 알 길이 없었다(서버 기록·`meta.docLoss`·저장 알림의 `blocked` 뿐) — 편집을 이어 가도 받아 갈 판이 없다는 것을 모른다. **고친 것**: 서버(`saveDoc`)가 block 으로 저장본을 쓰지 않으면 그때 방에 있는 참여자에게 `content-loss {seq, count, codes}`(`codes` 는 rhwp 손실 보고의 `code` 를 겹치지 않게 8개까지 — 예 `fieldListChanged`)를 보낸다. 막히기 시작했거나 잃는 것(`count`·`codes`)이 바뀔 때만 — 잠잠할 때마다 다시 보내지 않는다. 뒤의 저장이 되면 `{seq, count: 0}` 으로 풀렸다고 한 번. 막힌 동안 들어오는 참여자는 `welcome.contentLoss` 로 받고, 서버를 다시 띄우면 저장소의 `meta.docLoss` 가 저장본(`docSeq`)보다 뒤일 때 되살린다(block 일 때만). 내려받기 거절(422)은 그 요청에만 답하고 방에 알리지 않는다. 클라이언트(`collab-session.ts`): 안내 `content-loss`(같은 것을 welcome·알림으로 거듭 받아도 한 번, 바뀌면 다시)·`content-loss-cleared`(알린 것이 있을 때만), 문구(`texts.ts`) "rhwp 가 지금 문서를 저장하면 일부(N곳)를 잃어 서버가 저장본을 쓰지 않습니다. 편집은 그대로 이어지지만 지금 판은 내려받거나 바깥으로 보낼 수 없습니다"·"잃는 것이 없어져 서버가 다시 저장본을 씁니다" — 수만 보이고 무엇인지는 `GET …/document/content-loss`. 규약 §3.2(`content-loss` 메시지·`welcome.contentLoss`)·§5, README(`COLLAB_CONTENT_LOSS` 줄). **시험**: 서버 **222 통과 + 2 건너뜀**(+2 새 `content-loss-notice.test.mjs` — R11 의 업스트림 견본(편집 없이 저장하면 칸 안 링크 범위가 바뀜)을 block·저장소로 열고 저장하면 방의 참여자가 `{type: "content-loss", seq: 0, count: 1, codes: ["fieldListChanged"]}` 를 한 번 받고, 같은 판을 다시 저장해도 다시 오지 않고, 뒤에 들어온 사람의 welcome·다시 띄운 서버의 welcome 에 같은 것, warn 으로 띄우면 없음 / 정본이 손실 보고 없이 내보내게 바꾼 대역으로 편집 뒤 저장이 되면 `{seq: 1, count: 0}` 이고 welcome 에서 빠짐, warn 은 방에 알리지 않음 — 고치기 전 서버에서는 둘 다 실패), collab-client **142/142**(+1: welcome·알림의 거듭 받기·바뀜·풀림·막힌 적 없는 풀림), Rust collab **198/198**, studio `tsc` 0, 분류표 `--check`(지문 그대로 `981ce66b4183-de0d4a0b2aa2-8669118dac6b-8632b512a799` — 엔진은 바뀌지 않음) |
