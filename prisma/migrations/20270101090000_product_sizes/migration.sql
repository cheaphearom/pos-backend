-- Sizes of one drink (BROWN / LS items FD-0836-1S, -2S, -3S): one till tile with a size picker
ALTER TABLE "products" ADD COLUMN "base_code" VARCHAR(50), ADD COLUMN "base_name" VARCHAR(200), ADD COLUMN "size_name" VARCHAR(30);
CREATE INDEX "products_base_code_idx" ON "products"("base_code");
