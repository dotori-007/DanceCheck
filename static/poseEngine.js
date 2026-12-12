/**
 * DanceCheck - poseEngine.js
 * MediaPipe Pose Landmarker Lite 기반 실시간 브라우저 AI 및 객관적 춤 판정 엔진
 * 100% 클라이언트 연산 (모바일 가로/세로 모드 대응)
 *
 * 판정 구조
 * 1. [사람별 3초 판정] 사람마다 독립된 3초 롤링 윈도우로 판정 → 여러 명의 움직임이 합쳐져 춤으로 오판되지 않음
 * 2. [시간 기준 정규화] 이동량을 "30fps 1프레임 이동량"으로 환산 → 휴대폰 fps(10~60)가 달라도 같은 동작 = 같은 판정
 * 3. [상반신 모드] 하체가 가려져도 어깨+팔이 보이면 판정 (골반 신호가 없으므로 기준을 한 단계 엄격하게)
 * 4. [확정 지연] 3초 윈도우가 2.5초 이상 채워지고, 춤 판정이 1초 이상 유지되어야 사건 확정(confirmed)
 * 5. [판정 근거 = 판정 조건] 엔진이 판정에 실제로 쓴 조건(checks)을 그대로 내보내 화면/증거 영상에 표시
 * 6. [중복 인식 차단(NMS)] 근접 중복 포즈 필터링으로 1명이 여러 명으로 뜨는 고스트 현상 제거
 */

