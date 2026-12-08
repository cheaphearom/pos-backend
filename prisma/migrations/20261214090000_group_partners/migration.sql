-- Which delivery partners each store group works with, and products a partner does not sell in a store group.
-- Every existing store group starts with every existing partner, and every product stays sold: nothing changes
-- until a partner is unticked on a group or a product is switched off for a partner.

-- CreateTable
CREATE TABLE "store_group_partners" (
    "group_id" UUID NOT NULL,
    "partner_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "store_group_partners_pkey" PRIMARY KEY ("group_id","partner_id")
);

-- CreateTable
CREATE TABLE "partner_unlisted" (
    "partner_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "partner_unlisted_pkey" PRIMARY KEY ("partner_id","group_id","product_id")
);

-- CreateIndex
CREATE INDEX "store_group_partners_partner_id_idx" ON "store_group_partners"("partner_id");

-- CreateIndex
CREATE INDEX "partner_unlisted_group_id_product_id_idx" ON "partner_unlisted"("group_id", "product_id");

-- CreateIndex
CREATE INDEX "partner_unlisted_product_id_idx" ON "partner_unlisted"("product_id");

-- AddForeignKey
ALTER TABLE "store_group_partners" ADD CONSTRAINT "store_group_partners_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "store_group_partners" ADD CONSTRAINT "store_group_partners_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_unlisted" ADD CONSTRAINT "partner_unlisted_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_unlisted" ADD CONSTRAINT "partner_unlisted_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "store_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_unlisted" ADD CONSTRAINT "partner_unlisted_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every existing group works with every existing partner (as before)
INSERT INTO "store_group_partners" ("group_id", "partner_id")
SELECT g."id", p."id" FROM "store_groups" g CROSS JOIN "delivery_partners" p;
