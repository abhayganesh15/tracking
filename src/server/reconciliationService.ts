import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  alerts,
  buses,
  etmTransactions,
  passengerCounts,
  reconciliationResults,
  routeStops,
  segmentOccupancy,
  stops,
  tickets,
} from '../db/schema.ts';
import { computeSegmentReconciliation } from '../lib/reconciliationEngine.ts';

export async function recomputeReconciliationForBus(busId: number) {
  const [bus] = await db.select().from(buses).where(eq(buses.id, busId));
  if (!bus || !bus.routeId) {
    return { segments: [], createdAlerts: [] };
  }
  const routeId = bus.routeId;

  const stopRows = await db
    .select({
      stopId: routeStops.stopId,
      stopSequence: routeStops.stopSequence,
      stopCode: stops.stopCode,
      stopName: stops.name,
    })
    .from(routeStops)
    .innerJoin(stops, eq(routeStops.stopId, stops.id))
    .where(eq(routeStops.routeId, routeId));

  if (stopRows.length < 2) {
    return { segments: [], createdAlerts: [] };
  }

  const countRows = await db
    .select({
      stopId: passengerCounts.stopId,
      boardingCount: passengerCounts.boardingCount,
      alightingCount: passengerCounts.alightingCount,
      uncertainCount: passengerCounts.uncertainCount,
    })
    .from(passengerCounts)
    .where(and(eq(passengerCounts.busId, busId), eq(passengerCounts.routeId, routeId)));

  const ticketRows = await db
    .select({
      id: tickets.id,
      boardingStopId: tickets.boardingStopId,
      destinationStopId: tickets.destinationStopId,
      passengerQty: tickets.passengerQty,
      ticketType: tickets.ticketType,
      paymentMethod: tickets.paymentMethod,
      status: tickets.status,
    })
    .from(tickets)
    .where(and(eq(tickets.busId, busId), eq(tickets.routeId, routeId)));

  const txRows = await db
    .select({ syncStatus: etmTransactions.syncStatus })
    .from(etmTransactions)
    .where(eq(etmTransactions.busId, busId));

  const syncLagDetected = txRows.some((t) => t.syncStatus === 'delayed' || t.syncStatus === 'failed');

  const computed = computeSegmentReconciliation(
    stopRows,
    countRows
      .filter((c): c is typeof c & { stopId: number } => c.stopId !== null)
      .map((c) => ({
        stopId: c.stopId,
        boardingCount: c.boardingCount,
        alightingCount: c.alightingCount,
        uncertainCount: c.uncertainCount,
      })),
    ticketRows,
    {
      initialOccupancy: bus.initialOccupancy,
      syncLagDetected,
    },
  );

  // Replace current segment_occupancy snapshot for this bus & route
  await db
    .delete(segmentOccupancy)
    .where(and(eq(segmentOccupancy.busId, busId), eq(segmentOccupancy.routeId, routeId)));

  if (computed.length > 0) {
    await db.insert(segmentOccupancy).values(
      computed.map((s) => ({
        busId,
        routeId,
        fromStopId: s.fromStopId,
        toStopId: s.toStopId,
        segmentSeq: s.segmentSeq,
        initialOccupancy: s.initialOccupancy,
        cameraOccupancy: s.cameraOccupancy,
        ticketedOccupancy: s.ticketedOccupancy,
        cashTicketed: s.cashTicketed,
        upiTicketed: s.upiTicketed,
        passTicketed: s.passTicketed,
        pendingUpiCount: s.pendingUpiCount,
      })),
    );
  }

  // Replace open reconciliation rows and insert fresh ones
  await db
    .delete(reconciliationResults)
    .where(and(eq(reconciliationResults.busId, busId), eq(reconciliationResults.routeId, routeId)));

  const createdAlerts = [];
  for (const seg of computed) {
    const [rec] = await db
      .insert(reconciliationResults)
      .values({
        busId,
        routeId,
        fromStopId: seg.fromStopId,
        toStopId: seg.toStopId,
        cameraOccupancy: seg.cameraOccupancy,
        ticketedOccupancy: seg.ticketedOccupancy,
        discrepancy: seg.discrepancy,
        confidence: seg.confidence,
        explanation: seg.explanation,
        syncLagFlag: seg.syncLagFlag,
        status: seg.status,
      })
      .returning();

    if (seg.status === 'possible_discrepancy') {
      const incidentCode = `INC-${bus.busCode}-${seg.fromStopCode}-${seg.toStopCode}`;
      const existing = await db
        .select()
        .from(alerts)
        .where(eq(alerts.incidentCode, incidentCode));

      if (existing[0]) {
        const [updated] = await db
          .update(alerts)
          .set({
            reconciliationId: rec.id,
            estimatedOccupancy: seg.cameraOccupancy,
            ticketedOccupancy: seg.ticketedOccupancy,
            discrepancy: seg.discrepancy,
            confidence: seg.confidence,
            severity: seg.severity,
            explanation: seg.explanation,
          })
          .where(eq(alerts.id, existing[0].id))
          .returning();
        createdAlerts.push(updated);
      } else {
        const [inserted] = await db
          .insert(alerts)
          .values({
            incidentCode,
            busId,
            routeId,
            stopId: seg.fromStopId,
            reconciliationId: rec.id,
            alertType: seg.pendingUpiCount > 0 ? 'upi_pending' : 'occupancy_mismatch',
            severity: seg.severity,
            estimatedOccupancy: seg.cameraOccupancy,
            ticketedOccupancy: seg.ticketedOccupancy,
            discrepancy: seg.discrepancy,
            confidence: seg.confidence,
            label: 'POSSIBLE DISCREPANCY',
            explanation: seg.explanation,
            verificationStatus: 'pending',
          })
          .returning();
        createdAlerts.push(inserted);
      }
    }
  }

  return { segments: computed, createdAlerts };
}
