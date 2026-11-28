//! 8단계 E7: 배치 괄호 안에서 번호 문자열을 바로 다시 정하기 (docs/collab-stage8.md E7).
//!
//! rhwp 는 번호·개요 머리 문단의 번호 문자열을 쪽 나누기 앞에서(`assign_numbering_markers`, #7436) 문서 순서로 정하고, 줄
//! 나눔은 그 문자열의 폭을 쓴다. 문단을 나눈 새 문단처럼 번호가 아직 정해지지 않은 문단은 번호 폭 없이 줄을 나누고, 그 뒤
//! 번호가 정해져도 이미 나눈 줄은 다시 나누지 않는다. 배치 괄호(`beginBatch`/`endBatch`)는 쪽 나누기를 끝까지 미루므로, 같은
//! 기록 열을 하나씩 적용한 문서(편집마다 쪽 나누기 → 번호를 정함)와 묶어 적용한 문서의 줄 정보가 갈린다.
//!
//! 엔진은 배치를 연 동안, 번호·개요 머리 문단이 있는 문서이면 기록마다 [`CollabCore::assign_numbering`] 을 불러 하나씩
//! 적용할 때의 번호 상태를 그대로 맞춘다(묶음 재생·정본 복원·늦은 참여, 기록하는 쪽의 `runInBatch`). 그런 문단이 있는가
//! ([`CollabCore::has_numbered_paragraphs`])는 배치를 열 때와, 문단 머리를 바꿀 수 있는 기록(분류표에서 — 구조, `numbering:
//! false` 가 아닌 neutral) 뒤에만 다시 본다 — 글자 기록과 서식 항목 덧붙이기는 문단 머리를 바꾸지 않는다. 번호가 이미 정해진
//! 문서에서 부르면 같은 값을 다시 쓸 뿐이다 — 업스트림이 줄 나눔을 고쳐도 해롭지 않다.

use crate::collab::CollabCore;
use crate::model::identity::walk::{walk_ref, RefNode};
use crate::model::style::HeadType;

impl CollabCore {
    /// 문서 순서로 번호·개요 문단의 번호 문자열을 다시 정한다(쪽 나누기 앞에서 rhwp 가 하는 것과 같은 함수).
    pub fn assign_numbering(&mut self) {
        let core = &mut self.inner;
        crate::renderer::layout::assign_numbering_markers(&mut core.document.sections, &core.styles);
    }

    /// 번호·개요 머리를 쓰는 문단(표 칸·머리말·각주·글상자 안 포함)이 하나라도 있는가. 찾은 구역에서 멈춘다.
    pub fn has_numbered_paragraphs(&self) -> bool {
        let doc = &self.inner.document;
        let counted: Vec<bool> = doc.doc_info.para_shapes.iter().map(|p| matches!(p.head_type, HeadType::Number | HeadType::Outline)).collect();
        if !counted.iter().any(|&c| c) {
            return false;
        }
        let mut found = false;
        for section in &doc.sections {
            let _ = walk_ref(&section.paragraphs, &crate::storage::Unbounded, |node| {
                if let RefNode::Paragraph(p) = node {
                    found |= counted.get(p.para_shape_id as usize).copied().unwrap_or(false);
                }
                Ok(())
            });
            if found {
                return true;
            }
        }
        false
    }
}

#[cfg(feature = "wasm-api")]
mod js {
    use wasm_bindgen::prelude::*;

    use crate::wasm_api::HwpDocument;

    #[wasm_bindgen]
    impl HwpDocument {
        /// 8단계 E7: 배치 괄호 안에서 기록마다 — 번호·개요 문단의 번호 문자열을 하나씩 적용할 때처럼 다시 정한다.
        #[wasm_bindgen(js_name = collabAssignNumbering)]
        pub fn collab_assign_numbering(&mut self) {
            self.assign_numbering();
        }

