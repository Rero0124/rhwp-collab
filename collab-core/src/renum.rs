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

use std::collections::{BTreeSet, HashMap};

use crate::model::control::Control;
use crate::model::document::DocInfo;
use crate::model::identity::walk::{walk, Node};
use crate::model::paragraph::{NumberingMarker, Paragraph};
use crate::model::raw_provenance::record_digest;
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

/// 같은 항목인가를 보는 열쇠 — 저장할 때 쓰일 레코드 바이트(번호·글머리표는 원본 바이트를 뺀 모델 다이제스트).
fn key(item: &Item) -> Vec<u8> {
    use crate::serializer::doc_info as ser;
    match item {
        Item::Font(x) => ser::serialize_face_name(x),
        Item::BorderFill(x) => ser::serialize_border_fill(x),
        Item::TabDef(x) => ser::serialize_tab_def(x),
        Item::CharShape(x) => ser::serialize_char_shape(x),
        Item::Numbering(x) => {
            let mut c = x.clone();
            c.raw_data = None;
            record_digest(&c).to_vec()
        }
        Item::Bullet(x) => {
            let mut c = x.clone();
            c.raw_data = None;
            record_digest(&c).to_vec()
        }
        Item::ParaShape(x) => ser::serialize_para_shape(x),
        Item::Style(x) => ser::serialize_style(x),
    }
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

// ── 재료: 뜨기와 다시 매기기 ─────────────────────────────────────────────

/// 재료 문단 `paras` 가 (항목을 거쳐) 가리키는 항목 중 번호가 기준(`base`) 이상이고 지금 목록 안에 있는 것을 `now` 에서
/// 떠 온다(의존 순서). 목록 밖을 가리키던 참조는 담지 않는다(다시 만들 때도 그대로 둔다).
pub(crate) fn carry(now: &DocInfo, base: &dyn Fn(List) -> usize, paras: &mut [Paragraph]) -> Carried {
    let mut want: BTreeSet<(List, usize)> = BTreeSet::new();
    let mut stack: Vec<(List, usize)> = Vec::new();
    {
        let mut note = |l: List, i: usize| {
            if i >= base(l) && i < len(now, l) && want.insert((l, i)) {
                stack.push((l, i));
            }
            None
        };
        with_refs(&mut note, |r| r.paragraphs(paras, false));
    }
    while let Some((l, i)) = stack.pop() {
        let Some(mut it) = get(now, l, i) else { continue };
        let mut found = Vec::new();
        {
            let mut note = |l2: List, j: usize| {
                if j >= base(l2) && j < len(now, l2) && !want.contains(&(l2, j)) {
                    found.push((l2, j));
                }
                None
            };
            with_refs(&mut note, |r| r.item(&mut it, true));
        }
        for x in found {
            if want.insert(x) {
                stack.push(x);
            }
        }
    }
    want.into_iter().filter_map(|(l, i)| Some((l, i, get(now, l, i)?))).collect()
}

/// 떠 둔 항목(`carried`)을 지금 문서 `now` 에 다시 매기고 재료 문단 `paras` 의 참조를 새 번호로 고친다. 항목마다 안쪽
/// 참조를 먼저 고친 뒤 [기준, 끝)에서 뒤에서부터 같은 내용을 찾고, 없으면 끝에 덧붙인다. 덧붙였으면 `true`.
/// 기준 미만 참조·떠 두지 않은 참조(목록 밖)는 그대로 둔다. 새 번호가 참조 형을 넘으면 오류이고, 그때는 덧붙인 항목을
/// 되돌린다(DocInfo 는 부르기 전과 같다 — 실패한 state 를 버린 뒤의 문서가 정본과 같아야 한다).
pub(crate) fn apply(now: &mut DocInfo, base: &dyn Fn(List) -> usize, carried: &[(List, usize, Item)], paras: &mut [Paragraph]) -> Result<bool, String> {
    let dirty = now.raw_stream_dirty;
    let mut log = Vec::new();
    match apply_inner(now, base, carried, paras, &mut log) {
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

fn apply_inner(now: &mut DocInfo, base: &dyn Fn(List) -> usize, carried: &[(List, usize, Item)], paras: &mut [Paragraph], log: &mut Vec<List>) -> Result<(), String> {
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
    let (_, overflow) = {
        let mut look = |l: List, j: usize| if j < base(l) { None } else { map.get(&(l, j)).copied() };
        with_refs(&mut look, |r| r.paragraphs(paras, true))
    };
    overflow.map_or(Ok(()), Err)
}
