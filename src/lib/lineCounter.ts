import type { TrackedObject } from './sort.ts';

export interface CountingLineConfig {
  /** Normalized coordinates (0..1) relative to frame width/height */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Crossing from negative -> positive side counts as 'boarding' when 'positive' */
  entryDirection: 'positive' | 'negative';
  /** Minimum track hits before crossing is considered high confidence */
  minConfidentHits?: number;
  /** Minimum detection score before crossing is considered high confidence */
  minConfidentScore?: number;
}

export interface CrossingEvent {
  trackId: number;
  direction: 'boarding' | 'alighting';
  confidence: number;
  uncertain: boolean;
  cx: number;
  cy: number;
}

function signedSide(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  return (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
}

/**
 * Per-camera virtual door-line crossing engine with strict duplicate prevention.
 * Tracks are scoped inside a single instance so front/rear camera IDs never collide.
 */
export class LineCounter {
  private lastSide = new Map<number, number>();
  private countedTracks = new Set<number>();

  reset(): void {
    this.lastSide.clear();
    this.countedTracks.clear();
  }

  getCountedIds(): ReadonlySet<number> {
    return this.countedTracks;
  }

  processTracks(
    tracks: TrackedObject[],
    frameWidth: number,
    frameHeight: number,
    config: CountingLineConfig,
  ): CrossingEvent[] {
    const events: CrossingEvent[] = [];
    const lx1 = config.x1 * frameWidth;
    const ly1 = config.y1 * frameHeight;
    const lx2 = config.x2 * frameWidth;
    const ly2 = config.y2 * frameHeight;
    const minHits = config.minConfidentHits ?? 3;
    const minScore = config.minConfidentScore ?? 0.5;

    for (const trk of tracks) {
      if (this.countedTracks.has(trk.id)) continue;

      const curSide = signedSide(trk.cx, trk.cy, lx1, ly1, lx2, ly2);
      const prevSide = this.lastSide.get(trk.id);

      // Record initial side once outside deadband
      if (Math.abs(curSide) > 1e-3) {
        this.lastSide.set(trk.id, curSide);
      }

      if (prevSide === undefined || prevSide === 0 || curSide === 0) continue;

      const crossed = (prevSide < 0 && curSide > 0) || (prevSide > 0 && curSide < 0);
      if (!crossed) continue;

      // Ensure the track centroid is reasonably close to the finite line segment span
      const minX = Math.min(lx1, lx2) - frameWidth * 0.08;
      const maxX = Math.max(lx1, lx2) + frameWidth * 0.08;
      const minY = Math.min(ly1, ly2) - frameHeight * 0.12;
      const maxY = Math.max(ly1, ly2) + frameHeight * 0.12;
      if (trk.cx < minX || trk.cx > maxX || trk.cy < minY || trk.cy > maxY) continue;

      const movedToPositive = prevSide < 0 && curSide > 0;
      const isBoarding =
        config.entryDirection === 'positive' ? movedToPositive : !movedToPositive;

      const uncertain = trk.hits < minHits || trk.score < minScore;
      this.countedTracks.add(trk.id);

      events.push({
        trackId: trk.id,
        direction: isBoarding ? 'boarding' : 'alighting',
        confidence: Number(trk.score.toFixed(3)),
        uncertain,
        cx: trk.cx,
        cy: trk.cy,
      });
    }

    return events;
  }
}