        /// 8단계 E7: 번호·개요 머리를 쓰는 문단이 있는가(없으면 배치 안에서 번호를 다시 정할 필요가 없다).
        #[wasm_bindgen(js_name = collabHasNumberedParagraphs)]
        pub fn collab_has_numbered_paragraphs(&self) -> bool {
            self.has_numbered_paragraphs()
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::collab::CollabCore;
    use crate::document_core::DocumentCore;
    use crate::model::paragraph::NumberingMarker;

    /// 번호 머리 문단 하나(글자 58 개)와 그 문서 바이트.
    fn numbered_base() -> Vec<u8> {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().expect("빈 문서");
        let text: String = "ab 가나 ".repeat(40).chars().take(58).collect();
        core.insert_text_native(0, 0, 0, &text).unwrap();
        let mut c = CollabCore::new(core);
        let mut nb = crate::model::style::Numbering::default();
        nb.level_formats[0] = "^1)".into();
        nb.heads[0].number_format = 2;
        nb.start_number = 1;
        c.document.doc_info.numberings.push(nb);
        let nid = c.document.doc_info.numberings.len();
        c.inner.rebuild_resolved_styles();
        c.apply_para_format_native(0, 0, &format!(r#"{{"headType":"Number","numberingId":{nid},"paraLevel":0}}"#)).unwrap();
        c.export_state().unwrap()
    }

    fn open(bytes: &[u8]) -> CollabCore {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().expect("빈 문서");
        let mut c = CollabCore::new(core);
        c.load_state(bytes).unwrap();
        c
    }

    fn markers(c: &CollabCore) -> Vec<Option<String>> {
        c.document.sections[0].paragraphs.iter().map(|p| match &p.numbering_marker {
            NumberingMarker::Text(t, _) => Some(t.clone()),
            NumberingMarker::Absent => Some(String::new()),
            NumberingMarker::Unresolved => None,
        }).collect()
    }

    #[test]
    fn batched_split_then_edit_matches_one_by_one_when_numbering_is_assigned_after_each_record() {
        let base = numbered_base();
        let steps = |c: &mut CollabCore, assign: bool| {
            c.split_paragraph_native(0, 0, 1, None).unwrap();
            if assign {
                assert!(c.has_numbered_paragraphs());
                c.assign_numbering();
            }
            c.insert_text_native(0, 1, 6, "시집가").unwrap();
            if assign {
                c.assign_numbering();
            }
        };
        let mut one = open(&base);
        steps(&mut one, false);
        let mut batched = open(&base);
        batched.begin_batch_native().unwrap();
        steps(&mut batched, false);
        batched.end_batch_native().unwrap();
        assert_ne!(one.digest(), batched.digest(), "고치기 전: 묶음 적용이 갈린다(시험이 헛돌지 않음)");
        let mut fixed = open(&base);
        fixed.begin_batch_native().unwrap();
        steps(&mut fixed, true);
        fixed.end_batch_native().unwrap();
        assert_eq!(one.digest(), fixed.digest(), "기록마다 번호를 다시 정하면 하나씩 적용한 문서와 같다");
    }

    #[test]
    fn assign_numbering_is_harmless_on_a_document_whose_numbers_are_already_assigned() {
        // 업스트림이 줄 나눔을 고쳐도(번호가 늘 정해져 있음) 이 보조는 모델을 바꾸지 않는다
        let base = numbered_base();
        let mut c = open(&base);
        c.split_paragraph_native(0, 0, 3, None).unwrap();
        c.insert_text_native(0, 1, 0, "가").unwrap(); // 편집마다 쪽 나누기 — 번호가 정해진 상태
        let (digest, marks) = (c.digest(), markers(&c));
        assert!(marks.iter().all(Option::is_some), "번호가 정해져 있다: {marks:?}");
        c.assign_numbering();
        assert_eq!((c.digest(), markers(&c)), (digest.clone(), marks), "다시 정해도 같다");
        // 그 뒤 편집도 부른 쪽·안 부른 쪽이 같다
        let mut d = open(&base);
        d.split_paragraph_native(0, 0, 3, None).unwrap();
        d.insert_text_native(0, 1, 0, "가").unwrap();
        c.insert_text_native(0, 1, 2, "나다").unwrap();
        d.insert_text_native(0, 1, 2, "나다").unwrap();
        assert_eq!(c.digest(), d.digest());
    }

    #[test]
    fn assign_numbering_does_nothing_without_numbered_paragraph_shapes() {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().expect("빈 문서");
        let mut c = CollabCore::new(core);
        c.insert_text_native(0, 0, 0, "번호 없는 문서").unwrap();
        assert!(!c.has_numbered_paragraphs(), "기본 스타일의 개요 문단 모양은 있지만 쓰는 문단은 없다");
        let digest = c.digest();
        c.assign_numbering();
        assert_eq!(c.digest(), digest);
    }
}
