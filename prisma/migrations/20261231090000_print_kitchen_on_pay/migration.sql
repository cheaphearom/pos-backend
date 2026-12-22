-- Kitchen / bar tickets print when the cashier presses Pay (before payment)
ALTER TABLE "stores" ADD COLUMN "print_kitchen_on_pay" BOOLEAN NOT NULL DEFAULT false;
