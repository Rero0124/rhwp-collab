//! 10단계 R11: 저장 결과의 필드·메모 목록 대조.
//!
//! rhwp 의 내용 손실 보고(P2)는 저장기가 스스로 아는 잃음만 낸다. 편집 중 메모리 문단의 원시 위치가 필드 범위와 어긋나면
//! (업스트림 #9630 의 ②·③ — 패치 0001 은 ① 만 고침) 저장 결과에서 필드가 사라지거나 범위가 바뀌는데, 저장기는 그것을 모른다.
//! 그래서 정본이 저장본·내려받기를 쓸 때 "메모리의 필드·메모 목록 = 내보낸 바이트를 다시 읽은 목록"인지 견주고, 다르면 P2 보고에
//! `fieldListChanged` 항목을 더한다(`COLLAB_CONTENT_LOSS=block` 이면 막힘, warn 이면 머리·끝점).
//!
//! - 목록: 편집기의 필드 목록(`collect_all_fields` — 본문·표 칸·글상자의 필드, 메모 필드 포함)의 종류·셀 필드 여부·이름·자리·범위.
//!   자리의 컨트롤 번호는 "그 문단의 몇 번째 표·글상자"로 센다 — 저장이 앞의 다른 컨트롤(겹친 쪽 번호 위치 따위)을 줄이면 번호가
//!   밀려 같은 필드가 옮겨진 것처럼 보이기 때문이다. 머리말·꼬리말·각주 안 필드는 이 목록에 없어 견주지 못한다(README 한계).
//! - 다시 읽기: 먼저 가볍게(파싱 + 미기입 누름틀 안내문 지우기만 — 필드 범위를 바꾸는 정규화는 이것뿐이다) 읽고, 어긋날 때만
//!   문서 열기 전체(`DocumentCore::from_bytes`)로 한 번 더 읽어 둘 다 어긋날 때만 보고한다. 보통 길은 가볍고(쪽 나누기·조판을
//!   하지 않는다), 업스트림이 필드 범위를 바꾸는 정규화를 더해도 거짓 막힘이 생기지 않는다.
//! - 메모리 목록이 비면 다시 읽지 않는다(필드 없는 문서는 비용이 없다).
use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::document_core::queries::field_query::NestedEntry;
use crate::document_core::DocumentCore;
use crate::model::control::Control;
use crate::model::paragraph::Paragraph;

/// 자리의 한 단계: (표=0·글상자=1, 그 문단에서 같은 종류 가운데 몇 번째, 칸 번호(글상자는 0), 안 문단 번호)
type Step = (u8, usize, usize, usize);

/// 필드 하나의 열쇠. 범위는 셀 자체의 이름(가상 필드)이면 없다.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct FieldKey {
    kind: &'static str,
    cell: bool,
    name: String,
    section: usize,
    para: usize,
    path: Vec<Step>,
    range: Option<(usize, usize)>,
}

impl FieldKey {
    /// 범위를 뺀 자리·이름 — 범위만 바뀐 것을 가린다
    fn place(&self) -> (&'static str, bool, &str, usize, usize, &[Step]) {
        (self.kind, self.cell, &self.name, self.section, self.para, &self.path)
    }

