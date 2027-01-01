import test from 'node:test';
import assert from 'node:assert/strict';
import { SortTracker } from '../src/lib/sort.ts';
import { LineCounter } from '../src/lib/lineCounter.ts';
import { detectStopByGeofence, distanceMeters } from '../src/lib/gpsUtils.ts';
import { parseEtmCsv, normalizeEtmRow } from '../src/lib/etmParser.ts';
import { computeSegmentReconciliation } from '../src/lib/reconciliationEngine.ts';

test('SORT tracker assigns persistent anonymous IDs across frames and isolates cameras', () => {
  const frontTracker = new SortTracker({ maxAge: 5, minHits: 2, iouThreshold: 0.25 });
  const rearTracker = new SortTracker({ maxAge: 5, minHits: 2, iouThreshold: 0.25 });

  const f1 = frontTracker.update([{ x1: 100, y1: 100, x2: 160, y2: 220, score: 0.9 }]);
  const f2 = frontTracker.update([{ x1: 105, y1: 105, x2: 165, y2: 225, score: 0.92 }]);
  const f3 = frontTracker.update([{ x1: 110, y1: 110, x2: 170, y2: 230, score: 0.91 }]);

  assert.equal(f1.length, 1);
  assert.equal(f2.length, 1);
  assert.equal(f3.length, 1);
  assert.equal(f1[0].id, f2[0].id);
  assert.equal(f2[0].id, f3[0].id);

  // Rear tracker maintains independent ID namespace
  const r1 = rearTracker.update([{ x1: 300, y1: 120, x2: 360, y2: 240, score: 0.85 }]);
  assert.equal(r1[0].id, 1);
});

test('LineCounter records boarding, alighting, and prevents duplicate crossings', () => {
  const counter = new LineCounter();
  const cfg = {
    x1: 0.1,
    y1: 0.5,
    x2: 0.9,
    y2: 0.5,
    entryDirection: 'positive' as const,
  };

  // Track 1 moves downward across y=180 (boarding)
  const t1Above = [{ id: 1, x1: 150, y1: 100, x2: 200, y2: 160, cx: 175, cy: 130, score: 0.85, hits: 4, hitStreak: 4, age: 4, timeSinceUpdate: 0, centroids: [] }];
  const t1Below = [{ ...t1Above[0], cy: 210, y1: 180, y2: 240 }];
  const t1Back = [{ ...t1Above[0], cy: 130 }];

  assert.equal(counter.processTracks(t1Above, 640, 360, cfg).length, 0);
  const cross1 = counter.processTracks(t1Below, 640, 360, cfg);
  assert.equal(cross1.length, 1);
  assert.equal(cross1[0].direction, 'boarding');
  assert.equal(cross1[0].uncertain, false);

  // Jitter back and forth must NOT double-count track 1
  assert.equal(counter.processTracks(t1Back, 640, 360, cfg).length, 0);
  assert.equal(counter.processTracks(t1Below, 640, 360, cfg).length, 0);

  // Track 2 moves upward across y=180 (alighting)
  const t2Below = [{ id: 2, x1: 250, y1: 190, x2: 300, y2: 250, cx: 275, cy: 220, score: 0.4, hits: 1, hitStreak: 1, age: 1, timeSinceUpdate: 0, centroids: [] }];
  const t2Above = [{ ...t2Below[0], cy: 140 }];
  counter.processTracks(t2Below, 640, 360, cfg);
  const cross2 = counter.processTracks(t2Above, 640, 360, cfg);
  assert.equal(cross2.length, 1);
  assert.equal(cross2[0].direction, 'alighting');
  assert.equal(cross2[0].uncertain, true); // low score & hits -> marked uncertain
});

test('GPS Haversine and geofence stop detection', () => {
  const stops = [
    { id: 1, stopCode: 'STOP_A', name: 'Central', latitude: 12.9767, longitude: 77.5713, geofenceRadiusM: 80 },
    { id: 2, stopCode: 'STOP_B', name: 'MG Road', latitude: 12.9756, longitude: 77.6066, geofenceRadiusM: 70 },
  ];

  const nearA = detectStopByGeofence(12.9769, 77.5715, stops);
  assert.ok(nearA);
  assert.equal(nearA.stop.stopCode, 'STOP_A');

  const far = detectStopByGeofence(12.96, 77.59, stops);
  assert.equal(far, null);

  assert.ok(distanceMeters(12.9767, 77.5713, 12.9756, 77.6066) > 3000);
});

