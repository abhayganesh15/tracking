import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';
import type { DetectionBox } from './sort.ts';

let modelPromise: Promise<cocoSsd.ObjectDetection> | null = null;
let loadedBackend = 'cpu';

export async function loadPersonDetector(): Promise<{
  model: cocoSsd.ObjectDetection;
  backend: string;
}> {
  if (!modelPromise) {
    modelPromise = (async () => {
      try {
        await tf.ready();
        loadedBackend = tf.getBackend() || 'cpu';
      } catch {
        await tf.setBackend('cpu');
        await tf.ready();
        loadedBackend = 'cpu';
      }
      // Lightweight MobileNetV2 model suitable for CPU-only devices
      return cocoSsd.load({ base: 'lite_mobilenet_v2' });
    })();
  }
  const model = await modelPromise;
  return { model, backend: loadedBackend };
}

export async function detectPeople(
  model: cocoSsd.ObjectDetection,
  source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
  confThreshold: number,
): Promise<{ boxes: DetectionBox[]; inferenceMs: number }> {
  const t0 = performance.now();
  const predictions = await model.detect(source, 25, confThreshold);
  const inferenceMs = Math.round(performance.now() - t0);

  const boxes: DetectionBox[] = [];
  for (const p of predictions) {
    if (p.class !== 'person' || p.score < confThreshold) continue;
    const [x, y, w, h] = p.bbox;
    boxes.push({
      x1: x,
      y1: y,
      x2: x + w,
      y2: y + h,
      score: p.score,
      classId: 0,
    });
  }
  return { boxes, inferenceMs };
}
