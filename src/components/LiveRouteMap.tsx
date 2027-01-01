import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Crosshair, Navigation } from 'lucide-react';
import {
  ROUTE_378_STOPS,
  buildStraightFallbackRoad,
  loadRoute378Road,
  type RoadRoute,
} from '../lib/route378.ts';

interface LiveRouteMapProps {
  busLat: number;
  busLng: number;
  busCode?: string;
  gpsMode?: string;
  onboardCount?: number;
  capacity?: number;
  crowdLevel?: string;
  highlightSourceIndex?: number | null;
  highlightDestIndex?: number | null;
  heightClass?: string;
  onRoadLoaded?: (road: RoadRoute) => void;
}

/**
 * Shared Leaflet + OpenStreetMap map for BMTC Route 378 (Kengeri TTMC -> Electronic City).
 * Uses divIcon / circleMarker exclusively so Vite production builds never hit broken PNG icon URLs.
 */
export function LiveRouteMap({
  busLat,
  busLng,
  busCode = 'DEMO-378-01',
  gpsMode = 'simulated',
  onboardCount = 0,
  capacity = 50,
  crowdLevel,
  highlightSourceIndex = null,
  highlightDestIndex = null,
  heightClass = 'h-72 sm:h-80',
  onRoadLoaded,
}: LiveRouteMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const busMarkerRef = useRef<L.Marker | null>(null);
  const roadLayerRef = useRef<L.Polyline | null>(null);
  const stopsLayerRef = useRef<L.LayerGroup | null>(null);

  const [followBus, setFollowBus] = useState(true);
  const [roadSource, setRoadSource] = useState<string>('Loading road geometry…');
  const followRef = useRef(followBus);
  followRef.current = followBus;

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [busLat, busLng],
      zoom: 12,
      zoomControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    const stopsGroup = L.layerGroup().addTo(map);
    stopsLayerRef.current = stopsGroup;

    // Stop auto-follow if the user drags manually
    map.on('dragstart', () => setFollowBus(false));

    // Initial straight-line fallback immediately while OSRM fetches
    const fallback = buildStraightFallbackRoad();
    const initialCoords = fallback.segments.flatMap((seg, i) => (i === 0 ? seg.points : seg.points.slice(1)));
    roadLayerRef.current = L.polyline(initialCoords, {
      color: '#0F3D5E',
      weight: 4,
      opacity: 0.55,
      dashArray: '6 6',
    }).addTo(map);

    // Bus marker using inline SVG divIcon
    const busIcon = L.divIcon({
      className: 'smartbus-live-marker',
      html: `<div style="width:30px;height:30px;border-radius:9999px;background:#0F3D5E;border:3px solid #ffffff;box-shadow:0 3px 10px rgba(15,61,94,0.45);display:flex;align-items:center;justify-content:center;color:#ffffff;font-family:system-ui,sans-serif;font-weight:700;font-size:10px;letter-spacing:-0.02em;">378</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15],
    });
    busMarkerRef.current = L.marker([busLat, busLng], { icon: busIcon, zIndexOffset: 1000 })
      .addTo(map)
      .bindTooltip(`${busCode} (${gpsMode})`, { direction: 'top', offset: [0, -16] });

    mapRef.current = map;

    // Fit full route once on mount
    const bounds = L.latLngBounds(ROUTE_378_STOPS.map((s) => [s.lat, s.lng] as [number, number]));
    map.fitBounds(bounds, { padding: [24, 24] });

    // Load road-following OSRM geometry
    let cancelled = false;
    loadRoute378Road().then((road) => {
      if (cancelled || !mapRef.current) return;
      const coords = road.segments.flatMap((seg, i) => (i === 0 ? seg.points : seg.points.slice(1)));
      if (roadLayerRef.current) {
        roadLayerRef.current.setLatLngs(coords);
        roadLayerRef.current.setStyle({
          color: '#0F3D5E',
          weight: 4,
          opacity: 0.85,
          dashArray: road.source.includes('fallback') ? '6 6' : undefined,
        });
      }
      setRoadSource(road.source);
      onRoadLoaded?.(road);
    });

    return () => {
      cancelled = true;
      map.remove();
      mapRef.current = null;
      busMarkerRef.current = null;
      roadLayerRef.current = null;
      stopsLayerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Render/update stop circle markers when highlighted source/dest changes
  useEffect(() => {
    const group = stopsLayerRef.current;
    if (!group) return;
    group.clearLayers();

    ROUTE_378_STOPS.forEach((stop, idx) => {
      const isSource = highlightSourceIndex === idx;
      const isDest = highlightDestIndex === idx;
      const isEnd = idx === 0 || idx === ROUTE_378_STOPS.length - 1;

      const color = isSource ? '#059669' : isDest ? '#DC2626' : isEnd ? '#0F3D5E' : '#475569';
      const fillColor = isSource ? '#10B981' : isDest ? '#EF4444' : isEnd ? '#0F3D5E' : '#FFFFFF';
      const radius = isSource || isDest ? 8 : isEnd ? 6 : 4.5;

      const marker = L.circleMarker([stop.lat, stop.lng], {
        radius,
        color,
        weight: 2.5,
        fillColor,
        fillOpacity: 1,
      });

      const roleTag = isSource ? ' (Boarding)' : isDest ? ' (Destination)' : '';
      marker.bindTooltip(`${idx + 1}. ${stop.name}${roleTag}`, { direction: 'top', offset: [0, -6] });
      marker.addTo(group);
    });
  }, [highlightSourceIndex, highlightDestIndex]);

  // Smoothly update live bus marker coordinates
  useEffect(() => {
    const map = mapRef.current;
    const marker = busMarkerRef.current;
    if (!map || !marker) return;
    if (!Number.isFinite(busLat) || !Number.isFinite(busLng)) return;

    marker.setLatLng([busLat, busLng]);
    marker.setTooltipContent(`${busCode} · ${gpsMode === 'live' ? 'Live GPS' : 'Simulated GPS'} · ${onboardCount}/${capacity}`);
    if (followRef.current) {
      map.panTo([busLat, busLng], { animate: true, duration: 0.45 });
    }
  }, [busLat, busLng, busCode, gpsMode, onboardCount, capacity]);

  const handleRecenter = () => {
    setFollowBus(true);
    mapRef.current?.setView([busLat, busLng], Math.max(mapRef.current.getZoom(), 14), { animate: true });
  };

  const handleFitRoute = () => {
    setFollowBus(false);
    const bounds = L.latLngBounds(ROUTE_378_STOPS.map((s) => [s.lat, s.lng] as [number, number]));
    mapRef.current?.fitBounds(bounds, { padding: [24, 24] });
  };

  return (
    <div className="relative overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
      <div ref={containerRef} className={`${heightClass} w-full z-0`} />

      {/* Top-left compact metadata bar */}
      <div className="pointer-events-none absolute left-3 top-3 z-[400] flex flex-wrap items-center gap-1.5">
        <span className="rounded bg-white/95 px-2 py-1 text-[11px] font-semibold text-slate-800 shadow-sm border border-slate-200">
          {gpsMode === 'live' ? 'LIVE GPS' : 'SIMULATED GPS'}
        </span>
        {crowdLevel && (
          <span className="rounded bg-white/95 px-2 py-1 text-[11px] font-medium text-slate-700 shadow-sm border border-slate-200 tabular-nums">
            {onboardCount}/{capacity} · {crowdLevel}
          </span>
        )}
      </div>

      {/* Top-right map controls */}
      <div className="absolute right-3 top-3 z-[400] flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleRecenter}
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium shadow-sm transition ${
            followBus
              ? 'border-[#0F3D5E] bg-[#0F3D5E] text-white'
              : 'border-slate-200 bg-white/95 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Navigation className="h-3 w-3" />
          Follow
        </button>
        <button
          type="button"
          onClick={handleFitRoute}
          className="flex items-center gap-1 rounded border border-slate-200 bg-white/95 px-2 py-1 text-[11px] font-medium text-slate-700 shadow-sm hover:bg-slate-50"
        >
          <Crosshair className="h-3 w-3" />
          Full Route
        </button>
      </div>

      {/* Bottom attribution note */}
      <div className="border-t border-slate-200 bg-white px-3 py-1.5 text-[11px] text-slate-500 flex flex-wrap items-center justify-between gap-2">
        <span>{roadSource}</span>
        <span>Approximate alignment — demo transit data</span>
      </div>
    </div>
  );
}
