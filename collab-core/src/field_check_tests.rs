//! 10단계 R11: 저장 결과의 필드·메모 목록 대조 시험.
use super::*;
use crate::collab::CollabCore;
use crate::document_core::hyperlink::HyperlinkTarget;
use crate::document_core::DocumentCore;

fn blank() -> DocumentCore {
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().unwrap();
    core
}

/// P2 보고 가운데 `fieldListChanged` 항목
fn field_losses(report: &Value) -> Vec<Value> {
    report["losses"].as_array().unwrap().iter().filter(|l| l["code"] == "fieldListChanged").cloned().collect()
}

/// #9630 ②(개체 앞에 넣기): 글 없는 문단에 [표, 빈 하이퍼링크] 가 같은 자리일 때 그 자리에 글을 넣는다 — 저장하면 링크가 사라진다.
/// (③ 의 글 지우기 재현은 11단계 S2 의 0001 고침으로 고쳐져 여기서 쓰지 않는다 — 그 재현의 글 넣기가 문단 끝 빈 링크 뒤에 치는 꼴이다)
fn link_lost_by_typing_before_a_table_and_an_empty_link() -> CollabCore {
    let mut c = CollabCore::new(blank());
    let (off, after) = crate::document_core::helpers::logical_to_text_offset(&c.document.sections[0].paragraphs[0], 0);
    c.insert_text_at_caret_native(0, 0, off, after, "나한입력").unwrap();
    c.create_table_native(0, 0, 14, 2, 2).unwrap();
    c.replace_body_text_local_native(0, 2, 0, 0, "나가").unwrap();
    c.create_table_native(0, 2, 1, 2, 2).unwrap();
    c.insert_hyperlink_native(&HyperlinkTarget::body(0, 5), 0, 1, "https://example.com/2").unwrap();
    c.merge_paragraph_native(0, 1).unwrap();
    c.delete_range_native(0, 3, 0, 4, 3, None).unwrap();
    c.delete_range_native(0, 2, 1, 3, 3, None).unwrap();
    c.merge_paragraph_native(0, 1).unwrap();
    c.replace_body_text_local_native(0, 1, 0, 0, "한집").unwrap();
    c
}

#[test]
fn report_catches_a_link_lost_by_typing_before_a_table_and_an_empty_link() {
    let c = link_lost_by_typing_before_a_table_and_an_empty_link();
    let (_, report) = c.export_state_with_report().unwrap();
    let losses = field_losses(&report);
    assert_eq!(losses.len(), 1, "{report}");
    assert_eq!(losses[0]["subject"], "field");
    assert_eq!(losses[0]["reason"], "missingAfterSave");
    assert_eq!(losses[0]["path"], "section[0]/para[1]");
    assert!(losses[0]["text"].as_str().unwrap().contains("hyperlink"), "{}", losses[0]["text"]);
    assert_eq!(report["count"].as_u64().unwrap() as usize, report["losses"].as_array().unwrap().len(), "count 에도 센다");
}

