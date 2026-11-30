import os
import re
import json
import asyncio
import uuid
import shutil
import socket
import datetime
import ipaddress
import tempfile
import zipfile
from typing import List, Optional, Dict, Any, Set
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, status, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Request, Header, BackgroundTasks, Body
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
MAX_FRAME_CHARS = 400_000  # 라이브 프레임(data URL) 최대 크기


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

# 증거 영상 최대 크기: 높이 480 (판정 근거 패널 글씨가 읽히는 최소 크기) / 폭 1280
# 카메라가 [영상+본 트래킹 | 판정 근거 그래프] 를 좌우로 합성해 보내므로 폭 기준이 아닌 높이 기준으로 제한
EVIDENCE_MAX_W = 1280
EVIDENCE_MAX_H = 480
EVIDENCE_FPS = 15
EVIDENCE_LAYOUTS = ("side_by_side",)


def probe_video_size(exe: str, path: str) -> Optional[tuple]:
    """ffmpeg -i 출력에서 첫 비디오 스트림의 해상도 (w, h) 추출"""
    import subprocess
    try:
        probe = subprocess.run([exe, "-hide_banner", "-i", path], capture_output=True, timeout=30)
    except Exception:
        return None
    m = re.search(r"Video:.*?\b(\d{2,5})x(\d{2,5})\b", probe.stderr.decode(errors="ignore"))
    return (int(m.group(1)), int(m.group(2))) if m else None


def _even(v: float) -> int:
    return max(2, int(round(v / 2)) * 2)


def render_evidence_mp4(current_path: str, prev_path: Optional[str], panel_path: Optional[str], dst_path: str) -> bool:
    """
    증거 영상을 H.264 MP4 한 파일로 만든다 (ffmpeg 1회 인코딩).
      - prev_path  : 감지 직전 세그먼트 → 앞에 이어 붙임 (감지 이전 장면)
      - panel_path : 판정 근거 패널 PNG → 영상 오른쪽에 붙임 (카메라가 좌우 합성 녹화를 못 하는 기기용 대체 경로)
    해상도는 EVIDENCE_MAX_W x EVIDENCE_MAX_H 안으로 줄여 무료 호스팅에서도 빠르게 처리한다.
    """
    try:
        import subprocess
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        size = probe_video_size(exe, current_path)
        if not size:
            print("증거 영상 처리 실패: 해상도를 읽을 수 없음", current_path)
            return False
        w, h = size
        k = min(1.0, EVIDENCE_MAX_W / w, EVIDENCE_MAX_H / h)
        tw, th = _even(w * k), _even(h * k)
        fit = (f"scale={tw}:{th}:force_original_aspect_ratio=decrease,"
               f"pad={tw}:{th}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={EVIDENCE_FPS},format=yuv420p")

        cmd = [exe, "-y", "-loglevel", "error"]
        parts = []
        idx = 0
        if prev_path:
            cmd += ["-i", prev_path]
            parts.append(f"[{idx}:v]{fit}[v{idx}]")
            idx += 1
        cmd += ["-i", current_path]
        parts.append(f"[{idx}:v]{fit}[v{idx}]")
        cur_idx = idx
        idx += 1

        if prev_path:
            parts.append(f"[v0][v{cur_idx}]concat=n=2:v=1:a=0[body]")
        else:
            parts.append(f"[v{cur_idx}]null[body]")

        if panel_path:
            cmd += ["-loop", "1", "-framerate", str(EVIDENCE_FPS), "-i", panel_path]
            parts.append(f"[{idx}:v]scale=-2:{th},setsar=1,format=yuv420p[panel]")
            parts.append("[body][panel]hstack=inputs=2:shortest=1[out]")
        else:
            parts.append("[body]null[out]")

        cmd += [
            "-filter_complex", ";".join(parts), "-map", "[out]", "-an",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
            "-movflags", "+faststart",
            dst_path,
        ]
        result = subprocess.run(cmd, capture_output=True, timeout=180)
        if result.returncode != 0:
            print("증거 영상 처리 실패:", result.stderr.decode(errors="ignore")[:500])
            return False
        return os.path.exists(dst_path) and os.path.getsize(dst_path) > 0
    except Exception as e:
        print(f"증거 영상 처리 예외: {e}")
        return False


