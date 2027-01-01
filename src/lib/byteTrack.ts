/**
 * Two-stage ByteTrack multi-object tracker (TypeScript live runtime port).
 *
 * Implements the core ByteTrack association principle:
 *  - Stage 1: Match active/tracked tracks against HIGH-confidence detections (IoU).
 *  - Stage 2: Recover occluded/blurry tracks against LOW-confidence detections (IoU).
 *  - Velocity smoothing with simple linear constant-velocity prediction.
 *  - Temporary track IDs explicitly scoped to a single camera session (never permanent identity).
 *  - Per-track boarding cooldown / deduplication so ~20 simultaneous boarders are not billed twice.
 */

export interface ByteTrackDetection {
  bbox: [number, number, number, number]; // [x, y, width, height]
  score: number;
  label?: string;
}

export interface ByteTrackedObject {
  trackId: number;
  bbox: [number, number, number, number];
  velocity: [number, number, number, number];
  score: number;
  hits: number;
  age: number;
  timeSinceUpdate: number;
  state: 'tentative' | 'confirmed' | 'lost';
  boardedState: 'pending' | 'processing' | 'approved' | 'retry' | 'review' | 'rejected';
  lastCheckAt: number;
  linkedTicketCode?: string;
  identitySimilarity?: number;
  livenessScore?: number;
  livenessClassification?: string;
  decisionReason?: string;
}

export interface ByteTrackOptions {
  highThresh?: number; // default 0.50
  lowThresh?: number; // default 0.15
  iouThresh?: number; // default 0.25
  minHits?: number; // default 2
  maxLostFrames?: number; // default 25
  checkCooldownMs?: number; // default 4000
}