import {
  PoseLandmarker,
  FilesetResolver
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";

/**
 * 판정 설정 (현장 보정 시 이 값만 조정)
 * 에너지/속도 관련 임계값은 모두 "30fps 기준 1프레임 이동량(몸통 길이 대비)" 단위
 */
export const JUDGE_CONFIG = {
  refFrameMs: 1000 / 30,   // 정규화 기준 프레임 간격
  windowMs: 3000,          // 사람별 롤링 윈도우 길이
  minCoverageMs: 2500,     // 윈도우에 최소 이만큼의 데이터가 쌓여야 판정
  confirmMs: 1000,         // 춤 판정이 이 시간 이상 유지되어야 사건 확정
  confirmGapMs: 700,       // 확정 대기 중 허용되는 짧은 끊김
  trackLostMs: 1200,       // 이 시간 동안 안 보이면 인물 추적 삭제
  matchRadius: 0.14,       // 프레임 간 동일 인물 매칭 반경 (화면 비율)
  rhythmHistoryMs: 2000,   // 리듬 분석 구간
  // 3초 윈도우 판정 기준 (모두 충족해야 춤)
  full:  { body: 45, moving: 50, energy: 0.65, score: 52, rhythm: 35, dynamic: 35, sustained: 40 },
  // 상반신 모드: 골반/다리 신호가 없으므로 점수 기준 상향 + 지속성만으로는 인정하지 않음
  upper: { body: 45, moving: 50, energy: 0.65, score: 56, rhythm: 35, dynamic: 35, sustained: null }
};

const REF_MS = JUDGE_CONFIG.refFrameMs;

// 다인원 모션 캡처 스튜디오 팔레트 (Professional Motion Capture Studio)
const PERSON_PALETTES = [
  { stroke: "#06b6d4", glowLine: "rgba(6, 182, 212, 0.25)", head: "#38bdf8", joint: "#ffffff", core: "#0ea5e9" },
  { stroke: "#10b981", glowLine: "rgba(16, 185, 129, 0.25)", head: "#34d399", joint: "#ffffff", core: "#059669" },
  { stroke: "#818cf8", glowLine: "rgba(129, 140, 248, 0.25)", head: "#a5b4fc", joint: "#ffffff", core: "#6366f1" },
  { stroke: "#f59e0b", glowLine: "rgba(245, 158, 11, 0.25)", head: "#fbbf24", joint: "#ffffff", core: "#d97706" }
];

const vis = (lm, i) => (lm && lm[i] && lm[i].visibility) || 0;
const round2 = v => Math.round(v * 100) / 100;

/** 포즈의 신체 인식 형태: 전신(full) / 상반신(upper) / 판정 불가(null) */
function poseGeometry(landmarks, aspectRatio) {
  const ls = landmarks[11], rs = landmarks[12], lh = landmarks[23], rh = landmarks[24];
  if (!ls || !rs) return null;
  const shoulderVis = (vis(landmarks, 11) + vis(landmarks, 12)) / 2;
  const hipVis = (vis(landmarks, 23) + vis(landmarks, 24)) / 2;
  const armVis = (vis(landmarks, 13) + vis(landmarks, 14) + vis(landmarks, 15) + vis(landmarks, 16)) / 4;
  const neckX = (ls.x + rs.x) / 2, neckY = (ls.y + rs.y) / 2;
  const hipX = (lh && rh) ? (lh.x + rh.x) / 2 : neckX;
  const hipY = (lh && rh) ? (lh.y + rh.y) / 2 : neckY;
  const torsoH = hipY - neckY;
  const shoulderWidth = Math.abs((ls.x - rs.x) * aspectRatio);
  return { shoulderVis, hipVis, armVis, neckX, neckY, hipX, hipY, torsoH, shoulderWidth };
}

/** 3초 판정 기준 표 → 판정 근거(checks) 생성. 엔진 판정과 화면 근거가 항상 같은 값을 쓴다 */
function buildChecks(C, rates, avgEnergy, avgScore) {
  const parts = [
    { key: "rhythm", value: rates.rhythm, th: C.rhythm },
    { key: "dynamic", value: rates.dynamic, th: C.dynamic }
  ];
  if (C.sustained != null) parts.push({ key: "sustained", value: rates.sustained, th: C.sustained });
  let best = parts[0];
  for (const p of parts) if (p.value / p.th > best.value / best.th) best = p;
  const signal = round2(best.value / best.th);
  return [
    { key: "body", value: rates.body, th: C.body, passed: rates.body >= C.body },
    { key: "moving", value: rates.moving, th: C.moving, passed: rates.moving >= C.moving },
    { key: "energy", value: avgEnergy, th: C.energy, passed: avgEnergy >= C.energy },
    { key: "score", value: avgScore, th: C.score, passed: avgScore >= C.score },
    { key: "signal", value: signal, th: 1, passed: parts.some(p => p.value >= p.th),
      detail: { best: best.key, rhythm: rates.rhythm, dynamic: rates.dynamic,
                sustained: C.sustained != null ? rates.sustained : null,
                th_rhythm: C.rhythm, th_dynamic: C.dynamic, th_sustained: C.sustained } }
  ];
}

function emptyWindowMetrics(verdictText = "인물 감지 대기 중") {
  const rates = { body: 0, moving: 0, rhythm: 0, dynamic: 0, sustained: 0 };
  return {
    is_dancing: false,
    confirmed: false,
    verdict_text: verdictText,
    avg_score: 0,
    avg_energy: 0,
    active_count: 0,
    rates,
    body_mode: null,
    coverage_sec: 0,
    checks: buildChecks(JUDGE_CONFIG.full, rates, 0, 0),
    evidence: { periodicity: 0, arm_span_ratio: 0, limb_independence: 0, motion_streak_sec: 0 }
  };
}

/** 한 사람의 3초 윈도우 기록으로 춤 여부 판정 */
function evaluateWindow(win, streakSec) {
  const total = win.length;
  if (!total) return emptyWindowMetrics();

  const pct = key => Math.round((win.filter(w => w[key]).length / total) * 100);
  const rates = { body: pct("body"), moving: pct("moving"), rhythm: pct("rhythm"), dynamic: pct("dynamic"), sustained: pct("sustained") };
  const avgScore = Math.round(win.reduce((a, w) => a + w.score, 0) / total);
  const avgEnergy = round2(win.reduce((a, w) => a + w.energy, 0) / total);

  // 윈도우 안에서 더 많이 쓰인 인식 형태 기준으로 판정 (전신/상반신)
  const upperN = win.filter(w => w.body && w.mode === "upper").length;
  const fullN = win.filter(w => w.body && w.mode === "full").length;
  const bodyMode = upperN + fullN === 0 ? null : (upperN > fullN ? "upper" : "full");
  const C = bodyMode === "upper" ? JUDGE_CONFIG.upper : JUDGE_CONFIG.full;

  const checks = buildChecks(C, rates, avgEnergy, avgScore);
  const allPassed = checks.every(c => c.passed);
  const coverageMs = win[total - 1].t - win[0].t;
  const covered = coverageMs >= JUDGE_CONFIG.minCoverageMs;
  const isDancing = allPassed && covered;

  // 화면 표시용 충족 항목 수 (판정에는 쓰지 않음)
  let activeCount = 0;
  if (rates.body >= 50) activeCount++;
  if (rates.moving >= 50) activeCount++;
  if (rates.rhythm >= 40) activeCount++;
  if (rates.dynamic >= 40) activeCount++;
  if (rates.sustained >= 45) activeCount++;

  let verdictText = "🧍 정지 상태 (Idle)";
  if (rates.body < 40) {
    verdictText = "몸 인식 필요 (어깨와 팔이 보이게 서주세요)";
  } else if (isDancing) {
    verdictText = bodyMode === "upper" ? "🔥 춤 감지 중! (상반신 판정)" : "🔥 춤 감지 중! (Dancing)";
  } else if (allPassed) {
    verdictText = "⏳ 춤 동작 확인 중...";
  } else if (rates.moving >= 30 || avgEnergy >= 0.40) {
    verdictText = "🚶 단순 행동/움직임 중";
  }

  // 증거 리포트용 실측 지표 (움직임이 있는 프레임 기준)
  const movingFrames = win.filter(w => w.body && w.moving);
  const mean = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const percentile = (arr, q) => {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  };

  return {
    is_dancing: isDancing,
    confirmed: false,
    verdict_text: verdictText,
    avg_score: avgScore,
    avg_energy: avgEnergy,
    active_count: activeCount,
    rates,
    body_mode: bodyMode,
    coverage_sec: round2(coverageMs / 1000),
    checks,
    evidence: {
      periodicity: round2(mean(movingFrames.map(w => w.periodicity))),
      arm_span_ratio: round2(percentile(movingFrames.map(w => w.armSpan), 0.9)),
      limb_independence: round2(mean(movingFrames.map(w => w.independence))),
      motion_streak_sec: Math.round(streakSec * 10) / 10
    }
  };
}

/**
 * 인원별 독립 시계열 움직임 추적 + 사람별 3초 판정
 */
class PersonTrack {
  constructor(id) {
    this.id = id;
    this.lastSeen = 0;      // 마지막으로 보인 프레임 시각 (ms)
    this.prevTs = null;
    // 다음 프레임 매칭 기준점 (어깨 중심). prevJoints 는 이동량 계산용이라
    // 신체 인식 형태가 바뀌면 비워지므로 매칭에는 쓰지 않는다.
    this.anchor = null;

    // 리듬 분석용 최근 2초 기록
    this.history = [];

    // 관절 이전 위치
    this.prevJoints = null;
    this.torsoHeight = 0.2;

    // 에너지 및 지속 시간 (지속 누적치는 30fps 프레임 환산, 0~120)
    this.instantEnergy = 0;
    this.smoothEnergy = 0;
    this.danceHoldUntil = 0;
    this.sustainedLevel = 0;

    // 평가 상태
    this.bodyMode = null;   // "full" | "upper" | null
    this.isBodyDetected = false;
    this.isMoving = false;
    this.isRhythmic = false;
    this.isDynamic = false;
    this.isSustained = false;
    this.isDancing = false;
    this.danceScore = 0;
    this.bpm = null;

    // 증거 리포트용 실측 지표
    this.periodicity = 0;      // 리듬 규칙성 (0~1, 피크 간격 변동계수 기반)
    this.armSpan = 0;          // 양 손목 간 거리 / 몸통 길이
    this.limbIndependence = 0; // 몸 전체 이동 대비 사지 상대 변위 비율 (0~1, 지수평활)

    // 사람별 3초 판정
    this.window = [];
    this.motionStreakStart = null;
    this.lastMovingTs = null;
    this.windowMetrics = emptyWindowMetrics();
  }

  clearFlags() {
    this.isMoving = false;
    this.isRhythmic = false;
    this.isDynamic = false;
    this.isDancing = false;
    this.bpm = null;
  }

  update(landmarks, timestamp, head, aspectRatio = 1.0) {
    this.lastSeen = timestamp;
    // 30fps 보다 빠른 프레임은 건너뛰고 최소 1/30초 간격으로 이동량을 잰다
    // (프레임마다 생기는 인식 떨림이 고fps 에서 움직임으로 커지는 것을 방지)
    if (this.prevTs != null && timestamp - this.prevTs < REF_MS * 0.9) return;
    // 프레임 간격 → 30fps 기준 환산 계수
    const dt = this.prevTs == null ? REF_MS : Math.min(250, timestamp - this.prevTs);
    this.prevTs = timestamp;
    const f = dt / REF_MS;          // 이번 프레임이 30fps 프레임 몇 개 분량인지
    const k = 1 / f;                // 이동량 → 30fps 1프레임 이동량 환산

    const g = poseGeometry(landmarks, aspectRatio);
    const ls = landmarks[11], rs = landmarks[12];
    const lw = landmarks[15], rw = landmarks[16];
    const le = landmarks[13], re = landmarks[14];

    // 신체 인식 형태 판정
    let mode = null;
    if (g) {
      const isCloseUp = g.hipY > 0.99 || g.torsoH < 0.08 || g.shoulderWidth > 0.85;
      if (g.shoulderVis >= 0.45 && g.hipVis >= 0.35 && !isCloseUp) {
        mode = "full";
      } else if (g.shoulderVis >= 0.5 && g.armVis >= 0.5 && g.shoulderWidth >= 0.04 && g.shoulderWidth <= 0.85) {
        mode = "upper"; // 하체가 가려졌거나 화면 밖: 어깨+팔로 판정
      }
    }

    if (mode !== this.bodyMode) this.prevJoints = null; // 기준점이 바뀌므로 이동량 계산을 새로 시작
    this.bodyMode = mode;
    this.isBodyDetected = mode !== null;

    if (!this.isBodyDetected) {
      this.instantEnergy = 0;
      this.smoothEnergy *= Math.pow(0.85, f);
      this.danceHoldUntil -= dt;
      this.danceScore = Math.max(0, this.danceScore - 4 * f);
      this.clearFlags();
      return;
    }

    // 몸 크기 기준(스케일)과 코어 기준점: 전신 = 몸통 길이/골반, 상반신 = 어깨폭/어깨 중심
    const scale = mode === "full" ? Math.max(0.10, g.torsoH) : Math.max(0.10, g.shoulderWidth * 1.25);
    const coreX = mode === "full" ? g.hipX : g.neckX;
    const coreY = mode === "full" ? g.hipY : g.neckY;
    this.torsoHeight = scale;

    const snapshot = () => ({
      lwX: lw?.x || 0, lwY: lw?.y || 0,
      rwX: rw?.x || 0, rwY: rw?.y || 0,
      leX: le?.x || 0, leY: le?.y || 0,
      reX: re?.x || 0, reY: re?.y || 0,
      coreX, coreY,
      headX: head?.x || 0,
      headY: head?.y || 0,
      nx: g.neckX, ny: g.neckY
    });

    let currentEnergy = 0;
    let wristVelocity = 0;
    let relativeLimbMotion = 0;

    if (this.prevJoints) {
      const p = this.prevJoints;
      // 1. 코어 이동 벡터
      const coreDx = (coreX - p.coreX) * aspectRatio;
      const coreDy = coreY - p.coreY;
      const rawCoreDist = Math.hypot(coreDx, coreDy) / scale;

      // [순간이동/트래킹 스왑 이상치 거부] 프레임 간격이 길면 그만큼 허용폭을 늘림
      if (rawCoreDist > 0.14 * Math.max(1, f)) {
        this.instantEnergy = 0;
        this.prevJoints = snapshot();
        return;
      }

      const deadband = (dist, thresh) => (dist < thresh ? 0 : dist - thresh * 0.7);
      const mv = (x1, y1, x0, y0) => Math.hypot((x1 - x0) * aspectRatio, y1 - y0) / scale * k;
      const rel = (x1, y1, x0, y0) => Math.hypot((x1 - x0) * aspectRatio - coreDx, (y1 - y0) - coreDy) / scale * k;

      const rawLw = mv(lw?.x, lw?.y, p.lwX, p.lwY);
      const rawRw = mv(rw?.x, rw?.y, p.rwX, p.rwY);
      const rawLe = mv(le?.x, le?.y, p.leX, p.leY);
      const rawRe = mv(re?.x, re?.y, p.reX, p.reY);
      const coreDist = rawCoreDist * k;
      const rawHead = head ? mv(head.x, head.y, p.headX, p.headY) : 0;

      // [사진/카메라 흔들림 차단] 몸통 중심 대비 사지의 상대 변위
      const relLw = rel(lw?.x, lw?.y, p.lwX, p.lwY);
      const relRw = rel(rw?.x, rw?.y, p.rwX, p.rwY);
      const relHead = head ? rel(head.x, head.y, p.headX, p.headY) : 0;

      const dLw = deadband(rawLw, 0.026);
      const dRw = deadband(rawRw, 0.026);
      const dLe = deadband(rawLe, 0.020);
      const dRe = deadband(rawRe, 0.020);
      const dCore = deadband(coreDist, 0.016);
      const dHead = deadband(rawHead, 0.016);

      const dRelLw = deadband(relLw, 0.022);
      const dRelRw = deadband(relRw, 0.022);
      const dRelHead = deadband(relHead, 0.016);

      relativeLimbMotion = dRelLw + dRelRw + dRelHead;
      wristVelocity = (dRelLw + dRelRw) / 2;

      // 사지 독립 가동율: 몸 전체가 같이 움직이는 강체 이동(카메라 흔들림)이면 0에 가까움
      const relSum = relLw + relRw + relHead;
      const rigidSum = coreDist * 3;
      if (relSum + rigidSum > 0.03) {
        const a = Math.pow(0.9, f);
        this.limbIndependence = this.limbIndependence * a + (relSum / (relSum + rigidSum)) * (1 - a);
      }

      // 관절 굴절이 거의 없는 강체 이동(사진 흔들림/카메라 떨림)은 에너지 85% 감쇄
      const articulationFactor = relativeLimbMotion < 0.018 ? 0.15 : 1.0;
      currentEnergy = (dLw * 1.5 + dRw * 1.5 + dLe * 0.9 + dRe * 0.9 + dCore * 1.8 * articulationFactor + dHead * 0.8) * 5.0 * articulationFactor;
    }

    this.instantEnergy = round2(currentEnergy);
    this.prevJoints = snapshot();

    // 리듬 분석용 최근 2초 기록
    this.history.push({ timestamp, coreY, lwY: lw?.y || 0, rwY: rw?.y || 0 });
    while (this.history.length && timestamp - this.history[0].timestamp > JUDGE_CONFIG.rhythmHistoryMs) {
      this.history.shift();
    }

    // 에너지 지수 평활 (상승 즉시 반영, 하강 부드러운 감쇄) - 프레임 간격 보정
    if (this.instantEnergy > this.smoothEnergy) {
      const a = Math.pow(0.15, f);
      this.smoothEnergy = this.smoothEnergy * a + this.instantEnergy * (1 - a);
    } else {
      const a = Math.pow(0.90, f);
      this.smoothEnergy = this.smoothEnergy * a + this.instantEnergy * (1 - a);
    }

    // 움직임 판정
    this.isMoving = this.smoothEnergy >= 0.45 || this.instantEnergy >= 0.55;

    // 사지 가동 범위: 정적 자세/사진 제외, 실제로 사지가 움직이는 동작만 인정
    let armSpan = 0;
    if (lw && rw) {
      armSpan = Math.hypot((lw.x - rw.x) * aspectRatio / scale, (lw.y - rw.y) / scale);
    }
    this.armSpan = armSpan;
    const handsHigh = (lw && ls && lw.y < ls.y) || (rw && rs && rw.y < rs.y);
    const hasLimbMotion = wristVelocity >= 0.035 || (this.instantEnergy >= 0.80 && relativeLimbMotion >= 0.03);

    this.isDynamic = this.isMoving && (
      (handsHigh && hasLimbMotion) ||
      (armSpan >= 1.25 && hasLimbMotion) ||
      (this.instantEnergy >= 1.6 && relativeLimbMotion >= 0.04)
    );

    // 리듬 및 비트 주기성
    const rhythm = this.evaluateRhythm();
    this.isRhythmic = rhythm.isRhythmic;
    this.bpm = rhythm.bpm;
    this.periodicity = rhythm.regularity;

    // 춤 상태 유지 래치 (1.33초) 및 지속 누적치
    const isDanceMotion = this.isMoving && (
      this.instantEnergy >= 0.85 ||
      this.smoothEnergy >= 0.70 ||
      (this.isRhythmic && this.smoothEnergy >= 0.50) ||
      (this.isDynamic && this.smoothEnergy >= 0.55)
    );

    if (isDanceMotion) {
      this.danceHoldUntil = timestamp + 40 * REF_MS;
      this.sustainedLevel = Math.min(120, this.sustainedLevel + 1.5 * f);
    } else if (timestamp < this.danceHoldUntil) {
      this.sustainedLevel = Math.max(0, this.sustainedLevel - 0.7 * f);
    } else {
      this.sustainedLevel = Math.max(0, this.sustainedLevel - 2.0 * f);
    }
    this.isSustained = this.sustainedLevel >= 30;
    const holding = timestamp < this.danceHoldUntil;

    // 댄스 점수 (정지 0~25 / 단순동작 26~49 / 댄스 50~100)
    let score = 0;
    if (this.isMoving) {
      score += 15;
      score += Math.min(45, (this.smoothEnergy / 1.8) * 45);
      if (this.isDynamic) score += 15;
      if (this.isRhythmic) score += 15;
      if (this.isSustained) score += 10;
    } else {
      score = Math.min(15, this.smoothEnergy * 25);
    }

    this.danceScore = Math.min(100, Math.round(score));
    this.isDancing = (holding && this.danceScore >= 50 && this.isMoving) ||
      (this.danceScore >= 55 && (this.isRhythmic || (this.isDynamic && this.isSustained)));
  }

  evaluateRhythm() {
    const none = { isRhythmic: false, bpm: null, regularity: 0 };
    const h = this.history;
    // 정지 상태/기록 부족 시 리듬 분석 차단 (가짜 비트 방지)
    if (!this.isMoving || this.smoothEnergy < 0.40 || h.length < 12 ||
        h[h.length - 1].timestamp - h[0].timestamp < 780) {
      return none;
    }

    const scale = this.torsoHeight || 0.2;
    const signal = h.map(s => (s.coreY + (s.lwY + s.rwY) * 0.35) / scale);
    const mean = signal.reduce((a, b) => a + b, 0) / signal.length;
    const centered = signal.map(v => v - mean);

    // 진폭(Peak-to-Peak) 검사: 숨쉬기/손떨림 노이즈 차단
    if (Math.max(...centered) - Math.min(...centered) < 0.07) return none;

    // 피크 검출: 앞뒤 2개 샘플 및 ±70ms 이내의 모든 샘플보다 커야 함 (fps 무관)
    const peaks = [];
    for (let i = 2; i < centered.length - 2; i++) {
      if (centered[i] <= 0.035) continue;
      let isPeak = true;
      for (let j = 0; j < centered.length && isPeak; j++) {
        if (j === i) continue;
        const near = Math.abs(j - i) <= 2 || Math.abs(h[j].timestamp - h[i].timestamp) <= 70;
        if (near && centered[j] >= centered[i]) isPeak = false;
      }
      if (isPeak) peaks.push(h[i].timestamp);
    }
    if (peaks.length < 3) return none;

    const intervals = [];
    for (let i = 1; i < peaks.length; i++) intervals.push(peaks[i] - peaks[i - 1]);
    const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const std = Math.sqrt(intervals.reduce((a, v) => a + (v - avg) ** 2, 0) / intervals.length);

    // 피크 간격 233~1200ms (기존 30fps 기준 7~36프레임)
    const isIntervalValid = avg >= 7 * REF_MS && avg <= 36 * REF_MS;
    const regularity = Math.max(0, 1 - std / (avg || 1));

    let bpm = avg > 0 ? Math.round(60000 / avg) : null;
    if (bpm != null && (bpm < 50 || bpm > 240)) bpm = null;

    const isRhythmic = isIntervalValid && regularity >= 0.50;
    return { isRhythmic, bpm: isRhythmic ? bpm : null, regularity: isIntervalValid ? regularity : 0 };
  }

  /** 이번 프레임 결과를 사람별 3초 윈도우에 기록하고 판정 갱신 */
  recordWindow(timestamp) {
    const body = this.isBodyDetected;
    this.window.push({
      t: timestamp,
      body,
      mode: this.bodyMode,
      moving: body && this.isMoving,
      rhythm: body && this.isRhythmic,
      dynamic: body && this.isDynamic,
      sustained: body && this.isSustained,
      score: body ? this.danceScore : 0,
      energy: body ? this.smoothEnergy : 0,
      periodicity: this.periodicity || 0,
      armSpan: this.armSpan || 0,
      independence: this.limbIndependence || 0
    });
    while (this.window.length && timestamp - this.window[0].t > JUDGE_CONFIG.windowMs) this.window.shift();

    // 연속 움직임 지속 시간 (0.7초 미만의 짧은 끊김은 허용)
    if (body && this.isMoving) {
      if (this.motionStreakStart == null) this.motionStreakStart = timestamp;
      this.lastMovingTs = timestamp;
    } else if (this.lastMovingTs == null || timestamp - this.lastMovingTs > 700) {
      this.motionStreakStart = null;
    }
    const streakSec = this.motionStreakStart == null ? 0 : (timestamp - this.motionStreakStart) / 1000;
    this.windowMetrics = evaluateWindow(this.window, streakSec);
  }
}

export class PoseEngine {
  constructor() {
    this.poseLandmarker = null;
    this.isReady = false;
    this.initError = null;

    // MediaPipe timestamp 관리
    this.lastTimestamp = -1;

    // 인원별 독립 트랙 관리 (trackId -> PersonTrack)
    this.tracks = new Map();
    this.nextTrackId = 1;

    // 대표 인물의 3초 윈도우 판정 결과 (춤추는 사람이 있으면 그 사람)
    this.windowMetrics = emptyWindowMetrics();

    // 사건 확정 대기 (춤 판정이 JUDGE_CONFIG.confirmMs 이상 유지되어야 확정)
    this.dancingSince = null;
    this.lastDancingTs = null;

    // 순간 체크리스트 상태 (화면에 보이는 사람 중 한 명이라도 충족)
    this.checklist = {
      is_body_detected: false,
      is_moving: false,
      is_rhythmic: false,
      is_dynamic: false,
      is_sustained: false
    };

    // 실시간 종합 메트릭 (대표 인물 기준)
    this.metrics = {
      dance_score: 0,
      energy_level: 0,
      bpm_estimate: null,
      periodicity_score: 0,
      analysis_duration_sec: 0,
      fps: 0,
      person_count: 0,
      dancing_person_count: 0
    };

    // FPS 계산
    this.frameCount = 0;
    this.fpsTimer = performance.now();
    this.currentFps = 0;
  }

  /**
   * MediaPipe Vision 태스크 리졸버 및 PoseLandmarker 초기화
   * confidence를 0.65로 상향하여 멈춰있는 사진/배경 노이즈에서의 허위 리그 생성 억제
   */
  async initialize() {
    const modelAssetPath = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

    try {
      const vision = await FilesetResolver.forVisionTasks(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
      );

      this.poseLandmarker = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath,
          delegate: "GPU"
        },
        runningMode: "VIDEO",
        numPoses: 4,
        minPoseDetectionConfidence: 0.65,
        minPosePresenceConfidence: 0.65,
        minTrackingConfidence: 0.65
      });

      this.isReady = true;
      return true;
    } catch (err) {
      console.warn("GPU 모드 초기화 실패, CPU fallback 시도 중...", err);
      try {
        const vision = await FilesetResolver.forVisionTasks(
          "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
        );
        this.poseLandmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath,
            delegate: "CPU"
          },
          runningMode: "VIDEO",
          numPoses: 4,
          minPoseDetectionConfidence: 0.65,
          minPosePresenceConfidence: 0.65,
          minTrackingConfidence: 0.65
        });
        this.isReady = true;
        return true;
      } catch (fallbackErr) {
        console.error("PoseLandmarker 초기화 최종 실패:", fallbackErr);
        this.initError = fallbackErr.message || "MediaPipe 모델을 로드할 수 없습니다.";
        throw fallbackErr;
      }
    }
  }

  /**
   * [핵심] 한 사람이 여러 명으로 중복 인식되거나 멈춘 사진에서 여러 곳에 허위 리그가 뜨는 현상 필터링 (NMS)
   * 1. 전신(어깨+골반) 또는 상반신(어깨+팔) 가시성이 미흡한 저품질 리그 사전 제거
   * 2. 전신 리그 우선, 그다음 가시성 높은 순으로 정렬해 가장 온전한 리그를 우선 보존
   * 3. 목(어깨 중심) 0.18 이내, 또는 둘 다 전신이면 중심점 0.22/골반 0.18 이내 리그는 동일인으로 병합
   */
  filterDuplicatePoses(allPoses, aspectRatio = 1.0) {
    if (!allPoses || allPoses.length === 0) return [];

    const candidates = [];
    for (const pose of allPoses) {
      const g = poseGeometry(pose, aspectRatio);
      if (!g) continue;
      const full = g.shoulderVis >= 0.48 && g.hipVis >= 0.38 && g.torsoH >= 0.08;
      const upper = g.shoulderVis >= 0.5 && g.armVis >= 0.5 && g.shoulderWidth >= 0.04;
      if (!full && !upper) continue;
      candidates.push({
        pose, full, g,
        quality: full ? (g.shoulderVis + g.hipVis) / 2 + 1 : g.shoulderVis
      });
    }
    if (candidates.length <= 1) return candidates.map(c => c.pose);

    candidates.sort((a, b) => b.quality - a.quality);

    const accepted = [];
    for (const c of candidates) {
      const isDuplicate = accepted.some(a => {
        const neckDist = Math.hypot((c.g.neckX - a.g.neckX) * aspectRatio, c.g.neckY - a.g.neckY);
        if (neckDist < 0.18) return true;
        if (!(c.full && a.full)) return false;
        const cx = (c.g.neckX + c.g.hipX) / 2, cy = (c.g.neckY + c.g.hipY) / 2;
        const ax = (a.g.neckX + a.g.hipX) / 2, ay = (a.g.neckY + a.g.hipY) / 2;
        const dist = Math.hypot((cx - ax) * aspectRatio, cy - ay);
        const hipDist = Math.hypot((c.g.hipX - a.g.hipX) * aspectRatio, c.g.hipY - a.g.hipY);
        return dist < 0.22 || hipDist < 0.18;
      });
      if (!isDuplicate) accepted.push(c);
    }
    return accepted.map(c => c.pose);
  }

  /**
   * 단일 비디오 프레임 추론 및 3초 롤링 윈도우 종합 평가
   */
  processFrame(videoElement, timestamp) {
    if (!this.isReady || !this.poseLandmarker) {
      return null;
    }

    if (!videoElement || videoElement.videoWidth === 0 || videoElement.videoHeight === 0) {
      return null;
    }

    // FPS 계산
    const now = performance.now();
    this.frameCount++;
    if (now - this.fpsTimer >= 1000) {
      this.currentFps = Math.round((this.frameCount * 1000) / (now - this.fpsTimer));
      this.frameCount = 0;
      this.fpsTimer = now;
    }

    // MediaPipe timestamp 단조 증가 보장
    let safeTimestamp = timestamp;
    if (safeTimestamp <= this.lastTimestamp) {
      safeTimestamp = this.lastTimestamp + 1;
    }
    this.lastTimestamp = safeTimestamp;

    let results = null;
    try {
      results = this.poseLandmarker.detectForVideo(videoElement, safeTimestamp);
    } catch (e) {
      console.warn("detectForVideo warning:", e);
      return null;
    }

    // 가로/세로 비율 계산
    const aspectRatio = (videoElement.videoWidth || 640) / (videoElement.videoHeight || 480);

    // 1. 중복 인식 포즈 제거 (1인 다중 인식 차단)
    const rawPoses = results?.landmarks || [];
    const distinctPoses = this.filterDuplicatePoses(rawPoses, aspectRatio);

    // 2. 인원별 독립 트래킹 및 순간 평가
    const instantEval = this.updateMultiPersonTracking(distinctPoses, safeTimestamp, aspectRatio);

    // 3. [핵심] 대표 인물의 3초 판정 정리 + 사건 확정 판단
    this.update3SecondRollingWindow(safeTimestamp, instantEval);

    return {
      allLandmarks: distinctPoses,
      landmarks: distinctPoses[0] || null,
      personCount: distinctPoses.length,
      dancingCount: instantEval.dancingCount,
      checklist: { ...this.checklist },
      windowMetrics: { ...this.windowMetrics },
      metrics: {
        ...this.metrics,
        dance_score: this.windowMetrics.avg_score, // 3초 평균 점수 반영
        fps: this.currentFps
      },
      isDancing: this.windowMetrics.is_dancing
    };
  }

  /**
   * [핵심] 대표 인물의 3초 판정 결과를 화면/사건용으로 정리 + 사건 확정(confirmed) 판단
   * 판정 자체는 사람별 윈도우(PersonTrack.recordWindow)에서 이미 끝난 상태
   */
  update3SecondRollingWindow(timestamp, evalResult) {
    const primary = evalResult && evalResult.primary;
    let wm;
    if (!primary) {
      wm = emptyWindowMetrics();
    } else {
      wm = { ...primary.windowMetrics };
      const n = evalResult.dancingCount || 0;
      if (wm.is_dancing && n >= 2) wm.verdict_text = `👥 ${n}명 동시 댄스 중! 🔥`;
    }

    // 사건 확정: 춤 판정이 confirmMs 이상 유지 (confirmGapMs 미만 끊김 허용)
    if (wm.is_dancing) {
      if (this.dancingSince == null) this.dancingSince = timestamp;
      this.lastDancingTs = timestamp;
    } else if (this.lastDancingTs == null || timestamp - this.lastDancingTs > JUDGE_CONFIG.confirmGapMs) {
      this.dancingSince = null;
    }
    const heldMs = this.dancingSince == null ? 0 : timestamp - this.dancingSince;
    wm.dancing_hold_sec = Math.round(heldMs / 100) / 10;
    wm.confirmed = wm.is_dancing && heldMs >= JUDGE_CONFIG.confirmMs;
    wm.person_id = primary ? primary.id : null;
    wm.person_count = evalResult ? evalResult.visibleCount || 0 : 0;
    wm.dancing_person_count = evalResult ? evalResult.dancingCount || 0 : 0;
    this.windowMetrics = wm;
  }

  /**
   * 다인원 트래킹 매칭 + 사람별 프레임 평가/3초 판정 + 대표 인물 선정
   */
  updateMultiPersonTracking(distinctPoses, timestamp, aspectRatio) {
    const posesData = (distinctPoses || []).map((landmarks, index) => {
      const ls = landmarks[11], rs = landmarks[12];
      return {
        index, landmarks,
        head: this.getHeadPoint(landmarks),
        nx: ((ls?.x ?? 0.5) + (rs?.x ?? 0.5)) / 2,
        ny: ((ls?.y ?? 0.5) + (rs?.y ?? 0.5)) / 2,
        matchedTrack: null
      };
    });

    // 1. 이전 프레임 인물과 매칭 (어깨 중심 기준, 프레임 간격이 길면 반경 확대)
    const matched = new Set();
    for (const pd of posesData) {
      let best = null;
      let bestDist = Infinity;
      for (const track of this.tracks.values()) {
        if (matched.has(track.id) || !track.anchor) continue;
        const f = Math.min(2.5, Math.max(1, (timestamp - track.lastSeen) / REF_MS));
        const dist = Math.hypot((pd.nx - track.anchor.nx) * aspectRatio, pd.ny - track.anchor.ny);
        if (dist < JUDGE_CONFIG.matchRadius * f && dist < bestDist) {
          bestDist = dist;
          best = track;
        }
      }
      if (!best) {
        best = new PersonTrack(this.nextTrackId++);
        this.tracks.set(best.id, best);
      }
      matched.add(best.id);
      best.anchor = { nx: pd.nx, ny: pd.ny };
      best.update(pd.landmarks, timestamp, pd.head, aspectRatio);
      best.recordWindow(timestamp);
      pd.matchedTrack = best;
    }

    // 2. 사라진 인물 정리
    for (const [id, track] of this.tracks.entries()) {
      if (!matched.has(id) && timestamp - track.lastSeen > JUDGE_CONFIG.trackLostMs) {
        this.tracks.delete(id);
      }
    }

    const visible = posesData.map(p => p.matchedTrack).filter(Boolean);
    this.metrics.person_count = visible.length;
    const bodyTracks = visible.filter(t => t.isBodyDetected);

    // 순간 체크리스트 (화면 표시용)
    this.checklist.is_body_detected = bodyTracks.length > 0;
    this.checklist.is_moving = bodyTracks.some(t => t.isMoving);
    this.checklist.is_rhythmic = bodyTracks.some(t => t.isRhythmic);
    this.checklist.is_dynamic = bodyTracks.some(t => t.isDynamic);
    this.checklist.is_sustained = bodyTracks.some(t => t.isSustained);

    if (visible.length === 0) {
      this.resetEvaluationState();
      return { primary: null, dancingCount: 0, visibleCount: 0, isDancing: false };
    }

    // 3. 대표 인물: 춤 판정된 사람 중 3초 평균 점수가 가장 높은 사람, 없으면 전체 중 최고점
    const dancing = visible.filter(t => t.windowMetrics.is_dancing);
    const pool = dancing.length ? dancing : visible;
    const primary = pool.reduce((a, b) => (b.windowMetrics.avg_score > a.windowMetrics.avg_score ? b : a));

    this.metrics.dancing_person_count = dancing.length;
    // 여러 명이 동시에 춤추면 순간 점수에 가산 (판정은 이미 사람별로 끝났으므로 표시용)
    let combinedScore = primary.danceScore;
    if (dancing.length >= 2) combinedScore = Math.min(100, combinedScore + Math.min(15, (dancing.length - 1) * 6));

    this.metrics.energy_level = round2(primary.smoothEnergy);
    this.metrics.bpm_estimate = primary.bpm || (dancing.find(t => t.bpm)?.bpm) || null;
    this.metrics.periodicity_score = round2(primary.periodicity);
    this.metrics.arm_span_ratio = round2(primary.armSpan);
    this.metrics.limb_independence = round2(primary.limbIndependence);
    this.metrics.dance_score = combinedScore;

    return { primary, dancingCount: dancing.length, visibleCount: visible.length, isDancing: dancing.length > 0 };
  }

  /** 현장 보정용: 화면에 보이는 사람별 판정 상태 */
  getDebugSnapshot() {
    const out = [];
    for (const t of this.tracks.values()) {
      if (t.lastSeen !== this.lastTimestamp) continue;
      const wm = t.windowMetrics;
      out.push({
        id: t.id,
        mode: t.bodyMode,
        is_dancing: wm.is_dancing,
        coverage_sec: wm.coverage_sec,
        avg_score: wm.avg_score,
        avg_energy: wm.avg_energy,
        rates: wm.rates,
        checks: wm.checks.map(c => ({ key: c.key, value: c.value, th: c.th, passed: c.passed })),
        instant: { energy: t.instantEnergy, smooth: round2(t.smoothEnergy), score: t.danceScore,
                   moving: t.isMoving, rhythmic: t.isRhythmic, dynamic: t.isDynamic, sustained: t.isSustained,
                   bpm: t.bpm }
      });
    }
    return out;
  }

  /**
   * 얼굴 세부 포인트(0~10) 제거 및 단일 머리 중심점 계산
   */
  getHeadPoint(landmarks) {
    if (!landmarks) return null;

    const nose = landmarks[0];
    const earL = landmarks[7], earR = landmarks[8];
    const ls = landmarks[11], rs = landmarks[12];

    const neckX = (ls && rs) ? (ls.x + rs.x) / 2 : (nose?.x || 0.5);
    const neckY = (ls && rs) ? (ls.y + rs.y) / 2 : 0.3;

    let headX = neckX;
    let headY = neckY - 0.12;
    let visibility = 0.5;

    if (earL && earR && (earL.visibility || 0) > 0.3 && (earR.visibility || 0) > 0.3) {
      headX = (earL.x + earR.x) / 2;
      headY = (earL.y + earR.y) / 2;
      visibility = (earL.visibility + earR.visibility) / 2;
    } else if (nose && (nose.visibility || 0) > 0.3) {
      headX = nose.x;
      const headOffset = Math.max(0.04, Math.abs(neckY - nose.y) * 0.4);
      headY = nose.y - headOffset;
      visibility = nose.visibility || 0.5;
    }

    return { x: headX, y: headY, visibility, neckX, neckY };
  }

  /**
   * 스켈레톤 초고속 렌더링 (가로/세로 비율 자동 정합)
   * clear가 true일 때만 clearRect 실행 (비디오 합성 녹화 시 비디오 유지)
   */
  drawLandmarks(canvasCtx, allLandmarks, width, height, clear = true) {
    if (!canvasCtx) return;

    canvasCtx.save();
    if (clear) {
      canvasCtx.clearRect(0, 0, width, height);
    }

    if (!allLandmarks || allLandmarks.length === 0) {
      canvasCtx.restore();
      return;
    }

    const bodyConnections = [
      [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
      [11, 23], [12, 24], [23, 24],
      [23, 25], [25, 27], [24, 26], [26, 28]
    ];

    allLandmarks.forEach((landmarks, pIdx) => {
      const palette = PERSON_PALETTES[pIdx % PERSON_PALETTES.length];
      const head = this.getHeadPoint(landmarks);

      // 1. 머리 -> 목 척추 라인
      if (head && head.visibility > 0.35) {
        const hx = head.x * width, hy = head.y * height;
        const nx = head.neckX * width, ny = head.neckY * height;

        canvasCtx.lineWidth = 5;
        canvasCtx.strokeStyle = palette.glowLine;
        canvasCtx.beginPath();
        canvasCtx.moveTo(hx, hy);
        canvasCtx.lineTo(nx, ny);
        canvasCtx.stroke();

        canvasCtx.lineWidth = 2.5;
        canvasCtx.strokeStyle = palette.stroke;
        canvasCtx.beginPath();
        canvasCtx.moveTo(hx, hy);
        canvasCtx.lineTo(nx, ny);
        canvasCtx.stroke();
      }

      // 2. 스켈레톤 뼈대
      canvasCtx.lineWidth = 5;
      canvasCtx.strokeStyle = palette.glowLine;
      canvasCtx.beginPath();
      for (const [startIdx, endIdx] of bodyConnections) {
        const p1 = landmarks[startIdx], p2 = landmarks[endIdx];
        if (p1 && p2 && (p1.visibility || 0) > 0.35 && (p2.visibility || 0) > 0.35) {
          canvasCtx.moveTo(p1.x * width, p1.y * height);
          canvasCtx.lineTo(p2.x * width, p2.y * height);
        }
      }
      canvasCtx.stroke();

      canvasCtx.lineWidth = 2.5;
      canvasCtx.strokeStyle = palette.stroke;
      canvasCtx.beginPath();
      for (const [startIdx, endIdx] of bodyConnections) {
        const p1 = landmarks[startIdx], p2 = landmarks[endIdx];
        if (p1 && p2 && (p1.visibility || 0) > 0.35 && (p2.visibility || 0) > 0.35) {
          canvasCtx.moveTo(p1.x * width, p1.y * height);
          canvasCtx.lineTo(p2.x * width, p2.y * height);
        }
      }
      canvasCtx.stroke();

      // 3. 주요 관절
      for (let i = 11; i < landmarks.length; i++) {
        if (![11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28].includes(i)) continue;

        const lm = landmarks[i];
        if ((lm.visibility || 0) > 0.35) {
          const x = lm.x * width, y = lm.y * height;
          canvasCtx.beginPath();
          if ([15, 16, 27, 28].includes(i)) {
            canvasCtx.fillStyle = palette.joint;
            canvasCtx.arc(x, y, 5, 0, 2 * Math.PI);
          } else if ([11, 12, 23, 24].includes(i)) {
            canvasCtx.fillStyle = palette.core;
            canvasCtx.arc(x, y, 4.5, 0, 2 * Math.PI);
          } else {
            canvasCtx.fillStyle = palette.head;
            canvasCtx.arc(x, y, 3.5, 0, 2 * Math.PI);
          }
          canvasCtx.fill();
        }
      }

      // 4. 머리 단일 노드 렌더링
      if (head && head.visibility > 0.35) {
        const hx = head.x * width, hy = head.y * height;

        canvasCtx.beginPath();
        canvasCtx.fillStyle = palette.glowLine;
        canvasCtx.arc(hx, hy, 12, 0, 2 * Math.PI);
        canvasCtx.fill();

        canvasCtx.beginPath();
        canvasCtx.fillStyle = palette.head;
        canvasCtx.arc(hx, hy, 8, 0, 2 * Math.PI);
        canvasCtx.fill();

        canvasCtx.beginPath();
        canvasCtx.fillStyle = "#ffffff";
        canvasCtx.arc(hx, hy, 3, 0, 2 * Math.PI);
        canvasCtx.fill();

        if (allLandmarks.length > 1) {
          canvasCtx.font = "bold 11px Pretendard, sans-serif";
          canvasCtx.fillStyle = "#ffffff";
          canvasCtx.textAlign = "center";
          canvasCtx.fillText(`P${pIdx + 1}`, hx, hy - 15);
        }
      }
    });

    canvasCtx.restore();
  }

  resetEvaluationState() {
    this.checklist.is_body_detected = false;
    this.checklist.is_moving = false;
    this.checklist.is_rhythmic = false;
    this.checklist.is_dynamic = false;
    this.checklist.is_sustained = false;
    this.metrics.dance_score = 0;
    this.metrics.energy_level = 0;
    this.metrics.bpm_estimate = null;
    this.metrics.periodicity_score = 0;
    this.metrics.arm_span_ratio = 0;
    this.metrics.limb_independence = 0;
    this.metrics.dancing_person_count = 0;
  }

  reset() {
    this.tracks.clear();
    this.nextTrackId = 1;
    this.lastTimestamp = -1;
    this.resetEvaluationState();
    this.dancingSince = null;
    this.lastDancingTs = null;
    this.windowMetrics = emptyWindowMetrics();
  }
}
