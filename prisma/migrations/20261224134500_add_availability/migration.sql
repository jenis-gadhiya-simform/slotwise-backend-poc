-- CreateEnum
CREATE TYPE "booking_status" AS ENUM ('HELD', 'CONFIRMED', 'CANCELLED', 'EXPIRED', 'COMPLETED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "booking_source" AS ENUM ('ONLINE', 'STAFF');

-- AlterTable
ALTER TABLE "tenant" ADD COLUMN     "max_horizon_days" INTEGER NOT NULL DEFAULT 90,
ADD COLUMN     "min_notice_min" INTEGER NOT NULL DEFAULT 120,
ADD COLUMN     "slot_step_min" INTEGER NOT NULL DEFAULT 15;

-- CreateTable
CREATE TABLE "booking" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "staff_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "booking_status" NOT NULL,
    "hold_expires_at" TIMESTAMPTZ(3),
    "price_minor" INTEGER NOT NULL,
    "deposit_minor" INTEGER NOT NULL,
    "source" "booking_source" NOT NULL,
    "notes" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "booking_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_tenant_id_start_at_id_idx" ON "booking"("tenant_id", "start_at", "id");

-- CreateIndex
CREATE INDEX "booking_tenant_id_customer_id_start_at_idx" ON "booking"("tenant_id", "customer_id", "start_at");

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "booking_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "booking_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "booking_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "service"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Custom SQL (Prisma can't express these).
-- ---------------------------------------------------------------------------

ALTER TABLE "tenant"
  ADD CONSTRAINT "tenant_slot_step_min_check" CHECK ("slot_step_min" BETWEEN 5 AND 120),
  ADD CONSTRAINT "tenant_min_notice_min_check" CHECK ("min_notice_min" BETWEEN 0 AND 10080),
  ADD CONSTRAINT "tenant_max_horizon_days_check" CHECK ("max_horizon_days" BETWEEN 1 AND 365);

ALTER TABLE "booking"
  ADD CONSTRAINT "booking_range_check" CHECK ("end_at" > "start_at"),
  ADD CONSTRAINT "booking_hold_check" CHECK ("status" <> 'HELD' OR "hold_expires_at" IS NOT NULL),
  ADD CONSTRAINT "booking_money_check" CHECK ("price_minor" >= 0 AND "deposit_minor" BETWEEN 0 AND "price_minor");

-- GiST over (uuid, uuid, range) needs btree_gist (a trusted extension).
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Bookings that occupy time, searched by calendar + time window (F06). F07's
-- exclusion constraint uses the same shape.
CREATE INDEX "booking_busy_idx" ON "booking"
  USING gist ("tenant_id", "staff_id", tstzrange("start_at", "end_at", '[)'))
  WHERE "status" IN ('HELD', 'CONFIRMED');

-- Time off by calendar + time window (F06).
CREATE INDEX "time_off_staff_range_idx" ON "time_off"
  USING gist ("tenant_id", "staff_id", tstzrange("starts_at", "ends_at", '[)'));

-- Tenant data: grants come from the default privileges set in add_tenancy;
-- RLS limits the app role to its tenant.
ALTER TABLE "booking" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "booking"
  USING ("tenant_id" = app_current_tenant_id())
  WITH CHECK ("tenant_id" = app_current_tenant_id());
