/**
 * TypeScript port of the repository's `sort.py` (Simple Online and Realtime Tracking).
 * Preserves the 7-state constant-velocity Kalman filter [x, y, s, r, x', y', s'],
 * IoU matching, linear assignment, hit streaks, max_age termination, and centroid history.
 *
 * Scoped strictly per camera ID: front and rear camera trackers never share track IDs.
 */

export interface DetectionBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  score: number;
  classId?: number;
}

export interface TrackedObject {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
  score: number;
  hits: number;
  hitStreak: number;
  age: number;
  timeSinceUpdate: number;
  centroids: Array<[number, number]>;
}

// ---------------------------------------------------------------------------
// Minimal dense matrix helpers for 7x7 / 4x4 Kalman Filter operations
// ---------------------------------------------------------------------------
type Matrix = number[][];

function matZeros(rows: number, cols: number): Matrix {
  return Array.from({ length: rows }, () => Array(cols).fill(0));
}

function matEye(n: number): Matrix {
  const m = matZeros(n, n);
  for (let i = 0; i < n; i++) m[i][i] = 1;
  return m;
}

function matMul(a: Matrix, b: Matrix): Matrix {
  const rows = a.length;
  const cols = b[0].length;
  const inner = b.length;
  const out = matZeros(rows, cols);
  for (let i = 0; i < rows; i++) {
    for (let k = 0; k < inner; k++) {
      const aik = a[i][k];
      if (aik === 0) continue;
      for (let j = 0; j < cols; j++) {
        out[i][j] += aik * b[k][j];
      }
    }
  }
  return out;
}

function matTranspose(a: Matrix): Matrix {
  const rows = a.length;
  const cols = a[0].length;
  const out = matZeros(cols, rows);
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      out[j][i] = a[i][j];
    }
  }
  return out;
}

function matAdd(a: Matrix, b: Matrix): Matrix {
  return a.map((row, i) => row.map((v, j) => v + b[i][j]));
}

function matSub(a: Matrix, b: Matrix): Matrix {
  return a.map((row, i) => row.map((v, j) => v - b[i][j]));
}

