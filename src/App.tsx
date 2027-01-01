import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Activity,
  AlertTriangle,
  Bus as BusIcon,
  Camera,
  CreditCard,
  FileImage,
  LayoutDashboard,
  LogOut,
  MapPin,
  Menu,
  RefreshCw,
  Route,
  Scale,
  Shield,
  Users,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { auth, authFetch, logOut, signInWithGoogle } from './lib/firebase.ts';
import type {
  AlertRecord,
  AppUser,
  CameraRecord,
  DashboardPayload,
  ReconciliationRecord,
  SegmentOccupancyRecord,
} from './types.ts';
import { CameraFeedPanel } from './components/CameraFeedPanel.tsx';
import { RouteMapView } from './components/RouteMapView.tsx';
import { EtmPaymentsPanel } from './components/EtmPaymentsPanel.tsx';
import { InspectorEvidencePanel } from './components/InspectorEvidencePanel.tsx';

type NavKey =
  | 'overview'
  | 'cctv'
  | 'fleet'
  | 'gps'
  | 'journeys'
  | 'reconciliation'
  | 'alerts'
  | 'etm'
  | 'inspector'
  | 'evidence'
  | 'health'
  | 'admin';

const PAYMENT_COLORS = ['#0F3D5E', '#16A34A', '#D97706', '#DC2626'];

