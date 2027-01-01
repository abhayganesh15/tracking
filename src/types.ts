export type UserRole = 'admin' | 'inspector' | 'conductor';

export interface AppUser {
  id: number;
  uid: string;
  email: string;
  name: string;
  role: UserRole;
  badgeId: string | null;
  active: boolean;
}

export interface Bus {
  id: number;
  busCode: string;
  registrationNo: string;
  capacity: number;
  routeId: number | null;
  depot: string;
  status: string;
  currentLat: number | null;
  currentLng: number | null;
  currentStopId: number | null;
  initialOccupancy: number;
  gpsMode: string;
}

export interface Stop {
  id: number;
  stopCode: string;
  name: string;
  latitude: number;
  longitude: number;
  geofenceRadiusM: number;
  address: string;
}

export interface RouteStopItem {
  id: number;
  routeId: number;
  stopId: number;
  stopSequence: number;
  scheduledOffsetMin: number;
  fareFromOrigin: string;
  stopCode: string;
  stopName: string;
  latitude: number;
  longitude: number;
  geofenceRadiusM: number;
}

export interface TransitRoute {
  id: number;
  routeCode: string;
  name: string;
  origin: string;
  destination: string;
  distanceKm: number;
  active: boolean;
  stops: RouteStopItem[];
}

export interface CameraRecord {
  id: number;
  cameraCode: string;
  busId: number;
  position: 'front' | 'rear';
  sourceType: 'upload' | 'webcam' | 'rtsp';
  streamUrl: string;
  status: 'online' | 'standby' | 'offline' | 'reconnecting';
  lineX1: number;
  lineY1: number;
  lineX2: number;
  lineY2: number;
  entryDirection: 'positive' | 'negative';
  resolutionW: number;
  resolutionH: number;
  targetFps: number;
  confThreshold: number;
  blurFaces: boolean;
  colorBox: boolean;
  lastHeartbeat: string | null;
}

export interface AlertRecord {
  id: number;
  incidentCode: string;
  busId: number;
  routeId: number | null;
  stopId: number | null;
  stopCode?: string;
  alertType: string;
  severity: 'low' | 'medium' | 'high';
  estimatedOccupancy: number;
  ticketedOccupancy: number;
  discrepancy: number;
  confidence: number;
  label: string;
  explanation: string;
  verificationStatus: string;
  createdAt: string;
}

export interface SegmentOccupancyRecord {
  id: number;
  busId: number;
  routeId: number;
  fromStopId: number;
  toStopId: number;
  segmentSeq: number;
  initialOccupancy: number;
  cameraOccupancy: number;
  ticketedOccupancy: number;
  cashTicketed: number;
  upiTicketed: number;
  passTicketed: number;
  pendingUpiCount: number;
  calculatedAt: string;
}

export interface ReconciliationRecord {
  id: number;
  busId: number;
  routeId: number;
  fromStopId: number;
  toStopId: number;
  cameraOccupancy: number;
  ticketedOccupancy: number;
  discrepancy: number;
  confidence: number;
  explanation: string;
  syncLagFlag: boolean;
  status: string;
  createdAt: string;
}

export interface DashboardPayload {
  kpis: {
    totalBuses: number;
    activeBuses: number;
    currentOccupancy: number;
    totalBoarded: number;
    totalAlighted: number;
    ticketTransactions: number;
    cashTickets: number;
    upiTickets: number;
    pendingUpi: number;
    totalDiscrepancy: number;
    pendingInspections: number;
    confirmedIncidents: number;
    totalRevenue: number;
    evidenceCount: number;
    inspectionsCount: number;
    onlineCameras: number;
    totalCameras: number;
    paymentsCount: number;
  };
  charts: {
    stopActivity: Array<{ stopCode: string; stopName: string; boarding: number; alighting: number }>;
    segmentOccupancy: Array<{
      segment: string;
      camera: number;
      ticketed: number;
      discrepancy: number;
      pendingUpi: number;
    }>;
    paymentBreakdown: Array<{ name: string; value: number }>;
  };
  recentAlerts: AlertRecord[];
  buses: Bus[];
  routes: TransitRoute[];
  stops: Stop[];
  cameras: CameraRecord[];
}
