import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CloudOff,
  History,
  LogOut,
  MapPin,
  Navigation,
  Play,
  Radio,
  RefreshCw,
  ScanFace,
  ShieldAlert,
  Square,
  UserCheck,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { auth, authFetch, logOut, signInWithGoogle } from '../lib/firebase.ts';
import {
  ROUTE_378_CAPACITY,
  ROUTE_378_STOPS,
  crowdLevelForOnboard,
  geoDistanceMeters,
  nearestStopIndex,
  positionAtDistance,
  type RoadRoute,
} from '../lib/route378.ts';
import {
  compareFaceEmbeddings,
  evaluateTicketForBoarding,
  normalizeTicketCode,
  type VerificationResultCode,
} from '../lib/ticketPolicy.ts';
import { FaceCameraCapture, type CapturedFaceData } from '../components/FaceCameraCapture.tsx';
import { AutoBoardingPanel } from '../components/AutoBoardingPanel.tsx';
import { LiveRouteMap } from '../components/LiveRouteMap.tsx';

interface StaffAppProps {
  onNavigate: (path: string) => void;
}

interface LookupTicketData {
  id?: number;
  ticketCode: string;
  routeCode: string;
  sourceStop: string;
  destinationStop: string;
  destLat: number | null;
  destLng: number | null;
  fareAmount?: number;
  bookingChannel?: string;
  usePolicy: string;
  status: string;
  issuedAt?: string;
  expiresAt: string;
  redeemedBusCode?: string | null;
  passengerLabel: string;
}

interface OnboardPassenger {
  id?: number;
  ticketCode: string;
  passengerLabel: string;
  sourceStop: string;
  destinationStop: string;
  destLat: number | null;
  destLng: number | null;
  boardingStop: string | null;
  boardedAt: string | null;
  expiresAt: string;
  passedExpiryWhileOnboard: boolean;
  distanceToDestM: number | null;
  approachingDestination: boolean;
  bookingChannel?: string;
}

interface OfflineCacheItem {
  ticketCode: string;
  routeCode: string;
  sourceStop: string;
  destinationStop: string;
  destLat: number | null;
  destLng: number | null;
  status: string;
  usePolicy: string;
  expiresAt: string;
  passengerLabel: string;
  embedding: number[] | null;
}

interface OfflineQueueEvent {
  localId: string;
  action: 'boarding' | 'exit';
  ticketCode: string;
  stopName: string;
  verificationResult: string;
  similarityScore?: number | null;
  euclideanDistance?: number | null;
  recordedAt: string;
}

interface HistoryPayload {
  boardings: Array<{
    id: number;
    ticketCode: string;
    busCode: string;
    stopName: string;
    inputSource: string;
    verificationResult: string;
    similarityScore: number | null;
    euclideanDistance: number | null;
    manualOverride: boolean;
    syncedFromOffline: boolean;
    notes: string;
    recordedAt: string;
  }>;
  exits: Array<{
    id: number;
    ticketCode: string;
    busCode: string;
    exitStop: string;
    confirmedByEmail: string;
    exitedAt: string;
  }>;
  deviceEvents: Array<{
    id: number;
    deviceCode: string;
    ticketCode: string;
    eventType: string;
    verificationResult: string | null;
    receivedAt: string;
  }>;
}

const OFFLINE_CACHE_KEY = 'smartbus_offline_cache';
const OFFLINE_QUEUE_KEY = 'smartbus_offline_queue';
const TEMP_ONBOARD_KEY = 'smartbus_temp_onboard';
const BUS_CODE = 'DEMO-378-01';
const ROUTE_CODE = '378';
const DEVICE_CODE = 'ESP32-378-01';

function statusToneClasses(code: string): string {
  if (code === 'VERIFIED') return 'border-emerald-200 bg-emerald-50 text-emerald-800';
  if (code === 'MANUAL_REVIEW_REQUIRED') return 'border-amber-200 bg-amber-50 text-amber-800';
  if (code === 'TICKET_ALREADY_USED' || code === 'TICKET_EXPIRED' || code === 'ROUTE_MISMATCH' || code === 'TICKET_NOT_FOUND' || code === 'FACE_MISMATCH') {
    return 'border-red-200 bg-red-50 text-red-800';
  }
  return 'border-slate-200 bg-slate-50 text-slate-800';
}

