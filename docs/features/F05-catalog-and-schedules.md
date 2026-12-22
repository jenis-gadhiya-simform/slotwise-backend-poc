# F05 — Services, Working Hours, Time Off & Holidays

**Phase:** 1 · **Modules:** 1.12 Time and money · **Depends on:** F01, F04

**Status:** ✅ Completed — **v1** (2026-12-22) · [Implementation summary](#implementation-summary-v1)

## Goal

Let a business describe **what** it sells and **when** each person works, storing **everything time-related in UTC**. The frontend converts to and from local time; the backend never does.

## Data model

```prisma
model Service {
  id                 String  @id @default(uuid(7)) @db.Uuid
  tenantId           String  @map("tenant_id") @db.Uuid
  name               String
  durationMin        Int     @map("duration_min")          // 15..480
  bufferAfterMin     Int     @default(0) @map("buffer_after_min")
  priceMinor         Int     @map("price_minor")           // 50000 = ₹500.00 (paise)
  depositMinor       Int     @default(0) @map("deposit_minor")
  active             Boolean @default(true)
  @@index([tenantId, active])
  @@map("service")
}

model StaffService { staffId String @db.Uuid; serviceId String @db.Uuid; tenantId String @db.Uuid; @@id([staffId, serviceId]) }

model WorkingHours {          // weekly recurring, all in UTC (frontend converts from local)
  id           String    @id @default(uuid(7)) @db.Uuid
  tenantId     String    @map("tenant_id") @db.Uuid
  staffId      String    @map("staff_id") @db.Uuid
  weekday      Int                                       // UTC ISO weekday 1=Mon..7=Sun
  startTime    DateTime  @map("start_time") @db.Time(0)  // UTC time, e.g. 03:30 (= 09:00 IST)
  durationMin  Int       @map("duration_min")            // 1..1440; may run past UTC midnight
  validFrom    DateTime? @map("valid_from") @db.Timestamptz(3)
  validTo      DateTime? @map("valid_to")   @db.Timestamptz(3)
  @@index([tenantId, staffId, weekday])
  @@map("working_hours")
}

model TimeOff {               // EXACT instants
  id        String   @id @default(uuid(7)) @db.Uuid
  tenantId  String   @map("tenant_id") @db.Uuid
  staffId   String   @map("staff_id") @db.Uuid
  startsAt  DateTime @map("starts_at") @db.Timestamptz(3)
  endsAt    DateTime @map("ends_at")   @db.Timestamptz(3)
  reason    String?
  @@index([tenantId, staffId, startsAt])
  @@map("time_off")
}

model Holiday {               // business-wide closure, UTC range
  id        String   @id @default(uuid(7)) @db.Uuid
  tenantId  String   @map("tenant_id") @db.Uuid
  startsAt  DateTime @map("starts_at") @db.Timestamptz(3)
  endsAt    DateTime @map("ends_at")   @db.Timestamptz(3)
  name      String
  @@index([tenantId, startsAt])
  @@map("holiday")
}
```

## Time rules (1.12)

**Everything time-related is UTC in the database and in the API. The frontend converts.** No timezone is stored, chosen or sent.

| Concept                                         | Stored as                                | Frontend's job                                                                                                                          |
| ----------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Appointment, time off, hold expiry, audit times | `timestamptz(3)`, UTC                    | Show in local time; send UTC.                                                                                                           |
| Working hours                                   | UTC weekday + UTC `time` + `durationMin` | Owner enters "Mon 09:00–17:00"; the frontend sends `{ weekday: 1, startTime: "03:30", durationMin: 480 }`. On display it converts back. |
| Holiday                                         | `starts_at` / `ends_at` UTC range        | Owner picks "26 Jan"; the frontend sends that local day as UTC: `2026-01-25T18:30:00Z` → `2026-01-26T18:30:00Z`.                        |
| Time off entered as days                        | UTC range                                | Same as holidays.                                                                                                                       |

**Why `durationMin` instead of an end time:** a local shift can cross UTC midnight. 04:00–07:00 IST is Sunday 22:30 UTC + 180 min, which runs into Monday UTC. Start + duration stores that as one row with no special case. The backend expands each row into UTC ranges for the requested window, including a row that starts on the previous UTC weekday and runs into the window.

**Cases to test:**

- A working-hours row that runs past UTC midnight produces one continuous range across two UTC days.
- A holiday range from 18:30Z to 18:30Z removes exactly the slots inside it, across two UTC dates.
- API input without `Z` (e.g. `2026-12-01T09:00:00`) → 400.

## Money rules (1.12)

- INR only. `priceMinor`, `depositMinor` are integer **paise**; `0 ≤ depositMinor ≤ priceMinor`. No currency column.
- Format with `Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })` → `₹1,23,456.00`; never hand-roll `/100` formatting in templates.
- Deposit policy (Owner only): `fixed` per service, or `percent` of price rounded **half-up to the paisa**.
- (Stretch) GST: if added later, store tax as its own paise column; never derive it from floats.

## API

| Method  | Path                       | Who                                                                             |
| ------- | -------------------------- | ------------------------------------------------------------------------------- |
| CRUD    | `/services`                | Owner, Manager (read: any member; public read via F06)                          |
| PUT     | `/staff/:id/services`      | Owner, Manager                                                                  |
| GET/PUT | `/staff/:id/working-hours` | Owner, Manager, or the staff member themself. PUT replaces the week atomically. |
| CRUD    | `/staff/:id/time-off`      | Owner, Manager, the staff member                                                |
| CRUD    | `/holidays`                | Owner, Manager                                                                  |

## Validation

- Working-hours rows of the same staff must not overlap once expanded to minutes of the week (check in the service; ranges are `[weekday·1440 + start, +durationMin)`, wrapping at the end of the week).
- Time off `endsAt > startsAt`, max 90 days.
- Creating time off or a holiday that overlaps confirmed bookings → `409 CONFLICTS_WITH_BOOKINGS` with the list, unless `?force=true` by Owner/Manager (then bookings are flagged, not auto-cancelled).
- Every change invalidates availability cache for that staff/tenant (F16).

## Acceptance criteria

- Unit tests for expanding UTC working-hours rows into ranges, including rows that cross UTC midnight and the Sunday→Monday wrap.
- Price `199.99` sent as a float is rejected; API accepts only integer paise. Timestamps without `Z`/offset are rejected.

## Implementation summary (v1)

### What was built

| Item                                                                   | Status      | Where                                                                             | Notes                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Service`, `StaffService`, `WorkingHours`, `TimeOff`, `Holiday` models | ✅          | `prisma/schema.prisma`, migration `20261222140600_add_catalog_and_schedules`      | All with `tenant_id` FK + RLS `tenant_isolation`; indexes as specified. CHECK constraints: duration 15–480, `0 ≤ deposit ≤ price`, weekday 1–7, hours duration 1–1440, `valid_to > valid_from`, `ends_at > starts_at`. `createdAt`/`updatedAt` on service, time off, holiday. |
| `/services` CRUD                                                       | ✅          | `catalog/services.{controller,service}.ts`, `repositories/services.repository.ts` | Read: any member (`?active=false` for deactivated). Create/update/delete: `@Roles(OWNER, MANAGER)`. `DELETE` deactivates (204, idempotent). Audited `service.created/updated/deactivated`.                                                                                    |
| `PUT /staff/:id/services`                                              | ✅          | `catalog/staff-schedule.controller.ts`, `services.service.ts`                     | Owner/Manager. Replaces the set; every id must be an active service of the tenant (404 otherwise); duplicate ids → 400. Also `GET /staff/:id/services` (any member). Audited `staff.services_replaced`.                                                                       |
| `GET/PUT /staff/:id/working-hours`                                     | ✅          | `staff-schedule.controller.ts`, `schedules.service.ts`, `working-hours.ts`        | `@UsePolicy(SchedulePolicy, 'manage')`. PUT replaces the week atomically under a `FOR UPDATE` lock on the calendar. Rows are `{ weekday, startTime: "HH:MM", durationMin, validFrom?, validTo? }` (UTC). Audited `staff.working_hours_replaced`.                              |
| `/staff/:id/time-off` CRUD                                             | ✅          | same                                                                              | `@UsePolicy(SchedulePolicy, 'manage')`. `?from&to` overlap filter. Audited `time_off.created/updated/deleted`.                                                                                                                                                                |
| `/holidays` CRUD                                                       | ✅          | `catalog/holidays.{controller,service}.ts`                                        | Read: any member (`?from&to`); changes: Owner/Manager. Audited `holiday.created/updated/deleted`.                                                                                                                                                                             |
| Working-hours overlap check (minutes of the week, wrapping)            | ✅          | `working-hours.ts` `windowsOverlap()` / `findOverlap()`                           | 422 `WORKING_HOURS_OVERLAP` naming the two `items[i]`. Rows whose validity periods don't meet never clash.                                                                                                                                                                    |
| Expanding UTC rows into ranges                                         | ✅          | `working-hours.ts` `expandWorkingHours()`                                         | Includes rows starting the UTC day before the window; clips to validity and window; merges touching ranges. For F06 tests / non-SQL callers (F06 does the same in SQL).                                                                                                       |
| Time off `endsAt > startsAt`, ≤ 90 days                                | ✅          | `catalog.rules.ts` `assertTimeRange()`                                            | 422 `INVALID_TIME_RANGE`, checked against the merged record on PATCH.                                                                                                                                                                                                         |
| Money: integer paise, `0 ≤ deposit ≤ price`                            | ✅          | `catalog.schemas.ts`, `catalog.rules.ts`                                          | Floats / strings → 400; deposit > price → 422 `DEPOSIT_EXCEEDS_PRICE` (create and merged PATCH). Price capped at ₹1 crore (`MAX_PRICE_MINOR`).                                                                                                                                |
| Percent deposit rounded half-up to the paisa                           | ✅ (helper) | `shared/money/money.ts` `percentOfPaise()`                                        | Integer basis points, BigInt maths. The Owner-only deposit-policy endpoint is F10's (`PUT /tenants/current/deposit-policy`, F03).                                                                                                                                             |
| Timestamps without `Z` → 400                                           | ✅          | `utcInstantSchema` everywhere                                                     | Offsets (`+05:30`) refused too.                                                                                                                                                                                                                                               |
| `SchedulePolicy` (F03 rule A1)                                         | ✅          | `authorization/policies/schedule.policy.ts`                                       | `read`: Owner/Manager/Receptionist any calendar, Staff own only (404). `change`: Owner/Manager any, everyone their own; Receptionist on another → 403, Staff → 404.                                                                                                           |
| `409 CONFLICTS_WITH_BOOKINGS` + `?force=true`                          | ⏭️          | marked in `schedules.service.ts`, `holidays.service.ts`                           | No bookings until F07.                                                                                                                                                                                                                                                        |
| Availability cache invalidation (F16)                                  | ⏭️          | marked `// F16:` in each write                                                    | No cache yet.                                                                                                                                                                                                                                                                 |
| GST column                                                             | ⏭️          | —                                                                                 | Stretch goal, not needed.                                                                                                                                                                                                                                                     |

### Decisions that differ from the spec

- **One `CatalogModule`** (`src/modules/catalog/`) holds services, staff services, working hours, time off and holidays; it imports `TenancyModule` for `StaffRepository` and exports its repositories for F06.
- **Services are never hard-deleted.** `DELETE /services/:id` sets `active = false` (bookings in F07 will reference services); `PATCH { active: true }` restores it. `staff_service` rows are kept, so reactivating restores who offers it.
- **Receptionists read every calendar's schedule** (F03 rule A1) but change only their own; the spec's API table lists only Owner, Manager and the member for changes, which this keeps.
- **Staff get 404, not 403, for another calendar** (A1), decided before the calendar is loaded, so existence never leaks. Receptionists (who can see it) get 403.
- **Range errors are 422 `INVALID_TIME_RANGE` from the service**, not 400 from the schema, so create and PATCH (merged with the stored record) answer the same way. Format errors (missing `Z`, bad `HH:MM`) stay 400.
- **Holidays are capped at 366 days** (the spec gives no limit; time off keeps 90).
- **`validFrom`/`validTo` clip each occurrence** (an occurrence straddling `validFrom` starts at `validFrom`), and windows with disjoint validity never count as overlapping, so summer/winter hours can coexist.
- **`staff_service` keeps the spec's primary key `(staff_id, service_id)`** and adds `(tenant_id, service_id)` for "who offers this service".
- **Tenant FKs on every new table** (not only `service`/`holiday`), per the F01 convention.

### New scripts, env vars and dependencies

- Migration `20261222140600_add_catalog_and_schedules` (tables, CHECK constraints, RLS).
- Error codes: `DEPOSIT_EXCEEDS_PRICE`, `WORKING_HOURS_OVERLAP`, `INVALID_TIME_RANGE`.
- Helper: `percentOfPaise()` in `shared/money`; `StaffRepository.lockById()`.
- Dependency: `@date-fns/utc` (UTC calendar maths for working hours). No new env vars.

### Tests

- Unit: `catalog/working-hours.spec.ts` (HH:MM parsing, overlap incl. midnight and Sunday→Monday wrap, validity; expansion incl. a row past UTC midnight, the previous-day row, clipping, merging), `catalog/catalog.rules.spec.ts`, `authorization/policies/schedule.policy.spec.ts`, `shared/money/money.spec.ts` (half-up percent).
- E2E: `test/catalog.e2e-spec.ts` (21 cases): roles per endpoint, float price 400, deposit 422, deactivate, staff services (unknown/inactive/foreign ids), working hours replace/overlap/validation/A1, time off CRUD + missing `Z` + range limits + A1, holidays across two UTC dates, cross-tenant 404s, audit entries.
- Final counts: **unit 231 passed** (33 files), **e2e 148 passed** (13 files). Format, lint, typecheck, build clean; `prisma migrate diff` shows no drift.

### Acceptance criteria

| Criterion                                                                                                                | Status  | How verified                                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------- |
| Unit tests for expanding UTC working-hours rows into ranges, incl. rows crossing UTC midnight and the Sunday→Monday wrap | ✅      | `working-hours.spec.ts` "expandWorkingHours"                                             |
| A working-hours row past UTC midnight → one continuous range across two UTC days                                         | ✅      | unit "a row past UTC midnight is one continuous range…"; e2e stores Sun 22:30 + 180      |
| A holiday 18:30Z → 18:30Z removes exactly the slots inside it, across two UTC dates                                      | ✅ / ⏳ | e2e stores and filters it exactly (half-open); slot removal is F06's availability search |
| Price `199.99` as a float is rejected; only integer paise                                                                | ✅      | e2e "money is integer paise only"                                                        |
| Timestamps without `Z`/offset are rejected                                                                               | ✅      | e2e time off and holidays (400)                                                          |
| Creating time off / a holiday over confirmed bookings → 409 `CONFLICTS_WITH_BOOKINGS` unless `?force=true`               | ⏳      | Needs bookings (F07)                                                                     |
| Every change invalidates the availability cache                                                                          | ⏳      | Needs the cache (F16); spots marked                                                      |

### Follow-ups for later features

- **F06:** expand `working_hours` in SQL as the spec describes (`expandWorkingHours()` is the reference for its tests); skip inactive services/calendars and services a calendar doesn't offer (`staff_service`); add the GiST index on `time_off`.
- **F07:** `409 CONFLICTS_WITH_BOOKINGS` with the list, and `?force=true` for Owner/Manager (flag bookings) on time-off and holiday create/update; decide what deactivating a service does to future bookings.
- **F10:** Owner-only deposit policy (`fixed` / `percent` via `percentOfPaise()`).
- **F16:** per-calendar version bump on working hours / staff services / time off; tenant bump on holidays and service duration/buffer changes.
