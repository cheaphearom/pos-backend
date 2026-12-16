-- BROWN code of an option (addon_code / modifier_code), set by the menu sync; BROWN orders may send it instead of the name
ALTER TABLE "modifier_options" ADD COLUMN "code" VARCHAR(40);
