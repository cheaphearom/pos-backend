-- CreateTable
CREATE TABLE "printers" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "host" VARCHAR(253) NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 9100,
    "paper_width" INTEGER NOT NULL DEFAULT 80,
    "receipts" BOOLEAN NOT NULL DEFAULT true,
    "kitchen" BOOLEAN NOT NULL DEFAULT false,
    "station_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "open_drawer" BOOLEAN NOT NULL DEFAULT false,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "note" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "printers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "printers_store_id_name_key" ON "printers"("store_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "printers_store_id_host_port_key" ON "printers"("store_id", "host", "port");

-- AddForeignKey
ALTER TABLE "printers" ADD CONSTRAINT "printers_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

