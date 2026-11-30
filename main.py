import os
import re
import json
import asyncio
import uuid
import shutil
import socket
import datetime
import ipaddress
from typing import List, Optional, Dict, Any, Set
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, status, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Request, Header
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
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

def convert_to_mp4(src_path: str, dst_path: str) -> bool:
    """
    휴대폰 MediaRecorder 결과물(WebM/조각난 MP4)을 범용 H.264 MP4로 변환.
    imageio-ffmpeg에 내장된 ffmpeg 바이너리를 사용하므로 별도 설치가 필요 없음.
    """
    try:
        import subprocess
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        cmd = [
            exe, "-y", "-loglevel", "error",
            "-i", src_path,
            "-an",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26",
            "-pix_fmt", "yuv420p",
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-r", "30",
            "-movflags", "+faststart",
            dst_path,
        ]
        result = subprocess.run(cmd, capture_output=True, timeout=90)
        if result.returncode != 0:
            print("MP4 변환 실패:", result.stderr.decode(errors="ignore")[:500])
            return False
        return os.path.exists(dst_path) and os.path.getsize(dst_path) > 0
    except Exception as e:
        print(f"MP4 변환 예외: {e}")
        return False

def probe_video_size(exe: str, path: str) -> Optional[tuple]:
    """ffmpeg -i 출력에서 첫 비디오 스트림의 해상도 (w, h) 추출"""
    import subprocess
    try:
        probe = subprocess.run([exe, "-hide_banner", "-i", path], capture_output=True, timeout=30)
    except Exception:
        return None
    m = re.search(r"Video:.*?\b(\d{2,5})x(\d{2,5})\b", probe.stderr.decode(errors="ignore"))
    return (int(m.group(1)), int(m.group(2))) if m else None


def concat_to_mp4(first_path: str, second_path: str, dst_path: str) -> bool:
    """
    직전 세그먼트 + 감지 세그먼트를 하나의 H.264 MP4로 이어 붙임.
    두 영상의 해상도가 달라도(카메라 전환 등) 두 번째 영상 크기에 맞춰 정규화.
    """
    try:
        import subprocess
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        size = probe_video_size(exe, second_path)
        if not size:
            print("MP4 이어붙이기 실패: 감지 세그먼트 해상도를 읽을 수 없음")
            return False
        w, h = size[0] // 2 * 2, size[1] // 2 * 2
        # 직전 세그먼트를 감지 세그먼트 해상도에 맞춰 비율 유지 축소 + 여백
        fit = f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2"
        filt = (
            f"[0:v]{fit},setsar=1,fps=30,format=yuv420p[a];"
            f"[1:v]scale={w}:{h},setsar=1,fps=30,format=yuv420p[b];"
            "[a][b]concat=n=2:v=1:a=0[out]"
        )
        cmd = [
            exe, "-y", "-loglevel", "error",
            "-i", first_path, "-i", second_path,
            "-filter_complex", filt, "-map", "[out]",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26",
            "-movflags", "+faststart",
            dst_path,
        ]
        result = subprocess.run(cmd, capture_output=True, timeout=120)
        if result.returncode != 0:
            print("MP4 이어붙이기 실패:", result.stderr.decode(errors="ignore")[:500])
            return False
        return os.path.exists(dst_path) and os.path.getsize(dst_path) > 0
    except Exception as e:
        print(f"MP4 이어붙이기 예외: {e}")
        return False


