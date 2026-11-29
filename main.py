import os
import json
import asyncio
import uuid
import shutil
from datetime import datetime
from typing import List, Optional, Dict, Any, Set
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, status, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOGS_FILE_PATH = os.path.join(BASE_DIR, "logs.json")
INCIDENTS_FILE_PATH = os.path.join(BASE_DIR, "incidents.json")
STATIC_DIR = os.path.join(BASE_DIR, "static")
INCIDENTS_DIR = os.path.join(STATIC_DIR, "incidents")

# 동시 파일 접근 제어를 위한 비동기 락
file_lock = asyncio.Lock()
incident_lock = asyncio.Lock()

def init_storage():
    """저장소 파일 및 증거 영상 디렉토리 초기화"""
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    
    for path in [LOGS_FILE_PATH, INCIDENTS_FILE_PATH]:
        if not os.path.exists(path):
            with open(path, "w", encoding="utf-8") as f:
                json.dump([], f, ensure_ascii=False, indent=2)
        else:
            try:
                with open(path, "r", encoding="utf-8") as f:
                    content = f.read().strip()
                    if not content:
                        raise ValueError("Empty file")
                    json.loads(content)
            except Exception:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump([], f, ensure_ascii=False, indent=2)

# --- 관제 실시간 WebSocket 매니저 ---
class SurveillanceManager:
    def __init__(self):
        # 연결된 관제 대시보드 소켓 목록
        self.dashboards: Set[WebSocket] = set()
        # 활성 카메라 상태: { cam_id: { "name": ..., "ws": ws, "last_seen": ..., "status": ..., "score": ..., "thumbnail": ... } }
        self.cameras: Dict[str, Dict[str, Any]] = {}
        self._lock = asyncio.Lock()

    async def connect_dashboard(self, ws: WebSocket):
        await ws.accept()
        self.dashboards.add(ws)
        # 현재 등록된 카메라 목록 스냅샷 즉시 전송
        await self.send_camera_snapshot(ws)

    def disconnect_dashboard(self, ws: WebSocket):
        self.dashboards.discard(ws)

    async def register_or_update_camera(self, cam_id: str, name: str, ws: WebSocket, status_str: str, score: float, metrics: Dict[str, Any], thumbnail: Optional[str] = None):
        async with self._lock:
            cam_data = {
                "cam_id": cam_id,
                "name": name,
                "status": status_str,
                "score": score,
                "metrics": metrics,
                "thumbnail": thumbnail,
                "last_seen": datetime.now().isoformat()
            }
            self.cameras[cam_id] = cam_data

        # 대시보드들에 카메라 상태 브로드캐스트
        await self.broadcast_to_dashboards({
            "type": "camera_update",
            "camera": cam_data
        })

    async def remove_camera(self, cam_id: str):
        async with self._lock:
            if cam_id in self.cameras:
                del self.cameras[cam_id]
        await self.broadcast_to_dashboards({
            "type": "camera_removed",
            "cam_id": cam_id
        })

    async def send_camera_snapshot(self, ws: WebSocket):
        async with self._lock:
            cams = list(self.cameras.values())
        try:
            await ws.send_json({
                "type": "initial_cameras",
                "cameras": cams
            })
        except Exception:
            pass

    async def broadcast_to_dashboards(self, message: Dict[str, Any]):
        dead_sockets = set()
        for ws in self.dashboards:
            try:
                await ws.send_json(message)
            except Exception:
                dead_sockets.add(ws)
        for dead in dead_sockets:
            self.dashboards.discard(dead)

surveillance_manager = SurveillanceManager()

@asynccontextmanager
async def lifespan(app: FastAPI):
    init_storage()
    yield

