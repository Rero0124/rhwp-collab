//! 9단계 Q12: 문서 전역 번호 — 개체 instance id(표·그림·도형·수식)와 필드 id(누름틀·하이퍼링크·메모 …), BinData 번호.
//!
//! - [`super::CollabCore::id_audit`]: 겹침을 센다. 무작위 동시 편집 시험(R5 `--id-audit`)이 끝 문서마다 본다. 모두가 같은
//!   손상을 가지면 digest 가 같아도 겹침이 남으므로 따로 센다.
//! - [`reidentify_if_colliding`]: 범위 복원이 끼울 문단(재료)의 개체 번호가 범위 밖과 겹치면 재료에 새 번호를 매긴다.
//! - [`no_new_duplicates`]: 범위 확인의 안전망 — 적용 뒤 새로 생긴 겹침을 거절한다(원래 문서에 있던 겹침은 세지 않는다).
use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::error::HwpError;
use crate::model::control::Control;
use crate::model::document::Document;
use crate::model::identity::walk::{walk, walk_ref, Node, RefNode};
use crate::model::paragraph::Paragraph;
use crate::model::shape::ShapeObject;

/// 번호 종류 — instance id 와 필드 id 는 따로 센다(이름 공간이 다르다).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum IdKind {
    Instance,
    Field,
}

/// 문단들의 번호를 (종류, 번호, 주인 종류, 메모 필드인가) 로 하나씩 알린다. 도형은 Shape 마디에서 센다(맨 위 도형은 Control
/// 과 Shape 로 두 번 지나간다 — 묶음 안 도형은 Shape 로만). 0 은 "번호 없음"이라 알리지 않는다.
fn each_id(paras: &[Paragraph], mut f: impl FnMut(IdKind, u32, &str, bool)) {
    let _ = walk_ref(paras, &crate::storage::Unbounded, |node| {
        let (kind, id, owner, memo) = match node {
            RefNode::Control(Control::Field(fd)) => {
                (IdKind::Field, fd.field_id, fd.field_type_str(), crate::document_core::queries::memo_query::is_memo_field(fd))
            }
            RefNode::Control(Control::Table(t)) => (IdKind::Instance, t.common.instance_id, "table", false),
            RefNode::Control(Control::Picture(p)) => (IdKind::Instance, p.common.instance_id, "picture", false),
            RefNode::Control(Control::Equation(e)) => (IdKind::Instance, e.common.instance_id, "equation", false),
            RefNode::Shape(s) => (IdKind::Instance, s.common().instance_id, "shape", false),
            _ => return Ok(()),
        };
        if id != 0 {
            f(kind, id, owner, memo);
        }
        Ok(())
    });
}

/// 그림이 가리키는 BinData 번호.
fn picture_bins(paras: &[Paragraph], out: &mut BTreeSet<u32>) {
    let _ = walk_ref(paras, &crate::storage::Unbounded, |node| {
        match node {
            RefNode::Control(Control::Picture(p)) => {
                out.insert(p.image_attr.bin_data_id as u32);
            }
            RefNode::Shape(ShapeObject::Picture(p)) => {
                out.insert(p.image_attr.bin_data_id as u32);
            }
            _ => {}
        }
        Ok(())
    });
}

/// 문서 전체(구역마다 본문 — 바탕쪽은 첫 문단의 구역 정의를 거쳐 들어간다)의 번호별 개수.
fn counts(doc: &Document) -> BTreeMap<(IdKind, u32), usize> {
    let mut out = BTreeMap::new();
    for section in &doc.sections {
        each_id(&section.paragraphs, |kind, id, _, _| *out.entry((kind, id)).or_default() += 1);
    }
    out
}

/// 안전망: `now` 에서 둘 이상이고 `base` 보다 많아진 번호가 있으면 거절한다. 원래 문서(`base`)에 있던 겹침은 그 수가
/// 늘지 않는 한 세지 않는다 — 실제 한컴 문서에는 원래 겹친 번호가 있을 수 있다.
pub(crate) fn no_new_duplicates(base: &Document, now: &Document) -> Result<(), String> {
    let before = counts(base);
    let new: Vec<String> = counts(now)
        .into_iter()
        .filter(|(key, n)| *n > 1 && *n > before.get(key).copied().unwrap_or(0))
        .map(|((kind, id), n)| format!("{} {id} ×{n}", if kind == IdKind::Instance { "instance id" } else { "필드 id" }))
        .collect();
    if new.is_empty() {
        Ok(())
    } else {
        Err(format!("번호가 새로 겹침 ({})", new.join(", ")))
    }
}

