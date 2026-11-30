//! 9단계 P1 원본 대조 시험. 검토 쪽이 준 꼴(모르는 조각·이력·서명·목차 밖 바탕쪽·구역 수 어긋남·zip 뒤 군더더기)은 시험
//! 안에서 rhwp 가 만든 바탕을 zip 으로 고쳐 짓는다. 허용 목록·개요 8~10 은 지어낸 zip 둘을 바로 견준다. HWP 는 업스트림
//! samples 를 제자리에서 읽는다(배포용·FAT 가 망가진 문서·HWP3).

use super::*;
use crate::collab::CollabCore;
use crate::document_core::DocumentCore;
use serde_json::Value;
use std::io::Write;

fn sample(name: &str) -> Vec<u8> {
    std::fs::read(format!("{}/{}", env!("CARGO_MANIFEST_DIR"), name)).expect("샘플")
}

/// rhwp 가 만든 HWPX 바탕 — 빈 견본을 rhwp 로 한 번 저장한 것(첫 저장에서 빠지는 것이 없다)
fn base() -> Vec<u8> {
    DocumentCore::from_bytes(&sample("samples/hwpx/blank_hwpx.hwpx")).unwrap().export_hwpx_native().unwrap()
}

fn unzip(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    (0..zip.len())
        .map(|i| {
            let mut f = zip.by_index(i).unwrap();
            let mut data = Vec::new();
            f.read_to_end(&mut data).unwrap();
            (f.name().unwrap().to_string(), data)
        })
        .collect()
}

/// mimetype 은 맨 앞·무압축
fn rezip(parts: &[(String, Vec<u8>)]) -> Vec<u8> {
    use zip::write::SimpleFileOptions;
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in parts {
        let method = if name == "mimetype" { zip::CompressionMethod::Stored } else { zip::CompressionMethod::Deflated };
        w.start_file(name.as_str(), SimpleFileOptions::default().compression_method(method)).unwrap();
        w.write_all(data).unwrap();
    }
    w.finish().unwrap().into_inner()
}

/// 바탕에 조각을 더하고(`add`), 조각 내용을 고친다(`edit(이름, 내용)`)
fn variant(add: &[(&str, &str)], edit: impl Fn(&str, Vec<u8>) -> Vec<u8>) -> Vec<u8> {
    let mut parts: Vec<(String, Vec<u8>)> = unzip(&base()).into_iter().map(|(n, d)| { let d = edit(&n, d); (n, d) }).collect();
    parts.extend(add.iter().map(|(n, d)| (n.to_string(), d.as_bytes().to_vec())));
    rezip(&parts)
}

fn replace_once(data: Vec<u8>, old: &str, new: &str) -> Vec<u8> {
    let s = String::from_utf8(data).unwrap();
    assert!(s.contains(old), "{old} 가 없다");
    s.replacen(old, new, 1).into_bytes()
}

fn check(bytes: &[u8]) -> Value {
    CollabCore::new(DocumentCore::from_bytes(bytes).unwrap()).roundtrip_check_with_source(Some(bytes)).unwrap()
}

fn source_entry(v: &Value) -> Option<Value> {
    v["lost"].as_array().unwrap().iter().find(|l| l["kind"] == "source").cloned()
}

const UNKNOWN: &str = r#"<?xml version="1.0" encoding="UTF-8"?><x:extra xmlns:x="urn:x-test:unknown"><x:keep>보존할 내용</x:keep></x:extra>"#;

#[test]
fn source_check_passes_a_document_rhwp_wrote_and_marks_calls_without_source() {
    let b = base();
    let v = check(&b);
    assert_eq!(source_entry(&v), None, "{v}");
    assert!(v.get("sourceSkipped").is_none() && v.get("sourceWeak").is_none(), "{v}");
    // 원본을 주지 않으면 6단계 S2 의 점검만 — 원본 대조를 하지 않았다는 표시(no-source)가 붙고 ok 는 그대로
    let plain = CollabCore::new(DocumentCore::from_bytes(&b).unwrap()).roundtrip_check().unwrap();
    assert_eq!(plain["sourceSkipped"], "no-source", "{plain}");
    assert!(plain["ok"] == true && source_entry(&plain).is_none(), "{plain}");
    // 원본에만 있는 조각이 있어도 원본을 주지 않으면 잡지 못한다 — 그래서 표시가 필요하다
    let dropped = variant(&[("Contents/extra.xml", UNKNOWN)], |_, d| d);
    let blind = CollabCore::new(DocumentCore::from_bytes(&dropped).unwrap()).roundtrip_check().unwrap();
    assert!(blind["ok"] == true && blind["sourceSkipped"] == "no-source", "{blind}");
    assert!(source_entry(&check(&dropped)).is_some(), "원본을 주면 잡는다");
}

