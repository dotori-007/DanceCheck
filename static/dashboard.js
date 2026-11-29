/**
 * DanceWatch - dashboard.js
 * 메인 컴퓨터 관제 센터 대시보드 로직
 */

// DOM 요소
const activeCamCountText = document.getElementById("activeCamCountText");
const btnSoundToggle = document.getElementById("btnSoundToggle");
const soundLabel = document.getElementById("soundLabel");
const btnQrConnect = document.getElementById("btnQrConnect");
const btnPromptConnect = document.getElementById("btnPromptConnect");
const btnSimulateAlert = document.getElementById("btnSimulateAlert");
const btnClearData = document.getElementById("btnClearData");
const cctvGrid = document.getElementById("cctvGrid");
const emptyCamsPrompt = document.getElementById("emptyCamsPrompt");
const incidentsList = document.getElementById("incidentsList");
const incidentTotalCount = document.getElementById("incidentTotalCount");

// 모달 요소
const evidenceModal = document.getElementById("evidenceModal");
const btnCloseModal = document.getElementById("btnCloseModal");
const evidenceVideo = document.getElementById("evidenceVideo");
const modalIncidentId = document.getElementById("modalIncidentId");
const modalTimestamp = document.getElementById("modalTimestamp");
const modalCamName = document.getElementById("modalCamName");
const modalScoreVal = document.getElementById("modalScoreVal");
const modalConfVal = document.getElementById("modalConfVal");
const modalBpmVal = document.getElementById("modalBpmVal");
const modalDurationVal = document.getElementById("modalDurationVal");
const chkBody = document.getElementById("chkBody");
const chkMove = document.getElementById("chkMove");
const chkRhythm = document.getElementById("chkRhythm");
const chkDynamic = document.getElementById("chkDynamic");
const chkSustained = document.getElementById("chkSustained");
const modalReasonsList = document.getElementById("modalReasonsList");
const btnDownloadEvidence = document.getElementById("btnDownloadEvidence");

// QR 모달
const qrModal = document.getElementById("qrModal");
const btnCloseQrModal = document.getElementById("btnCloseQrModal");
const qrImage = document.getElementById("qrImage");
const inputCamUrl = document.getElementById("inputCamUrl");
const btnCopyUrl = document.getElementById("btnCopyUrl");

// 상태 변수
let ws = null;
let soundEnabled = true;
let audioCtx = null;
const cameraMap = new Map(); // cam_id -> { element, lastSeen, data }
let incidentsData = [];

// 1. Web Audio 경보 사이렌 음향
function playAlarmSound() {
  if (!soundEnabled) return;
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, audioCtx.currentTime); // A5
    osc.frequency.exponentialRampToValueAtTime(440, audioCtx.currentTime + 0.35);

    gain.gain.setValueAtTime(0.3, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.35);

    osc.connect(gain);
    gain.connect(audioCtx.destination);

    osc.start();
    osc.stop(audioCtx.currentTime + 0.35);
  } catch (e) {
    console.warn("오디오 재생 불가:", e);
  }
}

// 2. WebSocket 연결
function connectSurveillanceHub() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${protocol}//${window.location.host}/ws/surveillance?role=dashboard`;

  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    console.log("관제 WebSocket 허브 연결 성공");
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleServerMessage(msg);
    } catch (err) {
      console.error("메시지 파싱 오류:", err);
    }
  };

  ws.onclose = () => {
    console.warn("관제 WebSocket 연결 끊김. 3초 후 재연결...");
    setTimeout(connectSurveillanceHub, 3000);
  };
}

// 3. 서버 메시지 디스패처
function handleServerMessage(msg) {
  if (msg.type === "initial_cameras") {
    renderAllCameras(msg.cameras || []);
  } else if (msg.type === "camera_update") {
    updateCameraNode(msg.camera);
  } else if (msg.type === "camera_removed") {
    removeCameraNode(msg.cam_id);
  } else if (msg.type === "incident_alert") {
    handleIncidentAlert(msg.incident);
  }
}