test('ETM CSV and JSON parser handles group tickets, passes, and pending UPI', () => {
  const csv = [
    'external_tx_id,ticket_code,bus_code,route_code,boarding_stop_code,destination_stop_code,passenger_qty,fare_amount,ticket_type,payment_method,payment_status,upi_utr',
    'TX1,T1,BUS_001,RT_101,STOP_A,STOP_D,3,105.00,group,upi,confirmed,UTR123',
    'TX2,T2,BUS_001,RT_101,STOP_B,STOP_E,1,30.00,regular,upi,pending,',
  ].join('\n');

  const rows = parseEtmCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].passengerQty, 3);
  assert.equal(rows[0].ticketType, 'group');
  assert.equal(rows[0].paymentStatus, 'confirmed');
  assert.equal(rows[1].paymentStatus, 'pending');

  const normalized = normalizeEtmRow({
    externalTxId: 'TX3',
    ticketCode: 'T3',
    passengerQty: 2,
    fareAmount: 0,
    ticketType: 'pass',
  }, 0);
  assert.equal(normalized.ticketType, 'pass');
  assert.equal(normalized.passengerQty, 2);
});

test('Segment reconciliation computes exact occupancies, excludes pending UPI, and uses non-accusatory wording', () => {
  const stops = [
    { stopId: 1, stopCode: 'STOP_A', stopName: 'A', stopSequence: 1 },
    { stopId: 2, stopCode: 'STOP_B', stopName: 'B', stopSequence: 2 },
    { stopId: 3, stopCode: 'STOP_C', stopName: 'C', stopSequence: 3 },
    { stopId: 4, stopCode: 'STOP_D', stopName: 'D', stopSequence: 4 },
  ];

  // Camera: A->B = 15, B->C = 20 (15+7-2), C->D = 17 (20+3-6)
  const counts = [
    { stopId: 1, boardingCount: 15, alightingCount: 0, uncertainCount: 0 },
    { stopId: 2, boardingCount: 7, alightingCount: 2, uncertainCount: 0 },
    { stopId: 3, boardingCount: 3, alightingCount: 6, uncertainCount: 0 },
  ];

  const tickets = [
    { id: 1, boardingStopId: 1, destinationStopId: 4, passengerQty: 11, ticketType: 'regular', paymentMethod: 'cash', status: 'valid' },
    { id: 2, boardingStopId: 1, destinationStopId: 3, passengerQty: 2, ticketType: 'group', paymentMethod: 'upi', status: 'valid' },
    { id: 3, boardingStopId: 1, destinationStopId: 2, passengerQty: 2, ticketType: 'pass', paymentMethod: 'cash', status: 'valid' },
    { id: 4, boardingStopId: 2, destinationStopId: 4, passengerQty: 4, ticketType: 'regular', paymentMethod: 'cash', status: 'valid' },
    { id: 5, boardingStopId: 2, destinationStopId: 3, passengerQty: 2, ticketType: 'regular', paymentMethod: 'upi', status: 'valid' },
    { id: 6, boardingStopId: 2, destinationStopId: 4, passengerQty: 1, ticketType: 'regular', paymentMethod: 'upi', status: 'pending_payment' },
    { id: 7, boardingStopId: 3, destinationStopId: 4, passengerQty: 1, ticketType: 'regular', paymentMethod: 'upi', status: 'valid' },
  ];

  const res = computeSegmentReconciliation(stops, counts, tickets);
  assert.equal(res.length, 3);

  // STOP_A -> STOP_B: 15 vs 15 (0)
  assert.equal(res[0].cameraOccupancy, 15);
  assert.equal(res[0].ticketedOccupancy, 15);
  assert.equal(res[0].discrepancy, 0);
  assert.equal(res[0].status, 'reconciled');

  // STOP_B -> STOP_C: 20 vs 19 (+1, with 1 pending UPI noted)
  assert.equal(res[1].cameraOccupancy, 20);
  assert.equal(res[1].ticketedOccupancy, 19);
  assert.equal(res[1].pendingUpiCount, 1);
  assert.equal(res[1].discrepancy, 1);
  assert.equal(res[1].status, 'possible_discrepancy');
  assert.match(res[1].explanation, /possible discrepancy/i);
  assert.match(res[1].explanation, /does not accuse/i);

  // STOP_C -> STOP_D: 17 vs 16 (+1)
  assert.equal(res[2].cameraOccupancy, 17);
  assert.equal(res[2].ticketedOccupancy, 16);
  assert.equal(res[2].discrepancy, 1);
  assert.equal(res[2].status, 'possible_discrepancy');
});
