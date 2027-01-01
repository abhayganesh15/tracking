import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bus,
  Check,
  Clock,
  Copy,
  MapPin,
  Printer,
  Radio,
  Search,
  ShieldCheck,
  Ticket,
  AlertTriangle,
} from 'lucide-react';
import {
  ROUTE_378_CAPACITY,
  ROUTE_378_STOPS,
  etaText,
  fareForStages,
  geoDistanceMeters,
} from '../lib/route378.ts';
import { FaceCameraCapture, type CapturedFaceData } from '../components/FaceCameraCapture.tsx';
import { LiveRouteMap } from '../components/LiveRouteMap.tsx';

interface SmartTicketPublic {
  ticketCode: string;
  routeCode: string;
  sourceStop: string;
  destinationStop: string;
  sourceLat: number | null;
  sourceLng: number | null;
  destLat: number | null;
  destLng: number | null;
  fareAmount: number;
  bookingChannel: string;
  usePolicy: string;
  validityHours: number;
  status: string;
  issuedAt: string;
  activatedAt: string;
  expiresAt: string;
  redeemedBusCode?: string | null;
  boardedAt?: string | null;
  boardingStop?: string | null;
  completedAt?: string | null;
  exitStop?: string | null;
  passengerLabel: string;
}

interface LiveTracking {
  busCode: string;
  routeCode: string;
  capacity: number;
  onboardCount: number;
  crowdLevel: string;
  crowdTone: string;
  latitude: number;
  longitude: number;
  gpsMode: string;
  speedKmh: number;
  nearestStopIndex: number;
  nearestStopName: string;
  distanceToNearestStopM: number;
  updatedAt: string;
}

interface PassengerAppProps {
  onNavigate: (path: string) => void;
}

