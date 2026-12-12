/**
 * DanceWatch - camera.js
 * 스마트폰 카메라 엣지 AI 노드 클라이언트
 * 
 * 기능:
 * 1. 온디바이스 MediaPipe 포즈 인식 및 3초 롤링 윈도우 판정 (poseEngine.js)
 * 2. 관제 센터 WebSocket 연결: 1초 주기 상태 하트비트 + 라이브 썸네일(스켈레톤 포함, 1fps)
 * 3. 레코더 2개를 5초 간격으로 엇갈려 연속 녹화 → 감지 시 감지 이전 장면까지 담긴 완결 파일 1개를
 *    휴대폰에서 바로 완성 (서버는 저장만 하고 영상 변환/이어붙이기를 하지 않음)
 *    녹화 화면 = [왼쪽] 카메라 영상 + 본 트래킹 | [오른쪽] 판정 근거 + 최근 10초 지표 변화 그래프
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
const debugMode = urlParams.get("debug") === "1";
let camId = urlParams.get("cam") || localStorage.getItem("dw_cam_id") || `CAM-${Math.floor(10 + Math.random() * 90)}`;
let camName = urlParams.get("name") || localStorage.getItem("dw_cam_name") || "홀 중앙";
let facingMode = "environment"; // 음식점 관제는 후면 카메라가 기본
let stream = null;
let ws = null;
let isWsConnected = false;
let poseEngine = null;
let isLoopRunning = false;

// 증거 영상 녹화 (전부 휴대폰에서 처리, 서버 부하 0)
// 레코더 2개를 5초 간격으로 엇갈려 연속 녹화한다. 춤이 감지되면 "더 오래 녹화 중인" 레코더를
// POST_ROLL_MS 뒤에 마감 → 감지 이전 5~10초가 이미 담긴 재생 가능한 완결 파일 1개가 나온다.
// (timeslice 청크 링버퍼는 헤더 청크가 잘려 재생 불가 파일이 생기므로 사용하지 않음)
const LANE_COUNT = 2;
const LANE_SPACING_MS = 5000;   // 레코더 간 시작 간격 = 최소 확보되는 감지 이전 장면 길이
const LANE_MIN_MS = 6000;       // 한 파일의 최소 길이
const POST_ROLL_MS = 3000;      // 감지 이후 녹화 시간
const VIDEO_BITRATE = 1000000;  // 1Mbps (업로드/저장 용량 절감)
let segMime = "";
let laneGeneration = 0;
let lanes = [];                 // { rec, startTime, stopAt, timer, incident, composite, gen }
let lastIncidentUploadTime = 0;
const INCIDENT_COOLDOWN_MS = 10000; // 동일 사건 중복 업로드 방지 쿨다운 (10초)

// 라이브 썸네일: 서버 부하를 줄이기 위해 하트비트(1초)에 실어 1fps 로 전송
const FRAME_WIDTH = 320;
const FRAME_QUALITY = 0.5;
const offscreenCanvas = document.createElement("canvas");
offscreenCanvas.width = FRAME_WIDTH;
offscreenCanvas.height = 203;
const offscreenCtx = offscreenCanvas.getContext("2d");
let isPageHidden = document.visibilityState === "hidden";

// 증거 영상 합성 캔버스: [왼쪽] 카메라 영상 + 본 트래킹 | [오른쪽] 판정 근거 및 변화 그래프
// 이 캔버스를 그대로 녹화하므로 서버는 이어 붙이기만 하면 된다
const COMP_H = 480;
const COMP_FPS = 15;
const HISTORY_SEC = 10;
const ALERT_HOLD_MS = 8000;      // 감지 후 패널에 판정 결과를 고정 표시하는 시간
const compCanvas = document.createElement("canvas");
const compCtx = compCanvas.getContext("2d");
const panelCanvas = document.createElement("canvas");
const panelCtx = panelCanvas.getContext("2d");
let compLeftW = 0;
let compStream = null;
let compTick = 0;
const evidenceHistory = [];      // { t, n: [기준 대비 비율 5개] }
let lastHistoryT = 0;
let latestEvidence = [];
let latestScore = 0;
let alertState = null;           // { incident_id, t, until, score, evidence }
const detectionMarks = [];       // 감지 시점 (그래프에 빨간선)
const canComposite = typeof compCanvas.captureStream === "function";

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
  setupCompositor();
  // 카메라 전환 시 기존 레코더 정리 (대기 중인 사건 영상은 onstop 에서 그대로 업로드됨)
  lanes.forEach(l => {
    l.gen = -1;
    clearTimeout(l.timer);
    if (l.rec && l.rec.state === "recording") {
      try { l.rec.stop(); } catch (e) {}
    }
  });
  const gen = ++laneGeneration;
  lanes = [];
  for (let i = 0; i < LANE_COUNT; i++) {
    const lane = { id: i, rec: null, startTime: 0, stopAt: 0, timer: null, incident: null, composite: false, gen };
    lanes.push(lane);
    setTimeout(() => startLane(lane), i * LANE_SPACING_MS);
  }
}

// 합성 캔버스 크기 결정 (높이 480 고정, 왼쪽 폭은 카메라 비율에 맞춤) 및 녹화 스트림 생성
function setupCompositor() {
  if (!canComposite || !window.DanceWatchPanel || !window.DanceWatchPanel.draw) {
    compStream = null;
    return;
  }
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const panelW = window.DanceWatchPanel.PANEL_W;
  const leftW = Math.min(960, Math.max(240, Math.round(COMP_H * vw / vh / 2) * 2));
  if (compStream && compLeftW === leftW) return;
  compLeftW = leftW;
  compCanvas.width = leftW + panelW;
  compCanvas.height = COMP_H;
  panelCanvas.width = panelW;
  panelCanvas.height = COMP_H;
  drawComposite(true);
  if (compStream) compStream.getTracks().forEach(t => t.stop());
  try {
    compStream = compCanvas.captureStream(COMP_FPS);
  } catch (err) {
    console.warn("합성 화면 녹화 미지원, 원본 카메라 녹화로 대체:", err);
    compStream = null;
  }
}

// CCTV 스타일 시각 (YYYY-MM-DD HH:MM:SS)
function fmtStamp(withDate) {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}` : time;
}

function renderPanel() {
  const now = performance.now();
  const alert = alertState && now < alertState.until ? alertState : null;
  while (detectionMarks.length && now - detectionMarks[0] > HISTORY_SEC * 1000) detectionMarks.shift();
  window.DanceWatchPanel.draw(panelCtx, panelCanvas.width, panelCanvas.height, {
    camera: `${camId} (${camName})`,
    clock: fmtStamp(false),
    alert,
    // 경보 중에는 판정 당시 값을 고정 표시, 그래프는 계속 실시간
    score: alert ? alert.score : latestScore,
    evidence: alert ? alert.evidence : latestEvidence,
    history: evidenceHistory,
    now,
    windowMs: HISTORY_SEC * 1000,
    marks: detectionMarks
  });
}

function drawComposite(forcePanel = false) {
  if (!compCanvas.width || (!compStream && !forcePanel)) return;
  const H = compCanvas.height;
  compCtx.fillStyle = "#000";
  compCtx.fillRect(0, 0, compLeftW, H);
  if (video.readyState >= 2 && video.videoWidth) {
    const k = Math.min(compLeftW / video.videoWidth, H / video.videoHeight);
    const dw = video.videoWidth * k;
    const dh = video.videoHeight * k;
    const dx = (compLeftW - dw) / 2;
    const dy = (H - dh) / 2;
    compCtx.drawImage(video, dx, dy, dw, dh);
    if (canvas.width > 0) compCtx.drawImage(canvas, dx, dy, dw, dh); // 본 트래킹
  }
  // CCTV 스타일 시각/카메라 표시
  const stamp = `${camId}  ${fmtStamp(true)}`;
  compCtx.font = '600 14px "Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", sans-serif';
  compCtx.textBaseline = "middle";
  compCtx.textAlign = "left";
  const tw = Math.min(compLeftW - 16, compCtx.measureText(stamp).width + 16);
  compCtx.fillStyle = "rgba(0, 0, 0, 0.55)";
  compCtx.fillRect(8, 8, tw, 24);
  compCtx.fillStyle = "#ffffff";
  compCtx.fillText(stamp, 16, 20, compLeftW - 32);
  if (alertState && performance.now() < alertState.until) {
    compCtx.strokeStyle = "#ef4444";
    compCtx.lineWidth = 6;
    compCtx.strokeRect(3, 3, compLeftW - 6, H - 6);
  }

  // 패널은 5fps 로만 다시 그림 (휴대폰 CPU 절약)
  if (forcePanel || compTick % 3 === 0) renderPanel();
  compTick++;
  compCtx.drawImage(panelCanvas, compLeftW, 0);
}
setInterval(() => {
  if (!isPageHidden && compStream) drawComposite();
}, Math.round(1000 / COMP_FPS));

// 다음 마감 시각: 다른 레코더와 LANE_SPACING_MS 만큼 엇갈리도록 정렬
function nextStopTime(lane, now) {
  const cycle = LANE_SPACING_MS * LANE_COUNT;
  const other = lanes.find(l => l !== lane && l.rec && l.rec.state === "recording" && !l.incident);
  let t = other ? other.stopAt + LANE_SPACING_MS : now + cycle;
  while (t - now < LANE_MIN_MS) t += cycle;
  return t;
}

function scheduleLaneStop(lane, at) {
  clearTimeout(lane.timer);
  lane.stopAt = at;
  const rec = lane.rec;
  lane.timer = setTimeout(() => {
    if (lane.rec === rec && rec.state === "recording") rec.stop();
  }, Math.max(0, at - Date.now()));
}

function startLane(lane) {
  const src = compStream || stream;
  if (!src || lane.gen !== laneGeneration) return;
  let rec;
  try {
    const opts = { videoBitsPerSecond: VIDEO_BITRATE };
    if (segMime) opts.mimeType = segMime;
    rec = new MediaRecorder(src, opts);
  } catch (err) {
    console.warn("MediaRecorder 생성 실패:", err);
    return;
  }
  const chunks = [];
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };
  rec.onstop = () => {
    clearTimeout(lane.timer);
    const incident = lane.incident;
    lane.incident = null;
    if (incident) {
      const blob = new Blob(chunks, { type: rec.mimeType || segMime || "video/webm" });
      finishIncidentVideo(incident, blob);
    }
    // 현재 세대의 레코더만 이어서 녹화 (카메라 전환 시 중복 방지)
    if (lane.rec === rec && lane.gen === laneGeneration) startLane(lane);
  };
  lane.rec = rec;
  lane.composite = !!compStream;
  lane.startTime = Date.now();
  rec.start(); // timeslice 없음 → stop 시 헤더 포함 완결 파일 1개
  scheduleLaneStop(lane, nextStopTime(lane, lane.startTime));
}

// 사건용 레코더 선택: 가장 오래 녹화 중인 레코더 (= 감지 이전 장면이 가장 많이 담긴 파일)
function claimLaneForIncident() {
  const candidates = lanes.filter(l => l.rec && l.rec.state === "recording" && !l.incident);
  candidates.sort((a, b) => a.startTime - b.startTime);
  return candidates[0] || null;
}

function finishIncidentVideo(incident, blob) {
  if (!blob.size) return;
  incident.reportPromise.then(incidentId => {
    const meta = { ...incident.metadata, pre_roll_sec: Math.round(incident.preRollSec * 10) / 10 };
    // 기록 전송이 실패했어도 영상 업로드 시 메타데이터로 서버가 기록을 만든다
    uploadIncidentVideo(incidentId || meta.incident_id, blob, meta);
  });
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
    sendHeartbeatTick(true);
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "viewers") setViewerCount(msg.count);
    } catch (e) {}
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

function buildHeartbeat(includeThumbnail) {
  const paused = isPageHidden;
  return {
    type: "heartbeat",
    cam_id: camId,
    name: camName,
    status: paused ? "paused" : currentCamState.statusStr,
    score: paused ? 0 : currentCamState.score,
    metrics: paused ? { verdict: "카메라 화면 꺼짐 / 백그라운드 (감시 일시정지)" } : currentCamState.metrics,
    thumbnail: includeThumbnail && !paused ? captureFrame(FRAME_QUALITY) : null
  };
}

// 관제 중인 대시보드 수 (서버가 알려줌). 아무도 보고 있지 않으면 썸네일을 보내지 않는다.
let viewerCount = 1;
function setViewerCount(n) {
  const v = Number(n);
  if (Number.isFinite(v)) viewerCount = v;
}

// 하트비트: 관제 중이면 1초(썸네일 1fps) / 아무도 안 보면 3초(썸네일 없음) / 판정 상태가 바뀌면 즉시
const HEARTBEAT_IDLE_MS = 2500; // 1초 타이머 기준 3초마다 전송 (5초 신호 끊김 판정보다 짧게)
let lastHeartbeatAt = 0;
let lastSentStatus = "";

function sendHeartbeatTick(force = false) {
  const now = Date.now();
  const statusNow = isPageHidden ? "paused" : currentCamState.statusStr;
  const due = force || viewerCount > 0 || statusNow !== lastSentStatus || now - lastHeartbeatAt >= HEARTBEAT_IDLE_MS;
  if (!due) return;
  lastHeartbeatAt = now;
  lastSentStatus = statusNow;
  const payload = buildHeartbeat(viewerCount > 0);

  // 1순위: WebSocket
  if (isWsOpen()) {
    ws.send(JSON.stringify(payload));
  } else {
    // 2순위: WebSocket 미연결 시 HTTP POST 폴링으로 전송 (호스팅/방화벽 대비)
    fetch("/api/camera/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(res => res.ok ? res.json() : null).then(data => {
      if (data) {
        setViewerCount(data.viewers);
        serverStatus.textContent = "관제 센터 연결됨 (HTTP LIVE)";
        statusDot.className = "status-dot live";
      }
    }).catch(() => {});
  }
}

setInterval(() => sendHeartbeatTick(false), 1000);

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
    sendHeartbeatTick(true);
  }
});
window.addEventListener("pagehide", () => {
  isPageHidden = true;
  announcePause();
});

// 5. 춤 감지 → (1) 즉시 관제 센터에 사건 기록 → (2) 녹화가 끝나면 증거 영상 첨부
let bannerTimer = null;
function showBanner(text, kind = "danger", ms = 4000) {
  alertBanner.textContent = text;
  alertBanner.style.display = "block";
  alertBanner.style.background = kind === "ok" ? "#047857" : kind === "warn" ? "#b45309" : "";
  statusDot.className = kind === "danger" ? "status-dot danger" : statusDot.className;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    alertBanner.style.display = "none";
    if (isWsConnected) statusDot.className = "status-dot live";
  }, ms);
}

async function postWithRetry(url, makeOptions, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, makeOptions());
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status >= 400 && res.status < 500) break; // 요청 자체 문제는 재시도 무의미
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
  throw lastErr;
}

// (1) 사건 기록: 영상 녹화/변환을 기다리지 않음
async function reportIncident(metadata, videoExpected) {
  try {
    const res = await postWithRetry("/api/incidents/report", () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...metadata, video_expected: videoExpected })
    }));
    const result = await res.json();
    showBanner(videoExpected
      ? "🚨 [춤 행위 적발] 관제 센터에 기록됨 · 증거 영상 녹화 중..."
      : "🚨 [춤 행위 적발] 관제 센터에 기록됨 (이 기기는 영상 녹화 미지원)", "danger", 4000);
    return result.incident_id;
  } catch (err) {
    console.error("사건 기록 전송 실패:", err);
    showBanner(`⚠️ 관제 센터 기록 전송 실패 (${err.message || err}) - 네트워크 확인`, "warn", 6000);
    return null;
  }
}

// (2) 증거 영상 첨부: 휴대폰에서 완성된 파일을 그대로 업로드 (서버는 저장만)
async function uploadIncidentVideo(incidentId, videoBlob, metadata) {
  const makeForm = () => {
    const formData = new FormData();
    const ext = (videoBlob.type || "").includes("mp4") ? "mp4" : "webm";
    formData.append("video", videoBlob, `${incidentId}.${ext}`);
    // 사건 기록 보강(감지 이전 장면 길이) + 서버 재시작으로 기록이 사라졌을 때 복원용
    if (metadata) {
      formData.append("metadata", JSON.stringify({ ...metadata, incident_id: incidentId }));
    }
    return formData;
  };
  try {
    await postWithRetry(`/api/incidents/${encodeURIComponent(incidentId)}/video`, () => ({
      method: "POST",
      body: makeForm()
    }));
    showBanner("✅ 증거 영상 전송 완료", "ok", 3000);
  } catch (err) {
    console.error("증거 영상 업로드 실패:", err);
    showBanner(`⚠️ 증거 영상 전송 실패 (${err.message || err}) - 사건 기록은 남아 있음`, "warn", 6000);
  }
}

async function triggerIncidentReport(metrics, windowMetrics) {
  const now = Date.now();
  if (now - lastIncidentUploadTime < INCIDENT_COOLDOWN_MS) {
    return; // 쿨다운 중
  }
  lastIncidentUploadTime = now;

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
    created_at: Date.now(), // 정렬용 (표시용 timestamp 문자열은 순서 비교 불가)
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
      person_count: metrics.person_count || 1,
      // 판정 대상 인물과 판정 방식 (full: 전신 / upper: 하체가 가려져 상반신으로 판정)
      body_mode: windowMetrics.body_mode || "full",
      person_id: windowMetrics.person_id ?? null,
      dancing_person_count: windowMetrics.dancing_person_count || 1,
      dancing_hold_sec: windowMetrics.dancing_hold_sec ?? null
    },
    evidence: evidence.map(({ ratio, ...e }) => e),
    passed_count: evidence.filter(e => e.passed).length,
    reasons: reasons,
    user_agent: navigator.userAgent
  };

  const lane = claimLaneForIncident();
  const isRecording = !!lane;
  if (lane && lane.composite) metadata.evidence_layout = "side_by_side";

  // 녹화 화면 오른쪽 패널: 판정 당시 값을 고정 표시 + 그래프에 감지 시점 표시
  const tNow = performance.now();
  alertState = { incident_id: metadata.incident_id, t: tNow, until: tNow + ALERT_HOLD_MS,
                 score: windowMetrics.avg_score, evidence };
  detectionMarks.push(tNow);
  showBanner("🚨 [춤 행위 적발] 관제 센터로 전송 중...", "danger", 4000);

  // (1) 즉시 기록 (영상 여부와 무관)
  const reportPromise = reportIncident(metadata, isRecording);
  // 판정 상태 변화를 관제 센터에 즉시 반영
  sendHeartbeatTick(true);
  if (!lane) return;

  // (2) 가장 오래 녹화 중인 레코더를 감지 POST_ROLL_MS 후 마감 → 완결 파일 1개를 업로드
  const detectedAt = Date.now();
  lane.incident = { metadata, reportPromise, preRollSec: (detectedAt - lane.startTime) / 1000 };
  scheduleLaneStop(lane, detectedAt + POST_ROLL_MS);
}

// 판정 근거: 엔진(poseEngine.js)이 실제 판정에 쓴 조건(checks)을 그대로 표시
// → 춤으로 판정된 사건은 근거 5개가 모두 충족(✓)으로 기록된다
const SIGNAL_NAMES = { rhythm: "리듬", dynamic: "동적 동작", sustained: "지속" };
const EVIDENCE_LABELS = {
  body: { label: "신체 인식률 (최근 3초)", short: "신체 인식률",
          display: v => `${Math.round(v)}%`, threshold: c => `${c.th}% 이상` },
  moving: { label: "움직임 비율 (최근 3초)", short: "움직임 비율",
            display: v => `${Math.round(v)}%`, threshold: c => `${c.th}% 이상` },
  energy: { label: "평균 운동 에너지 (최근 3초)", short: "평균 운동 에너지",
            display: v => Number(v).toFixed(2), threshold: c => `${c.th} 이상` },
  score: { label: "평균 댄스 점수 (최근 3초)", short: "평균 댄스 점수",
           display: v => `${Math.round(v)}점`, threshold: c => `${c.th}점 이상` },
  signal: { label: "댄스 신호 (리듬·동적 동작·지속 중 하나)", short: "댄스 신호",
            display: (v, c) => {
              const d = c.detail || {};
              const best = d.best || "rhythm";
              return `${SIGNAL_NAMES[best] || best} ${d[best] ?? 0}%`;
            },
            threshold: c => {
              const d = c.detail || {};
              return d.th_sustained != null
                ? `리듬·동적 ${d.th_rhythm}%/지속 ${d.th_sustained}%`
                : `리듬·동적 ${d.th_rhythm ?? 35}%`;
            } }
};

function buildEvidence(windowMetrics) {
  const checks = Array.isArray(windowMetrics.checks) ? windowMetrics.checks : [];
  const upper = windowMetrics.body_mode === "upper";
  return checks.map(c => {
    const L = EVIDENCE_LABELS[c.key] || { label: c.key, short: c.key, display: v => String(v), threshold: x => String(x.th) };
    const v = Number(c.value) || 0;
    return {
      key: c.key,
      label: L.label + (c.key === "body" && upper ? " · 상반신 판정" : ""),
      short: L.short + (c.key === "body" && upper ? " (상반신)" : ""),
      value: v,
      display: L.display(v, c),
      threshold: L.threshold(c),
      passed: !!c.passed,
      ratio: c.th ? v / c.th : 0
    };
  });
}

// 그래프용 지표 기록 (10Hz, 최근 HISTORY_SEC 초)
function recordEvidenceSample(ts, evidence, score) {
  latestEvidence = evidence;
  latestScore = score;
  if (ts - lastHistoryT < 100) return;
  lastHistoryT = ts;
  evidenceHistory.push({ t: ts, n: evidence.map(e => e.ratio) });
  while (evidenceHistory.length && ts - evidenceHistory[0].t > HISTORY_SEC * 1000) evidenceHistory.shift();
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
    recordEvidenceSample(timestamp, buildEvidence(wm), score);

    // UI 게이지 갱신
    scoreText.textContent = `${score} / 100`;
    meterFill.style.width = `${Math.min(100, score)}%`;
    fpsDisplay.textContent = Math.round(poseEngine.currentFps || 0);

    let statusStr = "idle";
    if (debugMode) recordDebugSample(timestamp);

    if (wm.is_dancing) {
      statusStr = "dancing";
      verdictBadge.textContent = wm.confirmed
        ? (wm.dancing_person_count >= 2 ? `⚠️ 춤 동작 감지됨 (${wm.dancing_person_count}명)` : "⚠️ 춤 동작 감지됨")
        : "⏳ 춤 동작 확인 중...";
      verdictBadge.style.color = "var(--danger)";
      meterFill.className = "meter-fill danger";

      // 춤 판정이 1초 이상 유지되어 확정된 경우에만 증거 패키징 및 전송 (순간 동작 오탐 방지)
      if (wm.confirmed) triggerIncidentReport(metrics, wm);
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

// 현장 보정 도구 (?debug=1): 사람별 판정 지표를 화면에 표시하고 최근 30초 기록을 JSON 으로 저장
// 서버로 보내지 않고 휴대폰에만 저장된다 → 실제 춤/비춤 장면을 수집해 JUDGE_CONFIG 기준값 조정에 사용
const DEBUG_KEEP_MS = 30000;
const debugSamples = [];
const DEBUG_KEY = { body: "인식", moving: "움직임", energy: "에너지", score: "점수", signal: "신호" };
let debugLastT = 0;
let debugBox = null;

function setupDebugOverlay() {
  debugBox = document.createElement("div");
  debugBox.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9999;max-width:min(96vw,520px);" +
    "background:rgba(0,0,0,.78);color:#e2e8f0;font:11px/1.45 monospace;padding:8px 10px;border-radius:8px;white-space:pre;";
  const text = document.createElement("div");
  const btn = document.createElement("button");
  btn.textContent = "최근 30초 지표 저장 (JSON)";
  btn.style.cssText = "margin-top:6px;font:12px sans-serif;padding:4px 8px;";
  btn.addEventListener("click", () => {
    const label = prompt("이 구간의 실제 상황을 적어주세요 (예: 춤 / 걷기 / 손인사)", "") ?? "";
    const blob = new Blob([JSON.stringify({ camera: camId, label, saved_at: new Date().toISOString(),
                                            user_agent: navigator.userAgent, samples: debugSamples }, null, 1)],
                          { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `dancecheck_${camId}_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  });
  debugBox.append(text, btn);
  debugBox._text = text;
  document.body.appendChild(debugBox);
}

function recordDebugSample(ts) {
  if (ts - debugLastT < 200) return; // 5Hz
  debugLastT = ts;
  const persons = poseEngine.getDebugSnapshot();
  const wm = poseEngine.windowMetrics;
  debugSamples.push({ t: Date.now(), fps: poseEngine.currentFps, primary: wm.person_id, is_dancing: wm.is_dancing,
                      confirmed: wm.confirmed, persons });
  while (debugSamples.length && Date.now() - debugSamples[0].t > DEBUG_KEEP_MS) debugSamples.shift();
  if (!debugBox) return;
  const lines = [`fps ${poseEngine.currentFps}  대표 P${wm.person_id ?? "-"}  춤 ${wm.is_dancing ? "Y" : "n"}  확정 ${wm.confirmed ? "Y" : "n"} (${wm.dancing_hold_sec ?? 0}s)`];
  for (const p of persons) {
    const ck = p.checks.map(c => `${DEBUG_KEY[c.key] || c.key}${c.passed ? "✓" : "✗"}`).join(" ");
    lines.push(`P${p.id} ${p.mode || "--"} ${p.coverage_sec.toFixed(1)}s  인식${p.rates.body} 움직${p.rates.moving} E${p.avg_energy} 점${p.avg_score}` +
               ` 리${p.rates.rhythm} 동${p.rates.dynamic} 지${p.rates.sustained}  ${ck}`);
  }
  debugBox._text.textContent = lines.join("\n");
}

// 초기 기동
async function init() {
  if (debugMode) setupDebugOverlay();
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

// 테스트용 훅 (?debug=1 일 때만): 사람이 없어도 사건 흐름/녹화 상태를 점검할 수 있음
if (debugMode) {
  window.__danceWatchDebug = {
    lanes: () => lanes.map(l => ({ id: l.id, state: l.rec && l.rec.state, startTime: l.startTime,
                                   stopAt: l.stopAt, incident: !!l.incident, composite: l.composite })),
    viewers: () => viewerCount,
    simulateIncident: () => {
      lastIncidentUploadTime = 0;
      const wm = { avg_score: 72, avg_energy: 1.1, rates: { body: 100, moving: 90, rhythm: 60, dynamic: 60, sustained: 70 },
                   body_mode: "full", person_id: 1, dancing_person_count: 1, dancing_hold_sec: 1.0,
                   checks: [
                     { key: "body", value: 100, th: 45, passed: true },
                     { key: "moving", value: 90, th: 50, passed: true },
                     { key: "energy", value: 1.1, th: 0.65, passed: true },
                     { key: "score", value: 72, th: 52, passed: true },
                     { key: "signal", value: 1.71, th: 1, passed: true,
                       detail: { best: "rhythm", rhythm: 60, dynamic: 60, sustained: 70, th_rhythm: 35, th_dynamic: 35, th_sustained: 40 } }
                   ],
                   evidence: { periodicity: 0.7, arm_span_ratio: 1.5, limb_independence: 0.8, motion_streak_sec: 4.2 } };
      triggerIncidentReport({ bpm_estimate: 120, person_count: 1 }, wm);
    }
  };
}
