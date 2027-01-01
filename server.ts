import 'dotenv/config';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './src/db/index.ts';
import {
  alerts,
  auditLogs,
  boardingRecords,
  buses,
  cameraEvents,
  cameras,
  detections,
  deviceEvents,
  esp32Commands,
  esp32Devices,
  etmTransactions,
  exitRecords,
  faceLivenessChecks,
  gpsEvents,
  inspectionRecords,
  multiPersonBoardingEvents,
  passengerCounts,
  passengerIncidentEvidence,
  passengerJourneys,
  passengerTracks,
  passengers,
  payments,
  reconciliationResults,
  routeStops,
  routes,
  segmentOccupancy,
  smartTickets,
  stops,
  ticketBiometrics,
  ticketPassengers,
  tickets,
  users,
} from './src/db/schema.ts';
import { ensureRoute378Seed, ensureSeedData } from './src/db/seed.ts';
import { requireAuth, requireRole, type AuthRequest } from './src/middleware/auth.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import { recomputeReconciliationForBus } from './src/server/reconciliationService.ts';
import { logAudit } from './src/server/auditService.ts';
import {
  deleteFaceVector,
  getVectorIndexStatus,
  searchFaceVectors,
  upsertFaceVector,
} from './src/server/vectorService.ts';
import { normalizeEtmRow, parseEtmCsv } from './src/lib/etmParser.ts';
import { detectStopByGeofence } from './src/lib/gpsUtils.ts';
import {
  computeExpiryTime,
  evaluateAutoBoardingDecision,
  evaluateTicketForBoarding,
  generateTicketCode,
  normalizeTicketCode,
} from './src/lib/ticketPolicy.ts';
import {
  ROUTE_378_CAPACITY,
  ROUTE_378_STOPS,
  crowdLevelForOnboard,
  fareForStages,
  geoDistanceMeters,
  nearestStopIndex,
} from './src/lib/route378.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env['PORT'] || 3000);
const isProd = process.env['NODE_ENV'] === 'production';

const app = express();
app.use(express.json({ limit: '6mb' }));

// Attach HTTP server & authenticated WebSocket server on port 3000
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const wsClients = new Set<WebSocket>();

function broadcastEvent(type: string, payload: Record<string, unknown>) {
  const msg = JSON.stringify({ type, payload, ts: new Date().toISOString() });
  for (const ws of wsClients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(msg);
    }
  }
}

wss.on('connection', async (ws, req) => {
  try {
    const reqUrl = new URL(req.url ?? '/ws', 'http://localhost');
    const token = reqUrl.searchParams.get('token');
    if (!token) {
      ws.close(1008, 'Missing auth token');
      return;
    }
    await adminAuth.verifyIdToken(token);
  } catch {
    ws.close(1008, 'Invalid auth token');
    return;
  }

  wsClients.add(ws);
  ws.send(JSON.stringify({ type: 'connected', payload: { ok: true }, ts: new Date().toISOString() }));
  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => wsClients.delete(ws));
});

// Helper for safe integer route params
function parseId(raw: string | string[] | undefined): number | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const SAFE_IMAGE_DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function validateImageDataUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  if (url.length > 3_500_000) return null;
  return SAFE_IMAGE_DATA_URL.test(url) ? url : null;
}

// Public health endpoint (no sensitive data)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'smart-bus-ai', wsClients: wsClients.size });
});

// Current authenticated user profile (also seeds sample data lazily on first login)
app.get('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSeedData();
    res.json({ user: req.appUser });
  } catch (err) {
    console.error('Error in /api/me:', err);
    res.status(500).json({ error: 'Failed to load user profile' });
  }
});

// ---------------------------------------------------------------------------
// Dashboard aggregate endpoint
// ---------------------------------------------------------------------------
app.get('/api/dashboard', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSeedData();
    const busIdFilter = req.query.busId ? Number(req.query.busId) : null;
    const routeIdFilter = req.query.routeId ? Number(req.query.routeId) : null;

    const allBuses = await db.select().from(buses).orderBy(buses.id);
    const allRoutes = await db.select().from(routes).orderBy(routes.id);
    const allStops = await db.select().from(stops).orderBy(stops.id);
    const allCameras = await db.select().from(cameras).orderBy(cameras.id);
    const allCounts = await db.select().from(passengerCounts).orderBy(desc(passengerCounts.recordedAt));
    const allTickets = await db.select().from(tickets).orderBy(desc(tickets.issuedAt));
    const allPayments = await db.select().from(payments).orderBy(desc(payments.createdAt));
    const allSegments = await db.select().from(segmentOccupancy).orderBy(segmentOccupancy.segmentSeq);
    const allAlerts = await db.select().from(alerts).orderBy(desc(alerts.createdAt));
    const allInspections = await db.select().from(inspectionRecords).orderBy(desc(inspectionRecords.checkedAt));
    const allEvidence = await db
      .select({
        id: passengerIncidentEvidence.id,
        alertId: passengerIncidentEvidence.alertId,
        busId: passengerIncidentEvidence.busId,
        stopId: passengerIncidentEvidence.stopId,
        capturedAt: passengerIncidentEvidence.capturedAt,
        expiresAt: passengerIncidentEvidence.expiresAt,
      })
      .from(passengerIncidentEvidence);

    const filteredCounts = allCounts.filter(
      (c) => (!busIdFilter || c.busId === busIdFilter) && (!routeIdFilter || c.routeId === routeIdFilter),
    );
    const filteredTickets = allTickets.filter(
      (t) => (!busIdFilter || t.busId === busIdFilter) && (!routeIdFilter || t.routeId === routeIdFilter),
    );
    const filteredSegments = allSegments.filter(
      (s) => (!busIdFilter || s.busId === busIdFilter) && (!routeIdFilter || s.routeId === routeIdFilter),
    );
    const filteredAlerts = allAlerts.filter(
      (a) => (!busIdFilter || a.busId === busIdFilter) && (!routeIdFilter || a.routeId === routeIdFilter),
    );

    const totalBoarded = filteredCounts.reduce((acc, r) => acc + r.boardingCount, 0);
    const totalAlighted = filteredCounts.reduce((acc, r) => acc + r.alightingCount, 0);
    const currentOccupancy = Math.max(0, totalBoarded - totalAlighted);
    const validTickets = filteredTickets.filter((t) => t.status === 'valid');
    const cashTickets = validTickets.filter((t) => t.paymentMethod === 'cash').reduce((a, b) => a + b.passengerQty, 0);
    const upiTickets = validTickets.filter((t) => t.paymentMethod === 'upi').reduce((a, b) => a + b.passengerQty, 0);
    const pendingUpi = filteredTickets
      .filter((t) => t.status === 'pending_payment' && t.paymentMethod === 'upi')
      .reduce((a, b) => a + b.passengerQty, 0);
    const totalDiscrepancy = filteredSegments.reduce((acc, s) => acc + Math.max(0, s.cameraOccupancy - s.ticketedOccupancy), 0);
    const revenue = validTickets.reduce((acc, t) => acc + Number(t.fareAmount), 0);

    const pendingInspections = filteredAlerts.filter(
      (a) => a.verificationStatus === 'pending' || a.verificationStatus === 'reviewing',
    ).length;
    const confirmedIncidents = filteredAlerts.filter((a) => a.verificationStatus === 'verified_violation').length;

    const stopMap = new Map(allStops.map((s) => [s.id, s]));

    // Boarding/alighting per stop chart
    const stopAggMap = new Map<number, { stopCode: string; stopName: string; boarding: number; alighting: number }>();
    for (const c of filteredCounts) {
      if (!c.stopId) continue;
      const st = stopMap.get(c.stopId);
      if (!st) continue;
      const prev = stopAggMap.get(c.stopId) ?? { stopCode: st.stopCode, stopName: st.name, boarding: 0, alighting: 0 };
      prev.boarding += c.boardingCount;
      prev.alighting += c.alightingCount;
      stopAggMap.set(c.stopId, prev);
    }

    const segmentChart = filteredSegments.map((s) => ({
      segment: `${stopMap.get(s.fromStopId)?.stopCode ?? s.fromStopId} → ${stopMap.get(s.toStopId)?.stopCode ?? s.toStopId}`,
      camera: s.cameraOccupancy,
      ticketed: s.ticketedOccupancy,
      discrepancy: s.cameraOccupancy - s.ticketedOccupancy,
      pendingUpi: s.pendingUpiCount,
    }));

    const paymentBreakdown = [
      { name: 'Cash Valid', value: cashTickets },
      { name: 'UPI Confirmed', value: upiTickets },
      { name: 'UPI Pending', value: pendingUpi },
      {
        name: 'Refunded/Cancelled',
        value: filteredTickets.filter((t) => t.status === 'refunded' || t.status === 'cancelled').reduce((a, b) => a + b.passengerQty, 0),
      },
    ];

    res.json({
      kpis: {
        totalBuses: allBuses.length,
        activeBuses: allBuses.filter((b) => b.status === 'active').length,
        currentOccupancy,
        totalBoarded,
        totalAlighted,
        ticketTransactions: filteredTickets.length,
        cashTickets,
        upiTickets,
        pendingUpi,
        totalDiscrepancy,
        pendingInspections,
        confirmedIncidents,
        totalRevenue: Number(revenue.toFixed(2)),
        evidenceCount: allEvidence.length,
        inspectionsCount: allInspections.length,
        onlineCameras: allCameras.filter((c) => c.status === 'online').length,
        totalCameras: allCameras.length,
        paymentsCount: allPayments.length,
      },
      charts: {
        stopActivity: Array.from(stopAggMap.values()).sort((a, b) => a.stopCode.localeCompare(b.stopCode)),
        segmentOccupancy: segmentChart,
        paymentBreakdown,
      },
      recentAlerts: filteredAlerts.slice(0, 6).map((a) => ({
        ...a,
        stopCode: a.stopId ? stopMap.get(a.stopId)?.stopCode ?? '' : '',
      })),
      buses: allBuses,
      routes: allRoutes,
      stops: allStops,
      cameras: allCameras,
    });
  } catch (err) {
    console.error('Error in /api/dashboard:', err);
    res.status(500).json({ error: 'Failed to load dashboard metrics' });
  }
});

// ---------------------------------------------------------------------------
// Buses CRUD
// ---------------------------------------------------------------------------
app.get('/api/buses', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(buses).orderBy(buses.id);
    res.json({ buses: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch buses' });
  }
});

const busSchema = z.object({
  busCode: z.string().min(2).max(40),
  registrationNo: z.string().min(2).max(40),
  capacity: z.number().int().min(10).max(120),
  routeId: z.number().int().positive().nullable().optional(),
  depot: z.string().min(1).max(80).default('Central Depot'),
  status: z.enum(['active', 'idle', 'maintenance']).default('active'),
  initialOccupancy: z.number().int().min(0).max(120).default(0),
});

app.post('/api/buses', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const parsed = busSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid bus input', details: parsed.error.flatten() });
    return;
  }
  try {
    const [created] = await db.insert(buses).values(parsed.data).returning();
    await logAudit(req.appUser!, 'create_bus', 'bus', created.id, `Registered bus ${created.busCode}`);
    broadcastEvent('bus:updated', { busId: created.id });
    res.status(201).json({ bus: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create bus (code may already exist)' });
  }
});

app.patch('/api/buses/:id', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid bus ID' });
    return;
  }
  const parsed = busSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid bus update' });
    return;
  }
  try {
    const [updated] = await db.update(buses).set(parsed.data).where(eq(buses.id, id)).returning();
    if (!updated) {
      res.status(404).json({ error: 'Bus not found' });
      return;
    }
    if (parsed.data.initialOccupancy !== undefined) {
      await recomputeReconciliationForBus(id);
    }
    await logAudit(req.appUser!, 'update_bus', 'bus', id, `Updated bus ${updated.busCode}`);
    broadcastEvent('bus:updated', { busId: id });
    res.json({ bus: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update bus' });
  }
});

// ---------------------------------------------------------------------------
// Cameras CRUD & Health Status
// ---------------------------------------------------------------------------
app.get('/api/cameras', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(cameras).orderBy(cameras.id);
    res.json({ cameras: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch cameras' });
  }
});

