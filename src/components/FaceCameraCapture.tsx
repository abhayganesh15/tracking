import React, { useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, Upload, AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { extractFaceEmbedding, loadFaceModels, type FaceCaptureResult } from '../lib/faceEngine.ts';
import { assessLivenessFromElement, type LivenessAssessment } from '../lib/livenessEngine.ts';

export interface CapturedFaceData {
  photoDataUrl: string;
  embedding: number[] | null;
  qualityScore: number;
  faceDetected: boolean;
  message: string;
  liveness?: LivenessAssessment | null;
}

interface FaceCameraCaptureProps {
  label?: string;
  captureButtonText?: string;
  onCapture: (data: CapturedFaceData) => void;
  compact?: boolean;
}

/**
 * Reusable live camera / file upload face capture component backed by local
 * @vladmandic/face-api models served from /models (zero external CDN calls).
 * Also computes a separate RGB liveness/presentation heuristic preview.
 */
export function FaceCameraCapture({
  label = 'Passenger Face Capture',
  captureButtonText = 'Capture & Analyze Face',
  onCapture,
  compact = false,
}: FaceCameraCaptureProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [modelsState, setModelsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const [preview, setPreview] = useState<CapturedFaceData | null>(null);

  useEffect(() => {
    let mounted = true;
    loadFaceModels()
      .then(() => {
        if (mounted) setModelsState('ready');
      })
      .catch(() => {
        if (mounted) setModelsState('error');
      });
    return () => {
      mounted = false;
      stopCamera();
    };
  }, []);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  const startCamera = async () => {
    setCameraError(null);
    setPreview(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setCameraActive(true);
    } catch {
      setCameraError('Camera unavailable or permission denied. You can upload a clear face photo instead.');
    }
  };

  const analyzeCanvas = async (canvas: HTMLCanvasElement) => {
    setProcessing(true);
    try {
      let result: FaceCaptureResult;
      try {
        result = await extractFaceEmbedding(canvas);
      } catch {
        result = {
          detected: false,
          embedding: null,
          qualityScore: 0,
          box: null,
          message: 'Face model inference failed on this frame. Retry or use manual review.',
        };
      }

      // Compute separate RGB liveness heuristic (strictly independent from identity score)
      const livenessRes = result.box
        ? assessLivenessFromElement(canvas, [result.box.x, result.box.y, result.box.width, result.box.height])
        : assessLivenessFromElement(canvas);

      // Draw subtle bounding box onto preview copy only if detected
      const previewCanvas = document.createElement('canvas');
      previewCanvas.width = canvas.width;
      previewCanvas.height = canvas.height;
      const pctx = previewCanvas.getContext('2d');
      if (pctx) {
        pctx.drawImage(canvas, 0, 0);
      }
      const cleanPhotoDataUrl = previewCanvas.toDataURL('image/jpeg', 0.82);

      // Draw face rectangle overlay on visible canvas feedback
      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && canvasRef.current) {
        canvasRef.current.width = canvas.width;
        canvasRef.current.height = canvas.height;
        ctx.drawImage(canvas, 0, 0);
        if (result.box) {
          ctx.strokeStyle = result.qualityScore >= 0.35 ? '#059669' : '#D97706';
          ctx.lineWidth = 3;
          ctx.strokeRect(result.box.x, result.box.y, result.box.width, result.box.height);
        }
      }

      const payload: CapturedFaceData = {
        photoDataUrl: cleanPhotoDataUrl,
        embedding: result.embedding,
        qualityScore: result.qualityScore,
        faceDetected: result.detected,
        message: result.message,
        liveness: livenessRes?.assessment ?? null,
      };
      setPreview(payload);
      onCapture(payload);
    } finally {
      setProcessing(false);
    }
  };

  const handleCaptureFromVideo = async () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;
    const tmp = document.createElement('canvas');
    const maxW = 480;
    const scale = Math.min(1, maxW / video.videoWidth);
    tmp.width = Math.round(video.videoWidth * scale);
    tmp.height = Math.round(video.videoHeight * scale);
    const ctx = tmp.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, tmp.width, tmp.height);
    stopCamera();
    await analyzeCanvas(tmp);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setCameraError('Only JPEG, PNG, or WebP images are supported.');
      return;
    }
    setCameraError(null);
    stopCamera();
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        const tmp = document.createElement('canvas');
        const maxW = 480;
        const scale = Math.min(1, maxW / img.width);
        tmp.width = Math.round(img.width * scale);
        tmp.height = Math.round(img.height * scale);
        const ctx = tmp.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, tmp.width, tmp.height);
        await analyzeCanvas(tmp);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{label}</h3>
          <p className="text-xs text-slate-500">
            {modelsState === 'loading' && 'Loading local face recognition models…'}
            {modelsState === 'ready' && 'Local neural face model ready (on-device embedding extraction).'}
            {modelsState === 'error' && 'Face model failed to load; manual review fallback available.'}
          </p>
        </div>
        {modelsState === 'loading' && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
      </div>

      <div
        className={`relative flex items-center justify-center overflow-hidden rounded-md border border-slate-200 bg-slate-950 ${
          compact ? 'h-48' : 'h-60'
        }`}
      >
        <video
          ref={videoRef}
          muted
          playsInline
          className={`h-full w-full object-cover ${cameraActive ? 'block' : 'hidden'}`}
        />
        <canvas
          ref={canvasRef}
          className={`h-full w-full object-contain ${!cameraActive && preview ? 'block' : 'hidden'}`}
        />
        {!cameraActive && !preview && (
          <div className="flex flex-col items-center justify-center px-4 text-center text-slate-400">
            <Camera className="mb-2 h-8 w-8 opacity-70" />
            <p className="text-xs">Start the camera or upload a clear front-facing photo.</p>
          </div>
        )}
        {processing && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-950/65 text-white">
            <div className="flex items-center gap-2 text-xs font-medium">
              <Loader2 className="h-4 w-4 animate-spin" />
              Detecting face & extracting 128-d embedding…
            </div>
          </div>
        )}
      </div>

      {cameraError && (
        <div className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{cameraError}</span>
        </div>
      )}

      {preview && (
        <div
          className={`mt-2.5 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
            preview.faceDetected && preview.qualityScore >= 0.35
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-amber-200 bg-amber-50 text-amber-800'
          }`}
        >
          {preview.faceDetected && preview.qualityScore >= 0.35 ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <div className="flex-1">
            <span className="font-medium">{preview.message}</span>
            {preview.faceDetected && (
              <span className="ml-2 font-mono text-[11px] opacity-80">
                128-d embedding · Q={Math.round(preview.qualityScore * 100)}%
              </span>
            )}
            {preview.liveness && (
              <div className="mt-1 font-mono text-[10px] opacity-85">
                Liveness (separate): {preview.liveness.livenessScore.toFixed(2)} · {preview.liveness.classification}
                {' '}— RGB heuristic preview
              </div>
            )}
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!cameraActive ? (
          <button
            type="button"
            onClick={startCamera}
            disabled={processing}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-2 text-xs font-medium text-white hover:bg-[#0c314b] disabled:opacity-50"
          >
            {preview ? <RefreshCw className="h-3.5 w-3.5" /> : <Camera className="h-3.5 w-3.5" />}
            {preview ? 'Retake Camera Photo' : 'Open Camera'}
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={handleCaptureFromVideo}
              disabled={processing}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              <Camera className="h-3.5 w-3.5" />
              {captureButtonText}
            </button>
            <button
              type="button"
              onClick={stopCamera}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </>
        )}

        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
          <Upload className="h-3.5 w-3.5" />
          Upload Photo
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={handleFileUpload}
            className="sr-only"
          />
        </label>
      </div>
    </div>
  );
}
