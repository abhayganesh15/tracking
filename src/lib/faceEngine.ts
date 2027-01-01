import * as faceapi from '@vladmandic/face-api';

let loadPromise: Promise<void> | null = null;

export interface FaceCaptureResult {
  detected: boolean;
  embedding: number[] | null;
  qualityScore: number;
  box: { x: number; y: number; width: number; height: number } | null;
  message: string;
}

/**
 * Loads locally bundled neural face detection, 68-point tiny landmarks, and
 * 128-dimensional face recognition descriptor models from `/models`.
 * Zero external CDN calls required.
 */
export async function loadFaceModels(): Promise<void> {
  if (!loadPromise) {
    loadPromise = (async () => {
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
        faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models'),
        faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
      ]);
    })();
  }
  return loadPromise;
}

/**
 * Detects a single usable face from a video/canvas/image element, checks brightness & size
 * as a practical image-quality heuristic, and computes its 128-dim descriptor embedding.
 */
export async function extractFaceEmbedding(
  source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
): Promise<FaceCaptureResult> {
  await loadFaceModels();

  const detection = await faceapi
    .detectSingleFace(
      source,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 }),
    )
    .withFaceLandmarks(true)
    .withFaceDescriptor();

  if (!detection) {
    return {
      detected: false,
      embedding: null,
      qualityScore: 0,
      box: null,
      message: 'No face detected. Ensure your face is centered and clearly lit.',
    };
  }

  const box = detection.detection.box;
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

  const faceRatio = Math.min(1, (box.width * box.height) / Math.max(1, srcW * srcH));
  const sizeScore = Math.min(1, faceRatio / 0.08);
  const detScore = detection.detection.score;

  // Estimate mean luminance inside detected face region
  let lightScore = 0.7;
  try {
    const tmp = document.createElement('canvas');
    tmp.width = 40;
    tmp.height = 40;
    const ctx = tmp.getContext('2d');
    if (ctx) {
      ctx.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, 40, 40);
      const data = ctx.getImageData(0, 0, 40, 40).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
      const mean = sum / (data.length / 4);
      // Optimal range roughly 65..210 luminance
      if (mean < 40 || mean > 240) lightScore = 0.25;
      else if (mean < 65 || mean > 215) lightScore = 0.55;
      else lightScore = 0.95;
    }
  } catch {
    // leave default light score
  }

  const qualityScore = Number((0.45 * detScore + 0.3 * sizeScore + 0.25 * lightScore).toFixed(2));
  const embedding = Array.from(detection.descriptor).map((v) => Number(v.toFixed(6)));

  return {
    detected: true,
    embedding,
    qualityScore,
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    message:
      qualityScore >= 0.45
        ? `Usable face captured (quality ${(qualityScore * 100).toFixed(0)}%).`
        : `Low image quality (${(qualityScore * 100).toFixed(0)}%). Improve lighting or move closer.`,
  };
}

/**
 * Multi-face extraction for simultaneous boarding (~20 riders walking through the bus door).
 * Returns all detected faces with their bounding boxes, confidence, and 128-d descriptors.
 */
export async function extractAllFaceEmbeddings(
  source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
  scoreThreshold = 0.4,
): Promise<
  Array<{
    box: [number, number, number, number]; // [x, y, width, height]
    score: number;
    embedding: number[];
  }>
> {
  await loadFaceModels();
  const detections = await faceapi
    .detectAllFaces(
      source,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold }),
    )
    .withFaceLandmarks(true)
    .withFaceDescriptors();

  return detections.map((det) => ({
    box: [
      det.detection.box.x,
      det.detection.box.y,
      det.detection.box.width,
      det.detection.box.height,
    ],
    score: Number(det.detection.score.toFixed(4)),
    embedding: Array.from(det.descriptor).map((v) => Number(v.toFixed(6))),
  }));
}

