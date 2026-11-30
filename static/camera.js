/**
 * DanceWatch - camera.js
 * 스마트폰 카메라 엣지 AI 노드 클라이언트
 * 
 * 기능:
 * 1. 온디바이스 MediaPipe 포즈 인식 및 3초 롤링 윈도우 판정 (poseEngine.js)
 * 2. 관제 센터 WebSocket 연결: 초당 10프레임 라이브 영상(스켈레톤 포함) + 1초 주기 상태 하트비트
 * 3. 5초 단위 완결 세그먼트 연속 녹화 (직전 세그먼트 보관 → 감지 이전 장면 포함)
 * 4. 춤 감지 시 백엔드 /api/incidents 로 증거 영상 및 정량 근거 지표 자동 업로드
 */

import { PoseEngine } from "./poseEngine.js";

// DOM 요소
const video = document.getElementById("webcam");
const canvas = document.getElementById("outputCanvas");
const ctx = canvas.getContext("2d");
const statusDot = document.getElementById("statusDot");
const camNameDisplay = document.getElementById("camNameDisplay");
const serverStatus = document.getElementById("serverStatus");
const btnFlip = document.getElementById("btnFlip");
const btnSettings = document.getElementById("btnSettings");
const verdictBadge = document.getElementById("verdictBadge");
const scoreText = document.getElementById("scoreText");
const meterFill = document.getElementById("meterFill");
const fpsDisplay = document.getElementById("fpsDisplay");
const alertBanner = document.getElementById("alertBanner");
const configModal = document.getElementById("configModal");
const inputCamId = document.getElementById("inputCamId");
const inputCamName = document.getElementById("inputCamName");
const btnSaveConfig = document.getElementById("btnSaveConfig");

// 카메라 설정 및 상태
const urlParams = new URLSearchParams(window.location.search);
let camId = urlParams.get("cam") || localStorage.getItem("dw_cam_id") || `CAM-${Math.floor(10 + Math.random() * 90)}`;
let camName = urlParams.get("name") || localStorage.getItem("dw_cam_name") || "홀 중앙";
let facingMode = "environment"; // 음식점 관제는 후면 카메라가 기본
let stream = null;
let ws = null;
let isWsConnected = false;
let poseEngine = null;
let isLoopRunning = false;

// 증거 영상 녹화: 5초 단위 "완결 파일" 세그먼트를 연속 녹화
// (1초 청크 링버퍼는 앞쪽 헤더 청크가 잘려 나가 재생 불가 파일이 생성되던 문제가 있었음)
// 직전에 완성된 세그먼트를 보관해 두었다가 감지 시 [직전 + 현재] 세그먼트를 함께 업로드하면
// 서버가 하나의 MP4로 이어 붙인다 → 감지 이전(춤 시작 장면)까지 증거에 포함됨
let segRecorder = null;
let segStartTime = 0;
let segMime = "";
let lastSegmentBlob = null;  // 직전에 완성된 세그먼트
let pendingIncident = null;  // 녹화 완료를 기다리는 사건 { metadata, prevBlob }
const SEGMENT_MS = 5000;
const POST_ROLL_MS = 2000;   // 감지 이후 최소 녹화 시간
let lastIncidentUploadTime = 0;
const INCIDENT_COOLDOWN_MS = 10000; // 동일 사건 중복 업로드 방지 쿨다운 (10초)

// 라이브 프레임 전송 (WebSocket 연결 시 초당 10프레임, HTTP 폴백은 하트비트에 1fps 썸네일)
const FRAME_INTERVAL_MS = 100;
const FRAME_WIDTH = 360;
const FRAME_QUALITY = 0.55;
const MAX_WS_BUFFER = 256 * 1024; // 전송 대기량이 쌓이면 프레임 건너뜀 (느린 회선 보호)
const offscreenCanvas = document.createElement("canvas");
offscreenCanvas.width = FRAME_WIDTH;
offscreenCanvas.height = 203;
const offscreenCtx = offscreenCanvas.getContext("2d");
let isPageHidden = document.visibilityState === "hidden";

// UI 초기 반영
function updateCamLabel() {
  camNameDisplay.textContent = `${camId} (${camName})`;
  inputCamId.value = camId;
  inputCamName.value = camName;
}
updateCamLabel();

