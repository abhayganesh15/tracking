import React, { useMemo, useState } from 'react';
import { ArrowLeft, Printer, Ticket, PlusCircle, CheckCircle2 } from 'lucide-react';
import { ROUTE_378_STOPS, fareForStages } from '../lib/route378.ts';
import { FaceCameraCapture, type CapturedFaceData } from '../components/FaceCameraCapture.tsx';

interface IssuedCounterTicket {
  ticketCode: string;
  routeCode: string;
  sourceStop: string;
  destinationStop: string;
  fareAmount: number;
  validityHours: number;
  usePolicy: string;
  issuedAt: string;
  expiresAt: string;
  passengerLabel: string;
  faceCaptured: boolean;
}

interface CounterAppProps {
  onNavigate: (path: string) => void;
}

/**
 * Physical Booking Counter mode supporting passengers WITHOUT smartphones.
 * Captures photo + route stops, generates a unique random ticket code stored in PostgreSQL,
 * and formats a crisp printable paper slip via window.print() (NO QR code, NO digital signature).
 */
export function CounterApp({ onNavigate }: CounterAppProps) {
  const [sourceIndex, setSourceIndex] = useState(0);
  const [destIndex, setDestIndex] = useState(5);
  const [passengerLabel, setPassengerLabel] = useState('');
  const [validityHours, setValidityHours] = useState(24);
  const [usePolicy, setUsePolicy] = useState<'single_boarding' | 'reboarding_allowed'>('single_boarding');
  const [faceData, setFaceData] = useState<CapturedFaceData | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedCounterTicket | null>(null);

  const fare = useMemo(
    () => (sourceIndex === destIndex ? 0 : fareForStages(destIndex - sourceIndex)),
    [sourceIndex, destIndex],
  );

  const handleIssueTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (sourceIndex === destIndex) {
      setError('Source and destination must be different.');
      return;
    }
    if (!faceData) {
      setError('Capture or upload the passenger photo at the counter before issuing the ticket.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routeCode: '378',
          sourceIndex,
          destinationIndex: destIndex,
          bookingChannel: 'counter_printed',
          usePolicy,
          validityHours,
          passengerLabel: passengerLabel.trim() || 'Counter Passenger',
          photoDataUrl: faceData.photoDataUrl,
          embedding: faceData.embedding,
          qualityScore: faceData.qualityScore,
          faceDetected: faceData.faceDetected,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error ?? 'Failed to issue counter ticket.');
        return;
      }
      setIssued(data.ticket);
    } catch {
      setError('Network error while issuing counter ticket.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReset = () => {
    setIssued(null);
    setPassengerLabel('');
    setFaceData(null);
    setError(null);
  };

  return (
    <div className="min-h-screen bg-[#F4F6F8] text-slate-900">
      <header className="print:hidden border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div>
              <h1 className="text-sm font-bold text-slate-900">Physical Booking Counter</h1>
              <p className="text-[11px] text-slate-500">
                Printed ticket issuance for passengers without smartphones · BMTC Route 378
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('/staff')}
            className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Open Bus Staff App
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6">
        {!issued ? (
          <form onSubmit={handleIssueTicket} className="grid gap-5 lg:grid-cols-2">
            <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">Issue Printed Ticket</h2>
                <p className="text-xs text-slate-500">
                  No smartphone required. The conductor verifies the printed code manually on boarding.
                </p>
              </div>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-700">Starting Stop</span>
                <select
                  value={sourceIndex}
                  onChange={(e) => setSourceIndex(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                >
                  {ROUTE_378_STOPS.map((s, i) => (
                    <option key={s.name} value={i}>
                      {i + 1}. {s.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-700">Destination Stop</span>
                <select
                  value={destIndex}
                  onChange={(e) => setDestIndex(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                >
                  {ROUTE_378_STOPS.map((s, i) => (
                    <option key={s.name} value={i}>
                      {i + 1}. {s.name}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-700">Passenger Label (Optional)</span>
                  <input
                    type="text"
                    maxLength={60}
                    value={passengerLabel}
                    onChange={(e) => setPassengerLabel(e.target.value)}
                    placeholder="Walk-in Passenger"
                    className="w-full rounded-md border border-slate-200 px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-700">Validity</span>
                  <select
                    value={validityHours}
                    onChange={(e) => setValidityHours(Number(e.target.value))}
                    className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                  >
                    <option value={24}>24 Hours</option>
                    <option value={12}>12 Hours</option>
                    <option value={48}>48 Hours</option>
                  </select>
                </label>
              </div>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-700">Boarding Rule</span>
                <select
                  value={usePolicy}
                  onChange={(e) => setUsePolicy(e.target.value as 'single_boarding' | 'reboarding_allowed')}
                  className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                >
                  <option value="single_boarding">Single Boarding Only</option>
                  <option value="reboarding_allowed">Re-boarding Allowed</option>
                </select>
              </label>

              <div className="flex items-baseline justify-between border-t border-slate-100 pt-3">
                <span className="text-sm font-medium text-slate-600">Cash Fare Due</span>
                <span className="font-mono text-2xl font-bold text-[#0F3D5E] tabular-nums">
                  ₹{fare.toFixed(2)}
                </span>
              </div>

              {error && (
                <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || sourceIndex === destIndex}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-[#0F3D5E] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0c314b] disabled:opacity-50"
              >
                <Ticket className="h-4 w-4" />
                {submitting ? 'Issuing Ticket…' : 'Issue Counter Ticket'}
              </button>
            </section>

            <FaceCameraCapture
              label="Counter Webcam Photo Capture"
              captureButtonText="Capture Counter Photo"
              onCapture={(d) => setFaceData(d)}
            />
          </form>
        ) : (
          <div className="mx-auto max-w-md space-y-4">
            <div className="print:hidden flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              Ticket saved to central database and ready for conductor verification.
            </div>

            {/* Printable paper slip — strictly NO QR code, NO digital signature */}
            <div className="rounded-lg border-2 border-dashed border-slate-400 bg-white p-6 text-slate-900 shadow-sm print:border-slate-900 print:shadow-none">
              <div className="border-b border-slate-300 pb-3 text-center">
                <p className="text-xs font-bold uppercase tracking-widest text-slate-500">
                  Smart Bus Transit Ticket
                </p>
                <p className="text-sm font-bold text-[#0F3D5E]">BMTC Route {issued.routeCode}</p>
                <p className="mt-1 text-[10px] text-slate-500">
                  Counter Printed Copy · No QR / No Digital Signature
                </p>
              </div>

              <div className="my-4 rounded-md bg-slate-100 py-4 text-center">
                <p className="text-[10px] uppercase tracking-wider text-slate-500">Unique Ticket Code</p>
                <p className="mt-1 font-mono text-3xl font-bold tracking-widest text-slate-950">
                  {issued.ticketCode}
                </p>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-500">From</span>
                  <span className="font-semibold">{issued.sourceStop}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">To</span>
                  <span className="font-semibold">{issued.destinationStop}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Fare</span>
                  <span className="font-mono font-bold">₹{Number(issued.fareAmount).toFixed(2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Issued</span>
                  <span className="tabular-nums">{new Date(issued.issuedAt).toLocaleString()}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Expires ({issued.validityHours}h)</span>
                  <span className="tabular-nums font-semibold">{new Date(issued.expiresAt).toLocaleString()}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Policy</span>
                  <span>{issued.usePolicy === 'single_boarding' ? 'Single boarding' : 'Re-boarding OK'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Booking photo</span>
                  <span>{issued.faceCaptured ? 'Stored securely' : 'Manual review required'}</span>
                </div>
              </div>

              <p className="mt-4 border-t border-slate-200 pt-3 text-center text-[10px] text-slate-500">
                Present this ticket code to the conductor at boarding. Your photo is retained only for verification and
                deleted after exit confirmation or expiry.
              </p>
            </div>

            <div className="print:hidden flex items-center gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="flex flex-1 items-center justify-center gap-2 rounded-md bg-[#0F3D5E] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0c314b]"
              >
                <Printer className="h-4 w-4" />
                Print Paper Ticket
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="flex items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                <PlusCircle className="h-4 w-4" />
                New Ticket
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
