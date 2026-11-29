/**
 * DanceWatch - camera.js
 * 스마트폰 카메라 엣지 AI 노드 클라이언트
 * 
 * 기능:
 * 1. 온디바이스 MediaPipe 포즈 인식 및 3초 롤링 윈도우 판정 (poseEngine.js)
 * 2. 관제 센터 WebSocket 연결 및 1초 주기 라이브 썸네일/상태 하트비트 전송
 * 3. 최근 5초 비디오 순환 버퍼링 (MediaRecorder)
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

// 순환 비디오 레코더 (Ring Buffer for Evidence)
let mediaRecorder = null;
const ringBuffer = []; // { blob, timestamp }
const MAX_BUFFER_DURATION_MS = 6000; // 최근 6초 분량 유지
let lastIncidentUploadTime = 0;
const INCIDENT_COOLDOWN_MS = 10000; // 동일 사건 중복 업로드 방지 쿨다운 (10초)

// 썸네일 전송 타이머
let lastThumbnailTime = 0;
const THUMBNAIL_INTERVAL_MS = 1000;
const offscreenCanvas = document.createElement("canvas");
offscreenCanvas.width = 240;
offscreenCanvas.height = 135;
const offscreenCtx = offscreenCanvas.getContext("2d");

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

// 2. 비디오 순환 버퍼 초기화 (최근 5~6초 상시 녹화)
function initMediaRecorder() {
  if (!stream) return;
  ringBuffer.length = 0;

  let mimeType = "video/webm";
  if (!MediaRecorder.isTypeSupported("video/webm")) {
    if (MediaRecorder.isTypeSupported("video/mp4")) {
      mimeType = "video/mp4";
    }
  }

  try {
    mediaRecorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 1200000
    });

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        const now = Date.now();
        ringBuffer.push({ blob: event.data, time: now });

        // 최근 6초 이상 된 오래된 청크 제거
        const cutoff = now - MAX_BUFFER_DURATION_MS;
        while (ringBuffer.length > 0 && ringBuffer[0].time < cutoff) {
          ringBuffer.shift();
        }
      }
    };

    // 1초 단위로 청크 분할 슬라이스 생성
    mediaRecorder.start(1000);
  } catch (err) {
    console.warn("MediaRecorder 초기화 실패 (증거 영상 녹화 불가 환경):", err);
  }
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
function sendHeartbeatTick() {
  let thumbnail = null;
  if (video && video.readyState >= 2 && video.videoWidth > 0) {
    try {
      offscreenCtx.drawImage(video, 0, 0, offscreenCanvas.width, offscreenCanvas.height);
      thumbnail = offscreenCanvas.toDataURL("image/jpeg", 0.45);
    } catch (e) {
      console.warn("썸네일 캡처 실패:", e);
    }
  }

  const payload = {
    type: "heartbeat",
    cam_id: camId,
    name: camName,
    status: currentCamState.statusStr,
    score: currentCamState.score,
    metrics: currentCamState.metrics,
    thumbnail: thumbnail
  };

  // 1순위: WebSocket 연결되어 있으면 초고속 전송
  if (isWsConnected && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  } else {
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

// 5. 춤 감지 시 5초 증거 영상 및 근거 업로드
async function triggerIncidentReport(metrics, windowMetrics) {
  const now = Date.now();
  if (now - lastIncidentUploadTime < INCIDENT_COOLDOWN_MS) {
    return; // 쿨다운 중
  }
  lastIncidentUploadTime = now;

  // 배너 표시
  alertBanner.style.display = "block";
  statusDot.className = "status-dot danger";

  setTimeout(() => {
    alertBanner.style.display = "none";
    if (isWsConnected) statusDot.className = "status-dot live";
  }, 4000);

  // 링 버퍼에서 비디오 블롭 합성
  if (ringBuffer.length === 0) {
    console.warn("녹화 버퍼가 비어있음");
    return;
  }

  const chunks = ringBuffer.map(item => item.blob);
  const mimeType = chunks[0]?.type || "video/webm";
  const videoBlob = new Blob(chunks, { type: mimeType });

  // 법적/객관적 판정 근거 5종 구성
  const reasons = [];
  if (windowMetrics.avg_score >= 50) {
    reasons.push(`운동 에너지 지표 ${Math.round(windowMetrics.avg_score)}점 (임계치 50점 이상 돌파)`);
  }
  if (windowMetrics.rates.rhythm >= 50) {
    const bpm = metrics.bpm_estimate ? `${metrics.bpm_estimate} BPM` : "음악 비트 주기성";
    reasons.push(`리듬 바운스 주기성 충족 (${bpm}, 신뢰도 ${Math.round(windowMetrics.rates.rhythm)}%)`);
  }
  if (windowMetrics.rates.dynamic >= 50) {
    reasons.push(`사지 가동 범위(ROM) 상체 폭 대비 1.4배 초과 활성 동작`);
  }
  if (windowMetrics.rates.sustained >= 60) {
    reasons.push(`최근 3.0초 롤링 윈도우 내 연속적인 춤 동작 유지`);
  }
  reasons.push("골반 대비 사지 상대 변위(Anti-Shake) 필터 통과 (카메라 흔들림 배제)");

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
      periodicity_score: metrics.periodicity_score,
      analysis_duration_sec: 5.0,
      person_count: metrics.person_count || 1
    },
    reasons: reasons,
    user_agent: navigator.userAgent
  };

  const formData = new FormData();
  formData.append("video", videoBlob, `${metadata.incident_id}.webm`);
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
