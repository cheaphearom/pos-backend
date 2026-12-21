-- BROWN checkouts page: list a store's checkouts by time
CREATE INDEX "brown_checkouts_store_id_created_at_idx" ON "brown_checkouts"("store_id", "created_at");
