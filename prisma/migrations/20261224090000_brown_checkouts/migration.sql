-- BROWN App checkouts: /brown/quote saves the priced cart under a POS-made order number; /brown/orders must match it
CREATE TABLE "brown_checkouts" (
    "id" UUID NOT NULL,
    "order_no" VARCHAR(40) NOT NULL,
    "store_id" UUID NOT NULL,
    "service_type" VARCHAR(12) NOT NULL,
    "items" JSONB NOT NULL,
    "customer" JSONB,
    "total" DECIMAL(14,2) NOT NULL,
    "quote" JSONB NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "sale_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "ordered_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brown_checkouts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brown_checkouts_order_no_key" ON "brown_checkouts"("order_no");
CREATE INDEX "brown_checkouts_created_at_idx" ON "brown_checkouts"("created_at");