// 1. 카메라 스트림 시작 (안정적 Fallback 지원)
async function startCamera() {
  if (stream) {
    stream.getTracks().forEach(t => t.stop());
  }

  // 모바일 Safari/Chrome 호환 제약조건
  const constraints = {
    audio: false,
    video: {
      facingMode: { ideal: facingMode },
      width: { ideal: 1280 },
      height: { ideal: 720 }
    }
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (firstErr) {
    console.warn("이상적 제약조건 실패, 기본 비디오 제약조건으로 재시도:", firstErr);
    try {
      // 제약조건 완화 2차 시도
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    } catch (secondErr) {
      console.error("카메라 권한 획득 최종 실패:", secondErr);
      const isHttps = window.location.protocol === "https:";
      let msg = "카메라를 시작할 수 없습니다.\n\n";
      if (!isHttps) {
        msg += "⚠️ 모바일 브라우저는 HTTPS 보안 연결에서만 카메라를 허용합니다. Render 호스팅 주소(https://...)로 접속해 주세요.";
      } else {
        msg += "⚠️ 브라우저 주소창 좌측의 '자물쇠' 또는 '설정' 아이콘을 눌러 카메라 권한을 '허용'으로 변경해 주세요.";
      }
      alert(msg);
      return;
    }
  }

  video.srcObject = stream;
  video.setAttribute("playsinline", "");
  video.setAttribute("autoplay", "");
  video.setAttribute("muted", "");

  await new Promise(resolve => {
    video.onloadedmetadata = () => resolve();
  });
  await video.play().catch(e => console.warn("video play catch:", e));

  canvas.width = video.videoWidth || 640;
  canvas.height = video.videoHeight || 480;

  video.classList.toggle("mirrored", facingMode === "user");

  initMediaRecorder();
}

// 2. 증거 녹화 초기화 (MP4 우선 → 미지원 기기는 WebM, 서버에서 MP4로 변환)
function pickRecorderMime() {
  const candidates = [
    "video/mp4;codecs=avc1",
    "video/mp4",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm"
  ];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch (e) {}
  }
  return "";
}

function initMediaRecorder() {
  if (!stream || typeof MediaRecorder === "undefined") {
    console.warn("MediaRecorder 미지원 환경 (증거 영상 녹화 불가)");
    return;
  }
  segMime = pickRecorderMime();
  startSegment();
}

function startSegment() {
  if (!stream) return;
  const chunks = [];
  let rec;
  try {
    const opts = { videoBitsPerSecond: 1500000 };
    if (segMime) opts.mimeType = segMime;
    rec = new MediaRecorder(stream, opts);
  } catch (err) {
    console.warn("MediaRecorder 생성 실패:", err);
    return;
  }

  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  rec.onstop = () => {
    const type = rec.mimeType || segMime || "video/webm";
    const blob = new Blob(chunks, { type });

    // 사건이 대기 중이면 [직전 세그먼트 + 방금 완성된 세그먼트]를 증거로 업로드
    if (pendingIncident && blob.size > 0) {
      const { metadata, prevBlob, panelPromise } = pendingIncident;
      pendingIncident = null;
      panelPromise.then(panelBlob => uploadIncident(metadata, blob, prevBlob, panelBlob));
    }
    if (blob.size > 0) lastSegmentBlob = blob;

    // 현재 활성 레코더일 때만 다음 세그먼트 이어서 녹화 (카메라 전환 시 중복 방지)
    if (segRecorder === rec) startSegment();
  };

  segRecorder = rec;
  segStartTime = Date.now();
  rec.start(); // timeslice 없이 시작 → stop 시 헤더 포함 완결 파일 1개 생성
  setTimeout(() => {
    if (rec.state === "recording") rec.stop();
  }, SEGMENT_MS);
}

// 카메라 상태 캐시 (루프와 하트비트 전송 분리)
let currentCamState = {
  score: 0,
  statusStr: "idle",
  metrics: { status: "카메라 초기화 중" }
};

// 3. 관제 센터 WebSocket 연결
function connectSurveillanceWebSocket() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${protocol}//${window.location.host}/ws/surveillance?role=camera&cam_id=${encodeURIComponent(camId)}&name=${encodeURIComponent(camName)}`;

  serverStatus.textContent = "서버 연결 시도 중...";
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    isWsConnected = true;
    serverStatus.textContent = "관제 센터 연결됨 (LIVE)";
    statusDot.className = "status-dot live";
    // 웹소켓 연결 성공 즉시 0초 등록 하트비트 발송!
    sendHeartbeatTick();
  };

  ws.onclose = () => {
    isWsConnected = false;
    serverStatus.textContent = "서버 연결 끊김 (재연결 중...)";
    statusDot.className = "status-dot";
    setTimeout(connectSurveillanceWebSocket, 3000);
  };

  ws.onerror = (err) => {
    console.error("WebSocket 오류:", err);
    ws.close();
  };
}

