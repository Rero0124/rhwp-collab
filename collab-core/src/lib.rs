//! cc-rhwp 공동편집 코어 보조 (`CollabCore`) — 2단계 (docs/collab-stage2.md §2, §5).
//!
//! `HwpDocument`(WASM 바인딩)와 실제 `DocumentCore` 사이에 끼운다.
//!
//! ```text
//! HwpDocument ──Deref──▶ CollabCore ──Deref──▶ DocumentCore
//! ```
//!
//! 2단계에서 **기록은 JS 의 기록 훅(WASM export 경계)이 한다.** 이 타입은 기록하지 않고(1단계의 가로채기·
//! outbox·복원 desync 는 은퇴), 엔진이 쓰는 보조 기능만 둔다:
//!
//! - 자체 스냅샷 저장소 — 업스트림 `snapshot_store` 는 studio undo 예산과 공유하므로 쓰지 않는다.
//! - 결과 적재·내보내기 (`state` 기록)
//! - 텍스트 연산 메타데이터 실측과 기록 시 불변식 (`measure`)
//! - 숨은 입력 `active_field` 읽기·맞추기 (`ctx.activeField`)
//! - 논리↔텍스트 오프셋 변환
//! - 문서 지문 (`digest`)
//! - 보정 함수 (`ot`, 문서를 보지 않는 순수 함수)
//!
//! 이 파일은 업스트림 rhwp 크레이트 안에 `#[path]` 로 포함된다 (`patches/rhwp/0001`). 크레이트 내부
//! 모듈이라 `pub(crate)` 필드·메서드를 쓸 수 있다.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::{Deref, DerefMut};

use serde_json::{json, Value};

use crate::document_core::{ActiveFieldInfo, DocumentCore};
use crate::error::HwpError;
use crate::model::document::Document;
use crate::model::raw_provenance::{bytes_digest, doc_info_model_digest, section_model_digest};
use crate::renderer::render_normalization::RenderPath;

#[path = "ot.rs"]
pub mod ot;
// 5단계 D4: 좁은 권한(form·comment) 편집의 결과 판정·누름틀 범위 판정
mod confine;
// 6단계 결과 다시 쓰기 강화: 모델 안 날 바이트 자리(규약 §8.1)
mod rewrite_raw;
// 8단계 E2-b 뒤: 범위 확인의 범위 밖 문단을 정본 E 에서 받는다(남은 거절 46건)
mod range_adopt;
// 9단계 P1: 방 열 때 올린 원본과 첫 저장을 구조 단위로 견준다
mod source_check;
// 9단계 Q12: 문서 전역 번호(필드 id·개체 instance id·BinData 번호)의 겹침 — 무작위 동시 편집 시험이 끝 문서를 본다
#[path = "id_audit.rs"]
mod id_audit;
// 10단계 R11: 저장 결과의 필드·메모 목록이 메모리와 같은가 — 다르면 P2 보고에 `fieldListChanged`
#[path = "field_check.rs"]
mod field_check;

#[cfg(feature = "wasm-api")]
#[path = "wasm.rs"]
mod wasm;

// ── 메모 시각 고정 (5단계 D4 후속: 메모 함수를 op 로) ─────────────────────────────
//
// 메모를 만들 때 업스트림이 지금 UTC 시각(FILETIME)을 메모 명령에 박는다(`model/memo_time.rs`) — 같은 호출을 다른
// 때 재생하면 다른 문서가 된다. 기록 쪽은 시각 T 를 정해 고정한 채 부르고 `ctx.memoTime = T` 로 남기며, 재생 쪽은 같은
// T 로 고정한 채 부른다. 업스트림 `memo_time::now()` 는 고정값이 있으면 그 값을 쓴다(0001 의 한 줄).

thread_local! {
    static MEMO_TIME: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

/// 지금 고정된 메모 시각(FILETIME 틱). 업스트림 `memo_time::now()` 가 부른다.
pub fn pinned_memo_time() -> Option<u64> {
    MEMO_TIME.with(std::cell::Cell::get)
}

/// 메모 시각을 고정하는 동안 살아 있는 가드. 버리면(패닉으로 풀릴 때도) 이전 값으로 돌아간다.
pub struct MemoTimePin(Option<u64>);

impl MemoTimePin {
    pub fn new(ticks: u64) -> Self {
        Self(MEMO_TIME.with(|c| c.replace(Some(ticks))))
    }
}

impl Drop for MemoTimePin {
    fn drop(&mut self) {
        MEMO_TIME.with(|c| c.set(self.0));
    }
}

/// 고정값을 바꾸고 이전 값을 돌려준다(JS 경계용 — 호출하는 쪽이 `finally` 에서 이전 값으로 되돌린다).
pub fn set_pinned_memo_time(ticks: Option<u64>) -> Option<u64> {
    MEMO_TIME.with(|c| c.replace(ticks))
}

/// 지금 시각(FILETIME 틱) — 고정돼 있으면 그 값. 기록 쪽이 고정할 T 를 정할 때 쓴다.
pub fn memo_time_now() -> u64 {
    crate::model::memo_time::now()
}

// ── 8단계 E2-b (2′): 공동편집 안에서는 rhwp 관리 구역(관리 줄 캐시)을 쓰지 않는다 ─────────────────────────

std::thread_local! {
    /// 이 스레드(공동편집 엔진)에서 rhwp 관리 구역을 끄는가. wasm 빌드(브라우저 studio·서버 정본 워커·Node 시험 — 모두 공동편집
    /// 빌드)는 처음부터 켜져 첫 렌더부터 관리 구역이 없다. 네이티브는 꺼져 있다(업스트림 동작 — 시험이 고른다).
    static MANAGED_LINE_CACHE_OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(cfg!(target_arch = "wasm32")) };
}

/// 업스트림 `owns_section_line_cache` 가 부른다(패치 0001 의 조건 한 줄).
///
/// `/RhwpLineSegTags` 표지가 인증한 구역은 rhwp 관리 구역이 되어, 업스트림이 그 구역 표 칸의 줄을 게으르게 다시 잰다 — 다시 열 때
/// (렌더 `owned_cell_with_current_metrics`), 내보낼 때(`managed_line_cache_updates`), 첫 칸 편집 때
/// (`materialize_managed_cell_metrics_for_edit` — 모델에 박는다). 셋 다 `owns_section_line_cache` 하나로만 켜지고, 마지막 것은 그
/// 구역의 원본 바이트가 남아 있을 때만 해서 같은 두 편집도 적용 순서에 따라 모델이 갈린다(참여자마다 순서가 다르다). 공동편집에서는
/// 이 하나를 꺼 셋을 함께 끈다. 표지 자체(파서가 그 구역의 줄 tag bit 31 을 rhwp 합성 줄로 읽게 하는 뜻)는 그대로 둔다 — 바이트에서
/// 떼면 rhwp 합성 줄이 한/글 저장 줄로 읽혀 조판이 바뀐다(80168_regulatory_analysis 157 → 156쪽, §기록 E2-b).
pub fn managed_line_cache_off() -> bool {
    MANAGED_LINE_CACHE_OFF.with(std::cell::Cell::get)
}

/// [`managed_line_cache_off`] 를 이 스레드에서 바꾼다(네이티브 시험이 공동편집 엔진을 흉내 낼 때). 되돌릴 값을 돌려준다.
pub fn set_managed_line_cache_off(off: bool) -> bool {
    MANAGED_LINE_CACHE_OFF.with(|c| c.replace(off))
}

/// gzip 머리 (RFC 1952)
const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
/// 결과 풀기 상한 — 압축 폭탄으로 메모리를 다 쓰지 않게 한다.
const MAX_STATE_BYTES: u64 = 512 * 1024 * 1024;

/// 결과 바이트를 전송용으로 감싼다(gzip, 빠른 수준 — HWP·HWPX 는 이미 대부분 압축돼 있다).
pub fn pack_state(raw: &[u8]) -> Result<Vec<u8>, HwpError> {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::with_capacity(raw.len() / 2 + 64), flate2::Compression::fast());
    enc.write_all(raw).map_err(|e| HwpError::RenderError(format!("결과 압축 실패: {e}")))?;
    enc.finish().map_err(|e| HwpError::RenderError(format!("결과 압축 실패: {e}")))
}

/// 원본 레코드 묶음의 내용 열쇠(태그·수준·길이·바이트) — 6단계 S1 의 "같은 내용" 비교.
fn raw_records_key(records: &[crate::model::document::RawRecord]) -> Vec<u8> {
    let mut key = Vec::with_capacity(records.iter().map(|r| 8 + r.data.len()).sum());
    for r in records {
        key.extend_from_slice(&r.tag_id.to_le_bytes());
        key.extend_from_slice(&r.level.to_le_bytes());
        key.extend_from_slice(&(r.data.len() as u32).to_le_bytes());
        key.extend_from_slice(&r.data);
    }
    key
}

/// 열쇠마다 남은 개수 — 같은 내용이 둘이면 둘까지만 받아들인다.
fn take_known(known: &mut HashMap<Vec<u8>, usize>, key: &[u8]) -> bool {
    match known.get_mut(key) {
        Some(n) if *n > 0 => {
            *n -= 1;
            true
        }
        _ => false,
    }
}

/// 6단계 S1 결정 (C): DocInfo 의 모르는 레코드(`extra_records` — 파서가 해석하지 않아 날 바이트로 들고 있는 레코드) 중
/// 정본에 같은 내용으로 없는 것을 버린다. 정상 기능 중 여기에 새 내용을 만드는 것은 메모 모양(`setMemoShape`, 연산 —
/// 정본이 state 보다 먼저 적용한다)뿐이고, 배포용 문서 풀기(`convertToEditable`)는 빼기만 한다. 메모 모양을 버렸으면
/// ID_MAPPINGS 의 메모 모양 수를 남은 레코드 수로 맞춘다. 버린 것이 있으면 true.
fn keep_known_doc_info_records(doc: &mut Document, canon: &Document) -> bool {
    use crate::parser::tags::HWPTAG_MEMO_SHAPE;
    let mut known: HashMap<Vec<u8>, usize> = HashMap::new();
    for r in &canon.doc_info.extra_records {
        *known.entry(raw_records_key(std::slice::from_ref(r))).or_default() += 1;
    }
    let memo_shapes = |records: &[crate::model::document::RawRecord]| records.iter().filter(|r| r.tag_id == HWPTAG_MEMO_SHAPE).count();
    let (before, memo_before) = (doc.doc_info.extra_records.len(), memo_shapes(&doc.doc_info.extra_records));
    doc.doc_info.extra_records.retain(|r| take_known(&mut known, &raw_records_key(std::slice::from_ref(r))));
    if doc.doc_info.extra_records.len() == before {
        return false;
    }
    let memo_after = memo_shapes(&doc.doc_info.extra_records);
    if memo_after != memo_before {
        doc.doc_info.memo_shape_count = memo_after as u32;
    }
    doc.doc_info.raw_stream = None;
    doc.doc_info.raw_provenance = None;
    true
}

/// 6단계 S1 결정 (C): 구역 끝 목록(`trailing_lists` — 마지막 문단 뒤의 메모 목록·확장 바탕쪽 목록·모르는 목록을 날
/// 레코드로 들고 있다)의 묶음 중 정본 문서 어디에도 같은 내용으로 없는 것을 버린다(구역을 합치거나 나눠 자리가 옮겨도
/// 받아들이게 문서 전체에서 찾는다).
///
/// 정상 기능이 여기에 새 내용을 만드는 길은 저장기뿐이다 — 메모를 고치면 메모 목록을, 원본 바탕쪽 목록이 없는 구역은
/// 확장 바탕쪽 목록을 모델에서 써서, 그 바이트를 다시 읽으면 끝 목록이 된다. 그래서 버려도 모델에서 다시 쓰게 한다:
/// - 메모 묶음을 버리면 그 끝 목록의 메모 봉인을 푼다 → 저장기가 원본 메모 묶음을 쓰지 않고 모델(메모 본문)에서 다시 쓴다.
/// - 바탕쪽 묶음을 하나라도 버리면 그 구역의 원본 바탕쪽 묶음을 **모두** 버린다 → 모델이 확장 바탕쪽을 모두 쓴다
///   (일부만 남기면 저장기가 남은 원본만 쓰고 모델의 나머지를 잃는다). 업스트림 바탕쪽 편집과 같은 방식으로, 봉인이
///   맞았으면 버린 뒤의 투영으로 다시 봉인한다.
/// - 그 밖의 모르는 목록은 그냥 버린다(모델에 없다).
///
/// 버린 것이 있으면 true.
fn keep_known_section_tails(doc: &mut Document, canon: &Document) -> bool {
    let mut known: HashMap<Vec<u8>, usize> = HashMap::new();
    for tail in canon.sections.iter().filter_map(|s| s.trailing_lists.as_ref()) {
        for (_, group) in tail.record_groups() {
            *known.entry(raw_records_key(group)).or_default() += 1;
        }
    }
    let sealed = crate::model::section_tail::validate_preservation(doc).is_ok();
    let mut changed = false;
    for section in &mut doc.sections {
        let Some(tail) = section.trailing_lists.as_mut() else { continue };
        let masters = tail.master_list_mask();
        let mut keep = Vec::with_capacity(tail.records.len());
        let (mut memo_dropped, mut master_dropped) = (false, false);
        for (memo, group) in tail.record_groups() {
            let ok = take_known(&mut known, &raw_records_key(group));
            if !ok {
                if memo {
                    memo_dropped = true;
                } else if masters[keep.len()] {
                    master_dropped = true;
                }
            }
            keep.extend(std::iter::repeat_n(ok, group.len()));
        }
        if master_dropped {
            for (k, master) in keep.iter_mut().zip(&masters) {
                *k &= !master;
            }
        }
        if keep.iter().all(|k| *k) {
            continue;
        }
        changed = true;
        let mut flags = keep.into_iter();
        tail.records.retain(|_| flags.next().unwrap_or(false));
        if memo_dropped {
            tail.memo_seal = None;
        }
        if tail.records.is_empty() {
            section.trailing_lists = None;
        }
        section.raw_stream = None;
        section.raw_provenance = None;
    }
    if changed && sealed {
        doc.seal_section_tail_provenance();
    }
    changed
}

