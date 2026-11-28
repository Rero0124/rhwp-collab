//! 8단계 E1: 내 미확정이 덧붙인 DocInfo 항목의 번호 다시 매기기 (docs/collab-stage8.md E1).
//!
//! DocInfo 목록에 덧붙인 항목의 번호는 원격 순서에 따라 달라진다. 미확정을 되감기 경로에서 다시 얹을 때 남이 그사이 같은
//! 목록에 덧붙였으면, 내 항목은 뒤로 밀린 번호가 된다. 여기서는 그 번호를 가리키는 참조를 새 번호로 고친다.
//!
//! - 다시 매기는 목록([`List`]): 글꼴(언어별), 테두리/배경, 탭, 글자 모양, 문단 번호, 글머리표, 문단 모양, 스타일. 이 순서가
//!   의존 순서다(앞 목록만 참조한다 — 스타일의 다음 스타일만 자기 목록을 가리킨다). BinData(그림)는 다시 매기지 않는다.
//! - 기준(base): 확정 스냅샷의 목록 길이. 기준보다 앞 번호는 확정된 항목이라 번호가 바뀌지 않는다(덧붙이기만 — 앞부분이
//!   그대로인지는 부르는 쪽이 [`super::undo_restore`] 의 DocInfo 표시로 본다). 기준 이상이 내 미확정이 덧붙인 항목이다.
//! - [`carry`]: 범위 state 의 재료 문단이 (항목을 거쳐) 가리키는 기준 이상 항목의 값을 떠 둔다.
//! - [`apply`]: 다시 만들 때 떠 둔 항목을 지금 문서 목록의 [기준, 끝)에서 뒤에서부터 같은 내용으로 찾고(앞서 다시 얹은 내 op
//!   가 만든 자리 — 뒤에 있다), 없으면 끝에 덧붙인 뒤 재료 문단의 참조를 새 번호로 고친다. 같은 내용은 저장 바이트로
//!   본다(DocInfo 표시와 같은 기준 — 직렬화기가 공개되지 않은 번호·글머리표는 원본 바이트를 뺀 모델 값).
//!
//! 참조 필드와 번호 규칙(0 기준 색인, 테두리·문단 머리는 1 기준이고 0 은 없음)은 업스트림 남의 문서 붙여넣기
//! (`document_core/commands/foreign_paste.rs` 의 `ForeignIdMap`·`RemapCtx`)와 같다. 문단 트리는 업스트림 `identity::walk`
//! 로 돈다(셀·캡션·글상자·머리말·각주·숨은 설명·메모·바탕쪽).

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};

use serde_json::Value;

use crate::model::control::Control;
use crate::model::document::DocInfo;
use crate::model::identity::walk::{walk, Node};
use crate::model::paragraph::{NumberingMarker, Paragraph};
use crate::model::style::{BorderFill, Bullet, CharShape, Font, HeadType, Numbering, ParaShape, Style, TabDef};

/// 다시 매기는 DocInfo 목록. 정렬 순서가 의존 순서다.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum List {
    Font(u8),
    BorderFill,
    TabDef,
    CharShape,
    Numbering,
    Bullet,
    ParaShape,
    Style,
}

impl List {
    /// 글꼴 밖 목록들의 길이(의존 순서).
    pub(crate) fn lens(info: &DocInfo) -> [usize; 7] {
        [List::BorderFill, List::TabDef, List::CharShape, List::Numbering, List::Bullet, List::ParaShape, List::Style].map(|l| len(info, l))
    }

    /// DocInfo 표시의 목록 이름(글꼴은 따로 센다).
    pub(crate) fn mark_name(self) -> Option<&'static str> {
        Some(match self {
            List::Font(_) => return None,
            List::BorderFill => "border_fills",
            List::TabDef => "tab_defs",
            List::CharShape => "char_shapes",
            List::Numbering => "numberings",
            List::Bullet => "bullets",
            List::ParaShape => "para_shapes",
            List::Style => "styles",
        })
    }
}

/// 떠 둔 항목 하나(모델 값 복제).
#[derive(Clone, Debug)]
pub(crate) enum Item {
    Font(Font),
    BorderFill(BorderFill),
    TabDef(TabDef),
    CharShape(CharShape),
    Numbering(Numbering),
    Bullet(Bullet),
    ParaShape(ParaShape),
    Style(Style),
}

/// 범위 state 재료에 담는 항목: (목록, 재료 때 번호, 값). 의존 순서로 정렬돼 있다.
pub(crate) type Carried = Vec<(List, usize, Item)>;

pub(crate) fn len(info: &DocInfo, l: List) -> usize {
    match l {
        List::Font(lang) => info.font_faces.get(lang as usize).map_or(0, Vec::len),
        List::BorderFill => info.border_fills.len(),
        List::TabDef => info.tab_defs.len(),
        List::CharShape => info.char_shapes.len(),
        List::Numbering => info.numberings.len(),
        List::Bullet => info.bullets.len(),
        List::ParaShape => info.para_shapes.len(),
        List::Style => info.styles.len(),
    }
}