// 4. 썸네일 캡처 및 전송 (독립 1초 타이머 동작, WebSocket 우선 / HTTP Fallback 내장)
// 현재 화면(영상 + 스켈레톤)을 작은 JPEG data URL로 캡처
function captureFrame(quality) {
  if (!video || video.readyState < 2 || !video.videoWidth) return null;
  const h = Math.round(FRAME_WIDTH * video.videoHeight / video.videoWidth / 2) * 2;
  if (offscreenCanvas.height !== h) offscreenCanvas.height = h;
  try {
    offscreenCtx.drawImage(video, 0, 0, offscreenCanvas.width, offscreenCanvas.height);
    if (canvas.width > 0) offscreenCtx.drawImage(canvas, 0, 0, offscreenCanvas.width, offscreenCanvas.height);
    return offscreenCanvas.toDataURL("image/jpeg", quality);
  } catch (e) {
    console.warn("프레임 캡처 실패:", e);
    return null;
  }
}

function isWsOpen() {
  return isWsConnected && ws && ws.readyState === WebSocket.OPEN;
}

// 라이브 프레임 스트리밍 (WebSocket 전용)
function sendFrameTick() {
  if (isPageHidden || !isWsOpen()) return;
  if (ws.bufferedAmount > MAX_WS_BUFFER) return;
  const frame = captureFrame(FRAME_QUALITY);
  if (frame) ws.send(JSON.stringify({ type: "frame", data: frame }));
}
setInterval(sendFrameTick, FRAME_INTERVAL_MS);

function buildHeartbeat(includeThumbnail) {
  const paused = isPageHidden;
  return {
    type: "heartbeat",
    cam_id: camId,
    name: camName,
    status: paused ? "paused" : currentCamState.statusStr,
    score: paused ? 0 : currentCamState.score,
    metrics: paused ? { verdict: "카메라 화면 꺼짐 / 백그라운드 (감시 일시정지)" } : currentCamState.metrics,
    thumbnail: includeThumbnail && !paused ? captureFrame(0.45) : null
  };
}

function sendHeartbeatTick() {
  // 1순위: WebSocket (라이브 프레임이 따로 가므로 썸네일 생략)
  if (isWsOpen()) {
    ws.send(JSON.stringify(buildHeartbeat(false)));
  } else {
    const payload = buildHeartbeat(true);
    // 2순위: WebSocket 미연결 시 HTTP POST 폴링으로 전송 (호스팅/방화벽 대비)
    fetch("/api/camera/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(res => {
      if (res.ok) {
        serverStatus.textContent = "관제 센터 연결됨 (HTTP LIVE)";
        statusDot.className = "status-dot live";
      }
    }).catch(() => {});
  }
}

// 1초 주기로 독립적인 하트비트 전송 보장 (비전 AI 로딩 여부와 무관하게 관제 센터에 즉시 노출)
setInterval(sendHeartbeatTick, 1000);

// 화면 꺼짐/앱 전환 시 즉시 '일시정지' 상태를 관제 센터에 알림 (백그라운드에서는 타이머가 멈추므로)
function announcePause() {
  const payload = buildHeartbeat(false);
  if (isWsOpen()) {
    ws.send(JSON.stringify(payload));
  } else if (navigator.sendBeacon) {
    navigator.sendBeacon("/api/camera/heartbeat", new Blob([JSON.stringify(payload)], { type: "application/json" }));
  }
}

document.addEventListener("visibilitychange", () => {
  isPageHidden = document.visibilityState === "hidden";
  if (isPageHidden) {
    announcePause();
  } else {
    sendHeartbeatTick();
  }
});
window.addEventListener("pagehide", () => {
  isPageHidden = true;
  announcePause();
});