app = FastAPI(
    title="DanceWatch Surveillance Server",
    description="음식점 춤 행위 다채널 모바일 관제 및 증거 수집 서버",
    version="2.0.0",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- 레거시 Pydantic 모델 호환 ---
class ChecklistStatus(BaseModel):
    is_body_detected: bool = Field(..., description="전신/주요 관절 인식 여부")
    is_moving: bool = Field(..., description="기준치 이상의 유의미한 움직임 감지")
    is_rhythmic: bool = Field(..., description="리듬감 및 주기적 바운스/패턴 감지")
    is_dynamic: bool = Field(..., description="사지 및 가동 범위(Range of Motion) 충족")
    is_sustained: bool = Field(..., description="연속성 및 지속 시간 충족")

class MetricDetails(BaseModel):
    dance_score: float = Field(..., ge=0, le=100)
    energy_level: float = Field(...)
    bpm_estimate: Optional[float] = None
    periodicity_score: float = Field(...)
    analysis_duration_sec: float = Field(...)
    fps: Optional[float] = None
    person_count: Optional[int] = 1

class DanceLogEntry(BaseModel):
    session_id: Optional[str] = None
    timestamp: Optional[str] = None
    is_dancing: bool
    confidence: float
    checklist: ChecklistStatus
    metrics: MetricDetails
    notes: Optional[str] = None
    user_agent: Optional[str] = None

# --- 시스템 헬스체크 ---
@app.get("/api/health")
async def health_check():
    return {
        "status": "healthy",
        "service": "DanceWatch Surveillance",
        "timestamp": datetime.now().isoformat(),
        "active_cameras": len(surveillance_manager.cameras),
        "active_dashboards": len(surveillance_manager.dashboards)
    }

# --- WebSocket 관제 허브 ---
@app.websocket("/ws/surveillance")
async def websocket_surveillance(websocket: WebSocket):
    query_params = websocket.query_params
    role = query_params.get("role", "dashboard")
    cam_id = query_params.get("cam_id", None)
    cam_name = query_params.get("name", "카메라")

    if role == "dashboard":
        await surveillance_manager.connect_dashboard(websocket)
        try:
            while True:
                data = await websocket.receive_text()
                # 대시보드에서 들어오는 ping 등 처리
        except WebSocketDisconnect:
            surveillance_manager.disconnect_dashboard(websocket)
        except Exception:
            surveillance_manager.disconnect_dashboard(websocket)

    elif role == "camera":
        if not cam_id:
            cam_id = f"cam_{uuid.uuid4().hex[:6]}"
        await websocket.accept()
        try:
            while True:
                msg = await websocket.receive_json()
                msg_type = msg.get("type")
                if msg_type == "heartbeat":
                    await surveillance_manager.register_or_update_camera(
                        cam_id=cam_id,
                        name=msg.get("name", cam_name),
                        ws=websocket,
                        status_str=msg.get("status", "idle"),
                        score=float(msg.get("score", 0.0)),
                        metrics=msg.get("metrics", {}),
                        thumbnail=msg.get("thumbnail")
                    )
        except WebSocketDisconnect:
            await surveillance_manager.remove_camera(cam_id)
        except Exception:
            await surveillance_manager.remove_camera(cam_id)

# --- 춤 위반 사건(Incident) 접수 및 증거 영상 업로드 API ---
@app.post("/api/incidents", status_code=status.HTTP_201_CREATED)
async def create_incident(
    video: UploadFile = File(...),
    metadata: str = Form(...)
):
    """
    모바일 카메라 노드에서 춤 감지 시 5초 증거 영상 및 XAI 근거 지표를 접수
    """
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    try:
        data = json.loads(metadata)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="유효하지 않은 metadata JSON 형식입니다.")

    incident_id = data.get("incident_id") or f"INC-{uuid.uuid4().hex[:8].upper()}"
    timestamp_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    timestamp_file = datetime.now().strftime("%Y%m%d_%H%M%S")
    
    # 비디오 확장자 감지
    filename_orig = video.filename or "evidence.webm"
    ext = os.path.splitext(filename_orig)[1] or ".webm"
    video_filename = f"{incident_id}_{timestamp_file}{ext}"
    video_disk_path = os.path.join(INCIDENTS_DIR, video_filename)

    # 비디오 파일 저장
    try:
        with open(video_disk_path, "wb") as buffer:
            shutil.copyfileobj(video.file, buffer)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"영상 저장 실패: {str(e)}")

    video_url = f"/static/incidents/{video_filename}"

    incident_record = {
        "incident_id": incident_id,
        "camera_id": data.get("camera_id", "CAM-UNKNOWN"),
        "camera_name": data.get("camera_name", "미지정 카메라"),
        "timestamp": data.get("timestamp", timestamp_str),
        "video_url": video_url,
        "dance_score": float(data.get("dance_score", 0.0)),
        "confidence": float(data.get("confidence", 0.0)),
        "checklist": data.get("checklist", {}),
        "metrics": data.get("metrics", {}),
        "reasons": data.get("reasons", [
            "신체 12개 주요 관절 가속도 임계치(50점) 초과",
            "골반 수직 변위 파형 리듬 주기성(BPM) 65% 이상 일치",
            "상체 폭 대비 1.4배 이상의 사지 가동 범위 충족",
            "3.0초 이상 지속적인 댄스 동작 유지"
        ]),
        "user_agent": data.get("user_agent", "Mobile Browser")
    }

    # incidents.json에 추가
    async with incident_lock:
        records = []
        if os.path.exists(INCIDENTS_FILE_PATH):
            try:
                with open(INCIDENTS_FILE_PATH, "r", encoding="utf-8") as f:
                    records = json.load(f)
                    if not isinstance(records, list):
                        records = []
            except Exception:
                records = []

        records.append(incident_record)
        with open(INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump(records, f, ensure_ascii=False, indent=2)

    # 연결된 관제 대시보드 화면에 즉시 실시간 경보 브로드캐스트!
    await surveillance_manager.broadcast_to_dashboards({
        "type": "incident_alert",
        "incident": incident_record
    })

    return {
        "success": True,
        "message": "위반 사건 및 증거 영상이 성공적으로 기록되었습니다.",
        "incident_id": incident_id,
        "video_url": video_url
    }

@app.get("/api/incidents")
async def get_incidents(limit: int = 50):
    """사건 목록 최신순 조회"""
    async with incident_lock:
        if not os.path.exists(INCIDENTS_FILE_PATH):
            return []
        try:
            with open(INCIDENTS_FILE_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                if not isinstance(data, list):
                    return []
                return list(reversed(data))[:limit]
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"사건 기록 조회 실패: {str(e)}")

@app.delete("/api/incidents")
async def clear_incidents():
    """사건 기록 및 증거 영상 초기화"""
    async with incident_lock:
        with open(INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f, ensure_ascii=False, indent=2)
        # 영상 디렉토리 비우기
        if os.path.exists(INCIDENTS_DIR):
            for file in os.listdir(INCIDENTS_DIR):
                file_path = os.path.join(INCIDENTS_DIR, file)
                try:
                    if os.path.isfile(file_path):
                        os.unlink(file_path)
                except Exception:
                    pass
    return {"success": True, "message": "모든 위반 사건 및 증거 영상이 초기화되었습니다."}

# --- 레거시 로그 API 호환 ---
@app.get("/api/logs")
async def get_logs(limit: int = 50):
    async with file_lock:
        if not os.path.exists(LOGS_FILE_PATH):
            return []
        try:
            with open(LOGS_FILE_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                return list(reversed(data))[:limit]
        except Exception:
            return []

@app.post("/api/logs", status_code=status.HTTP_201_CREATED)
async def create_log(log: DanceLogEntry):
    entry = log.model_dump()
    if not entry.get("timestamp"):
        entry["timestamp"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    async with file_lock:
        records = []
        if os.path.exists(LOGS_FILE_PATH):
            try:
                with open(LOGS_FILE_PATH, "r", encoding="utf-8") as f:
                    records = json.load(f)
            except Exception:
                records = []
        records.append(entry)
        with open(LOGS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump(records, f, ensure_ascii=False, indent=2)
    return {"success": True, "saved_entry": entry}

@app.delete("/api/logs")
async def clear_logs():
    async with file_lock:
        with open(LOGS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f, ensure_ascii=False, indent=2)
    return {"success": True}

# --- 정적 파일 및 SPA / 라우팅 마운트 ---
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

@app.get("/")
async def root():
    """기본 홈: 관제 대시보드로 이동"""
    dash_path = os.path.join(STATIC_DIR, "dashboard.html")
    if os.path.exists(dash_path):
        return FileResponse(dash_path)
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))

@app.get("/dashboard")
@app.get("/admin")
async def serve_dashboard():
    dash_path = os.path.join(STATIC_DIR, "dashboard.html")
    if os.path.exists(dash_path):
        return FileResponse(dash_path)
    raise HTTPException(status_code=404, detail="Dashboard UI not found")

@app.get("/camera")
@app.get("/cam")
async def serve_camera():
    cam_path = os.path.join(STATIC_DIR, "camera.html")
    if os.path.exists(cam_path):
        return FileResponse(cam_path)
    raise HTTPException(status_code=404, detail="Camera Node UI not found")

@app.get("/{file_name:path}")
async def serve_fallback(file_name: str):
    target = os.path.join(STATIC_DIR, file_name)
    if os.path.isfile(target):
        return FileResponse(target)
    return FileResponse(os.path.join(STATIC_DIR, "dashboard.html"))

if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, workers=1)
