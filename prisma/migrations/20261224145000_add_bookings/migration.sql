-- AlterTable
ALTER TABLE "booking" ADD COLUMN     "customer_account_id" UUID,
ADD COLUMN     "deposit_waived" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tenant" ADD COLUMN     "cancellation_window_hours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN     "staff_edit_past_hours" INTEGER NOT NULL DEFAULT 24;

-- CreateTable
CREATE TABLE "customer" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_account_id" UUID,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "phone_e164" TEXT,
    "marketing_opt_in" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "customer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_tenant_id_phone_e164_idx" ON "customer"("tenant_id", "phone_e164");

-- CreateIndex
CREATE INDEX "customer_tenant_id_email_idx" ON "customer"("tenant_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX "customer_tenant_id_customer_account_id_key" ON "customer"("tenant_id", "customer_account_id");

-- CreateIndex
CREATE INDEX "booking_customer_account_id_start_at_id_idx" ON "booking"("customer_account_id", "start_at", "id");

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "booking_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "booking_customer_account_id_fkey" FOREIGN KEY ("customer_account_id") REFERENCES "customer_account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer" ADD CONSTRAINT "customer_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer" ADD CONSTRAINT "customer_customer_account_id_fkey" FOREIGN KEY ("customer_account_id") REFERENCES "customer_account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Custom SQL (Prisma can't express these).
-- ---------------------------------------------------------------------------

ALTER TABLE "tenant"
  ADD CONSTRAINT "tenant_cancellation_window_hours_check" CHECK ("cancellation_window_hours" BETWEEN 0 AND 168),
  ADD CONSTRAINT "tenant_staff_edit_past_hours_check" CHECK ("staff_edit_past_hours" BETWEEN 0 AND 720);

-- No double bookings (F07): two bookings that occupy time can't overlap on
-- one calendar. '[)' = a 10:00-10:45 booking and one starting at 10:45 don't
-- conflict. A concurrent second insert or update fails with 23P01, whatever
-- the application checked before. Constraints see every row, RLS or not.
-- The WHERE can't use now(), so an expired HELD row still counts: the
-- create/reschedule transaction marks overlapping ones EXPIRED first.
ALTER TABLE "booking" ADD CONSTRAINT "booking_no_overlap"
  EXCLUDE USING gist ("staff_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("status" IN ('HELD', 'CONFIRMED'));

-- The customer account a request acts for, set per transaction by
-- TenantPrismaService.runAsCustomer(): SELECT set_config('app.account_id', $1, true).
CREATE FUNCTION app_current_account_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.account_id', true), '')::uuid $$;

GRANT EXECUTE ON FUNCTION app_current_account_id() TO slotwise_app, slotwise_admin;

-- A customer reads their own bookings across businesses (rule A2); writes
-- still go through the booking's tenant.
CREATE POLICY own_bookings ON "booking" FOR SELECT
  USING ("customer_account_id" = app_current_account_id());

ALTER TABLE "customer" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customer"
  USING ("tenant_id" = app_current_tenant_id())
  WITH CHECK ("tenant_id" = app_current_tenant_id());
