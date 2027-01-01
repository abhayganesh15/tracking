import { useState } from 'react';
import { Check, Upload } from 'lucide-react';
import type { Bus, Stop, TransitRoute } from '../types.ts';
import { authFetch } from '../lib/firebase.ts';

interface Props {
  transactions: Array<{
    id: number;
    externalTxId: string;
    busId: number;
    sourceType: string;
    syncStatus: string;
    importedAt: string;
  }>;
  tickets: Array<{
    id: number;
    ticketCode: string;
    busId: number;
    boardingStopId: number;
    destinationStopId: number;
    passengerQty: number;
    fareAmount: string;
    ticketType: string;
    paymentMethod: string;
    status: string;
    issuedAt: string;
  }>;
  payments: Array<{
    id: number;
    paymentRef: string;
    method: string;
    amount: string;
    status: string;
    upiUtr: string | null;
    qrGeneratedAt: string | null;
    confirmedAt: string | null;
  }>;
  buses: Bus[];
  routes: TransitRoute[];
  stops: Stop[];
  canMutate: boolean;
  onChanged: () => void;
}

const SAMPLE_CSV = `external_tx_id,ticket_code,bus_code,route_code,boarding_stop_code,destination_stop_code,passenger_qty,fare_amount,ticket_type,payment_method,payment_status,upi_utr
ETM-CSV-2001,TKT-CSV-2001,BUS_001,RT_101,STOP_B,STOP_E,1,30.00,regular,upi,confirmed,UTR9988776611
ETM-CSV-2002,TKT-CSV-2002,BUS_001,RT_101,STOP_C,STOP_E,2,40.00,group,cash,confirmed,`;