    fn path_text(&self) -> String {
        let mut s = format!("section[{}]/para[{}]", self.section, self.para);
        for (kind, nth, cell, para) in &self.path {
            if *kind == 0 {
                s.push_str(&format!("/table[{nth}]/cell[{cell}]/para[{para}]"));
            } else {
                s.push_str(&format!("/textbox[{nth}]/para[{para}]"));
            }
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

/// 그 문단에서 `index` 번째 컨트롤이 같은 종류(표·글상자) 가운데 몇 번째인가
fn nth_of_kind(para: &Paragraph, index: usize, table: bool) -> usize {
    para.controls[..index.min(para.controls.len())]
        .iter()
        .filter(|c| if table { matches!(c, Control::Table(_)) } else { matches!(c, Control::Shape(_)) })
        .count()
}

/// 편집기의 필드 목록을 열쇠로(정렬됨). 자리를 따라가며 컨트롤 번호를 같은 종류 순번으로 바꾼다.
pub(crate) fn field_keys(core: &DocumentCore) -> Vec<FieldKey> {
    let doc = &core.document;
    let mut keys = Vec::new();
    for info in core.collect_all_fields() {
        let loc = &info.location;
        let Some(mut para) = doc.sections.get(loc.section_index).and_then(|s| s.paragraphs.get(loc.para_index)) else { continue };
        let mut path = Vec::with_capacity(loc.nested_path.len());
        let mut ok = true;
        for entry in &loc.nested_path {
            let next = match entry {
                NestedEntry::TableCell { control_index, cell_index, para_index } => match para.controls.get(*control_index) {
                    Some(Control::Table(table)) => {
                        path.push((0, nth_of_kind(para, *control_index, true), *cell_index, *para_index));
                        table.cells.get(*cell_index).and_then(|c| c.paragraphs.get(*para_index))
                    }
                    _ => None,
                },
                NestedEntry::TextBox { control_index, para_index } => match para.controls.get(*control_index) {
                    Some(Control::Shape(shape)) => {
                        path.push((1, nth_of_kind(para, *control_index, false), 0, *para_index));
                        shape.drawing().and_then(|d| d.text_box.as_ref()).and_then(|t| t.paragraphs.get(*para_index))
                    }
                    _ => None,
                },
            };
            match next {
                Some(p) => para = p,
                None => {
                    ok = false;
                    break;
                }
            }
        }
        if !ok {
            continue;
        }
        let cell = info.field.ctrl_id == 0;
        let range = if cell { None } else { para.field_ranges.get(info.field_range_index).map(|r| (r.start_char_idx, r.end_char_idx)) };
        keys.push(FieldKey {
            kind: info.field.field_type_str(),
            cell,
            name: info.field.field_name().unwrap_or("").to_string(),
            section: loc.section_index,
            para: loc.para_index,
            path,
            range,
        });
    }
    keys.sort();
    keys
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
    type Place<'a> = (&'static str, bool, &'a str, usize, usize, &'a [Step]);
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

/// 저장본 바이트를 메모리 문서와 견준 P2 항목. 메모리에 필드가 없으면 다시 읽지 않는다.
pub(crate) fn check_saved(memory: &DocumentCore, bytes: &[u8], password: Option<&[u8]>) -> Vec<Value> {
    let mem = field_keys(memory);
    if mem.is_empty() {
        return Vec::new();
    }
    let light = light_reread(bytes, password).map(|c| field_keys(&c));
    match decide(&mem, light, || full_reread(bytes, password).map(|c| field_keys(&c))) {
        None => Vec::new(),
        Some(Some(saved)) => changes(&mem, &saved),
        Some(None) => vec![json!({
            "code": "fieldListChanged",
            "subject": "field",
            "path": "",
            "reason": "unreadableAfterSave",
            "text": format!("저장본을 다시 읽지 못해 필드 {}개를 견주지 못함", mem.len()),
        })],
    }
}

/// 이미 다시 읽은 문서(왕복 점검의 첫 저장 읽기)와 견준 P2 항목 — 더 읽지 않는다.
pub(crate) fn check_reread(memory: &DocumentCore, saved: &DocumentCore) -> Vec<Value> {
    let mem = field_keys(memory);
    if mem.is_empty() {
        return Vec::new();
    }
    let saved = field_keys(saved);
    if saved == mem {
        Vec::new()
    } else {
        changes(&mem, &saved)
    }
}

/// P2 요약(`{count, losses, known}`)에 항목을 더한다.
pub(crate) fn add_to_summary(summary: &mut Value, extra: Vec<Value>) {
    if extra.is_empty() {
        return;
    }
    if let Some(losses) = summary["losses"].as_array_mut() {
        losses.extend(extra);
        let n = losses.len();
        summary["count"] = json!(n);
    }
}

#[cfg(test)]
#[path = "field_check_tests.rs"]
mod tests;
