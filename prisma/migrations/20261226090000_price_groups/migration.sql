-- Price groups: named price lists. Each store group uses one STORE price group (one store group per price group);
-- the APP price group (BROWN APP) prices every BROWN App order in every store.
CREATE TYPE "PriceGroupKind" AS ENUM ('STORE', 'APP');

CREATE TABLE "price_groups" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "kind" "PriceGroupKind" NOT NULL DEFAULT 'STORE',
    "note" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "price_groups_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "price_groups_code_key" ON "price_groups"("code");
CREATE UNIQUE INDEX "price_groups_name_key" ON "price_groups"("name");

ALTER TABLE "store_groups" ADD COLUMN "price_group_id" UUID;
CREATE UNIQUE INDEX "store_groups_price_group_id_key" ON "store_groups"("price_group_id");
ALTER TABLE "store_groups" ADD CONSTRAINT "store_groups_price_group_id_fkey" FOREIGN KEY ("price_group_id") REFERENCES "price_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Every store group gets its own price group, with the same code and name, holding the prices it had
INSERT INTO "price_groups" ("id", "code", "name", "updated_at")
SELECT gen_random_uuid(), "code", "name", now() FROM "store_groups";
UPDATE "store_groups" sg SET "price_group_id" = pg."id" FROM "price_groups" pg WHERE pg."code" = sg."code";

-- The BROWN APP price group
INSERT INTO "price_groups" ("id", "code", "name", "kind", "note", "updated_at")
VALUES (gen_random_uuid(),
        CASE WHEN EXISTS (SELECT 1 FROM "price_groups" WHERE "code" = 'APP') THEN 'BROWN-APP' ELSE 'APP' END,
        CASE WHEN EXISTS (SELECT 1 FROM "price_groups" WHERE "name" = 'BROWN APP') THEN 'BROWN APP prices' ELSE 'BROWN APP' END,
        'APP', 'Every BROWN App order, in every store', now());

-- group_prices: by price group
ALTER TABLE "group_prices" ADD COLUMN "price_group_id" UUID;
UPDATE "group_prices" gp SET "price_group_id" = sg."price_group_id" FROM "store_groups" sg WHERE sg."id" = gp."group_id";
ALTER TABLE "group_prices" DROP CONSTRAINT "group_prices_pkey";
ALTER TABLE "group_prices" DROP CONSTRAINT "group_prices_group_id_fkey";
ALTER TABLE "group_prices" DROP COLUMN "group_id";
ALTER TABLE "group_prices" ALTER COLUMN "price_group_id" SET NOT NULL;
ALTER TABLE "group_prices" ADD CONSTRAINT "group_prices_pkey" PRIMARY KEY ("price_group_id", "product_id");
ALTER TABLE "group_prices" ADD CONSTRAINT "group_prices_price_group_id_fkey" FOREIGN KEY ("price_group_id") REFERENCES "price_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- group_options: by price group
ALTER TABLE "group_options" ADD COLUMN "price_group_id" UUID;
UPDATE "group_options" go SET "price_group_id" = sg."price_group_id" FROM "store_groups" sg WHERE sg."id" = go."group_id";
DROP INDEX "group_options_group_id_product_id_option_id_key";
ALTER TABLE "group_options" DROP CONSTRAINT "group_options_group_id_fkey";
ALTER TABLE "group_options" DROP COLUMN "group_id";
ALTER TABLE "group_options" ALTER COLUMN "price_group_id" SET NOT NULL;
CREATE UNIQUE INDEX "group_options_price_group_id_product_id_option_id_key" ON "group_options"("price_group_id", "product_id", "option_id");
ALTER TABLE "group_options" ADD CONSTRAINT "group_options_price_group_id_fkey" FOREIGN KEY ("price_group_id") REFERENCES "price_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The old App prices per store group move to BROWN APP. A product priced for the app in several store groups takes
-- the prices of the group with the most stores.
WITH app_rows AS (
  SELECT "product_id", "group_id" FROM "sale_type_prices" WHERE "sale_type" = 'APP'
  UNION SELECT "product_id", "group_id" FROM "sale_type_options" WHERE "sale_type" = 'APP'
), sizes AS (
  SELECT "group_id", count(*) AS n FROM "stores" WHERE "group_id" IS NOT NULL GROUP BY "group_id"
), pick AS (
  SELECT DISTINCT ON (a."product_id") a."product_id", a."group_id"
  FROM app_rows a LEFT JOIN sizes z ON z."group_id" = a."group_id"
  ORDER BY a."product_id", coalesce(z.n, 0) DESC, a."group_id"
), app AS (SELECT "id" FROM "price_groups" WHERE "kind" = 'APP'),
ins_prices AS (
  INSERT INTO "group_prices" ("price_group_id", "product_id", "price", "updated_at")
  SELECT app."id", s."product_id", s."price", now()
  FROM "sale_type_prices" s JOIN pick ON pick."product_id" = s."product_id" AND pick."group_id" = s."group_id", app
  WHERE s."sale_type" = 'APP'
  RETURNING 1
)
INSERT INTO "group_options" ("id", "price_group_id", "product_id", "option_id", "price_delta", "is_default", "updated_at")
SELECT gen_random_uuid(), app."id", o."product_id", o."option_id", o."price_delta", o."is_default", now()
FROM "sale_type_options" o JOIN pick ON pick."product_id" = o."product_id" AND pick."group_id" = o."group_id", app
WHERE o."sale_type" = 'APP';

DELETE FROM "sale_type_options" WHERE "sale_type" = 'APP';
DELETE FROM "sale_type_prices" WHERE "sale_type" = 'APP';

-- A store in a group sells at its group's price group (no price group: the normal prices)
CREATE OR REPLACE FUNCTION inventory_group_price() RETURNS trigger AS $$
DECLARE g UUID; pg UUID;
BEGIN
  SELECT s.group_id, sg.price_group_id INTO g, pg FROM stores s LEFT JOIN store_groups sg ON sg.id = s.group_id WHERE s.id = NEW.store_id;
  IF g IS NOT NULL THEN
    NEW.price_override := (SELECT price FROM group_prices WHERE price_group_id = pg AND product_id = NEW.product_id);
  ELSIF TG_OP = 'INSERT' THEN
    NEW.price_override := NULL;
  ELSIF NEW.price_override IS NOT NULL AND NEW.price_override IS DISTINCT FROM OLD.price_override THEN
    NEW.price_override := OLD.price_override;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
