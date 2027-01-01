import { useEffect, useRef, useState } from 'react';
import { Camera, Download, Play, Square, Upload, Video } from 'lucide-react';
import type { CameraRecord } from '../types.ts';
import { loadPersonDetector, detectPeople } from '../lib/detector.ts';
import { SortTracker, computeColorForTrackId } from '../lib/sort.ts';
import { LineCounter } from '../lib/lineCounter.ts';
import { authFetch } from '../lib/firebase.ts';

interface Props {
  camera: CameraRecord;
  isAdmin: boolean;
  onEventRecorded: () => void;
  onConfigSaved: (updated: CameraRecord) => void;
}

export function CameraFeedPanel({ camera, isAdmin, onEventRecorded, onConfigSaved }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const runningRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const trackerRef = useRef(new SortTracker({ maxAge: 6, minHits: 2, iouThreshold: 0.25 }));
  const lineCounterRef = useRef(new LineCounter());
  const sessionIdRef = useRef(`${camera.cameraCode}-${Date.now()}`);
  const lastDetectionPostRef = useRef(0);

  const [sourceMode, setSourceMode] = useState<'upload' | 'webcam'>(
    camera.sourceType === 'webcam' ? 'webcam' : 'upload',
  );
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [loadingModel, setLoadingModel] = useState(false);
  const [backendLabel, setBackendLabel] = useState('CPU/WebGL');
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordedDownloadUrl, setRecordedDownloadUrl] = useState<string | null>(null);

  // Calibration controls
  const [lineY, setLineY] = useState(camera.lineY1);
  const [entryDirection, setEntryDirection] = useState<'positive' | 'negative'>(camera.entryDirection);
  const [confThres, setConfThres] = useState(camera.confThreshold);
  const [targetFps, setTargetFps] = useState(camera.targetFps);
  const [blurFaces, setBlurFaces] = useState(camera.blurFaces);
  const [colorBox, setColorBox] = useState(camera.colorBox);

  // Live session counters
  const [peopleInFrame, setPeopleInFrame] = useState(0);
  const [sessionBoarded, setSessionBoarded] = useState(0);
  const [sessionAlighted, setSessionAlighted] = useState(0);
  const [lastInferenceMs, setLastInferenceMs] = useState(0);
  const [lastEventNote, setLastEventNote] = useState<string | null>(null);
  const [savingCalib, setSavingCalib] = useState(false);

  const cfgRef = useRef({ lineY, entryDirection, confThres, targetFps, blurFaces, colorBox });
  cfgRef.current = { lineY, entryDirection, confThres, targetFps, blurFaces, colorBox };

  useEffect(() => {
    return () => {
      stopProcessing();
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      if (recordedDownloadUrl) URL.revokeObjectURL(recordedDownloadUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function stopProcessing() {
    runningRef.current = false;
    setRunning(false);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
      setRecording(false);
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.pause();
    }
  }

  function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    stopProcessing();
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    const nextUrl = URL.createObjectURL(file);
    setVideoUrl(nextUrl);
    setSourceMode('upload');
    setError(null);
    trackerRef.current.reset();
    lineCounterRef.current.reset();
    setSessionBoarded(0);
    setSessionAlighted(0);
    sessionIdRef.current = `${camera.cameraCode}-${Date.now()}`;
  }

  async function saveCalibration() {
    setSavingCalib(true);
    setError(null);
    try {
      const res = await authFetch(`/api/cameras/${camera.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          lineY1: lineY,
          lineY2: lineY,
          entryDirection,
          confThreshold: confThres,
          targetFps,
          blurFaces,
          colorBox,
        }),
      });
      if (!res.ok) throw new Error('Failed to save calibration');
      const data = await res.json();
      onConfigSaved(data.camera);
      setLastEventNote('Calibration saved to PostgreSQL.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save calibration');
    } finally {
      setSavingCalib(false);
    }
  }

  async function startProcessing() {
    setError(null);
    const video = videoRef.current;
    if (!video) return;

    try {
      setLoadingModel(true);
      const { model, backend } = await loadPersonDetector();
      setBackendLabel(backend.toUpperCase());
      setLoadingModel(false);

      if (sourceMode === 'webcam') {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 360 } },
          audio: false,
        });
        streamRef.current = stream;
        video.srcObject = stream;
        video.muted = true;
        await video.play();
      } else {
        if (!videoUrl) {
          setError('Select an MP4 or WebM video file first, or switch to WebCam.');
          return;
        }
        video.srcObject = null;
        video.src = videoUrl;
        video.muted = true;
        await video.play();
      }

      trackerRef.current.reset();
      lineCounterRef.current.reset();
      sessionIdRef.current = `${camera.cameraCode}-${Date.now()}`;
      setSessionBoarded(0);
      setSessionAlighted(0);
      runningRef.current = true;
      setRunning(true);

      const processLoop = async () => {
        if (!runningRef.current) return;
        const vid = videoRef.current;
        const canvas = canvasRef.current;
        if (!vid || !canvas || vid.readyState < 2) {
          timerRef.current = window.setTimeout(processLoop, 100);
          return;
        }

        const w = vid.videoWidth || 640;
        const h = vid.videoHeight || 360;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        // Draw raw frame
        ctx.drawImage(vid, 0, 0, w, h);

        const cfg = cfgRef.current;
        const { boxes, inferenceMs } = await detectPeople(model, vid, cfg.confThres);
        setLastInferenceMs(inferenceMs);
        setPeopleInFrame(boxes.length);

        // Apply optional privacy blur on detected person regions (obj_det_and_trk.py --blur-obj)
        if (cfg.blurFaces && boxes.length > 0) {
          ctx.save();
          ctx.filter = 'blur(12px)';
          for (const b of boxes) {
            const bw = Math.max(1, b.x2 - b.x1);
            const bh = Math.max(1, b.y2 - b.y1);
            ctx.drawImage(vid, b.x1, b.y1, bw, bh, b.x1, b.y1, bw, bh);
          }
          ctx.restore();
        }

        // Update dedicated per-camera SORT tracker
        const tracks = trackerRef.current.update(boxes);

        // Draw virtual door counting line
        const lineYpx = cfg.lineY * h;
        const lx1 = camera.lineX1 * w;
        const lx2 = camera.lineX2 * w;
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 3;
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.moveTo(lx1, lineYpx);
        ctx.lineTo(lx2, lineYpx);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(lx1, Math.max(0, lineYpx - 22), 210, 19);
        ctx.fillStyle = '#fbbf24';
        ctx.font = '600 11px JetBrains Mono, monospace';
        ctx.fillText(
          `DOOR LINE · IN=${cfg.entryDirection === 'positive' ? 'DOWN' : 'UP'}`,
          lx1 + 6,
          Math.max(13, lineYpx - 8),
        );
        ctx.restore();

        // Draw centroid trails and bounding boxes
        for (const trk of tracks) {
          const stroke = cfg.colorBox ? computeColorForTrackId(trk.id) : '#00bfff';
          if (trk.centroids.length > 1) {
            ctx.beginPath();
            ctx.strokeStyle = cfg.colorBox ? stroke : 'rgb(124, 252, 0)';
            ctx.lineWidth = 2.5;
            ctx.moveTo(trk.centroids[0][0], trk.centroids[0][1]);
            for (let i = 1; i < trk.centroids.length; i++) {
              ctx.lineTo(trk.centroids[i][0], trk.centroids[i][1]);
            }
            ctx.stroke();
          }

          const bw = trk.x2 - trk.x1;
          const bh = trk.y2 - trk.y1;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 2;
          ctx.strokeRect(trk.x1, trk.y1, bw, bh);

          const label = `ID ${trk.id} · ${(trk.score * 100).toFixed(0)}%`;
          ctx.font = '600 12px JetBrains Mono, monospace';
          const tw = ctx.measureText(label).width;
          ctx.fillStyle = stroke;
          ctx.fillRect(trk.x1, Math.max(0, trk.y1 - 20), tw + 10, 19);
          ctx.fillStyle = '#0f172a';
          ctx.fillText(label, trk.x1 + 5, Math.max(14, trk.y1 - 6));

          ctx.fillStyle = stroke;
          ctx.beginPath();
          ctx.arc(trk.cx, trk.cy, 4, 0, Math.PI * 2);
          ctx.fill();
        }

        // Check door-line crossings (strictly deduplicated per track ID)
        const crossings = lineCounterRef.current.processTracks(tracks, w, h, {
          x1: camera.lineX1,
          y1: cfg.lineY,
          x2: camera.lineX2,
          y2: cfg.lineY,
          entryDirection: cfg.entryDirection,
        });

        for (const ev of crossings) {
          if (ev.direction === 'boarding') setSessionBoarded((n) => n + 1);
          else setSessionAlighted((n) => n + 1);

          setLastEventNote(
            `${ev.direction.toUpperCase()} · Track #${ev.trackId} (${(ev.confidence * 100).toFixed(0)}%${ev.uncertain ? ', uncertain' : ''})`,
          );

          const snap = canvas.toDataURL('image/jpeg', 0.65);
          void authFetch('/api/camera-events', {
            method: 'POST',
            body: JSON.stringify({
              cameraId: camera.id,
              eventType: ev.direction,
              trackId: ev.trackId,
              trackSessionId: sessionIdRef.current,
              confidence: ev.confidence,
              uncertain: ev.uncertain,
              frameTimestamp: new Date().toISOString(),
              snapshotDataUrl: snap.length < 300_000 ? snap : undefined,
              notes: `${camera.cameraCode} line crossing`,
            }),
          }).then(() => onEventRecorded());
        }

        // Periodically persist summary detection heartbeat (max every 4s)
        const nowMs = Date.now();
        if (nowMs - lastDetectionPostRef.current > 4000) {
          lastDetectionPostRef.current = nowMs;
          const avgConf =
            boxes.length > 0 ? boxes.reduce((a, b) => a + b.score, 0) / boxes.length : 0;
          void authFetch('/api/detections', {
            method: 'POST',
            body: JSON.stringify({
              cameraId: camera.id,
              personCount: boxes.length,
              avgConfidence: Number(avgConf.toFixed(3)),
              modelName: 'coco-ssd-lite-mobilenet-v2',
              inferenceMs,
              boxesJson: JSON.stringify(
                boxes.slice(0, 15).map((b) => [
                  Math.round(b.x1),
                  Math.round(b.y1),
                  Math.round(b.x2),
                  Math.round(b.y2),
                  Number(b.score.toFixed(2)),
                ]),
              ),
            }),
          });
        }

        if (vid.ended && sourceMode === 'upload') {
          stopProcessing();
          setLastEventNote('Video processing complete.');
          return;
        }

        const delayMs = Math.max(80, Math.round(1000 / Math.max(1, cfg.targetFps)));
        timerRef.current = window.setTimeout(processLoop, delayMs);
      };

      void processLoop();
    } catch (err) {
      setLoadingModel(false);
      stopProcessing();
      setError(
        err instanceof Error
          ? err.message
          : 'Could not start video stream. Ensure camera permission or valid video file.',
      );
    }
  }

  function toggleRecording() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    try {
      const stream = canvas.captureStream(Math.max(4, targetFps));
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
      recordedChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordedChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, { type: 'video/webm' });
        if (recordedDownloadUrl) URL.revokeObjectURL(recordedDownloadUrl);
        setRecordedDownloadUrl(URL.createObjectURL(blob));
      };
      recorder.start();
      recorderRef.current = recorder;
      setRecording(true);
    } catch {
      setError('MediaRecorder WebM export is not supported in this browser.');
    }
  }

  async function recordDemoCrossing(direction: 'boarding' | 'alighting') {
    setError(null);
    const canvas = canvasRef.current;
    const snap = canvas && running ? canvas.toDataURL('image/jpeg', 0.6) : undefined;
    try {
      const res = await authFetch('/api/camera-events', {
        method: 'POST',
        body: JSON.stringify({
          cameraId: camera.id,
          eventType: direction,
          trackId: Math.floor(100 + Math.random() * 899),
          trackSessionId: sessionIdRef.current,
          confidence: 0.88,
          uncertain: false,
          snapshotDataUrl: snap && snap.length < 300_000 ? snap : undefined,
          notes: `Manual door event verification (${camera.cameraCode})`,
        }),
      });
      if (!res.ok) throw new Error('Failed to record crossing event');
      if (direction === 'boarding') setSessionBoarded((n) => n + 1);
      else setSessionAlighted((n) => n + 1);
      setLastEventNote(`Recorded ${direction} event and refreshed reconciliation.`);
      onEventRecorded();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record event');
    }
  }

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{camera.cameraCode}</h3>
          <p className="text-xs text-slate-500">
            {camera.position === 'front' ? 'Front door' : 'Rear door'} · Status: {camera.status} · Engine: {backendLabel}
          </p>
        </div>
        <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-md text-xs">
          <button
            type="button"
            onClick={() => setSourceMode('upload')}
            className={`px-2.5 py-1 rounded whitespace-nowrap ${
              sourceMode === 'upload' ? 'bg-white text-slate-900 font-medium shadow-xs' : 'text-slate-600'
            }`}
          >
            Video File
          </button>
          <button
            type="button"
            onClick={() => setSourceMode('webcam')}
            className={`px-2.5 py-1 rounded whitespace-nowrap ${
              sourceMode === 'webcam' ? 'bg-white text-slate-900 font-medium shadow-xs' : 'text-slate-600'
            }`}
          >
            WebCam
          </button>
        </div>
      </div>

      {/* Video canvas viewport */}
      <div className="relative bg-slate-950 aspect-video flex items-center justify-center">
        <video ref={videoRef} playsInline className="hidden" />
        <canvas
          ref={canvasRef}
          className={`w-full h-full object-contain ${running ? 'block' : 'hidden'}`}
        />
        {!running && (
          <div className="text-center px-6 text-slate-300">
            <Video className="w-8 h-8 mx-auto mb-2 text-slate-500" />
            <p className="text-sm font-medium text-slate-200">
              {loadingModel
                ? 'Loading lightweight person detection model...'
                : videoUrl
                  ? 'Video loaded and ready to track'
                  : sourceMode === 'webcam'
                    ? 'Ready to capture live WebCam feed'
                    : 'Upload an MP4/WebM CCTV clip to start tracking'}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              Runs person-only detection + SORT Kalman tracking on CPU/WebGL without facial recognition.
            </p>
          </div>
        )}
      </div>

      {error && (
        <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-xs text-red-700">{error}</div>
      )}

      {/* Primary controls */}
      <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center gap-2">
        {sourceMode === 'upload' && (
          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-md cursor-pointer whitespace-nowrap">
            <Upload className="w-3.5 h-3.5" />
            Choose Video
            <input
              type="file"
              accept="video/mp4,video/webm,video/quicktime"
              className="hidden"
              onChange={handleFileSelected}
            />
          </label>
        )}

        {!running ? (
          <button
            type="button"
            disabled={loadingModel}
            onClick={() => void startProcessing()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F3D5E] hover:bg-[#0B2D46] text-white rounded-md disabled:opacity-60 whitespace-nowrap"
          >
            {sourceMode === 'webcam' ? <Camera className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {loadingModel ? 'Loading Model...' : 'Start Tracking'}
          </button>
        ) : (
          <button
            type="button"
            onClick={stopProcessing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-red-600 hover:bg-red-700 text-white rounded-md whitespace-nowrap"
          >
            <Square className="w-3.5 h-3.5" />
            Stop
          </button>
        )}

        {running && (
          <button
            type="button"
            onClick={toggleRecording}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
              recording ? 'bg-amber-600 text-white' : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
            }`}
          >
            {recording ? 'Stop Recording' : 'Record Annotated Video'}
          </button>
        )}

        {recordedDownloadUrl && (
          <a
            href={recordedDownloadUrl}
            download={`${camera.cameraCode.toLowerCase()}-tracked.webm`}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white rounded-md whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Download WebM
          </a>
        )}

        <div className="ml-auto flex items-center gap-3 text-xs font-mono tabular-nums text-slate-700">
          <span>In frame: <strong>{peopleInFrame}</strong></span>
          <span>Boarded: <strong className="text-emerald-700">{sessionBoarded}</strong></span>
          <span>Alighted: <strong className="text-amber-700">{sessionAlighted}</strong></span>
          <span>{lastInferenceMs}ms</span>
        </div>
      </div>

      {/* Door-line calibration & options */}
      <div className="px-4 py-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
        <label className="space-y-1">
          <div className="flex justify-between text-slate-600">
            <span>Door line Y</span>
            <span className="font-mono tabular-nums">{Math.round(lineY * 100)}%</span>
          </div>
          <input
            type="range"
            min="0.15"
            max="0.85"
            step="0.01"
            value={lineY}
            onChange={(e) => setLineY(Number(e.target.value))}
            className="w-full accent-[#0F3D5E]"
          />
        </label>

        <label className="space-y-1">
          <div className="flex justify-between text-slate-600">
            <span>Confidence threshold</span>
            <span className="font-mono tabular-nums">{confThres.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min="0.2"
            max="0.85"
            step="0.05"
            value={confThres}
            onChange={(e) => setConfThres(Number(e.target.value))}
            className="w-full accent-[#0F3D5E]"
          />
        </label>

        <label className="space-y-1">
          <div className="flex justify-between text-slate-600">
            <span>CPU frame rate cap</span>
            <span className="font-mono tabular-nums">{targetFps} FPS</span>
          </div>
          <input
            type="range"
            min="1"
            max="15"
            step="1"
            value={targetFps}
            onChange={(e) => setTargetFps(Number(e.target.value))}
            className="w-full accent-[#0F3D5E]"
          />
        </label>

        <div className="flex items-center gap-3">
          <span className="text-slate-600 whitespace-nowrap">Entry direction:</span>
          <select
            value={entryDirection}
            onChange={(e) => setEntryDirection(e.target.value as 'positive' | 'negative')}
            className="border border-slate-300 rounded px-2 py-1 text-xs bg-white"
          >
            <option value="positive">Top → Bottom</option>
            <option value="negative">Bottom → Top</option>
          </select>
        </div>

        <div className="flex items-center gap-4">
          <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={blurFaces}
              onChange={(e) => setBlurFaces(e.target.checked)}
              className="accent-[#0F3D5E]"
            />
            Blur persons
          </label>
          <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={colorBox}
              onChange={(e) => setColorBox(e.target.checked)}
              className="accent-[#0F3D5E]"
            />
            Color per ID
          </label>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void recordDemoCrossing('boarding')}
            className="px-2.5 py-1 border border-slate-300 rounded text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            +1 Board
          </button>
          <button
            type="button"
            onClick={() => void recordDemoCrossing('alighting')}
            className="px-2.5 py-1 border border-slate-300 rounded text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            +1 Alight
          </button>
          {isAdmin && (
            <button
              type="button"
              disabled={savingCalib}
              onClick={() => void saveCalibration()}
              className="px-2.5 py-1 bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
            >
              {savingCalib ? 'Saving...' : 'Save'}
            </button>
          )}
        </div>
      </div>

      {lastEventNote && (
        <div className="px-4 py-2 bg-slate-50 border-t border-slate-200 text-xs font-mono text-slate-600">
          {lastEventNote}
        </div>
      )}

      {camera.streamUrl && (
        <div className="px-4 py-2 bg-amber-50 border-t border-amber-200 text-xs text-amber-800">
          RTSP stream registered ({camera.streamUrl}). Browsers cannot decode raw RTSP TCP sockets directly; run{' '}
          <code className="font-mono">python obj_det_and_trk.py --source "{camera.streamUrl}"</code> on the edge laptop for live RTSP ingestion.
        </div>
      )}
    </div>
  );
}
