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
fn source_check_passes_a_document_rhwp_wrote_and_changes_nothing_without_source() {
    let b = base();
    let v = check(&b);
    assert_eq!(source_entry(&v), None, "{v}");
    assert!(v.get("sourceSkipped").is_none() && v.get("sourceWeak").is_none(), "{v}");
    // 원본을 주지 않으면 6단계 S2 그대로
    let plain = CollabCore::new(DocumentCore::from_bytes(&b).unwrap()).roundtrip_check().unwrap();
    assert!(plain.get("sourceSkipped").is_none() && source_entry(&plain).is_none(), "{plain}");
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
    // HWPX 의 META-INF/rhwp-* 도 같다 — 모르는 조각은 그대로 잡는다
    let x = variant(&[("META-INF/rhwp-made-up.json", "{}"), ("Contents/extra.xml", UNKNOWN)], |_, d| d);
    assert_eq!(source_entry(&check(&x)).expect("모르는 조각")["detail"], "조각 Contents/extra.xml");
    let _ = cfb.read("/FileHeader");
}
