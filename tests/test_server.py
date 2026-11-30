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
        self.assertTrue(r.json()["video_url"].endswith(".mp4"))
        files = os.listdir(main.INCIDENTS_DIR)
        self.assertEqual(len(files), 1, files)  # 원본(raw) 파일은 정리됨
        record = json.load(open(main.INCIDENTS_FILE_PATH, encoding="utf-8"))[0]
        self.assertFalse(record["includes_pre_roll"])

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
