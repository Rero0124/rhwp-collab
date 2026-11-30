//! 10단계 R11 · 11단계 S3: 저장 결과의 필드·메모 목록 대조.
//!
//! rhwp 의 내용 손실 보고(P2)는 저장기가 스스로 아는 잃음만 낸다. 편집 중 메모리 문단의 원시 위치가 필드 범위와 어긋나면
//! (업스트림 #9630) 저장 결과에서 필드가 사라지거나 범위가 바뀌는데, 저장기는 그것을 모른다. 그래서 정본이 저장본·내려받기를 쓸 때
//! "메모리의 필드·메모 목록 = 내보낸 바이트를 다시 읽은 목록"인지 견주고, 다르면 P2 보고에 `fieldListChanged` 항목을 더한다
//! (`COLLAB_CONTENT_LOSS=block` 이면 막힘, warn 이면 머리·끝점).
//!
//! - 목록: 문서의 모든 문단(모델의 `walk_ref` 가 도는 자리 그대로 — 본문, 표 칸·캡션, 도형(묶음 안·글상자·캡션), 그림 캡션, 머리말,
//!   꼬리말, 각주, 미주, 숨은 설명, 메모 내용, 구역 정의의 바탕쪽)의 필드 범위와 표 칸 이름(가상 필드)을 종류·셀 필드 여부·이름·자리·
//!   범위로 모은다. 자리의 그릇(표·도형·그림·머리말·꼬리말·각주·미주·숨은 설명·메모·구역 정의)은 "그 문단에서 같은 종류 가운데 몇
//!   번째"로 센다 — 저장이 앞의 다른 컨트롤(겹친 쪽 번호 위치 따위)을 줄이면 컨트롤 번호가 밀려 같은 필드가 옮겨진 것처럼 보이기 때문이다.
//! - 끝내 모으지 못한 자리: `walk_ref` 로 범위 있는 필드 컨트롤 수를 따로 세어, 걷기가 모은 수보다 많으면 보고 요약에
//!   `fieldCheck: {partial: true, uncovered: N}` 를 남긴다(업스트림이 새 그릇을 더하면 켜진다 — 붙이는 쪽이 고른다).
//! - 다시 읽기: 먼저 가볍게(파싱 + 미기입 누름틀 안내문 지우기만 — 필드 범위를 바꾸는 정규화는 이것뿐이다) 읽고, 어긋날 때만
//!   문서 열기 전체(`DocumentCore::from_bytes`)로 한 번 더 읽어 둘 다 어긋날 때만 보고한다. 보통 길은 가볍고(쪽 나누기·조판을
//!   하지 않는다), 업스트림이 필드 범위를 바꾸는 정규화를 더해도 거짓 막힘이 생기지 않는다.
//! - 메모리 목록이 비면 다시 읽지 않는다(필드 없는 문서는 비용이 없다).
use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::document_core::DocumentCore;
use crate::model::control::Control;
use crate::model::document::Document;
use crate::model::identity::walk::{walk_ref, RefNode};
use crate::model::paragraph::Paragraph;
use crate::model::shape::{Caption, DrawingObjAttr, ShapeObject};

/// 자리의 한 단계. 그릇은 그 문단에서 같은 종류 가운데 몇 번째인지로 센다.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Seg {
    Para(usize),
    Table(usize),
    Cell(usize),
    Caption,
    Shape(usize),
    Child(usize),
    Text,
    Picture(usize),
    Header(usize),
    Footer(usize),
    Footnote(usize),
    Endnote(usize),
    Comment(usize),
    Memo(usize),
    SectionDef(usize),
    Master(usize),
}

impl Seg {
    fn text(&self) -> String {
        match self {
            Seg::Para(i) => format!("para[{i}]"),
            Seg::Table(i) => format!("table[{i}]"),
            Seg::Cell(i) => format!("cell[{i}]"),
            Seg::Caption => "caption".into(),
            Seg::Shape(i) => format!("shape[{i}]"),
            Seg::Child(i) => format!("child[{i}]"),
            Seg::Text => "text".into(),
            Seg::Picture(i) => format!("picture[{i}]"),
            Seg::Header(i) => format!("header[{i}]"),
            Seg::Footer(i) => format!("footer[{i}]"),
            Seg::Footnote(i) => format!("footnote[{i}]"),
            Seg::Endnote(i) => format!("endnote[{i}]"),
            Seg::Comment(i) => format!("comment[{i}]"),
            Seg::Memo(i) => format!("memo[{i}]"),
            Seg::SectionDef(i) => format!("secdef[{i}]"),
            Seg::Master(i) => format!("master[{i}]"),
        }
    }
}

