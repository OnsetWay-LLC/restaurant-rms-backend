# MAP module (D2_MAP) - FR-MAP-001..017

Skipped on purpose (SaaS / infra): BR-MAP-11 (tenant RLS), BR-MAP-12 (secrets vault), FR-MAP-016 (self-host/quotas as infra). FR-MAP-002 (interactive map) is frontend. FR-MAP-007/008 (polygons / zone from coordinates) already exist in `delivery/zones` (`POST /delivery/zones/resolve`), not duplicated. FR-MAP-012 offline = the batch endpoint.

Migration `20261105150000_map_module.ts`, seed `081_map_permissions.ts`. No sequences. Module `MapModule` (`map/map.module.ts`) is NOT yet in `app.module.ts` - lead must add `MapModule` to imports (one line).

## Files
- `map.module.ts`, `map.constants.ts`, `map.types.ts`, `geo.util.ts` (haversine, estimate, 2-opt ordering, thinning)
- `providers/`: `map-provider.ts` (IMapProvider), `mock-map.provider.ts` (offline, Amman gazetteer + "lat,lng" text), `down-map.provider.ts` (always fails, for failover tests), `circuit-breaker.ts`, `map-provider.service.ts` (chain primary->fallback, quota, usage counters, health)
- `settings/map-settings.service.ts` (single row `map_settings`)
- `geocode/geocode.service.ts` (cache 30 d, cache-only mode on quota/outage)
- `routing/routing.service.ts` (matrix, eta, optimize, latest route)
- `addresses/map-addresses.service.ts` (MAP_ADDRESS_NOT_GEOCODABLE, reconcile)
- `tracking/tracking.service.ts` (pings, batch, latest, history, SSE, consent), `tracking/tracking-links.service.ts` (public link)
- `pod/` (`pod.service.ts`, `pod-storage.ts`, `otp-sender.ts`)
- `jobs/map-jobs.service.ts` (15-min timer; daily retention), `common/map-rate-limiter.service.ts`
- controllers: `map-admin`, `map-geo`, `map-tracking`, `map-pod`, `map-public`

## Endpoints (prefix /api/v1)
| Method | Path | Permission | Body / query |
|---|---|---|---|
| GET | /map/provider-config | map.provider.view | - |
| PATCH | /map/provider-config | map.provider.manage | primary_provider, fallback_provider (null ok), geocode_daily_quota, routing_daily_quota (0=unlimited), geocode_cache_days, country_default, detour_factor, avg_speed_kmh |
| POST | /map/provider-config/test-connection | map.provider.manage | provider |
| GET | /map/provider-health | map.provider.view | breaker state + usage today |
| POST | /map/provider-health/:code/reset | map.provider.manage | closes breaker |
| GET | /map/fallback-status | map.geocode.use | map_less flag (poll 30 s) |
| GET | /map/tile-config | map.geocode.use | provider, attribution, map_less |
| GET/PATCH | /map/settings | view / manage | ping_interval_seconds, stale_after_seconds, require_driver_consent, tracking_link_ttl_minutes, tracking_link_max_hours, pod_default_policy, otp_ttl_minutes, otp_length |
| GET/PATCH | /map/retention-policy | view / map.retention.manage | location_retention_days (7-365), trail_retention_days |
| POST | /map/retention/run | map.retention.manage | runs the retention job now |
| GET | /map/geocode | map.geocode.use | q, country?, limit? |
| GET | /map/reverse-geocode | map.geocode.use | lat, lng |
| POST | /map/distance-matrix | map.geocode.use | origin, destinations[<=25], travel_mode? |
| POST | /map/routes/optimize | map.geocode.use | origin, stops[<=25]{ref,lat,lng,service_minutes}, return_to_origin?, fixed_order?, travel_mode?, start_at?, trip_id? |
| GET | /map/routes/:tripId | map.geocode.use | latest stored route |
| GET | /map/addresses/:id/check | map.geocode.use | CRM address has coordinates? |
| POST | /map/addresses/:id/reconcile-geocode | map.address.geocode | force? |
| POST | /map/driver-locations | map.tracking.report | driver_id, client_generated_id, lat, lng, heading?, speed_kmh?, accuracy_m?, recorded_at?, delivery_order_id? |
| POST | /map/driver-locations/batch | map.tracking.report | pings[<=200] |
| GET | /map/driver-locations/latest | map.tracking.view | branch_id?, driver_id? |
| GET | /map/driver-locations/history | map.tracking.view | driver_id, from, to (<=7 d) |
| GET (SSE) | /map/driver-locations/live | map.tracking.view | branch_id?, driver_id? ; Authorization header |
| GET/POST | /map/consents ; DELETE /map/consents/:id | map.consent.manage | driver_id, notes? ; revoke sets revoked_at |
| POST | /map/tracking-links | map.tracking_link.manage | delivery_order_id, branch_id, driver_id?, order_ref?, status?, dest_lat?, dest_lng? (idempotent per order) |
| GET/PATCH | /map/tracking-links/:deliveryOrderId | map.tracking_link.manage | PATCH: driver_id, order_ref, status, dest_* |
| POST | /map/tracking-links/:deliveryOrderId/close | map.tracking_link.manage | status delivered/cancelled/failed/returned |
| GET (public) | /public/map/track/:token | none | rate limited |
| GET (public SSE) | /public/map/track/:token/stream | none | one event per change |
| GET/PUT | /map/pod-policies/:branchId | map.pod.view / map.pod.manage | policy any/photo/signature/otp/none |
| POST | /map/delivery-proofs | map.pod.capture | multipart: delivery_order_id, branch_id, kind photo/signature, file, driver_id?, recipient_name?, lat?, lng?; header Idempotency-Key |
| POST | /map/delivery-proofs/otp/issue | map.pod.capture | delivery_order_id, branch_id, phone |
| POST | /map/delivery-proofs/otp/verify | map.pod.capture | delivery_order_id, code, driver_id? |
| GET | /map/delivery-proofs/file/:proofId | map.pod.view | image stream |
| GET | /map/delivery-proofs/:deliveryOrderId/status | map.pod.view | ?branch_id -> policy, satisfied |
| GET | /map/delivery-proofs/:deliveryOrderId | map.pod.view | list |
41 routes (39 staff + 2 public).

