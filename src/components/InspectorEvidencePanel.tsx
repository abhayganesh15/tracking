import { useRef, useState } from 'react';
import { Camera, ShieldCheck, Trash2, Upload } from 'lucide-react';
import type { AlertRecord, Bus, Stop } from '../types.ts';
import { authFetch } from '../lib/firebase.ts';

interface Props {
  alerts: AlertRecord[];
  incidents: Array<{
    id: number;
    alertId: number | null;
    busId: number;
    stopId: number | null;
    outcome: string;
    remarks: string;
    checkedAt: string;
  }>;
  evidence: Array<{
    id: number;
    alertId: number | null;
    busId: number;
    stopId: number | null;
    imageDataUrl: string;
    consentNoticeConfirmed: boolean;
    retentionDays: number;
    expiresAt: string;
    remarks: string;
    capturedAt: string;
  }>;
  buses: Bus[];
  stops: Stop[];
  canInspect: boolean;
  isAdmin: boolean;
  mode: 'inspector' | 'evidence';
  onChanged: () => void;
}

export function InspectorEvidencePanel({
  alerts,
  incidents,
  evidence,
  buses,
  stops,
  canInspect,
  isAdmin,
  mode,
  onChanged,
}: Props) {
  const stopMap = new Map(stops.map((s) => [s.id, s.stopCode]));
  const busMap = new Map(buses.map((b) => [b.id, b.busCode]));

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [camOpen, setCamOpen] = useState(false);

  const [selectedAlertId, setSelectedAlertId] = useState<string>(alerts[0] ? String(alerts[0].id) : '');
  const [outcome, setOutcome] = useState<
    'ticket_valid' | 'upi_confirmed' | 'pass_verified' | 'fare_collected' | 'violation_confirmed' | 'counting_error'
  >('ticket_valid');
  const [remarks, setRemarks] = useState('');
  const [capturedDataUrl, setCapturedDataUrl] = useState<string | null>(null);
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [retentionDays, setRetentionDays] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const selectedAlert = alerts.find((a) => String(a.id) === selectedAlertId) ?? alerts[0];

  async function openInspectorCamera() {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setCamOpen(true);
    } catch {
      setError('Camera permission denied or unavailable. You can upload an authorized evidence image file instead.');
    }
  }

  function closeInspectorCamera() {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCamOpen(false);
  }

  function snapPhoto() {
    const vid = videoRef.current;
    if (!vid) return;
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(800, vid.videoWidth || 640);
    canvas.height = Math.round(canvas.width * ((vid.videoHeight || 480) / (vid.videoWidth || 640)));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    setCapturedDataUrl(canvas.toDataURL('image/jpeg', 0.8));
    closeInspectorCamera();
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Only JPEG, PNG, or WebP images are permitted.');
      return;
    }
    if (file.size > 2_000_000) {
      setError('Evidence image must be smaller than 2 MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCapturedDataUrl(reader.result);
        setError(null);
      }
    };
    reader.readAsDataURL(file);
  }

  async function submitInspection(e: React.FormEvent) {
    e.preventDefault();
    if (!canInspect) return;
    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      const busId = selectedAlert?.busId ?? buses[0]?.id;
      const stopId = selectedAlert?.stopId ?? stops[0]?.id ?? null;
      if (!busId) throw new Error('No bus selected.');

      const inspRes = await authFetch('/api/incidents', {
        method: 'POST',
        body: JSON.stringify({
          alertId: selectedAlert?.id ?? null,
          busId,
          stopId,
          outcome,
          remarks,
        }),
      });
      const inspData = await inspRes.json();
      if (!inspRes.ok) throw new Error(inspData.error ?? 'Failed to record inspection');

      if (capturedDataUrl) {
        if (!consentConfirmed) {
          throw new Error('Confirm the authorized inspection notice checkbox before attaching a photograph.');
        }
        const evRes = await authFetch('/api/evidence', {
          method: 'POST',
          body: JSON.stringify({
            inspectionId: inspData.incident.id,
            alertId: selectedAlert?.id ?? null,
            busId,
            routeId: selectedAlert?.routeId ?? null,
            stopId,
            imageDataUrl: capturedDataUrl,
            consentNoticeConfirmed: true,
            retentionDays,
            remarks,
          }),
        });
        const evData = await evRes.json();
        if (!evRes.ok) throw new Error(evData.error ?? 'Evidence upload failed');
      }

      setMessage('Inspection outcome saved to PostgreSQL and audit log.');
      setRemarks('');
      setCapturedDataUrl(null);
      setConsentConfirmed(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submission failed');
    } finally {
      setSubmitting(false);
    }
  }

  async function deleteEvidence(id: number) {
    const res = await authFetch(`/api/evidence/${id}`, { method: 'DELETE' });
    if (res.ok) {
      setMessage('Evidence record deleted per retention policy.');
      onChanged();
    }
  }

  async function purgeExpired() {
    const res = await authFetch('/api/evidence/purge-expired', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      setMessage(`Purged ${data.purged} expired evidence photo(s).`);
      onChanged();
    }
  }

  if (mode === 'evidence') {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Authorized Incident Evidence Vault</h2>
            <p className="text-xs text-slate-500">
              Restricted to Admin and Inspector roles. No facial recognition or identity database is used. Retention expiry is enforced per record.
            </p>
          </div>
          {isAdmin && (
            <button
              type="button"
              onClick={() => void purgeExpired()}
              className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md hover:bg-slate-50"
            >
              Purge Expired Records
            </button>
          )}
        </div>

        {message && <div className="px-4 py-2 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800">{message}</div>}

        {evidence.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-sm text-slate-500">
            No authorized incident evidence photographs stored yet. Submit one from the Inspector Console after verifying an alert.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {evidence.map((ev) => (
              <div key={ev.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <img
                  src={ev.imageDataUrl}
                  alt={`Verified incident evidence for bus ${busMap.get(ev.busId) ?? ev.busId}`}
                  className="w-full h-44 object-cover bg-slate-100"
                />
                <div className="p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-slate-900">
                    <span>{busMap.get(ev.busId) ?? `Bus ${ev.busId}`} · {ev.stopId ? stopMap.get(ev.stopId) : 'En route'}</span>
                    <span>EV-{ev.id}</span>
                  </div>
                  <p className="text-slate-600">{ev.remarks || 'Verified incident documentation.'}</p>
                  <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-slate-500">
                    <span>Retain {ev.retentionDays}d · Exp {new Date(ev.expiresAt).toLocaleDateString()}</span>
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => void deleteEvidence(ev.id)}
                        className="inline-flex items-center gap-1 text-red-600 hover:text-red-700"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Delete
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
      <form onSubmit={(e) => void submitInspection(e)} className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex items-start gap-2">
          <ShieldCheck className="w-5 h-5 text-[#0F3D5E] shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Inspector Verification &amp; Evidence Workflow</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Verify the passenger’s ticket, UPI confirmation, or pass before recording a violation. Only capture a photograph when required under the approved inspection process.
            </p>
          </div>
        </div>

        {error && <div className="px-3 py-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">{error}</div>}
        {message && <div className="px-3 py-2 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-800">{message}</div>}

        <label className="block space-y-1 text-xs">
          <span className="text-slate-600 font-medium">Discrepancy Alert</span>
          <select
            value={selectedAlertId}
            onChange={(e) => setSelectedAlertId(e.target.value)}
            className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white"
          >
            {alerts.length === 0 && <option value="">No open alerts (manual inspection)</option>}
            {alerts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.incidentCode} · Diff {a.discrepancy} ({a.verificationStatus})
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1 text-xs">
          <span className="text-slate-600 font-medium">Verification Outcome</span>
          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value as typeof outcome)}
            className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white"
          >
            <option value="ticket_valid">Valid Ticket Verified</option>
            <option value="upi_confirmed">UPI Payment Confirmed</option>
            <option value="pass_verified">Monthly/Concession Pass Verified</option>
            <option value="fare_collected">Fare Collected on Spot</option>
            <option value="counting_error">Camera Counting / Occlusion Error</option>
            <option value="violation_confirmed">Confirmed Fare Violation</option>
          </select>
        </label>

        <label className="block space-y-1 text-xs">
          <span className="text-slate-600 font-medium">Inspector Remarks</span>
          <textarea
            rows={3}
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder="Describe ticket/UPI check and outcome..."
            className="w-full border border-slate-300 rounded px-2.5 py-2"
          />
        </label>

        {/* Authorized evidence capture */}
        <div className="border-t border-slate-200 pt-3 space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void (camOpen ? closeInspectorCamera() : openInspectorCamera())}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              <Camera className="w-3.5 h-3.5" /> {camOpen ? 'Close Camera' : 'Capture Evidence Photo'}
            </button>
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer">
              <Upload className="w-3.5 h-3.5" /> Upload Image
              <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleFileUpload} />
            </label>
          </div>

          <video ref={videoRef} playsInline className={`w-full rounded border border-slate-200 bg-black ${camOpen ? 'block' : 'hidden'}`} />
          {camOpen && (
            <button
              type="button"
              onClick={snapPhoto}
              className="px-3 py-1.5 bg-[#0F3D5E] text-white rounded-md"
            >
              Snap Photo
            </button>
          )}

          {capturedDataUrl && (
            <div className="space-y-2">
              <img src={capturedDataUrl} alt="Captured evidence preview" className="w-full max-h-48 object-cover rounded border border-slate-200" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={consentConfirmed}
                    onChange={(e) => setConsentConfirmed(e.target.checked)}
                    className="accent-[#0F3D5E]"
                  />
                  Authorized inspection notice given; no facial recognition used.
                </label>
                <label className="inline-flex items-center gap-1.5 text-slate-600">
                  Retention:
                  <select
                    value={retentionDays}
                    onChange={(e) => setRetentionDays(Number(e.target.value))}
                    className="border border-slate-300 rounded px-1.5 py-0.5 bg-white"
                  >
                    <option value={7}>7 days</option>
                    <option value={30}>30 days</option>
                    <option value={90}>90 days</option>
                  </select>
                </label>
              </div>
            </div>
          )}
        </div>

        <button
          type="submit"
          disabled={!canInspect || submitting}
          className="px-4 py-2 text-xs font-medium bg-[#0F3D5E] text-white rounded-md hover:bg-[#0B2D46] disabled:opacity-50"
        >
          {submitting ? 'Saving...' : 'Save Inspection Record'}
        </button>
      </form>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Recent Inspection Records</h3>
        </div>
        {incidents.length === 0 ? (
          <div className="p-6 text-xs text-slate-500">No inspection outcomes recorded yet.</div>
        ) : (
          <div className="divide-y divide-slate-100">
            {incidents.map((rec) => (
              <div key={rec.id} className="px-4 py-3 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900 capitalize">{rec.outcome.replace(/_/g, ' ')}</span>
                  <span className="font-mono text-slate-500">{new Date(rec.checkedAt).toLocaleString()}</span>
                </div>
                <p className="text-slate-600">
                  {busMap.get(rec.busId) ?? `Bus ${rec.busId}`} · {rec.stopId ? stopMap.get(rec.stopId) : 'En route'}
                  {rec.remarks ? ` — ${rec.remarks}` : ''}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
