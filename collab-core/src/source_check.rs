//! 9단계 P1(docs/collab-stage9.md): 방을 열 때 **올린 원본**과 rhwp 의 첫 저장을 구조 단위로 견준다.
//!
//! 6단계 S2 왕복 점검의 기준은 rhwp 가 한 번 저장한 것이라, rhwp 가 첫 저장에서 이미 버리는 것(모르는 조각·이력·서명·변경
//! 추적·구역 수 어긋남·깊은 중첩, HWP 의 추적 스트림 등)은 기준에도 없어 보이지 않는다. 여기서는 올린 바이트와, 그것을 연
//! 문서를 같은 형식으로 저장한 바이트를 견준다. 늘어난 것은 보지 않는다(잃음만). 결과는 줄어든 것의 목록([`Shrink`])이다.
//!
//! - HWPX: zip 조각이 있는지(디렉터리 항목은 뺀다), XML 조각(`.xml`·`.hpf`·`.rdf`)마다 요소별 수. 요소는 이름공간 + 이름으로
//!   센다 — 다만 한컴 hwpml 이름공간(`http://www.hancom.co.kr/hwpml/…`)끼리는 하나로 본다(rhwp 는 판마다 다른 이름공간을
//!   표준 이름공간으로 쓴다). `<hp:t>` 는 rhwp 가 이웃 토막을 합치므로 수가 아니라 글자 합으로 본다.
//! - HWP: CFB 스트림이 있는지, 레코드 스트림(DocInfo·BodyText/SectionN·ViewText/SectionN)마다 레코드 태그별 수, FileHeader
//!   속성·라이선스 비트(압축은 저장 방식이라 뺀다). 원본 CFB 가 엄격한 읽기로 열리지 않으면 rhwp 처럼 관대한 읽기로 견주고
//!   그 사실을 알린다([`Compared::lenient`]).
//! - 10단계 R1: 원본의 한 조각(zip 항목의 CRC 가 틀림·모르는 압축 방식)이나 레코드 스트림(압축을 풀지 못함·레코드로 읽히지
//!   않음)을 읽지 못해도 원본 대조 전체를 버리지 않는다. 그 조각만 `unreadable`(원본 쪽, [`SOURCE_SIDE`])로 세고 나머지를
//!   견준다. zip 의 가운데 목록·CFB 자체를 읽지 못할 때만 견주지 못함(Err)이다.
//! - 10단계 R2: 원본 XML 조각을 엄격한 읽기(이름공간까지 본다)가 거절해도 건너뛰지 않는다. 선언하지 않은 이름공간 접두어
//!   때문이면 rhwp 처럼 관대하게 읽어 센다([`lenient_xml`] — 결과의 `sourceLenient`), 다른 까닭이면 그 조각을 `unreadable`(원본
//!   쪽)로 센다. 업스트림 samples 에는 그런 원본 조각이 없다(암호 HWPX 의 조각 셋 밖 — 그 문서는 견주지 않는다).
//! - 11단계 S1: 조각을 풀 때 상한([`Limits`] — rhwp 의 문서 열기 상한과 같다: XML 조각 256 MiB·그 밖 조각 512 MiB·든 XML 합
//!   512 MiB, 모든 조각 합 1 GiB, HWP 레코드 스트림 256 MiB·합 512 MiB). 읽는 쪽에서 상한 + 1 바이트에서 끊고, 넘는 조각은 끝까지
//!   풀지 않고 `toobig`("원본의 … 가 너무 큼")으로 센다. 견줄 XML 조각(저장본에도 있는 것)만 들고, 그 밖의 조각(그림, rhwp 가 버리는
//!   조각)은 풀며 크기만 센다 — 원본에만 있는 큰 조각이 메모리를 쓰지 않는다. 저장본도 같은 상한.
//! - 11단계 S4: 원본 zip 에 같은 이름(대소문자까지)의 항목이 둘 이상이면 그 이름을 `duplicate`("원본의 … 가 둘 이상")로 센다 —
//!   rhwp 는 한 사본만 쓰고, 어느 것인지 알 수 없어 견주지 않는다. zip 상자는 이름으로 항목을 모으므로 가운데 목록을 직접 걷는다.
//!   HWP(CFB)는 같은 저장소 안 같은 이름을 엄격한 읽기가 거절해 관대한 읽기로 견주고 `sourceWeak` 를 단다(R1 로 block 이 막는다).
//!
//! ## 허용 목록 — rhwp 의 정상 정규화(잃음이 아님)
//!
//! 업스트림 samples 485개(981ce66b, 16MB 넘는 것 없음 — 견준 것 hwp 291·hwpx 167, HWP3 22 는 첫 저장이 HWP5 라 견주지 않음,
//! 암호 3·FAT 가 망가진 hwp 2) 를 재서 정했다(2026-11-29). 규칙에 맞는 요소는 **그 아래까지** 원본·저장본 양쪽에서 세지 않는다.
//! 규칙을 늘리거나 rhwp 를 올리면 다시 잰다(docs/collab-stage9.md P1 기록의 재기 방법).
//!
//! | 규칙 | 문서 수 | 왜 정상인가 |
//! |---|---|---|
//! | `shadow` `type="NONE"` | 23 | 그림자 없음 — 기본값이라 rhwp 가 쓰지 않는다 |
//! | `diagonal` `type="NONE"` | 2 | 대각선 없음 — 기본값 |
//! | 자식이 없거나 자식이 모두 허용 목록인 `fillBrush` | 1 | 채우기 없음 — 빈 요소 |
//! | `winBrush` `faceColor="none"` | 1 | 면 색 없음 — 채우기 없음과 같다 |
//! | `presentation` `effect="none"`·`autoshow="0"` 과 그 아래 | 24 | 구역의 슬라이드 쇼 설정. 24개 모두 한컴 기본값(효과 없음, 자동 보이기 꺼짐) 하나뿐이다 — 그 값일 때만 |
//! | `label` 이 한컴 기본값(아래 [`LABEL_DEFAULT`]) | 14 | 표의 라벨 용지 설정. 29건 모두 같은 기본값이다 — 그 값일 때만 |
//! | `linesegarray`(그 아래 `lineseg`) | 11 | 줄 배치 캐시 — rhwp 가 다시 잰다. 조판 차이는 7단계 B 배치 점검이 본다 |
//! | 개요 8~10 수준의 `switch`(아래) — **쓰는 문단이 없을 때만** | 15 | 새 한컴 문서의 기본 스타일 "개요 8~10" 에 든다 |
//! | HWP 스트림 `/PrvImage`·`/PrvText` | 1(+2) | 미리보기 그림·글 — 저장할 때 다시 만든다 |
//! | rhwp 자신의 곁 자료: rhwp 가 실제로 쓰는 HWPX 조각 10개·HWP 스트림 9개(아래 [`RHWP_PARTS`]·[`RHWP_STREAMS`] — 10단계 R8 전에는 `META-INF/rhwp-*`·`/Rhwp*` 머리 전부) | 0(시험) | rhwp 가 왕복 보존을 위해 스스로 더하는 것(`/RhwpLineSegTags`·`rhwp-table-row-grids.json` 등) — 원본 문서의 내용이 아니다. rhwp 가 만든 문서를 다시 저장하면 다시 쓰지 않을 때가 있다. 같은 머리의 다른 이름은 견준다 |
//!
//! 개요 8~10 수준: 한컴은 문단 모양 `hh:paraPr` 에 `<hp:switch><hp:case hp:required-namespace="…/2021/metatag"><hh:heading
//! type="OUTLINE" level="7|8|9"/></hp:case><hp:default><hh:heading type="NONE"/></hp:default></hp:switch>` 를 쓴다. rhwp 는
//! 옛 판 꼴(default — 개요 아님)만 쓴다. 그 문단 모양을 쓰는 문단(`paraPrIDRef`)이 원본에 있으면 그 문단의 개요 번호가
//! 사라지므로 잃음(`outline` "개요 번호 사라짐")이고, 없으면 허용한다. 저장본에 같은 꼴이 남으면 잃음이 아니다.
//!
//! **허용하지 않는 것**(잃음으로 둔다, 기록): 배포용 hwp(배포용 비트·ViewText — 복사·인쇄 제한이 풀린다, 서버는 따로
//! `COLLAB_ALLOW_DISTRIBUTION` 으로 막는다), 그라데이션과 함께 있는 단색 `winBrush`(rhwp 가 그라데이션만 남긴다 — 보이는
//! 결과가 같은지 확인하지 않았다), 차트 OLE 대체 조각, 변경 추적, 구역 수 어긋남, 그림 하이퍼링크 매개변수, 내장 글꼴, MS Word
//! 호환 설정, 쪽 번호·단 컨트롤 중복, 비표준 위치·이름공간의 요소.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read};

