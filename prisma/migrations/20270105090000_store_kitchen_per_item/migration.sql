-- Kitchen / bar tickets: one slip per item, numbered across the order (1/3, 2/3, 3/3)
ALTER TABLE "stores" ADD COLUMN "kitchen_per_item" BOOLEAN NOT NULL DEFAULT false;
