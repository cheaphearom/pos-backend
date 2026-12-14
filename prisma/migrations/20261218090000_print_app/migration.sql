-- CreateEnum
CREATE TYPE "PrintJobKind" AS ENUM ('RECEIPT', 'CASHIER_COPY', 'KITCHEN', 'REPORT', 'TEST');

-- CreateEnum
CREATE TYPE "PrintJobStatus" AS ENUM ('QUEUED', 'SENT', 'PRINTED', 'FAILED');

-- AlterTable
ALTER TABLE "printers" ADD COLUMN     "last_check_at" TIMESTAMP(3),
ADD COLUMN     "last_error" VARCHAR(200),
ADD COLUMN     "last_print_at" TIMESTAMP(3),
ADD COLUMN     "reachable" BOOLEAN;

-- CreateTable
CREATE TABLE "print_agents" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "key_hash" VARCHAR(64) NOT NULL,
    "version" VARCHAR(30),
    "os" VARCHAR(60),
    "last_seen_at" TIMESTAMP(3),
    "last_ip" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "print_pair_codes" (
    "code" VARCHAR(6) NOT NULL,
    "store_id" UUID NOT NULL,
    "created_by" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_pair_codes_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "print_jobs" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "printer_id" UUID NOT NULL,
    "kind" "PrintJobKind" NOT NULL,
    "status" "PrintJobStatus" NOT NULL DEFAULT 'QUEUED',
    "client_key" VARCHAR(80),
    "image" BYTEA,
    "title" VARCHAR(120),
    "copies" INTEGER NOT NULL DEFAULT 1,
    "open_drawer" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" VARCHAR(200),
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),
    "done_at" TIMESTAMP(3),

    CONSTRAINT "print_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "print_agents_key_hash_key" ON "print_agents"("key_hash");

-- CreateIndex
CREATE INDEX "print_agents_store_id_idx" ON "print_agents"("store_id");

-- CreateIndex
CREATE UNIQUE INDEX "print_jobs_client_key_key" ON "print_jobs"("client_key");

-- CreateIndex
CREATE INDEX "print_jobs_store_id_status_created_at_idx" ON "print_jobs"("store_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "print_jobs_created_at_idx" ON "print_jobs"("created_at");

-- AddForeignKey
ALTER TABLE "print_agents" ADD CONSTRAINT "print_agents_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "print_pair_codes" ADD CONSTRAINT "print_pair_codes_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_printer_id_fkey" FOREIGN KEY ("printer_id") REFERENCES "printers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

