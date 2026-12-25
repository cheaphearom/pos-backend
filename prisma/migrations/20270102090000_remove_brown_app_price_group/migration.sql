-- BROWN App orders are priced by the ordering store (its store group's price group -> ALL-P -> normal price):
-- the BROWN APP price group (kind APP) and its prices are removed.
DELETE FROM "price_groups" WHERE "kind" = 'APP'; -- group_prices / group_options rows go with it (ON DELETE CASCADE)
ALTER TYPE "PriceGroupKind" RENAME TO "PriceGroupKind_old";
CREATE TYPE "PriceGroupKind" AS ENUM ('STORE', 'ALL', 'PARTNER');
ALTER TABLE "price_groups" ALTER COLUMN "kind" DROP DEFAULT;
ALTER TABLE "price_groups" ALTER COLUMN "kind" TYPE "PriceGroupKind" USING ("kind"::text::"PriceGroupKind");
ALTER TABLE "price_groups" ALTER COLUMN "kind" SET DEFAULT 'STORE';
DROP TYPE "PriceGroupKind_old";
