-- Category icons (BROWN group_image / category_icon / category_active_icon)
ALTER TABLE "categories" ADD COLUMN "image_url" TEXT;
ALTER TABLE "categories" ADD COLUMN "active_image_url" TEXT;

-- Loyalty points per product and size
CREATE TABLE "product_points" (
    "product_id" UUID NOT NULL,
    "size" VARCHAR(60) NOT NULL DEFAULT '',
    "earn" INTEGER NOT NULL DEFAULT 0,
    "redeem" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "product_points_pkey" PRIMARY KEY ("product_id","size")
);
ALTER TABLE "product_points" ADD CONSTRAINT "product_points_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A sale line paid with points
ALTER TABLE "sale_items" ADD COLUMN "points_redeemed" INTEGER NOT NULL DEFAULT 0;

-- Category icons uploaded in the portal
CREATE TABLE "category_photos" (
    "category_id" UUID NOT NULL,
    "slot" VARCHAR(10) NOT NULL,
    "mime_type" VARCHAR(40) NOT NULL,
    "image" BYTEA NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "category_photos_pkey" PRIMARY KEY ("category_id","slot")
);
ALTER TABLE "category_photos" ADD CONSTRAINT "category_photos_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
