import assert from 'node:assert/strict';
import test from 'node:test';
import { ByteTracker, computeIoU } from '../src/lib/byteTrack.ts';
import { assessLivenessFromPixels } from '../src/lib/livenessEngine.ts';
import {
  cosineSimilarity,
  evaluateAutoBoardingDecision,
  evaluateTicketForBoarding,
} from '../src/lib/ticketPolicy.ts';
import { rankVectorCandidates } from '../src/server/vectorService.ts';

test('ByteTrack tracks 20 simultaneous boarding passengers and preserves IDs with Stage-2 recovery', () => {
  const tracker = new ByteTracker({ minHits: 2, highThresh: 0.5, lowThresh: 0.15, checkCooldownMs: 5000 });

  // Frame 1: 20 riders side-by-side
  const frame1 = Array.from({ length: 20 }, (_, i) => ({
    bbox: [i * 30, 50, 24, 60] as [number, number, number, number],
    score: 0.85,
  }));
  const t1 = tracker.update(frame1);
  assert.equal(t1.length, 20);
  const initialIds = t1.map((t) => t.trackId);
  assert.equal(new Set(initialIds).size, 20);

  // Frame 2: slight motion + rider #5 drops to LOW confidence (0.28) simulating brief occlusion
  const frame2 = frame1.map((d, i) => ({
    bbox: [d.bbox[0] + 2, d.bbox[1] + 1, d.bbox[2], d.bbox[3]] as [number, number, number, number],
    score: i === 5 ? 0.28 : 0.82,
  }));
  const t2 = tracker.update(frame2);
  assert.equal(t2.length, 20);
  assert.deepEqual(
    t2.map((t) => t.trackId).sort((a, b) => a - b),
    initialIds.sort((a, b) => a - b),
  );
  assert.equal(t2.every((t) => t.state === 'confirmed'), true);

  // Deduplication cooldown prevents re-checking approved track
  const targetId = t2[0].trackId;
  assert.equal(tracker.shouldCheckTrack(targetId, 1000), true);
  tracker.annotateTrack(targetId, { boardedState: 'approved', lastCheckAt: 1000 });
  assert.equal(tracker.shouldCheckTrack(targetId, 2000), false);
});

test('computeIoU handles overlap and disjoint boxes accurately', () => {
  assert.equal(computeIoU([0, 0, 10, 10], [20, 20, 10, 10]), 0);
  assert.equal(computeIoU([0, 0, 10, 10], [0, 0, 10, 10]), 1);
  const half = computeIoU([0, 0, 10, 10], [5, 0, 10, 10]);
  assert.ok(half > 0.32 && half < 0.35);
});

test('RGB liveness heuristic keeps dark frames as LOW_LIGHT and never claims permanent spoof', () => {
  const width = 16;
  const height = 16;
  const dark = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    dark[i * 4] = 20;
    dark[i * 4 + 1] = 22;
    dark[i * 4 + 2] = 25;
    dark[i * 4 + 3] = 255;
  }
  const { assessment } = assessLivenessFromPixels({ rgba: dark, width, height });
  assert.equal(assessment.classification, 'LOW_LIGHT');
  assert.equal(assessment.passed, false);
  assert.match(assessment.advisory, /manual/i);
});

test('Vector cosine ranking respects route filtering, flexibleRoute, and excludes completed/expired tickets', () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const query = [1, 0, 0, 0];

  const corpus = [
    {
      ticketCode: 'SB-LOCK-378',
      passengerLabel: 'A',
      routeCode: '378',
      flexibleRoute: false,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 0,
      expiresAt: future,
      redeemedBusCode: null,
      embedding: [0.98, 0.1, 0, 0],
    },
    {
      ticketCode: 'SB-FLEX-ANY',
      passengerLabel: 'B',
      routeCode: '500',
      flexibleRoute: true,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 0,
      expiresAt: future,
      redeemedBusCode: null,
      embedding: [0.99, 0.05, 0, 0],
    },
    {
      ticketCode: 'SB-OTHER-RT',
      passengerLabel: 'C',
      routeCode: '500',
      flexibleRoute: false,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 0,
      expiresAt: future,
      redeemedBusCode: null,
      embedding: [1, 0, 0, 0],
    },
    {
      ticketCode: 'SB-EXPIRED',
      passengerLabel: 'D',
      routeCode: '378',
      flexibleRoute: false,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 0,
      expiresAt: past,
      redeemedBusCode: null,
      embedding: [1, 0, 0, 0],
    },
    {
      ticketCode: 'SB-DONE',
      passengerLabel: 'E',
      routeCode: '378',
      flexibleRoute: false,
      status: 'completed',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 1,
      expiresAt: future,
      redeemedBusCode: 'DEMO-378-01',
      embedding: [1, 0, 0, 0],
    },
  ];

  const hits = rankVectorCandidates(query, corpus, { routeCodeFilter: '378', includeExpired: false, topK: 5 });
  assert.deepEqual(
    hits.map((h) => h.ticketCode),
    ['SB-FLEX-ANY', 'SB-LOCK-378'],
  );
  assert.ok(cosineSimilarity(query, [1, 0, 0, 0]) === 1);
});