#[test]
fn report_catches_a_memo_range_moved_by_typing_before_it_after_an_inline_shape() {
    // #9630 ②(도형 뒤 메모 꼴): 문단 맨 앞 글자처럼 놓인 도형 뒤 첫 글자의 메모 앞에 글을 치면 저장 뒤 메모 범위가 바뀐다
    let mut c = CollabCore::new(blank());
    c.insert_text_native(0, 0, 0, "한ac").unwrap();
    c.create_shape_control_native(0, 0, 0, 3000, 2000, 0, 0, true, "Square", "rectangle", false, false, &[]).unwrap();
    c.insert_memo_json_native(0, 0, 0, 1, r#"{"author":"a","text":"m"}"#).unwrap();
    c.insert_text_native(0, 0, 0, "c").unwrap();
    let (_, report) = c.export_state_with_report().unwrap();
    let losses = field_losses(&report);
    assert_eq!(losses.len(), 1, "{report}");
    assert_eq!(losses[0]["subject"], "memo");
    assert_eq!(losses[0]["reason"], "rangeChanged");
    assert!(losses[0]["text"].as_str().unwrap().contains("0..2 → 1..2"), "{}", losses[0]["text"]);
}

#[test]
fn unedited_documents_and_ordinary_edits_report_no_field_changes() {
    let mut c = CollabCore::new(blank());
    c.insert_text_native(0, 0, 0, "링크와 메모와 누름틀이 있는 문단입니다").unwrap();
    c.insert_hyperlink_native(&HyperlinkTarget::body(0, 0), 0, 2, "https://example.com/a").unwrap();
    c.insert_memo_json_native(0, 0, 4, 6, r#"{"author":"a","text":"m"}"#).unwrap();
    c.insert_click_here_field_at(0, 0, 10, "안내", "", "f", true).unwrap();
    assert!(field_losses(&c.export_state_with_report().unwrap().1).is_empty(), "편집 안 한 문서");
    c.insert_text_native(0, 0, 8, "가운데 글").unwrap();
    c.delete_text_native(0, 0, 12, 2).unwrap();
    let end = c.document.sections[0].paragraphs[0].text.chars().count();
    c.split_paragraph_native(0, 0, end, None).unwrap();
    c.insert_text_native(0, 1, 0, "다음 문단").unwrap();
    let (_, report) = c.export_state_with_report().unwrap();
    assert!(field_losses(&report).is_empty(), "보통 편집: {report}");
}

#[test]
fn encrypted_download_reports_the_same_field_change() {
    let c = link_lost_by_typing_before_a_table_and_an_empty_link();
    let (bytes, report) = c.export_encrypted_with_report("pw").unwrap();
    assert!(!bytes.is_empty());
    let losses = field_losses(&report);
    assert_eq!(losses.len(), 1, "{report}");
    assert_eq!(losses[0]["reason"], "missingAfterSave");
}

#[test]
fn roundtrip_check_reports_the_field_change_as_an_export_loss() {
    let c = link_lost_by_typing_before_a_table_and_an_empty_link();
    let report = c.roundtrip_check().unwrap();
    let export = report["lost"].as_array().unwrap().iter().find(|l| l["kind"] == "export").cloned();
    let export = export.unwrap_or_else(|| panic!("export 항목이 있어야 한다: {report}"));
    assert_eq!(export["count"], 1);
    assert!(export["detail"].as_str().unwrap().contains("사라짐"), "{export}");
}

fn key(range: (usize, usize)) -> FieldKey {
    FieldKey { kind: "hyperlink", cell: false, name: String::new(), section: 0, path: vec![Seg::Para(0)], range: Some(range) }
}

#[test]
fn a_light_mismatch_is_reported_only_when_a_full_reread_agrees() {
    let mem = vec![key((0, 2))];
    let mut full_called = false;
    assert_eq!(decide(&mem, Some(mem.clone()), || { full_called = true; None }), None, "가벼운 목록이 같으면 끝");
    assert!(!full_called, "가벼운 목록이 같으면 전체로 읽지 않는다");
    assert_eq!(decide(&mem, Some(vec![key((0, 3))]), || Some(mem.clone())), None, "전체 목록이 같으면 가벼운 읽기의 차이는 버린다");
    assert_eq!(decide(&mem, Some(vec![key((0, 3))]), || Some(vec![key((0, 4))])), Some(Some(vec![key((0, 4))])), "둘 다 다르면 전체 목록으로 보고");
    assert_eq!(decide(&mem, None, || Some(vec![])), Some(Some(vec![])), "가볍게 못 읽으면 전체로");
    assert_eq!(decide(&mem, None, || None), Some(None), "둘 다 못 읽으면 다시 읽지 못함");
    let out = changes(&[key((0, 2)), key((5, 6))], &[key((0, 3)), key((8, 9)), key((10, 11))]);
    let reasons: Vec<&str> = out.iter().map(|v| v["reason"].as_str().unwrap()).collect();
    assert_eq!(reasons, vec!["rangeChanged", "rangeChanged", "addedOnSave"]);
}

#[test]
fn a_control_dropped_before_a_table_does_not_move_its_cell_fields() {
    // 저장이 표 앞의 다른 컨트롤(겹친 쪽 번호 위치 따위)을 줄이면 표의 컨트롤 번호가 밀린다 — 자리는 "몇 번째 표"로 센다
    use crate::model::control::{Control, PageNumberPos};
    let mut core = blank();
    core.insert_text_native(0, 0, 0, "표 앞 글").unwrap();
    core.create_table_native(0, 0, 4, 2, 2).unwrap();
    let host = core.document.sections[0].paragraphs.iter().position(|p| p.controls.iter().any(|c| matches!(c, Control::Table(_)))).unwrap();
    let ci = core.document.sections[0].paragraphs[host].controls.iter().position(|c| matches!(c, Control::Table(_))).unwrap();
    core.insert_click_here_field_at_in_cell(0, host, ci, 0, 0, 0, false, "안내", "", "칸 필드", true).unwrap();
    let before = field_keys(&core);
    assert_eq!(before.len(), 1, "시험의 전제: 칸 안 누름틀 하나");
    core.document.sections[0].paragraphs[host].controls.insert(0, Control::PageNumberPos(PageNumberPos::default()));
    assert_eq!(field_keys(&core), before, "앞에 컨트롤이 늘어도 같은 필드");
}

#[test]
fn light_reread_lists_the_same_fields_as_a_full_reread() {
    // 지킴: 가벼운 다시 읽기(파싱 + 안내문 지우기)가 문서 열기 전체와 같은 목록을 낸다 — 업스트림이 필드 범위를 바꾸는 정규화를
    // 더하면 여기서 드러난다(그래도 보고는 전체 읽기로 한 번 더 보므로 거짓 막힘은 나지 않는다)
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("samples");
    for name in ["field-01.hwp", "field-01-memo.hwp", "form-01.hwp", "basic/BlogForm_BookReview.hwp", "누름틀-2024.hwpx", "issue1893_clickhere_field_roundtrip.hwpx", "issue5162_field_wraps_table.hwpx"] {
        let bytes = std::fs::read(dir.join(name)).unwrap();
        let c = CollabCore::new(DocumentCore::from_bytes(&bytes).unwrap());
        let memory = field_keys(&c);
        assert!(!memory.is_empty(), "{name}: 시험의 전제 — 필드가 있는 견본");
        let raw = crate::collab::unpack_state(&c.export_state().unwrap()).unwrap().into_owned();
        let light = field_keys(&light_reread(&raw, None).unwrap());
        let full = field_keys(&full_reread(&raw, None).unwrap());
        assert_eq!(light, full, "{name}: 가벼운 읽기 = 전체 읽기");
        assert_eq!(full, memory, "{name}: 편집 안 한 견본은 저장 뒤에도 같다");
        let outcome = check_saved(&c, &raw, None);
        assert!(outcome.entries.is_empty(), "{name}");
        assert_eq!(outcome.uncovered, 0, "{name}: 모든 자리를 모은다");
    }
}

#[test]
fn fields_in_footnotes_are_collected_and_a_lost_one_is_reported() {
    // 11단계 S3: 머리말·꼬리말·각주·미주(그 안의 표 칸·글상자까지)의 필드도 같은 열쇠로 모아 견준다. 견본은 표 칸 안 각주에
    // 하이퍼링크가 많은 HWP(HWP 저장은 필드를 바꾸지 않는다)
    use crate::model::control::Control;
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("samples");
    let bytes = std::fs::read(dir.join("정책연구용역사업 중간진도보고서(살아있는 간장 기증자의 의학적 선별기준 연구).hwp")).unwrap();
    let c = CollabCore::new(DocumentCore::from_bytes(&bytes).unwrap());
    let (keys, uncovered) = collect(&c.document);
    assert_eq!(uncovered, 0, "모든 자리를 모은다");
    let in_notes = keys.iter().filter(|k| k.path.iter().any(|s| matches!(s, Seg::Footnote(_)))).count();
    assert!(in_notes > 100, "각주 안 필드를 모은다: {in_notes}");
    let raw = crate::collab::unpack_state(&c.export_state().unwrap()).unwrap().into_owned();
    let outcome = check_saved(&c, &raw, None);
    assert!(outcome.entries.is_empty() && outcome.uncovered == 0, "편집 안 한 저장은 같다: {:?}", outcome.entries);
    // 저장본에서 각주 안 필드 하나의 범위가 사라진 꼴 — 구역 0 문단 225 의 첫 표, 칸 1 문단 0 의 첫 각주 문단 0
    let mut saved = DocumentCore::from_bytes(&raw).unwrap();
    let Some(Control::Table(table)) = saved.document.sections[0].paragraphs[225].controls.iter_mut().find(|c| matches!(c, Control::Table(_))) else { panic!("시험의 전제: 표") };
    let Some(Control::Footnote(note)) = table.cells[1].paragraphs[0].controls.iter_mut().find(|c| matches!(c, Control::Footnote(_))) else { panic!("시험의 전제: 각주") };
    assert!(note.paragraphs[0].field_ranges.pop().is_some(), "시험의 전제: 각주 문단의 필드");
    let outcome = check_reread(&c, &saved);
    assert_eq!(outcome.entries.len(), 1, "{:?}", outcome.entries);
    assert_eq!(outcome.entries[0]["reason"], "missingAfterSave");
    assert_eq!(outcome.entries[0]["path"], "section[0]/para[225]/table[0]/cell[1]/para[0]/footnote[0]/para[0]");
}

#[test]
fn a_partial_field_check_is_left_in_the_summary_only_when_something_was_not_collected() {
    let mut summary = json!({ "count": 0, "losses": [], "known": 0 });
    add_to_summary(&mut summary, Outcome { entries: Vec::new(), uncovered: 0 });
    assert!(summary.get("fieldCheck").is_none(), "다 모았으면 싣지 않는다");
    add_to_summary(&mut summary, Outcome { entries: Vec::new(), uncovered: 3 });
    assert_eq!(summary["fieldCheck"], json!({ "partial": true, "uncovered": 3 }));
    assert_eq!(summary["count"], 0, "잃음 수는 그대로 — 붙이는 쪽이 고른다");
}
