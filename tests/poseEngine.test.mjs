/**
 * 춤 판정 엔진 회귀 테스트 (합성 스켈레톤 시퀀스)
 * 실행: node tests/poseEngine.test.mjs
 *
 * MediaPipe CDN import 를 빈 스텁으로 바꾼 사본을 임시로 만들어
 * 랜드마크 인식 이후 단계(트래킹, 사람별 3초 판정, 사건 확정, 판정 근거)만 검증한다.
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "static", "poseEngine.js"), "utf8")
  .replace(/import\s*\{[^}]*\}\s*from\s*"https:[^"]+";/, "const PoseLandmarker = {}, FilesetResolver = {};");
const dir = mkdtempSync(join(tmpdir(), "pose-test-"));
const modPath = join(dir, "poseEngine.mjs");
writeFileSync(modPath, src);
globalThis.performance ??= { now: () => Date.now() };
const { PoseEngine, JUDGE_CONFIG } = await import(pathToFileURL(modPath).href);
rmSync(dir, { recursive: true, force: true });

/** 재현 가능한 의사 난수 (랜드마크 떨림용) */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 정면 기준 33개 랜드마크 (정규화 좌표)
 * hipVis: 골반/다리 가시성 (낮추면 하체가 가려진 상반신 상황)
 * jitter: 관절마다 더해지는 인식 떨림 크기
 */
function skeleton({ dx = 0, dy = 0, bounce = 0, armL = 0, armR = 0, hipVis = 0.99, jitter = 0, rand = Math.random }) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.1 }));
  const p = (i, x, y, v = 0.99) => {
    const jx = jitter ? (rand() - 0.5) * 2 * jitter : 0;
    const jy = jitter ? (rand() - 0.5) * 2 * jitter : 0;
    lm[i] = { x: x + dx + jx, y: y + dy + jy, z: 0, visibility: v };
  };
  const by = bounce;
  p(0, 0.5, 0.22 + by);              // nose
  p(7, 0.47, 0.21 + by); p(8, 0.53, 0.21 + by); // ears
  p(11, 0.44, 0.32 + by); p(12, 0.56, 0.32 + by); // shoulders
  p(23, 0.46, 0.55 + by, hipVis); p(24, 0.54, 0.55 + by, hipVis); // hips
  // 팔: armL/armR 은 들어올림 각도(rad)
  p(13, 0.40 - 0.05 * Math.cos(armL), 0.40 + by - 0.10 * Math.sin(armL));
  p(14, 0.60 + 0.05 * Math.cos(armR), 0.40 + by - 0.10 * Math.sin(armR));
  p(15, 0.36 - 0.10 * Math.cos(armL), 0.46 + by - 0.22 * Math.sin(armL));
  p(16, 0.64 + 0.10 * Math.cos(armR), 0.46 + by - 0.22 * Math.sin(armR));
  p(25, 0.46, 0.72 + by, hipVis); p(26, 0.54, 0.72 + by, hipVis);
  p(27, 0.46, 0.90, hipVis); p(28, 0.54, 0.90, hipVis);
  return lm;
}

/**
 * 엔진에 시퀀스를 흘려 넣고 결과 요약 반환
 * frameFn(t) 는 한 사람의 랜드마크 또는 여러 사람 랜드마크 배열을 반환
 */