test('Auto-boarding keeps liveness separate, retries on single failure, and guards ambiguous matches', () => {
  // 1) Single failed liveness -> LIVENESS_RETRY (never permanent reject)
  const retry = evaluateAutoBoardingDecision({
    topCandidate: {
      ticketCode: 'SB-TEST-1111',
      similarity: 0.91,
      distance: 0.25,
      eligible: true,
      eligibilityCode: 'VERIFIED',
      eligibilityMessage: 'Valid',
    },
    runnerUpSimilarity: 0.55,
    livenessPassed: false,
    livenessClassification: 'SUSPECT_SPOOF',
    livenessAttempt: 1,
  });
  assert.equal(retry.decision, 'LIVENESS_RETRY');
  assert.equal(retry.shouldRedeem, false);
  assert.equal(retry.ledColor, 'amber');

  // 2) Ambiguous close match -> AMBIGUOUS_MATCH
  const amb = evaluateAutoBoardingDecision({
    topCandidate: {
      ticketCode: 'SB-TEST-1111',
      similarity: 0.85,
      distance: 0.35,
      eligible: true,
      eligibilityCode: 'VERIFIED',
      eligibilityMessage: 'Valid',
    },
    runnerUpSimilarity: 0.83,
    livenessPassed: true,
    livenessClassification: 'LIVE',
  });
  assert.equal(amb.decision, 'AMBIGUOUS_MATCH');
  assert.equal(amb.shouldRedeem, false);

  // 3) Valid identity + liveness + eligibility -> AUTO_APPROVED + GREEN LED + double_chirp
  const ok = evaluateAutoBoardingDecision({
    topCandidate: {
      ticketCode: 'SB-TEST-1111',
      similarity: 0.91,
      distance: 0.25,
      eligible: true,
      eligibilityCode: 'VERIFIED',
      eligibilityMessage: 'Valid',
    },
    runnerUpSimilarity: 0.6,
    livenessPassed: true,
    livenessClassification: 'LIVE',
  });
  assert.equal(ok.decision, 'AUTO_APPROVED');
  assert.equal(ok.shouldRedeem, true);
  assert.equal(ok.esp32Command, 'GREEN_APPROVE');
  assert.equal(ok.buzzerPattern, 'double_chirp');

  // 4) Strong identity + live, but expired/already used ticket -> REJECTED + RED LED
  const rej = evaluateAutoBoardingDecision({
    topCandidate: {
      ticketCode: 'SB-USED-2222',
      similarity: 0.91,
      distance: 0.25,
      eligible: false,
      eligibilityCode: 'TICKET_ALREADY_USED',
      eligibilityMessage: 'Already redeemed on DEMO-378-02',
    },
    runnerUpSimilarity: 0.5,
    livenessPassed: true,
    livenessClassification: 'LIVE',
  });
  assert.equal(rej.decision, 'REJECTED');
  assert.equal(rej.shouldRedeem, false);
  assert.equal(rej.esp32Command, 'RED_REJECT');
  assert.equal(rej.buzzerPattern, 'long_tone');
});

test('evaluateTicketForBoarding allows flexibleRoute tickets on any bus and enforces boardingLimit', () => {
  const future = new Date(Date.now() + 3_600_000);
  const flexOk = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-FLEX-9',
      routeCode: '500',
      flexibleRoute: true,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 2,
      boardingCount: 0,
      expiresAt: future,
      redeemedBusCode: null,
    },
    busCode: 'DEMO-378-01',
    routeCode: '378',
  });
  assert.equal(flexOk.ok, true);

  const limitHit = evaluateTicketForBoarding({
    ticket: {
      ticketCode: 'SB-LIM-9',
      routeCode: '378',
      flexibleRoute: false,
      status: 'valid',
      usePolicy: 'single_boarding',
      boardingLimit: 1,
      boardingCount: 1,
      expiresAt: future,
      redeemedBusCode: null,
    },
    busCode: 'DEMO-378-01',
    routeCode: '378',
  });
  assert.equal(limitHit.ok, false);
  assert.equal(limitHit.code, 'TICKET_ALREADY_USED');
});
