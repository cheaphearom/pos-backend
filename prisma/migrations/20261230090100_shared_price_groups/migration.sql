-- Shared price groups. Prices are set only on price groups:
--  - a store group selects a price group, and several store groups can select the same one (e.g. ALL-P);
--  - ALL-P: stores whose store group selects none (or with no store group), and the fallback for a product missing in
--    the selected price group; then the normal price;
--  - DP-P: delivery partner orders in every store (missing: the store's walk-in price);
--  - each store chooses the delivery partners it sells on (was: per store group).
-- Removed: Dine-in / Take-away prices and per-store-group delivery partner prices (sale_type_*, partner_prices/options).

-- 1. Delivery partners per store: a store in a group takes its group's partners; a store without a group took every
--    partner's orders, so it gets every active partner.
CREATE TABLE "store_partners" (
    "store_id" UUID NOT NULL,
    "partner_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "store_partners_pkey" PRIMARY KEY ("store_id","partner_id")
);
CREATE INDEX "store_partners_partner_id_idx" ON "store_partners"("partner_id");
ALTER TABLE "store_partners" ADD CONSTRAINT "store_partners_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "store_partners" ADD CONSTRAINT "store_partners_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "store_partners" ("store_id", "partner_id")
SELECT s."id", gp."partner_id" FROM "stores" s JOIN "store_group_partners" gp ON gp."group_id" = s."group_id";
INSERT INTO "store_partners" ("store_id", "partner_id")
SELECT s."id", p."id" FROM "stores" s CROSS JOIN "delivery_partners" p WHERE s."group_id" IS NULL AND p."is_active";

-- 2. ALL-P and DP-P (a price group already coded ALL-P / DP-P becomes it, keeping its prices)
UPDATE "price_groups" SET "kind" = 'ALL' WHERE "code" = 'ALL-P' AND "kind" = 'STORE';
UPDATE "price_groups" SET "kind" = 'PARTNER' WHERE "code" = 'DP-P' AND "kind" = 'STORE';
INSERT INTO "price_groups" ("id", "code", "name", "kind", "note", "updated_at")
SELECT gen_random_uuid(), 'ALL-P',
       CASE WHEN EXISTS (SELECT 1 FROM "price_groups" WHERE "name" = 'All stores') THEN 'All stores (ALL-P)' ELSE 'All stores' END,
       'ALL', 'Every store whose store group selects no price group, and products missing in the selected one', now()
WHERE NOT EXISTS (SELECT 1 FROM "price_groups" WHERE "kind" = 'ALL');
INSERT INTO "price_groups" ("id", "code", "name", "kind", "note", "updated_at")
SELECT gen_random_uuid(), 'DP-P',
       CASE WHEN EXISTS (SELECT 1 FROM "price_groups" WHERE "name" = 'Delivery partners') THEN 'Delivery partners (DP-P)' ELSE 'Delivery partners' END,
       'PARTNER', 'Delivery partner orders (Grab, foodpanda...) in every store', now()
WHERE NOT EXISTS (SELECT 1 FROM "price_groups" WHERE "kind" = 'PARTNER');
-- a store group cannot select DP-P or BROWN APP
UPDATE "store_groups" SET "price_group_id" = NULL
WHERE "price_group_id" IN (SELECT "id" FROM "price_groups" WHERE "kind" IN ('PARTNER', 'APP'));

-- 3. Several store groups can now select the same price group
DROP INDEX "store_groups_price_group_id_key";
CREATE INDEX "store_groups_price_group_id_idx" ON "store_groups"("price_group_id");

-- 4. Old price tables and per-group partners
DROP TABLE "partner_options";
DROP TABLE "partner_prices";
DROP TABLE "sale_type_options";
DROP TABLE "sale_type_prices";
DROP TABLE "store_group_partners";
DROP TYPE "SaleType";

-- 5. A store's price: its store group's price group, else ALL-P, else the normal price (NULL), whatever the
--    application writes.
CREATE OR REPLACE FUNCTION inventory_group_price() RETURNS trigger AS $$
DECLARE pg UUID; allp UUID;
BEGIN
  SELECT sg.price_group_id INTO pg FROM stores s LEFT JOIN store_groups sg ON sg.id = s.group_id WHERE s.id = NEW.store_id;
  SELECT id INTO allp FROM price_groups WHERE kind = 'ALL' LIMIT 1;
  NEW.price_override := coalesce(
    (SELECT price FROM group_prices WHERE price_group_id = pg AND product_id = NEW.product_id),
    (SELECT price FROM group_prices WHERE price_group_id = allp AND product_id = NEW.product_id));
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- every store's prices again (stores without a group drop old store prices: they now sell at ALL-P / normal prices)
UPDATE "inventory" SET "price_override" = "price_override", "updated_at" = now();