/// [`Shrink::name`] 표시: `unreadable` 이 원본 쪽(올린 바이트의 조각·스트림을 읽지 못해 견주지 못함)이다 — 10단계 R1
pub(crate) const SOURCE_SIDE: &str = "원본";

/// 원본보다 줄어든 것 하나.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shrink {
    /// `part`(조각·스트림이 없음) · `element`(요소 수) · `text`(`hp:t` 글자 합) · `record`(레코드 태그 수) · `header`(머리 비트) ·
    /// `outline`(개요 8~10 수준을 쓰는 문단의 개요 번호) · `unreadable`(원본은 읽히는 XML·레코드 조각을 저장본에서 읽지 못함, 또는
    /// 10단계 R1 — 원본의 조각·레코드 스트림을 읽지 못해 견주지 못함: `name` 이 [`SOURCE_SIDE`]) ·
    /// `emptied`(XML 이 아닌 조각·스트림 — 그림 등 — 이 원본에는 내용이 있는데 저장본에서 비었음, 9단계 P2 "BinData 도 원본 기준") ·
    /// `toobig`(11단계 S1 — 푸는 크기가 [`Limits`] 를 넘어 끝까지 풀지 않음) · `duplicate`(11단계 S4 — 같은 이름의 zip 항목이 둘 이상).
    /// `unreadable`·`toobig`·`duplicate` 는 `name` 이 [`SOURCE_SIDE`] 면 원본 쪽, 빈 문자열이면 저장본 쪽이다
    pub what: &'static str,
    /// 조각 이름·스트림 경로(`header` 는 `FileHeader`)
    pub part: String,
    /// 요소 이름(`hp:t`)·레코드 태그 이름·비트 이름. `part` 는 빈 문자열, `unreadable` 은 원본 쪽을 읽지 못했으면
    /// [`SOURCE_SIDE`](10단계 R1), 저장본 쪽이면 빈 문자열
    pub name: String,
    pub before: usize,
    pub after: usize,
}

impl Shrink {
    fn new(what: &'static str, part: &str, name: &str, before: usize, after: usize) -> Self {
        Self { what, part: part.to_string(), name: name.to_string(), before, after }
    }

    /// 안내에 쓰는 한 토막: "조각 Contents/extra.xml", "Contents/header.xml 의 hh:trackChange 2→0"
    pub(crate) fn label(&self) -> String {
        // CFB 이름의 제어 문자(`\u{5}HwpSummaryInformation`)는 보이지 않으므로 뺀다
        let clean = |s: &str| s.chars().filter(|c| !c.is_control()).collect::<String>();
        let this = Self { part: clean(&self.part), name: clean(&self.name), ..self.clone() };
        let s = &this;
        match s.what {
            "part" if s.part.starts_with('/') => format!("스트림 {}", s.part),
            "part" => format!("조각 {}", s.part),
            "unreadable" if s.name == SOURCE_SIDE => format!("원본의 {} 를 읽지 못함", s.part),
            "toobig" if s.name == SOURCE_SIDE => format!("원본의 {} 가 너무 큼", s.part),
            "toobig" => format!("{} 가 너무 큼(저장본)", s.part),
            "duplicate" if s.name == SOURCE_SIDE => format!("원본의 {} 가 둘 이상", s.part),
            "duplicate" => format!("{} 가 둘 이상(저장본)", s.part),
            "unreadable" => format!("{} 를 읽지 못함", s.part),
            "emptied" => format!("{} 의 내용이 비었음({}바이트 → 0)", s.part, s.before),
            "header" => format!("머리 비트 {}", s.name),
            "outline" => format!("개요 번호 사라짐(문단 모양 {}개)", s.before),
            "text" => format!("{} 의 글자 {}→{}", s.part, s.before, s.after),
            _ => format!("{} 의 {} {}→{}", s.part, s.name, s.before, s.after),
        }
    }
}

/// 견준 결과.
#[derive(Debug, Default)]
pub(crate) struct Compared {
    pub shrinks: Vec<Shrink>,
    /// 원본 CFB 를 엄격한 읽기로 열지 못해 관대한 읽기로 견줬다(스트림 경로를 이름으로 되찾는다 — 약한 대조)
    pub lenient: bool,
    /// 10단계 R2: 엄격한 읽기가 거절해 관대한 읽기([`lenient_xml`] — 선언하지 않은 이름공간 접두어를 선언해 다시 읽음)로 센 원본
    /// XML 조각. 요소는 모두 셌다(약한 대조가 아니다) — "원본은 읽혔는가"를 결과에 남기려는 것
    pub lenient_xml: Vec<String>,
}

/// 두 바이트를 견준다. 원본을 읽지 못하면 Err(까닭).
/// 줄어든 것은 안내에서 무거운 것부터 — 머리 비트(배포용 등), 없어진 조각·스트림, 개요, 글자, 그다음 요소·레코드 수.
pub(crate) fn compare(orig: &[u8], out: &[u8], hwpx: bool) -> Result<Compared, String> {
    compare_with(orig, out, hwpx, &Limits::DEFAULT)
}

/// [`compare`] 를 주어진 상한으로(시험이 작은 상한을 넣는다)
pub(crate) fn compare_with(orig: &[u8], out: &[u8], hwpx: bool, limits: &Limits) -> Result<Compared, String> {
    let mut c = if hwpx { hwpx_shrinks(orig, out, limits)? } else { hwp_shrinks(orig, out, limits)? };
    let rank = |s: &Shrink| ["header", "part", "emptied", "duplicate", "toobig", "unreadable", "outline", "text"].iter().position(|w| *w == s.what).unwrap_or(8);
    c.shrinks.sort_by_key(rank);
    Ok(c)
}