#[test]
fn source_check_catches_parts_rhwp_drops_on_the_first_save() {
    let listed = |n: &str, d: Vec<u8>| {
        if n == "Contents/content.hpf" {
            replace_once(d, "</opf:manifest>", r#"<opf:item id="extra" href="Contents/extra.xml" media-type="application/xml"/></opf:manifest>"#)
        } else {
            d
        }
    };
    let cases: Vec<(&str, Vec<u8>, &[&str])> = vec![
        ("모르는 조각(목차에 올림)", variant(&[("Contents/extra.xml", UNKNOWN)], listed), &["조각 Contents/extra.xml", "opf:item"]),
        ("모르는 조각(목차에 안 올림)", variant(&[("Contents/extra.xml", UNKNOWN)], |_, d| d), &["조각 Contents/extra.xml"]),
        (
            "이력 조각",
            variant(&[("DocHistory/history0.xml", r#"<?xml version="1.0" encoding="UTF-8"?><hhs:history xmlns:hhs="http://www.hancom.co.kr/hwpml/2011/history" version="1"/>"#)], |_, d| d),
            &["조각 DocHistory/history0.xml"],
        ),
        (
            "서명 조각",
            variant(&[("META-INF/signatures.xml", r#"<?xml version="1.0" encoding="UTF-8"?><document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0"/>"#)], |_, d| d),
            &["조각 META-INF/signatures.xml"],
        ),
        (
            "목차 밖 바탕쪽",
            variant(&[("Contents/masterpage0.xml", r#"<?xml version="1.0" encoding="UTF-8"?><hm:masterPage xmlns:hm="http://www.hancom.co.kr/hwpml/2011/master-page" id="masterpage0" type="BOTH"/>"#)], |_, d| d),
            &["조각 Contents/masterpage0.xml"],
        ),
    ];
    for (what, bytes, want) in cases {
        let v = check(&bytes);
        let e = source_entry(&v).unwrap_or_else(|| panic!("{what}: source 잃음이 없다 {v}"));
        assert_eq!(v["ok"], false, "{what}");
        let detail = e["detail"].as_str().unwrap();
        for w in want {
            assert!(detail.contains(w), "{what}: detail 에 {w} 가 없다 — {detail}");
        }
    }
    // 구역 수 어긋남: 둘째 구역 조각을 목차·spine 에 올리되 header 의 secCnt 는 그대로
    let sec0 = unzip(&base()).into_iter().find(|(n, _)| n == "Contents/section0.xml").unwrap().1;
    let sec1 = String::from_utf8(sec0).unwrap();
    let two = variant(&[("Contents/section1.xml", sec1.as_str())], |n, d| {
        if n == "Contents/content.hpf" {
            let d = replace_once(d, "</opf:manifest>", r#"<opf:item id="section1" href="Contents/section1.xml" media-type="application/xml"/></opf:manifest>"#);
            replace_once(d, "</opf:spine>", r#"<opf:itemref idref="section1" linear="yes"/></opf:spine>"#)
        } else {
            d
        }
    });
    let v = check(&two);
    let detail = source_entry(&v).expect("구역 수 어긋남")["detail"].as_str().unwrap().to_string();
    assert!(detail.contains("조각 Contents/section1.xml"), "{detail}");
    // zip 끝 뒤 군더더기는 잃음이 아니고(저장본에는 없다), 그 앞의 모르는 조각만 잡는다
    let mut trailing = variant(&[("Contents/extra.xml", UNKNOWN)], |_, d| d);
    trailing.extend_from_slice(b"\0\0\0\0TRAILER-FROM-SOME-TOOL");
    let v = check(&trailing);
    assert_eq!(source_entry(&v).expect("군더더기")["detail"], "조각 Contents/extra.xml", "{v}");
}

const NS: &str = r#"xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core" xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head""#;

fn pkg(section: &str, header: &str) -> Vec<u8> {
    let parts = [
        ("mimetype".to_string(), b"application/hwp+zip".to_vec()),
        ("Contents/header.xml".to_string(), format!(r#"<?xml version="1.0" encoding="UTF-8"?><hh:head {NS}>{header}</hh:head>"#).into_bytes()),
        ("Contents/section0.xml".to_string(), format!(r#"<?xml version="1.0" encoding="UTF-8"?><hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" {NS}>{section}</hs:sec>"#).into_bytes()),
    ];
    rezip(&parts)
}

fn labels(orig: &[u8], out: &[u8]) -> Vec<String> {
    compare(orig, out, true).unwrap().shrinks.iter().map(Shrink::label).collect()
}

#[test]
fn source_check_allow_list_skips_rhwp_normalisations_only_with_their_default_values() {
    let label = r#"<hp:label topmargin="3826" leftmargin="1048" boxwidth="28346" boxlength="8475" boxmarginhor="708" boxmarginver="0" labelcols="2" labelrows="9" landscape="WIDELY" pagewidth="59528" pageheight="84188"/>"#;
    let presentation = r##"<hp:presentation effect="none" soundIDRef="" invertText="1" autoshow="0" showtime="0" applyto="WholeDoc"><hc:fillBrush><hc:gradation type="LINEAR"><hc:color value="#0000FF"/><hc:color value="#000000"/></hc:gradation></hc:fillBrush></hp:presentation>"##;
    let orig = pkg(
        &format!(
            r#"<hp:p paraPrIDRef="0"><hp:run><hp:secPr>{presentation}</hp:secPr><hp:t>가나</hp:t><hp:t>다</hp:t></hp:run><hp:linesegarray><hp:lineseg textpos="0"/></hp:linesegarray></hp:p><hp:tbl>{label}</hp:tbl><hp:rect><hp:shadow type="NONE"/><hc:fillBrush/></hp:rect>"#
        ),
        r#"<hh:borderFill><hh:diagonal type="NONE"/><hc:fillBrush><hc:winBrush faceColor="none"/></hc:fillBrush></hh:borderFill><hh:paraPr id="0"><hh:margin><hh:intent value="0"/></hh:margin></hh:paraPr>"#,
    );
    // rhwp 꼴: 기본값을 쓰지 않고, 글자 토막을 합치고, 여백을 표준 이름공간(hc)으로 쓴다
    let out = pkg(r#"<hp:p paraPrIDRef="0"><hp:run><hp:secPr/><hp:t>가나다</hp:t></hp:run></hp:p><hp:tbl/><hp:rect/>"#, r#"<hh:borderFill/><hh:paraPr id="0"><hh:margin><hc:intent value="0"/></hh:margin></hh:paraPr>"#);
    assert_eq!(labels(&orig, &out), Vec::<String>::new());
    // 기본값이 아니면 잃음
    let not_default = pkg(
        &format!(
            r#"<hp:p><hp:run><hp:secPr>{}</hp:secPr><hp:t>가나다</hp:t></hp:run></hp:p><hp:tbl>{}</hp:tbl><hp:rect><hp:shadow type="OUTER"/></hp:rect>"#,
            presentation.replace(r#"autoshow="0""#, r#"autoshow="1""#),
            label.replace(r#"labelrows="9""#, r#"labelrows="8""#)
        ),
        r##"<hh:borderFill><hh:diagonal type="SLASH"/><hc:fillBrush><hc:winBrush faceColor="#FF0000"/></hc:fillBrush></hh:borderFill>"##,
    );
    let got = labels(&not_default, &out).join("; ");
    for w in ["hp:presentation 1→0", "hp:label 1→0", "hp:shadow 1→0", "hh:diagonal 1→0", "hc:winBrush 1→0", "hc:fillBrush 1→0"] {
        assert!(got.contains(w), "{w} 가 없다 — {got}");
    }
    // 글자가 줄면 잃음
    let fewer = pkg(r#"<hp:p><hp:run><hp:t>가나</hp:t></hp:run></hp:p>"#, "");
    assert_eq!(labels(&orig, &fewer).iter().filter(|l| l.contains("글자")).cloned().collect::<Vec<_>>(), vec!["Contents/section0.xml 의 글자 3→2"]);
}

#[test]
fn source_check_allows_dropped_outline_levels_eight_to_ten_only_when_no_paragraph_uses_them() {
    let switch = r#"<hh:paraPr id="7"><hp:switch><hp:case hp:required-namespace="http://www.hancom.co.kr/hwpml/2021/metatag"><hh:heading type="OUTLINE" idRef="0" level="7"/></hp:case><hp:default><hh:heading type="NONE" idRef="0" level="0"/></hp:default></hp:switch></hh:paraPr>"#;
    let out_header = r#"<hh:paraPr id="7"><hh:heading type="NONE" idRef="0" level="0"/></hh:paraPr>"#;
    let unused = pkg(r#"<hp:p paraPrIDRef="0"><hp:run><hp:t>글</hp:t></hp:run></hp:p>"#, switch);
    let out_unused = pkg(r#"<hp:p paraPrIDRef="0"><hp:run><hp:t>글</hp:t></hp:run></hp:p>"#, out_header);
    assert_eq!(labels(&unused, &out_unused), Vec::<String>::new());
    let used = pkg(r#"<hp:p paraPrIDRef="7"><hp:run><hp:t>글</hp:t></hp:run></hp:p>"#, switch);
    let out_used = pkg(r#"<hp:p paraPrIDRef="7"><hp:run><hp:t>글</hp:t></hp:run></hp:p>"#, out_header);
    assert_eq!(labels(&used, &out_used), vec!["개요 번호 사라짐(문단 모양 1개)"]);
    // 저장본이 같은 꼴을 지키면 잃음이 아니다
    assert_eq!(labels(&used, &used), Vec::<String>::new());
}

#[test]
fn source_check_hwp_reports_distribution_protection_and_view_text_and_refuses_flag() {
    let bytes = sample("samples/20250130-hongbo-no.hwp");
    let c = CollabCore::new(DocumentCore::from_bytes(&bytes).unwrap());
    assert!(c.is_distribution(), "배포용 문서");
    let v = c.roundtrip_check_with_source(Some(&bytes)).unwrap();
    let detail = source_entry(&v).expect("배포용 잃음")["detail"].as_str().unwrap().to_string();
    assert!(detail.contains("스트림 /ViewText/Section0") && detail.contains("머리 비트 배포용"), "{detail}");
    assert!(!CollabCore::new(DocumentCore::from_bytes(&sample("samples/hwpers_test4_complex_table.hwp")).unwrap()).is_distribution());
}

#[test]
fn source_check_hwp_falls_back_to_lenient_cfb_and_skips_other_formats() {
    // 엄격한 CFB 읽기로 열리지 않는 원본(FAT 가 망가짐) — rhwp 처럼 관대한 읽기로 견주고 약하다고 알린다
    let broken = sample("samples/mix-shape-01.hwp");
    let v = check(&broken);
    assert_eq!(v["sourceWeak"], "lenient-cfb", "{v}");
    let detail = source_entry(&v).expect("스크립트 스트림")["detail"].as_str().unwrap().to_string();
    assert!(detail.contains("스트림 /…/DefaultJScript") && detail.contains("스트림 /…/HwpSummaryInformation"), "{detail}");
    // 미리보기는 허용 목록(저장할 때 다시 만든다)
    assert!(!detail.contains("Prv"), "{detail}");
    // HWP3 는 HWP5 로 저장하므로 견주지 않는다
    let hwp3 = sample("samples/hwp3-ellipse-empty-textbox.hwp");
    let v = check(&hwp3);
    assert_eq!(v["sourceSkipped"], "format", "{v}");
    assert_eq!(source_entry(&v), None);
}

#[test]
fn source_check_ignores_rhwp_own_sidecars_and_still_reports_others() {
    // rhwp 가 만든 HWP(글자를 넣어 구역을 모델에서 쓴 것 — `/RhwpLineSegTags` 표지가 붙는다)를 다시 열어 저장하면 그 표지는
    // 다시 쓰이지 않을 수 있다. rhwp 자신의 곁 자료라 원본 대조의 잃음이 아니다.
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().unwrap();
    core.insert_text_native(0, 0, 0, "rhwp 가 쓴 글").unwrap();
    let hwp = core.export_hwp_native().unwrap();
    let mut cfb = Cfb::open(&hwp).unwrap();
    assert!(cfb.streams().unwrap().iter().any(|p| p.starts_with("/Rhwp")), "시험의 전제: rhwp 표지 스트림이 있다");
    assert_eq!(source_entry(&check(&hwp)), None);
    // HWPX 도 rhwp 가 실제로 쓰는 곁 자료 이름은 뺀다 — 모르는 조각은 그대로 잡는다
    let x = variant(&[("META-INF/rhwp-table-row-grids.json", "{}"), ("Contents/extra.xml", UNKNOWN)], |_, d| d);
    assert_eq!(source_entry(&check(&x)).expect("모르는 조각")["detail"], "조각 Contents/extra.xml");
    let _ = cfb.read("/FileHeader");
}

#[test]
fn source_check_compares_parts_with_the_rhwp_prefix_that_rhwp_does_not_write() {
    // 10단계 R8: 머리가 같아도(`META-INF/rhwp-`·`/Rhwp`) rhwp 가 쓰지 않는 이름이면 다른 조각·스트림처럼 견준다
    let x = variant(&[("META-INF/rhwp-note.xml", r#"<?xml version="1.0" encoding="UTF-8"?><note>보존할 내용</note>"#)], |_, d| d);
    let v = check(&x);
    assert_eq!(source_entry(&v).unwrap_or_else(|| panic!("source 잃음이 없다 {v}"))["detail"], "조각 META-INF/rhwp-note.xml");
    // HWP: rhwp 는 모르는 스트림을 저장할 때 그대로 두므로(지어낸 /RhwpNote 도 남는다) 바이트 둘을 바로 견준다 — 머리가 같아도
    // rhwp 가 쓰지 않는 스트림이 빠지면 잃음, rhwp 의 곁 자료(/RhwpLineSegTags)가 빠지는 것은 그대로 잃음이 아니다
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().unwrap();
    core.insert_text_native(0, 0, 0, "rhwp 가 쓴 글").unwrap();
    let base = core.export_hwp_native().unwrap();
    let edit = |bytes: &[u8], f: &dyn Fn(&mut cfb::CompoundFile<Cursor<Vec<u8>>>)| {
        let mut comp = cfb::CompoundFile::open(Cursor::new(bytes.to_vec())).unwrap();
        f(&mut comp);
        comp.flush().unwrap();
        comp.into_inner().into_inner()
    };
    let with_note = edit(&base, &|c| c.create_stream("/RhwpNote").unwrap().write_all(b"note").unwrap());
    assert_eq!(source_entry(&check(&with_note)), None, "rhwp 는 모르는 스트림을 그대로 쓴다");
    let labels = |orig: &[u8], out: &[u8]| compare(orig, out, false).unwrap().shrinks.iter().map(Shrink::label).collect::<Vec<_>>();
    assert_eq!(labels(&with_note, &base), ["스트림 /RhwpNote"]);
    let no_tags = edit(&base, &|c| c.remove_stream("/RhwpLineSegTags").unwrap());
    assert!(Cfb::open(&base).unwrap().streams().unwrap().contains("/RhwpLineSegTags"), "시험의 전제");
    assert_eq!(labels(&base, &no_tags), Vec::<String>::new());
}

// ── 10단계 R1: 원본의 한 조각을 읽지 못해도 나머지는 견준다 ────────────────────────────────

/// zip 의 `name` 항목을 망가뜨린다 — `f(바이트, 로컬 머리 오프셋, 가운데 목록 머리 오프셋)`
fn break_entry(mut bytes: Vec<u8>, name: &str, f: impl Fn(&mut [u8], usize, usize)) -> Vec<u8> {
    let u16_at = |b: &[u8], at: usize| u16::from_le_bytes([b[at], b[at + 1]]) as usize;
    let u32_at = |b: &[u8], at: usize| u32::from_le_bytes(b[at..at + 4].try_into().unwrap()) as usize;
    let eocd = bytes.windows(4).rposition(|w| w == [0x50, 0x4b, 5, 6]).expect("EOCD");
    let (n, mut p) = (u16_at(&bytes, eocd + 10), u32_at(&bytes, eocd + 16));
    for _ in 0..n {
        let (nl, xl, cl) = (u16_at(&bytes, p + 28), u16_at(&bytes, p + 30), u16_at(&bytes, p + 32));
        if &bytes[p + 46..p + 46 + nl] == name.as_bytes() {
            let local = u32_at(&bytes, p + 42);
            f(&mut bytes, local, p);
            return bytes;
        }
        p += 46 + nl + xl + cl;
    }
    panic!("{name} 항목이 없다");
}

#[test]
fn source_check_counts_an_unreadable_source_part_and_still_compares_the_rest() {
    let two = variant(&[("Contents/extra.xml", UNKNOWN), ("Contents/other.xml", UNKNOWN)], |_, d| d);
    // CRC 만 틀림(로컬 머리·가운데 목록) · 압축 방식만 99 — 검토 쪽 꼴. rhwp 는 이 조각을 읽지 않으므로 문서는 열린다
    let crc = break_entry(two.clone(), "Contents/extra.xml", |b, local, central| {
        for at in [local + 14, central + 16] {
            b[at] ^= 0xff;
        }
    });
    let method = break_entry(two, "Contents/extra.xml", |b, local, central| {
        for at in [local + 8, central + 10] {
            b[at..at + 2].copy_from_slice(&99u16.to_le_bytes());
        }
    });
    for (what, bytes) in [("CRC", crc), ("압축 방식 99", method)] {
        let v = check(&bytes);
        assert_eq!(v["ok"], false, "{what}: {v}");
        assert!(v.get("sourceSkipped").is_none() && v.get("sourceWeak").is_none(), "{what}: 원본 대조 전체를 버리지 않는다 {v}");
        let detail = source_entry(&v).unwrap_or_else(|| panic!("{what}: source 잃음이 없다 {v}"))["detail"].as_str().unwrap().to_string();
        assert!(detail.contains("원본의 Contents/extra.xml 를 읽지 못함"), "{what}: {detail}");
        // 읽지 못한 조각은 그 하나로만 센다(없어진 조각으로 또 세지 않는다), 나머지 조각은 그대로 견준다
        assert!(!detail.contains("조각 Contents/extra.xml") && detail.contains("조각 Contents/other.xml"), "{what}: {detail}");
    }
}

// ── 10단계 R2: 엄격한 읽기가 거절한 원본 XML 조각 ─────────────────────────────────────────

/// 뿌리 요소의 `xmlns:{prefix}="…"` 선언 하나를 뺀다
fn drop_decl(data: Vec<u8>, prefix: &str) -> Vec<u8> {
    let s = String::from_utf8(data).unwrap();
    let at = s.find(&format!(" xmlns:{prefix}=\"")).unwrap_or_else(|| panic!("xmlns:{prefix} 가 없다"));
    let end = at + s[at..].find("\" ").or_else(|| s[at..].find("\">")).unwrap() + 1;
    format!("{}{}", &s[..at], &s[end..]).into_bytes()
}

#[test]
fn source_check_reads_undeclared_prefixes_like_rhwp_and_counts_unreadable_source_xml() {
    // 선언하지 않은 접두어의 요소(검토 쪽 꼴) — 엄격한 읽기는 거절하지만 rhwp 는 연다. 관대하게 읽어 세면 rhwp 가 버린 그 요소가
    // 보이고, 결과에 관대하게 읽은 조각이 남는다
    let undeclared = variant(&[], |n, d| if n == "Contents/section0.xml" { replace_once(d, "</hs:sec>", "<zz:note/></hs:sec>") } else { d });
    let v = check(&undeclared);
    assert_eq!(v["sourceLenient"], serde_json::json!(["Contents/section0.xml"]), "{v}");
    let detail = source_entry(&v).unwrap_or_else(|| panic!("source 잃음이 없다 {v}"))["detail"].as_str().unwrap().to_string();
    assert!(detail.contains("Contents/section0.xml 의 zz:note 1→0"), "{detail}");
    assert_eq!(v["ok"], false);
    // 머리 조각의 선언하지 않은 요소는 rhwp 가 선언 없이 그대로 다시 쓴다 — 저장본도 관대하게 읽어(저장본을 못 읽음으로 세지
    // 않고) 남은 것은 잃음이 아니다
    let header = variant(&[], |n, d| if n == "Contents/header.xml" { replace_once(d, "</hh:head>", "<zz:note/></hh:head>") } else { d });
    let v = check(&header);
    assert_eq!(v["sourceLenient"], serde_json::json!(["Contents/header.xml"]), "{v}");
    assert_eq!(source_entry(&v), None, "{v}");
    // 한컴 접두어의 선언이 빠진 것 — rhwp 는 로컬 이름으로 읽으므로 그대로 다룬다. 저장본이 그 접두어에 묶은 이름공간으로 읽어
    // 요소가 같은 열쇠로 세지므로 거짓 잃음이 없다
    let no_hp = variant(&[], |n, d| if n == "Contents/section0.xml" { drop_decl(d, "hp") } else { d });
    let v = check(&no_hp);
    assert_eq!(v["sourceLenient"], serde_json::json!(["Contents/section0.xml"]), "{v}");
    assert_eq!(source_entry(&v), None, "{v}");
    // 이름공간이 아닌 까닭으로 못 읽는 원본 조각(같은 속성 둘)은 그 조각을 "원본의 … 를 읽지 못함"으로 센다
    let broken = variant(&[], |n, d| if n == "version.xml" { replace_once(d, "<hv:HCFVersion ", r#"<hv:HCFVersion dup="1" dup="2" "#) } else { d });
    let v = check(&broken);
    let detail = source_entry(&v).unwrap_or_else(|| panic!("source 잃음이 없다 {v}"))["detail"].as_str().unwrap().to_string();
    assert!(detail.contains("원본의 version.xml 를 읽지 못함"), "{detail}");
    assert!(v.get("sourceLenient").is_none(), "{v}");
}

// ── 9단계 P2: 저장할 때의 손실 보고 ─────────────────────────────────────────────────────

#[test]
fn export_with_report_writes_the_same_bytes_as_export_state() {
    // 손실 보고를 받는 저장(studio 명시 저장과 같은 길)과 결과 전송 형식의 저장은 같은 바이트다 — 서버가 doc.* 와
    // 내려받기를 보고 붙은 길로 바꿔도 파일은 그대로다(업스트림 samples HWP 293·HWPX 168 모두 같음, 저장소 밖 측정)
    for name in [
        "samples/hwpers_test4_complex_table.hwp",
        "samples/chart/가로막대형/묶은가로막대형.hwp",
        "samples/hwpx/blank_hwpx.hwpx",
        "samples/issue5595_rotated_picture_topbottom.hwpx",
    ] {
        let c = CollabCore::new(DocumentCore::from_bytes(&sample(name)).unwrap());
        let (packed, report) = c.export_state_with_report().unwrap();
        assert!(packed == c.export_state().unwrap(), "{name}: 보고 붙은 저장의 바이트가 다르다");
        assert_eq!(report, serde_json::json!({ "count": 0, "losses": [], "known": 0 }), "{name}");
    }
}

#[test]
fn missing_image_part_is_reported_by_rhwp_on_save_and_at_room_open() {
    // 검토 쪽 견본 2a 꼴: 목차(content.hpf)의 그림 항목은 두고 zip 에서 그림 조각만 뺀다 — rhwp 는 빈 내용으로 저장하고
    // binaryContentEmptied 를 낸다. 원본 대조로는 보이지 않는다(원본에도 조각이 없다)
    let orig = sample("samples/issue5595_rotated_picture_topbottom.hwpx");
    let parts: Vec<(String, Vec<u8>)> = unzip(&orig).into_iter().filter(|(n, _)| n != "BinData/image1.png").collect();
    assert!(parts.len() + 1 == unzip(&orig).len(), "시험의 전제: 그림 조각이 있었다");
    let bytes = rezip(&parts);
    let c = CollabCore::new(DocumentCore::from_bytes(&bytes).unwrap());
    let (_, report) = c.export_state_with_report().unwrap();
    assert_eq!(report["count"], 1, "{report}");
    assert_eq!(report["losses"][0]["code"], "binaryContentEmptied");
    assert!(report["losses"][0]["path"].as_str().unwrap().contains("BinData/image1"), "{report}");
    assert!(report["losses"][0]["text"].as_str().unwrap().contains("빈 내용"), "{report}");
    let v = c.roundtrip_check_with_source(Some(&bytes)).unwrap();
    let export = v["lost"].as_array().unwrap().iter().find(|l| l["kind"] == "export").cloned().expect("export 잃음");
    assert_eq!(export["count"], 1);
    assert!(export["detail"].as_str().unwrap().contains("BinData/image1"), "{export}");
    assert_eq!(v["ok"], false);
    // 원본 그대로면 보고 없음
    let whole = CollabCore::new(DocumentCore::from_bytes(&orig).unwrap());
    assert!(whole.roundtrip_check_with_source(Some(&orig)).unwrap()["lost"].as_array().unwrap().iter().all(|l| l["kind"] != "export"));
}

#[test]
fn content_loss_summary_skips_reports_of_what_rhwp_keeps_in_its_sidecars() {
    use crate::serializer::content_loss::{ContentLoss, ContentLossReason, ContentLossReport, SerializedFormat};
    let mut r = ContentLossReport::new(SerializedFormat::Hwpx);
    // rhwp 가 곁 자료로 왕복 보존하는 것(표 행 격자·글상자 텍스트 클립)은 잃음이 아니다
    r.record(crate::model::table_row_grid::native_grid_loss_with_storage(&crate::storage::Unbounded).unwrap());
    r.record(crate::model::text_clip::native_visibility_loss());
    r.record(ContentLoss::binary_content_emptied(3, "BinData/image3.png", ContentLossReason::ResourceReadFailedOrLimitExceeded));
    let v = crate::collab::content_loss_summary(&r);
    assert_eq!(v["count"], 1, "{v}");
    assert_eq!(v["known"], 2, "업스트림이 \"rhwp 왕복 보존\" 낱말을 바꿨으면 rhwp_preserved 를 고친다 — {v}");
    assert_eq!(v["losses"][0]["code"], "binaryContentEmptied");
    assert_eq!(v["losses"][0]["resourceId"], 3);
}

#[test]
fn source_check_reports_binary_parts_that_come_out_empty() {
    // 9단계 P2 "방 열 때 BinData 검사도 원본 기준": 원본에는 내용이 있는 그림 조각이 저장본에서 비면 잃음
    let with = |png: &[u8]| rezip(&[("mimetype".to_string(), b"application/hwp+zip".to_vec()), ("BinData/image1.png".to_string(), png.to_vec())]);
    assert_eq!(labels(&with(b"\x89PNG-data"), &with(b"")), vec!["BinData/image1.png 의 내용이 비었음(9바이트 → 0)"]);
    assert_eq!(labels(&with(b""), &with(b"")), Vec::<String>::new());
}


// ── 11단계 S1: 푸는 크기의 상한 · S4: 같은 이름 조각 ──────────────────────────────────────

/// 주어진 항목을 그대로(같은 이름도) 무압축으로 담은 zip — ZipWriter 는 같은 이름을 받지 않는다
fn raw_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let (mut out, mut central) = (Vec::new(), Vec::new());
    for (name, data) in entries {
        let mut crc = flate2::Crc::new();
        crc.update(data);
        let (offset, crc, len, nl) = (out.len() as u32, crc.sum(), data.len() as u32, name.len() as u16);
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        for v in [20u16, 0, 0, 0, 0x21] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for v in [crc, len, len] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&nl.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        for v in [20u16, 20, 0, 0, 0, 0x21] {
            central.extend_from_slice(&v.to_le_bytes());
        }
        for v in [crc, len, len] {
            central.extend_from_slice(&v.to_le_bytes());
        }
        for v in [nl, 0, 0, 0, 0] {
            central.extend_from_slice(&v.to_le_bytes());
        }
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let (cd_offset, cd_len, n) = (out.len() as u32, central.len() as u32, entries.len() as u16);
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    for v in [0u16, 0, n, n] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&cd_len.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

/// 첫 저장(같은 형식)과 주어진 상한으로 견준 안내 토막
fn labels_with(orig: &[u8], limits: &Limits) -> Vec<String> {
    let core = DocumentCore::from_bytes(orig).unwrap();
    let first = if orig.starts_with(b"PK") { core.export_hwpx_native().unwrap() } else { core.export_hwp_native().unwrap() };
    compare_with(orig, &first, orig.starts_with(b"PK"), limits).unwrap().shrinks.iter().map(Shrink::label).collect()
}

#[test]
fn source_check_stops_unpacking_parts_over_the_limits_and_counts_them() {
    let small = |f: &dyn Fn(&mut Limits)| {
        let mut l = Limits::DEFAULT;
        f(&mut l);
        l
    };
    // rhwp 가 읽지 않고 버리는 큰 조각 — 끝까지 풀지 않고 "너무 큼"으로 하나만 센다(없어진 조각으로 또 세지 않는다)
    let biggest = unzip(&base()).iter().filter(|(n, _)| !is_xml_part(n)).map(|(_, d)| d.len()).max().unwrap();
    let junk = "0".repeat(biggest * 2 + 4096);
    let doc = variant(&[("Contents/junk.bin", junk.as_str())], |_, d| d);
    assert_eq!(labels_with(&doc, &Limits::DEFAULT), ["조각 Contents/junk.bin"], "기본 상한 안이면 지금처럼");
    let got = labels_with(&doc, &small(&|l| l.other_part = biggest + 1));
    assert_eq!(got, ["원본의 Contents/junk.bin 가 너무 큼"]);
    // XML 조각 하나의 상한 — 원본·저장본 양쪽에 같게 쓴다(구역 조각은 저장본에서도 넘으므로 원본 쪽 하나로 센다)
    let section = unzip(&doc).into_iter().find(|(n, _)| n == "Contents/section0.xml").unwrap().1.len();
    let got = labels_with(&doc, &small(&|l| l.xml_part = section - 1));
    assert!(got.contains(&"원본의 Contents/section0.xml 가 너무 큼".to_string()), "{got:?}");
    // 모든 조각의 합 — 넘은 뒤의 조각은 풀지 않고 센다
    let got = labels_with(&doc, &small(&|l| l.total = 2048));
    assert!(got.iter().any(|l| l.ends_with("가 너무 큼")) && !got.iter().any(|l| l.contains("읽지 못함")), "{got:?}");
    // 든 XML 의 합 — 저장본을 먼저 읽으므로 저장본 쪽이 먼저 넘을 수 있다(어느 쪽이든 견주지 않고 센다)
    let got = labels_with(&doc, &small(&|l| l.xml_total = section));
    assert!(got.iter().any(|l| l.contains(".xml 가 너무 큼")), "{got:?}");
    // HWP 레코드 스트림의 압축 해제 — 스트림 하나·합
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().unwrap();
    core.insert_text_native(0, 0, 0, &"긴 글 ".repeat(2000)).unwrap();
    let hwp = core.export_hwp_native().unwrap();
    assert!(labels_with(&hwp, &Limits::DEFAULT).is_empty());
    let got = labels_with(&hwp, &small(&|l| l.record_stream = 1024));
    assert!(got.contains(&"원본의 /BodyText/Section0 가 너무 큼".to_string()), "{got:?}");
    let got = labels_with(&hwp, &small(&|l| l.record_total = 1024));
    assert!(got.iter().any(|l| l.starts_with("원본의 /") && l.ends_with("가 너무 큼")), "{got:?}");
}

#[test]
fn source_check_capped_readers_stop_at_the_limit() {
    // 읽는 쪽에서 끊는다 — 선언 크기를 보지 않는다. 버퍼는 상한 + 1 바이트 넘게 키우지 않는다
    let mut zeros = std::io::repeat(0).take(10 * 1024 * 1024);
    assert!(matches!(read_capped(&mut zeros, 1024 * 1024), Err(PartRead::TooBig)));
    let mut zeros = std::io::repeat(0).take(10 * 1024 * 1024);
    assert!(matches!(drain_capped(&mut zeros, 1024 * 1024), Err(PartRead::TooBig)));
    let mut small = std::io::repeat(7).take(5000);
    let got = read_capped(&mut small, 5000).ok().unwrap();
    assert!(got.len() == 5000 && got.capacity() <= 5000);
    assert_eq!(drain_capped(&mut std::io::repeat(7).take(5000), 5000).ok(), Some(5000));
}

#[test]
fn source_check_counts_duplicate_part_names_in_the_source() {
    // 같은 이름(대소문자까지) 조각 둘 — rhwp 는 한 사본만 읽고 쓴다. 어느 사본인지 알 수 없어 그 이름을 "둘 이상"으로 센다
    let parts = unzip(&base());
    let section = parts.iter().find(|(n, _)| n == "Contents/section0.xml").unwrap().1.clone();
    let first = String::from_utf8(section.clone()).unwrap().replacen("</hs:sec>", "<hp:p><hp:run><hp:t>FIRSTCOPY</hp:t></hp:run></hp:p></hs:sec>", 1);
    let mut entries: Vec<(&str, &[u8])> = Vec::new();
    for (n, d) in &parts {
        if n == "Contents/section0.xml" {
            entries.push((n, first.as_bytes()));
        }
        entries.push((n, d));
    }
    let dup = raw_zip(&entries);
    let v = check(&dup);
    assert_eq!(v["ok"], false, "{v}");
    let detail = source_entry(&v).unwrap_or_else(|| panic!("source 잃음이 없다 {v}"))["detail"].as_str().unwrap().to_string();
    assert_eq!(detail, "원본의 Contents/section0.xml 가 둘 이상");
    // 대소문자가 다르면 다른 이름이다(그 조각은 rhwp 가 모르는 조각 — 지금처럼 없어진 조각)
    let mut entries: Vec<(&str, &[u8])> = parts.iter().map(|(n, d)| (n.as_str(), d.as_slice())).collect();
    entries.push(("Contents/Section0.xml", section.as_slice()));
    assert_eq!(source_entry(&check(&raw_zip(&entries))).unwrap()["detail"], "조각 Contents/Section0.xml");
    // 같은 바탕을 그대로 다시 담으면(같은 이름 없음) 잃음 없음 — 시험의 zip 짓기가 바른지
    let same: Vec<(&str, &[u8])> = parts.iter().map(|(n, d)| (n.as_str(), d.as_slice())).collect();
    assert_eq!(source_entry(&check(&raw_zip(&same))), None);
}

#[test]
fn source_check_hwp_duplicate_stream_names_fall_back_to_a_weak_comparison() {
    // HWP(CFB): 같은 저장소 안 같은 이름은 엄격한 읽기가 거절한다(디렉터리 이름 순서). rhwp 처럼 관대한 읽기로 견주고 sourceWeak 를
    // 단다(10단계 R1 — block 이 막는다). 관대한 읽기는 이름으로 세므로 둘이던 이름이 하나로 줄어든 것도 잃음으로 든다
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().unwrap();
    core.insert_text_native(0, 0, 0, "rhwp 가 쓴 글").unwrap();
    let mut hwp = core.export_hwp_native().unwrap();
    let utf16 = |s: &str| s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect::<Vec<u8>>();
    let from = utf16("JScriptVersion");
    let at = hwp.windows(from.len()).position(|w| w == from.as_slice()).expect("JScriptVersion 항목");
    hwp[at..at + from.len()].copy_from_slice(&utf16("DefaultJScript"));
    assert!(crate::parser::cfb_reader::CfbReader::open(&hwp).is_err(), "엄격한 읽기는 거절한다");
    let v = check(&hwp);
    assert_eq!(v["sourceWeak"], "lenient-cfb", "{v}");
    assert!(source_entry(&v).unwrap()["detail"].as_str().unwrap().contains("스트림 /…/DefaultJScript"), "{v}");
}
