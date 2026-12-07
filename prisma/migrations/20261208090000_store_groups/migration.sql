-- AlterTable
ALTER TABLE "stores" ADD COLUMN     "group_id" UUID;

-- CreateTable
CREATE TABLE "store_groups" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "note" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_prices" (
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_prices_pkey" PRIMARY KEY ("group_id","product_id")
);

-- CreateTable
CREATE TABLE "group_options" (
    "id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "option_id" UUID NOT NULL,
    "price_delta" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_options_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "store_groups_name_key" ON "store_groups"("name");

-- CreateIndex
CREATE INDEX "group_prices_product_id_idx" ON "group_prices"("product_id");

-- CreateIndex
CREATE INDEX "group_options_product_id_idx" ON "group_options"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_options_group_id_product_id_option_id_key" ON "group_options"("group_id", "product_id", "option_id");

-- CreateIndex
CREATE INDEX "stores_group_id_idx" ON "stores"("group_id");

-- AddForeignKey
ALTER TABLE "stores" ADD CONSTRAINT "stores_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_prices" ADD CONSTRAINT "group_prices_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_prices" ADD CONSTRAINT "group_prices_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_options" ADD CONSTRAINT "group_options_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_options" ADD CONSTRAINT "group_options_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_options" ADD CONSTRAINT "group_options_option_id_fkey" FOREIGN KEY ("option_id") REFERENCES "modifier_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Prices come from store groups, never from a store itself.
-- A store in a group: its price_override is always its group's price for the product (NULL = the normal price),
-- whatever the application writes. A store without a group: new listings use the normal price, and an old store
-- price can only be cleared (kept until the store is put in a group).
CREATE OR REPLACE FUNCTION inventory_group_price() RETURNS trigger AS $$
DECLARE g UUID;
BEGIN
  SELECT group_id INTO g FROM stores WHERE id = NEW.store_id;
  IF g IS NOT NULL THEN
    NEW.price_override := (SELECT price FROM group_prices WHERE group_id = g AND product_id = NEW.product_id);
  ELSIF TG_OP = 'INSERT' THEN
    NEW.price_override := NULL;
  ELSIF NEW.price_override IS NOT NULL AND NEW.price_override IS DISTINCT FROM OLD.price_override THEN
    NEW.price_override := OLD.price_override;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER inventory_group_price
  BEFORE INSERT OR UPDATE OF price_override ON inventory
  FOR EACH ROW EXECUTE FUNCTION inventory_group_price();

-- Admins who could change prices before keep that right (bulk, scheduled and size prices now need "pricing")
UPDATE "users" SET "permissions" = array_append("permissions", 'pricing')
WHERE 'products' = ANY("permissions") AND NOT 'pricing' = ANY("permissions");