// 4. CCTV 카메라 노드 렌더링 및 갱신
function updateCameraNode(cam) {
  if (!cam || !cam.cam_id) return;
  emptyCamsPrompt.style.display = "none";

  let node = cameraMap.get(cam.cam_id);
  if (!node) {
    // 새 카메라 카드 생성
    const card = document.createElement("div");
    card.className = "cam-card";
    card.id = `cam_card_${cam.cam_id}`;

    card.innerHTML = `
      <div class="cam-card-header">
        <div class="cam-card-title">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/></svg>
          <span class="cam-name-text">${cam.cam_id} (${cam.name || "지정 위치"})</span>
        </div>
        <span class="cam-status-pill">LIVE</span>
      </div>
      <div class="cam-video-frame">
        <img class="cam-thumb-img" src="${cam.thumbnail || ''}" alt="CCTV Feed">
        <div class="cam-overlay-alert">🚨 춤 동작 감지됨!</div>
      </div>
      <div class="cam-card-footer">
        <div class="cam-metric-line">
          <span>모션 강도</span>
          <span class="cam-score-text">0 / 100</span>
        </div>
        <div class="cam-meter-track">
          <div class="cam-meter-fill"></div>
        </div>
      </div>
    `;

    cctvGrid.appendChild(card);
    node = { element: card, data: cam };
    cameraMap.set(cam.cam_id, node);
  }

  // 데이터 갱신
  node.data = cam;
  const card = node.element;
  const score = Math.round(cam.score || 0);
  const isDancing = cam.status === "dancing";

  const img = card.querySelector(".cam-thumb-img");
  if (cam.thumbnail) img.src = cam.thumbnail;

  const scoreTextEl = card.querySelector(".cam-score-text");
  scoreTextEl.textContent = `${score} / 100`;

  const meterFill = card.querySelector(".cam-meter-fill");
  meterFill.style.width = `${Math.min(100, score)}%`;

  const pill = card.querySelector(".cam-status-pill");

  if (isDancing) {
    card.classList.add("alert-mode");
    pill.className = "cam-status-pill danger";
    pill.textContent = "DANCE ALERT";
    meterFill.className = "cam-meter-fill danger";
  } else if (score >= 26) {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill";
    pill.textContent = "NORMAL MOTION";
    meterFill.className = "cam-meter-fill warn";
  } else {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill";
    pill.textContent = "LIVE";
    meterFill.className = "cam-meter-fill";
  }

  updateHeaderCameraCount();
}

function renderAllCameras(cams) {
  if (cams.length === 0) {
    emptyCamsPrompt.style.display = "flex";
  } else {
    emptyCamsPrompt.style.display = "none";
    cams.forEach(updateCameraNode);
  }
  updateHeaderCameraCount();
}

function removeCameraNode(camId) {
  const node = cameraMap.get(camId);
  if (node) {
    node.element.remove();
    cameraMap.delete(camId);
  }
  if (cameraMap.size === 0) {
    emptyCamsPrompt.style.display = "flex";
  }
  updateHeaderCameraCount();
}

function updateHeaderCameraCount() {
  const count = cameraMap.size;
  activeCamCountText.textContent = `${count}대 카메라 감시 중`;
}

// 5. 춤 위반 사건 접수 및 처리
function handleIncidentAlert(incident) {
  playAlarmSound();

  // 목록 최상단 추가
  incidentsData.unshift(incident);
  renderIncidentsList();

  // 해당 카메라 카드 강조
  const node = cameraMap.get(incident.camera_id);
  if (node) {
    node.element.classList.add("alert-mode");
    setTimeout(() => {
      if (node.data?.status !== "dancing") {
        node.element.classList.remove("alert-mode");
      }
    }, 4000);
  }
}