def annotate_mp4(video_path: str, panel_path: str, dst_path: str) -> bool:
    """
    증거 영상 아래에 판정 근거 패널(PNG)을 붙여 하나의 MP4로 저장.
    패널은 카메라 노드 브라우저가 그린 이미지라 서버에 한글 폰트가 없어도 된다.
    """
    try:
        import subprocess
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        # 영상 폭을 먼저 읽어 패널을 같은 폭으로 축소 (scale2ref 는 ffmpeg 버전마다 동작이 달라 사용하지 않음)
        size = probe_video_size(exe, video_path)
        if not size:
            print("판정 근거 패널 합성 실패: 영상 해상도를 읽을 수 없음")
            return False
        width = size[0] // 2 * 2
        filt = (
            f"[0:v]crop={width}:trunc(ih/2)*2:0:0,format=yuv420p[vv];"
            f"[1:v]scale={width}:-2,format=yuv420p[pp];"
            "[vv][pp]vstack=inputs=2:shortest=1[out]"
        )
        cmd = [
            exe, "-y", "-loglevel", "error",
            "-i", video_path,
            "-loop", "1", "-framerate", "30", "-i", panel_path,
            "-filter_complex", filt, "-map", "[out]",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26",
            "-movflags", "+faststart",
            dst_path,
        ]
        result = subprocess.run(cmd, capture_output=True, timeout=120)
        if result.returncode != 0:
            print("판정 근거 패널 합성 실패:", result.stderr.decode(errors="ignore")[:500])
            return False
        return os.path.exists(dst_path) and os.path.getsize(dst_path) > 0
    except Exception as e:
        print(f"판정 근거 패널 합성 예외: {e}")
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
@app.post("/api/incidents", status_code=status.HTTP_201_CREATED)
async def create_incident(
    video: UploadFile = File(...),
    metadata: str = Form(...),
    video_prev: Optional[UploadFile] = File(None),
    panel: Optional[UploadFile] = File(None)
):
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    try:
        data = json.loads(metadata)
        if not isinstance(data, dict):
            raise ValueError("metadata must be an object")
    except (json.JSONDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="유효하지 않은 metadata JSON 형식입니다.")

    incident_id = sanitize_id(data.get("incident_id")) or f"INC-{uuid.uuid4().hex[:8].upper()}"
    timestamp_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    timestamp_file = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    base_name = f"{incident_id}_{timestamp_file}"

    def upload_ext(upload: UploadFile) -> str:
        ext = os.path.splitext(upload.filename or "")[1].lower()
        return ext if ext in (".webm", ".mp4", ".mov", ".mkv") else ".webm"

    ext = upload_ext(video)
    raw_disk_path = os.path.join(INCIDENTS_DIR, f"{base_name}_raw{ext}")
    prev_disk_path = None
    panel_disk_path = None

    try:
        save_upload(video, raw_disk_path)
        if video_prev is not None and video_prev.filename:
            prev_disk_path = os.path.join(INCIDENTS_DIR, f"{base_name}_prev{upload_ext(video_prev)}")
            save_upload(video_prev, prev_disk_path)
        if panel is not None and panel.filename:
            panel_disk_path = os.path.join(INCIDENTS_DIR, f"{base_name}_panel.png")
            save_upload(panel, panel_disk_path)
    except Exception as e:
        remove_quietly(raw_disk_path)
        remove_quietly(prev_disk_path)
        remove_quietly(panel_disk_path)
        raise HTTPException(status_code=500, detail=f"영상 저장 실패: {str(e)}")

    # 모든 브라우저/윈도우 기본 플레이어에서 재생되도록 H.264 MP4로 변환
    # 직전 세그먼트가 있으면 이어 붙여 감지 이전 장면까지 증거에 포함
    mp4_filename = f"{base_name}.mp4"
    mp4_disk_path = os.path.join(INCIDENTS_DIR, mp4_filename)
    converted = False
    includes_pre_roll = False
    if prev_disk_path:
        converted = await asyncio.to_thread(concat_to_mp4, prev_disk_path, raw_disk_path, mp4_disk_path)
        includes_pre_roll = converted
    if not converted:
        converted = await asyncio.to_thread(convert_to_mp4, raw_disk_path, mp4_disk_path)
    remove_quietly(prev_disk_path)

    # 판정 근거 패널을 영상 하단에 합성 (실패 시 패널 없는 MP4 유지)
    evidence_overlay = False
    if converted and panel_disk_path:
        annotated_path = os.path.join(INCIDENTS_DIR, f"{base_name}_annotated.mp4")
        if await asyncio.to_thread(annotate_mp4, mp4_disk_path, panel_disk_path, annotated_path):
            os.replace(annotated_path, mp4_disk_path)
            evidence_overlay = True
        else:
            remove_quietly(annotated_path)
    remove_quietly(panel_disk_path)

    if converted:
        remove_quietly(raw_disk_path)
        video_filename = mp4_filename
    else:
        # 변환 실패 시 원본 유지 (확장자만 정리)
        video_filename = f"{base_name}{ext}"
        os.replace(raw_disk_path, os.path.join(INCIDENTS_DIR, video_filename))

    video_url = f"/static/incidents/{video_filename}"

    incident_record = {
        "incident_id": incident_id,
        "camera_id": sanitize_id(data.get("camera_id")) or "CAM-UNKNOWN",
        "camera_name": data.get("camera_name", "미지정 카메라"),
        "timestamp": data.get("timestamp", timestamp_str),
        "video_url": video_url,
        "dance_score": float(data.get("dance_score", 0.0)),
        "confidence": float(data.get("confidence", 0.0)),
        "checklist": data.get("checklist", {}),
        "metrics": data.get("metrics", {}),
        "evidence": data.get("evidence", []),
        "passed_count": data.get("passed_count"),
        # 근거는 카메라 노드가 측정한 값만 기록 (서버가 임의로 채우지 않음)
        "reasons": data.get("reasons", []),
        "includes_pre_roll": includes_pre_roll,
        "evidence_overlay": evidence_overlay,
        "user_agent": data.get("user_agent", "Mobile Browser")
    }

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