export function EtmPaymentsPanel({
  transactions,
  tickets,
  payments,
  buses,
  routes,
  stops,
  canMutate,
  onChanged,
}: Props) {
  const stopMap = new Map(stops.map((s) => [s.id, s.stopCode]));
  const busMap = new Map(buses.map((b) => [b.id, b.busCode]));

  const [tab, setTab] = useState<'tickets' | 'payments' | 'transactions' | 'manual' | 'import'>('tickets');
  const [csvText, setCsvText] = useState(SAMPLE_CSV);
  const [jsonText, setJsonText] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Temporary conductor manual transaction form state
  const [mBusCode, setMBusCode] = useState(buses[0]?.busCode ?? 'BUS_001');
  const [mRouteCode, setMRouteCode] = useState(routes[0]?.routeCode ?? 'RT_101');
  const [mFrom, setMFrom] = useState(stops[0]?.stopCode ?? 'STOP_A');
  const [mTo, setMTo] = useState(stops[stops.length - 1]?.stopCode ?? 'STOP_E');
  const [mQty, setMQty] = useState(1);
  const [mFare, setMFare] = useState('25.00');
  const [mType, setMType] = useState<'regular' | 'group' | 'pass' | 'concession' | 'zero_fare'>('regular');
  const [mMethod, setMMethod] = useState<'cash' | 'upi'>('cash');
  const [mPayStatus, setMPayStatus] = useState<'confirmed' | 'pending'>('confirmed');
  const [mUtr, setMUtr] = useState('');

  async function submitManual(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setImportStatus(null);
    try {
      const ts = Date.now().toString().slice(-6);
      const res = await authFetch('/api/etm/import', {
        method: 'POST',
        body: JSON.stringify({
          format: 'manual',
          records: [
            {
              external_tx_id: `ETM-MAN-${ts}`,
              ticket_code: `TKT-MAN-${ts}`,
              bus_code: mBusCode,
              route_code: mRouteCode,
              boarding_stop_code: mFrom,
              destination_stop_code: mTo,
              passenger_qty: mQty,
              fare_amount: Number(mFare),
              ticket_type: mType,
              payment_method: mMethod,
              payment_status: mPayStatus,
              upi_utr: mUtr || undefined,
            },
          ],
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Failed to submit transaction');
      setImportStatus(`Recorded ${data.imported} ticket(s) and updated reconciliation.`);
      setMUtr('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit failed');
    } finally {
      setSubmitting(false);
    }
  }

  async function importCsv() {
    setSubmitting(true);
    setError(null);
    setImportStatus(null);
    try {
      const res = await authFetch('/api/etm/import', {
        method: 'POST',
        body: JSON.stringify({ format: 'csv', csvText }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'CSV import failed');
      setImportStatus(
        `CSV import complete: ${data.imported} imported, ${data.duplicates} duplicate(s) skipped${
          data.errors?.length ? `, ${data.errors.length} error(s)` : ''
        }.`,
      );
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'CSV import failed');
    } finally {
      setSubmitting(false);
    }
  }

  async function importJson() {
    setSubmitting(true);
    setError(null);
    setImportStatus(null);
    try {
      const parsed = JSON.parse(jsonText);
      const records = Array.isArray(parsed) ? parsed : [parsed];
      const res = await authFetch('/api/etm/import', {
        method: 'POST',
        body: JSON.stringify({ format: 'json', records }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'JSON import failed');
      setImportStatus(`JSON import complete: ${data.imported} imported, ${data.duplicates} duplicate(s) skipped.`);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid JSON format');
    } finally {
      setSubmitting(false);
    }
  }

  async function updatePaymentStatus(paymentId: number, status: 'confirmed' | 'failed' | 'refunded') {
    setError(null);
    try {
      const res = await authFetch(`/api/payments/${paymentId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          upiUtr: status === 'confirmed' ? `UTR-VER-${Date.now().toString().slice(-6)}` : undefined,
        }),
      });
      if (!res.ok) throw new Error('Failed to update payment status');
      setImportStatus(`Payment updated to ${status}; reconciliation recomputed.`);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    }
  }

  return (
    <div className="space-y-4">
      <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-xs text-amber-900">
        <strong>ETM Adapter Notice:</strong> Live hardware ETM API integration is pending vendor credentials. Sample records, CSV/JSON imports, and the temporary conductor entry interface below feed the exact PostgreSQL reconciliation pipeline. Generating a UPI QR code does not mark payment confirmed until separately verified.
      </div>

      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg w-fit">
        {(['tickets', 'payments', 'transactions', 'manual', 'import'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              tab === t ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {t === 'tickets'
              ? `Tickets (${tickets.length})`
              : t === 'payments'
                ? `Payments (${payments.length})`
                : t === 'transactions'
                  ? `ETM Sync (${transactions.length})`
                  : t === 'manual'
                    ? 'Conductor Entry'
                    : 'CSV / JSON Import'}
          </button>
        ))}
      </div>

      {error && <div className="px-4 py-2 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">{error}</div>}
      {importStatus && <div className="px-4 py-2 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800">{importStatus}</div>}

      {tab === 'tickets' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-2.5 font-medium">Ticket ID</th>
                <th className="px-4 py-2.5 font-medium">Bus</th>
                <th className="px-4 py-2.5 font-medium">Segment</th>
                <th className="px-4 py-2.5 font-medium">Type</th>
                <th className="px-4 py-2.5 font-medium text-right">Qty</th>
                <th className="px-4 py-2.5 font-medium text-right">Fare (INR)</th>
                <th className="px-4 py-2.5 font-medium">Method</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {tickets.map((t) => (
                <tr key={t.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-mono text-slate-900">{t.ticketCode}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-600">{busMap.get(t.busId) ?? t.busId}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-700">
                    {stopMap.get(t.boardingStopId)} → {stopMap.get(t.destinationStopId)}
                  </td>
                  <td className="px-4 py-2.5 capitalize text-slate-700">{t.ticketType.replace('_', ' ')}</td>
                  <td className="px-4 py-2.5 font-mono tabular-nums text-right">{t.passengerQty}</td>
                  <td className="px-4 py-2.5 font-mono tabular-nums text-right">{Number(t.fareAmount).toFixed(2)}</td>
                  <td className="px-4 py-2.5 uppercase font-mono text-slate-700">{t.paymentMethod}</td>
                  <td className="px-4 py-2.5 font-medium">
                    <span
                      className={
                        t.status === 'valid'
                          ? 'text-emerald-700'
                          : t.status === 'pending_payment'
                            ? 'text-amber-700'
                            : 'text-red-700'
                      }
                    >
                      {t.status.replace('_', ' ')}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'payments' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-2.5 font-medium">Payment Ref</th>
                <th className="px-4 py-2.5 font-medium">Method</th>
                <th className="px-4 py-2.5 font-medium text-right">Amount (INR)</th>
                <th className="px-4 py-2.5 font-medium">UPI UTR</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Reconcile Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {payments.map((p) => (
                <tr key={p.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-mono text-slate-900">{p.paymentRef}</td>
                  <td className="px-4 py-2.5 uppercase font-mono text-slate-700">{p.method}</td>
                  <td className="px-4 py-2.5 font-mono tabular-nums text-right">{Number(p.amount).toFixed(2)}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-600">{p.upiUtr ?? '—'}</td>
                  <td className="px-4 py-2.5 font-medium">
                    <span
                      className={
                        p.status === 'confirmed'
                          ? 'text-emerald-700'
                          : p.status === 'pending'
                            ? 'text-amber-700'
                            : 'text-red-700'
                      }
                    >
                      {p.status}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">
                    {canMutate && p.status === 'pending' ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void updatePaymentStatus(p.id, 'confirmed')}
                          className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-600 text-white rounded hover:bg-emerald-700"
                        >
                          <Check className="w-3 h-3" /> Confirm Paid
                        </button>
                        <button
                          type="button"
                          onClick={() => void updatePaymentStatus(p.id, 'failed')}
                          className="px-2 py-1 border border-slate-300 text-slate-700 rounded hover:bg-slate-50"
                        >
                          Mark Failed
                        </button>
                      </div>
                    ) : canMutate && p.status === 'confirmed' ? (
                      <button
                        type="button"
                        onClick={() => void updatePaymentStatus(p.id, 'refunded')}
                        className="px-2 py-1 border border-slate-300 text-slate-600 rounded hover:bg-slate-50"
                      >
                        Refund
                      </button>
                    ) : (
                      <span className="text-slate-400">No pending action</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'transactions' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-2.5 font-medium">Transaction ID</th>
                <th className="px-4 py-2.5 font-medium">Bus</th>
                <th className="px-4 py-2.5 font-medium">Source Adapter</th>
                <th className="px-4 py-2.5 font-medium">Sync Status</th>
                <th className="px-4 py-2.5 font-medium">Imported At</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {transactions.map((tx) => (
                <tr key={tx.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-mono text-slate-900">{tx.externalTxId}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-600">{busMap.get(tx.busId) ?? tx.busId}</td>
                  <td className="px-4 py-2.5 text-slate-700">{tx.sourceType}</td>
                  <td className="px-4 py-2.5 font-medium text-emerald-700">{tx.syncStatus}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-500">
                    {new Date(tx.importedAt).toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'manual' && (
        <form onSubmit={(e) => void submitManual(e)} className="bg-white border border-slate-200 rounded-lg p-5 space-y-4 max-w-2xl">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Temporary Conductor Transaction Interface</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              For testing and interim operation until the hardware ETM API is connected.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600">Bus</span>
              <select value={mBusCode} onChange={(e) => setMBusCode(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                {buses.map((b) => <option key={b.id} value={b.busCode}>{b.busCode} ({b.registrationNo})</option>)}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Route</span>
              <select value={mRouteCode} onChange={(e) => setMRouteCode(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                {routes.map((r) => <option key={r.id} value={r.routeCode}>{r.routeCode} · {r.name}</option>)}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Boarding Stop</span>
              <select value={mFrom} onChange={(e) => setMFrom(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                {stops.map((s) => <option key={s.id} value={s.stopCode}>{s.stopCode} · {s.name}</option>)}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Destination Stop</span>
              <select value={mTo} onChange={(e) => setMTo(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                {stops.map((s) => <option key={s.id} value={s.stopCode}>{s.stopCode} · {s.name}</option>)}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Passenger Quantity</span>
              <input type="number" min={1} max={15} value={mQty} onChange={(e) => setMQty(Number(e.target.value))} className="w-full border border-slate-300 rounded px-2.5 py-2" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Fare Amount (INR)</span>
              <input type="number" step="0.5" min={0} value={mFare} onChange={(e) => setMFare(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-2" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Ticket Type</span>
              <select value={mType} onChange={(e) => setMType(e.target.value as typeof mType)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                <option value="regular">Regular</option>
                <option value="group">Group Ticket</option>
                <option value="pass">Monthly Pass</option>
                <option value="concession">Concession</option>
                <option value="zero_fare">Zero-fare</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Payment Method</span>
              <select value={mMethod} onChange={(e) => setMMethod(e.target.value as typeof mMethod)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                <option value="cash">Cash</option>
                <option value="upi">UPI QR</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">Payment Confirmation</span>
              <select value={mPayStatus} onChange={(e) => setMPayStatus(e.target.value as typeof mPayStatus)} className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white">
                <option value="confirmed">Confirmed Paid</option>
                <option value="pending">Pending (QR generated, unpaid)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">UPI UTR (optional)</span>
              <input type="text" value={mUtr} onChange={(e) => setMUtr(e.target.value)} placeholder="UTR..." className="w-full border border-slate-300 rounded px-2.5 py-2" />
            </label>
          </div>
          <button
            type="submit"
            disabled={!canMutate || submitting}
            className="px-4 py-2 text-xs font-medium bg-[#0F3D5E] text-white rounded-md hover:bg-[#0B2D46] disabled:opacity-50"
          >
            {submitting ? 'Recording...' : canMutate ? 'Record Ticket Transaction' : 'Requires Conductor or Admin role'}
          </button>
        </form>
      )}

      {tab === 'import' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Import ETM CSV</h3>
            <textarea
              rows={6}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              className="w-full font-mono text-xs border border-slate-300 rounded p-2.5 bg-slate-50"
            />
            <button
              type="button"
              disabled={!canMutate || submitting}
              onClick={() => void importCsv()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#0F3D5E] text-white rounded-md hover:bg-[#0B2D46] disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" /> Import CSV Batch
            </button>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Import ETM JSON</h3>
            <textarea
              rows={6}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              placeholder='[{"external_tx_id":"ETM-J-1","ticket_code":"TKT-J-1","bus_code":"BUS_001","route_code":"RT_101","boarding_stop_code":"STOP_A","destination_stop_code":"STOP_C","passenger_qty":1,"fare_amount":25,"payment_method":"upi","payment_status":"confirmed"}]'
              className="w-full font-mono text-xs border border-slate-300 rounded p-2.5 bg-slate-50"
            />
            <button
              type="button"
              disabled={!canMutate || submitting || !jsonText.trim()}
              onClick={() => void importJson()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" /> Import JSON Batch
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
