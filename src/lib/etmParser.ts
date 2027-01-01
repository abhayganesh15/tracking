export interface ParsedEtmRow {
  externalTxId: string;
  ticketCode: string;
  busCode: string;
  routeCode: string;
  boardingStopCode: string;
  destinationStopCode: string;
  passengerQty: number;
  fareAmount: number;
  ticketType: 'regular' | 'group' | 'pass' | 'concession' | 'zero_fare';
  paymentMethod: 'cash' | 'upi';
  paymentStatus: 'confirmed' | 'pending' | 'failed' | 'duplicate' | 'refunded';
  upiUtr?: string;
  issuedAt?: string;
}

const VALID_TICKET_TYPES = new Set(['regular', 'group', 'pass', 'concession', 'zero_fare']);
const VALID_METHODS = new Set(['cash', 'upi']);
const VALID_PAYMENT_STATUSES = new Set(['confirmed', 'pending', 'failed', 'duplicate', 'refunded']);

export function normalizeEtmRow(raw: Record<string, unknown>, index: number): ParsedEtmRow {
  const str = (k: string, fallback = '') => {
    const val = raw[k];
    return typeof val === 'string' ? val.trim() : val !== undefined && val !== null ? String(val).trim() : fallback;
  };
  const num = (k: string, fallback = 0) => {
    const v = Number(raw[k]);
    return Number.isFinite(v) ? v : fallback;
  };

  const externalTxId = str('external_tx_id') || str('externalTxId') || `TX-IMP-${Date.now()}-${index}`;
  const ticketCode = str('ticket_code') || str('ticketCode') || `TKT-${Date.now()}-${index}`;
  const busCode = str('bus_code') || str('busCode') || 'BUS_001';
  const routeCode = str('route_code') || str('routeCode') || 'RT_101';
  const boardingStopCode = str('boarding_stop_code') || str('boardingStopCode') || 'STOP_A';
  const destinationStopCode = str('destination_stop_code') || str('destinationStopCode') || 'STOP_D';

  const passengerQty = Math.max(1, Math.round(num('passenger_qty', num('passengerQty', 1))));
  const fareAmount = Math.max(0, Number(num('fare_amount', num('fareAmount', 0)).toFixed(2)));

  const rawType = (str('ticket_type') || str('ticketType') || (passengerQty > 1 ? 'group' : 'regular')).toLowerCase();
  const ticketType = (VALID_TICKET_TYPES.has(rawType) ? rawType : 'regular') as ParsedEtmRow['ticketType'];

  const rawMethod = (str('payment_method') || str('paymentMethod') || 'cash').toLowerCase();
  const paymentMethod = (VALID_METHODS.has(rawMethod) ? rawMethod : 'cash') as ParsedEtmRow['paymentMethod'];

  const rawStatus = (str('payment_status') || str('paymentStatus') || 'confirmed').toLowerCase();
  const paymentStatus = (VALID_PAYMENT_STATUSES.has(rawStatus) ? rawStatus : 'confirmed') as ParsedEtmRow['paymentStatus'];

  const upiUtr = str('upi_utr') || str('upiUtr') || undefined;
  const issuedAt = str('issued_at') || str('issuedAt') || undefined;

  return {
    externalTxId,
    ticketCode,
    busCode,
    routeCode,
    boardingStopCode,
    destinationStopCode,
    passengerQty,
    fareAmount,
    ticketType,
    paymentMethod,
    paymentStatus,
    upiUtr,
    issuedAt,
  };
}

export function parseEtmCsv(csvText: string): ParsedEtmRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitLine(lines[0]);
  const rows: ParsedEtmRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = splitLine(lines[i]);
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = vals[idx] ?? '';
    });
    rows.push(normalizeEtmRow(obj, i));
  }
  return rows;
}
