# quick-shop — Changelog

All notable changes to this module. Newest version first.
Older packaged zips are kept in `backups/` and are never deleted.

## 0.3.0 — 2026-12-18
- Player requests are identity-checked and haggle results are read from the chat roll
- Purchases are queued per shop with a refund when delivery fails
- Max price 0 or blank means no limit and 0% markup works
- MCP server checks the page origin and retries a busy port

## 0.2.0 — 2026-09-13
- First published release. Shop browser, shop manager and shop config apps, stock generator, pricing and haggling, player socket sync, and the Quick Shop MCP bridge server.
