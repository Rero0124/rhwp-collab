//! 8단계 E8: 문단 높이 변화 재기 (docs/collab-stage8.md E8).
//!
//! 빠른 경로(R11)는 서로 다른 문단을 고치는 기록끼리 순서를 바꿔 적용해도 결과가 같다고 본다. 그런데 문단 높이를 바꾼 편집은
//! 뒤 문단들의 줄 세로 위치를 다시 잇고, 그 계산은 저장된 값으로 경계를 판정하므로 뒤 문단 편집과 순서를 바꾸면 결과가
//! 달라질 수 있다. 엔진은 글자·서식 기록을 할 때(그리고 되감기 재적용 때 다시) 이 표지를 앞뒤로 재어 달라졌으면
//! `meta.shift` 를 단다 — [`super::touched_paras`] 가 그 기록을 뒤 문단 전체로 본다.
//!
//! 표지: 기록이 고치는 문단들의 줄마다 (첫 줄에서의 세로 거리, 줄 높이, 글자 높이, 기준선, 줄 간격) + 바로 뒤 문단 첫 줄의
//! 세로 위치. 잴 문단은 본문 한 문단 글자 연산이면 인자의 (구역, 문단), neutral 이면 역할의 문단이다. 그 밖(셀 글자·나눔·합침·
//! 여러 문단 삭제 — 이미 뒤 문단 전체로 본다, 구조·state)은 빈 문자열.

use serde_json::Value;

use super::{classify, touched_paras_own, Conc};
use crate::collab::CollabCore;

/// 본문 한 문단 안 글자 연산(인자 0 = 구역, 1 = 문단). 기록 전에는 `meta` 가 없어 분류로 문단을 정할 수 없는 것이 있다.
const BODY_TEXT: &[&str] = &["insertText", "insertTextLogical", "deleteText", "replaceBodyTextLocal"];

fn target(rec: &Value, catalog: &Value) -> Option<(usize, usize, usize)> {
    let m = rec.get("m")?.as_str()?;
    let a = rec.get("a")?.as_array()?;
    let n = |i: usize| a.get(i).and_then(Value::as_u64).map(|v| v as usize);
    if BODY_TEXT.contains(&m) {
        let p = n(1)?;
        return Some((n(0)?, p, p));
    }
    let r = classify(rec, catalog);
    if r.conc != Conc::Neutral {
        return None;
    }
    let (sec, lo, hi) = touched_paras_own(&r)?;
    (hi != usize::MAX).then_some((sec, lo, hi))
}

impl CollabCore {
    /// 기록 `rec`(분류표 조각 `catalog`)이 고치는 문단들의 높이 표지. 잴 수 없으면 빈 문자열.
    pub fn para_extent(&self, rec: &Value, catalog: &Value) -> String {
        let Some((sec, lo, hi)) = target(rec, catalog) else { return String::new() };
        let Some(s) = self.inner.document.sections.get(sec) else { return String::new() };
        if lo > hi || lo >= s.paragraphs.len() {
            return String::new();
        }
        let mut h = blake3::Hasher::new();
        for p in &s.paragraphs[lo..=hi.min(s.paragraphs.len() - 1)] {
            let first = p.line_segs.first().map_or(0, |l| l.vertical_pos);
            h.update(&(p.line_segs.len() as u64).to_le_bytes());
            for l in &p.line_segs {
                for v in [l.vertical_pos - first, l.line_height, l.text_height, l.baseline_distance, l.line_spacing] {
                    h.update(&v.to_le_bytes());
                }
            }
        }
        match s.paragraphs.get(hi + 1).and_then(|p| p.line_segs.first()) {
            Some(l) => h.update(&l.vertical_pos.to_le_bytes()),
            None => h.update(b"end"),
        };
        h.finalize().to_hex().to_string()
    }
}

#[cfg(feature = "wasm-api")]
mod js {
    use serde_json::Value;
    use wasm_bindgen::prelude::*;

    use crate::wasm_api::HwpDocument;

    fn parse(json: &str, what: &str) -> Result<Value, JsValue> {
        serde_json::from_str(json).map_err(|e| JsValue::from_str(&format!("{what} JSON 해석 실패: {e}")))
    }

    #[wasm_bindgen]
    impl HwpDocument {
        /// 8단계 E8: 기록이 고치는 문단들의 높이 표지(앞뒤로 재어 달라졌으면 `meta.shift`). 잴 수 없으면 빈 문자열.
        #[wasm_bindgen(js_name = collabParaExtent)]
        pub fn collab_para_extent(&self, rec_json: &str, catalog_json: &str) -> Result<String, JsValue> {
            Ok(self.para_extent(&parse(rec_json, "rec")?, &parse(catalog_json, "catalog")?))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document_core::DocumentCore;
    use serde_json::json;

    fn doc() -> CollabCore {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().expect("빈 문서");
        let mut c = CollabCore::new(core);
        for i in 0..3 {
            if i > 0 {
                let len = c.document.sections[0].paragraphs[i - 1].text.chars().count();
                c.split_paragraph_native(0, i - 1, len, None).unwrap();
            }
            c.insert_text_native(0, i, 0, &format!("문단{i}")).unwrap();
        }
        c
    }

    #[test]
    fn extent_changes_only_when_the_paragraph_height_changes() {
        let cat = json!({ "applyCharFormat": { "conc": "neutral", "section": 0, "roles": [{ "kind": "range", "para": 1, "start": 2, "end": 3 }] } });
        let mut c = doc();
        let ins = json!({ "kind": "op", "m": "insertText", "a": [0, 1, 0, "가"] });
        let before = c.para_extent(&ins, &cat);
        assert!(!before.is_empty());
        c.insert_text_native(0, 1, 0, "가").unwrap();
        assert_eq!(c.para_extent(&ins, &cat), before, "같은 모양의 글자 하나 — 높이 그대로");
        let big = json!({ "kind": "op", "m": "applyCharFormat", "a": [0, 1, 0, 2, r#"{"fontSize":3000}"#] });
        let before = c.para_extent(&big, &cat);
        c.apply_char_format_native(0, 1, 0, 2, r#"{"fontSize":3000}"#).unwrap();
        assert_ne!(c.para_extent(&big, &cat), before, "글자 크기를 키우면 줄 높이가 바뀐다");
        // 잴 수 없는 기록(나눔·모르는 이름)은 빈 문자열
        assert_eq!(c.para_extent(&json!({ "kind": "op", "m": "splitParagraph", "a": [0, 1, 1] }), &cat), "");
    }
}
