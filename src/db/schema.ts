import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// 1. users
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  name: text('name').notNull().default('Operator'),
  role: text('role').notNull().default('inspector'), // admin | inspector | conductor
  badgeId: text('badge_id'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 2. stops
export const stops = pgTable('stops', {
  id: serial('id').primaryKey(),
  stopCode: text('stop_code').notNull().unique(),
  name: text('name').notNull(),
  latitude: doublePrecision('latitude').notNull(),
  longitude: doublePrecision('longitude').notNull(),
  geofenceRadiusM: integer('geofence_radius_m').notNull().default(60),
  address: text('address').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 3. routes
export const routes = pgTable('routes', {
  id: serial('id').primaryKey(),
  routeCode: text('route_code').notNull().unique(),
  name: text('name').notNull(),
  origin: text('origin').notNull(),
  destination: text('destination').notNull(),
  distanceKm: doublePrecision('distance_km').notNull().default(12.5),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 4. route_stops
export const routeStops = pgTable(
  'route_stops',
  {
    id: serial('id').primaryKey(),
    routeId: integer('route_id')
      .references(() => routes.id, { onDelete: 'cascade' })
      .notNull(),
    stopId: integer('stop_id')
      .references(() => stops.id, { onDelete: 'cascade' })
      .notNull(),
    stopSequence: integer('stop_sequence').notNull(),
    scheduledOffsetMin: integer('scheduled_offset_min').notNull().default(0),
    fareFromOrigin: numeric('fare_from_origin', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
  },
  (t) => [index('route_stops_route_seq_idx').on(t.routeId, t.stopSequence)],
);

// 5. buses
export const buses = pgTable('buses', {
  id: serial('id').primaryKey(),
  busCode: text('bus_code').notNull().unique(),
  registrationNo: text('registration_no').notNull(),
  capacity: integer('capacity').notNull().default(50),
  routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
  depot: text('depot').notNull().default('Central Depot'),
  status: text('status').notNull().default('active'), // active | idle | maintenance
  currentLat: doublePrecision('current_lat'),
  currentLng: doublePrecision('current_lng'),
  currentStopId: integer('current_stop_id').references(() => stops.id, { onDelete: 'set null' }),
  initialOccupancy: integer('initial_occupancy').notNull().default(0),
  gpsMode: text('gps_mode').notNull().default('simulated'), // simulated | live
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 6. cameras
export const cameras = pgTable('cameras', {
  id: serial('id').primaryKey(),
  cameraCode: text('camera_code').notNull().unique(),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  position: text('position').notNull().default('front'), // front | rear
  sourceType: text('source_type').notNull().default('upload'), // upload | webcam | rtsp
  streamUrl: text('stream_url').notNull().default(''),
  status: text('status').notNull().default('standby'), // online | standby | offline | reconnecting
  // Normalized line coordinates (0..1)
  lineX1: doublePrecision('line_x1').notNull().default(0.15),
  lineY1: doublePrecision('line_y1').notNull().default(0.55),
  lineX2: doublePrecision('line_x2').notNull().default(0.85),
  lineY2: doublePrecision('line_y2').notNull().default(0.55),
  // Entry direction relative to directed line: positive | negative
  entryDirection: text('entry_direction').notNull().default('positive'),
  resolutionW: integer('resolution_w').notNull().default(640),
  resolutionH: integer('resolution_h').notNull().default(360),
  targetFps: integer('target_fps').notNull().default(6),
  confThreshold: doublePrecision('conf_threshold').notNull().default(0.45),
  blurFaces: boolean('blur_faces').notNull().default(false),
  colorBox: boolean('color_box').notNull().default(false),
  lastHeartbeat: timestamp('last_heartbeat').defaultNow(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 7. gps_events
export const gpsEvents = pgTable(
  'gps_events',
  {
    id: serial('id').primaryKey(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
    stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
    latitude: doublePrecision('latitude').notNull(),
    longitude: doublePrecision('longitude').notNull(),
    speedKmh: doublePrecision('speed_kmh').notNull().default(0),
    heading: doublePrecision('heading').notNull().default(0),
    eventType: text('event_type').notNull().default('ping'), // ping | arrive | depart
    source: text('source').notNull().default('simulated'), // simulated | live
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
  },
  (t) => [index('gps_events_bus_time_idx').on(t.busId, t.recordedAt)],
);

// 8. camera_events
export const cameraEvents = pgTable(
  'camera_events',
  {
    id: serial('id').primaryKey(),
    cameraId: integer('camera_id')
      .references(() => cameras.id, { onDelete: 'cascade' })
      .notNull(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
    eventType: text('event_type').notNull(), // boarding | alighting | uncertain | disconnect | reconnect
    trackId: integer('track_id'),
    confidence: doublePrecision('confidence').notNull().default(0.0),
    uncertain: boolean('uncertain').notNull().default(false),
    frameTimestamp: text('frame_timestamp'),
    snapshotDataUrl: text('snapshot_data_url'),
    notes: text('notes').notNull().default(''),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
  },
  (t) => [index('camera_events_bus_stop_idx').on(t.busId, t.stopId)],
);

// 9. detections
export const detections = pgTable(
  'detections',
  {
    id: serial('id').primaryKey(),
    cameraId: integer('camera_id')
      .references(() => cameras.id, { onDelete: 'cascade' })
      .notNull(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    personCount: integer('person_count').notNull().default(0),
    avgConfidence: doublePrecision('avg_confidence').notNull().default(0),
    modelName: text('model_name').notNull().default('coco-ssd-lite-mobilenet-v2'),
    inferenceMs: doublePrecision('inference_ms').notNull().default(0),
    boxesJson: text('boxes_json').notNull().default('[]'),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
  },
  (t) => [index('detections_camera_time_idx').on(t.cameraId, t.recordedAt)],
);

// 10. passenger_tracks
export const passengerTracks = pgTable(
  'passenger_tracks',
  {
    id: serial('id').primaryKey(),
    cameraId: integer('camera_id')
      .references(() => cameras.id, { onDelete: 'cascade' })
      .notNull(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    trackSessionId: text('track_session_id').notNull(),
    localTrackId: integer('local_track_id').notNull(),
    hits: integer('hits').notNull().default(1),
    avgConfidence: doublePrecision('avg_confidence').notNull().default(0),
    crossedLine: boolean('crossed_line').notNull().default(false),
    direction: text('direction'), // boarding | alighting | null
    status: text('status').notNull().default('active'), // active | lost | terminated
    firstSeenAt: timestamp('first_seen_at').defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (t) => [index('passenger_tracks_cam_session_idx').on(t.cameraId, t.trackSessionId)],
);

// 11. passenger_counts
export const passengerCounts = pgTable(
  'passenger_counts',
  {
    id: serial('id').primaryKey(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
    stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
    cameraId: integer('camera_id').references(() => cameras.id, { onDelete: 'set null' }),
    boardingCount: integer('boarding_count').notNull().default(0),
    alightingCount: integer('alighting_count').notNull().default(0),
    netOccupancy: integer('net_occupancy').notNull().default(0),
    uncertainCount: integer('uncertain_count').notNull().default(0),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
  },
  (t) => [index('passenger_counts_bus_stop_idx').on(t.busId, t.stopId)],
);

// 12. passenger_journeys
export const passengerJourneys = pgTable(
  'passenger_journeys',
  {
    id: serial('id').primaryKey(),
    journeyCode: text('journey_code').notNull().unique(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
    cameraEventId: integer('camera_event_id').references(() => cameraEvents.id, {
      onDelete: 'set null',
    }),
    boardingStopId: integer('boarding_stop_id').references(() => stops.id, {
      onDelete: 'set null',
    }),
    boardingTime: timestamp('boarding_time').defaultNow().notNull(),
    alightingStopId: integer('alighting_stop_id').references(() => stops.id, {
      onDelete: 'set null',
    }),
    alightingTime: timestamp('alighting_time'),
    confidence: doublePrecision('confidence').notNull().default(0.5),
    status: text('status').notNull().default('estimated'), // estimated | uncertain | completed
    notes: text('notes').notNull().default('Anonymous door-camera estimate; not identity-linked.'),
  },
  (t) => [index('passenger_journeys_bus_idx').on(t.busId, t.status)],
);

// 13. etm_transactions
export const etmTransactions = pgTable('etm_transactions', {
  id: serial('id').primaryKey(),
  externalTxId: text('external_tx_id').notNull().unique(),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
  sourceType: text('source_type').notNull().default('sample'), // sample | csv | json | conductor_manual | etm_api
  syncStatus: text('sync_status').notNull().default('synced'), // synced | delayed | failed
  payloadJson: text('payload_json').notNull().default('{}'),
  importedAt: timestamp('imported_at').defaultNow().notNull(),
});

// 14. payments
export const payments = pgTable('payments', {
  id: serial('id').primaryKey(),
  paymentRef: text('payment_ref').notNull().unique(),
  transactionId: integer('transaction_id').references(() => etmTransactions.id, {
    onDelete: 'set null',
  }),
  method: text('method').notNull(), // cash | upi
  amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
  status: text('status').notNull().default('confirmed'), // confirmed | pending | failed | duplicate | refunded
  upiUtr: text('upi_utr'),
  qrGeneratedAt: timestamp('qr_generated_at'),
  confirmedAt: timestamp('confirmed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 15. tickets
export const tickets = pgTable(
  'tickets',
  {
    id: serial('id').primaryKey(),
    ticketCode: text('ticket_code').notNull().unique(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    routeId: integer('route_id')
      .references(() => routes.id, { onDelete: 'cascade' })
      .notNull(),
    transactionId: integer('transaction_id').references(() => etmTransactions.id, {
      onDelete: 'set null',
    }),
    paymentId: integer('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    boardingStopId: integer('boarding_stop_id')
      .references(() => stops.id, { onDelete: 'restrict' })
      .notNull(),
    destinationStopId: integer('destination_stop_id')
      .references(() => stops.id, { onDelete: 'restrict' })
      .notNull(),
    passengerQty: integer('passenger_qty').notNull().default(1),
    fareAmount: numeric('fare_amount', { precision: 10, scale: 2 }).notNull().default('0.00'),
    ticketType: text('ticket_type').notNull().default('regular'), // regular | group | pass | concession | zero_fare
    paymentMethod: text('payment_method').notNull().default('cash'), // cash | upi
    status: text('status').notNull().default('valid'), // valid | pending_payment | cancelled | refunded
    issuedAt: timestamp('issued_at').defaultNow().notNull(),
  },
  (t) => [index('tickets_bus_route_status_idx').on(t.busId, t.routeId, t.status)],
);

// 16. ticket_passengers
export const ticketPassengers = pgTable('ticket_passengers', {
  id: serial('id').primaryKey(),
  ticketId: integer('ticket_id')
    .references(() => tickets.id, { onDelete: 'cascade' })
    .notNull(),
  category: text('category').notNull().default('adult'), // adult | child | senior | pass | concession
  fareShare: numeric('fare_share', { precision: 10, scale: 2 }).notNull().default('0.00'),
  count: integer('count').notNull().default(1),
});

// 17. segment_occupancy
export const segmentOccupancy = pgTable(
  'segment_occupancy',
  {
    id: serial('id').primaryKey(),
    busId: integer('bus_id')
      .references(() => buses.id, { onDelete: 'cascade' })
      .notNull(),
    routeId: integer('route_id')
      .references(() => routes.id, { onDelete: 'cascade' })
      .notNull(),
    fromStopId: integer('from_stop_id')
      .references(() => stops.id, { onDelete: 'restrict' })
      .notNull(),
    toStopId: integer('to_stop_id')
      .references(() => stops.id, { onDelete: 'restrict' })
      .notNull(),
    segmentSeq: integer('segment_seq').notNull(),
    initialOccupancy: integer('initial_occupancy').notNull().default(0),
    cameraOccupancy: integer('camera_occupancy').notNull().default(0),
    ticketedOccupancy: integer('ticketed_occupancy').notNull().default(0),
    cashTicketed: integer('cash_ticketed').notNull().default(0),
    upiTicketed: integer('upi_ticketed').notNull().default(0),
    passTicketed: integer('pass_ticketed').notNull().default(0),
    pendingUpiCount: integer('pending_upi_count').notNull().default(0),
    calculatedAt: timestamp('calculated_at').defaultNow().notNull(),
  },
  (t) => [index('segment_occupancy_bus_seq_idx').on(t.busId, t.routeId, t.segmentSeq)],
);

// 18. reconciliation_results
export const reconciliationResults = pgTable('reconciliation_results', {
  id: serial('id').primaryKey(),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  routeId: integer('route_id')
    .references(() => routes.id, { onDelete: 'cascade' })
    .notNull(),
  fromStopId: integer('from_stop_id')
    .references(() => stops.id, { onDelete: 'restrict' })
    .notNull(),
  toStopId: integer('to_stop_id')
    .references(() => stops.id, { onDelete: 'restrict' })
    .notNull(),
  cameraOccupancy: integer('camera_occupancy').notNull().default(0),
  ticketedOccupancy: integer('ticketed_occupancy').notNull().default(0),
  discrepancy: integer('discrepancy').notNull().default(0),
  confidence: doublePrecision('confidence').notNull().default(0.85),
  explanation: text('explanation').notNull().default(''),
  syncLagFlag: boolean('sync_lag_flag').notNull().default(false),
  status: text('status').notNull().default('reconciled'), // reconciled | possible_discrepancy | under_review | resolved
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 19. alerts
export const alerts = pgTable('alerts', {
  id: serial('id').primaryKey(),
  incidentCode: text('incident_code').notNull().unique(),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
  stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
  reconciliationId: integer('reconciliation_id').references(() => reconciliationResults.id, {
    onDelete: 'set null',
  }),
  alertType: text('alert_type').notNull().default('occupancy_mismatch'), // occupancy_mismatch | upi_pending | sync_delay | camera_failure | uncertain_tracking
  severity: text('severity').notNull().default('medium'), // low | medium | high
  estimatedOccupancy: integer('estimated_occupancy').notNull().default(0),
  ticketedOccupancy: integer('ticketed_occupancy').notNull().default(0),
  discrepancy: integer('discrepancy').notNull().default(0),
  confidence: doublePrecision('confidence').notNull().default(0.8),
  label: text('label').notNull().default('POSSIBLE DISCREPANCY'),
  explanation: text('explanation').notNull().default(''),
  verificationStatus: text('verification_status').notNull().default('pending'), // pending | reviewing | verified_violation | cleared | counting_error
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 20. inspection_records
export const inspectionRecords = pgTable('inspection_records', {
  id: serial('id').primaryKey(),
  alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
  inspectorId: integer('inspector_id').references(() => users.id, { onDelete: 'set null' }),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
  outcome: text('outcome').notNull(), // ticket_valid | upi_confirmed | pass_verified | fare_collected | violation_confirmed | counting_error
  remarks: text('remarks').notNull().default(''),
  checkedAt: timestamp('checked_at').defaultNow().notNull(),
});

// 21. passenger_incident_evidence
export const passengerIncidentEvidence = pgTable('passenger_incident_evidence', {
  id: serial('id').primaryKey(),
  inspectionId: integer('inspection_id').references(() => inspectionRecords.id, {
    onDelete: 'set null',
  }),
  alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
  busId: integer('bus_id')
    .references(() => buses.id, { onDelete: 'cascade' })
    .notNull(),
  routeId: integer('route_id').references(() => routes.id, { onDelete: 'set null' }),
  stopId: integer('stop_id').references(() => stops.id, { onDelete: 'set null' }),
  inspectorId: integer('inspector_id').references(() => users.id, { onDelete: 'set null' }),
  imageDataUrl: text('image_data_url').notNull(),
  mimeType: text('mime_type').notNull().default('image/jpeg'),
  consentNoticeConfirmed: boolean('consent_notice_confirmed').notNull().default(false),
  retentionDays: integer('retention_days').notNull().default(30),
  expiresAt: timestamp('expires_at').notNull(),
  remarks: text('remarks').notNull().default(''),
  capturedAt: timestamp('captured_at').defaultNow().notNull(),
});

// 22. audit_logs
export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  userEmail: text('user_email').notNull().default('system'),
  role: text('role').notNull().default('system'),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull().default(''),
  details: text('details').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ===========================================================================
// SMART BUS TICKETING, FACE VERIFICATION & ESP32 TABLES
// ===========================================================================

// 23. passengers (lightweight registration & consent profile for ticket history)
export const passengers = pgTable('passengers', {
  id: serial('id').primaryKey(),
  passengerCode: text('passenger_code').notNull().unique(),
  displayName: text('display_name').notNull(),
  contactHash: text('contact_hash'),
  hasSmartphone: boolean('has_smartphone').notNull().default(true),
  biometricConsent: boolean('biometric_consent').notNull().default(false),
  consentGivenAt: timestamp('consent_given_at', { withTimezone: true }),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 24. smart_tickets (random unique ticket code; NO QR codes, NO digital signatures)
export const smartTickets = pgTable(
  'smart_tickets',
  {
    id: serial('id').primaryKey(),
    ticketCode: text('ticket_code').notNull().unique(),
    passengerId: integer('passenger_id').references(() => passengers.id, { onDelete: 'set null' }),
    busId: integer('bus_id').references(() => buses.id, { onDelete: 'set null' }),
    routeCode: text('route_code').notNull(),
    flexibleRoute: boolean('flexible_route').notNull().default(false),
    sourceStop: text('source_stop').notNull(),
    destinationStop: text('destination_stop').notNull(),
    sourceLat: doublePrecision('source_lat'),
    sourceLng: doublePrecision('source_lng'),
    destLat: doublePrecision('dest_lat'),
    destLng: doublePrecision('dest_lng'),
    fareAmount: numeric('fare_amount', { precision: 10, scale: 2 }).notNull().default('0.00'),
    bookingChannel: text('booking_channel').notNull().default('smartphone'), // smartphone | counter_printed
    usePolicy: text('use_policy').notNull().default('single_boarding'), // single_boarding | reboarding_allowed
    boardingLimit: integer('boarding_limit').notNull().default(1),
    boardingCount: integer('boarding_count').notNull().default(0),
    validityHours: integer('validity_hours').notNull().default(24),
    status: text('status').notNull().default('valid'), // valid | boarded | completed | expired | cancelled
    issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
    activatedAt: timestamp('activated_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    redeemedBusCode: text('redeemed_bus_code'),
    boardedAt: timestamp('boarded_at', { withTimezone: true }),
    boardingStop: text('boarding_stop'),
    boardingLat: doublePrecision('boarding_lat'),
    boardingLng: doublePrecision('boarding_lng'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    exitStop: text('exit_stop'),
    passengerLabel: text('passenger_label').notNull().default('Anonymous Passenger'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('smart_tickets_route_status_idx').on(t.routeCode, t.status),
    index('smart_tickets_bus_status_idx').on(t.redeemedBusCode, t.status),
    index('smart_tickets_passenger_idx').on(t.passengerId),
  ],
);

// 25. ticket_biometrics (isolated photo/embedding table with retention policy & vector DB metadata)
export const ticketBiometrics = pgTable('ticket_biometrics', {
  id: serial('id').primaryKey(),
  ticketId: integer('ticket_id')
    .references(() => smartTickets.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  ticketCode: text('ticket_code').notNull().unique(),
  photoDataUrl: text('photo_data_url'),
  embeddingJson: text('embedding_json'),
  vectorId: text('vector_id'),
  vectorBackend: text('vector_backend').notNull().default('pg_cosine'), // pg_cosine | qdrant
  embeddingDim: integer('embedding_dim').notNull().default(128),
  modelVersion: text('model_version').notNull().default('face-api-128d'),
  qualityScore: doublePrecision('quality_score').notNull().default(0),
  faceDetected: boolean('face_detected').notNull().default(false),
  retentionHours: integer('retention_hours').notNull().default(48),
  retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true }).notNull(),
  purgedAt: timestamp('purged_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 26. boarding_records
export const boardingRecords = pgTable(
  'boarding_records',
  {
    id: serial('id').primaryKey(),
    ticketId: integer('ticket_id').references(() => smartTickets.id, { onDelete: 'set null' }),
    ticketCode: text('ticket_code').notNull(),
    busCode: text('bus_code').notNull(),
    routeCode: text('route_code').notNull(),
    stopName: text('stop_name').notNull().default(''),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    inputSource: text('input_source').notNull().default('manual_entry'), // ble_esp32 | manual_entry | offline_sync | auto_camera
    verificationResult: text('verification_result').notNull(),
    // VERIFIED | FACE_MISMATCH | FACE_NOT_DETECTED | LOW_IMAGE_QUALITY | TICKET_NOT_FOUND | TICKET_EXPIRED | TICKET_ALREADY_USED | ROUTE_MISMATCH | MANUAL_REVIEW_REQUIRED | LIVENESS_RETRY
    similarityScore: doublePrecision('similarity_score'),
    euclideanDistance: doublePrecision('euclidean_distance'),
    thresholdUsed: doublePrecision('threshold_used').notNull().default(0.55),
    staffEmail: text('staff_email').notNull().default('system'),
    manualOverride: boolean('manual_override').notNull().default(false),
    notes: text('notes').notNull().default(''),
    syncedFromOffline: boolean('synced_from_offline').notNull().default(false),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('boarding_records_ticket_idx').on(t.ticketCode, t.recordedAt)],
);

// 27. exit_records
export const exitRecords = pgTable('exit_records', {
  id: serial('id').primaryKey(),
  ticketId: integer('ticket_id')
    .references(() => smartTickets.id, { onDelete: 'cascade' })
    .notNull(),
  ticketCode: text('ticket_code').notNull(),
  busCode: text('bus_code').notNull(),
  exitStop: text('exit_stop').notNull(),
  latitude: doublePrecision('latitude'),
  longitude: doublePrecision('longitude'),
  method: text('method').notNull().default('conductor_confirm'), // conductor_confirm | exit_camera
  confirmedByEmail: text('confirmed_by_email').notNull().default('system'),
  notes: text('notes').notNull().default(''),
  exitedAt: timestamp('exited_at', { withTimezone: true }).defaultNow().notNull(),
});

// 28. esp32_devices
export const esp32Devices = pgTable('esp32_devices', {
  id: serial('id').primaryKey(),
  deviceCode: text('device_code').notNull().unique(),
  busCode: text('bus_code').notNull(),
  routeCode: text('route_code').notNull().default('378'),
  apiKeyHash: text('api_key_hash').notNull(),
  bleEnabled: boolean('ble_enabled').notNull().default(true),
  gpsModuleConnected: boolean('gps_module_connected').notNull().default(false),
  status: text('status').notNull().default('simulated'), // online | offline | simulated
  lastTicketCode: text('last_ticket_code'),
  firmwareVersion: text('firmware_version').notNull().default('2.0.0'),
  lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }).defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 29. device_events
export const deviceEvents = pgTable('device_events', {
  id: serial('id').primaryKey(),
  deviceCode: text('device_code').notNull(),
  ticketCode: text('ticket_code').notNull().default(''),
  eventType: text('event_type').notNull(), // ble_rx | wifi_forward | heartbeat | offline_sync | verify_tx | led_ack
  verificationResult: text('verification_result'),
  payloadJson: text('payload_json').notNull().default('{}'),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
});

// 30. face_liveness_checks (kept strictly separate from face identity similarity score)
export const faceLivenessChecks = pgTable(
  'face_liveness_checks',
  {
    id: serial('id').primaryKey(),
    ticketCode: text('ticket_code'),
    busCode: text('bus_code').notNull(),
    trackSessionId: text('track_session_id').notNull().default('single'),
    trackId: integer('track_id'),
    attemptNumber: integer('attempt_number').notNull().default(1),
    livenessScore: doublePrecision('liveness_score').notNull().default(0),
    thresholdUsed: doublePrecision('threshold_used').notNull().default(0.55),
    classification: text('classification').notNull().default('UNCERTAIN'), // LIVE | SUSPECT_SPOOF | LOW_LIGHT | UNCERTAIN
    passed: boolean('passed').notNull().default(false),
    cuesJson: text('cues_json').notNull().default('{}'),
    modelVersion: text('model_version').notNull().default('rgb_heuristic_browser_v1'),
    checkedAt: timestamp('checked_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('liveness_checks_bus_time_idx').on(t.busCode, t.checkedAt)],
);

// 31. multi_person_boarding_events (ByteTrack multi-passenger auto-boarding audit)
export const multiPersonBoardingEvents = pgTable(
  'multi_person_boarding_events',
  {
    id: serial('id').primaryKey(),
    busCode: text('bus_code').notNull(),
    routeCode: text('route_code').notNull(),
    stopName: text('stop_name').notNull().default(''),
    trackSessionId: text('track_session_id').notNull(),
    trackId: integer('track_id').notNull(),
    candidateTicketCode: text('candidate_ticket_code'),
    vectorBackend: text('vector_backend').notNull().default('pg_cosine'),
    identitySimilarity: doublePrecision('identity_similarity'),
    runnerUpSimilarity: doublePrecision('runner_up_similarity'),
    livenessScore: doublePrecision('liveness_score'),
    livenessClassification: text('liveness_classification').notNull().default('UNCERTAIN'),
    livenessPassed: boolean('liveness_passed').notNull().default(false),
    decision: text('decision').notNull(),
    // AUTO_APPROVED | LIVENESS_RETRY | AMBIGUOUS_MATCH | MANUAL_REVIEW | REJECTED | DUPLICATE_TRACK | NO_MATCH
    reason: text('reason').notNull().default(''),
    esp32Command: text('esp32_command').notNull().default('AMBER_REVIEW'), // GREEN_APPROVE | RED_REJECT | AMBER_REVIEW
    searchMs: doublePrecision('search_ms').notNull().default(0),
    staffEmail: text('staff_email').notNull().default('system'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('mp_boarding_bus_track_idx').on(t.busCode, t.trackSessionId, t.trackId)],
);

// 32. esp32_commands (command queue polled by ESP32 LED/buzzer hardware)
export const esp32Commands = pgTable(
  'esp32_commands',
  {
    id: serial('id').primaryKey(),
    deviceCode: text('device_code').notNull(),
    busCode: text('bus_code').notNull(),
    command: text('command').notNull(), // GREEN_APPROVE | RED_REJECT | AMBER_REVIEW | OFF
    ledColor: text('led_color').notNull().default('amber'), // green | red | amber | off
    buzzerPattern: text('buzzer_pattern').notNull().default('triple_pulse'), // double_chirp | long_tone | triple_pulse | silent
    ticketCode: text('ticket_code').notNull().default(''),
    reason: text('reason').notNull().default(''),
    acknowledged: boolean('acknowledged').notNull().default(false),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('esp32_commands_device_ack_idx').on(t.deviceCode, t.acknowledged)],
);

// Relations
export const routesRelations = relations(routes, ({ many }) => ({
  routeStops: many(routeStops),
  buses: many(buses),
}));

export const routeStopsRelations = relations(routeStops, ({ one }) => ({
  route: one(routes, { fields: [routeStops.routeId], references: [routes.id] }),
  stop: one(stops, { fields: [routeStops.stopId], references: [stops.id] }),
}));

export const busesRelations = relations(buses, ({ one, many }) => ({
  route: one(routes, { fields: [buses.routeId], references: [routes.id] }),
  cameras: many(cameras),
}));

export const camerasRelations = relations(cameras, ({ one }) => ({
  bus: one(buses, { fields: [cameras.busId], references: [buses.id] }),
}));

export const ticketsRelations = relations(tickets, ({ one, many }) => ({
  payment: one(payments, { fields: [tickets.paymentId], references: [payments.id] }),
  passengers: many(ticketPassengers),
}));