// ── HWPX ─────────────────────────────────────────────────────────────────────────────

/// 표의 라벨 용지 설정의 한컴 기본값(업스트림 samples 29건 모두 이 값)
const LABEL_DEFAULT: [(&str, &str); 11] = [
    ("topmargin", "3826"),
    ("leftmargin", "1048"),
    ("boxwidth", "28346"),
    ("boxlength", "8475"),
    ("boxmarginhor", "708"),
    ("boxmarginver", "0"),
    ("labelcols", "2"),
    ("labelrows", "9"),
    ("landscape", "WIDELY"),
    ("pagewidth", "59528"),
    ("pageheight", "84188"),
];

const HWPML: &str = "http://www.hancom.co.kr/hwpml/";

/// 11단계 S1: 원본 대조가 조각을 풀 때의 상한 — rhwp 의 문서 열기 상한과 같거나 낮게. 선언 크기를 믿지 않고 읽는 쪽에서 끊는다
/// (상한 + 1 바이트를 읽으면 멈춘다). 넘는 조각은 끝까지 풀지 않고 "… 가 너무 큼"으로 센다. 원본·저장본 양쪽에 같게 쓴다.
/// 값을 정한 까닭(업스트림 samples 485 를 잰 것)은 docs/collab-stage11.md S1 기록.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    /// XML 조각 하나 — rhwp HWPX 읽기의 `MAX_XML_SIZE`(256 MiB)와 같다
    pub xml_part: usize,
    /// XML 이 아닌 조각 하나 — rhwp 의 `MAX_BINDATA_SIZE`(512 MiB)와 같다. 이런 조각은 풀며 세기만 하고 들지 않는다
    pub other_part: usize,
    /// 한쪽이 메모리에 드는 XML 의 합 — rhwp 의 `MAX_TOTAL_XML_BYTES`(512 MiB)와 같다
    pub xml_total: usize,
    /// 한쪽이 푸는 모든 조각의 합(푸는 데 드는 시간의 상한). rhwp 는 그림 등의 합에 상한이 없다
    pub total: usize,
    /// HWP 레코드 스트림 하나의 압축 해제 — rhwp HWP5 문서 열기의 스트림당 상한(256 MiB)과 같다
    pub record_stream: usize,
    /// HWP 레코드 스트림 압축 해제의 합 — rhwp HWP5 문서 열기의 누적 상한(512 MiB)과 같다
    pub record_total: usize,
}

impl Limits {
    pub(crate) const DEFAULT: Self = Self {
        xml_part: crate::parser::hwpx::reader::MAX_XML_SIZE,
        other_part: crate::parser::hwpx::reader::MAX_BINDATA_SIZE,
        xml_total: crate::parser::hwpx::reader::MAX_TOTAL_XML_BYTES,
        total: 1024 * 1024 * 1024,
        record_stream: 256 * 1024 * 1024,
        record_total: 512 * 1024 * 1024,
    };
}

/// 한 조각을 읽은 결과가 아닌 것
enum PartRead {
    /// 상한을 넘었다(끝까지 풀지 않았다)
    TooBig,
    /// 읽지 못했다(CRC 가 틀림·모르는 압축 방식 등)
    Unreadable,
}

/// 상한까지 읽어 든다 — 버퍼도 상한 + 1 바이트 넘게 키우지 않는다
fn read_capped<R: Read>(r: &mut R, cap: usize) -> Result<Vec<u8>, PartRead> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = r.read(&mut chunk).map_err(|_| PartRead::Unreadable)?;
        if n == 0 {
            return Ok(buf);
        }
        if buf.len() + n > cap {
            return Err(PartRead::TooBig);
        }
        if buf.len() + n > buf.capacity() {
            let want = (buf.capacity() * 2).max(buf.len() + n).min(cap);
            buf.reserve_exact(want - buf.len());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// 상한까지 풀며 크기만 센다(들지 않는다)
fn drain_capped<R: Read>(r: &mut R, cap: usize) -> Result<u64, PartRead> {
    let mut chunk = [0u8; 64 * 1024];
    let mut total = 0usize;
    loop {
        let n = r.read(&mut chunk).map_err(|_| PartRead::Unreadable)?;
        if n == 0 {
            return Ok(total as u64);
        }
        total += n;
        if total > cap {
            return Err(PartRead::TooBig);
        }
    }
}

/// zip 의 조각들(디렉터리 항목은 뺀다).
#[derive(Default)]
struct ZipParts {
    /// 읽은 조각 이름 → 푼 크기
    sizes: BTreeMap<String, u64>,
    /// 든 XML 조각의 내용 — [`zip_parts`] 의 `keep` 에 든 것만
    xml: BTreeMap<String, Vec<u8>>,
    /// 항목은 있는데 내용을 읽지 못한 조각(10단계 R1)
    unreadable: BTreeSet<String>,
    /// 상한을 넘어 끝까지 풀지 않은 조각(11단계 S1)
    too_big: BTreeSet<String>,
    /// 같은 이름(대소문자까지)의 항목이 둘 이상인 조각(11단계 S4) — 어느 사본인지 알 수 없어 견주지 않는다
    duplicate: BTreeSet<String>,
}

/// 11단계 S4: zip 가운데 목록의 항목 이름 가운데 둘 이상 나오는 것. zip 상자는 이름으로 항목을 모아 같은 이름의 앞 사본을 보여
/// 주지 않으므로 가운데 목록을 직접 걷는다(ZIP64 끝 기록도). 가운데 목록의 자리는 끝 기록 바로 앞으로 잡는다(앞에 군더더기가 붙어도).
/// 걷지 못하면 Err.
fn duplicate_names(bytes: &[u8]) -> Result<BTreeSet<String>, String> {
    let u16_at = |at: usize| bytes.get(at..at + 2).map(|b| u16::from_le_bytes([b[0], b[1]]) as usize);
    let u32_at = |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as u64);
    let u64_at = |at: usize| bytes.get(at..at + 8).map(|b| u64::from_le_bytes(b.try_into().unwrap()));
    let broken = || "가운데 목록을 걷지 못함".to_string();
    let eocd = bytes.windows(4).rposition(|w| w == [0x50, 0x4b, 5, 6]).ok_or_else(broken)?;
    let (mut count, mut cd_size) = (u16_at(eocd + 10).ok_or_else(broken)? as u64, u32_at(eocd + 12).ok_or_else(broken)?);
    let mut cd_end = eocd;
    // ZIP64: 끝 기록의 수·크기가 가득 찼으면 ZIP64 끝 기록(그 위치는 바로 앞 locator 가 알려 준다 — 여기서는 locator 바로 앞을 찾는다)
    if count == 0xffff || cd_size == 0xffff_ffff {
        let z64 = bytes[..eocd].windows(4).rposition(|w| w == [0x50, 0x4b, 6, 6]).ok_or_else(broken)?;
        count = u64_at(z64 + 32).ok_or_else(broken)?;
        cd_size = u64_at(z64 + 40).ok_or_else(broken)?;
        cd_end = z64;
    }
    let mut p = cd_end.checked_sub(cd_size as usize).ok_or_else(broken)?;
    let (mut seen, mut dup) = (BTreeSet::new(), BTreeSet::new());
    for _ in 0..count {
        if u32_at(p) != Some(0x0201_4b50) {
            return Err(broken());
        }
        let (nl, xl, cl) = (u16_at(p + 28).ok_or_else(broken)?, u16_at(p + 30).ok_or_else(broken)?, u16_at(p + 32).ok_or_else(broken)?);
        let name = String::from_utf8_lossy(bytes.get(p + 46..p + 46 + nl).ok_or_else(broken)?).into_owned();
        if !name.ends_with('/') && !seen.insert(name.clone()) {
            dup.insert(name);
        }
        p += 46 + nl + xl + cl;
    }
    Ok(dup)
}

