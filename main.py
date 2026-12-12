import os
import re
import json
import math
import time
import asyncio
import uuid
import socket
import datetime
import ipaddress
import tempfile
import zipfile
from typing import List, Optional, Dict, Any, Set
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, status, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Request, Header, Body
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOGS_FILE_PATH = os.path.join(BASE_DIR, "logs.json")
INCIDENTS_FILE_PATH = os.path.join(BASE_DIR, "incidents.json")
STATIC_DIR = os.path.join(BASE_DIR, "static")
INCIDENTS_DIR = os.path.join(STATIC_DIR, "incidents")
CERT_FILE = os.path.join(BASE_DIR, "cert.pem")
KEY_FILE = os.path.join(BASE_DIR, "key.pem")

# 설정 시 증거 전체 삭제(DELETE /api/incidents)에 X-Admin-Token 헤더가 필요
ADMIN_TOKEN = os.environ.get("DANCEWATCH_ADMIN_TOKEN", "").strip()

_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_-]")

# 카메라 신호 감시: 하트비트/프레임이 끊긴 지 STALE 초 → "신호 끊김", REMOVE 초 → 목록에서 제거
CAMERA_STALE_SEC = 5
CAMERA_REMOVE_SEC = 30


def sanitize_id(value: Any, max_len: int = 64) -> str:
    """파일 이름에 쓰이는 ID에서 영문/숫자/_/- 외 문자를 제거 (경로 조작 방지)"""
    return _SAFE_ID_RE.sub("", str(value or ""))[:max_len]


def resolve_static_path(relative: str) -> Optional[str]:
    """static 폴더 내부 파일만 허용. 폴더 밖을 가리키면 None"""
    root = os.path.realpath(STATIC_DIR)
    target = os.path.realpath(os.path.join(root, relative))
    try:
        if os.path.commonpath([root, target]) != root:
            return None
    except ValueError:  # 다른 드라이브 등
        return None
    return target if os.path.isfile(target) else None

# 동시 파일 접근 제어를 위한 비동기 락
file_lock = asyncio.Lock()
incident_lock = asyncio.Lock()

