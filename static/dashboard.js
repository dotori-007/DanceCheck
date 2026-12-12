/**
 * DanceWatch - dashboard.js
 * 메인 컴퓨터 관제 센터 대시보드 로직
 */

// DOM 요소
const activeCamCountText = document.getElementById("activeCamCountText");
const btnSoundToggle = document.getElementById("btnSoundToggle");
const soundLabel = document.getElementById("soundLabel");
const btnExportAll = document.getElementById("btnExportAll");
const exportBtnLabel = document.getElementById("exportBtnLabel");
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
const evidenceChecklist = document.getElementById("evidenceChecklist");

// 카메라 노드가 보낸 문자열은 신뢰할 수 없으므로 HTML 삽입 전 반드시 이스케이프
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
}

function safeImageSrc(src) {
  return typeof src === "string" && src.startsWith("data:image/") ? src : "";
}
const modalReasonsList = document.getElementById("modalReasonsList");
const btnDownloadEvidence = document.getElementById("btnDownloadEvidence");
const btnDownloadJson = document.getElementById("btnDownloadJson");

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
let currentSelectedIncident = null;
const LOCAL_STORAGE_KEY = "dw_surveillance_incidents_cache";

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
    syncCameraNodesHttp();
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

// HTTP 백업 카메라 노드 동기화: WebSocket 이 끊겼을 때만 3초 주기 폴링 (서버 부하 절감)
async function syncCameraNodesHttp() {
  try {
    const res = await fetch("/api/camera/nodes");
    if (res.ok) {
      const cams = await res.json();
      if (Array.isArray(cams)) {
        renderAllCameras(cams);
      }
    }
  } catch (e) {
    // 백그라운드 조용히 무시
  }
}
setInterval(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) syncCameraNodesHttp();
}, 3000);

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
  } else if (msg.type === "incident_update") {
    handleIncidentUpdate(msg.incident);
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
          <span class="cam-name-text">${escapeHtml(cam.cam_id)} (${escapeHtml(cam.name || "지정 위치")})</span>
        </div>
        <span class="cam-status-pill">LIVE</span>
      </div>
      <div class="cam-video-frame">
        <img class="cam-thumb-img" src="${escapeHtml(safeImageSrc(cam.thumbnail))}" alt="CCTV Feed" style="${cam.thumbnail ? 'display:block;' : 'display:none;'}">
        <div class="cam-placeholder-text" style="${cam.thumbnail ? 'display:none;' : 'display:flex;'} color: var(--text-muted); font-size: 12px; align-items: center; justify-content: center; height: 100%;">
          🎥 카메라 영상 수신 대기 중...
        </div>
        <div class="cam-overlay-alert">🚨 춤 동작 감지됨!</div>
      </div>
      <div class="cam-card-footer">
        <div class="cam-state-line">
          <span class="cam-verdict-text">상태 수신 대기 중</span>
        </div>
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

  setCardImage(card, cam.thumbnail);

  const verdictEl = card.querySelector(".cam-verdict-text");
  const verdict = cam.metrics?.verdict || cam.metrics?.status || "";
  verdictEl.textContent = cam.status === "stale"
    ? "⚠️ 카메라 신호 끊김 (네트워크/화면 꺼짐 확인)"
    : (verdict || "관제 모니터링 중");
  card.classList.toggle("offline", cam.status === "paused" || cam.status === "stale");

  const scoreTextEl = card.querySelector(".cam-score-text");
  scoreTextEl.textContent = `${score} / 100`;

  const meterFill = card.querySelector(".cam-meter-fill");
  meterFill.style.width = `${Math.min(100, score)}%`;

  const pill = card.querySelector(".cam-status-pill");

  if (cam.status === "paused") {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill muted";
    pill.textContent = "일시정지";
    meterFill.className = "cam-meter-fill";
  } else if (cam.status === "stale") {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill warn";
    pill.textContent = "신호 끊김";
    meterFill.className = "cam-meter-fill";
  } else if (isDancing) {
    card.classList.add("alert-mode");
    pill.className = "cam-status-pill danger";
    pill.textContent = "DANCE ALERT";
    meterFill.className = "cam-meter-fill danger";
  } else if (score >= 26) {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill";
    pill.textContent = "움직임";
    meterFill.className = "cam-meter-fill warn";
  } else {
    card.classList.remove("alert-mode");
    pill.className = "cam-status-pill";
    pill.textContent = "LIVE · 정지";
    meterFill.className = "cam-meter-fill";
  }

  updateHeaderCameraCount();
}