// 5. 춤 감지 시 5초 증거 영상 및 근거 업로드
async function triggerIncidentReport(metrics, windowMetrics) {
  const now = Date.now();
  if (now - lastIncidentUploadTime < INCIDENT_COOLDOWN_MS) {
    return; // 쿨다운 중
  }
  lastIncidentUploadTime = now;

  // 배너 표시
  alertBanner.textContent = "🚨 [춤 행위 적발] 증거 영상 녹화 완료 후 관제실로 전송합니다...";
  alertBanner.style.display = "block";
  statusDot.className = "status-dot danger";

  setTimeout(() => {
    alertBanner.style.display = "none";
    if (isWsConnected) statusDot.className = "status-dot live";
  }, 4000);

  // 판정 근거 5종: 실제 측정값과 기준값을 그대로 기록 (충족/미충족 모두 보고)
  const evidence = buildEvidence(windowMetrics);
  const reasons = evidence.map(e =>
    `${e.passed ? "✓" : "✕"} ${e.label}: ${e.display} (기준 ${e.threshold})`
  );

  const metadata = {
    incident_id: `INC-${camId}-${Date.now().toString().slice(-6)}`,
    camera_id: camId,
    camera_name: camName,
    timestamp: new Date().toLocaleString("ko-KR"),
    dance_score: windowMetrics.avg_score,
    confidence: windowMetrics.avg_score,
    checklist: {
      is_body_detected: windowMetrics.rates.body >= 50,
      is_moving: windowMetrics.rates.moving >= 50,
      is_rhythmic: windowMetrics.rates.rhythm >= 50,
      is_dynamic: windowMetrics.rates.dynamic >= 50,
      is_sustained: windowMetrics.rates.sustained >= 50
    },
    metrics: {
      energy_level: windowMetrics.avg_energy,
      bpm_estimate: metrics.bpm_estimate,
      periodicity_score: windowMetrics.evidence?.periodicity ?? 0,
      arm_span_ratio: windowMetrics.evidence?.arm_span_ratio ?? 0,
      limb_independence: windowMetrics.evidence?.limb_independence ?? 0,
      motion_streak_sec: windowMetrics.evidence?.motion_streak_sec ?? 0,
      analysis_window_sec: 3.0,
      person_count: metrics.person_count || 1
    },
    evidence: evidence,
    passed_count: evidence.filter(e => e.passed).length,
    reasons: reasons,
    user_agent: navigator.userAgent
  };

  if (!segRecorder || segRecorder.state !== "recording") {
    console.warn("녹화 중인 세그먼트가 없어 증거 영상 없이 보고할 수 없습니다.");
    return;
  }

  // 현재 세그먼트(감지 시점 포함)가 끝나면 직전 세그먼트와 함께 업로드
  // 세그먼트 종료까지 POST_ROLL_MS 보다 많이 남았으면 POST_ROLL_MS 후 조기 마감
  // 판정 근거 패널 이미지는 녹화가 끝나기 전에 미리 그려 둔다 (서버가 영상 하단에 합성)
  const panelPromise = window.DanceWatchPanel
    ? window.DanceWatchPanel.render(metadata).catch(() => null)
    : Promise.resolve(null);
  pendingIncident = { metadata, prevBlob: lastSegmentBlob, panelPromise };
  const rec = segRecorder;
  const remaining = SEGMENT_MS - (Date.now() - segStartTime);
  if (remaining > POST_ROLL_MS) {
    setTimeout(() => {
      if (segRecorder === rec && rec.state === "recording") rec.stop();
    }, POST_ROLL_MS);
  }
}

// 판정 근거 기준값 (README "춤 판정의 5대 객관적 근거" 표와 동일)
const EVIDENCE_CRITERIA = [
  { key: "energy", label: "운동 에너지 지표", threshold: "50점 이상",
    value: wm => wm.avg_score, display: v => `${Math.round(v)}점`, pass: v => v >= 50 },
  { key: "periodicity", label: "리듬 주기성", threshold: "50% 이상",
    value: wm => wm.evidence?.periodicity ?? 0, display: v => `${Math.round(v * 100)}%`, pass: v => v >= 0.5 },
  { key: "arm_span", label: "사지 가동 범위", threshold: "몸통 길이의 1.25배 이상",
    value: wm => wm.evidence?.arm_span_ratio ?? 0, display: v => `${v.toFixed(2)}배`, pass: v => v >= 1.25 },
  { key: "sustained", label: "시간적 지속성", threshold: "3.0초 이상 연속",
    value: wm => wm.evidence?.motion_streak_sec ?? 0, display: v => `${v.toFixed(1)}초`, pass: v => v >= 3.0 },
  { key: "anti_shake", label: "카메라 흔들림 면역 (사지 독립 가동율)", threshold: "50% 이상",
    value: wm => wm.evidence?.limb_independence ?? 0, display: v => `${Math.round(v * 100)}%`, pass: v => v >= 0.5 }
];

function buildEvidence(windowMetrics) {
  return EVIDENCE_CRITERIA.map(c => {
    const v = Number(c.value(windowMetrics)) || 0;
    return { key: c.key, label: c.label, value: v, display: c.display(v), threshold: c.threshold, passed: c.pass(v) };
  });
}

