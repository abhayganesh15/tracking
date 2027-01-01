/**
 * Honest RGB Liveness / Anti-Spoofing heuristic analyzer (browser runtime).
 *
 * IMPORTANT:
 *  - This score is kept STRICTLY SEPARATE from the face identity similarity score.
 *  - Because MiniFASNet `.pth`/`.onnx` weights from Silent-Face-Anti-Spoofing are not
 *    bundled in this Node-only container, this browser analyzer combines multiple
 *    image-level RGB cues (sharpness/Laplacian variance, glare/specular highlights,
 *    chrominance diversity, high-frequency edge moiré proxy, and optional frame-to-frame
 *    motion delta).
 *  - It is NOT 100% accurate and must NEVER permanently reject a passenger on a single
 *    failed attempt — failed/uncertain checks trigger a retry or manual conductor review.
 *  - The Python FastAPI service (`python-ai-service/app/antispoof_service.py`) provides
 *    the drop-in Silent-Face-Anti-Spoofing MiniFASNet wrapper for production deployment.
 */

export type LivenessClassification = 'LIVE' | 'SUSPECT_SPOOF' | 'LOW_LIGHT' | 'UNCERTAIN';

export interface LivenessCues {
  brightness: number; // 0..255 mean luma
  sharpness: number; // normalized 0..1 Laplacian edge variance proxy
  glareRatio: number; // 0..1 fraction of clipped white specular pixels (screen replay cue)
  colorDiversity: number; // 0..1 RGB channel std-dev ratio (printed/monochrome cue)
  moireProxy: number; // 0..1 excessive alternating micro-contrast (phone grid cue)
  motionDelta: number | null; // 0..1 frame delta if previous frame was supplied
}

export interface LivenessAssessment {
  livenessScore: number; // 0..1
  passed: boolean;
  classification: LivenessClassification;
  cues: LivenessCues;
  modelVersion: string;
  advisory: string;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * Computes pure-data liveness score from raw RGBA pixel buffer (works in both browser & Node unit tests).
 */
export function assessLivenessFromPixels(params: {
  rgba: Uint8ClampedArray | number[];
  width: number;
  height: number;
  previousLuma?: Uint8Array | null;
  threshold?: number;
}): { assessment: LivenessAssessment; luma: Uint8Array } {
  const { rgba, width, height } = params;
  const threshold = params.threshold ?? 0.55;
  const totalPixels = Math.max(1, width * height);
  const luma = new Uint8Array(totalPixels);

  let sumL = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let glareCount = 0;
  let sumDiffRG = 0;
  let sumDiffRB = 0;

  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 4;
    const r = rgba[idx] ?? 0;
    const g = rgba[idx + 1] ?? 0;
    const b = rgba[idx + 2] ?? 0;
    const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    luma[i] = y;
    sumL += y;
    sumR += r;
    sumG += g;
    sumB += b;
    if (r > 246 && g > 246 && b > 246) glareCount++;
    sumDiffRG += Math.abs(r - g);
    sumDiffRB += Math.abs(r - b);
  }

  const brightness = sumL / totalPixels;
  const glareRatio = glareCount / totalPixels;

  // Color diversity: natural skin & background show balanced non-zero chromatic variance
  const meanRG = sumDiffRG / totalPixels;
  const meanRB = sumDiffRB / totalPixels;
  const meanChroma = (meanRG + meanRB) / 2;
  // Also guard against heavily blue-shifted phone screens
  const blueCast = (sumB - sumR) / totalPixels;
  const colorDiversity = clamp01((meanChroma / 35) * (blueCast > 28 ? 0.55 : 1));

  // Laplacian-like sharpness and moiré high-frequency alternating sign proxy
  let lapSum = 0;
  let lapCount = 0;
  let altSignCount = 0;
  let prevGrad = 0;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const p = row + x;
      const c = luma[p];
      const lap = 4 * c - luma[p - 1] - luma[p + 1] - luma[p - width] - luma[p + width];
      lapSum += Math.abs(lap);
      lapCount++;

