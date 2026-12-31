# POS System — Backend (API)

The API of a multi-store point of sale for shops and cafés: checkout, stock, transfers, loyalty, wallet cards,
coupons and vouchers, café orders and online ordering, member app, bakery production, cashier controls, riel cash,
X/Z reports, an **integration API** for other systems, and **monitoring with ML anomaly detection** and Telegram
alerts.

| Part | Technology |
|---|---|
| API | Node.js 22, **NestJS 11**, TypeScript |
| Database | **PostgreSQL 16** with Prisma ORM |
| Background jobs and cache | **Redis 7** with BullMQ (webhook delivery) |
| Logs and monitoring | JSON logs (pino), Grafana Alloy → Loki, ML anomaly detector ([ml-detector](https://github.com/cheaphearom/ml-detector)), Telegram alerts |
| Deployment | Docker, Cloudflare Tunnel (`deploy/`) |

The web app is the separate **pos-frontend** project (Vue 3, hosted on Cloudflare Workers). The full feature guide
(how the POS, café mode, wallet, riel cash, X/Z reports… work) is in pos-frontend `docs/FEATURES.md`.

```
pos-backend/
├── prisma/            schema.prisma, migrations, seed.ts (demo data), bootstrap.mjs (first admin)
├── src/               one folder per area: auth, users, stores, products, inventory, sales, shifts, reports,
│                      customers, wallet, coupons, vouchers, promotions, payments (KHQR), kitchen, recipes,
│                      production, online, member, audit, registers (X/Z), integrations, webhooks, common,
│                      logging (JSON logs), monitoring (status, metrics), chaos (test faults, development only)
├── monitoring/        TESTING.md: the 15-minute alert test (the detector: github.com/cheaphearom/ml-detector)
├── scripts/           load.mjs (till traffic), chaos.mjs (switch a test fault on / off)
├── test/smoke.mjs     end-to-end test of the whole API
├── deploy/            production: Docker stack, Cloudflare Tunnel, nightly backups, Alloy (see deploy/README.md)
└── docker-compose.yml PostgreSQL + Redis for development (docker-compose.monitoring.yml: Alloy → Loki)
```

## Deploy to production

See **[deploy/README.md](deploy/README.md)**: one server with Docker (database, API, nightly backups) and Cloudflare
Tunnel for `api.yourcafe.com` with HTTPS, no open ports. The first super admin comes from `ADMIN_EMAIL` /
`ADMIN_PASSWORD`; demo data is not loaded in production.

## Quick start (development)

Requirements: Node.js 20+ and Docker (for PostgreSQL and Redis).

```bash
docker compose up -d
```

```bash
npm install
```

```bash
cp .env.example .env
```

```bash
npm run db:migrate
```

```bash
npm run db:seed
```

```bash
npm run dev
```

- API: http://localhost:3000/api/v1
- **Interactive API docs (Swagger): http://localhost:3000/docs**
- Health check: http://localhost:3000/health

The web app (POS, admin, online ordering, member app) is the separate **pos-frontend** project: run it with
`npm run dev` there; it calls this API on `localhost:3000`.

Demo logins (password `Password@123`):

| Email | Role | Stores |
|---|---|---|
| admin@pos.local | SUPER_ADMIN | all |
| manager.pp@pos.local | STORE_MANAGER | PP01, PP02 |
| manager.sr@pos.local | STORE_MANAGER | SR01 |
| cashier1@pos.local / cashier2@ / cashier3@ | CASHIER | PP01 / PP02 / SR01 |

Demo manager approval PINs: manager.pp **2580**, manager.sr **1397**, admin **9024**.

## After pulling new code

New versions often add database tables. Stop the running API first (on Windows the running server locks
Prisma's engine file), then:

```bash
npm install
```

```bash
npm run db:migrate
```

If TypeScript says things like `Property 'walletCard' does not exist on type 'PrismaService'`, the Prisma client is
out of date: stop the API and run `npm run db:generate`.

## Tests

```bash
npm test
```

```bash
npm run db:reset
```

```bash
npm run test:smoke
```

```bash
npm run test:stores
```

```bash
npm run test:store-groups
```

```bash
npm run test:zones
npm run test:printers
npm run test:print-app
npm run test:brown-orders
npm run test:member-types
```

```bash
npm run test:partners
```

```bash
npm run test:option-types
```

```bash
npm run test:price-groups
```

`npm test` runs the unit tests (prices, promotions, coupons, recipes, riel rounding, KHQR, logging and privacy,
monitoring, fault injection). `npm run test:smoke` is the end-to-end test of the whole API (about 300 checks); it
needs the API running on fresh demo data (`npm run db:reset`), and so does `npm run test:stores` (products per
store). `npm run test:store-groups` (store groups and their price group) `npm run test:partners` (delivery partners) `npm run test:option-types`
(size / modifier / add-on) `npm run test:price-groups` (shared price groups, ALL-P, DP-P, app orders at the store's price, the partners each store sells on) `npm run test:zones` (zones and zone managers) and `npm run test:member-types` (member types and deals limited to them) need the API running on demo data and clean up after themselves. The browser tests are in pos-frontend
(`npm run test:monitor` there checks the System monitor page).

The anomaly detector's tests are in the ml-detector repository.

## Products per store

There is one product list for all stores, and each store sells only its own products. Per store
(`PUT /inventory/{storeId}/{productId}`, super admin or that store's manager):

- `isListed`: the store sells the product. Off = not on its POS, menu, product list or stock page; a new sale is
  refused (a sale already made offline is still accepted). The stock is kept.

Prices are not set per store: see **Price groups and store groups** below. A store price sent as `priceOverride` is
refused (400).

A new product is sold in the stores given in `stores` (`[{ "storeId" }]`), or in every store when it is
left out (as before, so integrations keep working). A new store sells every active product, or the same products
as another store, joins the same store group and sells on the same delivery partners (`copyProductsFrom`). `GET /products?storeId=…&listing=listed|unlisted`
lists what a store sells or does not sell. Receiving or transferring stock of a product into a store that has never
had it also lists it there.

**Sold online.** `onlineAvailable` (the product form's *Sell online*) puts a product on the online ordering menu
and lets the BROWN App order it; a product with it off is refused there ("cannot be ordered online"). It is **on by
default** for every new product (portal, import, BROWN sync), and migration `products_online_by_default` turned it on
for existing products that are not ingredients. Staff can turn it off per product; the BROWN sync sets it only when it
creates a product, so later syncs keep staff's choice.

## Price groups and store groups

Prices are set **only on price groups**: never on a store group, a store or a delivery partner. A **price group** is a
price list (product prices, size prices and add-on prices). There are four kinds:

| Kind | Code | What it prices | Can be deleted |
|---|---|---|---|
| `STORE` | e.g. `AIRPORT-P` | walk-in sales in the stores of the store groups that select it | yes |
| `ALL` | `ALL-P` | walk-in sales in stores whose store group selects no price group (or with no store group), and every product missing in the selected price group | no |
| `PARTNER` | `DP-P` | delivery partner orders (Grab, foodpanda...), the same price for every partner, in every store | no |

A **store group** (e.g. `AIRPORT-S`) **selects** a price group (`STORE` or ALL-P; never DP-P). Several
store groups can select the same one (e.g. `AIRPORT-S` → `AIRPORT-P`, `BROWN-ROASTERY` → `ALL-P`). Each store is in
at most one store group.

Price order:

- **Walk-in** (till, dine-in, take-away): the store group's price group → ALL-P → the product's normal price.
- **Delivery partner order**: DP-P → the store's walk-in price. Only on partners the store sells on (see below).
- **BROWN App / online order**: the ordering store's walk-in price (its store group's price group → ALL-P → normal
  price). E.g. an Iced Latte ordered from B008 costs B008's price. There is no BROWN APP price group: the migration
  `20270102090000_remove_brown_app_price_group` removed it and its prices.

For sized drinks and add-ons the same order applies per option group: the price group's size / add-on rows, else
ALL-P's, else the option's own price.

- `GET/POST/PATCH/DELETE /price-groups` (Pricing → Price groups): each with its `kind`, `system` (ALL-P, DP-P, BROWN
  APP), the `storeGroups` that select it, its store count (ALL-P: also stores using it without selecting it) and price
  counts. Create and rename take `code`, `name`, `note`. Deleting a walk-in price group sends its store groups to
  ALL-P; ALL-P and DP-P cannot be deleted (`400`).
- A product's price in each price group (and its size prices) is set on the product screen, or with
  `PUT /store-groups/products/{productId}` and `PUT /products/{id}/size-prices` (`groupId` = the price group id; a
  store group id still works and means the price group it selects, or ALL-P). `null` = no own price (falls back as
  above). Bulk price changes take `scope: ALL` or `scope: GROUP` with a price group; the old `scope: PARTNER` now
  means DP-P, and the old `scope: STORE` the store's price group.
- `GET/POST/PATCH/DELETE /store-groups` (with `priceGroupId`; `null` = ALL-P), and `PUT /store-groups/stores/{storeId}`
  to put a store in a group (or take it out: ALL-P). `GET /store-groups/{id}/join-preview?storeId=` lists the products
  whose price changes; the store simply takes the group's prices (nothing is copied from the store).
- Each store's walk-in prices are copied into its `inventory.price_override` (database trigger) and `product_options`
  rows (`GroupPricingService.sync`), so the POS, sales and online ordering read them as before. DP-P is read at
  the sale; the POS catalogue carries it as `partnerPrice`.
- The update (`20261230090000_price_group_kinds`, `20261230090100_shared_price_groups`) adds ALL-P and DP-P (empty),
  lets store groups share a price group, gives each store the delivery partners of its store group (a store without
  a group: every active partner), and **removes** the Dine-in / Take-away prices (`sale_type_prices`,
  `sale_type_options`) and the per-store-group partner prices (`partner_prices`, `partner_options`). Set DP-P prices
  after the update: until then partner orders sell at the walk-in price. Stores without a group sell at ALL-P (empty
  at first: the normal price).
- The BROWN product sync writes BROWN's prices into the price group the admin picks (see below).

## Sales Excel export (Sales > Export Excel)

`GET /sales/export` takes the Sales page filters (`storeId`, `from`, `to`, `status`, `search`, `partnerId`, `cashierId`,
`offline`) and returns every matching sale, not a page: `{ timezone, count, sales, items }`. Dates and times are in the
business timezone. Each sale has its totals, member, channel and `payments` per method; cash is net of the change given,
so the payments add up to the amount due. `items` has one row per line (SKU, options, quantity, price, discount,
promotion, tax, line total, refunded quantity). More than 10,000 sales is refused (400): choose fewer days or one store.
Same access as the Sales list (`sales:read`, the stores the user can see).

The web app turns it into an .xlsx with three sheets: **Summary** (per day and store: sales, voided, gross, discount,
tax, total, paid with points, refunded, net, and each payment method; voided sales are counted but not in the money),
**Sales** and **Items**.

## BROWN product sync (Products > Sync from BROWN)

The POS does not call BROWN's menu API. A super admin (with **integrations**) copies BROWN's `list_item_menu_full`
response from Postman, picks the **price group** the prices in it are for (e.g. ALL-P, AIRPORT-P, DP-P), and
pastes it:

- `POST /products/brown-sync/preview` `{ priceGroupId, response }`: what would change, saved nowhere: items, new and
  updated products, new categories, prices set or changed in the price group (`priceChanges`: old -> new, old `null`
  = not set yet), the stores that will sell the items, and changed options and points.
- `POST /products/brown-sync` `{ priceGroupId, response }`: saves it, with the same answer. In the audit log
  (`BROWN_MENU_SYNCED`) and price history (`BROWN_SYNC`).

What a sync does:

- Products are matched by SKU (BROWN `item_id`): name, picture (unless one was uploaded in the portal) and category
  are updated; new items are created, with the BROWN price as their normal price.
- Each item's price (its cheapest size) is saved in the chosen price group only; other price groups keep theirs. Sizes
  (S / M / L, price difference to the cheapest), options and add-ons are saved for that price group too.
- The synced items are listed (sold) in: a walk-in price group, the stores whose store group selects it; **ALL-P,
  every store**, because ALL-P is also the price of a product missing in a store's own price group (a CITY store with
  no CITY price for an item sells it at the ALL-P price). DP-P is not a store's own price, so no store list changes.
- Categories (group > category with icons) and item points are the same for every price group.

**BROWN items response.** The same dialog also takes BROWN's items response (`{ "@odata.count": 793, "value": [ { number,
displayName, itemCategoryCode, blocked, itemPrices, unitRedeem, itemModifiers, ... } ] }`), found by its `value` list. It
is about 10 MB for 800 items, over the API's 2 MB limit, so the admin uploads it as a .json file and the browser sends
only the fields the sync uses (a few hundred KB):

- one product per item `number` (each size is its own item, e.g. `FF-0715-1S` = Small), named `displayName`;
- sizes: the end of the number is the size (`-1S` Small, `-2S` Medium, `-3S` Large) and the rest is the **base code**
  (`FD-0836-2S` → `FD-0836`). Each product saves its base code, size and a **tile name** (`displayName` without
  `-Small/-Medium/-Large`; when sizes disagree, the name most of them have, then the most recently changed one).
  The till shows the sizes of one base code as **one tile** with its price range; tapping it opens a size picker
  (Small $3.35 · Medium $4.15 · Large $4.75) and the picked size is added as its own product. A drink sold in one size
  adds at once, its tile showing the name and the size. Typing or scanning one size's number adds that size directly.
  The fields can be edited on the product form (Base code / Tile name / Size), so hand-made products can be grouped too;
- the price is `itemPrices[].unitPriceInclVAT` (rounded to cents), saved in the chosen price group. The response is
  for one price group, so an item normally has one row; with several, the row in effect today (starting date on or
  before today, no ending date `0001-01-01` or one not passed; `REPORT_TIMEZONE`). `unitPrice` and `storeGroup` are
  not used;
- an item with **no `itemPrices` row** (or none in effect today) is **not sold in that price group**: no product,
  price or store listing is made for it. If an earlier sync gave it a price there, that price (and its size / add-on
  rows) is removed and the group's stores stop selling it, unless a store still has a price for it (its own price
  group's, or ALL-P's): e.g. ALL-P drops an item, and CITY stores keep it when CITY prices it. The preview lists these as
  *Removed*;
- new products go into the `itemCategoryCode` category (FOOD, DRINK); existing products keep their category;
- `blocked: true` = the product is inactive (and active again when unblocked);
- each item modifier sub-group (`Modify`, `Extra`) becomes an option group: choices with a `totalAmount` are paid extras
  (code = `triggerCode`), the others free choices; an item with no modifiers offers none;
- `unitRedeem` sets the redeem points; earn points set in the portal are kept.

The old Stores > Sync menu (per store, through BROWN's API) and Sync all menus are removed, with the
`BROWN_MENU_API_URL` setting. Tests: `npm run test:brown-menu-sync`, `npm run test:brown-items-sync`.

## BROWN store sync (Stores > Sync stores)

Super admins (with **integrations**) read BROWN's store list and choose which outlets to create or update:

- `POST /stores/brown-stores/preview`: calls `brownpos_stores_sync` (default
  `https://dev.brown.com.kh/Client_API/V7/brownpos_stores_sync/`, setting `BROWN_STORES_API_URL`) with
  `{ dev_kid, username, datas: { data_encryption, action } }` (`action` defaults to `C`; an older API_V17 address gets
  the flat `{ dev_kid, username, data_enc, action }`) and compares each outlet in `result` with the POS stores. Nothing is saved. Each row is `new`, `changed` (with the fields that would change), `same` or `conflict`.
- `POST /stores/brown-stores/sync`: the same fields plus `ids` (the ticked `idoutlet`s). The list is fetched again and
  only `new` and `changed` rows are applied.
- Both also take `response`: the BROWN answer pasted from Postman, for when the POS server cannot reach BROWN.
- **Upload a file** in the popup: a BROWN outlet export (`.csv`, e.g. `gebes_outlet.csv`, with a header row holding
  `idoutlet`, `bc_outlet_no`, `name` and optionally `phone`, `address`, `zone_id`, `status`; quoted fields may hold
  commas and line breaks) or a saved `.json` answer. The browser turns the CSV into the same list and sends it as
  `response` (only those columns), so the server needs nothing new.

| BROWN field | POS store |
|---|---|
| `idoutlet` | BROWN id (`stores.external_id`): the unique key used to match |
| `bc_outlet_no` | code (capitals, letters and digits only, e.g. `B015`) |
| `name`, `phone` | name, phone |
| `address` | address, without extra spaces and empty or `_` parts |
| `zone_id` | zone `Zone 24`; `0` = no zone |
| `status` | `3` = open; `2` and `1` = closed (`is_active` false; sales history stays) |

A POS store with the same code and no BROWN id yet is linked to the outlet. A code that already belongs to another
store, a missing code, or a code used by two outlets is a `conflict` and is never synced. New stores sell every active
product; tax, KHQR, printers and the store group are set by hand afterwards. Each sync is in the audit log
(`BROWN_STORES_SYNCED`). The POS server makes the call, so an office address such as `192.168.1.157` only works from a
server in that office: use BROWN's public address, or paste the response. `data_encryption` is typed in the popup
each time (it is not saved). Test: `npm run test:brown-stores`.

## Category icons and item points (BROWN menu)

The BROWN product sync (Products > Sync from BROWN, `list_item_menu_full`) also saves:

- **Category icons:** the group's `group_image` goes on the group (top-level category). A category's `category_icon`
  and `category_active_icon` go on the category. The POS tab shows the icon, and the selected icon while the tab is
  chosen. A `/uploads/...` path becomes `https://www.browncoffee.com.kh/uploads/...`. An icon BROWN leaves out keeps
  the category's own. Admins can type an address or upload an icon on the Categories page:
  `POST /categories/:id/image/image|active` with the picture as the body (JPG, PNG or WebP, up to 2 MB). The picture
  is served publicly at `GET /categories/:id/image/:slot`.
- **Item points** (table `product_points`): `get_point` / `spend_point` for each size, keyed by the size name
  (S / M / L), or `""` for an item with one size. Items without a detail keep only `spend_point`. When an item's
  points change, it gets a new `updated_at`, so tills download it again. Set them by hand with
  `PUT /products/:id/points` `{ points: [{ size, earn, redeem }] }`, or in the product popup under Loyalty points.

At checkout (`POST /sales`):

- **Earn:** an item with its own `earn` points gives `earn × quantity`. Other items earn by money
  (`LOYALTY_EARN_RATE`) on their share of what is paid. A sale with no item points earns exactly as before.
- **Pay with points:** `items[].payWithPoints: true` makes a member pay for that line with `redeem × quantity`
  points. The line's whole total comes off the bill (it is in `pointsDiscount`), and the line earns nothing. This
  needs a member and a connection, works for whole items only, and is not allowed on partner orders. An item with
  no redeem points is refused.
- **Refund:** a line paid with points gives its points back and no money. Points taken off the whole bill come
  off the other lines in proportion.

Test: `npm run test:item-points`.

## Zones (stores grouped by area)

A **zone** is a plain name on each store (`stores.zone`), e.g. `Zone 21` with 4 stores. There is no zones table:
a zone exists while at least one store has it. It has nothing to do with prices (that is the store group).
Each store is in one zone or none.

- Names are saved trimmed, and a name that already exists in other capitals reuses that spelling
  (`zone 21` -> `Zone 21`), so one zone is not split by a typo in capitals.
- A **store manager** can be given zone names (`users.zones`, the **Zones** field in Users). The manager then opens
  every store with one of those zones, including stores put in the zone later, on top of the stores given one by
  one. Their manager PIN also approves discounts, refunds and voids in those stores. Only names that a store
  already has can be given (typos are refused). Cashiers are given stores only.
- `GET /zones` (every admin): each zone with its stores and managers, and the stores in no zone.
  `PUT /zones` with `name` and `storeIds` makes or changes a zone (listed stores move into it, the zone's other
  stores leave it); add `oldName` to rename it, and its stores and managers take the new name.
  `DELETE /zones?name=...` takes the zone off its stores and managers. Writes: super admin, or admins with the
  "stores" permission.
- `PATCH /users/{id}` and `POST /users` take `zones` (store managers only). `GET /stores` gives each store's `zone`,
  and `GET /auth/me` and the users list give a manager's `zones`.

## Printers (network, by IP)

- Each store can list its **network printers** (`printers` table): name, IP address or host name, port (default
  **9100**, raw ESC/POS), paper **58 or 80 mm**, copies (1-3), on/off and a note.
- A printer prints **receipts** (customer receipt and cashier copy), **kitchen tickets**, or both. Kitchen printers can
  be limited to some of the store's **kitchen stations** (`stationIds`); none = every kitchen ticket. Only a receipt
  printer can **open the cash drawer** after a cash sale.
- A store's printers must have different names and different IP + port; the same IP may be used in another store.
- **Two or more counters:** a store may have several receipt printers (e.g. Cashier 1 and Cashier 2, each with its cash
  drawer) and one LOK Print app per counter PC. The Printers page shows **a card per POS** (each linked print app) with
  its **Cashier printer** (`PATCH /printers/agents/{id}` `{ receiptPrinterId }`, managers; `print_agents.receipt_printer_id`).
  Nobody sets anything on the till: the till asks LOK Print on the same PC who it is (`GET http://127.0.0.1:17800/whoami`
  → `agentId`, store, PC name; no key), reads that PC's cashier printer (`GET /printers/agents/{id}/till`) and sends
  `agentId` with its receipts, copies and reports, so they and the drawer go to that printer. Kitchen and drink tickets
  ignore the PC and go to the station printers. A till that can't find LOK Print on its PC, or a PC with no cashier printer
  set, prints on the store's first receipt printer by name and shows **"Till printer not set"** on the till.
  Needs LOK Print 0.1.1+ and the till running in Chrome/Edge on the same PC (Chrome may ask once to allow access to
  devices on the local network: click Allow). Deleting a printer clears it from the PCs that used it.
- **Kitchen stations:** kitchen and drink tickets split by the store's kitchen stations (Stores → Kitchen stations).
  An item goes to the station named in its product's **Kitchen station** (`products.kitchen_station`, e.g. Hot Drink /
  Cold Drink), else to the station with its category. A station may have no categories. Set it on the product form,
  or for many products at once: Products → tick → **Kitchen station** (`PUT /products/kitchen-station`
  `{ productIds, station }`, empty = by category again). BROWN syncs do not change it.