/// zip 조각을 읽는다. 10단계 R1: 한 조각을 읽지 못해도 원본 대조 전체를 버리지 않는다 — 그 조각은 [`ZipParts::unreadable`] 에
/// 두고 나머지를 읽는다. zip 자체(가운데 목록)나 항목 이름을 읽지 못하면 Err(견주지 못함). 11단계 S1: 견줄 XML 조각(`keep`)만
/// 들고, 그 밖의 조각은 풀며 크기만 센다 — 조각마다·합에 [`Limits`] 상한. S4: 같은 이름이 다시 나오면 [`ZipParts::duplicate`].
fn zip_parts(bytes: &[u8], keep: &dyn Fn(&str) -> bool, limits: &Limits) -> Result<ZipParts, String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("zip 을 열지 못함: {e}"))?;
    let mut out = ZipParts { duplicate: duplicate_names(bytes)?, ..Default::default() };
    let mut seen = BTreeSet::new();
    let (mut total, mut xml_total) = (0usize, 0usize);
    for i in 0..zip.len() {
        let name = match zip.name_for_index(i) {
            Some(Ok(name)) => name.to_string(),
            Some(Err(e)) => return Err(format!("zip 항목 {i} 이름: {e}")),
            None => return Err(format!("zip 항목 {i} 이 없음")),
        };
        if name.ends_with('/') {
            continue;
        }
        if !seen.insert(name.clone()) {
            out.duplicate.insert(name);
            continue;
        }
        let xml = is_xml_part(&name);
        let held = xml && keep(&name);
        let cap = if xml { limits.xml_part } else { limits.other_part }.min(limits.total - total);
        let cap = if held { cap.min(limits.xml_total - xml_total) } else { cap };
        let read = match zip.by_index(i) {
            Err(_) => Err(PartRead::Unreadable),
            Ok(mut f) if held => read_capped(&mut f, cap).map(|d| (d.len() as u64, Some(d))),
            Ok(mut f) => drain_capped(&mut f, cap).map(|n| (n, None)),
        };
        match read {
            Ok((n, data)) => {
                total += n as usize;
                if let Some(d) = data {
                    xml_total += d.len();
                    out.xml.insert(name.clone(), d);
                }
                out.sizes.insert(name, n);
            }
            Err(PartRead::TooBig) => {
                out.too_big.insert(name);
            }
            Err(PartRead::Unreadable) => {
                out.unreadable.insert(name);
            }
        }
    }
    // 같은 이름이 둘 이상이면 앞에 읽은 사본도 견주지 않는다(rhwp 는 한 사본만 쓴다 — 어느 것인지 알 수 없다)
    for name in &out.duplicate {
        out.sizes.remove(name);
        out.xml.remove(name);
        out.unreadable.remove(name);
        out.too_big.remove(name);
    }
    Ok(out)
}

fn is_xml_part(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".xml", ".hpf", ".rdf"].iter().any(|ext| lower.ends_with(ext))
}

/// XML 조각의 글(UTF-8, 앞의 BOM 은 뺀다)
fn xml_text(data: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(data).ok()?;
    Some(text.strip_prefix('\u{feff}').unwrap_or(text))
}

fn parse_text(text: &str) -> Result<roxmltree::Document<'_>, roxmltree::Error> {
    let opts = roxmltree::ParsingOptions { allow_dtd: true, ..Default::default() };
    roxmltree::Document::parse_with_options(text, opts)
}

/// 10단계 R2: 원본 XML 조각에서 선언하지 않은 이름공간 접두어에 줄 자리표시 이름공간의 머리
const UNDECLARED_NS: &str = "urn:rhwp-collab:undeclared:";

/// 뿌리 요소 여는 태그가 선언한 접두어 → 이름공간. 여는 태그만 보므로 조각 전체를 엄격하게 읽지 못해도 된다. 값에 문자
/// 참조(`&…;`)가 든 선언은 뺀다(알려 주는 데만 쓴다).
fn root_decls(text: &str) -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    let Some(mut i) = root_name_end(text) else { return m };
    let b = text.as_bytes();
    let skip_ws = |i: &mut usize| {
        while *i < b.len() && b[*i].is_ascii_whitespace() {
            *i += 1;
        }
    };
    loop {
        skip_ws(&mut i);
        if i >= b.len() || b[i] == b'>' || b[i] == b'/' {
            break;
        }
        let name_start = i;
        while i < b.len() && b[i] != b'=' && b[i] != b'>' && !b[i].is_ascii_whitespace() {
            i += 1;
        }
        let name = &text[name_start..i];
        skip_ws(&mut i);
        if i >= b.len() || b[i] != b'=' {
            break;
        }
        i += 1;
        skip_ws(&mut i);
        if i >= b.len() || (b[i] != b'"' && b[i] != b'\'') {
            break;
        }
        let quote = b[i];
        let value_start = i + 1;
        let Some(len) = b[value_start..].iter().position(|c| *c == quote) else { break };
        let value = &text[value_start..value_start + len];
        i = value_start + len + 1;
        if let Some(prefix) = name.strip_prefix("xmlns:").filter(|_| !value.contains('&')) {
            m.insert(prefix.to_string(), value.to_string());
        }
    }
    m
}

/// 뿌리 요소 여는 태그에서 이름이 끝나는 자리(XML 선언·처리 지시·주석·DOCTYPE 은 건너뛴다)
fn root_name_end(text: &str) -> Option<usize> {
    let b = text.as_bytes();
    let mut i = 0;
    loop {
        let lt = i + text[i..].find('<')?;
        let rest = &text[lt..];
        if rest.starts_with("<?") {
            i = lt + rest.find("?>")? + 2;
        } else if rest.starts_with("<!--") {
            i = lt + rest.find("-->")? + 3;
        } else if rest.starts_with("<!") {
            // DOCTYPE — 안쪽 부분집합 [...] 안의 > 는 건너뛴다
            let (mut depth, mut j) = (0i32, lt + 2);
            while j < b.len() && !(b[j] == b'>' && depth <= 0) {
                depth += match b[j] {
                    b'[' => 1,
                    b']' => -1,
                    _ => 0,
                };
                j += 1;
            }
            i = j + 1;
        } else {
            let start = lt + 1;
            return Some(start + text[start..].find(|c: char| c.is_whitespace() || c == '>' || c == '/')?);
        }
    }
}