fn get(info: &DocInfo, l: List, i: usize) -> Option<Item> {
    Some(match l {
        List::Font(lang) => Item::Font(info.font_faces.get(lang as usize)?.get(i)?.clone()),
        List::BorderFill => Item::BorderFill(info.border_fills.get(i)?.clone()),
        List::TabDef => Item::TabDef(info.tab_defs.get(i)?.clone()),
        List::CharShape => Item::CharShape(info.char_shapes.get(i)?.clone()),
        List::Numbering => Item::Numbering(info.numberings.get(i)?.clone()),
        List::Bullet => Item::Bullet(info.bullets.get(i)?.clone()),
        List::ParaShape => Item::ParaShape(info.para_shapes.get(i)?.clone()),
        List::Style => Item::Style(info.styles.get(i)?.clone()),
    })
}

/// 같은 항목인가를 보는 열쇠 — 저장할 때 쓰일 레코드 바이트. 세션 안에서 만든 항목은 저장 때 속성 비트를 필드에서 다시
/// 계산하므로(번호의 머리 속성 등), 모델 값으로 견주면 내보내기 → 다시 읽기를 지난 같은 항목도 달라 보인다.
pub(crate) fn key(item: &Item) -> Vec<u8> {
    use crate::serializer::doc_info as ser;
    match item {
        Item::Font(x) => ser::serialize_face_name(x),
        Item::BorderFill(x) => ser::serialize_border_fill(x),
        Item::TabDef(x) => ser::serialize_tab_def(x),
        Item::CharShape(x) => ser::serialize_char_shape(x),
        Item::Numbering(x) => numbering_key(x),
        Item::Bullet(x) => bullet_key(x),
        Item::ParaShape(x) => ser::serialize_para_shape(x),
        Item::Style(x) => ser::serialize_style(x),
    }
}

/// 번호·글머리표의 저장 바이트. 항목 직렬화기가 공개되지 않아 그 항목 하나만 든 DocInfo 를 직렬화한다(원본 바이트는 뺀다).
pub(crate) fn numbering_key(x: &Numbering) -> Vec<u8> {
    let mut info = DocInfo::default();
    let mut c = x.clone();
    c.raw_data = None;
    info.numberings.push(c);
    crate::serializer::doc_info::serialize_doc_info(&info, &crate::model::document::DocProperties::default())
}

pub(crate) fn bullet_key(x: &Bullet) -> Vec<u8> {
    let mut info = DocInfo::default();
    let mut c = x.clone();
    c.raw_data = None;
    info.bullets.push(c);
    crate::serializer::doc_info::serialize_doc_info(&info, &crate::model::document::DocProperties::default())
}

/// 목록 끝에 덧붙이고 새 번호를 돌려준다. 원본 바이트는 버린다(참조를 고쳤을 수 있다 — 저장은 모델에서 쓴다).
fn push(info: &mut DocInfo, l: List, item: Item) -> usize {
    info.raw_stream_dirty = true;
    macro_rules! put {
        ($list:expr, $x:expr) => {{
            let mut x = $x;
            x.raw_data = None;
            $list.push(x);
            $list.len() - 1
        }};
    }
    match (l, item) {
        (List::Font(lang), Item::Font(x)) => {
            while info.font_faces.len() <= lang as usize {
                info.font_faces.push(Vec::new());
            }
            put!(info.font_faces[lang as usize], x)
        }
        (_, Item::BorderFill(x)) => put!(info.border_fills, x),
        (_, Item::TabDef(x)) => put!(info.tab_defs, x),
        (_, Item::CharShape(x)) => put!(info.char_shapes, x),
        (_, Item::Numbering(x)) => put!(info.numberings, x),
        (_, Item::Bullet(x)) => put!(info.bullets, x),
        (_, Item::ParaShape(x)) => put!(info.para_shapes, x),
        (_, Item::Style(x)) => put!(info.styles, x),
        (_, Item::Font(_)) => unreachable!("글꼴은 언어 목록으로만 덧붙인다"),
    }
}

// ── 참조 순회 ────────────────────────────────────────────────────────────

/// 참조 하나를 본다: `f(목록, 0 기준 번호)` 가 `Some(새 번호)` 면 바꾼다. 값이 그 형에 들지 않으면 `overflow` 에 적는다.
type Visit<'a> = dyn FnMut(List, usize) -> Option<usize> + 'a;

struct Refs<'a, 'b> {
    f: &'a mut Visit<'b>,
    overflow: Option<String>,
}

impl Refs<'_, '_> {
    fn set<T: TryFrom<usize> + Copy + Into<u64>>(&mut self, v: &mut T, l: List, one_based: bool) {
        let raw: u64 = (*v).into();
        if one_based && raw == 0 {
            return; // 1 기준 참조의 0 은 없음
        }
        let idx = (if one_based { raw - 1 } else { raw }) as usize;
        let Some(n) = (self.f)(l, idx) else { return };
        match T::try_from(if one_based { n + 1 } else { n }) {
            Ok(x) => *v = x,
            Err(_) => {
                self.overflow.get_or_insert_with(|| format!("{l:?} 새 번호 {n} 가 참조 형을 넘음"));
            }
        }
    }