export function computeIoU(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const ax2 = a[0] + a[2];
  const ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2];
  const by2 = b[1] + b[3];

  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);

  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;

  const areaA = Math.max(0, a[2]) * Math.max(0, a[3]);
  const areaB = Math.max(0, b[2]) * Math.max(0, b[3]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/** Greedy max-IoU bipartite assignment (deterministic, fast for 1..60 riders per frame) */
function matchByIoU(
  trackBoxes: [number, number, number, number][],
  detBoxes: [number, number, number, number][],
  iouThresh: number,
): {
  matches: Array<[number, number]>;
  unmatchedTracks: number[];
  unmatchedDets: number[];
} {
  const candidates: Array<{ ti: number; di: number; iou: number }> = [];
  for (let ti = 0; ti < trackBoxes.length; ti++) {
    for (let di = 0; di < detBoxes.length; di++) {
      const iou = computeIoU(trackBoxes[ti], detBoxes[di]);
      if (iou >= iouThresh) {
        candidates.push({ ti, di, iou });
      }
    }
  }
  candidates.sort((a, b) => b.iou - a.iou);

  const usedTracks = new Set<number>();
  const usedDets = new Set<number>();
  const matches: Array<[number, number]> = [];

  for (const c of candidates) {
    if (usedTracks.has(c.ti) || usedDets.has(c.di)) continue;
    usedTracks.add(c.ti);
    usedDets.add(c.di);
    matches.push([c.ti, c.di]);
  }

  const unmatchedTracks: number[] = [];
  for (let ti = 0; ti < trackBoxes.length; ti++) {
    if (!usedTracks.has(ti)) unmatchedTracks.push(ti);
  }
  const unmatchedDets: number[] = [];
  for (let di = 0; di < detBoxes.length; di++) {
    if (!usedDets.has(di)) unmatchedDets.push(di);
  }

  return { matches, unmatchedTracks, unmatchedDets };
}

export class ByteTracker {
  private nextId = 1;
  private tracks: ByteTrackedObject[] = [];
  private readonly highThresh: number;
  private readonly lowThresh: number;
  private readonly iouThresh: number;
  private readonly minHits: number;
  private readonly maxLostFrames: number;
  private readonly checkCooldownMs: number;
  public readonly sessionId: string;

  constructor(options?: ByteTrackOptions & { sessionId?: string }) {
    this.highThresh = options?.highThresh ?? 0.5;
    this.lowThresh = options?.lowThresh ?? 0.15;
    this.iouThresh = options?.iouThresh ?? 0.25;
    this.minHits = options?.minHits ?? 2;
    this.maxLostFrames = options?.maxLostFrames ?? 25;
    this.checkCooldownMs = options?.checkCooldownMs ?? 4000;
    this.sessionId = options?.sessionId ?? `BT-${Date.now().toString(36).toUpperCase()}`;
  }

  reset(): void {
    this.tracks = [];
    this.nextId = 1;
  }

  private predictBox(t: ByteTrackedObject): [number, number, number, number] {
    return [
      t.bbox[0] + t.velocity[0] * 0.5,
      t.bbox[1] + t.velocity[1] * 0.5,
      Math.max(1, t.bbox[2] + t.velocity[2] * 0.3),
      Math.max(1, t.bbox[3] + t.velocity[3] * 0.3),
    ];
  }

  private updateTrack(t: ByteTrackedObject, det: ByteTrackDetection): void {
    const alpha = 0.55;
    t.velocity = [
      alpha * (det.bbox[0] - t.bbox[0]) + (1 - alpha) * t.velocity[0],
      alpha * (det.bbox[1] - t.bbox[1]) + (1 - alpha) * t.velocity[1],
      alpha * (det.bbox[2] - t.bbox[2]) + (1 - alpha) * t.velocity[2],
      alpha * (det.bbox[3] - t.bbox[3]) + (1 - alpha) * t.velocity[3],
    ];
    t.bbox = [...det.bbox];
    t.score = det.score;
    t.hits += 1;
    t.timeSinceUpdate = 0;
    t.state = t.hits >= this.minHits ? 'confirmed' : 'tentative';
  }

  update(detections: ByteTrackDetection[]): ByteTrackedObject[] {
    const highDets = detections.filter((d) => d.score >= this.highThresh);
    const lowDets = detections.filter((d) => d.score >= this.lowThresh && d.score < this.highThresh);

    // Advance ages & predict boxes
    for (const t of this.tracks) {
      t.age += 1;
      t.timeSinceUpdate += 1;
    }

    const predictedBoxes = this.tracks.map((t) => this.predictBox(t));

    // Stage 1: match existing tracks with high-confidence detections
    const stage1 = matchByIoU(
      predictedBoxes,
      highDets.map((d) => d.bbox),
      this.iouThresh,
    );

    const updatedIndices = new Set<number>();
    for (const [ti, di] of stage1.matches) {
      this.updateTrack(this.tracks[ti], highDets[di]);
      updatedIndices.add(ti);
    }

    // Stage 2 (ByteTrack signature step): match remaining unmatched tracks against LOW-confidence detections
    const remTrackIndices = stage1.unmatchedTracks;
    const stage2 = matchByIoU(
      remTrackIndices.map((ti) => predictedBoxes[ti]),
      lowDets.map((d) => d.bbox),
      Math.max(0.18, this.iouThresh - 0.08),
    );

    const stillUnmatched = new Set<number>(remTrackIndices);
    for (const [rti, ldi] of stage2.matches) {
      const ti = remTrackIndices[rti];
      this.updateTrack(this.tracks[ti], lowDets[ldi]);
      updatedIndices.add(ti);
      stillUnmatched.delete(ti);
    }

    // Mark unmatched tracks as lost
    for (const ti of stillUnmatched) {
      if (this.tracks[ti].timeSinceUpdate > 0) {
        this.tracks[ti].state = 'lost';
      }
    }

    // Spawn new tracks only from unmatched HIGH-confidence detections
    for (const di of stage1.unmatchedDets) {
      const d = highDets[di];
      this.tracks.push({
        trackId: this.nextId++,
        bbox: [...d.bbox],
        velocity: [0, 0, 0, 0],
        score: d.score,
        hits: 1,
        age: 1,
        timeSinceUpdate: 0,
        state: this.minHits <= 1 ? 'confirmed' : 'tentative',
        boardedState: 'pending',
        lastCheckAt: 0,
      });
    }

    // Prune stale tracks
    this.tracks = this.tracks.filter((t) => t.timeSinceUpdate <= this.maxLostFrames);

    return this.tracks.filter((t) => t.timeSinceUpdate === 0);
  }

  /** Returns true when a confirmed track should be checked against the backend (respects cooldown & prevents duplicate billing) */
  shouldCheckTrack(trackId: number, nowMs = Date.now()): boolean {
    const t = this.tracks.find((tr) => tr.trackId === trackId);
    if (!t || t.state !== 'confirmed') return false;
    if (t.boardedState === 'approved' || t.boardedState === 'processing') return false;
    if (t.lastCheckAt > 0 && nowMs - t.lastCheckAt < this.checkCooldownMs) return false;
    return true;
  }

  annotateTrack(
    trackId: number,
    patch: Partial<
      Pick<
        ByteTrackedObject,
        | 'boardedState'
        | 'lastCheckAt'
        | 'linkedTicketCode'
        | 'identitySimilarity'
        | 'livenessScore'
        | 'livenessClassification'
        | 'decisionReason'
      >
    >,
  ): void {
    const t = this.tracks.find((tr) => tr.trackId === trackId);
    if (t) Object.assign(t, patch);
  }

  getAllTracks(): ByteTrackedObject[] {
    return this.tracks.map((t) => ({ ...t }));
  }

  getStats(): { active: number; confirmed: number; approved: number; review: number; retry: number } {
    const confirmed = this.tracks.filter((t) => t.state === 'confirmed');
    return {
      active: this.tracks.filter((t) => t.timeSinceUpdate === 0).length,
      confirmed: confirmed.length,
      approved: this.tracks.filter((t) => t.boardedState === 'approved').length,
      review: this.tracks.filter((t) => t.boardedState === 'review').length,
      retry: this.tracks.filter((t) => t.boardedState === 'retry').length,
    };
  }
}
