"""
Qdrant vector database client wrapper (Apache-2.0).

Stores normalized 512-dim ArcFace embeddings (or 128-dim fallback vectors) with
HNSW cosine distance and metadata payload indexes for fast route/validity/status filtering.
"""

from __future__ import annotations

import logging
import math
from typing import Any, Dict, List, Optional

from .config import settings

logger = logging.getLogger(__name__)


def _l2_normalize(vec: List[float]) -> List[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-12:
        return list(vec)
    return [float(v / norm) for v in vec]


def _norm_route(route_code: str) -> str:
    return route_code.strip().upper().removeprefix("RT_").removeprefix("RT-")


class QdrantFaceStore:
    def __init__(
        self,
        url: str = settings.qdrant_url,
        api_key: str = settings.qdrant_api_key,
        collection_name: str = settings.qdrant_collection,
        embedding_dim: int = settings.embedding_dim,
    ) -> None:
        self.url = url.rstrip("/")
        self.api_key = api_key or None
        self.collection_name = collection_name
        self.embedding_dim = embedding_dim
        self._client: Any = None
        self.available: bool = False
        self.error: Optional[str] = None
        self._try_connect()

    def _try_connect(self) -> None:
        try:
            from qdrant_client import QdrantClient  # type: ignore

            self._client = QdrantClient(url=self.url, api_key=self.api_key, timeout=5.0)
            self._client.get_collections()
            self.available = True
            self.error = None
            self.ensure_collection()
        except Exception as exc:
            self.available = False
            self.error = f"Qdrant unavailable ({type(exc).__name__}): {exc}"
            logger.warning(self.error)

    def ensure_collection(self) -> None:
        if not self._client:
            return
        from qdrant_client.models import Distance, HnswConfigDiff, PayloadSchemaType, VectorParams  # type: ignore

        existing = [c.name for c in self._client.get_collections().collections]
        if self.collection_name not in existing:
            self._client.create_collection(
                collection_name=self.collection_name,
                vectors_config=VectorParams(size=self.embedding_dim, distance=Distance.COSINE),
                hnsw_config=HnswConfigDiff(m=16, ef_construct=128),
            )
            # Metadata indexes for route-aware filtering during ~20-person boarding bursts
            for field in ("ticket_code", "route_code", "status"):
                self._client.create_payload_index(
                    collection_name=self.collection_name,
                    field_name=field,
                    field_schema=PayloadSchemaType.KEYWORD,
                )
            self._client.create_payload_index(
                collection_name=self.collection_name,
                field_name="flexible_route",
                field_schema=PayloadSchemaType.BOOL,
            )

    def status(self) -> Dict[str, Any]:
        points_count = 0
        if self.available and self._client:
            try:
                info = self._client.get_collection(self.collection_name)
                points_count = int(info.points_count or 0)
            except Exception as exc:
                self.error = str(exc)
        return {
            "available": self.available,
            "url": self.url,
            "collection": self.collection_name,
            "embedding_dim": self.embedding_dim,
            "points_count": points_count,
            "error": self.error,
        }

    def upsert_embedding(
        self,
        point_id: int,
        embedding: List[float],
        ticket_code: str,
        route_code: str,
        status: str,
        expires_at_iso: str,
        flexible_route: bool = False,
        passenger_id: Optional[str] = None,
    ) -> bool:
        if not self.available or not self._client:
            return False
        from qdrant_client.models import PointStruct  # type: ignore

        if len(embedding) != self.embedding_dim:
            raise ValueError(f"Expected {self.embedding_dim}-dim vector, got {len(embedding)}")

        self._client.upsert(
            collection_name=self.collection_name,
            points=[
                PointStruct(
                    id=int(point_id),
                    vector=_l2_normalize(embedding),
                    payload={
                        "ticket_code": ticket_code,
                        "route_code": _norm_route(route_code),
                        "flexible_route": bool(flexible_route),
                        "status": status,
                        "expires_at": expires_at_iso,
                        "passenger_id": passenger_id,
                    },
                )
            ],
            wait=True,
        )
        return True

    def search(
        self,
        embedding: List[float],
        route_code: Optional[str] = None,
        only_valid: bool = True,
        limit: int = 3,
    ) -> List[Dict[str, Any]]:
        if not self.available or not self._client:
            return []
        from qdrant_client.models import FieldCondition, Filter, MatchValue  # type: ignore

        must_conditions: List[Any] = []
        if only_valid:
            must_conditions.append(FieldCondition(key="status", match=MatchValue(value="valid")))
        if route_code:
            must_conditions.append(
                Filter(
                    should=[
                        FieldCondition(key="route_code", match=MatchValue(value=_norm_route(route_code))),
                        FieldCondition(key="flexible_route", match=MatchValue(value=True)),
                    ]
                )
            )

        q_filter = Filter(must=must_conditions) if must_conditions else None
        hits = self._client.search(
            collection_name=self.collection_name,
            query_vector=_l2_normalize(embedding),
            query_filter=q_filter,
            limit=limit,
            with_payload=True,
        )
        return [
            {
                "id": h.id,
                "score": float(h.score),
                "payload": dict(h.payload or {}),
            }
            for h in hits
        ]

    def delete_point(self, point_id: int) -> bool:
        if not self.available or not self._client:
            return False
        from qdrant_client.models import PointIdsList  # type: ignore

        self._client.delete(
            collection_name=self.collection_name,
            points_selector=PointIdsList(points=[int(point_id)]),
            wait=True,
        )
        return True
