/**
 * 대시보드 사건 목록 정렬 회귀 테스트
 * 실행: node tests/incidentOrder.test.mjs
 */
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { parseIncidentTimestamp, incidentSortKey, compareIncidentsNewestFirst } =
  require("../static/incidentOrder.js");

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const at = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const ids = list => list.map(x => x.incident_id);

console.log("[시각 문자열 해석]");
check("ko-KR 오후", () => assert.equal(parseIncidentTimestamp("2026. 12. 1. 오후 9:05:02"), at(2026, 12, 1, 21, 5, 2)));
check("ko-KR 오전 12시 = 0시", () => assert.equal(parseIncidentTimestamp("2026. 12. 1. 오전 12:30:00"), at(2026, 12, 1, 0, 30)));
check("ko-KR 오후 12시 = 12시", () => assert.equal(parseIncidentTimestamp("2026. 12. 1. 오후 12:30:00"), at(2026, 12, 1, 12, 30)));
check("서버 기본 형식", () => assert.equal(parseIncidentTimestamp("2026-12-01 09:05:02"), at(2026, 12, 1, 9, 5, 2)));
check("해석 불가 → NaN", () => assert.ok(Number.isNaN(parseIncidentTimestamp("어제"))));

console.log("[최신순 정렬]");
check("두 자리 날짜가 한 자리 날짜보다 최신 (12. 10. > 12. 9.)", () => {
  const list = [
    { incident_id: "A", timestamp: "2026. 12. 9. 오후 3:00:00" },
    { incident_id: "B", timestamp: "2026. 12. 10. 오전 9:00:00" },
  ].sort(compareIncidentsNewestFirst);
  assert.deepEqual(ids(list), ["B", "A"]);
});
check("같은 날 오후 9시가 오전 10시보다 최신", () => {
  const list = [
    { incident_id: "PM9", timestamp: "2026. 12. 1. 오후 9:00:00" },
    { incident_id: "AM10", timestamp: "2026. 12. 1. 오전 10:00:00" },
  ].sort(compareIncidentsNewestFirst);
  assert.deepEqual(ids(list), ["PM9", "AM10"]);
});
check("서버 기록 시각(created_at)이 있으면 우선", () => {
  const list = [
    { incident_id: "old", created_at: at(2026, 12, 1, 8, 0), timestamp: "2026. 12. 1. 오후 11:00:00" },
    { incident_id: "new", created_at: at(2026, 12, 1, 9, 0), timestamp: "2026. 12. 1. 오전 1:00:00" },
  ].sort(compareIncidentsNewestFirst);
  assert.deepEqual(ids(list), ["new", "old"]);
});
check("created_at 없는 이전 기록과 섞여도 시간순", () => {
  const list = [
    { incident_id: "legacy", timestamp: "2026. 12. 1. 오후 10:00:00" },
    { incident_id: "new", created_at: at(2026, 12, 1, 22, 30) },
    { incident_id: "older", created_at: at(2026, 12, 1, 21, 0) },
  ].sort(compareIncidentsNewestFirst);
  assert.deepEqual(ids(list), ["new", "legacy", "older"]);
});
check("시각을 알 수 없는 기록은 맨 뒤", () => {
  assert.equal(incidentSortKey({ timestamp: "?" }), 0);
  const list = [{ incident_id: "x", timestamp: "?" }, { incident_id: "y", timestamp: "2026-12-01 09:00:00" }]
    .sort(compareIncidentsNewestFirst);
  assert.deepEqual(ids(list), ["y", "x"]);
});

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
