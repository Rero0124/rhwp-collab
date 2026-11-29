# rhwp-collab

rhwp-collab은 한글(HWP/HWPX) 문서를 여러 사람이 웹 브라우저에서 동시에 편집할 수 있게 해 주는 공동편집
프로젝트입니다.

문서를 읽고, 편집하고, 화면에 그리는 일은 [rhwp](https://github.com/edwardkim/rhwp)가 합니다. rhwp-collab은
그 위에서 각자의 편집을 주고받고, 순서를 맞추고, 서버에 저장하는 일을 맡습니다. rhwp를 포크하지 않고 고정한
버전에 작은 패치 두 개만 적용하기 때문에, rhwp가 업데이트되어도 따라가기 쉽습니다.

> 실험 단계의 프로젝트입니다. 다른 기기에서 쓰려면 HTTPS 와 접속 인증을 켜야 합니다([다른 기기에서 쓰기](#다른-기기에서-쓰기)).

## 주요 기능

- 같은 방에 들어온 사람들이 하나의 문서를 실시간으로 함께 편집하고, 서로의 커서 위치를 봅니다.
- 같은 문단에 동시에 입력해도 서로의 글자가 사라지지 않고 이어집니다.
- rhwp-studio의 편집 기능을 모두 동기화합니다. 자주 쓰는 기능은 편집 동작만 보내서 빠르고, 그 밖의 기능은
  편집 결과를 보내서 느리지만 빠짐없이 맞춰집니다.
- Ctrl+Z 로 내 편집만 되돌립니다. 다른 사람이 그 뒤에 같은 자리를 고쳤으면 되돌리지 않고 알려 줍니다.
- 연결이 끊겨도 계속 편집할 수 있고, 다시 연결되면 밀린 편집을 자동으로 주고받습니다.
- 서버가 편집을 받는 즉시 디스크에 기록하므로, 서버가 갑자기 꺼져도 편집이 사라지지 않습니다.
- Chrome, Firefox, Safari 엔진(WebKit)과 macOS, Windows, Linux에서 같은 문서가 같은 배치로 보입니다.
- 파일을 올려 방을 만들고 링크로 나눠 줄 수 있습니다. 편집기의 파일 메뉴에서 지금 문서로 바로 시작할 수도 있습니다. 링크마다 편집, 보기, 양식 입력, 메모 권한을 줍니다.
- 회사 문서 시스템처럼 이미 로그인과 파일 보관이 있는 곳에 붙일 수 있습니다. 토큰(JWT)이나 바깥 인증 서버로 접속을
  확인하고, API 로 방을 만들고 최신 문서를 받습니다.

## 빠른 시작

### 필요한 것

- [rustup](https://rustup.rs). Rust 버전과 WebAssembly 타깃은 rhwp가 지정한 것을 자동으로 씁니다.
- Node.js 22.18 이상(22 판) 또는 23.6 이상 — 서버가 TypeScript 파일을 그대로 읽는 판입니다. 범위 밖이면 서버가 시작하지 않고 그렇게 알립니다
- git

### 설치

```sh
git clone https://github.com/Rero0124/rhwp-collab.git
cd rhwp-collab

scripts/bootstrap.sh                                             # rhwp를 받고 패치를 적용합니다
cargo install wasm-pack --version 0.15.0 --locked --root .tools  # 빌드 도구를 프로젝트 안에 설치합니다
scripts/build-wasm.sh                                            # rhwp를 WebAssembly로 빌드합니다
(cd upstream/rhwp/rhwp-studio && npm ci)
(cd server && npm ci)
```

`bootstrap.sh`는 rhwp 저장소에서 필요한 부분만 받아 `upstream/rhwp`에 둡니다. 처음 받을 때 430MB 정도
내려받습니다.

`build-wasm.sh`가 만드는 WASM 은 공동편집 전용입니다. rhwp 가 저장한 구역의 표 칸 줄을 열 때·저장할 때 다시 재는 동작을
늘 끄므로, 이 빌드의 편집기를 공동편집 없이 써도 그 동작이 없습니다.

패치(`patches/`)나 `upstream.lock`이 바뀐 커밋을 받았으면 `scripts/bootstrap.sh`를 다시 실행하고 WASM 을 다시
빌드합니다. `bootstrap.sh`는 적용한 패치의 사본을 `upstream/rhwp/.git/cc-applied/`에 남겨 두었다가, 패치가 바뀌면
옛 패치를 되돌리고 새 패치를 적용합니다. `upstream/rhwp`에 패치가 아닌 변경이 섞여 있으면 덮어쓰지 않고 멈춥니다.

### 실행 (이 컴퓨터에서 시험)

터미널 두 개에서 서버와 rhwp-studio 개발 서버를 각각 띄웁니다. 서버가 `127.0.0.1` 에서만 받으면 접속 인증 없이 뜹니다.

```sh
node server/server.mjs                        # 공동편집 서버 (ws://127.0.0.1:8787)
```

```sh
cd upstream/rhwp/rhwp-studio && npx vite      # 편집기 (http://127.0.0.1:7700)
```

브라우저 창 두 개에서 아래 주소를 열면, 두 창이 같은 문서를 함께 편집합니다.

```
http://127.0.0.1:7700/?collab=ws://127.0.0.1:8787&room=demo&name=A
http://127.0.0.1:7700/?collab=ws://127.0.0.1:8787&room=demo&name=B
```

### 실행 (배포)

편집기를 정적 파일로 빌드해 서버가 함께 내주게 합니다. 그러면 한 주소가 편집기이자 공동편집 서버가 됩니다.

```sh
scripts/build-studio.sh                                          # 편집기 빌드 → target/studio
node server/token.mjs --new-secret > /안전한/경로/collab-secret    # 비밀키 (저장소 밖에 둡니다)

HOST=0.0.0.0 PORT=8443 COLLAB_PROFILE=production \
COLLAB_AUTH=hs256 COLLAB_AUTH_SECRET_FILE=/안전한/경로/collab-secret \
COLLAB_ALLOWED_ORIGINS=https://호스트:8443 COLLAB_EMBED_ORIGINS=none COLLAB_INVITES=on COLLAB_CSP=recommended \
COLLAB_TLS_CERT=/경로/cert.pem COLLAB_TLS_KEY=/경로/key.pem \
COLLAB_STATIC_DIR=target/studio COLLAB_DATA_DIR=./data \
node server/server.mjs
```

`COLLAB_PROFILE=production`(운영 꼴)이면 빠진 설정이 있을 때 서버가 시작하지 않고 그 까닭을 알립니다.

- 인증(`COLLAB_AUTH=hs256` 또는 `url`)과 출처 목록(`COLLAB_ALLOWED_ORIGINS` — 같은 출처로만 쓰면 이 서버의 주소)이 있어야 합니다.
- 끼워 쓰기 출처 목록(`COLLAB_EMBED_ORIGINS` — 편집기를 iframe 으로 넣을 페이지)이 있어야 합니다. 다른 페이지에 넣지 않으면
  `none`, 같은 출처의 페이지에만 넣으면 `self` 입니다.
- `url` 방식이면 연결 중 다시 묻기(`COLLAB_AUTH_RECHECK`)를 끌 수 없고, `COLLAB_ROUNDTRIP=block` 이면 그 점검을 할 수 있는
  빌드여야 합니다.
- 권한(`scope`)도 역할(`roles`)도 없는 토큰은 들어오지 못합니다(개발 꼴에서는 편집 권한으로 봅니다).
- 모든 방 토큰(`room` 이 `*`)은 방 만들기에만 받습니다(`COLLAB_WILDCARD_ROOM=create`). 방에 들어가거나 문서를 받을 토큰은
  방마다(`room` 에 방 이름) 만듭니다. `any` 로 켜면 시작은 하되 경고 한 줄을 남깁니다(`hs256` 만 — `url` 방식은 바깥 시스템이
  방마다 판단합니다).
- 암호 문서·배포용 문서를 받거나(`COLLAB_ALLOW_ENCRYPTED`·`COLLAB_ALLOW_DISTRIBUTION`) 원래 암호 문서를 암호 없이 내려받게 하면
  (`COLLAB_ENCRYPTED_DOWNLOAD=optional`) 시작은 하되 경고 한 줄을 남깁니다. 저장소(`COLLAB_DATA_DIR`)를 쓰는데 보존 기한
  (`COLLAB_RETENTION_DAYS`)이 없을 때, 저장 알림 주소(`COLLAB_WEBHOOK_URL`)가 https 가 아닐 때, 로그에 식별자를 그대로 남길 때
  (`COLLAB_LOG_IDS=plain` — 운영 꼴의 기본은 `hash`)도 그렇습니다(방을 지우는 것을
  바깥 시스템의 `DELETE /rooms` 에 맡긴다면 보존 기한은 그대로 둡니다).
- 초대 토큰(업로드 페이지·"공동편집 시작…"이 보여 주는 권한별 링크)은 기본으로 만들지 않습니다. 위처럼 업로드 페이지로 링크를
  나눠 준다면 `COLLAB_INVITES=on` 을 줍니다. 토큰을 바깥 시스템이 발급하면 주지 않습니다.

개발 꼴(기본)은 그대로이고, 열린 설정(인증 없음, 출처 목록 없음 등)으로 시작하면 시작할 때 경고 한 줄을 남깁니다. 관리 키
(`COLLAB_ADMIN_KEY`)는 어느 꼴에서도 필수가 아니고, 없으면 "관리 API 꺼짐"을 남깁니다.

방은 파일을 올려 만듭니다. 만들기 권한이 있는 토큰으로 업로드 페이지를 엽니다.

```sh
node server/token.mjs --room '*' --scope create --name 관리자 --ttl 1h   # 비밀키는 COLLAB_AUTH_SECRET(_FILE)에서 읽습니다
```

```
https://호스트:8443/upload#token=<위에서 만든 토큰>
```

파일을 올리면 편집, 보기, 양식 입력, 메모 링크가 나옵니다. 받은 사람은 링크를 열고 자기 이름을 입력하면 들어옵니다.
편집기 파일 메뉴의 "공동편집 시작…"으로도 만들 수 있습니다(사용 방법 참고).

## 사용 방법

### 방에 들어가기

편집기 주소 뒤에 다음 값을 붙여서 엽니다. 쿼리(`?`)와 조각(`#`) 어느 쪽에 두어도 되지만, 토큰은 조각에만 둡니다.

| 이름 | 자리 | 설명 |
|---|---|---|
| `collab` | 쿼리 | 공동편집 서버 주소. 값을 비우면(`?collab`) 편집기와 같은 주소(`wss://<현재 호스트>/`)를 씁니다 |
| `room` | 조각 또는 쿼리 | 방 이름. 같은 방에 들어온 사람끼리 같은 문서를 편집합니다 |
| `token` | 조각 | 접속 토큰. 편집기가 읽은 뒤 주소에서 지웁니다. 새로고침해도 같은 탭에서는 다시 들어옵니다 |
| `name` | 조각 또는 쿼리 | 다른 사람 화면의 커서 옆에 보일 이름. 토큰에 이름이 있으면 그 이름을 씁니다 |

배포한 서버의 링크는 `https://호스트/?collab#token=…&room=…` 모양입니다. 인증을 켠 서버에서는 방을 서버가 만들므로
(`POST /rooms`, 업로드 페이지), 주소에 아무 방 이름이나 넣어서는 들어갈 수 없습니다.

인증을 끈 서버(이 컴퓨터에서 시험)에서는 방에 처음 들어온 사람이 그때 열려 있는 문서를 방의 문서로 올리고, 열린 문서가
없으면 빈 문서로 시작합니다. 나중에 들어온 사람은 그 방의 최신 문서를 받습니다.

### 편집기에서 공동편집 시작

서버가 편집기를 함께 내주는 배포에서는(`scripts/build-studio.sh` 로 빌드해 `COLLAB_STATIC_DIR` 로 지정), 평소처럼 연
편집기의 파일 메뉴에서 "공동편집 시작…"을 골라 지금 문서를 방으로 만들 수 있습니다. 방을 만들면 편집, 보기, 양식 입력,
메모 링크와 복사 단추가 나오고, "이 방으로 들어가기"를 누르면 그 방으로 다시 열립니다. 문서는 이미 방에 올라가 있으므로
잃지 않습니다.

- 인증을 끈 서버(`COLLAB_AUTH=none`)에서는 토큰 없이 만듭니다. 링크는 편집기 링크 하나(`?collab#room=…`)입니다.
- `COLLAB_AUTH=hs256` 에서는 방 만들기(`create`) 권한이 있는 토큰이 필요합니다. 편집기를 `https://호스트/#create=<토큰>`
  으로 열면 편집기가 토큰을 읽고 주소에서 지웁니다. 토큰은 같은 탭에서만 기억합니다. 토큰 없이 열었다면 대화상자에 토큰을
  넣는 칸이 나옵니다. 링크를 받은 사람은 링크를 열고 자기 이름을 입력하면 들어옵니다.
- `COLLAB_AUTH=url`(바깥 시스템이 방과 토큰을 만드는 방식)에서는 메뉴가 보이지 않습니다.
- 암호를 풀고 연 문서는 "암호 문서는 공동편집할 수 없습니다"가 뜨고 방을 만들지 않습니다. 서버가
  `COLLAB_ALLOW_ENCRYPTED=1` 이면 경고를 보인 뒤 만듭니다.
- 배포용 문서(복사·인쇄 제한)도 방을 만들지 않습니다. rhwp 로 저장하면 그 제한이 풀리기 때문입니다. 서버가
  `COLLAB_ALLOW_DISTRIBUTION=1` 이면 만듭니다.
- 편집기에서 시작하면 편집기가 rhwp 로 다시 쓴 문서가 올라가므로, 올린 원본과 견주는 점검(`COLLAB_ROUNDTRIP`)은 원본을 갖고
  하지 못합니다. 원본 파일을 업로드 페이지로 올리면 그 점검까지 합니다.
- 서버를 찾지 못하면 메뉴가 생기지 않습니다. 공동편집 링크로 연 창과 다른 페이지에 넣은 편집기(iframe, embed)에도 메뉴가
  없습니다.

개발 서버(`npx vite`)에서 쓰려면 공동편집 서버 주소를 주고 띄웁니다. 개발 서버가 방 만들기 요청을 그 서버로 넘기고, 링크에는
그 서버의 ws 주소가 실립니다.

```sh
cd upstream/rhwp/rhwp-studio && COLLAB_DEV_SERVER=http://127.0.0.1:8787 npx vite
```

### 편집 중에 보이는 안내

- 다른 사람의 편집과 겹쳐 내 편집이 취소되면 알림이 뜹니다. 주로 표 만들기나 붙여넣기처럼 문서 구조를
  바꾸는 편집이 같은 구역의 다른 편집과 동시에 일어날 때 생깁니다. 글머리표·번호·스타일을 새로 만드는 일은 다른 사람의
  편집과 겹치지 않으므로, 여러 사람이 동시에 글머리표를 켜도 취소되지 않습니다.
- 연결이 끊기면 화면에 안내가 뜹니다. 그동안의 편집은 다시 연결되면 보내집니다.
- 공동편집 중에는 모든 참여자가 같은 배치를 보도록 rhwp 내장 글꼴 규칙으로 배치합니다. 그래서 혼자 편집할
  때와 줄이나 쪽 나눔이 조금 다를 수 있습니다.
- 링크가 만료됐거나 맞지 않으면 들어가지 않고 안내가 뜹니다. 편집 중에 만료되면 그때 공동편집이 끝나고 "인증이
  만료되었습니다" 안내와 보내지 못한 편집 수가 뜹니다. 다른 시스템 화면 안에 넣은 편집기(부품 전용)는 그 시스템에서 새 토큰을
  받아 안내 없이 이어 갑니다.
- 보기 링크로 들어오면 편집기가 읽기 전용 화면이 됩니다. 글자 입력·붙여넣기·끌어 놓기·편집 메뉴와 단축키는 막히고 안내가
  뜹니다. 선택·복사·찾기·인쇄·확대는 되고, 다른 사람의 편집은 그대로 보입니다. 양식 입력 링크는 편집기의 양식 모드로 열리고,
  메모 링크로는 메모만 달 수 있습니다(자기가 만든 메모만 고치고 지웁니다 — 이름이 같아도 다른 사람이 만든 메모는 고칠 수
  없습니다).
- `http://` 주소(이 컴퓨터가 아닌 곳)로 열면 "공동편집은 HTTPS 에서만 쓸 수 있습니다"가 뜨고 들어가지 않습니다.

### 문서 저장

서버를 띄울 때 `COLLAB_DATA_DIR`을 지정하면 방마다 문서가 디스크에 저장됩니다.

```sh
COLLAB_DATA_DIR=./data node server/server.mjs
```

방 디렉터리의 `doc.hwp`(또는 `doc.hwpx`)가 최신 문서 파일이고, 편집이 몇 초 멈추거나 모두 나갈 때 갱신됩니다.
서버를 다시 시작하면 저장된 기록으로 방을 그대로 복원합니다.

지금 문서는 API 로도 받을 수 있습니다: `GET /rooms/<방>/document`(그 방에 들어갈 수 있는 토큰을
`Authorization: Bearer` 로). 업로드 페이지의 "지금 문서 내려받기"도 같은 API 입니다. `COLLAB_DATA_DIR` 이 없으면 방과
문서는 서버 메모리에만 있습니다.

## 서버 설정

환경 변수로 설정합니다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `8787` | 서버 포트. HTTP(S) 와 WebSocket 을 함께 받습니다 |
| `COLLAB_PROFILE` | `development` | `production` 이면 운영 꼴: 인증·출처 목록이 없으면 시작하지 않고, 권한 없는 토큰을 거절하며, 모든 방 토큰은 방 만들기에만 받고, 초대 토큰을 만들지 않습니다(위 "실행 (배포)") |
| `HOST` | `127.0.0.1` | 서버가 받을 주소. 루프백이 아니면 `COLLAB_AUTH` 를 정해야 시작합니다 |
| `COLLAB_AUTH` | 루프백이면 `none` | 접속 확인 방식: `hs256`(JWT 공유 비밀키), `url`(바깥 인증 서버), `none`(확인 안 함). 루프백이 아닌 주소에 `none` 을 주면 경고를 남기고 뜹니다 |
| `COLLAB_AUTH_SECRET` | 없음 | `hs256` 비밀키(32바이트 이상). `COLLAB_AUTH_SECRET_FILE` 로 파일에서 읽을 수도 있습니다 |
| `COLLAB_AUTH_URL` | 없음 | `url` 방식에서 `{token, room}` 을 POST 할 주소. `{ok, sub, name, scope}` 를 돌려줘야 합니다. `exp`(초)를 함께 주면 그 시각에 연결을 끊습니다 |
| `COLLAB_AUTH_URL_TIMEOUT_MS` | `5000` | `url` 방식에서 인증 서버의 답을 기다리는 시간(100~60000). 넘으면 "인증 서버에 닿지 못함"으로 보고 편집기는 조금 뒤 다시 연결합니다 |
| `COLLAB_AUTH_URL_SECRET` | 없음 | `url` 방식에서 인증 서버가 이 서버의 호출인지 가리는 공유 비밀(32바이트 이상, `COLLAB_ADMIN_KEY` 와 달라야 함). 호출마다 `Authorization: Bearer <비밀>` 로 싣습니다. `COLLAB_AUTH_URL_SECRET_FILE` 로 파일에서 읽을 수도 있습니다 |
| `COLLAB_AUTH_URL_HEADER` | `authorization` | 위 비밀을 실을 머리 이름. `authorization` 이 아니면 비밀을 그대로 싣습니다(예: `X-Collab-Server-Key`) |
| `COLLAB_AUTH_URL_CERT`, `COLLAB_AUTH_URL_KEY`, `COLLAB_AUTH_URL_CA` | 없음 | `url` 방식을 클라이언트 인증서(mTLS)로 부를 때의 인증서·키(PEM 파일, 둘 다), 인증 서버를 확인할 CA(PEM 파일, 따로 줄 수 있음). `https` 주소에만 씁니다 |
| `COLLAB_AUTH_RECHECK` | `5m` | `url` 방식에서 열린 연결마다 다시 묻는 주기. 거절이면 그 연결을 끊고, 권한이 바뀌었으면 편집기가 곧바로 다시 들어와 새 권한을 받습니다. 인증 서버에 닿지 못하면 연결을 두고 다음 주기에 다시 묻습니다. `0` 은 끔 |
| `COLLAB_ADMIN_KEY` | 없음 | 관리 API(`POST /admin/disconnect` 등, 서버끼리)의 키(32바이트 이상, `COLLAB_AUTH_SECRET` 과 달라야 함). `COLLAB_ADMIN_KEY_FILE` 로 파일에서 읽을 수도 있습니다. 없으면 관리 API 를 받지 않습니다 |
| `COLLAB_INVITE_TTL` | `24h` | 방을 만들 때 서버가 만드는 초대 링크의 수명(`hs256` 만). `30m`, `7d`, 초 단위 숫자 |
| `COLLAB_INVITES` | 개발 꼴 `on`, 운영 꼴 `off` | 방을 만들 때 초대 토큰(권한별 링크)을 만들지. `off` 면 방 이름만 돌려줍니다 |
| `COLLAB_WILDCARD_ROOM` | 개발 꼴 `any`, 운영 꼴 `create` | `hs256` 토큰의 `room` 이 `*`(모든 방)일 때. `create` 는 방 만들기에만 받고 방에 들어가기·문서 받기는 거절합니다(방마다 토큰을 만들라는 안내와 함께), `any` 는 모든 방에 받습니다. `url` 방식에는 쓰지 않습니다 |
| `COLLAB_ROLE_MAP` | 없음 | 바깥 시스템의 역할 이름 → 권한 매핑표(JSON 파일, 예: `{"작성자":"edit","검토자":"comment","열람자":"view"}`). 표에 모르는 권한 이름이 있으면 시작하지 않습니다 |
| `COLLAB_EMBED_ONLY` | 없음 | `1` 이면 부품 전용 모드: 편집기는 `COLLAB_EMBED_ORIGINS` 의 페이지 안(iframe)에서만 열리고, 업로드 페이지와 "공동편집 시작" 메뉴는 꺼집니다 |
| `COLLAB_EMBED_ORIGINS` | 없음 | 편집기를 iframe 으로 넣을 수 있는 페이지 출처(쉼표로 구분, 예: `https://docs.example.com`). `self`(같은 출처만), `none`(어디에도 넣지 못함)도 됩니다. 주면 편집기·업로드 페이지에 `frame-ancestors` 로 실어 그 밖의 페이지가 넣는 것을 브라우저가 막습니다(부품 전용이 아니어도). 운영 꼴에서는 꼭 줍니다 |
| `COLLAB_CSP` | 없음 | 편집기 HTML 의 전체 Content-Security-Policy. `recommended` 면 빌드한 편집기가 쓰는 것만 허용하는 정책(규약 §6), 그 밖의 값이면 그 문자열 그대로. `frame-ancestors` 는 `COLLAB_EMBED_ORIGINS` 로 덧붙이므로 직접 쓰지 않습니다. `recommended` 면 업로드 페이지에도 그 페이지만 허용하는 정책을 겁니다 |
| `COLLAB_ROUNDTRIP` | `warn` | 파일로 방을 만들 때 rhwp 가 문서의 모든 부분을 다룰 수 있는지 점검합니다. 두 가지를 봅니다: 올린 원본과 rhwp 가 처음 저장한 것을 견줘 **rhwp 로 저장하면 편집하지 않아도 사라지는 것**(모르는 조각·변경 추적·이력·서명 등)과, 모든 부분을 rhwp 의 모델에서 다시 써서 **그 부분을 편집하면 사라질 수 있는 것**입니다. 안내도 둘을 나눠 보입니다. `warn` 은 방을 먼저 만들고 뒤에서 점검해 결과를 방에 알리고, `block` 은 점검이 끝날 때까지 기다려 통과하지 못한(또는 시간 안에 끝나지 않은) 문서로 방을 만들지 않고, `off` 는 점검하지 않습니다. `block` 은 내용 손실만 막고, 배치(`COLLAB_ROUNDTRIP_LAYOUT`) 경고는 경고로만 알립니다 |
| `COLLAB_ROUNDTRIP_TIMEOUT_MS` | `15000` | 왕복 점검 시간 상한(ms). 점검은 따로 둔 작업자에서 돌고, 넘으면 "점검 못 함(시간 초과)"으로 둡니다 |
| `COLLAB_ROUNDTRIP_LAYOUT` | `on` | 왕복 점검 다음에 배치(쪽 수·문단·개체 위치)도 같은지 봅니다. 같은 시간 상한 안에서 돌고, 시간이 모자라면 배치만 "점검 못 함"으로 둡니다. `off` 는 배치를 보지 않습니다 |
| `COLLAB_RANGE_CHECK` | `live` | 되돌리기 등이 보낸 "이 범위만 바꿈" 표시를 서버가 확인하는 방식. `live` 는 결과를 읽기 전에 지금 문서에서 비교 기준을 만들어 큰 문서에서 빠르고, `reload` 는 예전 방식(기준을 다시 읽어 만듦)입니다. 판정은 같습니다. 문제가 보일 때 `reload` 로 되돌리세요 |
| `COLLAB_LOG_IDS` | 개발 `plain`, 운영 `hash` | 서버 로그에 방 이름·사용자 식별자(sub)·표시 이름을 어떻게 남길지. `hash` 는 같은 값이 같은 짧은 해시가 되어 운영자가 이어 볼 수 있고, `off` 는 남기지 않습니다. 문서 내용과 토큰은 어느 설정에서도 남기지 않습니다(규약 §6) |
| `COLLAB_LOG_SALT` | 없음 | `hash` 의 열쇠(16바이트 이상, `COLLAB_LOG_SALT_FILE` 로 파일에서도). 주면 서버를 다시 띄워도 해시가 같습니다. 찾을 값의 해시는 `COLLAB_LOG_SALT=… node server/log-ids.mjs sub <값>` |
| `COLLAB_WEBHOOK_URL` | 없음 | 저장 알림 주소. 서버가 문서를 저장할 때(편집 뒤 잠잠함, 모두 나감, 세대 넘김, 방 지움) 방·seq·sha256·형식·잃음 수를 JSON 으로 POST 합니다(문서 내용은 싣지 않음). 받는 쪽은 그 뒤 `GET /rooms/<방>/document` 로 받습니다. 실패하면 몇 번 다시 보내고 로그만 남기며, 편집과 저장은 기다리지 않습니다 |
| `COLLAB_WEBHOOK_SECRET` | 없음 | 저장 알림 서명 비밀(32바이트 이상, 관리 키·`COLLAB_AUTH_SECRET` 과 달라야 함). `COLLAB_WEBHOOK_SECRET_FILE` 로 파일에서 읽을 수도 있습니다. 알림에 `X-Collab-Signature: sha256=<HMAC("<X-Collab-Timestamp>.<본문>")>` 를 답니다. 주소를 주면 반드시 있어야 합니다 |
| `COLLAB_RETENTION_DAYS` | 없음 | 보존 기한(일). 저장소의 방이 이만큼 비어 있으면(열린 편집이 없고 마지막 활동이 그 전) 문서 사본과 편집 기록을 폴더째 지웁니다. 서버가 뜰 때와 하루에 한 번 봅니다. 없으면 지우지 않습니다 |
| `COLLAB_CONTENT_LOSS` | `warn` | 서버가 문서를 저장할 때(내려받기, 서버에 남기는 사용자 저장본) rhwp 가 "이 저장에서 일부를 담지 못했다"(그림을 읽지 못해 빈 내용으로 저장 등)고 알리면 어떻게 할지. `warn` 은 파일을 주고 응답 머리 `X-Collab-Content-Loss` 와 `GET /rooms/{room}/document/content-loss` 로 알리고, `block` 은 내주지도 저장하지도 않습니다 |
| `COLLAB_ALLOW_DISTRIBUTION` | 없음 | `1` 이면 배포용 문서(복사·인쇄 제한)로도 방을 엽니다. rhwp 는 저장할 때 이 제한을 풀어 일반 문서로 쓰므로, 방의 문서와 내려받은 파일에는 제한이 없습니다(기본은 거절) |
| `COLLAB_ALLOW_ENCRYPTED` | 없음 | `1` 이면 암호 문서로도 방을 엽니다. 문서 암호는 방을 만들 때 요청 머리 `X-Collab-Document-Password` 로 한 번 받고 저장하지 않습니다. 역방향 프록시가 요청 머리를 기록하지 않게 설정하세요. 그 방의 문서는 암호가 풀린 상태로 저장되고 오갑니다(기본은 거절) |
| `COLLAB_ENCRYPTED_DOWNLOAD` | `require` | 원래 암호 문서였던 방을 내려받을 때. `require` 는 암호를 걸어서만 내주고(내려받는 사람이 `X-Collab-Document-Password` 로 걸 암호를 줌 — 한글은 퍼센트 인코딩 + `X-Collab-Document-Password-Encoding: uri`, 저장하지 않음), `optional` 은 암호 없이도 내줍니다 |
| `COLLAB_ALLOWED_ORIGINS` | 없음 | 쉼표로 구분한 출처 목록. 있으면 그 밖의 브라우저 출처에서 오는 WebSocket·방 만들기를 거절합니다. 같은 출처는 언제나 허용합니다. 운영 꼴에서는 꼭 줍니다 |
| `COLLAB_TLS_CERT`, `COLLAB_TLS_KEY` | 없음 | PEM 인증서와 키 파일. 둘 다 있으면 HTTPS/wss 로 뜹니다 |
| `COLLAB_STATIC_DIR` | 없음 | 함께 내줄 편집기 빌드(`scripts/build-studio.sh` 의 `target/studio`) |
| `COLLAB_DATA_DIR` | 없음 | 문서를 저장할 디렉터리. 없으면 메모리에만 두고 서버를 끄면 사라집니다 |
| `COLLAB_CANONICAL` | 켜짐 | 서버에서 편집을 먼저 검사합니다. `0`이면 끕니다. 저장, 파일로 방 만들기, 문서 내려받기, 양식·메모 권한에 필요합니다 |
| `COLLAB_MAX_MESSAGE_BYTES` | 64MB | 주고받을 수 있는 최대 크기. 이보다 큰 문서로는 방을 열 수 없습니다. 서버는 넘는 메시지를 받는 도중에 끊습니다 |
| `COLLAB_WS_PATH` | 없음 | 웹소켓을 받을 경로(예: `/collab`). 정하면 그 경로의 업그레이드만 받고 다른 경로는 404 입니다. 업로드 페이지와 "공동편집 시작" 메뉴가 만드는 링크에 이 경로가 실립니다 |
| `COLLAB_TRUST_PROXY` | `0` | 앞단 프록시 수. 프록시 뒤에서는 `1` 로 둡니다. 그래야 주소마다의 한도를 프록시 주소가 아니라 사용자 주소로 셉니다(프록시가 `X-Forwarded-For` 를 덧붙여야 합니다) |
| `COLLAB_MAX_CONNECTIONS_PER_ADDRESS` | `64` | 한 주소에서 동시에 열 수 있는 연결 수. 넘으면 그 창은 안내를 보이고 30초 뒤 다시 연결합니다. 많은 사람이 한 주소(사내 NAT 등)로 나오면 늘리세요. `0` 은 끔 |
| `COLLAB_MAX_CONNECTIONS_PER_USER` | `16` | 한 사람(토큰의 `sub`, 이름 없는 초대 토큰은 빼고)이 동시에 들어와 있을 수 있는 연결 수. 넘으면 주소 한도와 같이 안내 뒤 30초 뒤 다시 연결합니다. `0` 은 끔 |
| `COLLAB_CONNECT_PER_MINUTE` | `120` | 한 주소에서 1분에 새로 열 수 있는 연결 수. 넘으면 HTTP 429 로 거절합니다(편집기는 보통처럼 조금 뒤 다시 연결합니다). `0` 은 끔 |
| `COLLAB_RESYNC_PER_MINUTE` | `6` | 연결 하나가 1분에 청할 수 있는 다시 받기(재동기화) 수. 넘으면 서버가 미루고 편집기는 그때 다시 청합니다. 정상 편집기는 1분 3회에서 스스로 멈춥니다. `0` 은 끔 |
| `COLLAB_PING_INTERVAL_MS` | `30000` | 서버 핑 주기. 한 주기 동안 답이 없는 연결은 끊습니다. `0` 은 끔 |
| `COLLAB_HELLO_TIMEOUT_MS` | `60000` | 연결한 뒤 첫 메시지(입장)를 기다리는 시간. 넘으면 닫습니다. `0` 은 끔 |
| `COLLAB_DOC_SAVE_IDLE_MS` | `5000` | 편집이 이 시간만큼 멈추면 문서 파일을 갱신합니다 |
| `COLLAB_GENERATION_IDLE_MS` | `600000` | 방이 이 시간만큼 비면 쌓인 기록을 문서 파일로 정리합니다 |

### 다른 기기에서 쓰기

다른 기기의 브라우저는 `https://` 주소에서만 공동편집을 합니다. 브라우저가 `http://` 주소(이 컴퓨터가 아닌 곳)에서는
공동편집에 필요한 기능을 주지 않기 때문입니다. 방법은 두 가지입니다.

- 서버가 직접 HTTPS 로 뜹니다: `COLLAB_TLS_CERT`·`COLLAB_TLS_KEY` 를 줍니다(위 [실행 (배포)](#실행-배포)).
- 앞단의 역방향 프록시(nginx, Caddy 등)가 TLS 를 맡고, 서버는 `127.0.0.1` 의 http 로 둡니다. 프록시는 WebSocket
  업그레이드를 넘겨야 하고, 큰 문서를 위해 본문 크기 제한을 `COLLAB_MAX_MESSAGE_BYTES` 이상으로 둡니다.

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
    client_max_body_size 64m;
}
```

프록시를 쓸 때도 서버가 루프백 주소에서만 받으면 인증 없이 뜹니다. 프록시 뒤에 둘 때는 `COLLAB_AUTH` 를 꼭 정하세요.
주소마다의 연결 한도를 사용자 주소로 세려면 `COLLAB_TRUST_PROXY=1` 도 줍니다(위처럼 `X-Forwarded-For` 를 넘기는 프록시 하나).
웹소켓만 다른 경로로 넘기는 프록시라면 `COLLAB_WS_PATH` 를 그 경로로 정합니다(프록시는 경로를 바꾸지 않고 넘깁니다).

### 다른 시스템에 붙이기

- **토큰:** JWT HS256 을 쓰면 어느 언어의 라이브러리로도 토큰을 만들 수 있습니다. 클레임은 `sub`(사용자), `name`(보일 이름),
  `room`(방 또는 `*` — 운영 꼴에서 `*` 는 방 만들기 토큰에만), `exp`(만료), `scope`(`view`·`form`·`comment`·`edit`·`create`, 공백으로 구분)입니다. 이미 로그인
  세션이 있으면 `COLLAB_AUTH=url` 로 서버가 그 시스템에 토큰을 물어보게 할 수 있습니다.
- **방 만들기:** `POST /rooms`(본문 = HWP/HWPX 파일, `create` 권한 토큰) → `{room, invite}`. 사용자에게
  `https://호스트/?collab#token=…&room=…` 링크를 줍니다.
- **문서 받기:** `GET /rooms/<방>/document` → 최신 문서 파일. rhwp 가 저장하며 담지 못한 것이 있으면 응답 머리
  `X-Collab-Content-Loss` 가 그 수이고, 무엇인지는 `GET /rooms/<방>/document/content-loss` 로 봅니다(`COLLAB_CONTENT_LOSS`).
- **권한 거두기:** 열린 편집도 토큰의 `exp` 에 끝나고, `url` 방식은 연결 중에도 `COLLAB_AUTH_RECHECK` 마다 다시 묻습니다.
  곧바로 끊으려면 서버끼리 `POST /admin/disconnect`(`Authorization: Bearer <COLLAB_ADMIN_KEY>`, 본문 `{"room": …}` 또는
  `{"sub": …}`)를 부릅니다. 그 사람은 "접속 권한이 거두어져 공동편집을 마쳤습니다" 안내를 봅니다(규약 §5).
- **저장 알림:** `COLLAB_WEBHOOK_URL` 을 주면 서버가 문서를 저장할 때마다 알립니다(위 표). 알림의 `sha256` 은 그 seq 에서
  `GET /rooms/<방>/document` 가 주는 파일의 것입니다. 받아 간 뒤 `POST /admin/rooms/<방>/taken` 으로 지우게 할 수 있습니다.
- **방 지우기:** 서버에 남은 문서 사본과 편집 기록은 서버끼리 `DELETE /rooms/<방>`(관리 키만 — 사용자 토큰으로는 지울 수 없음)
  으로 지웁니다. 바깥 시스템이 문서를 받아 갔다면 `POST /admin/rooms/<방>/taken`(본문 `{"seq": 받은 파일의 X-Collab-Seq}`)을
  부르면, 그 뒤로 편집이 없을 때만 지웁니다(있으면 409). 열린 편집은 "방이 없습니다. 공동편집이 끝나 방이 정리되었거나…"
  안내와 함께 끝납니다. `COLLAB_RETENTION_DAYS` 를 주면 그만큼 비어 있던 방을 서버가 지웁니다.
- **역할 그대로 쓰기:** 바깥 시스템의 역할 이름(예: 작성자·검토자·열람자)을 토큰의 `roles` 나 확인 답에 그대로 주고,
  `COLLAB_ROLE_MAP` 매핑표로 권한을 정할 수 있습니다. 표에 없는 역할은 아무 권한도 받지 못합니다.
- **화면 안에 넣기:** `COLLAB_EMBED_ONLY=1` 이면 편집기는 허용한 페이지의 iframe 안에서만 열리고, 토큰은 그 페이지가
  편집기에 직접 넣습니다(주소에 싣지 않음). 부모 페이지 예시는 규약 §7 에 있습니다. 어느 페이지가 편집기를 넣을 수 있는지는
  `COLLAB_EMBED_ORIGINS` 가 정합니다(`frame-ancestors`). 편집기 정적 파일을 앞단(프록시·CDN)이 따로 낸다면 그 앞단이 같은
  `Content-Security-Policy` 머리를 편집기 HTML 에 붙여야 합니다(이 서버가 붙이는 값은 `GET /` 의 응답 머리에서 볼 수 있습니다).
- **편집기 빌드 손잡이:** `scripts/build-studio.sh` 에 환경 변수를 주면 붙이는 쪽이 따로 패치하지 않고 끌 수 있습니다.
  `CC_RHWP_NO_FORM_ACTIONS=1` 은 문서의 양식 단추가 명령(스크립트)을 실행하지 못하게 하고, 그것을 다시 켜는 API
  (`rhwpStudio.forms.setActionsEnabled(true)`)도 막습니다. `CC_RHWP_NO_BROWSER_STORAGE=1` 은 편집기가 브라우저 저장소
  (IndexedDB)에 되살리기 초안·문서 이력·최근 문서·AI 키를 남기지 않게 합니다(그 기능은 그 탭 안에서만 동작합니다 — 설정 같은
  작은 값은 그대로 localStorage 에 둡니다). 예: `STUDIO_OUT_DIR=target/studio CC_RHWP_NO_FORM_ACTIONS=1 CC_RHWP_NO_BROWSER_STORAGE=1 scripts/build-studio.sh`
- 메시지 형식, 이유 코드, 재접속 절차는 [공동편집 규약](docs/collab-protocol.md)에 있습니다. 네이티브 클라이언트도 이 문서를
  따릅니다.

## 동작 원리

편집을 보내는 방법은 두 가지입니다. rhwp의 편집 함수 중 결과가 항상 같다고 확인된 함수는 "몇 번째 문단
몇 번째 글자에 무엇을 넣었다"처럼 호출 자체를 보내고, 다른 기기에서 같은 함수를 다시 실행합니다. 확인되지
않은 함수는 편집이 끝난 문서 전체를 보냅니다. rhwp를 업데이트하면 함수마다 이전 버전과 결과를 비교해서,
달라진 함수는 자동으로 문서 전체를 보내는 쪽으로 옮깁니다.

편집 순서는 서버가 정합니다. 내 편집이 서버에서 확정되기 전에 다른 사람의 편집이 먼저 도착하면, 내 편집을
잠시 되돌리고 서버 순서대로 다시 적용하면서 위치를 보정합니다. 그래서 모든 참여자의 문서가 항상 같은 결과로
모입니다.

서버도 같은 rhwp를 실행해서 원본 문서를 들고 있습니다. 편집이 오면 기록하기 전에 먼저 적용해 보고, 오류가
나는 편집은 거절합니다. 참여자의 문서가 서버와 달라지면 그 참여자만 문서를 다시 받습니다.

```
브라우저 (rhwp-studio + 공동편집 플러그인)          서버
  편집 기록 ─────────── 편집 ───────────▶  순서 결정, 검사, 저장
  되감기와 다시 적용 ◀── 확정된 편집 ────  다른 참여자에게 전달
```

## 프로젝트 구성

| 경로 | 내용 |
|---|---|
| `upstream.lock` | 사용하는 rhwp 저장소와 커밋 |
| `patches/rhwp/` | rhwp에 적용하는 패치 |
| `collab-core/` | rhwp와 함께 빌드되는 Rust 코드 (스냅샷, 위치 보정, 문서 비교) |
| `collab-client/` | 편집 기록 엔진, 플랫폼 중립 세션 계층(`src/session/`), rhwp-studio 플러그인 |
| `server/` | 공동편집 서버 (인증 `auth.mjs`, HTTP API·정적 파일 `http.mjs`, 업로드 페이지 `public/`, 토큰 도구 `token.mjs`) |
| `scripts/` | 설치, 빌드, rhwp 업데이트용 스크립트 |
| `docs/` | 단계별 설계와 검증 기록 |

## 개발

### 테스트

```sh
(cd collab-client && npm test)
(cd server && npm test)
(cd upstream/rhwp && CARGO_TARGET_DIR=../../target cargo test -p rhwp --lib --locked collab::)

# 여러 참여자의 무작위 동시 편집 시험
node collab-client/test/sim.mjs --seeds 500 --ops 200 --clients 3
```

브라우저 시험은 `collab-client/e2e/`에 있으며 Chrome이 필요합니다. 각 파일 첫머리에 준비할 것과 실행 방법이
적혀 있습니다. 배포 구성(HTTPS, 인증, 파일로 방 만들기)은 `collab-client/e2e/s5-deploy.mjs` 로 시험합니다.

GitHub Actions(`.github/workflows/ci.yml`)가 기본 가지(`collab/poc`)에 올린 커밋과 PR 마다 위 시험(무작위 동시 편집은 짧게)과
분류표 지문 확인을 Linux 에서 돌립니다. 다른 가지는 Actions 화면에서 그 가지를 골라 수동으로 돌립니다. WASM 빌드는 입력(업스트림 rev·패치·collab-core)이 같으면 캐시를 씁니다. 브라우저 간 시험
(`s31-cross-browser` — Chromium·Firefox·WebKit)은 Actions 화면에서 `ci` 를 수동으로 돌릴 때 `e2e` 를 고르면 돕니다.

### 운영 중인 서버의 판 올리기

서버와 편집기는 같은 판이어야 합니다(엔진 지문). 사람이 들어와 있는 서버를 새 판으로 올릴 때는 비운 뒤 올립니다.

1. 새 입장과 새 방을 막습니다: `POST /admin/drain`(`Authorization: Bearer <COLLAB_ADMIN_KEY>`, 본문 `{"on": true}`). 들어와 있는
   사람의 편집기에 "곧 공동편집 서버를 새 판으로 올립니다. 하던 편집을 마무리해 주세요"가 뜹니다. 그 사람들의 편집은 계속
   서버에 확정됩니다.
2. 기다립니다: 같은 요청을 다시 보내면 답의 `participants` 가 들어와 있는 연결 수입니다. 0 이 되거나 정한 시간이 지나면 다음으로
   갑니다.
3. 서버를 닫고 새 판(서버와 편집기 빌드를 함께)으로 띄웁니다. 방은 저장소에서 새 판으로 다시 열리고, 확정된 편집은 그대로입니다.
4. 그때까지 남아 있던 사람은 편집기가 "공동편집 서버의 판이 바뀌었습니다. 새로고침하면 새 판으로 다시 들어옵니다"를 보이며
   나옵니다. 서버가 확정하지 못한 편집이 있으면 그 수와 함께 "새로고침하면 사라집니다. 남기려면 먼저 파일로 저장하세요"가 붙습니다.
   편집기 화면의 문서에는 그 편집이 남아 있어 파일로 저장할 수 있습니다.

편집기를 서버와 따로 내준다면(CDN 등) 편집기도 같은 판으로 올려야 새로고침한 사람이 다시 들어옵니다.

### rhwp 버전 올리기

1. `upstream.lock`의 `rev`를 새 커밋으로 바꾸고 `scripts/bootstrap.sh`를 실행합니다. 적용해 둔 패치는
   `bootstrap.sh`가 먼저 되돌린 뒤 새 커밋으로 바꿉니다. `upstream/rhwp`에 패치가 아닌 변경이 있으면 아무것도
   바꾸지 않고 멈춥니다. 새 커밋에 패치가 맞지 않으면 `upstream/rhwp`에서 고친 뒤 `scripts/update-patch.sh`로
   패치를 다시 만들고 `bootstrap.sh`를 다시 실행합니다.
2. `scripts/build-wasm.sh`를 실행합니다. 함수별 결과 비교가 자동으로 돌아서 동기화 방식을 다시 정합니다.
3. 브라우저 간 시험 `collab-client/e2e/s31-cross-browser.mjs`를 다시 돌립니다.

참여자와 서버는 같은 버전으로 빌드되어 있어야 합니다. 버전이 다른 참여자는 방에 들어올 수 없습니다.

지금은 rhwp #9177 이후의 커밋으로 올리지 않습니다. 그 뒤 rhwp 는 문서를 열 때 첨자 규칙을 빠뜨려(업스트림 #9570), 같은 편집이라도
그 문서의 서식을 바꾼 적이 있는지에 따라 줄 나눔이 달라지고 참여자의 문서가 갈릴 수 있습니다(`docs/collab-stage8.md` E3).
업스트림이 고친 뒤에 올립니다.

## 알려진 한계

- 메모 링크(메모 권한)는 9단계 앞에 만든 메모를 고치거나 지울 수 없습니다(누가 만들었는지 적혀 있지 않습니다). 편집 권한은 됩니다.
- 공동편집 중 되돌리기(Ctrl+Z)는 내 편집만, 그 뒤에 다른 사람이 같은 자리를 고치지 않았을 때만 됩니다. 막히면 안내가 뜹니다.
  표 만들기·붙여넣기·표 지우기도 바꾼 문단 범위를 남이 건드리지 않았으면 되돌립니다. 쪽 설정처럼 구역 전체를 바꾸는 편집과
  표 만들기 대화상자의 상세 옵션 경로는 그 뒤에 누구든 편집했으면 되돌릴 수 없습니다.
- 보기 링크의 읽기 전용 화면은 편집기 화면에서 막는 장치입니다. 화면이 놓친 경로가 있어도 서버의 권한 확인이 막으므로 문서는
  바뀌지 않습니다. 읽기 전용 화면에서는 더블클릭으로 단어를 고를 수 없습니다(머리말 편집에 들어가는 동작과 함께 막힙니다).
- 암호가 걸린 문서는 기본으로 공동편집할 수 없습니다. `COLLAB_ALLOW_ENCRYPTED=1` 로 허용하면 업로드 페이지에서 문서 암호를
  받아 열지만, 그 방의 문서는 서버에 암호 없이 저장됩니다. 서버에서 내려받을 때는 암호를 걸어서만 내줍니다(업로드 페이지의
  암호 칸 — `COLLAB_ENCRYPTED_DOWNLOAD`). 공동편집 중 각자 편집기에서 "저장"할 때도 암호를 묻습니다. 칸을 비워 두면
  경고를 보인 뒤 암호 없이 저장할 수 있습니다. 한 번 비워 저장하면 그 편집 동안은 다시 묻지 않습니다(방에 다시 들어오면 다시
  묻습니다). 저장할 때 암호를 묻는 것도 편집기 화면의 장치라, 고친 편집기로는 암호 없이 저장할 수 있습니다.
- 한글이 든 문서 암호도 쓸 수 있습니다(업로드 페이지가 인코딩해서 보냅니다 — 규약 문서의 "문서 암호 머리"). 다만 rhwp 가 한글
  암호를 다루는 방식이 한컴과 같은지는 한컴에서 한글 암호로 저장한 실물로 확인하지 못했습니다.
- 편집 권한자가 결과 전송으로 보낸 문서는 서버가 다시 써서 모두에게 보냅니다. rhwp 가 해석하지 않는 레코드와, 한컴 원본을
  보존하려고 그대로 들고 있는 바이트는 서버가 그 방에서 본 적 있는 내용이 아니면 사라집니다(규약 문서의 알려진 한계).
  그림·OLE 같은 첨부 데이터의 내용은 그대로 갑니다. 편집 권한은 신뢰하는 사람에게 주세요. 양식 입력·메모 권한은 결과 전송을
  보낼 수 없어서 이 경로가 없습니다.
- 방을 열 때의 원본 대조는 업스트림 samples 485개로 정한 허용 목록(rhwp 가 기본값을 쓰지 않는 것, 줄 배치 캐시, 미리보기 등 —
  `collab-core/src/source_check.rs` 머리)에 든 것만 빼고 모두 알립니다. 그 견본에서 경고가 나는 문서는 7%(460 중 32)입니다(차트의
  대체 OLE, 변경 추적, 배포용 등). 원래 암호 문서와 HWP3·HWPML 문서는 원본과 견주지 못합니다.
- 공동편집에서 내려받은 파일에는 rhwp 표지(`/RhwpLineSegTags`)가 남아, 공동편집 밖의 rhwp 로 열면 손대지 않은 표 칸의 줄 높이가
  공동편집 화면과 다르게 보일 수 있습니다(업스트림 #9566).
- 이 저장소의 rhwp 빌드는 업스트림과 다르게, 여러 문단을 걸쳐 지운 뒤 바로 뒤 위아래 배치 표가 지운 높이만큼 바른 자리로 올라옵니다
  (업스트림은 지운 문단 높이만큼 표 위 간격이 남습니다 — 패치 0001, 업스트림 이슈 #9593). 지운 범위가 쪽·단 나눔을 걸치면
  업스트림과 같게 둡니다(그 뒤 표의 쪽 나눔을 지킵니다).
- 이 저장소의 rhwp 빌드는 업스트림과 다르게, 메모·답글이 든 글을 지운 뒤 새로 단 메모가 지운 답글 관계를 물려받지 않습니다
  (업스트림은 같은 id 를 다시 받은 새 메모가 다른 메모의 답글이 되어 저장됩니다 — 패치 0001, 업스트림 이슈 #9623). 메모 지우기가
  실패하면(덧말·하이퍼링크가 있는 문단 등) 문서를 바꾸지 않습니다(업스트림은 답글 관계를 먼저 지워 둡니다 — 패치 0001, 업스트림
  이슈 #9624).
- 서버 저장 폴더(`COLLAB_DATA_DIR`)는 평문입니다. 방마다 올린 문서(`base.*`)·지금 문서(`doc.*`)·편집 기록(`log.jsonl`)이 암호화 없이
  남고, 편집 기록에는 나중에 지운 글도 남습니다. 디스크 암호화와 보존 기한(`COLLAB_RETENTION_DAYS`)·방 지우기(`DELETE /rooms`,
  `POST /admin/rooms/<방>/taken`)로 관리하세요. 서버가 저장할 때 암호화하는 기능은 없습니다.
- 링크 하나로 받은 토큰은 갱신되지 않습니다. 만료되면(편집 중이어도 그 시각에) 링크를 다시 받아야 합니다.
- 웹 브라우저에서만 동작합니다.
- Firefox 의 한글 입력은 실제 입력기로 확인하지 못했습니다(시험 도구가 입력기 조합을 다루지 못합니다). 조합 중인 글자를
  보여 주지 않고 한 번에 확정하는 입력 방식이면, rhwp-studio 가 그 글자를 넣지 않을 수 있습니다(공동편집과 무관한 rhwp-studio
  의 동작입니다).

## 문서

- [전체 구조와 1단계](docs/collab-design.md)
- [2단계: 모든 기능 동기화와 동시 편집](docs/collab-stage2.md)
- [3단계: 서버 검사, 저장, 재접속, 기기 간 시험](docs/collab-stage3.md)
- [4단계: 사용자별 되돌리기](docs/collab-stage4.md)
- [5단계: 배포 준비(인증, HTTPS, 파일로 방 열기, 권한)](docs/collab-stage5.md)
- [6단계: 보안 강화와 부품화](docs/collab-stage6.md)
- [7단계: 결과 전송 충돌 줄이기, 배치 점검, 암호 다시 걸기](docs/collab-stage7.md)
- [8단계: 남은 후보(서식 항목 번호, 큰 문서의 범위 확인, 저장 암호, 읽기 전용 화면, Linux 시험)](docs/collab-stage8.md)
- [공동편집 규약 (클라이언트·서버 메시지, 토큰, 이유 코드)](docs/collab-protocol.md)

## 라이선스

[MIT](LICENSE)로 배포합니다. 패치 파일에 들어 있는 rhwp 코드는 rhwp의 MIT 라이선스를 따릅니다
([NOTICE.md](NOTICE.md)).
