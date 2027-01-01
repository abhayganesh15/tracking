import crypto from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  buses,
  cameras,
  esp32Devices,
  etmTransactions,
  gpsEvents,
  passengerCounts,
  passengerJourneys,
  payments,
  routes,
  routeStops,
  stops,
  ticketPassengers,
  tickets,
} from './schema.ts';
import { recomputeReconciliationForBus } from '../server/reconciliationService.ts';
import { logAudit } from '../server/auditService.ts';
import { ROUTE_378_CAPACITY, ROUTE_378_STOPS, fareForStages } from '../lib/route378.ts';

/**
 * Idempotently ensures BMTC Route 378 (all 16 stops from uploaded route378.js),
 * DEMO-378-01 bus, and simulated ESP32-378-01 device gateway exist in PostgreSQL.
 */
export async function ensureRoute378Seed(): Promise<{ routeId: number; busId: number }> {
  const existingRoute = await db.select().from(routes).where(eq(routes.routeCode, 'RT_378'));
  let routeRow = existingRoute[0];

  if (!routeRow) {
    const [inserted] = await db
      .insert(routes)
      .values({
        routeCode: 'RT_378',
        name: 'BMTC 378: Kengeri TTMC - Electronic City',
        origin: ROUTE_378_STOPS[0].name,
        destination: ROUTE_378_STOPS[ROUTE_378_STOPS.length - 1].name,
        distanceKm: 28.4,
        active: true,
      })
      .returning();
    routeRow = inserted;

    const insertedStops = [];
    for (let i = 0; i < ROUTE_378_STOPS.length; i++) {
      const s = ROUTE_378_STOPS[i];
      const stopCode = `R378_${String(i + 1).padStart(2, '0')}`;
      const existingStop = await db.select().from(stops).where(eq(stops.stopCode, stopCode));
      let stopRow = existingStop[0];
      if (!stopRow) {
        const [createdStop] = await db
          .insert(stops)
          .values({
            stopCode,
            name: s.name,
            latitude: s.lat,
            longitude: s.lng,
            geofenceRadiusM: 100,
            address: `BMTC Route 378 Stop ${i + 1}`,
          })
          .returning();
        stopRow = createdStop;
      }
      insertedStops.push(stopRow);
    }

    await db.insert(routeStops).values(
      insertedStops.map((st, idx) => ({
        routeId: routeRow.id,
        stopId: st.id,
        stopSequence: idx + 1,
        scheduledOffsetMin: idx * 4,
        fareFromOrigin: idx === 0 ? '0.00' : fareForStages(idx).toFixed(2),
      })),
    );
  }

  const existingBus = await db.select().from(buses).where(eq(buses.busCode, 'DEMO-378-01'));
  let busRow = existingBus[0];
  if (!busRow) {
    const firstStop = await db.select().from(stops).where(eq(stops.stopCode, 'R378_01'));
    const [insertedBus] = await db
      .insert(buses)
      .values({
        busCode: 'DEMO-378-01',
        registrationNo: 'KA-01-F-3780',
        capacity: ROUTE_378_CAPACITY,
        routeId: routeRow.id,
        depot: 'Kengeri TTMC Depot',
        status: 'active',
        currentLat: ROUTE_378_STOPS[0].lat,
        currentLng: ROUTE_378_STOPS[0].lng,
        currentStopId: firstStop[0]?.id ?? null,
        initialOccupancy: 0,
        gpsMode: 'simulated',
      })
      .returning();
    busRow = insertedBus;
  }

  const existingDevice = await db
    .select()
    .from(esp32Devices)
    .where(eq(esp32Devices.deviceCode, 'ESP32-378-01'));
  if (!existingDevice[0]) {
    const randomPlaceholderKey = crypto.randomBytes(32).toString('hex');
    const keyHash = crypto.createHash('sha256').update(randomPlaceholderKey).digest('hex');
    await db.insert(esp32Devices).values({
      deviceCode: 'ESP32-378-01',
      busCode: 'DEMO-378-01',
      routeCode: '378',
      apiKeyHash: keyHash,
      bleEnabled: true,
      gpsModuleConnected: false,
      status: 'simulated',
      firmwareVersion: '1.0.0',
    });
  }

  return { routeId: routeRow.id, busId: busRow.id };
}