app.get('/api/cameras/status', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(cameras).orderBy(cameras.id);
    const busRows = await db.select().from(buses);
    const busMap = new Map(busRows.map((b) => [b.id, b.busCode]));
    res.json({
      summary: {
        total: rows.length,
        online: rows.filter((c) => c.status === 'online').length,
        standby: rows.filter((c) => c.status === 'standby').length,
        offline: rows.filter((c) => c.status === 'offline').length,
        reconnecting: rows.filter((c) => c.status === 'reconnecting').length,
      },
      cameras: rows.map((c) => ({
        id: c.id,
        cameraCode: c.cameraCode,
        busId: c.busId,
        busCode: busMap.get(c.busId) ?? '',
        position: c.position,
        sourceType: c.sourceType,
        streamUrl: c.streamUrl,
        status: c.status,
        lastHeartbeat: c.lastHeartbeat,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch camera health' });
  }
});

const cameraCreateSchema = z.object({
  cameraCode: z.string().min(2).max(50),
  busId: z.number().int().positive(),
  position: z.enum(['front', 'rear']),
  sourceType: z.enum(['upload', 'webcam', 'rtsp']).default('upload'),
  streamUrl: z.string().max(300).default(''),
  status: z.enum(['online', 'standby', 'offline', 'reconnecting']).default('standby'),
  lineX1: z.number().min(0).max(1).default(0.15),
  lineY1: z.number().min(0).max(1).default(0.55),
  lineX2: z.number().min(0).max(1).default(0.85),
  lineY2: z.number().min(0).max(1).default(0.55),
  entryDirection: z.enum(['positive', 'negative']).default('positive'),
  confThreshold: z.number().min(0.1).max(0.95).default(0.45),
  targetFps: z.number().int().min(1).max(30).default(6),
  blurFaces: z.boolean().default(false),
  colorBox: z.boolean().default(false),
});

app.post('/api/cameras', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const parsed = cameraCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid camera config', details: parsed.error.flatten() });
    return;
  }
  try {
    const [created] = await db.insert(cameras).values(parsed.data).returning();
    await logAudit(req.appUser!, 'create_camera', 'camera', created.id, `Added camera ${created.cameraCode}`);
    broadcastEvent('camera:updated', { cameraId: created.id });
    res.status(201).json({ camera: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create camera' });
  }
});

app.patch('/api/cameras/:id', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid camera ID' });
    return;
  }
  const parsed = cameraCreateSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid camera update' });
    return;
  }
  try {
    const [updated] = await db
      .update(cameras)
      .set({ ...parsed.data, lastHeartbeat: new Date() })
      .where(eq(cameras.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Camera not found' });
      return;
    }
    await logAudit(req.appUser!, 'calibrate_camera', 'camera', id, `Updated ${updated.cameraCode} calibration/status`);
    broadcastEvent('camera:updated', { cameraId: id, status: updated.status });
    res.json({ camera: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update camera' });
  }
});

// ---------------------------------------------------------------------------
// Routes & Stops
// ---------------------------------------------------------------------------
app.get('/api/routes', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const routeRows = await db.select().from(routes).orderBy(routes.id);
    const rsRows = await db
      .select({
        id: routeStops.id,
        routeId: routeStops.routeId,
        stopId: routeStops.stopId,
        stopSequence: routeStops.stopSequence,
        scheduledOffsetMin: routeStops.scheduledOffsetMin,
        fareFromOrigin: routeStops.fareFromOrigin,
        stopCode: stops.stopCode,
        stopName: stops.name,
        latitude: stops.latitude,
        longitude: stops.longitude,
        geofenceRadiusM: stops.geofenceRadiusM,
      })
      .from(routeStops)
      .innerJoin(stops, eq(routeStops.stopId, stops.id))
      .orderBy(routeStops.routeId, routeStops.stopSequence);

    res.json({
      routes: routeRows.map((r) => ({
        ...r,
        stops: rsRows.filter((rs) => rs.routeId === r.id),
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch routes' });
  }
});

const routeSchema = z.object({
  routeCode: z.string().min(2).max(40),
  name: z.string().min(2).max(120),
  origin: z.string().min(2).max(100),
  destination: z.string().min(2).max(100),
  distanceKm: z.number().min(0.5).max(500).default(10),
  stopIds: z.array(z.number().int().positive()).optional(),
});

app.post('/api/routes', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const parsed = routeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid route input' });
    return;
  }
  try {
    const { stopIds, ...routeData } = parsed.data;
    const [created] = await db.insert(routes).values(routeData).returning();
    if (stopIds && stopIds.length > 0) {
      await db.insert(routeStops).values(
        stopIds.map((stopId, idx) => ({
          routeId: created.id,
          stopId,
          stopSequence: idx + 1,
          scheduledOffsetMin: idx * 10,
          fareFromOrigin: (idx * 10).toFixed(2),
        })),
      );
    }
    await logAudit(req.appUser!, 'create_route', 'route', created.id, `Created route ${created.routeCode}`);
    res.status(201).json({ route: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create route' });
  }
});

app.get('/api/stops', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(stops).orderBy(stops.stopCode);
    res.json({ stops: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch stops' });
  }
});

const stopSchema = z.object({
  stopCode: z.string().min(2).max(40),
  name: z.string().min(2).max(120),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  geofenceRadiusM: z.number().int().min(15).max(500).default(70),
  address: z.string().max(200).default(''),
});

app.post('/api/stops', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const parsed = stopSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid stop input' });
    return;
  }
  try {
    const [created] = await db.insert(stops).values(parsed.data).returning();
    await logAudit(req.appUser!, 'create_stop', 'stop', created.id, `Registered stop ${created.stopCode}`);
    res.status(201).json({ stop: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create stop' });
  }
});

// ---------------------------------------------------------------------------
// GPS Tracking & Geofence Stop Detection
// ---------------------------------------------------------------------------
app.get('/api/gps', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const busId = req.query.busId ? Number(req.query.busId) : null;
    const rows = busId
      ? await db.select().from(gpsEvents).where(eq(gpsEvents.busId, busId)).orderBy(desc(gpsEvents.recordedAt)).limit(60)
      : await db.select().from(gpsEvents).orderBy(desc(gpsEvents.recordedAt)).limit(60);
    res.json({ events: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch GPS events' });
  }
});

const gpsSchema = z.object({
  busId: z.number().int().positive(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  speedKmh: z.number().min(0).max(160).default(0),
  heading: z.number().min(0).max(360).default(0),
  source: z.enum(['simulated', 'live']).default('simulated'),
});

app.post('/api/gps', requireAuth, requireRole('admin', 'conductor'), async (req: AuthRequest, res: Response) => {
  const parsed = gpsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid GPS event' });
    return;
  }
  try {
    const [bus] = await db.select().from(buses).where(eq(buses.id, parsed.data.busId));
    if (!bus) {
      res.status(404).json({ error: 'Bus not found' });
      return;
    }
    const allStops = await db.select().from(stops);
    const match = detectStopByGeofence(parsed.data.latitude, parsed.data.longitude, allStops);
    const detectedStopId = match?.stop.id ?? null;
    const eventType = detectedStopId
      ? bus.currentStopId === detectedStopId
        ? 'ping'
        : 'arrive'
      : bus.currentStopId
        ? 'depart'
        : 'ping';

    const [created] = await db
      .insert(gpsEvents)
      .values({
        busId: bus.id,
        routeId: bus.routeId,
        stopId: detectedStopId,
        latitude: parsed.data.latitude,
        longitude: parsed.data.longitude,
        speedKmh: parsed.data.speedKmh,
        heading: parsed.data.heading,
        eventType,
        source: parsed.data.source,
      })
      .returning();

    await db
      .update(buses)
      .set({
        currentLat: parsed.data.latitude,
        currentLng: parsed.data.longitude,
        currentStopId: detectedStopId ?? bus.currentStopId,
        gpsMode: parsed.data.source,
      })
      .where(eq(buses.id, bus.id));

    broadcastEvent('gps:updated', {
      busId: bus.id,
      stopCode: match?.stop.stopCode ?? null,
      eventType,
      source: parsed.data.source,
      lat: parsed.data.latitude,
      lng: parsed.data.longitude,
    });

    res.status(201).json({
      event: created,
      geofenceMatch: match ? { stopCode: match.stop.stopCode, name: match.stop.name, distanceM: match.distanceM } : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record GPS event' });
  }
});

// ---------------------------------------------------------------------------
// Detections & Camera Door-Line Crossing Events
// ---------------------------------------------------------------------------
app.get('/api/detections', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const camId = req.query.cameraId ? Number(req.query.cameraId) : null;
    const rows = camId
      ? await db.select().from(detections).where(eq(detections.cameraId, camId)).orderBy(desc(detections.recordedAt)).limit(50)
      : await db.select().from(detections).orderBy(desc(detections.recordedAt)).limit(50);
    res.json({ detections: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch detections' });
  }
});

const detectionSchema = z.object({
  cameraId: z.number().int().positive(),
  personCount: z.number().int().min(0).max(200),
  avgConfidence: z.number().min(0).max(1),
  modelName: z.string().max(80).default('coco-ssd-lite-mobilenet-v2'),
  inferenceMs: z.number().min(0).max(10000).default(0),
  boxesJson: z.string().max(20000).default('[]'),
});

app.post('/api/detections', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = detectionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid detection payload' });
    return;
  }
  try {
    const [cam] = await db.select().from(cameras).where(eq(cameras.id, parsed.data.cameraId));
    if (!cam) {
      res.status(404).json({ error: 'Camera not found' });
      return;
    }
    const [created] = await db
      .insert(detections)
      .values({ ...parsed.data, busId: cam.busId })
      .returning();
    await db
      .update(cameras)
      .set({ status: 'online', lastHeartbeat: new Date() })
      .where(eq(cameras.id, cam.id));
    broadcastEvent('detection:new', { cameraId: cam.id, busId: cam.busId, personCount: created.personCount });
    res.status(201).json({ detection: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save detection' });
  }
});

const cameraEventSchema = z.object({
  cameraId: z.number().int().positive(),
  stopId: z.number().int().positive().nullable().optional(),
  eventType: z.enum(['boarding', 'alighting', 'uncertain', 'disconnect', 'reconnect']),
  trackId: z.number().int().nullable().optional(),
  trackSessionId: z.string().max(80).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  uncertain: z.boolean().default(false),
  frameTimestamp: z.string().max(60).optional(),
  snapshotDataUrl: z.string().optional(),
  notes: z.string().max(300).default(''),
});

app.post('/api/camera-events', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = cameraEventSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid camera event payload' });
    return;
  }
  try {
    const [cam] = await db.select().from(cameras).where(eq(cameras.id, parsed.data.cameraId));
    if (!cam) {
      res.status(404).json({ error: 'Camera not found' });
      return;
    }
    const [bus] = await db.select().from(buses).where(eq(buses.id, cam.busId));
    if (!bus) {
      res.status(404).json({ error: 'Bus not found' });
      return;
    }

    const stopId = parsed.data.stopId ?? bus.currentStopId ?? null;
    const safeSnap = validateImageDataUrl(parsed.data.snapshotDataUrl);

    const [event] = await db
      .insert(cameraEvents)
      .values({
        cameraId: cam.id,
        busId: bus.id,
        stopId,
        eventType: parsed.data.eventType,
        trackId: parsed.data.trackId ?? null,
        confidence: parsed.data.confidence,
        uncertain: parsed.data.uncertain || parsed.data.eventType === 'uncertain',
        frameTimestamp: parsed.data.frameTimestamp ?? new Date().toISOString(),
        snapshotDataUrl: safeSnap,
        notes: parsed.data.notes,
      })
      .returning();

    if (parsed.data.trackId !== undefined && parsed.data.trackId !== null) {
      await db.insert(passengerTracks).values({
        cameraId: cam.id,
        busId: bus.id,
        trackSessionId: parsed.data.trackSessionId ?? `SESSION-${cam.cameraCode}`,
        localTrackId: parsed.data.trackId,
        hits: 3,
        avgConfidence: parsed.data.confidence,
        crossedLine: parsed.data.eventType === 'boarding' || parsed.data.eventType === 'alighting',
        direction:
          parsed.data.eventType === 'boarding' || parsed.data.eventType === 'alighting'
            ? parsed.data.eventType
            : null,
        status: 'terminated',
      });
    }

    if (parsed.data.eventType === 'disconnect' || parsed.data.eventType === 'reconnect') {
      await db
        .update(cameras)
        .set({ status: parsed.data.eventType === 'disconnect' ? 'offline' : 'online', lastHeartbeat: new Date() })
        .where(eq(cameras.id, cam.id));
    }

    // Update passenger_counts + anonymous journey estimates for boarding/alighting
    if (parsed.data.eventType === 'boarding' || parsed.data.eventType === 'alighting') {
      const boardDelta = parsed.data.eventType === 'boarding' ? 1 : 0;
      const alightDelta = parsed.data.eventType === 'alighting' ? 1 : 0;
      const uncertainDelta = parsed.data.uncertain ? 1 : 0;

      const existingCounts = await db
        .select()
        .from(passengerCounts)
        .where(eq(passengerCounts.busId, bus.id));
      const netBefore =
        bus.initialOccupancy +
        existingCounts.reduce((acc, r) => acc + r.boardingCount - r.alightingCount, 0);

      await db.insert(passengerCounts).values({
        busId: bus.id,
        routeId: bus.routeId,
        stopId,
        cameraId: cam.id,
        boardingCount: boardDelta,
        alightingCount: alightDelta,
        netOccupancy: Math.max(0, netBefore + boardDelta - alightDelta),
        uncertainCount: uncertainDelta,
      });

      if (parsed.data.eventType === 'boarding') {
        await db.insert(passengerJourneys).values({
          journeyCode: `J-${cam.position === 'front' ? 'F' : 'R'}-${event.id}`,
          busId: bus.id,
          routeId: bus.routeId,
          cameraEventId: event.id,
          boardingStopId: stopId,
          confidence: parsed.data.confidence,
          status: parsed.data.uncertain ? 'uncertain' : 'estimated',
          notes: `Anonymous ${cam.cameraCode} track #${parsed.data.trackId ?? 'n/a'}. Cross-camera identity not linked.`,
        });
      }

      await recomputeReconciliationForBus(bus.id);
    }

    broadcastEvent('camera_event:new', {
      busId: bus.id,
      cameraCode: cam.cameraCode,
      eventType: event.eventType,
      stopId,
    });

    res.status(201).json({ event });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record camera event' });
  }
});

// ---------------------------------------------------------------------------
// Passenger Counts & Anonymous Journeys
// ---------------------------------------------------------------------------
app.get('/api/passengers/count', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const busId = req.query.busId ? Number(req.query.busId) : null;
    const rows = busId
      ? await db.select().from(passengerCounts).where(eq(passengerCounts.busId, busId)).orderBy(desc(passengerCounts.recordedAt))
      : await db.select().from(passengerCounts).orderBy(desc(passengerCounts.recordedAt));
    const events = await db.select().from(cameraEvents).orderBy(desc(cameraEvents.recordedAt)).limit(40);
    const tracks = await db.select().from(passengerTracks).orderBy(desc(passengerTracks.lastSeenAt)).limit(40);
    res.json({ counts: rows, events, tracks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch passenger counts' });
  }
});

app.get('/api/passengers/journeys', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(passengerJourneys).orderBy(desc(passengerJourneys.boardingTime)).limit(100);
    res.json({ journeys: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch passenger journeys' });
  }
});

// ---------------------------------------------------------------------------
// ETM Transactions, CSV/JSON Import & Payments
// ---------------------------------------------------------------------------
app.get('/api/etm/transactions', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const txRows = await db.select().from(etmTransactions).orderBy(desc(etmTransactions.importedAt)).limit(150);
    const ticketRows = await db.select().from(tickets).orderBy(desc(tickets.issuedAt)).limit(150);
    const payRows = await db.select().from(payments).orderBy(desc(payments.createdAt)).limit(150);
    res.json({ transactions: txRows, tickets: ticketRows, payments: payRows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch ETM transactions' });
  }
});

async function ingestNormalizedEtmRows(
  rows: ReturnType<typeof normalizeEtmRow>[],
  sourceType: 'csv' | 'json' | 'conductor_manual',
  actor: AuthRequest['appUser'],
) {
  const allBuses = await db.select().from(buses);
  const allRoutes = await db.select().from(routes);
  const allStops = await db.select().from(stops);
  const busByCode = new Map(allBuses.map((b) => [b.busCode.toUpperCase(), b]));
  const routeByCode = new Map(allRoutes.map((r) => [r.routeCode.toUpperCase(), r]));
  const stopByCode = new Map(allStops.map((s) => [s.stopCode.toUpperCase(), s]));

  let imported = 0;
  let duplicates = 0;
  const affectedBuses = new Set<number>();
  const errors: string[] = [];

  for (const row of rows) {
    const bus = busByCode.get(row.busCode.toUpperCase());
    const route = routeByCode.get(row.routeCode.toUpperCase());
    const fromStop = stopByCode.get(row.boardingStopCode.toUpperCase());
    const toStop = stopByCode.get(row.destinationStopCode.toUpperCase());

    if (!bus || !route || !fromStop || !toStop) {
      errors.push(`Skipped ${row.externalTxId}: unknown bus/route/stop code.`);
      continue;
    }

    const existingTx = await db
      .select({ id: etmTransactions.id })
      .from(etmTransactions)
      .where(eq(etmTransactions.externalTxId, row.externalTxId));
    if (existingTx[0]) {
      duplicates += 1;
      continue;
    }

    const [tx] = await db
      .insert(etmTransactions)
      .values({
        externalTxId: row.externalTxId,
        busId: bus.id,
        routeId: route.id,
        sourceType,
        syncStatus: 'synced',
        payloadJson: JSON.stringify(row),
      })
      .returning();

    const payStatus = row.paymentStatus;
    const [pay] = await db
      .insert(payments)
      .values({
        paymentRef: `PAY-${row.externalTxId}`,
        transactionId: tx.id,
        method: row.paymentMethod,
        amount: row.fareAmount.toFixed(2),
        status: payStatus,
        upiUtr: row.upiUtr ?? null,
        qrGeneratedAt: row.paymentMethod === 'upi' ? new Date() : null,
        confirmedAt: payStatus === 'confirmed' ? new Date() : null,
      })
      .returning();

    const ticketStatus: 'valid' | 'pending_payment' | 'cancelled' | 'refunded' =
      payStatus === 'confirmed'
        ? 'valid'
        : payStatus === 'pending'
          ? 'pending_payment'
          : payStatus === 'refunded'
            ? 'refunded'
            : 'cancelled';

    const [tkt] = await db
      .insert(tickets)
      .values({
        ticketCode: row.ticketCode,
        busId: bus.id,
        routeId: route.id,
        transactionId: tx.id,
        paymentId: pay.id,
        boardingStopId: fromStop.id,
        destinationStopId: toStop.id,
        passengerQty: row.passengerQty,
        fareAmount: row.fareAmount.toFixed(2),
        ticketType: row.ticketType,
        paymentMethod: row.paymentMethod,
        status: ticketStatus,
      })
      .returning();

    await db.insert(ticketPassengers).values({
      ticketId: tkt.id,
      category: row.ticketType === 'pass' ? 'pass' : row.ticketType === 'concession' ? 'concession' : 'adult',
      fareShare: (row.fareAmount / row.passengerQty).toFixed(2),
      count: row.passengerQty,
    });

    affectedBuses.add(bus.id);
    imported += 1;
  }

  for (const busId of affectedBuses) {
    await recomputeReconciliationForBus(busId);
  }

  await logAudit(
    actor ?? null,
    `etm_import_${sourceType}`,
    'etm_transactions',
    rows.length,
    `Imported ${imported}, duplicates skipped ${duplicates}, errors ${errors.length}.`,
  );
  broadcastEvent('etm:updated', { imported, duplicates });

  return { imported, duplicates, errors };
}

const etmImportSchema = z.object({
  format: z.enum(['csv', 'json', 'manual']),
  csvText: z.string().max(200_000).optional(),
  records: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
});

app.post('/api/etm/import', requireAuth, requireRole('admin', 'conductor'), async (req: AuthRequest, res: Response) => {
  const parsed = etmImportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid import request' });
    return;
  }
  try {
    let rows = [];
    if (parsed.data.format === 'csv') {
      if (!parsed.data.csvText) {
        res.status(400).json({ error: 'Missing csvText' });
        return;
      }
      rows = parseEtmCsv(parsed.data.csvText);
    } else {
      rows = (parsed.data.records ?? []).map((r, i) => normalizeEtmRow(r, i));
    }
    const sourceType = parsed.data.format === 'manual' ? 'conductor_manual' : parsed.data.format;
    const result = await ingestNormalizedEtmRows(rows, sourceType, req.appUser);
    res.status(201).json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to import ETM transactions' });
  }
});

app.get('/api/payments', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(payments).orderBy(desc(payments.createdAt)).limit(150);
    res.json({ payments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch payments' });
  }
});

const paymentStatusSchema = z.object({
  status: z.enum(['confirmed', 'pending', 'failed', 'duplicate', 'refunded']),
  upiUtr: z.string().max(80).optional(),
});

app.patch('/api/payments/:id', requireAuth, requireRole('admin', 'conductor'), async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid payment ID' });
    return;
  }
  const parsed = paymentStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid payment update' });
    return;
  }
  try {
    const [updated] = await db
      .update(payments)
      .set({
        status: parsed.data.status,
        upiUtr: parsed.data.upiUtr ?? undefined,
        confirmedAt: parsed.data.status === 'confirmed' ? new Date() : undefined,
      })
      .where(eq(payments.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Payment not found' });
      return;
    }

    // Reconcile linked ticket status separately (QR generated != paid!)
    const ticketStatus =
      parsed.data.status === 'confirmed'
        ? 'valid'
        : parsed.data.status === 'pending'
          ? 'pending_payment'
          : parsed.data.status === 'refunded'
            ? 'refunded'
            : 'cancelled';

    const updatedTickets = await db
      .update(tickets)
      .set({ status: ticketStatus })
      .where(eq(tickets.paymentId, id))
      .returning();

    const affectedBusIds = Array.from(new Set(updatedTickets.map((t) => t.busId)));
    for (const busId of affectedBusIds) {
      await recomputeReconciliationForBus(busId);
    }

    await logAudit(
      req.appUser!,
      'update_payment_status',
      'payment',
      id,
      `Payment ${updated.paymentRef} set to ${parsed.data.status}${parsed.data.upiUtr ? ` (UTR: ${parsed.data.upiUtr})` : ''}`,
    );
    broadcastEvent('payment:updated', { paymentId: id, status: parsed.data.status });
    res.json({ payment: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update payment status' });
  }
});

// ---------------------------------------------------------------------------
// Occupancy, Reconciliation & Alerts
// ---------------------------------------------------------------------------
app.get('/api/occupancy', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const busId = req.query.busId ? Number(req.query.busId) : null;
    const rows = busId
      ? await db.select().from(segmentOccupancy).where(eq(segmentOccupancy.busId, busId)).orderBy(segmentOccupancy.segmentSeq)
      : await db.select().from(segmentOccupancy).orderBy(segmentOccupancy.busId, segmentOccupancy.segmentSeq);
    res.json({ segments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch segment occupancy' });
  }
});

app.get('/api/reconciliation', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const busId = req.query.busId ? Number(req.query.busId) : null;
    const rows = busId
      ? await db.select().from(reconciliationResults).where(eq(reconciliationResults.busId, busId)).orderBy(reconciliationResults.id)
      : await db.select().from(reconciliationResults).orderBy(desc(reconciliationResults.createdAt));
    res.json({ results: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch reconciliation results' });
  }
});

app.post('/api/reconciliation/run', requireAuth, requireRole('admin', 'inspector', 'conductor'), async (req: AuthRequest, res: Response) => {
  try {
    const busId = req.body?.busId ? Number(req.body.busId) : null;
    const targetBuses = busId
      ? await db.select().from(buses).where(eq(buses.id, busId))
      : await db.select().from(buses);
    const out = [];
    for (const b of targetBuses) {
      if (b.routeId) {
        const r = await recomputeReconciliationForBus(b.id);
        out.push({ busId: b.id, busCode: b.busCode, segmentCount: r.segments.length, alerts: r.createdAlerts.length });
      }
    }
    broadcastEvent('reconciliation:updated', { count: out.length });
    res.json({ ran: out });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to run reconciliation' });
  }
});

app.get('/api/alerts', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(alerts).orderBy(desc(alerts.createdAt));
    res.json({ alerts: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch alerts' });
  }
});

// ---------------------------------------------------------------------------
// Incidents / Inspections & Authorized Evidence Capture
// ---------------------------------------------------------------------------
app.get('/api/incidents', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(inspectionRecords).orderBy(desc(inspectionRecords.checkedAt));
    res.json({ incidents: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch inspection records' });
  }
});

const inspectionSchema = z.object({
  alertId: z.number().int().positive().nullable().optional(),
  busId: z.number().int().positive(),
  stopId: z.number().int().positive().nullable().optional(),
  outcome: z.enum([
    'ticket_valid',
    'upi_confirmed',
    'pass_verified',
    'fare_collected',
    'violation_confirmed',
    'counting_error',
  ]),
  remarks: z.string().max(1000).default(''),
});

app.post('/api/incidents', requireAuth, requireRole('admin', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = inspectionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid inspection input' });
    return;
  }
  try {
    const [created] = await db
      .insert(inspectionRecords)
      .values({
        alertId: parsed.data.alertId ?? null,
        inspectorId: req.appUser!.id,
        busId: parsed.data.busId,
        stopId: parsed.data.stopId ?? null,
        outcome: parsed.data.outcome,
        remarks: parsed.data.remarks,
      })
      .returning();

    if (parsed.data.alertId) {
      const statusMap: Record<string, string> = {
        ticket_valid: 'cleared',
        upi_confirmed: 'cleared',
        pass_verified: 'cleared',
        fare_collected: 'cleared',
        counting_error: 'counting_error',
        violation_confirmed: 'verified_violation',
      };
      await db
        .update(alerts)
        .set({ verificationStatus: statusMap[parsed.data.outcome] ?? 'reviewing' })
        .where(eq(alerts.id, parsed.data.alertId));
    }

    await logAudit(
      req.appUser!,
      'record_inspection',
      'inspection',
      created.id,
      `Outcome: ${created.outcome}${created.remarks ? ` — ${created.remarks.slice(0, 80)}` : ''}`,
    );
    broadcastEvent('inspection:updated', { inspectionId: created.id, alertId: parsed.data.alertId });
    res.status(201).json({ incident: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save inspection record' });
  }
});

app.get('/api/evidence', requireAuth, requireRole('admin', 'inspector'), async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select()
      .from(passengerIncidentEvidence)
      .orderBy(desc(passengerIncidentEvidence.capturedAt))
      .limit(60);
    res.json({ evidence: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch evidence' });
  }
});

const evidenceSchema = z.object({
  inspectionId: z.number().int().positive().nullable().optional(),
  alertId: z.number().int().positive().nullable().optional(),
  busId: z.number().int().positive(),
  routeId: z.number().int().positive().nullable().optional(),
  stopId: z.number().int().positive().nullable().optional(),
  imageDataUrl: z.string().min(30),
  consentNoticeConfirmed: z.boolean().refine((v) => v === true, {
    message: 'Authorized inspection notice confirmation is required.',
  }),
  retentionDays: z.number().int().min(1).max(365).default(30),
  remarks: z.string().max(500).default(''),
});

app.post('/api/evidence', requireAuth, requireRole('admin', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = evidenceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid evidence upload' });
    return;
  }
  const safeImage = validateImageDataUrl(parsed.data.imageDataUrl);
  if (!safeImage) {
    res.status(400).json({ error: 'Only JPEG, PNG, or WebP images under 2.5MB are accepted.' });
    return;
  }
  const mimeMatch = safeImage.match(/^data:(image\/(?:jpeg|png|webp));base64,/);
  const mimeType = mimeMatch?.[1] ?? 'image/jpeg';
  const expiresAt = new Date(Date.now() + parsed.data.retentionDays * 86_400_000);

  try {
    const [created] = await db
      .insert(passengerIncidentEvidence)
      .values({
        inspectionId: parsed.data.inspectionId ?? null,
        alertId: parsed.data.alertId ?? null,
        busId: parsed.data.busId,
        routeId: parsed.data.routeId ?? null,
        stopId: parsed.data.stopId ?? null,
        inspectorId: req.appUser!.id,
        imageDataUrl: safeImage,
        mimeType,
        consentNoticeConfirmed: true,
        retentionDays: parsed.data.retentionDays,
        expiresAt,
        remarks: parsed.data.remarks,
      })
      .returning();

    await logAudit(
      req.appUser!,
      'capture_evidence',
      'evidence',
      created.id,
      `Captured authorized evidence photo (retention ${parsed.data.retentionDays}d). No facial recognition used.`,
    );
    broadcastEvent('evidence:new', { evidenceId: created.id, alertId: created.alertId });
    res.status(201).json({ evidence: created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to store evidence photo' });
  }
});

app.delete('/api/evidence/:id', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid evidence ID' });
    return;
  }
  try {
    const deleted = await db
      .delete(passengerIncidentEvidence)
      .where(eq(passengerIncidentEvidence.id, id))
      .returning({ id: passengerIncidentEvidence.id });
    if (!deleted[0]) {
      res.status(404).json({ error: 'Evidence record not found' });
      return;
    }
    await logAudit(req.appUser!, 'delete_evidence', 'evidence', id, 'Deleted evidence image per retention/admin policy');
    res.json({ deleted: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete evidence' });
  }
});

app.post('/api/evidence/purge-expired', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const deleted = await db
      .delete(passengerIncidentEvidence)
      .where(lt(passengerIncidentEvidence.expiresAt, new Date()))
      .returning({ id: passengerIncidentEvidence.id });
    await logAudit(req.appUser!, 'purge_expired_evidence', 'evidence', deleted.length, `Purged ${deleted.length} expired image(s)`);
    res.json({ purged: deleted.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to purge expired evidence' });
  }
});

// ---------------------------------------------------------------------------
// Reports, Users, Audit Logs
// ---------------------------------------------------------------------------
app.get('/api/reports', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const [segCount] = await db.select({ cnt: sql<number>`count(*)::int` }).from(segmentOccupancy);
    const [tktRows, payRows, alertRows] = await Promise.all([
      db.select().from(tickets),
      db.select().from(payments),
      db.select().from(alerts),
    ]);

    res.json({
      generatedAt: new Date().toISOString(),
      segmentsAnalyzed: segCount?.cnt ?? 0,
      tickets: {
        total: tktRows.length,
        valid: tktRows.filter((t) => t.status === 'valid').length,
        pendingPayment: tktRows.filter((t) => t.status === 'pending_payment').length,
        refundedOrCancelled: tktRows.filter((t) => t.status === 'refunded' || t.status === 'cancelled').length,
        grossFare: Number(tktRows.filter((t) => t.status === 'valid').reduce((a, b) => a + Number(b.fareAmount), 0).toFixed(2)),
      },
      payments: {
        cashConfirmed: payRows.filter((p) => p.method === 'cash' && p.status === 'confirmed').length,
        upiConfirmed: payRows.filter((p) => p.method === 'upi' && p.status === 'confirmed').length,
        upiPending: payRows.filter((p) => p.method === 'upi' && p.status === 'pending').length,
        failedOrDuplicate: payRows.filter((p) => p.status === 'failed' || p.status === 'duplicate').length,
      },
      alerts: {
        total: alertRows.length,
        pending: alertRows.filter((a) => a.verificationStatus === 'pending').length,
        cleared: alertRows.filter((a) => a.verificationStatus === 'cleared' || a.verificationStatus === 'counting_error').length,
        verifiedViolations: alertRows.filter((a) => a.verificationStatus === 'verified_violation').length,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to generate report' });
  }
});

app.get('/api/users', requireAuth, requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        badgeId: users.badgeId,
        active: users.active,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(users.id);
    res.json({ users: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

const userUpdateSchema = z.object({
  role: z.enum(['admin', 'inspector', 'conductor']).optional(),
  active: z.boolean().optional(),
  badgeId: z.string().max(40).optional(),
});

app.patch('/api/users/:id', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid user ID' });
    return;
  }
  const parsed = userUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid user update' });
    return;
  }
  try {
    const [updated] = await db
      .update(users)
      .set(parsed.data)
      .where(eq(users.id, id))
      .returning({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        badgeId: users.badgeId,
        active: users.active,
      });
    if (!updated) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    await logAudit(req.appUser!, 'update_user_role', 'user', id, `Updated ${updated.email} -> role=${updated.role}, active=${updated.active}`);
    res.json({ user: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

app.get('/api/audit-logs', requireAuth, requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(80);
    res.json({ logs: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch audit logs' });
  }
});

// ===========================================================================
// SMART BUS TICKETING, FACE VERIFICATION, ROUTE 378 & ESP32 GATEWAY APIS
// ===========================================================================

function hashDeviceKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function timingSafeHexMatch(aHex: string, bHex: string): boolean {
  try {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function authorizeDeviceOrStaff(req: AuthRequest, res: Response, next: NextFunction) {
  const deviceCode = req.header('X-Device-Code')?.trim();
  const deviceKey = req.header('X-Device-Key')?.trim();
  if (deviceCode && deviceKey) {
    try {
      const rows = await db.select().from(esp32Devices).where(eq(esp32Devices.deviceCode, deviceCode));
      const dev = rows[0];
      if (!dev) {
        res.status(401).json({ error: 'Unknown ESP32 device code' });
        return;
      }
      const presentedHash = hashDeviceKey(deviceKey);
      if (!timingSafeHexMatch(presentedHash, dev.apiKeyHash)) {
        res.status(401).json({ error: 'Invalid ESP32 device key' });
        return;
      }
      (req as AuthRequest & { device?: typeof dev }).device = dev;
      next();
      return;
    } catch (err) {
      console.error('Device auth error:', err);
      res.status(500).json({ error: 'Device authentication failed' });
      return;
    }
  }
  // Fallback: allow authenticated staff (for in-app ESP32 simulator)
  await requireAuth(req, res, () => {
    if (!req.appUser || !['admin', 'conductor', 'inspector'].includes(req.appUser.role)) {
      res.status(403).json({ error: 'Staff role or valid ESP32 device credentials required' });
      return;
    }
    next();
  });
}

// Route 378 metadata (public, read-only)
app.get('/api/route378', async (_req: Request, res: Response) => {
  try {
    await ensureRoute378Seed();
    res.json({
      routeCode: '378',
      name: 'BMTC 378: Kengeri TTMC → Electronic City Bus Station',
      capacity: ROUTE_378_CAPACITY,
      stops: ROUTE_378_STOPS.map((s, idx) => ({ index: idx, ...s, fareFromOrigin: idx === 0 ? 0 : fareForStages(idx) })),
      fareRule: 'Base ₹5 + ₹3 per stage',
      note: 'Route stop coordinates adapted from uploaded BMTC Route 378 dataset; road path via OSRM is approximate.',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load Route 378 metadata' });
  }
});

// Live/simulated tracking feed for Route 378 bus (public, no PII)
app.get('/api/tracking/live', async (req: Request, res: Response) => {
  try {
    await ensureRoute378Seed();
    const busCode = typeof req.query.busCode === 'string' && req.query.busCode.trim()
      ? req.query.busCode.trim().toUpperCase()
      : 'DEMO-378-01';
    const [bus] = await db.select().from(buses).where(eq(buses.busCode, busCode));
    if (!bus) {
      res.status(404).json({ error: 'Bus not found' });
      return;
    }
    const onboardRows = await db
      .select({ id: smartTickets.id })
      .from(smartTickets)
      .where(and(eq(smartTickets.redeemedBusCode, bus.busCode), eq(smartTickets.status, 'boarded')));
    const latestGps = await db
      .select()
      .from(gpsEvents)
      .where(eq(gpsEvents.busId, bus.id))
      .orderBy(desc(gpsEvents.recordedAt))
      .limit(1);

    const lat = bus.currentLat ?? ROUTE_378_STOPS[0].lat;
    const lng = bus.currentLng ?? ROUTE_378_STOPS[0].lng;
    const nearest = nearestStopIndex(lat, lng);
    const onboardCount = onboardRows.length;
    const crowd = crowdLevelForOnboard(onboardCount, bus.capacity);

    res.json({
      busCode: bus.busCode,
      routeCode: '378',
      capacity: bus.capacity,
      onboardCount,
      crowdLevel: crowd.label,
      crowdTone: crowd.tone,
      latitude: lat,
      longitude: lng,
      gpsMode: bus.gpsMode,
      speedKmh: latestGps[0]?.speedKmh ?? 0,
      heading: latestGps[0]?.heading ?? 0,
      nearestStopIndex: nearest.index,
      nearestStopName: ROUTE_378_STOPS[nearest.index]?.name ?? '',
      distanceToNearestStopM: nearest.distanceM,
      updatedAt: latestGps[0]?.recordedAt ?? new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load live bus tracking' });
  }
});

// Create unique random Smart Ticket (NO QR codes, NO digital signatures)
const createSmartTicketSchema = z.object({
  routeCode: z.string().min(1).max(20).default('378'),
  flexibleRoute: z.boolean().default(false),
  boardingLimit: z.number().int().min(1).max(10).default(1),
  passengerCode: z.string().max(32).optional(),
  sourceIndex: z.number().int().min(0).max(ROUTE_378_STOPS.length - 1),
  destinationIndex: z.number().int().min(0).max(ROUTE_378_STOPS.length - 1),
  bookingChannel: z.enum(['smartphone', 'counter_printed']).default('smartphone'),
  usePolicy: z.enum(['single_boarding', 'reboarding_allowed']).default('single_boarding'),
  validityHours: z.number().int().min(1).max(72).default(24),
  passengerLabel: z.string().max(60).optional(),
  photoDataUrl: z.string().optional(),
  embedding: z.array(z.number().finite()).min(64).max(512).nullable().optional(),
  qualityScore: z.number().min(0).max(1).default(0),
  faceDetected: z.boolean().default(false),
  retentionHours: z.number().int().min(1).max(168).default(48),
});

app.post('/api/tickets', async (req: Request, res: Response) => {
  const parsed = createSmartTicketSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid ticket booking payload', details: parsed.error.flatten() });
    return;
  }
  const {
    routeCode,
    flexibleRoute,
    boardingLimit,
    passengerCode,
    sourceIndex,
    destinationIndex,
    bookingChannel,
    usePolicy,
    validityHours,
    passengerLabel,
    photoDataUrl,
    embedding,
    qualityScore,
    faceDetected,
    retentionHours,
  } = parsed.data;

  if (sourceIndex === destinationIndex) {
    res.status(400).json({ error: 'Source and destination stops must be different.' });
    return;
  }

  const safePhoto = validateImageDataUrl(photoDataUrl);
  if (photoDataUrl && !safePhoto) {
    res.status(400).json({ error: 'Invalid photograph format or size (JPEG/PNG/WebP under 2.5MB only).' });
    return;
  }

  try {
    const { busId } = await ensureRoute378Seed();
    const src = ROUTE_378_STOPS[sourceIndex];
    const dst = ROUTE_378_STOPS[destinationIndex];
    const fareAmount = fareForStages(destinationIndex - sourceIndex);
    const issuedAt = new Date();
    const activatedAt = issuedAt;
    const expiresAt = computeExpiryTime(activatedAt, validityHours);
    const retentionExpiresAt = new Date(issuedAt.getTime() + retentionHours * 3_600_000);

    // Optional link to registered passenger profile
    let passengerId: number | null = null;
    if (passengerCode) {
      const [p] = await db
        .select({ id: passengers.id })
        .from(passengers)
        .where(eq(passengers.passengerCode, normalizeTicketCode(passengerCode)))
        .limit(1);
      if (p) passengerId = p.id;
    }

    // Ensure globally unique random ticket code (lookup identifier, NOT self-proving token)
    let ticketCode = generateTicketCode('SB');
    for (let attempt = 0; attempt < 5; attempt++) {
      const dup = await db.select({ id: smartTickets.id }).from(smartTickets).where(eq(smartTickets.ticketCode, ticketCode));
      if (!dup[0]) break;
      ticketCode = generateTicketCode('SB');
    }

    const normalizedRoute = routeCode.toUpperCase().replace(/^RT[_-]/, '') || '378';

    const [created] = await db
      .insert(smartTickets)
      .values({
        ticketCode,
        passengerId,
        busId,
        routeCode: normalizedRoute,
        flexibleRoute,
        boardingLimit,
        boardingCount: 0,
        sourceStop: src.name,
        destinationStop: dst.name,
        sourceLat: src.lat,
        sourceLng: src.lng,
        destLat: dst.lat,
        destLng: dst.lng,
        fareAmount: fareAmount.toFixed(2),
        bookingChannel,
        usePolicy,
        validityHours,
        status: 'valid',
        issuedAt,
        activatedAt,
        expiresAt,
        passengerLabel: passengerLabel?.trim() || 'Anonymous Passenger',
      })
      .returning();

    // Sync vector metadata to Qdrant (when configured) or PostgreSQL exact cosine index
    let vectorMeta: { vectorId: string | null; vectorBackend: string; embeddingDim: number } = {
      vectorId: null,
      vectorBackend: 'pg_cosine',
      embeddingDim: embedding?.length ?? 128,
    };
    if (embedding && embedding.length > 0 && faceDetected) {
      vectorMeta = await upsertFaceVector({
        ticketId: created.id,
        ticketCode: created.ticketCode,
        routeCode: normalizedRoute,
        flexibleRoute,
        status: 'valid',
        expiresAt,
        embedding,
      });
    }

    await db.insert(ticketBiometrics).values({
      ticketId: created.id,
      ticketCode: created.ticketCode,
      photoDataUrl: safePhoto,
      embeddingJson: embedding ? JSON.stringify(embedding) : null,
      vectorId: vectorMeta.vectorId,
      vectorBackend: vectorMeta.vectorBackend,
      embeddingDim: vectorMeta.embeddingDim,
      modelVersion: embedding && embedding.length === 512 ? 'arcface-512d' : 'face-api-128d',
      qualityScore,
      faceDetected,
      retentionHours,
      retentionExpiresAt,
    });

    await logAudit(
      null,
      'issue_smart_ticket',
      'smart_ticket',
      created.ticketCode,
      `Issued ${bookingChannel} ticket ${created.ticketCode} (${src.name} -> ${dst.name}), flexible=${flexibleRoute}, valid ${validityHours}h, faceDetected=${faceDetected}, vector=${vectorMeta.vectorBackend}`,
    );
    broadcastEvent('ticket:issued', {
      ticketCode: created.ticketCode,
      routeCode: created.routeCode,
      channel: bookingChannel,
      flexibleRoute,
      vectorBackend: vectorMeta.vectorBackend,
    });

    res.status(201).json({
      ticket: {
        ticketCode: created.ticketCode,
        routeCode: created.routeCode,
        flexibleRoute: created.flexibleRoute,
        boardingLimit: created.boardingLimit,
        sourceStop: created.sourceStop,
        destinationStop: created.destinationStop,
        sourceLat: created.sourceLat,
        sourceLng: created.sourceLng,
        destLat: created.destLat,
        destLng: created.destLng,
        fareAmount: Number(created.fareAmount),
        bookingChannel: created.bookingChannel,
        usePolicy: created.usePolicy,
        validityHours: created.validityHours,
        status: created.status,
        issuedAt: created.issuedAt,
        activatedAt: created.activatedAt,
        expiresAt: created.expiresAt,
        passengerLabel: created.passengerLabel,
        faceCaptured: Boolean(safePhoto && embedding),
        vectorBackend: vectorMeta.vectorBackend,
        embeddingDim: vectorMeta.embeddingDim,
        qualityScore,
        retentionExpiresAt,
      },
      notice: 'Unique random ticket code is a database lookup identifier. No QR code or digital signature is used.',
    });
  } catch (err) {
    console.error('Error creating smart ticket:', err);
    res.status(500).json({ error: 'Failed to create ticket' });
  }
});

// Public-safe ticket lookup for Passenger App (NEVER exposes biometric photo or embedding)
app.get('/api/tickets/:code', async (req: Request, res: Response) => {
  const code = normalizeTicketCode(String(req.params.code ?? ''));
  if (!code || code.length < 4 || code.length > 32) {
    res.status(400).json({ error: 'Invalid ticket code format' });
    return;
  }
  try {
    const rows = await db.select().from(smartTickets).where(eq(smartTickets.ticketCode, code));
    const t = rows[0];
    if (!t) {
      res.status(404).json({ error: 'Ticket not found', code: 'TICKET_NOT_FOUND' });
      return;
    }

    const [bioMeta] = await db
      .select({
        faceDetected: ticketBiometrics.faceDetected,
        qualityScore: ticketBiometrics.qualityScore,
        purgedAt: ticketBiometrics.purgedAt,
        retentionExpiresAt: ticketBiometrics.retentionExpiresAt,
      })
      .from(ticketBiometrics)
      .where(eq(ticketBiometrics.ticketId, t.id));

    const now = new Date();
    const effectiveExpired = t.status === 'valid' && t.expiresAt.getTime() <= now.getTime();
    const displayStatus = effectiveExpired ? 'expired' : t.status;

    res.json({
      ticket: {
        ticketCode: t.ticketCode,
        routeCode: t.routeCode,
        sourceStop: t.sourceStop,
        destinationStop: t.destinationStop,
        sourceLat: t.sourceLat,
        sourceLng: t.sourceLng,
        destLat: t.destLat,
        destLng: t.destLng,
        fareAmount: Number(t.fareAmount),
        bookingChannel: t.bookingChannel,
        usePolicy: t.usePolicy,
        validityHours: t.validityHours,
        status: displayStatus,
        issuedAt: t.issuedAt,
        activatedAt: t.activatedAt,
        expiresAt: t.expiresAt,
        redeemedBusCode: t.redeemedBusCode,
        boardedAt: t.boardedAt,
        boardingStop: t.boardingStop,
        completedAt: t.completedAt,
        exitStop: t.exitStop,
        passengerLabel: t.passengerLabel,
        biometrics: bioMeta
          ? {
              faceDetected: bioMeta.faceDetected,
              qualityScore: bioMeta.qualityScore,
              purgedAt: bioMeta.purgedAt,
              retentionExpiresAt: bioMeta.retentionExpiresAt,
            }
          : null,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to retrieve ticket details' });
  }
});

// Staff: Lookup ticket WITH isolated booking photo + embedding for live boarding face verification
const staffLookupSchema = z.object({
  ticketCode: z.string().min(3).max(32),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  routeCode: z.string().min(1).max(20).default('378'),
  inputSource: z.enum(['ble_esp32', 'manual_entry']).default('manual_entry'),
});

app.post('/api/staff/lookup-ticket', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = staffLookupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid ticket lookup payload' });
    return;
  }
  const code = normalizeTicketCode(parsed.data.ticketCode);
  try {
    const rows = await db.select().from(smartTickets).where(eq(smartTickets.ticketCode, code));
    const ticket = rows[0] ?? null;

    const evalRes = evaluateTicketForBoarding({
      ticket: ticket
        ? {
            ticketCode: ticket.ticketCode,
            routeCode: ticket.routeCode,
            status: ticket.status,
            usePolicy: ticket.usePolicy,
            expiresAt: ticket.expiresAt,
            redeemedBusCode: ticket.redeemedBusCode,
          }
        : null,
      busCode: parsed.data.busCode,
      routeCode: parsed.data.routeCode,
    });

    if (!ticket) {
      await db.insert(boardingRecords).values({
        ticketId: null,
        ticketCode: code,
        busCode: parsed.data.busCode,
        routeCode: parsed.data.routeCode,
        inputSource: parsed.data.inputSource,
        verificationResult: 'TICKET_NOT_FOUND',
        staffEmail: req.appUser!.email,
        notes: 'Lookup returned no matching ticket code.',
      });
      res.status(404).json({ ok: false, code: 'TICKET_NOT_FOUND', message: evalRes.message, ticket: null, biometrics: null });
      return;
    }

    const [bio] = await db.select().from(ticketBiometrics).where(eq(ticketBiometrics.ticketId, ticket.id));
    let embedding: number[] | null = null;
    if (bio?.embeddingJson) {
      try {
        embedding = JSON.parse(bio.embeddingJson) as number[];
      } catch {
        embedding = null;
      }
    }

    res.json({
      ok: evalRes.ok,
      code: evalRes.code,
      message: evalRes.message,
      ticket: {
        id: ticket.id,
        ticketCode: ticket.ticketCode,
        routeCode: ticket.routeCode,
        sourceStop: ticket.sourceStop,
        destinationStop: ticket.destinationStop,
        sourceLat: ticket.sourceLat,
        sourceLng: ticket.sourceLng,
        destLat: ticket.destLat,
        destLng: ticket.destLng,
        fareAmount: Number(ticket.fareAmount),
        bookingChannel: ticket.bookingChannel,
        usePolicy: ticket.usePolicy,
        status: ticket.status,
        issuedAt: ticket.issuedAt,
        expiresAt: ticket.expiresAt,
        redeemedBusCode: ticket.redeemedBusCode,
        passengerLabel: ticket.passengerLabel,
      },
      biometrics: bio
        ? {
            photoDataUrl: bio.photoDataUrl,
            embedding,
            qualityScore: bio.qualityScore,
            faceDetected: bio.faceDetected,
            purgedAt: bio.purgedAt,
          }
        : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to look up ticket' });
  }
});

// Staff: ATOMIC ticket redemption & boarding confirmation
const confirmBoardingSchema = z.object({
  ticketCode: z.string().min(3).max(32),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  routeCode: z.string().min(1).max(20).default('378'),
  stopName: z.string().max(120).default(''),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  inputSource: z.enum(['ble_esp32', 'manual_entry', 'offline_sync']).default('manual_entry'),
  verificationResult: z.enum(['VERIFIED', 'MANUAL_REVIEW_REQUIRED']),
  similarityScore: z.number().min(0).max(1).nullable().optional(),
  euclideanDistance: z.number().min(0).max(10).nullable().optional(),
  thresholdUsed: z.number().min(0.1).max(1.5).default(0.55),
  manualOverride: z.boolean().default(false),
  notes: z.string().max(400).default(''),
});

app.post('/api/staff/confirm-boarding', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = confirmBoardingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid boarding confirmation payload' });
    return;
  }
  const d = parsed.data;
  const code = normalizeTicketCode(d.ticketCode);
  const now = new Date();

  try {
    const existingRows = await db.select().from(smartTickets).where(eq(smartTickets.ticketCode, code));
    const existing = existingRows[0] ?? null;
    const preCheck = evaluateTicketForBoarding({
      ticket: existing,
      busCode: d.busCode,
      routeCode: d.routeCode,
      now,
    });
    if (!preCheck.ok || !existing) {
      await db.insert(boardingRecords).values({
        ticketId: existing?.id ?? null,
        ticketCode: code,
        busCode: d.busCode,
        routeCode: d.routeCode,
        stopName: d.stopName,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        inputSource: d.inputSource,
        verificationResult: preCheck.code,
        similarityScore: d.similarityScore ?? null,
        euclideanDistance: d.euclideanDistance ?? null,
        thresholdUsed: d.thresholdUsed,
        staffEmail: req.appUser!.email,
        manualOverride: d.manualOverride,
        notes: preCheck.message,
      });
      res.status(409).json({ ok: false, code: preCheck.code, message: preCheck.message });
      return;
    }

    // Atomic conditional UPDATE prevents two buses from simultaneously redeeming the same ticket
    const redeemedRows = await db
      .update(smartTickets)
      .set({
        status: 'boarded',
        redeemedBusCode: d.busCode,
        boardedAt: now,
        boardingStop: d.stopName || existing.sourceStop,
        boardingLat: d.latitude ?? existing.sourceLat,
        boardingLng: d.longitude ?? existing.sourceLng,
      })
      .where(
        and(
          eq(smartTickets.ticketCode, code),
          or(
            and(eq(smartTickets.status, 'valid'), gt(smartTickets.expiresAt, now)),
            and(eq(smartTickets.status, 'boarded'), eq(smartTickets.usePolicy, 'reboarding_allowed')),
          ),
        ),
      )
      .returning();

    if (!redeemedRows[0]) {
      await db.insert(boardingRecords).values({
        ticketId: existing.id,
        ticketCode: code,
        busCode: d.busCode,
        routeCode: d.routeCode,
        stopName: d.stopName,
        inputSource: d.inputSource,
        verificationResult: 'TICKET_ALREADY_USED',
        staffEmail: req.appUser!.email,
        notes: 'Atomic redemption blocked concurrent or expired redemption.',
      });
      res.status(409).json({
        ok: false,
        code: 'TICKET_ALREADY_USED',
        message: 'Ticket was already redeemed concurrently or just expired.',
      });
      return;
    }

    const [record] = await db
      .insert(boardingRecords)
      .values({
        ticketId: redeemedRows[0].id,
        ticketCode: code,
        busCode: d.busCode,
        routeCode: d.routeCode,
        stopName: d.stopName || existing.sourceStop,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        inputSource: d.inputSource,
        verificationResult: d.verificationResult,
        similarityScore: d.similarityScore ?? null,
        euclideanDistance: d.euclideanDistance ?? null,
        thresholdUsed: d.thresholdUsed,
        staffEmail: req.appUser!.email,
        manualOverride: d.manualOverride,
        notes: d.notes,
      })
      .returning();

    await logAudit(
      req.appUser!,
      'confirm_boarding',
      'smart_ticket',
      code,
      `Boarded on ${d.busCode} (${d.verificationResult}${d.manualOverride ? ', manual override' : ''})`,
    );
    broadcastEvent('boarding:confirmed', {
      ticketCode: code,
      busCode: d.busCode,
      verificationResult: d.verificationResult,
      stopName: d.stopName || existing.sourceStop,
    });

    res.status(201).json({ ok: true, ticket: redeemedRows[0], record });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to confirm boarding' });
  }
});

// Staff: Log failed/unverified verification attempt without automatic fare-evasion accusation
const flagAttemptSchema = z.object({
  ticketCode: z.string().min(1).max(32),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  routeCode: z.string().min(1).max(20).default('378'),
  stopName: z.string().max(120).default(''),
  inputSource: z.enum(['ble_esp32', 'manual_entry', 'offline_sync']).default('manual_entry'),
  verificationResult: z.enum([
    'FACE_MISMATCH',
    'FACE_NOT_DETECTED',
    'LOW_IMAGE_QUALITY',
    'TICKET_NOT_FOUND',
    'TICKET_EXPIRED',
    'TICKET_ALREADY_USED',
    'ROUTE_MISMATCH',
    'MANUAL_REVIEW_REQUIRED',
  ]),
  similarityScore: z.number().min(0).max(1).nullable().optional(),
  euclideanDistance: z.number().min(0).max(10).nullable().optional(),
  thresholdUsed: z.number().min(0.1).max(1.5).default(0.55),
  notes: z.string().max(400).default('Flagged for conductor manual ticket check — not an automatic accusation.'),
});

app.post('/api/staff/flag-attempt', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = flagAttemptSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid attempt log payload' });
    return;
  }
  const d = parsed.data;
  const code = normalizeTicketCode(d.ticketCode);
  try {
    const [existing] = await db.select({ id: smartTickets.id }).from(smartTickets).where(eq(smartTickets.ticketCode, code));
    const [record] = await db
      .insert(boardingRecords)
      .values({
        ticketId: existing?.id ?? null,
        ticketCode: code,
        busCode: d.busCode,
        routeCode: d.routeCode,
        stopName: d.stopName,
        inputSource: d.inputSource,
        verificationResult: d.verificationResult,
        similarityScore: d.similarityScore ?? null,
        euclideanDistance: d.euclideanDistance ?? null,
        thresholdUsed: d.thresholdUsed,
        staffEmail: req.appUser!.email,
        manualOverride: false,
        notes: d.notes,
      })
      .returning();

    broadcastEvent('boarding:flagged', {
      ticketCode: code,
      busCode: d.busCode,
      verificationResult: d.verificationResult,
    });
    res.status(201).json({ record });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to log verification attempt' });
  }
});

// Staff: Active onboard passengers (24h expiry does NOT invalidate already-boarded journeys)
app.get('/api/staff/onboard', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  try {
    const busCode = typeof req.query.busCode === 'string' && req.query.busCode.trim()
      ? req.query.busCode.trim().toUpperCase()
      : 'DEMO-378-01';
    const [bus] = await db.select().from(buses).where(eq(buses.busCode, busCode));
    const onboard = await db
      .select()
      .from(smartTickets)
      .where(and(eq(smartTickets.redeemedBusCode, busCode), eq(smartTickets.status, 'boarded')))
      .orderBy(desc(smartTickets.boardedAt));

    const busLat = bus?.currentLat ?? ROUTE_378_STOPS[0].lat;
    const busLng = bus?.currentLng ?? ROUTE_378_STOPS[0].lng;
    const nowMs = Date.now();

    res.json({
      busCode,
      capacity: bus?.capacity ?? ROUTE_378_CAPACITY,
      passengers: onboard.map((t) => {
        const distToDestM =
          t.destLat != null && t.destLng != null
            ? Math.round(geoDistanceMeters([busLat, busLng], [t.destLat, t.destLng]))
            : null;
        return {
          id: t.id,
          ticketCode: t.ticketCode,
          passengerLabel: t.passengerLabel,
          sourceStop: t.sourceStop,
          destinationStop: t.destinationStop,
          destLat: t.destLat,
          destLng: t.destLng,
          boardingStop: t.boardingStop,
          boardedAt: t.boardedAt,
          expiresAt: t.expiresAt,
          passedExpiryWhileOnboard: t.expiresAt.getTime() <= nowMs,
          distanceToDestM: distToDestM,
          approachingDestination: distToDestM !== null && distToDestM <= 500,
          bookingChannel: t.bookingChannel,
        };
      }),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load onboard passengers' });
  }
});

// Staff: Explicit conductor exit confirmation + biometric retention purge
const confirmExitSchema = z.object({
  ticketCode: z.string().min(3).max(32),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  exitStop: z.string().min(1).max(120),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  method: z.enum(['conductor_confirm', 'exit_camera']).default('conductor_confirm'),
  notes: z.string().max(300).default(''),
});

app.post('/api/staff/confirm-exit', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = confirmExitSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid exit confirmation payload' });
    return;
  }
  const d = parsed.data;
  const code = normalizeTicketCode(d.ticketCode);
  const now = new Date();
  try {
    const [ticket] = await db
      .update(smartTickets)
      .set({ status: 'completed', completedAt: now, exitStop: d.exitStop })
      .where(and(eq(smartTickets.ticketCode, code), eq(smartTickets.status, 'boarded')))
      .returning();
    if (!ticket) {
      res.status(404).json({ error: 'No active onboard passenger found for this ticket code' });
      return;
    }

    const [exitRec] = await db
      .insert(exitRecords)
      .values({
        ticketId: ticket.id,
        ticketCode: code,
        busCode: d.busCode,
        exitStop: d.exitStop,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        method: d.method,
        confirmedByEmail: req.appUser!.email,
        notes: d.notes,
      })
      .returning();

    // Privacy retention: purge temporary booking photo & embedding once journey exits & syncs
    await db
      .update(ticketBiometrics)
      .set({ photoDataUrl: null, embeddingJson: null, purgedAt: now })
      .where(eq(ticketBiometrics.ticketId, ticket.id));
    await deleteFaceVector(ticket.id);

    await logAudit(
      req.appUser!,
      'confirm_exit',
      'smart_ticket',
      code,
      `Explicit exit confirmed at ${d.exitStop}; temporary biometrics purged.`,
    );
    broadcastEvent('exit:confirmed', { ticketCode: code, busCode: d.busCode, exitStop: d.exitStop });

    res.status(201).json({ ok: true, ticket, exit: exitRec, biometricsPurged: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to confirm passenger exit' });
  }
});

// Staff: Recent verification history, exits, and ESP32 events
app.get('/api/staff/history', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (_req: AuthRequest, res: Response) => {
  try {
    const [boardings, exits, devEvents] = await Promise.all([
      db.select().from(boardingRecords).orderBy(desc(boardingRecords.recordedAt)).limit(60),
      db.select().from(exitRecords).orderBy(desc(exitRecords.exitedAt)).limit(40),
      db.select().from(deviceEvents).orderBy(desc(deviceEvents.receivedAt)).limit(40),
    ]);
    res.json({ boardings, exits, deviceEvents: devEvents });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load staff history' });
  }
});

// Staff: Minimal authorized ticket cache for offline mode
app.get('/api/staff/offline-cache', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  try {
    const routeCode = typeof req.query.routeCode === 'string' ? req.query.routeCode.trim().toUpperCase().replace(/^RT[_-]/, '') : '378';
    const activeTickets = await db
      .select()
      .from(smartTickets)
      .where(and(eq(smartTickets.routeCode, routeCode), eq(smartTickets.status, 'valid')))
      .orderBy(desc(smartTickets.issuedAt))
      .limit(200);

    const ids = activeTickets.map((t) => t.id);
    const bioRows = ids.length
      ? await db
          .select({
            ticketId: ticketBiometrics.ticketId,
            embeddingJson: ticketBiometrics.embeddingJson,
            qualityScore: ticketBiometrics.qualityScore,
            faceDetected: ticketBiometrics.faceDetected,
          })
          .from(ticketBiometrics)
          .where(inArray(ticketBiometrics.ticketId, ids))
      : [];
    const bioMap = new Map(bioRows.map((b) => [b.ticketId, b]));

    res.json({
      syncedAt: new Date().toISOString(),
      routeCode,
      warning: 'Offline cache cannot guarantee global duplicate-ticket prevention across disconnected buses until reconnected.',
      tickets: activeTickets.map((t) => ({
        ticketCode: t.ticketCode,
        routeCode: t.routeCode,
        sourceStop: t.sourceStop,
        destinationStop: t.destinationStop,
        destLat: t.destLat,
        destLng: t.destLng,
        status: t.status,
        usePolicy: t.usePolicy,
        expiresAt: t.expiresAt,
        passengerLabel: t.passengerLabel,
        embedding: bioMap.get(t.id)?.embeddingJson ? JSON.parse(bioMap.get(t.id)!.embeddingJson!) : null,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to export offline ticket cache' });
  }
});

// Staff: Batch sync queued offline boarding/exit events with conflict resolution
const syncOfflineSchema = z.object({
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  events: z
    .array(
      z.object({
        localId: z.string().max(80),
        action: z.enum(['boarding', 'exit']),
        ticketCode: z.string().min(3).max(32),
        stopName: z.string().max(120).default(''),
        verificationResult: z.string().max(40).default('MANUAL_REVIEW_REQUIRED'),
        similarityScore: z.number().min(0).max(1).nullable().optional(),
        euclideanDistance: z.number().min(0).max(10).nullable().optional(),
        recordedAt: z.string().optional(),
      }),
    )
    .max(100),
});

app.post('/api/staff/sync-offline', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = syncOfflineSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid offline sync payload' });
    return;
  }
  const results: Array<{ localId: string; ticketCode: string; status: 'synced' | 'conflict'; message: string }> = [];
  const now = new Date();

  try {
    for (const ev of parsed.data.events) {
      const code = normalizeTicketCode(ev.ticketCode);
      if (ev.action === 'boarding') {
        const [existing] = await db.select().from(smartTickets).where(eq(smartTickets.ticketCode, code));
        if (!existing) {
          results.push({ localId: ev.localId, ticketCode: code, status: 'conflict', message: 'Ticket not found on central server.' });
          continue;
        }
        const [updated] = await db
          .update(smartTickets)
          .set({
            status: 'boarded',
            redeemedBusCode: parsed.data.busCode,
            boardedAt: ev.recordedAt ? new Date(ev.recordedAt) : now,
            boardingStop: ev.stopName || existing.sourceStop,
          })
          .where(and(eq(smartTickets.ticketCode, code), eq(smartTickets.status, 'valid')))
          .returning();

        if (!updated) {
          await db.insert(boardingRecords).values({
            ticketId: existing.id,
            ticketCode: code,
            busCode: parsed.data.busCode,
            routeCode: existing.routeCode,
            stopName: ev.stopName,
            inputSource: 'offline_sync',
            verificationResult: 'TICKET_ALREADY_USED',
            staffEmail: req.appUser!.email,
            syncedFromOffline: true,
            notes: `Offline sync conflict: ticket already "${existing.status}" on ${existing.redeemedBusCode ?? 'another bus'}.`,
          });
          results.push({
            localId: ev.localId,
            ticketCode: code,
            status: 'conflict',
            message: `Conflict: already ${existing.status} on ${existing.redeemedBusCode ?? 'another bus'}.`,
          });
          continue;
        }

        await db.insert(boardingRecords).values({
          ticketId: updated.id,
          ticketCode: code,
          busCode: parsed.data.busCode,
          routeCode: updated.routeCode,
          stopName: ev.stopName || updated.sourceStop,
          inputSource: 'offline_sync',
          verificationResult: ev.verificationResult,
          similarityScore: ev.similarityScore ?? null,
          euclideanDistance: ev.euclideanDistance ?? null,
          staffEmail: req.appUser!.email,
          syncedFromOffline: true,
          notes: 'Synced from onboard offline queue.',
        });
        results.push({ localId: ev.localId, ticketCode: code, status: 'synced', message: 'Boarding event synced.' });
      } else {
        const [updated] = await db
          .update(smartTickets)
          .set({ status: 'completed', completedAt: now, exitStop: ev.stopName })
          .where(and(eq(smartTickets.ticketCode, code), eq(smartTickets.status, 'boarded')))
          .returning();
        if (!updated) {
          results.push({ localId: ev.localId, ticketCode: code, status: 'conflict', message: 'Exit skipped: ticket not in boarded state.' });
          continue;
        }
        await db.insert(exitRecords).values({
          ticketId: updated.id,
          ticketCode: code,
          busCode: parsed.data.busCode,
          exitStop: ev.stopName || updated.destinationStop,
          method: 'conductor_confirm',
          confirmedByEmail: req.appUser!.email,
          notes: 'Synced from onboard offline queue.',
        });
        await db
          .update(ticketBiometrics)
          .set({ photoDataUrl: null, embeddingJson: null, purgedAt: now })
          .where(eq(ticketBiometrics.ticketId, updated.id));
        results.push({ localId: ev.localId, ticketCode: code, status: 'synced', message: 'Exit synced & biometrics purged.' });
      }
    }
    broadcastEvent('offline:synced', { busCode: parsed.data.busCode, count: results.length });
    res.json({ synced: results.filter((r) => r.status === 'synced').length, conflicts: results.filter((r) => r.status === 'conflict').length, results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to sync offline queue' });
  }
});

// Staff: Live/simulated Route 378 GPS publisher
const liveGps378Schema = z.object({
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  speedKmh: z.number().min(0).max(160).default(0),
  heading: z.number().min(0).max(360).default(0),
  source: z.enum(['simulated', 'live']).default('simulated'),
});

app.post('/api/gps/live378', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = liveGps378Schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid Route 378 GPS update' });
    return;
  }
  try {
    const { routeId } = await ensureRoute378Seed();
    const [bus] = await db.select().from(buses).where(eq(buses.busCode, parsed.data.busCode));
    if (!bus) {
      res.status(404).json({ error: 'Bus not found' });
      return;
    }
    const nearest = nearestStopIndex(parsed.data.latitude, parsed.data.longitude);
    await db
      .update(buses)
      .set({
        currentLat: parsed.data.latitude,
        currentLng: parsed.data.longitude,
        gpsMode: parsed.data.source,
      })
      .where(eq(buses.id, bus.id));

    await db.insert(gpsEvents).values({
      busId: bus.id,
      routeId,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      speedKmh: parsed.data.speedKmh,
      heading: parsed.data.heading,
      eventType: nearest.distanceM <= 100 ? 'arrive' : 'ping',
      source: parsed.data.source,
    });

    broadcastEvent('gps378:updated', {
      busCode: bus.busCode,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      source: parsed.data.source,
      nearestStopIndex: nearest.index,
    });

    res.json({ ok: true, nearestStopIndex: nearest.index, nearestStopName: ROUTE_378_STOPS[nearest.index]?.name, distanceM: nearest.distanceM });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to publish Route 378 GPS update' });
  }
});

// ESP32 Gateway Management & Events
app.get('/api/devices', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (_req: AuthRequest, res: Response) => {
  try {
    await ensureRoute378Seed();
    const rows = await db
      .select({
        id: esp32Devices.id,
        deviceCode: esp32Devices.deviceCode,
        busCode: esp32Devices.busCode,
        routeCode: esp32Devices.routeCode,
        bleEnabled: esp32Devices.bleEnabled,
        gpsModuleConnected: esp32Devices.gpsModuleConnected,
        status: esp32Devices.status,
        lastTicketCode: esp32Devices.lastTicketCode,
        firmwareVersion: esp32Devices.firmwareVersion,
        lastHeartbeat: esp32Devices.lastHeartbeat,
      })
      .from(esp32Devices)
      .orderBy(esp32Devices.id);
    res.json({ devices: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to list ESP32 devices' });
  }
});

const registerDeviceSchema = z.object({
  deviceCode: z.string().min(3).max(40),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  routeCode: z.string().min(1).max(20).default('378'),
  gpsModuleConnected: z.boolean().default(false),
});

app.post('/api/devices/register', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const parsed = registerDeviceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid device registration' });
    return;
  }
  try {
    const rawKey = crypto.randomBytes(24).toString('hex');
    const apiKeyHash = hashDeviceKey(rawKey);
    const [created] = await db
      .insert(esp32Devices)
      .values({
        deviceCode: parsed.data.deviceCode.toUpperCase(),
        busCode: parsed.data.busCode.toUpperCase(),
        routeCode: parsed.data.routeCode,
        apiKeyHash,
        gpsModuleConnected: parsed.data.gpsModuleConnected,
        status: 'offline',
      })
      .returning({
        id: esp32Devices.id,
        deviceCode: esp32Devices.deviceCode,
        busCode: esp32Devices.busCode,
        routeCode: esp32Devices.routeCode,
        status: esp32Devices.status,
      });
    await logAudit(req.appUser!, 'register_esp32', 'esp32_device', created.deviceCode, `Registered ESP32 gateway for ${created.busCode}`);
    res.status(201).json({
      device: created,
      deviceKeyOnce: rawKey,
      note: 'Store this key securely in your ESP32 firmware configuration; it will not be displayed again.',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to register device (code may already exist)' });
  }
});

app.post('/api/devices/heartbeat', authorizeDeviceOrStaff, async (req: AuthRequest, res: Response) => {
  const deviceCode = typeof req.body?.deviceCode === 'string' ? req.body.deviceCode.trim().toUpperCase() : 'ESP32-378-01';
  const simulated = Boolean(req.body?.simulated);
  try {
    await db
      .update(esp32Devices)
      .set({ lastHeartbeat: new Date(), status: simulated ? 'simulated' : 'online' })
      .where(eq(esp32Devices.deviceCode, deviceCode));
    await db.insert(deviceEvents).values({
      deviceCode,
      eventType: 'heartbeat',
      payloadJson: JSON.stringify({ simulated }),
    });
    res.json({ ok: true, deviceCode, status: simulated ? 'simulated' : 'online' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record heartbeat' });
  }
});

const deviceTicketEventSchema = z.object({
  deviceCode: z.string().min(2).max(40).default('ESP32-378-01'),
  busCode: z.string().min(2).max(40).default('DEMO-378-01'),
  routeCode: z.string().min(1).max(20).default('378'),
  ticketCode: z.string().min(3).max(32),
  channel: z.enum(['ble_rx', 'wifi_forward']).default('ble_rx'),
  rssi: z.number().int().min(-120).max(0).optional(),
});

app.post('/api/devices/ticket-event', authorizeDeviceOrStaff, async (req: AuthRequest, res: Response) => {
  const parsed = deviceTicketEventSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid ESP32 ticket event payload' });
    return;
  }
  const code = normalizeTicketCode(parsed.data.ticketCode);
  try {
    const rows = await db.select().from(smartTickets).where(eq(smartTickets.ticketCode, code));
    const ticket = rows[0] ?? null;
    const evalRes = evaluateTicketForBoarding({
      ticket,
      busCode: parsed.data.busCode,
      routeCode: parsed.data.routeCode,
    });

    await db
      .update(esp32Devices)
      .set({ lastHeartbeat: new Date(), lastTicketCode: code })
      .where(eq(esp32Devices.deviceCode, parsed.data.deviceCode));

    const [ev] = await db
      .insert(deviceEvents)
      .values({
        deviceCode: parsed.data.deviceCode,
        ticketCode: code,
        eventType: parsed.data.channel,
        verificationResult: evalRes.code,
        payloadJson: JSON.stringify({ busCode: parsed.data.busCode, rssi: parsed.data.rssi ?? null, message: evalRes.message }),
      })
      .returning();

    broadcastEvent('esp32:ticket_received', {
      deviceCode: parsed.data.deviceCode,
      ticketCode: code,
      busCode: parsed.data.busCode,
      code: evalRes.code,
      ok: evalRes.ok,
    });

    res.json({
      event: ev,
      ticketCheck: {
        ok: evalRes.ok,
        code: evalRes.code,
        message: evalRes.message,
      },
      notice: 'BLE reception alone does not prove validity; backend database verification and onboard face check are required.',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to process ESP32 ticket event' });
  }
});

// Admin: Purge expired biometric photos/embeddings per retention policy
app.post('/api/biometrics/purge-expired', requireAuth, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const now = new Date();
    const updated = await db
      .update(ticketBiometrics)
      .set({ photoDataUrl: null, embeddingJson: null, purgedAt: now })
      .where(and(lt(ticketBiometrics.retentionExpiresAt, now), isNull(ticketBiometrics.purgedAt)))
      .returning({ id: ticketBiometrics.id, ticketId: ticketBiometrics.ticketId });
    for (const row of updated) {
      await deleteFaceVector(row.ticketId);
    }
    await logAudit(req.appUser!, 'purge_expired_biometrics', 'ticket_biometrics', updated.length, `Purged ${updated.length} expired biometric record(s).`);
    res.json({ purged: updated.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to purge expired biometrics' });
  }
});

// ===========================================================================
// TURN 4: PASSENGER PROFILES, VECTOR SEARCH (QDRANT/PG), AUTO-BOARDING & ESP32 LED/BUZZER
// ===========================================================================

const registerPassengerSchema = z.object({
  displayName: z.string().min(2).max(60),
  contact: z.string().max(120).optional(),
  hasSmartphone: z.boolean().default(true),
  biometricConsent: z.boolean().default(false),
});

app.post('/api/passengers/register', async (req: Request, res: Response) => {
  const parsed = registerPassengerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid passenger registration payload' });
    return;
  }
  const d = parsed.data;
  try {
    const passengerCode = generateTicketCode('PA');
    const contactHash = d.contact?.trim()
      ? crypto.createHash('sha256').update(d.contact.trim().toLowerCase()).digest('hex').slice(0, 24)
      : null;
    const [created] = await db
      .insert(passengers)
      .values({
        passengerCode,
        displayName: d.displayName.trim(),
        contactHash,
        hasSmartphone: d.hasSmartphone,
        biometricConsent: d.biometricConsent,
        consentGivenAt: d.biometricConsent ? new Date() : null,
      })
      .returning({
        id: passengers.id,
        passengerCode: passengers.passengerCode,
        displayName: passengers.displayName,
        hasSmartphone: passengers.hasSmartphone,
        biometricConsent: passengers.biometricConsent,
        consentGivenAt: passengers.consentGivenAt,
        createdAt: passengers.createdAt,
      });

    res.status(201).json({ passenger: created });
  } catch (err) {
    console.error('Error registering passenger:', err);
    res.status(500).json({ error: 'Failed to register passenger profile' });
  }
});

// Public-safe passenger ticket history (never returns photos or face embeddings)
app.get('/api/passengers/:code/tickets', async (req: Request, res: Response) => {
  const pCode = normalizeTicketCode(String(req.params.code ?? ''));
  if (!pCode || pCode.length < 4 || pCode.length > 32) {
    res.status(400).json({ error: 'Invalid passenger code' });
    return;
  }
  try {
    const [passenger] = await db
      .select({
        id: passengers.id,
        passengerCode: passengers.passengerCode,
        displayName: passengers.displayName,
        hasSmartphone: passengers.hasSmartphone,
        biometricConsent: passengers.biometricConsent,
        consentGivenAt: passengers.consentGivenAt,
      })
      .from(passengers)
      .where(eq(passengers.passengerCode, pCode))
      .limit(1);

    if (!passenger) {
      res.status(404).json({ error: 'Passenger profile not found' });
      return;
    }

    const rows = await db
      .select({
        ticketCode: smartTickets.ticketCode,
        routeCode: smartTickets.routeCode,
        flexibleRoute: smartTickets.flexibleRoute,
        sourceStop: smartTickets.sourceStop,
        destinationStop: smartTickets.destinationStop,
        fareAmount: smartTickets.fareAmount,
        bookingChannel: smartTickets.bookingChannel,
        status: smartTickets.status,
        validityHours: smartTickets.validityHours,
        issuedAt: smartTickets.issuedAt,
        expiresAt: smartTickets.expiresAt,
        redeemedBusCode: smartTickets.redeemedBusCode,
        boardedAt: smartTickets.boardedAt,
        completedAt: smartTickets.completedAt,
      })
      .from(smartTickets)
      .where(eq(smartTickets.passengerId, passenger.id))
      .orderBy(desc(smartTickets.issuedAt))
      .limit(30);

    res.json({
      passenger,
      tickets: rows.map((r) => ({ ...r, fareAmount: Number(r.fareAmount) })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load passenger ticket history' });
  }
});

// Staff/Admin: Vector DB (Qdrant or PostgreSQL cosine fallback) health & index counts
app.get('/api/vector/status', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (_req: AuthRequest, res: Response) => {
  try {
    const status = await getVectorIndexStatus();
    res.json(status);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to check vector index status' });
  }
});

// Deduplication cache for ByteTrack temporary track IDs so consecutive video frames don't re-bill the same rider
const trackCooldownMap = new Map<string, { lastDecision: string; ticketCode: string | null; atMs: number }>();

async function enqueueEsp32Command(params: {
  busCode: string;
  deviceCode?: string;
  command: 'GREEN_APPROVE' | 'RED_REJECT' | 'AMBER_REVIEW' | 'OFF';
  ledColor: 'green' | 'red' | 'amber' | 'off';
  buzzerPattern: 'double_chirp' | 'long_tone' | 'triple_pulse' | 'silent';
  ticketCode?: string;
  reason: string;
}) {
  let targetDevice = params.deviceCode;
  if (!targetDevice) {
    const [dev] = await db
      .select({ deviceCode: esp32Devices.deviceCode })
      .from(esp32Devices)
      .where(eq(esp32Devices.busCode, params.busCode))
      .limit(1);
    targetDevice = dev?.deviceCode ?? `ESP32-${params.busCode}`;
  }

  const [cmd] = await db
    .insert(esp32Commands)
    .values({
      deviceCode: targetDevice,
      busCode: params.busCode,
      command: params.command,
      ledColor: params.ledColor,
      buzzerPattern: params.buzzerPattern,
      ticketCode: params.ticketCode ?? '',
      reason: params.reason.slice(0, 280),
      acknowledged: false,
    })
    .returning();

  broadcastEvent('esp32:command', cmd);
  return cmd;
}

const identifyAndBoardSchema = z.object({
  busCode: z.string().min(1).max(32),
  routeCode: z.string().min(1).max(20).default('378'),
  stopName: z.string().max(100).default(''),
  trackSessionId: z.string().min(1).max(64).default('default'),
  trackId: z.number().int().min(0).default(0),
  embedding: z.array(z.number().finite()).min(64).max(512),
  livenessScore: z.number().min(0).max(1),
  livenessClassification: z.enum(['LIVE', 'SUSPECT_SPOOF', 'LOW_LIGHT', 'UNCERTAIN']),
  livenessPassed: z.boolean(),
  livenessCues: z.record(z.string(), z.unknown()).optional(),
  livenessAttempt: z.number().int().min(1).max(10).default(1),
  livenessModelVersion: z.string().max(64).default('rgb_heuristic_browser_v1'),
  cosineThreshold: z.number().min(0.4).max(0.98).default(Number(process.env.FACE_COSINE_THRESHOLD || 0.72)),
  ambiguityMargin: z.number().min(0.01).max(0.3).default(Number(process.env.FACE_AMBIGUITY_MARGIN || 0.05)),
  livenessThreshold: z.number().min(0.2).max(0.95).default(Number(process.env.LIVENESS_THRESHOLD || 0.55)),
  latitude: z.number().finite().nullable().optional(),
  longitude: z.number().finite().nullable().optional(),
  dryRun: z.boolean().default(false),
});

type IdentifyInput = z.infer<typeof identifyAndBoardSchema>;

async function processSingleAutoBoarding(d: IdentifyInput, staffEmail: string) {
  const now = new Date();
  const trackKey = `${d.busCode}::${d.trackSessionId}::${d.trackId}`;
  const prev = trackCooldownMap.get(trackKey);
  if (prev && prev.lastDecision === 'AUTO_APPROVED' && now.getTime() - prev.atMs < 30_000) {
    return {
      trackId: d.trackId,
      decision: 'DUPLICATE_TRACK' as const,
      ticketCode: prev.ticketCode,
      vectorBackend: 'cache',
      identitySimilarity: null,
      runnerUpSimilarity: null,
      livenessScore: d.livenessScore,
      livenessClassification: d.livenessClassification,
      livenessPassed: d.livenessPassed,
      esp32Command: 'GREEN_APPROVE' as const,
      ledColor: 'green' as const,
      buzzerPattern: 'silent' as const,
      reason: `Track #${d.trackId} already auto-approved on ${prev.ticketCode ?? 'ticket'} within the last 30s (duplicate frame suppressed).`,
      redeemed: false,
      searchMs: 0,
    };
  }

  // 1. Vector similarity search (Qdrant if configured & reachable, otherwise PostgreSQL cosine fallback)
  const search = await searchFaceVectors({
    embedding: d.embedding,
    routeCode: d.routeCode,
    topK: 3,
  });

  const top = search.candidates[0] ?? null;
  const runnerUp = search.candidates[1] ?? null;

  // 2. Always persist separate liveness assessment log
  await db.insert(faceLivenessChecks).values({
    ticketCode: top?.ticketCode ?? null,
    busCode: d.busCode,
    trackSessionId: d.trackSessionId,
    trackId: d.trackId,
    attemptNumber: d.livenessAttempt,
    livenessScore: d.livenessScore,
    thresholdUsed: d.livenessThreshold,
    classification: d.livenessClassification,
    passed: d.livenessPassed,
    cuesJson: JSON.stringify(d.livenessCues ?? {}),
    modelVersion: d.livenessModelVersion,
  });

  // 3. Dynamic PostgreSQL ticket eligibility check (no bus pre-selection required!)
  let eligibility: { ok: boolean; code: ReturnType<typeof evaluateTicketForBoarding>['code']; message: string } | null = null;
  if (top) {
    eligibility = evaluateTicketForBoarding({
      ticket: {
        ticketCode: top.ticketCode,
        routeCode: top.routeCode,
        flexibleRoute: top.flexibleRoute,
        status: top.status,
        usePolicy: top.usePolicy,
        boardingLimit: top.boardingLimit,
        boardingCount: top.boardingCount,
        expiresAt: top.expiresAt,
        redeemedBusCode: top.redeemedBusCode,
      },
      busCode: d.busCode,
      routeCode: d.routeCode,
      now,
    });
  }

  // 4. Separate-liveness decision matrix
  const evalDecision = evaluateAutoBoardingDecision({
    topCandidate:
      top && eligibility
        ? {
            ticketCode: top.ticketCode,
            similarity: top.similarity,
            distance: top.distance,
            eligible: eligibility.ok,
            eligibilityCode: eligibility.code,
            eligibilityMessage: eligibility.message,
          }
        : null,
    runnerUpSimilarity: runnerUp?.similarity ?? null,
    livenessPassed: d.livenessPassed,
    livenessClassification: d.livenessClassification,
    livenessAttempt: d.livenessAttempt,
    cosineThreshold: d.cosineThreshold,
    ambiguityMargin: d.ambiguityMargin,
  });

  let finalDecision = evalDecision.decision;
  let finalReason = evalDecision.reason;
  let finalCmd = evalDecision.esp32Command;
  let finalLed = evalDecision.ledColor;
  let finalBuzzer = evalDecision.buzzerPattern;
  let redeemed = false;

  // 5. Atomic conditional PostgreSQL redemption prevents simultaneous cross-bus double-boarding
  if (evalDecision.shouldRedeem && top && !d.dryRun) {
    const cond =
      top.usePolicy === 'reboarding_allowed'
        ? and(
            eq(smartTickets.ticketCode, top.ticketCode),
            or(eq(smartTickets.status, 'valid'), eq(smartTickets.status, 'boarded')),
          )
        : and(
            eq(smartTickets.ticketCode, top.ticketCode),
            eq(smartTickets.status, 'valid'),
            gt(smartTickets.expiresAt, now),
          );

    const [updatedTicket] = await db
      .update(smartTickets)
      .set({
        status: 'boarded',
        redeemedBusCode: d.busCode,
        boardedAt: now,
        boardingStop: d.stopName || top.ticketCode,
        boardingLat: d.latitude ?? null,
        boardingLng: d.longitude ?? null,
        boardingCount: sql`${smartTickets.boardingCount} + 1`,
      })
      .where(cond)
      .returning();

    if (!updatedTicket) {
      finalDecision = 'REJECTED';
      finalCmd = 'RED_REJECT';
      finalLed = 'red';
      finalBuzzer = 'long_tone';
      finalReason = `Ticket ${top.ticketCode} was redeemed concurrently on another device/bus.`;
    } else {
      redeemed = true;
      trackCooldownMap.set(trackKey, {
        lastDecision: 'AUTO_APPROVED',
        ticketCode: updatedTicket.ticketCode,
        atMs: now.getTime(),
      });

      await db.insert(boardingRecords).values({
        ticketId: updatedTicket.id,
        ticketCode: updatedTicket.ticketCode,
        busCode: d.busCode,
        routeCode: d.routeCode,
        stopName: d.stopName,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        inputSource: 'auto_camera',
        verificationResult: 'VERIFIED',
        similarityScore: top.similarity,
        euclideanDistance: top.distance,
        thresholdUsed: d.cosineThreshold,
        staffEmail,
        manualOverride: false,
        notes: `Auto-boarding Track #${d.trackId} via ${search.backend}; liveness=${d.livenessClassification} (${d.livenessScore.toFixed(2)})`,
      });
    }
  }

  // 6. Persist multi-person boarding event audit row
  const [mpEvent] = await db
    .insert(multiPersonBoardingEvents)
    .values({
      busCode: d.busCode,
      routeCode: d.routeCode,
      stopName: d.stopName,
      trackSessionId: d.trackSessionId,
      trackId: d.trackId,
      candidateTicketCode: top?.ticketCode ?? null,
      vectorBackend: search.backend,
      identitySimilarity: top?.similarity ?? null,
      runnerUpSimilarity: runnerUp?.similarity ?? null,
      livenessScore: d.livenessScore,
      livenessClassification: d.livenessClassification,
      livenessPassed: d.livenessPassed,
      decision: finalDecision,
      reason: finalReason,
      esp32Command: finalCmd,
      searchMs: search.searchMs,
      staffEmail,
    })
    .returning();

  // 7. Queue ESP32 LED + buzzer command
  const espCmd = await enqueueEsp32Command({
    busCode: d.busCode,
    command: finalCmd,
    ledColor: finalLed,
    buzzerPattern: finalBuzzer,
    ticketCode: top?.ticketCode ?? '',
    reason: finalReason,
  });

  const payload = {
    eventId: mpEvent.id,
    trackId: d.trackId,
    decision: finalDecision,
    ticketCode: top?.ticketCode ?? null,
    passengerLabel: top?.passengerLabel ?? null,
    vectorBackend: search.backend,
    corpusSize: search.corpusSize,
    searchMs: search.searchMs,
    identitySimilarity: top?.similarity ?? null,
    runnerUpSimilarity: runnerUp?.similarity ?? null,
    livenessScore: d.livenessScore,
    livenessClassification: d.livenessClassification,
    livenessPassed: d.livenessPassed,
    esp32Command: finalCmd,
    ledColor: finalLed,
    buzzerPattern: finalBuzzer,
    esp32CommandId: espCmd.id,
    reason: finalReason,
    redeemed,
    dryRun: d.dryRun,
  };

  broadcastEvent('ai:auto_boarding', payload);
  return payload;
}

app.post('/api/ai/identify-and-board', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = identifyAndBoardSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid auto-boarding payload', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = await processSingleAutoBoarding(parsed.data, req.appUser!.email);
    res.json(result);
  } catch (err) {
    console.error('Error in /api/ai/identify-and-board:', err);
    res.status(500).json({ error: 'Failed to process automatic boarding check' });
  }
});

// Batch multi-passenger endpoint (handles ~20-25 simultaneous riders boarding together)
const multiFrameSchema = z.object({
  items: z.array(identifyAndBoardSchema).min(1).max(25),
});

app.post('/api/ai/multi-frame-check', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (req: AuthRequest, res: Response) => {
  const parsed = multiFrameSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid batch auto-boarding payload', details: parsed.error.flatten() });
    return;
  }
  try {
    const results = [];
    for (const item of parsed.data.items) {
      results.push(await processSingleAutoBoarding(item, req.appUser!.email));
    }
    res.json({ count: results.length, results });
  } catch (err) {
    console.error('Error in /api/ai/multi-frame-check:', err);
    res.status(500).json({ error: 'Batch multi-passenger boarding failed' });
  }
});

// Staff/Admin: Recent multi-person auto-boarding & liveness check history
app.get('/api/ai/events', requireAuth, requireRole('admin', 'conductor', 'inspector'), async (_req: AuthRequest, res: Response) => {
  try {
    const [events, liveness, commands] = await Promise.all([
      db.select().from(multiPersonBoardingEvents).orderBy(desc(multiPersonBoardingEvents.recordedAt)).limit(40),
      db.select().from(faceLivenessChecks).orderBy(desc(faceLivenessChecks.checkedAt)).limit(40),
      db.select().from(esp32Commands).orderBy(desc(esp32Commands.createdAt)).limit(30),
    ]);
    res.json({ events, liveness, commands });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load AI auto-boarding events' });
  }
});

// ESP32 LED/Buzzer polling endpoint (also used by StaffApp hardware simulator)
app.get('/api/devices/:deviceCode/commands', authorizeDeviceOrStaff, async (req: AuthRequest, res: Response) => {
  const deviceCode = String(req.params.deviceCode ?? '').trim().slice(0, 40);
  if (!deviceCode) {
    res.status(400).json({ error: 'Invalid deviceCode' });
    return;
  }
  try {
    const pending = await db
      .select()
      .from(esp32Commands)
      .where(and(eq(esp32Commands.deviceCode, deviceCode), eq(esp32Commands.acknowledged, false)))
      .orderBy(desc(esp32Commands.createdAt))
      .limit(10);

    const recent = await db
      .select()
      .from(esp32Commands)
      .where(eq(esp32Commands.deviceCode, deviceCode))
      .orderBy(desc(esp32Commands.createdAt))
      .limit(10);

    res.json({ deviceCode, pending, recent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch device commands' });
  }
});

const deviceAckSchema = z.object({
  commandId: z.number().int().positive(),
  ledState: z.string().max(24).optional(),
  buzzerPlayed: z.boolean().default(true),
  statusMessage: z.string().max(160).optional(),
});

app.post('/api/devices/:deviceCode/ack', authorizeDeviceOrStaff, async (req: AuthRequest, res: Response) => {
  const deviceCode = String(req.params.deviceCode ?? '').trim().slice(0, 40);
  const parsed = deviceAckSchema.safeParse(req.body);
  if (!deviceCode || !parsed.success) {
    res.status(400).json({ error: 'Invalid command acknowledgment payload' });
    return;
  }
  try {
    const now = new Date();
    const [updated] = await db
      .update(esp32Commands)
      .set({ acknowledged: true, acknowledgedAt: now })
      .where(and(eq(esp32Commands.id, parsed.data.commandId), eq(esp32Commands.deviceCode, deviceCode)))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Command not found for device' });
      return;
    }

    await db.insert(deviceEvents).values({
      deviceCode,
      ticketCode: updated.ticketCode,
      eventType: 'led_ack',
      verificationResult: updated.command,
      payloadJson: JSON.stringify({
        commandId: updated.id,
        ledState: parsed.data.ledState ?? updated.ledColor,
        buzzerPlayed: parsed.data.buzzerPlayed,
        statusMessage: parsed.data.statusMessage ?? '',
      }),
    });

    broadcastEvent('esp32:ack', updated);
    res.json({ ok: true, command: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to acknowledge ESP32 command' });
  }
});

// Explicit API 404 fallback
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Mount Vite dev server or production static bundle
async function startServer() {
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get(/^(?!\/api|\/ws).*/, (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Smart Bus AI server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});

// Keep unused imports linter clean
void inArray;
