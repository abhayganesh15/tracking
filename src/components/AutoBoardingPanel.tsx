import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Cpu,
  Database,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { ByteTracker, type ByteTrackedObject } from '../lib/byteTrack.ts';
import { extractAllFaceEmbeddings, loadFaceModels } from '../lib/faceEngine.ts';
import { assessLivenessFromElement } from '../lib/livenessEngine.ts';

interface AutoBoardingPanelProps {
  busCode: string;
  routeCode: string;
  stopName: string;
  deviceCode: string;
  busLat: number;
  busLng: number;
  onApproved?: () => void;
}

interface VectorStatus {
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

interface AutoBoardResult {
  eventId?: number;
  trackId: number;
  decision: string;
  ticketCode: string | null;
  passengerLabel?: string | null;
  vectorBackend: string;
  searchMs: number;
  identitySimilarity: number | null;
  runnerUpSimilarity: number | null;
  livenessScore: number;
  livenessClassification: string;
  livenessPassed: boolean;
  esp32Command: 'GREEN_APPROVE' | 'RED_REJECT' | 'AMBER_REVIEW';
  ledColor: 'green' | 'red' | 'amber';
  buzzerPattern: string;
  esp32CommandId?: number;
  reason: string;
  redeemed: boolean;
}

interface Esp32CmdRow {
  id: number;
  deviceCode: string;
  command: string;
  ledColor: string;
  buzzerPattern: string;
  ticketCode: string;
  reason: string;
  acknowledged: boolean;
  createdAt: string;
}

function decisionBadgeStyle(decision: string): string {
  if (decision === 'AUTO_APPROVED' || decision === 'DUPLICATE_TRACK') {
    return 'border-emerald-200 bg-emerald-50 text-emerald-800';
  }
  if (decision === 'LIVENESS_RETRY' || decision === 'AMBIGUOUS_MATCH' || decision === 'MANUAL_REVIEW') {
    return 'border-amber-200 bg-amber-50 text-amber-900';
  }
  return 'border-red-200 bg-red-50 text-red-800';
}

export function AutoBoardingPanel({
  busCode,
  routeCode,
  stopName,
  deviceCode,
  busLat,
  busLng,
  onApproved,
}: AutoBoardingPanelProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const loopTimerRef = useRef<number | null>(null);
  const prevLumaRef = useRef<Map<number, Uint8Array>>(new Map());
  const attemptsRef = useRef<Map<number, number>>(new Map());
  const trackerRef = useRef<ByteTracker>(new ByteTracker({ minHits: 1, checkCooldownMs: 6000 }));
  const processingRef = useRef(false);

  const [modelsReady, setModelsReady] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [scanActive, setScanActive] = useState(false);
  const [dryRun, setDryRun] = useState(false);
  const [cosineThreshold, setCosineThreshold] = useState(0.72);
  const [livenessThreshold, setLivenessThreshold] = useState(0.55);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [vectorStatus, setVectorStatus] = useState<VectorStatus | null>(null);
  const [tracks, setTracks] = useState<ByteTrackedObject[]>([]);
  const [results, setResults] = useState<AutoBoardResult[]>([]);
  const [espCommands, setEspCommands] = useState<Esp32CmdRow[]>([]);
  const [activeLed, setActiveLed] = useState<'green' | 'amber' | 'red' | 'idle'>('idle');
  const [activeBuzzer, setActiveBuzzer] = useState<string>('silent');
  const [busyFrame, setBusyFrame] = useState(false);

  const loadVectorAndCommands = useCallback(async () => {
    try {
      const [vsRes, cmdRes] = await Promise.all([
        authFetch('/api/vector/status'),
        authFetch(`/api/devices/${encodeURIComponent(deviceCode)}/commands`),
      ]);
      if (vsRes.ok) setVectorStatus(await vsRes.json());
      if (cmdRes.ok) {
        const d = await cmdRes.json();
        const recent = (d.recent ?? []) as Esp32CmdRow[];
        setEspCommands(recent);
        if (recent[0]) {
          setActiveLed(
            recent[0].ledColor === 'green'
              ? 'green'
              : recent[0].ledColor === 'red'
                ? 'red'
                : 'amber',
          );
          setActiveBuzzer(recent[0].buzzerPattern);
        }
      }
    } catch {
      // silent retry
    }
  }, [deviceCode]);

  useEffect(() => {
    loadFaceModels()
      .then(() => setModelsReady(true))
      .catch(() => setStatusMsg('Face models failed to load. Check /models directory.'));
    loadVectorAndCommands();
    const timer = window.setInterval(loadVectorAndCommands, 5000);
    return () => {
      window.clearInterval(timer);
      stopAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadVectorAndCommands]);

  const stopAll = () => {
    if (loopTimerRef.current !== null) {
      window.clearInterval(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    setScanActive(false);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  const startWebcam = async () => {
    setStatusMsg(null);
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
      trackerRef.current.reset();
      prevLumaRef.current.clear();
      attemptsRef.current.clear();
      setCameraActive(true);
    } catch {
      setStatusMsg('Camera unavailable. Upload a crowd/boarding photo or video frame instead.');
    }
  };

  const processVisualFrame = async (source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement, width: number, height: number) => {
    if (processingRef.current || width === 0 || height === 0) return;
    processingRef.current = true;
    setBusyFrame(true);

    try {
      const faces = await extractAllFaceEmbeddings(source, 0.38);
      const tracked = trackerRef.current.update(
        faces.map((f) => ({ bbox: f.box, score: f.score, label: 'face' })),
      );

      // Draw overlay boxes with temporary ByteTrack IDs
      const canvas = overlayRef.current;
      if (canvas) {
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(source, 0, 0, width, height);
          for (const tr of tracked) {
            const color =
              tr.boardedState === 'approved'
                ? '#059669'
                : tr.boardedState === 'rejected'
                  ? '#DC2626'
                  : tr.boardedState === 'retry' || tr.boardedState === 'review'
                    ? '#D97706'
                    : '#0284C7';
            ctx.strokeStyle = color;
            ctx.lineWidth = 3;
            ctx.strokeRect(tr.bbox[0], tr.bbox[1], tr.bbox[2], tr.bbox[3]);
            ctx.fillStyle = color;
            ctx.fillRect(tr.bbox[0], Math.max(0, tr.bbox[1] - 20), 112, 20);
            ctx.fillStyle = '#FFFFFF';
            ctx.font = 'bold 11px monospace';
            const label = tr.linkedTicketCode ? `#T${tr.trackId} ${tr.linkedTicketCode.slice(0, 7)}` : `#T${tr.trackId} ${tr.boardedState}`;
            ctx.fillText(label, tr.bbox[0] + 4, Math.max(13, tr.bbox[1] - 6));
          }
        }
      }

      const itemsToCheck: Array<Record<string, unknown>> = [];
      const nowMs = Date.now();

      for (let i = 0; i < tracked.length && itemsToCheck.length < 20; i++) {
        const tr = tracked[i];
        if (!trackerRef.current.shouldCheckTrack(tr.trackId, nowMs)) continue;

        // Find matching face descriptor by closest bbox center
        const cx = tr.bbox[0] + tr.bbox[2] / 2;
        const cy = tr.bbox[1] + tr.bbox[3] / 2;
        let bestFace = faces[0];
        let bestDist = Infinity;
        for (const f of faces) {
          const fx = f.box[0] + f.box[2] / 2;
          const fy = f.box[1] + f.box[3] / 2;
          const d = Math.hypot(cx - fx, cy - fy);
          if (d < bestDist) {
            bestDist = d;
            bestFace = f;
          }
        }
        if (!bestFace) continue;

        // Separate RGB liveness heuristic per track
        const prevLuma = prevLumaRef.current.get(tr.trackId) ?? null;
        const liv = assessLivenessFromElement(source, bestFace.box, prevLuma, livenessThreshold);
        if (liv) prevLumaRef.current.set(tr.trackId, liv.luma);

        const attempt = (attemptsRef.current.get(tr.trackId) ?? 0) + 1;
        attemptsRef.current.set(tr.trackId, attempt);

        trackerRef.current.annotateTrack(tr.trackId, { boardedState: 'processing', lastCheckAt: nowMs });

        itemsToCheck.push({
          busCode,
          routeCode,
          stopName,
          trackSessionId: trackerRef.current.sessionId,
          trackId: tr.trackId,
          embedding: bestFace.embedding,
          livenessScore: liv?.assessment.livenessScore ?? 0.35,
          livenessClassification: liv?.assessment.classification ?? 'UNCERTAIN',
          livenessPassed: liv?.assessment.passed ?? false,
          livenessCues: liv?.assessment.cues ?? {},
          livenessAttempt: attempt,
          livenessModelVersion: liv?.assessment.modelVersion ?? 'rgb_heuristic_browser_v1',
          cosineThreshold,
          livenessThreshold,
          latitude: busLat,
          longitude: busLng,
          dryRun,
        });
      }

      if (itemsToCheck.length > 0) {
        const res = await authFetch('/api/ai/multi-frame-check', {
          method: 'POST',
          body: JSON.stringify({ items: itemsToCheck }),
        });
        if (res.ok) {
          const data = (await res.json()) as { results: AutoBoardResult[] };
          const batch = data.results ?? [];
          let anyApproved = false;

          for (const r of batch) {
            if (r.decision === 'AUTO_APPROVED' || r.decision === 'DUPLICATE_TRACK') {
              anyApproved = anyApproved || r.redeemed;
              trackerRef.current.annotateTrack(r.trackId, {
                boardedState: 'approved',
                linkedTicketCode: r.ticketCode ?? undefined,
                identitySimilarity: r.identitySimilarity ?? undefined,
                livenessScore: r.livenessScore,
                livenessClassification: r.livenessClassification,
                decisionReason: r.reason,
              });
            } else if (r.decision === 'LIVENESS_RETRY') {
              trackerRef.current.annotateTrack(r.trackId, {
                boardedState: 'retry',
                linkedTicketCode: r.ticketCode ?? undefined,
                identitySimilarity: r.identitySimilarity ?? undefined,
                livenessScore: r.livenessScore,
                livenessClassification: r.livenessClassification,
                decisionReason: r.reason,
              });
            } else if (r.decision === 'AMBIGUOUS_MATCH' || r.decision === 'MANUAL_REVIEW') {
              trackerRef.current.annotateTrack(r.trackId, {
                boardedState: 'review',
                linkedTicketCode: r.ticketCode ?? undefined,
                identitySimilarity: r.identitySimilarity ?? undefined,
                livenessScore: r.livenessScore,
                livenessClassification: r.livenessClassification,
                decisionReason: r.reason,
              });
            } else {
              trackerRef.current.annotateTrack(r.trackId, {
                boardedState: 'rejected',
                identitySimilarity: r.identitySimilarity ?? undefined,
                livenessScore: r.livenessScore,
                livenessClassification: r.livenessClassification,
                decisionReason: r.reason,
              });
            }

            setActiveLed(r.ledColor);
            setActiveBuzzer(r.buzzerPattern);
          }

          setResults((prev) => [...batch, ...prev].slice(0, 30));
          if (anyApproved && onApproved) onApproved();
          loadVectorAndCommands();
        }
      }

      setTracks(trackerRef.current.getAllTracks());
      if (faces.length === 0) {
        setStatusMsg('No faces detected in frame. Move riders closer to camera or upload a clearer photo.');
      } else {
        setStatusMsg(`Tracked ${tracked.length} face(s) via ByteTrack · checked ${itemsToCheck.length} new track(s).`);
      }
    } catch {
      setStatusMsg('Auto-boarding inference error. Manual verification fallback remains available.');
    } finally {
      processingRef.current = false;
      setBusyFrame(false);
    }
  };

  const toggleLiveScan = () => {
    if (scanActive) {
      if (loopTimerRef.current !== null) {
        window.clearInterval(loopTimerRef.current);
        loopTimerRef.current = null;
      }
      setScanActive(false);
      return;
    }
    if (!cameraActive || !videoRef.current) return;
    setScanActive(true);
    loopTimerRef.current = window.setInterval(() => {
      const v = videoRef.current;
      if (v && v.videoWidth > 0) {
        processVisualFrame(v, v.videoWidth, v.videoHeight);
      }
    }, 1500);
  };

  const handleUploadPhoto = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopAll();
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        trackerRef.current.reset();
        prevLumaRef.current.clear();
        attemptsRef.current.clear();
        const maxW = 640;
        const scale = Math.min(1, maxW / img.width);
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const ctx = tmp.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, w, h);
          await processVisualFrame(tmp, w, h);
        }
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleAckCommand = async (cmd: Esp32CmdRow) => {
    try {
      await authFetch(`/api/devices/${encodeURIComponent(deviceCode)}/ack`, {
        method: 'POST',
        body: JSON.stringify({
          commandId: cmd.id,
          ledState: cmd.ledColor,
          buzzerPlayed: true,
          statusMessage: 'Simulated ESP32 LED/buzzer feedback executed.',
        }),
      });
      loadVectorAndCommands();
    } catch {
      // ignore
    }
  };

  const stats = trackerRef.current.getStats();

  return (
    <div className="space-y-4">
      {/* Vector Index & Pipeline Honesty Strip */}
      <div className="grid gap-3 md:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
              <Database className="h-3.5 w-3.5 text-[#0F3D5E]" />
              Vector Index Backend
            </span>
            <span className="font-mono text-[10px] font-bold uppercase text-sky-800">
              {vectorStatus?.backend ?? 'loading'}
            </span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-slate-600 tabular-nums">
            {vectorStatus?.activeVectors ?? 0} active · {vectorStatus?.purgedVectors ?? 0} purged · dim{' '}
            {vectorStatus?.dimensionsPresent.join('/') || '128'}
          </p>
          <p className="mt-1 text-[10px] text-slate-500">
            {vectorStatus?.backend === 'qdrant'
              ? 'Live Qdrant HNSW cosine search connected.'
              : 'PostgreSQL exact cosine fallback active (set QDRANT_URL or Docker for Qdrant).'}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
              <Cpu className="h-3.5 w-3.5 text-[#0F3D5E]" />
              ESP32 LED &amp; Buzzer (Sim)
            </span>
            <span className="font-mono text-[10px] text-slate-500">{deviceCode}</span>
          </div>
          <div className="mt-2 flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span
                className={`h-3.5 w-3.5 rounded-full border ${
                  activeLed === 'green'
                    ? 'border-emerald-600 bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]'
                    : 'border-slate-300 bg-slate-100'
                }`}
                title="Green LED (GPIO 25) — Approved"
              />
              <span
                className={`h-3.5 w-3.5 rounded-full border ${
                  activeLed === 'amber'
                    ? 'border-amber-600 bg-amber-400 shadow-[0_0_8px_rgba(245,158,11,0.8)]'
                    : 'border-slate-300 bg-slate-100'
                }`}
                title="Amber LED — Retry / Manual Review"
              />
              <span
                className={`h-3.5 w-3.5 rounded-full border ${
                  activeLed === 'red'
                    ? 'border-red-700 bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.8)]'
                    : 'border-slate-300 bg-slate-100'
                }`}
                title="Red LED (GPIO 26) — Rejected"
              />
            </div>
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-700">
              <Volume2 className="h-3 w-3" />
              {activeBuzzer}
            </span>
          </div>
          <p className="mt-1 text-[10px] text-slate-500">
            Green=double_chirp · Amber=triple_pulse · Red=long_tone
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-900">ByteTrack Session Stats</span>
            <span className="font-mono text-[10px] text-slate-400">{trackerRef.current.sessionId}</span>
          </div>
          <div className="mt-1.5 grid grid-cols-4 gap-1 text-center font-mono text-[11px] tabular-nums">
            <div className="rounded bg-slate-50 py-1">
              <div className="font-bold text-slate-900">{stats.active}</div>
              <div className="text-[9px] text-slate-500">Active</div>
            </div>
            <div className="rounded bg-emerald-50 py-1">
              <div className="font-bold text-emerald-700">{stats.approved}</div>
              <div className="text-[9px] text-emerald-700">OK</div>
            </div>
            <div className="rounded bg-amber-50 py-1">
              <div className="font-bold text-amber-700">{stats.retry + stats.review}</div>
              <div className="text-[9px] text-amber-700">Review</div>
            </div>
            <div className="rounded bg-slate-50 py-1">
              <div className="font-bold text-slate-700">{results.length}</div>
              <div className="text-[9px] text-slate-500">Checks</div>
            </div>
          </div>
        </div>
      </div>

      {/* Main Split: Multi-Person Camera + Results */}
      <div className="grid gap-4 lg:grid-cols-5">
        <section className="rounded-lg border border-slate-200 bg-white p-4 lg:col-span-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Multi-Passenger Auto-Boarding (No QR Required)
              </h2>
              <p className="text-[11px] text-slate-500">
                ByteTrack temporary IDs + 1:N face vector search + <strong>separate</strong> RGB liveness check.
              </p>
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
                className="rounded border-slate-300 accent-[#0F3D5E]"
              />
              Dry run (do not redeem)
            </label>
          </div>

          <div className="relative flex h-72 items-center justify-center overflow-hidden rounded-md border border-slate-200 bg-slate-950">
            <video
              ref={videoRef}
              muted
              playsInline
              className={`h-full w-full object-contain ${cameraActive && !scanActive ? 'block' : 'hidden'}`}
            />
            <canvas
              ref={overlayRef}
              className={`h-full w-full object-contain ${scanActive || tracks.length > 0 ? 'block' : 'hidden'}`}
            />
            {!cameraActive && tracks.length === 0 && (
              <div className="px-6 text-center text-xs text-slate-400">
                <Camera className="mx-auto mb-2 h-8 w-8 opacity-60" />
                Start the boarding door camera OR upload a photo containing one or multiple passengers.
              </div>
            )}
            {busyFrame && (
              <div className="absolute right-2 top-2 inline-flex items-center gap-1.5 rounded bg-slate-900/80 px-2.5 py-1 text-[11px] font-medium text-white">
                <Loader2 className="h-3 w-3 animate-spin" />
                Processing frame…
              </div>
            )}
          </div>

          {/* Controls */}
          <div className="flex flex-wrap items-center gap-2">
            {!cameraActive ? (
              <button
                type="button"
                disabled={!modelsReady}
                onClick={startWebcam}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0c314b] disabled:opacity-50"
              >
                <Camera className="h-3.5 w-3.5" />
                Open Door Camera
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={toggleLiveScan}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold text-white ${
                    scanActive ? 'bg-red-600 hover:bg-red-700' : 'bg-emerald-700 hover:bg-emerald-800'
                  }`}
                >
                  {scanActive ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  {scanActive ? 'Stop Auto-Scan' : 'Start Live Auto-Scan'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const v = videoRef.current;
                    if (v && v.videoWidth > 0) processVisualFrame(v, v.videoWidth, v.videoHeight);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  Scan Single Frame
                </button>
                <button
                  type="button"
                  onClick={stopAll}
                  className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 hover:bg-slate-50"
                >
                  Close
                </button>
              </>
            )}

            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
              <Upload className="h-3.5 w-3.5" />
              Analyze Boarding Photo
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleUploadPhoto}
                className="sr-only"
              />
            </label>

            <button
              type="button"
              onClick={() => {
                trackerRef.current.reset();
                prevLumaRef.current.clear();
                attemptsRef.current.clear();
                setTracks([]);
                setStatusMsg('Track session reset.');
              }}
              className="ml-auto inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-2 text-xs text-slate-600 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reset Tracks
            </button>
          </div>

          {/* Threshold Sliders */}
          <div className="grid gap-3 rounded-md border border-slate-100 bg-slate-50 p-3 text-xs sm:grid-cols-2">
            <div>
              <div className="flex justify-between">
                <span className="font-medium text-slate-700">Identity Cosine Threshold</span>
                <span className="font-mono font-bold text-slate-900">{cosineThreshold.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={0.5}
                max={0.92}
                step={0.01}
                value={cosineThreshold}
                onChange={(e) => setCosineThreshold(Number(e.target.value))}
                className="mt-1 w-full accent-[#0F3D5E]"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="font-medium text-slate-700">Separate Liveness Threshold</span>
                <span className="font-mono font-bold text-slate-900">{livenessThreshold.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={0.3}
                max={0.85}
                step={0.01}
                value={livenessThreshold}
                onChange={(e) => setLivenessThreshold(Number(e.target.value))}
                className="mt-1 w-full accent-[#0F3D5E]"
              />
            </div>
          </div>

          {statusMsg && <p className="text-[11px] text-slate-600">{statusMsg}</p>}

          <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-2.5 text-[11px] text-amber-900">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              <strong>Honest AI Note:</strong> In-browser mode uses local 128-d face-api descriptors + multi-cue RGB
              liveness heuristics (NOT MiniFASNet ONNX or 512-d ArcFace). A single failed liveness check triggers{' '}
              <strong>LIVENESS_RETRY</strong> — never permanent rejection. For ArcFace + MiniFASNet + YOLO + Qdrant,
              deploy <code className="font-mono">python-ai-service/</code> via <code className="font-mono">docker-compose.yml</code>.
            </span>
          </div>
        </section>

        {/* Right Panel: Live Decisions + ESP32 Queue */}
        <div className="space-y-4 lg:col-span-2">
          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-4 py-2.5">
              <h3 className="text-xs font-bold text-slate-900">Per-Track Auto-Boarding Decisions</h3>
            </div>
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 text-xs">
              {results.length === 0 ? (
                <p className="p-6 text-center text-slate-400">
                  Scan a boarding camera frame or photo to see separate identity &amp; liveness decisions.
                </p>
              ) : (
                results.map((r, i) => (
                  <div key={`${r.trackId}-${r.eventId ?? i}`} className="p-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-slate-900">
                        Track #T{r.trackId} {r.ticketCode ? `· ${r.ticketCode}` : ''}
                      </span>
                      <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${decisionBadgeStyle(r.decision)}`}>
                        {r.decision}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-x-3 font-mono text-[10px] text-slate-600 tabular-nums">
                      <span>ID: {r.identitySimilarity !== null ? r.identitySimilarity.toFixed(3) : '—'}</span>
                      <span>
                        Liveness: {r.livenessScore.toFixed(2)} ({r.livenessClassification})
                      </span>
                      <span>{r.vectorBackend} · {r.searchMs}ms</span>
                    </div>
                    <p className="text-[11px] text-slate-500">{r.reason}</p>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
              <h3 className="text-xs font-bold text-slate-900">ESP32 LED/Buzzer Command Queue</h3>
              <button
                type="button"
                onClick={loadVectorAndCommands}
                className="text-[11px] font-medium text-[#0F3D5E] hover:underline"
              >
                Refresh
              </button>
            </div>
            <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs">
              {espCommands.length === 0 ? (
                <p className="p-5 text-center text-slate-400">No hardware commands queued yet.</p>
              ) : (
                espCommands.map((cmd) => (
                  <div key={cmd.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-mono text-[11px] font-bold">
                        <span
                          className={`inline-block h-2.5 w-2.5 rounded-full ${
                            cmd.ledColor === 'green'
                              ? 'bg-emerald-500'
                              : cmd.ledColor === 'red'
                                ? 'bg-red-500'
                                : 'bg-amber-400'
                          }`}
                        />
                        {cmd.command}
                      </div>
                      <p className="truncate text-[10px] text-slate-500">
                        {cmd.buzzerPattern} · {cmd.ticketCode || 'unmatched'}
                      </p>
                    </div>
                    {cmd.acknowledged ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-semibold text-emerald-700">
                        <CheckCircle2 className="h-3 w-3" /> ACK
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleAckCommand(cmd)}
                        className="shrink-0 rounded border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-[#0F3D5E] hover:bg-slate-50"
                      >
                        Sim ACK
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>

          <div className="flex items-center gap-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-600">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span>Need manual lookup or printed ticket entry? Switch to the Verify Boarding tab anytime.</span>
          </div>
        </div>
      </div>
    </div>
  );
}
