-- AlterTable
ALTER TABLE "stores" ADD COLUMN     "is_franchise" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "receipt_address" TEXT,
ADD COLUMN     "receipt_company" VARCHAR(150),
ADD COLUMN     "receipt_company_km" VARCHAR(150),
ADD COLUMN     "vat_tin" VARCHAR(30);

