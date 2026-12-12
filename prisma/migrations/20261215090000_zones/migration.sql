-- Zones group stores by area (e.g. Zone 21 with 4 stores). A store manager assigned to a zone can open every
-- store in it. Existing stores start with no zone and managers keep their store-by-store access.

-- CreateTable
CREATE TABLE "zones" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "note" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "zones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "zone_users" (
    "zone_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "zone_users_pkey" PRIMARY KEY ("zone_id","user_id")
);

-- AlterTable
ALTER TABLE "stores" ADD COLUMN "zone_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "zones_code_key" ON "zones"("code");

-- CreateIndex
CREATE UNIQUE INDEX "zones_name_key" ON "zones"("name");

-- CreateIndex
CREATE INDEX "zone_users_user_id_idx" ON "zone_users"("user_id");

-- CreateIndex
CREATE INDEX "stores_zone_id_idx" ON "stores"("zone_id");

-- AddForeignKey
ALTER TABLE "stores" ADD CONSTRAINT "stores_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "zones"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "zone_users" ADD CONSTRAINT "zone_users_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "zones"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "zone_users" ADD CONSTRAINT "zone_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