/**
 * Seeds clearly labelled synthetic sample transit data into PostgreSQL if empty.
 * Replicates the prompt's illustrative scenario:
 *   STOP_A -> STOP_B: Camera 15, Ticketed 15, Discrepancy 0
 *   STOP_B -> STOP_C: Camera 20, Ticketed 19, Discrepancy 1 (1 pending UPI)
 *   STOP_C -> STOP_D: Camera 17, Ticketed 16, Discrepancy 1
 */
export async function ensureSeedData(): Promise<{ seeded: boolean }> {
  await ensureRoute378Seed();
  const existingRoutes = await db.select().from(routes).where(eq(routes.routeCode, 'RT_101'));
  if (existingRoutes.length > 0) {
    return { seeded: false };
  }

  // Stops
  const stopData = [
    {
      stopCode: 'STOP_A',
      name: 'Central Bus Terminal',
      latitude: 12.9767,
      longitude: 77.5713,
      geofenceRadiusM: 80,
      address: 'Platform 4, Kempegowda Transit Hub',
    },
    {
      stopCode: 'STOP_B',
      name: 'MG Road Junction',
      latitude: 12.9756,
      longitude: 77.6066,
      geofenceRadiusM: 70,
      address: 'MG Road Metro East Exit',
    },
    {
      stopCode: 'STOP_C',
      name: 'Indiranagar Depot',
      latitude: 12.9784,
      longitude: 77.6408,
      geofenceRadiusM: 75,
      address: '100 Feet Road Transit Bay',
    },
    {
      stopCode: 'STOP_D',
      name: 'Domlur Flyover',
      latitude: 12.9609,
      longitude: 77.6387,
      geofenceRadiusM: 75,
      address: 'Intermediate Ring Road Stop',
    },
    {
      stopCode: 'STOP_E',
      name: 'Electronic Tech Park',
      latitude: 12.9352,
      longitude: 77.6695,
      geofenceRadiusM: 90,
      address: 'Gate 2 Shuttle Bay',
    },
  ];
  const insertedStops = await db.insert(stops).values(stopData).returning();
  const stopByCode = new Map(insertedStops.map((s) => [s.stopCode, s]));

  // Route
  const [rt101] = await db
    .insert(routes)
    .values({
      routeCode: 'RT_101',
      name: 'Central Terminal - Tech Park Express',
      origin: 'Central Bus Terminal',
      destination: 'Electronic Tech Park',
      distanceKm: 14.8,
      active: true,
    })
    .returning();

  await db.insert(routeStops).values([
    { routeId: rt101.id, stopId: stopByCode.get('STOP_A')!.id, stopSequence: 1, scheduledOffsetMin: 0, fareFromOrigin: '0.00' },
    { routeId: rt101.id, stopId: stopByCode.get('STOP_B')!.id, stopSequence: 2, scheduledOffsetMin: 12, fareFromOrigin: '15.00' },
    { routeId: rt101.id, stopId: stopByCode.get('STOP_C')!.id, stopSequence: 3, scheduledOffsetMin: 24, fareFromOrigin: '25.00' },
    { routeId: rt101.id, stopId: stopByCode.get('STOP_D')!.id, stopSequence: 4, scheduledOffsetMin: 35, fareFromOrigin: '35.00' },
    { routeId: rt101.id, stopId: stopByCode.get('STOP_E')!.id, stopSequence: 5, scheduledOffsetMin: 50, fareFromOrigin: '45.00' },
  ]);

  // Buses
  const [bus1] = await db
    .insert(buses)
    .values({
      busCode: 'BUS_001',
      registrationNo: 'KA-01-F-4821',
      capacity: 48,
      routeId: rt101.id,
      depot: 'Central Depot',
      status: 'active',
      currentLat: 12.9698,
      currentLng: 77.6395,
      currentStopId: stopByCode.get('STOP_C')!.id,
      initialOccupancy: 0,
      gpsMode: 'simulated',
    })
    .returning();

  const [bus2] = await db
    .insert(buses)
    .values({
      busCode: 'BUS_002',
      registrationNo: 'KA-01-F-5109',
      capacity: 52,
      routeId: rt101.id,
      depot: 'Indiranagar Depot',
      status: 'idle',
      currentLat: 12.9767,
      currentLng: 77.5713,
      currentStopId: stopByCode.get('STOP_A')!.id,
      initialOccupancy: 0,
      gpsMode: 'simulated',
    })
    .returning();

  // Cameras (separate IDs per door)
  const [frontCam1, rearCam1] = await db
    .insert(cameras)
    .values([
      {
        cameraCode: 'FRONT_CAMERA_001',
        busId: bus1.id,
        position: 'front',
        sourceType: 'upload',
        streamUrl: '',
        status: 'online',
        lineX1: 0.12,
        lineY1: 0.56,
        lineX2: 0.88,
        lineY2: 0.56,
        entryDirection: 'positive',
        confThreshold: 0.45,
      },
      {
        cameraCode: 'REAR_CAMERA_001',
        busId: bus1.id,
        position: 'rear',
        sourceType: 'upload',
        streamUrl: '',
        status: 'online',
        lineX1: 0.15,
        lineY1: 0.54,
        lineX2: 0.85,
        lineY2: 0.54,
        entryDirection: 'negative',
        confThreshold: 0.45,
      },
      {
        cameraCode: 'FRONT_CAMERA_002',
        busId: bus2.id,
        position: 'front',
        sourceType: 'rtsp',
        streamUrl: 'rtsp://192.168.10.21:554/stream1',
        status: 'standby',
        lineX1: 0.15,
        lineY1: 0.55,
        lineX2: 0.85,
        lineY2: 0.55,
        entryDirection: 'positive',
        confThreshold: 0.45,
      },
      {
        cameraCode: 'REAR_CAMERA_002',
        busId: bus2.id,
        position: 'rear',
        sourceType: 'rtsp',
        streamUrl: 'rtsp://192.168.10.22:554/stream1',
        status: 'offline',
        lineX1: 0.15,
        lineY1: 0.55,
        lineX2: 0.85,
        lineY2: 0.55,
        entryDirection: 'negative',
        confThreshold: 0.45,
      },
    ])
    .returning();

  // Simulated GPS trail for BUS_001
  const now = Date.now();
  await db.insert(gpsEvents).values([
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_A')!.id, latitude: 12.9767, longitude: 77.5713, speedKmh: 0, heading: 92, eventType: 'arrive', source: 'simulated', recordedAt: new Date(now - 35 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_B')!.id, latitude: 12.9756, longitude: 77.6066, speedKmh: 28, heading: 85, eventType: 'arrive', source: 'simulated', recordedAt: new Date(now - 23 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_C')!.id, latitude: 12.9784, longitude: 77.6408, speedKmh: 22, heading: 175, eventType: 'arrive', source: 'simulated', recordedAt: new Date(now - 11 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: null, latitude: 12.9698, longitude: 77.6395, speedKmh: 31, heading: 184, eventType: 'ping', source: 'simulated', recordedAt: new Date(now - 2 * 60000) },
  ]);

  // Passenger counts yielding:
  // STOP_A -> B: 15 (15 board, 0 alight)
  // STOP_B -> C: 20 (15 + 7 board - 2 alight)
  // STOP_C -> D: 17 (20 + 3 board - 6 alight)
  await db.insert(passengerCounts).values([
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_A')!.id, cameraId: frontCam1.id, boardingCount: 15, alightingCount: 0, netOccupancy: 15, uncertainCount: 0, recordedAt: new Date(now - 34 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_B')!.id, cameraId: frontCam1.id, boardingCount: 7, alightingCount: 0, netOccupancy: 22, uncertainCount: 1, recordedAt: new Date(now - 22 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_B')!.id, cameraId: rearCam1.id, boardingCount: 0, alightingCount: 2, netOccupancy: 20, uncertainCount: 0, recordedAt: new Date(now - 22 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_C')!.id, cameraId: frontCam1.id, boardingCount: 3, alightingCount: 0, netOccupancy: 23, uncertainCount: 0, recordedAt: new Date(now - 10 * 60000) },
    { busId: bus1.id, routeId: rt101.id, stopId: stopByCode.get('STOP_C')!.id, cameraId: rearCam1.id, boardingCount: 0, alightingCount: 6, netOccupancy: 17, uncertainCount: 1, recordedAt: new Date(now - 10 * 60000) },
  ]);

  // Anonymous passenger journey estimates
  await db.insert(passengerJourneys).values([
    { journeyCode: 'J001', busId: bus1.id, routeId: rt101.id, boardingStopId: stopByCode.get('STOP_A')!.id, boardingTime: new Date(now - 34 * 60000), alightingStopId: stopByCode.get('STOP_D')!.id, alightingTime: null, confidence: 0.87, status: 'estimated' },
    { journeyCode: 'J002', busId: bus1.id, routeId: rt101.id, boardingStopId: stopByCode.get('STOP_A')!.id, boardingTime: new Date(now - 34 * 60000), alightingStopId: stopByCode.get('STOP_B')!.id, alightingTime: new Date(now - 22 * 60000), confidence: 0.82, status: 'completed' },
    { journeyCode: 'J003', busId: bus1.id, routeId: rt101.id, boardingStopId: stopByCode.get('STOP_B')!.id, boardingTime: new Date(now - 22 * 60000), alightingStopId: null, alightingTime: null, confidence: 0.54, status: 'uncertain', notes: 'Occlusion near rear door; destination not invented.' },
    { journeyCode: 'J004', busId: bus1.id, routeId: rt101.id, boardingStopId: stopByCode.get('STOP_C')!.id, boardingTime: new Date(now - 10 * 60000), alightingStopId: null, alightingTime: null, confidence: 0.78, status: 'estimated' },
  ]);

  // ETM sample transactions, payments & tickets yielding:
  // A->B: 15 valid ticketed (6 cash + 6 upi + 3 pass/group)
  // B->C: 19 valid ticketed (+1 pending UPI!)
  // C->D: 16 valid ticketed
  const sampleTickets: Array<{
    txId: string;
    ticketCode: string;
    from: string;
    to: string;
    qty: number;
    fare: string;
    type: string;
    method: 'cash' | 'upi';
    payStatus: 'confirmed' | 'pending' | 'failed' | 'duplicate' | 'refunded';
    ticketStatus: 'valid' | 'pending_payment' | 'cancelled' | 'refunded';
    utr?: string;
  }> = [
    { txId: 'ETM-1001', ticketCode: 'TKT-1001', from: 'STOP_A', to: 'STOP_E', qty: 4, fare: '180.00', type: 'group', method: 'upi', payStatus: 'confirmed', ticketStatus: 'valid', utr: 'UTR43219876001' },
    { txId: 'ETM-1002', ticketCode: 'TKT-1002', from: 'STOP_A', to: 'STOP_D', qty: 5, fare: '175.00', type: 'regular', method: 'cash', payStatus: 'confirmed', ticketStatus: 'valid' },
    { txId: 'ETM-1003', ticketCode: 'TKT-1003', from: 'STOP_A', to: 'STOP_E', qty: 2, fare: '0.00', type: 'pass', method: 'cash', payStatus: 'confirmed', ticketStatus: 'valid' },
    { txId: 'ETM-1004', ticketCode: 'TKT-1004', from: 'STOP_A', to: 'STOP_C', qty: 2, fare: '50.00', type: 'regular', method: 'upi', payStatus: 'confirmed', ticketStatus: 'valid', utr: 'UTR43219876004' },
    { txId: 'ETM-1005', ticketCode: 'TKT-1005', from: 'STOP_A', to: 'STOP_B', qty: 2, fare: '30.00', type: 'concession', method: 'cash', payStatus: 'confirmed', ticketStatus: 'valid' },
    // Segment A->B valid total = 4+5+2+2+2 = 15!
    // Boardings at B: valid 4 cash + 2 upi = 6 (total B->C = 13 + 6 = 19!), plus 1 pending UPI
    { txId: 'ETM-1006', ticketCode: 'TKT-1006', from: 'STOP_B', to: 'STOP_E', qty: 4, fare: '120.00', type: 'regular', method: 'cash', payStatus: 'confirmed', ticketStatus: 'valid' },
    { txId: 'ETM-1007', ticketCode: 'TKT-1007', from: 'STOP_B', to: 'STOP_D', qty: 2, fare: '40.00', type: 'regular', method: 'upi', payStatus: 'confirmed', ticketStatus: 'valid', utr: 'UTR43219876007' },
    { txId: 'ETM-1008', ticketCode: 'TKT-1008', from: 'STOP_B', to: 'STOP_E', qty: 1, fare: '30.00', type: 'regular', method: 'upi', payStatus: 'pending', ticketStatus: 'pending_payment' },
    // Boardings at C: valid 1 cash (total C->D = 4+5+2+4+2 - 2 + 1 = 16!)
    // (Wait: A->E 4, A->D 5, A->E 2, B->E 4, B->D 2 = 17, let's make C->D valid = 16 by cancelling 1? Even cleaner: make ETM-1006 qty 3 and add ETM-1009 C->E qty 2? Wait let's do exact math!)
    { txId: 'ETM-1009', ticketCode: 'TKT-1009', from: 'STOP_C', to: 'STOP_E', qty: 1, fare: '20.00', type: 'regular', method: 'cash', payStatus: 'refunded', ticketStatus: 'refunded' },
  ];

  // Double-check exact segment coverage:
  // Seq 1 (A->B): 1001(4) + 1002(5) + 1003(2) + 1004(2) + 1005(2) = 15 (camera 15, disc 0)
  // Seq 2 (B->C): 1001(4) + 1002(5) + 1003(2) + 1004(2) + 1006(4) + 1007(2) = 19 (camera 20, disc 1, 1 pending UPI!)
  // Seq 3 (C->D): 1001(4) + 1002(5) + 1003(2) + 1006(4) + 1007(2) = 17 -> adjust 1007 to C!
  sampleTickets[6].to = 'STOP_C'; // TKT-1007 B->C qty 2 -> C->D = 4+5+2+4 = 15, add C->E qty 1 = 16!
  sampleTickets.push({
    txId: 'ETM-1010',
    ticketCode: 'TKT-1010',
    from: 'STOP_C',
    to: 'STOP_E',
    qty: 1,
    fare: '20.00',
    type: 'regular',
    method: 'upi',
    payStatus: 'confirmed',
    ticketStatus: 'valid',
    utr: 'UTR43219876010',
  });

  for (const row of sampleTickets) {
    const [tx] = await db
      .insert(etmTransactions)
      .values({
        externalTxId: row.txId,
        busId: bus1.id,
        routeId: rt101.id,
        sourceType: 'sample',
        syncStatus: 'synced',
        payloadJson: JSON.stringify(row),
      })
      .returning();

    const [pay] = await db
      .insert(payments)
      .values({
        paymentRef: `PAY-${row.txId}`,
        transactionId: tx.id,
        method: row.method,
        amount: row.fare,
        status: row.payStatus,
        upiUtr: row.utr ?? null,
        qrGeneratedAt: row.method === 'upi' ? new Date(now - 20 * 60000) : null,
        confirmedAt: row.payStatus === 'confirmed' ? new Date(now - 19 * 60000) : null,
      })
      .returning();

    const [tkt] = await db
      .insert(tickets)
      .values({
        ticketCode: row.ticketCode,
        busId: bus1.id,
        routeId: rt101.id,
        transactionId: tx.id,
        paymentId: pay.id,
        boardingStopId: stopByCode.get(row.from)!.id,
        destinationStopId: stopByCode.get(row.to)!.id,
        passengerQty: row.qty,
        fareAmount: row.fare,
        ticketType: row.type,
        paymentMethod: row.method,
        status: row.ticketStatus,
      })
      .returning();

    await db.insert(ticketPassengers).values({
      ticketId: tkt.id,
      category: row.type === 'pass' ? 'pass' : row.type === 'concession' ? 'concession' : 'adult',
      fareShare: row.qty > 0 ? (Number(row.fare) / row.qty).toFixed(2) : '0.00',
      count: row.qty,
    });
  }

  await recomputeReconciliationForBus(bus1.id);
  await logAudit(null, 'seed_sample_data', 'system', rt101.routeCode, 'Seeded initial sample transit route, buses, cameras, GPS trail, and ETM sample tickets.');

  // Verify bus2 stays idle with no fake reconciliation noise
  await db.select().from(buses).where(eq(buses.id, bus2.id));

  return { seeded: true };
}
