"""
InsightFace SCRFD + ArcFace 512-dim face detection, alignment & embedding wrapper.

LICENSING NOTICE:
- InsightFace source code is MIT-licensed.
- Pretrained model packs (e.g. `buffalo_l`, `antelopev2`) are restricted to
  NON-COMMERCIAL research purposes unless commercially licensed.
  Confirm licensing before production transit deployment.
"""

from __future__ import annotations

import logging
import math
from typing import Any, Dict, List, Optional, Tuple

from .config import settings

logger = logging.getLogger(__name__)


def cosine_similarity(a: List[float], b: List[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-12 or nb <= 1e-12:
        return 0.0
    return float(dot / (na * nb))


class ArcFaceService:
    def __init__(
        self,
        model_pack: str = settings.insightface_model_pack,
        det_size: int = settings.insightface_det_size,
        min_face_size_px: int = settings.min_face_size_px,
    ) -> None:
        self.model_pack = model_pack
        self.det_size = det_size
        self.min_face_size_px = min_face_size_px
        self._app: Any = None
        self.available: bool = False
        self.error: Optional[str] = None
        self._try_load()

    def _try_load(self) -> None:
        try:
            from insightface.app import FaceAnalysis  # type: ignore

            app = FaceAnalysis(
                name=self.model_pack,
                providers=["CPUExecutionProvider"],
            )
            app.prepare(ctx_id=-1, det_size=(self.det_size, self.det_size))
            self._app = app
            self.available = True
            self.error = None
        except Exception as exc:
            self.available = False
            self.error = (
                f"InsightFace ({self.model_pack}) not loaded in this runtime "
                f"({type(exc).__name__}): {exc}"
            )
            logger.warning(self.error)

    def status(self) -> Dict[str, Any]:
        return {
            "available": self.available,
            "model_pack": self.model_pack,
            "embedding_dim": settings.embedding_dim,
            "det_size": self.det_size,
            "license_note": "Code MIT; pretrained buffalo_l weights are non-commercial research only.",
            "error": self.error,
        }

    def detect_and_embed(self, bgr_image: Any) -> List[Dict[str, Any]]:
        """
        Detects and extracts normalized 512-dim ArcFace embeddings for all faces in a BGR image.
        Handles expression variations (smiling/neutral) via ArcFace angular-margin embeddings.
        """
        if not self.available or self._app is None:
            raise RuntimeError(self.error or "InsightFace model is not available.")

        faces = self._app.get(bgr_image)
        results: List[Dict[str, Any]] = []
        for f in faces:
            x1, y1, x2, y2 = [float(v) for v in f.bbox]
            w = max(0.0, x2 - x1)
            h = max(0.0, y2 - y1)
            if min(w, h) < self.min_face_size_px:
                continue
            emb = f.normed_embedding
            vec = [float(x) for x in emb.tolist()] if emb is not None else []
            results.append(
                {
                    "bbox": [x1, y1, w, h],
                    "det_score": float(getattr(f, "det_score", 0.0)),
                    "embedding": vec,
                    "embedding_dim": len(vec),
                    "pose": getattr(f, "pose", None).tolist() if getattr(f, "pose", None) is not None else None,
                }
            )
        return results

    @staticmethod
    def check_ambiguity(
        candidates: List[Dict[str, Any]],
        threshold: float = settings.face_cosine_threshold,
        margin: float = settings.face_ambiguity_margin,
    ) -> Tuple[str, Optional[Dict[str, Any]], str]:
        """Returns (status, top_candidate, reason) guarding against close top-1 / top-2 ambiguity."""
        if not candidates:
            return "NO_MATCH", None, "No matching active ticket holder found."
        top = candidates[0]
        top_score = float(top.get("score", 0.0))
        if top_score < threshold - 0.10:
            return "NO_MATCH", top, f"Top similarity {top_score:.3f} below floor."
        if top_score < threshold:
            return "MANUAL_REVIEW", top, f"Borderline similarity {top_score:.3f} < {threshold:.2f}."
        if len(candidates) >= 2:
            second_score = float(candidates[1].get("score", 0.0))
            if top_score - second_score < margin:
                return (
                    "AMBIGUOUS_MATCH",
                    top,
                    f"Ambiguous candidates ({top_score:.3f} vs {second_score:.3f}, margin < {margin:.2f}).",
                )
        return "IDENTITY_MATCH", top, f"Matched with cosine similarity {top_score:.3f}."