async function uploadIncident(metadata, videoBlob, prevBlob, panelBlob) {
  const ext = (videoBlob.type || "").includes("mp4") ? "mp4" : "webm";
  const formData = new FormData();
  formData.append("video", videoBlob, `${metadata.incident_id}.${ext}`);
  if (prevBlob && prevBlob.size > 0) {
    const prevExt = (prevBlob.type || "").includes("mp4") ? "mp4" : "webm";
    formData.append("video_prev", prevBlob, `${metadata.incident_id}_prev.${prevExt}`);
  }
  if (panelBlob && panelBlob.size > 0) {
    formData.append("panel", panelBlob, `${metadata.incident_id}_panel.png`);
  }
  formData.append("metadata", JSON.stringify(metadata));

  try {
    const res = await fetch("/api/incidents", {
      method: "POST",
      body: formData
    });
    const result = await res.json();
    console.log("위반 사건 및 증거 영상 보고 완료:", result);
  } catch (err) {
    console.error("증거 업로드 실패:", err);
  }
}

// 6. 메인 비전 분석 루프
async function loop() {
  if (!isLoopRunning) return;

  if (video.readyState >= 2 && poseEngine && poseEngine.isReady) {
   try {
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 480;
    }

    const timestamp = performance.now();
    const result = poseEngine.processFrame(video, timestamp);
    if (!result) {
      requestAnimationFrame(loop);
      return;
    }

    // 스켈레톤 렌더링
    poseEngine.drawLandmarks(ctx, result.allLandmarks, canvas.width, canvas.height);
    canvas.style.transform = facingMode === "user" ? "scaleX(-1)" : "none";

    // 엔진 메트릭
    const wm = result.windowMetrics;
    const metrics = result.metrics;
    const score = Math.round(wm.avg_score);

    // UI 게이지 갱신
    scoreText.textContent = `${score} / 100`;
    meterFill.style.width = `${Math.min(100, score)}%`;
    fpsDisplay.textContent = Math.round(poseEngine.currentFps || 0);

    let statusStr = "idle";
    if (wm.is_dancing) {
      statusStr = "dancing";
      verdictBadge.textContent = "⚠️ 춤 동작 감지됨";
      verdictBadge.style.color = "var(--danger)";
      meterFill.className = "meter-fill danger";

      // 춤 감지 시 증거 패키징 및 전송
      triggerIncidentReport(metrics, wm);
    } else {
      statusStr = score >= 26 ? "casual" : "idle";
      // 엔진의 판정 문구를 그대로 노출 (예: "전신 인식 필요 (뒤로 물러서주세요)")
      verdictBadge.textContent = wm.verdict_text || "관제 모니터링 중";
      verdictBadge.style.color = score >= 26 ? "var(--amber)" : "var(--text)";
      meterFill.className = score >= 26 ? "meter-fill warn" : "meter-fill";
    }

    // 하트비트 전송용 캐시 상태 갱신
    currentCamState.score = score;
    currentCamState.statusStr = statusStr;
    currentCamState.metrics = {
      energy: wm.avg_energy,
      person_count: metrics.person_count,
      bpm: metrics.bpm_estimate,
      verdict: wm.verdict_text
    };
   } catch (err) {
    // 한 프레임 오류로 분석 루프 전체가 멈추지 않도록 보호
    console.error("분석 루프 오류:", err);
   }
  }

  requestAnimationFrame(loop);
}

// 7. 컨트롤 이벤트
btnFlip.addEventListener("click", async () => {
  facingMode = (facingMode === "user") ? "environment" : "user";
  await startCamera();
});

btnSettings.addEventListener("click", () => {
  configModal.classList.add("active");
});

btnSaveConfig.addEventListener("click", () => {
  const newId = inputCamId.value.trim();
  const newName = inputCamName.value.trim();
  if (newId) {
    camId = newId;
    localStorage.setItem("dw_cam_id", camId);
  }
  if (newName) {
    camName = newName;
    localStorage.setItem("dw_cam_name", camName);
  }
  updateCamLabel();
  configModal.classList.remove("active");

  // 웹소켓 재접속하여 이름 갱신
  if (ws) ws.close();
});

// 초기 기동
async function init() {
  serverStatus.textContent = "AI 모델 로딩 중...";
  poseEngine = new PoseEngine();
  try {
    await poseEngine.initialize();
  } catch (err) {
    // 모델 로딩 실패해도 카메라/관제 연결은 유지하고, 원인을 화면에 표시
    verdictBadge.textContent = "⚠️ AI 모델 로딩 실패 (새로고침 필요)";
    verdictBadge.style.color = "var(--danger)";
    currentCamState.metrics = { verdict: "AI 모델 로딩 실패" };
  }

  serverStatus.textContent = "카메라 초기화 중...";
  await startCamera();

  connectSurveillanceWebSocket();

  isLoopRunning = true;
  requestAnimationFrame(loop);
}

window.addEventListener("DOMContentLoaded", init);
