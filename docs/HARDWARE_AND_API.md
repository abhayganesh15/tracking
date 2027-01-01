# Smart Bus AI Ticketing, Face Recognition & Hardware Integration Guide

## System Architecture

```text
PASSENGER APP (/passenger)            COUNTER (/counter)
        | (booking + optional flex route)      | (non-smartphone printed code)
        v                                      v
+-------------------------------------------------------------------+
|  CENTRAL BACKEND (Express + TypeScript, port 3000)                |
|  - Unique random ticket codes (SB-XXXX-XXXX) — NO QR / signatures |
|  - Atomic PostgreSQL redemption (prevents cross-bus doubles)      |
|  - Separate liveness audit (`face_liveness_checks`)               |
|  - ByteTrack multi-person audit (`multi_person_boarding_events`)  |
|  - ESP32 LED/buzzer command queue (`esp32_commands`)              |
+------------------+-----------------------------+------------------+
                   |                             |
                   v                             v
      +-------------------------+   +--------------------------------+
      | PostgreSQL (Cloud SQL)  |   | Vector Search Abstraction      |
      | 32 tables incl. tickets |   | 1) Qdrant REST (HNSW cosine)   |
      | biometrics, liveness,   |   |    when QDRANT_URL is set      |
      | boarding, exits, audit  |   | 2) Built-in PG exact cosine    |
      +-------------------------+   |    fallback (`pg_cosine`)      |
                                    +--------------------------------+
                                                 ^
                                                 | (optional Docker stack)
                                    +--------------------------------+
                                    | Python FastAPI AI Service      |
                                    | python-ai-service/ (port 8000) |
                                    | - InsightFace SCRFD + ArcFace  |
                                    | - MiniFASNet ONNX wrapper      |
                                    | - Ultralytics YOLO + ByteTrack |
                                    | - qdrant-client (512-d HNSW)   |
                                    +--------------------------------+

BUS STAFF APP (/staff) <---- WS/HTTP ----> ESP32 Gateway (v2.0.0)
- Auto-Boarding Camera (multi-person)      - BLE ticket rx / Serial fallback
- ByteTrack temp IDs + dedup cooldown      - Green LED (GPIO 25) + double_chirp
- Separate RGB liveness heuristic          - Amber LED (GPIO 33) + triple_pulse
- Manual verify + Offline sync + Exit      - Red LED   (GPIO 26) + long_tone
                                           - Optional NEO-6M GPS (GPIO 16/17)
```

## Runtime Honesty Matrix

| Component | Live in This Workspace | Docker / Python Production Stack | Physical Hardware Required |
| --- | --- | --- | --- |
| Passenger booking, flexible route, 24h validity | YES (Cloud SQL PG) | YES (`docker-compose.yml`) | No |
| Face recognition embeddings | `@vladmandic/face-api` 128-d (local `/public/models/`) | InsightFace SCRFD + ArcFace 512-d (`python-ai-service/`) | No |
| Anti-spoofing / liveness (kept separate) | Multi-cue RGB heuristic (`src/lib/livenessEngine.ts`) | Silent-Face-Anti-Spoofing MiniFASNet ONNX wrapper (bring `.onnx` weights) | No |
| Multi-person tracking (~20 riders) | TS two-stage `ByteTracker` (`src/lib/byteTrack.ts`) | Ultralytics YOLO + ByteTrack (`tracker_service.py`) | No |
| Vector similarity search | Built-in PostgreSQL cosine (`pg_cosine`) + Qdrant REST proxy | Live `qdrant/qdrant` HNSW container | No |
| ESP32 LED / buzzer / BLE / NEO-6M GPS | In-app simulator + command queue API | Same API | ESP32 DevKit + LEDs + buzzer + NEO-6M |

## Third-Party Licensing Matrix

| Component | License | Production Note |
| --- | --- | --- |
| InsightFace source code | MIT | Free to use with attribution |
| InsightFace pretrained packs (`buffalo_l`, `antelopev2`) | **Non-commercial research only** | Obtain commercial license or substitute commercially licensed weights before public transit rollout |
| Silent-Face-Anti-Spoofing | Check upstream Apache/custom terms | Only root `test.py`/`train.py`/`README.md` were attached; `src/` & `.pth`/`.onnx` weights must be supplied externally |
| Ultralytics YOLO (`ultralytics`) | **AGPL-3.0** | Commercial license required for closed-source commercial deployment |
| Qdrant (`qdrant/qdrant` / `qdrant-client`) | Apache-2.0 | Commercial-friendly |
| ByteTrack (`ifzhang/ByteTrack`) | MIT | Commercial-friendly |
| `@vladmandic/face-api` | MIT | Local browser runtime used in live applet |

