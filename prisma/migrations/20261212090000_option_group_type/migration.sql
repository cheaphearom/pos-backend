-- Drink option groups get a type: SIZE (the drink's size, with prices), MODIFIER (how it is made, no price:
-- sugar, ice) or ADDON (extras that add to the price: milk, extra shot).
CREATE TYPE "OptionGroupType" AS ENUM ('SIZE', 'MODIFIER', 'ADDON');

ALTER TABLE "modifier_groups" ADD COLUMN "type" "OptionGroupType" NOT NULL DEFAULT 'MODIFIER';

-- Existing groups: a group with a price on any option (normal, store group, store or delivery partner) is an add-on
UPDATE "modifier_groups" g SET "type" = 'ADDON'
 WHERE EXISTS (SELECT 1 FROM "modifier_options" o WHERE o."group_id" = g."id" AND o."price_delta" <> 0)
    OR EXISTS (SELECT 1 FROM "group_options" x JOIN "modifier_options" o ON o."id" = x."option_id" WHERE o."group_id" = g."id" AND x."price_delta" <> 0)
    OR EXISTS (SELECT 1 FROM "product_options" x JOIN "modifier_options" o ON o."id" = x."option_id" WHERE o."group_id" = g."id" AND x."price_delta" <> 0)
    OR EXISTS (SELECT 1 FROM "partner_options" x JOIN "modifier_options" o ON o."id" = x."option_id" WHERE o."group_id" = g."id" AND x."price_delta" <> 0);

-- The group named "Size" is the size group
UPDATE "modifier_groups" SET "type" = 'SIZE' WHERE lower("name") = 'size';