    fn char_shape(&mut self, v: &mut u32) {
        if *v != u32::MAX {
            self.set(v, List::CharShape, false); // u32::MAX 는 '없음'(글머리표·번호 머리의 기본 글자 모양)
        }
    }

    fn paragraphs(&mut self, paras: &mut [Paragraph], reset_markers: bool) {
        let _ = walk(paras, |node| {
            match node {
                Node::Paragraph(p) => {
                    self.set(&mut p.para_shape_id, List::ParaShape, false);
                    self.set(&mut p.style_id, List::Style, false);
                    for c in &mut p.char_shapes {
                        self.char_shape(&mut c.char_shape_id);
                    }
                    if reset_markers {
                        // 문단 머리(번호·글머리표) 표시 캐시 — 참조가 바뀌었을 수 있다
                        p.numbering_marker = NumberingMarker::Unresolved;
                    }
                }
                Node::Control(c) => match &mut **c {
                    Control::Table(t) => {
                        self.set(&mut t.border_fill_id, List::BorderFill, true);
                        for z in &mut t.zones {
                            self.set(&mut z.border_fill_id, List::BorderFill, true);
                        }
                        for cell in &mut t.cells {
                            self.set(&mut cell.border_fill_id, List::BorderFill, true);
                        }
                    }
                    Control::Field(field) => {
                        if let Some(r) = &mut field.guide_residue {
                            self.char_shape(&mut r.char_shape_id);
                        }
                    }
                    Control::CharOverlap(o) => {
                        for id in &mut o.char_shape_ids {
                            self.char_shape(id);
                        }
                    }
                    Control::Ruby(r) => self.set(&mut r.style_id_ref, List::Style, false),
                    _ => {}
                },
                _ => {}
            }
            Ok(())
        });
    }

    /// 항목 안의 참조. `next` 면 스타일의 다음 스타일도 본다.
    fn item(&mut self, item: &mut Item, next: bool) {
        match item {
            Item::CharShape(c) => {
                for (lang, id) in c.font_ids.iter_mut().enumerate() {
                    self.set(id, List::Font(lang as u8), false);
                }
                self.set(&mut c.border_fill_id, List::BorderFill, true);
            }
            Item::ParaShape(p) => {
                self.set(&mut p.tab_def_id, List::TabDef, false);
                let head = if p.head_type == HeadType::Bullet { List::Bullet } else { List::Numbering };
                self.set(&mut p.numbering_id, head, true);
                self.set(&mut p.border_fill_id, List::BorderFill, true);
            }
            Item::Numbering(n) => {
                for h in n.heads.iter_mut() {
                    self.char_shape(&mut h.char_shape_id);
                }
            }
            Item::Bullet(b) => self.char_shape(&mut b.char_shape_id),
            Item::Style(s) => {
                self.set(&mut s.para_shape_id, List::ParaShape, false);
                self.set(&mut s.char_shape_id, List::CharShape, false);
                if next {
                    self.set(&mut s.next_style_id, List::Style, false);
                }
            }
            Item::Font(_) | Item::BorderFill(_) | Item::TabDef(_) => {}
        }
    }
}

fn with_refs<R>(f: &mut Visit<'_>, run: impl FnOnce(&mut Refs<'_, '_>) -> R) -> (R, Option<String>) {
    let mut r = Refs { f, overflow: None };
    let out = run(&mut r);
    (out, r.overflow)
}

// ── 닫힘과 다시 매기기 (재료·op 인자가 같이 쓴다) ────────────────────────

/// `seeds` 와 그 항목들이 (안쪽 참조로) 가리키는 기준 이상 항목을 `fetch` 로 떠 온다(의존 순서). `fetch` 가 못 주는 항목은
/// `strict` 면 오류(그 번호), 아니면 담지 않는다(목록 밖을 가리키던 참조 — 다시 매길 때도 그대로 둔다).
fn close(seeds: impl IntoIterator<Item = (List, usize)>, base: &dyn Fn(List) -> usize, fetch: &dyn Fn(List, usize) -> Option<Item>, strict: bool) -> Result<Carried, (List, usize)> {
    let mut want: BTreeSet<(List, usize)> = BTreeSet::new();
    let mut stack: Vec<(List, usize)> = Vec::new();
    for x in seeds {
        if x.1 >= base(x.0) && want.insert(x) {
            stack.push(x);
        }
    }
    let mut got: HashMap<(List, usize), Item> = HashMap::new();
    while let Some((l, i)) = stack.pop() {
        let Some(mut it) = fetch(l, i) else {
            if strict {
                return Err((l, i));
            }
            want.remove(&(l, i));
            continue;
        };
        let mut found = Vec::new();
        {
            let mut note = |l2: List, j: usize| {
                if j >= base(l2) && !want.contains(&(l2, j)) {
                    found.push((l2, j));
                }
                None
            };
            with_refs(&mut note, |r| r.item(&mut it, true));
        }
        got.insert((l, i), it);
        for x in found {
            if want.insert(x) {
                stack.push(x);
            }
        }
    }
    Ok(want.into_iter().filter_map(|k| Some((k.0, k.1, got.remove(&k)?))).collect())
}

