-- The cashier printer of the till on each print app's PC (set on the Printers page; the till finds it by itself)
ALTER TABLE "print_agents" ADD COLUMN "receipt_printer_id" UUID;
ALTER TABLE "print_agents" ADD CONSTRAINT "print_agents_receipt_printer_id_fkey" FOREIGN KEY ("receipt_printer_id") REFERENCES "printers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "print_agents_receipt_printer_id_idx" ON "print_agents"("receipt_printer_id");
