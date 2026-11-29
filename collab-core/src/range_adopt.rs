//! 8단계 E2-b 뒤: 범위 확인의 범위 밖 문단을 정본 E 에서 받는다(docs/collab-stage8.md §기록 "R5 `--base` 섞기의 남은 거절").
//!
//! 범위 표시 state 의 범위 밖 문단은 적용 전과 같아야 한다. 그런데 내보내기가 **그때 조판 상태로** 쓰는 값은 보낸 쪽 C 와 정본 E 에서
//! 갈릴 수 있다 — 쓰는 조건이 세션 이력(예: "이번 세션에 그 표의 칸 문단을 다시 짰나")이라서다. 받는 쪽은 그 값을 다시 계산하지 않고
//! 저장값 그대로 쓴다(표 개체 높이 +3000HU → 0~3.43px, 줄 하나 `vertical_pos` +980 → 13.07px, 뒤 문단 전부 +980 → 최대 554.88px
//! 움직임 — 2026-11-29 잼). 그래서 비교에서 빼면 범위 밖에서 그 값만 몰래 바꾼 state 가 지나가 화면이 바뀐다.
//!
//! 대신 **그 값을 지운 내용이 같으면 정본 E 의 문단을 통째로 받아** S′ 를 만들고([`adopt_outside_range`]), 받은 문단이 있는
//! 쪽만 줄 세로 위치를 다시 잇는다: 범위는 앞 문단을 받았을 때 앞 끝이 움직인 만큼 평행 이동([`shift_after`] — 경계에서 편집이
//! 있었던 것이 아니라 앞 문단의 캐시만 E 의 것으로 바뀌었다), 범위 뒤는 뒤 문단을 받았거나 범위가 움직였을 때 보낸 쪽이 이은
//! 방식(범위 표시의 잇기 종류 [`Relink`])대로. 판정(`compare_hint`)은 바꾸지 않고 S′ 로 한다. 범위 뒤 문단의 세로 위치는 판정이 보지 않지만(`compare_section` 의 범위 뒤 vpos
//! 빼기) 보낸 쪽이 그 값을 바꾸면 그 문단을 받아 정본이 다시 이으므로, 그 값만 바꾸던 틈도 닫힌다.
//!
//! 범위 밖이 E 와 그대로 같으면 다시 잇지 않는다(S′ = S). 보낸 쪽 편집이 뒤 문단을 다시 잇지 않은 경우(업스트림 덧말 넣기
//! `insert_ruby_native` 는 줄을 키우고 뒤 문단을 옛 자리에 둔다, 981ce66b)도 그 값은 적용 전 그대로라 몰래 바꾼 값이 아니다 —
//! 정본이 고쳐 주면 R5 기본 섞기에서 범위 표시 state 의 약 30% 가 S′ ≠ S 가 된다(2026-11-29 잼).
//!
//! 지우는 값(업스트림 `export_hwp_native` 가 조판 상태로 쓰는 것, 981ce66b):
//! - `grown_table_heights` → `Table::sync_ctrl_height`: 표 개체 높이(`common.height`)와 개체 머리 바이트(`raw_ctrl_data` — 높이만
//!   바꾸고 봉인은 그대로라, 저장기가 그 표의 개체 머리를 모델에서 다시 짠다)
//! - `write_page_starts` → `shift_following`: 문단 줄의 `vertical_pos`
//! - `writeback_reflowed_table_frames`: 다시 짠 표 칸 문단 줄의 `vertical_pos`·tag bit 31(생성 줄 표지)
//! - 관리 줄 캐시(`managed_line_cache_updates`)는 (2′) 로 공동편집에서 없다
//!
//! 이 목록은 **받아들일지만** 정한다. 받는 문단은 E 의 것 통째라, 목록에 넉넉히 든 칸이 있어도 몰래 바꾼 값은 지나가지 못하고(E 값이
//! 들어간다), 목록에 빠진 칸이 있으면 거짓 거절이 된다(안전한 쪽). 업스트림을 올릴 때 `export_hwp_native` 에 조판 상태로 쓰는 값이
//! 새로 생기면 R5 `--base` 섞기의 거절로 드러난다.