/// 10단계 R2 관대한 읽기: 엄격한 읽기(roxmltree — 이름공간까지 본다)가 선언하지 않은 접두어로만 거절하면, 그 접두어를 뿌리
/// 요소에 선언해 다시 읽는다. rhwp 의 HWPX 읽기는 요소를 이름공간 없이 로컬 이름으로 보므로 rhwp 는 이 조각을 연다. 접두어에
/// 줄 이름공간은 `hints`(저장본의 같은 조각이 그 접두어에 묶은 것 — rhwp 가 알아본 요소가 저장본과 같은 열쇠로 세진다), 없으면
/// 자리표시 [`UNDECLARED_NS`]`<접두어>`. 다른 까닭으로 거절되면 None(못 읽음).
fn lenient_xml(text: &str, hints: &BTreeMap<String, String>) -> Option<String> {
    let mut fixed = text.to_string();
    for _ in 0..64 {
        match parse_text(&fixed) {
            Ok(_) => return Some(fixed),
            Err(roxmltree::Error::UnknownNamespace(prefix, _)) if !prefix.is_empty() && prefix != "xmlns" => {
                let uri = hints.get(&prefix).cloned().unwrap_or_else(|| format!("{UNDECLARED_NS}{prefix}"));
                let uri = uri.replace('&', "&amp;").replace('<', "&lt;").replace('"', "&quot;");
                let at = root_name_end(&fixed)?;
                fixed.insert_str(at, &format!(" xmlns:{prefix}=\"{uri}\""));
            }
            Err(_) => return None,
        }
    }
    None
}

/// XML 조각을 읽어 `f` 에 넘긴다 → `Some((f 의 답, 관대한 읽기였나))`, 못 읽으면 None. 엄격한 읽기로 안 되면 [`lenient_xml`]
/// — 맞은편 조각 `other`(원본이면 저장본의 같은 조각, 저장본이면 원본의 것)의 뿌리 선언이 접두어의 이름공간을 알려 준다. 저장본도
/// 이렇게 읽는다: rhwp 는 원본에서 알아보지 못한 요소를 접두어 선언 없이 그대로 쓰는 일이 있다(머리 조각의 선언하지 않은 요소).
fn read_xml<T>(data: &[u8], other: Option<&[u8]>, f: impl FnOnce(&roxmltree::Document) -> T) -> Option<(T, bool)> {
    let text = xml_text(data)?;
    if let Ok(doc) = parse_text(text) {
        return Some((f(&doc), false));
    }
    let hints = other.and_then(xml_text).map(root_decls).unwrap_or_default();
    let fixed = lenient_xml(text, &hints)?;
    let doc = parse_text(&fixed).ok()?;
    Some((f(&doc), true))
}

fn is_hwpml(ns: &str) -> bool {
    ns.starts_with(HWPML)
}

/// 개요 8~10 수준의 `switch` 인가: 문단 모양 바로 아래, metatag 판의 `case` 에 `heading` 이 든 것.
fn is_outline_switch(node: roxmltree::Node) -> bool {
    node.tag_name().name() == "switch"
        && node.parent_element().is_some_and(|p| p.tag_name().name() == "paraPr")
        && node.children().any(|c| {
            c.tag_name().name() == "case"
                && c.attributes().any(|a| a.name() == "required-namespace" && a.value().ends_with("/metatag"))
                && c.children().any(|h| h.tag_name().name() == "heading")
        })
}

/// 개요 `switch` 를 가진 문단 모양 id 들
fn outline_switch_ids(doc: &roxmltree::Document) -> BTreeSet<String> {
    doc.descendants()
        .filter(|n| n.is_element() && is_outline_switch(*n))
        .filter_map(|n| n.parent_element()?.attribute("id").map(str::to_string))
        .collect()
}

/// 허용 목록(모듈 머리 표)에 맞는 요소인가 — 맞으면 그 아래까지 세지 않는다. 개요 `switch` 는 따로 다룬다([`hwpx_shrinks`]).
fn allowed(node: roxmltree::Node) -> bool {
    let tag = node.tag_name();
    if !is_hwpml(tag.namespace().unwrap_or("")) {
        return false;
    }
    let attr = |k: &str| node.attribute(k);
    match tag.name() {
        "shadow" | "diagonal" => attr("type") == Some("NONE"),
        // 채우기 없음: 자식이 없거나 자식이 모두 허용 목록(면 색 없음)이다
        "fillBrush" => node.children().filter(|c| c.is_element()).all(allowed),
        "winBrush" => attr("faceColor") == Some("none"),
        "presentation" => attr("effect") == Some("none") && attr("autoshow") == Some("0"),
        "label" => LABEL_DEFAULT.iter().all(|(k, v)| attr(k) == Some(*v)),
        "linesegarray" => true,
        _ => false,
    }
}

/// 요소 수: (이름공간 — hwpml 은 하나로, 이름) → (보일 이름, 수). 글자 토막 `t` 는 `("", "#보일 이름")` 아래 글자 합.
fn element_counts(doc: &roxmltree::Document) -> BTreeMap<(String, String), (String, usize)> {
    let mut m: BTreeMap<(String, String), (String, usize)> = BTreeMap::new();
    let mut stack = vec![doc.root_element()];
    while let Some(node) = stack.pop() {
        if allowed(node) || is_outline_switch(node) {
            continue;
        }
        stack.extend(node.children().filter(|c| c.is_element()));
        let tag = node.tag_name();
        let ns = tag.namespace().unwrap_or("");
        let local = tag.name();
        let shown = match node.lookup_prefix(ns).filter(|p| !p.is_empty()) {
            Some(prefix) => format!("{prefix}:{local}"),
            None if ns.is_empty() => local.to_string(),
            None => format!("{{{ns}}}{local}"),
        };
        let family = if is_hwpml(ns) { HWPML.to_string() } else { ns.to_string() };
        if local == "t" && is_hwpml(ns) && ns.ends_with("/paragraph") {
            let chars: usize = node.children().filter(|c| c.is_text()).map(|c| c.text().unwrap_or("").chars().count()).sum();
            m.entry((String::new(), format!("#{shown}"))).or_insert_with(|| (shown, 0)).1 += chars;
            continue;
        }
        m.entry((family, local.to_string())).or_insert_with(|| (shown, 0)).1 += 1;
    }
    m
}

