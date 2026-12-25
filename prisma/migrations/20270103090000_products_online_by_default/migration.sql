-- Products are sold online (online menu, BROWN App orders) by default; staff can still turn it off per product.
ALTER TABLE "products" ALTER COLUMN "online_available" SET DEFAULT true;

-- Existing products for sale (not ingredients) are sold online too. updated_at changes so tills download them again.
UPDATE "products" SET "online_available" = true, "updated_at" = now()
WHERE "online_available" = false AND "is_ingredient" = false;
