-- BROWN App member id on members (member QR and BROWN member API)
ALTER TABLE "customers" ADD COLUMN "brown_member_id" VARCHAR(40);
CREATE UNIQUE INDEX "customers_brown_member_id_key" ON "customers"("brown_member_id");