function setCardImage(card, src) {
  if (!safeImageSrc(src)) return;
  const img = card.querySelector(".cam-thumb-img");
  const placeholder = card.querySelector(".cam-placeholder-text");
  img.src = src;
  img.style.display = "block";
  if (placeholder) placeholder.style.display = "none";
}


function renderAllCameras(cams) {
  // 서버 목록에 없는 카드(연결 끊긴 카메라) 제거
  const liveIds = new Set(cams.map(c => c.cam_id));
  Array.from(cameraMap.keys()).forEach(id => {
    if (!liveIds.has(id)) removeCameraNode(id);
  });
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
  if (!incident || incidentsData.some(i => i.incident_id === incident.incident_id)) return;
  playAlarmSound();

  // 목록 최상단 추가 및 로컬 캐시 동기화
  incidentsData.unshift(incident);
  saveIncidentsToCache();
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

// 증거 영상 처리 상태 갱신 (녹화 중 → 처리 중 → 재생 가능)
function handleIncidentUpdate(incident) {
  if (!incident) return;
  const idx = incidentsData.findIndex(i => i.incident_id === incident.incident_id);
  if (idx === -1) {
    incidentsData.unshift(incident);
  } else {
    incidentsData[idx] = incident;
  }
  saveIncidentsToCache();
  renderIncidentsList();
  if (currentSelectedIncident && currentSelectedIncident.incident_id === incident.incident_id
      && evidenceModal.classList.contains("active")) {
    openEvidenceModal(incident);
  }
}

const SERVER_MISSING_TEXT = "⚠️ 서버 재시작으로 영상 만료 (이 브라우저 기록만 남음)";
const VIDEO_STATUS_TEXT = {
  pending: "🎥 증거 영상 녹화 중...",
  processing: "⚙️ 증거 영상 처리 중...",
  none: "증거 영상 없음",
};
function videoNote(item) {
  return item._server_missing ? SERVER_MISSING_TEXT : (VIDEO_STATUS_TEXT[item.video_status] || "");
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
        <span class="incident-loc">${escapeHtml(item.camera_id)} (${escapeHtml(item.camera_name || "위치")})</span>
        <span class="incident-score-badge">${Math.round(Number(item.dance_score) || 0)}점</span>
      </div>
      <div class="incident-time">🕒 ${escapeHtml(item.timestamp)}</div>
      <div class="incident-reason-preview">${escapeHtml(incidentSummary(item))}${videoNote(item) ? ` · ${escapeHtml(videoNote(item))}` : ""}</div>
    `;

    card.addEventListener("click", () => openEvidenceModal(item));
    incidentsList.appendChild(card);
  });
}

// 7. 증거 리포트 모달 열기 (Explainable Evidence Inspector)
function openEvidenceModal(item) {
  currentSelectedIncident = item;
  modalIncidentId.textContent = item.incident_id;
  modalTimestamp.textContent = item.timestamp;
  modalCamName.textContent = `${item.camera_id} (${item.camera_name})`;
  modalScoreVal.textContent = `${Math.round(item.dance_score)} / 100`;
  const evidence = Array.isArray(item.evidence) ? item.evidence : [];
  modalConfVal.textContent = evidence.length
    ? `${evidence.filter(e => e.passed).length} / ${evidence.length}`
    : "-";
  modalBpmVal.textContent = item.metrics?.bpm_estimate ? `${item.metrics.bpm_estimate} BPM` : "측정 불가";
  modalDurationVal.textContent = item.metrics?.motion_streak_sec != null
    ? `${Number(item.metrics.motion_streak_sec).toFixed(1)}초`
    : "-";

  // 비디오 로드
  evidenceVideo.poster = "";
  evidenceVideo.title = videoNote(item);
  const canDownload = !!item.video_url && !item._server_missing;
  btnDownloadEvidence.style.visibility = canDownload ? "visible" : "hidden";
  // 서버가 Content-Disposition: attachment 로 내려주므로 iOS/모바일에서도 '저장'됨
  btnDownloadEvidence.href = canDownload ? `/api/incidents/${encodeURIComponent(item.incident_id)}/download` : "#";
  btnDownloadEvidence.download = canDownload ? `${item.incident_id}.${videoExt(item.video_url)}` : "";
  if (canDownload && !evidenceVideo.src.endsWith(item.video_url)) {
    evidenceVideo.src = item.video_url;
    evidenceVideo.play().catch(() => {});
  } else if (!canDownload) {
    evidenceVideo.removeAttribute("src");
    evidenceVideo.load();
  }

  // 판정 근거 5종: 측정값 / 기준 / 충족 여부
  evidenceChecklist.innerHTML = "";
  if (evidence.length) {
    evidence.forEach((e, i) => {
      const row = document.createElement("div");
      row.className = "checklist-item";
      const label = document.createElement("span");
      label.textContent = `${i + 1}. ${e.label} (기준 ${e.threshold})`;
      const val = document.createElement("span");
      val.textContent = `${e.passed ? "✓" : "✕"} ${e.display}`;
      val.style.color = e.passed ? "var(--emerald)" : "var(--danger)";
      val.style.fontWeight = "700";
      row.append(label, val);
      evidenceChecklist.appendChild(row);
    });
  } else {
    const row = document.createElement("div");
    row.className = "checklist-item";
    row.textContent = "측정 근거가 기록되지 않은 사건입니다 (이전 버전 기록).";
    evidenceChecklist.appendChild(row);
  }

  // 판정 채택 사유
  modalReasonsList.innerHTML = "";
  const reasons = Array.isArray(item.reasons) ? [...item.reasons] : [];
  if (item.includes_pre_roll && item.pre_roll_sec) {
    reasons.unshift(`증거 영상: 감지 이전 ${Number(item.pre_roll_sec).toFixed(1)}초 장면 포함`);
  } else if (item.includes_pre_roll) {
    reasons.unshift("증거 영상: 감지 이전 장면 포함 (직전 세그먼트 연결)");
  }
  if (item._server_missing) {
    reasons.unshift(SERVER_MISSING_TEXT);
  } else if (VIDEO_STATUS_TEXT[item.video_status]) {
    reasons.unshift(`${VIDEO_STATUS_TEXT[item.video_status]} (완료되면 자동으로 표시됩니다)`);
  }
  const m = item.metrics || {};
  if (m.body_mode) {
    const who = m.person_count > 1
      ? `화면 속 ${m.person_count}명 중 ${m.dancing_person_count || 1}명 춤 (사람별 판정)`
      : "1명 (사람별 판정)";
    const how = m.body_mode === "upper" ? "상반신 판정 (하체가 가려져 어깨·팔 기준, 점수 기준 상향)" : "전신 판정";
    const held = m.dancing_hold_sec ? ` · 춤 판정 ${Number(m.dancing_hold_sec).toFixed(1)}초 유지 후 확정` : "";
    reasons.unshift(`판정 대상: ${who} · ${how}${held}`);
  }
  if (item.evidence_overlay) {
    reasons.unshift(item.evidence_layout === "side_by_side"
      ? "증거 영상 구성: 왼쪽 = 촬영 영상 + 본 트래킹 / 오른쪽 = 판정 근거 + 최근 10초 지표 변화 그래프"
      : "증거 영상 오른쪽에 판정 근거 패널이 함께 저장됨");
  }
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
  currentSelectedIncident = null;
  evidenceModal.classList.remove("active");
}

// 단일 사건 JSON 다운로드
function downloadCurrentIncidentJson() {
  if (!currentSelectedIncident) return;
  const jsonStr = JSON.stringify(currentSelectedIncident, null, 2);
  const blob = new Blob([jsonStr], { type: "application/json" });
  triggerDownload(URL.createObjectURL(blob), `${currentSelectedIncident.incident_id}_Evidence_Report.json`);
}

// 로컬스토리지 영구 캐시 동기화 (Render 슬립/재시작 대비)
function saveIncidentsToCache() {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(incidentsData));
  } catch (e) {}
}

function loadIncidentsFromCache() {
  try {
    const cached = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (e) {}
  return [];
}

// 8. API 데이터 로드 & 로컬 캐시 병합
async function fetchIncidents() {
  const cached = loadIncidentsFromCache();
  try {
    const res = await fetch("/api/incidents?limit=50");
    if (res.ok) {
      const serverData = await res.json();
      // 서버 데이터와 로컬 캐시 병합 (중복 incident_id 제거)
      const map = new Map();
      serverData.forEach(item => map.set(item.incident_id, item));
      cached.forEach(item => {
        if (!map.has(item.incident_id)) {
          // 서버에 없는 기록(서버 재시작으로 삭제됨): 영상은 더 이상 받을 수 없음
          map.set(item.incident_id, { ...item, _server_missing: true });
        }
      });
      incidentsData = Array.from(map.values()).sort(IncidentOrder.compareIncidentsNewestFirst);
      saveIncidentsToCache();
      renderIncidentsList();
      return;
    }
  } catch (err) {
    console.warn("서버 사건 목록 조회 실패, 로컬 캐시 사용:", err);
  }

  if (cached.length > 0) {
    incidentsData = cached;
    renderIncidentsList();
  }
}

async function clearAllIncidents() {
  if (!confirm("모든 사건 기록 및 저장된 증거 영상을 초기화하시겠습니까?")) return;
  try {
    let token = sessionStorage.getItem("dw_admin_token") || "";
    let res = await fetch("/api/incidents", { method: "DELETE", headers: { "X-Admin-Token": token } });
    if (res.status === 403) {
      token = prompt("서버에 관리자 토큰(DANCEWATCH_ADMIN_TOKEN)이 설정되어 있습니다. 토큰을 입력하세요:") || "";
      if (!token) return;
      res = await fetch("/api/incidents", { method: "DELETE", headers: { "X-Admin-Token": token } });
      if (res.status === 403) {
        alert("토큰이 올바르지 않습니다. 기록을 삭제하지 않았습니다.");
        return;
      }
      try { sessionStorage.setItem("dw_admin_token", token); } catch (e) {}
    }
    if (!res.ok) {
      // 서버 기록이 남아 있으므로 화면·캐시도 그대로 둔다 (지워진 것처럼 보이면 안 됨)
      alert(`서버에서 기록을 삭제하지 못했습니다 (HTTP ${res.status}). 기록은 그대로 유지됩니다.`);
      return;
    }
  } catch (err) {
    console.warn("사건 기록 삭제 요청 실패:", err);
    alert("서버에 연결할 수 없어 기록을 삭제하지 못했습니다. 기록은 그대로 유지됩니다.");
    return;
  }
  incidentsData = [];
  localStorage.removeItem(LOCAL_STORAGE_KEY);
  renderIncidentsList();
}

// 9. 전체 사건 및 비디오 일괄 ZIP 내보내기 (Export All Evidence)
// 파일 다운로드 트리거 (DOM 에 붙여 클릭해야 Firefox/Safari 에서도 동작)
function triggerDownload(href, filename) {
  const a = document.createElement("a");
  a.href = href;
  if (filename) a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    if (href.startsWith("blob:")) URL.revokeObjectURL(href);
  }, 4000);
}

// 전체 증거 ZIP: 서버가 직접 압축해 attachment 로 내려줌 (브라우저 메모리/라이브러리 불필요)
async function exportAllEvidenceZip() {
  const origText = exportBtnLabel.textContent;
  btnExportAll.disabled = true;
  exportBtnLabel.textContent = "서버에서 ZIP 생성 중...";
  try {
    const res = await fetch("/api/incidents?limit=1000", { cache: "no-store" });
    const serverItems = res.ok ? await res.json() : [];
    if (serverItems.length === 0) {
      alert("서버에 저장된 춤 적발 기록이 없습니다.\n(Render 무료 서버는 재시작/재배포 시 기록과 영상이 삭제됩니다.)");
      return;
    }
    triggerDownload("/api/incidents/export.zip");
    const missing = serverItems.filter(i => i.video_status !== "ready" && i.video_status !== "raw").length;
    exportBtnLabel.textContent = "✓ 다운로드 시작됨";
    if (missing > 0) {
      console.info(`영상이 없는 기록 ${missing}건은 JSON 보고서에만 포함됩니다.`);
    }
  } catch (err) {
    console.error("일괄 내보내기 실패:", err);
    alert("내보내기 중 오류가 발생했습니다: " + (err.message || err));
  } finally {
    setTimeout(() => {
      exportBtnLabel.textContent = origText;
      btnExportAll.disabled = false;
    }, 2500);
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

// 사건 목록 카드용 한 줄 요약
function incidentSummary(item) {
  const ev = Array.isArray(item.evidence) ? item.evidence : [];
  if (ev.length) return `판정 근거 ${ev.filter(e => e.passed).length}/${ev.length} 충족`;
  return item.reasons?.[0] || "춤 동작 감지";
}

// URL에서 영상 확장자 추출 (기본 mp4)
function videoExt(url) {
  const m = (url || "").match(/\.(mp4|webm|mov)(\?|$)/i);
  return m ? m[1].toLowerCase() : "mp4";
}

// 시연용 가상 증거 영상: 캔버스에 춤추는 스틱 피규어를 그려 실제 영상 파일로 녹화
// 시연용 증거 영상: 카메라와 같은 [영상+본 트래킹 | 판정 근거·변화 그래프] 좌우 구성을 브라우저에서 직접 녹화
async function recordDemoClip(durationMs, meta) {
  if (typeof MediaRecorder === "undefined") return null;
  const P = window.DanceWatchPanel;
  const H = 480;
  const LW = 360;
  const PW = P ? P.PANEL_W : 0;
  const c = document.createElement("canvas");
  c.width = LW + PW;
  c.height = H;
  if (!c.captureStream) return null;
  const g = c.getContext("2d");
  const panel = document.createElement("canvas");
  panel.width = PW || 1;
  panel.height = H;
  const pg = panel.getContext("2d");
  const stream = c.captureStream(15);
  const mime = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp8", "video/webm"]
    .find(m => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || "";
  const rec = new MediaRecorder(stream, { videoBitsPerSecond: 1000000, ...(mime ? { mimeType: mime } : {}) });
  const chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise(r => { rec.onstop = r; });

  const evidence = (meta.evidence || []).map(e => ({ ...e, ratio: e.ratio ?? 1.3 }));
  const history = [];
  const line = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
  const t0 = performance.now();
  const detectAt = t0 + durationMs * 0.6;
  const draw = () => {
    const now = performance.now();
    const t = (now - t0) / 1000;
    // 왼쪽: 가상 인물 + 본 트래킹
    g.fillStyle = "#1e293b";
    g.fillRect(0, 0, LW, H);
    const cx = LW / 2, bob = Math.sin(t * 8) * 12, arm = Math.sin(t * 6) * 1.2;
    g.strokeStyle = "#38bdf8";
    g.lineWidth = 6;
    g.lineCap = "round";
    g.beginPath(); g.arc(cx, 130 + bob, 24, 0, Math.PI * 2); g.stroke();
    line(cx, 154 + bob, cx, 270 + bob);
    line(cx, 180 + bob, cx - 70 * Math.cos(arm), 180 + bob - 70 * Math.sin(arm));
    line(cx, 180 + bob, cx + 70 * Math.cos(arm), 180 + bob - 70 * Math.sin(arm));
    line(cx, 270 + bob, cx - 40 + Math.sin(t * 8) * 12, 400);
    line(cx, 270 + bob, cx + 40 - Math.sin(t * 8) * 12, 400);
    g.fillStyle = "rgba(0,0,0,0.55)";
    g.fillRect(8, 8, LW - 16, 24);
    g.fillStyle = "#fbbf24";
    g.font = "bold 14px sans-serif";
    g.textBaseline = "middle";
    g.fillText("DEMO · 시연용 가상 증거 영상", 16, 20);
    if (now >= detectAt) {
      g.strokeStyle = "#ef4444";
      g.lineWidth = 6;
      g.strokeRect(3, 3, LW - 6, H - 6);
    }
    // 오른쪽: 판정 근거 + 변화 그래프
    if (P) {
      const ramp = Math.min(1.5, 0.3 + t / (durationMs / 1000) * 1.6);
      history.push({ t: now, n: evidence.map((e, i) => ramp * (0.85 + 0.15 * Math.sin(t * 4 + i))) });
      P.draw(pg, PW, H, {
        camera: `${meta.camera_id} (${meta.camera_name})`,
        clock: new Date().toLocaleTimeString("ko-KR", { hour12: false }),
        alert: now >= detectAt ? { incident_id: meta.incident_id } : null,
        score: meta.dance_score,
        evidence,
        history,
        now,
        windowMs: durationMs,
        marks: now >= detectAt ? [detectAt] : []
      });
      g.drawImage(panel, LW, 0);
    }
  };
  draw();
  const timer = setInterval(draw, 66);
  rec.start();
  await new Promise(r => setTimeout(r, durationMs));
  rec.stop();
  await stopped;
  clearInterval(timer);
  return new Blob(chunks, { type: rec.mimeType || mime || "video/webm" });
}

// 10. 발표 시연용 가상 춤 이벤트 트리거 (발표 안전망)
async function triggerDemoSimulation() {
  const dummyMetadata = {
    incident_id: `INC-DEMO-${Date.now().toString().slice(-4)}`,
    camera_id: "CAM-01",
    camera_name: "홀 중앙 (테이블 4)",
    timestamp: new Date().toLocaleString("ko-KR"),
    created_at: Date.now(),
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
      energy_level: 1.12,
      bpm_estimate: 124,
      periodicity_score: 0.72,
      arm_span_ratio: 1.48,
      limb_independence: 0.81,
      motion_streak_sec: 4.2,
      analysis_window_sec: 3.0,
      person_count: 1
    },
    evidence: [
      { key: "energy", label: "운동 에너지 지표", value: 78, display: "78점", threshold: "50점 이상", passed: true },
      { key: "periodicity", label: "리듬 주기성", value: 0.72, display: "72%", threshold: "50% 이상", passed: true },
      { key: "arm_span", label: "사지 가동 범위", value: 1.48, display: "1.48배", threshold: "몸통 길이의 1.25배 이상", passed: true },
      { key: "sustained", label: "시간적 지속성", value: 4.2, display: "4.2초", threshold: "3.0초 이상 연속", passed: true },
      { key: "anti_shake", label: "카메라 흔들림 면역 (사지 독립 가동율)", value: 0.81, display: "81%", threshold: "50% 이상", passed: true }
    ],
    passed_count: 5,
    reasons: ["[시연용 가상 사건] 아래 수치는 실제 측정값이 아닌 예시입니다."],
    user_agent: "Presentation Demo Client"
  };

  // 실제 재생 가능한 4초 시연용 영상을 브라우저에서 생성 (서버는 저장만 함)
  const origLabel = btnSimulateAlert.textContent;
  btnSimulateAlert.disabled = true;
  btnSimulateAlert.textContent = "⏺ 시연 영상 생성 중...";
  let demoBlob = null;
  try {
    demoBlob = await recordDemoClip(4000, dummyMetadata);
  } catch (e) {
    console.warn("시연 영상 생성 실패:", e);
  }
  btnSimulateAlert.disabled = false;
  btnSimulateAlert.textContent = origLabel;
  if (!demoBlob) demoBlob = new Blob([new Uint8Array(1000)], { type: "video/webm" });

  const demoExt = (demoBlob.type || "").includes("mp4") ? "mp4" : "webm";
  const formData = new FormData();
  formData.append("video", demoBlob, `${dummyMetadata.incident_id}.${demoExt}`);
  if (window.DanceWatchPanel && demoBlob.size > 1000) dummyMetadata.evidence_layout = "side_by_side";
  dummyMetadata.pre_roll_sec = 2.4;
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
btnExportAll.addEventListener("click", exportAllEvidenceZip);
btnDownloadJson.addEventListener("click", downloadCurrentIncidentJson);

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
