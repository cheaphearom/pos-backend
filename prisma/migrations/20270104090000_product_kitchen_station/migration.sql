-- Kitchen station per product (by name, e.g. Hot Drink / Cold Drink): overrides the category's station
ALTER TABLE "products" ADD COLUMN "kitchen_station" VARCHAR(40);