fn hwpx_shrinks(orig: &[u8], out: &[u8], limits: &Limits) -> Result<Compared, String> {
    // 저장본을 먼저 읽는다 — 원본의 XML 조각은 저장본에도 있는 것만 들고(견준다), 저장본에 없는 조각은 풀며 크기만 센다(11단계 S1)
    let out_parts = zip_parts(out, &|_| true, limits).map_err(|e| format!("저장본: {e}"))?;
    let src_parts = zip_parts(orig, &|n| out_parts.xml.contains_key(n), limits).map_err(|e| format!("원본: {e}"))?;
    let (a, b) = (&src_parts.xml, &out_parts.xml);
    let mut found = Vec::new();
    let mut lenient_xml_parts = Vec::new();
    // 10단계 R1·11단계 S1·S4: 원본에서 읽지 못한 조각·상한을 넘은 조각·같은 이름이 둘 이상인 조각 — 견주지 못한 것을 말없이 넘기지
    // 않고 그 조각만 줄어든 것으로 센다
    for (what, names) in [("duplicate", &src_parts.duplicate), ("toobig", &src_parts.too_big), ("unreadable", &src_parts.unreadable)] {
        for name in names.iter().filter(|n| !rhwp_part(n)) {
            found.push(Shrink::new(what, name, SOURCE_SIDE, 1, 0));
        }
    }
    // 개요 8~10 수준: 저장본에 같은 꼴이 남지 않은 문단 모양 중, 원본 문단이 쓰는 것
    // (R2 관대한 읽기로도 — 맞은편 조각이 이름공간을 알려 준다)
    let source_doc = |name: &String, data: &[u8], f: &mut dyn FnMut(&roxmltree::Document)| {
        read_xml(data, b.get(name).map(Vec::as_slice), |d| f(d));
    };
    let mut switch_a = BTreeSet::new();
    for (name, data) in a.iter().filter(|(n, _)| n.ends_with("header.xml")) {
        source_doc(name, data, &mut |d| switch_a.extend(outline_switch_ids(d)));
    }
    let mut switch_b = BTreeSet::new();
    for (name, data) in b.iter().filter(|(n, _)| n.ends_with("header.xml")) {
        read_xml(data, a.get(name).map(Vec::as_slice), |d| switch_b.extend(outline_switch_ids(d)));
    }
    let dropped: BTreeSet<String> = switch_a.difference(&switch_b).cloned().collect();
    if !dropped.is_empty() {
        let mut used = BTreeSet::new();
        for (name, data) in a.iter().filter(|(n, _)| is_xml_part(n) && !n.ends_with("header.xml")) {
            source_doc(name, data, &mut |doc| {
                for p in doc.descendants().filter(|n| n.is_element() && n.tag_name().name() == "p") {
                    if let Some(id) = p.attribute("paraPrIDRef").filter(|id| dropped.contains(*id)) {
                        used.insert(id.to_string());
                    }
                }
            });
        }
        if !used.is_empty() {
            found.push(Shrink::new("outline", "Contents/header.xml", "개요 8~10", used.len(), 0));
        }
    }
    for (name, &size) in src_parts.sizes.iter().filter(|(n, _)| !rhwp_part(n)) {
        let Some(&saved_size) = out_parts.sizes.get(name) else {
            let what = if out_parts.duplicate.contains(name) {
                "duplicate"
            } else if out_parts.too_big.contains(name) {
                "toobig"
            } else if out_parts.unreadable.contains(name) {
                "unreadable"
            } else {
                "part"
            };
            found.push(Shrink::new(what, name, "", 1, 0));
            continue;
        };
        if !is_xml_part(name) {
            if size > 0 && saved_size == 0 {
                found.push(Shrink::new("emptied", name, "", size as usize, 0));
            }
            continue;
        }
        let (Some(data), Some(saved)) = (a.get(name), b.get(name)) else { continue };
        // 10단계 R2: 엄격한 읽기가 거절한 원본 조각을 말없이 건너뛰지 않는다 — 선언하지 않은 이름공간 접두어 때문이면 rhwp 처럼
        // 관대하게 읽어 세고(lenient_xml 에 남김), 그래도 못 읽으면 그 조각을 원본 쪽 unreadable 로 센다
        let Some((before, relaxed)) = read_xml(data, Some(saved), element_counts) else {
            found.push(Shrink::new("unreadable", name, SOURCE_SIDE, 1, 0));
            continue;
        };
        if relaxed {
            lenient_xml_parts.push(name.clone());
        }
        let Some((after, _)) = read_xml(saved, Some(data), element_counts) else {
            found.push(Shrink::new("unreadable", name, "", 1, 0));
            continue;
        };
        for (key, (shown, n)) in &before {
            let have = after.get(key).map_or(0, |(_, n)| *n);
            if *n > have {
                let what = if key.0.is_empty() && key.1.starts_with('#') { "text" } else { "element" };
                found.push(Shrink::new(what, name, shown, *n, have));
            }
        }
    }
    Ok(Compared { shrinks: found, lenient: false, lenient_xml: lenient_xml_parts })
}

// ── HWP ──────────────────────────────────────────────────────────────────────────────

/// FileHeader 속성(오프셋 36) 비트 이름 — HWP 5.0 형식 문서 표 2. 0(압축)은 저장 방식이라 보지 않는다.
const HEADER_BITS: [&str; 15] = [
    "압축",
    "암호",
    "배포용(복사·인쇄 제한)",
    "스크립트",
    "DRM",
    "XML 템플릿",
    "문서 이력",
    "전자 서명",
    "공인 인증서 암호",
    "전자 서명 예비",
    "공인 인증서 DRM",
    "CCL",
    "모바일 최적화",
    "개인 정보 보안",
    "변경 추적",
];
/// FileHeader 라이선스(오프셋 40) 비트 이름
const LICENSE_BITS: [&str; 3] = ["CCL·공공누리", "복제 제한", "동일 조건 복제 허가"];
/// 허용: 미리보기 스트림(저장할 때 다시 만든다)
const ALLOWED_STREAMS: [&str; 2] = ["/PrvImage", "/PrvText"];
/// 허용: rhwp 자신의 곁 자료(왕복 보존용 — 원본 문서의 내용이 아니다). 10단계 R8: 머리(`META-INF/rhwp-`·`/Rhwp`)가 아니라 rhwp 가
/// 실제로 쓰는 이름만 — 업스트림의 그 상수를 그대로 쓴다(rhwp 를 올려 곁 자료가 늘면 여기에 더한다). 같은 머리라도 이 밖의 조각·
/// 스트림은 다른 것처럼 견준다(원본에만 있고 rhwp 가 버리면 잃음).
const RHWP_PARTS: [&str; 10] = [
    crate::model::border_paint::HWPX_ENTRY,
    crate::model::document::HWP3_EXTERNAL_REALIGN_HWPX_PATH,
    crate::model::document::HWP3_ORIGIN_HWPX_MARKER_PATH,
    crate::model::document::HWP3_ORIGIN_HWPX_PARAGRAPH_AXIS_PATH,
    crate::model::document::HWP5_ORIGIN_HWPX_MARKER_PATH,
    crate::model::hyperlink_format::HWPX_ENTRY,
    crate::model::native_font_program::HWPX_ENTRY,
    crate::model::table_row_grid::HWPX_ENTRY,
    crate::model::text_clip::HWPX_ENTRY,
    crate::model::text_paint::HWPX_ENTRY,
];
const RHWP_STREAMS: [&str; 9] = [
    crate::model::border_paint::HWP_STREAM,
    crate::model::document::HWP3_EXTERNAL_REALIGN_STREAM_PATH,
    crate::model::document::HWP3_ORIGIN_STREAM_PATH,
    crate::model::document::HWPX_ORIGIN_STREAM_PATH,
    crate::model::hyperlink_format::HWP_STREAM,
    crate::model::line_seg_tags::HWP_STREAM,
    crate::model::native_font_program::HWP_STREAM,
    crate::model::text_clip::HWP_STREAM,
    crate::model::text_paint::HWP_STREAM,
];

/// rhwp 자신의 곁 자료 조각인가(HWPX)
fn rhwp_part(name: &str) -> bool {
    RHWP_PARTS.contains(&name)
}

