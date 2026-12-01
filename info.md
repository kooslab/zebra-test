# Handoff: Zebra ZD220 + Raspberry Pi print server project

## Goal
Replace the current print setup (public port forwarding to a printer at a client site in Korea, called "option 1", which fails intermittently) with a Raspberry Pi print agent that connects OUTBOUND to my SaaS ("option 2"). SaaS is hosted on Vercel. Developer is based in Berlin; client sites are in Korea.

## Verified so far (Mac, M1)
- Printer: Zebra ZD220 (203 dpi), USB, label printer. No driver download needed on macOS. The "CUPS driver information" PDF on Zebra's site is documentation only, not an installer.
- Added via System Settings > Printers & Scanners > Add Printer > Select Software > "Zebra ZPL Label Printer". (Other options were CPCL, EPL1, EPL2; ZPL is the right one.)
- CUPS runs on port 631, loopback only (`cupsd` on 127.0.0.1:631 and [::1]:631, confirmed with `sudo lsof -nP -iTCP:631 -sTCP:LISTEN`).
- CUPS queue name: `Zebra_Technologies_ZTC_ZD220_203dpi_ZPL` (status Idle, device `usb://Zebra%20Technologies/ZTC%20ZD220-203dpi%20ZPL?serial=...`).
- System default printer is a Brother laser (`Brother_MFC_L2800DW`), so ALWAYS pass `-d <queue>` to `lp`.
- Test page from the CUPS web UI (http://localhost:631/printers/) printed successfully.
- Not yet verified: raw ZPL print via `lp -o raw`, label size defaults, calibration, real label from the app.

## Useful commands
```bash
lpstat -p -d            # printers + default
lpstat -v               # device URIs
lpstat -o               # pending jobs
cancel -a <queue>       # clear a queue
cupsctl WebInterface=yes  # enable CUPS web UI if disabled
echo "^XA^FO50,50^A0N,50,50^FDHello^FS^XZ" | lp -d Zebra_Technologies_ZTC_ZD220_203dpi_ZPL -o raw
```
Label size: CUPS web UI > printer > Administration > Set Default Options. If labels are offset or an extra blank label feeds, calibrate media with the printer's feed button (see ZD220 user guide).

## Architecture decision: option 2 (Pi connects outbound)
```
SaaS (Vercel) + DB job queue  <-- outbound HTTPS from Pi -->  Pi (print agent + CUPS)  --> Zebra ZD220 (USB)
```
- Why: routers/NAT allow outbound connections and the replies on them; unsolicited inbound is blocked. No port forwarding or router changes at the client; works on most networks. Never expose port 631 to the internet.
- Flow: SaaS inserts job (status `pending`) -> Pi agent polls "next job for my device ID" -> downloads/receives ZPL (or file) -> `lp -d <queue> -o raw` -> reports `done`/`error`. Also send a heartbeat every ~1 min so the SaaS can show online/offline.
- Auth: per-device ID + revocable token over HTTPS; server must check device owns the job.
- Agent should be a long-running `systemd` service (not cron; cron minimum is 1 minute), with retry/reconnect and logging.
- Why option 1 likely fails (my guess, unconfirmed): dynamic public IP / CGNAT, router rule changes, Wi-Fi drops, Vercel function timeouts and changing source IPs.

## Vercel cost for polling (check current pricing)
- Docs (https://vercel.com/docs/functions/usage-and-pricing): invocations billed per request; Hobby includes 1M/month; Pro about $0.60 per million (after monthly usage credit). Active CPU is not billed during I/O waits, but provisioned memory is billed while a request is in flight.
- 5 s polling = about 518k requests/Pi/month. Invocations only: 1 Pi ~ $0.31, 10 Pis ~ $3, 50 ~ $16, 200 ~ $62. 10 s polling halves it.
- Hobby is for non-commercial use, so a paid SaaS should be on Pro (https://vercel.com/docs/plans/hobby).
- Cost reducers: very light poll endpoint (one indexed query, 204 when empty), adaptive polling (idle ~10 s, 2 s after a job, backoff on errors).
- Later option: skip Vercel for device traffic with Supabase Realtime (WebSocket pushed jobs, device-scoped credential + RLS) or a hosted MQTT/pub-sub. Vercel Functions cannot hold WebSockets.
- Recommendation: start with simple polling at 5-10 s, move to realtime if many sites or instant delivery is needed.

## Raspberry Pi hardware/setup decisions
- Board: Raspberry Pi Zero WH (pre-soldered header). No internal storage; boots from microSD. One card per Pi.
- Card: microSD, Class 10, A1/A2, SanDisk/Samsung/Kingston. 32 GB for my dev/experiments in Berlin; about 16 GB for deployed print-server cards (docs recommend at least 8 GB for OS Lite; 16 GB leaves room for logs and spool). No-name cards cause corruption.
- OS: Raspberry Pi OS Lite 32-bit (Zero is effectively 32-bit only), headless.
- Wi-Fi: 2.4 GHz only. Power: 5 V micro-USB, 2.5 A. Zero has two micro-USB ports (PWR and USB data). Connecting the ZD220 needs a micro-USB OTG adapter on the data port.
- Flashing: Raspberry Pi Imager (https://www.raspberrypi.com/software/): choose device, OS, storage, then customisation (hostname, user, Wi-Fi, SSH), write, eject, boot.
- Client deployment plan (preferred): build a "golden image" after the Pi works in Berlin, shrink with PiShrink (https://github.com/Drewsif/PiShrink) so it fits 16 GB cards, give the client the image plus a short flashing guide. Verify that Wi-Fi settings apply with a custom image; fallback is editing a Wi-Fi config file on the boot partition. Alternative: stock OS plus one setup script from Git.
- Client flashing equipment: computer, microSD card reader (USB-A or USB-C), the card, Pi, power supply, printer. Buy Pis and cards in Korea or have the client buy from my guideline; I ship only the image, not hardware.
- Remote support: Raspberry Pi Connect (https://www.raspberrypi.com/documentation/services/connect.html) or Tailscale; no inbound ports.
- Risks: client Wi-Fi with captive portal/proxy/DNS filtering; printer driver support; sudden power loss corrupting SD cards (keep a spare card).

## Open questions
1. Will labels be sent as ZPL generated by the app, or as PDF/images that the Pi must convert? (Raw ZPL is the most predictable.)
2. Label size and printer media settings for the client's labels.
3. Polling vs realtime, and how many Pis/sites are expected.
4. USB vs network printers at other client sites (ZD220 is USB only; the ZD230 adds Ethernet/Wi-Fi).

## Next steps for Claude Code
1. Verify raw ZPL print (`lp -o raw`) and set label size/calibration on the Mac.
2. Design DB tables (devices, print_jobs with status/attempts/timestamps) and API endpoints (`GET /jobs/next`, `POST /jobs/:id/done|error`, `POST /heartbeat`).
3. Write the print agent (Python or Node.js) as a systemd service with retries.
4. Test on the Pi Zero WH, then build and test the golden image flow.
5. Write the client flashing guideline (Korean/English).

## Reference links
- CUPS: https://openprinting.github.io/cups/ , `lp`: https://www.cups.org/doc/man-lp.html , `lpstat`: https://www.cups.org/doc/man-lpstat.html
- Zebra macOS CUPS guide: https://supportcommunity.zebra.com/articles/en_US/Knowledge/Install-CUPS-driver-for-Zebra-Printer-in-Mac-OS
- Zebra ZD220 support: https://www.zebra.com/us/en/support-downloads/printers/desktop/zd220.html
- Raspberry Pi docs: https://github.com/raspberrypi/documentation
- Supabase Realtime: https://supabase.com/docs/guides/realtime

## Working preferences
Answer in English, keep emojis minimal, assume Berlin context unless stated. Include official docs links where possible and ask how much detail is needed if unclear.
