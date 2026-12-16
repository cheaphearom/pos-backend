-- "Scan with BROWN App" member QR on the customer display
CREATE TABLE "brown_member_links" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "store_id" UUID NOT NULL,
    "user_id" UUID,
    "status" VARCHAR(10) NOT NULL DEFAULT 'WAITING',
    "customer_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "linked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "brown_member_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "brown_member_links_code_key" ON "brown_member_links"("code");
CREATE INDEX "brown_member_links_created_at_idx" ON "brown_member_links"("created_at");
