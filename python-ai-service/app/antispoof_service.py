"""
Silent-Face-Anti-Spoofing (MiniFASNet) multi-scale patch wrapper.

COMPATIBILITY & HONESTY NOTE:
- The uploaded Silent-Face-Anti-Spoofing root files (`test.py`, `train.py`, `README.md`)
  did NOT include the `src/` package (`anti_spoof_predict.py`, `generate_patches.py`) or
  pretrained MiniFASNet weights (`resources/anti_spoof_models/`).
- Its legacy `requirements.txt` pins torch==1.2.0 / numpy==1.17.0 / opencv==4.2.0.34,
  which are incompatible with Python 3.11+.
- This module reproduces the multi-scale square/aspect-ratio crop math from the uploaded
  `test.py` and runs MiniFASNet ONNX models if supplied in `FAS_MODEL_DIR`. When weights
  are absent, it honestly reports `status = "unavailable"` instead of faking a live pass.
- Liveness results are ALWAYS kept strictly separate from face identity similarity scores.
  Never permanently reject a passenger based on a single failed liveness check.
"""

from __future__ import annotations

import logging
import os
import re
from typing import Any, Dict, List, Optional, Tuple

from .config import settings

logger = logging.getLogger(__name__)


def parse_model_name(model_name: str) -> Tuple[int, int, str, Optional[float]]:
    """Parses scale, H, W, and type from Silent-Face-Anti-Spoofing filenames (e.g. `2.7_80x80_MiniFASNetV2.onnx`)."""
    info = model_name.split("_")
    h_input, w_input = [int(x) for x in info[1].split("x")]
    model_type = re.sub(r"\.(pth|onnx)$", "", info[2])
    scale = None if info[0] == "org" else float(info[0])
    return h_input, w_input, model_type, scale


def get_scaled_bbox(
    src_w: int,
    src_h: int,
    bbox_xywh: Tuple[float, float, float, float],
    scale: float,
) -> Tuple[int, int, int, int]:
    """Reproduces Silent-Face-Anti-Spoofing CropImage._get_new_box clamping logic."""
    x, y, box_w, box_h = bbox_xywh
    scale = min((src_h - 1) / max(1.0, box_h), min((src_w - 1) / max(1.0, box_w), scale))
    new_w = box_w * scale
    new_h = box_h * scale
    cx = box_w / 2.0 + x
    cy = box_h / 2.0 + y

    left = max(0, int(cx - new_w / 2.0))
    top = max(0, int(cy - new_h / 2.0))
    right = min(src_w - 1, int(cx + new_w / 2.0))
    bottom = min(src_h - 1, int(cy + new_h / 2.0))
    return left, top, right, bottom


class AntiSpoofService:
    def __init__(
        self,
        model_dir: str = settings.fas_model_dir,
        threshold: float = settings.liveness_threshold,
    ) -> None:
        self.model_dir = model_dir
        self.threshold = threshold
        self.sessions: List[Dict[str, Any]] = []
        self.available: bool = False
        self.error: Optional[str] = None
        self._try_load()

    def _try_load(self) -> None:
        if not os.path.isdir(self.model_dir):
            self.available = False
            self.error = (
                f"FAS_MODEL_DIR '{self.model_dir}' not found. "
                "Supply MiniFASNet ONNX models (e.g. 2.7_80x80_MiniFASNetV2.onnx) for neural anti-spoofing."
            )
            return

        onnx_files = sorted(f for f in os.listdir(self.model_dir) if f.endswith(".onnx"))
        if not onnx_files:
            self.available = False
            self.error = f"No .onnx MiniFASNet models found in '{self.model_dir}'."
            return

        try:
            import onnxruntime as ort  # type: ignore

            for fname in onnx_files:
                h_in, w_in, m_type, scale = parse_model_name(fname)
                sess = ort.InferenceSession(
                    os.path.join(self.model_dir, fname),
                    providers=["CPUExecutionProvider"],
                )
                self.sessions.append(
                    {
                        "name": fname,
                        "session": sess,
                        "input_name": sess.get_inputs()[0].name,
                        "h": h_in,
                        "w": w_in,
                        "scale": scale or 1.0,
                        "type": m_type,
                    }
                )
            self.available = bool(self.sessions)
            self.error = None
        except Exception as exc:
            self.available = False
            self.error = f"Could not load ONNX anti-spoof runtime ({type(exc).__name__}): {exc}"
            logger.warning(self.error)

    def status(self) -> Dict[str, Any]:
        return {
            "available": self.available,
            "model_dir": self.model_dir,
            "loaded_models": [s["name"] for s in self.sessions],
            "threshold": self.threshold,
            "warning": "No anti-spoofing model is 100% accurate. Never permanently reject on one failed check.",
            "error": self.error,
        }

    def predict_liveness(
        self,
        bgr_image: Any,
        bbox_xywh: Tuple[float, float, float, float],
        attempt_number: int = 1,
    ) -> Dict[str, Any]:
        """Runs multi-scale MiniFASNet ensemble inference and returns a separate liveness verdict."""
        if not self.available:
            return {
                "liveness_score": None,
                "passed": False,
                "classification": "UNCERTAIN",
                "model_version": "minifasnet_onnx_unavailable",
                "attempt_number": attempt_number,
                "recommended_action": "RETRY_OR_MANUAL_REVIEW",
                "message": self.error or "MiniFASNet ONNX weights unavailable.",
            }

        import cv2  # type: ignore
        import numpy as np  # type: ignore

        src_h, src_w = bgr_image.shape[:2]
        probs_live: List[float] = []

        for entry in self.sessions:
            l, t, r, b = get_scaled_bbox(src_w, src_h, bbox_xywh, entry["scale"])
            crop = bgr_image[t : b + 1, l : r + 1]
            if crop.size == 0:
                continue
            resized = cv2.resize(crop, (entry["w"], entry["h"]))
            tensor = np.transpose(resized.astype(np.float32), (2, 0, 1))[None, ...]
            logits = entry["session"].run(None, {entry["input_name"]: tensor})[0][0]
            # Softmax — class index 1 is "real/live" in Silent-Face-Anti-Spoofing
            exps = np.exp(logits - np.max(logits))
            probs = exps / np.sum(exps)
            probs_live.append(float(probs[1]) if len(probs) > 1 else float(probs[0]))

        if not probs_live:
            return {
                "liveness_score": 0.0,
                "passed": False,
                "classification": "UNCERTAIN",
                "model_version": "minifasnet_onnx_v1",
                "attempt_number": attempt_number,
                "recommended_action": "RETRY_OR_MANUAL_REVIEW",
                "message": "Invalid face crop for anti-spoofing.",
            }

        avg_live = sum(probs_live) / len(probs_live)
        passed = avg_live >= self.threshold
        return {
            "liveness_score": round(avg_live, 4),
            "passed": passed,
            "classification": "LIVE" if passed else ("SUSPECT_SPOOF" if avg_live < 0.35 else "UNCERTAIN"),
            "model_version": "minifasnet_onnx_ensemble",
            "attempt_number": attempt_number,
            "recommended_action": "PROCEED" if passed else ("RETRY" if attempt_number <= 1 else "MANUAL_REVIEW"),
            "message": (
                "Multi-scale MiniFASNet liveness passed."
                if passed
                else "Liveness uncertain/low. Allow retry or conductor manual verification — do not permanently reject."
            ),
        }