fn allowed_stream(path: &str) -> bool {
    ALLOWED_STREAMS.contains(&path) || RHWP_STREAMS.contains(&path)
}

/// 레코드 스트림을 세지 못한 까닭
enum Unread {
    /// 스트림을 읽지 못함(관대한 읽기에서는 그 경로가 없을 수도 있다)
    Missing,
    /// 압축을 풀지 못하거나 레코드로 읽히지 않음
    Undecodable,
    /// 11단계 S1: 압축 해제가 상한(스트림 하나·합 — [`Limits`])을 넘었다(끝까지 풀지 않았다)
    TooBig,
}

/// 엄격한 읽기(cfb 상자) 또는 rhwp 의 관대한 읽기
enum Cfb {
    Strict(crate::parser::cfb_reader::CfbReader),
    Lenient(crate::parser::cfb_reader::LenientCfbReader),
}

impl Cfb {
    fn open(data: &[u8]) -> Result<Self, String> {
        use crate::parser::cfb_reader::{CfbReader, LenientCfbReader};
        match CfbReader::open(data) {
            Ok(r) => Ok(Self::Strict(r)),
            Err(strict) => LenientCfbReader::open(data).map(Self::Lenient).map_err(|e| format!("CFB 를 열지 못함: {strict}; 관대한 읽기도 실패: {e}")),
        }
    }

    /// 스트림 경로("/BodyText/Section0"). 관대한 읽기는 디렉터리 트리가 깨졌을 수 있어 경로가 아니라 이름만 믿는다 — None.
    fn streams(&self) -> Option<BTreeSet<String>> {
        match self {
            Self::Strict(r) => Some(r.list_streams().into_iter().collect()),
            Self::Lenient(_) => None,
        }
    }

    /// 스트림 이름(경로의 끝) → 수. 관대한 읽기는 디렉터리 항목의 이름에서 센다.
    fn stream_names(&self) -> BTreeMap<String, usize> {
        let mut m = BTreeMap::new();
        match self {
            Self::Strict(r) => {
                for p in r.list_streams() {
                    *m.entry(p.rsplit('/').next().unwrap_or(&p).to_string()).or_default() += 1;
                }
            }
            Self::Lenient(r) => {
                for (name, _, _, kind) in r.list_entries() {
                    if *kind == 2 {
                        *m.entry(name.clone()).or_default() += 1;
                    }
                }
            }
        }
        m
    }

    /// 스트림 경로 → 크기(엄격한 읽기만 — 관대한 읽기는 경로를 믿지 않는다)
    fn sizes(&self) -> BTreeMap<String, u64> {
        match self {
            Self::Strict(r) => r.list_all_entries().into_iter().filter(|e| e.2).map(|(p, n, _)| (p, n)).collect(),
            Self::Lenient(_) => BTreeMap::new(),
        }
    }

    fn read(&mut self, path: &str) -> Option<Vec<u8>> {
        match self {
            Self::Strict(r) => r.read_stream_raw(path).ok(),
            Self::Lenient(r) => r.read_stream(path).ok(),
        }
    }

    fn header_words(&mut self) -> Option<(u32, u32)> {
        let h = self.read("/FileHeader")?;
        let word = |at: usize| h.get(at..at + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()));
        Some((word(36)?, word(40).unwrap_or(0)))
    }

    /// 스트림 → 레코드 태그별 수. 스트림을 읽지 못하면 `Err(Unread::Missing)`, 압축을 풀지 못하거나(배포용 ViewText 는 암호)
    /// 레코드로 읽히지 않으면 `Err(Unread::Undecodable)`.
    /// 11단계 S1: 압축 해제는 스트림 하나 `limits.record_stream`, 이 쪽의 합 `budget`(남은 몫 — 푼 만큼 줄인다)까지.
    fn record_counts(&mut self, path: &str, compressed: bool, limits: &Limits, budget: &mut usize) -> Result<BTreeMap<u16, usize>, Unread> {
        use crate::parser::cfb_reader::{decompress_stream_limited, CfbError};
        let raw = self.read(path).ok_or(Unread::Missing)?;
        let cap = limits.record_stream.min(*budget);
        let data = if compressed {
            decompress_stream_limited(&raw, cap).map_err(|e| if matches!(e, CfbError::LimitExceeded(_)) { Unread::TooBig } else { Unread::Undecodable })?
        } else if raw.len() > cap {
            return Err(Unread::TooBig);
        } else {
            raw
        };
        *budget -= data.len();
        let mut m = BTreeMap::new();
        for r in crate::parser::record::Record::read_all(&data).map_err(|_| Unread::Undecodable)? {
            *m.entry(r.tag_id).or_default() += 1;
        }
        Ok(m)
    }
}

/// 레코드로 읽는 스트림인가: DocInfo·BodyText/SectionN·ViewText/SectionN.
fn is_record_stream(path: &str) -> bool {
    path == "/DocInfo"
        || ["/BodyText/Section", "/ViewText/Section"]
            .iter()
            .any(|p| path.strip_prefix(p).is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())))
}

fn tag_name(tag: u16) -> String {
    match crate::parser::tags::tag_name(tag) {
        "UNKNOWN" | "" => format!("0x{tag:03x}"),
        n => n.to_string(),
    }
}

fn hwp_shrinks(orig: &[u8], out: &[u8], limits: &Limits) -> Result<Compared, String> {
    let mut a = Cfb::open(orig).map_err(|e| format!("원본 {e}"))?;
    let mut b = Cfb::open(out).map_err(|e| format!("저장본 {e}"))?;
    let (mut budget_a, mut budget_b) = (limits.record_total, limits.record_total);
    let lenient = matches!(a, Cfb::Lenient(_));
    let (flags_a, lic_a) = a.header_words().ok_or("원본 FileHeader 를 읽지 못함")?;
    let (flags_b, lic_b) = b.header_words().unwrap_or((0, 0));
    let mut found = Vec::new();
    for (i, name) in HEADER_BITS.iter().enumerate().skip(1) {
        if flags_a & (1 << i) != 0 && flags_b & (1 << i) == 0 {
            found.push(Shrink::new("header", "FileHeader", name, 1, 0));
        }
    }
    for (i, name) in LICENSE_BITS.iter().enumerate() {
        if lic_a & (1 << i) != 0 && lic_b & (1 << i) == 0 {
            found.push(Shrink::new("header", "FileHeader", name, 1, 0));
        }
    }
    let streams_b = b.streams().unwrap_or_default();
    let (sizes_a, sizes_b) = (a.sizes(), b.sizes());
    // 원본을 관대한 읽기로 열었으면 경로를 믿을 수 없어 스트림 이름의 수로 견주고, 레코드는 저장본의 경로로 원본에서 찾아 본다
    let paths: Vec<String> = match a.streams() {
        Some(paths) => paths.into_iter().collect(),
        None => {
            let (na, nb) = (a.stream_names(), b.stream_names());
            for (name, n) in &na {
                let have = nb.get(name).copied().unwrap_or(0);
                if *n > have && !allowed_stream(&format!("/{name}")) {
                    found.push(Shrink::new("part", &format!("/…/{name}"), "", *n, have));
                }
            }
            streams_b.iter().filter(|p| is_record_stream(p)).cloned().collect()
        }
    };
    for path in paths {
        if allowed_stream(&path) {
            continue;
        }
        if !streams_b.contains(&path) {
            found.push(Shrink::new("part", &path, "", 1, 0));
            continue;
        }
        if !is_record_stream(&path) {
            if let (Some(&n), Some(0)) = (sizes_a.get(&path), sizes_b.get(&path)) {
                if n > 0 {
                    found.push(Shrink::new("emptied", &path, "", n as usize, 0));
                }
            }
            continue;
        }
        let before = match a.record_counts(&path, flags_a & 1 != 0, limits, &mut budget_a) {
            Ok(m) => m,
            // 관대한 읽기는 저장본의 경로로 원본을 찾으므로 없을 수 있다(약한 대조 — sourceWeak 가 알린다)
            Err(Unread::Missing) if lenient => continue,
            // 11단계 S1: 상한을 넘은 원본 스트림 — 끝까지 풀지 않고 그 스트림만 줄어든 것으로 센다
            Err(Unread::TooBig) => {
                found.push(Shrink::new("toobig", &path, SOURCE_SIDE, 1, 0));
                continue;
            }
            // 10단계 R1: 원본의 레코드 스트림을 세지 못했다 — 말없이 넘기지 않고 그 스트림만 줄어든 것으로 센다
            Err(_) => {
                found.push(Shrink::new("unreadable", &path, SOURCE_SIDE, 1, 0));
                continue;
            }
        };
        let after = match b.record_counts(&path, flags_b & 1 != 0, limits, &mut budget_b) {
            Ok(m) => m,
            Err(why) => {
                found.push(Shrink::new(if matches!(why, Unread::TooBig) { "toobig" } else { "unreadable" }, &path, "", 1, 0));
                continue;
            }
        };
        for (tag, n) in &before {
            let have = after.get(tag).copied().unwrap_or(0);
            if *n > have {
                found.push(Shrink::new("record", &path, &tag_name(*tag), *n, have));
            }
        }
    }
    Ok(Compared { shrinks: found, lenient, lenient_xml: Vec::new() })
}