function formatCountdown(expiresIso: string, nowMs: number): { text: string; expired: boolean } {
  const diff = new Date(expiresIso).getTime() - nowMs;
  if (diff <= 0) return { text: 'Expired', expired: true };
  const totalSec = Math.floor(diff / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return {
    text: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
    expired: false,
  };
}

const LAST_TICKET_KEY = 'smartbus_last_ticket_code';

export function PassengerApp({ onNavigate }: PassengerAppProps) {
  const [view, setView] = useState<'book' | 'ticket' | 'track'>('book');
  const [sourceIndex, setSourceIndex] = useState(0);
  const [destIndex, setDestIndex] = useState(7); // Gottigere (approx.)
  const [passengerLabel, setPassengerLabel] = useState('');
  const [validityHours, setValidityHours] = useState(24);
  const [usePolicy, setUsePolicy] = useState<'single_boarding' | 'reboarding_allowed'>('single_boarding');
  const [flexibleRoute, setFlexibleRoute] = useState(false);
  const [biometricConsent, setBiometricConsent] = useState(true);
  const [faceData, setFaceData] = useState<CapturedFaceData | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeTicket, setActiveTicket] = useState<SmartTicketPublic | null>(null);
  const [lookupCode, setLookupCode] = useState('');
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [bleBroadcastMsg, setBleBroadcastMsg] = useState<string | null>(null);

  const [tracking, setTracking] = useState<LiveTracking | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fare = useMemo(
    () => (sourceIndex === destIndex ? 0 : fareForStages(destIndex - sourceIndex)),
    [sourceIndex, destIndex],
  );

  // Tick 1s for live countdown timer
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Load last booked ticket from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem(LAST_TICKET_KEY);
    if (saved) {
      fetchTicket(saved, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll live Route 378 bus tracking every 3 seconds
  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch('/api/tracking/live?busCode=DEMO-378-01');
        if (!res.ok) return;
        const data = (await res.json()) as LiveTracking;
        if (active) setTracking(data);
      } catch {
        // silent retry on transient network error
      }
    };
    poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  // Refresh active ticket status every 4 seconds so boarding/exit updates live
  useEffect(() => {
    if (!activeTicket || activeTicket.status === 'completed') return;
    const timer = window.setInterval(() => {
      fetchTicket(activeTicket.ticketCode, false);
    }, 4000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTicket?.ticketCode, activeTicket?.status]);

  const fetchTicket = async (code: string, switchTab = true) => {
    const cleaned = code.trim().toUpperCase();
    if (!cleaned) return;
    setLookupError(null);
    try {
      const res = await fetch(`/api/tickets/${encodeURIComponent(cleaned)}`);
      const data = await res.json();
      if (!res.ok) {
        setLookupError(data?.error ?? 'Ticket not found.');
        return;
      }
      setActiveTicket(data.ticket);
      localStorage.setItem(LAST_TICKET_KEY, data.ticket.ticketCode);
      if (switchTab) setView('ticket');
    } catch {
      setLookupError('Unable to reach server.');
    }
  };

  const handleBookTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (sourceIndex === destIndex) {
      setError('Please select different starting and destination stops.');
      return;
    }
    if (!faceData) {
      setError('Please capture or upload a passenger photograph before generating a ticket.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routeCode: '378',
          flexibleRoute,
          sourceIndex,
          destinationIndex: destIndex,
          bookingChannel: 'smartphone',
          usePolicy,
          validityHours,
          passengerLabel: passengerLabel.trim() || undefined,
          photoDataUrl: faceData.photoDataUrl,
          embedding: faceData.embedding,
          qualityScore: faceData.qualityScore,
          faceDetected: faceData.faceDetected,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error ?? 'Failed to generate ticket.');
        return;
      }
      setActiveTicket(data.ticket);
      localStorage.setItem(LAST_TICKET_KEY, data.ticket.ticketCode);
      setView('ticket');
    } catch {
      setError('Network error while creating ticket.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyCode = async () => {
    if (!activeTicket) return;
    try {
      await navigator.clipboard.writeText(activeTicket.ticketCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard blocked
    }
  };

  const handleSimulateBleTransmit = () => {
    if (!activeTicket) return;
    setBleBroadcastMsg(
      `Simulated BLE packet advertising code ${activeTicket.ticketCode} to ESP32 GATT service (0xSB37-8001). Enter or receive this code in the Bus Staff App to complete backend verification and live face check.`,
    );
  };

  const srcIdxForTicket = activeTicket
    ? ROUTE_378_STOPS.findIndex((s) => s.name === activeTicket.sourceStop)
    : -1;
  const dstIdxForTicket = activeTicket
    ? ROUTE_378_STOPS.findIndex((s) => s.name === activeTicket.destinationStop)
    : -1;

  const distToDestM = useMemo(() => {
    if (!tracking || !activeTicket?.destLat || !activeTicket?.destLng) return null;
    return Math.round(
      geoDistanceMeters([tracking.latitude, tracking.longitude], [activeTicket.destLat, activeTicket.destLng]),
    );
  }, [tracking, activeTicket]);

  const distToSourceM = useMemo(() => {
    if (!tracking || !activeTicket?.sourceLat || !activeTicket?.sourceLng) return null;
    return Math.round(
      geoDistanceMeters([tracking.latitude, tracking.longitude], [activeTicket.sourceLat, activeTicket.sourceLng]),
    );
  }, [tracking, activeTicket]);

  const etaToSource = distToSourceM !== null ? etaText(distToSourceM / 6.5) : '—';
  const etaToDest = distToDestM !== null ? etaText(distToDestM / 6.5) : '—';
  const approachingDest = activeTicket?.status === 'boarded' && distToDestM !== null && distToDestM <= 500;

  const countdown = activeTicket ? formatCountdown(activeTicket.expiresAt, nowMs) : null;

  const journeyStep = !activeTicket
    ? 0
    : activeTicket.status === 'completed'
      ? 5
      : approachingDest
        ? 4
        : activeTicket.status === 'boarded'
          ? 3
          : activeTicket.status === 'valid'
            ? 2
            : 1;

  return (
    <div className="min-h-screen bg-[#F4F6F8] text-slate-900">
      {/* Header */}
      <header className="print:hidden sticky top-0 z-30 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
              title="Back to Smart Bus Hub"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-[#0F3D5E] text-white">
                <Bus className="h-4 w-4" />
              </div>
              <div>
                <h1 className="text-sm font-bold leading-tight text-slate-900">Passenger App</h1>
                <p className="text-[11px] text-slate-500">BMTC Route 378 · Unique Code Ticketing</p>
              </div>
            </div>
          </div>
          <nav className="flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setView('book')}
              className={`rounded px-2.5 py-1.5 transition ${
                view === 'book' ? 'bg-white text-[#0F3D5E] shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Book
            </button>
            <button
              type="button"
              onClick={() => setView('ticket')}
              className={`rounded px-2.5 py-1.5 transition ${
                view === 'ticket' ? 'bg-white text-[#0F3D5E] shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              My Ticket
            </button>
            <button
              type="button"
              onClick={() => setView('track')}
              className={`rounded px-2.5 py-1.5 transition ${
                view === 'track' ? 'bg-white text-[#0F3D5E] shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Live Bus
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6">
        {/* Existing Ticket Quick Lookup */}
        {view !== 'book' && (
          <div className="print:hidden mb-4 flex flex-col gap-2 rounded-lg border border-slate-200 bg-white p-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <input
                type="text"
                value={lookupCode}
                onChange={(e) => setLookupCode(e.target.value.toUpperCase())}
                placeholder="Enter ticket code (e.g. SB-4K8P-9M2X)"
                className="w-full rounded-md border border-slate-200 py-2 pl-9 pr-3 font-mono text-xs uppercase text-slate-900 focus:border-[#0F3D5E] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => fetchTicket(lookupCode, true)}
              className="rounded-md bg-[#0F3D5E] px-4 py-2 text-xs font-semibold text-white hover:bg-[#0c314b]"
            >
              Look Up Ticket
            </button>
          </div>
        )}
        {lookupError && (
          <div className="print:hidden mb-4 flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{lookupError}</span>
          </div>
        )}

        {/* BOOK VIEW */}
        {view === 'book' && (
          <form onSubmit={handleBookTicket} className="grid gap-5 lg:grid-cols-5">
            <div className="space-y-4 lg:col-span-3">
              <section className="rounded-lg border border-slate-200 bg-white p-5">
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">Book Route 378 Journey</h2>
                    <p className="text-xs text-slate-500">
                      Unique random ticket code issued. No QR codes or digital signatures.
                    </p>
                  </div>
                  <span className="rounded bg-slate-100 px-2 py-1 font-mono text-xs font-semibold text-[#0F3D5E]">
                    RT 378
                  </span>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-700">Starting Stop</span>
                    <select
                      value={sourceIndex}
                      onChange={(e) => setSourceIndex(Number(e.target.value))}
                      className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#0F3D5E] focus:outline-none"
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
                      className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#0F3D5E] focus:outline-none"
                    >
                      {ROUTE_378_STOPS.map((s, i) => (
                        <option key={s.name} value={i}>
                          {i + 1}. {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="mt-4 grid gap-4 sm:grid-cols-3">
                  <label className="block sm:col-span-1">
                    <span className="mb-1 block text-xs font-medium text-slate-700">
                      Passenger Label <span className="text-slate-400">(optional)</span>
                    </span>
                    <input
                      type="text"
                      maxLength={60}
                      value={passengerLabel}
                      onChange={(e) => setPassengerLabel(e.target.value)}
                      placeholder="Anonymous"
                      className="w-full rounded-md border border-slate-200 px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-700">Validity Window</span>
                    <select
                      value={validityHours}
                      onChange={(e) => setValidityHours(Number(e.target.value))}
                      className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                    >
                      <option value={24}>24 Hours (Default)</option>
                      <option value={12}>12 Hours</option>
                      <option value={6}>6 Hours</option>
                      <option value={48}>48 Hours</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-700">Boarding Rule</span>
                    <select
                      value={usePolicy}
                      onChange={(e) => setUsePolicy(e.target.value as 'single_boarding' | 'reboarding_allowed')}
                      className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#0F3D5E] focus:outline-none"
                    >
                      <option value="single_boarding">Single Boarding</option>
                      <option value="reboarding_allowed">Re-boarding Allowed</option>
                    </select>
                  </label>
                </div>

                <div className="mt-4 space-y-2 border-t border-slate-100 pt-3 text-xs text-slate-700">
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={flexibleRoute}
                      onChange={(e) => setFlexibleRoute(e.target.checked)}
                      className="mt-0.5 accent-[#0F3D5E]"
                    />
                    <span>
                      <strong>Any eligible bus / flexible route</strong> — no need to pick a specific bus in advance;
                      the onboard AI camera validates your ticket automatically on boarding.
                    </span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={biometricConsent}
                      onChange={(e) => setBiometricConsent(e.target.checked)}
                      className="mt-0.5 accent-[#0F3D5E]"
                    />
                    <span>
                      I consent to temporary face embedding storage for boarding verification (auto-purged after
                      confirmed exit or 48h retention).
                    </span>
                  </label>
                </div>
              </section>

              <FaceCameraCapture
                label="Passenger Verification Photo"
                captureButtonText="Capture Booking Photo"
                onCapture={(d) => setFaceData(d)}
              />
            </div>

            <div className="space-y-4 lg:col-span-2">
              <section className="rounded-lg border border-slate-200 bg-white p-5">
                <h3 className="text-sm font-bold text-slate-900">Fare & Validity Summary</h3>
                <div className="mt-3 space-y-2.5 text-xs">
                  <div className="flex justify-between border-b border-slate-100 pb-2">
                    <span className="text-slate-500">From</span>
                    <span className="font-medium text-slate-900">{ROUTE_378_STOPS[sourceIndex].name}</span>
                  </div>
                  <div className="flex justify-between border-b border-slate-100 pb-2">
                    <span className="text-slate-500">To</span>
                    <span className="font-medium text-slate-900">{ROUTE_378_STOPS[destIndex].name}</span>
                  </div>
                  <div className="flex justify-between border-b border-slate-100 pb-2">
                    <span className="text-slate-500">Stages</span>
                    <span className="font-mono font-semibold text-slate-900">
                      {Math.abs(destIndex - sourceIndex)}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-slate-100 pb-2">
                    <span className="text-slate-500">Validity</span>
                    <span className="font-medium text-slate-900">{validityHours}h from issue</span>
                  </div>
                  <div className="flex justify-between border-b border-slate-100 pb-2">
                    <span className="text-slate-500">Face photo</span>
                    <span className={faceData?.faceDetected ? 'font-semibold text-emerald-700' : 'text-amber-700'}>
                      {faceData
                        ? faceData.faceDetected
                          ? `Detected (Q=${Math.round(faceData.qualityScore * 100)}%)`
                          : 'Captured (manual review)'
                        : 'Required'}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between pt-1">
                    <span className="text-sm font-semibold text-slate-800">Estimated Fare</span>
                    <span className="font-mono text-2xl font-bold text-[#0F3D5E] tabular-nums">
                      ₹{fare.toFixed(2)}
                    </span>
                  </div>
                </div>

                {error && (
                  <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting || sourceIndex === destIndex || !biometricConsent}
                  className="mt-4 flex w-full items-center justify-center gap-2 rounded-md bg-[#0F3D5E] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#0c314b] disabled:opacity-50"
                >
                  <Ticket className="h-4 w-4" />
                  {submitting ? 'Generating Ticket…' : 'Confirm & Generate Ticket Code'}
                </button>

                <div className="mt-3 flex items-start gap-2 rounded-md bg-slate-50 p-2.5 text-[11px] text-slate-600">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#0F3D5E]" />
                  <span>
                    Final face matching happens on the backend / onboard Bus Staff system. Your booking photo is purged
                    after confirmed exit or retention expiry (48h default).
                  </span>
                </div>
              </section>

              <div className="rounded-lg border border-slate-200 bg-white p-4 text-xs text-slate-600">
                <p className="font-semibold text-slate-800">No smartphone?</p>
                <p className="mt-1">
                  Use the{' '}
                  <button
                    type="button"
                    onClick={() => onNavigate('/counter')}
                    className="font-semibold text-[#0F3D5E] underline"
                  >
                    Physical Booking Counter
                  </button>{' '}
                  to capture a photo and print a paper ticket with the same unique code format.
                </p>
              </div>
            </div>
          </form>
        )}

        {/* TICKET VIEW */}
        {view === 'ticket' && (
          <div className="space-y-4">
            {!activeTicket ? (
              <div className="rounded-lg border border-slate-200 bg-white p-10 text-center">
                <Ticket className="mx-auto mb-3 h-8 w-8 text-slate-300" />
                <p className="text-sm font-semibold text-slate-800">No active ticket loaded</p>
                <p className="mt-1 text-xs text-slate-500">
                  Book a Route 378 ticket or enter your ticket code above to view validity and live journey progress.
                </p>
                <button
                  type="button"
                  onClick={() => setView('book')}
                  className="mt-4 rounded-md bg-[#0F3D5E] px-4 py-2 text-xs font-semibold text-white"
                >
                  Book a Ticket
                </button>
              </div>
            ) : (
              <>
                {approachingDest && (
                  <div className="print:hidden flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
                    <MapPin className="h-4 w-4 shrink-0" />
                    Destination approaching: {activeTicket.destinationStop} (~{distToDestM} m away). Prepare to exit and
                    confirm with conductor.
                  </div>
                )}

                {/* Main Ticket Card — strictly NO QR code, NO digital signature */}
                <section className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-[#0F3D5E] px-5 py-4 text-white">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-sky-200">
                        Smart Bus Ticket · Route {activeTicket.routeCode}
                      </p>
                      <p className="font-mono text-3xl font-bold tracking-wider sm:text-4xl">
                        {activeTicket.ticketCode}
                      </p>
                      <p className="mt-1 text-[11px] text-sky-100">
                        Lookup identifier only — validated on backend during boarding
                      </p>
                    </div>
                    <div className="text-right">
                      <span
                        className={`inline-block rounded px-2.5 py-1 text-xs font-bold uppercase tracking-wide ${
                          activeTicket.status === 'boarded'
                            ? 'bg-sky-400 text-slate-950'
                            : activeTicket.status === 'completed'
                              ? 'bg-slate-200 text-slate-800'
                              : activeTicket.status === 'expired'
                                ? 'bg-red-500 text-white'
                                : 'bg-emerald-400 text-slate-950'
                        }`}
                      >
                        {activeTicket.status}
                      </span>
                      {countdown && activeTicket.status !== 'completed' && (
                        <div className="mt-2 flex items-center justify-end gap-1.5 font-mono text-xs text-sky-100 tabular-nums">
                          <Clock className="h-3.5 w-3.5" />
                          {activeTicket.status === 'boarded' && countdown.expired
                            ? 'Active onboard (valid)'
                            : `Expires in ${countdown.text}`}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <p className="text-[11px] uppercase text-slate-400">Starting Stop</p>
                      <p className="mt-0.5 text-sm font-semibold text-slate-900">{activeTicket.sourceStop}</p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase text-slate-400">Destination Stop</p>
                      <p className="mt-0.5 text-sm font-semibold text-slate-900">{activeTicket.destinationStop}</p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase text-slate-400">Fare & Policy</p>
                      <p className="mt-0.5 font-mono text-sm font-bold text-slate-900">
                        ₹{Number(activeTicket.fareAmount).toFixed(2)}{' '}
                        <span className="font-sans text-xs font-normal text-slate-500">
                          · {activeTicket.usePolicy === 'single_boarding' ? 'Single boarding' : 'Re-boarding OK'}
                        </span>
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase text-slate-400">Validity ({activeTicket.validityHours}h)</p>
                      <p className="mt-0.5 text-xs text-slate-700 tabular-nums">
                        Issued: {new Date(activeTicket.issuedAt).toLocaleString()}
                        <br />
                        Expires: {new Date(activeTicket.expiresAt).toLocaleString()}
                      </p>
                    </div>
                  </div>

                  {/* Journey Progress Timeline */}
                  <div className="border-t border-slate-100 bg-slate-50 px-5 py-4">
                    <div className="grid grid-cols-5 gap-2 text-center text-[11px]">
                      {[
                        { step: 1, label: 'Generated' },
                        { step: 2, label: 'Valid' },
                        { step: 3, label: 'Onboard' },
                        { step: 4, label: 'Approaching' },
                        { step: 5, label: 'Completed' },
                      ].map((item) => {
                        const done = journeyStep >= item.step;
                        return (
                          <div key={item.step} className="flex flex-col items-center">
                            <div
                              className={`mb-1 flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-bold ${
                                done ? 'bg-[#0F3D5E] text-white' : 'bg-slate-200 text-slate-500'
                              }`}
                            >
                              {item.step}
                            </div>
                            <span className={done ? 'font-semibold text-slate-900' : 'text-slate-400'}>
                              {item.label}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="print:hidden flex flex-wrap items-center gap-2 border-t border-slate-200 px-5 py-3">
                    <button
                      type="button"
                      onClick={handleCopyCode}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                      {copied ? 'Copied' : 'Copy Code'}
                    </button>
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Printer className="h-3.5 w-3.5" />
                      Print / Save Details
                    </button>
                    <button
                      type="button"
                      onClick={handleSimulateBleTransmit}
                      className="inline-flex items-center gap-1.5 rounded-md bg-sky-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-800"
                    >
                      <Radio className="h-3.5 w-3.5" />
                      Transmit via BLE (Sim)
                    </button>
                    <button
                      type="button"
                      onClick={() => setView('track')}
                      className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0c314b]"
                    >
                      <MapPin className="h-3.5 w-3.5" />
                      Track Live Bus
                    </button>
                  </div>
                </section>

                {bleBroadcastMsg && (
                  <div className="print:hidden rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-900">
                    {bleBroadcastMsg}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* LIVE TRACK VIEW */}
        {view === 'track' && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                <p className="text-[11px] uppercase text-slate-400">Bus & Nearest Stop</p>
                <p className="mt-1 text-sm font-bold text-slate-900">
                  {tracking?.nearestStopName || 'Kengeri TTMC'}
                </p>
                <p className="text-[11px] text-slate-500">
                  {tracking?.busCode ?? 'DEMO-378-01'} ·{' '}
                  {tracking?.gpsMode === 'live' ? 'Live GPS' : 'Simulated GPS'}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                <p className="text-[11px] uppercase text-slate-400">Crowd Level</p>
                <p className="mt-1 text-sm font-bold text-slate-900 tabular-nums">
                  {tracking?.crowdLevel ?? 'Empty'} ({tracking?.onboardCount ?? 0}/{tracking?.capacity ?? ROUTE_378_CAPACITY})
                </p>
                <p className="text-[11px] text-slate-500">Active confirmed onboard tickets</p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                <p className="text-[11px] uppercase text-slate-400">ETA to Boarding</p>
                <p className="mt-1 font-mono text-sm font-bold text-slate-900">{etaToSource}</p>
                <p className="truncate text-[11px] text-slate-500">
                  {activeTicket?.sourceStop ?? 'Select/book a ticket'}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                <p className="text-[11px] uppercase text-slate-400">ETA to Destination</p>
                <p className="mt-1 font-mono text-sm font-bold text-slate-900">{etaToDest}</p>
                <p className="truncate text-[11px] text-slate-500">
                  {activeTicket?.destinationStop ?? 'Select/book a ticket'}
                </p>
              </div>
            </div>

            <LiveRouteMap
              busLat={tracking?.latitude ?? ROUTE_378_STOPS[0].lat}
              busLng={tracking?.longitude ?? ROUTE_378_STOPS[0].lng}
              busCode={tracking?.busCode ?? 'DEMO-378-01'}
              gpsMode={tracking?.gpsMode ?? 'simulated'}
              onboardCount={tracking?.onboardCount ?? 0}
              capacity={tracking?.capacity ?? ROUTE_378_CAPACITY}
              crowdLevel={tracking?.crowdLevel ?? 'Empty'}
              highlightSourceIndex={srcIdxForTicket >= 0 ? srcIdxForTicket : null}
              highlightDestIndex={dstIdxForTicket >= 0 ? dstIdxForTicket : null}
              heightClass="h-96"
            />
          </div>
        )}
      </main>
    </div>
  );
}
