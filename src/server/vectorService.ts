/**
 * Unified Vector Similarity Service supporting:
 *  1) External Qdrant REST API (`QDRANT_URL` configured) with cosine HNSW + payload filtering.
 *  2) Built-in PostgreSQL exact cosine-similarity search fallback (`pg_cosine`) over active,
 *     non-purged `ticket_biometrics` records — runs live in this Node container with zero extra daemons.
 *
 * Notice: Stores embeddings and non-PII lookup metadata only (route_code, ticket_code, status, expires_at).
 */

import { eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { smartTickets, ticketBiometrics } from '../db/schema.ts';
import { cosineSimilarity, euclideanDistance, normalizeVector } from '../lib/ticketPolicy.ts';

export interface VectorSearchCandidate {
  ticketCode: string;
  passengerLabel: string;
  routeCode: string;
  flexibleRoute: boolean;
  status: string;
  usePolicy: string;
  boardingLimit: number;
  boardingCount: number;
  expiresAt: string;
  redeemedBusCode: string | null;
  similarity: number; // cosine similarity (-1..1, normalized 0..1 for matching)
  distance: number; // Euclidean distance on matching dimension
  dim: number;
  vectorBackend: 'qdrant' | 'pg_cosine';
}

export interface VectorIndexStatus {
  backend: 'qdrant' | 'pg_cosine';
  qdrantConfigured: boolean;
  qdrantReachable: boolean;
  collection: string;
  activeVectors: number;
  purgedVectors: number;
  dimensionsPresent: number[];
  hnswReady: boolean;
  note: string;
}

const QDRANT_URL = (process.env.QDRANT_URL || '').trim().replace(/\/+$/, '');
const QDRANT_API_KEY = (process.env.QDRANT_API_KEY || '').trim();
const QDRANT_COLLECTION = (process.env.QDRANT_COLLECTION || 'smart_bus_faces').trim();

function qdrantHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (QDRANT_API_KEY) h['api-key'] = QDRANT_API_KEY;
  return h;
}

function normRoute(r: string): string {
  return r.toUpperCase().replace(/^RT[_-]/, '').replace(/\s*\(.*\)\s*$/, '').trim();
}