## ESP32 Wiring Diagram (v2.0.0)

| ESP32 Pin | Component | Behavior |
| --- | --- | --- |
| `GPIO 25` | Green LED (+ 220Ω resistor to GND) | `GREEN_APPROVE` (AUTO_APPROVED) |
| `GPIO 26` | Red LED (+ 220Ω resistor to GND) | `RED_REJECT` (REJECTED / NO_MATCH) |
| `GPIO 33` | Amber LED (+ 220Ω resistor to GND) | `AMBER_REVIEW` (LIVENESS_RETRY / AMBIGUOUS / MANUAL_REVIEW) |
| `GPIO 27` | Active/Passive Buzzer (+ to GPIO 27, - to GND) | `double_chirp` / `triple_pulse` / `long_tone` |
| `GPIO 16` (RX2) | NEO-6M GPS TX (optional) | NMEA serial GPS input |
| `GPIO 17` (TX2) | NEO-6M GPS RX (optional) | NMEA config output |

## New Turn 4 API Endpoints

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/passengers/register` | Public | Lightweight passenger profile + explicit biometric consent timestamp |
| `GET /api/passengers/:code/tickets` | Public-safe | Ticket history (never exposes photos or face embeddings) |
| `GET /api/vector/status` | Staff/Admin | Reports active vector backend (`qdrant` or `pg_cosine`), counts & dimensions |
| `POST /api/ai/identify-and-board` | Staff/Admin | Single-track 1:N vector search, separate liveness log, dynamic ticket check, atomic redemption & ESP32 command |
| `POST /api/ai/multi-frame-check` | Staff/Admin | Batch endpoint for up to 25 simultaneously detected riders |
| `GET /api/ai/events` | Staff/Admin | Recent multi-person boarding events, liveness checks, and ESP32 commands |
| `GET /api/devices/:deviceCode/commands` | Device Key or Staff | ESP32 polls pending LED/buzzer commands |
| `POST /api/devices/:deviceCode/ack` | Device Key or Staff | ESP32 acknowledges executed LED/buzzer state |

## Uploaded Repository Gap Report

- **Silent-Face-Anti-Spoofing**: Only root files (`README.md`, `README_EN.md`, `requirements.txt`, `test.py`, `train.py`, `.gitignore`) were attached. The `src/` package and `resources/anti_spoof_models/` pretrained weights were missing, and its legacy `requirements.txt` pins `torch==1.2.0` / `numpy==1.17.0` / `opencv==4.2.0.34` (incompatible with Python 3.11+).
- **InsightFace**: Only root `README.md`, `CODE_OF_CONDUCT.md`, `.gitignore` were attached (no `python-package/` or `.onnx` weights).
- **Qdrant**: Only Rust server root metadata (`Cargo.toml`, `README.md`, etc.) was attached; run Qdrant via Docker image `qdrant/qdrant:latest` in `docker-compose.yml`.
- **Ultralytics YOLO, ByteTrack, OpenCV, FastAPI, PostgreSQL, Arduino-ESP32**: Referenced by URLs only, not uploaded.

## Testing Status Matrix

| Category | Status | Notes |
| --- | --- | --- |
| Software unit tests (`npm test`) | Run in workspace | ByteTrack ~20 simultaneous riders, cosine search, ambiguity guard, separate liveness retry policy, flexible route, ticket validity, atomic logic |
| Python syntax checks (`py_compile`) | Run in workspace | Syntax verified via `/usr/bin/python3` (`pip3` not installed in container) |
| Simulated tests | In-app live | Route 378 OSRM GPS sim, ESP32 BLE/LED/buzzer command queue sim, browser RGB liveness heuristic |
| External Docker/ONNX/Qdrant runtime | Pending Docker host | Cannot execute `pip3`/`docker`/`cargo` inside this Node applet container |
| Physical hardware tests | Pending hardware bench | ESP32 DevKit flashing, LED/buzzer wiring, BLE GATT range, NEO-6M GPS lock |