/// 재료 문단 `paras` 를 지금 문서 구역 `section` 의 [lo, lo+n) 에 끼우기 전: 재료가 든 개체 번호(instance id, 메모가 아닌 필드
/// id)가 범위 밖에서 쓰이고 있으면(범위 밖은 메모 필드 번호까지 본다) 재료 전체에 새 번호를 매긴다(업스트림 붙여넣기의 번호 매기기 — 연결선·캡션·원본 바이트
/// 사본까지 함께). 메모 필드 번호는 그대로 둔다 — 메모 목록·답글 관계가 그 번호로 이어지고, 재료의 메모는 바꿀 범위의 그 메모와
/// 같아야 한다(`same_memos`). 새로 매겼으면 true.
pub(crate) fn reidentify_if_colliding(doc: &Document, section: usize, lo: usize, n: usize, paras: &mut [Paragraph]) -> Result<bool, HwpError> {
    let mut outside = BTreeSet::new();
    for (i, s) in doc.sections.iter().enumerate() {
        // 범위 밖 번호는 메모 필드 것도 센다 — 재료의 누름틀이 범위 밖 메모의 번호와 같으면 겹친다(R5 fm 시드 106)
        let mut add = |ps: &[Paragraph]| each_id(ps, |kind, id, _, _| {
            outside.insert((kind, id));
        });
        if i == section {
            let len = s.paragraphs.len();
            add(&s.paragraphs[..lo.min(len)]);
            add(&s.paragraphs[(lo + n).min(len)..]);
        } else {
            add(&s.paragraphs);
        }
    }
    let mut collide = false;
    each_id(paras, |kind, id, _, memo| collide |= !memo && outside.contains(&(kind, id)));
    if !collide {
        return Ok(false);
    }
    let is_memo = |c: &Control| matches!(c, Control::Field(f) if crate::document_core::queries::memo_query::is_memo_field(f));
    let mut memo_ids = Vec::new();
    walk(paras, |node| {
        if let Node::Control(c) = node {
            if let (true, Control::Field(f)) = (is_memo(c), &**c) {
                memo_ids.push(f.field_id);
            }
        }
        Ok(())
    })?;
    let mut used = crate::model::identity::used_instance_ids(doc);
    used.extend(crate::model::identity::paragraph_ids(paras));
    crate::document_core::DocumentCore::collab_reidentify(paras, used)?;
    let mut keep = memo_ids.into_iter();
    walk(paras, |node| {
        if let Node::Control(c) = node {
            if is_memo(c) {
                if let (Control::Field(f), Some(id)) = (&mut **c, keep.next()) {
                    f.field_id = id;
                }
            }
        }
        Ok(())
    })?;
    Ok(true)
}

impl super::CollabCore {
    /// `{fields: {count, dup: [[id, [주인…]]…]}, instances: {…}, bins: {count, list, dup, dangling: [id…], entries}}`
    pub fn id_audit(&self) -> Value {
        let doc = &self.inner.document;
        let mut owners: BTreeMap<(IdKind, u32), Vec<String>> = BTreeMap::new();
        let mut pictures = BTreeSet::new();
        // 겹친 번호는 주인(종류@구역.맨 위 문단)을 함께 낸다 — 어느 편집이 만든 겹침인지 찾는 실마리
        for (si, section) in doc.sections.iter().enumerate() {
            for (pi, para) in section.paragraphs.iter().enumerate() {
                each_id(std::slice::from_ref(para), |kind, id, owner, _| owners.entry((kind, id)).or_default().push(format!("{owner}@{si}.{pi}")));
                picture_bins(std::slice::from_ref(para), &mut pictures);
            }
        }
        let of = |kind: IdKind| -> (usize, Vec<Value>) {
            let total = owners.iter().filter(|((k, _), _)| *k == kind).map(|(_, o)| o.len()).sum();
            let dup = owners.iter().filter(|((k, _), o)| *k == kind && o.len() > 1).map(|((_, id), o)| json!([id, o])).collect();
            (total, dup)
        };
        let (field_count, field_dup) = of(IdKind::Field);
        let (instance_count, instance_dup) = of(IdKind::Instance);
        // 9단계: 짝 없는 필드 끝 — 본문 고아 종료 마커가 앞 문단에서 시작한 필드를 가리키지 않거나(뒤에서 시작하거나 없음) 종류를
        // 모르는 것. 다시 읽으면 짝을 못 맞춰 종류가 0 이 되고, 저장기는 그것을 내지 않으므로 내보내기를 한 번 더 거치면 사라진다
        let mut orphans = Vec::new();
        for (si, section) in doc.sections.iter().enumerate() {
            let mut begun: BTreeSet<u32> = BTreeSet::new();
            for (pi, para) in section.paragraphs.iter().enumerate() {
                for o in &para.orphan_field_ends {
                    if o.begin_ctrl_id == 0 || !begun.contains(&o.begin_id_ref) {
                        orphans.push(json!([format!("{si}.{pi}"), o.begin_ctrl_id, o.begin_id_ref, o.field_id]));
                    }
                }
                for c in &para.controls {
                    if let Control::Field(f) = c {
                        begun.insert(f.field_id);
                    }
                }
            }
        }
        let mut bins: BTreeMap<u32, usize> = BTreeMap::new();
        for c in &doc.bin_data_content {
            *bins.entry(c.id as u32).or_default() += 1;
        }
        let bin_dup: Vec<Value> = bins.iter().filter(|(_, n)| **n > 1).map(|(id, n)| json!([id, n])).collect();
        let dangling: Vec<u32> = pictures.iter().copied().filter(|id| *id != 0 && !bins.contains_key(id)).collect();
        json!({
            "fields": { "count": field_count, "dup": field_dup },
            "instances": { "count": instance_count, "dup": instance_dup },
            "danglingFieldEnds": orphans,
            "bins": {
                "count": doc.bin_data_content.len(), "list": doc.doc_info.bin_data_list.len(), "dup": bin_dup, "dangling": dangling,
                // DocInfo BinData 항목(저장소 번호·확장자·종류·원본 레코드 길이) — 범위 확인의 "기존 항목이 바뀜" 을 가리는 실마리
                "entries": doc.doc_info.bin_data_list.iter().map(|b| json!([b.storage_id, b.extension, format!("{:?}", b.data_type), b.raw_data.as_ref().map(Vec::len)])).collect::<Vec<_>>(),
            },
        })
    }
}