/// 필드 하나의 열쇠. 범위는 표 칸 이름(가상 필드)이면 없다.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct FieldKey {
    kind: &'static str,
    cell: bool,
    name: String,
    section: usize,
    path: Vec<Seg>,
    range: Option<(usize, usize)>,
}

impl FieldKey {
    /// 범위를 뺀 자리·이름 — 범위만 바뀐 것을 가린다
    fn place(&self) -> (&'static str, bool, &str, usize, &[Seg]) {
        (self.kind, self.cell, &self.name, self.section, &self.path)
    }

    fn path_text(&self) -> String {
        let mut s = format!("section[{}]", self.section);
        for seg in &self.path {
            s.push('/');
            s.push_str(&seg.text());
        }
        s
    }

    fn describe(&self) -> String {
        let what = if self.kind == "memo" { "메모".to_string() } else if self.cell { "셀 이름 필드".to_string() } else { format!("{} 필드", self.kind) };
        let name = if self.name.is_empty() { String::new() } else { format!(" \"{}\"", self.name.chars().take(40).collect::<String>()) };
        let range = self.range.map(|(a, b)| format!(", 글자 {a}..{b}")).unwrap_or_default();
        format!("{what}{name}({}{range})", self.path_text())
    }
}

/// 문서 전체를 `walk_ref` 와 같은 자리로 걸으며 필드 열쇠를 모은다.
struct Collect<'a> {
    section: usize,
    out: &'a mut Vec<FieldKey>,
    /// 범위 있는 필드 컨트롤 수(가상 필드 뺌) — `walk_ref` 의 수와 견준다
    ranged: usize,
}

impl Collect<'_> {
    fn paras(&mut self, paras: &[Paragraph], path: &mut Vec<Seg>) {
        for (pi, para) in paras.iter().enumerate() {
            path.push(Seg::Para(pi));
            self.para(para, path);
            path.pop();
        }
    }

    fn push(&mut self, kind: &'static str, cell: bool, name: &str, path: &[Seg], range: Option<(usize, usize)>) {
        self.out.push(FieldKey { kind, cell, name: name.to_string(), section: self.section, path: path.to_vec(), range });
    }

    fn para(&mut self, para: &Paragraph, path: &mut Vec<Seg>) {
        for fr in &para.field_ranges {
            if let Some(Control::Field(f)) = para.controls.get(fr.control_idx) {
                self.ranged += 1;
                self.push(f.field_type_str(), false, f.field_name().unwrap_or(""), path, Some((fr.start_char_idx, fr.end_char_idx)));
            }
        }
        // 그 문단에서 같은 종류 가운데 몇 번째
        let mut nth: BTreeMap<&'static str, usize> = BTreeMap::new();
        let mut next = |kind: &'static str| {
            let n = nth.entry(kind).or_default();
            *n += 1;
            *n - 1
        };
        for control in &para.controls {
            match control {
                Control::Table(table) => {
                    path.push(Seg::Table(next("table")));
                    for (ci, cell) in table.cells.iter().enumerate() {
                        path.push(Seg::Cell(ci));
                        if let Some(name) = &cell.field_name {
                            path.push(Seg::Para(0));
                            self.push("clickhere", true, name, path, None);
                            path.pop();
                        }
                        self.paras(&cell.paragraphs, path);
                        path.pop();
                    }
                    self.caption(table.caption.as_ref(), path);
                    path.pop();
                }
                Control::Shape(shape) => {
                    path.push(Seg::Shape(next("shape")));
                    self.shape(shape, path);
                    path.pop();
                }
                Control::Picture(picture) => {
                    path.push(Seg::Picture(next("picture")));
                    self.caption(picture.caption.as_ref(), path);
                    path.pop();
                }
                Control::Header(h) => self.container(Seg::Header(next("header")), &h.paragraphs, path),
                Control::Footer(f) => self.container(Seg::Footer(next("footer")), &f.paragraphs, path),
                Control::Footnote(n) => self.container(Seg::Footnote(next("footnote")), &n.paragraphs, path),
                Control::Endnote(n) => self.container(Seg::Endnote(next("endnote")), &n.paragraphs, path),
                Control::HiddenComment(c) => self.container(Seg::Comment(next("comment")), &c.paragraphs, path),
                Control::Field(f) => self.container(Seg::Memo(next("field")), &f.memo_paragraphs, path),
                Control::SectionDef(def) => {
                    path.push(Seg::SectionDef(next("secdef")));
                    for (mi, master) in def.master_pages.iter().enumerate() {
                        self.container(Seg::Master(mi), &master.paragraphs, path);
                    }
                    path.pop();
                }
                _ => {}
            }
        }
    }

    fn container(&mut self, seg: Seg, paras: &[Paragraph], path: &mut Vec<Seg>) {
        if paras.is_empty() {
            return;
        }
        path.push(seg);
        self.paras(paras, path);
        path.pop();
    }

    fn caption(&mut self, caption: Option<&Caption>, path: &mut Vec<Seg>) {
        if let Some(caption) = caption {
            self.container(Seg::Caption, &caption.paragraphs, path);
        }
    }

    fn drawing(&mut self, drawing: &DrawingObjAttr, path: &mut Vec<Seg>) {
        self.caption(drawing.caption.as_ref(), path);
        if let Some(text_box) = &drawing.text_box {
            self.container(Seg::Text, &text_box.paragraphs, path);
        }
    }

    /// `walk_ref` 의 도형 갈래와 같다
    fn shape(&mut self, shape: &ShapeObject, path: &mut Vec<Seg>) {
        match shape {
            ShapeObject::Group(group) => {
                self.caption(group.caption.as_ref(), path);
                for (i, child) in group.children.iter().enumerate() {
                    path.push(Seg::Child(i));
                    self.shape(child, path);
                    path.pop();
                }
            }
            ShapeObject::Picture(picture) => self.caption(picture.caption.as_ref(), path),
            ShapeObject::Chart(chart) => {
                self.caption(chart.caption.as_ref(), path);
                self.drawing(&chart.drawing, path);
            }
            ShapeObject::Ole(ole) => {
                self.caption(ole.caption.as_ref(), path);
                self.drawing(&ole.drawing, path);
            }
            _ => {
                if let Some(drawing) = shape.drawing() {
                    self.drawing(drawing, path);
                }
            }
        }
    }
}