/// 재료 문단 `paras` 가 (항목을 거쳐) 가리키는 항목 중 번호가 기준(`base`) 이상이고 지금 목록 안에 있는 것을 `now` 에서
/// 떠 온다(의존 순서). 목록 밖을 가리키던 참조는 담지 않는다(다시 만들 때도 그대로 둔다).
pub(crate) fn carry(now: &DocInfo, base: &dyn Fn(List) -> usize, paras: &mut [Paragraph]) -> Carried {
    let mut seeds = Vec::new();
    {
        let mut note = |l: List, i: usize| {
            seeds.push((l, i));
            None
        };
        with_refs(&mut note, |r| r.paragraphs(paras, false));
    }
    close(seeds, base, &|l, i| get(now, l, i), false).unwrap_or_default()
}

/// 떠 둔 항목(`carried`)을 지금 문서 `now` 에 다시 매기고 재료 문단 `paras` 의 참조를 새 번호로 고친다. 항목마다 안쪽
/// 참조를 먼저 고친 뒤 [기준, 끝)에서 뒤에서부터 같은 내용을 찾고, 없으면 끝에 덧붙인다. 덧붙였으면 `true`.
/// 기준 미만 참조·떠 두지 않은 참조(목록 밖)는 그대로 둔다. 새 번호가 참조 형을 넘으면 오류이고, 그때는 덧붙인 항목을
/// 되돌린다(DocInfo 는 부르기 전과 같다 — 실패한 state 를 버린 뒤의 문서가 정본과 같아야 한다).
pub(crate) fn apply(now: &mut DocInfo, base: &dyn Fn(List) -> usize, carried: &[(List, usize, Item)], paras: &mut [Paragraph]) -> Result<bool, String> {
    let dirty = now.raw_stream_dirty;
    let mut log = Vec::new();
    let done = resolve(now, base, carried, Missing::Push, &mut log).and_then(|map| {
        let (_, overflow) = {
            let mut look = |l: List, j: usize| if j < base(l) { None } else { map.get(&(l, j)).copied() };
            with_refs(&mut look, |r| r.paragraphs(paras, true))
        };
        overflow.map_or(Ok(()), Err)
    });
    match done {
        Ok(()) => Ok(!log.is_empty()),
        Err(e) => {
            for l in log.into_iter().rev() {
                match l {
                    List::Font(lang) => drop(now.font_faces[lang as usize].pop()),
                    List::BorderFill => drop(now.border_fills.pop()),
                    List::TabDef => drop(now.tab_defs.pop()),
                    List::CharShape => drop(now.char_shapes.pop()),
                    List::Numbering => drop(now.numberings.pop()),
                    List::Bullet => drop(now.bullets.pop()),
                    List::ParaShape => drop(now.para_shapes.pop()),
                    List::Style => drop(now.styles.pop()),
                }
            }
            now.raw_stream_dirty = dirty;
            Err(e)
        }
    }
}

/// 찾지 못한 항목을 어떻게 하는가.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Missing {
    /// 끝에 덧붙인다(범위 state 재료 — 바이트에 실린다)
    Push,
    /// 오류(op 인자 — 정본이 모르는 덧붙임을 엔진이 만들 수 없다)
    Fail,
    /// 지도에서 뺀다(되돌리기 기록의 번호 — 그 단계를 막는다)
    Skip,
}

