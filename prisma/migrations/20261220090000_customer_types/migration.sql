-- AlterTable
ALTER TABLE "coupon_campaigns" ADD COLUMN     "customer_type_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "type_id" UUID;

-- AlterTable
ALTER TABLE "promotions" ADD COLUMN     "customer_type_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "voucher_batches" ADD COLUMN     "customer_type_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "customer_types" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "note" VARCHAR(300),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_types_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customer_types_code_key" ON "customer_types"("code");

-- CreateIndex
CREATE INDEX "customers_type_id_idx" ON "customers"("type_id");

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_type_id_fkey" FOREIGN KEY ("type_id") REFERENCES "customer_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- The first member types; more can be added in the admin (Customers → Member types)
INSERT INTO "customer_types" ("id", "code", "name", "updated_at") VALUES
  (gen_random_uuid(), 'STAFF', 'STAFF', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'GSTAFF', 'GSTAFF', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'ISI', 'ISI', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'GISI', 'GISI', CURRENT_TIMESTAMP);
