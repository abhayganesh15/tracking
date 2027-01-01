"""
Ultralytics YOLO person detection + ByteTrack multi-person tracker wrapper.

LICENSING NOTICE:
- Ultralytics YOLOv8/v11 packages are licensed under AGPL-3.0 (commercial license required
  for closed-source commercial deployment without AGPL compliance).
- ByteTrack tracking IDs are TEMPORARY session IDs to deduplicate ~20 simultaneous
  boarding riders across consecutive video frames and MUST NOT be used as permanent identities.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, List, Optional

from .config import settings

logger = logging.getLogger(__name__)


class MultiPersonTrackerService:
    def __init__(
        self,
        model_path: str = settings.yolo_model_path,
        conf_threshold: float = settings.yolo_conf_threshold,
        dedup_cooldown_s: int = settings.track_dedup_cooldown_s,
    ) -> None:
        self.model_path = model_path
        self.conf_threshold = conf_threshold
        self.dedup_cooldown_s = dedup_cooldown_s
        self._model: Any = None
        self.available: bool = False
        self.error: Optional[str] = None
        # Maps (bus_code, session_id, track_id) -> {"ticket_code": str, "approved_at": float}
        self._approved_tracks: Dict[str, Dict[str, Any]] = {}
        self._try_load()

    def _try_load(self) -> None:
        try:
            from ultralytics import YOLO  # type: ignore

            self._model = YOLO(self.model_path)
            self.available = True
            self.error = None
        except Exception as exc:
            self.available = False
            self.error = f"Ultralytics YOLO unavailable ({type(exc).__name__}): {exc}"
            logger.warning(self.error)

    def status(self) -> Dict[str, Any]:
        return {
            "available": self.available,
            "model_path": self.model_path,
            "tracker": "bytetrack.yaml",
            "license_note": "Ultralytics YOLO is AGPL-3.0; verify licensing for commercial deployments.",
            "error": self.error,
        }

    def track_people(self, bgr_frame: Any) -> List[Dict[str, Any]]:
        """Runs YOLO person detection (COCO class 0) with Ultralytics built-in ByteTrack."""
        if not self.available or self._model is None:
            raise RuntimeError(self.error or "YOLO/ByteTrack model is not available.")

        results = self._model.track(
            source=bgr_frame,
            classes=[0],
            conf=self.conf_threshold,
            tracker="bytetrack.yaml",
            persist=True,
            verbose=False,
        )

        tracks: List[Dict[str, Any]] = []
        if not results:
            return tracks

        boxes = results[0].boxes
        if boxes is None:
            return tracks

        for box in boxes:
            xyxy = box.xyxy[0].tolist()
            x1, y1, x2, y2 = xyxy
            tid = int(box.id[0].item()) if box.id is not None else -1
            conf = float(box.conf[0].item()) if box.conf is not None else 0.0
            tracks.append(
                {
                    "track_id": tid,
                    "bbox": [float(x1), float(y1), float(max(0.0, x2 - x1)), float(max(0.0, y2 - y1))],
                    "confidence": round(conf, 4),
                }
            )
        return tracks

    def is_duplicate_approved(self, bus_code: str, session_id: str, track_id: int) -> Optional[str]:
        key = f"{bus_code}::{session_id}::{track_id}"
        entry = self._approved_tracks.get(key)
        if not entry:
            return None
        if time.time() - float(entry["approved_at"]) < self.dedup_cooldown_s:
            return str(entry.get("ticket_code", ""))
        self._approved_tracks.pop(key, None)
        return None

    def mark_track_approved(self, bus_code: str, session_id: str, track_id: int, ticket_code: str) -> None:
        key = f"{bus_code}::{session_id}::{track_id}"
        self._approved_tracks[key] = {"ticket_code": ticket_code, "approved_at": time.time()}
