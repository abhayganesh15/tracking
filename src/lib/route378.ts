/**
 * Integrated BMTC Route 378 helper ported directly from the uploaded `route378_43c9ec7a.js`.
 * Preserves all 16 stops, OSRM driving-road geometry fetching with local caching,
 * distance/projection math, and approximate ETA calculation.
 *
 * NOTE: OSRM public demo routers are for educational/non-commercial testing only.
 * Road alignment is an approximation, not an official BMTC stop-by-stop trace.
 */

export interface Route378Stop {
  name: string;
  lat: number;
  lng: number;
}

export interface RoadSegment {
  points: Array<[number, number]>;
  cum: number[];
  length: number;
}

export interface RoadRoute {
  segments: RoadSegment[];
  total: number;
  source: string;
}

export const ROUTE_378_STOPS: Route378Stop[] = [
  { name: 'Kengeri TTMC', lat: 12.91371, lng: 77.48704 },
  { name: 'BGS Health City', lat: 12.90702, lng: 77.49922 },
  { name: 'Uttarahalli', lat: 12.90657, lng: 77.54392 },
  { name: 'Vasanthapura', lat: 12.89634, lng: 77.55242 },
  { name: 'Konanakunte Cross', lat: 12.89018, lng: 77.56415 },
  { name: 'Konanakunte', lat: 12.88545, lng: 77.56683 },
  { name: 'Jambu Savari Dinne', lat: 12.86568, lng: 77.58104 },
  { name: 'Gottigere (approx.)', lat: 12.85653, lng: 77.58772 },
  { name: 'T John College', lat: 12.84934, lng: 77.58825 },
  { name: 'CK Palya Cross', lat: 12.84053, lng: 77.59357 },
  { name: 'Hommadevanahalli', lat: 12.84444, lng: 77.59802 },
  { name: 'Bettadasanapura', lat: 12.84159, lng: 77.63186 },
  { name: 'Thogur Cross', lat: 12.84343, lng: 77.64421 },
  { name: 'Neeladri Nagar', lat: 12.84156, lng: 77.64791 },
  { name: 'Wipro Gate', lat: 12.83851, lng: 77.65861 },
  { name: 'Electronic City Bus Station', lat: 12.85057, lng: 77.6617 },
];

export const ROUTE_378_CAPACITY = 50;

export function fareForStages(stageDelta: number): number {
  const d = Math.max(1, Math.abs(Math.round(stageDelta)));
  return 5 + 3 * d;
}

const CACHE_KEY = 'BMTC378_OSRM_ROADS_v3';
const OSRM_SERVICES = [
  'https://router.project-osrm.org/route/v1/driving/',
  'https://routing.openstreetmap.de/routed-car/route/v1/driving/',
];
const TO_RAD = Math.PI / 180;

export function geoDistanceMeters(a: [number, number], b: [number, number]): number {
  const dl = (b[0] - a[0]) * TO_RAD;
  const dLng = (b[1] - a[1]) * TO_RAD;
  const h =
    Math.sin(dl / 2) ** 2 +
    Math.cos(a[0] * TO_RAD) * Math.cos(b[0] * TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function validPoint(p: unknown): p is [number, number] {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    p.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    Math.abs(p[0]) <= 90 &&
    Math.abs(p[1]) <= 180
  );
}

function makeSegment(points: Array<[number, number]>): RoadSegment {
  if (!Array.isArray(points) || points.length < 2 || points.some((p) => !validPoint(p))) {
    throw new Error('Invalid road path segment.');
  }
  const cum = [0];
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += geoDistanceMeters(points[i - 1], points[i]);
    cum.push(length);
  }
  return { points, cum, length };
}

function decodePacked(raw: { segments?: Array<Array<[number, number]>> }): RoadRoute {
  if (!raw || !Array.isArray(raw.segments) || raw.segments.length !== ROUTE_378_STOPS.length - 1) {
    throw new Error('Incomplete road route geometry.');
  }
  const segments = raw.segments.map(makeSegment);
  const total = segments.reduce((s, g) => s + g.length, 0);
  return { segments, total, source: 'OpenStreetMap / OSRM driving-road routing' };
}

/** Fallback straight-line polyline segments when OSRM demo servers are unreachable */
export function buildStraightFallbackRoad(): RoadRoute {
  const segments: RoadSegment[] = [];
  for (let i = 0; i < ROUTE_378_STOPS.length - 1; i++) {
    const a = ROUTE_378_STOPS[i];
    const b = ROUTE_378_STOPS[i + 1];
    segments.push(makeSegment([[a.lat, a.lng], [b.lat, b.lng]]));
  }
  const total = segments.reduce((s, g) => s + g.length, 0);
  return { segments, total, source: 'Straight-line stop fallback (OSRM offline)' };
}

