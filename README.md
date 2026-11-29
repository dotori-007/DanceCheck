# ⚡ DanceCheck & DanceWatch

> **음식점 내 춤 행위 다채널 실시간 관제 및 객관적 증거 수집 솔루션 (PoC Presentation Demo)**  
> 메인 관제 컴퓨터 1대와 스마트폰 여러 대를 무선 연동하여 실시간 춤 행위를 감시하고, 5초 증거 영상 및 공학적 판정 근거(XAI)를 자동 수집·보고합니다.

[![FastAPI](https://img.shields.io/badge/Backend-FastAPI_Surveillance-009688?logo=fastapi&logoColor=white)](#)
[![MediaPipe](https://img.shields.io/badge/Vision_AI-MediaPipe_Pose_Lite-00f0ff)](#)
[![WebSocket](https://img.shields.io/badge/Realtime-WebSocket_Hub-4E5D94)](#)
[![Buildless](https://img.shields.io/badge/Frontend-Buildless_Vanilla_JS-F7DF1E?logo=javascript&logoColor=black)](#)

---

## 🎯 시스템 개요

식품위생법 제44조 및 시행규칙 별표 17(일반음식점 내 미인가 춤 행위 금지 준수)에 의거하여, 손님의 우발적 춤 행위를 조기 감지하고 **"어떤 객관적 근거로 춤을 췄는지"**에 대한 영상 및 물리량 데이터를 남기는 발표 시연용 관제 시스템입니다.

### 🏛️ 핵심 아키텍처
1. **중앙 관제 대시보드 (`/dashboard` or `/admin`)**:
   - 메인 컴퓨터 1번에서 실행되는 전문 보안 관제 센터(NOC) UI.
   - 다채널 CCTV 모니터 그리드 (스마트폰 카메라들이 1fps 라이브 썸네일로 실시간 표시).
   - 춤 감지 시 오디오 사이렌 경보 + 해당 카메라 빨간색 점멸.
   - **Explainable Evidence Inspector (증거 리포트 모달)**: 적발 당시 5초 영상 재생 및 5대 판정 근거 지표/리포트 다운로드.
2. **모바일 카메라 노드 (`/camera` or `/cam`)**:
   - 별도 앱 설치 없이 스마트폰 브라우저로 접속 (QR 코드 스캔 접속 지원).
   - 온디바이스 MediaPipe Pose AI로 30fps 포즈 추론 및 3초 롤링 윈도우 판정.
   - 최근 5초 비디오를 순환 버퍼(Ring Buffer)에 상시 보관하다가, 춤 감지 시 자동으로 증거 영상과 XAI 메트릭을 서버로 업로드 (`POST /api/incidents`).

---

## 📋 춤 판정의 5대 객관적 근거 (Explainable Proof)

| 지표 항목 | 측정 물리량 | 임계 기준 | 판정 근거 |
| :--- | :--- | :--- | :--- |
| **1. 운동 에너지 지표** | 12개 주요 관절 가속도 벡터 합 | **Score $\ge$ 50점** | 정지 상태(0~25) 및 걷기/주문 등 일상 동작(26~49)과 분리 |
| **2. 리듬 주기성 (BPM)** | 골반 수직 변위 파형 자기상관도 | **주기성 $\ge$ 65%** | 불규칙 이동과 달리 음악 비트에 맞춘 일정한 리듬 바운스 입증 |
| **3. 사지 가동 범위** | 어깨 대비 손목 궤적 분산 면적 | **상체 폭 대비 1.4배 이상** | 제자리 스마트폰 조작, 식사 등 일상 팔 움직임 배제 |
| **4. 시간적 지속성** | 롤링 윈도우 내 연속 감지 시간 | **최소 3.0초 이상 연속 충족** | 순간적 기지개, 옷 털기 등 일회성 동작 오탐 방지 |
| **5. 카메라 흔들림 면역** | 골반 대비 사지 상대 변위율 | **사지 독립 가동율 > 75%** | 직원의 카메라 흔들림이나 진동으로 인한 오탐 원천 차단 |

---

## 📂 디렉토리 구조
```
DanceCheck/
├── main.py                  # FastAPI 관제 서버 (WebSocket Hub + 증거 영상 저장 API)
├── logs.json                # 세션 측정 로그
├── incidents.json           # 춤 위반 사건 및 증거 메타데이터 영구 저장소
├── requirements.txt         # fastapi, uvicorn, python-multipart, websockets
├── static/
│   ├── dashboard.html       # [메인 컴퓨터] 다채널 CCTV 관제 센터 대시보드
│   ├── dashboard.js         # 대시보드 웹소켓, 경보음, 증거 리포트 인스펙터
│   ├── dashboard.css        # 전문 보안 관제 센터 다크 테마
│   ├── camera.html          # [스마트폰] 카메라 노드 웹 클라이언트
│   ├── camera.js            # 온디바이스 AI, 순환 녹화 버퍼, 자동 증거 업로드
│   ├── poseEngine.js        # MediaPipe Pose 및 정밀 춤 판정 엔진
│   ├── incidents/           # 자동 패키징된 5초 증거 영상 (.webm) 저장소
│   ├── index.html           # 단일 기기 댄스체크 스튜디오
│   ├── app.js               # 단일 기기 앱 로직
│   └── style.css            # 스튜디오 다크 테마
```

---

## 🚀 발표 시연 방법 (Demo Guide)

### 1. 서버 구동 (메인 컴퓨터)
```bash
python main.py
```
*(기본 포트: `http://localhost:8000`)*

### 2. 관제 센터 화면 열기 (메인 컴퓨터)
- 브라우저에서 `http://localhost:8000/dashboard` 접속
- 상단의 **[카메라 노드 추가 (QR)]** 버튼 클릭

### 3. 스마트폰 카메라 연결 (스마트폰 1~N대)
- 스마트폰 기본 카메라로 화면의 QR 코드 스캔 (또는 `http://<서버IP>:8000/camera?cam=CAM-01&name=홀A` 접속)
- 카메라 권한 허용 즉시 메인 컴퓨터 관제 화면에 **CAM-01 라이브 피드**가 활성화됩니다.

### 4. 춤 시연 및 자동 증거 수집
1. **일반 동작**: 스마트폰 앞에서 걷거나 서있기 ➔ `정상 감시 중` (경보 발생 안 함)
2. **춤 동작**: 3초 이상 리듬에 맞춰 춤추기 ➔
   - 스마트폰 화면에 "⚠️ [춤 감지] 관제 센터로 증거 영상 전송 완료!" 배너 노출
   - 메인 컴퓨터 관제 화면에 즉시 **오디오 사이렌 알림** 및 해당 카메라 **빨간색 테두리 점멸**
   - 우측 사건 피드에 즉시 등록되며, 클릭 시 **5초 증거 영상 재생** 및 **5대 판정 근거 보고서** 확인 가능!
3. **발표 비상 안전망**: 메인 컴퓨터 화면의 **[⚡ 시연용 경보 테스트]** 버튼을 누르면 즉시 가상 춤 사건이 시뮬레이션되어 비상 상황에서도 완벽한 시연이 가능합니다.