function matInv(src: Matrix): Matrix {
  const n = src.length;
  const a = src.map((row, i) => [...row, ...matEye(n)[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (pivot !== col) {
      const tmp = a[col];
      a[col] = a[pivot];
      a[pivot] = tmp;
    }
    const diag = Math.abs(a[col][col]) < 1e-12 ? 1e-12 : a[col][col];
    for (let j = 0; j < 2 * n; j++) a[col][j] /= diag;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      for (let j = 0; j < 2 * n; j++) {
        a[r][j] -= factor * a[col][j];
      }
    }
  }

  return a.map((row) => row.slice(n));
}

// ---------------------------------------------------------------------------
// Bounding box conversions matching sort.py
// ---------------------------------------------------------------------------
function convertBboxToZ(bbox: DetectionBox): Matrix {
  const w = Math.max(1e-3, bbox.x2 - bbox.x1);
  const h = Math.max(1e-3, bbox.y2 - bbox.y1);
  const x = bbox.x1 + w / 2;
  const y = bbox.y1 + h / 2;
  const s = w * h;
  const r = w / h;
  return [[x], [y], [s], [r]];
}

function convertXToBbox(x: Matrix): [number, number, number, number] {
  const area = Math.max(1e-3, x[2][0]);
  const ratio = Math.max(1e-3, x[3][0]);
  const w = Math.sqrt(area * ratio);
  const h = area / Math.max(1e-3, w);
  return [x[0][0] - w / 2, x[1][0] - h / 2, x[0][0] + w / 2, x[1][0] + h / 2];
}

export function iou(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const xx1 = Math.max(a[0], b[0]);
  const yy1 = Math.max(a[1], b[1]);
  const xx2 = Math.min(a[2], b[2]);
  const yy2 = Math.min(a[3], b[3]);
  const w = Math.max(0, xx2 - xx1);
  const h = Math.max(0, yy2 - yy1);
  const wh = w * h;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - wh;
  return union <= 0 ? 0 : wh / union;
}

// ---------------------------------------------------------------------------
// Deterministic Hungarian algorithm for minimum-cost assignment
// ---------------------------------------------------------------------------
function hungarianAssignment(costMatrix: number[][]): Array<[number, number]> {
  const rows = costMatrix.length;
  const cols = costMatrix[0]?.length ?? 0;
  if (rows === 0 || cols === 0) return [];

  const n = Math.max(rows, cols);
  let maxVal = 0;
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      if (costMatrix[i][j] > maxVal) maxVal = costMatrix[i][j];
    }
  }
  const pad = maxVal + 100;
  const c = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i < rows && j < cols ? costMatrix[i][j] : pad)),
  );

  // 1-indexed Jonker-Volgenant / Kuhn-Munkres standard O(n^3)
  const u = new Array(n + 1).fill(0);
  const v = new Array(n + 1).fill(0);
  const p = new Array(n + 1).fill(0);
  const way = new Array(n + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(n + 1).fill(Infinity);
    const used = new Array(n + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (!used[j]) {
          const cur = c[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: Array<[number, number]> = [];
  for (let j = 1; j <= cols; j++) {
    const r = p[j] - 1;
    if (r >= 0 && r < rows) {
      pairs.push([r, j - 1]);
    }
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// KalmanBoxTracker (7-state filter matching sort.py)
// ---------------------------------------------------------------------------
export class KalmanBoxTracker {
  public readonly id: number;
  public x: Matrix;
  public P: Matrix;
  public F: Matrix;
  public H: Matrix;
  public R: Matrix;
  public Q: Matrix;
  public timeSinceUpdate = 0;
  public hits = 1;
  public hitStreak = 1;
  public age = 0;
  public score: number;
  public centroids: Array<[number, number]> = [];

  constructor(bbox: DetectionBox, id: number) {
    this.id = id;
    this.score = bbox.score;

    this.F = [
      [1, 0, 0, 0, 1, 0, 0],
      [0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 0, 1],
      [0, 0, 0, 1, 0, 0, 0],
      [0, 0, 0, 0, 1, 0, 0],
      [0, 0, 0, 0, 0, 1, 0],
      [0, 0, 0, 0, 0, 0, 1],
    ];
    this.H = [
      [1, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0],
      [0, 0, 1, 0, 0, 0, 0],
      [0, 0, 0, 1, 0, 0, 0],
    ];

    this.R = matEye(4);
    this.R[2][2] *= 10;
    this.R[3][3] *= 10;

    this.P = matEye(7);
    for (let i = 4; i < 7; i++) this.P[i][i] *= 1000;
    for (let i = 0; i < 7; i++) this.P[i][i] *= 10;

    this.Q = matEye(7);
    this.Q[6][6] *= 0.5;
    for (let i = 4; i < 7; i++) this.Q[i][i] *= 0.5;

    this.x = matZeros(7, 1);
    const z = convertBboxToZ(bbox);
    for (let i = 0; i < 4; i++) this.x[i][0] = z[i][0];

    this.centroids.push([(bbox.x1 + bbox.x2) / 2, (bbox.y1 + bbox.y2) / 2]);
  }

  predict(): [number, number, number, number] {
    if (this.x[6][0] + this.x[2][0] <= 0) {
      this.x[6][0] = 0;
    }
    this.x = matMul(this.F, this.x);
    this.P = matAdd(matMul(matMul(this.F, this.P), matTranspose(this.F)), this.Q);
    this.age += 1;
    if (this.timeSinceUpdate > 0) this.hitStreak = 0;
    this.timeSinceUpdate += 1;
    return convertXToBbox(this.x);
  }

  update(bbox: DetectionBox): void {
    this.timeSinceUpdate = 0;
    this.hits += 1;
    this.hitStreak += 1;
    this.score = bbox.score;

    const z = convertBboxToZ(bbox);
    const y = matSub(z, matMul(this.H, this.x));
    const Ht = matTranspose(this.H);
    const S = matAdd(matMul(matMul(this.H, this.P), Ht), this.R);
    const K = matMul(matMul(this.P, Ht), matInv(S));
    this.x = matAdd(this.x, matMul(K, y));

    const I = matEye(7);
    const I_KH = matSub(I, matMul(K, this.H));
    this.P = matMul(I_KH, this.P);

    this.centroids.push([(bbox.x1 + bbox.x2) / 2, (bbox.y1 + bbox.y2) / 2]);
    if (this.centroids.length > 40) this.centroids.shift();
  }

  getState(): TrackedObject {
    const [x1, y1, x2, y2] = convertXToBbox(this.x);
    return {
      id: this.id,
      x1,
      y1,
      x2,
      y2,
      cx: (x1 + x2) / 2,
      cy: (y1 + y2) / 2,
      score: this.score,
      hits: this.hits,
      hitStreak: this.hitStreak,
      age: this.age,
      timeSinceUpdate: this.timeSinceUpdate,
      centroids: this.centroids,
    };
  }
}

export class SortTracker {
  public readonly maxAge: number;
  public readonly minHits: number;
  public readonly iouThreshold: number;
  private trackers: KalmanBoxTracker[] = [];
  private nextId = 1;
  private frameCount = 0;

  constructor(options?: { maxAge?: number; minHits?: number; iouThreshold?: number }) {
    this.maxAge = options?.maxAge ?? 6;
    this.minHits = options?.minHits ?? 2;
    this.iouThreshold = options?.iouThreshold ?? 0.25;
  }

  reset(): void {
    this.trackers = [];
    this.nextId = 1;
    this.frameCount = 0;
  }

  update(detections: DetectionBox[]): TrackedObject[] {
    this.frameCount += 1;

    // Predict existing tracks
    const predictedBoxes: Array<[number, number, number, number]> = [];
    const validTrackerIndices: number[] = [];
    for (let t = 0; t < this.trackers.length; t++) {
      const box = this.trackers[t].predict();
      if (box.some((v) => !Number.isFinite(v))) continue;
      predictedBoxes.push(box);
      validTrackerIndices.push(t);
    }

    const matchedDet = new Set<number>();
    const matchedTrk = new Set<number>();

    if (detections.length > 0 && predictedBoxes.length > 0) {
      const costMatrix: number[][] = detections.map((det) =>
        predictedBoxes.map((trkBox) => 1 - iou([det.x1, det.y1, det.x2, det.y2], trkBox)),
      );
      const pairs = hungarianAssignment(costMatrix);
      for (const [dIdx, pIdx] of pairs) {
        const overlap = 1 - costMatrix[dIdx][pIdx];
        if (overlap >= this.iouThreshold) {
          const trackerIdx = validTrackerIndices[pIdx];
          this.trackers[trackerIdx].update(detections[dIdx]);
          matchedDet.add(dIdx);
          matchedTrk.add(trackerIdx);
        }
      }
    }

    // Create new trackers for unmatched detections
    for (let d = 0; d < detections.length; d++) {
      if (!matchedDet.has(d)) {
        const trk = new KalmanBoxTracker(detections[d], this.nextId++);
        this.trackers.push(trk);
      }
    }

    const output: TrackedObject[] = [];
    const surviving: KalmanBoxTracker[] = [];
    for (const trk of this.trackers) {
      if (
        trk.timeSinceUpdate < 1 &&
        (trk.hitStreak >= this.minHits || this.frameCount <= this.minHits)
      ) {
        output.push(trk.getState());
      }
      if (trk.timeSinceUpdate <= this.maxAge) {
        surviving.push(trk);
      }
    }
    this.trackers = surviving;
    return output;
  }
}

/** Deterministic per-ID color matching obj_det_and_trk.py palette */
export function computeColorForTrackId(id: number): string {
  const r = (2047 * (id * id - id + 1)) % 255;
  const g = (32767 * (id * id - id + 1)) % 255;
  const b = (1048575 * (id * id - id + 1)) % 255;
  // Keep readable brightness on dark video overlays
  const rr = Math.min(255, Math.max(80, r));
  const gg = Math.min(255, Math.max(80, g));
  const bb = Math.min(255, Math.max(80, b));
  return `rgb(${rr}, ${gg}, ${bb})`;
}
