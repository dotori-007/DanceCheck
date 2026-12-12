"""
DanceWatch 서버 회귀 테스트

실행: python -m unittest discover -s tests -v

서버는 증거 영상을 변환하지 않고 저장만 하므로 (영상 합성은 휴대폰이 담당)
테스트용 영상은 임의의 바이트로 충분하다.
"""
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402

FAKE_WEBM = b"\x1aE\xdf\xa3" + b"fake-webm-evidence" * 200
FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42" + b"fake-mp4-evidence" * 200


class ServerTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._orig = (main.INCIDENTS_DIR, main.INCIDENTS_FILE_PATH, main.ADMIN_TOKEN, main.MAX_VIDEO_BYTES)
        main.INCIDENTS_DIR = os.path.join(self.tmp, "incidents")
        main.INCIDENTS_FILE_PATH = os.path.join(self.tmp, "incidents.json")
        main.ADMIN_TOKEN = ""
        os.makedirs(main.INCIDENTS_DIR)
        with open(main.INCIDENTS_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump([], f)
        self.client = TestClient(main.app)

    def tearDown(self):
        main.INCIDENTS_DIR, main.INCIDENTS_FILE_PATH, main.ADMIN_TOKEN, main.MAX_VIDEO_BYTES = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def records(self):
        with open(main.INCIDENTS_FILE_PATH, encoding="utf-8") as f:
            return json.load(f)

    def post_incident(self, metadata: dict, data: bytes = FAKE_WEBM, filename: str = "clip.webm",
                      ctype: str = "video/webm"):
        return self.client.post("/api/incidents", data={"metadata": json.dumps(metadata)},
                                files={"video": (filename, io.BytesIO(data), ctype)})

    def attach(self, incident_id: str, data: bytes = FAKE_WEBM, metadata: dict = None,
               filename: str = "c.webm", ctype: str = "video/webm"):
        form = {"metadata": json.dumps(metadata)} if metadata is not None else None
        return self.client.post(f"/api/incidents/{incident_id}/video",
                                files={"video": (filename, io.BytesIO(data), ctype)}, data=form)

    def recv_type(self, ws, msg_type, limit=10):
        for _ in range(limit):
            msg = ws.receive_json()
            if msg.get("type") == msg_type:
                return msg
        self.fail(f"{msg_type} 메시지를 받지 못함")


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

    def test_app_code_is_not_cached(self):
        for path in ["/dashboard", "/camera", "/static/camera.js", "/static/dashboard.js"]:
            r = self.client.get(path)
            self.assertIn("no-cache", r.headers.get("cache-control", ""), path)


class IncidentTests(ServerTestBase):
    """대시보드 시연 버튼 등에서 쓰는 '기록 + 영상' 한 번에 업로드"""

    def test_incident_id_is_sanitized(self):
        r = self.post_incident({"incident_id": "../../evil", "camera_id": "<b>x</b>"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["incident_id"], "evil")
        # 모든 파일이 증거 폴더 안에만 생성되어야 함
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "evil.webm")))
        self.assertTrue(all(f.startswith("evil_") for f in os.listdir(main.INCIDENTS_DIR)))
        self.assertEqual(self.records()[0]["camera_id"], "bxb")

    def test_video_is_stored_as_is_without_conversion(self):
        r = self.post_incident({"incident_id": "INC-1"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["video_status"], "ready")
        files = os.listdir(main.INCIDENTS_DIR)
        self.assertEqual(len(files), 1, files)
        self.assertTrue(files[0].endswith(".webm"))
        with open(os.path.join(main.INCIDENTS_DIR, files[0]), "rb") as f:
            self.assertEqual(f.read(), FAKE_WEBM)  # 바이트 그대로 저장 (재인코딩 없음)
        record = self.records()[0]
        self.assertEqual(record["video_status"], "ready")
        self.assertEqual(record["video_url"], f"/static/incidents/{files[0]}")
        self.assertFalse(record["includes_pre_roll"])

    def test_mp4_extension_kept(self):
        r = self.post_incident({"incident_id": "INC-MP4"}, FAKE_MP4, "clip.mp4", "video/mp4")
        self.assertEqual(r.status_code, 201, r.text)
        self.assertTrue(self.records()[0]["video_url"].endswith(".mp4"))

    def test_unknown_extension_falls_back_by_content_type(self):
        r = self.post_incident({"incident_id": "INC-EXT"}, FAKE_MP4, "clip.exe", "video/mp4")
        self.assertEqual(r.status_code, 201, r.text)
        self.assertTrue(self.records()[0]["video_url"].endswith(".mp4"))

    def test_too_large_video_rejected_and_cleaned(self):
        main.MAX_VIDEO_BYTES = 1000
        r = self.post_incident({"incident_id": "INC-BIG"}, b"x" * 5000)
        self.assertEqual(r.status_code, 413, r.text)
        self.assertEqual(os.listdir(main.INCIDENTS_DIR), [])
        self.assertEqual(self.records()[0]["video_status"], "none")

    def test_empty_video_rejected(self):
        r = self.post_incident({"incident_id": "INC-EMPTY"}, b"")
        self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(os.listdir(main.INCIDENTS_DIR), [])

    def test_server_does_not_invent_reasons(self):
        self.assertEqual(self.post_incident({"incident_id": "INC-4"}).status_code, 201)
        record = self.records()[0]
        self.assertEqual(record["reasons"], [])
        self.assertEqual(record["evidence"], [])

    def test_evidence_is_stored(self):
        evidence = [{"key": "energy", "label": "운동 에너지 지표", "value": 72, "display": "72점",
                     "threshold": "50점 이상", "passed": True}]
        r = self.post_incident({"incident_id": "INC-5", "evidence": evidence, "passed_count": 1})
        self.assertEqual(r.status_code, 201, r.text)
        record = self.client.get("/api/incidents").json()[0]
        self.assertEqual(record["evidence"], evidence)
        self.assertEqual(record["passed_count"], 1)

    def test_invalid_metadata_rejected(self):
        r = self.client.post("/api/incidents", data={"metadata": "[1,2]"},
                             files={"video": ("c.webm", io.BytesIO(FAKE_WEBM), "video/webm")})
        self.assertEqual(r.status_code, 400)

    def test_side_by_side_layout_is_recorded(self):
        r = self.post_incident({"incident_id": "INC-SBS", "evidence_layout": "side_by_side"})
        self.assertEqual(r.status_code, 201, r.text)
        record = self.records()[0]
        self.assertEqual(record["evidence_layout"], "side_by_side")
        self.assertTrue(record["evidence_overlay"])

    def test_unknown_layout_is_ignored(self):
        r = self.post_incident({"incident_id": "INC-X", "evidence_layout": "<b>x</b>"})
        self.assertEqual(r.status_code, 201, r.text)
        record = self.records()[0]
        self.assertIsNone(record["evidence_layout"])
        self.assertFalse(record["evidence_overlay"])


class TwoStepIncidentTests(ServerTestBase):
    """춤 감지 즉시 기록 → 휴대폰이 완성한 영상 첨부"""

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

    def test_attach_video_is_ready_immediately(self):
        incident_id = self.client.post("/api/incidents/report", json={
            "incident_id": "INC-A", "evidence_layout": "side_by_side"}).json()["incident_id"]
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_type(dash, "initial_cameras")
            r = self.attach(incident_id, metadata={"incident_id": incident_id, "pre_roll_sec": 7.26})
            self.assertEqual(r.status_code, 200, r.text)
            done = self.recv_type(dash, "incident_update")["incident"]
            self.assertEqual(done["video_status"], "ready")
            self.assertTrue(done["video_url"].endswith(".webm"))
            self.assertEqual(done["pre_roll_sec"], 7.3)
            self.assertTrue(done["includes_pre_roll"])
            # 레이아웃은 1단계 기록의 값이 유지됨
            self.assertEqual(done["evidence_layout"], "side_by_side")
            self.assertTrue(done["evidence_overlay"])
        self.assertEqual(len(self.client.get("/api/incidents").json()), 1)

    def test_short_pre_roll_not_flagged(self):
        incident_id = self.client.post("/api/incidents/report", json={"incident_id": "INC-S"}).json()["incident_id"]
        self.assertEqual(self.attach(incident_id, metadata={"pre_roll_sec": "0.4"}).status_code, 200)
        self.assertFalse(self.records()[0]["includes_pre_roll"])

    def test_bad_pre_roll_value_ignored(self):
        incident_id = self.client.post("/api/incidents/report", json={"incident_id": "INC-B"}).json()["incident_id"]
        self.assertEqual(self.attach(incident_id, metadata={"pre_roll_sec": "abc"}).status_code, 200)
        self.assertEqual(self.records()[0]["pre_roll_sec"], 0.0)

    def test_report_without_video(self):
        r = self.client.post("/api/incidents/report", json={"incident_id": "INC-NV", "video_expected": False})
        self.assertEqual(r.status_code, 201)
        self.assertEqual(self.client.get("/api/incidents").json()[0]["video_status"], "none")

    def test_attach_to_unknown_incident_without_metadata_is_404(self):
        r = self.attach("INC-NOPE")
        self.assertEqual(r.status_code, 404)
        self.assertEqual(os.listdir(main.INCIDENTS_DIR), [])

    def test_attach_recreates_record_lost_by_server_restart(self):
        meta = {"incident_id": "INC-LOST-1", "camera_id": "CAM-09", "dance_score": 66, "pre_roll_sec": 6}
        r = self.attach("INC-LOST-1", metadata=meta)
        self.assertEqual(r.status_code, 200, r.text)
        rec = self.client.get("/api/incidents").json()[0]
        self.assertEqual(rec["incident_id"], "INC-LOST-1")
        self.assertEqual(rec["camera_id"], "CAM-09")
        self.assertEqual(rec["dance_score"], 66.0)
        self.assertEqual(rec["video_status"], "ready")
        self.assertTrue(rec["includes_pre_roll"])

    def test_created_at_from_camera_is_kept(self):
        sent = 1796000000000  # 2026-11
        self.client.post("/api/incidents/report", json={"incident_id": "INC-T", "created_at": sent})
        self.assertEqual(self.records()[0]["created_at"], sent)

    def test_missing_or_bad_created_at_uses_server_time(self):
        import time as _time
        for i, bad in enumerate([None, "어제", True, -5, 10**15]):
            before = int(_time.time() * 1000)
            body = {"incident_id": f"INC-T{i}"}
            if bad is not None:
                body["created_at"] = bad
            self.client.post("/api/incidents/report", json=body)
            after = int(_time.time() * 1000)
            rec = next(r for r in self.records() if r["incident_id"] == f"INC-T{i}")
            self.assertTrue(before <= rec["created_at"] <= after, (bad, rec["created_at"]))

    def test_duplicate_report_ids_do_not_overwrite(self):
        a = self.client.post("/api/incidents/report", json={"incident_id": "INC-D"}).json()["incident_id"]
        b = self.client.post("/api/incidents/report", json={"incident_id": "INC-D"}).json()["incident_id"]
        self.assertNotEqual(a, b)
        self.assertEqual(len(self.client.get("/api/incidents").json()), 2)


class CameraLiveTests(ServerTestBase):
    def setUp(self):
        super().setUp()
        main.surveillance_manager.cameras.clear()

    def tearDown(self):
        main.surveillance_manager.cameras.clear()
        super().tearDown()

    def test_heartbeat_without_thumbnail_keeps_last_thumbnail(self):
        frame = "data:image/jpeg;base64,AAAA"
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_type(dash, "initial_cameras")
            with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-T&name=t") as cam:
                self.recv_type(dash, "camera_update")
                cam.send_json({"type": "heartbeat", "status": "idle", "thumbnail": frame})
                self.assertEqual(self.recv_type(dash, "camera_update")["camera"]["thumbnail"], frame)
                cam.send_json({"type": "heartbeat", "status": "idle", "metrics": {"verdict": "🧍 정지 상태 (Idle)"}})
                upd = self.recv_type(dash, "camera_update")
                self.assertEqual(upd["camera"]["thumbnail"], frame)
                self.assertEqual(upd["camera"]["metrics"]["verdict"], "🧍 정지 상태 (Idle)")

    def test_camera_told_viewer_count(self):
        """대시보드가 없으면 0 → 카메라는 썸네일 전송을 멈춤. 대시보드가 열리고 닫힐 때마다 알림"""
        with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-V") as cam:
            self.assertEqual(self.recv_type(cam, "viewers")["count"], 0)
            with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
                self.recv_type(dash, "initial_cameras")
                self.assertEqual(self.recv_type(cam, "viewers")["count"], 1)
            self.assertEqual(self.recv_type(cam, "viewers")["count"], 0)

    def test_http_heartbeat_returns_viewer_count(self):
        r = self.client.post("/api/camera/heartbeat", json={"cam_id": "CAM-H", "status": "idle"})
        self.assertEqual(r.json()["viewers"], 0)
        with self.client.websocket_connect("/ws/surveillance?role=dashboard") as dash:
            self.recv_type(dash, "initial_cameras")
            r = self.client.post("/api/camera/heartbeat", json={"cam_id": "CAM-H", "status": "idle"})
            self.assertEqual(r.json()["viewers"], 1)

    def test_reconnect_with_same_id_keeps_camera(self):
        with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-R") as old:
            self.recv_type(old, "viewers")
            with self.client.websocket_connect("/ws/surveillance?role=camera&cam_id=CAM-R") as new:
                self.recv_type(new, "viewers")
                old.close()
                import time
                time.sleep(0.2)
                self.assertIn("CAM-R", main.surveillance_manager.cameras)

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


class ExportTests(ServerTestBase):
    """증거 영상 개별 다운로드 / 전체 ZIP 내보내기 (서버에서 attachment 로 전송)"""

    def make_incident(self, inc_id):
        r = self.post_incident({"incident_id": inc_id, "camera_id": "CAM-07"}, FAKE_MP4, "clip.mp4", "video/mp4")
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["incident_id"]

    def test_download_returns_attachment(self):
        inc = self.make_incident("INC-EXP-1")
        r = self.client.get(f"/api/incidents/{inc}/download")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertIn(f"{inc}.mp4", r.headers["content-disposition"])
        self.assertEqual(r.content, FAKE_MP4)

    def test_download_missing_file_404(self):
        inc = self.make_incident("INC-EXP-2")
        for name in os.listdir(main.INCIDENTS_DIR):
            os.remove(os.path.join(main.INCIDENTS_DIR, name))
        self.assertEqual(self.client.get(f"/api/incidents/{inc}/download").status_code, 404)
        self.assertEqual(self.client.get("/api/incidents/NOPE/download").status_code, 404)

    def test_export_zip_contains_videos_and_report(self):
        a = self.make_incident("INC-EXP-3")
        b = self.client.post("/api/incidents/report",
                             json={"incident_id": "INC-EXP-4", "video_expected": False}).json()["incident_id"]
        r = self.client.get("/api/incidents/export.zip")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["content-type"], "application/zip")
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertEqual(r.headers["x-videos-included"], "1")
        self.assertEqual(r.headers["x-videos-missing"], "1")
        with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
            self.assertIn(f"evidence_videos/{a}_CAM-07.mp4", zf.namelist())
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