export function StaffApp({ onNavigate }: StaffAppProps) {
  const [fbUser, setFbUser] = useState<FirebaseUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<string>('inspector');

  const [tab, setTab] = useState<'auto' | 'verify' | 'onboard' | 'gps' | 'offline' | 'history'>('auto');
  const [offlineMode, setOfflineMode] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  // Verify boarding state
  const [ticketInput, setTicketInput] = useState('');
  const [inputSource, setInputSource] = useState<'ble_esp32' | 'manual_entry'>('manual_entry');
  const [lookupResult, setLookupResult] = useState<{
    ok: boolean;
    code: VerificationResultCode;
    message: string;
    ticket: LookupTicketData | null;
    biometrics: {
      photoDataUrl: string | null;
      embedding: number[] | null;
      qualityScore: number;
      faceDetected: boolean;
      purgedAt: string | null;
    } | null;
  } | null>(null);
  const [threshold, setThreshold] = useState(0.55);
  const [faceCompare, setFaceCompare] = useState<{
    result: VerificationResultCode;
    distance: number | null;
    similarity: number | null;
    thresholdUsed: number;
    message: string;
  } | null>(null);
  const [overrideNote, setOverrideNote] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  // Onboard & history
  const [onboardList, setOnboardList] = useState<OnboardPassenger[]>([]);
  const [history, setHistory] = useState<HistoryPayload>({ boardings: [], exits: [], deviceEvents: [] });

  // Offline cache & queue
  const [offlineCache, setOfflineCache] = useState<OfflineCacheItem[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(OFFLINE_CACHE_KEY) || '[]');
    } catch {
      return [];
    }
  });
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueueEvent[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || '[]');
    } catch {
      return [];
    }
  });
  const [syncReport, setSyncReport] = useState<Array<{ ticketCode: string; status: string; message: string }>>([]);

  // GPS & Route 378 simulation state
  const [busLat, setBusLat] = useState(ROUTE_378_STOPS[0].lat);
  const [busLng, setBusLng] = useState(ROUTE_378_STOPS[0].lng);
  const [gpsMode, setGpsMode] = useState<'simulated' | 'live'>('simulated');
  const [currentStopIdx, setCurrentStopIdx] = useState(0);
  const [roadRoute, setRoadRoute] = useState<RoadRoute | null>(null);
  const [simRunning, setSimRunning] = useState(false);
  const [simSpeed, setSimSpeed] = useState<4 | 10 | 22>(10);
  const [liveGpsActive, setLiveGpsActive] = useState(false);

  const simRef = useRef<{ segIdx: number; distM: number; timer: number | null; lastPush: number }>({
    segIdx: 0,
    distM: 0,
    timer: null,
    lastPush: 0,
  });
  const watchIdRef = useRef<number | null>(null);
  const dwellRef = useRef<{ stopIdx: number | null; since: number }>({ stopIdx: null, since: 0 });

  // Auth listener
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setFbUser(u);
      setAuthReady(true);
      if (u) {
        try {
          const res = await authFetch('/api/me');
          if (res.ok) {
            const data = await res.json();
            setUserRole(data?.user?.role ?? 'inspector');
          }
        } catch {
          // ignore
        }
      }
    });
    return () => unsub();
  }, []);

  const flash = useCallback((tone: 'ok' | 'warn' | 'err', text: string) => {
    setBanner({ tone, text });
    window.setTimeout(() => setBanner((cur) => (cur?.text === text ? null : cur)), 6000);
  }, []);

  const loadOnboardAndHistory = useCallback(async () => {
    if (!fbUser || offlineMode) return;
    try {
      const [onRes, hiRes] = await Promise.all([
        authFetch(`/api/staff/onboard?busCode=${encodeURIComponent(BUS_CODE)}`),
        authFetch('/api/staff/history'),
      ]);
      if (onRes.ok) {
        const d = await onRes.json();
        setOnboardList(d.passengers ?? []);
        localStorage.setItem(TEMP_ONBOARD_KEY, JSON.stringify(d.passengers ?? []));
      }
      if (hiRes.ok) {
        setHistory(await hiRes.json());
      }
    } catch {
      // keep existing local data
    }
  }, [fbUser, offlineMode]);

  useEffect(() => {
    if (fbUser && !offlineMode) {
      loadOnboardAndHistory();
    } else if (offlineMode) {
      try {
        const cachedOnboard = JSON.parse(localStorage.getItem(TEMP_ONBOARD_KEY) || '[]');
        setOnboardList(cachedOnboard);
      } catch {
        // ignore
      }
    }
  }, [fbUser, offlineMode, loadOnboardAndHistory]);

  // Publish GPS update to backend (throttled during simulation)
  const publishGps = useCallback(
    async (lat: number, lng: number, speedKmh: number, source: 'simulated' | 'live') => {
      if (!fbUser || offlineMode) return;
      try {
        await authFetch('/api/gps/live378', {
          method: 'POST',
          body: JSON.stringify({ busCode: BUS_CODE, latitude: lat, longitude: lng, speedKmh, source }),
        });
      } catch {
        // ignore transient network failures
      }
    },
    [fbUser, offlineMode],
  );

  // Stop road simulation cleanly
  const stopSimulation = useCallback(() => {
    if (simRef.current.timer !== null) {
      window.clearInterval(simRef.current.timer);
      simRef.current.timer = null;
    }
    setSimRunning(false);
  }, []);

  // Stop live phone GPS
  const stopLiveGps = useCallback(() => {
    if (watchIdRef.current !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    setLiveGpsActive(false);
  }, []);

  useEffect(() => {
    return () => {
      stopSimulation();
      stopLiveGps();
    };
  }, [stopSimulation, stopLiveGps]);

  // Start road-following simulation along OSRM Route 378 geometry
  const startSimulation = () => {
    if (!roadRoute) {
      flash('warn', 'Road geometry is still loading. Try again in a second.');
      return;
    }
    stopLiveGps();
    setGpsMode('simulated');
    setSimRunning(true);
    simRef.current.segIdx = Math.min(currentStopIdx, roadRoute.segments.length - 1);
    simRef.current.distM = 0;

    const tickMs = 250;
    const baseSpeedMps = 8.5; // ~30 km/h urban bus speed

    if (simRef.current.timer !== null) window.clearInterval(simRef.current.timer);
    simRef.current.timer = window.setInterval(() => {
      const seg = roadRoute.segments[simRef.current.segIdx];
      if (!seg) {
        stopSimulation();
        return;
      }
      simRef.current.distM += baseSpeedMps * simSpeed * (tickMs / 1000);
      if (simRef.current.distM >= seg.length) {
        const nextIdx = simRef.current.segIdx + 1;
        setCurrentStopIdx(nextIdx);
        const st = ROUTE_378_STOPS[nextIdx];
        if (st) {
          setBusLat(st.lat);
          setBusLng(st.lng);
          publishGps(st.lat, st.lng, 0, 'simulated');
        }
        if (nextIdx >= roadRoute.segments.length) {
          stopSimulation();
          flash('ok', 'Reached Electronic City Bus Station (end of Route 378).');
          return;
        }
        simRef.current.segIdx = nextIdx;
        simRef.current.distM = 0;
        return;
      }

      const [lat, lng] = positionAtDistance(seg, simRef.current.distM);
      setBusLat(lat);
      setBusLng(lng);
      const now = Date.now();
      if (now - simRef.current.lastPush >= 1800) {
        simRef.current.lastPush = now;
        publishGps(lat, lng, 28, 'simulated');
      }
    }, tickMs);
  };

  // Start real phone/device GPS tracking with auto-stop dwell detection (100m / 8s)
  const startLiveGps = () => {
    if (!navigator.geolocation) {
      flash('err', 'Geolocation API is not supported on this device/browser.');
      return;
    }
    stopSimulation();
    setGpsMode('live');
    setLiveGpsActive(true);
    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const spd = pos.coords.speed ? Math.round(pos.coords.speed * 3.6) : 0;
        setBusLat(lat);
        setBusLng(lng);
        publishGps(lat, lng, spd, 'live');

        // Auto-stop detection: within 100m for >= 8s
        const nearest = nearestStopIndex(lat, lng);
        if (nearest.distanceM <= 100) {
          if (dwellRef.current.stopIdx !== nearest.index) {
            dwellRef.current = { stopIdx: nearest.index, since: Date.now() };
          } else if (Date.now() - dwellRef.current.since >= 8000 && currentStopIdx !== nearest.index) {
            setCurrentStopIdx(nearest.index);
            flash('ok', `Auto-detected stop arrival: ${ROUTE_378_STOPS[nearest.index].name}`);
          }
        } else {
          dwellRef.current = { stopIdx: null, since: 0 };
        }
      },
      (err) => {
        flash('err', `Live GPS error: ${err.message}`);
        stopLiveGps();
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 },
    );
  };

  const handleManualNextStop = () => {
    const next = Math.min(ROUTE_378_STOPS.length - 1, currentStopIdx + 1);
    setCurrentStopIdx(next);
    const st = ROUTE_378_STOPS[next];
    setBusLat(st.lat);
    setBusLng(st.lng);
    publishGps(st.lat, st.lng, 0, gpsMode);
    flash('ok', `Marked arrival at ${st.name}`);
  };

  const handleDownloadOfflineCache = async () => {
    try {
      const res = await authFetch(`/api/staff/offline-cache?routeCode=${ROUTE_CODE}`);
      const data = await res.json();
      if (!res.ok) {
        flash('err', data?.error ?? 'Failed to download offline cache.');
        return;
      }
      setOfflineCache(data.tickets ?? []);
      localStorage.setItem(OFFLINE_CACHE_KEY, JSON.stringify(data.tickets ?? []));
      flash('ok', `Cached ${(data.tickets ?? []).length} active ticket(s) locally for offline verification.`);
    } catch {
      flash('err', 'Unable to download offline ticket cache.');
    }
  };

  const handleLookupTicket = async (source: 'ble_esp32' | 'manual_entry') => {
    const cleaned = normalizeTicketCode(ticketInput);
    if (!cleaned) return;
    setInputSource(source);
    setFaceCompare(null);
    setLookupResult(null);

    if (offlineMode) {
      const cached = offlineCache.find((t) => t.ticketCode === cleaned) ?? null;
      const evalRes = evaluateTicketForBoarding({
        ticket: cached
          ? {
              ticketCode: cached.ticketCode,
              routeCode: cached.routeCode,
              status: cached.status,
              usePolicy: cached.usePolicy,
              expiresAt: cached.expiresAt,
              redeemedBusCode: null,
            }
          : null,
        busCode: BUS_CODE,
        routeCode: ROUTE_CODE,
      });
      setLookupResult({
        ok: evalRes.ok,
        code: evalRes.code,
        message: cached ? `${evalRes.message} (Offline cache)` : 'Ticket not found in local offline cache.',
        ticket: cached,
        biometrics: cached
          ? {
              photoDataUrl: null,
              embedding: cached.embedding,
              qualityScore: cached.embedding ? 0.8 : 0,
              faceDetected: Boolean(cached.embedding),
              purgedAt: null,
            }
          : null,
      });
      return;
    }

    try {
      if (source === 'ble_esp32') {
        // Simulate ESP32 BLE reception -> Wi-Fi HTTP forward to backend (never trusts BLE alone)
        await authFetch('/api/devices/ticket-event', {
          method: 'POST',
          body: JSON.stringify({
            deviceCode: DEVICE_CODE,
            busCode: BUS_CODE,
            routeCode: ROUTE_CODE,
            ticketCode: cleaned,
            channel: 'ble_rx',
            rssi: -61,
          }),
        });
      }

      const res = await authFetch('/api/staff/lookup-ticket', {
        method: 'POST',
        body: JSON.stringify({
          ticketCode: cleaned,
          busCode: BUS_CODE,
          routeCode: ROUTE_CODE,
          inputSource: source,
        }),
      });
      const data = await res.json();
      setLookupResult({
        ok: Boolean(data.ok),
        code: (data.code ?? 'TICKET_NOT_FOUND') as VerificationResultCode,
        message: data.message ?? data.error ?? 'Lookup completed.',
        ticket: data.ticket ?? null,
        biometrics: data.biometrics ?? null,
      });
      loadOnboardAndHistory();
    } catch {
      flash('err', 'Network error looking up ticket.');
    }
  };

  const handleLiveFaceCaptured = (live: CapturedFaceData) => {
    const comp = compareFaceEmbeddings(
      lookupResult?.biometrics?.embedding ?? null,
      live.embedding,
      { distanceThreshold: threshold, qualityScore: live.qualityScore, minQuality: 0.35 },
    );
    setFaceCompare(comp);
  };

  const queueOfflineEvent = (ev: OfflineQueueEvent) => {
    const next = [...offlineQueue, ev];
    setOfflineQueue(next);
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(next));
  };

  const handleConfirmBoarding = async (manualOverride: boolean) => {
    if (!lookupResult?.ticket) return;
    setBusyAction(true);
    const stopName = ROUTE_378_STOPS[currentStopIdx]?.name ?? lookupResult.ticket.sourceStop;
    const verificationResult: 'VERIFIED' | 'MANUAL_REVIEW_REQUIRED' =
      !manualOverride && faceCompare?.result === 'VERIFIED' ? 'VERIFIED' : 'MANUAL_REVIEW_REQUIRED';

    if (offlineMode) {
      queueOfflineEvent({
        localId: `LOC-${Date.now()}`,
        action: 'boarding',
        ticketCode: lookupResult.ticket.ticketCode,
        stopName,
        verificationResult,
        similarityScore: faceCompare?.similarity ?? null,
        euclideanDistance: faceCompare?.distance ?? null,
        recordedAt: new Date().toISOString(),
      });
      const localOnboard: OnboardPassenger = {
        ticketCode: lookupResult.ticket.ticketCode,
        passengerLabel: lookupResult.ticket.passengerLabel,
        sourceStop: lookupResult.ticket.sourceStop,
        destinationStop: lookupResult.ticket.destinationStop,
        destLat: lookupResult.ticket.destLat,
        destLng: lookupResult.ticket.destLng,
        boardingStop: stopName,
        boardedAt: new Date().toISOString(),
        expiresAt: lookupResult.ticket.expiresAt,
        passedExpiryWhileOnboard: false,
        distanceToDestM: null,
        approachingDestination: false,
      };
      const nextOnboard = [localOnboard, ...onboardList];
      setOnboardList(nextOnboard);
      localStorage.setItem(TEMP_ONBOARD_KEY, JSON.stringify(nextOnboard));
      flash('warn', `Queued offline boarding for ${lookupResult.ticket.ticketCode}. Sync when online.`);
      setLookupResult(null);
      setFaceCompare(null);
      setTicketInput('');
      setBusyAction(false);
      return;
    }

    try {
      const res = await authFetch('/api/staff/confirm-boarding', {
        method: 'POST',
        body: JSON.stringify({
          ticketCode: lookupResult.ticket.ticketCode,
          busCode: BUS_CODE,
          routeCode: ROUTE_CODE,
          stopName,
          latitude: busLat,
          longitude: busLng,
          inputSource,
          verificationResult,
          similarityScore: faceCompare?.similarity ?? null,
          euclideanDistance: faceCompare?.distance ?? null,
          thresholdUsed: threshold,
          manualOverride,
          notes: overrideNote.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        flash('err', data?.message ?? data?.error ?? 'Could not confirm boarding.');
      } else {
        flash('ok', `Boarding confirmed for ${lookupResult.ticket.ticketCode} (${verificationResult}).`);
        setLookupResult(null);
        setFaceCompare(null);
        setTicketInput('');
        setOverrideNote('');
        loadOnboardAndHistory();
      }
    } catch {
      flash('err', 'Network error confirming boarding.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleFlagAttempt = async () => {
    const code = lookupResult?.ticket?.ticketCode || normalizeTicketCode(ticketInput);
    if (!code) return;
    const stopName = ROUTE_378_STOPS[currentStopIdx]?.name ?? '';
    const vRes = faceCompare?.result ?? lookupResult?.code ?? 'MANUAL_REVIEW_REQUIRED';
    try {
      await authFetch('/api/staff/flag-attempt', {
        method: 'POST',
        body: JSON.stringify({
          ticketCode: code,
          busCode: BUS_CODE,
          routeCode: ROUTE_CODE,
          stopName,
          inputSource,
          verificationResult: vRes === 'VERIFIED' ? 'MANUAL_REVIEW_REQUIRED' : vRes,
          similarityScore: faceCompare?.similarity ?? null,
          euclideanDistance: faceCompare?.distance ?? null,
          thresholdUsed: threshold,
          notes: overrideNote.trim() || 'Flagged for conductor manual ticket check (not an automatic accusation).',
        }),
      });
      flash('warn', `Logged ${vRes} for manual review without accusing the passenger.`);
      loadOnboardAndHistory();
    } catch {
      flash('err', 'Failed to log manual review flag.');
    }
  };

  const handleConfirmExit = async (p: OnboardPassenger) => {
    const exitStop = ROUTE_378_STOPS[currentStopIdx]?.name ?? p.destinationStop;
    if (offlineMode) {
      queueOfflineEvent({
        localId: `EXIT-${Date.now()}`,
        action: 'exit',
        ticketCode: p.ticketCode,
        stopName: exitStop,
        verificationResult: 'COMPLETED',
        recordedAt: new Date().toISOString(),
      });
      const remaining = onboardList.filter((item) => item.ticketCode !== p.ticketCode);
      setOnboardList(remaining);
      localStorage.setItem(TEMP_ONBOARD_KEY, JSON.stringify(remaining));
      flash('warn', `Queued offline exit for ${p.ticketCode}. Sync to purge booking biometrics.`);
      return;
    }
    try {
      const res = await authFetch('/api/staff/confirm-exit', {
        method: 'POST',
        body: JSON.stringify({
          ticketCode: p.ticketCode,
          busCode: BUS_CODE,
          exitStop,
          latitude: busLat,
          longitude: busLng,
          method: 'conductor_confirm',
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        flash('err', data?.error ?? 'Could not confirm exit.');
        return;
      }
      flash('ok', `Exit confirmed for ${p.ticketCode} at ${exitStop}. Temporary face data purged.`);
      loadOnboardAndHistory();
    } catch {
      flash('err', 'Network error confirming exit.');
    }
  };

  const handleSyncOfflineQueue = async () => {
    if (offlineQueue.length === 0) return;
    try {
      const res = await authFetch('/api/staff/sync-offline', {
        method: 'POST',
        body: JSON.stringify({ busCode: BUS_CODE, events: offlineQueue }),
      });
      const data = await res.json();
      if (!res.ok) {
        flash('err', data?.error ?? 'Offline sync failed.');
        return;
      }
      setSyncReport(data.results ?? []);
      setOfflineQueue([]);
      localStorage.removeItem(OFFLINE_QUEUE_KEY);
      setOfflineMode(false);
      flash(
        data.conflicts > 0 ? 'warn' : 'ok',
        `Sync complete: ${data.synced} synced, ${data.conflicts} conflict(s).`,
      );
      loadOnboardAndHistory();
    } catch {
      flash('err', 'Unable to reach server for sync.');
    }
  };

  const crowd = useMemo(() => crowdLevelForOnboard(onboardList.length, ROUTE_378_CAPACITY), [onboardList.length]);
  const segmentLoads = useMemo(() => {
    return ROUTE_378_STOPS.slice(0, -1).map((st, idx) => {
      const load = onboardList.filter((p) => {
        const sIdx = ROUTE_378_STOPS.findIndex((x) => x.name === p.sourceStop);
        const dIdx = ROUTE_378_STOPS.findIndex((x) => x.name === p.destinationStop);
        if (sIdx < 0 || dIdx < 0) return false;
        const lo = Math.min(sIdx, dIdx);
        const hi = Math.max(sIdx, dIdx);
        return idx >= lo && idx < hi;
      }).length;
      return { name: st.name, load };
    });
  }, [onboardList]);

  // Sign-in gate for Bus Staff
  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F4F6F8] text-sm text-slate-600">
        Checking staff session…
      </div>
    );
  }

  if (!fbUser) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F4F6F8] p-4">
        <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-800"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to Hub
          </button>
          <h1 className="text-lg font-bold text-slate-900">Bus Staff App Sign In</h1>
          <p className="mt-1 text-xs text-slate-500">
            Authorized conductors, inspectors, and administrators only. Sign in to verify tickets, run live Route 378
            GPS, and confirm passenger exits.
          </p>
          {authError && (
            <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {authError}
            </div>
          )}
          <button
            type="button"
            onClick={async () => {
              setAuthError(null);
              try {
                await signInWithGoogle();
              } catch (e) {
                setAuthError(e instanceof Error ? e.message : 'Sign-in cancelled or failed.');
              }
            }}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-md bg-[#0F3D5E] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0c314b]"
          >
            Sign in with Google
          </button>
        </div>
      </div>
    );
  }

  const verifiedCount = history.boardings.filter((b) => b.verificationResult === 'VERIFIED').length;
  const reviewCount = history.boardings.filter((b) =>
    ['MANUAL_REVIEW_REQUIRED', 'FACE_MISMATCH', 'TICKET_ALREADY_USED', 'TICKET_EXPIRED'].includes(b.verificationResult),
  ).length;

  return (
    <div className="min-h-screen bg-[#F4F6F8] text-slate-900">
      {/* Staff Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div>
              <h1 className="text-sm font-bold text-slate-900">Bus Staff App · {BUS_CODE}</h1>
              <p className="text-[11px] text-slate-500">
                Route {ROUTE_CODE} · {ROUTE_378_STOPS[currentStopIdx]?.name} · Role: {userRole}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setOfflineMode((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-medium transition ${
                offlineMode
                  ? 'border-amber-300 bg-amber-50 text-amber-800'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800'
              }`}
            >
              {offlineMode ? <WifiOff className="h-3.5 w-3.5" /> : <Wifi className="h-3.5 w-3.5" />}
              {offlineMode ? `Offline Sim (${offlineQueue.length} queued)` : 'Online'}
            </button>
            <button
              type="button"
              onClick={() => logOut()}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </div>
        </div>

        {/* Tab Bar */}
        <div className="mx-auto flex max-w-6xl gap-1 overflow-x-auto border-t border-slate-100 px-4 py-1.5 text-xs font-medium">
          {[
            { id: 'auto', label: 'Auto-Boarding Camera', icon: ScanFace },
            { id: 'verify', label: 'Manual Verify', icon: UserCheck },
            { id: 'onboard', label: `Onboard & Exit (${onboardList.length})`, icon: Users },
            { id: 'gps', label: 'Live GPS & Route 378', icon: MapPin },
            { id: 'offline', label: `Offline Sync (${offlineQueue.length})`, icon: CloudOff },
            { id: 'history', label: 'History & Alerts', icon: History },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as typeof tab)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 transition ${
                  tab === item.id
                    ? 'bg-[#0F3D5E] text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-5 space-y-4">
        {/* KPI Strip */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-[11px] uppercase text-slate-400">Onboard Now</p>
            <p className="mt-0.5 font-mono text-xl font-bold text-slate-900 tabular-nums">
              {onboardList.length} / {ROUTE_378_CAPACITY}
            </p>
            <p className="text-[11px] text-slate-500">{crowd.label}</p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-[11px] uppercase text-slate-400">Verified Boardings</p>
            <p className="mt-0.5 font-mono text-xl font-bold text-emerald-700 tabular-nums">{verifiedCount}</p>
            <p className="text-[11px] text-slate-500">Recent log entries</p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-[11px] uppercase text-slate-400">Review / Flagged</p>
            <p className="mt-0.5 font-mono text-xl font-bold text-amber-700 tabular-nums">{reviewCount}</p>
            <p className="text-[11px] text-slate-500">Manual check queue</p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-[11px] uppercase text-slate-400">GPS & Gateway</p>
            <p className="mt-0.5 text-sm font-bold text-slate-900">
              {gpsMode === 'live' ? 'LIVE GPS' : 'SIMULATED'}
            </p>
            <p className="text-[11px] text-slate-500">ESP32-378-01 ready (sim)</p>
          </div>
        </div>

        {banner && (
          <div
            className={`flex items-center gap-2 rounded-md border px-4 py-2.5 text-xs font-medium ${
              banner.tone === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : banner.tone === 'warn'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {banner.tone === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            <span>{banner.text}</span>
          </div>
        )}

        {/* TAB 0: AUTO-BOARDING MULTI-PERSON CAMERA */}
        {tab === 'auto' && (
          <AutoBoardingPanel
            busCode={BUS_CODE}
            routeCode={ROUTE_CODE}
            stopName={ROUTE_378_STOPS[currentStopIdx]?.name ?? ''}
            deviceCode={DEVICE_CODE}
            busLat={busLat}
            busLng={busLng}
            onApproved={() => loadOnboardAndHistory()}
          />
        )}

        {/* TAB 1: VERIFY BOARDING */}
        {tab === 'verify' && (
          <div className="grid gap-5 lg:grid-cols-2">
            <div className="space-y-4">
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="text-sm font-bold text-slate-900">Receive Ticket Code</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Accept smartphone codes via simulated ESP32 BLE/Wi-Fi gateway OR type printed counter tickets manually.
                </p>

                <div className="mt-3 flex gap-2">
                  <input
                    type="text"
                    value={ticketInput}
                    onChange={(e) => setTicketInput(e.target.value.toUpperCase())}
                    placeholder="SB-XXXX-XXXX"
                    className="flex-1 rounded-md border border-slate-200 px-3 py-2 font-mono text-sm uppercase focus:border-[#0F3D5E] focus:outline-none"
                  />
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handleLookupTicket('ble_esp32')}
                    className="inline-flex items-center gap-1.5 rounded-md bg-sky-700 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-800"
                  >
                    <Radio className="h-3.5 w-3.5" />
                    Receive via ESP32 BLE (Sim)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleLookupTicket('manual_entry')}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0c314b]"
                  >
                    Lookup Manual / Printed Code
                  </button>
                </div>
              </section>

              {lookupResult && (
                <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
                  <div className={`rounded-md border px-3 py-2 text-xs ${statusToneClasses(lookupResult.code)}`}>
                    <span className="font-mono font-bold">{lookupResult.code}</span>
                    <span className="ml-2">{lookupResult.message}</span>
                  </div>

                  {lookupResult.ticket && (
                    <div className="flex gap-4">
                      {lookupResult.biometrics?.photoDataUrl ? (
                        <img
                          src={lookupResult.biometrics.photoDataUrl}
                          alt="Booking passenger"
                          className="h-24 w-24 shrink-0 rounded-md border border-slate-200 object-cover"
                        />
                      ) : (
                        <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-md border border-dashed border-slate-300 bg-slate-50 px-2 text-center text-[10px] text-slate-400">
                          {lookupResult.biometrics?.purgedAt ? 'Photo purged (retention)' : 'No photo preview'}
                        </div>
                      )}
                      <div className="space-y-1 text-xs">
                        <p className="font-mono text-sm font-bold text-slate-900">{lookupResult.ticket.ticketCode}</p>
                        <p className="text-slate-700">
                          {lookupResult.ticket.sourceStop} → {lookupResult.ticket.destinationStop}
                        </p>
                        <p className="text-slate-500">
                          Route {lookupResult.ticket.routeCode} · {lookupResult.ticket.passengerLabel} · Status:{' '}
                          <span className="font-semibold text-slate-800">{lookupResult.ticket.status}</span>
                        </p>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          Expires: {new Date(lookupResult.ticket.expiresAt).toLocaleString()}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Face Match Threshold Slider */}
                  <div className="rounded-md border border-slate-100 bg-slate-50 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-700">Euclidean Match Threshold</span>
                      <span className="font-mono font-semibold text-slate-900">{threshold.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={0.35}
                      max={0.8}
                      step={0.01}
                      value={threshold}
                      onChange={(e) => setThreshold(Number(e.target.value))}
                      className="mt-1.5 w-full accent-[#0F3D5E]"
                    />
                    <p className="mt-1 text-[10px] text-slate-500">
                      Lower = stricter match. Real-world accuracy varies with lighting and pose; calibrate on field data.
                    </p>
                  </div>

                  {faceCompare && (
                    <div className={`rounded-md border px-3 py-2 text-xs ${statusToneClasses(faceCompare.result)}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-bold">{faceCompare.result}</span>
                        {faceCompare.distance !== null && (
                          <span className="font-mono text-[11px]">
                            dist={faceCompare.distance.toFixed(3)} · sim={Math.round((faceCompare.similarity ?? 0) * 100)}%
                          </span>
                        )}
                      </div>
                      <p className="mt-1">{faceCompare.message}</p>
                    </div>
                  )}

                  <input
                    type="text"
                    value={overrideNote}
                    onChange={(e) => setOverrideNote(e.target.value)}
                    placeholder="Optional conductor inspection note…"
                    className="w-full rounded-md border border-slate-200 px-3 py-1.5 text-xs focus:border-[#0F3D5E] focus:outline-none"
                  />

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busyAction || !lookupResult.ok || faceCompare?.result !== 'VERIFIED'}
                      onClick={() => handleConfirmBoarding(false)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-45"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Confirm Verified Boarding
                    </button>
                    <button
                      type="button"
                      disabled={busyAction || !lookupResult.ok}
                      onClick={() => handleConfirmBoarding(true)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-45"
                    >
                      Manual Verification Override
                    </button>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={handleFlagAttempt}
                      className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-100"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Flag for Manual Check
                    </button>
                  </div>
                </section>
              )}
            </div>

            <FaceCameraCapture
              label="Live Boarding Camera Verification"
              captureButtonText="Capture & Match Face"
              onCapture={handleLiveFaceCaptured}
            />
          </div>
        )}

        {/* TAB 2: ONBOARD & EXIT */}
        {tab === 'onboard' && (
          <section className="rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Active Onboard Passengers</h2>
                <p className="text-xs text-slate-500">
                  Explicit conductor confirmation required to exit — passengers are never auto-exited at their stop.
                </p>
              </div>
              <button
                type="button"
                onClick={loadOnboardAndHistory}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </button>
            </div>

            {onboardList.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">No active onboard passengers right now.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Ticket</th>
                      <th className="px-4 py-2.5">Passenger</th>
                      <th className="px-4 py-2.5">Journey</th>
                      <th className="px-4 py-2.5">Distance to Dest</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5 text-right">Exit Confirmation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {onboardList.map((p) => (
                      <tr key={p.ticketCode} className={p.approachingDestination ? 'bg-amber-50/70' : ''}>
                        <td className="px-4 py-3 font-mono font-bold text-slate-900">{p.ticketCode}</td>
                        <td className="px-4 py-3 text-slate-700">{p.passengerLabel}</td>
                        <td className="px-4 py-3 text-slate-700">
                          {p.sourceStop} → <span className="font-semibold">{p.destinationStop}</span>
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                          {p.distanceToDestM !== null ? `${p.distanceToDestM} m` : '—'}
                        </td>
                        <td className="px-4 py-3">
                          {p.approachingDestination && (
                            <span className="mr-1 rounded bg-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                              APPROACHING
                            </span>
                          )}
                          {p.passedExpiryWhileOnboard && (
                            <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800">
                              Valid onboard (&gt;24h)
                            </span>
                          )}
                          {!p.approachingDestination && !p.passedExpiryWhileOnboard && (
                            <span className="text-emerald-700 font-medium">Onboard</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => handleConfirmExit(p)}
                            className="rounded-md bg-[#0F3D5E] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0c314b]"
                          >
                            Confirm Exit
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* TAB 3: LIVE GPS & ROUTE 378 */}
        {tab === 'gps' && (
          <div className="space-y-4">
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-center gap-2">
                {!simRunning ? (
                  <button
                    type="button"
                    onClick={startSimulation}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0c314b]"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Start Route 378 Simulation
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={stopSimulation}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-700"
                  >
                    <Square className="h-3.5 w-3.5" />
                    Stop Simulation
                  </button>
                )}

                <div className="flex items-center rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
                  {([4, 10, 22] as const).map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      onClick={() => setSimSpeed(spd)}
                      className={`rounded px-2 py-1 font-mono font-semibold ${
                        simSpeed === spd ? 'bg-white text-[#0F3D5E] shadow-sm' : 'text-slate-600'
                      }`}
                    >
                      {spd}×
                    </button>
                  ))}
                </div>

                {!liveGpsActive ? (
                  <button
                    type="button"
                    onClick={startLiveGps}
                    className="inline-flex items-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
                  >
                    <Navigation className="h-3.5 w-3.5" />
                    Use Live Phone GPS
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={stopLiveGps}
                    className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700"
                  >
                    Stop Live GPS
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={handleManualNextStop}
                className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
              >
                Reached Next Stop →
              </button>
            </section>

            <LiveRouteMap
              busLat={busLat}
              busLng={busLng}
              busCode={BUS_CODE}
              gpsMode={gpsMode}
              onboardCount={onboardList.length}
              capacity={ROUTE_378_CAPACITY}
              crowdLevel={crowd.label}
              highlightSourceIndex={currentStopIdx}
              heightClass="h-96"
              onRoadLoaded={(r) => setRoadRoute(r)}
            />

            <section className="rounded-lg border border-slate-200 bg-white p-4">
              <h3 className="text-sm font-bold text-slate-900">Segment Occupancy & Stop Progress</h3>
              <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {segmentLoads.map((seg, i) => (
                  <div
                    key={seg.name}
                    className={`rounded-md border px-3 py-2 text-xs ${
                      i === currentStopIdx ? 'border-[#0F3D5E] bg-sky-50/50' : 'border-slate-100 bg-slate-50'
                    }`}
                  >
                    <div className="flex justify-between font-medium">
                      <span className="truncate">
                        {i + 1}. {seg.name}
                      </span>
                      <span className="font-mono text-slate-700 tabular-nums">{seg.load}</span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-slate-200">
                      <div
                        className="h-full bg-[#0F3D5E]"
                        style={{ width: `${Math.min(100, (seg.load / ROUTE_378_CAPACITY) * 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* TAB 4: OFFLINE SYNC */}
        {tab === 'offline' && (
          <div className="space-y-4">
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
              <p className="font-bold">Offline Verification Honesty Notice</p>
              <p className="mt-1">
                When operating offline, this bus validates tickets against its cached snapshot only. It cannot guarantee
                global duplicate-ticket prevention across two disconnected buses until both reconnect and run conflict
                resolution against PostgreSQL.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
                <h3 className="text-sm font-bold text-slate-900">Local Authorized Ticket Cache</h3>
                <p className="text-xs text-slate-500">
                  Currently cached: <span className="font-mono font-bold text-slate-900">{offlineCache.length}</span>{' '}
                  active Route 378 ticket(s) (minimal fields + embeddings only).
                </p>
                <button
                  type="button"
                  onClick={handleDownloadOfflineCache}
                  disabled={offlineMode}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#0F3D5E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0c314b] disabled:opacity-45"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Download / Refresh Offline Cache
                </button>
              </section>

              <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
                <h3 className="text-sm font-bold text-slate-900">Pending Offline Queue</h3>
                <p className="text-xs text-slate-500">
                  Queued events waiting for sync:{' '}
                  <span className="font-mono font-bold text-slate-900">{offlineQueue.length}</span>
                </p>
                <button
                  type="button"
                  disabled={offlineQueue.length === 0}
                  onClick={handleSyncOfflineQueue}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-45"
                >
                  Reconnect & Sync Queue
                </button>
              </section>
            </div>

            {syncReport.length > 0 && (
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h3 className="mb-2 text-sm font-bold text-slate-900">Last Sync Report</h3>
                <div className="space-y-1.5 text-xs">
                  {syncReport.map((r, i) => (
                    <div key={`${r.ticketCode}-${i}`} className="flex justify-between border-b border-slate-100 pb-1.5">
                      <span className="font-mono font-semibold">{r.ticketCode}</span>
                      <span className={r.status === 'synced' ? 'text-emerald-700' : 'text-red-700'}>
                        {r.status.toUpperCase()} — {r.message}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {/* TAB 5: HISTORY & ALERTS */}
        {tab === 'history' && (
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
              <div className="border-b border-slate-200 px-4 py-3">
                <h3 className="text-sm font-bold text-slate-900">Boarding Verification Log</h3>
              </div>
              <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 text-xs">
                {history.boardings.length === 0 ? (
                  <p className="p-6 text-center text-slate-500">No verification events recorded yet.</p>
                ) : (
                  history.boardings.map((b) => (
                    <div key={b.id} className="px-4 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-bold text-slate-900">{b.ticketCode}</span>
                        <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${statusToneClasses(b.verificationResult)}`}>
                          {b.verificationResult}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        {b.inputSource} · {b.stopName || 'n/a'}
                        {b.euclideanDistance !== null ? ` · dist=${b.euclideanDistance.toFixed(3)}` : ''}
                        {b.manualOverride ? ' · Manual override' : ''}
                        {b.syncedFromOffline ? ' · Offline sync' : ''}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
              <div className="border-b border-slate-200 px-4 py-3">
                <h3 className="text-sm font-bold text-slate-900">ESP32 Events & Exits</h3>
              </div>
              <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 text-xs">
                {history.exits.map((ex) => (
                  <div key={`ex-${ex.id}`} className="px-4 py-2.5">
                    <div className="flex justify-between">
                      <span className="font-mono font-bold text-slate-900">{ex.ticketCode}</span>
                      <span className="text-[10px] font-semibold text-emerald-700">EXIT CONFIRMED</span>
                    </div>
                    <p className="text-[11px] text-slate-500">
                      {ex.exitStop} · by {ex.confirmedByEmail}
                    </p>
                  </div>
                ))}
                {history.deviceEvents.map((dv) => (
                  <div key={`dv-${dv.id}`} className="px-4 py-2.5">
                    <div className="flex justify-between">
                      <span className="font-mono font-semibold text-slate-800">
                        {dv.deviceCode} · {dv.ticketCode || 'heartbeat'}
                      </span>
                      <span className="font-mono text-[10px] text-sky-700">{dv.eventType}</span>
                    </div>
                    {dv.verificationResult && (
                      <p className="text-[11px] text-slate-500">Check: {dv.verificationResult}</p>
                    )}
                  </div>
                ))}
                {history.exits.length === 0 && history.deviceEvents.length === 0 && (
                  <p className="p-6 text-center text-slate-500">No exits or ESP32 events yet.</p>
                )}
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
