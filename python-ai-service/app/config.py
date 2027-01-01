"""Configuration for the Smart Bus AI FastAPI Service."""

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    # FastAPI server
    service_host: str = os.getenv("AI_SERVICE_HOST", "0.0.0.0")
    service_port: int = int(os.getenv("AI_SERVICE_PORT", "8000"))
    allowed_origins: str = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000")
    api_key: str = os.getenv("AI_SERVICE_API_KEY", "")

    # InsightFace / ArcFace (SCRFD detector + 512-dim ArcFace recognizer)
    # NOTE: InsightFace source code is MIT; pretrained packs like `buffalo_l` are non-commercial research only.
    insightface_model_pack: str = os.getenv("INSIGHTFACE_MODEL_PACK", "buffalo_l")
    insightface_det_size: int = int(os.getenv("INSIGHTFACE_DET_SIZE", "640"))
    embedding_dim: int = int(os.getenv("EMBEDDING_DIM", "512"))
    face_cosine_threshold: float = float(os.getenv("FACE_COSINE_THRESHOLD", "0.45"))
    face_ambiguity_margin: float = float(os.getenv("FACE_AMBIGUITY_MARGIN", "0.05"))
    min_face_size_px: int = int(os.getenv("MIN_FACE_SIZE_PX", "40"))

    # Silent-Face-Anti-Spoofing (MiniFASNet multi-scale patch classifier)
    fas_model_dir: str = os.getenv("FAS_MODEL_DIR", "./resources/anti_spoof_models")
    liveness_threshold: float = float(os.getenv("LIVENESS_THRESHOLD", "0.55"))

    # Ultralytics YOLO + ByteTrack (AGPL-3.0 unless commercial license acquired)
    yolo_model_path: str = os.getenv("YOLO_MODEL_PATH", "yolov8n.pt")
    yolo_conf_threshold: float = float(os.getenv("YOLO_CONF_THRESHOLD", "0.35"))
    track_dedup_cooldown_s: int = int(os.getenv("TRACK_DEDUP_COOLDOWN_S", "30"))

    # Qdrant Vector Database (Apache-2.0)
    qdrant_url: str = os.getenv("QDRANT_URL", "http://qdrant:6333")
    qdrant_api_key: str = os.getenv("QDRANT_API_KEY", "")
    qdrant_collection: str = os.getenv("QDRANT_COLLECTION", "smart_bus_faces")

    # PostgreSQL (optional direct connection for standalone deployment)
    postgres_dsn: str = os.getenv("DATABASE_URL", "")

    # Policy
    ticket_validity_hours: int = int(os.getenv("TICKET_VALIDITY_HOURS", "24"))
    biometric_retention_hours: int = int(os.getenv("BIOMETRIC_RETENTION_HOURS", "48"))


settings = Settings()