## Error codes
MAP_PROVIDER_UNAVAILABLE 503, MAP_QUOTA_EXCEEDED 429, MAP_PROVIDER_NOT_INSTALLED 422, MAP_INVALID_COORDINATES 422, MAP_ADDRESS_NOT_GEOCODABLE 422, MAP_NO_STOPS / MAP_TOO_MANY_STOPS 422, MAP_ROUTE_NOT_FOUND 404, MAP_DRIVER_NOT_ON_SHIFT 422, MAP_CONSENT_REQUIRED 422, MAP_CONSENT_NOT_FOUND 404, MAP_INVALID_RANGE 422, MAP_TRACKING_LINK_NOT_FOUND 404, MAP_TRACKING_LINK_EXPIRED 410, MAP_RATE_LIMITED 429, MAP_POD_REQUIRED 422, MAP_POD_FILE_REQUIRED / MAP_POD_FILE_TYPE / MAP_POD_FILE_TOO_LARGE 422, MAP_POD_NOT_FOUND 404, MAP_POD_USE_OTP_ENDPOINT 422, MAP_OTP_NOT_ISSUED 404, MAP_OTP_EXPIRED / MAP_OTP_LOCKED / MAP_OTP_INVALID 422, IMAGE_TOO_LARGE 422.

## Jobs
`MapJobsService` (setInterval 15 min). Daily: summarise pings older than `location_retention_days` into `map_driver_trails` (<=60 points/day, 4 decimals) and delete the exact points; delete trails older than `trail_retention_days`; purge expired geocode cache; delete links 7 days past expiry and OTP rows 1 day past expiry. `POST /map/retention/run` triggers it by hand.

## Decisions
- Providers: only `mock` (offline haversine x1.3 at 30 km/h) is real; `mock_down` is a test double. A real vendor = a class implementing `IMapProvider` added to the `MAP_PROVIDERS` factory in `map.module.ts`; the owner supplies the API key via env then (no keys are stored in DB, which also covers BR-MAP-12 without a vault).
- Circuit breaker: 3 consecutive failures open it for 30 s, then one half-open trial. In memory per process.
- Quota counts calls per provider/day (geocode+reverse share a counter, matrix is "routing"); 0 = unlimited. Exhausted -> next provider -> geocode serves cached partial matches with `limited:true`, matrix falls back to a flagged haversine estimate (`estimated:true`), otherwise 429.
- Pings need an open `dlv_driver_shifts` row (or availability `on_delivery`) (BR-MAP-05). Drivers have no login: the driver app posts with a staff/service JWT holding `map.tracking.report` and sends `driver_id`.
- Tracking link (BR-MAP-06): valid until `tracking_link_max_hours` (12) after creation, and `tracking_link_ttl_minutes` (60) after the delivery module reports a terminal status. Public view returns first name, vehicle type, last position (<=10 min old, only while status is live), rounded ETA from haversine; never ids or phone.
- OTP code is never logged. `dev_code` appears in the issue response only if env `MAP_EXPOSE_OTP=true`. Env: `MAP_PUBLIC_BASE_URL`, `MAP_STORAGE_DIR` (falls back to `HR_STORAGE_DIR`, then ./storage). Proof images are private, served only through the authorised endpoint.
- Address coordinates stay in `crm_customer_addresses` (lat/lng); reconcile writes only latitude/longitude there.

## Wiring needed (D1_DLV / lead)
1. `app.module.ts`: import `MapModule`. Delivery module imports `MapModule` and injects:
   - create order: `MapAddressesService.assertGeocodable(addressId)` or `assertCoordinates(lat,lng)` (throws MAP_ADDRESS_NOT_GEOCODABLE); `TrackingLinksService.create({delivery_order_id, branch_id, order_ref, dest_lat, dest_lng}, userId)` -> give `describe()` url/path to the customer.
   - on assign: `TrackingLinksService.update(orderId, {driver_id, status:'assigned'})`; later statuses `out_for_delivery`, `arrived`.
   - before `delivered`: `PodService.assertProofSatisfied(orderId, branchId)`.
   - on delivered/cancelled/failed: `TrackingLinksService.closeForOrder(orderId, status)`.
   - ETA / promise time: `RoutingService.eta(from, to)`; batching order: `RoutingService.optimize(...)`.
2. Frontend can also drive links via the HTTP endpoints above.

## Known gaps
- Only the mock provider exists; Google/Mapbox/OSRM adapters are not written (no network, no keys).
- Nothing was compiled or run (no npm). Pure logic (geo.util, circuit breaker) was compiled with tsc and executed; Nest/knex code is unverified against lint.
- Breaker state, rate limiter and SSE subject are per process (single instance assumed).
- Public stream polls the DB every 5 s; staff SSE is push from the ping handler.
- POD files and OTP rows have no auto-deletion beyond OTPs; no virus scan.
- Geofence endpoints (SRS FR-MAP-007) not duplicated; `provider-health/timeline` not built.