/// 6단계 S2: 원본 바이트 캐시를 모두 버린다 — 저장기가 모든 부분을 모델에서 쓴다(편집했을 때와 같다).
fn strip_raw_caches(doc: &mut Document) {
    for section in &mut doc.sections {
        section.raw_stream = None;
        section.raw_provenance = None;
    }
    let info = &mut doc.doc_info;
    info.raw_stream = None;
    info.raw_provenance = None;
    for font in info.font_faces.iter_mut().flatten() {
        font.raw_data = None;
    }
    for x in &mut info.border_fills {
        x.raw_data = None;
    }
    for x in &mut info.char_shapes {
        x.raw_data = None;
    }
    for x in &mut info.tab_defs {
        x.raw_data = None;
    }
    for x in &mut info.numberings {
        x.raw_data = None;
    }
    for x in &mut info.bullets {
        x.raw_data = None;
    }
    for x in &mut info.para_shapes {
        x.raw_data = None;
    }
    for x in &mut info.styles {
        x.raw_data = None;
    }
    doc.doc_properties.raw_data = None;
}

/// 6단계 S2: 스트림(DocInfo·구역 순번)마다 레코드 태그 멀티셋에서 사라진 레코드 수와 태그별 요약.
fn lost_records(before: &Document, after: &Document) -> (usize, String) {
    use crate::parser::record::Record;
    let tags = |raw: Option<&Vec<u8>>| -> Option<std::collections::BTreeMap<u16, usize>> {
        let mut m = std::collections::BTreeMap::new();
        for r in Record::read_all(raw?).ok()? {
            *m.entry(r.tag_id).or_default() += 1;
        }
        Some(m)
    };
    let mut by_tag: std::collections::BTreeMap<u16, usize> = std::collections::BTreeMap::new();
    let mut pairs = vec![(before.doc_info.raw_stream.as_ref(), after.doc_info.raw_stream.as_ref())];
    pairs.extend(before.sections.iter().zip(&after.sections).map(|(a, b)| (a.raw_stream.as_ref(), b.raw_stream.as_ref())));
    for (a, b) in pairs {
        let (Some(a), Some(b)) = (tags(a), tags(b)) else { continue };
        for (tag, n) in a {
            let have = b.get(&tag).copied().unwrap_or(0);
            if n > have {
                *by_tag.entry(tag).or_default() += n - have;
            }
        }
    }
    let total = by_tag.values().sum();
    let name = |tag: u16| match crate::parser::tags::tag_name(tag) {
        "UNKNOWN" | "" => format!("0x{tag:03x}"),
        n => n.to_string(),
    };
    (total, summarize(by_tag.iter().map(|(t, n)| format!("{}×{n}", name(*t))), 6))
}

/// 9단계 P2: rhwp 가 곁 자료(`META-INF/rhwp-*`·`/Rhwp*`)로 왕복 보존하는 것을 알리는 보고인가 — 잃음이 아니다. 업스트림은
/// 표의 잠재 행 격자·글상자 텍스트 클립·정밀 문자 획·셀 테두리 그림 소유를 `metadataReduced`·`unsupportedByOutputFormat`
/// 으로, 설명에 "rhwp 왕복 보존"(한컴에는 그 표현이 없다는 뜻)을 달아 낸다. 업스트림이 낱말을 바꾸면 시험
/// `content_loss_summary_skips_reports_of_what_rhwp_keeps_in_its_sidecars` 가 알린다.
fn rhwp_preserved(loss: &crate::serializer::content_loss::ContentLoss) -> bool {
    use crate::serializer::content_loss::{ContentLossCode, ContentLossReason};
    matches!(loss.code, ContentLossCode::MetadataReduced)
        && matches!(loss.reason, ContentLossReason::UnsupportedByOutputFormat)
        && loss.path.contains("rhwp 왕복 보존")
}

/// 9단계 P2: 손실 보고를 서버에 실을 모양으로 — `{count, losses: [{code, subject, path, reason, resourceId?, text}], known}`.
/// `known` 은 뺀 rhwp 왕복 보존 보고의 수, `text` 는 업스트림의 사람 말.
pub(crate) fn content_loss_summary(report: &crate::serializer::content_loss::ContentLossReport) -> Value {
    let (known, lost): (Vec<_>, Vec<_>) = report.losses().iter().partition(|l| rhwp_preserved(l));
    let losses: Vec<Value> = lost
        .iter()
        .map(|l| {
            let mut v = serde_json::to_value(l).unwrap_or(Value::Null);
            v["text"] = json!(l.to_string());
            v
        })
        .collect();
    json!({ "count": losses.len(), "losses": losses, "known": known.len() })
}

/// 손실 보고 → 왕복 점검 `lost` 항목 `{kind: "export", count, detail}`(잃음이 없으면 None)
fn content_loss_entry(summary: &Value) -> Option<Value> {
    let losses = summary["losses"].as_array().filter(|l| !l.is_empty())?;
    let detail = summarize(losses.iter().map(|l| l["text"].as_str().unwrap_or("").to_string()), 3);
    Some(json!({ "kind": "export", "count": losses.len(), "detail": detail }))
}

/// 앞의 `max` 개를 "; " 로 잇고, 남으면 "외 N" 을 붙인다.
fn summarize(items: impl Iterator<Item = String>, max: usize) -> String {
    let all: Vec<String> = items.collect();
    let mut s = all.iter().take(max).cloned().collect::<Vec<_>>().join("; ");
    if all.len() > max {
        s.push_str(&format!(" 외 {}", all.len() - max));
    }
    s
}

/// 7단계 B: 왕복 점검이 읽은 두 문서 — [`CollabCore::layout_check`] 가 다시 읽지 않고 쓴다.
struct RoundtripDocs {
    /// 그때의 저장본(문서가 그 뒤 바뀌었는지 견준다)
    orig: Vec<u8>,
    /// 저장본을 읽어 원본 바이트 캐시를 버린 문서
    a: DocumentCore,
    /// `a` 를 모델에서만 써서 다시 읽은 문서
    b: DocumentCore,
}

/// 7단계 B: 배치 점검의 판정(업스트림 render-diff 게이트와 같다 — 쪽 수 다름, TextRun ±1 이 아닌 구조 어긋남, 1px 초과 변위).
/// 통과면 None.
fn layout_verdict(diff: &crate::diagnostics::render_geom_diff::DocGeomDiff) -> Option<Value> {
    const MAX_DISP_PX: f64 = 1.0;
    let hard_struct = |p: &&crate::diagnostics::render_geom_diff::PageGeomDiff| p.structure_mismatch && !p.struct_textrun_pm1;
    let bad: Vec<_> = diff.pages.iter().filter(|p| p.max_disp > MAX_DISP_PX || hard_struct(p)).collect();
    let page_mismatch = diff.page_count_mismatch();
    if !page_mismatch && bad.is_empty() {
        return None;
    }
    let worst = diff.pages.iter().max_by(|x, y| x.max_disp.total_cmp(&y.max_disp));
    let max_disp = (diff.max_disp * 100.0).round() / 100.0;
    let mut detail = Vec::new();
    if page_mismatch {
        detail.push(format!("쪽 수 {} → {}", diff.page_count_a, diff.page_count_b));
    }
    if diff.max_disp > MAX_DISP_PX {
        let at = worst.map(|p| p.page + 1).unwrap_or(0);
        let node = worst.and_then(|p| p.top_deltas.first()).map(|d| format!(", {}", d.path)).unwrap_or_default();
        detail.push(format!("최대 {max_disp}px({at}쪽{node})"));
    }
    let structs = diff.pages.iter().filter(hard_struct).count();
    if structs > 0 {
        detail.push(format!("구조 다름 {structs}쪽"));
    }
    Some(json!({
        "kind": "layout",
        "count": bad.len().max(usize::from(page_mismatch)),
        "detail": detail.join("; "),
        "pages": [diff.page_count_a, diff.page_count_b],
        "maxDisp": max_disp,
        "worstPage": worst.map(|p| p.page + 1),
    }))
}

/// 6단계 S2: 내용(압축을 푼 뒤)이 빈 BinData 는 잃을 것이 없다 — 원본 쪽 지문에서 그 열쇠만 지운다. 열쇠는 업스트림
/// `hwp5_roundtrip_batch::bindata_fingerprint` 와 같은 방식(`DefaultHasher` 에 내용 바이트 — `Vec<u8>` 과 `[u8]` 의 해시는
/// 같다)으로 센다. 업스트림이 해시 방식을 바꾸면 빈 항목이 다시 경고로 드러난다(조용히 놓치는 쪽이 아니다).
/// 예: HWP3 파서가 연결 그림 자리에 채워 둔 빈 항목(id 0)을 HWP5 저장기가 쓴 `BIN0000.` 스트림(hwp3-sample10) — 그 저장본을
/// 다시 읽으면 아무 레코드도 가리키지 않아 사라진다.
fn drop_empty_bindata(fingerprint: &mut std::collections::BTreeMap<u64, usize>) {
    fingerprint.remove(&bytes_hash(&[]));
}

