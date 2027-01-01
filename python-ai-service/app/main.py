"""
Smart Bus AI FastAPI Central AI Microservice.

Coordinates:
- InsightFace (SCRFD + 512-dim ArcFace)
- Silent-Face-Anti-Spoofing (MiniFASNet ONNX ensemble, kept separate from identity)
- Ultralytics YOLO + ByteTrack multi-person tracking
- Qdrant cosine HNSW vector similarity search + metadata filtering
- ESP32 LED/buzzer command hints (`GREEN_APPROVE`, `RED_REJECT`, `AMBER_REVIEW`)

Run via:
  uvicorn app.main:app --host 0.0.0.0 --port 8000
or via root `docker-compose.yml`.
"""

from __future__ import annotations

import base64
import time
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .antispoof_service import AntiSpoofService
from .config import settings
from .face_service import ArcFaceService
from .qdrant_service import QdrantFaceStore
from .tracker_service import MultiPersonTrackerService

app = FastAPI(
    title="Smart Bus AI Recognition & Anti-Spoofing Service",
    version="2.0.0",
    description="ArcFace + Silent-Face-Anti-Spoofing + YOLO + ByteTrack + Qdrant microservice.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.allowed_origins.split(",") if o.strip()],
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "X-AI-Key"],
)

qdrant_store = QdrantFaceStore()
arcface_service = ArcFaceService()
antispoof_service = AntiSpoofService()
tracker_service = MultiPersonTrackerService()


def verify_service_key(x_ai_key: Optional[str] = Header(default=None)) -> None:
    if settings.api_key and x_ai_key != settings.api_key:
        raise HTTPException(status_code=401, detail="Invalid or missing X-AI-Key header")


def _decode_base64_image(data_url_or_b64: str) -> Any:
    import cv2  # type: ignore
    import numpy as np  # type: ignore

    raw = data_url_or_b64.split(",", 1)[1] if "," in data_url_or_b64 else data_url_or_b64
    buf = base64.b64decode(raw)
    arr = np.frombuffer(buf, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="Unable to decode image payload")
    return img


class EnrollRequest(BaseModel):
    point_id: int
    ticket_code: str
    route_code: str = "378"
    flexible_route: bool = False
    status: str = "valid"
    expires_at_iso: str
    passenger_id: Optional[str] = None
    embedding: Optional[List[float]] = None
    image_base64: Optional[str] = None


class VerifyFaceRequest(BaseModel):
    bus_code: str
    route_code: str = "378"
    session_id: str = "default"
    track_id: int = 0
    attempt_number: int = Field(default=1, ge=1, le=10)
    embedding: Optional[List[float]] = None
    image_base64: Optional[str] = None
    liveness_override_score: Optional[float] = Field(default=None, ge=0.0, le=1.0)


class BatchBoardRequest(BaseModel):
    bus_code: str
    route_code: str = "378"
    session_id: str = "default"
    frame_base64: str


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "service": "smart-bus-ai-fastapi",
        "version": "2.0.0",
        "components": {
            "qdrant": qdrant_store.status(),
            "arcface": arcface_service.status(),
            "antispoof": antispoof_service.status(),
            "tracker": tracker_service.status(),
        },
        "policy": {
            "ticket_validity_hours": settings.ticket_validity_hours,
            "biometric_retention_hours": settings.biometric_retention_hours,
            "separate_liveness_check": True,
        },
    }


@app.get("/vector/status", dependencies=[Depends(verify_service_key)])
def vector_status() -> Dict[str, Any]:
    return qdrant_store.status()


@app.post("/enroll", dependencies=[Depends(verify_service_key)])
def enroll(req: EnrollRequest) -> Dict[str, Any]:
    vec = req.embedding
    if vec is None:
        if not req.image_base64:
            raise HTTPException(status_code=400, detail="Provide either embedding or image_base64")
        img = _decode_base64_image(req.image_base64)
        faces = arcface_service.detect_and_embed(img)
        if not faces:
            raise HTTPException(status_code=422, detail="No usable face detected in enrollment image")
        vec = faces[0]["embedding"]

    ok = qdrant_store.upsert_embedding(
        point_id=req.point_id,
        embedding=vec,
        ticket_code=req.ticket_code,
        route_code=req.route_code,
        status=req.status,
        expires_at_iso=req.expires_at_iso,
        flexible_route=req.flexible_route,
        passenger_id=req.passenger_id,
    )
    return {
        "ok": ok,
        "ticket_code": req.ticket_code,
        "embedding_dim": len(vec),
        "vector_backend": "qdrant" if ok else "unavailable",
    }


@app.delete("/vector/{point_id}", dependencies=[Depends(verify_service_key)])
def delete_vector(point_id: int) -> Dict[str, Any]:
    deleted = qdrant_store.delete_point(point_id)
    return {"ok": deleted, "point_id": point_id}


