//! 공동편집 보조의 JS 표면 (docs/collab-stage2.md §5). 업스트림 `HwpDocument` 에 메서드를 덧붙인다.
//!
//! `HwpDocument` 는 `Deref<Target = CollabCore>` 이므로 `self.snapshot_save()` 같은 호출은 `CollabCore` 로
//! 내려간다. 이 메서드들은 `collab*` 이름이라 기록 훅 대상이 아니다(분류표 생성 스크립트가 뺀다).

use serde_json::Value;
use wasm_bindgen::prelude::*;

use crate::wasm_api::HwpDocument;

fn js_err(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

fn parse(json: &str, what: &str) -> Result<Value, JsValue> {
    if json.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(json).map_err(|e| JsValue::from_str(&format!("{what} JSON 해석 실패: {e}")))
}

#[wasm_bindgen]
impl HwpDocument {
    /// 자체 스냅샷을 뜬다(업스트림 undo 저장소와 별개). 반환: id.
    #[wasm_bindgen(js_name = collabSnapshotSave)]
    pub fn collab_snapshot_save(&mut self) -> u32 {
        self.snapshot_save()
    }

    /// 자체 스냅샷으로 문서를 되돌린다(스냅샷은 남는다).
    #[wasm_bindgen(js_name = collabSnapshotRestore)]
    pub fn collab_snapshot_restore(&mut self, id: u32) -> Result<(), JsValue> {
        self.snapshot_restore(id).map_err(js_err)
    }

    #[wasm_bindgen(js_name = collabSnapshotDiscard)]
    pub fn collab_snapshot_discard(&mut self, id: u32) {
        self.snapshot_discard(id)
    }

    /// 결과(문서 전체)를 이 객체 안에서 적재한다. studio 문서 교체를 거치지 않는다.
    #[wasm_bindgen(js_name = collabLoadState)]
    pub fn collab_load_state(&mut self, bytes: &[u8]) -> Result<(), JsValue> {
        self.load_state(bytes).map_err(js_err)
    }

    /// 8단계 E2 서버 정본: 범위 표시가 붙은 결과를 적재하고 범위 밖이 그대로인지 본다(옛 순서 스냅샷 → `collabLoadState` →
    /// `collabCheckRangeHint` 와 같은 판정). `{"ok":true}`(범위 밖을 E 에서 받아 S′ 를 만들었으면 `"adopted":true` —
    /// `collabTakeAdoptedState`) | `{"ok":false,"reason":"range","detail":..}`.
    #[wasm_bindgen(js_name = collabLoadStateHinted)]
    pub fn collab_load_state_hinted(&mut self, bytes: &[u8], range_json: &str) -> Result<String, JsValue> {
        let range = parse(range_json, "range")?;
        self.load_state_hinted(bytes, &range).map(|v| v.to_string()).map_err(js_err)
    }

    /// 범위 확인(`collabLoadStateHinted`·`collabCheckRangeHint`)이 `"adopted":true` 로 통과했을 때, 범위 밖 문단을 정본 E 에서
    /// 받아 만든 S′ 바이트(`collabExportState` 와 같은 gzip 감싸기). 정본은 이미 S′ 를 다시 읽어 두었다 — 서버는 S 대신 이것을
    /// 기록·방송한다. 없으면 undefined. 한 번 꺼내면 비운다.
    #[wasm_bindgen(js_name = collabTakeAdoptedState)]
    pub fn collab_take_adopted_state(&mut self) -> Option<Vec<u8>> {
        self.take_adopted_state()
    }

    /// 8단계 E2 비교 모드(시험): 새 길과 옛 길을 모두 계산한다. 옛 길의 판정에 `mismatch`(null | "e" | "verdict")를 더한다.
    #[wasm_bindgen(js_name = collabLoadStateHintedCompare)]
    pub fn collab_load_state_hinted_compare(&mut self, bytes: &[u8], range_json: &str) -> Result<String, JsValue> {
        let range = parse(range_json, "range")?;
        self.load_state_hinted_compare(bytes, &range).map(|v| v.to_string()).map_err(js_err)
    }

    /// 결과 전송용 내보내기(캐럿을 쓰지 않음). 원본 형식 계열(HWPX→HWPX, 그 밖 → HWP)을 gzip 으로 감싼 바이트.
    #[wasm_bindgen(js_name = collabExportState)]
    pub fn collab_export_state(&self) -> Result<Vec<u8>, JsValue> {
        self.export_state().map_err(js_err)
    }

    /// 9단계 P2: `collabExportState` 와 같은 바이트 + rhwp 의 내용 손실 보고. 보고는 `collabTakeExportReport` 로 꺼낸다(JSON
    /// 문자열 `{count, losses: [{code, subject, path, reason, resourceId?, text}], known}` — rhwp 가 곁 자료로 왕복 보존하는
    /// 보고는 `known` 으로만 센다).
    #[wasm_bindgen(js_name = collabExportStateWithReport)]
    pub fn collab_export_state_with_report(&mut self) -> Result<Vec<u8>, JsValue> {
        let (bytes, report) = self.export_state_with_report().map_err(js_err)?;
        self.set_export_report(report);
        Ok(bytes)
    }

    /// P2: 암호를 건 파일 바이트(원본 형식 계열) + 손실 보고(`collabTakeExportReport`).
    #[wasm_bindgen(js_name = collabExportEncryptedWithReport)]
    pub fn collab_export_encrypted_with_report(&mut self, password: &str) -> Result<Vec<u8>, JsValue> {
        let (bytes, report) = self.export_encrypted_with_report(password).map_err(js_err)?;
        self.set_export_report(report);
        Ok(bytes)
    }

    /// P2: 바로 앞 `collabExportStateWithReport`·`collabExportEncryptedWithReport` 의 손실 보고(JSON 문자열). 한 번 꺼내면 비운다.
    #[wasm_bindgen(js_name = collabTakeExportReport)]
    pub fn collab_take_export_report(&mut self) -> Option<String> {
        self.take_export_report().map(|v| v.to_string())
    }

    /// 8단계 E2-b (2′) 시험·진단: rhwp 관리 구역(게으른 칸 줄 다시 재기를 하는 구역) 수. 공동편집 빌드에서는 언제나 0 이다.
    #[wasm_bindgen(js_name = collabManagedSectionCount)]
    pub fn collab_managed_section_count(&self) -> u32 {
        self.managed_section_count() as u32
    }

    /// 텍스트 연산 메타 실측. `phase` 는 `"before"`/`"after"`, `before_json` 은 before 결과(after 때만).
    #[wasm_bindgen(js_name = collabMeasure)]
    pub fn collab_measure(&self, phase: &str, method: &str, args_json: &str, before_json: &str) -> Result<String, JsValue> {
        let args = parse(args_json, "args")?;
        let args = args.as_array().cloned().unwrap_or_default();
        let before = parse(before_json, "before")?;
        self.measure(phase, method, &args, &before).map(|v| v.to_string()).map_err(js_err)
    }

    /// 지금 `active_field`(숨은 입력) — JSON 또는 `"null"`.
    #[wasm_bindgen(js_name = collabGetActiveField)]
    pub fn collab_get_active_field(&self) -> String {
        self.active_field_json().to_string()
    }

    /// `active_field` 를 맞추고 이전 값을 돌려준다(재생 때 잠시 맞추고 되돌리는 용도).
    #[wasm_bindgen(js_name = collabSetActiveField)]
    pub fn collab_set_active_field(&mut self, json: &str) -> Result<String, JsValue> {
        let v = parse(json, "activeField")?;
        self.set_active_field_json(&v).map(|p| p.to_string()).map_err(js_err)
    }

    /// 논리 오프셋 → `{"offset":N,"afterControl":bool}` (텍스트 좌표).
    #[wasm_bindgen(js_name = collabLogicalToText)]
    pub fn collab_logical_to_text(&self, section: u32, para: u32, logical: u32) -> Result<String, JsValue> {
        let (offset, after) = self.logical_to_text(section as usize, para as usize, logical as usize).map_err(js_err)?;
        Ok(serde_json::json!({ "offset": offset, "afterControl": after }).to_string())
    }

    /// 텍스트 오프셋(+개체 뒤 여부) → 논리 오프셋.
    #[wasm_bindgen(js_name = collabTextToLogical)]
    pub fn collab_text_to_logical(&self, section: u32, para: u32, offset: u32, after_control: bool) -> Result<u32, JsValue> {
        self.text_to_logical(section as usize, para as usize, offset as usize, after_control)
            .map(|v| v as u32)
            .map_err(js_err)
    }

    /// 되감기 재적용용 보정(순수 함수). 결과 `{"pending":[..],"dropFrom":i|null,"dropReason":..,"caret":..}`.
    #[wasm_bindgen(js_name = collabTransform)]
    pub fn collab_transform(&self, pending_json: &str, remote_json: &str, catalog_json: &str, caret_json: &str) -> Result<String, JsValue> {
        let pending = parse(pending_json, "pending")?.as_array().cloned().unwrap_or_default();
        let remote = parse(remote_json, "remote")?.as_array().cloned().unwrap_or_default();
        let catalog = parse(catalog_json, "catalog")?;
        let caret = parse(caret_json, "caret")?;
        Ok(super::ot::rebase(&pending, &remote, &catalog, &caret).to_string())
    }

    /// 미확정이 없을 때 원격 열의 지도로 캐럿만 옮긴다.
    #[wasm_bindgen(js_name = collabMapCaret)]
    pub fn collab_map_caret(&self, remote_json: &str, catalog_json: &str, caret_json: &str) -> Result<String, JsValue> {
        let remote = parse(remote_json, "remote")?.as_array().cloned().unwrap_or_default();
        let catalog = parse(catalog_json, "catalog")?;
        let caret = parse(caret_json, "caret")?;
        Ok(super::ot::map_caret_through(&remote, &catalog, &caret).to_string())
    }

    /// 4단계: 되돌리기 스택의 위치들을 기록 열 뒤로 옮긴다(순수 함수). 결과는 위치마다 `{…, hit}`.
    #[wasm_bindgen(js_name = collabMapPositions)]
    pub fn collab_map_positions(&self, recs_json: &str, catalog_json: &str, items_json: &str) -> Result<String, JsValue> {
        let recs = parse(recs_json, "recs")?.as_array().cloned().unwrap_or_default();
        let catalog = parse(catalog_json, "catalog")?;
        let items = parse(items_json, "items")?.as_array().cloned().unwrap_or_default();
        Ok(super::ot::map_positions(&recs, &catalog, &items).to_string())
    }

    /// 5단계 D4(서버 정본): 스냅샷 뒤의 변경이 좁은 권한(`form`·`comment`·`form comment`)이 허용하는 부분뿐인가.
    /// `{"ok":true}` | `{"ok":false,"reason":"confined","detail":".."}`. 스냅샷 뒤에 결과 적재가 있었으면 스냅샷 쪽을
    /// 내보내기→다시 읽기로 맞춘다(지금 문서는 그대로 — 안에서 스냅샷 하나를 잠시 뜨고 지운다).
    #[wasm_bindgen(js_name = collabCheckConfined)]
    pub fn collab_check_confined(&mut self, snapshot_id: u32, kind: &str) -> Result<String, JsValue> {
        self.check_confined(snapshot_id, kind).map(|v| v.to_string()).map_err(js_err)
    }

    /// 6단계 S1(서버 정본): 받은 결과 C(gzip)를 바뀐 부분만 모델에서 다시 쓴 바이트 S(gzip)로 바꾼다. 이 문서(정본)는
    /// 바꾸지 않는다 — 부른 쪽이 S 를 `collabLoadState` 로 읽는다.
    #[wasm_bindgen(js_name = collabRewriteState)]
    pub fn collab_rewrite_state(&mut self, state: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.rewrite_state(state).map_err(js_err)
    }

    /// 6단계 결과 다시 쓰기 강화(결정 2, 서버 정본): 이 문서를 정본으로 쓴다 — 지금 날 바이트를 모으고 이후 결과를 읽을
    /// 때마다 더 모은다. 정본 워커가 문서를 열자마자(기록 재생 전) 부른다. 여러 번 불러도 된다.
    #[wasm_bindgen(js_name = collabTrackRawSeen)]
    pub fn collab_track_raw_seen(&mut self) {
        self.track_raw_seen();
    }

    /// 6단계 결과 다시 쓰기 강화(결정 3, 서버 정본): op 항목의 인자(`args_json` = 인자 배열 JSON)에 실려 오는 날 바이트를
    /// 적용하기 전에 본다. 반환 JSON 문자열 `{ok:true}` 또는 `{ok:false, reason}`.
    #[wasm_bindgen(js_name = collabCheckOpArgs)]
    pub fn collab_check_op_args(&mut self, method: &str, args_json: &str) -> String {
        let verdict = serde_json::from_str::<serde_json::Value>(args_json)
            .map_err(|e| format!("인자 JSON 을 읽지 못함 ({e})"))
            .and_then(|args| self.check_op_args(method, &args));
        match verdict {
            Ok(()) => serde_json::json!({ "ok": true }).to_string(),
            Err(reason) => serde_json::json!({ "ok": false, "reason": reason }).to_string(),
        }
    }

    /// 6단계 S2(서버 정본, 방을 열 때 한 번): 원본 바이트 캐시를 모두 버리고 모델에서만 쓴 결과를 지금 저장본과 견준다.
    /// 반환 JSON 문자열 `{ok, lost: [{kind, count, detail?}], irDiff, sourceSkipped?, sourceReason?, sourceWeak?, sourceLenient?}`. 이 문서는 바꾸지
    /// 않는다. 9단계 P1: `source`(이 문서를 연 바이트 — 올린 원본)를 주면 원본과 첫 저장을 구조 단위로 견준 잃음을 `lost` 에
    /// `kind: "source"` 로 더한다(`CollabCore::source_check`). 주지 않으면 원본 대조를 하지 않고 `sourceSkipped: "no-source"` 를
    /// 단다(`ok` 는 원본 대조 없이 본 결과 — 올린 파일을 견주려면 그 바이트를 넘긴다).
    #[wasm_bindgen(js_name = collabRoundtripCheck)]
    pub fn collab_roundtrip_check(&self, source: Option<Vec<u8>>) -> Result<String, JsValue> {
        self.roundtrip_check_with_source(source.as_deref()).map(|v| v.to_string()).map_err(js_err)
    }

    /// 9단계 P1: 배포용(복사·인쇄 제한) HWP 문서인가 — rhwp 는 저장할 때 이 보호를 풀어 일반 문서로 쓴다. 서버는
    /// `COLLAB_ALLOW_DISTRIBUTION` 이 꺼져 있으면(기본) 이런 문서로 방을 만들지 않는다.
    #[wasm_bindgen(js_name = collabIsDistribution)]
    pub fn collab_is_distribution(&self) -> bool {
        self.is_distribution()
    }

    /// 10단계 R3: HWP 3.0 문서로 열었는가 — rhwp 는 HWP5 로 저장해 올린 원본과 견주지 못한다. 서버는 `COLLAB_ALLOW_HWP3` 가
    /// 꺼져 있으면(운영 꼴 기본) 이런 문서로 방을 만들지 않는다. 편집기에서 연 뒤 고친 문서는 rhwp 가 다시 쓴 HWP5 바이트로
    /// 올라가 서버가 알 수 없으므로, 공동편집 시작 대화상자가 이것으로 먼저 본다.
    #[wasm_bindgen(js_name = collabIsHwp3)]
    pub fn collab_is_hwp3(&self) -> bool {
        self.is_hwp3()
    }

    /// 7단계 B(서버 점검 워커, 방을 열 때 한 번 — 왕복 점검 다음): 모델에서만 다시 쓴 결과의 조판(쪽 수·문단·개체 위치)이
    /// 지금 저장본과 같은지 본다. 반환 JSON 문자열 — 통과면 `null`, 경고면 왕복 점검 `lost` 에 더할 항목
    /// `{kind:"layout", count, detail, pages, maxDisp, worstPage}`. 이 문서는 바꾸지 않는다.
    #[wasm_bindgen(js_name = collabLayoutCheck)]
    pub fn collab_layout_check(&self) -> Result<String, JsValue> {
        self.layout_check().map(|v| v.map_or_else(|| "null".to_string(), |v| v.to_string())).map_err(js_err)
    }

    /// 5단계 D4(클라이언트 문): 글자 연산 호출(호출 전)이 활성 누름틀 안에 완전히 드는가.
    #[wasm_bindgen(js_name = collabFieldContains)]
    pub fn collab_field_contains(&self, method: &str, args_json: &str, active_field_json: &str) -> Result<bool, JsValue> {
        let args = parse(args_json, "args")?.as_array().cloned().unwrap_or_default();
        let af = parse(active_field_json, "activeField")?;
        self.field_contains_call(method, &args, &af).map_err(js_err)
    }

    /// 4단계: 명령이 만든 기록 열의 발자국 `{items, whole, nested}`(순수 함수).
    #[wasm_bindgen(js_name = collabFootprint)]
    pub fn collab_footprint(&self, entries_json: &str, catalog_json: &str) -> Result<String, JsValue> {
        let entries = parse(entries_json, "entries")?.as_array().cloned().unwrap_or_default();
        let catalog = parse(catalog_json, "catalog")?;
        Ok(super::ot::footprint(&entries, &catalog).to_string())
    }

    /// 메모 시각 고정(ctx.memoTime): FILETIME 틱을 10진 문자열로(JS 안전 정수 범위를 넘는다). 빈 문자열이면 푼다.
    /// 이전 값을 돌려준다("" = 없음) — 부르는 쪽이 `finally` 에서 이전 값으로 되돌린다(호출 하나 동안만).
    #[wasm_bindgen(js_name = collabSetMemoTime)]
    pub fn collab_set_memo_time(&self, ticks: &str) -> Result<String, JsValue> {
        let next = if ticks.is_empty() {
            None
        } else {
            Some(ticks.parse::<u64>().map_err(|e| JsValue::from_str(&format!("memoTime 해석 실패: {e}")))?)
        };
        Ok(super::set_pinned_memo_time(next).map(|t| t.to_string()).unwrap_or_default())
    }

    /// 지금 메모 시각(FILETIME 틱, 10진 문자열) — 기록 쪽이 고정할 값을 정한다.
    #[wasm_bindgen(js_name = collabMemoTimeNow)]
    pub fn collab_memo_time_now(&self) -> String {
        super::memo_time_now().to_string()
    }

    /// 9단계 Q12: 문서 전역 번호의 겹침(JSON — `CollabCore::id_audit`). 시험용.
    #[wasm_bindgen(js_name = collabIdAudit)]
    pub fn collab_id_audit(&self) -> String {
        self.id_audit().to_string()
    }

    /// 문서 모델의 지문(hex, 캐럿 제외).
    #[wasm_bindgen(js_name = collabDigest)]
    pub fn collab_digest(&self) -> String {
        self.digest()
    }

    /// 기록하는 쪽: 내부 클립보드를 직렬화→다시 읽은 값으로 바꾸고 그 JSON 을 돌려준다(ctx.clipboard).
    #[wasm_bindgen(js_name = collabNormalizeClipboard)]
    pub fn collab_normalize_clipboard(&mut self) -> Result<String, JsValue> {
        self.normalize_clipboard().map(|v| v.to_string()).map_err(js_err)
    }

    /// 재생하는 쪽: 기록의 클립보드로 잠시 바꾼다(지금 것은 맡겨 둠).
    #[wasm_bindgen(js_name = collabPushClipboard)]
    pub fn collab_push_clipboard(&mut self, json: &str) -> Result<(), JsValue> {
        let v = parse(json, "clipboard")?;
        self.push_clipboard(&v).map_err(js_err)
    }

    /// 맡겨 둔 클립보드로 되돌린다.
    #[wasm_bindgen(js_name = collabPopClipboard)]
    pub fn collab_pop_clipboard(&mut self) {
        self.pop_clipboard();
    }

    /// 미뤄 둔 조판을 끝낸다(`layout` 연산의 기록·재생 직전). 문서 IR 은 바꾸지 않는다.
    #[wasm_bindgen(js_name = collabFlushLayout)]
    pub fn collab_flush_layout(&mut self) {
        let _ = self.flush_deferred_pagination();
    }
}