fn bytes_hash(bytes: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

/// gzip 이면 풀고, 아니면(HWP·HWPX 원본) 그대로 돌려준다.
pub fn unpack_state(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, HwpError> {
    use std::io::Read;
    if !bytes.starts_with(&GZIP_MAGIC) {
        return Ok(std::borrow::Cow::Borrowed(bytes));
    }
    let mut out = Vec::with_capacity(bytes.len() * 2);
    flate2::read::GzDecoder::new(bytes)
        .take(MAX_STATE_BYTES + 1)
        .read_to_end(&mut out)
        .map_err(|e| HwpError::InvalidFile(format!("결과 압축 풀기 실패: {e}")))?;
    if out.len() as u64 > MAX_STATE_BYTES {
        return Err(HwpError::InvalidFile(format!("결과가 상한 {MAX_STATE_BYTES}바이트를 넘음")));
    }
    Ok(std::borrow::Cow::Owned(out))
}

/// 범위 표시 `{section, lo, before, after}` 의 값 — `check_range_hint`(ot::undo_restore)와 같은 형식 규칙(before·after 는 1 이상).
/// 범위 표시 `{section, lo, before, after, relink?}` 의 칸(before·after ≥ 1, relink 는 없음·"edit"·"shift" — `range_adopt::Relink`).
/// 모양이 틀리면 None(범위 표시 형식 거절). 옛 길(`check_range_hint`)·새 길이 같이 쓴다.
fn range_hint_parts(range: &Value) -> Option<(usize, usize, usize, usize, range_adopt::Relink)> {
    let g = |k: &str| range.get(k).and_then(Value::as_u64).map(|v| v as usize);
    let parts = (g("section")?, g("lo")?, g("before")?, g("after")?, range_adopt::Relink::of(range)?);
    (parts.2 != 0 && parts.3 != 0).then_some(parts)
}

/// 범위 확인 거절 — `check_range_hint` 와 같은 모양.
fn range_fail(detail: String) -> Value {
    json!({ "ok": false, "reason": "range", "detail": detail })
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

/// 자체 스냅샷: 업스트림 `save_snapshot_native` 이 담는 것과 같다.
struct Snapshot {
    document: Document,
    text_reflowed_table_paths: HashSet<RenderPath>,
    /// 뜰 때의 `CollabCore::state_loads` — 그 뒤 결과 적재가 있었는지(D4 판정의 정규화)
    state_loads: u64,
}

/// 실제 `DocumentCore` 를 감싸 공동편집 보조 기능을 더하는 래퍼.
pub struct CollabCore {
    inner: DocumentCore,
    snapshots: Vec<(u32, Snapshot)>,
    next_snapshot_id: u32,
    /// 재생 때 잠시 바꾼 내부 클립보드를 되돌려 놓을 자리(R13 ctx.clipboard).
    clipboard_stash: Vec<(Option<crate::document_core::ClipboardData>, u32)>,
    /// S3-0: BinData 항목 내용 해시 캐시 (`digest` 는 `&self` 라 내부 가변).
    bin_digest: std::sync::Mutex<BinDigestCache>,
    /// 결과 적재(`load_state`) 횟수. 스냅샷 뒤에 적재가 있었으면 D4 판정이 스냅샷 쪽도 내보내기→다시 읽기로 맞춘다.
    state_loads: u64,
    /// 6단계 결과 다시 쓰기 강화(결정 2): 정본이 방이 살아 있는 동안 본 날 바이트. 정본만 켠다
    /// (`track_raw_seen` — 서버 정본 워커가 열자마자, 또는 다시 쓰기·op 인자 문이 처음 부를 때). 클라이언트는 None.
    raw_seen: Option<rewrite_raw::Seen>,
    /// 7단계 B: 왕복 점검(S2)이 읽은 두 문서(저장본을 읽은 것, 모델에서만 쓴 것을 읽은 것)와 그 저장본 — 이어 부르는 배치
    /// 점검이 다시 읽지 않게(큰 문서는 읽기만 몇 초). 배치 점검이 가져가거나 다음 왕복 점검이 바꿀 때까지 문서 두 벌을 든다.
    /// 그 사이 문서가 바뀌었으면(저장본이 다르면) 쓰지 않는다.
    roundtrip_docs: std::sync::Mutex<Option<RoundtripDocs>>,
    /// 범위 표시 state 확인이 범위 밖 문단을 E 에서 받아 만든 S′ 의 바이트([`Self::adopt_hinted`]). 서버가
    /// [`Self::take_adopted_state`] 로 꺼내 S 대신 기록·방송한다. 다음 범위 확인이 비운다.
    adopted_state: Option<Vec<u8>>,
    /// 9단계 P2: 마지막 손실 보고 붙은 내보내기의 보고([`Self::take_export_report`] — WASM 이 바이트와 따로 꺼낸다)
    export_report: Option<Value>,
}

/// S3-0 BinData 내용 해시 캐시 (docs/collab-stage3.md S3-0).
///
/// digest 는 **저장 표현이 아니라 내용**을 본다 — 편집한 쪽은 `Loaded`(비압축), 그 결과를 다시 읽은 쪽은
/// 압축된 원본 스트림을 들고 있어도 같은 값이 나와야 한다(체크포인트·welcome 경로). 압축 해제 비용은 두 단계
/// 캐시로 피한다:
/// - (a) `(bin_data_epoch, id)` → 내용 해시. 업스트림 계약상 바이트를 제자리에서 바꾸는 곳은 epoch 를 올린다.
///   항목의 정체(Lazy 리졸버·키, Loaded 버퍼 주소·길이)도 함께 맞춰 봐서, epoch 를 올리지 않는 경로가
///   생겨도 틀린 값을 내지 않는다.
/// - (b) 저장 바이트의 해시 → 내용 해시. 편집하지 않은 항목은 내보내기 → 다시 읽기를 거쳐도 저장 바이트가
///   같으므로(§기록 S3-0) state 적재·되감기 뒤에도 압축을 다시 풀지 않는다.
/// - (c) `Loaded`·메모리 공유 항목은 이미 풀린 바이트라 그대로 해시한다.
#[derive(Default)]
struct BinDigestCache {
    epoch: Option<u32>,
    by_id: std::collections::HashMap<u16, (BinIdent, [u8; 32])>,
    by_stored: std::collections::HashMap<[u8; 32], [u8; 32]>,
    /// 저장 표현이 있는 항목의 내용을 실제로 꺼낸(압축 해제) 횟수 — 시험용.
    content_loads: u64,
}

/// 캐시 항목이 가리키던 BinData 값의 정체. Lazy 는 리졸버를 `Weak` 로 쥐어 주소 재사용을 막는다.
enum BinIdent {
    Lazy(std::sync::Weak<dyn crate::model::bin_data::BinDataResolver>, String),
    Loaded(usize, usize),
}

impl BinIdent {
    fn of(data: &crate::model::bin_data::BinDataBytes) -> Self {
        use crate::model::bin_data::BinDataBytes;
        match data {
            BinDataBytes::Loaded(v) => BinIdent::Loaded(v.as_ptr() as usize, v.len()),
            BinDataBytes::Lazy { resolver, key } => BinIdent::Lazy(std::sync::Arc::downgrade(resolver), key.clone()),
        }
    }

    fn same(&self, data: &crate::model::bin_data::BinDataBytes) -> bool {
        use crate::model::bin_data::BinDataBytes;
        match (self, data) {
            (BinIdent::Loaded(p, n), BinDataBytes::Loaded(v)) => *p == v.as_ptr() as usize && *n == v.len(),
            (BinIdent::Lazy(w, k), BinDataBytes::Lazy { resolver, key }) => {
                k == key && w.strong_count() > 0 && std::ptr::addr_eq(w.as_ptr(), std::sync::Arc::as_ptr(resolver))
            }
            _ => false,
        }
    }
}

/// (b) 의 메모가 끝없이 자라지 않게 하는 상한.
const BIN_STORED_MEMO_MAX: usize = 8192;

impl BinDigestCache {
    /// 항목 하나의 내용 해시.
    fn item(&mut self, epoch: u32, content: &crate::model::bin_data::BinDataContent) -> [u8; 32] {
        use crate::model::bin_data::BinDataBytes;
        if self.epoch != Some(epoch) {
            self.epoch = Some(epoch);
            self.by_id.clear();
        }
        if let Some((ident, hash)) = self.by_id.get(&content.id) {
            if ident.same(&content.data) {
                return *hash;
            }
        }
        let hash = match &content.data {
            BinDataBytes::Loaded(v) => bytes_digest(v),
            BinDataBytes::Lazy { .. } => {
                let stored = Self::stored_digest(&content.data);
                match stored.and_then(|k| self.by_stored.get(&k).copied()) {
                    Some(hash) => hash,
                    None => {
                        let hash = bytes_digest(&content.data.load_shared());
                        if let Some(k) = stored {
                            self.content_loads += 1;
                            if self.by_stored.len() >= BIN_STORED_MEMO_MAX {
                                self.by_stored.clear();
                            }
                            self.by_stored.insert(k, hash);
                        }
                        hash
                    }
                }
            }
        };
        self.by_id.insert(content.id, (BinIdent::of(&content.data), hash));
        hash
    }

    /// 저장 표현(압축을 풀지 않은 원본 바이트)의 해시. HWP5 는 원본 스트림, HWPX 는 deflate 엔트리.
    /// 메모리 공유 항목처럼 저장 표현이 없으면 `None`.
    fn stored_digest(data: &crate::model::bin_data::BinDataBytes) -> Option<[u8; 32]> {
        let mut h = blake3::Hasher::new();
        if let Some(raw) = data.load_raw() {
            h.update(b"raw");
            h.update(&[raw.compressed as u8]);
            h.update(&raw.bytes);
        } else if let Some(zip) = data.load_deflated_zip_entry() {
            h.update(b"zip");
            h.update(&zip.crc32.to_le_bytes());
            h.update(&zip.uncompressed_size.to_le_bytes());
            h.update(&zip.compressed_bytes);
        } else {
            return None;
        }
        Some(*h.finalize().as_bytes())
    }
}

/// `measure` 인자 오류.
fn bad_args(method: &str, detail: impl std::fmt::Display) -> HwpError {
    HwpError::RenderError(format!("collab measure {method}: {detail}"))
}

impl CollabCore {
    pub fn new(inner: DocumentCore) -> Self {
        Self { inner, snapshots: Vec::new(), next_snapshot_id: 1, clipboard_stash: Vec::new(), bin_digest: Default::default(), state_loads: 0, raw_seen: None, roundtrip_docs: Default::default(), adopted_state: None, export_report: None }
    }

    // ── 자체 스냅샷 (§5) ────────────────────────────────────────────────
    // 저장·복원 순서는 업스트림 `save_snapshot_native` / `restore_snapshot_native`
    // (document_core/commands/document.rs)와 같다. 업스트림이 순서를 바꾸면 동일성 테스트가 깨진다.

    pub fn snapshot_save(&mut self) -> u32 {
        self.inner.flush_cell_format_vpos();
        let id = self.next_snapshot_id;
        self.next_snapshot_id = self.next_snapshot_id.wrapping_add(1).max(1);
        self.snapshots.push((
            id,
            Snapshot {
                document: self.inner.document.clone(),
                text_reflowed_table_paths: self.inner.text_reflowed_table_paths_for_snapshot(),
                state_loads: self.state_loads,
            },
        ));
        id
    }

    pub fn snapshot_restore(&mut self, id: u32) -> Result<(), HwpError> {
        let (document, paths) = self
            .snapshots
            .iter()
            .find(|(sid, _)| *sid == id)
            .map(|(_, s)| (s.document.clone(), s.text_reflowed_table_paths.clone()))
            .ok_or_else(|| HwpError::RenderError(format!("collab 스냅샷 {id} 없음")))?;
        self.install(document, &paths);
        Ok(())
    }

    pub fn snapshot_discard(&mut self, id: u32) {
        self.snapshots.retain(|(sid, _)| *sid != id);
    }

    /// 8단계 E2-b (2′) 시험·진단: rhwp 관리 구역 수([`managed_line_cache_off`] 가 켜져 있으면 0).
    pub fn managed_section_count(&self) -> usize {
        (0..self.inner.document.sections.len()).filter(|&i| self.inner.owns_section_line_cache(i)).count()
    }

    pub fn snapshot_count(&self) -> usize {
        self.snapshots.len()
    }

    /// 문서를 통째로 갈아끼운다 — 업스트림 스냅샷 복원과 같은 설치 순서.
    fn install(&mut self, document: Document, paths: &HashSet<RenderPath>) {
        self.inner.document = document;
        self.inner.restore_text_reflowed_tables_from_snapshot(paths);
        self.inner.bump_bin_data_epoch();
        self.inner.rebuild_derived_state();
    }

    // ── 결과 적재·내보내기 (`state` 기록) ─────────────────────────────────

    /// 바이트를 파싱해 **지금 문서 객체 안에서** 문서를 교체한다. studio 의 문서 교체(재열기·글꼴 확인·
    /// 세대 증가)를 거치지 않고, studio 가 이 객체에 넣어 둔 글꼴·측정 환경은 그대로 둔다. 옛 문서의
    /// 위치를 가리키던 세션 상태(`active_field`)는 비운다.
    ///
    /// `bytes` 는 gzip 으로 감싼 결과(`export_state`) 또는 HWP·HWPX 원본 바이트다(R12). 문서의 원본 형식
    /// (`source_format`)도 읽은 바이트의 형식으로 바꾼다 — 다음 `export_state` 가 같은 형식 계열로 나간다.
    pub fn load_state(&mut self, bytes: &[u8]) -> Result<(), HwpError> {
        let raw = unpack_state(bytes)?;
        let parsed = DocumentCore::from_bytes(&raw)?;
        self.install_loaded(parsed);
        Ok(())
    }

    /// [`Self::load_state`] 의 설치 부분 — 읽은 문서로 갈아끼운다(8단계 E2 의 [`Self::load_state_hinted`] 도 쓴다).
    fn install_loaded(&mut self, parsed: DocumentCore) {
        let paths = parsed.text_reflowed_table_paths_for_snapshot();
        let format = parsed.source_format;
        // 결정 2: 정본이 본 날 바이트 — 읽기 전 문서(되돌리기가 되살릴 수 있다)와 읽은 문서를 모은다
        self.collect_raw_seen();
        self.install(parsed.document, &paths);
        self.inner.source_format = format;
        self.inner.active_field = None;
        self.state_loads += 1;
        self.collect_raw_seen();
    }

    /// 6단계 결과 다시 쓰기 강화(결정 2): 이 문서를 정본으로 쓴다 — 지금 문서의 날 바이트를 모으고, 이후 결과를 읽을
    /// 때마다 더 모은다. 서버 정본 워커가 문서를 열자마자(기록 재생 전) 부른다. 이미 켜져 있으면 아무것도 하지 않는다.
    pub fn track_raw_seen(&mut self) {
        if self.raw_seen.is_none() {
            self.raw_seen = Some(rewrite_raw::Seen::default());
            self.collect_raw_seen();
        }
    }

    /// 켜져 있으면 지금 문서의 날 바이트를 더 모은다.
    fn collect_raw_seen(&mut self) {
        if let Some(seen) = &mut self.raw_seen {
            let doc = &mut self.inner.document;
            seen.collect(&mut doc.doc_info, &mut doc.doc_properties, &mut doc.sections);
        }
    }

    /// 6단계 결과 다시 쓰기 강화(결정 3): op 인자로 들어오는 날 바이트 문 — 서버 정본이 op 를 적용하기 전에 부른다
    /// (`args` 는 기록 항목의 인자 배열). 통과하지 못하면 그 까닭. 처음 부르면 본 바이트 기록을 켠다.
    pub fn check_op_args(&mut self, method: &str, args: &Value) -> Result<(), String> {
        self.track_raw_seen();
        rewrite_raw::check_op_args(method, args, self.raw_seen.as_ref().expect("track_raw_seen 뒤"))
    }

    /// 시험·진단: 모은 날 바이트 수(켜지지 않았으면 None)
    pub fn raw_seen_len(&self) -> Option<usize> {
        self.raw_seen.as_ref().map(rewrite_raw::Seen::len)
    }

    /// 결과 전송용 내보내기. 캐럿을 써 넣지 않는 원시 export 다(studio 의 `onBeforeExport` 를 타지 않음).
    ///
    /// R12: 원본 형식 계열로 내보낸다 — HWPX 로 연 문서는 HWPX, 그 밖은 HWP. HWPX 출처 문서를 HWP 원시
    /// 직렬화(`export_hwp_native`)로 내보내면 HWPX→HWP 어댑터(파일 헤더 압축 표시)를 거치지 않아 모든
    /// 스트림이 압축 없이 들어간다(그림이 비압축 BMP 인 샘플에서 7.9MB → 174MB, §10 R12). 전송용으로
    /// gzip 으로 감싼다.
    pub fn export_state(&self) -> Result<Vec<u8>, HwpError> {
        let raw = match self.inner.source_format {
            crate::parser::FileFormat::Hwpx => self.inner.export_hwpx_native()?,
            _ => self.inner.export_hwp_native()?,
        };
        pack_state(&raw)
    }

    /// 9단계 P2(docs/collab-stage9.md): 원본 형식 계열로 저장한 파일 바이트와, rhwp 가 그 저장에서 낸 내용 손실 보고
    /// ([`content_loss_summary`] — rhwp 가 곁 자료로 왕복 보존하는 보고는 뺀다). 저장은 studio 의 명시 저장과 같은 길이다:
    /// HWPX 는 `export_hwpx_native` 와 같은 문서를 쓰고, HWP 는 `export_hwp_with_adapter_snapshot`(HWP 출처는 어댑터가 하는 일이
    /// 없다). 둘 다 바이트는 [`Self::export_state`] 를 푼 것과 같다(업스트림 samples HWP 293·HWPX 168 모두 같음, 시험
    /// `export_with_report_writes_the_same_bytes_as_export_state`).
    fn export_with_report(&self, core: &DocumentCore) -> Result<(Vec<u8>, Value), HwpError> {
        let doc = if self.roundtrip_hwpx() { core.export_hwpx_native_with_report()? } else { core.export_hwp_with_adapter_snapshot_with_report()? };
        let summary = content_loss_summary(doc.content_loss());
        Ok((doc.into_bytes(), summary))
    }

    /// [`Self::export_state`] 와 같은 결과 전송 형식(gzip) + 손실 보고(P2, `{count, losses, known}`).
    /// 10단계 R11: 저장본을 다시 읽어 필드·메모 목록이 메모리와 다르면 보고에 `fieldListChanged` 를 더한다.
    pub fn export_state_with_report(&self) -> Result<(Vec<u8>, Value), HwpError> {
        let (raw, mut report) = self.export_with_report(&self.inner)?;
        field_check::add_to_summary(&mut report, field_check::check_saved(&self.inner, &raw, None));
        Ok((pack_state(&raw)?, report))
    }

    /// P2: 암호를 건 파일 바이트(원본 형식 계열, gzip 아님) + 손실 보고. 7단계 C 의 내려받기와 같은 저장 길의 보고판.
    pub fn export_encrypted_with_report(&self, password: &str) -> Result<(Vec<u8>, Value), HwpError> {
        let pw = password.as_bytes();
        let doc = if self.roundtrip_hwpx() {
            self.inner.export_hwpx_native_with_password_and_report(pw)?
        } else {
            self.inner.export_hwp_with_adapter_snapshot_with_password_and_report(pw)?
        };
        let mut summary = content_loss_summary(doc.content_loss());
        let bytes = doc.into_bytes();
        // 10단계 R11: 암호를 건 바이트는 그 암호로 다시 읽어 견준다
        field_check::add_to_summary(&mut summary, field_check::check_saved(&self.inner, &bytes, Some(pw)));
        Ok((bytes, summary))
    }

    /// WASM 이 바이트를 돌려준 뒤 보고를 따로 꺼낸다(한 번 꺼내면 비운다).
    pub fn set_export_report(&mut self, report: Value) {
        self.export_report = Some(report);
    }

    pub fn take_export_report(&mut self) -> Option<Value> {
        self.export_report.take()
    }

    fn measure_cell(&self, phase: &str, method: &str, args: &[Value], before: &Value, space: &ot::Space, cp: usize) -> Value {
        let Some(paras) = self.cell_paras_of(space) else {
            return if phase == "before" { json!({}) } else { json!({ "ok": false, "reason": format!("{method}: 칸을 찾을 수 없음") }) };
        };
        let len = |p: usize| paras.get(p).map(|x| x.text.chars().count() as i64);
        let now = json!({ "count": paras.len(), "len": len(cp), "prev": if cp > 0 { json!(len(cp - 1)) } else { Value::Null } });
        if phase == "before" {
            return now;
        }
        let num = |v: &Value, k: &str| v.get(k).and_then(Value::as_i64);
        let fail = |reason: String| json!({ "ok": false, "reason": reason });
        let dcount = num(&now, "count").zip(num(before, "count")).map(|(a, b)| a - b);
        let dlen = num(&now, "len").zip(num(before, "len")).map(|(a, b)| a - b);
        let want_count = |want: i64| -> Option<Value> {
            if dcount == Some(want) { None } else { Some(fail(format!("{method}: 칸 문단 수 변화 {dcount:?} (기대 {want})"))) }
        };
        let arg_num = |i: usize| args.get(i).and_then(Value::as_u64).map(|v| v as i64);
        let meta = if method.starts_with("insertText") {
            if let Some(f) = want_count(0) {
                return f;
            }
            match dlen {
                Some(d) if d >= 0 => json!({ "len": d }),
                _ => return fail(format!("{method}: 칸 문단 길이가 줄었다")),
            }
        } else if method.starts_with("deleteText") {
            if let Some(f) = want_count(0) {
                return f;
            }
            match dlen {
                Some(d) if d <= 0 => json!({ "count": -d }),
                _ => return fail(format!("{method}: 칸 문단 길이가 늘었다")),
            }
        } else if method.starts_with("replaceText") {
            if let Some(f) = want_count(0) {
                return f;
            }
            let ins = args.get(7).and_then(Value::as_str).map(|t| t.chars().count() as i64).unwrap_or(0);
            match dlen.map(|d| ins - d) {
                Some(del) if del >= 0 => json!({ "deleted": del, "insLen": ins }),
                _ => return fail(format!("{method}: 삭제 수가 음수")),
            }
        } else if method.starts_with("splitParagraph") {
            if let Some(f) = want_count(1) {
                return f;
            }
            json!({})
        } else if method.starts_with("mergeParagraph") {
            if let Some(f) = want_count(-1) {
                return f;
            }
            match num(before, "prev") {
                Some(prev) if cp > 0 => json!({ "prevLen": prev }),
                _ => return fail(format!("{method}: 앞 칸 문단이 없음")),
            }
        } else if method == "deleteRangeInCellByPath" {
            let (sp, ep) = (arg_num(3).unwrap_or(0), arg_num(5).unwrap_or(0));
            if let Some(f) = want_count(-(ep - sp)) {
                return f;
            }
            json!({})
        } else {
            return json!({ "ok": true, "meta": null });
        };
        json!({ "ok": true, "meta": meta })
    }

    // ── 숨은 입력: 내부 클립보드 (ctx.clipboard, R13 §4.6-4) ─────────────────

    /// 내부 클립보드와 붙여넣기 연쇄 수를 기록용 JSON 으로. 문단 목록은 HWP 문단 레코드로 직렬화한다(모델 타입은
    /// 역직렬화를 갖지 않는다). 글자·문단 모양은 이 문서의 모양 번호를 그대로 가리킨다(같은 문서 안 복사).
    /// `{"paras": base64|null, "plain": 글, "reflowed": bool, "cascade": n}` (클립보드가 없으면 `paras` 가 null).
    pub fn export_clipboard(&self) -> Value {
        use base64::Engine as _;
        let cascade = self.inner.paste_cascade_count;
        match &self.inner.clipboard {
            None => json!({ "paras": null, "plain": "", "reflowed": false, "cascade": cascade }),
            Some(c) => {
                let mut records = Vec::new();
                crate::serializer::body_text::serialize_paragraph_list(&c.paragraphs, 0, &mut records);
                let bytes = crate::serializer::record_writer::write_records(&records);
                json!({
                    "paras": base64::engine::general_purpose::STANDARD.encode(bytes),
                    "plain": c.plain_text, "reflowed": c.copied_table_text_reflowed, "cascade": cascade,
                })
            }
        }
    }

    fn parse_clipboard(v: &Value) -> Result<(Option<crate::document_core::ClipboardData>, u32), HwpError> {
        use base64::Engine as _;
        let cascade = v.get("cascade").and_then(Value::as_u64).unwrap_or(0) as u32;
        let Some(b64) = v.get("paras").and_then(Value::as_str) else { return Ok((None, cascade)) };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| HwpError::InvalidFile(format!("클립보드 기록 풀기 실패: {e}")))?;
        let records = crate::parser::record::Record::read_all(&bytes).map_err(|e| HwpError::InvalidFile(format!("클립보드 레코드: {e}")))?;
        let paragraphs = crate::parser::body_text::parse_paragraph_list(&records);
        Ok((
            Some(crate::document_core::ClipboardData {
                paragraphs,
                plain_text: v.get("plain").and_then(Value::as_str).unwrap_or("").to_string(),
                copied_table_text_reflowed: v.get("reflowed").and_then(Value::as_bool).unwrap_or(false),
            }),
            cascade,
        ))
    }

    /// 기록하는 쪽: 내 클립보드를 직렬화했다가 다시 읽은 값으로 바꾼다 — 받는 쪽은 다시 읽은 클립보드로 붙여
    /// 넣으므로, 나도 같은 값으로 붙여 넣어야 갈리지 않는다(state 자기 적재와 같은 이유). 기록할 JSON 을 돌려준다.
    pub fn normalize_clipboard(&mut self) -> Result<Value, HwpError> {
        let v = self.export_clipboard();
        let (clip, cascade) = Self::parse_clipboard(&v)?;
        self.inner.clipboard = clip;
        self.inner.paste_cascade_count = cascade;
        Ok(v)
    }

    /// 재생하는 쪽: 지금 클립보드를 맡겨 두고 기록의 클립보드로 바꾼다. `pop_clipboard` 로 되돌린다.
    pub fn push_clipboard(&mut self, v: &Value) -> Result<(), HwpError> {
        let (clip, cascade) = Self::parse_clipboard(v)?;
        let prev = (std::mem::replace(&mut self.inner.clipboard, clip), self.inner.paste_cascade_count);
        self.inner.paste_cascade_count = cascade;
        self.clipboard_stash.push(prev);
        Ok(())
    }

    pub fn pop_clipboard(&mut self) {
        if let Some((clip, cascade)) = self.clipboard_stash.pop() {
            self.inner.clipboard = clip;
            self.inner.paste_cascade_count = cascade;
        }
    }

    // ── 숨은 입력: active_field (ctx.activeField) ────────────────────────

    pub fn active_field_json(&self) -> Value {
        match &self.inner.active_field {
            None => Value::Null,
            Some(af) => json!({
                "section": af.section_idx,
                "para": af.para_idx,
                "control": af.control_idx,
                "cellPath": af.cell_path.as_ref().map(|p| p.iter().map(|(c, i, q)| json!([c, i, q])).collect::<Vec<_>>()),
            }),
        }
    }

    /// `active_field` 를 기록된 값으로 맞추고 이전 값을 돌려준다(재생 때 잠시 맞추고 되돌리는 용도).
    pub fn set_active_field_json(&mut self, value: &Value) -> Result<Value, HwpError> {
        let previous = self.active_field_json();
        self.inner.active_field = parse_active_field(value)?;
        Ok(previous)
    }

    // ── 논리↔텍스트 오프셋 (§3 오프셋 단위) ─────────────────────────────

    pub fn logical_to_text(&self, section: usize, para: usize, logical: usize) -> Result<(usize, bool), HwpError> {
        let p = self.paragraph(section, para)?;
        Ok(crate::document_core::helpers::logical_to_text_offset(p, logical))
    }

    /// 텍스트 오프셋 → 논리 오프셋. `after_control` 이면 그 자리 개체 **뒤**를 가리키는 논리 오프셋.
    pub fn text_to_logical(&self, section: usize, para: usize, offset: usize, after_control: bool) -> Result<usize, HwpError> {
        let p = self.paragraph(section, para)?;
        let base = crate::document_core::helpers::text_to_logical_offset(p, offset);
        if !after_control {
            return Ok(base);
        }
        // 같은 텍스트 오프셋에 놓인 논리 인라인 개체 뒤 = 그 개체 칸 다음.
        let mut logical = base;
        while crate::document_core::helpers::logical_to_text_offset(p, logical + 1) == (offset, true) {
            logical += 1;
        }
        Ok(logical)
    }

    fn paragraph(&self, section: usize, para: usize) -> Result<&crate::model::paragraph::Paragraph, HwpError> {
        self.inner
            .document
            .sections
            .get(section)
            .and_then(|s| s.paragraphs.get(para))
            .ok_or_else(|| HwpError::RenderError(format!("구역 {section} 문단 {para} 없음")))
    }

    fn para_len(&self, section: usize, para: usize) -> Option<usize> {
        self.inner.document.sections.get(section)?.paragraphs.get(para).map(|p| p.text.chars().count())
    }

    fn para_count(&self, section: usize) -> Option<usize> {
        self.inner.document.sections.get(section).map(|s| s.paragraphs.len())
    }

    fn cell_para_count(&self, section: usize, pp: usize, ci: usize, cell: usize) -> Option<usize> {
        use crate::model::control::Control;
        let para = self.inner.document.sections.get(section)?.paragraphs.get(pp)?;
        match para.controls.get(ci)? {
            Control::Table(t) => t.cells.get(cell).map(|c| c.paragraphs.len()),
            _ => None,
        }
    }

    /// 셀 공간(중첩 포함)의 칸 문단 목록. 표 칸·글상자·캡션.
    fn cell_paras_of(&self, space: &ot::Space) -> Option<&[crate::model::paragraph::Paragraph]> {
        use crate::model::control::Control;
        let ot::Space::Cell { sec, hosts, chain } = space else { return None };
        let mut paras: &[crate::model::paragraph::Paragraph] = &self.inner.document.sections.get(*sec)?.paragraphs;
        for (k, &(ci, cell)) in chain.iter().enumerate() {
            let host = paras.get(hosts[k])?;
            paras = match host.controls.get(ci)? {
                Control::Table(t) if cell == 65534 => &t.caption.as_ref()?.paragraphs,
                Control::Table(t) => &t.cells.get(cell)?.paragraphs,
                Control::Shape(sh) => &crate::document_core::helpers::get_textbox_at(sh, cell)?.paragraphs,
                Control::Picture(pic) => &pic.caption.as_ref()?.paragraphs,
                _ => return None,
            };
        }
        Some(paras)
    }

    // ── 텍스트 연산 메타데이터 실측 (§3) ─────────────────────────────────

    /// `phase = "before"`: 호출 전 측정값. `phase = "after"`: 호출 뒤 측정 + `before` 로 `meta` 를 만든다.
    ///
    /// after 결과 `{"ok":true,"meta":{..}}` 또는 불변식 위반 `{"ok":false,"reason":".."}` — 위반이면 호출자가
    /// 그 기록을 `state` 로 바꾼다. 텍스트 연산이 아니면 `{"ok":true,"meta":null}`.
    pub fn measure(&self, phase: &str, method: &str, args: &[Value], before: &Value) -> Result<Value, HwpError> {
        let n = |i: usize| -> Result<usize, HwpError> {
            args.get(i).and_then(Value::as_u64).map(|v| v as usize).ok_or_else(|| bad_args(method, format!("인자 {i}")))
        };
        let text = |i: usize| -> Result<String, HwpError> {
            args.get(i).and_then(Value::as_str).map(str::to_string).ok_or_else(|| bad_args(method, format!("인자 {i}")))
        };
        let opts = || -> Result<Value, HwpError> {
            serde_json::from_str(args.first().and_then(Value::as_str).unwrap_or("{}")).map_err(|e| bad_args(method, e))
        };
        let body = |sec: usize, paras: &[usize]| -> Value {
            let lens: serde_json::Map<String, Value> =
                paras.iter().map(|&p| (p.to_string(), json!(self.para_len(sec, p)))).collect();
            json!({ "paraCount": self.para_count(sec), "lens": lens })
        };
        // R13: 셀 텍스트 연산(평면·경로·Ex·조판 미룸) — 칸 문단 수와 대상·앞 칸 문단 길이
        if !matches!(method, "deleteRangeInCell" | "deleteRangeInCellEx") {
            if let Some((space, cp)) = ot::cell_target(method, args) {
                return Ok(self.measure_cell(phase, method, args, before, &space, cp));
            }
        }
        let measured = match method {
            "insertText" | "deleteText" | "replaceBodyTextLocal" => body(n(0)?, &[n(1)?]),
            "insertTextLogical" => {
                let (sec, para) = (n(0)?, n(1)?);
                let mut v = body(sec, &[para]);
                if phase == "before" {
                    let (offset, after) = self.logical_to_text(sec, para, n(2)?)?;
                    v["offset"] = json!(offset);
                    v["afterControl"] = json!(after);
                }
                v
            }
            "splitParagraph" | "deleteRange" => body(n(0)?, &[]),
            "mergeParagraph" => body(n(0)?, &[n(1)?.saturating_sub(1)]),
            "deleteRangeInCell" => json!({ "cellParaCount": self.cell_para_count(n(0)?, n(1)?, n(2)?, n(3)?) }),
            "deleteRangeInCellEx" => {
                let o = opts()?;
                let g = |k: &str| o.get(k).and_then(Value::as_u64).unwrap_or(0) as usize;
                json!({ "cellParaCount": self.cell_para_count(g("sectionIdx"), g("parentParaIdx"), g("controlIdx"), g("cellIdx")) })
            }
            _ => return Ok(json!({ "ok": true, "meta": null })),
        };
        if phase == "before" {
            return Ok(measured);
        }
        // ── after: meta 와 불변식 ──
        let count = |v: &Value| v.get("paraCount").and_then(Value::as_u64).map(|c| c as i64);
        let len = |v: &Value, p: usize| v["lens"].get(p.to_string()).and_then(Value::as_u64).map(|c| c as i64);
        let fail = |reason: String| -> Result<Value, HwpError> { Ok(json!({ "ok": false, "reason": reason })) };
        let expect_paras = |want: i64| -> Option<String> {
            match (count(before), count(&measured)) {
                (Some(b), Some(a)) if a - b == want => None,
                (Some(b), Some(a)) => Some(format!("{method}: 문단 수 변화 {} (기대 {want})", a - b)),
                _ => Some(format!("{method}: 문단 수를 잴 수 없음")),
            }
        };
        let meta = match method {
            "insertText" | "insertTextLogical" => {
                if let Some(r) = expect_paras(0) {
                    return fail(r);
                }
                let para = n(1)?;
                let Some(grown) = len(before, para).zip(len(&measured, para)).map(|(b, a)| a - b).filter(|d| *d >= 0) else {
                    return fail(format!("{method}: 문단 길이가 줄었다"));
                };
                if method == "insertText" {
                    json!({ "len": grown })
                } else {
                    json!({ "offset": before["offset"], "afterControl": before["afterControl"], "len": grown })
                }
            }
            "deleteText" => {
                if let Some(r) = expect_paras(0) {
                    return fail(r);
                }
                let para = n(1)?;
                let Some(removed) = len(before, para).zip(len(&measured, para)).map(|(b, a)| b - a).filter(|d| *d >= 0) else {
                    return fail(format!("{method}: 문단 길이가 늘었다"));
                };
                json!({ "count": removed })
            }
            "replaceBodyTextLocal" => {
                if let Some(r) = expect_paras(0) {
                    return fail(r);
                }
                let para = n(1)?;
                let ins = text(4)?.chars().count() as i64;
                let Some(deleted) = len(before, para).zip(len(&measured, para)).map(|(b, a)| b + ins - a).filter(|d| *d >= 0) else {
                    return fail(format!("{method}: 삭제 수가 음수"));
                };
                json!({ "deleted": deleted, "insLen": ins })
            }
            "splitParagraph" => {
                if let Some(r) = expect_paras(1) {
                    return fail(r);
                }
                json!({})
            }
            "mergeParagraph" => {
                if let Some(r) = expect_paras(-1) {
                    return fail(r);
                }
                let para = n(1)?;
                match len(before, para.saturating_sub(1)) {
                    Some(prev) if para > 0 => json!({ "prevLen": prev }),
                    _ => return fail(format!("{method}: 앞 문단이 없음")),
                }
            }
            "deleteRange" => {
                let (sp, ep) = (n(1)? as i64, n(3)? as i64);
                if let Some(r) = expect_paras(-(ep - sp)) {
                    return fail(r);
                }
                json!({})
            }
            "deleteRangeInCell" | "deleteRangeInCellEx" => {
                let (sp, ep) = if method == "deleteRangeInCell" {
                    (n(4)? as i64, n(6)? as i64)
                } else {
                    let o = opts()?;
                    let g = |k: &str| o.get(k).and_then(Value::as_u64).unwrap_or(0) as i64;
                    (g("startCellParaIdx"), g("endCellParaIdx"))
                };
                let c = |v: &Value| v.get("cellParaCount").and_then(Value::as_u64).map(|x| x as i64);
                match (c(before), c(&measured)) {
                    (Some(b), Some(a)) if a - b == -(ep - sp) => json!({}),
                    _ => return fail(format!("{method}: 셀 문단 수 변화가 기대와 다름")),
                }
            }
            _ => unreachable!(),
        };
        Ok(json!({ "ok": true, "meta": meta }))
    }

    // ── 문서 지문 (1단계 T6) ─────────────────────────────────────────────

    /// 문서 모델의 지문(blake3, hex 64자). 사용자별 메타데이터(문서 속성의 캐럿 세 필드)는 뺀다.
    ///
    /// S3-0: DocInfo·구역 모델 지문에 **BinData 항목별 내용 해시**(id 순)를 더한다 — 그림·OLE·차트 바이트만
    /// 갈려도 잡힌다. 저장 표현이 아니라 압축을 푼 내용을 보며, 비용은 [`BinDigestCache`] 가 줄인다.
    /// `extra_streams`·`hwpx_aux_entries`(라운드트립 보존용 원본 조각)는 편집으로 바뀌지 않아 넣지 않는다.
    /// 5단계 D4: 스냅샷(`snapshot_id`) 뒤의 변경이 `kind`(`form`·`comment`·`form comment`)가 허용하는 부분뿐인가.
    /// `{"ok":true}` 또는 `{"ok":false,"reason":"confined","detail":".."}`.
    ///
    /// 스냅샷 뒤에 결과 적재(`state`)가 있었으면 지금 문서는 다른 객체가 내보낸 바이트를 다시 읽은 문서다. 내보내기 →
    /// 다시 읽기는 항등이 아니다: HWPX 목록 파일(`Contents/content.hpf`) 재작성, 파일 머리, 그리고 HWP 저장이 고치지 않은
    /// 구역은 원본 바이트를 그대로 쓰고 고친 구역은 모델에서 다시 쓰므로 그림 크기·문단 머리 꼬리·채우기 같은 직렬화 표현이
    /// 원본과 갈린다(실제 한/글 저장본에서 정상 메모가 거절됐다). 그래서 스냅샷 쪽을 보낸 쪽 내보내기와 같게 한 번 내보내
    /// 다시 읽고 비교한다(`reparsed_like_current`). 양쪽 모두 내보내기→다시 읽기 한 번이다 — 지금 문서를 한 번 더 거치면
    /// 큰 HWPX 문서에서 다시 갈린다(왕복이 멱등이 아님).
    pub fn check_confined(&mut self, snapshot_id: u32, kind: &str) -> Result<Value, HwpError> {
        let kinds = confine::Kinds::parse(kind).map_err(HwpError::RenderError)?;
        let loaded = self
            .snapshots
            .iter()
            .find(|(id, _)| *id == snapshot_id)
            .map(|(_, s)| s.state_loads != self.state_loads)
            .ok_or_else(|| HwpError::RenderError(format!("collab 스냅샷 {snapshot_id} 없음")))?;
        let verdict = if loaded {
            let before = self.reparsed_like_current(snapshot_id)?;
            confine::check(&before, &self.inner.document, kinds)
        } else {
            let (_, snap) = self.snapshots.iter().find(|(id, _)| *id == snapshot_id).expect("위에서 찾은 스냅샷");
            confine::check(&snap.document, &self.inner.document, kinds)
        };
        Ok(match verdict {
            Ok(()) => json!({ "ok": true }),
            Err(detail) => json!({ "ok": false, "reason": "confined", "detail": detail }),
        })
    }

    /// 스냅샷 문서를 지금 형식 계열로 내보내 다시 읽은 문서 — 보낸 쪽 내보내기를 흉내 낸다. 지금 문서의 구역 바이트(적재한
    /// 바이트 그대로)가 스냅샷의 원본 바이트와 같은 구역·DocInfo 는 보낸 쪽도 원본 바이트를 다시 쓴 것이므로 원본 바이트를
    /// 그대로 쓰고, 다른 것은 모델에서 쓴다. 지금 문서는 (원본 바이트 캐시까지) 그대로 돌려 놓는다.
    fn reparsed_like_current(&mut self, snapshot_id: u32) -> Result<Document, HwpError> {
        self.reparsed_like_current_in(snapshot_id, None)
    }

    /// [`Self::reparsed_like_current`] 에 범위 표시 구역을 준 것(범위 확인 — 8단계 E2-b, [`Self::keeps_managed_section`]).
    pub(crate) fn reparsed_like_current_in(&mut self, snapshot_id: u32, range_section: Option<usize>) -> Result<Document, HwpError> {
        let raw = self.export_like_current(snapshot_id, range_section)?;
        Ok(DocumentCore::from_bytes(&raw)?.document)
    }

    /// 8단계 E2-b: 적용 전 쪽 E 를 만들 때, S 와 원본 바이트가 달라도 캐시를 남길 구역인가 — 범위 표시 구역 밖의 rhwp 관리 구역
    /// (`/RhwpLineSegTags` 가 인증한 원본 바이트가 있는 구역, 업스트림 `owns_section_line_cache`).
    ///
    /// 보낸 쪽 내보내기는 편집하지 않은 관리 구역의 칸 줄을 지금 메트릭으로 다시 재어 그 구역을 모델에서 쓴다(업스트림
    /// `export_hwp_native` → `managed_line_cache_updates`, #9566 과 같은 뿌리). 그래서 S 의 그 구역은 정본의 원본 바이트와
    /// 다르다. 여기서 캐시를 비우면 관리 구역이 아니게 되어 E 는 다시 재지 않고, 참인 범위 표시를 "범위 밖 구역 N 가 다름"으로
    /// 거절한다. 남기면 E 의 그 구역도 같은 함수·같은 입력(같은 문단·스타일·dpi)으로 다시 잰 값이 되어 보낸 쪽 C 의 그 구역과
    /// 같다. 보낸 쪽이 그 구역을 고쳤다면 그쪽 원본 바이트가 비어 다시 재지 않았으므로 E 와 달라 지금처럼 거절된다(맞는 판정).
    /// 범위 표시 구역 자체와 `check_confined`(구역을 모름, None)는 전과 같다.
    fn keeps_managed_section(&self, index: usize, range_section: Option<usize>) -> bool {
        range_section.is_some_and(|sec| sec != index) && self.inner.owns_section_line_cache(index)
    }

    /// [`Self::reparsed_like_current_in`] 의 내보내기 부분 — 다시 읽기 전 바이트(E). 8단계 E2 비교 모드가 새 길의 E 와 견준다.
    fn export_like_current(&mut self, snapshot_id: u32, range_section: Option<usize>) -> Result<Vec<u8>, HwpError> {
        let sent: Vec<Option<Vec<u8>>> = self.inner.document.sections.iter().map(|s| s.raw_stream.clone()).collect();
        let sent_info = self.inner.document.doc_info.raw_stream.clone();
        let current = self.snapshot_save();
        let raw = self.snapshot_restore(snapshot_id).and_then(|()| {
            let keep: Vec<bool> = (0..self.inner.document.sections.len()).map(|i| self.keeps_managed_section(i, range_section)).collect();
            let doc = &mut self.inner.document;
            for (i, section) in doc.sections.iter_mut().enumerate() {
                if sent.get(i).map(Option::as_ref) != Some(section.raw_stream.as_ref()) && !keep[i] {
                    section.raw_stream = None;
                }
            }
            if doc.doc_info.raw_stream != sent_info {
                doc.doc_info.raw_stream = None;
            }
            match self.inner.source_format {
                crate::parser::FileFormat::Hwpx => self.inner.export_hwpx_native(),
                _ => self.inner.export_hwp_native(),
            }
        });
        let back = self.snapshot_restore(current);
        self.snapshot_discard(current);
        back?;
        raw
    }

    /// 8단계 E2(docs/collab-stage8.md): 범위 표시가 붙은 state 를 읽고, 읽은 문서가 적용 전에서 그 범위만 바뀌었는지 본다.
    /// 서버 정본의 옛 순서 "스냅샷 → [`Self::load_state`] → `check_range_hint`(스냅샷)" 와 같은 판정을 한 번에 한다(반환도 같다).
    ///
    /// 다른 점은 적용 전 쪽 E 를 만드는 때다. 옛 길은 S 를 설치한 뒤 스냅샷을 다시 설치해(문서 전체 다시 조판) 내보내고 지금
    /// 문서로 되돌린다(또 다시 조판) — 큰 문서에서 확인 시간의 55%. 여기서는 S 를 설치하기 **전에** 지금 문서(적용 전 문서와 그
    /// 조판 상태)에서 바로 내보낸다. 내보내기가 조판 상태를 읽으므로(표 높이·쪽 시작·관리 줄 캐시·다시 짠 표 — 업스트림
    /// `export_hwp_native`) 구성상 같다고는 할 수 없다: 옛 길은 새로 설치해 조판한 상태, 이 길은 들고 있던 상태(직전 적재 뒤의
    /// op 증분 조판 포함)를 쓴다. 그래서 두 길을 함께 계산하는 [`Self::load_state_hinted_compare`] 로 견준다(§기록 E2).
    ///
    /// 오류는 옛 길과 같이 나온다(S 를 읽지 못하면 그 오류). 판정이 거짓이어도 S 는 설치된 채다 — 옛 길처럼 부른 쪽이 묶음
    /// 스냅샷으로 되돌린다.
    pub fn load_state_hinted(&mut self, bytes: &[u8], range: &Value) -> Result<Value, HwpError> {
        self.load_state_hinted_inner(bytes, range).map(|(verdict, _)| verdict)
    }

    /// [`Self::load_state_hinted`] 와 같고, 판정에 쓴 E 바이트(범위 표시 형식이 틀리면 None)를 함께 돌려준다.
    fn load_state_hinted_inner(&mut self, bytes: &[u8], range: &Value) -> Result<(Value, Option<Vec<u8>>), HwpError> {
        // 옛 길의 정본은 적재 전에 스냅샷을 뜨며 셀 서식의 미룬 세로 위치를 문서에 반영한다(`snapshot_save`) — 같게 한다
        self.inner.flush_cell_format_vpos();
        self.adopted_state = None;
        let raw = unpack_state(bytes)?;
        let parsed = DocumentCore::from_bytes(&raw)?;
        let hint = range_hint_parts(range);
        let e = match hint {
            Some((sec, ..)) => Some(self.export_like_sent(&parsed.document, parsed.source_format, Some(sec))?),
            None => None,
        };
        self.install_loaded(parsed);
        let (Some((sec, lo, before, after, relink)), Some(e)) = (hint, e) else {
            return Ok((range_fail("범위 표시 형식".into()), None));
        };
        let base = DocumentCore::from_bytes(&e)?.document;
        let adopted = self.adopt_hinted(&base, sec, lo, before, after, relink)?;
        Ok((self.hint_verdict(&base, sec, lo, before, after, adopted), Some(e)))
    }

    /// 범위 표시 state 를 읽은 뒤(지금 문서 = S, `base` = 적용 전 쪽 E): 범위 밖 문단 중 내보내기 조판 값만 다른 것을 E 에서 받고
    /// 줄 세로 위치를 다시 이어 S′ 를 만든다(`range_adopt` — 보낸 쪽과 정본의 세션 이력에 따라 갈리는 값). S′ ≠ S 이면 S′ 를
    /// 내보내 **다시 읽은 문서를 설치**하고(내보내기 → 다시 읽기는 항등이 아니다 — 참여자가 읽을 바이트와 같은 문서여야 한다) 그
    /// 바이트를 [`Self::take_adopted_state`] 로 꺼낼 수 있게 둔다. 판정은 부른 쪽이 그 뒤 문서로 한다. 옛 길·새 길이 함께 쓴다.
    #[allow(clippy::too_many_arguments)]
    fn adopt_hinted(&mut self, base: &Document, sec: usize, lo: usize, before: usize, after: usize, relink: range_adopt::Relink) -> Result<bool, HwpError> {
        self.adopted_state = None;
        if !range_adopt::adopt_outside_range(&mut self.inner, base, sec, lo, before, after, relink) {
            return Ok(false);
        }
        let bytes = self.export_state()?;
        self.load_state(&bytes)?;
        self.adopted_state = Some(bytes);
        Ok(true)
    }

    /// 범위 확인 판정(지금 문서 대 `base`). 통과하고 S′ 를 만들었으면 `"adopted": true` 를 더한다. 거절이면 S′ 바이트를 버린다
    /// (부른 쪽이 묶음을 되돌린다).
    pub(crate) fn hint_verdict(&mut self, base: &Document, sec: usize, lo: usize, before: usize, after: usize, adopted: bool) -> Value {
        match ot::undo_restore::compare_hint(base, &self.inner.document, sec, lo, before, after) {
            Ok(()) if adopted => json!({ "ok": true, "adopted": true }),
            Ok(()) => json!({ "ok": true }),
            Err(detail) => {
                self.adopted_state = None;
                range_fail(detail)
            }
        }
    }

    /// 범위 확인이 만든 S′ 바이트(`export_state` 와 같은 gzip 감싸기)를 꺼낸다 — 판정에 `"adopted": true` 가 있을 때만 있다.
    pub fn take_adopted_state(&mut self) -> Option<Vec<u8>> {
        self.adopted_state.take()
    }

    /// 적용 전 쪽 E: 지금 문서(설치 전)를, 읽은 S(`sent`)와 원본 바이트가 다른 구역·DocInfo 만 모델에서 쓰게 해 S 의 형식
    /// 계열로 내보낸다 — [`Self::export_like_current`] 가 스냅샷을 설치해 하는 일과 같다(그쪽의 형식도 S 를 적재한 뒤의
    /// `source_format` 이다). 비운 원본 바이트 캐시와 형식은 내보낸 뒤 되돌린다 — 지금 문서는 그대로다.
    fn export_like_sent(&mut self, sent: &Document, format: crate::parser::FileFormat, range_section: Option<usize>) -> Result<Vec<u8>, HwpError> {
        let keep: Vec<bool> = (0..self.inner.document.sections.len()).map(|i| self.keeps_managed_section(i, range_section)).collect();
        let doc = &mut self.inner.document;
        let mut taken = Vec::new();
        for (i, section) in doc.sections.iter_mut().enumerate() {
            if sent.sections.get(i).map(|s| s.raw_stream.as_ref()) != Some(section.raw_stream.as_ref()) && !keep[i] {
                taken.push((i, section.raw_stream.take()));
            }
        }
        let info = (doc.doc_info.raw_stream != sent.doc_info.raw_stream).then(|| doc.doc_info.raw_stream.take());
        let own_format = std::mem::replace(&mut self.inner.source_format, format);
        let out = match format {
            crate::parser::FileFormat::Hwpx => self.inner.export_hwpx_native(),
            _ => self.inner.export_hwp_native(),
        };
        self.inner.source_format = own_format;
        let doc = &mut self.inner.document;
        for (i, raw) in taken {
            doc.sections[i].raw_stream = raw;
        }
        if let Some(raw) = info {
            doc.doc_info.raw_stream = raw;
        }
        out
    }

    /// 8단계 E2 비교 모드(시험·진단): 새 길([`Self::load_state_hinted`])과 옛 길(스냅샷 → 적재 → `check_range_hint`)을 모두
    /// 계산해 E 바이트와 판정을 견준다. 판정은 옛 길의 것을 돌려주고 문서도 옛 길을 마친 상태로 둔다 — 옛 길과 같게 동작한다.
    /// 반환에 `mismatch` 를 더한다: 없으면 null, E 가 다르면 "e", E 는 같은데 판정이 다르면 "verdict".
    pub fn load_state_hinted_compare(&mut self, bytes: &[u8], range: &Value) -> Result<Value, HwpError> {
        let pre = self.snapshot_save();
        let res = self.load_state_hinted_compare_with(pre, bytes, range);
        self.snapshot_discard(pre);
        res
    }

    fn load_state_hinted_compare_with(&mut self, pre: u32, bytes: &[u8], range: &Value) -> Result<Value, HwpError> {
        // 새 길이 S′ 를 만들었으면 지금 문서는 S′ 다 — 옛 길도 그 문서로 판정한다(S′ 끼리 견줌). 판정 비교에서는 `adopted` 를 뺀다.
        let (mut new_verdict, new_e) = self.load_state_hinted_inner(bytes, range)?;
        let adopted = new_verdict.as_object_mut().and_then(|o| o.remove("adopted"));
        // 여기부터 옛 길: 지금 문서는 S 를 적재한 문서다(`install_loaded` — `load_state` 와 같다)
        let (old_verdict, old_e) = match range_hint_parts(range) {
            None => (range_fail("범위 표시 형식".into()), None),
            Some((sec, lo, before, after, _)) => {
                let e = self.export_like_current(pre, Some(sec))?;
                let base = DocumentCore::from_bytes(&e)?.document;
                let verdict = match ot::undo_restore::compare_hint(&base, &self.inner.document, sec, lo, before, after) {
                    Ok(()) => json!({ "ok": true }),
                    Err(detail) => range_fail(detail),
                };
                (verdict, Some(e))
            }
        };
        let mismatch = if new_e != old_e {
            json!("e")
        } else if new_verdict != old_verdict {
            json!("verdict")
        } else {
            Value::Null
        };
        let mut out = old_verdict;
        out["mismatch"] = mismatch;
        if let (Some(a), true) = (adopted, out["ok"] == json!(true)) {
            out["adopted"] = a;
        }
        Ok(out)
    }

    /// 6단계 S1(docs/collab-stage6.md): 받은 결과(state) 바이트 C 를 "바뀐 부분만 모델에서 다시 쓴" 바이트 S 로 바꾼다.
    /// C·S 모두 `export_state` 와 같은 gzip 감싸기다. **정본(이 문서)은 바꾸지 않는다** — 부른 쪽이 S 를 `load_state` 로
    /// 읽는다(계보: 모두가 같은 바이트 S 를 읽는다).
    ///
    /// - 구역·DocInfo: C 를 읽은 모델의 원본 바이트가 정본의 지금 원본 바이트와 같으면 그 바이트를 그대로 쓰고, 다르면
    ///   캐시를 버려 모델에서 다시 쓴다 — 파서가 모델에 남기지 않는 레코드가 사라진다. 정본의 원본 바이트는 **봉인이 지금
    ///   모델과 맞을 때만**(저장기가 다시 쓰는 조건과 같다) 기준으로 삼는다: 연산으로 바뀐 구역의 낡은 바이트와 같다고 보지
    ///   않는다. 어느 쪽이든 S 의 내용은 C 의 모델이다.
    /// - 부속 스트림(`extra_streams`·HWPX 부속 항목)·미리보기·파일 머리·출처 표지는 정본의 지금 것을 쓴다. 저장기가 모델에서
    ///   다시 만드는 것(`/RhwpLineSegTags`, 테두리 칠 표지)은 저장할 때 새로 생긴다. 편집 기능 중 문서 객체의 부속 스트림을
    ///   바꾸는 것은 없다(내보낼 때 사본에 붙이는 계보 표지뿐).
    /// - 모델 안에 날 바이트로 보존되는 자리 중 두 곳(결정 (C))은 **정본 문서에 같은 내용으로 없던 것을 버린다** —
    ///   DocInfo 의 모르는 레코드(`extra_records`, [`keep_known_doc_info_records`])와 구역 끝 목록(`trailing_lists`,
    ///   [`keep_known_section_tails`]). 정상 기능이 여기에 새 내용을 만드는 길은 메모 모양(연산 — 정본이 먼저 적용해 같은
    ///   내용이 있다)과 저장기가 모델에서 만드는 메모 목록·확장 바탕쪽 목록뿐이고, 뒤의 둘은 버려도 모델에서 다시 쓴다.
    ///   그 밖의 날 바이트 자리(개체 `ctrl_data_records`, 스타일 `raw_data` 등)는 그대로 남는다(규약 문서의 알려진 한계).
    /// - BinData: 모델이 참조하는 것만 남긴다(업스트림 `prune_unreferenced_bin_data` — 참조 번호를 함께 옮긴다).
    /// - 형식: 정본의 형식 계열로 쓴다.
    pub fn rewrite_state(&mut self, state: &[u8]) -> Result<Vec<u8>, HwpError> {
        self.rewrite_state_report(state).map(|(s, _)| s)
    }

    /// [`Self::rewrite_state`] 와 같고, 결과 다시 쓰기 강화가 바꾼 날 바이트 자리 수(종류 → 개수)를 함께 돌려준다.
    pub fn rewrite_state_report(&mut self, state: &[u8]) -> Result<(Vec<u8>, BTreeMap<String, usize>), HwpError> {
        // 결정 2: 지금 정본의 날 바이트도 본 것으로 둔다(처음이면 이때 켠다)
        self.track_raw_seen();
        self.collect_raw_seen();
        let raw = unpack_state(state)?;
        let mut tmp = DocumentCore::from_bytes(&raw)?;
        let canon = &self.inner.document;
        let mut changes = BTreeMap::new();
        {
            let doc = &mut tmp.document;
            for (i, section) in doc.sections.iter_mut().enumerate() {
                let trusted = canon.sections.get(i).filter(|c| c.raw_provenance_permits_reuse()).and_then(|c| c.raw_stream.as_ref());
                if section.raw_stream.is_none() || section.raw_stream.as_ref() != trusted {
                    section.raw_stream = None;
                    section.raw_provenance = None;
                }
            }
            let trusted_info = if canon.doc_info.raw_provenance_permits_reuse(&canon.doc_properties) { canon.doc_info.raw_stream.as_ref() } else { None };
            if doc.doc_info.raw_stream.is_none() || doc.doc_info.raw_stream.as_ref() != trusted_info {
                doc.doc_info.raw_stream = None;
                doc.doc_info.raw_provenance = None;
            }
            doc.extra_streams = canon.extra_streams.clone();
            doc.hwpx_aux_entries = canon.hwpx_aux_entries.clone();
            doc.preview = canon.preview.clone();
            doc.header = canon.header.clone();
            doc.is_hwp3_variant = canon.is_hwp3_variant;
            doc.is_hwpx_variant = canon.is_hwpx_variant;
            doc.provenance = canon.provenance.clone();
            keep_known_doc_info_records(doc, canon);
            keep_known_section_tails(doc, canon);
            // 결과 다시 쓰기 강화: 모델에서 다시 쓰는 구역·DocInfo 의 날 바이트 자리(규약 §8.1). 원본 바이트를 그대로 쓰는
            // 구역(정본의 봉인된 바이트와 같다)은 건드리지 않는다 — 날 바이트도 정본 것이고, 바꾸면 그 바이트를 못 쓴다.
            let seen = self.raw_seen.as_ref().expect("track_raw_seen 뒤");
            let sealed = crate::model::section_tail::validate_preservation(doc).is_ok();
            for section in doc.sections.iter_mut().filter(|s| s.raw_stream.is_none()) {
                rewrite_raw::sanitize_section(section, seen, &mut changes);
            }
            if doc.doc_info.raw_stream.is_none() {
                rewrite_raw::sanitize_doc_info(&mut doc.doc_info, &mut doc.doc_properties, seen, &mut changes);
            }
            if changes.contains_key("SectionChild") && sealed {
                // 원본 바탕쪽 목록을 버렸으면 끝 목록 투영이 바뀐다 — 업스트림 바탕쪽 편집처럼 다시 봉인한다
                doc.seal_section_tail_provenance();
            }
            // 9단계 Q12 ②: 참조 없는 BinData 를 거르되, 정본에 이미 있는 항목(같은 저장소 번호)은 남긴다. 업스트림은 그림을 지워도
            // BinData 항목을 남기므로 정본 목록에는 참조 없는 항목이 있다 — 그것까지 거르면 다시 쓴 state 의 목록이 정본보다 짧아져
            // 범위 확인이 "기존 항목이 바뀜"으로 거절했다(그림 넣기·지우기 뒤 덧말·되돌리기, R5 `--objects` 500 중 134 실패).
            // 정본에 없는 새 항목은 여전히 참조가 없으면 거른다(state 로 딸려 온 쓰지 않는 바이트).
            let keep: std::collections::BTreeSet<u16> = canon.bin_data_content.iter().map(|c| c.id).collect();
            crate::document_core::prune_unreferenced_bin_data_except(doc, &keep);
        }
        tmp.source_format = self.inner.source_format;
        let out = match tmp.source_format {
            crate::parser::FileFormat::Hwpx => tmp.export_hwpx_native()?,
            _ => tmp.export_hwp_native()?,
        };
        Ok((pack_state(&out)?, changes))
    }

    fn roundtrip_hwpx(&self) -> bool {
        matches!(self.inner.source_format, crate::parser::FileFormat::Hwpx)
    }

    /// 왕복 점검의 저장 — 이 문서의 형식 계열로.
    fn roundtrip_export(&self, core: &DocumentCore) -> Result<Vec<u8>, HwpError> {
        if self.roundtrip_hwpx() {
            core.export_hwpx_native()
        } else {
            core.export_hwp_native()
        }
    }

    /// 7단계 B(docs/collab-stage7.md): 방을 열 때 배치 점검. 왕복 점검(S2)과 같은 두 바이트 — 지금 문서의 저장본(원본)과 원본
    /// 바이트 캐시를 모두 버리고 모델에서만 쓴 것 — 를 다시 읽어 **조판 결과**를 견준다: 업스트림 render-diff 의 핵심
    /// (`diagnostics::render_geom_diff::diff_render_geometry` — 쪽마다 렌더 트리 노드를 타입 LCS 로 맞춰 bbox 변위를 잰다,
    /// 파일 시스템을 쓰지 않는다). 판정은 업스트림 게이트와 같다: 쪽 수가 다르거나, 구조가 어긋난 쪽이 있거나(TextRun ±1 뿐인
    /// 경미한 것은 뺀다, #1773), 최대 변위가 1px 을 넘으면 경고. 이 문서는 바꾸지 않는다. 조판 환경은 부른 쪽의 것(정본 워커 =
    /// 엔진 기본 = bundled-only)이다.
    ///
    /// 통과면 None, 경고면 왕복 점검 `lost` 에 더할 항목 `{kind:"layout", count, detail, pages:[원본, 다시 쓴 것], maxDisp,
    /// worstPage}` — `count` 는 문제 쪽 수(쪽 수만 다르면 1), `maxDisp` 는 px(소수 둘째 자리), `worstPage` 는 1부터 센 쪽.
    /// 바로 앞에 왕복 점검을 불렀고 그 뒤 문서가 그대로면 그때 만든 두 바이트를 쓴다.
    pub fn layout_check(&self) -> Result<Option<Value>, HwpError> {
        use crate::diagnostics::render_geom_diff::diff_render_geometry;
        let orig = self.roundtrip_export(&self.inner)?;
        let cached = self.roundtrip_docs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        let (a, b) = match cached {
            Some(docs) if docs.orig == orig => (docs.a, docs.b),
            _ => {
                // 왕복 점검과 같은 두 문서: 저장본을 읽어 원본 바이트 캐시를 버린 것(조판은 같다)과, 그것을 모델에서만 쓴 것을 읽은 것
                let mut a = DocumentCore::from_bytes(&orig)?;
                if !self.roundtrip_hwpx() {
                    strip_raw_caches(&mut a.document);
                }
                let out = self.roundtrip_export(&a)?;
                let b = DocumentCore::from_bytes(&out)?;
                (a, b)
            }
        };
        Ok(layout_verdict(&diff_render_geometry(&a, &b)?))
    }

    /// 6단계 S2(docs/collab-stage6.md): 방을 열 때 왕복 점검. rhwp 는 저장할 때 손대지 않은 부분의 원본 바이트를 그대로
    /// 써서 "저장 후 비교"는 rhwp 가 모르는 기능이 있어도 통과한다. 그 부분을 편집하면 모델에서 다시 쓰므로, **원본 바이트
    /// 캐시를 모두 버리고 모델에서만 쓴 결과**를 지금 문서의 저장본(원본)과 견준다. 이 문서는 바꾸지 않는다.
    ///
    /// 결과 `{ok, lost: [{kind, count, detail}], irDiff}` — `kind`:
    /// - `ir`: 다시 읽은 모델의 차이(업스트림 저장 자기검증 `diff_exported_hwp(x)_documents` — 저장기가 다시 만드는 줄
    ///   캐시는 빼고 견준다). `count` = `irDiff`, `detail` = 앞의 몇 건.
    /// - `record`(HWP): 스트림(DocInfo·구역)마다 레코드 태그 멀티셋에서 사라진 레코드 — 파서가 모델에 남기지 않는 레코드.
    ///   `detail` = 태그별 개수.
    /// - `bindata`: 그림·첨부 데이터의 내용 멀티셋에서 사라진 것(HWP 는 업스트림 `hwp5_roundtrip_batch` 의 검사). 내용이 빈
    ///   항목은 잃을 것이 없어 뺀다([`drop_empty_bindata`]).
    /// - `ole-clsid`(HWP): BinData 안 OLE 개체의 루트 CLSID 가 사라진 것(같은 검사 — 한컴이 개체를 알아보지 못한다).
    /// - `cfb`(HWP): 저장본 CFB 구조(필수 스트림·구역 수). `package`(HWPX): 패키지 구조(업스트림 `check_package`).
    ///
    /// 버리는 캐시(HWP): 구역·DocInfo 원본 바이트와 그 봉인, DocInfo 항목별 원본 레코드(`raw_data`), 문서 속성 원본.
    /// 모델 안의 날 바이트 자리(개체 `ctrl_data_records` 등 — 편집해도 남는다)는 모델의 일부로 둔다. HWPX 저장기는 원본
    /// 캐시 없이 늘 모델(과 원문 조각)에서 쓰므로 그대로 저장한다.
    ///
    /// 원본을 받지 않으므로 9단계 P1 원본 대조는 하지 않는다 — 결과에 `sourceSkipped: "no-source"` 가 붙는다
    /// ([`Self::roundtrip_check_with_source`]).
    pub fn roundtrip_check(&self) -> Result<Value, HwpError> {
        self.roundtrip_check_with_source(None)
    }

    /// 9단계 P1(docs/collab-stage9.md): 올린 원본(`source`, 이 문서를 연 바이트)과 이 문서의 첫 저장(같은 형식)을 구조 단위로
    /// 견준다([`source_check`] — 조각·요소·글자, 스트림·레코드·머리 비트, 허용 목록은 그 모듈 머리). 이 문서는 바꾸지 않는다.
    /// 결과 `{entry, skipped?, reason?, weak?}` — `entry` 는 줄어든 것이 없으면 null, 있으면 왕복 점검 `lost` 에 더할
    /// `{kind:"source", count: 줄어든 항목 수, detail: 앞의 몇 개}`. 견주지 못했으면 `skipped`: `"format"`(원본과 첫 저장의 형식이
    /// 다름 — HWP3·HWPML 은 HWP5 로 저장한다) · `"unreadable"`(원본 zip·CFB 를 읽지 못함, `reason`). `weak: "lenient-cfb"` 는
    /// 원본 CFB 가 엄격한 읽기로 열리지 않아 rhwp 처럼 관대한 읽기로 견줬다는 것(스트림 경로를 이름으로 되찾는다).
    /// `lenient: [조각 이름…]`(10단계 R2, 앞의 8개)은 엄격한 읽기(이름공간까지 봄)가 거절해 rhwp 처럼 관대하게 읽어 센 원본 XML
    /// 조각이다(선언하지 않은 이름공간 접두어 — 요소는 모두 셌다). 그렇게도 못 읽은 조각은 `entry` 에 "원본의 … 를 읽지 못함"으로 든다.
    pub fn source_check(&self, source: &[u8]) -> Result<Value, HwpError> {
        let first = self.roundtrip_export(&self.inner)?;
        Ok(self.source_compare(source, &first))
    }

    /// 9단계 P1: 배포용(복사·인쇄 제한) HWP 문서인가(FileHeader 배포용 비트). rhwp 는 저장할 때 이 보호를 풀어 일반 문서로 쓴다.
    pub fn is_distribution(&self) -> bool {
        self.inner.document.header.distribution
    }

    /// 10단계 R3: HWP 3.0 문서로 열었는가. rhwp 는 HWP3 를 HWP5 로 저장하므로 올린 원본과 첫 저장을 견주지 못한다
    /// (`sourceSkipped: "format"`). 서버는 `COLLAB_ALLOW_HWP3` 가 꺼져 있으면(운영 꼴 기본) 이런 문서로 방을 만들지 않는다.
    pub fn is_hwp3(&self) -> bool {
        self.inner.source_format == crate::parser::FileFormat::Hwp3
    }

    fn source_compare(&self, source: &[u8], first: &[u8]) -> Value {
        use crate::parser::FileFormat;
        let hwpx = self.roundtrip_hwpx();
        let same = matches!(
            (crate::parser::detect_format(source), self.inner.source_format),
            (FileFormat::Hwpx, FileFormat::Hwpx) | (FileFormat::Hwp, FileFormat::Hwp)
        );
        if !same {
            return json!({ "entry": null, "skipped": "format" });
        }
        match source_check::compare(source, first, hwpx) {
            Err(reason) => json!({ "entry": null, "skipped": "unreadable", "reason": reason }),
            Ok(c) => {
                let entry = if c.shrinks.is_empty() {
                    Value::Null
                } else {
                    json!({ "kind": "source", "count": c.shrinks.len(), "detail": summarize(c.shrinks.iter().map(|s| s.label()), 4) })
                };
                let mut v = json!({ "entry": entry });
                if c.lenient {
                    v["weak"] = json!("lenient-cfb");
                }
                // 10단계 R2: 엄격한 읽기가 거절해 관대한 읽기로 센 원본 XML 조각(앞의 8개) — "원본은 읽혔는가"
                if !c.lenient_xml.is_empty() {
                    v["lenient"] = json!(c.lenient_xml.iter().take(8).collect::<Vec<_>>());
                }
                v
            }
        }
    }

    /// [`Self::roundtrip_check`] 에 원본 대조([`Self::source_check`])를 더한다(`source` 가 있을 때). 원본 대조의 잃음은 `lost` 에
    /// `kind: "source"` 로 들고, 견주지 못했으면 결과에 `sourceSkipped`(+`sourceReason`), 약하게 견줬으면 `sourceWeak`, 관대한
    /// 읽기로 센 원본 XML 조각이 있으면 `sourceLenient`(10단계 R2) 를 단다.
    /// `source` 가 없으면 `sourceSkipped: "no-source"` — 원본 대조를 하지 않았다는 표시다(`ok` 는 그대로 — 잃음이 아니라 못 본
    /// 것). 엔진을 직접 부르는 쪽이 원본 없이 부른 "통과"를 원본까지 견준 통과로 읽지 않게 한다.
    pub fn roundtrip_check_with_source(&self, source: Option<&[u8]>) -> Result<Value, HwpError> {
        use crate::diagnostics::hwp5_roundtrip_batch::{bindata_fingerprint, cfb_structure_ok, multiset_lost, nested_ole_clsid_fingerprint};
        let hwpx = self.roundtrip_hwpx();
        // 첫 저장(P2: 손실 보고와 함께 — 바이트는 roundtrip_export 와 같다)
        let (orig, mut export_report) = self.export_with_report(&self.inner)?;
        let source_result = source.map(|s| self.source_compare(s, &orig));
        let mut tmp = DocumentCore::from_bytes(&orig)?;
        // 10단계 R11: 첫 저장의 필드·메모 목록 — 방금 다시 읽은 문서로 견준다(더 읽지 않는다)
        field_check::add_to_summary(&mut export_report, field_check::check_reread(&self.inner, &tmp));
        let before = tmp.document.clone();
        if !hwpx {
            strip_raw_caches(&mut tmp.document);
        }
        let out = self.roundtrip_export(&tmp)?;
        let after_core = DocumentCore::from_bytes(&out)?;
        let after = &after_core.document;
        let mut lost: Vec<Value> = Vec::new();
        let mut push = |kind: &str, count: usize, detail: String| {
            if count > 0 {
                lost.push(if detail.is_empty() { json!({ "kind": kind, "count": count }) } else { json!({ "kind": kind, "count": count, "detail": detail }) });
            }
        };
        let diff = if hwpx {
            crate::serializer::hwpx::roundtrip::diff_exported_hwpx_documents(&before, &after)
        } else {
            crate::serializer::hwpx::roundtrip::diff_exported_hwp_documents(&before, &after)
        };
        let ir_diff = diff.differences.len();
        push("ir", ir_diff, summarize(diff.differences.iter().map(|d| d.to_string()), 3));
        if hwpx {
            let contents = |d: &Document| {
                let mut m: std::collections::BTreeMap<u64, usize> = std::collections::BTreeMap::new();
                for c in &d.bin_data_content {
                    *m.entry(bytes_hash(&c.data.load_shared())).or_default() += 1;
                }
                m
            };
            let (a, b) = (contents(&before), contents(&after));
            let n = multiset_lost(&a, &b);
            push("bindata", n, format!("{n}/{}", a.values().sum::<usize>()));
            let pkg = crate::serializer::hwpx::package_check::check_package(&out, &before);
            push("package", pkg.problems.len(), summarize(pkg.problems.iter().cloned(), 3));
        } else {
            let (records, detail) = lost_records(&before, &after);
            push("record", records, detail);
            if let (Some(mut a), Some(b)) = (bindata_fingerprint(&orig), bindata_fingerprint(&out)) {
                drop_empty_bindata(&mut a);
                let n = multiset_lost(&a, &b);
                push("bindata", n, format!("{n}/{}", a.values().sum::<usize>()));
            }
            if let (Some(a), Some(b)) = (nested_ole_clsid_fingerprint(&orig), nested_ole_clsid_fingerprint(&out)) {
                let n = multiset_lost(&a, &b);
                push("ole-clsid", n, format!("{n}/{}", a.values().sum::<usize>()));
            }
            let (ok, problems) = cfb_structure_ok(&out, before.sections.len());
            if !ok {
                push("cfb", 1, problems);
            }
        }
        let mut extra = serde_json::Map::new();
        // 9단계 P2: rhwp 가 첫 저장에서 스스로 알린 잃음(그림을 읽지 못해 빈 내용으로 저장 등) — 원본 대조 다음 자리
        if let Some(entry) = content_loss_entry(&export_report) {
            lost.insert(0, entry);
        }
        if let Some(src) = &source_result {
            if !src["entry"].is_null() {
                lost.insert(0, src["entry"].clone());
            }
            if let Some(why) = src.get("skipped") {
                extra.insert("sourceSkipped".into(), why.clone());
                if let Some(reason) = src.get("reason") {
                    extra.insert("sourceReason".into(), reason.clone());
                }
            }
            if let Some(weak) = src.get("weak") {
                extra.insert("sourceWeak".into(), weak.clone());
            }
            if let Some(lenient) = src.get("lenient") {
                extra.insert("sourceLenient".into(), lenient.clone());
            }
        } else {
            extra.insert("sourceSkipped".into(), json!("no-source"));
        }
        let mut result = json!({ "ok": lost.is_empty(), "lost": lost, "irDiff": ir_diff });
        result.as_object_mut().expect("객체").extend(extra);
        // 7단계 B: 이어 부르는 배치 점검이 쓴다 — 원본 쪽은 캐시를 버린 문서지만 조판은 모델만 본다(렌더러는 원본 바이트
        // 캐시를 읽지 않는다)
        *self.roundtrip_docs.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(RoundtripDocs { orig, a: tmp, b: after_core });
        Ok(result)
    }

    /// 5단계 D4 클라이언트 문: 글자 연산 호출(`method`·`args`, 호출 전)이 활성 누름틀(`active_field`) 안에 완전히 드는가.
    /// `insertTextLogical` 은 논리 오프셋을 텍스트 좌표로 바꿔 본다.
    pub fn field_contains_call(&self, method: &str, args: &[Value], active_field: &Value) -> Result<bool, HwpError> {
        if active_field.is_null() {
            return Ok(false);
        }
        let mut rec = json!({ "kind": "op", "m": method, "a": args });
        if method == "insertTextLogical" {
            let n = |i: usize| args.get(i).and_then(Value::as_u64).map(|v| v as usize).ok_or_else(|| bad_args(method, format!("인자 {i}")));
            let (off, after) = self.logical_to_text(n(0)?, n(1)?, n(2)?)?;
            let len = args.get(3).and_then(Value::as_str).map(|t| t.chars().count()).unwrap_or(0);
            rec["meta"] = json!({ "offset": off, "afterControl": after, "len": len });
        }
        Ok(match ot::parse_text(&rec) {
            Some(op) => confine::field_contains(self, &op, active_field),
            None => false,
        })
    }

    pub fn digest(&self) -> String {
        let doc = &self.inner.document;
        let mut props = doc.doc_properties.clone();
        props.caret_list_id = 0;
        props.caret_para_id = 0;
        props.caret_char_pos = 0;
        // S3-3: 원본 레코드 사본(`raw_data`)의 같은 세 필드(offset 14..26, serializer/doc_info.rs)도 지운다 — 내보낼
        // 때 캐럿이 실려 다시 읽은 쪽만 값이 달라진다(체크포인트·welcome 경로의 거짓 어긋남).
        if let Some(raw) = props.raw_data.as_mut() {
            if raw.len() >= 26 {
                raw[14..26].fill(0);
            }
        }
        let mut parts = Vec::with_capacity(32 * (1 + doc.sections.len()) + 34 * doc.bin_data_content.len() + 16);
        parts.extend_from_slice(&doc_info_model_digest(&doc.doc_info, &props));
        for section in &doc.sections {
            parts.extend_from_slice(&section_model_digest(section));
        }
        let bins = self.bin_data_hashes();
        parts.extend_from_slice(b"bindata");
        parts.extend_from_slice(&(bins.len() as u32).to_le_bytes());
        for (id, hash) in bins {
            parts.extend_from_slice(&id.to_le_bytes());
            parts.extend_from_slice(&hash);
        }
        // 9단계 Q11: 메모 답글 관계는 구역 모델 밖(`Document::memo_parents`)에 있어 위에서 보지 않는다. 저장되는 관계(업스트림
        // `live_links` — 답글·부모 메모가 모두 문서에 있는 것, 저장기가 이 순서로 쓴다)를 순서 그대로 더한다. 모델 목록을 그대로
        // 쓰지 않는 것은 글 지우기로 사라진 메모의 관계가 남을 수 있어서다(저장 때 걸러지고 판정 길도 live_links 로 견준다).
        let links = crate::model::memo_extended::live_links(doc);
        parts.extend_from_slice(b"memolinks");
        parts.extend_from_slice(&(links.len() as u32).to_le_bytes());
        for (id, parent) in links {
            parts.extend_from_slice(&id.to_le_bytes());
            parts.extend_from_slice(&parent.to_le_bytes());
        }
        bytes_digest(&parts).iter().map(|b| format!("{b:02x}")).collect()
    }

    /// BinData 항목별 `(id, 내용 해시)`, id 순.
    pub(crate) fn bin_data_hashes(&self) -> Vec<(u16, [u8; 32])> {
        let contents = &self.inner.document.bin_data_content;
        let mut order: Vec<usize> = (0..contents.len()).collect();
        order.sort_by_key(|&i| contents[i].id);
        let mut cache = self.bin_digest.lock().unwrap_or_else(|e| e.into_inner());
        let epoch = self.inner.bin_data_epoch;
        order.into_iter().map(|i| (contents[i].id, cache.item(epoch, &contents[i]))).collect()
    }

    /// S3-0 시험용: 저장 표현이 있는 BinData 의 내용을 실제로 꺼낸 누적 횟수.
    pub fn bin_digest_content_loads(&self) -> u64 {
        self.bin_digest.lock().unwrap_or_else(|e| e.into_inner()).content_loads
    }
}

fn parse_active_field(value: &Value) -> Result<Option<ActiveFieldInfo>, HwpError> {
    if value.is_null() {
        return Ok(None);
    }
    let g = |k: &str| {
        value
            .get(k)
            .and_then(Value::as_u64)
            .map(|v| v as usize)
            .ok_or_else(|| HwpError::RenderError(format!("activeField.{k} 가 없음")))
    };
    let cell_path = match value.get("cellPath") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .map(|t| {
                    let a = t
                        .as_array()
                        .filter(|a| a.len() == 3)
                        .ok_or_else(|| HwpError::RenderError("cellPath 항목".into()))?;
                    let u = |i: usize| a[i].as_u64().map(|v| v as usize).ok_or_else(|| HwpError::RenderError("cellPath 값".into()));
                    Ok((u(0)?, u(1)?, u(2)?))
                })
                .collect::<Result<Vec<_>, HwpError>>()?,
        ),
        Some(_) => return Err(HwpError::RenderError("cellPath 형식".into())),
    };
    Ok(Some(ActiveFieldInfo { section_idx: g("section")?, para_idx: g("para")?, control_idx: g("control")?, cell_path }))
}

impl From<DocumentCore> for CollabCore {
    fn from(inner: DocumentCore) -> Self {
        Self::new(inner)
    }
}

impl Deref for CollabCore {
    type Target = DocumentCore;
    fn deref(&self) -> &DocumentCore {
        &self.inner
    }
}

impl DerefMut for CollabCore {
    fn deref_mut(&mut self) -> &mut DocumentCore {
        &mut self.inner
    }
}