- **One slip per item** (Stores → *One slip per item*, `stores.kitchen_per_item`): each item (each cup; 2 x Iced Latte =
  2 slips) prints on its own slip at its station's printer, numbered across the order, e.g. Cold Drink prints 1/3 and
  2/3, Hot Drink prints 3/3, so staff know how many items the order has. Items in no station are not printed or counted.
- **When kitchen tickets print** (Stores → *Kitchen / bar tickets print*): **After the sale** (default), **When Pay is
  pressed** (`stores.print_kitchen_on_pay`: the whole order before payment, again marked UPDATED if it changed), or with
  the till's **Send order button** (`stores.print_kitchen_on_send`): each press prints only what the kitchen doesn't have
  yet (marked ADD) and CANCEL lines for items taken off; nothing new = nothing printed. When the sale completes, anything
  never sent prints then (marked paid), so the kitchen never misses an order; the full order is not printed again.
- `GET /printers?storeId=` for everyone with access to the store (the till needs the list); `POST`, `PATCH /printers/:id`
  and `DELETE /printers/:id` for store managers (their stores), admins and super admins. Changes are in the audit log.
- The browser cannot open a printer's IP, so these printers are used by the store's print app, **LOK Print**. Until it
  is connected the POS prints through the browser. Test: `npm run test:printers`.

