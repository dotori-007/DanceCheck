/**
 * 사건 목록 정렬 (최신순)
 *
 * 화면 표시용 timestamp 는 카메라가 toLocaleString("ko-KR") 로 만든 문자열
 * ("2026. 12. 1. 오후 9:05:02")이라 문자열 비교로는 순서가 맞지 않는다.
 * (오전/오후, 자릿수 0 채움이 없어 "12. 10." < "12. 9.", 오전 10시 < 오후 9시 등)
 * 서버가 기록한 created_at(epoch ms)을 우선 쓰고, 없으면(이전 기록) 문자열을 해석한다.
 */
(function (root) {
  const KO_RE = /(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?\s*(오전|오후)\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/;
  const ISO_RE = /(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/;

  /** 표시용 시각 문자열 → epoch ms (해석 불가 시 NaN) */
  function parseIncidentTimestamp(text) {
    if (typeof text !== "string") return NaN;
    let m = text.match(KO_RE);
    if (m) {
      let hour = Number(m[5]) % 12;               // 오전 12시 = 0시, 오후 12시 = 12시
      if (m[4] === "오후") hour += 12;
      return new Date(+m[1], +m[2] - 1, +m[3], hour, +m[6], +(m[7] || 0)).getTime();
    }
    m = text.match(ISO_RE);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)).getTime();
    return NaN;
  }

  /** 정렬 기준 시각 (epoch ms). 알 수 없으면 0 → 목록 맨 뒤 */
  function incidentSortKey(item) {
    if (!item) return 0;
    const created = Number(item.created_at);
    if (Number.isFinite(created) && created > 0) return created;
    const parsed = parseIncidentTimestamp(item.timestamp);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function compareIncidentsNewestFirst(a, b) {
    return incidentSortKey(b) - incidentSortKey(a);
  }

  const api = { parseIncidentTimestamp, incidentSortKey, compareIncidentsNewestFirst };
  root.IncidentOrder = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
