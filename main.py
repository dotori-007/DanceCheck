import os
import json
import asyncio
import uuid
import shutil
import socket
import datetime
import ipaddress
from typing import List, Optional, Dict, Any, Set
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, status, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Request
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
        thumbnail=hb.thumbnail
    )
    return {"success": True}

@app.get("/api/camera/nodes")
async def get_camera_nodes():
    """관제 대시보드용 카메라 노드 전체 목록 (HTTP 폴링 지원)"""
    # 10초 이상 하트비트가 없는 카메라(HTTP 폴백 노드 포함)는 자동 제거
    now = datetime.datetime.now()
    async with surveillance_manager._lock:
        stale = [
            cid for cid, c in surveillance_manager.cameras.items()
            if (now - datetime.datetime.fromisoformat(c["last_seen"])).total_seconds() > 10
        ]
        for cid in stale:
            del surveillance_manager.cameras[cid]
        return list(surveillance_manager.cameras.values())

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
                if msg.get("type") == "heartbeat":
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
    os.makedirs(INCIDENTS_DIR, exist_ok=True)
    try:
        data = json.loads(metadata)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="유효하지 않은 metadata JSON 형식입니다.")

    incident_id = data.get("incident_id") or f"INC-{uuid.uuid4().hex[:8].upper()}"
    timestamp_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    timestamp_file = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    
    filename_orig = video.filename or "evidence.webm"
    ext = os.path.splitext(filename_orig)[1] or ".webm"
    video_filename = f"{incident_id}_{timestamp_file}{ext}"
    video_disk_path = os.path.join(INCIDENTS_DIR, video_filename)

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
async def clear_incidents():
    async with incident_lock:
        with open(INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f, ensure_ascii=False, indent=2)
        if os.path.exists(INCIDENTS_DIR):
            for file in os.listdir(INCIDENTS_DIR):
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
    target = os.path.join(STATIC_DIR, file_name)
    if os.path.isfile(target):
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