// 6. 사건 목록 렌더링
function renderIncidentsList() {
  incidentsList.innerHTML = "";
  incidentTotalCount.textContent = `${incidentsData.length}건`;

  if (incidentsData.length === 0) {
    incidentsList.innerHTML = `
      <div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 13px;">
        기록된 춤 위반 사건이 없습니다.
      </div>
    `;
    return;
  }

  incidentsData.forEach((item) => {
    const card = document.createElement("div");
    card.className = "incident-card";
    card.innerHTML = `
      <div class="incident-card-top">
        <span class="incident-loc">${item.camera_id} (${item.camera_name || "위치"})</span>
        <span class="incident-score-badge">${Math.round(item.dance_score)}점</span>
      </div>
      <div class="incident-time">🕒 ${item.timestamp}</div>
      <div class="incident-reason-preview">${item.reasons?.[0] || "임계치 초과 춤 동작 감지"}</div>
    `;

    card.addEventListener("click", () => openEvidenceModal(item));
    incidentsList.appendChild(card);
  });
}

// 7. 증거 리포트 모달 열기 (Explainable Evidence Inspector)
function openEvidenceModal(item) {
  modalIncidentId.textContent = item.incident_id;
  modalTimestamp.textContent = item.timestamp;
  modalCamName.textContent = `${item.camera_id} (${item.camera_name})`;
  modalScoreVal.textContent = `${Math.round(item.dance_score)} / 100`;
  modalConfVal.textContent = `${Math.round(item.confidence || item.dance_score)}%`;
  modalBpmVal.textContent = item.metrics?.bpm_estimate ? `${item.metrics.bpm_estimate} BPM` : "비트 동기화 바운스";
  modalDurationVal.textContent = `${item.metrics?.analysis_duration_sec || 5.0}초`;

  // 비디오 로드
  if (item.video_url) {
    evidenceVideo.src = item.video_url;
    btnDownloadEvidence.href = item.video_url;
    btnDownloadEvidence.download = `${item.incident_id}.webm`;
    evidenceVideo.play().catch(() => {});
  } else {
    evidenceVideo.src = "";
  }

  // 체크리스트 상태
  const chk = item.checklist || {};
  chkBody.textContent = chk.is_body_detected ? "✓ 확인" : "✕ 미흡";
  chkBody.style.color = chk.is_body_detected ? "var(--emerald)" : "var(--danger)";

  chkMove.textContent = chk.is_moving ? "✓ 확인" : "✕ 미흡";
  chkMove.style.color = chk.is_moving ? "var(--emerald)" : "var(--danger)";

  chkRhythm.textContent = chk.is_rhythmic ? "✓ 확인" : "✕ 미흡";
  chkRhythm.style.color = chk.is_rhythmic ? "var(--emerald)" : "var(--danger)";

  chkDynamic.textContent = chk.is_dynamic ? "✓ 확인" : "✕ 미흡";
  chkDynamic.style.color = chk.is_dynamic ? "var(--emerald)" : "var(--danger)";

  chkSustained.textContent = chk.is_sustained ? "✓ 확인" : "✕ 미흡";
  chkSustained.style.color = chk.is_sustained ? "var(--emerald)" : "var(--danger)";

  // 판정 채택 근거 5종
  modalReasonsList.innerHTML = "";
  const reasons = item.reasons || [
    "신체 12개 주요 관절 가속도 임계치(50점) 초과",
    "골반 수직 변위 파형 리듬 주기성(BPM) 65% 이상 일치",
    "상체 폭 대비 1.4배 이상의 사지 가동 범위 충족",
    "3.0초 이상 지속적인 댄스 동작 유지",
    "골반 대비 사지 상대 변위(Anti-Shake) 필터 통과"
  ];

  reasons.forEach((r) => {
    const li = document.createElement("li");
    li.textContent = r;
    modalReasonsList.appendChild(li);
  });

  evidenceModal.classList.add("active");
}

function closeEvidenceModal() {
  evidenceVideo.pause();
  evidenceVideo.src = "";
  evidenceModal.classList.remove("active");
}

// 8. API 데이터 로드
async function fetchIncidents() {
  try {
    const res = await fetch("/api/incidents?limit=50");
    if (res.ok) {
      incidentsData = await res.json();
      renderIncidentsList();
    }
  } catch (err) {
    console.error("사건 기록 조회 실패:", err);
  }
}

async function clearAllIncidents() {
  if (!confirm("모든 사건 기록 및 저장된 증거 영상을 초기화하시겠습니까?")) return;
  try {
    await fetch("/api/incidents", { method: "DELETE" });
    incidentsData = [];
    renderIncidentsList();
  } catch (err) {
    alert("초기화 실패: " + err.message);
  }
}

