export interface RouteStopPoint {
  stopId: number;
  stopCode: string;
  stopName: string;
  stopSequence: number;
}

export interface StopCountInput {
  stopId: number;
  boardingCount: number;
  alightingCount: number;
  uncertainCount: number;
}

export interface TicketForReconciliation {
  id: number;
  boardingStopId: number;
  destinationStopId: number;
  passengerQty: number;
  ticketType: string; // regular | group | pass | concession | zero_fare
  paymentMethod: string; // cash | upi
  status: string; // valid | pending_payment | cancelled | refunded
}

export interface SegmentReconciliationOutput {
  fromStopId: number;
  fromStopCode: string;
  fromStopName: string;
  toStopId: number;
  toStopCode: string;
  toStopName: string;
  segmentSeq: number;
  initialOccupancy: number;
  cameraOccupancy: number;
  ticketedOccupancy: number;
  cashTicketed: number;
  upiTicketed: number;
  passTicketed: number;
  pendingUpiCount: number;
  discrepancy: number;
  confidence: number;
  syncLagFlag: boolean;
  status: 'reconciled' | 'possible_discrepancy';
  severity: 'low' | 'medium' | 'high';
  explanation: string;
}

/**
 * Pure segment-based occupancy and reconciliation calculator.
 *
 * Rules:
 * - Only tickets with status === 'valid' contribute to ticketedOccupancy.
 * - Group tickets, passes, concession, and zero-fare valid tickets contribute their full passengerQty.
 * - Pending UPI, cancelled, and refunded tickets are excluded from valid ticketed occupancy.
 * - A ticket covers segment (seq -> seq+1) iff boardingSeq <= seq && seq < destinationSeq.
 * - Discrepancy = cameraOccupancy - ticketedOccupancy.
 * - Every alert is framed strictly as a POSSIBLE DISCREPANCY (never accusing a passenger).
 */
export function computeSegmentReconciliation(
  orderedStops: RouteStopPoint[],
  stopCounts: StopCountInput[],
  tickets: TicketForReconciliation[],
  options?: { initialOccupancy?: number; syncLagDetected?: boolean },
): SegmentReconciliationOutput[] {
  const sorted = [...orderedStops].sort((a, b) => a.stopSequence - b.stopSequence);
  if (sorted.length < 2) return [];

  const seqByStopId = new Map<number, number>();
  for (const s of sorted) seqByStopId.set(s.stopId, s.stopSequence);

  const countByStopId = new Map<number, { boarding: number; alighting: number; uncertain: number }>();
  for (const c of stopCounts) {
    const prev = countByStopId.get(c.stopId) ?? { boarding: 0, alighting: 0, uncertain: 0 };
    countByStopId.set(c.stopId, {
      boarding: prev.boarding + c.boardingCount,
      alighting: prev.alighting + c.alightingCount,
      uncertain: prev.uncertain + c.uncertainCount,
    });
  }

  let runningCameraOccupancy = options?.initialOccupancy ?? 0;
  let cumulativeUncertain = 0;
  const syncLagFlag = Boolean(options?.syncLagDetected);
  const results: SegmentReconciliationOutput[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const from = sorted[i];
    const to = sorted[i + 1];
    const stopDelta = countByStopId.get(from.stopId) ?? { boarding: 0, alighting: 0, uncertain: 0 };

    runningCameraOccupancy = Math.max(0, runningCameraOccupancy + stopDelta.boarding - stopDelta.alighting);
    cumulativeUncertain += stopDelta.uncertain;

    let ticketedOccupancy = 0;
    let cashTicketed = 0;
    let upiTicketed = 0;
    let passTicketed = 0;
    let pendingUpiCount = 0;

    for (const t of tickets) {
      const bSeq = seqByStopId.get(t.boardingStopId);
      const dSeq = seqByStopId.get(t.destinationStopId);
      if (bSeq === undefined || dSeq === undefined) continue;
      const coversSegment = bSeq <= from.stopSequence && from.stopSequence < dSeq;
      if (!coversSegment) continue;

      if (t.status === 'pending_payment' && t.paymentMethod === 'upi') {
        pendingUpiCount += t.passengerQty;
        continue;
      }
      if (t.status !== 'valid') continue;

      ticketedOccupancy += t.passengerQty;
      if (t.ticketType === 'pass' || t.ticketType === 'concession' || t.ticketType === 'zero_fare') {
        passTicketed += t.passengerQty;
      } else if (t.paymentMethod === 'upi') {
        upiTicketed += t.passengerQty;
      } else {
        cashTicketed += t.passengerQty;
      }
    }

    const discrepancy = runningCameraOccupancy - ticketedOccupancy;
    const confidenceBase = 0.92;
    const uncertaintyPenalty = Math.min(0.35, cumulativeUncertain * 0.06);
    const syncPenalty = syncLagFlag ? 0.12 : 0;
    const confidence = Number(Math.max(0.3, confidenceBase - uncertaintyPenalty - syncPenalty).toFixed(2));

    const isMismatch = discrepancy > 0;
    const severity: 'low' | 'medium' | 'high' =
      discrepancy >= 4 ? 'high' : discrepancy >= 2 ? 'medium' : 'low';

    const reasons: string[] = [];
    if (discrepancy > 0) {
      reasons.push(
        `Possible discrepancy: camera estimate (${runningCameraOccupancy}) exceeds valid ticketed occupancy (${ticketedOccupancy}) by ${discrepancy}.`,
      );
      if (pendingUpiCount > 0) {
        reasons.push(`${pendingUpiCount} UPI payment(s) are still pending confirmation on this segment.`);
      }
      if (syncLagFlag) {
        reasons.push('Delayed ETM transaction synchronization detected; verify before concluding.');
      }
      if (cumulativeUncertain > 0) {
        reasons.push(`${cumulativeUncertain} uncertain door crossing event(s) may affect camera count.`);
      }
      reasons.push('Requires authorized inspector verification — does not accuse any individual.');
    } else if (discrepancy < 0) {
      reasons.push(
        `Ticketed occupancy (${ticketedOccupancy}) exceeds camera estimate (${runningCameraOccupancy}); possible missed door crossing or advance ticket.`,
      );
    } else {
      reasons.push(`Segment reconciled: ${runningCameraOccupancy} camera-estimated vs ${ticketedOccupancy} valid ticketed.`);
    }

    results.push({
      fromStopId: from.stopId,
      fromStopCode: from.stopCode,
      fromStopName: from.stopName,
      toStopId: to.stopId,
      toStopCode: to.stopCode,
      toStopName: to.stopName,
      segmentSeq: from.stopSequence,
      initialOccupancy: options?.initialOccupancy ?? 0,
      cameraOccupancy: runningCameraOccupancy,
      ticketedOccupancy,
      cashTicketed,
      upiTicketed,
      passTicketed,
      pendingUpiCount,
      discrepancy,
      confidence,
      syncLagFlag,
      status: isMismatch ? 'possible_discrepancy' : 'reconciled',
      severity,
      explanation: reasons.join(' '),
    });
  }

  return results;
}
