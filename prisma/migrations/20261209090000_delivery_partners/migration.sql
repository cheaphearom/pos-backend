-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'DELIVERY_PARTNER';

-- AlterTable
ALTER TABLE "sales" ADD COLUMN     "partner_id" UUID,
ADD COLUMN     "partner_order_no" VARCHAR(40);

-- AlterTable: store groups get a short code (CITY, TOUR...). Existing groups: made from the name, kept unique.
ALTER TABLE "store_groups" ADD COLUMN     "code" VARCHAR(20);
UPDATE "store_groups" g SET "code" = c.code
FROM (
  SELECT id, base || CASE WHEN row_number() OVER (PARTITION BY base ORDER BY created_at, id) = 1 THEN ''
                          ELSE row_number() OVER (PARTITION BY base ORDER BY created_at, id)::text END AS code
  FROM (SELECT id, created_at, COALESCE(NULLIF(left(regexp_replace(upper(name), '[^A-Z0-9]', '', 'g'), 16), ''), 'GROUP') AS base FROM "store_groups") b
) c WHERE c.id = g.id;
ALTER TABLE "store_groups" ALTER COLUMN "code" SET NOT NULL;

-- CreateTable
CREATE TABLE "delivery_partners" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_partners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "partner_prices" (
    "partner_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "partner_prices_pkey" PRIMARY KEY ("partner_id","group_id","product_id")
);

-- CreateTable
CREATE TABLE "partner_options" (
    "id" UUID NOT NULL,
    "partner_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "option_id" UUID NOT NULL,
    "price_delta" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "partner_options_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "delivery_partners_code_key" ON "delivery_partners"("code");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_partners_name_key" ON "delivery_partners"("name");

-- CreateIndex
CREATE INDEX "partner_prices_group_id_product_id_idx" ON "partner_prices"("group_id", "product_id");

-- CreateIndex
CREATE INDEX "partner_prices_product_id_idx" ON "partner_prices"("product_id");

-- CreateIndex
CREATE INDEX "partner_options_group_id_product_id_idx" ON "partner_options"("group_id", "product_id");

-- CreateIndex
CREATE INDEX "partner_options_product_id_idx" ON "partner_options"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "partner_options_partner_id_group_id_product_id_option_id_key" ON "partner_options"("partner_id", "group_id", "product_id", "option_id");

-- CreateIndex
CREATE INDEX "sales_partner_id_created_at_idx" ON "sales"("partner_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "store_groups_code_key" ON "store_groups"("code");

-- AddForeignKey
ALTER TABLE "partner_prices" ADD CONSTRAINT "partner_prices_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_prices" ADD CONSTRAINT "partner_prices_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_prices" ADD CONSTRAINT "partner_prices_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_options" ADD CONSTRAINT "partner_options_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_options" ADD CONSTRAINT "partner_options_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_options" ADD CONSTRAINT "partner_options_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_options" ADD CONSTRAINT "partner_options_option_id_fkey" FOREIGN KEY ("option_id") REFERENCES "modifier_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales" ADD CONSTRAINT "sales_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