@app.post("/liveness", dependencies=[Depends(verify_service_key)])
def check_liveness(image_base64: str, attempt_number: int = 1) -> Dict[str, Any]:
    img = _decode_base64_image(image_base64)
    h, w = img.shape[:2]
    return antispoof_service.predict_liveness(img, (0.0, 0.0, float(w), float(h)), attempt_number=attempt_number)


@app.post("/verify-face", dependencies=[Depends(verify_service_key)])
def verify_face(req: VerifyFaceRequest) -> Dict[str, Any]:
    started = time.perf_counter()

    # Track-level deduplication prevents billing same rider across consecutive video frames
    dup_code = tracker_service.is_duplicate_approved(req.bus_code, req.session_id, req.track_id)
    if dup_code:
        return {
            "decision": "DUPLICATE_TRACK",
            "ticket_code": dup_code,
            "esp32_command": "GREEN_APPROVE",
            "led_color": "green",
            "buzzer_pattern": "silent",
            "reason": f"Track #{req.track_id} already approved recently on {dup_code}.",
        }

    embedding = req.embedding
    liveness: Dict[str, Any] = {
        "liveness_score": req.liveness_override_score,
        "passed": bool(req.liveness_override_score is not None and req.liveness_override_score >= settings.liveness_threshold),
        "classification": "UNCERTAIN",
        "model_version": "caller_supplied",
    }

    if req.image_base64:
        img = _decode_base64_image(req.image_base64)
        faces = arcface_service.detect_and_embed(img)
        if not faces:
            return {
                "decision": "NO_MATCH",
                "reason": "No face detected in boarding frame.",
                "esp32_command": "AMBER_REVIEW",
                "led_color": "amber",
                "buzzer_pattern": "triple_pulse",
            }
        top_face = max(faces, key=lambda f: f["bbox"][2] * f["bbox"][3])
        if embedding is None:
            embedding = top_face["embedding"]
        bx, by, bw, bh = top_face["bbox"]
        liveness = antispoof_service.predict_liveness(
            img, (bx, by, bw, bh), attempt_number=req.attempt_number
        )

    if not embedding:
        raise HTTPException(status_code=400, detail="Missing face embedding or image_base64")

    candidates = qdrant_store.search(embedding=embedding, route_code=req.route_code, only_valid=True, limit=3)
    id_status, top, id_reason = ArcFaceService.check_ambiguity(
        candidates,
        threshold=settings.face_cosine_threshold,
        margin=settings.face_ambiguity_margin,
    )

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)

    if id_status != "IDENTITY_MATCH" or top is None:
        return {
            "decision": "NO_MATCH" if id_status == "NO_MATCH" else id_status,
            "ticket_code": (top or {}).get("payload", {}).get("ticket_code"),
            "identity_similarity": (top or {}).get("score"),
            "liveness": liveness,
            "esp32_command": "RED_REJECT" if id_status == "NO_MATCH" else "AMBER_REVIEW",
            "led_color": "red" if id_status == "NO_MATCH" else "amber",
            "buzzer_pattern": "long_tone" if id_status == "NO_MATCH" else "triple_pulse",
            "search_ms": elapsed_ms,
            "reason": id_reason,
        }

    # Separate liveness check — NEVER permanently reject on a single failed check
    if not liveness.get("passed"):
        return {
            "decision": "LIVENESS_RETRY" if req.attempt_number <= 1 else "MANUAL_REVIEW",
            "ticket_code": top["payload"].get("ticket_code"),
            "identity_similarity": top["score"],
            "liveness": liveness,
            "esp32_command": "AMBER_REVIEW",
            "led_color": "amber",
            "buzzer_pattern": "triple_pulse",
            "search_ms": elapsed_ms,
            "reason": "Identity matched, but liveness did not pass. Allow retry or conductor manual verification.",
        }

    ticket_code = str(top["payload"].get("ticket_code", ""))
    tracker_service.mark_track_approved(req.bus_code, req.session_id, req.track_id, ticket_code)
    return {
        "decision": "AUTO_APPROVED",
        "ticket_code": ticket_code,
        "identity_similarity": top["score"],
        "liveness": liveness,
        "esp32_command": "GREEN_APPROVE",
        "led_color": "green",
        "buzzer_pattern": "double_chirp",
        "search_ms": elapsed_ms,
        "reason": f"Matched {ticket_code} ({top['score']:.3f}) with separate liveness passed.",
    }


@app.post("/batch-board", dependencies=[Depends(verify_service_key)])
def batch_board(req: BatchBoardRequest) -> Dict[str, Any]:
    """Multi-passenger boarding frame endpoint (~20 riders tracked with YOLO + ByteTrack)."""
    img = _decode_base64_image(req.frame_base64)
    tracks = tracker_service.track_people(img)
    return {
        "bus_code": req.bus_code,
        "session_id": req.session_id,
        "tracked_people": len(tracks),
        "tracks": tracks,
        "note": "Each confirmed ByteTrack temporary ID should be cropped and sent to /verify-face for ArcFace + separate MiniFASNet + Qdrant check.",
    }
