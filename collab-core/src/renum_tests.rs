//! 8단계 E1 시험: DocInfo 덧붙이기 분류(append)와 op 인자·되돌리기 기록의 번호 다시 매기기.

use super::super::{footprint, map_positions, rebase, undo_restore::range_of};
use super::*;
use crate::collab::CollabCore;
use crate::document_core::DocumentCore;
use crate::model::style::Bullet;
use serde_json::json;

fn cat() -> Value {
    json!({
        "insertText": { "conc": "text", "section": 0 },
        "applyParaFormat": { "conc": "neutral", "section": 0, "roles": [{ "kind": "para", "arg": 1 }] },
        "ensureDefaultBullet": { "conc": "append", "section": null },
        "createStyle": { "conc": "append", "section": null, "appendUnless": { "arg": 0, "key": "index" } },
        "createTable": { "conc": "structural", "section": 0, "roles": [{ "kind": "anchor", "arg": 1 }] },
    })
}

fn ins(p: usize, o: usize, t: &str) -> Value {
    json!({ "kind": "op", "m": "insertText", "a": [0, p, o, t], "meta": { "len": t.chars().count() } })
}
fn bullet(c: &str) -> Value {
    json!({ "kind": "op", "m": "ensureDefaultBullet", "a": [c] })
}
fn para_bullet(p: usize, id: u64) -> Value {
    json!({ "kind": "op", "m": "applyParaFormat", "a": [0, p, format!(r#"{{"headType":"Bullet","numberingId":{id},"paraLevel":0}}"#)] })
}

// ── append 분류 ──────────────────────────────────────────────────────────

#[test]
fn append_passes_through_every_edit_both_ways_and_blocks_the_fast_path() {
    // 내 글머리표 만들기 + 그 글머리표 켜기 vs 남의 글자 입력·표 만들기: 버리지 않는다
    let pending = vec![bullet("◆"), para_bullet(1, 3)];
    let remote = vec![ins(0, 0, "남"), json!({ "kind": "op", "m": "createTable", "a": [0, 3, 0, 2, 2], "meta": { "pd": 1 } })];
    let v = rebase(&pending, &remote, &cat(), &Value::Null);
    assert_eq!(v["dropped"], json!([]), "{v}");
    assert_eq!(v["pending"].as_array().unwrap().len(), 2);
    assert_eq!(v["pending"][0], bullet("◆"), "덧붙이기는 그대로");
    assert!(v["fastRemote"].is_null() && v["fastBlock"].as_str().unwrap().contains("서식 항목 덧붙이기"), "{v}");
    // 반대 방향: 남의 글머리표 만들기가 내 글자 입력을 버리지 않는다
    let v = rebase(&[ins(2, 0, "내")], &[bullet("■")], &cat(), &Value::Null);
    assert_eq!(v["dropped"], json!([]), "{v}");
    assert_eq!(v["pending"][0], ins(2, 0, "내"));
}

#[test]
fn create_style_with_index_is_structural_not_append() {
    // index 는 목록 가운데에 끼워 뒤 스타일 번호를 민다 — 덧붙이기가 아니므로 동시 편집과 겹친다(전과 같다)
    let with_index = json!({ "kind": "op", "m": "createStyle", "a": [r#"{"name":"끼움","index":1}"#] });
    let v = rebase(&[with_index], &[ins(0, 0, "x")], &cat(), &Value::Null);
    assert_eq!(v["dropped"], json!([0]), "{v}");
    let plain = json!({ "kind": "op", "m": "createStyle", "a": [r#"{"name":"끝에"}"#] });
    let v = rebase(&[plain], &[ins(0, 0, "x")], &cat(), &Value::Null);
    assert_eq!(v["dropped"], json!([]), "{v}");
    // index 가 null 이면 끝에 붙인다
    let null_index = json!({ "kind": "op", "m": "createStyle", "a": [r#"{"name":"끝에","index":null}"#] });
    assert_eq!(rebase(&[null_index], &[ins(0, 0, "x")], &cat(), &Value::Null)["dropped"], json!([]));
}

#[test]
fn append_has_no_footprint_moves_no_position_and_is_skipped_by_range_of() {
    let f = footprint(&[bullet("◆"), para_bullet(1, 3)], &cat());
    assert_eq!(f["whole"], json!(false), "{f}");
    let paras: Vec<u64> = f["items"].as_array().unwrap().iter().map(|i| i["para"].as_u64().unwrap()).collect();
    assert_eq!(paras, vec![1], "발자국은 글머리표를 켠 문단뿐: {f}");
    // 남의 글머리표 만들기는 내 되돌리기 자리를 옮기지도 막지도 않는다
    let items = [json!({ "section": 0, "para": 1, "offset": 0 })];
    let m = map_positions(&[bullet("■")], &cat(), &items);
    assert!(m[0]["hit"].is_null() && m[0]["para"] == json!(1), "{m}");
    // 범위 계산은 덧붙이기를 건너뛴다
    let r = range_of(&[bullet("◆"), ins(2, 0, "a")], &cat());
    assert_eq!(r, json!({ "section": 0, "lo": 2, "before": 1, "after": 1 }));
}

// ── op 인자의 번호 ────────────────────────────────────────────────────────

fn blank() -> DocumentCore {
    let mut core = DocumentCore::new_empty();
    core.create_blank_document_native().expect("빈 문서 생성");
    core
}

fn doc_with(n: usize) -> CollabCore {
    let mut c = CollabCore::new(blank());
    for i in 0..n {
        if i > 0 {
            let len = c.document.sections[0].paragraphs[i - 1].text.chars().count();
            c.split_paragraph_native(0, i - 1, len, None).unwrap();
        }
        c.insert_text_native(0, i, 0, &format!("p{i}")).unwrap();
    }
    c
}

fn push_bullet(c: &mut CollabCore, ch: char) -> usize {
    c.document.doc_info.bullets.push(Bullet { bullet_char: ch, attr: 1 << 3, text_distance: 50, char_shape_id: u32::MAX, ..Default::default() });
    c.document.doc_info.bullets.len() // 1 기준 번호
}

const PARA_MODS: &str = r#"[{"arg":2,"json":"paraMods"}]"#;

fn renum(c: &mut CollabCore, keep: u32, args: Value, refs: &str) -> Result<String, crate::error::HwpError> {
    c.renum_args_json(keep, &args, &serde_json::from_str(refs).unwrap())
}

#[test]
fn op_args_follow_my_appended_bullet_behind_the_remote_one() {
    // A: 확정 S → 내 글머리표 ◆ (#b) → applyParaFormat(numberingId #b). 남의 ■ 가 먼저 확정되면 되감기 재적용에서 ◆ 는 #b+1
    let mut a = doc_with(3);
    let s = a.snapshot_save();
    let b = push_bullet(&mut a, '◆');
    let args = json!([0, 1, format!(r#"{{"headType":"Bullet","numberingId":{b},"paraLevel":0}}"#)]);
    let keep_id = a.renum_keep(s).unwrap();
    a.snapshot_restore(s).unwrap();
    a.renum_base(keep_id).unwrap(); // 확정분 없음
    push_bullet(&mut a, '■'); // 원격
    push_bullet(&mut a, '◆'); // 내 글머리표 만들기를 다시 얹음
    let out: Value = serde_json::from_str(&renum(&mut a, keep_id, args.clone(), PARA_MODS).unwrap()).unwrap();
    let mods: Value = serde_json::from_str(out[2].as_str().unwrap()).unwrap();
    assert_eq!(mods["numberingId"], json!(b + 1), "옮긴 번호: {out}");
    assert_eq!(mods["headType"], json!("Bullet"));
    // 기준보다 앞 번호(확정된 항목)는 그대로 — 바뀌지 않으면 빈 문자열
    let confirmed_args = json!([0, 1, r#"{"headType":"Number","numberingId":1}"#]);
    assert_eq!(renum(&mut a, keep_id, confirmed_args, PARA_MODS).unwrap(), "");
    // 머리 종류가 없으면 번호 목록을 정할 수 없다 — 그대로
    assert_eq!(renum(&mut a, keep_id, json!([0, 1, format!(r#"{{"numberingId":{b}}}"#)]), PARA_MODS).unwrap(), "");
    // 지도
    let rows: Value = serde_json::from_str(&a.renum_map_json(keep_id).unwrap()).unwrap();
    assert_eq!(rows, json!([{ "list": "bullet", "old": b, "new": b + 1 }]));
    a.renum_discard(keep_id);
    a.snapshot_discard(s);
    assert_eq!(keep_count(), 0);
}

#[test]
fn op_args_fail_when_the_item_was_not_reapplied_and_the_map_says_null() {
    let mut a = doc_with(2);
    let s = a.snapshot_save();
    let b = push_bullet(&mut a, '◆');
    let keep_id = a.renum_keep(s).unwrap();
    a.snapshot_restore(s).unwrap();
    a.renum_base(keep_id).unwrap();
    push_bullet(&mut a, '■'); // 원격만 — 내 글머리표 만들기는 버려졌다
    let args = json!([0, 0, format!(r#"{{"headType":"Bullet","numberingId":{b}}}"#)]);
    let err = renum(&mut a, keep_id, args, PARA_MODS).unwrap_err();
    assert!(err.to_string().contains("찾지 못함"), "{err}");
    let rows: Value = serde_json::from_str(&a.renum_map_json(keep_id).unwrap()).unwrap();
    assert_eq!(rows, json!([{ "list": "bullet", "old": b, "new": null }]), "지금 문서에 없음");
    a.renum_discard(keep_id);
    a.snapshot_discard(s);
}

#[test]
fn op_args_renumber_runs_style_and_numeric_refs_with_inner_refs() {
    // 내 굵게 모양(#k) → 그 모양을 쓰는 내 스타일(#t). 남의 기울임·스타일이 먼저 → 재적용 뒤 #k+1·#t+1
    let mut a = doc_with(3);
    let s = a.snapshot_save();
    let k = a.document.doc_info.char_shapes.len();
    let t = a.document.doc_info.styles.len();
    let mut bold = a.document.doc_info.char_shapes[0].clone();
    bold.bold = true;
    a.document.doc_info.char_shapes.push(bold.clone());
    let mut st = a.document.doc_info.styles[0].clone();
    st.local_name = "내 스타일".into();
    st.char_shape_id = k as u16;
    a.document.doc_info.styles.push(st.clone());
    let keep_id = a.renum_keep(s).unwrap();
    a.snapshot_restore(s).unwrap();
    a.renum_base(keep_id).unwrap();
    let mut italic = a.document.doc_info.char_shapes[0].clone();
    italic.italic = true;
    a.document.doc_info.char_shapes.push(italic);
    let mut other = a.document.doc_info.styles[0].clone();
    other.local_name = "남 스타일".into();
    a.document.doc_info.styles.push(other);
    a.document.doc_info.char_shapes.push(bold); // 내 서식을 다시 얹음
    let mut st2 = st.clone();
    st2.char_shape_id = (k + 1) as u16;
    a.document.doc_info.styles.push(st2);
    // 글자 모양 구간(setCharShapeRuns)
    let runs = json!([0, 2, 0, 2, format!(r#"[{{"startOffset":0,"endOffset":1,"charShapeId":{k}}},{{"startOffset":1,"endOffset":2,"charShapeId":0}}]"#)]);
    let out: Value = serde_json::from_str(&renum(&mut a, keep_id, runs, r#"[{"arg":4,"json":"runs"}]"#).unwrap()).unwrap();
    let r: Value = serde_json::from_str(out[4].as_str().unwrap()).unwrap();
    assert_eq!((r[0]["charShapeId"].clone(), r[1]["charShapeId"].clone()), (json!(k + 1), json!(0)), "{out}");
    // 숫자 인자(applyStyle) — 스타일의 안쪽 글자 모양 참조도 옮긴 번호로 견줘 찾는다
    let out: Value = serde_json::from_str(&renum(&mut a, keep_id, json!([0, 1, t]), r#"[{"arg":2,"list":"style"}]"#).unwrap()).unwrap();
    assert_eq!(out[2], json!(t + 1));
    a.renum_discard(keep_id);
    a.snapshot_discard(s);
}

#[test]
fn json_shapes_visit_their_keys() {
    let mut seen = Vec::new();
    let mut note = |l: List, i: usize| {
        seen.push((l, i));
        Some(i + 10)
    };
    let mut v = json!({ "fontId": 2, "fontIds": [1, 2, 3, 4, 5, 6, 7], "borderFillId": 3, "bold": true });
    assert!(visit_json("charMods", &mut v, &mut note).unwrap());
    assert_eq!(v["fontId"], json!(12));
    assert_eq!(v["fontIds"][6], json!(17));
    assert_eq!(v["borderFillId"], json!(13), "1 기준: 3 → 색인 2 → 12 → 참조 13");
    let mut v = json!({ "para_shape_id": 4, "style_id": 1, "raw_header_extra": [] });
    visit_json("paraMeta", &mut v, &mut note).unwrap();
    assert_eq!((v["para_shape_id"].clone(), v["style_id"].clone()), (json!(14), json!(11)));
    let mut v = json!({ "cells": [{ "cellIdx": 0, "id": 2 }], "zones": [{ "startRow": 0, "startCol": 0, "endRow": 0, "endCol": 0, "id": null }] });
    visit_json("cellBorderFillIds", &mut v, &mut note).unwrap();
    assert_eq!(v["cells"][0]["id"], json!(12));
    assert!(v["zones"][0]["id"].is_null());
    let mut v = json!({ "name": "x", "nextStyleId": 0, "baseParaShapeId": 5, "baseCharShapeId": 6 });
    visit_json("style", &mut v, &mut note).unwrap();
    assert_eq!((v["nextStyleId"].clone(), v["baseParaShapeId"].clone(), v["baseCharShapeId"].clone()), (json!(10), json!(15), json!(16)));
    // 테두리 0 은 없음 — 보지 않는다
    let mut v = json!({ "borderFillId": 0 });
    assert!(!visit_json("cellProps", &mut v, &mut note).unwrap());
    assert!(visit_json("모르는모양", &mut json!({}), &mut note).is_err());
    assert!(seen.contains(&(List::Font(6), 7)) && seen.contains(&(List::BorderFill, 2)));
}

#[test]
fn numbering_and_bullet_keys_survive_export_and_reload() {
    // 세션 안에서 만든 번호·글머리표는 저장 때 속성 비트가 필드에서 다시 계산된다 — 다시 읽은 모양과 같은 열쇠여야 한다
    let mut d = crate::wasm_api::HwpDocument::create_empty();
    d.create_blank_document().expect("빈 문서");
    let nid = d.create_numbering(r#"{"levelFormats":["^1)","^2."],"numberFormats":[0,8],"startNumber":3}"#) as usize;
    let bid = d.ensure_default_bullet("◆") as usize;
    let (n0, b0) = (d.document.doc_info.numberings[nid - 1].clone(), d.document.doc_info.bullets[bid - 1].clone());
    let bytes = d.export_state().unwrap();
    d.load_state(&bytes).unwrap();
    let (n1, b1) = (d.document.doc_info.numberings[nid - 1].clone(), d.document.doc_info.bullets[bid - 1].clone());
    // 원본 바이트를 뺀 모델 값은 번호에서 달라진다(2026-11-29 확인) — 그래서 열쇠는 저장 바이트다
    let model = |x: &crate::model::style::Numbering| {
        let mut c = x.clone();
        c.raw_data = None;
        crate::model::raw_provenance::record_digest(&c)
    };
    assert_ne!(model(&n0), model(&n1), "이 시험이 헛돌지 않음(모델 값은 다르다)");
    assert_eq!(key(&Item::Numbering(n0)), key(&Item::Numbering(n1)), "번호");
    assert_eq!(key(&Item::Bullet(b0)), key(&Item::Bullet(b1)), "글머리표");
}