use crate::document_core::DocumentCore;
use crate::model::control::Control;
use crate::model::document::Document;
use crate::model::paragraph::{LineSeg, Paragraph};
use crate::model::raw_provenance::record_digest;
use crate::renderer::composer::{paragraph_flow_end, recalculate_section_vpos};
use crate::renderer::style_resolver::ResolvedStyleSet;
use serde_json::Value;

/// 범위 표시의 잇기 종류(`range.relink`) — 보낸 쪽이 범위 뒤 문단의 줄 세로 위치를 어떻게 이었나. 정본은 범위 뒤 문단을 받으면
/// 같은 방식으로 잇는다(다르면 S′ ≠ S 로 보낸 쪽 값을 덮는다). 거짓 종류는 정본이 계산하는 두 배치 중 하나를 고를 뿐이다 — 두
/// 계산 모두 S 의 범위 문단·E 의 범위 밖 문단·정본 스타일만 쓴다.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Relink {
    /// 편집(없으면 이것): 업스트림 편집 계산([`relink_after`]) — 스타일 gap + 위아래 배치 점유로 다시 잇는다
    Edit,
    /// `"shift"`: 되돌리기 복원(U3·U3-b·재료 다시 만들기)의 평행 이동([`shift_after`]) — 저장 간격을 그대로 두고 옮긴다
    Shift,
}

impl Relink {
    /// 범위 표시의 `relink` 칸: 없거나 `"edit"` 이면 편집, `"shift"` 이면 평행 이동, 그 밖은 None(범위 표시 형식 거절)
    pub(crate) fn of(range: &Value) -> Option<Self> {
        match range.get("relink") {
            None => Some(Self::Edit),
            Some(v) => match v.as_str() {
                Some("edit") => Some(Self::Edit),
                Some("shift") => Some(Self::Shift),
                _ => None,
            },
        }
    }
}

/// 문단(과 그 안 표 칸 문단)에서 내보내기가 조판 상태로 쓰는 값을 지운다(모듈 설명의 목록).
fn strip_layout_writebacks(p: &mut Paragraph) {
    for seg in p.line_segs.iter_mut() {
        seg.vertical_pos = 0;
        seg.tag &= !LineSeg::TAG_IMPLEMENTATION_PROPERTY;
    }
    for control in p.controls.iter_mut() {
        if let Control::Table(table) = control {
            table.common.height = 0;
            // 높이를 바꾸면 봉인(`raw_ctrl_seal`)이 어긋나 저장기가 개체 머리를 원본 바이트 대신 모델에서 짠다(길이도 다를 수 있다 —
            // 받은 바이트 38 → 모델 42). 개체 머리의 뜻은 `common` 으로 견주고, 바이트는 받는 E 의 것을 쓴다.
            table.raw_ctrl_data.clear();
            for cell in table.cells.iter_mut() {
                for q in cell.paragraphs.iter_mut() {
                    strip_layout_writebacks(q);
                }
            }
        }
    }
}

fn stripped_digest(p: &Paragraph) -> [u8; 32] {
    let mut c = p.clone();
    strip_layout_writebacks(&mut c);
    record_digest(&c)
}

/// 문단 `idx` 이하에서 줄이 있는 마지막 문단의 흐름 end — 그 흐름에서 뒤 문단의 저장 세로 위치가 기준으로 삼는 값
/// ([`relink_after`]·[`shift_after`] 의 옛 end 로 넘긴다). 줄 있는 문단이 없으면 None.
pub(crate) fn flow_end_through(paras: &[Paragraph], idx: usize) -> Option<i32> {
    let end = (idx + 1).min(paras.len());
    paras[..end].iter().rev().find(|p| !p.line_segs.is_empty()).and_then(paragraph_flow_end)
}