/// 범위 있는 필드 컨트롤 수 — 모델의 `walk_ref` 가 도는 모든 문단에서
fn ranged_total(doc: &Document) -> usize {
    let mut n = 0;
    for section in &doc.sections {
        let _ = walk_ref(&section.paragraphs, &crate::storage::Unbounded, |node| {
            if let RefNode::Paragraph(p) = node {
                n += p.field_ranges.iter().filter(|r| matches!(p.controls.get(r.control_idx), Some(Control::Field(_)))).count();
            }
            Ok(())
        });
    }
    n
}

/// 문서의 필드 열쇠(정렬됨)와 끝내 모으지 못한 범위 있는 필드 수.
pub(crate) fn collect(doc: &Document) -> (Vec<FieldKey>, usize) {
    let mut keys = Vec::new();
    let mut ranged = 0;
    for (si, section) in doc.sections.iter().enumerate() {
        let mut walker = Collect { section: si, out: &mut keys, ranged: 0 };
        walker.paras(&section.paragraphs, &mut Vec::new());
        ranged += walker.ranged;
    }
    keys.sort();
    (keys, ranged_total(doc).saturating_sub(ranged))
}

/// 문서의 필드 열쇠(정렬됨).
pub(crate) fn field_keys(core: &DocumentCore) -> Vec<FieldKey> {
    collect(&core.document).0
}

/// 가벼운 다시 읽기: 파싱 + 미기입 누름틀 안내문 지우기(문서 열기가 하는 정규화 가운데 필드 범위를 바꾸는 것)만.
fn light_reread(bytes: &[u8], password: Option<&[u8]>) -> Option<DocumentCore> {
    let parsed = crate::parser::parse_document_for_core(bytes, password).ok()?;
    let mut core = DocumentCore::new_empty();
    core.document = parsed.document;
    DocumentCore::clear_initial_field_texts(&mut core.document);
    Some(core)
}

fn full_reread(bytes: &[u8], password: Option<&[u8]>) -> Option<DocumentCore> {
    match password {
        Some(pw) => DocumentCore::from_bytes_with_password(bytes, pw).ok(),
        None => DocumentCore::from_bytes(bytes).ok(),
    }
}

/// 보고할 차이를 정한다: 가벼운 목록이 같으면 끝, 다르면(또는 읽지 못하면) 전체 목록으로 다시 보고 그것도 다를 때만.
/// `full` 은 가벼운 목록이 어긋날 때만 부른다. 전체로도 읽지 못하면 `None` 목록으로 "다시 읽지 못함"을 알린다.
pub(crate) fn decide(memory: &[FieldKey], light: Option<Vec<FieldKey>>, full: impl FnOnce() -> Option<Vec<FieldKey>>) -> Option<Option<Vec<FieldKey>>> {
    if light.as_deref() == Some(memory) {
        return None;
    }
    match full() {
        Some(keys) if keys == memory => None,
        other => Some(other),
    }
}

