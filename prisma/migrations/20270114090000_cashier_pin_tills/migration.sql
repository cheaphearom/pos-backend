-- AlterTable
ALTER TABLE "tills" ADD COLUMN     "name" VARCHAR(80),
ADD COLUMN     "revoked_at" TIMESTAMP(3),
ADD COLUMN     "set_up_at" TIMESTAMP(3),
ADD COLUMN     "set_up_by_name" VARCHAR(150),
ADD COLUMN     "token_hash" VARCHAR(64);

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "pin_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pin_hash" TEXT,
ADD COLUMN     "pin_locked_until" TIMESTAMP(3),
ALTER COLUMN "email" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "tills_token_hash_key" ON "tills"("token_hash");