def save_upload(upload: UploadFile, path: str):
    with open(path, "wb") as buffer:
        shutil.copyfileobj(upload.file, buffer)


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
        self._lock = asyncio.Lock()

    async def connect_dashboard(self, ws: WebSocket):
        await ws.accept()
        self.dashboards.add(ws)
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
                "last_seen": datetime.datetime.now().isoformat()
            }
            self.cameras[cam_id] = cam_data

        await self.broadcast_to_dashboards({
            "type": "camera_update",
            "camera": cam_data
        })

    async def update_frame(self, cam_id: str, frame: str):
        """라이브 프레임 수신 → 대시보드에 즉시 중계 (하트비트보다 가벼운 메시지)"""
        now = datetime.datetime.now()
        async with self._lock:
            cam = self.cameras.get(cam_id)
            if cam is None:
                return
            cam["thumbnail"] = frame
            cam["last_seen"] = now.isoformat()
            revived = cam.get("status") == "stale"
            if revived:
                cam["status"] = cam.get("status_before_stale", "idle")
            snapshot = dict(cam) if revived else None
        if snapshot:
            await self.broadcast_to_dashboards({"type": "camera_update", "camera": snapshot})
        await self.broadcast_to_dashboards({
            "type": "camera_frame",
            "cam_id": cam_id,
            "thumbnail": frame,
            "ts": now.timestamp()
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
    return {"success": True}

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
            surveillance_manager.disconnect_dashboard(websocket)
        except Exception:
            surveillance_manager.disconnect_dashboard(websocket)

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
        try:
            while True:
                msg = await websocket.receive_json()
                msg_type = msg.get("type")
                if msg_type == "frame":
                    frame = msg.get("data")
                    if isinstance(frame, str) and frame.startswith("data:image/") and len(frame) <= MAX_FRAME_CHARS:
                        await surveillance_manager.update_frame(cam_id, frame)
                elif msg_type == "heartbeat":
                    # 라이브 프레임을 따로 보내는 카메라는 하트비트에 썸네일이 없으므로 기존 프레임 유지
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
            await surveillance_manager.remove_camera(cam_id)
        except Exception:
            await surveillance_manager.remove_camera(cam_id)

# --- 춤 위반 사건(Incident) 접수 및 증거 영상 업로드 API ---
# 무료 호스팅의 약한 CPU에서 ffmpeg 가 동시에 여러 개 돌지 않도록 직렬화
encode_semaphore = asyncio.Semaphore(1)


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


def build_incident_record(data: Dict[str, Any], video_status: str) -> Dict[str, Any]:
    incident_id = sanitize_id(data.get("incident_id")) or f"INC-{uuid.uuid4().hex[:8].upper()}"
    return {
        "incident_id": incident_id,
        "camera_id": sanitize_id(data.get("camera_id")) or "CAM-UNKNOWN",
        "camera_name": data.get("camera_name", "미지정 카메라"),
        "timestamp": data.get("timestamp", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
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
    return ext if ext in (".webm", ".mp4", ".mov", ".mkv") else ".webm"


def store_uploads(incident_id: str, video: UploadFile, video_prev: Optional[UploadFile],
                  panel: Optional[UploadFile]) -> Dict[str, Optional[str]]:
    """업로드 파일을 디스크에 저장하고 경로 반환 (실패 시 정리 후 HTTP 500)"""
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    base = f"{incident_id}_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}"
    paths = {"base": base, "raw": os.path.join(INCIDENTS_DIR, f"{base}_raw{_upload_ext(video)}"),
             "prev": None, "panel": None}
    try:
        save_upload(video, paths["raw"])
        if video_prev is not None and video_prev.filename:
            paths["prev"] = os.path.join(INCIDENTS_DIR, f"{base}_prev{_upload_ext(video_prev)}")
            save_upload(video_prev, paths["prev"])
        if panel is not None and panel.filename:
            paths["panel"] = os.path.join(INCIDENTS_DIR, f"{base}_panel.png")
            save_upload(panel, paths["panel"])
    except Exception as e:
        for key in ("raw", "prev", "panel"):
            remove_quietly(paths[key])
        raise HTTPException(status_code=500, detail=f"영상 저장 실패: {str(e)}")
    return paths


async def process_incident_video(incident_id: str, paths: Dict[str, Optional[str]]):
    """백그라운드: 증거 영상 변환 → 사건 기록 갱신 → 대시보드에 incident_update 전송"""
    base = paths["base"]
    mp4_name = f"{base}.mp4"
    mp4_path = os.path.join(INCIDENTS_DIR, mp4_name)
    raw, prev, panel = paths["raw"], paths["prev"], paths["panel"]
    existing = await find_incident(incident_id)
    composite = bool(existing and existing.get("evidence_layout") == "side_by_side")

    async with encode_semaphore:
        ok = await asyncio.to_thread(render_evidence_mp4, raw, prev, panel, mp4_path)
        used_prev, used_panel = bool(prev) and ok, bool(panel) and ok
        if not ok and (prev or panel):
            # 이어붙이기/패널 합성이 실패하면 감지 세그먼트만이라도 변환
            ok = await asyncio.to_thread(render_evidence_mp4, raw, None, None, mp4_path)

    remove_quietly(prev)
    remove_quietly(panel)
    if ok:
        remove_quietly(raw)
        fields = {"video_url": f"/static/incidents/{mp4_name}", "video_status": "ready",
                  "includes_pre_roll": used_prev, "evidence_overlay": used_panel or composite}
    else:
        ext = os.path.splitext(raw)[1]
        raw_name = f"{base}{ext}"
        try:
            os.replace(raw, os.path.join(INCIDENTS_DIR, raw_name))
            fields = {"video_url": f"/static/incidents/{raw_name}", "video_status": "raw"}
        except Exception:
            fields = {"video_url": None, "video_status": "none"}

    record = await update_incident(incident_id, fields)
    if record:
        await surveillance_manager.broadcast_to_dashboards({"type": "incident_update", "incident": record})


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


# --- 2단계: 녹화가 끝나면 증거 영상 첨부 (변환은 백그라운드) ---
@app.post("/api/incidents/{incident_id}/video", status_code=status.HTTP_202_ACCEPTED)
async def attach_incident_video(
    incident_id: str,
    background_tasks: BackgroundTasks,
    video: UploadFile = File(...),
    video_prev: Optional[UploadFile] = File(None),
    panel: Optional[UploadFile] = File(None),
    metadata: Optional[str] = Form(None),
):
    incident_id = sanitize_id(incident_id)
    if not incident_id:
        raise HTTPException(status_code=404, detail="해당 사건 기록이 없습니다.")
    if not await find_incident(incident_id):
        # 기록 후 영상이 오기 전에 서버가 재시작/재배포된 경우(디스크 초기화):
        # 영상과 함께 온 메타데이터로 사건 기록을 복원한다.
        if not metadata:
            raise HTTPException(status_code=404, detail="해당 사건 기록이 없습니다.")
        data = parse_metadata(metadata)
        data["incident_id"] = incident_id
        await insert_incident(build_incident_record(data, "pending"))
    paths = store_uploads(incident_id, video, video_prev, panel)
    record = await update_incident(incident_id, {"video_status": "processing"})
    if record:
        await surveillance_manager.broadcast_to_dashboards({"type": "incident_update", "incident": record})
    background_tasks.add_task(process_incident_video, incident_id, paths)
    return {"success": True, "incident_id": incident_id, "video_status": "processing"}


# --- 기록 + 영상 한 번에 (대시보드 시연 버튼 등) ---
@app.post("/api/incidents", status_code=status.HTTP_201_CREATED)
async def create_incident(
    background_tasks: BackgroundTasks,
    video: UploadFile = File(...),
    metadata: str = Form(...),
    video_prev: Optional[UploadFile] = File(None),
    panel: Optional[UploadFile] = File(None)
):
    data = parse_metadata(metadata)
    record = await insert_incident(build_incident_record(data, "processing"))
    incident_id = record["incident_id"]
    paths = store_uploads(incident_id, video, video_prev, panel)
    background_tasks.add_task(process_incident_video, incident_id, paths)
    return {
        "success": True,
        "message": "위반 사건이 기록되었습니다. 증거 영상은 처리 후 자동으로 연결됩니다.",
        "incident_id": incident_id,
        "video_status": "processing"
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
