-- BROWN checkout body: idempotency key, request hash and the app's extra fields
ALTER TABLE "brown_checkouts" ADD COLUMN "idempotency_key" VARCHAR(120);
ALTER TABLE "brown_checkouts" ADD COLUMN "request_hash" VARCHAR(64);
ALTER TABLE "brown_checkouts" ADD COLUMN "extra" JSONB;
CREATE UNIQUE INDEX "brown_checkouts_idempotency_key_key" ON "brown_checkouts"("idempotency_key");
