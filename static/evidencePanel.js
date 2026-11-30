/**
 * DanceWatch - evidencePanel.js
 * 증거 영상 하단에 합성될 "판정 근거 패널" PNG 생성기 (camera.html / dashboard.html 공용)
 *
 * 브라우저가 한글을 직접 그리므로 서버(Render)에 한글 폰트가 없어도 된다.
 * 서버는 이 PNG를 영상 아래에 붙여 하나의 MP4로 저장한다 (main.py annotate_mp4).
 */
(function () {
  const W = 1280;
  const H = 620;
  const FONT = '"Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", "Segoe UI", sans-serif';

  function fitText(ctx, text, maxWidth) {
    let t = String(text ?? "");
    if (ctx.measureText(t).width <= maxWidth) return t;
    while (t.length > 1 && ctx.measureText(t + "…").width > maxWidth) t = t.slice(0, -1);
    return t + "…";
  }

  /**
   * @param {object} meta 사건 메타데이터 (incident_id, camera_id, camera_name, timestamp, dance_score, evidence[])
   * @returns {Promise<Blob|null>} PNG Blob
   */
  function render(meta) {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d");
    const evidence = Array.isArray(meta.evidence) ? meta.evidence : [];
    const passed = evidence.filter(e => e.passed).length;

    // 배경
    g.fillStyle = "#0b0e14";
    g.fillRect(0, 0, W, H);

    // 상단 바
    g.fillStyle = "#b91c1c";
    g.fillRect(0, 0, W, 76);
    g.fillStyle = "#ffffff";
    g.textBaseline = "middle";
    g.font = `700 34px ${FONT}`;
    g.fillText("DanceWatch 춤 행위 판정 근거", 32, 39);
    g.font = `500 24px ${FONT}`;
    g.textAlign = "right";
    g.fillText(fitText(g, meta.incident_id || "", 420), W - 32, 39);
    g.textAlign = "left";

    // 사건 정보
    g.fillStyle = "#cbd5e1";
    g.font = `500 26px ${FONT}`;
    const info = `${meta.camera_id || "-"} (${meta.camera_name || "-"})  ·  ${meta.timestamp || ""}`;
    g.fillText(fitText(g, info, W - 64), 32, 112);

    // 종합 점수 / 충족 수
    g.font = `700 30px ${FONT}`;
    g.fillStyle = "#f87171";
    const scoreText = `판정 점수 ${Math.round(Number(meta.dance_score) || 0)} / 100`;
    g.fillText(scoreText, 32, 156);
    const scoreW = g.measureText(scoreText).width;
    g.fillStyle = passed >= 3 ? "#34d399" : "#fbbf24";
    g.fillText(`근거 충족 ${passed} / ${evidence.length || 5}`, 32 + scoreW + 40, 156);

    // 근거 표
    const top = 190;
    const rowH = 72;
    const rows = evidence.length ? evidence : [{ label: "측정 근거 없음", display: "-", threshold: "-", passed: false }];
    rows.slice(0, 5).forEach((e, i) => {
      const y = top + i * rowH;
      g.fillStyle = i % 2 === 0 ? "#121826" : "#0f1420";
      g.fillRect(24, y, W - 48, rowH - 8);

      const mid = y + (rowH - 8) / 2;
      g.font = `700 34px ${FONT}`;
      g.fillStyle = e.passed ? "#34d399" : "#f87171";
      g.fillText(e.passed ? "✓" : "✕", 44, mid);

      g.font = `600 27px ${FONT}`;
      g.fillStyle = "#f1f5f9";
      g.fillText(fitText(g, `${i + 1}. ${e.label}`, 560), 90, mid);

      g.font = `500 23px ${FONT}`;
      g.fillStyle = "#94a3b8";
      g.fillText(fitText(g, `기준 ${e.threshold}`, 330), 670, mid);

      g.font = `700 30px ${FONT}`;
      g.fillStyle = e.passed ? "#34d399" : "#f87171";
      g.textAlign = "right";
      g.fillText(fitText(g, e.display, 220), W - 48, mid);
      g.textAlign = "left";
    });

    // 하단 주석
    g.font = `400 20px ${FONT}`;
    g.fillStyle = "#64748b";
    g.fillText("측정 구간: 감지 직전 3초 롤링 윈도우  ·  상단 영상: 감지 전후 원본 촬영분", 32, H - 26);

    return new Promise(resolve => {
      try {
        c.toBlob(b => resolve(b), "image/png");
      } catch (err) {
        resolve(null);
      }
    });
  }

  window.DanceWatchPanel = { render };
})();