/// 메모리 목록과 저장본 목록의 차이를 P2 보고 항목으로.
pub(crate) fn changes(memory: &[FieldKey], saved: &[FieldKey]) -> Vec<Value> {
    type Place<'a> = (&'static str, bool, &'a str, usize, &'a [Seg]);
    let mut groups: BTreeMap<Place, (Vec<&FieldKey>, Vec<&FieldKey>)> = BTreeMap::new();
    for k in memory {
        groups.entry(k.place()).or_default().0.push(k);
    }
    for k in saved {
        groups.entry(k.place()).or_default().1.push(k);
    }
    let mut out = Vec::new();
    for (_, (mut mem, mut sav)) in groups {
        // 같은 범위끼리 지운다(둘 다 정렬되어 있다)
        mem.retain(|m| match sav.iter().position(|s| s.range == m.range) {
            Some(i) => {
                sav.remove(i);
                false
            }
            None => true,
        });
        let paired = mem.len().min(sav.len());
        for (m, s) in mem.iter().zip(sav.iter()).take(paired) {
            let span = |r: Option<(usize, usize)>| r.map(|(a, b)| format!("{a}..{b}")).unwrap_or_else(|| "-".into());
            out.push(entry(m, "rangeChanged", format!("저장하면 {} 의 범위가 {} → {} 로 바뀜", m.describe(), span(m.range), span(s.range))));
        }
        for m in mem.iter().skip(paired) {
            out.push(entry(m, "missingAfterSave", format!("저장하면 {} 가 사라짐", m.describe())));
        }
        for s in sav.iter().skip(paired) {
            out.push(entry(s, "addedOnSave", format!("저장하면 없던 {} 가 생김", s.describe())));
        }
    }
    out
}

fn entry(k: &FieldKey, reason: &str, text: String) -> Value {
    json!({
        "code": "fieldListChanged",
        "subject": if k.kind == "memo" { "memo" } else { "field" },
        "path": k.path_text(),
        "reason": reason,
        "text": text,
    })
}

/// 대조 결과: P2 에 더할 항목과, 끝내 모으지 못한 범위 있는 필드 수(메모리 문서 기준).
#[derive(Debug, Default)]
pub(crate) struct Outcome {
    pub(crate) entries: Vec<Value>,
    pub(crate) uncovered: usize,
}

/// 저장본 바이트를 메모리 문서와 견준다. 메모리에 모을 필드가 없으면 다시 읽지 않는다.
pub(crate) fn check_saved(memory: &DocumentCore, bytes: &[u8], password: Option<&[u8]>) -> Outcome {
    let (mem, uncovered) = collect(&memory.document);
    if mem.is_empty() {
        return Outcome { entries: Vec::new(), uncovered };
    }
    let light = light_reread(bytes, password).map(|c| field_keys(&c));
    let entries = match decide(&mem, light, || full_reread(bytes, password).map(|c| field_keys(&c))) {
        None => Vec::new(),
        Some(Some(saved)) => changes(&mem, &saved),
        Some(None) => vec![json!({
            "code": "fieldListChanged",
            "subject": "field",
            "path": "",
            "reason": "unreadableAfterSave",
            "text": format!("저장본을 다시 읽지 못해 필드 {}개를 견주지 못함", mem.len()),
        })],
    };
    Outcome { entries, uncovered }
}

/// 이미 다시 읽은 문서(왕복 점검의 첫 저장 읽기)와 견준다 — 더 읽지 않는다.
pub(crate) fn check_reread(memory: &DocumentCore, saved: &DocumentCore) -> Outcome {
    let (mem, uncovered) = collect(&memory.document);
    if mem.is_empty() {
        return Outcome { entries: Vec::new(), uncovered };
    }
    let saved = field_keys(saved);
    let entries = if saved == mem { Vec::new() } else { changes(&mem, &saved) };
    Outcome { entries, uncovered }
}

/// P2 요약(`{count, losses, known}`)에 항목을 더하고, 끝내 모으지 못한 자리가 있으면 `fieldCheck: {partial, uncovered}` 를 남긴다.
pub(crate) fn add_to_summary(summary: &mut Value, outcome: Outcome) {
    if outcome.uncovered > 0 {
        summary["fieldCheck"] = json!({ "partial": true, "uncovered": outcome.uncovered });
    }
    if outcome.entries.is_empty() {
        return;
    }
    if let Some(losses) = summary["losses"].as_array_mut() {
        losses.extend(outcome.entries);
        let n = losses.len();
        summary["count"] = json!(n);
    }
}

#[cfg(test)]
#[path = "field_check_tests.rs"]
mod tests;