function run(frameFn, { seconds = 6, fps = 30 } = {}) {
  const engine = new PoseEngine();
  const ASPECT = 16 / 9;
  let everDancing = false, everConfirmed = false, firstConfirmT = null;
  let mismatch = null;
  let last = null;
  for (let i = 0; i < seconds * fps; i++) {
    const t = 1000 + i * (1000 / fps);
    const out = frameFn(i / fps);
    const poses = Array.isArray(out[0]) ? out : [out];
    const distinct = engine.filterDuplicatePoses(poses, ASPECT);
    const evalResult = engine.updateMultiPersonTracking(distinct, t, ASPECT);
    engine.update3SecondRollingWindow(t, evalResult);
    const wm = engine.windowMetrics;
    if (wm.is_dancing) everDancing = true;
    if (wm.confirmed && !everConfirmed) { everConfirmed = true; firstConfirmT = i / fps; }
    // 판정 근거 = 실제 판정: 춤이면 근거가 모두 충족, 근거가 모두 충족이면 (윈도우가 찼을 때) 춤
    const allPassed = wm.checks.every(c => c.passed);
    const expect = allPassed && wm.coverage_sec >= JUDGE_CONFIG.minCoverageMs / 1000;
    if (wm.is_dancing !== expect && !mismatch) mismatch = `t=${(i / fps).toFixed(2)} is_dancing=${wm.is_dancing} checks=${allPassed}`;
    last = wm;
  }
  return { wm: last, everDancing, everConfirmed, firstConfirmT, mismatch };
}

const BEAT_HZ = 2; // 120 BPM
const danceFrame = (t, extra = {}) => {
  const ph = 2 * Math.PI * BEAT_HZ * t;
  return skeleton({
    bounce: 0.035 * Math.sin(ph),
    armL: 1.2 + 1.0 * Math.sin(ph),
    armR: 1.2 + 1.0 * Math.sin(ph + Math.PI),
    ...extra
  });
};
const shakeFrame = (t, extra = {}) => {
  const ph = 2 * Math.PI * 3 * t;
  return skeleton({ dx: 0.02 * Math.sin(ph), dy: 0.02 * Math.cos(ph * 1.3), ...extra });
};
// 손 인사: 한쪽 팔만 1Hz 로 작게 흔듦 (춤 아님)
const waveFrame = (t, extra = {}) => skeleton({ armR: 1.4 + 0.35 * Math.sin(2 * Math.PI * 1 * t), ...extra });
// 걷기: 옆으로 이동하며 팔을 살짝 흔듦 (춤 아님)
const walkFrame = (t, extra = {}) => {
  const ph = 2 * Math.PI * 1 * t;
  return skeleton({ dx: -0.2 + 0.06 * t, bounce: 0.006 * Math.sin(2 * ph), armL: 0.25 * Math.sin(ph), armR: -0.25 * Math.sin(ph), ...extra });
};

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const noMismatch = r => assert.equal(r.mismatch, null, r.mismatch);

// ---------------------------------------------------------------- 기본
const dance = run(t => danceFrame(t));
const shake = run(t => shakeFrame(t));
const still = run(() => skeleton({}));

console.log("dance :", JSON.stringify(dance.wm.evidence), "score", dance.wm.avg_score, "confirm@", dance.firstConfirmT);
console.log("shake :", JSON.stringify(shake.wm.evidence), "score", shake.wm.avg_score);
console.log("still :", JSON.stringify(still.wm.evidence), "score", still.wm.avg_score);

console.log("[기본]");
check("리듬감 있는 춤 동작은 감지·확정된다", () => { assert.equal(dance.everDancing, true); assert.equal(dance.everConfirmed, true); });
check("춤: 리듬 주기성 50% 이상", () => assert.ok(dance.wm.evidence.periodicity >= 0.5, `${dance.wm.evidence.periodicity}`));
check("춤: 사지 가동 범위 1.25배 이상", () => assert.ok(dance.wm.evidence.arm_span_ratio >= 1.25, `${dance.wm.evidence.arm_span_ratio}`));
check("춤: 연속 동작 3초 이상", () => assert.ok(dance.wm.evidence.motion_streak_sec >= 3, `${dance.wm.evidence.motion_streak_sec}`));
check("춤: 사지 독립 가동율 50% 이상", () => assert.ok(dance.wm.evidence.limb_independence >= 0.5, `${dance.wm.evidence.limb_independence}`));
check("카메라 흔들림(강체 이동)은 춤으로 판정되지 않는다", () => assert.equal(shake.everDancing, false));
check("가만히 서 있으면 춤으로 판정되지 않는다", () => assert.equal(still.everDancing, false));
check("가만히 서 있으면 연속 동작 시간 0초", () => assert.equal(still.wm.evidence.motion_streak_sec, 0));
check("손 인사는 춤으로 판정되지 않는다", () => assert.equal(run(t => waveFrame(t)).everDancing, false));
check("걷기는 춤으로 판정되지 않는다", () => assert.equal(run(t => walkFrame(t)).everDancing, false));

