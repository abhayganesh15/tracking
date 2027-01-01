"""
Smart Bus AI — Python Onboard Edge Verification Service (Reference Implementation)

Designed to run on a CPU laptop or Raspberry Pi 4/5 connected to:
  1. An ESP32 Wi-Fi/BLE gateway (receives random ticket codes over BLE)
  2. A USB/CSI boarding camera (captures live boarding frame)
  3. The central Smart Bus backend (PostgreSQL + Express/FastAPI APIs)

This service maintains a TEMPORARY local SQLite cache of active onboard tickets
and automatically purges temporary face embeddings once a passenger exits and syncs.

NOTE: Real-world face matching accuracy depends on camera quality, lighting, and pose.
Thresholds must be calibrated on field data. Never accuse passengers automatically
based on a face mismatch or count discrepancy; always allow manual conductor review.
"""

from __future__ import annotations

import json
import math
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

DB_PATH = Path(os.getenv("EDGE_SQLITE_PATH", "./onboard_temp_cache.db"))
DEFAULT_THRESHOLD = float(os.getenv("FACE_DISTANCE_THRESHOLD", "0.55"))

app = FastAPI(title="Smart Bus Onboard Edge Verifier", version="1.0.0")


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS temp_tickets (
            ticket_code TEXT PRIMARY KEY,
            route_code TEXT NOT NULL,
            source_stop TEXT NOT NULL,
            destination_stop TEXT NOT NULL,
            status TEXT NOT NULL,
            use_policy TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            embedding_json TEXT,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS offline_queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL,
            ticket_code TEXT NOT NULL,
            stop_name TEXT,
            verification_result TEXT,
            distance REAL,
            similarity REAL,
            created_at TEXT NOT NULL,
            synced INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conn.commit()
    return conn


def euclidean_distance(a: List[float], b: List[float]) -> float:
    if not a or len(a) != len(b):
        return float("inf")
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)))


def distance_to_similarity(dist: float) -> float:
    if not math.isfinite(dist):
        return 0.0
    return round(max(0.0, min(1.0, 1.0 - dist / 1.2)), 3)


def compare_embeddings(
    booking_emb: Optional[List[float]],
    live_emb: Optional[List[float]],
    quality_score: float = 0.8,
    threshold: float = DEFAULT_THRESHOLD,
) -> dict:
    if not live_emb:
        return {"result": "FACE_NOT_DETECTED", "distance": None, "similarity": None}
    if quality_score < 0.35:
        return {"result": "LOW_IMAGE_QUALITY", "distance": None, "similarity": None}
    if not booking_emb:
        return {"result": "MANUAL_REVIEW_REQUIRED", "distance": None, "similarity": None}

    dist = euclidean_distance(booking_emb, live_emb)
    sim = distance_to_similarity(dist)
    if dist <= threshold:
        result = "VERIFIED"
    elif dist <= threshold + 0.10:
        result = "MANUAL_REVIEW_REQUIRED"
    else:
        result = "FACE_MISMATCH"
    return {"result": result, "distance": round(dist, 4), "similarity": sim}


class CacheTicketItem(BaseModel):
    ticket_code: str
    route_code: str = "378"
    source_stop: str
    destination_stop: str
    status: str = "valid"
    use_policy: str = "single_boarding"
    expires_at: str
    embedding: Optional[List[float]] = None


class VerifyRequest(BaseModel):
    ticket_code: str
    route_code: str = "378"
    live_embedding: Optional[List[float]] = None
    quality_score: float = Field(default=0.8, ge=0.0, le=1.0)
    threshold: float = Field(default=DEFAULT_THRESHOLD, ge=0.2, le=1.5)
    stop_name: str = ""


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "service": "python-onboard-edge-verifier"}


@app.post("/cache/sync")
def sync_cache(items: List[CacheTicketItem]) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        for item in items:
            conn.execute(
                """
                INSERT INTO temp_tickets
                  (ticket_code, route_code, source_stop, destination_stop, status, use_policy, expires_at, embedding_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(ticket_code) DO UPDATE SET
                  status = excluded.status,
                  expires_at = excluded.expires_at,
                  embedding_json = excluded.embedding_json,
                  updated_at = excluded.updated_at
                """,
                (
                    item.ticket_code.strip().upper(),
                    item.route_code,
                    item.source_stop,
                    item.destination_stop,
                    item.status,
                    item.use_policy,
                    item.expires_at,
                    json.dumps(item.embedding) if item.embedding else None,
                    now,
                ),
            )
        conn.commit()
    return {"cached": len(items)}


@app.post("/verify")
def verify_boarding(req: VerifyRequest) -> dict:
    code = req.ticket_code.strip().upper()
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM temp_tickets WHERE ticket_code = ?", (code,)).fetchone()
        if not row:
            return {"ok": False, "code": "TICKET_NOT_FOUND", "message": "Ticket not in local cache."}

        if row["route_code"] != req.route_code:
            return {"ok": False, "code": "ROUTE_MISMATCH", "message": f"Issued for route {row['route_code']}."}

        if row["status"] == "completed" or (row["status"] == "boarded" and row["use_policy"] != "reboarding_allowed"):
            return {"ok": False, "code": "TICKET_ALREADY_USED", "message": "Ticket already redeemed."}

        expires = datetime.fromisoformat(row["expires_at"].replace("Z", "+00:00"))
        if row["status"] != "boarded" and expires <= datetime.now(timezone.utc):
            return {"ok": False, "code": "TICKET_EXPIRED", "message": "Ticket validity window expired."}

        booking_emb = json.loads(row["embedding_json"]) if row["embedding_json"] else None
        comp = compare_embeddings(booking_emb, req.live_embedding, req.quality_score, req.threshold)

        conn.execute(
            """
            INSERT INTO offline_queue (action, ticket_code, stop_name, verification_result, distance, similarity, created_at)
            VALUES ('boarding', ?, ?, ?, ?, ?, ?)
            """,
            (code, req.stop_name, comp["result"], comp["distance"], comp["similarity"], datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
        return {"ok": comp["result"] == "VERIFIED", "code": comp["result"], **comp}


@app.post("/exit/{ticket_code}")
def confirm_exit(ticket_code: str, exit_stop: str = "") -> dict:
    """Marks passenger exited locally and purges temporary embedding immediately."""
    code = ticket_code.strip().upper()
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE temp_tickets SET status = 'completed', embedding_json = NULL WHERE ticket_code = ?",
            (code,),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Ticket not found in local onboard cache.")
        conn.execute(
            """
            INSERT INTO offline_queue (action, ticket_code, stop_name, verification_result, created_at)
            VALUES ('exit', ?, ?, 'COMPLETED', ?)
            """,
            (code, exit_stop, datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
    return {"ok": True, "ticket_code": code, "embedding_purged": True}