/// `carried` 의 옛 번호 → 지금 문서의 새 번호. 찾지 못한 항목은 `missing` 에 따라 끝에 덧붙이거나(`log` 에 적는다),
/// 오류이거나, 지도에서 뺀다.
fn resolve(now: &mut DocInfo, base: &dyn Fn(List) -> usize, carried: &[(List, usize, Item)], missing: Missing, log: &mut Vec<List>) -> Result<HashMap<(List, usize), usize>, String> {
    let mut map: HashMap<(List, usize), usize> = HashMap::new();
    // 덧붙인 스타일 중 다음 스타일이 아직 매기지 않은(뒤) 스타일인 것 — 다 매긴 뒤 되짚는다
    let mut later: Vec<(usize, usize)> = Vec::new();
    for (l, old, item) in carried {
        let mut it = item.clone();
        let (_, overflow) = {
            let mut look = |l2: List, j: usize| if j < base(l2) { None } else { map.get(&(l2, j)).copied() };
            with_refs(&mut look, |r| r.item(&mut it, false))
        };
        if let Some(e) = overflow {
            return Err(e);
        }
        let from = base(*l).min(len(now, *l));
        // 스타일의 다음 스타일: 기준 미만은 그대로, 자기 자신은 후보 번호, 매긴 것은 새 번호, 아직이면 맞춰 볼 수 없다
        let next_of = |cand: usize| -> Option<u8> {
            let Item::Style(s) = item else { return None };
            let n = s.next_style_id as usize;
            let v = if n < base(List::Style) {
                n
            } else if n == *old {
                cand
            } else {
                *map.get(&(List::Style, n))?
            };
            u8::try_from(v).ok()
        };
        let plain = !matches!(item, Item::Style(_));
        let want = plain.then(|| key(&it));
        let found = (from..len(now, *l)).rev().find(|&j| {
            let Some(cur) = get(now, *l, j) else { return false };
            match &want {
                Some(k) => key(&cur) == *k,
                None => {
                    let (Item::Style(s), Some(n)) = (&mut it, next_of(j)) else { return false };
                    s.next_style_id = n;
                    key(&cur) == key(&Item::Style(s.clone()))
                }
            }
        });
        let new = match found {
            Some(j) => j,
            None if missing == Missing::Fail => return Err(format!("덧붙인 서식 항목을 찾지 못함({l:?} #{old})")),
            None if missing == Missing::Skip => continue,
            None => {
                let cand = len(now, *l);
                if let (Item::Style(s), Item::Style(orig)) = (&mut it, item) {
                    match next_of(cand) {
                        Some(n) => s.next_style_id = n,
                        None => later.push((cand, orig.next_style_id as usize)),
                    }
                }
                log.push(*l);
                push(now, *l, it)
            }
        };
        map.insert((*l, *old), new);
    }
    for (at, next_old) in later {
        let n = map.get(&(List::Style, next_old)).copied().unwrap_or(next_old);
        now.styles[at].next_style_id = u8::try_from(n).map_err(|_| format!("다음 스타일 새 번호 {n} 가 참조 형을 넘음"))?;
    }
    Ok(map)
}

// ── op 인자 안의 번호 (되감기 재적용) ─────────────────────────────────────

/// 되감기 직전 문서(확정 + 확정분 + 미확정을 얹은 문서)에서 확정 스냅샷 길이 이상 항목을 떠 둔 것과, 확정분을 다시 얹은 뒤의
/// 목록 길이(옛 기준 — 그보다 앞 번호는 되감기 뒤에도 같다).
struct Keep {
    tail: HashMap<(List, usize), Item>,
    base: Option<HashMap<List, usize>>,
}

thread_local! {
    static KEEPS: RefCell<(u32, HashMap<u32, Keep>)> = RefCell::new((1, HashMap::new()));
}

/// 다시 매기는 모든 목록(글꼴은 언어마다).
fn all_lists(info: &DocInfo) -> Vec<List> {
    let mut out: Vec<List> = (0..info.font_faces.len()).map(|lang| List::Font(lang as u8)).collect();
    out.extend([List::BorderFill, List::TabDef, List::CharShape, List::Numbering, List::Bullet, List::ParaShape, List::Style]);
    out
}

fn lens_of(info: &DocInfo) -> HashMap<List, usize> {
    all_lists(info).into_iter().map(|l| (l, len(info, l))).collect()
}

/// 지금 DocInfo `old` 에서 확정 스냅샷 `confirmed` 의 목록 길이 이상 항목을 떠 둔다(되감기 직전에).
pub(crate) fn keep(old: &DocInfo, confirmed: &DocInfo) -> u32 {
    let mut tail = HashMap::new();
    for l in all_lists(old) {
        for i in len(confirmed, l)..len(old, l) {
            if let Some(it) = get(old, l, i) {
                tail.insert((l, i), it);
            }
        }
    }
    KEEPS.with(|k| {
        let mut k = k.borrow_mut();
        let id = k.0;
        k.0 = k.0.wrapping_add(1).max(1);
        k.1.insert(id, Keep { tail, base: None });
        id
    })
}

/// 확정분을 다시 얹은 뒤의 목록 길이를 옛 기준으로 적는다(원격을 얹기 전에).
pub(crate) fn keep_base(id: u32, now: &DocInfo) -> Result<(), String> {
    KEEPS.with(|k| match k.borrow_mut().1.get_mut(&id) {
        Some(x) => {
            x.base = Some(lens_of(now));
            Ok(())
        }
        None => Err(format!("떠 둔 서식 항목 {id} 없음")),
    })
}

pub(crate) fn keep_discard(id: u32) {
    KEEPS.with(|k| {
        k.borrow_mut().1.remove(&id);
    });
}

/// 시험용: 살아 있는 떠 둔 것의 수.
pub(crate) fn keep_count() -> usize {
    KEEPS.with(|k| k.borrow().1.len())
}

/// 목록 이름(분류표 `refs` 의 `list`).
fn list_named(name: &str) -> Option<List> {
    Some(match name {
        "charShape" => List::CharShape,
        "paraShape" => List::ParaShape,
        "style" => List::Style,
        "numbering" => List::Numbering,
        "bullet" => List::Bullet,
        "borderFill" => List::BorderFill,
        "tabDef" => List::TabDef,
        "font" => List::Font(0),
        _ => return None,
    })
}

