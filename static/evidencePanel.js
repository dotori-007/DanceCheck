/**
 * DanceWatch - evidencePanel.js
 * 증거 영상 오른쪽에 들어가는 "판정 근거 및 변화 시각화" 패널 (camera.html / dashboard.html 공용)
 *
 * - draw(ctx, w, h, state): 카메라가 녹화 중 실시간으로 그리는 패널 (최근 10초 지표 변화 그래프 포함)
 * - render(meta): 같은 패널을 PNG 한 장으로 생성 (좌우 합성 녹화를 지원하지 않는 기기 / 대시보드 시연용)
 *
 * 브라우저가 한글을 직접 그리므로 서버(Render)에 한글 폰트가 없어도 된다.
 */
(function () {
  const PANEL_W = 420;
  const PANEL_H = 480;
  const FONT = '"Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", "Segoe UI", sans-serif';
  const C = {
    bg: "#0b0e14",
    card: "#121826",
    plot: "#0a0f1a",
    text: "#f1f5f9",
    sub: "#94a3b8",
    muted: "#64748b",
    pass: "#34d399",
    fail: "#f87171",
    warn: "#fbbf24",
    line: "#60a5fa",
    alert: "#b91c1c",
    idle: "#1e293b",
  };

  function fitText(g, text, maxWidth) {
    let t = String(text ?? "");
    if (g.measureText(t).width <= maxWidth) return t;
    while (t.length > 1 && g.measureText(t + "…").width > maxWidth) t = t.slice(0, -1);
    return t + "…";
  }

  // 지표 변화 그래프: 값은 "기준값 대비 비율" (1.0 = 판정 기준선), 세로축 0 ~ 2배
  function drawSpark(g, x, y, w, h, opts) {
    const { history, index, now, windowMs, marks, ratio } = opts;
    g.fillStyle = C.plot;
    g.fillRect(x, y, w, h);
    const yOf = r => y + h - Math.max(0, Math.min(2, r)) / 2 * h;

    // 기준선 위 영역 옅게 표시
    g.fillStyle = "rgba(52, 211, 153, 0.07)";
    g.fillRect(x, y, w, h / 2);

    // 판정 기준선 (점선)
    g.strokeStyle = C.warn;
    g.lineWidth = 1;
    g.setLineDash([4, 3]);
    g.beginPath();
    g.moveTo(x, yOf(1) + 0.5);
    g.lineTo(x + w, yOf(1) + 0.5);
    g.stroke();
    g.setLineDash([]);

    const pts = Array.isArray(history) ? history : [];
    if (pts.length >= 2 && windowMs > 0) {
      const xOf = t => x + w - (now - t) / windowMs * w;

      // 감지 시점 표시 (세로 빨간선)
      (marks || []).forEach(t => {
        const mx = xOf(t);
        if (mx < x || mx > x + w) return;
        g.strokeStyle = C.fail;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(mx, y);
        g.lineTo(mx, y + h);
        g.stroke();
      });

      g.strokeStyle = C.line;
      g.lineWidth = 2;
      g.lineJoin = "round";
      g.beginPath();
      let started = false;
      for (const p of pts) {
        const px = xOf(p.t);
        if (px < x - 2) continue;
        const v = Array.isArray(p.n) ? p.n[index] : null;
        if (v == null || !isFinite(v)) continue;
        const py = yOf(v);
        if (!started) { g.moveTo(px, py); started = true; } else { g.lineTo(px, py); }
      }
      g.stroke();
    } else if (ratio != null && isFinite(ratio)) {
      // 변화 기록이 없으면 현재 값을 막대로 표시
      const bw = Math.max(0, Math.min(2, ratio)) / 2 * w;
      g.fillStyle = ratio >= 1 ? "rgba(52, 211, 153, 0.55)" : "rgba(248, 113, 113, 0.55)";
      g.fillRect(x, y + h * 0.3, bw, h * 0.4);
    }
  }

  /**
   * @param {CanvasRenderingContext2D} g
   * @param {number} W
   * @param {number} H
   * @param {object} s {
   *   camera, clock, alert: {incident_id}|null, score, evidence: [{label, short, display, threshold, passed, ratio}],
   *   history: [{t, n: [비율 5개]}], now, windowMs, marks: [t]
   * }
   */
  function draw(g, W, H, s) {
    const sx = W / PANEL_W;
    const sy = H / PANEL_H;
    g.save();
    g.scale(sx, sy);
    const w = PANEL_W;
    const h = PANEL_H;
    const evidence = Array.isArray(s.evidence) && s.evidence.length
      ? s.evidence.slice(0, 5)
      : [];
    const passed = evidence.filter(e => e.passed).length;

    g.fillStyle = C.bg;
    g.fillRect(0, 0, w, h);
    g.textBaseline = "middle";
    g.textAlign = "left";

    // 상단 바: 평상시 = 실시간 판정 근거 / 감지 시 = 빨간 경보
    g.fillStyle = s.alert ? C.alert : C.idle;
    g.fillRect(0, 0, w, 44);
    g.fillStyle = "#ffffff";
    g.font = `700 18px ${FONT}`;
    g.fillText(s.alert ? "🚨 춤 행위 판정" : "판정 근거 · 실시간", 12, 23);
    if (s.clock) {
      g.font = `600 14px ${FONT}`;
      g.textAlign = "right";
      g.fillText(s.clock, w - 12, 23);
      g.textAlign = "left";
    }

    // 카메라 / 사건 ID
    g.font = `500 13px ${FONT}`;
    g.fillStyle = C.sub;
    const info = s.alert && s.alert.incident_id ? `${s.camera || ""} · ${s.alert.incident_id}` : (s.camera || "");
    g.fillText(fitText(g, info, w - 24), 12, 60);

    // 종합 점수 + 충족 수
    const score = Math.round(Number(s.score) || 0);
    g.font = `700 22px ${FONT}`;
    g.fillStyle = s.alert ? C.fail : score >= 50 ? C.warn : C.text;
    g.fillText(`점수 ${score}`, 12, 88);
    g.font = `700 16px ${FONT}`;
    g.fillStyle = passed >= 3 ? C.pass : C.warn;
    g.textAlign = "right";
    g.fillText(evidence.length ? `근거 충족 ${passed} / ${evidence.length}` : "측정 대기 중", w - 12, 88);
    g.textAlign = "left";
    // 점수 막대
    g.fillStyle = C.idle;
    g.fillRect(12, 104, w - 24, 6);
    g.fillStyle = s.alert ? C.fail : score >= 50 ? C.warn : C.line;
    g.fillRect(12, 104, (w - 24) * Math.min(1, score / 100), 6);

    // 근거 5종: 이름 / 측정값 / 기준 + 최근 변화 그래프
    const top = 118;
    const footer = 22;
    const rowH = (h - top - footer) / 5;
    for (let i = 0; i < 5; i++) {
      const e = evidence[i];
      const y = top + i * rowH;
      g.fillStyle = C.card;
      g.fillRect(8, y + 2, w - 16, rowH - 4);
      if (!e) continue;

      const color = e.passed ? C.pass : C.fail;
      g.font = `700 16px ${FONT}`;
      g.fillStyle = color;
      g.fillText(e.passed ? "✓" : "✕", 16, y + 16);

      g.font = `600 14px ${FONT}`;
      g.fillStyle = C.text;
      g.fillText(fitText(g, e.short || e.label, 200), 36, y + 16);

      g.font = `700 15px ${FONT}`;
      g.fillStyle = color;
      g.textAlign = "right";
      g.fillText(fitText(g, e.display, 90), w - 16, y + 16);
      g.font = `500 11px ${FONT}`;
      g.fillStyle = C.muted;
      g.fillText(fitText(g, `기준 ${e.threshold}`, 140), w - 112, y + 16);
      g.textAlign = "left";

      drawSpark(g, 16, y + 30, w - 32, rowH - 38, {
        history: s.history, index: i, now: s.now, windowMs: s.windowMs, marks: s.marks, ratio: e.ratio,
      });
    }

    // 하단 범례
    g.font = `400 11px ${FONT}`;
    g.fillStyle = C.muted;
    const legend = Array.isArray(s.history) && s.history.length >= 2
      ? `그래프: 최근 ${Math.round((s.windowMs || 0) / 1000)}초 변화 · 노란 점선 = 판정 기준 · 빨간선 = 감지 시점`
      : "측정 구간: 감지 직전 3초 롤링 윈도우 · 노란 점선 = 판정 기준";
    g.fillText(fitText(g, legend, w - 24), 12, h - footer / 2);

    g.restore();
  }

  /**
   * @param {object} meta 사건 메타데이터 (incident_id, camera_id, camera_name, timestamp, dance_score, evidence[])
   * @returns {Promise<Blob|null>} PNG Blob (420x480)
   */
  function render(meta) {
    const c = document.createElement("canvas");
    c.width = PANEL_W;
    c.height = PANEL_H;
    const g = c.getContext("2d");
    draw(g, PANEL_W, PANEL_H, {
      camera: `${meta.camera_id || "-"} (${meta.camera_name || "-"})`,
      clock: meta.timestamp || "",
      alert: { incident_id: meta.incident_id || "" },
      score: meta.dance_score,
      evidence: Array.isArray(meta.evidence) ? meta.evidence : [],
      history: [],
    });
    return new Promise(resolve => {
      try {
        c.toBlob(b => resolve(b), "image/png");
      } catch (err) {
        resolve(null);
      }
    });
  }

  window.DanceWatchPanel = { draw, render, PANEL_W, PANEL_H };
})();
