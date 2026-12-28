# LOK Print

A small Windows program that prints the POS's slips (customer receipts, cashier copies, kitchen tickets, test pages)
on the store's **network printers by IP** (raw ESC/POS on port 9100), with **paper cut** and **cash drawer**.
The browser cannot reach a printer's IP, so one PC in each store runs LOK Print as a background service.

```
Till / tablet ──► AWS server (print queue per store) ──► LOK Print on a store PC ──► 192.168.1.50:9100 receipt
                                                                                  └► 192.168.1.51:9100 kitchen
```

- Printers are set on the POS admin **Printers** page (name, IP, port, paper 58/80 mm, receipts / kitchen stations,
  cash drawer, copies, on/off).
- Slips arrive as black-and-white pictures (PNG) drawn by the POS, so Khmer, logos and QR codes print the same on
  every printer. LOK Print sends them as ESC/POS raster images (`GS v 0`), shrinking to 576 dots (80 mm) or 384
  dots (58 mm), then `GS V` (cut) per copy, and `ESC p` (drawer) for cash sales.
- It keeps a live connection to the server (long-poll, 25 s), so a slip prints within about a second.
- Every 30 s it checks each printer's IP and reports **reachable / cannot reach** to the Printers page.
- A failed slip is tried again after 5 s, 3 tries in all, then marked failed with the reason (e.g. `cannot reach
  192.168.1.51:9100: connection refused`).
- It signs in with its own key (`lp_…`), made when it is linked with a 6-digit code. Unlinking it on the Printers
  page stops the key at once. No staff password is stored on the PC.

## Install in a store (about 5 minutes)

1. On the POS admin: **Printers → Connect print app** on the store's card. Note the 6-digit code (15 minutes).
2. On the store PC (Windows 10/11, same network as the printers, on during opening hours): unzip
   `LOK-Print-<version>-windows.zip`, right-click **install.bat → Run as administrator**, type the code.
3. It installs to `C:\Program Files\LOKPrint`, starts the **LOK Print** service (starts with Windows, restarts
   itself after a crash) and opens the status page <http://127.0.0.1:17800>.
   The POS till on the same PC asks <http://127.0.0.1:17800/whoami> which print app it runs next to (ids and the PC
   name only, never the key), so its receipts go to the cashier printer set for this PC on the Printers page.
4. On the Printers page the store shows **Print app: online**; press **Test print** on each printer.

Windows may show "Windows protected your PC" (the program is not code-signed): **More info → Run anyway**.

## Commands

| Command | What it does |
|---|---|
| `lokprint pair CODE [--server URL] [--name PC]` | Link this PC to a store (default server `https://pos.loklok.party/api/v1`) |
| `lokprint install` / `uninstall` | Install / remove the Windows service (as administrator) |
| `lokprint run` | Run in the window (Ctrl+C stops) |
| `lokprint test` | Print a test page on every switched-on printer straight from this PC |
| `lokprint status` | Show the link and the service status |

Files: `C:\ProgramData\LOKPrint\config.json` (server, store, key: keep private) and `lokprint.log`.

## Get the app (releases)

Download the latest `LOK-Print-<version>-windows.zip` from the repo's **Releases** page (tags `lok-print-v…`).
A release is built by GitHub (`.github/workflows/lok-print-release.yml`): tests, then `build.sh`, then the zip is attached.

To publish a new version, either push a tag:

```bash
git tag lok-print-v0.1.1 && git push origin lok-print-v0.1.1
```

or open **Actions → LOK Print release → Run workflow** and type the version (e.g. `0.1.1`).
To update a store PC, run the new `install.bat` as administrator and press Enter at the code to keep its link.

## Develop

```bash
go test ./...                      # ESC/POS encoding
node test/e2e.mjs                  # with the API on :3000 (seed data): fake printers on 127.0.0.1, full flow
./build.sh 0.1.0                   # dist/lokprint.exe and dist/LOK-Print-0.1.0-windows.zip
```

Go 1.24, one dependency (`golang.org/x/sys` for the Windows service).
