export interface GeofenceStop {
  id: number;
  stopCode: string;
  name: string;
  latitude: number;
  longitude: number;
  geofenceRadiusM: number;
}

/** Haversine great-circle distance in meters */
export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function detectStopByGeofence(
  lat: number,
  lng: number,
  stops: GeofenceStop[],
): { stop: GeofenceStop; distanceM: number } | null {
  let best: { stop: GeofenceStop; distanceM: number } | null = null;
  for (const s of stops) {
    const d = distanceMeters(lat, lng, s.latitude, s.longitude);
    if (d <= s.geofenceRadiusM && (!best || d < best.distanceM)) {
      best = { stop: s, distanceM: Math.round(d) };
    }
  }
  return best;
}