def get_local_ip() -> str:
    """노트북의 로컬 Wi-Fi/이더넷 사설 IP 자동 탐지"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip

def ensure_ssl_cert(ip: str, cert_path: str = CERT_FILE, key_path: str = KEY_FILE):
    """
    모바일 브라우저(Safari, Chrome)의 카메라(getUserMedia) 접근 권한 획득을 위해
    로컬 IP와 localhost를 지원하는 자체 서명 SSL 인증서를 자동 생성합니다.
    """
    if os.path.exists(cert_path) and os.path.exists(key_path):
        return

    try:
        from cryptography import x509
        from cryptography.x509.oid import NameOID
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.hazmat.primitives import serialization

        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = issuer = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, ip),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, 'DanceWatch Local NOC'),
        ])
        san_list = [
            x509.DNSName('localhost'),
            x509.IPAddress(ipaddress.ip_address('127.0.0.1')),
        ]
        try:
            san_list.append(x509.IPAddress(ipaddress.ip_address(ip)))
        except Exception:
            pass

        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName(san_list), critical=False)
            .sign(key, hashes.SHA256())
        )

        with open(key_path, 'wb') as f:
            f.write(key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.TraditionalOpenSSL,
                encryption_algorithm=serialization.NoEncryption()
            ))
        with open(cert_path, 'wb') as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
    except Exception as e:
        print(f"SSL 인증서 생성 경고: {e}")

# 증거 영상은 카메라(휴대폰)가 [영상+본 트래킹 | 판정 근거 그래프] 를 합성해 완결 파일로 만들어 보낸다.
# 서버는 변환/이어붙이기 없이 저장만 한다 (무료 호스팅 CPU 부하 0).
EVIDENCE_LAYOUTS = ("side_by_side",)
VIDEO_EXTS = (".webm", ".mp4", ".mov")
MAX_VIDEO_BYTES = 40 * 1024 * 1024  # 증거 영상 1개 최대 40MB (1Mbps x 약 20초 = 2.5MB 수준)


class UploadTooLarge(Exception):
    pass


def save_upload(upload: UploadFile, path: str, max_bytes: Optional[int] = None):
    """업로드 파일을 크기 제한을 지키며 디스크에 저장"""
    max_bytes = MAX_VIDEO_BYTES if max_bytes is None else max_bytes
    written = 0
    with open(path, "wb") as buffer:
        while True:
            chunk = upload.file.read(1024 * 1024)
            if not chunk:
                break
            written += len(chunk)
            if written > max_bytes:
                raise UploadTooLarge()
            buffer.write(chunk)
    if written == 0:
        raise ValueError("빈 영상 파일")


def remove_quietly(path: Optional[str]):
    if path and os.path.exists(path):
        try:
            os.unlink(path)
        except Exception:
            pass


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
        self.dashboards: Set[WebSocket] = set()
        self.cameras: Dict[str, Dict[str, Any]] = {}
        self.camera_sockets: Dict[str, WebSocket] = {}
        self._lock = asyncio.Lock()

    @property
    def viewer_count(self) -> int:
        return len(self.dashboards)

    async def notify_viewers(self):
        """카메라에 관제 중인 대시보드 수를 알림 → 아무도 안 보면 카메라가 썸네일 전송을 멈춤"""
        msg = {"type": "viewers", "count": self.viewer_count}
        for cid, ws in list(self.camera_sockets.items()):
            try:
                await ws.send_json(msg)
            except Exception:
                self.camera_sockets.pop(cid, None)

    async def connect_dashboard(self, ws: WebSocket):
        await ws.accept()
        self.dashboards.add(ws)
        await self.send_camera_snapshot(ws)
        await self.notify_viewers()

    async def disconnect_dashboard(self, ws: WebSocket):
        self.dashboards.discard(ws)
        await self.notify_viewers()

    async def connect_camera(self, cam_id: str, ws: WebSocket):
        self.camera_sockets[cam_id] = ws
        try:
            await ws.send_json({"type": "viewers", "count": self.viewer_count})
        except Exception:
            pass

    def disconnect_camera(self, cam_id: str, ws: WebSocket):
        if self.camera_sockets.get(cam_id) is ws:
            del self.camera_sockets[cam_id]

    async def register_or_update_camera(self, cam_id: str, name: str, ws: WebSocket, status_str: str, score: float, metrics: Dict[str, Any], thumbnail: Optional[str] = None):
        async with self._lock:
            cam_data = {
                "cam_id": cam_id,
                "name": name,
                "status": status_str,
                "score": score,
                "metrics": metrics,
                "thumbnail": thumbnail,
                "last_seen": datetime.datetime.now().isoformat()
            }
            self.cameras[cam_id] = cam_data

        await self.broadcast_to_dashboards({
            "type": "camera_update",
            "camera": cam_data
        })

    async def sweep_stale(self, now: Optional[datetime.datetime] = None):
        """신호가 끊긴 카메라를 '신호 끊김'으로 표시하고, 오래되면 제거"""
        now = now or datetime.datetime.now()
        updates, removed = [], []
        async with self._lock:
            for cid, cam in list(self.cameras.items()):
                age = (now - datetime.datetime.fromisoformat(cam["last_seen"])).total_seconds()
                if age > CAMERA_REMOVE_SEC:
                    del self.cameras[cid]
                    removed.append(cid)
                elif age > CAMERA_STALE_SEC and cam.get("status") != "stale":
                    cam["status_before_stale"] = cam.get("status", "idle")
                    cam["status"] = "stale"
                    updates.append(dict(cam))
        for cam in updates:
            await self.broadcast_to_dashboards({"type": "camera_update", "camera": cam})
        for cid in removed:
            await self.broadcast_to_dashboards({"type": "camera_removed", "cam_id": cid})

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
        if dead_sockets:
            await self.notify_viewers()

surveillance_manager = SurveillanceManager()

@asynccontextmanager
async def lifespan(app: FastAPI):
    init_storage()

    async def sweeper():
        while True:
            await asyncio.sleep(2)
            try:
                await surveillance_manager.sweep_stale()
            except Exception as e:
                print(f"카메라 신호 감시 오류: {e}")

    task = asyncio.create_task(sweeper())
    try:
        yield
    finally:
        task.cancel()

app = FastAPI(
    title="DanceWatch Surveillance Server",
    description="음식점 춤 행위 다채널 모바일 관제 및 증거 수집 서버",
    version="2.0.0",
    lifespan=lifespan
)

@app.middleware("http")
async def no_cache_app_code(request: Request, call_next):
    """HTML/JS/CSS는 배포 직후 브라우저가 예전 버전을 쓰지 않도록 매번 재검증"""
    response = await call_next(request)
    path = request.url.path
    if (path.endswith((".js", ".css", ".html")) or path in ("/", "/dashboard", "/admin", "/camera", "/cam")
            or response.headers.get("content-type", "").startswith("text/html")):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class CameraHeartbeat(BaseModel):
    cam_id: str
    name: Optional[str] = "카메라"
    status: str = "idle"
    score: float = 0.0
    metrics: Dict[str, Any] = {}
    thumbnail: Optional[str] = None

# --- HTTP 폴링 Fallback API (WSS 사설 인증서 차단 환경 대응) ---
@app.post("/api/camera/heartbeat")
async def camera_heartbeat_http(hb: CameraHeartbeat):
    """WebSocket 연결이 차단된 모바일 브라우저를 위한 HTTP POST 하트비트"""
    await surveillance_manager.register_or_update_camera(
        cam_id=hb.cam_id,
        name=hb.name or "카메라",
        ws=None,
        status_str=hb.status,
        score=hb.score,
        metrics=hb.metrics,
        thumbnail=hb.thumbnail or surveillance_manager.cameras.get(hb.cam_id, {}).get("thumbnail")
    )
    # 관제 중인 대시보드 수: 0 이면 카메라가 썸네일 전송을 멈춤
    return {"success": True, "viewers": surveillance_manager.viewer_count}

@app.get("/api/camera/nodes")
async def get_camera_nodes():
    """관제 대시보드용 카메라 노드 전체 목록 (HTTP 폴링 지원). 신호 끊김/제거는 sweeper가 담당"""
    async with surveillance_manager._lock:
        return [dict(c) for c in surveillance_manager.cameras.values()]

# --- 네트워크 정보 API (대시보드가 올바른 휴대폰 접속 URL 획득) ---
@app.get("/api/network-info")
async def get_network_info(request: Request):
    host = request.headers.get("host", "localhost:8000")
    # Render 또는 클라우드 환경 감지
    forwarded_proto = request.headers.get("x-forwarded-proto")
    if forwarded_proto:
        proto = forwarded_proto
    elif "onrender.com" in host or (os.path.exists(CERT_FILE) and os.path.exists(KEY_FILE)):
        proto = "https"
    else:
        proto = "http"

    ip = get_local_ip()
    port = int(os.environ.get("PORT", 8000))

    # 호스트가 로컬 IP나 localhost가 아니고 Render 등 공인 도메인인 경우
    if "onrender.com" in host or not ("127.0.0.1" in host or "localhost" in host or ip in host):
        camera_url = f"{proto}://{host}/camera"
        dashboard_url = f"{proto}://{host}/dashboard"
    else:
        camera_url = f"{proto}://{ip}:{port}/camera"
        dashboard_url = f"{proto}://localhost:{port}/dashboard"

    return {
        "local_ip": ip,
        "port": port,
        "protocol": proto,
        "host": host,
        "camera_url": camera_url,
        "dashboard_url": dashboard_url
    }

# --- 사건 기록 일괄 JSON 내보내기 API ---
@app.get("/api/incidents/export")
async def export_incidents():
    """저장된 모든 위반 사건 및 판정 근거 메타데이터 JSON 내보내기"""
    async with incident_lock:
        records = []
        if os.path.exists(INCIDENTS_FILE_PATH):
            try:
                with open(INCIDENTS_FILE_PATH, "r", encoding="utf-8") as f:
                    records = json.load(f)
            except Exception:
                records = []
        
        filename = f"DanceWatch_Incidents_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.json"
        return JSONResponse(
            content=records,
            headers={
                "Content-Disposition": f"attachment; filename={filename}"
            }
        )

# --- 시스템 헬스체크 ---
@app.get("/api/health")
async def health_check():
    return {
        "status": "healthy",
        "service": "DanceWatch Surveillance",
        "timestamp": datetime.datetime.now().isoformat(),
        "local_ip": get_local_ip(),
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
                await websocket.receive_text()
        except WebSocketDisconnect:
            await surveillance_manager.disconnect_dashboard(websocket)
        except Exception:
            await surveillance_manager.disconnect_dashboard(websocket)

    elif role == "camera":
        if not cam_id:
            cam_id = f"cam_{uuid.uuid4().hex[:6]}"
        await websocket.accept()
        # 카메라 소켓 접속 즉시 즉각 대시보드에 등록 브로드캐스트
        await surveillance_manager.register_or_update_camera(
            cam_id=cam_id,
            name=cam_name,
            ws=websocket,
            status_str="idle",
            score=0.0,
            metrics={"status": "연결됨"},
            thumbnail=None
        )
        await surveillance_manager.connect_camera(cam_id, websocket)
        try:
            while True:
                msg = await websocket.receive_json()
                msg_type = msg.get("type")
                if msg_type == "heartbeat":
                    # 관제 중인 대시보드가 없으면 카메라가 썸네일을 생략하므로 기존 썸네일 유지
                    thumb = msg.get("thumbnail") or surveillance_manager.cameras.get(cam_id, {}).get("thumbnail")
                    await surveillance_manager.register_or_update_camera(
                        cam_id=cam_id,
                        name=msg.get("name", cam_name),
                        ws=websocket,
                        status_str=msg.get("status", "idle"),
                        score=float(msg.get("score", 0.0)),
                        metrics=msg.get("metrics", {}),
                        thumbnail=thumb
                    )
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            # 같은 ID로 이미 재접속한 경우 새 연결의 카메라를 지우지 않음
            is_current = surveillance_manager.camera_sockets.get(cam_id) is websocket
            surveillance_manager.disconnect_camera(cam_id, websocket)
            if is_current:
                await surveillance_manager.remove_camera(cam_id)

# --- 춤 위반 사건(Incident) 접수 및 증거 영상 업로드 API ---


def _read_incidents() -> List[Dict[str, Any]]:
    if not os.path.exists(INCIDENTS_FILE_PATH):
        return []
    try:
        with open(INCIDENTS_FILE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, list) else []
    except Exception:
        return []


def _write_incidents(records: List[Dict[str, Any]]):
    with open(INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)


async def find_incident(incident_id: str) -> Optional[Dict[str, Any]]:
    async with incident_lock:
        for r in _read_incidents():
            if r.get("incident_id") == incident_id:
                return r
    return None


async def update_incident(incident_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    async with incident_lock:
        records = _read_incidents()
        for r in records:
            if r.get("incident_id") == incident_id:
                r.update(fields)
                _write_incidents(records)
                return r
    return None


def _epoch_ms(value: Any) -> int:
    """카메라가 보낸 발생 시각(epoch ms)을 검증해 반환, 없거나 이상하면 서버 수신 시각"""
    now_ms = int(time.time() * 1000)
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        ms = int(value)
        # 2020-01-01 이후 ~ 서버 시각 + 1일 이내만 신뢰 (휴대폰 시계 오차 허용)
        if 1577836800000 <= ms <= now_ms + 86_400_000:
            return ms
    return now_ms


def build_incident_record(data: Dict[str, Any], video_status: str) -> Dict[str, Any]:
    incident_id = sanitize_id(data.get("incident_id")) or f"INC-{uuid.uuid4().hex[:8].upper()}"
    return {
        "incident_id": incident_id,
        "camera_id": sanitize_id(data.get("camera_id")) or "CAM-UNKNOWN",
        "camera_name": data.get("camera_name", "미지정 카메라"),
        "timestamp": data.get("timestamp", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
        # 정렬용 발생 시각(epoch ms). 표시용 timestamp 는 로캘 문자열이라 순서 비교에 쓸 수 없다.
        "created_at": _epoch_ms(data.get("created_at")),
        "video_url": None,
        # pending: 녹화 중 / processing: 서버 변환 중 / ready: 재생 가능 / raw: 변환 실패(원본) / none: 영상 없음
        "video_status": video_status,
        "dance_score": float(data.get("dance_score", 0.0) or 0.0),
        "confidence": float(data.get("confidence", 0.0) or 0.0),
        "checklist": data.get("checklist", {}),
        "metrics": data.get("metrics", {}),
        "evidence": data.get("evidence", []),
        "passed_count": data.get("passed_count"),
        # 근거는 카메라 노드가 측정한 값만 기록 (서버가 임의로 채우지 않음)
        "reasons": data.get("reasons", []),
        "includes_pre_roll": False,
        "evidence_overlay": False,
        # side_by_side: 카메라가 [영상+본 트래킹 | 판정 근거·변화 그래프] 를 직접 합성해 녹화함
        "evidence_layout": data.get("evidence_layout") if data.get("evidence_layout") in EVIDENCE_LAYOUTS else None,
        "user_agent": data.get("user_agent", "Mobile Browser"),
    }


async def insert_incident(record: Dict[str, Any]) -> Dict[str, Any]:
    async with incident_lock:
        records = _read_incidents()
        # 같은 ID가 이미 있으면 덮어쓰지 않고 접미사 부여
        ids = {r.get("incident_id") for r in records}
        base, n = record["incident_id"], 2
        while record["incident_id"] in ids:
            record["incident_id"] = f"{base}-{n}"
            n += 1
        records.append(record)
        _write_incidents(records)
    await surveillance_manager.broadcast_to_dashboards({"type": "incident_alert", "incident": record})
    return record


def parse_metadata(metadata: str) -> Dict[str, Any]:
    try:
        data = json.loads(metadata)
        if not isinstance(data, dict):
            raise ValueError("metadata must be an object")
        return data
    except (json.JSONDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="유효하지 않은 metadata JSON 형식입니다.")


def _upload_ext(upload: UploadFile) -> str:
    ext = os.path.splitext(upload.filename or "")[1].lower()
    if ext in VIDEO_EXTS:
        return ext
    ctype = (upload.content_type or "").lower()
    return ".mp4" if "mp4" in ctype else ".webm"


def store_video(incident_id: str, video: UploadFile) -> str:
    """카메라가 완성한 증거 영상을 그대로 저장하고 파일 이름 반환 (변환 없음)"""
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    name = f"{incident_id}_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}{_upload_ext(video)}"
    path = os.path.join(INCIDENTS_DIR, name)
    try:
        save_upload(video, path)
    except UploadTooLarge:
        remove_quietly(path)
        raise HTTPException(status_code=413, detail=f"증거 영상이 너무 큽니다 (최대 {MAX_VIDEO_BYTES // (1024 * 1024)}MB).")
    except Exception as e:
        remove_quietly(path)
        raise HTTPException(status_code=400, detail=f"영상 저장 실패: {str(e)}")
    return name


async def store_video_or_mark_failed(incident_id: str, video: UploadFile) -> str:
    """영상 저장 실패 시 사건 기록은 남기되 '영상 없음'으로 표시 (대기 상태로 남지 않게)"""
    try:
        return await asyncio.to_thread(store_video, incident_id, video)
    except HTTPException:
        record = await update_incident(incident_id, {"video_status": "none", "video_url": None})
        if record:
            await surveillance_manager.broadcast_to_dashboards({"type": "incident_update", "incident": record})
        raise


def video_fields(name: str, data: Dict[str, Any], record: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    try:
        pre_roll = max(0.0, float(data.get("pre_roll_sec") or 0))
    except (TypeError, ValueError):
        pre_roll = 0.0
    layout = data.get("evidence_layout") or (record or {}).get("evidence_layout")
    composite = layout in EVIDENCE_LAYOUTS
    return {
        "video_url": f"/static/incidents/{name}",
        "video_status": "ready",
        "pre_roll_sec": round(pre_roll, 1),
        "includes_pre_roll": pre_roll >= 1.0,
        "evidence_layout": layout if composite else None,
        "evidence_overlay": composite,
    }


# --- 1단계: 춤 감지 즉시 사건 기록 (영상 없이 메타데이터만) ---
@app.post("/api/incidents/report", status_code=status.HTTP_201_CREATED)
async def report_incident(data: Dict[str, Any] = Body(...)):
    """
    카메라가 춤을 감지하는 즉시 호출. 영상 녹화/변환을 기다리지 않고 관제 센터에 바로 기록·경보한다.
    data.video_expected 가 false 이면 영상 없는 사건으로 기록.
    """
    video_status = "pending" if data.get("video_expected", True) else "none"
    record = await insert_incident(build_incident_record(data, video_status))
    return {"success": True, "incident_id": record["incident_id"]}


# --- 2단계: 녹화가 끝나면 증거 영상 첨부 (저장만, 변환 없음) ---
@app.post("/api/incidents/{incident_id}/video")
async def attach_incident_video(
    incident_id: str,
    video: UploadFile = File(...),
    metadata: Optional[str] = Form(None),
):
    incident_id = sanitize_id(incident_id)
    if not incident_id:
        raise HTTPException(status_code=404, detail="해당 사건 기록이 없습니다.")
    data = parse_metadata(metadata) if metadata else {}
    record = await find_incident(incident_id)
    if not record:
        # 기록 후 영상이 오기 전에 서버가 재시작/재배포된 경우(디스크 초기화):
        # 영상과 함께 온 메타데이터로 사건 기록을 복원한다.
        if not metadata:
            raise HTTPException(status_code=404, detail="해당 사건 기록이 없습니다.")
        data["incident_id"] = incident_id
        record = await insert_incident(build_incident_record(data, "pending"))
    name = await store_video_or_mark_failed(incident_id, video)
    record = await update_incident(incident_id, video_fields(name, data, record))
    if record:
        await surveillance_manager.broadcast_to_dashboards({"type": "incident_update", "incident": record})
    return {"success": True, "incident_id": incident_id, "video_status": "ready"}


# --- 기록 + 영상 한 번에 (대시보드 시연 버튼 등) ---
@app.post("/api/incidents", status_code=status.HTTP_201_CREATED)
async def create_incident(
    video: UploadFile = File(...),
    metadata: str = Form(...),
):
    data = parse_metadata(metadata)
    record = await insert_incident(build_incident_record(data, "pending"))
    incident_id = record["incident_id"]
    name = await store_video_or_mark_failed(incident_id, video)
    record = await update_incident(incident_id, video_fields(name, data, record))
    if record:
        await surveillance_manager.broadcast_to_dashboards({"type": "incident_update", "incident": record})
    return {
        "success": True,
        "message": "위반 사건이 기록되었습니다.",
        "incident_id": incident_id,
        "video_status": "ready"
    }


def incident_video_path(record: Dict[str, Any]) -> Optional[str]:
    """사건 기록의 video_url → 증거 폴더 안의 실제 파일 경로 (없거나 폴더 밖이면 None)"""
    url = record.get("video_url") or ""
    if not url.startswith("/static/incidents/"):
        return None
    name = os.path.basename(url)
    path = os.path.join(INCIDENTS_DIR, name)
    return path if name and os.path.isfile(path) else None


# --- 증거 영상 개별 다운로드 (모든 브라우저에서 '저장'되도록 attachment 로 전송) ---
@app.get("/api/incidents/{incident_id}/download")
async def download_incident_video(incident_id: str):
    record = await find_incident(sanitize_id(incident_id))
    if not record:
        raise HTTPException(status_code=404, detail="해당 사건 기록이 없습니다.")
    path = incident_video_path(record)
    if not path:
        raise HTTPException(status_code=404, detail="증거 영상 파일이 없습니다 (처리 중이거나 서버 재시작으로 삭제됨).")
    ext = os.path.splitext(path)[1] or ".mp4"
    return FileResponse(path, filename=f"{record['incident_id']}{ext}",
                        content_disposition_type="attachment")


# --- 전체 증거 ZIP 내보내기 (서버에서 압축해 attachment 로 전송) ---
@app.get("/api/incidents/export.zip")
async def export_incidents_zip():
    async with incident_lock:
        records = _read_incidents()

    def build_zip() -> tuple:
        fd, tmp_path = tempfile.mkstemp(prefix="dancewatch_", suffix=".zip")
        os.close(fd)
        included, missing = [], []
        with zipfile.ZipFile(tmp_path, "w") as zf:
            for r in records:
                path = incident_video_path(r)
                if path:
                    arcname = f"evidence_videos/{r['incident_id']}_{r.get('camera_id', 'CAM')}{os.path.splitext(path)[1]}"
                    # MP4 는 이미 압축된 형식이라 재압축하지 않음 (CPU 절약)
                    zf.write(path, arcname, compress_type=zipfile.ZIP_STORED)
                    included.append(r["incident_id"])
                else:
                    missing.append(r["incident_id"])
            report = {
                "export_date": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "total_incidents": len(records),
                "videos_included": len(included),
                "videos_missing": missing,
                "incidents": records,
            }
            zf.writestr("DanceWatch_Surveillance_Report.json",
                        json.dumps(report, ensure_ascii=False, indent=2),
                        compress_type=zipfile.ZIP_DEFLATED)
        return tmp_path, len(included), len(missing)

    tmp_path, n_included, n_missing = await asyncio.to_thread(build_zip)
    filename = f"DanceWatch_Evidence_Archive_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"
    return FileResponse(
        tmp_path,
        media_type="application/zip",
        filename=filename,
        content_disposition_type="attachment",
        headers={"X-Videos-Included": str(n_included), "X-Videos-Missing": str(n_missing)},
        background=BackgroundTask(remove_quietly, tmp_path),
    )


@app.get("/api/incidents")
async def get_incidents(limit: int = 50):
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
async def clear_incidents(x_admin_token: Optional[str] = Header(None)):
    if ADMIN_TOKEN and x_admin_token != ADMIN_TOKEN:
        raise HTTPException(status_code=403, detail="관리자 토큰이 필요합니다.")
    async with incident_lock:
        with open(INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f, ensure_ascii=False, indent=2)
        if os.path.exists(INCIDENTS_DIR):
            for file in os.listdir(INCIDENTS_DIR):
                if file == ".gitkeep":
                    continue
                file_path = os.path.join(INCIDENTS_DIR, file)
                try:
                    if os.path.isfile(file_path):
                        os.unlink(file_path)
                except Exception:
                    pass
    return {"success": True, "message": "모든 위반 사건 및 증거 영상이 초기화되었습니다."}

# --- 정적 파일 및 SPA / 라우팅 마운트 ---
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

@app.get("/")
async def root():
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
    # static 폴더 밖(../key.pem, ../main.py 등) 접근 차단
    target = resolve_static_path(file_name)
    if target:
        return FileResponse(target)
    return FileResponse(os.path.join(STATIC_DIR, "dashboard.html"))

if __name__ == "__main__":
    import uvicorn
    import qrcode

    port = int(os.environ.get("PORT", 8000))
    local_ip = get_local_ip()

    # 모바일 브라우저의 카메라(getUserMedia) 보안 정책(HTTPS 필수) 준수를 위해
    # 기본값으로 자체 서명 SSL 인증서를 생성하여 HTTPS로 구동합니다.
    use_https = os.environ.get("HTTP_ONLY", "0") != "1"
    
    if use_https:
        ensure_ssl_cert(local_ip, CERT_FILE, KEY_FILE)
        proto = "https"
        ssl_key = KEY_FILE
        ssl_cert = CERT_FILE
    else:
        proto = "http"
        ssl_key = None
        ssl_cert = None

    dash_url = f"{proto}://localhost:{port}/dashboard"
    cam_url = f"{proto}://{local_ip}:{port}/camera"

    print("\n" + "=" * 68)
    print(" ⚡ DanceWatch - 음식점 춤 관제 및 증거 수집 서버 (Local Only)")
    print("=" * 68)
    print(f" 🖥️  [노트북 관제 센터 접속]:")
    print(f"     👉 {dash_url}\n")
    print(f" 📱 [스마트폰 카메라 연결 링크] (동일 Wi-Fi):")
    print(f"     👉 {cam_url}\n")
    print(" 📷 [스마트폰 카메라 연결용 터미널 QR 코드]:")
    print("    (스마트폰 기본 카메라로 아래 QR 코드를 직접 스캔하세요)")
    print("-" * 68)
    try:
        qr = qrcode.QRCode(border=1)
        qr.add_data(cam_url)
        qr.print_ascii(invert=True)
    except Exception:
        pass
    print("-" * 68)
    if use_https:
        print(" 💡 [스마트폰 접속 시 팁]:")
        print("    자체 서명 보안 인증서이므로 휴대폰 브라우저에 경고가 뜰 경우,")
        print("    '고급' -> '안전하지 않음으로 이동 (계속 진행)'을 1회 누르시면")
        print("    스마트폰 카메라 권한이 즉시 활성화되고 연결됩니다!")
    print("=" * 68 + "\n")

    if use_https and os.path.exists(ssl_key) and os.path.exists(ssl_cert):
        uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, workers=1, ssl_keyfile=ssl_key, ssl_certfile=ssl_cert)
    else:
        uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, workers=1)