      const grad = luma[p + 1] - c;
      if (Math.abs(grad) > 10 && Math.abs(prevGrad) > 10 && grad * prevGrad < 0) {
        altSignCount++;
      }
      prevGrad = grad;
    }
  }

  const avgLap = lapCount > 0 ? lapSum / lapCount : 0;
  const sharpness = clamp01(avgLap / 26);
  const moireProxy = lapCount > 0 ? clamp01((altSignCount / lapCount) * 4.2) : 0;

  // Optional temporal micro-motion cue (live human head/eyes vary subtly across frames)
  let motionDelta: number | null = null;
  if (params.previousLuma && params.previousLuma.length === luma.length) {
    let diffSum = 0;
    for (let i = 0; i < luma.length; i++) {
      diffSum += Math.abs(luma[i] - params.previousLuma[i]);
    }
    motionDelta = clamp01(diffSum / totalPixels / 25);
  }

  // Handle dark / backlit frames honestly as LOW_LIGHT (never label spoof!)
  if (brightness < 45) {
    return {
      luma,
      assessment: {
        livenessScore: Number((0.28 + brightness / 200).toFixed(3)),
        passed: false,
        classification: 'LOW_LIGHT',
        cues: {
          brightness: Number(brightness.toFixed(1)),
          sharpness: Number(sharpness.toFixed(3)),
          glareRatio: Number(glareRatio.toFixed(3)),
          colorDiversity: Number(colorDiversity.toFixed(3)),
          moireProxy: Number(moireProxy.toFixed(3)),
          motionDelta: motionDelta !== null ? Number(motionDelta.toFixed(3)) : null,
        },
        modelVersion: 'rgb_heuristic_browser_v1',
        advisory:
          'Lighting is too low for reliable liveness check. Retry in better light or use manual conductor check.',
      },
    };
  }

  // Weighted heuristic combination (kept intentionally conservative)
  let score =
    0.34 * sharpness +
    0.26 * colorDiversity +
    0.22 * (1 - clamp01(glareRatio * 5.0)) +
    0.18 * (1 - moireProxy);

  // Subtle bonus for realistic micro-motion; slight penalty if completely frozen identical frame
  if (motionDelta !== null) {
    if (motionDelta >= 0.02 && motionDelta <= 0.65) {
      score += 0.06;
    } else if (motionDelta < 0.004) {
      score -= 0.08;
    }
  }

  // Strong screen-glare / moiré penalty
  if (glareRatio > 0.14 || moireProxy > 0.72) {
    score -= 0.18;
  }

  const livenessScore = Number(clamp01(score).toFixed(3));
  let classification: LivenessClassification = 'UNCERTAIN';
  let passed = false;
  let advisory = '';

  if (livenessScore >= threshold && glareRatio <= 0.18 && moireProxy <= 0.75) {
    classification = 'LIVE';
    passed = true;
    advisory =
      'RGB liveness cues passed. Heuristic browser check only — combine with MiniFASNet ONNX in production.';
  } else if (glareRatio > 0.16 || moireProxy > 0.72 || colorDiversity < 0.18) {
    classification = 'SUSPECT_SPOOF';
    passed = false;
    advisory =
      'Screen glare, moiré texture, or flat color detected. Request a retry or conductor visual confirmation — do not permanently reject.';
  } else {
    classification = 'UNCERTAIN';
    passed = false;
    advisory =
      'Liveness cues inconclusive (motion blur or backlighting). Allow retry or manual verification.';
  }

  return {
    luma,
    assessment: {
      livenessScore,
      passed,
      classification,
      cues: {
        brightness: Number(brightness.toFixed(1)),
        sharpness: Number(sharpness.toFixed(3)),
        glareRatio: Number(glareRatio.toFixed(3)),
        colorDiversity: Number(colorDiversity.toFixed(3)),
        moireProxy: Number(moireProxy.toFixed(3)),
        motionDelta: motionDelta !== null ? Number(motionDelta.toFixed(3)) : null,
      },
      modelVersion: 'rgb_heuristic_browser_v1',
      advisory,
    },
  };
}

/** Browser helper: extracts a 64x64 patch from a video/canvas element for fast RGB liveness analysis */
export function assessLivenessFromElement(
  source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
  bbox?: [number, number, number, number],
  previousLuma?: Uint8Array | null,
  threshold = 0.55,
): { assessment: LivenessAssessment; luma: Uint8Array } | null {
  if (typeof document === 'undefined') return null;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const srcW =
    source instanceof HTMLVideoElement
      ? source.videoWidth
      : source instanceof HTMLImageElement
        ? source.naturalWidth
        : source.width;
  const srcH =
    source instanceof HTMLVideoElement
      ? source.videoHeight
      : source instanceof HTMLImageElement
        ? source.naturalHeight
        : source.height;
  if (!srcW || !srcH) return null;

  if (bbox) {
    const [bx, by, bw, bh] = bbox;
    const sx = Math.max(0, bx);
    const sy = Math.max(0, by);
    const sw = Math.max(1, Math.min(srcW - sx, bw));
    const sh = Math.max(1, Math.min(srcH - sy, bh));
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, size, size);
  } else {
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, size, size);
  }

  const imgData = ctx.getImageData(0, 0, size, size);
  return assessLivenessFromPixels({
    rgba: imgData.data,
    width: size,
    height: size,
    previousLuma,
    threshold,
  });
}