// 9. QR 모달 열기 (서버의 실제 로컬 IP 연동)
async function openQrModal() {
  let camUrl = `${window.location.origin}/camera`;
  try {
    const res = await fetch("/api/network-info");
    if (res.ok) {
      const netInfo = await res.json();
      if (netInfo.camera_url) {
        camUrl = netInfo.camera_url;
      }
    }
  } catch (err) {
    console.warn("네트워크 정보 조회 실패, 현재 origin 사용:", err);
  }

  inputCamUrl.value = camUrl;
  qrImage.src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(camUrl)}`;
  qrModal.classList.add("active");
}

function closeQrModal() {
  qrModal.classList.remove("active");
}

// 10. 발표 시연용 가상 춤 이벤트 트리거 (발표 안전망)
async function triggerDemoSimulation() {
  const dummyMetadata = {
    incident_id: `INC-DEMO-${Date.now().toString().slice(-4)}`,
    camera_id: "CAM-01",
    camera_name: "홀 중앙 (테이블 4)",
    timestamp: new Date().toLocaleString("ko-KR"),
    dance_score: 78.4,
    confidence: 85.0,
    checklist: {
      is_body_detected: true,
      is_moving: true,
      is_rhythmic: true,
      is_dynamic: true,
      is_sustained: true
    },
    metrics: {
      energy_level: 0.128,
      bpm_estimate: 124,
      periodicity_score: 0.72,
      analysis_duration_sec: 5.0,
      person_count: 2
    },
    reasons: [
      "신체 12개 주요 관절 가속도 지표 78점 (임계치 50점 돌파)",
      "골반 수직 바운스 주기성 124 BPM 감지 (일치율 72%)",
      "상체 폭 대비 1.6배 이상의 사지 가동 범위(ROM) 충족",
      "3.0초 롤링 윈도우 내 연속 춤 상태 유지",
      "상대 변위 필터 통과 (카메라 흔들림 노이즈 0%)"
    ],
    user_agent: "Presentation Demo Client"
  };

  // 1초 더미 비디오 블롭 생성
  const dummyBlob = new Blob([new Uint8Array(1000)], { type: "video/webm" });
  const formData = new FormData();
  formData.append("video", dummyBlob, `${dummyMetadata.incident_id}.webm`);
  formData.append("metadata", JSON.stringify(dummyMetadata));

  try {
    await fetch("/api/incidents", {
      method: "POST",
      body: formData
    });
  } catch (err) {
    console.error("데모 시뮬레이션 실패:", err);
  }
}

// 이벤트 리스너 바인딩
btnSoundToggle.addEventListener("click", () => {
  soundEnabled = !soundEnabled;
  btnSoundToggle.classList.toggle("active-sound", soundEnabled);
  soundLabel.textContent = soundEnabled ? "경보음 ON" : "경보음 OFF";
  if (soundEnabled) playAlarmSound();
});

btnQrConnect.addEventListener("click", openQrModal);
btnPromptConnect.addEventListener("click", openQrModal);
btnCloseQrModal.addEventListener("click", closeQrModal);

btnCopyUrl.addEventListener("click", () => {
  navigator.clipboard.writeText(inputCamUrl.value);
  btnCopyUrl.textContent = "✓ 복사 완료!";
  setTimeout(() => {
    btnCopyUrl.textContent = "접속 URL 복사";
  }, 2000);
});

btnSimulateAlert.addEventListener("click", triggerDemoSimulation);
btnClearData.addEventListener("click", clearAllIncidents);

btnCloseModal.addEventListener("click", closeEvidenceModal);
evidenceModal.addEventListener("click", (e) => {
  if (e.target === evidenceModal) closeEvidenceModal();
});
qrModal.addEventListener("click", (e) => {
  if (e.target === qrModal) closeQrModal();
});

// 초기화
window.addEventListener("DOMContentLoaded", () => {
  connectSurveillanceHub();
  fetchIncidents();
});