/// 업스트림 편집 계산으로 잇기: `paras[at]` 의 위치는 이미 정해졌고 `paras[at+1..to]` 의 저장 위치는 `old_end`(그 흐름에서
/// `paras[at]` 이 가졌던 저장 end) 기준이다. 리셋(쪽·단 첫머리)은 `old_end` 로 판정해 그대로 두고, 아니면 `paras[at]` 의 새 end 에
/// 스타일 gap + #8440 점유로 이은 뒤 delta 를 이어 받는다(저장 간격 중 그 밖의 초과분은 버린다 — 편집이 같은 계산을 거친다). `paras[at]` 자신은 움직이지 않는다(조각의 첫 문단이라 앞이 없다 → delta 0). `at` 에 줄이 없으면 그
/// 앞에서 줄이 있는 마지막 문단으로 물러난다(`old_end` 도 [`flow_end_through`] 로 같게 물러난 값이어야 한다). 없으면 그대로 둔다.
#[allow(clippy::too_many_arguments)]
fn relink_after(paras: &mut [Paragraph], at: usize, to: usize, old_end: Option<i32>, styles: &ResolvedStyleSet, dpi: f64, hwp3: bool) {
    let Some(at) = paras[..=at].iter().rposition(|p| !p.line_segs.is_empty()) else {
        return;
    };
    if at + 1 < to {
        recalculate_section_vpos(&mut paras[at..to], 0, None, old_end, styles, dpi, hwp3);
    }
}

/// 되돌리기 복원용 평행 이동(cc-rhwp-f6 이 낸 꼴): `paras[at]`(줄이 없으면 그 앞에서 줄이 있는 마지막 문단으로 물러남)의 end 가
/// `old_end` 에서 움직인 만큼 `paras[at+1..to]` 의 모든 줄을 옮긴다. 저장 간격은 그대로 두고, 저장 첫 줄이 앞 문단의 저장 end 보다
/// 앞인 문단(쪽·단 리셋, 합성 줄 제외)에서 멈춘다. `old_end` 는 [`flow_end_through`] 로 같게 물러난 값이어야 한다.
pub(crate) fn shift_after(paras: &mut [Paragraph], at: usize, to: usize, old_end: Option<i32>) {
    if at >= paras.len() {
        return;
    }
    let Some(at) = paras[..=at].iter().rposition(|p| !p.line_segs.is_empty()) else {
        return;
    };
    let (Some(old), Some(new)) = (old_end, paragraph_flow_end(&paras[at])) else {
        return;
    };
    let delta = new - old;
    if delta == 0 {
        return;
    }
    let mut prev_stored_end = old;
    for pi in at + 1..to.min(paras.len()) {
        let Some(first) = paras[pi].line_segs.first() else {
            continue;
        };
        let original = first.tag & LineSeg::TAG_IMPLEMENTATION_PROPERTY == 0;
        if original && first.vertical_pos < prev_stored_end {
            break;
        }
        prev_stored_end = paragraph_flow_end(&paras[pi]).unwrap_or(prev_stored_end);
        for seg in &mut paras[pi].line_segs {
            seg.vertical_pos = seg.vertical_pos.saturating_add(delta);
        }
    }
}

/// 되돌리기 복원(U3 범위 복원·U3-b 조각 복원·재료 다시 만들기 — 보낸 쪽, cc-rhwp-f6): 구역 문단 `paras` 의 `[lo, lo+n)` 에 다른
/// 흐름에서 온 문단 `n` 개를 끼운 뒤, 범위는 앞 문단 끝이 움직인 만큼, 그 뒤 문단은 범위 끝이 움직인 만큼 평행 이동한다([`shift_after`]
/// 두 번 — 범위 표시의 잇기 종류 `"shift"`). 저장 간격·쪽·단 리셋은 다시 만들지 않으므로 편집 없이 제자리에 끼우면 항등이다.
///
/// - `prev_old_end`: 끼운 문단의 저장 위치가 기준으로 삼는 흐름(스냅샷·조각을 뜬 때·재료를 만든 때)에서 문단 `lo-1` 까지의 흐름 end
///   ([`flow_end_through`]). 없으면 범위는 그 자리에 둔다.
/// - `range_old_end`: 뒤 문단의 저장 위치가 기준으로 삼는 흐름(끼우기 전 지금 문서)에서 옛 범위 끝까지의 흐름 end. 없으면 뒤는 그대로.
///
/// 업스트림 편집 계산(`recalculate_section_vpos`, 끼운 범위를 새 문단으로)으로 이으면 되살린 문단의 쪽·단 리셋이 지워지고 바로 뒤 문단의
/// 위아래 배치 점유(#8440)가 사라진다 — 편집 없는 제자리 복원 123 사례 중 쪽 수 8·그림 53 이 바뀌었다(docs/collab-stage8.md 기록).
pub(crate) fn shift_range_vpos(paras: &mut [Paragraph], lo: usize, n: usize, prev_old_end: Option<i32>, range_old_end: Option<i32>) {
    if lo > 0 && n > 0 {
        shift_after(paras, lo - 1, lo + n, prev_old_end);
    }
    if let Some(at) = (lo + n).checked_sub(1) {
        if at + 1 < paras.len() {
            shift_after(paras, at, paras.len(), range_old_end);
        }
    }
}

