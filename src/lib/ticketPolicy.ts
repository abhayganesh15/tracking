/**
 * Smart Bus Ticketing policy, random ticket code generation (NO QR, NO digital signatures),
 * 24-hour validity evaluation, and 128-dim face embedding comparison helpers.
 */

export type VerificationResultCode =
  | 'VERIFIED'
  | 'FACE_MISMATCH'
  | 'FACE_NOT_DETECTED'
  | 'LOW_IMAGE_QUALITY'
  | 'TICKET_NOT_FOUND'
  | 'TICKET_EXPIRED'
  | 'TICKET_ALREADY_USED'
  | 'ROUTE_MISMATCH'
  | 'MANUAL_REVIEW_REQUIRED';

// Unambiguous Crockford-like alphabet (no 0/O/1/I confusion for printed ticket entry)
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function generateTicketCode(prefix = 'SB'): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let chars = '';
  for (let i = 0; i < bytes.length; i++) {
    chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `${prefix}-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizeTicketCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function computeExpiryTime(baseTime: Date, validityHours = 24): Date {
  const hours = Number.isFinite(validityHours) && validityHours > 0 ? validityHours : 24;
  return new Date(baseTime.getTime() + hours * 3_600_000);
}

export function evaluateTicketForBoarding(params: {
  ticket: {
    ticketCode: string;
    routeCode: string;
    flexibleRoute?: boolean;
    status: string;
    usePolicy: string;
    boardingLimit?: number;
    boardingCount?: number;
    expiresAt: Date | string;
    redeemedBusCode: string | null;
  } | null;
  busCode: string;
  routeCode: string;
  now?: Date;
}): { ok: boolean; code: VerificationResultCode; message: string } {
  const { ticket, busCode, routeCode } = params;
  const now = params.now ?? new Date();

  if (!ticket) {
    return {
      ok: false,
      code: 'TICKET_NOT_FOUND',
      message: 'No ticket record found for this code. Inspect ticket manually.',
    };
  }

  // Route check (normalize "378" vs "RT_378"; skip when ticket is marked flexibleRoute)
  const norm = (s: string) => s.toUpperCase().replace(/^RT[_-]/, '').replace(/\s*\(.*\)\s*$/, '').trim();
  if (!ticket.flexibleRoute && norm(ticket.routeCode) !== norm(routeCode)) {
    return {
      ok: false,
      code: 'ROUTE_MISMATCH',
      message: `Ticket is issued for route ${ticket.routeCode}, not ${routeCode}.`,
    };
  }

  // Already completed or cancelled
  if (ticket.status === 'completed' || ticket.status === 'cancelled') {
    return {
      ok: false,
      code: 'TICKET_ALREADY_USED',
      message: `Ticket status is "${ticket.status}" and cannot be redeemed again.`,
    };
  }

  // Boarding limit / transfer count check
  if (
    ticket.boardingLimit !== undefined &&
    ticket.boardingCount !== undefined &&
    ticket.boardingLimit > 0 &&
    ticket.boardingCount >= ticket.boardingLimit &&
    ticket.usePolicy !== 'reboarding_allowed'
  ) {
    return {
      ok: false,
      code: 'TICKET_ALREADY_USED',
      message: `Ticket reached its boarding limit (${ticket.boardingCount}/${ticket.boardingLimit}).`,
    };
  }

  // Single-boarding duplicate prevention across buses
  if (ticket.status === 'boarded' && ticket.usePolicy !== 'reboarding_allowed') {
    const otherBus = ticket.redeemedBusCode && ticket.redeemedBusCode !== busCode;
    return {
      ok: false,
      code: 'TICKET_ALREADY_USED',
      message: otherBus
        ? `Ticket was already redeemed on bus ${ticket.redeemedBusCode}. Possible duplicate use.`
        : `Ticket is already marked boarded on ${busCode}.`,
    };
  }

  // Expiry check ONLY for tickets not already validly onboard
  const expiresAt = ticket.expiresAt instanceof Date ? ticket.expiresAt : new Date(ticket.expiresAt);
  if (ticket.status !== 'boarded' && expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      code: 'TICKET_EXPIRED',
      message: `Ticket expired at ${expiresAt.toISOString()} (validity window exceeded).`,
    };
  }

  return {
    ok: true,
    code: 'VERIFIED',
    message: 'Ticket valid for boarding verification.',
  };
}

export function euclideanDistance(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** Converts normalized Euclidean distance into an intuitive 0..1 similarity score */
export function distanceToSimilarity(dist: number): number {
  if (!Number.isFinite(dist)) return 0;
  // FaceNet/dlib 128-d descriptors typically match at distance < 0.50–0.60
  return Number(Math.max(0, Math.min(1, 1 - dist / 1.2)).toFixed(3));
}

export function compareFaceEmbeddings(
  bookingEmbedding: number[] | null,
  liveEmbedding: number[] | null,
  options?: {
    distanceThreshold?: number; // default 0.55 (configurable & must be calibrated on field data)
    qualityScore?: number; // 0..1
    minQuality?: number;
  },
): {
  result: VerificationResultCode;
  distance: number | null;
  similarity: number | null;
  thresholdUsed: number;
  message: string;
} {
  const threshold = options?.distanceThreshold ?? 0.55;
  const minQuality = options?.minQuality ?? 0.35;

  if (!liveEmbedding || liveEmbedding.length === 0) {
    return {
      result: 'FACE_NOT_DETECTED',
      distance: null,
      similarity: null,
      thresholdUsed: threshold,
      message: 'No usable face detected in live boarding camera frame.',
    };
  }

  if (options?.qualityScore !== undefined && options.qualityScore < minQuality) {
    return {
      result: 'LOW_IMAGE_QUALITY',
      distance: null,
      similarity: null,
      thresholdUsed: threshold,
      message: 'Live image quality/lighting is too low. Retry or perform manual verification.',
    };
  }

  if (!bookingEmbedding || bookingEmbedding.length === 0) {
    return {
      result: 'MANUAL_REVIEW_REQUIRED',
      distance: null,
      similarity: null,
      thresholdUsed: threshold,
      message: 'No booking face embedding available on record. Manual ticket review required.',
    };
  }

  const dist = euclideanDistance(bookingEmbedding, liveEmbedding);
  const sim = distanceToSimilarity(dist);

  if (dist <= threshold) {
    return {
      result: 'VERIFIED',
      distance: Number(dist.toFixed(4)),
      similarity: sim,
      thresholdUsed: threshold,
      message: `Face match verified (distance ${dist.toFixed(3)} ≤ ${threshold.toFixed(2)}).`,
    };
  }

  if (dist <= threshold + 0.1) {
    return {
      result: 'MANUAL_REVIEW_REQUIRED',
      distance: Number(dist.toFixed(4)),
      similarity: sim,
      thresholdUsed: threshold,
      message: `Borderline similarity (distance ${dist.toFixed(3)}). Conductor manual review required — do not assume misuse.`,
    };
  }

  return {
    result: 'FACE_MISMATCH',
    distance: Number(dist.toFixed(4)),
    similarity: sim,
    thresholdUsed: threshold,
    message: `Booking photo and live frame differ (distance ${dist.toFixed(3)} > ${threshold.toFixed(2)}). Perform manual ticket inspection.`,
  };
}

// ===========================================================================
// Turn 4: Cosine vector similarity & separate-liveness auto-boarding policy
// ===========================================================================

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 1e-12) return 0;
  return Number((dot / denom).toFixed(4));
}

export function normalizeVector(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm <= 1e-12) return vec.slice();
  return vec.map((v) => v / norm);
}

export type AutoBoardingDecision =
  | 'AUTO_APPROVED'
  | 'LIVENESS_RETRY'
  | 'AMBIGUOUS_MATCH'
  | 'MANUAL_REVIEW'
  | 'REJECTED'
  | 'DUPLICATE_TRACK'
  | 'NO_MATCH';

export type Esp32LedCommand = 'GREEN_APPROVE' | 'RED_REJECT' | 'AMBER_REVIEW';

/**
 * Evaluates a tracked face candidate for automatic boarding.
 * Liveness is ALWAYS evaluated separately from identity similarity.
 * A single failed liveness attempt returns LIVENESS_RETRY — never permanent rejection.
 */
export function evaluateAutoBoardingDecision(params: {
  topCandidate: {
    ticketCode: string;
    similarity: number;
    distance: number;
    eligible: boolean;
    eligibilityCode: VerificationResultCode;
    eligibilityMessage: string;
  } | null;
  runnerUpSimilarity: number | null;
  livenessPassed: boolean;
  livenessClassification: 'LIVE' | 'SUSPECT_SPOOF' | 'LOW_LIGHT' | 'UNCERTAIN';
  livenessAttempt?: number;
  cosineThreshold?: number;
  ambiguityMargin?: number;
}): {
  decision: AutoBoardingDecision;
  esp32Command: Esp32LedCommand;
  ledColor: 'green' | 'red' | 'amber';
  buzzerPattern: 'double_chirp' | 'long_tone' | 'triple_pulse';
  reason: string;
  shouldRedeem: boolean;
} {
  const cosineThreshold = params.cosineThreshold ?? 0.72;
  const ambiguityMargin = params.ambiguityMargin ?? 0.05;
  const attempt = params.livenessAttempt ?? 1;

  // 1. No candidate above minimum lookup floor
  if (!params.topCandidate || params.topCandidate.similarity < cosineThreshold - 0.12) {
    return {
      decision: 'NO_MATCH',
      esp32Command: 'RED_REJECT',
      ledColor: 'red',
      buzzerPattern: 'long_tone',
      reason: 'No active enrolled ticket holder matched this face.',
      shouldRedeem: false,
    };
  }

  const { topCandidate, runnerUpSimilarity } = params;

  // 2. Check identity threshold first (separate from liveness)
  if (topCandidate.similarity < cosineThreshold) {
    return {
      decision: 'MANUAL_REVIEW',
      esp32Command: 'AMBER_REVIEW',
      ledColor: 'amber',
      buzzerPattern: 'triple_pulse',
      reason: `Borderline face similarity (${topCandidate.similarity.toFixed(3)} < ${cosineThreshold.toFixed(2)}). Conductor review required.`,
      shouldRedeem: false,
    };
  }

  // 3. Guard against ambiguous close matches (top-1 too close to top-2)
  if (runnerUpSimilarity !== null && topCandidate.similarity - runnerUpSimilarity < ambiguityMargin) {
    return {
      decision: 'AMBIGUOUS_MATCH',
      esp32Command: 'AMBER_REVIEW',
      ledColor: 'amber',
      buzzerPattern: 'triple_pulse',
      reason: `Top two candidates are too close (${topCandidate.similarity.toFixed(3)} vs ${runnerUpSimilarity.toFixed(3)}). Manual verification required.`,
      shouldRedeem: false,
    };
  }

  // 4. Separate liveness check — NEVER permanently reject on a single failed check!
  if (!params.livenessPassed) {
    if (attempt <= 1 || params.livenessClassification === 'LOW_LIGHT' || params.livenessClassification === 'UNCERTAIN') {
      return {
        decision: 'LIVENESS_RETRY',
        esp32Command: 'AMBER_REVIEW',
        ledColor: 'amber',
        buzzerPattern: 'triple_pulse',
        reason: `Liveness check did not pass (${params.livenessClassification}, attempt ${attempt}). Please retry facing camera or ask conductor — not permanently rejected.`,
        shouldRedeem: false,
      };
    }
    return {
      decision: 'MANUAL_REVIEW',
      esp32Command: 'AMBER_REVIEW',
      ledColor: 'amber',
      buzzerPattern: 'triple_pulse',
      reason: `Repeated liveness warning (${params.livenessClassification}, attempt ${attempt}). Route to conductor manual check.`,
      shouldRedeem: false,
    };
  }

  // 5. Dynamic PostgreSQL ticket eligibility check (route, expiry, duplicate boarding)
  if (!topCandidate.eligible) {
    return {
      decision: 'REJECTED',
      esp32Command: 'RED_REJECT',
      ledColor: 'red',
      buzzerPattern: 'long_tone',
      reason: topCandidate.eligibilityMessage,
      shouldRedeem: false,
    };
  }

  // 6. All independent checks passed -> approve & redeem atomically!
  return {
    decision: 'AUTO_APPROVED',
    esp32Command: 'GREEN_APPROVE',
    ledColor: 'green',
    buzzerPattern: 'double_chirp',
    reason: `Identity matched (${topCandidate.similarity.toFixed(3)}), liveness passed, and ticket ${topCandidate.ticketCode} is eligible.`,
    shouldRedeem: true,
  };
}

