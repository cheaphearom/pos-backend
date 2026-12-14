-- Promotions: which channel they are sold on. Existing promotions stay on the tills only.
ALTER TABLE "promotions" ADD COLUMN "on_till" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "promotions" ADD COLUMN "on_brown" BOOLEAN NOT NULL DEFAULT false;