/// 1 기준 참조(0 = 없음)인 목록 — 테두리/배경과 문단 머리(번호·글머리표).
fn one_based(l: List) -> bool {
    matches!(l, List::BorderFill | List::Numbering | List::Bullet)
}

/// JSON 값 하나(숫자)를 참조로 본다.
fn visit_num(v: &mut Value, l: List, f: &mut Visit<'_>) -> Result<bool, String> {
    let Some(raw) = v.as_u64() else { return Ok(false) };
    let ob = one_based(l);
    if ob && raw == 0 {
        return Ok(false);
    }
    let idx = (if ob { raw - 1 } else { raw }) as usize;
    let Some(n) = f(l, idx) else { return Ok(false) };
    let out = if ob { n + 1 } else { n };
    if out as u64 == raw {
        return Ok(false);
    }
    *v = Value::from(out as u64);
    Ok(true)
}

/// 분류표 `refs` 의 JSON 모양 하나를 돈다(바꿨으면 `true`).
fn visit_json(shape: &str, v: &mut Value, f: &mut Visit<'_>) -> Result<bool, String> {
    let mut changed = false;
    let mut one = |v: Option<&mut Value>, l: List, f: &mut Visit<'_>| -> Result<(), String> {
        if let Some(v) = v {
            changed |= visit_num(v, l, f)?;
        }
        Ok(())
    };
    match shape {
        // 글자 모양 고침: 글꼴(fontId 는 한글 목록 번호, fontIds 는 언어마다), 글자 테두리/배경
        "charMods" => {
            one(v.get_mut("fontId"), List::Font(0), f)?;
            if let Some(Value::Array(ids)) = v.get_mut("fontIds") {
                for (lang, id) in ids.iter_mut().enumerate() {
                    one(Some(id), List::Font(lang as u8), f)?;
                }
            }
            one(v.get_mut("borderFillId"), List::BorderFill, f)?;
        }
        // 문단 모양 고침: 문단 머리(머리 종류가 글머리표면 글머리표, 번호·개요면 번호 — 머리 종류가 없으면 정할 수 없어 그대로)
        "paraMods" => {
            let head = match v.get("headType").and_then(Value::as_str) {
                Some("Bullet") => Some(List::Bullet),
                Some("Number") | Some("Outline") => Some(List::Numbering),
                _ => None,
            };
            if let Some(h) = head {
                one(v.get_mut("numberingId"), h, f)?;
            }
            one(v.get_mut("borderFillId"), List::BorderFill, f)?;
        }
        // 글자 모양 구간 [{startOffset, endOffset, charShapeId}]
        "runs" => {
            if let Value::Array(runs) = v {
                for r in runs {
                    one(r.get_mut("charShapeId"), List::CharShape, f)?;
                }
            }
        }
        // 나눔의 사라진 문단 머리(병합 되돌리기)
        "paraMeta" => {
            one(v.get_mut("para_shape_id"), List::ParaShape, f)?;
            one(v.get_mut("style_id"), List::Style, f)?;
        }
        "cellProps" => one(v.get_mut("borderFillId"), List::BorderFill, f)?,
        // 셀 테두리·배경 번호 되돌리기 {cells:[{cellIdx,id}], zones:[{..,id}]}
        "cellBorderFillIds" => {
            for key in ["cells", "zones"] {
                if let Some(Value::Array(xs)) = v.get_mut(key) {
                    for x in xs {
                        one(x.get_mut("id"), List::BorderFill, f)?;
                    }
                }
            }
        }
        // 스타일 만들기·고치기: 다음 스타일, 바탕 모양
        "style" => {
            one(v.get_mut("nextStyleId"), List::Style, f)?;
            one(v.get_mut("baseParaShapeId"), List::ParaShape, f)?;
            one(v.get_mut("baseCharShapeId"), List::CharShape, f)?;
        }
        other => return Err(format!("분류표 refs 의 모르는 JSON 모양 {other}")),
    }
    Ok(changed)
}

/// 기록 인자 `args` 의 번호 참조(분류표 `refs`: `{arg, list}` 숫자 인자 | `{arg, json}` JSON 문자열 인자)를 돈다.
fn visit_args(refs: &[Value], args: &mut [Value], f: &mut Visit<'_>) -> Result<bool, String> {
    let mut changed = false;
    for r in refs {
        let Some(i) = r.get("arg").and_then(Value::as_u64).map(|v| v as usize) else { return Err("분류표 refs 형식".into()) };
        let Some(a) = args.get_mut(i) else { continue };
        if let Some(name) = r.get("list").and_then(Value::as_str) {
            let l = list_named(name).ok_or_else(|| format!("분류표 refs 의 모르는 목록 {name}"))?;
            changed |= visit_num(a, l, f)?;
        } else if let Some(shape) = r.get("json").and_then(Value::as_str) {
            let Value::String(text) = a else { continue }; // null·빈 값은 참조가 없다
            let Ok(mut v) = serde_json::from_str::<Value>(text) else { continue };
            if visit_json(shape, &mut v, f)? {
                *a = Value::String(v.to_string());
                changed = true;
            }
        } else {
            return Err("분류표 refs 형식".into());
        }
    }
    Ok(changed)
}

