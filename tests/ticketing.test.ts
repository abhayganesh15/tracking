import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareFaceEmbeddings,
  computeExpiryTime,
  evaluateTicketForBoarding,
  generateTicketCode,
  normalizeTicketCode,
} from '../src/lib/ticketPolicy.ts';
import {
  ROUTE_378_CAPACITY,
  ROUTE_378_STOPS,
  crowdLevelForOnboard,
  etaText,
  fareForStages,
  geoDistanceMeters,
  nearestStopIndex,
} from '../src/lib/route378.ts';

test('generateTicketCode produces unambiguous unique random SB-XXXX-XXXX codes', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const code = generateTicketCode();
    assert.match(code, /^SB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 50);
  assert.equal(normalizeTicketCode('  sb-ab23-cd45 '), 'SB-AB23-CD45');
});

test('24-hour expiry and mid-journey valid retention', () => {
  const issued = new Date('2026-06-01T08:00:00Z');
  const expires = computeExpiryTime(issued, 24);
  assert.equal(expires.toISOString(), '2026-06-02T08:00:00.000Z');

  // Unused ticket past 24h must be rejected with TICKET_EXPIRED
  const expiredEval = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-AAAA-BBBB',
      routeCode: '378',
      status: 'valid',
      usePolicy: 'single_boarding',
      expiresAt: expires,
      redeemedBusCode: null,
    },
    busCode: 'DEMO-378-01',
    routeCode: '378',
    now: new Date('2026-06-02T09:00:00Z'),
  });
  assert.equal(expiredEval.ok, false);
  assert.equal(expiredEval.code, 'TICKET_EXPIRED');

  // Already-boarded re-boarding ticket MUST stay valid even if 24h passes mid-journey
  const midJourneyEval = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-AAAA-BBBB',
      routeCode: '378',
      status: 'boarded',
      usePolicy: 'reboarding_allowed',
      expiresAt: expires,
      redeemedBusCode: 'DEMO-378-01',
    },
    busCode: 'DEMO-378-01',
    routeCode: '378',
    now: new Date('2026-06-02T09:00:00Z'),
  });
  assert.equal(midJourneyEval.ok, true);
  assert.equal(midJourneyEval.code, 'VERIFIED');
});

test('duplicate cross-bus redemption and route mismatch are blocked', () => {
  const future = new Date(Date.now() + 10 * 3600_000);
  const dup = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-CCCC-DDDD',
      routeCode: '378',
      status: 'boarded',
      usePolicy: 'single_boarding',
      expiresAt: future,
      redeemedBusCode: 'DEMO-378-01',
    },
    busCode: 'DEMO-378-02',
    routeCode: '378',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'TICKET_ALREADY_USED');
  assert.match(dup.message, /DEMO-378-01/);

  const routeErr = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-EEEE-FFFF',
      routeCode: '101',
      status: 'valid',
      usePolicy: 'single_boarding',
      expiresAt: future,
      redeemedBusCode: null,
    },
    busCode: 'DEMO-378-01',
    routeCode: '378',
  });
  assert.equal(routeErr.ok, false);
  assert.equal(routeErr.code, 'ROUTE_MISMATCH');

  const notFound = evaluateTicketForBoarding({
    ticket: null,
    busCode: 'DEMO-378-01',
    routeCode: '378',
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'TICKET_NOT_FOUND');
});

test('compareFaceEmbeddings returns exact result codes across thresholds', () => {
  const base = Array.from({ length: 128 }, () => 0.1);
  const exactMatch = [...base];
  const borderline = base.map((v, i) => (i === 0 ? v + 0.6 : v)); // dist 0.60 (> 0.55, <= 0.65)
  const mismatch = base.map((v, i) => (i < 4 ? v + 0.5 : v)); // dist 1.00 (> 0.65)

  assert.equal(compareFaceEmbeddings(base, exactMatch, { qualityScore: 0.9 }).result, 'VERIFIED');
  assert.equal(compareFaceEmbeddings(base, borderline, { qualityScore: 0.9 }).result, 'MANUAL_REVIEW_REQUIRED');
  assert.equal(compareFaceEmbeddings(base, mismatch, { qualityScore: 0.9 }).result, 'FACE_MISMATCH');
  assert.equal(compareFaceEmbeddings(base, null, { qualityScore: 0.9 }).result, 'FACE_NOT_DETECTED');
  assert.equal(compareFaceEmbeddings(base, exactMatch, { qualityScore: 0.2 }).result, 'LOW_IMAGE_QUALITY');
  assert.equal(compareFaceEmbeddings(null, exactMatch, { qualityScore: 0.9 }).result, 'MANUAL_REVIEW_REQUIRED');
});

test('Route 378 stops, fares, distance, ETA, and crowd levels match specification', () => {
  assert.equal(ROUTE_378_STOPS.length, 16);
  assert.equal(ROUTE_378_STOPS[0].name, 'Kengeri TTMC');
  assert.equal(ROUTE_378_STOPS[15].name, 'Electronic City Bus Station');
  assert.equal(ROUTE_378_CAPACITY, 50);
  assert.equal(fareForStages(1), 8);
  assert.equal(fareForStages(5), 20);
  assert.equal(etaText(3), 'arriving');
  assert.equal(etaText(42), '~45 sec');
  assert.equal(etaText(185), '~4 min');
  assert.equal(crowdLevelForOnboard(0).label, 'Empty');
  assert.equal(crowdLevelForOnboard(25).label, 'Moderate');
  assert.equal(crowdLevelForOnboard(40).label, 'Crowded');
  assert.equal(crowdLevelForOnboard(50).label, 'Full');

  const d = geoDistanceMeters(
    [ROUTE_378_STOPS[0].lat, ROUTE_378_STOPS[0].lng],
    [ROUTE_378_STOPS[0].lat, ROUTE_378_STOPS[0].lng],
  );
  assert.equal(d, 0);
  assert.equal(nearestStopIndex(ROUTE_378_STOPS[7].lat, ROUTE_378_STOPS[7].lng).index, 7);
});
