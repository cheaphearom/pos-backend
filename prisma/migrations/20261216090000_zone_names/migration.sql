-- Zones become a plain name on each store (stores.zone, e.g. "Zone 21") instead of a zones table. A store
-- manager keeps a list of zone names (users.zones). Existing zones are copied over before the tables go:
-- each store keeps its zone's name and each manager keeps the names of their zones.

-- AlterTable
ALTER TABLE "stores" ADD COLUMN "zone" VARCHAR(80);
ALTER TABLE "users" ADD COLUMN "zones" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Copy the data
UPDATE "stores" s SET "zone" = z."name" FROM "zones" z WHERE s."zone_id" = z."id";
UPDATE "users" u SET "zones" = x."names"
  FROM (SELECT zu."user_id", array_agg(z."name" ORDER BY z."name") AS "names"
        FROM "zone_users" zu JOIN "zones" z ON z."id" = zu."zone_id" GROUP BY zu."user_id") x
  WHERE u."id" = x."user_id";

-- DropForeignKey
ALTER TABLE "stores" DROP CONSTRAINT "stores_zone_id_fkey";
ALTER TABLE "zone_users" DROP CONSTRAINT "zone_users_zone_id_fkey";
ALTER TABLE "zone_users" DROP CONSTRAINT "zone_users_user_id_fkey";

-- DropIndex
DROP INDEX "stores_zone_id_idx";

-- AlterTable
ALTER TABLE "stores" DROP COLUMN "zone_id";

-- DropTable
DROP TABLE "zone_users";
DROP TABLE "zones";

-- CreateIndex
CREATE INDEX "stores_zone_idx" ON "stores"("zone");