// ---------------------------------------------------------------- fps 무관
console.log("[fps 무관 판정]");
for (const fps of [10, 15, 30, 60]) {
  const r = run(t => danceFrame(t), { fps });
  check(`${fps}fps: 춤 감지·확정 (확정 ${r.firstConfirmT?.toFixed(1)}초, 점수 ${r.wm.avg_score})`, () => assert.equal(r.everConfirmed, true));
  const rand = rng(fps);
  check(`${fps}fps: 인식 떨림이 있는 정지 상태는 춤 아님`, () =>
    assert.equal(run(() => skeleton({ jitter: 0.003, rand }), { fps }).everDancing, false));
  check(`${fps}fps: 카메라 흔들림은 춤 아님`, () => assert.equal(run(t => shakeFrame(t), { fps }).everDancing, false));
  check(`${fps}fps: 손 인사는 춤 아님`, () => assert.equal(run(t => waveFrame(t), { fps }).everDancing, false));
}

// ---------------------------------------------------------------- 여러 명
console.log("[여러 명 동시]");
const L = { dx: -0.25 }, R = { dx: 0.25 };
const duo = run(t => [danceFrame(t, L), skeleton(R)]);
check("춤추는 사람 + 서 있는 사람 → 감지, 대표 인물 = 춤추는 사람", () => {
  assert.equal(duo.everConfirmed, true);
  assert.equal(duo.wm.person_id, 1);
  assert.equal(duo.wm.dancing_person_count, 1);
  assert.equal(duo.wm.person_count, 2);
});
check("둘 다 서 있음 → 미감지", () => assert.equal(run(() => [skeleton(L), skeleton(R)]).everDancing, false));
check("걷는 사람 + 손 인사하는 사람 → 신호가 합쳐져도 미감지", () =>
  assert.equal(run(t => [walkFrame(t, { dx: -0.3 + 0.06 * t }), waveFrame(t, R)]).everDancing, false));
check("흔들리는 사람 + 손 인사하는 사람 → 미감지", () =>
  assert.equal(run(t => [shakeFrame(t, L), waveFrame(t, R)]).everDancing, false));
const both = run(t => [danceFrame(t, L), danceFrame(t + 0.1, R)]);
check("두 명 모두 춤 → 감지, 춤추는 인원 2명", () => {
  assert.equal(both.everConfirmed, true);
  assert.equal(both.wm.dancing_person_count, 2);
});

// ---------------------------------------------------------------- 상반신
console.log("[하체가 가려진 상반신]");
const upperDance = run(t => danceFrame(t, { hipVis: 0.1 }));
check(`상반신 춤 → 감지 (상반신 판정, 점수 ${upperDance.wm.avg_score})`, () => {
  assert.equal(upperDance.everConfirmed, true);
  assert.equal(upperDance.wm.body_mode, "upper");
});
check("상반신 손 인사 → 미감지", () => assert.equal(run(t => waveFrame(t, { hipVis: 0.1 })).everDancing, false));
check("상반신 정지(떨림) → 미감지", () => {
  const rand = rng(7);
  assert.equal(run(() => skeleton({ hipVis: 0.1, jitter: 0.003, rand })).everDancing, false);
});
check("상반신 카메라 흔들림 → 미감지", () => assert.equal(run(t => shakeFrame(t, { hipVis: 0.1 })).everDancing, false));
check("전신 춤은 전신 판정", () => assert.equal(dance.wm.body_mode, "full"));