## LOK Print (store print app)

`lok-print/` is a small Windows service (Go) installed on one PC per store. It sends slips to the store's network
printers (raw ESC/POS on port 9100): it cuts the paper and opens the cash drawer. See `lok-print/README.md` to build it.

- **Connect:** Printers page → **Connect print app** makes a 6-digit code (`POST /printers/pair-code`, 15 minutes, one
  use). `install.bat` asks for it and calls `POST /print-agent/pair`, which returns the app's key (`lp_...`). Only the
  key's sha256 is stored (`print_agents`). Unlinking the app (`DELETE /printers/agents/:id`) stops its key working.
- **Jobs:** the POS (or Test print) sends a slip as a PNG picture: `POST /printers/jobs` picks the printer (receipts →
  the store's receipt printer, kitchen → its kitchen printers by station). `clientKey` makes a retry safe. The app
  long-polls `GET /print-agent/jobs` and reports `POST /print-agent/jobs/:id/result`; a failed slip is tried 3 times,
  5 seconds apart, then marked FAILED. Jobs are kept 7 days (`print_jobs`). `POST /printers/jobs/:id/reprint` prints
  one again.
- **Several apps per store:** connect one on each counter PC (Printers → **Connect another**). Each job is handed to
  one app only (claimed row by row), so a slip never prints twice; if one PC is off, the other prints everything.
- **Status:** the app checks each printer every 30 s (`POST /print-agent/status`); the page shows the app online
  (seen in the last 90 s) and each printer reachable or the error.
- Tests: `npm run test:print-app` (API, two apps included), `node test/kitchen-station.mjs` (station per product), `cd lok-print && go test ./... && node test/e2e.mjs` (app against fake printers).

## Cashier PIN sign-in (tills)

Cashiers don't sign in with email on the till: they **tap their name and type a 4-digit PIN**, on a device a manager
set up as a till.

- **Set up a till once:** a manager signs in on the PC or tablet, opens the POS for the store and taps
  **Set up as till** (name it, e.g. "Counter 1"). The device gets a secret token (`POST /tills/setup`); from then on the
  login page shows the **PIN screen** for that store. A PIN only works on a set-up till, never from any browser.
- **PIN screen:** the store's cashiers and store managers who have a PIN, as buttons (`POST /auth/till`). Tap a name,
  type the PIN (`POST /auth/pin-login`). **5 wrong PINs** in a row lock that person's PIN sign-in for **5 minutes**;
  a manager resetting the PIN unlocks it. "Sign in with email instead" is still there for managers.
- **PINs:** a manager sets or resets them on the **Users** page (4 digits). A cashier changes their own by tapping their
  name on the till (`POST /auth/change-pin`). Managers can have a PIN too; admins and super admins use email.
- **No email needed for cashiers:** a cashier can be created with just a name and PIN. They sign in on tills only, never
  on the portal. Managers and admins always need an email and password.
- **Lock:** the **Lock** button (or **5 minutes** with no tap or key press, never during a payment) goes back to the PIN
  screen. A sale that is open is put **on hold** under that cashier's name, so the next cashier starts empty. Each
  cashier keeps their own shift.
- **Tills page:** lists the set-up devices (store, last used, by whom) with **Remove** for a lost or replaced device:
  its token stops working at once (`POST /tills/:id/remove`).
- **Offline:** PIN sign-in needs a connection. A till that is already signed in keeps selling offline as before.

Test: `npm run test:pin-login` (API) and `node test/pin-login.e2e.cjs` in pos-frontend (browser).

## Receipt format (tax / GDT)

Receipts follow the tax office (GDT) format. Set it on **Stores → edit store → Receipt header**:

| Field | Printed |
|---|---|
| Company name (patent), English and Khmer | At the top. For a **franchise store**, the franchisee's company |
| VAT TIN | Under the company name, labelled "លេខអត្តសញ្ញាណកម្ម អតប VAT TIN" |
| Address on the patent | Under the VAT TIN (empty = the store address) |
| Store name | Under the address (the branch) |
| Store address + phone | At the bottom, when the patent address is different |

- Receipt numbers already carry the store code: `PP01-00000012`.
- Labels print in Khmer and English (receipt no., date, cashier, subtotal, tax, total, change…); item names stay as they are.
- No logo is printed.
- **Copy to other stores…** copies the company name, Khmer name, VAT TIN and patent address to the stores you pick, so all BROWN-owned stores are set at once. Franchise stores are not offered: they keep their own details.
- A store with no company name prints as before (store name, address, phone at the top).

Test: `node test/receipt-gdt.e2e.cjs` in pos-frontend.

## Generate users (one click)

`POST /users/generate` makes new accounts for many stores at once: each chosen store gets **1 store manager and
2 cashiers**, linked to that store.

- Body: `managerPassword` and `cashierPassword` (8+ characters each, and different), optional `storeIds`
  (empty = every active store) and optional `emailDomain` (default: the domain of the caller's own email).
- Emails are `<store code>.manager<n>@<domain>` and `<store code>.cashier<n>@<domain>`, numbered after the ones that
  already exist, so every call adds new accounts and never changes old ones. Names are `B001 Manager 1`,
  `B001 Cashier 1`, ...
- Who: super admin, or an admin with the "users" permission (it creates store managers). Logged as `USERS_GENERATED`.
- The answer lists the new accounts (store, role, name, email) with no passwords. The Users page turns it, with the
  typed passwords, into an Excel file for handing out the logins; the passwords are not stored anywhere else.
- Test: `npm run test:generate-users` (API on :3000 with seed data).

## Drink option types

Each drink option group (`modifier_groups`) has a `type`:

| Type | What it is | Price |
|---|---|---|
| `SIZE` | The drink's size (Small / Medium / Large). Only one size group. | Per price group (walk-in, ALL-P, DP-P). |
| `MODIFIER` | How the drink is made: sugar, ice, temperature. | Never: a modifier with a price is refused, and the till charges $0. |
| `ADDON` | Extras the customer pays for: milk, extra shot, syrup. | The option's price, or its price in a price group. |

- `GET /modifiers` returns the type; `POST/PUT /modifiers` take it. Without a type, an edited group keeps its type,
  and a new one is guessed: the group named "Size" is `SIZE`, a group with a price is `ADDON`, otherwise `MODIFIER`.
- A group cannot become a modifier while any of its options has a price (also a price in a price group).
- Each sale line's option snapshot has the `type`. `GET /reports/options` gives each group's type (sizes, then
  modifiers, then add-ons) and `addons` (items and extra charged).
- The migration sorted existing groups: "Size" is `SIZE`, a group with any price is `ADDON`, the rest `MODIFIER`.
  The BROWN import creates its groups with their type (sizes, options, add-ons).
  It also saves each option's BROWN code (`addon_code` / `modifier_code`) so BROWN orders can name options by code.

## Member types (STAFF, GSTAFF, ISI, GISI…)

A member (customer) can have one **member type**. Promotions, coupon campaigns and gift voucher batches can be limited
to chosen types (`customerTypeIds`, empty = everyone); such a deal applies only when a member of that type is on the sale.

- **The list** (`customer_types`): STAFF, GSTAFF, ISI and GISI to start with (named after their codes; rename them in
  the admin). Super admins, and admins with the marketing permission, add, rename or switch off types
  (`/customer-types`). A switched-off type gives no deals. A type that members or deals use cannot be deleted.
- **Giving members a type** (store managers and above; cashiers cannot, so nobody gives themselves staff prices):
  - one by one: `typeId` on `PATCH /customers/{id}` (Customers page);
  - a list: `POST /customer-types/import` with `{ rows: [{ member: phone or card number, type: "STAFF" }] }`
    (the Customers page reads it from Excel or CSV); an empty type removes it;
  - from the BROWN App: `customer.type` on an order is saved on the member with that phone.
- **At the sale:**
  - Promotions: `promosForMember` in `src/promotions/engine.ts`, the same on the till (offline too) and the server.
  - Coupons: refused with "This coupon is only for STAFF members" (no member: "add the member first").
  - Gift vouchers: the member must be on the sale, and of an allowed type, to pay with a voucher from such a batch.
- **BROWN App:** `customer.type` on `/brown/quote` and `/brown/orders` prices with that type (an unknown code is ignored
  with a warning). Without it, the member found by `customer.phone` is priced as their own type. Answers include
  `member` and `memberType`.

Test: `npm run test:member-types`.

## Delivery partners

Orders from delivery partners (Grab, foodpanda, Nham24…) are entered at the POS like a sale.

- **Partners**: `GET /delivery-partners` (every user: the POS shows the active ones);
  `POST`, `PATCH /{id}` (code, name, on/off, order) and `DELETE /{id}` (only without orders; otherwise turn it off).
- **Partner prices**: the DP-P price group (see **Price groups**), one price per product for every partner and
  store, set like any price group. Price of a partner order: **DP-P → the store's walk-in price**. DP-P's size rows
  replace the store's rows for that option group.
- **A partner order**: `POST /sales` with `partnerId` and `partnerOrderNo` (required; the same number twice for one
  partner is refused, except for sales synced from an offline till). The API prices it with the DP-P prices
  and saves it as order type `DELIVERY`. It is paid with the method `DELIVERY_PARTNER` ("Paid by partner"): the
  partner settles later, so it is not counted in the shift's cash. That method is refused on walk-in sales.
- **No promotions, coupons or member points** on partner orders: the partner sets the price. Promotions are not
  applied, a coupon or points to spend are refused, and an attached member earns no points. Manual discounts follow
  the usual cashier rules.
- **Refunds** of a partner order go through the partner: the refund method is `DELIVERY_PARTNER` (the default for
  those sales), so no cash leaves the drawer; cash or any other method is refused, and `DELIVERY_PARTNER` is refused
  on walk-in refunds. Voids give back the way the sale was paid, as before.
- **Which partners each store sells on** (`store_partners`): `GET /stores` and `GET /stores/{id}` give each store's
  `partnerIds`; `POST /stores` and `PATCH /stores/{id}` take `partnerIds` (super admins, admins allowed "stores"; a new
  store without it: the partners of `copyProductsFrom`, else every active partner). `POST /delivery-partners` takes
  `storeIds` (left out: every active store), and `GET /delivery-partners` gives each partner's `stores` and
  `unlisted`. `POST /sales` refuses a partner the store does not sell on ("This store does not take GRAB orders"),
  except sales synced from an offline till. The POS catalogue's `partners[].available` says which ones the till offers.
- **Products a partner does not sell** in a store group (`partner_unlisted`; no row = sold):
  - `PUT /delivery-partners/products/{productId}` with `rows: [{ partnerId, groupId, sold }]`; `GET` gives
    `unlisted` (`[{ partnerId, groupId }]`) and `groupPartners` (the partners each store group has a store on).
  - Bulk: `PUT /delivery-partners/items` with `{ "partnerId", "groupId"?, "productIds", "sold" }` (no `groupId`:
    every store group with a store selling on the partner). Audit action `PARTNER_ITEMS_CHANGED`.
  - `GET /products?notOnPartnerId=…` lists the products the partner does not sell; every product in `GET /products`
    has `partnerUnlisted` (`[{ partnerId, groupId }]`).
  - `POST /sales` refuses them on that partner's orders ("Not sold on this delivery partner: …"), except sales synced
    from an offline till. Walk-in sales and the other partners are not affected.
- The POS catalogue (`GET /products/catalog`) includes the partner list (with `available`: the store's group works
  with it) and each product's partner prices and `partnerUnlisted` (partner ids) in the store's group, so offline
  tills price and filter partner orders too.
- Bulk and scheduled price changes accept `scope: "PARTNER"` with `partnerId` and `groupId`.
- `GET /sales?partnerId=…` lists one partner's orders; `GET /reports/partners` gives orders, net sales, what each
  partner owes (paid by partner, after refunds), its `commission` and the `netDue` (owed − commission), per store.
- **Commission and payouts.** A partner has a `commissionPercent` (0–100, set with `POST`/`PATCH`): the % of the
  "Paid by partner" amount (order total incl. tax, after refunds) the partner keeps. Each partner order saves the %
  of that moment (`sales.partner_commission_pct`), so a new % applies to new orders only; orders made before
  commissions existed use the partner's current %. The partner pays head office, so there is **one balance per
  partner, all stores together**:
  - `GET /delivery-partners/balances`: per partner, all time: `owed`, `commission`, `netDue`, `paid`,
    `balance` (= netDue − paid; below 0 = paid too much), `payouts` and `lastPaidOn`. Voided sales are left out.
  - `GET/POST /delivery-partners/{id}/payouts` (`{ "amount", "paidOn": "YYYY-MM-DD", "reference"?, "note"? }`; not
    in the future) and `DELETE /delivery-partners/payouts/{payoutId}` for one recorded by mistake.
  - The commission and the balances are not in `GET /delivery-partners` (open to the POS). A partner with payouts
    cannot be deleted.
- **At the till**:
  - `GET /sales?search=…` also matches the partner's order number (a complaint gives theirs).
  - **Sold out for delivery partners** per store (kept for walk-in customers): `GET /products/partner-sold-out?storeId=`
    and `PUT /products/partner-sold-out` (`{ "storeId", "productId", "soldOut" }`, any staff member of the store,
    audited as `PARTNER_SOLD_OUT`). The catalogue has `partnerSoldOut`; a partner order with such a product is refused
    (orders synced from an offline till are kept).
  - **Rider pickup**: `GET /kitchen/orders` includes `partner` and `partnerOrderNo`; for a partner order `READY` means
    waiting for the rider (`readyAt`) and `COMPLETED` picked up (`completedAt`).
  - **X / Z reports** (`/shifts/{id}/x-report`, `/z-reports…`) have `partners`: per partner `count`, `amount`,
    `refunded`, `net`.
- Changes are in the audit log (`PARTNER_*`, including `PARTNER_PAYOUT_RECORDED` / `PARTNER_PAYOUT_DELETED`). Partner price changes are not in the store price history.

Managing store groups, partners, their prices, commissions and payouts needs a super admin, or an admin with the `pricing` permission.

## Rules shared with the frontend

The POS calculates prices offline with the same rules as this API. These files have an identical copy in
pos-frontend (`src/shared/`); change both together and run `npm run check:shared` in pos-frontend:

| Here | pos-frontend |
|---|---|
| `src/promotions/engine.ts` | `src/shared/promotions.ts` |
| `src/coupons/calc.ts` | `src/shared/coupons.ts` |
| `src/sales/cash.ts` | `src/shared/cash.ts` |

## KHQR payments (Bakong)

1. On **Stores**, enter the store's **Bakong account ID** (e.g. `myshop@aclb`), the name customers see, city and bank.
   Merchant accounts also enter their merchant ID.
2. At the POS, choose **KHQR → Show KHQR**. A dynamic KHQR for the exact amount appears (valid 5 minutes,
   `KHQR_EXPIRY_MINUTES`). The customer scans it with any Cambodian banking app.
3. Confirmation:
   - `KHQR_MODE=manual` (default): the cashier checks the money arrived and presses **"Customer has paid"**.
   - `KHQR_MODE=bakong` + `BAKONG_TOKEN`: the API asks the Bakong Open API (`/v1/check_transaction_by_md5`)
     every few seconds and the sale completes by itself. The amount and currency are checked.
     Get a token at https://api-bakong.nbc.gov.kh. Managers can still confirm by hand if the API is down.
4. A QR can pay for one sale only, and only after it is paid.

The KHQR payload follows the official NBC `bakong-khqr` SDK; the tests check our generator produces exactly the
same strings as the SDK's own test cases.

## Roles and access

| Role | Can do |
|---|---|
| **SUPER_ADMIN** | Everything in every store: stores, products, prices, users, API keys, webhooks |
| **STORE_MANAGER** | In their stores: which products the store sells, stock, transfers, refunds, reports, manage cashiers |
| **CASHIER** | In their stores: sell, open and close their own shift, look up products and customers |

Every request is checked against the stores the user is assigned to. A cashier in PP01 cannot read or sell in SR01.

## How the important parts work

**Checkout is one database transaction.** `POST /sales` locks the stock rows, takes the items out of stock,
uses and earns loyalty points, assigns the receipt number and saves the payments. Either all of it succeeds or none of it does.

**No overselling.** Stock is reduced with a single atomic SQL `UPDATE ... WHERE quantity >= x`, so two cashiers
can never sell the last item twice. Rows are always locked in the same order, which prevents deadlocks.
Set `ALLOW_NEGATIVE_STOCK=true` to allow selling below zero.

**No double charging.** Send a unique `clientRef` with each sale. If the same sale arrives again
(a network retry or the offline POS syncing), the API returns the first sale instead of creating a new one.

**Stock ledger.** Every stock change (sale, refund, purchase, adjustment, transfer) is written to
`stock_movements` with the balance after it, so stock can always be audited.

**Prices.** Each product has one normal price; a store group can have its own price, and a delivery partner its
own price per group (see above). Prices exclude tax. Each store has its own tax rate, and products can be marked non-taxable.
A sale-level discount is spread across the lines so the tax stays correct (see `src/sales/pricing.ts`).

**Loyalty.** Customers are shared by all stores. They earn `LOYALTY_EARN_RATE` points per 1 currency unit paid,
and each point is worth `LOYALTY_POINT_VALUE` when redeemed. A refund takes back the earned points and returns
the redeemed points proportionally.

**Transfers.** `POST /transfers` takes the stock out of the source store (status IN_TRANSIT).
The destination store confirms with `/receive`, or `/cancel` puts the stock back.

**Shifts.** A cashier opens a shift with the opening cash and closes it with the counted cash.
The API calculates the expected cash (opening + cash sales − change − cash refunds) and the difference.
"Paid by partner" (delivery partner orders) is not cash and is not counted.

## Integration API (for other systems)

1. A super admin creates a key with `POST /api/v1/api-keys`:
   ```json
   { "name": "Online shop", "scopes": ["products:read", "inventory:read", "sales:write"], "storeId": "<optional>" }
   ```
   The key (`pos_...`) is shown **once**. Only its SHA-256 hash is stored.
2. The other system sends it in the header: `X-API-Key: pos_...`

Scopes: `stores:read`, `products:read`, `products:write`, `inventory:read`, `inventory:write`,
`customers:read`, `customers:write`, `sales:read`, `sales:write`, `sales:refund`, `reports:read`, `purchasing:read`,
`purchasing:write`, `wallet:read`, `wallet:write`, `promotions:read`, `promotions:write`, `brown:orders`, `*`.
A key limited to one store cannot touch other stores.

Useful endpoints for integrations:

| Use | Endpoint |
|---|---|
| Sync the product catalogue (up to 1000 per call, matched by SKU) | `POST /products/bulk` |
| Read stock levels | `GET /inventory?storeId=` |
| Receive goods from an ERP | `POST /inventory/adjustments` (type `PURCHASE`) |
| Push online orders | `POST /sales` with `channel: "ONLINE"` and a `clientRef` |
| Export sales to accounting | `GET /sales/export?from=&to=&storeId=` (every matching sale with lines and payments, at most 10,000), `GET /sales?from=&to=&storeId=` and `GET /reports/sales-summary` |

### BROWN App orders

BROWN's server sends each **paid** BROWN App order to the POS. The order becomes a sale in its store at the store's
**own prices** (its store group's price group → ALL-P → normal price), goes to the barista / kitchen screen (and its printers), deducts stock, earns points
for a member with the same phone, and counts in reports with channel `BROWN`.

1. A super admin creates an API key with the scope `brown:orders` (Administration → Integrations). Optionally limit
   it to one store. BROWN sends it as `X-API-Key: pos_...`.
2. Each store's **BROWN outlet id** (idoutlet) is set in Stores, the same field the menu sync uses.
3. Items are found by their **BROWN item id** (the product SKU written by the menu sync), options by name or BROWN code.
   - **Size:** BROWN's `S` / `M` / `L` (or size code `1` / `2` / `3`) also matches a POS size named Small / Medium (or
     Regular) / Large. A size the item does not have is refused with 422 and the item's sizes, so checkout fails
     before the customer pays.
   - **Required choices** (e.g. Sugar) that the app did not send, or sent with a name the POS does not have, get the
     store's default option (else the first one), with a warning; the app's own text is kept on the ticket. A paid
     order is never refused for a missing choice.

All `/brown/*` calls have their own rate limit, `BROWN_RATE_LIMIT_PER_MINUTE` (default 3000 per minute for each call),
because one key carries every outlet's checkouts and orders. Tills keep `RATE_LIMIT_PER_MINUTE`.

**Checkout: `POST /api/v1/brown/quote`**

BROWN calls this while the customer is at checkout, to show the item lines, the bill's discounts and the total before
payment. The POS **saves the checkout** and answers with its own **`orderNo`** (e.g. `BRN-261216-K7Q3XM`), valid for
`BROWN_CHECKOUT_MIN` minutes (default 30). Each quote is a new checkout with a new `orderNo`, unless it carries an
`idempotencyKey` (BROWN body: `idempotency_key`): the same key and the same cart give back the saved checkout
(`repeated: true`); the same key with a changed cart is priced again and keeps its `orderNo`; once ordered, the same
cart answers with `ordered: true` and another cart gets `409`.

Body: `outletId` (or `storeCode`), `serviceType`, `items` (as in the order below) and optionally `customer`:
`memberId` and/or `phone` (finds the member) and `type`, a member type code such as `STAFF`, `GSTAFF`, `ISI` or `GISI`
(member-type promotions; it wins over the member's own type), and `cardNumber`, the member's **BROWN Card** number
(finds the member). Optional: `couponCode` (a POS coupon), `idempotencyKey`, items with `payWithPoints: true` (paid with the
item's points; needs a member) and `extra` (`paymentOption`, `tableNumber`, `address`, `addressType`, `lat`, `lng`,
`zoneId`, `source`). `paymentOption: "BROWN Card"` is BROWN's own wallet: BROWN takes the money, the POS checks no card or balance and records the order as paid in the app.

```json
{
  "orderNo": "BRN-261216-K7Q3XM", "expiresAt": "2026-12-16T09:30:00.000Z",
  "store": { "code": "PP01", "name": "Phnom Penh - Central", "outletId": "820161780837506397" },
  "serviceType": "pickup", "currency": "USD",
  "lines": [
    { "lineNo": 1, "sku": "1001", "name": "Iced Latte", "quantity": 2, "unitPrice": 3.3, "options": ["L", "Less Sweet-50%"],
      "amount": 6.6, "discount": 1.32, "net": 5.28, "promotion": { "name": "Staff 20%", "discount": 1.32 },
      "tax": 0.53, "total": 5.81 }
  ],
  "discounts": [
    { "type": "promotion", "name": "Staff 20%", "rule": "PERCENT_OFF 20", "memberTypes": ["STAFF"], "amount": 1.32, "lines": [1] }
  ],
  "subtotal": 6.6, "discountTotal": 1.32, "taxTotal": 0.53, "total": 5.81,
  "member": true, "memberType": "STAFF", "warnings": []
}
```

- Each line: `amount` (unit price × quantity) − `discount` = `net`, + `tax` = `total`.
- `discounts`: one row per promotion on this bill, with the lines it applies to and the member types it is for
  (empty = everyone). Empty when nothing is discounted.
- With points, a coupon or a BROWN Card the answer also has `pointsUsed`, `pointsValue`, `pointsEarned`,
  `memberPoints`, a `points` / `coupon` row in `discounts`, and `payment` (`option`, `byCard`, masked `card`,
  `balance`, `balanceAfter`). **`amountDue`** = `total` − `pointsValue` is what the customer pays (= `total` without
  points).
- `422` for the same reasons as an order (unknown outlet, item or size), and for: items paid with points but no member,
  too few points, Charge the customer `amountDue`, then send
  the order with this `orderNo`.

**BROWN's own checkout body.** `/brown/quote` also takes the body BROWN's app already builds (recognised by `foods`).
BROWN's sign-in fields (`dev_kid`, `username`, `user_access_token`, `data_enc`) and display fields (`foodname`,
`price`, `currency`, `item_picture`, `DiscountP`, `id`) are ignored and never saved; the POS prices everything itself.

| BROWN field | POS meaning |
|---|---|
| `store_id` (**required**, BROWN must add it) | the outlet: BROWN `idoutlet` (long number) or `bc_outlet_no` (e.g. `B015`) |
| `service` | `pickup` (or `takeaway`), `delivery`, `dinein` / `selfdinein` = dine-in |
| `foods[].foodcode`, `qty`, `sizecode` | item SKU, quantity 1–50, size (`1`/`2`/`3` = S/M/L) |
| `foods[].modifycode`, `addon` | option codes or names (strings, or objects with `modifier_code` / `addon_code` / `name`) |
| `foods[].isfree` | `true` = this line is paid with the item's points |
| `customer_type` | member type code, e.g. `STAFF`, `ISI` |
| `card_number` | the member's BROWN Card number: finds the member and their points (no balance check) |
| `coupon_n` | POS coupon code |
| `payment_option` | kept as the payment name (e.g. `ABA Pay`, `BROWN Card`); BROWN Card is BROWN's own wallet, so the POS checks no balance |
| `idempotency_key` | see above |
| `table_number`, `address`, `address_type`, `ilat`, `ilong`, `zone_id`, `source` | kept on the checkout; table and address go on the ticket |

Errors name BROWN's fields, e.g. `store_id is required`, `foods[0].qty must be a whole number from 1 to 50`. The answer
is the same as above.

**Promotions for the BROWN App** are set up in the POS (Marketing → Promotions). Each promotion has **Sold on**:
*POS tills* (the tills and the store's own online orders) and/or *BROWN App*. Only promotions with *BROWN App* ticked
apply to quotes and orders from BROWN; promotions made before this setting are tills only.

**Checkouts list (admin): `GET /api/v1/brown-checkouts`** (and `/brown-checkouts/:orderNo`) for the Sales → BROWN
checkouts page, for anyone who can see sales, in their own stores. Filters: `storeId`, `from`, `to`, `status`
(`OPEN`, `EXPIRED` = never ordered, `ORDERED`), `search` (orderNo). Each row has its state, items, member type, masked
card, amount due and the sale it became; `summary` counts checkouts, ordered, open and expired, the ordered % and the
value never ordered. Checkouts never ordered are kept 30 days (`UNORDERED_CHECKOUT_DAYS`). BROWN's API key cannot
read this list.

**Order: `POST /api/v1/brown/orders`**

Send after payment, with the checkout's `orderNo` and `total`. The store, service type and items may be left out
(the checkout has them); if sent they must be the checkout's.

```json
{
  "orderNo": "BRN-261216-K7Q3XM",
  "outletId": "820161780837506397",
  "serviceType": "pickup",
  "items": [
    { "sku": "1001", "quantity": 2, "size": "L", "options": ["Less Sweet-50%", "Extra Caramel Syrup"], "note": "hot" }
  ],
  "total": 7.26,
  "customer": { "name": "Dara", "phone": "012345678" },
  "paymentMethod": "ABA", "paymentRef": "TX123",
  "pickupTime": "09:30", "note": "No straw"
}
```

- `serviceType`: `pickup`, `delivery` or `dine_in`. `storeCode` (e.g. `PP01`) can be sent instead of `outletId`.
- `customer.type`: optional member type code (e.g. `STAFF`) for member-type promotions; see Member types.
- `options`: option and add-on names as on the BROWN menu, or their BROWN codes (`addon_code`, e.g. `IR-0001`, and
  `modifier_code`, e.g. `1 MODIFIER 3`, saved by the menu sync; any letter case). `"Group: Option"` picks one group.
  An option the POS does not know is kept as a note on the line and listed in `warnings`. A one-size item ignores `size`.
- `total`: what the customer paid. It must equal the checkout `amountDue` (the checkout `total` when no points are
  used). The checkout's coupon, points and BROWN Card are used; with a BROWN Card the sale is recorded as paid in the app
  (e-wallet, the POS wallet card is not charged) and the answer has `paidBy: "BROWN Card"` and `pointsUsed`.
- Refused, and nothing is made: **`404`** no checkout with this `orderNo` (call `/brown/quote` first), **`410`** the
  checkout expired (call `/brown/quote` again), **`409`** the total, store, service type or items are not the checkout's
  (the message says which; the checkout can still be ordered correctly).
- Items match when the same item, quantity, size and options are sent, in any order; notes may differ.
- The sale is recorded at the POS App price at that moment. If it moved since checkout (a promotion just ended), the
  order is still taken, `priceMatches` is `false` and `warnings` says both amounts.
- Answer `200`: `{ orderNo, saleId, receiptNo, queueNo, status, total, priceMatches, appTotal, checkoutTotal, member,
  warnings, repeated }`. Sending the same `orderNo` again returns the same sale with `repeated: true`, so BROWN can
  retry safely.
- `422` when the order cannot be made: unknown outlet or item id, an item no longer sold, or a required choice
  missing. The message says which. `403` for a key without `brown:orders`.

**Status back to BROWN**

- `GET /api/v1/brown/orders/{orderNo}`: `status` is `received`, `preparing`, `ready`, `collected`, `cancelled` or
  `refunded`, with `queueNo`, `receiptNo`, `readyAt` and `collectedAt`.
- Webhook event **`order.status`** (register BROWN's URL for it): sent when the order arrives, each time the
  barista screen moves it, and when staff void (`cancelled`) or refund (`refunded`) the sale in Sales. `data`: `{ orderNo, saleId, receiptNo, queueNo, status, kitchenStatus, store: { code, outletId }, readyAt, collectedAt }`.
- After the barista has started, cancelling or refunding is done by staff from Sales: a void sends `cancelled` and takes
  the order off the barista screen, a refund sends `refunded`. (Any voided sale, not only BROWN, leaves the barista screen.)

**Status from BROWN: `POST /api/v1/brown/orders/{orderNo}/status`**

```json
{ "status": "cancelled", "reason": "Customer cancelled in the app" }
```

- `cancelled`: only while the barista has not started it. The sale is voided (stock goes back, points are
  reversed) and the ticket leaves the barista screen. Once it is being made: `409`, ask the store.
- `picked_up`: the customer or rider collected it. Only when it is `ready` (`409` before that); it becomes `collected`.
- Answer `200`: the same fields as `GET`, plus `changed` (`false` when it already had that status, so retries are safe).
  Each change is also sent as an `order.status` webhook.

Test: `npm run test:brown-orders`.

### BROWN App members and the member QR

The POS owns points, wallet money and member types. BROWN keeps the POS member list up to date and reads balances
from it, so the app and the till show the same numbers. Same API key (`brown:orders`) and rate limit as the orders.

**`PUT /api/v1/brown/members/:memberId`** when a member signs up or changes their profile. `memberId` is BROWN's
member id (letters, digits, `_` or `-`, up to 40).

```json
{ "name": "Sokha", "phone": "012 345 678", "email": "sokha@example.com", "type": "STAFF" }
```

- Finds the member by BROWN member id; else **links** the POS member with the same phone (they keep their points and
  wallet); else creates one. The reply says `created`, `linked` or `updated`, with the member as below.
- `type` is a member type code set up in the POS (unknown: 400). `null` removes the type; leave it out to keep it.
- A phone that already belongs to another BROWN member: 409.

**`GET /api/v1/brown/members/:memberId`** for the app: points, what they are worth, wallet money and type.

```json
{ "memberId": "B123", "code": "M2783220836", "name": "Sokha", "phone": "012345678", "points": 120,
  "pointsValue": 1.2, "walletBalance": 15.5, "wallets": [{ "last4": "4821", "balance": 15.5 }],
  "type": { "code": "STAFF", "name": "Staff" } }
```

Checkout quotes and orders can send `customer.memberId` instead of (or with) `customer.phone`; the member id is
tried first.

**Member QR on the customer display.** The cashier taps **BROWN App** on the till; the customer display shows a
one-time QR; the customer scans it with the BROWN app; BROWN's server sends the POS who scanned it.

```
QR text   LOKPOS-M1.<code>          code: 24 characters (A-Z a-z 0-9 _ -), works once, for BROWN_MEMBER_LINK_SEC (default 120)
```

**`POST /api/v1/brown/member-links/claim`** (same API key, `brown:orders`):

```json
{ "code": "LOKPOS-M1.Xc1…", "member": { "memberId": "B123", "name": "Sokha", "phone": "012 345 678", "type": "STAFF" } }
```

- `code` with or without the `LOKPOS-M1.` prefix. `member` is the same as `PUT /brown/members/:memberId` plus
  `memberId`: the member is created, linked by phone or updated first, then put on the till's sale.
- Reply 200: `{ "status": "LINKED", "action": "updated", "store": { "code": "PP01", "name": "…", "outletId": "…" }, "member": { …as GET above } }`
  so the app can show "Linked at BROWN BKK" with the points.
- 400 not a LOK POS QR (or a bad member / unknown type: the code stays usable), 403 a key for another store,
  404 unknown code, 409 already used, 410 expired or cancelled by the cashier.

Nothing secret is in the QR: a code does nothing until BROWN's server sends a member with its API key. The till
asks `GET /member-links/:id` every 2 seconds (staff login; `POST /member-links { storeId }` makes a code,
`DELETE /member-links/:id` cancels). These till routes are outside `/brown/` because `/api/v1/brown/*` goes to
brown-engine, which only takes API keys.

### Webhooks

Register a URL with `POST /api/v1/webhooks` to receive events:
`sale.created`, `sale.refunded`, `stock.low`, `stock.adjusted`, `transfer.created`, `transfer.received`, `customer.created`, `purchase_order.received`, `wallet.topup`, `order.status` (BROWN App orders) (or `*`).

Deliveries run in the background via Redis and retry up to 6 times with exponential backoff.
Each request is signed so the receiver can verify it:

```
X-POS-Event: sale.created
X-POS-Timestamp: 1767225600
X-POS-Signature: sha256=HMAC_SHA256(secret, "<timestamp>.<raw body>")
```

Delivery history and retries: `GET /webhooks/:id/deliveries` and `POST /webhooks/deliveries/:id/retry`.

## API conventions

- Base path `/api/v1`. Breaking changes will go to `/api/v2`.
- Lists are paginated: `?page=1&limit=50` (max 200). The response is `{ data, meta: { page, limit, total, totalPages } }`.
- Money is returned as strings (`"12.50"`) to avoid floating-point errors. Quantities support 3 decimals (sold by weight).
- Dates are UTC ISO strings. Reports take `from`, `to` (dates) and `tz` (default `REPORT_TIMEZONE`).
- Errors use the format `{ statusCode, message }`.
- Rate limit: `RATE_LIMIT_PER_MINUTE` per login session or API key (not per IP, so many terminals behind one store router work),
  and 10 login attempts per minute per IP.

## Monitoring and anomaly detection

The API writes structured JSON logs. **Grafana Alloy** ships them to **Loki**; the **ML anomaly detector** reads
them from Loki, scores every 10 seconds whether the last 30 seconds look normal, explains what is wrong and sends an
alert to Telegram. Loki, Grafana and the detector are their own project:
**[cheaphearom/ml-detector](https://github.com/cheaphearom/ml-detector)** (same server or another one). Super admins
see the status, metrics, anomaly scores and alerts on the **System monitor** page of the web app; Grafana is for
searching the logs.

```
 tills / admin ──► pos-api ──writes──► logs/pos-api.log (JSON lines, rotated daily / at 100 MB)
                   │  ▲                       │
                   │  │                 Grafana Alloy (docker-compose.monitoring.yml)
                   │  │                       ▼
                   │  │  /api/v1/monitoring/*   ┌──── ml-detector stack (network pos-monitoring) ────┐
                   │  └──────────────────────── │ ml-detector ◄── Loki ──► Grafana (search, dashboard) │
                   │                            │      └──► Telegram: one message per incident         │
                   ▼                            └──────────────────────────────────────────────────────┘
          System monitor page (pos-frontend)
```

### Logs

Every line is JSON in the format of the e-commerce services (`@timestamp`, `level` INFO / WARN / ERROR, `service`
`pos-api` or `pos-worker`, `logger_name`, `message` with `key=value` pairs, the same values as fields, `traceId`):

```json
{"@timestamp":"2026-11-12T06:30:00.123Z","level":"INFO","service":"pos-api","logger_name":"HttpAccess",
 "message":"HTTP request event=http_request method=POST path=/api/v1/sales status=201 durationMs=42",
 "event":"http_request","method":"POST","path":"/api/v1/sales","status":201,"durationMs":42,"traceId":"…"}
```

| Event | Level | When |
|---|---|---|
| `http_request` | INFO / WARN 4xx / ERROR 5xx | every request (not `/health`, monitoring, chaos); ids in paths become `{id}`; `X-Request-Id` is reused or created and returned |
| `unhandled_exception` | ERROR | an unexpected error (with `exception`, `errorMessage`, `stack_trace`); the response is unchanged |
| `sale_completed`, `sale_refunded` | INFO | checkout, refund / void (store, amount, duration) |
| `sale_failed`, `payment_failed` | WARN | a checkout was refused (payment problems: KHQR, wallet, voucher, PIN, cash amount) |
| `stock_adjusted`, `stock_negative` | INFO / WARN | stock adjustment; not enough stock, or stock below zero |
| `shift_opened`, `shift_closed`, `cash_mismatch` | INFO / WARN | shifts; counted cash differs by more than `CASH_MISMATCH_THRESHOLD` |
| `online_order_created`, `login_failed` | INFO / WARN | online orders; wrong password (never the e-mail) |
| `message_processed`, `message_failed` | INFO / WARN | webhook worker (`service=pos-worker`), with `durationMs` |
| `webhook_delivered`, `webhook_failed`, `webhook_retries_exhausted` | INFO / WARN | webhook deliveries (only the receiver's host is logged) |
| `db_query_slow` | WARN | a database query slower than `DB_SLOW_QUERY_MS` (table and statement only, never the SQL values) |
| `heartbeat` | INFO | every `HEARTBEAT_INTERVAL_S` (30 s), even with no customers: the detector raises "No logs from the API" when they stop |

**Privacy:** passwords, tokens, API keys, PINs, card and wallet numbers, phone numbers and e-mails are never
written: such fields are dropped, and e-mails, JWTs, keys and long numbers are masked in any text
(`src/logging/logging.spec.ts` checks this).

### Monitoring API (super admins)

| Endpoint | |
|---|---|
| `GET /api/v1/monitoring/status` | API, PostgreSQL (`SELECT 1` time), Redis (PING time), webhook queue (waiting, running, retrying, failed) and detector (reachable, trained, last window), each ok / warn / fail |
| `GET /api/v1/monitoring/metrics?minutes=60` | per minute: requests, 5xx share, p95, sales, failed sales and payments (in memory, this API process) |
| `GET /api/v1/monitoring/scores?minutes=30` | anomaly score and threshold of every detector per window |
| `GET /api/v1/monitoring/alerts` | recent alerts with their explanation |
| `POST /api/v1/monitoring/notify-test` | sends a test message to Telegram |
| `GET /health` (public) | `database` and `redis`: ok / fail (HTTP 503 when one fails) |

The browser never talks to the detector; the API calls it at `DETECTOR_URL` with `DETECTOR_API_KEY`. The System
monitor page of pos-frontend shows all of this.

### Settings (this API)

| Variable | Default | |
|---|---|---|
| `LOG_DIR` | `./logs` (production: `deploy/logs`) | JSON log files (Alloy ships them to Loki) |
| `LOG_LEVEL`, `LOG_MAX_MB`, `LOG_MAX_FILES` | `info`, 100, 14 | rotation: daily or at `LOG_MAX_MB`; rolled files are gzipped |
| `DB_SLOW_QUERY_MS` | 500 | `db_query_slow` above this |
| `CASH_MISMATCH_THRESHOLD` | 1 | `cash_mismatch` above this difference |
| `HEARTBEAT_INTERVAL_S` | 30 | one `event=heartbeat` line every N seconds; 0 = off |
| `DETECTOR_URL` | `http://localhost:8000` (production: `http://ml-detector:8000`) | the detector |
| `DETECTOR_API_KEY` | empty | the same key as in the ml-detector stack (`openssl rand -hex 24`) |
| `LOKI_PUSH_URL` | `http://loki:3100/loki/api/v1/push` | for Alloy, when Loki is on another server |
| `CHAOS_ENABLED` | `false` | test faults; development only (refused in production) |

Telegram, the detector's thresholds, training and Grafana are set up in the ml-detector project (its README).

### Run it

1. Start the ml-detector stack (its README): it creates the Docker network `pos-monitoring`.
2. Production: in `deploy/.env` set `COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml` and
   `DETECTOR_API_KEY`, then `docker compose up -d` (see [deploy/README.md](deploy/README.md)). Development: run the
   API with `npm run dev` and ship `./logs` with
   `docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up -d`.
3. **Train the detector after at least 1 day of normal traffic** (in the ml-detector folder):

```bash
docker compose exec ml-detector python -m detector.cli train --hours 24
```

Without the add-on the POS works exactly as before; the System monitor page then shows the detector as not reachable.

### When the API itself is down

A stopped API writes no logs, so the anomaly detection would see nothing. The detector therefore also **calls
`http://api:3000/health` every 30 s** (🚨 "API not responding" after 2 failures, also when `/health` answers 503
because the database or Redis is down) and watches the **heartbeat** lines (🚨 "No logs from the API" when none
arrives for 2 minutes: the API is down, or Alloy / Loki do not deliver its logs). Both send one message when they
start and one when they end, and show in Recent alerts. When the whole server is down, nothing on it can alert: add
an outside uptime monitor (e.g. UptimeRobot) on `https://api.yourcafe.com/health`. The detector's own health is on
the **ML detector** Grafana dashboard.

### Testing the alerts

The POS has a development-only fault switch (`CHAOS_ENABLED=true`, refused in production): `LATENCY`, `ERROR` and
`DB_TIMEOUT`, set with `npm run chaos`, while `npm run load` sends realistic till traffic. The 15-minute test
(start, load, train, inject a fault, check Telegram and the System monitor) is in
**[monitoring/TESTING.md](monitoring/TESTING.md)**.

## Scaling notes

- All hot queries are indexed (`store_id + created_at` on sales, stock movements, etc.).
- Large append-only tables (`stock_movements`, `loyalty_transactions`, `webhook_deliveries`) use BigInt ids.
- The API is stateless (JWT), so you can run several instances behind Nginx or a load balancer. Give each instance
  its own `LOG_DIR` (or file) for the detector; the per-minute metrics of the System monitor are per instance.
- When sales reach tens of millions of rows: partition `sales` and `sale_items` by month,
  and point the reports module at a read replica.


## License

Copyright (c) 2026 Chea Phearom. All rights reserved.

This is proprietary software: no use, copying, changes or distribution without written permission. See [LICENSE](LICENSE). Third-party packages installed by npm keep their own licenses.

### API log (BROWN calls in and out)
Table `api_logs`, kept 30 days. Super admins read it with `GET /api/v1/api-logs` (filters `direction=IN|OUT`, `result=ok|error`, `path`, `search` = order no., `from`, `to`, `page`, `limit`) and `GET /api/v1/api-logs/:id` (with `requestBody` and `responseBody`); in the admin: Administration → API log.
- IN: every call made with an API key to `/brown/*` (quote, orders, order status, members, member QR claim).
- OUT: the store sync calls to BROWN's API; a call with no answer is saved with status 0 and the reason.
- Before saving, BROWN sign-in fields, API keys, tokens, PINs and passwords become `***`, card numbers keep their last 4 digits, and bodies over 64 KB are cut.
- Saving happens after the answer is sent and never fails the call.