export async function getVectorIndexStatus(): Promise<VectorIndexStatus> {
  const allBio = await db
    .select({
      embeddingJson: ticketBiometrics.embeddingJson,
      embeddingDim: ticketBiometrics.embeddingDim,
      purgedAt: ticketBiometrics.purgedAt,
      faceDetected: ticketBiometrics.faceDetected,
    })
    .from(ticketBiometrics);

  let activeVectors = 0;
  let purgedVectors = 0;
  const dims = new Set<number>();

  for (const row of allBio) {
    if (row.purgedAt) {
      purgedVectors += 1;
    } else if (row.embeddingJson && row.faceDetected) {
      activeVectors += 1;
      dims.add(row.embeddingDim || 128);
    }
  }

  let qdrantReachable = false;
  if (QDRANT_URL) {
    try {
      const resp = await fetch(`${QDRANT_URL}/collections/${encodeURIComponent(QDRANT_COLLECTION)}`, {
        headers: qdrantHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      qdrantReachable = resp.ok;
    } catch {
      qdrantReachable = false;
    }
  }

  const useQdrant = Boolean(QDRANT_URL && qdrantReachable);
  return {
    backend: useQdrant ? 'qdrant' : 'pg_cosine',
    qdrantConfigured: Boolean(QDRANT_URL),
    qdrantReachable,
    collection: QDRANT_COLLECTION,
    activeVectors,
    purgedVectors,
    dimensionsPresent: Array.from(dims).sort((a, b) => a - b),
    hnswReady: useQdrant,
    note: useQdrant
      ? `Connected to live Qdrant collection "${QDRANT_COLLECTION}" (HNSW cosine).`
      : QDRANT_URL
        ? 'QDRANT_URL is set but unreachable; automatically using PostgreSQL exact cosine fallback.'
        : 'Running built-in PostgreSQL exact cosine vector search (`pg_cosine`). Set QDRANT_URL or run docker-compose.yml for Qdrant HNSW.',
  };
}

/** Upserts a face embedding to Qdrant when configured; returns backend metadata for PostgreSQL */
export async function upsertFaceVector(params: {
  ticketId: number;
  ticketCode: string;
  routeCode: string;
  flexibleRoute: boolean;
  status: string;
  expiresAt: Date;
  embedding: number[];
}): Promise<{ vectorId: string; vectorBackend: 'qdrant' | 'pg_cosine'; embeddingDim: number }> {
  const normalized = normalizeVector(params.embedding);
  const vectorId = `tk_${params.ticketId}`;

  if (!QDRANT_URL) {
    return { vectorId, vectorBackend: 'pg_cosine', embeddingDim: normalized.length };
  }

  try {
    // Ensure collection exists
    const colUrl = `${QDRANT_URL}/collections/${encodeURIComponent(QDRANT_COLLECTION)}`;
    const check = await fetch(colUrl, { headers: qdrantHeaders(), signal: AbortSignal.timeout(2000) });
    if (check.status === 404) {
      await fetch(colUrl, {
        method: 'PUT',
        headers: qdrantHeaders(),
        body: JSON.stringify({
          vectors: { size: normalized.length, distance: 'Cosine' },
          hnsw_config: { m: 16, ef_construct: 100 },
        }),
        signal: AbortSignal.timeout(3000),
      });
    }

    const upsertResp = await fetch(`${colUrl}/points?wait=true`, {
      method: 'PUT',
      headers: qdrantHeaders(),
      body: JSON.stringify({
        points: [
          {
            id: params.ticketId,
            vector: normalized,
            payload: {
              ticket_code: params.ticketCode,
              route_code: normRoute(params.routeCode),
              flexible_route: params.flexibleRoute,
              status: params.status,
              expires_at: params.expiresAt.toISOString(),
            },
          },
        ],
      }),
      signal: AbortSignal.timeout(3000),
    });

    if (upsertResp.ok) {
      return { vectorId: String(params.ticketId), vectorBackend: 'qdrant', embeddingDim: normalized.length };
    }
  } catch {
    // Fallback cleanly to pg_cosine
  }
  return { vectorId, vectorBackend: 'pg_cosine', embeddingDim: normalized.length };
}

/** Deletes a face vector from Qdrant on exit/retention purge (non-throwing) */
export async function deleteFaceVector(ticketId: number): Promise<void> {
  if (!QDRANT_URL) return;
  try {
    await fetch(
      `${QDRANT_URL}/collections/${encodeURIComponent(QDRANT_COLLECTION)}/points/delete?wait=true`,
      {
        method: 'POST',
        headers: qdrantHeaders(),
        body: JSON.stringify({ points: [ticketId] }),
        signal: AbortSignal.timeout(2000),
      },
    );
  } catch {
    // Non-fatal; PostgreSQL row purge is authoritative
  }
}

/** Pure cosine-search ranking helper (also directly unit-tested in Node tests) */
export function rankVectorCandidates(
  queryEmbedding: number[],
  corpus: Array<{
    ticketCode: string;
    passengerLabel: string;
    routeCode: string;
    flexibleRoute: boolean;
    status: string;
    usePolicy: string;
    boardingLimit: number;
    boardingCount: number;
    expiresAt: string;
    redeemedBusCode: string | null;
    embedding: number[];
    vectorBackend?: 'qdrant' | 'pg_cosine';
  }>,
  options?: {
    routeCodeFilter?: string;
    includeExpired?: boolean;
    topK?: number;
    now?: Date;
  },
): VectorSearchCandidate[] {
  const topK = options?.topK ?? 5;
  const nowMs = (options?.now ?? new Date()).getTime();
  const qNorm = normalizeVector(queryEmbedding);
  const routeFilter = options?.routeCodeFilter ? normRoute(options.routeCodeFilter) : null;

  const scored: VectorSearchCandidate[] = [];

  for (const item of corpus) {
    if (!item.embedding || item.embedding.length !== qNorm.length) continue;
    // Do not auto-match already completed/cancelled tickets
    if (item.status === 'completed' || item.status === 'cancelled') continue;
    // Optional expiry filter
    if (!options?.includeExpired && item.status !== 'boarded') {
      if (new Date(item.expiresAt).getTime() <= nowMs) continue;
    }
    // Optional route filter (respects flexibleRoute tickets!)
    if (routeFilter && !item.flexibleRoute && normRoute(item.routeCode) !== routeFilter) continue;

    const eNorm = normalizeVector(item.embedding);
    const sim = cosineSimilarity(qNorm, eNorm);
    const dist = Number(euclideanDistance(queryEmbedding, item.embedding).toFixed(4));

    scored.push({
      ticketCode: item.ticketCode,
      passengerLabel: item.passengerLabel,
      routeCode: item.routeCode,
      flexibleRoute: item.flexibleRoute,
      status: item.status,
      usePolicy: item.usePolicy,
      boardingLimit: item.boardingLimit,
      boardingCount: item.boardingCount,
      expiresAt: item.expiresAt,
      redeemedBusCode: item.redeemedBusCode,
      similarity: sim,
      distance: dist,
      dim: item.embedding.length,
      vectorBackend: item.vectorBackend ?? 'pg_cosine',
    });
  }

  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, topK);
}

/**
 * Searches active enrolled ticket embeddings via Qdrant (if configured & reachable)
 * or PostgreSQL exact cosine search (`pg_cosine`).
 */
export async function searchFaceVectors(params: {
  embedding: number[];
  routeCode?: string;
  topK?: number;
}): Promise<{
  backend: 'qdrant' | 'pg_cosine';
  candidates: VectorSearchCandidate[];
  searchMs: number;
  corpusSize: number;
}> {
  const started = performance.now();
  const topK = params.topK ?? 5;
  const qNorm = normalizeVector(params.embedding);

  // Attempt Qdrant REST search first if configured
  if (QDRANT_URL) {
    try {
      const mustFilters: Array<Record<string, unknown>> = [];
      if (params.routeCode) {
        mustFilters.push({
          should: [
            { key: 'route_code', match: { value: normRoute(params.routeCode) } },
            { key: 'flexible_route', match: { value: true } },
          ],
        });
      }

      const resp = await fetch(
        `${QDRANT_URL}/collections/${encodeURIComponent(QDRANT_COLLECTION)}/points/search`,
        {
          method: 'POST',
          headers: qdrantHeaders(),
          body: JSON.stringify({
            vector: qNorm,
            limit: topK,
            with_payload: true,
            filter: mustFilters.length ? { must: mustFilters } : undefined,
          }),
          signal: AbortSignal.timeout(2500),
        },
      );

      if (resp.ok) {
        const json = (await resp.json()) as {
          result?: Array<{ id: number; score: number; payload?: Record<string, unknown> }>;
        };
        const results = json.result ?? [];
        const hydrated: VectorSearchCandidate[] = [];

        for (const hit of results) {
          const code = String(hit.payload?.ticket_code ?? '');
          if (!code) continue;
          const [ticket] = await db
            .select()
            .from(smartTickets)
            .where(eq(smartTickets.ticketCode, code))
            .limit(1);
          if (!ticket) continue;
          hydrated.push({
            ticketCode: ticket.ticketCode,
            passengerLabel: ticket.passengerLabel,
            routeCode: ticket.routeCode,
            flexibleRoute: ticket.flexibleRoute,
            status: ticket.status,
            usePolicy: ticket.usePolicy,
            boardingLimit: ticket.boardingLimit,
            boardingCount: ticket.boardingCount,
            expiresAt: ticket.expiresAt.toISOString(),
            redeemedBusCode: ticket.redeemedBusCode,
            similarity: Number(hit.score.toFixed(4)),
            distance: Number(Math.sqrt(Math.max(0, 2 - 2 * hit.score)).toFixed(4)),
            dim: qNorm.length,
            vectorBackend: 'qdrant',
          });
        }

        return {
          backend: 'qdrant',
          candidates: hydrated,
          searchMs: Number((performance.now() - started).toFixed(2)),
          corpusSize: results.length,
        };
      }
    } catch {
      // Gracefully fall back to PostgreSQL cosine search
    }
  }

  // Built-in PostgreSQL cosine similarity search (live runtime default)
  const rows = await db
    .select({
      ticketCode: smartTickets.ticketCode,
      passengerLabel: smartTickets.passengerLabel,
      routeCode: smartTickets.routeCode,
      flexibleRoute: smartTickets.flexibleRoute,
      status: smartTickets.status,
      usePolicy: smartTickets.usePolicy,
      boardingLimit: smartTickets.boardingLimit,
      boardingCount: smartTickets.boardingCount,
      expiresAt: smartTickets.expiresAt,
      redeemedBusCode: smartTickets.redeemedBusCode,
      embeddingJson: ticketBiometrics.embeddingJson,
    })
    .from(ticketBiometrics)
    .innerJoin(smartTickets, eq(ticketBiometrics.ticketId, smartTickets.id))
    .where(isNull(ticketBiometrics.purgedAt));

  const corpus = rows
    .map((r) => {
      if (!r.embeddingJson) return null;
      try {
        const parsed = JSON.parse(r.embeddingJson) as unknown;
        if (!Array.isArray(parsed) || !parsed.length) return null;
        return {
          ticketCode: r.ticketCode,
          passengerLabel: r.passengerLabel,
          routeCode: r.routeCode,
          flexibleRoute: r.flexibleRoute,
          status: r.status,
          usePolicy: r.usePolicy,
          boardingLimit: r.boardingLimit,
          boardingCount: r.boardingCount,
          expiresAt: r.expiresAt.toISOString(),
          redeemedBusCode: r.redeemedBusCode,
          embedding: parsed.map(Number),
          vectorBackend: 'pg_cosine' as const,
        };
      } catch {
        return null;
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // First try route-aware search; fall back to global active ticket search so ROUTE_MISMATCH is still explained clearly
  let candidates = rankVectorCandidates(params.embedding, corpus, {
    routeCodeFilter: params.routeCode,
    includeExpired: false,
    topK,
  });

  if (candidates.length === 0 && params.routeCode) {
    candidates = rankVectorCandidates(params.embedding, corpus, {
      includeExpired: true,
      topK,
    });
  }

  return {
    backend: 'pg_cosine',
    candidates,
    searchMs: Number((performance.now() - started).toFixed(2)),
    corpusSize: corpus.length,
  };
}