// ---------------------------------------------------------------- 확정 지연
console.log("[순간 동작 / 확정 지연]");
const burst = run(t => (t >= 1 && t < 1.5 ? danceFrame(t) : skeleton({})));
check("0.5초짜리 큰 동작 → 사건 미확정", () => assert.equal(burst.everConfirmed, false));
check("춤 시작 후 확정까지 최소 3.5초 (윈도우 2.5초 + 유지 1초)", () =>
  assert.ok(dance.firstConfirmT >= 3.5 - 1e-9, `${dance.firstConfirmT}`));
check("확정 로직: 0.6초 유지 → 미확정, 1.2초 유지 → 확정, 0.5초 끊김 허용", () => {
  const e = new PoseEngine();
  const fake = d => ({ primary: { id: 1, windowMetrics: { is_dancing: d, checks: [] } }, dancingCount: d ? 1 : 0, visibleCount: 1 });
  let t = 0;
  const feed = (ms, d) => { const end = t + ms; for (; t < end; t += 33) e.update3SecondRollingWindow(t, fake(d)); return e.windowMetrics.confirmed; };
  assert.equal(feed(600, true), false);
  feed(800, false);                 // 0.7초 넘는 끊김 → 리셋
  assert.equal(feed(600, true), false);
  feed(500, false);                 // 짧은 끊김 → 유지
  assert.equal(feed(450, true), true);
});

// ---------------------------------------------------------------- 인식 누락 프레임
console.log("[한 프레임 인식 실패]");
// 0.5초마다 한 프레임씩 골반이 화면 하단 경계에 걸리고 팔이 가려져
// 중복 필터는 통과하지만 신체 형태 판정은 실패(mode=null)하는 춤
const lowVis = lm => lm.map((p, i) =>
  i === 23 || i === 24 ? { ...p, y: 1.0 } : i >= 13 && i <= 16 ? { ...p, visibility: 0.2 } : p);
const dropout = (() => {
  const engine = new PoseEngine();
  const ASPECT = 16 / 9;
  let maxTrackId = 0, everConfirmed = false;
  for (let i = 0; i < 6 * 30; i++) {
    const t = 1000 + i * (1000 / 30);
    const lm = i % 15 === 7 ? lowVis(danceFrame(i / 30)) : danceFrame(i / 30);
    const evalResult = engine.updateMultiPersonTracking(engine.filterDuplicatePoses([lm], ASPECT), t, ASPECT);
    engine.update3SecondRollingWindow(t, evalResult);
    for (const id of engine.tracks.keys()) maxTrackId = Math.max(maxTrackId, id);
    if (engine.windowMetrics.confirmed) everConfirmed = true;
  }
  return { maxTrackId, everConfirmed, wm: engine.windowMetrics };
})();
check("인식 실패 프레임이 끼어도 같은 사람으로 계속 추적된다", () => assert.equal(dropout.maxTrackId, 1));
check("인식 실패 프레임이 끼어도 춤 판정이 확정된다", () => assert.equal(dropout.everConfirmed, true));

// ---------------------------------------------------------------- 근거 일치
console.log("[판정 근거 = 실제 판정]");
const all = { dance, shake, still, duo, both, upperDance, burst };
for (const [name, r] of Object.entries(all)) {
  check(`${name}: 매 프레임 판정과 근거(checks)가 일치`, () => noMismatch(r));
}
check("근거는 항상 5개 (인식률·움직임·에너지·점수·댄스 신호)", () =>
  assert.deepEqual(dance.wm.checks.map(c => c.key), ["body", "moving", "energy", "score", "signal"]));
check("상반신 판정은 점수 기준이 더 엄격", () =>
  assert.ok(upperDance.wm.checks.find(c => c.key === "score").th > dance.wm.checks.find(c => c.key === "score").th));

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