export default function App() {
  const [fbUser, setFbUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [appUser, setAppUser] = useState<AppUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<NavKey>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [selectedBusId, setSelectedBusId] = useState<number | null>(null);

  // Backend state
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [etmData, setEtmData] = useState<{ transactions: []; tickets: []; payments: [] }>({
    transactions: [],
    tickets: [],
    payments: [],
  });
  const [reconciliations, setReconciliations] = useState<ReconciliationRecord[]>([]);
  const [segments, setSegments] = useState<SegmentOccupancyRecord[]>([]);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [journeys, setJourneys] = useState<Array<{
    id: number;
    journeyCode: string;
    busId: number;
    boardingStopId: number | null;
    alightingStopId: number | null;
    confidence: number;
    status: string;
    notes: string;
    boardingTime: string;
  }>>([]);
  const [countsData, setCountsData] = useState<{
    counts: Array<{ id: number; busId: number; stopId: number | null; boardingCount: number; alightingCount: number; netOccupancy: number; uncertainCount: number; recordedAt: string }>;
    events: Array<{ id: number; cameraId: number; eventType: string; trackId: number | null; confidence: number; uncertain: boolean; recordedAt: string; notes: string }>;
  }>({ counts: [], events: [] });
  const [incidents, setIncidents] = useState([]);
  const [evidence, setEvidence] = useState([]);
  const [usersList, setUsersList] = useState<AppUser[]>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: number; userEmail: string; role: string; action: string; entityType: string; details: string; createdAt: string }>>([]);
  const [gpsEvents, setGpsEvents] = useState<Array<{ id: number; busId: number; stopId: number | null; latitude: number; longitude: number; speedKmh: number; eventType: string; source: string; recordedAt: string }>>([]);
  const [simulatingGps, setSimulatingGps] = useState(false);

  // Admin creation quick form
  const [newBusCode, setNewBusCode] = useState('');
  const [newBusReg, setNewBusReg] = useState('');
  const [newStopCode, setNewStopCode] = useState('');
  const [newStopName, setNewStopName] = useState('');
  const [newStopLat, setNewStopLat] = useState('12.9500');
  const [newStopLng, setNewStopLng] = useState('77.6550');

  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setFbUser(u);
      setAuthReady(true);
      if (!u) {
        setAppUser(null);
        setDashboard(null);
      }
    });
    return () => unsub();
  }, []);

  const loadAllData = useCallback(async () => {
    if (!auth.currentUser) return;
    setLoading(true);
    setGlobalError(null);
    try {
      const meRes = await authFetch('/api/me');
      if (!meRes.ok) throw new Error('Unable to verify session');
      const meData = await meRes.json();
      setAppUser(meData.user);

      const q = selectedBusId ? `?busId=${selectedBusId}` : '';
      const [dashRes, etmRes, recRes, occRes, alertRes, jRes, cntRes, incRes, gpsRes] = await Promise.all([
        authFetch(`/api/dashboard${q}`),
        authFetch('/api/etm/transactions'),
        authFetch(`/api/reconciliation${q}`),
        authFetch(`/api/occupancy${q}`),
        authFetch('/api/alerts'),
        authFetch('/api/passengers/journeys'),
        authFetch(`/api/passengers/count${q}`),
        authFetch('/api/incidents'),
        authFetch(`/api/gps${q}`),
      ]);

      if (dashRes.ok) {
        const d = (await dashRes.json()) as DashboardPayload;
        setDashboard(d);
      }
      if (etmRes.ok) setEtmData(await etmRes.json());
      if (recRes.ok) setReconciliations((await recRes.json()).results ?? []);
      if (occRes.ok) setSegments((await occRes.json()).segments ?? []);
      if (alertRes.ok) setAlerts((await alertRes.json()).alerts ?? []);
      if (jRes.ok) setJourneys((await jRes.json()).journeys ?? []);
      if (cntRes.ok) setCountsData(await cntRes.json());
      if (incRes.ok) setIncidents((await incRes.json()).incidents ?? []);
      if (gpsRes.ok) setGpsEvents((await gpsRes.json()).events ?? []);

      if (meData.user.role === 'admin' || meData.user.role === 'inspector') {
        const evRes = await authFetch('/api/evidence');
        if (evRes.ok) setEvidence((await evRes.json()).evidence ?? []);
      }
      if (meData.user.role === 'admin') {
        const [uRes, aRes] = await Promise.all([authFetch('/api/users'), authFetch('/api/audit-logs')]);
        if (uRes.ok) setUsersList((await uRes.json()).users ?? []);
        if (aRes.ok) setAuditLogs((await aRes.json()).logs ?? []);
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Failed to load Smart Bus AI data');
    } finally {
      setLoading(false);
    }
  }, [selectedBusId]);

  useEffect(() => {
    if (!fbUser) return;
    void loadAllData();
  }, [fbUser, loadAllData]);

  // Authenticated WebSocket subscription for live updates
  useEffect(() => {
    if (!fbUser) return;
    let active = true;
    let reconnectTimer: number | null = null;

    const connect = async () => {
      try {
        const token = await fbUser.getIdToken();
        if (!active) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`);
        wsRef.current = ws;

        ws.onopen = () => {
          if (active) setWsConnected(true);
        };
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data));
            if (parsed.type && parsed.type !== 'connected') {
              void loadAllData();
            }
          } catch {
            // ignore non-JSON frame
          }
        };
        ws.onclose = () => {
          if (!active) return;
          setWsConnected(false);
          reconnectTimer = window.setTimeout(() => void connect(), 5000);
        };
        ws.onerror = () => ws.close();
      } catch {
        setWsConnected(false);
      }
    };

    void connect();
    return () => {
      active = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [fbUser, loadAllData]);

  const stopMap = useMemo(
    () => new Map((dashboard?.stops ?? []).map((s) => [s.id, s.stopCode])),
    [dashboard?.stops],
  );
  const busMap = useMemo(
    () => new Map((dashboard?.buses ?? []).map((b) => [b.id, b.busCode])),
    [dashboard?.buses],
  );

  const navItems: Array<{ group: string; key: NavKey; label: string; icon: React.ComponentType<{ className?: string }>; roles: AppUser['role'][] }> = [
    { group: 'Operations', key: 'overview', label: 'Overview', icon: LayoutDashboard, roles: ['admin', 'inspector', 'conductor'] },
    { group: 'Operations', key: 'cctv', label: 'Live CCTV & AI', icon: Camera, roles: ['admin', 'inspector'] },
    { group: 'Operations', key: 'fleet', label: 'Fleet & Routes', icon: Route, roles: ['admin'] },
    { group: 'Operations', key: 'gps', label: 'GPS Tracking', icon: MapPin, roles: ['admin', 'conductor', 'inspector'] },
    { group: 'Analytics', key: 'journeys', label: 'Counts & Journeys', icon: BusIcon, roles: ['admin', 'inspector'] },
    { group: 'Analytics', key: 'reconciliation', label: 'Reconciliation', icon: Scale, roles: ['admin', 'inspector', 'conductor'] },
    { group: 'Analytics', key: 'alerts', label: 'Discrepancy Alerts', icon: AlertTriangle, roles: ['admin', 'inspector'] },
    { group: 'Ticketing & Field', key: 'etm', label: 'ETM & Payments', icon: CreditCard, roles: ['admin', 'conductor'] },
    { group: 'Ticketing & Field', key: 'inspector', label: 'Inspector Console', icon: Shield, roles: ['admin', 'inspector'] },
    { group: 'Ticketing & Field', key: 'evidence', label: 'Evidence Vault', icon: FileImage, roles: ['admin', 'inspector'] },
    { group: 'Administration', key: 'health', label: 'Camera Health', icon: Activity, roles: ['admin'] },
    { group: 'Administration', key: 'admin', label: 'Users & Audit', icon: Users, roles: ['admin'] },
  ];

  const allowedNav = navItems.filter((n) => !appUser || n.roles.includes(appUser.role));

  async function handleSignIn() {
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed');
    }
  }

  async function handleSimulateGps(lat: number, lng: number, speedKmh: number) {
    const bus = dashboard?.buses.find((b) => (selectedBusId ? b.id === selectedBusId : true));
    if (!bus) return;
    setSimulatingGps(true);
    try {
      await authFetch('/api/gps', {
        method: 'POST',
        body: JSON.stringify({ busId: bus.id, latitude: lat, longitude: lng, speedKmh, source: 'simulated' }),
      });
      await loadAllData();
    } finally {
      setSimulatingGps(false);
    }
  }

  async function handleRunReconciliation() {
    await authFetch('/api/reconciliation/run', {
      method: 'POST',
      body: JSON.stringify({ busId: selectedBusId ?? undefined }),
    });
    await loadAllData();
  }

  async function handleAddBus(e: React.FormEvent) {
    e.preventDefault();
    if (!newBusCode || !newBusReg) return;
    await authFetch('/api/buses', {
      method: 'POST',
      body: JSON.stringify({
        busCode: newBusCode,
        registrationNo: newBusReg,
        capacity: 50,
        routeId: dashboard?.routes[0]?.id ?? null,
        depot: 'Central Depot',
        status: 'active',
      }),
    });
    setNewBusCode('');
    setNewBusReg('');
    await loadAllData();
  }

  async function handleAddStop(e: React.FormEvent) {
    e.preventDefault();
    if (!newStopCode || !newStopName) return;
    await authFetch('/api/stops', {
      method: 'POST',
      body: JSON.stringify({
        stopCode: newStopCode,
        name: newStopName,
        latitude: Number(newStopLat),
        longitude: Number(newStopLng),
        geofenceRadiusM: 75,
      }),
    });
    setNewStopCode('');
    setNewStopName('');
    await loadAllData();
  }

  async function handleUpdateUserRole(id: number, role: AppUser['role']) {
    await authFetch(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify({ role }) });
    await loadAllData();
  }

  function handleCameraUpdated(_updated: CameraRecord) {
    void loadAllData();
  }

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-600">
        Loading Smart Bus AI...
      </div>
    );
  }

  if (!fbUser) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div>
            <p className="text-xs font-medium text-[#0F3D5E] mb-2">Public Transit Computer Vision &amp; Fare Verification</p>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">Smart Bus AI</h1>
            <p className="text-sm text-slate-600 mt-2 leading-relaxed">
              Dual-camera passenger detection, SORT Kalman tracking, GPS stop association, ETM Cash/UPI reconciliation, and authorized incident verification.
            </p>
          </div>

          <div className="border-t border-slate-200 pt-4 text-xs text-slate-500 space-y-1.5">
            <p>• Role-based access for Administrators, Inspectors, and Conductors.</p>
            <p>• Discrepancies are flagged as investigation alerts, never automatic accusations.</p>
            <p>• Zero facial recognition; anonymous track IDs scoped strictly per camera.</p>
          </div>

          {authError && (
            <div className="px-3 py-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">{authError}</div>
          )}

          <button
            type="button"
            onClick={() => void handleSignIn()}
            className="w-full py-2.5 px-4 bg-[#0F3D5E] hover:bg-[#0B2D46] text-white text-sm font-medium rounded-lg transition-colors"
          >
            Sign in with Google
          </button>
        </div>
      </div>
    );
  }

  const activeBus = dashboard?.buses.find((b) => (selectedBusId ? b.id === selectedBusId : true));
  const activeRoute = dashboard?.routes.find((r) => r.id === activeBus?.routeId) ?? dashboard?.routes[0];
  const activeCameras = (dashboard?.cameras ?? []).filter((c) => (!activeBus ? true : c.busId === activeBus.id));
  const groups = Array.from(new Set(allowedNav.map((n) => n.group)));

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 flex-col bg-white border-r border-slate-200">
        <div className="px-5 py-4 border-b border-slate-200">
          <div className="text-base font-bold tracking-tight text-[#0F3D5E] whitespace-nowrap">Smart Bus AI</div>
          <div className="text-xs text-slate-500 mt-0.5 truncate">
            {appUser?.role ? appUser.role.toUpperCase() : 'LOADING'} · {appUser?.badgeId ?? ''}
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {groups.map((grp) => (
            <div key={grp} className="space-y-1">
              <div className="px-2.5 text-[11px] font-semibold text-slate-400 tracking-wide">{grp}</div>
              {allowedNav
                .filter((n) => n.group === grp)
                .map((item) => {
                  const Icon = item.icon;
                  const active = activeNav === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setActiveNav(item.key)}
                      className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#0F3D5E] text-white font-medium'
                          : 'text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
            </div>
          ))}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-600 space-y-2">
          <div className="truncate font-medium text-slate-800">{appUser?.name ?? fbUser.displayName}</div>
          <div className="truncate text-slate-500">{appUser?.email ?? fbUser.email}</div>
          <button
            type="button"
            onClick={() => void logOut()}
            className="inline-flex items-center gap-1.5 text-slate-600 hover:text-slate-900 pt-1"
          >
            <LogOut className="w-3.5 h-3.5" /> Sign out
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-64 bg-white h-full border-r border-slate-200 flex flex-col p-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <span className="font-bold text-[#0F3D5E]">Smart Bus AI</span>
              <button type="button" onClick={() => setMobileMenuOpen(false)}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto py-3 space-y-1">
              {allowedNav.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.key);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-sm ${
                      activeNav === item.key ? 'bg-[#0F3D5E] text-white' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => void logOut()}
              className="mt-2 py-2 text-xs text-slate-600 border-t border-slate-200 flex items-center gap-2"
            >
              <LogOut className="w-4 h-4" /> Sign out
            </button>
          </div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button type="button" className="lg:hidden" onClick={() => setMobileMenuOpen(true)}>
              <Menu className="w-5 h-5 text-slate-700" />
            </button>
            <div className="text-sm font-semibold text-slate-900 truncate">
              {allowedNav.find((n) => n.key === activeNav)?.label ?? 'Dashboard'}
            </div>
            <span className="hidden sm:inline text-xs text-slate-400">·</span>
            <span className="hidden sm:inline text-xs text-slate-500 whitespace-nowrap">
              {wsConnected ? 'Live sync connected' : 'Live sync reconnecting'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <select
              value={selectedBusId ?? ''}
              onChange={(e) => setSelectedBusId(e.target.value ? Number(e.target.value) : null)}
              className="text-xs border border-slate-300 rounded-md px-2.5 py-1.5 bg-white"
            >
              <option value="">All Buses</option>
              {(dashboard?.buses ?? []).map((b) => (
                <option key={b.id} value={b.id}>{b.busCode}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white hover:bg-slate-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-[1440px] w-full mx-auto space-y-6">
          {globalError && (
            <div className="px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
              {globalError}
            </div>
          )}

          {/* OVERVIEW */}
          {activeNav === 'overview' && dashboard && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {[
                  { label: 'Active Buses', value: `${dashboard.kpis.activeBuses}/${dashboard.kpis.totalBuses}` },
                  { label: 'Current Occupancy', value: dashboard.kpis.currentOccupancy },
                  { label: 'Boarded / Alighted', value: `${dashboard.kpis.totalBoarded} / ${dashboard.kpis.totalAlighted}` },
                  { label: 'Valid Cash / UPI', value: `${dashboard.kpis.cashTickets} / ${dashboard.kpis.upiTickets}` },
                  { label: 'Discrepancy Sum', value: dashboard.kpis.totalDiscrepancy, warn: dashboard.kpis.totalDiscrepancy > 0 },
                  { label: 'Ticket Transactions', value: dashboard.kpis.ticketTransactions },
                  { label: 'UPI Pending', value: dashboard.kpis.pendingUpi, warn: dashboard.kpis.pendingUpi > 0 },
                  { label: 'Pending Inspections', value: dashboard.kpis.pendingInspections },
                  { label: 'Confirmed Incidents', value: dashboard.kpis.confirmedIncidents },
                  { label: 'Valid Fare (INR)', value: dashboard.kpis.totalRevenue.toFixed(0) },
                ].map((k) => (
                  <div key={k.label} className="bg-white border border-slate-200 rounded-lg p-3.5">
                    <div className="text-xs text-slate-500">{k.label}</div>
                    <div
                      className={`text-xl font-bold font-mono tabular-nums mt-1 ${
                        k.warn ? 'text-amber-700' : 'text-slate-900'
                      }`}
                    >
                      {k.value}
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-semibold text-slate-900">Camera vs Ticketed Occupancy by Segment</h3>
                    <button
                      type="button"
                      onClick={() => void handleRunReconciliation()}
                      className="text-xs text-[#0F3D5E] font-medium hover:underline"
                    >
                      Recompute
                    </button>
                  </div>
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={dashboard.charts.segmentOccupancy}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="segment" tick={{ fontSize: 11 }} />
                        <YAxis tick={{ fontSize: 11 }} />
                        <Tooltip />
                        <Legend wrapperStyle={{ fontSize: 11 }} />
                        <Line type="monotone" dataKey="camera" name="Camera Est." stroke="#0F3D5E" strokeWidth={2.5} dot={{ r: 4 }} />
                        <Line type="monotone" dataKey="ticketed" name="Valid Ticketed" stroke="#16A34A" strokeWidth={2.5} dot={{ r: 4 }} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-3">Boarding vs Alighting by Stop</h3>
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={dashboard.charts.stopActivity}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="stopCode" tick={{ fontSize: 11 }} />
                        <YAxis tick={{ fontSize: 11 }} />
                        <Tooltip />
                        <Legend wrapperStyle={{ fontSize: 11 }} />
                        <Bar dataKey="boarding" name="Boarding" fill="#0F3D5E" radius={[3, 3, 0, 0]} />
                        <Bar dataKey="alighting" name="Alighting" fill="#D97706" radius={[3, 3, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Cash &amp; UPI Passenger Breakdown</h3>
                  <div className="h-52">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={dashboard.charts.paymentBreakdown.filter((d) => d.value > 0)}
                          dataKey="value"
                          nameKey="name"
                          innerRadius={45}
                          outerRadius={72}
                        >
                          {dashboard.charts.paymentBreakdown.map((entry, idx) => (
                            <Cell key={entry.name} fill={PAYMENT_COLORS[idx % PAYMENT_COLORS.length]} />
                          ))}
                        </Pie>
                        <Tooltip />
                        <Legend wrapperStyle={{ fontSize: 11 }} />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900">Recent Investigation Alerts (Possible Discrepancies)</h3>
                    <button
                      type="button"
                      onClick={() => setActiveNav('alerts')}
                      className="text-xs text-[#0F3D5E] font-medium hover:underline"
                    >
                      View all
                    </button>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {dashboard.recentAlerts.length === 0 ? (
                      <div className="p-6 text-xs text-slate-500">All segments currently reconciled.</div>
                    ) : (
                      dashboard.recentAlerts.map((a) => (
                        <div key={a.id} className="px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900">
                              {a.label} · <span className="font-mono">{a.incidentCode}</span>
                            </div>
                            <p className="text-slate-600 mt-0.5 truncate max-w-xl">{a.explanation}</p>
                          </div>
                          <div className="font-mono tabular-nums text-right shrink-0">
                            <div className="font-semibold text-amber-700">Diff +{a.discrepancy}</div>
                            <div className="text-slate-500">{a.verificationStatus}</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              <div className="bg-slate-100 border border-slate-200 rounded-lg px-4 py-3 text-xs text-slate-600">
                <strong>Operational Status:</strong> Camera detection + SORT tracking run live in-browser on CPU/WebGL · PostgreSQL persistence and WebSockets are live · GPS trail is clearly marked <em>Simulated</em> · ETM feed uses sample/CSV/JSON adapter until vendor API credentials are supplied · Original Python YOLOv5 scripts remain preserved in the repository root for edge RTSP deployment.
              </div>
            </div>
          )}

          {/* LIVE CCTV & AI */}
          {activeNav === 'cctv' && (
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Dual-Camera Passenger Detection &amp; SORT Tracking</h2>
                <p className="text-xs text-slate-500">
                  Each camera maintains its own independent SORT Kalman tracker and virtual counting line. Front and rear IDs are never claimed to be the same physical person.
                </p>
              </div>
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {activeCameras.map((cam) => (
                  <CameraFeedPanel
                    key={cam.id}
                    camera={cam}
                    isAdmin={appUser?.role === 'admin'}
                    onEventRecorded={() => void loadAllData()}
                    onConfigSaved={handleCameraUpdated}
                  />
                ))}
              </div>
            </div>
          )}

          {/* FLEET & ROUTES */}
          {activeNav === 'fleet' && dashboard && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Registered Buses</h3>
                </div>
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2">Bus Code</th>
                      <th className="px-4 py-2">Reg No</th>
                      <th className="px-4 py-2">Depot</th>
                      <th className="px-4 py-2 text-right">Cap</th>
                      <th className="px-4 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.buses.map((b) => (
                      <tr key={b.id}>
                        <td className="px-4 py-2 font-mono font-medium">{b.busCode}</td>
                        <td className="px-4 py-2 font-mono text-slate-600">{b.registrationNo}</td>
                        <td className="px-4 py-2">{b.depot}</td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">{b.capacity}</td>
                        <td className="px-4 py-2 capitalize">{b.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <form onSubmit={(e) => void handleAddBus(e)} className="p-4 border-t border-slate-200 flex flex-wrap gap-2">
                  <input value={newBusCode} onChange={(e) => setNewBusCode(e.target.value)} placeholder="BUS_003" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs flex-1 min-w-24" />
                  <input value={newBusReg} onChange={(e) => setNewBusReg(e.target.value)} placeholder="KA-01-F-9000" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs flex-1 min-w-28" />
                  <button type="submit" className="px-3 py-1.5 bg-[#0F3D5E] text-white text-xs rounded hover:bg-[#0B2D46]">Register Bus</button>
                </form>
              </div>

              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Stops &amp; Geofences</h3>
                </div>
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2">Code</th>
                      <th className="px-4 py-2">Stop Name</th>
                      <th className="px-4 py-2 text-right">Lat / Lng</th>
                      <th className="px-4 py-2 text-right">Radius</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.stops.map((s) => (
                      <tr key={s.id}>
                        <td className="px-4 py-2 font-mono font-medium">{s.stopCode}</td>
                        <td className="px-4 py-2">{s.name}</td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-600">
                          {s.latitude.toFixed(4)}, {s.longitude.toFixed(4)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">{s.geofenceRadiusM}m</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <form onSubmit={(e) => void handleAddStop(e)} className="p-4 border-t border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <input value={newStopCode} onChange={(e) => setNewStopCode(e.target.value)} placeholder="STOP_F" className="border border-slate-300 rounded px-2 py-1.5 text-xs" />
                  <input value={newStopName} onChange={(e) => setNewStopName(e.target.value)} placeholder="Stop name" className="border border-slate-300 rounded px-2 py-1.5 text-xs" />
                  <input value={newStopLat} onChange={(e) => setNewStopLat(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5 text-xs font-mono" />
                  <input value={newStopLng} onChange={(e) => setNewStopLng(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5 text-xs font-mono" />
                  <button type="submit" className="col-span-2 sm:col-span-4 py-1.5 bg-[#0F3D5E] text-white text-xs rounded hover:bg-[#0B2D46]">Register Stop</button>
                </form>
              </div>
            </div>
          )}

          {/* GPS TRACKING */}
          {activeNav === 'gps' && (
            <div className="space-y-4">
              <RouteMapView
                route={activeRoute}
                bus={activeBus}
                onSimulateMove={(lat, lng, spd) => void handleSimulateGps(lat, lng, spd)}
                simulating={simulatingGps}
              />
              <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
                <div className="px-4 py-3 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">GPS Telemetry Log</h3>
                </div>
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2">Bus</th>
                      <th className="px-4 py-2">Event</th>
                      <th className="px-4 py-2">Stop</th>
                      <th className="px-4 py-2 text-right">Coords</th>
                      <th className="px-4 py-2 text-right">Speed</th>
                      <th className="px-4 py-2">Source</th>
                      <th className="px-4 py-2">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {gpsEvents.map((ev) => (
                      <tr key={ev.id}>
                        <td className="px-4 py-2 font-mono">{busMap.get(ev.busId) ?? ev.busId}</td>
                        <td className="px-4 py-2 capitalize">{ev.eventType}</td>
                        <td className="px-4 py-2 font-mono">{ev.stopId ? stopMap.get(ev.stopId) : 'En route'}</td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-600">
                          {ev.latitude.toFixed(4)}, {ev.longitude.toFixed(4)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">{ev.speedKmh.toFixed(0)} km/h</td>
                        <td className={`px-4 py-2 font-medium ${ev.source === 'live' ? 'text-emerald-700' : 'text-amber-700'}`}>
                          {ev.source}
                        </td>
                        <td className="px-4 py-2 font-mono text-slate-500">{new Date(ev.recordedAt).toLocaleTimeString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* COUNTS & JOURNEYS */}
          {activeNav === 'journeys' && (
            <div className="space-y-4">
              <div className="bg-slate-100 border border-slate-200 rounded-lg px-4 py-3 text-xs text-slate-600">
                Front and rear door cameras detect entry/exit events anonymously without facial recognition. In crowded conditions, tracking loss marks a journey as <strong>uncertain</strong> rather than inventing a destination.
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
                  <div className="px-4 py-3 border-b border-slate-200">
                    <h3 className="text-sm font-semibold text-slate-900">Anonymous Passenger Journeys</h3>
                  </div>
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-4 py-2">Journey ID</th>
                        <th className="px-4 py-2">Board</th>
                        <th className="px-4 py-2">Alight</th>
                        <th className="px-4 py-2 text-right">Conf</th>
                        <th className="px-4 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {journeys.map((j) => (
                        <tr key={j.id}>
                          <td className="px-4 py-2 font-mono font-medium">{j.journeyCode}</td>
                          <td className="px-4 py-2 font-mono">{j.boardingStopId ? stopMap.get(j.boardingStopId) : '—'}</td>
                          <td className="px-4 py-2 font-mono">{j.alightingStopId ? stopMap.get(j.alightingStopId) : 'Pending'}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums">{(j.confidence * 100).toFixed(0)}%</td>
                          <td className={`px-4 py-2 font-medium ${j.status === 'uncertain' ? 'text-amber-700' : 'text-slate-700'}`}>
                            {j.status}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
                  <div className="px-4 py-3 border-b border-slate-200">
                    <h3 className="text-sm font-semibold text-slate-900">Stop-Level Boarding / Alighting Log</h3>
                  </div>
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-4 py-2">Bus</th>
                        <th className="px-4 py-2">Stop</th>
                        <th className="px-4 py-2 text-right">Board</th>
                        <th className="px-4 py-2 text-right">Alight</th>
                        <th className="px-4 py-2 text-right">Net Occ</th>
                        <th className="px-4 py-2 text-right">Uncertain</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {countsData.counts.map((c) => (
                        <tr key={c.id}>
                          <td className="px-4 py-2 font-mono">{busMap.get(c.busId) ?? c.busId}</td>
                          <td className="px-4 py-2 font-mono">{c.stopId ? stopMap.get(c.stopId) : '—'}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums text-emerald-700">+{c.boardingCount}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums text-amber-700">-{c.alightingCount}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums font-medium">{c.netOccupancy}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-500">{c.uncertainCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* RECONCILIATION */}
          {activeNav === 'reconciliation' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Segment-Based Passenger &amp; Ticket Reconciliation</h2>
                  <p className="text-xs text-slate-500">
                    Discrepancy = Camera Estimated Occupancy − Valid Ticketed Occupancy (including group tickets, passes, and concessions; excluding pending UPI and refunded tickets).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRunReconciliation()}
                  className="px-3.5 py-2 text-xs font-medium bg-[#0F3D5E] text-white rounded-md hover:bg-[#0B2D46]"
                >
                  Recompute Reconciliation
                </button>
              </div>

              <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2.5">Segment</th>
                      <th className="px-4 py-2.5 text-right">Camera Occ</th>
                      <th className="px-4 py-2.5 text-right">Valid Ticketed</th>
                      <th className="px-4 py-2.5 text-right">Cash</th>
                      <th className="px-4 py-2.5 text-right">UPI</th>
                      <th className="px-4 py-2.5 text-right">Pass/Conc</th>
                      <th className="px-4 py-2.5 text-right">Pending UPI</th>
                      <th className="px-4 py-2.5 text-right">Discrepancy</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {segments.map((s) => {
                      const diff = s.cameraOccupancy - s.ticketedOccupancy;
                      return (
                        <tr key={s.id} className="hover:bg-slate-50">
                          <td className="px-4 py-2.5 font-mono font-medium">
                            {stopMap.get(s.fromStopId)} → {stopMap.get(s.toStopId)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums">{s.cameraOccupancy}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums">{s.ticketedOccupancy}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">{s.cashTicketed}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">{s.upiTicketed}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">{s.passTicketed}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">{s.pendingUpiCount}</td>
                          <td className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold ${diff > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                            {diff > 0 ? `+${diff}` : diff}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100">
                {reconciliations.map((r) => (
                  <div key={r.id} className="p-4 text-xs flex flex-wrap justify-between gap-2">
                    <div className="space-y-1 max-w-3xl">
                      <div className="font-semibold text-slate-900">
                        {stopMap.get(r.fromStopId)} → {stopMap.get(r.toStopId)} ·{' '}
                        <span className={r.status === 'possible_discrepancy' ? 'text-amber-700' : 'text-emerald-700'}>
                          {r.status.replace('_', ' ').toUpperCase()}
                        </span>
                      </div>
                      <p className="text-slate-600">{r.explanation}</p>
                    </div>
                    <div className="font-mono text-slate-500 shrink-0">Conf {(r.confidence * 100).toFixed(0)}%</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ALERTS */}
          {activeNav === 'alerts' && (
            <div className="space-y-3">
              <h2 className="text-base font-semibold text-slate-900">Possible Fare Discrepancy Alerts</h2>
              <p className="text-xs text-slate-500">
                All alerts represent statistical count mismatches requiring authorized inspector review — never automatic proof against any passenger.
              </p>
              <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2.5">Incident ID</th>
                      <th className="px-4 py-2.5">Label</th>
                      <th className="px-4 py-2.5">Stop</th>
                      <th className="px-4 py-2.5 text-right">Est / Tkt</th>
                      <th className="px-4 py-2.5 text-right">Diff</th>
                      <th className="px-4 py-2.5 text-right">Conf</th>
                      <th className="px-4 py-2.5">Verification</th>
                      <th className="px-4 py-2.5">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {alerts.map((a) => (
                      <tr key={a.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-mono font-medium">{a.incidentCode}</td>
                        <td className="px-4 py-2.5 font-semibold text-amber-800">{a.label}</td>
                        <td className="px-4 py-2.5 font-mono">{a.stopId ? stopMap.get(a.stopId) : '—'}</td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {a.estimatedOccupancy} / {a.ticketedOccupancy}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-red-700">
                          +{a.discrepancy}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">{(a.confidence * 100).toFixed(0)}%</td>
                        <td className="px-4 py-2.5 capitalize">{a.verificationStatus.replace('_', ' ')}</td>
                        <td className="px-4 py-2.5">
                          <button
                            type="button"
                            onClick={() => setActiveNav('inspector')}
                            className="text-[#0F3D5E] font-medium hover:underline"
                          >
                            Inspect
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ETM & PAYMENTS */}
          {activeNav === 'etm' && dashboard && (
            <EtmPaymentsPanel
              transactions={etmData.transactions}
              tickets={etmData.tickets}
              payments={etmData.payments}
              buses={dashboard.buses}
              routes={dashboard.routes}
              stops={dashboard.stops}
              canMutate={appUser?.role === 'admin' || appUser?.role === 'conductor'}
              onChanged={() => void loadAllData()}
            />
          )}

          {/* INSPECTOR & EVIDENCE */}
          {(activeNav === 'inspector' || activeNav === 'evidence') && dashboard && (
            <InspectorEvidencePanel
              alerts={alerts}
              incidents={incidents}
              evidence={evidence}
              buses={dashboard.buses}
              stops={dashboard.stops}
              canInspect={appUser?.role === 'admin' || appUser?.role === 'inspector'}
              isAdmin={appUser?.role === 'admin'}
              mode={activeNav}
              onChanged={() => void loadAllData()}
            />
          )}

          {/* CAMERA HEALTH */}
          {activeNav === 'health' && dashboard && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
              <div className="px-4 py-3 border-b border-slate-200">
                <h3 className="text-sm font-semibold text-slate-900">Camera &amp; Stream Health</h3>
              </div>
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5">Camera ID</th>
                    <th className="px-4 py-2.5">Bus</th>
                    <th className="px-4 py-2.5">Position</th>
                    <th className="px-4 py-2.5">Source</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Stream URL / Note</th>
                    <th className="px-4 py-2.5">Last Heartbeat</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dashboard.cameras.map((c) => (
                    <tr key={c.id}>
                      <td className="px-4 py-2.5 font-mono font-medium">{c.cameraCode}</td>
                      <td className="px-4 py-2.5 font-mono">{busMap.get(c.busId) ?? c.busId}</td>
                      <td className="px-4 py-2.5 capitalize">{c.position}</td>
                      <td className="px-4 py-2.5 uppercase font-mono">{c.sourceType}</td>
                      <td
                        className={`px-4 py-2.5 font-medium capitalize ${
                          c.status === 'online'
                            ? 'text-emerald-700'
                            : c.status === 'offline'
                              ? 'text-red-700'
                              : 'text-amber-700'
                        }`}
                      >
                        {c.status}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{c.streamUrl || 'Local browser upload/webcam'}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-500">
                        {c.lastHeartbeat ? new Date(c.lastHeartbeat).toLocaleString() : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* USERS & AUDIT */}
          {activeNav === 'admin' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Role-Based User Management</h3>
                </div>
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2">User</th>
                      <th className="px-4 py-2">Badge</th>
                      <th className="px-4 py-2">Role</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {usersList.map((u) => (
                      <tr key={u.id}>
                        <td className="px-4 py-2">
                          <div className="font-medium text-slate-900">{u.name}</div>
                          <div className="text-slate-500">{u.email}</div>
                        </td>
                        <td className="px-4 py-2 font-mono">{u.badgeId ?? '—'}</td>
                        <td className="px-4 py-2">
                          <select
                            value={u.role}
                            onChange={(e) => void handleUpdateUserRole(u.id, e.target.value as AppUser['role'])}
                            className="border border-slate-300 rounded px-2 py-1 bg-white text-xs"
                          >
                            <option value="admin">Admin</option>
                            <option value="inspector">Inspector</option>
                            <option value="conductor">Conductor</option>
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Audit Trail</h3>
                </div>
                <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
                  {auditLogs.map((l) => (
                    <div key={l.id} className="px-4 py-2.5 text-xs space-y-0.5">
                      <div className="flex justify-between gap-2">
                        <span className="font-semibold text-slate-900">{l.action}</span>
                        <span className="font-mono text-slate-400">{new Date(l.createdAt).toLocaleString()}</span>
                      </div>
                      <div className="text-slate-600">{l.details}</div>
                      <div className="text-slate-400">{l.userEmail} · {l.role}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