/// 되감기 재적용 때 op 하나의 번호 인자를 다시 매긴다. 옛 기준보다 앞 번호는 그대로, 이상이면(내 미확정이 덧붙인 항목)
/// 떠 둔 값과 같은 항목을 지금 목록의 [옛 기준, 끝)에서 뒤에서부터 찾는다(앞서 다시 얹은 내 기록이 만든 자리). 못
/// 찾으면 오류(그 항목을 만든 기록이 버려졌다 — 엔진이 이 op 를 버린다). 바뀌었으면 새 인자.
pub(crate) fn renum_args(id: u32, now: &mut DocInfo, refs: &[Value], args: &[Value]) -> Result<Option<Vec<Value>>, String> {
    KEEPS.with(|k| {
        let k = k.borrow();
        let keep = k.1.get(&id).ok_or_else(|| format!("떠 둔 서식 항목 {id} 없음"))?;
        let lens = keep.base.as_ref().ok_or("떠 둔 서식 항목의 옛 기준이 없음")?;
        let base = |l: List| lens.get(&l).copied().unwrap_or(0);
        let mut out = args.to_vec();
        let mut seeds = Vec::new();
        {
            let mut note = |l: List, i: usize| {
                seeds.push((l, i));
                None
            };
            visit_args(refs, &mut out, &mut note)?;
        }
        if !seeds.iter().any(|&(l, i)| i >= base(l)) {
            return Ok(None);
        }
        let carried = close(seeds, &base, &|l, i| keep.tail.get(&(l, i)).cloned(), true)
            .map_err(|(l, i)| format!("덧붙인 서식 항목을 되감기 전 문서에서 찾지 못함({l:?} #{i})"))?;
        let map = resolve(now, &base, &carried, Missing::Fail, &mut Vec::new())?;
        let mut look = |l: List, j: usize| if j < base(l) { None } else { map.get(&(l, j)).copied() };
        Ok(visit_args(refs, &mut out, &mut look)?.then_some(out))
    })
}

/// 되감기 재적용이 끝난 뒤: 떠 둔 내 미확정 항목(옛 기준 이상)마다 옛 번호 → 지금 번호. 지금 문서에서 찾지 못한 항목(만든
/// 기록이 버려짐)은 `None`. 번호는 참조 값으로 준다(테두리/배경·번호·글머리표는 1 기준). 바뀌지 않은 항목은 뺀다. 되돌리기
/// 기록이 들고 있는 번호를 고치는 데 쓴다(확정된 항목은 번호가 굳으므로 들지 않는다).
pub(crate) fn renum_map(id: u32, now: &mut DocInfo) -> Result<Vec<(List, usize, Option<usize>)>, String> {
    KEEPS.with(|k| {
        let k = k.borrow();
        let keep = k.1.get(&id).ok_or_else(|| format!("떠 둔 서식 항목 {id} 없음"))?;
        let lens = keep.base.as_ref().ok_or("떠 둔 서식 항목의 옛 기준이 없음")?;
        let base = |l: List| lens.get(&l).copied().unwrap_or(0);
        let mine: Vec<(List, usize)> = keep.tail.keys().copied().filter(|&(l, i)| i >= base(l)).collect();
        if mine.is_empty() {
            return Ok(Vec::new());
        }
        let carried = close(mine.iter().copied(), &base, &|l, i| keep.tail.get(&(l, i)).cloned(), false).unwrap_or_default();
        let map = resolve(now, &base, &carried, Missing::Skip, &mut Vec::new())?;
        let shift = |l: List, i: usize| if one_based(l) { i + 1 } else { i };
        let mut out: Vec<(List, usize, Option<usize>)> = mine
            .into_iter()
            .filter_map(|(l, i)| {
                let new = map.get(&(l, i)).copied();
                (new != Some(i)).then(|| (l, shift(l, i), new.map(|n| shift(l, n))))
            })
            .collect();
        out.sort();
        Ok(out)
    })
}

fn err(detail: impl std::fmt::Display) -> crate::error::HwpError {
    crate::error::HwpError::RenderError(format!("번호 다시 매기기: {detail}"))
}

impl crate::collab::CollabCore {
    /// 8단계 E1: 되감기 직전에 부른다 — 지금 문서에서 확정 스냅샷 `confirmed` 의 목록 길이 이상 서식 항목(확정분과 내
    /// 미확정이 덧붙인 것)을 떠 둔다. 엔진은 되감기·재적용이 끝나면 [`renum_discard`](Self::renum_discard) 한다.
    pub fn renum_keep(&self, confirmed: u32) -> Result<u32, crate::error::HwpError> {
        let s = self.snapshots.iter().find(|(id, _)| *id == confirmed).map(|(_, s)| &s.document).ok_or_else(|| err(format!("collab 스냅샷 {confirmed} 없음")))?;
        Ok(keep(&self.inner.document.doc_info, &s.doc_info))
    }

