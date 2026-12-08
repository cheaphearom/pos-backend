-- Prices per sale type (dine-in, take-away, app orders) in each store group: the product's price and its size /
-- add-on prices. None = the group's walk-in price. Nothing existing changes.

-- CreateEnum
CREATE TYPE "SaleType" AS ENUM ('DINE_IN', 'TAKEAWAY', 'APP');

-- CreateTable
CREATE TABLE "sale_type_prices" (
    "sale_type" "SaleType" NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sale_type_prices_pkey" PRIMARY KEY ("sale_type","group_id","product_id")
);

-- CreateTable
CREATE TABLE "sale_type_options" (
    "id" UUID NOT NULL,
    "sale_type" "SaleType" NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "option_id" UUID NOT NULL,
    "price_delta" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sale_type_options_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sale_type_prices_group_id_product_id_idx" ON "sale_type_prices"("group_id", "product_id");

-- CreateIndex
CREATE INDEX "sale_type_prices_product_id_idx" ON "sale_type_prices"("product_id");

-- CreateIndex
CREATE INDEX "sale_type_options_group_id_product_id_idx" ON "sale_type_options"("group_id", "product_id");

-- CreateIndex
CREATE INDEX "sale_type_options_product_id_idx" ON "sale_type_options"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "sale_type_options_sale_type_group_id_product_id_option_id_key" ON "sale_type_options"("sale_type", "group_id", "product_id", "option_id");

-- AddForeignKey
ALTER TABLE "sale_type_prices" ADD CONSTRAINT "sale_type_prices_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_type_prices" ADD CONSTRAINT "sale_type_prices_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_type_options" ADD CONSTRAINT "sale_type_options_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_type_options" ADD CONSTRAINT "sale_type_options_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_type_options" ADD CONSTRAINT "sale_type_options_option_id_fkey" FOREIGN KEY ("option_id") REFERENCES "modifier_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;