#[cfg(test)]
#[path = "source_check_tests.rs"]
mod source_check_tests;

#[cfg(test)]
mod tests {
    use super::*;

    /// 저장소 밖 전수 측정: `COLLAB_SOURCE_SURVEY=<결과 JSONL>` 이면 업스트림 samples(또는 `COLLAB_SOURCE_SURVEY_DIR`)마다
    /// 원본 대조 결과(허용 목록을 뺀 것, [`crate::collab::CollabCore::source_check`])를 한 줄씩 쓴다. 문서 내용은 쓰지 않는다
    /// (파일 이름·조각 이름·요소 이름·수).
    #[test]
    #[ignore]
    fn survey_upstream_samples() {
        let Ok(out_path) = std::env::var("COLLAB_SOURCE_SURVEY") else { return };
        let root = std::env::var("COLLAB_SOURCE_SURVEY_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("samples"));
        let mut files = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("hwp") || x.eq_ignore_ascii_case("hwpx")) {
                    files.push(p);
                }
            }
        }
        files.sort();
        // 공동편집 WASM 과 같게(8단계 E2-b (2′))
        let prev = crate::collab::set_managed_line_cache_off(true);
        let mut lines = Vec::new();
        for p in files {
            let rel = p.strip_prefix(&root).unwrap().to_string_lossy().to_string();
            let bytes = std::fs::read(&p).unwrap();
            let t0 = std::time::Instant::now();
            let r = std::panic::catch_unwind(|| -> Result<Value, String> {
                let core = crate::document_core::DocumentCore::from_bytes(&bytes).map_err(|e| format!("open: {e}"))?;
                let c = crate::collab::CollabCore::new(core);
                c.source_check(&bytes).map_err(|e| format!("check: {e}"))
            });
            let ms = t0.elapsed().as_millis();
            let line = match r {
                Ok(Ok(v)) => serde_json::json!({ "file": rel, "bytes": bytes.len(), "ms": ms, "result": v }),
                Ok(Err(e)) => serde_json::json!({ "file": rel, "bytes": bytes.len(), "error": e }),
                Err(_) => serde_json::json!({ "file": rel, "bytes": bytes.len(), "error": "panic" }),
            };
            lines.push(line.to_string());
        }
        crate::collab::set_managed_line_cache_off(prev);
        std::fs::write(out_path, lines.join("\n") + "\n").unwrap();
    }

    /// 11단계 S1 상한을 정할 때 잰 것(저장소 밖): `COLLAB_SOURCE_SIZES=<결과 JSONL>` 이면 업스트림 samples(또는
    /// `COLLAB_SOURCE_SURVEY_DIR`)마다 푼 크기를 쓴다 — HWPX 는 가장 큰 XML 조각·그 밖의 조각·XML 합·전체 합, HWP 는 가장 큰 레코드
    /// 스트림 압축 해제·그 합. 문서 내용은 쓰지 않는다.
    #[test]
    #[ignore]
    fn survey_part_sizes() {
        let Ok(out_path) = std::env::var("COLLAB_SOURCE_SIZES") else { return };
        let root = std::env::var("COLLAB_SOURCE_SURVEY_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("samples"));
        let mut files = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("hwp") || x.eq_ignore_ascii_case("hwpx")) {
                    files.push(p);
                }
            }
        }
        files.sort();
        let mut lines = Vec::new();
        for p in files {
            let rel = p.strip_prefix(&root).unwrap().to_string_lossy().to_string();
            let bytes = std::fs::read(&p).unwrap();
            let line = if let Ok(z) = zip_parts(&bytes, &|_| false, &Limits::DEFAULT) {
                let max = |xml: bool| z.sizes.iter().filter(|(n, _)| is_xml_part(n) == xml).map(|(_, s)| *s).max().unwrap_or(0);
                let sum = |xml: Option<bool>| z.sizes.iter().filter(|(n, _)| xml.is_none_or(|x| is_xml_part(n) == x)).map(|(_, s)| *s).sum::<u64>();
                serde_json::json!({ "file": rel, "xmlPart": max(true), "otherPart": max(false), "xmlTotal": sum(Some(true)), "total": sum(None), "tooBig": z.too_big.len(), "duplicate": z.duplicate.len() })
            } else if let Ok(mut c) = Cfb::open(&bytes) {
                let compressed = c.header_words().is_some_and(|(f, _)| f & 1 != 0);
                let paths: Vec<String> = c.streams().unwrap_or_default().into_iter().filter(|p| is_record_stream(p)).collect();
                let (mut max, mut sum) = (0usize, 0usize);
                for path in paths {
                    let Some(raw) = c.read(&path) else { continue };
                    let n = if compressed { crate::parser::cfb_reader::decompress_stream_limited(&raw, usize::MAX >> 1).map(|d| d.len()).unwrap_or(0) } else { raw.len() };
                    max = max.max(n);
                    sum += n;
                }
                serde_json::json!({ "file": rel, "recordStream": max, "recordTotal": sum })
            } else {
                serde_json::json!({ "file": rel, "skipped": true })
            };
            lines.push(line.to_string());
        }
        std::fs::write(out_path, lines.join("\n") + "\n").unwrap();
    }

    use serde_json::Value;
}
