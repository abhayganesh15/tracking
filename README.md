# Smart Bus AI — Ticketing, Face Verification & Passenger Monitoring System

An end-to-end transit ticketing and monitoring platform combining **two dedicated applications** connected to a shared PostgreSQL backend, alongside the original `yolov5-object-tracking` CCTV & ETM reconciliation console.

> **Important Note on Uploaded Projects:** The workspace prompt referenced uploading two projects (a Face Detection/Recognition app and a Bus Tracking app). Only the **BMTC Route 378 Bus Tracking HTML/JS files** were attached (preserved under `/public/assets/aistudio/`). No separate face-recognition project was attached, so **real local neural face detection, 68-point tiny landmarks, and 128-dim descriptor comparison** were implemented using `@vladmandic/face-api` with weights bundled in `/public/models/` (no external CDN calls).

---

## Applications

| Route | Application | Audience |
|---|---|---|
| `/` | **Smart Bus Hub** | Launcher for all applications |
| `/passenger` | **Passenger App** | Smartphone riders — Route 378 booking, face capture, unique ticket code (NO QR/signature), 24h countdown, live OpenStreetMap bus map |
| `/counter` | **Physical Booking Counter** | Non-smartphone riders — webcam photo capture, unique code generation, printable paper slip (`window.print()`) |
| `/staff` | **Bus Staff App** | Authenticated conductors/inspectors/admins — ESP32 BLE/Wi-Fi sim, manual ticket entry, live face verification, atomic boarding redemption, explicit exit confirmation, Route 378 live GPS & simulation, offline sync queue |
| `/admin` | **CCTV & Reconciliation Console** | Existing Turn 2 Smart Bus AI dashboard (door-line person detection, SORT tracking, ETM cash/UPI reconciliation, alerts, evidence, RBAC) |

Original Python files (`app.py`, `ob_detect.py`, `obj_det_and_trk.py`, `obj_det_and_trk_streamlit.py`, `sort.py`, `models/`, `utils/`, `data/`) are preserved untouched.

---

## Implementation Status Matrix

| Feature | Status | Notes |
|---|---|---|
| Passenger App (`/passenger`) | **Implemented** | Booking, photo capture, unique `SB-XXXX-XXXX` code, 24h countdown, live Route 378 map, copy/print |
| Physical Booking Counter (`/counter`) | **Implemented** | Non-smartphone walk-in booking + printable paper slip (no QR, no signature) |
| Bus Staff App (`/staff`) | **Implemented** | Firebase RBAC auth, lookup, live face comparison, atomic redemption, exit confirm, history |
| PostgreSQL Backend (28 tables) | **Implemented** | Cloud SQL PostgreSQL (`asia-south1`) via Drizzle ORM; isolated `ticket_biometrics` table |
| Face Detection & Embedding Matching | **Implemented** | Local `@vladmandic/face-api` models (6.5 MB in `/public/models/`); configurable Euclidean threshold |
| Route 378 Map & Simulation | **Implemented** | All 16 stops Kengeri TTMC → Electronic City; Leaflet + OpenStreetMap; OSRM road geometry with straight-line fallback; 4×/10×/22× simulation & live phone GPS |
| Offline Queue & Conflict Sync | **Implemented** | `localStorage` authorized cache + boarding/exit queue + server conflict detection on reconnect |
| ESP32 BLE/Wi-Fi Communication | **Simulated in-app + Firmware provided** | In-app simulator exercises `/api/devices/ticket-event`; flashable Arduino sketch in `esp32/smart_bus_gateway/smart_bus_gateway.ino` |
| Onboard Python Edge Verifier | **Reference implementation provided** | FastAPI + SQLite + OpenCV companion in `python-edge/onboard_face_verifier.py` |
| Hardware GPS (NEO-6M) | **Physical hardware required** | Standard ESP32 has no built-in GPS; use phone GPS or wire external NEO-6M |
| OSRM Road Geometry | **External demo service** | Public demo routers are for testing only; falls back to straight-line stop segments offline |

---

## Strict Design & Policy Guardrails

- **No QR codes** and **no digital signatures** anywhere. Ticket codes are random lookup identifiers validated against the backend database.
- **24-hour configurable validity** from issue/activation time; already-boarded journeys stay valid even if the 24h window passes mid-trip.
- **Atomic redemption** via conditional PostgreSQL `UPDATE` prevents cross-bus duplicate use when online. Offline mode transparently warns that global duplicate prevention requires reconnecting.
- **Explicit exit confirmation** required by the conductor; passengers are never auto-exited at their stop. Exit triggers immediate biometric purge of booking photo & embedding.
- **Non-accusatory alerts**: face mismatches, borderline scores, or camera count discrepancies trigger manual conductor review rather than automatic fare-evasion accusations.

---

## Local Development

```bash
npm install
npm run test       # Run policy, face-matching, Route 378, SORT & reconciliation unit tests
npm run lint       # TypeScript checks (client + server)
npm run build      # Build production bundle
```

For full API documentation, ESP32 + NEO-6M wiring, and retention rules, see [`docs/HARDWARE_AND_API.md`](docs/HARDWARE_AND_API.md).
