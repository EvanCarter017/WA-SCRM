# Plan 093: Mail-sync API — a signed server-to-server API for the VialCove Mail Center

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. The reviewer maintains `plans/README.md`; do not edit it.
>
> **Drift check (run first)**: `git diff --stat 9e3822f..HEAD -- work/wa-replica/crm-hub-api.cjs work/wa-replica/crm-hub-shared.cjs work/wa-replica/crm-hub-db.cjs` must be empty.

## Status
- **Priority**: P1 · **Effort**: S–M · **Risk**: LOW (a new file + 3 lines of routing; one write path into `crm_email_suppressions`, one into `crm_todos`)
- **Category**: integration — owner decision 2026-12-09 ("继续完成WA-SCRM接入"), VialCove Mail Center V2.3 §4.3
- **Planned at**: commit `9e3822f`, 2026-12-09
- **Workspace**: `/home/ubuntu/workspace/wa-scrm-wt-093` (branch `mail-sync-093`). This is a separate clone; the real repo `/home/ubuntu/workspace/WA-SCRM` auto-publishes to a PUBLIC GitHub repo and is being edited by another session — never touch it.

## Why this matters
The mail system must (a) not send marketing to customers a WA-SCRM agent talked to in the last 72 h, (b) know the agents' customer tier (A/S = VIP) and whether there is a WhatsApp chat, (c) share unsubscribes both ways, and (d) push a high-priority to-do when a customer replies to a marketing email wanting to buy.

## Current state (verified)
- `work/wa-replica/crm-hub-api.cjs`: `isHubRoute(pathname)` (~l.159) lists server-to-server routes; `handle(req, res, pathname)` dispatches; `/api/hub/events` uses `verifyHmacRequest({...})` from `crm-hub-shared.cjs` (~l.235): headers `X-Hub-Timestamp`, `X-Hub-Signature: sha256=<hex>`, GET signs `${ts}.${canonicalizeGetTarget(url)}`, POST signs `${ts}.${rawBody}`, 300 s skew. Read how `/api/hub/events` reads the body, verifies and replies (`sendJson`) and copy that pattern.
- `crm.db` (`crm-hub-db.cjs`): `crm_customers(id, name, first_name, last_name, primary_phone, primary_email, tier default 'D', tags_json, notes, last_contact_by, last_contact_channel, last_contact_at, created_at, updated_at, …)`; `crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at, …)`; `crm_email_suppressions(email, store_id, reason, source, actor, created_at, PRIMARY KEY(email, store_id))`; `crm_todos(id, customer_id, store_id, assigned_site, kind CHECK IN ('abandoned_checkout','logistics_exception','logistics_expired','email_reply','manual'), status CHECK IN (...,'active',...), priority CHECK IN ('normal','high','urgent'), badge, title, due_at, activated_at, …)` — read the full CREATE TABLE and how existing code inserts todos (grep `INSERT INTO crm_todos`) and reuse the existing helper if there is one (so ids, timestamps, WS broadcasts and notifications behave like other todos).
- Tests: `node --test work/wa-replica/<file>.test.cjs` (zero-dependency, Node ≥ 22.13; see `crm-email.test.cjs` for an in-memory/temp-dir crm.db pattern). `node work/wa-replica/validate-scrm-lifecycle.cjs` checks serve wiring — run it and make sure you do NOT commit the files it rewrites (`git status` after; restore `outputs/` changes with `git checkout -- outputs`).

## Steps
1. New file `work/wa-replica/crm-mail-sync-api.cjs` exporting `createMailSyncApi({ db, secret })` with `handles(pathname)` and `async handle(req, res, pathname, rawBody)`. Secret: `process.env.WA_SCRM_MAIL_SYNC_SECRET`; missing → every route 503 `{ok:false, code:'MAIL_SYNC_NOT_CONFIGURED'}`. Every route verifies with `verifyHmacRequest` (GET with the canonical target, POST with the raw body). Responses JSON.
2. `GET /api/mail-sync/customers?after_id=<id>&limit=<1..1000, default 500>` — customers with a non-empty `primary_email`, ordered by `id`, keyset `id > after_id`. Fields: `id, primary_email (lower-cased, trimmed), name, tier, customer_status, last_contact_at, last_contact_channel, has_wa_chat (EXISTS touchpoint with wa_chat_id), tags (parsed array), notes (first 500 chars), updated_at`. Response `{items, next:{after_id}, done}`. (Full snapshot each poll; ~800 rows — cheap.)
3. `GET /api/mail-sync/suppressions?after_created=<iso>&after_email=<email>&limit=` — keyset on `(created_at, email)`; fields `email, store_id, reason, source, created_at`. Exclude rows whose `source = 'vialcove_mail'` only if `?exclude_source=vialcove_mail` is given (the mail system passes it to avoid echo).
4. `POST /api/mail-sync/suppressions` body `{"events":[{"email","reason","occurred_at"}]}` (≤ 500) → `INSERT OR IGNORE` with `store_id=''`, `source='vialcove_mail'`, `actor='mail-center'`, `created_at=occurred_at`; reply `{ok:true, inserted:n, ignored:m}`. Validate emails (simple `x@y.z`, ≤ 254 chars); invalid ones counted in `invalid`.
5. `POST /api/mail-sync/todos` body `{"email","intent":"BUY_QUOTE","title","summary_zh","ticket_ref","occurred_at"}` → find the customer by lower-cased `primary_email`; none → `{ok:true, created:false, reason:'NO_CUSTOMER'}`. Otherwise create ONE todo with `kind='manual'`, `priority='high'`, `badge='邮件高意向'`, `status='active'`, `title` (≤ 120 chars, default 「客户回信：想要报价」), the summary in the todo's note/description column if one exists; idempotent on `ticket_ref` (keep it in an existing ref/meta column, or reject duplicates by scanning that customer's active todos with the same title+ref — choose the existing column; if none fits, STOP). Reply `{ok:true, created:true|false, todo_id}`.
6. Wire: in `crm-hub-api.cjs` add `/api/mail-sync/` to `isHubRoute` and one dispatch to the new module (create it once with the hub's db). No other changes to existing files except a README line under the S2S section (Chinese) listing the 4 routes and the env var.
7. Tests `work/wa-replica/crm-mail-sync-api.test.cjs`: signing (valid, stale, bad signature, not configured), each route's shape and paging, email normalisation, suppressions insert/ignore/invalid, echo exclusion, todos created once per ticket_ref / NO_CUSTOMER / priority+badge, and that no other table changes. Use only made-up data.

## Done criteria
`node --test work/wa-replica/crm-mail-sync-api.test.cjs` passes; every other `*.test.cjs` still passes (`for f in work/wa-replica/*.test.cjs; do node --test "$f" || echo FAIL $f; done`); `node work/wa-replica/validate-scrm-lifecycle.cjs` passes and its rewritten outputs are restored; `git diff --stat 9e3822f..HEAD` = the new file, its test, `crm-hub-api.cjs` (≤ 10 changed lines), `README.md`, this plan.

## STOP conditions
Drift check not empty; `crm_todos` has no column to keep `ticket_ref`/summary without a schema change; the routing change would need more than ~10 lines in existing files; any existing test fails.

## Rules
Run `/home/ubuntu/.local/bin/vc-load-check` before running the full set of test files; wait while it fails. Commit on `mail-sync-093`: `feat(crm): mail-sync API for the VialCove Mail Center (093)` + blank line + `Plan: plans/093-mail-sync-api.md`. Never push.
