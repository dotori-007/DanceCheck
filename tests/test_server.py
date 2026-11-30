"""
DanceWatch 서버 회귀 테스트

실행: python -m unittest discover -s tests -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402


def make_clip(path: str, size: str, color: str, seconds: float = 1.0) -> None:
    """테스트용 짧은 WebM 영상 생성 (휴대폰 MediaRecorder 결과물 대용)"""
    import imageio_ffmpeg
    subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", f"color=c={color}:s={size}:d={seconds}:r=30",
         "-c:v", "libvpx", "-b:v", "200k", path],
        check=True, capture_output=True, timeout=60,
    )


def probe_duration(path: str) -> float:
    """ffmpeg 출력에서 영상 길이(초) 추출"""
    import imageio_ffmpeg
    r = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-i", path], capture_output=True, timeout=30)
    text = r.stderr.decode(errors="ignore")
    marker = "Duration: "
    h, m, s = text[text.index(marker) + len(marker):].split(",")[0].split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


class ServerTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._orig = (main.INCIDENTS_DIR, main.INCIDENTS_FILE_PATH, main.ADMIN_TOKEN)
        main.INCIDENTS_DIR = os.path.join(self.tmp, "incidents")
        main.INCIDENTS_FILE_PATH = os.path.join(self.tmp, "incidents.json")
        main.ADMIN_TOKEN = ""
        os.makedirs(main.INCIDENTS_DIR)
        with open(main.INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f)
        self.client = TestClient(main.app)

    def tearDown(self):
        main.INCIDENTS_DIR, main.INCIDENTS_FILE_PATH, main.ADMIN_TOKEN = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def post_incident(self, metadata: dict, video_path: str, prev_path: str = None):
        files = {"video": ("clip.webm", open(video_path, "rb"), "video/webm")}
        if prev_path:
            files["video_prev"] = ("prev.webm", open(prev_path, "rb"), "video/webm")
        try:
            return self.client.post("/api/incidents", data={"metadata": json.dumps(metadata)}, files=files)
        finally:
            for f in files.values():
                f[1].close()


class StaticPathTests(ServerTestBase):
    def test_traversal_cannot_read_private_key_or_source(self):
        for path in ["/..%2Fkey.pem", "/..%2Fmain.py", "/..%2F..%2Fwindows%2Fwin.ini", "/%2e%2e/main.py"]:
            r = self.client.get(path)
            self.assertNotIn("PRIVATE KEY", r.text, path)
            self.assertNotIn("import os", r.text, path)

    def test_static_files_still_served(self):
        r = self.client.get("/poseEngine.js")
        self.assertEqual(r.status_code, 200)
        self.assertIn("PoseEngine", r.text)

    def test_unknown_path_falls_back_to_dashboard(self):
        r = self.client.get("/does-not-exist")
        self.assertEqual(r.status_code, 200)
        self.assertIn("<html", r.text.lower())


class IncidentTests(ServerTestBase):
    def setUp(self):
        super().setUp()
        self.clip_a = os.path.join(self.tmp, "a.webm")
        self.clip_b = os.path.join(self.tmp, "b.webm")
        make_clip(self.clip_a, "640x360", "red", 1.0)
        make_clip(self.clip_b, "640x360", "blue", 1.0)

    def test_incident_id_is_sanitized(self):
        r = self.post_incident({"incident_id": "../../evil", "camera_id": "<b>x</b>"}, self.clip_b)
        self.assertEqual(r.status_code, 201, r.text)
        body = r.json()
        self.assertEqual(body["incident_id"], "evil")
        # 모든 파일이 증거 폴더 안에만 생성되어야 함
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "evil.mp4")))
        self.assertTrue(all(f.startswith("evil_") for f in os.listdir(main.INCIDENTS_DIR)))
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertEqual(record["camera_id"], "bxb")

    def test_single_segment_converted_to_mp4(self):
        r = self.post_incident({"incident_id": "INC-1"}, self.clip_b)
        self.assertEqual(r.status_code, 201, r.text)
        files = os.listdir(main.INCIDENTS_DIR)
        self.assertEqual(len(files), 1, files)  # 원본(raw) 파일은 정리됨
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertTrue(record["video_url"].endswith(".mp4"))
        self.assertEqual(record["video_status"], "ready")
        self.assertFalse(record["includes_pre_roll"])

    def test_large_video_is_downscaled(self):
        big = os.path.join(self.tmp, "big.webm")
        make_clip(big, "1280x720", "blue", 1.0)
        r = self.post_incident({"incident_id": "INC-BIG"}, big)
        self.assertEqual(r.status_code, 201, r.text)
        files = os.listdir(main.INCIDENTS_DIR)
        # 높이 480 기준으로 축소 (판정 근거 글씨가 읽히는 크기 유지)
        self.assertEqual(video_size(os.path.join(main.INCIDENTS_DIR, files[0])), (854, 480))

    def test_broken_video_still_keeps_record(self):
        broken = os.path.join(self.tmp, "broken.webm")
        with open(broken, "wb") as f:
            f.write(b"not a video")
        r = self.post_incident({"incident_id": "INC-BROKEN"}, broken)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertEqual(record["incident_id"], "INC-BROKEN")
        self.assertEqual(record["video_status"], "raw")


    def test_previous_segment_is_joined_before_detection_segment(self):
        r = self.post_incident({"incident_id": "INC-2"}, self.clip_b, prev_path=self.clip_a)
        self.assertEqual(r.status_code, 201, r.text)
        files = os.listdir(main.INCIDENTS_DIR)
        self.assertEqual(len(files), 1, files)
        duration = probe_duration(os.path.join(main.INCIDENTS_DIR, files[0]))
        self.assertGreater(duration, 1.8)  # 1초 + 1초
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertTrue(record["includes_pre_roll"])

    def test_joins_segments_with_different_resolutions(self):
        portrait = os.path.join(self.tmp, "p.webm")
        make_clip(portrait, "360x640", "green", 1.0)
        r = self.post_incident({"incident_id": "INC-3"}, self.clip_b, prev_path=portrait)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertTrue(record["includes_pre_roll"])

    def test_server_does_not_invent_reasons(self):
        r = self.post_incident({"incident_id": "INC-4"}, self.clip_b)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertEqual(record["reasons"], [])
        self.assertEqual(record["evidence"], [])

    def test_evidence_is_stored(self):
        evidence = [{"key": "energy", "label": "운동 에너지 지표", "value": 72, "display": "72점",
                     "threshold": "50점 이상", "passed": True}]
        r = self.post_incident({"incident_id": "INC-5", "evidence": evidence, "passed_count": 1}, self.clip_b)
        self.assertEqual(r.status_code, 201, r.text)
        record = self.client.get("/api/incidents").json()[0]
        self.assertEqual(record["evidence"], evidence)
        self.assertEqual(record["passed_count"], 1)

    def test_invalid_metadata_rejected(self):
        with open(self.clip_b, "rb") as f:
            r = self.client.post("/api/incidents", data={"metadata": "[1,2]"},
                                 files={"video": ("c.webm", f, "video/webm")})
        self.assertEqual(r.status_code, 400)


class TwoStepIncidentTests(ServerTestBase):
    """춤 감지 즉시 기록 → 녹화 완료 후 영상 첨부"""

    def setUp(self):
        super().setUp()
        self.clip = os.path.join(self.tmp, "clip.webm")
        make_clip(self.clip, "640x360", "blue", 1.0)

    def recv_type(self, ws, msg_type, limit=10):
        for _ in range(limit):
            msg = ws.receive_json()
            if msg.get("type") == msg_type:
                return msg
        self.fail(f"{msg_type} 메시지를 받지 못함")

    def test_report_records_and_alerts_immediately(self):
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_type(dash, "initial_cameras")
            r = self.client.post("/api/incidents/report", json={
                "incident_id": "INC-CAM-01-123456", "camera_id": "CAM-01", "dance_score": 71,
                "evidence": [{"key": "energy", "passed": True}]})
            self.assertEqual(r.status_code, 201, r.text)
            alert = self.recv_type(dash, "incident_alert")
            self.assertEqual(alert["incident"]["incident_id"], "INC-CAM-01-123456")
            self.assertEqual(alert["incident"]["video_status"], "pending")
        records = self.client.get("/api/incidents").json()
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["dance_score"], 71.0)

    def test_attach_video_updates_record(self):
        incident_id = self.client.post("/api/incidents/report", json={"incident_id": "INC-A"}).json()["incident_id"]
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_type(dash, "initial_cameras")
            with open(self.clip, "rb") as f:
                r = self.client.post(f"/api/incidents/{incident_id}/video",
                                     files={"video": ("c.webm", f, "video/webm")})
            self.assertEqual(r.status_code, 202, r.text)
            self.assertEqual(self.recv_type(dash, "incident_update")["incident"]["video_status"], "processing")
            done = self.recv_type(dash, "incident_update")["incident"]
            self.assertEqual(done["video_status"], "ready")
            self.assertTrue(done["video_url"].endswith(".mp4"))
        self.assertEqual(len(self.client.get("/api/incidents").json()), 1)

    def test_report_without_video(self):
        r = self.client.post("/api/incidents/report", json={"incident_id": "INC-NV", "video_expected": False})
        self.assertEqual(r.status_code, 201)
        self.assertEqual(self.client.get("/api/incidents").json()[0]["video_status"], "none")

    def test_attach_to_unknown_incident_is_404(self):
        with open(self.clip, "rb") as f:
            r = self.client.post("/api/incidents/INC-NOPE/video", files={"video": ("c.webm", f, "video/webm")})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(os.listdir(main.INCIDENTS_DIR), [])

    def test_duplicate_report_ids_do_not_overwrite(self):
        a = self.client.post("/api/incidents/report", json={"incident_id": "INC-D"}).json()["incident_id"]
        b = self.client.post("/api/incidents/report", json={"incident_id": "INC-D"}).json()["incident_id"]
        self.assertNotEqual(a, b)
        self.assertEqual(len(self.client.get("/api/incidents").json()), 2)

    def test_app_code_is_not_cached(self):
        for path in ["/dashboard", "/camera", "/static/camera.js", "/static/dashboard.js"]:
            r = self.client.get(path)
            self.assertIn("no-cache", r.headers.get("cache-control", ""), path)


def video_size(path: str):
    """ffmpeg 출력에서 영상 해상도 (w, h) 추출"""
    import re
    import imageio_ffmpeg
    r = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-i", path], capture_output=True, timeout=30)
    m = re.search(r"Video:.*?(\d{2,5})x(\d{2,5})", r.stderr.decode(errors="ignore"))
    return int(m.group(1)), int(m.group(2))


def make_png(path: str, size: str = "420x480") -> None:
    import imageio_ffmpeg
    subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", f"color=c=white:s={size}", "-frames:v", "1", path],
        check=True, capture_output=True, timeout=30,
    )


class EvidencePanelTests(ServerTestBase):
    def setUp(self):
        super().setUp()
        self.clip = os.path.join(self.tmp, "clip.webm")
        make_clip(self.clip, "640x360", "blue", 1.0)
        self.panel = os.path.join(self.tmp, "panel.png")
        make_png(self.panel)

    def post_with_panel(self, clip, prev=None):
        files = {
            "video": ("clip.webm", open(clip, "rb"), "video/webm"),
            "panel": ("panel.png", open(self.panel, "rb"), "image/png"),
        }
        if prev:
            files["video_prev"] = ("prev.webm", open(prev, "rb"), "video/webm")
        try:
            return self.client.post("/api/incidents", data={"metadata": json.dumps({"incident_id": "INC-P"})},
                                    files=files)
        finally:
            for f in files.values():
                f[1].close()

    def test_panel_is_placed_right_of_video(self):
        r = self.post_with_panel(self.clip)
        self.assertEqual(r.status_code, 201, r.text)
        files = os.listdir(main.INCIDENTS_DIR)
        self.assertEqual(len(files), 1, files)  # 패널 PNG 등 임시 파일 정리됨
        w, h = video_size(os.path.join(main.INCIDENTS_DIR, files[0]))
        self.assertEqual(h, 360)
        self.assertAlmostEqual(w, 640 + 315, delta=2)  # 420x480 패널을 높이 360에 맞춰 축소 → 폭 315
        self.assertGreater(probe_duration(os.path.join(main.INCIDENTS_DIR, files[0])), 0.8)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertTrue(record["evidence_overlay"])

    def test_panel_with_portrait_pre_roll(self):
        prev = os.path.join(self.tmp, "prev.webm")
        make_clip(prev, "360x640", "green", 1.0)
        portrait = os.path.join(self.tmp, "portrait.webm")
        make_clip(portrait, "360x640", "red", 1.0)
        r = self.post_with_panel(portrait, prev=prev)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertTrue(record["includes_pre_roll"])
        self.assertTrue(record["evidence_overlay"])
        files = os.listdir(main.INCIDENTS_DIR)
        w, h = video_size(os.path.join(main.INCIDENTS_DIR, files[0]))
        # 360x640 → 높이 480 으로 축소 (270x480) + 패널 420x480
        self.assertEqual(h, 480)
        self.assertAlmostEqual(w, 270 + 420, delta=2)

    def test_side_by_side_layout_is_recorded(self):
        meta = {"incident_id": "INC-SBS", "evidence_layout": "side_by_side"}
        r = self.post_incident(meta, self.clip)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertEqual(record["evidence_layout"], "side_by_side")
        self.assertTrue(record["evidence_overlay"])

    def test_unknown_layout_is_ignored(self):
        r = self.post_incident({"incident_id": "INC-X", "evidence_layout": "<b>x</b>"}, self.clip)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertIsNone(record["evidence_layout"])
        self.assertFalse(record["evidence_overlay"])

    def test_without_panel_has_no_overlay(self):
        r = self.post_incident({"incident_id": "INC-N"}, self.clip)
        self.assertEqual(r.status_code, 201, r.text)
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertFalse(record["evidence_overlay"])


class CameraLiveTests(ServerTestBase):
    def setUp(self):
        super().setUp()
        main.surveillance_manager.cameras.clear()

    def tearDown(self):
        main.surveillance_manager.cameras.clear()
        super().tearDown()

    def recv_until(self, ws, msg_type, limit=10):
        for _ in range(limit):
            msg = ws.receive_json()
            if msg.get("type") == msg_type:
                return msg
        self.fail(f"{msg_type} 메시지를 받지 못함")

    def test_frames_are_relayed_to_dashboard(self):
        frame = "data:image/jpeg;base64,AAAA"
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_until(dash, "initial_cameras")
            with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-T&name=t") as cam:
                self.recv_until(dash, "camera_update")
                cam.send_json({"type": "frame", "data": frame})
                msg = self.recv_until(dash, "camera_frame")
                self.assertEqual(msg["cam_id"], "CAM-T")
                self.assertEqual(msg["thumbnail"], frame)
                # 썸네일 없는 하트비트가 와도 최신 프레임은 유지
                cam.send_json({"type": "heartbeat", "status": "idle", "metrics": {"verdict": "🧍 정지 상태 (Idle)"}})
                upd = self.recv_until(dash, "camera_update")
                self.assertEqual(upd["camera"]["thumbnail"], frame)
                self.assertEqual(upd["camera"]["metrics"]["verdict"], "🧍 정지 상태 (Idle)")

    def test_non_image_frames_are_ignored(self):
        with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-X") as cam:
            cam.send_json({"type": "frame", "data": "javascript:alert(1)"})
            cam.send_json({"type": "heartbeat", "status": "idle"})
            import time
            time.sleep(0.2)
            self.assertIsNone(main.surveillance_manager.cameras["CAM-X"]["thumbnail"])

    def test_paused_status_from_http_heartbeat(self):
        r = self.client.post("/api/camera/heartbeat", json={"cam_id": "CAM-H", "status": "paused"})
        self.assertEqual(r.status_code, 200)
        nodes = self.client.get("/api/camera/nodes").json()
        self.assertEqual(nodes[0]["status"], "paused")

    def test_silent_camera_marked_stale_then_removed(self):
        import asyncio
        import datetime as dt
        self.client.post("/api/camera/heartbeat", json={"cam_id": "CAM-S", "status": "idle"})
        mgr = main.surveillance_manager
        now = dt.datetime.now()
        asyncio.run(mgr.sweep_stale(now + dt.timedelta(seconds=main.CAMERA_STALE_SEC + 1)))
        self.assertEqual(mgr.cameras["CAM-S"]["status"], "stale")
        # 신호가 돌아오면 정상 상태로 복귀
        self.client.post("/api/camera/heartbeat", json={"cam_id": "CAM-S", "status": "casual"})
        self.assertEqual(mgr.cameras["CAM-S"]["status"], "casual")
        asyncio.run(mgr.sweep_stale(now + dt.timedelta(seconds=main.CAMERA_REMOVE_SEC + 5)))
        self.assertNotIn("CAM-S", mgr.cameras)


class VideoUpsertTests(ServerTestBase):
    """기록 후 서버가 재시작되어 기록이 사라져도 영상 첨부 시 메타데이터로 복원"""

    def test_attach_recreates_missing_record(self):
        clip = os.path.join(self.tmp, "clip.webm")
        make_clip(clip, "320x240", "red", 1.0)
        meta = {"incident_id": "INC-LOST-1", "camera_id": "CAM-09", "dance_score": 66}
        with open(clip, "rb") as f:
            r = self.client.post("/api/incidents/INC-LOST-1/video",
                                 files={"video": ("c.webm", f, "video/webm")},
                                 data={"metadata": json.dumps(meta)})
        self.assertEqual(r.status_code, 202, r.text)
        rec = self.client.get("/api/incidents").json()[0]
        self.assertEqual(rec["incident_id"], "INC-LOST-1")
        self.assertEqual(rec["camera_id"], "CAM-09")
        self.assertEqual(rec["dance_score"], 66.0)
        self.assertEqual(rec["video_status"], "ready")

    def test_attach_without_metadata_still_404(self):
        clip = os.path.join(self.tmp, "clip.webm")
        make_clip(clip, "320x240", "red", 1.0)
        with open(clip, "rb") as f:
            r = self.client.post("/api/incidents/INC-LOST-2/video",
                                 files={"video": ("c.webm", f, "video/webm")})
        self.assertEqual(r.status_code, 404)


class ExportTests(ServerTestBase):
    """증거 영상 개별 다운로드 / 전체 ZIP 내보내기 (서버에서 attachment 로 전송)"""

    def setUp(self):
        super().setUp()
        self.clip = os.path.join(self.tmp, "clip.webm")
        make_clip(self.clip, "320x240", "green", 1.0)

    def make_incident(self, inc_id):
        r = self.post_incident({"incident_id": inc_id, "camera_id": "CAM-07"}, self.clip)
        self.assertIn(r.status_code, (200, 201), r.text)
        return r.json()["incident_id"]

    def test_download_returns_attachment(self):
        inc = self.make_incident("INC-EXP-1")
        r = self.client.get(f"/api/incidents/{inc}/download")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertIn(f"{inc}.mp4", r.headers["content-disposition"])
        self.assertGreater(len(r.content), 1000)

    def test_download_missing_file_404(self):
        inc = self.make_incident("INC-EXP-2")
        for name in os.listdir(main.INCIDENTS_DIR):
            os.remove(os.path.join(main.INCIDENTS_DIR, name))
        self.assertEqual(self.client.get(f"/api/incidents/{inc}/download").status_code, 404)
        self.assertEqual(self.client.get("/api/incidents/NOPE/download").status_code, 404)

    def test_export_zip_contains_videos_and_report(self):
        import io
        import zipfile
        a = self.make_incident("INC-EXP-3")
        r = self.client.post("/api/incidents/report", json={"incident_id": "INC-EXP-4", "video_expected": False})
        b = r.json()["incident_id"]
        r = self.client.get("/api/incidents/export.zip")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["content-type"], "application/zip")
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertEqual(r.headers["x-videos-included"], "1")
        self.assertEqual(r.headers["x-videos-missing"], "1")
        with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
            names = zf.namelist()
            self.assertIn(f"evidence_videos/{a}_CAM-07.mp4", names)
            report = json.loads(zf.read("DanceWatch_Surveillance_Report.json"))
        self.assertEqual(report["total_incidents"], 2)
        self.assertEqual(report["videos_missing"], [b])


class DeleteTokenTests(ServerTestBase):
    def test_delete_open_without_token_configured(self):
        self.assertEqual(self.client.delete("/api/incidents").status_code, 200)

    def test_delete_requires_token_when_configured(self):
        main.ADMIN_TOKEN = "secret"
        self.assertEqual(self.client.delete("/api/incidents").status_code, 403)
        self.assertEqual(self.client.delete("/api/incidents", headers={"X-Admin-Token": "nope"}).status_code, 403)
        self.assertEqual(self.client.delete("/api/incidents", headers={"X-Admin-Token": "secret"}).status_code, 200)


if __name__ == "__main__":
    unittest.main()