let pendingRoad: Promise<RoadRoute> | null = null;

export async function loadRoute378Road(): Promise<RoadRoute> {
  if (pendingRoad) return pendingRoad;
  pendingRoad = (async () => {
    try {
      const cached = localStorage.getItem(CACHE_KEY);
      if (cached) {
        return decodePacked(JSON.parse(cached));
      }
    } catch {
      try {
        localStorage.removeItem(CACHE_KEY);
      } catch {
        // ignore storage error
      }
    }

    const waypoints = ROUTE_378_STOPS.map((s) => `${s.lng},${s.lat}`).join(';');
    for (const service of OSRM_SERVICES) {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 12000);
      try {
        const url = `${service}${waypoints}?overview=false&steps=true&geometries=geojson`;
        const res = await fetch(url, { signal: ctrl.signal, mode: 'cors' });
        if (!res.ok) continue;
        const data = await res.json();
        if (data?.code !== 'Ok' || !data?.routes?.[0]?.legs || data.routes[0].legs.length !== ROUTE_378_STOPS.length - 1) {
          continue;
        }
        const pointsByLeg: Array<Array<[number, number]>> = data.routes[0].legs.map(
          (leg: { steps?: Array<{ geometry?: { coordinates?: Array<[number, number]> } }> }) => {
            const pts: Array<[number, number]> = [];
            for (const step of leg.steps ?? []) {
              for (const xy of step.geometry?.coordinates ?? []) {
                if (!Array.isArray(xy) || xy.length < 2) continue;
                const p: [number, number] = [Number(xy[1].toFixed(6)), Number(xy[0].toFixed(6))];
                if (!pts.length || geoDistanceMeters(pts[pts.length - 1], p) > 0.15) pts.push(p);
              }
            }
            return pts;
          },
        );
        const packed = { segments: pointsByLeg };
        const decoded = decodePacked(packed);
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify(packed));
        } catch {
          // quota exceeded
        }
        return decoded;
      } catch {
        // try next service or fallback
      } finally {
        window.clearTimeout(timer);
      }
    }
    return buildStraightFallbackRoad();
  })().catch(() => {
    pendingRoad = null;
    return buildStraightFallbackRoad();
  });
  return pendingRoad;
}

export function positionAtDistance(segment: RoadSegment, metres: number): [number, number] {
  const d = Math.max(0, Math.min(segment.length, Number(metres) || 0));
  if (d === 0) return [segment.points[0][0], segment.points[0][1]];
  const a = segment.cum;
  let lo = 0;
  let hi = a.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < d) lo = mid;
    else hi = mid;
  }
  const denom = a[hi] - a[lo];
  const f = denom > 0 ? (d - a[lo]) / denom : 0;
  return [
    segment.points[lo][0] + (segment.points[hi][0] - segment.points[lo][0]) * f,
    segment.points[lo][1] + (segment.points[hi][1] - segment.points[lo][1]) * f,
  ];
}

export function etaText(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  if (seconds <= 5) return 'arriving';
  if (seconds < 60) return `~${Math.ceil(seconds / 5) * 5} sec`;
  return `~${Math.ceil(seconds / 60)} min`;
}

export function crowdLevelForOnboard(onboard: number, capacity = ROUTE_378_CAPACITY): {
  label: string;
  tone: 'empty' | 'moderate' | 'crowded' | 'full';
} {
  const n = Math.max(0, Math.round(onboard));
  if (n === 0) return { label: 'Empty', tone: 'empty' };
  if (n <= Math.floor(capacity * 0.3)) return { label: 'Mostly empty', tone: 'empty' };
  if (n < Math.floor(capacity * 0.7)) return { label: 'Moderate', tone: 'moderate' };
  if (n < capacity) return { label: 'Crowded', tone: 'crowded' };
  return { label: 'Full', tone: 'full' };
}

export function nearestStopIndex(lat: number, lng: number): { index: number; distanceM: number } {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ROUTE_378_STOPS.length; i++) {
    const d = geoDistanceMeters([lat, lng], [ROUTE_378_STOPS[i].lat, ROUTE_378_STOPS[i].lng]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return { index: bestIdx, distanceM: Math.round(bestDist) };
}
