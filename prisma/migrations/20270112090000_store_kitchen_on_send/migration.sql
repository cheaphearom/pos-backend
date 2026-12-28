-- Kitchen / bar tickets with the till's Send order button (only the changes since the last send)
ALTER TABLE "stores" ADD COLUMN "print_kitchen_on_send" BOOLEAN NOT NULL DEFAULT false;