/// 정본 쪽: 범위 표시 state 를 읽은 문서 `core`(= S)의 구역 `sec` 에서 범위 밖 문단(앞 `[0, lo)`, 뒤 E `[lo+before, ..)` → S
/// `[lo+after, ..)`)마다, 그대로는 E(`base`)와 다르고 내보내기 조판 값을 지운 내용은 같으면 E 의 문단으로 바꾸고, 받은 쪽의 줄 세로
/// 위치를 다시 잇는다(모듈 설명 — 범위 뒤는 `relink` 방식으로). 그래서 생긴 S′ 가 S 와 다르면 그 구역의 원본 바이트를 버리고 파생
/// 상태를 다시 짜고 true.
///
/// 모양(문단 수)이 범위와 맞지 않거나, 지운 내용도 다른 범위 밖 문단이 하나라도 있으면 **아무것도 바꾸지 않고** false — 판정이
/// 거절한다(거짓 표시를 S′ 로 고쳐 주지 않는다).
#[allow(clippy::too_many_arguments)]
pub(crate) fn adopt_outside_range(core: &mut DocumentCore, base: &Document, sec: usize, lo: usize, before: usize, after: usize, relink: Relink) -> bool {
    let (Some(e), Some(s)) = (base.sections.get(sec), core.document.sections.get(sec)) else {
        return false;
    };
    let (ne, ns) = (e.paragraphs.len(), s.paragraphs.len());
    if before == 0 || after == 0 || lo + before > ne || lo + after > ns || ne - before != ns - after {
        return false;
    }
    let mut take = Vec::new();
    for (i, j) in (0..lo).map(|i| (i, i)).chain((lo + before..ne).map(|i| (i, i + after - before))) {
        let (ep, sp) = (&e.paragraphs[i], &s.paragraphs[j]);
        if record_digest(ep) == record_digest(sp) {
            continue;
        }
        if stripped_digest(ep) != stripped_digest(sp) {
            return false;
        }
        take.push((i, j));
    }
    let was = record_digest(&s.paragraphs);
    let prev_old_end = lo.checked_sub(1).and_then(|p| flow_end_through(&s.paragraphs, p));
    let range_old_end = flow_end_through(&e.paragraphs, lo + before - 1);
    let hwp3 = core.document.layout_profile().hwp3_layout();
    let took_prefix = take.iter().any(|&(_, j)| j < lo);
    let took_suffix = take.iter().any(|&(_, j)| j >= lo + after);
    let s = &mut core.document.sections[sec];
    for (i, j) in take {
        s.paragraphs[j] = e.paragraphs[i].clone();
    }
    // 받은 문단이 있는 쪽만 다시 잇는다(모듈 설명): 범위는 앞 문단을 받았을 때 앞 끝이 움직인 만큼 평행 이동, 범위 뒤는 뒤 문단을
    // 받았거나 범위가 움직였을 때 범위 끝에서 보낸 쪽이 이은 방식대로
    let mut range_moved = false;
    if took_prefix {
        let range_was = record_digest(&&s.paragraphs[lo..lo + after]);
        shift_after(&mut s.paragraphs, lo - 1, lo + after, prev_old_end);
        range_moved = record_digest(&&s.paragraphs[lo..lo + after]) != range_was;
    }
    if (took_suffix || range_moved) && lo + after < s.paragraphs.len() {
        let len = s.paragraphs.len();
        match relink {
            Relink::Edit => relink_after(&mut s.paragraphs, lo + after - 1, len, range_old_end, &core.styles, core.dpi, hwp3),
            Relink::Shift => shift_after(&mut s.paragraphs, lo + after - 1, len, range_old_end),
        }
    }
    if record_digest(&s.paragraphs) == was {
        return false;
    }
    s.raw_stream = None;
    s.raw_provenance = None;
    core.rebuild_derived_state();
    true
}