    /// 확정분을 다시 얹은 뒤(원격을 얹기 전) 부른다 — 그때의 목록 길이가 옛 기준이다.
    pub fn renum_base(&self, id: u32) -> Result<(), crate::error::HwpError> {
        keep_base(id, &self.inner.document.doc_info).map_err(err)
    }

    /// 다시 얹을 op 하나의 번호 인자(`refs`, 분류표)를 지금 문서에 맞춘 인자 JSON. 바뀌지 않았으면 빈 문자열, 찾지 못하면 오류.
    pub fn renum_args_json(&mut self, id: u32, args: &Value, refs: &Value) -> Result<String, crate::error::HwpError> {
        let (Some(args), Some(refs)) = (args.as_array(), refs.as_array()) else { return Err(err("인자·refs 는 배열이어야 함")) };
        Ok(match renum_args(id, &mut self.inner.document.doc_info, refs, args).map_err(err)? {
            Some(out) => Value::Array(out).to_string(),
            None => String::new(),
        })
    }

    pub fn renum_discard(&self, id: u32) {
        keep_discard(id);
    }

    /// 되감기 재적용이 끝난 뒤: 내 미확정 서식 항목의 옛 번호 → 지금 번호 `[{list, lang?, old, new|null}]`(참조 값).
    pub fn renum_map_json(&mut self, id: u32) -> Result<String, crate::error::HwpError> {
        let name = |l: List| match l {
            List::Font(_) => "font",
            List::BorderFill => "borderFill",
            List::TabDef => "tabDef",
            List::CharShape => "charShape",
            List::Numbering => "numbering",
            List::Bullet => "bullet",
            List::ParaShape => "paraShape",
            List::Style => "style",
        };
        let rows = renum_map(id, &mut self.inner.document.doc_info).map_err(err)?;
        Ok(Value::Array(
            rows.into_iter()
                .map(|(l, old, new)| {
                    let mut v = serde_json::json!({ "list": name(l), "old": old, "new": new });
                    if let List::Font(lang) = l {
                        v["lang"] = Value::from(lang);
                    }
                    v
                })
                .collect(),
        )
        .to_string())
    }
}

// ── JS 표면 ──────────────────────────────────────────────────────────────

#[cfg(feature = "wasm-api")]
mod js {
    use serde_json::Value;
    use wasm_bindgen::prelude::*;

    use crate::wasm_api::HwpDocument;

    fn js_err(e: impl std::fmt::Display) -> JsValue {
        JsValue::from_str(&e.to_string())
    }

    fn parse(json: &str, what: &str) -> Result<Value, JsValue> {
        serde_json::from_str(json).map_err(|e| JsValue::from_str(&format!("{what} JSON 해석 실패: {e}")))
    }

    #[wasm_bindgen]
    impl HwpDocument {
        /// 8단계 E1: 되감기 직전 — 확정 스냅샷 길이 이상 서식 항목을 떠 둔다. 번호를 돌려준다.
        #[wasm_bindgen(js_name = collabRenumKeep)]
        pub fn collab_renum_keep(&self, confirmed: u32) -> Result<u32, JsValue> {
            self.renum_keep(confirmed).map_err(js_err)
        }

        /// 8단계 E1: 확정분을 다시 얹은 뒤 — 옛 기준(목록 길이)을 적는다.
        #[wasm_bindgen(js_name = collabRenumBase)]
        pub fn collab_renum_base(&self, keep: u32) -> Result<(), JsValue> {
            self.renum_base(keep).map_err(js_err)
        }

        /// 8단계 E1: 다시 얹을 op 의 번호 인자를 고친 인자 JSON(바뀌지 않았으면 빈 문자열). 찾지 못하면 오류.
        #[wasm_bindgen(js_name = collabRenumArgs)]
        pub fn collab_renum_args(&mut self, keep: u32, args_json: &str, refs_json: &str) -> Result<String, JsValue> {
            let (args, refs) = (parse(args_json, "args")?, parse(refs_json, "refs")?);
            self.renum_args_json(keep, &args, &refs).map_err(js_err)
        }

        /// 8단계 E1: 되감기 재적용 뒤 — 내 미확정 서식 항목의 옛 번호 → 지금 번호(되돌리기 기록의 번호를 고친다).
        #[wasm_bindgen(js_name = collabRenumMap)]
        pub fn collab_renum_map(&mut self, keep: u32) -> Result<String, JsValue> {
            self.renum_map_json(keep).map_err(js_err)
        }

        #[wasm_bindgen(js_name = collabRenumDiscard)]
        pub fn collab_renum_discard(&self, keep: u32) {
            self.renum_discard(keep);
        }

        /// 8단계 E1 시험용: 살아 있는 떠 둔 것의 수.
        #[wasm_bindgen(js_name = collabRenumKeepCount)]
        pub fn collab_renum_keep_count(&self) -> u32 {
            super::keep_count() as u32
        }
    }
}

#[cfg(test)]
#[path = "renum_tests.rs"]
mod tests;
