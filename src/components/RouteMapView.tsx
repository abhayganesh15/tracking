import { useMemo } from 'react';
import type { Bus, TransitRoute } from '../types.ts';

interface Props {
  route: TransitRoute | undefined;
  bus: Bus | undefined;
  onSimulateMove: (lat: number, lng: number, speedKmh: number) => void;
  simulating: boolean;
}

export function RouteMapView({ route, bus, onSimulateMove, simulating }: Props) {
  const projected = useMemo(() => {
    const stops = route?.stops ?? [];
    if (stops.length === 0) return { points: [], busPos: null };

    const lats = stops.map((s) => s.latitude);
    const lngs = stops.map((s) => s.longitude);
    const minLat = Math.min(...lats) - 0.006;
    const maxLat = Math.max(...lats) + 0.006;
    const minLng = Math.min(...lngs) - 0.008;
    const maxLng = Math.max(...lngs) + 0.008;

    const project = (lat: number, lng: number) => {
      const x = 60 + ((lng - minLng) / Math.max(0.0001, maxLng - minLng)) * 680;
      const y = 260 - ((lat - minLat) / Math.max(0.0001, maxLat - minLat)) * 200;
      return { x, y };
    };

    const points = stops.map((s) => ({ ...s, ...project(s.latitude, s.longitude) }));
    const busPos =
      bus && bus.currentLat !== null && bus.currentLng !== null
        ? project(bus.currentLat, bus.currentLng)
        : points[0];

    return { points, busPos };
  }, [route, bus]);

  if (!route || projected.points.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-6 text-sm text-slate-500">
        No route stop coordinates configured yet.
      </div>
    );
  }

  const polyline = projected.points.map((p) => `${p.x},${p.y}`).join(' ');

  function advanceToStop(idx: number) {
    const target = projected.points[idx];
    if (!target) return;
    onSimulateMove(target.latitude, target.longitude, 24);
  }

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            Route Schematic · {route.routeCode} ({route.name})
          </h3>
          <p className="text-xs text-slate-500">
            GPS source:{' '}
            <strong className={bus?.gpsMode === 'live' ? 'text-emerald-700' : 'text-amber-700'}>
              {bus?.gpsMode === 'live' ? 'Live GPS' : 'Simulated GPS (Development)'}
            </strong>
            {bus?.currentLat != null && bus?.currentLng != null && (
              <>
                {' '}· {bus.currentLat.toFixed(4)}, {bus.currentLng.toFixed(4)}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {projected.points.map((pt, idx) => (
            <button
              key={pt.stopId}
              type="button"
              disabled={simulating}
              onClick={() => advanceToStop(idx)}
              className={`px-2 py-1 text-xs rounded border transition-colors whitespace-nowrap ${
                bus?.currentStopId === pt.stopId
                  ? 'bg-[#0F3D5E] text-white border-[#0F3D5E]'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              {pt.stopCode}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-slate-50 p-3">
        <svg viewBox="0 0 800 310" className="w-full h-auto max-h-80">
          {/* Subtle coordinate grid */}
          {[60, 120, 180, 240].map((y) => (
            <line key={y} x1="40" y1={y} x2="760" y2={y} stroke="#e2e8f0" strokeWidth="1" />
          ))}
          {[120, 280, 440, 600, 740].map((x) => (
            <line key={x} x1={x} y1="30" x2={x} y2="280" stroke="#e2e8f0" strokeWidth="1" />
          ))}

          {/* Route polyline */}
          <polyline
            fill="none"
            stroke="#0F3D5E"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polyline}
          />

          {/* Stop geofences and nodes */}
          {projected.points.map((p) => {
            const isCurrent = bus?.currentStopId === p.stopId;
            return (
              <g key={p.stopId}>
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isCurrent ? 22 : 16}
                  fill={isCurrent ? 'rgba(15,61,94,0.14)' : 'rgba(100,116,139,0.08)'}
                  stroke={isCurrent ? '#0F3D5E' : '#94a3b8'}
                  strokeDasharray="4 3"
                  strokeWidth="1.2"
                />
                <circle
                  cx={p.x}
                  cy={p.y}
                  r="6"
                  fill={isCurrent ? '#0F3D5E' : '#ffffff'}
                  stroke="#0F3D5E"
                  strokeWidth="2.5"
                />
                <text
                  x={p.x}
                  y={p.y - 24}
                  textAnchor="middle"
                  className="fill-slate-900 font-semibold"
                  style={{ fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }}
                >
                  {p.stopCode}
                </text>
                <text
                  x={p.x}
                  y={p.y + 32}
                  textAnchor="middle"
                  className="fill-slate-600"
                  style={{ fontSize: 10, fontFamily: 'DM Sans, sans-serif' }}
                >
                  {p.stopName.length > 20 ? `${p.stopName.slice(0, 18)}...` : p.stopName}
                </text>
              </g>
            );
          })}

          {/* Active bus position */}
          {projected.busPos && (
            <g transform={`translate(${projected.busPos.x}, ${projected.busPos.y})`}>
              <rect x="-14" y="-14" width="28" height="28" rx="6" fill="#d97706" stroke="#ffffff" strokeWidth="2.5" />
              <text
                x="0"
                y="4"
                textAnchor="middle"
                fill="#ffffff"
                style={{ fontSize: 10, fontWeight: 700, fontFamily: 'JetBrains Mono, monospace' }}
              >
                B1
              </text>
            </g>
          )}
        </svg>
      </div>
    </div>
  );
}
