/**
 * 춤 판정 엔진 회귀 테스트 (합성 스켈레톤 시퀀스)
 * 실행: node tests/poseEngine.test.mjs
 *
 * MediaPipe CDN import 를 빈 스텁으로 바꾼 사본을 임시로 만들어
 * 랜드마크 인식 이후 단계(트래킹, 3초 롤링 윈도우, 증거 지표)만 검증한다.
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
const { PoseEngine } = await import(pathToFileURL(modPath).href);
rmSync(dir, { recursive: true, force: true });

const FPS = 30;

/** 정면 기준 33개 랜드마크 (정규화 좌표) */
function skeleton({ dx = 0, dy = 0, bounce = 0, armL = 0, armR = 0 }) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.1 }));
  const p = (i, x, y) => { lm[i] = { x: x + dx, y: y + dy, z: 0, visibility: 0.99 }; };
  const by = bounce;
  p(0, 0.5, 0.22 + by);              // nose
  p(7, 0.47, 0.21 + by); p(8, 0.53, 0.21 + by); // ears
  p(11, 0.44, 0.32 + by); p(12, 0.56, 0.32 + by); // shoulders
  p(23, 0.46, 0.55 + by); p(24, 0.54, 0.55 + by); // hips
  // 팔: armL/armR 은 들어올림 각도(rad)
  p(13, 0.40 - 0.05 * Math.cos(armL), 0.40 + by - 0.10 * Math.sin(armL));
  p(14, 0.60 + 0.05 * Math.cos(armR), 0.40 + by - 0.10 * Math.sin(armR));
  p(15, 0.36 - 0.10 * Math.cos(armL), 0.46 + by - 0.22 * Math.sin(armL));
  p(16, 0.64 + 0.10 * Math.cos(armR), 0.46 + by - 0.22 * Math.sin(armR));
  p(25, 0.46, 0.72 + by); p(26, 0.54, 0.72 + by);
  p(27, 0.46, 0.90); p(28, 0.54, 0.90);
  return lm;
}

/** 엔진에 시퀀스를 흘려 넣고 마지막 windowMetrics 와 감지 여부 반환 */
function run(frameFn, seconds = 6) {
  const engine = new PoseEngine();
  let everDancing = false;
  for (let i = 0; i < seconds * FPS; i++) {
    const t = 1000 + i * (1000 / FPS);
    const poses = [frameFn(i / FPS)];
    const evalResult = engine.updateMultiPersonTracking(poses, t, 16 / 9);
    engine.update3SecondRollingWindow(t, evalResult);
    if (engine.windowMetrics.is_dancing) everDancing = true;
  }
  return { wm: engine.windowMetrics, everDancing };
}

const BEAT_HZ = 2; // 120 BPM
const dance = run(t => {
  const ph = 2 * Math.PI * BEAT_HZ * t;
  return skeleton({
    bounce: 0.035 * Math.sin(ph),
    armL: 1.2 + 1.0 * Math.sin(ph),
    armR: 1.2 + 1.0 * Math.sin(ph + Math.PI)
  });
});
const shake = run(t => {
  const ph = 2 * Math.PI * 3 * t;
  return skeleton({ dx: 0.02 * Math.sin(ph), dy: 0.02 * Math.cos(ph * 1.3) });
});
const still = run(() => skeleton({}));

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

console.log("dance :", JSON.stringify(dance.wm.evidence), "score", dance.wm.avg_score);
console.log("shake :", JSON.stringify(shake.wm.evidence), "score", shake.wm.avg_score);
console.log("still :", JSON.stringify(still.wm.evidence), "score", still.wm.avg_score);

check("리듬감 있는 춤 동작은 감지된다", () => assert.equal(dance.everDancing, true));
check("춤: 리듬 주기성 50% 이상", () => assert.ok(dance.wm.evidence.periodicity >= 0.5, `${dance.wm.evidence.periodicity}`));
check("춤: 사지 가동 범위 1.25배 이상", () => assert.ok(dance.wm.evidence.arm_span_ratio >= 1.25, `${dance.wm.evidence.arm_span_ratio}`));
check("춤: 연속 동작 3초 이상", () => assert.ok(dance.wm.evidence.motion_streak_sec >= 3, `${dance.wm.evidence.motion_streak_sec}`));
check("춤: 사지 독립 가동율 50% 이상", () => assert.ok(dance.wm.evidence.limb_independence >= 0.5, `${dance.wm.evidence.limb_independence}`));
check("카메라 흔들림(강체 이동)은 춤으로 판정되지 않는다", () => assert.equal(shake.everDancing, false));
check("가만히 서 있으면 춤으로 판정되지 않는다", () => assert.equal(still.everDancing, false));
check("가만히 서 있으면 연속 동작 시간 0초", () => assert.equal(still.wm.evidence.motion_streak_sec, 0));

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
