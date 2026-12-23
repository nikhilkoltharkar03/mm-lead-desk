# Incident Report — Lead Desk

This document explains each of the six reported issues, how it was found, what actually caused it, and how it was fixed. Each incident includes a plain-English explanation (for anyone on the team) alongside the technical details (for engineers).

---

## 1. Late-night leads missing from the next morning's summary

**Reported symptom:** "Leads that come in late at night are missing from the next morning's summary."

### In plain English
Every morning at 9:00 AM IST, Lead Desk sends an email listing all enquiries from the previous day in India time (12:00 AM to 11:59 PM IST). Because our server runs on standard world time (UTC) instead of India time (IST), the app accidentally started counting "yesterday" at **5:30 AM IST** instead of **12:00 AM IST**. As a result, every enquiry received during the 5.5 hours after midnight (**12:00 AM to 5:29 AM IST**) was left out of the morning email.

### How we found it
- Read the production notes in `README.md` (the API runs on AWS Lambda in `ap-south-1` Mumbai, and the summary runs daily at 9:00 AM IST).
- Inspected `digestWindow()` in `server/lib/digest.js`.
- Reproduced the bug in `test/digest.test.js` with the clock set to UTC (`process.env.TZ = 'UTC'`) and leads placed between `00:00` and `05:29` IST — all three were dropped while a `23:59` IST lead was included.

### Root cause
- **Simple:** The code asked for "midnight" without saying "India time", so the cloud server used its own clock (UTC) for the start of the day while still using India time for the end of the day.
- **Technical:** In `server/lib/digest.js`, `start` was constructed as ``new Date(`${ymd}T00:00:00`)`` without a timezone offset, while `end` explicitly used `+05:30`. The comment assumed AWS Lambda in Mumbai (`ap-south-1`) uses IST, but AWS Lambda always runs with a **UTC** system clock regardless of region. On a UTC server, `start` evaluated to `00:00:00.000Z` (**05:30 AM IST**), cutting off `00:00:00.000`–`05:29:59.999` IST (`18:30:00.000Z`–`23:59:59.999Z` of the previous UTC date). On a developer's laptop in India, the local clock masked the bug.

### How we fixed it
- Updated `start` in `server/lib/digest.js` to explicitly include the IST offset: ``new Date(`${ymd}T00:00:00.000+05:30`)``.
- Updated the comment so future developers don't assume the server's local clock is IST.
- Now the summary window is always `00:00:00.000+05:30` to `23:59:59.999+05:30`, regardless of what timezone the server runs in.

### Verification
- `test/digest.test.js` runs under `TZ=UTC` and checks leads at `23:59:59.999` IST (two days ago, excluded), `00:00:00` IST, `01:30:00` IST, `05:29:59` IST, `23:59:59.999` IST (yesterday, all 4 included), and `00:00:00` IST (today, excluded).
- **Before fix:** failed — only 1 of 4 leads (`Evening 23:59 IST`) was returned.
- **After fix:** passed — all 4 leads returned and included in the outbox summary email.

---

## 2. "Leads today" counter drops back to zero on the live site

**Reported symptom:** "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

### In plain English
Instead of counting today's leads from the database, the app kept a tally on a "sticky note" inside the server's temporary memory. On a developer's laptop there is only one server that never turns off, so the sticky note always looks right. On the live website, however, the cloud spins up **multiple copies** of the server and turns idle ones off — so a new copy starts with a blank sticky note showing `0`. Depending on which copy answered your refresh, the number could suddenly drop back to zero.

### How we found it
- Read the production notes in `README.md` (AWS Lambda runs multiple copies in parallel and freezes/shuts down idle ones).
- Spotted `let leadsToday = 0` and `let counterDay = clock().toDateString()` inside `createApp()` in `server/app.js`.
- Reproduced the issue in `test/stats.test.js` by starting two API instances sharing the same database: creating a lead on instance A gave `1` on A, but `0` on B.

### Root cause
- **Simple:** The counter lived in temporary server memory instead of the shared database. It also used the server's local date (UTC) instead of India time (IST), and only reset when a new lead arrived.
- **Technical:** `leadsToday` and `counterDay` were closure variables in `createApp()` (`server/app.js`). In a stateless, multi-instance Lambda deployment:
  1. Each instance maintains its own isolated counter, so `/api/stats` returns inconsistent counts or `0` after a cold start.
  2. `clock().toDateString()` uses the server's local timezone (UTC on Lambda) instead of IST.
  3. The counter only reset inside `POST /api/leads`, so after midnight with zero new leads, `GET /api/stats` would continue showing yesterday's count.

### How we fixed it
- Removed the in-memory `leadsToday` and `counterDay` variables and the counter update in `POST /api/leads`.
- Extracted a shared `istDayBounds(now, dayOffset)` helper in `server/lib/digest.js` so both the daily summary and the dashboard counter use the exact same explicit `+05:30` IST day boundaries.
- Updated `GET /api/stats` to query SQLite directly for leads whose `created_at` falls within today's IST day window (`start.toISOString()` to `end.toISOString()`).

### Verification
- `test/stats.test.js` runs under `TZ=UTC` and verifies:
  1. Two separate API instances sharing a DB both report `leadsToday: 1` after a lead is created on only one of them.
  2. At `02:00 AM IST` (`20:30 UTC` the previous day), leads from earlier that morning IST are counted and a lead from `23:59 IST` yesterday is excluded — even without any new lead arriving.
- **Before fix:** both tests failed (returned `0`).
- **After fix:** both tests passed.

---

## 3. Leads list takes several seconds to load

**Reported symptom:** "The leads list takes several seconds to load now that we have a few hundred leads."

### In plain English
Imagine asking an assistant for a list of 400 clients along with who owns each client and how many notes they have. Instead of fetching everything in one trip to the filing cabinet, the app made **one separate trip for every single client's owner** and **another separate trip for every single client's note count** — nearly **700 back-and-forth trips** to the database just to draw one screen. When each trip takes about 10 milliseconds over the network, that adds up to **6–7 seconds** of waiting.

### How we found it
- Read the production notes in `README.md` (hosted SQLite, ~10 ms network round trip per query).
- Inspected `GET /api/leads` in `server/app.js` and saw `leads.map(...)` running two `db.prepare(...).get(...)` queries inside the loop.
- Wrote `test/leads-performance.test.js` to count SQL queries executed for 50 leads — it executed **77 queries** (1 for the current user, 1 for the list of leads, 25 for owner names, and 50 for note counts).

### Root cause
- **Simple:** Classic "one trip per row" database bottleneck — the more leads exist, the slower the page gets.
- **Technical:** `GET /api/leads` suffered from a **2N+1 (N+1) query problem**: after fetching all matching leads, it executed up to two additional queries per lead (`SELECT name FROM users WHERE id = ?` and `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?`). For 400 seeded leads (~267 with an owner), that is ~669 sequential round trips (~6.7 s at 10 ms each). There were also no indexes on `notes(lead_id)`, `leads(created_at)`, or `leads(team, owner_id)`.

### How we fixed it
- Replaced the loop of per-lead queries in `server/app.js` with a **single SQL query** using `LEFT JOIN users`, `LEFT JOIN notes`, `COUNT(notes.id) AS notes_count`, and `GROUP BY leads.id`.
  - Using `COUNT(notes.id)` instead of `COUNT(*)` ensures leads with zero notes accurately report `notes_count: 0`.
  - Kept the exact same response fields (`owner_name`, `notes_count`) and newest-first ordering (`ORDER BY leads.created_at DESC`).
- Added migration `server/migrations/004_indexes.sql` to create indexes on `notes(lead_id)`, `leads(created_at)`, and `leads(team, owner_id)` so joins, sorting, date-range queries (`stats` / `digest`), and team scoping stay fast as the table grows.

### Verification
- `test/leads-performance.test.js` seeds 50 leads (half owned, varying 0/1/2 notes) and asserts `GET /api/leads` runs in `<= 2` queries total while returning accurate `owner_name`, `notes_count` (including `0`), and `created_at DESC` ordering.
- **Before fix:** failed — executed **77 queries**.
- **After fix:** passed — executes **2 queries** total (constant regardless of how many leads exist).

---

## 4. Sales manager can see Accounts team leads

**Reported symptom:** "A sales manager says she can see leads that belong to the Accounts team."

### In plain English
Lead Desk has three permission levels: **Admins** see everything, **Managers** should only see leads for their own team (Sales or Accounts), and **Members** should only see their own or unassigned leads in their team. Because of a permission rule mistake, managers were accidentally given the same "see everything" pass as admins. On top of that, anyone who knew or guessed a lead's ID number could open it or add a note to it even if it belonged to another team.

### How we found it
- Inspected `server/lib/access.js` and compared the comment describing the intended rules with the actual `if` condition.
- Checked every route in `server/app.js` that accesses leads (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`) and noticed the two single-lead routes never checked `leadScope(req.user)`.
- Reproduced both leaks in `test/access.test.js`: the Sales manager saw 5 leads (including the Accounts lead) and received `200 OK` when requesting the Accounts lead directly by ID.

### Root cause
- **Simple:** Two permission bugs: managers were accidentally granted full admin visibility, and the individual lead pages didn't double-check who was asking.
- **Technical:**
  1. In `server/lib/access.js`, `if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };` bypassed team filtering for managers. It also fell through to member scope for any unexpected role instead of failing closed.
  2. In `server/app.js`, `GET /api/leads/:id` and `POST /api/leads/:id/notes` queried `WHERE id = ?` without applying `leadScope(req.user)` (an IDOR / missing object-level authorization check).

### How we fixed it
- Updated `leadScope()` in `server/lib/access.js`:
  - `admin` → all leads (`1 = 1`).
  - `manager` → only their team (`leads.team = ?`).
  - `member` → their team, assigned to them or unassigned.
  - Any unknown role → fail closed (`1 = 0`).
- Applied `leadScope(req.user)` to both `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` (`WHERE leads.id = ? AND (${scope.where})`), returning `404` when a lead doesn't exist or isn't visible to the user (which also avoids leaking whether a hidden lead ID exists).

### Verification
- `test/access.test.js` tests admin, sales manager, accounts manager, and sales members across `GET /api/leads`, `GET /api/leads/:id`, and `POST /api/leads/:id/notes`.
- **Before fix:** both tests failed (sales manager saw 5/5 leads instead of 4/4, and got `200` on an Accounts lead).
- **After fix:** both tests passed (managers see only their team; unauthorized direct reads/note posts return `404` with no notes created; admins still see everything).

---

## 5. Notes show up empty after the latest database migration

**Reported symptom:** "After the latest database migration, the notes on every lead show up empty."

### In plain English
The team recently added a new column called `content` to store formatted notes, planning to copy all old notes over from the previous column (`body`). However, a one-word typo in the copy command told the database: "copy the note only if the new box is **already filled in**" instead of "only if the new box is **empty**." Because every new box started out blank, **zero** old notes were copied — and since the app started reading from the new box, every existing note looked empty (even though the original text was still safely stored in the old column).

### How we found it
- Inspected `server/migrations/003_notes_content.sql` and spotted `WHERE content IS NOT NULL`.
- Confirmed `GET /api/leads/:id` in `server/app.js` reads `notes.content AS text`.
- Also noticed `server/seed.js` inserts sample notes into `body` only (leaving `content` as `NULL`) after migrations have already run.
- Reproduced the exact production upgrade sequence in `test/notes-migration.test.js`: pre-`003` note came back as `text: null`.

### Root cause
- **Simple:** A flipped condition (`IS NOT NULL` instead of `IS NULL`) skipped every single existing note during the copy step.
- **Technical:** `server/migrations/003_notes_content.sql` runs:
  ```sql
  ALTER TABLE notes ADD COLUMN content TEXT;
  UPDATE notes SET content = body WHERE content IS NOT NULL;
  ```
  Adding a nullable column initializes every existing row's `content` to `NULL`, so `WHERE content IS NOT NULL` matches 0 rows. Because migration `003` has already been recorded in `schema_migrations` in production, editing it would never re-run against the live database (and violates append-only migration rules noted in `README.md`).

### How we fixed it
- Left `server/migrations/003_notes_content.sql` **untouched**.
- Added a new migration `server/migrations/005_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
  This safely copies legacy `body` text into `content` for every blank row without overwriting any newer note whose `content` was already written.
- Updated `server/seed.js` so sample notes populate both `body` and `content`, matching `POST /api/leads/:id/notes`.

### Verification
- `test/notes-migration.test.js` replays migrations `001` → `002` → insert old note → `003` → insert new note with distinct `content` → `migrate(db)` (runs `004` and `005`).
- **Before fix:** failed — old note returned `text: null`.
- **After fix:** passed — old note returns `'Called client, waiting for reply.'` and the newer note keeps `'newer formatted content'`.

---

## 6. Duplicate leads and duplicate thank-you emails

**Reported symptom:** "Some people get our thank-you message twice, and their lead shows up twice in the list."

### In plain English
When someone on a slow mobile connection taps **Send** twice, the form actually sends a unique ticket number (`submission_id`) so the server can recognize it's the same enquiry. Unfortunately, the app failed at three layers:
1. The **Send** button stayed clickable while sending, making double-taps easy.
2. The database didn't enforce that each ticket number can only be saved **once**.
3. The server sent the thank-you email **before** saving the enquiry, so two requests arriving together both sent an email and both saved a copy.

### How we found it
- Read the production notes in `README.md` (mobile users on slow connections often tap Send more than once).
- Inspected `web/src/EnquiryForm.jsx` (no `disabled`/in-flight guard), `server/migrations/001_init.sql` (`submission_id TEXT` with no `UNIQUE` constraint), and `POST /api/leads` in `server/app.js` (`await mailer.send(...)` runs before `INSERT INTO leads`).
- Reproduced concurrent double-taps (`Promise.all`), sequential retries, and missing DB uniqueness in `test/dedup.test.js`.

### Root cause
- **Simple:** There was no "one enquiry per ticket number" lock on the database, emails went out before checking/saving, and the form didn't lock the button while sending.
- **Technical:**
  - `leads.submission_id` lacked a unique index.
  - `POST /api/leads` executed `await mailer.send(...)` before `INSERT INTO leads`, creating a race window where concurrent requests with the same `submission_id` both send emails and insert duplicate rows. (A naive `SELECT`-then-`send`-then-`INSERT` check would still suffer from this TOCTOU race condition.)
  - `EnquiryForm.jsx` never disabled the submit button while a request was in flight.

### How we fixed it
1. **Database (`server/migrations/006_unique_submission_id.sql`):**
   - Added a partial unique index `idx_leads_submission_id ON leads (submission_id) WHERE submission_id IS NOT NULL` (so multiple rows with `NULL` `submission_id` are still permitted).
   - Before creating the index, any pre-existing duplicate `submission_id`s (other than the earliest row by `id`) have their `submission_id` cleared to `NULL` so the migration runs cleanly without deleting leads or violating foreign keys on `notes`.
2. **Backend (`server/app.js`):**
   - Reordered `POST /api/leads` to perform an atomic insert **first** using `ON CONFLICT (submission_id) WHERE submission_id IS NOT NULL DO NOTHING`.
   - When `result.changes === 0`, the duplicate request skips `mailer.send(...)`, looks up the existing lead `id`, and returns `200 { id, duplicate: true }` so retries look successful to the caller.
   - Only the single winning insert sends the thank-you email and returns `201 { id }`.
   - Trimmed `submission_id` (falling back to `null` if blank) and trimmed `email` before sending.
   - *Note:* If email sending fails after the DB insert, the lead is still safely saved without risking duplicate emails; a future improvement could move email sending to a transactional outbox/retry queue.
3. **Frontend (`web/src/EnquiryForm.jsx`):**
   - Added a `submitting` state to guard `submit()` and disable the **Send** button (showing `Sending...`) until the request finishes.

### Verification
- `test/dedup.test.js` verifies:
  1. Concurrent double-submit (`Promise.all`) returns one `201` and one `200` with the same `id`, and creates exactly `1` lead and `1` outbox email.
  2. Sequential retry with the same `submission_id` keeps `1` lead and `1` outbox email.
  3. Multiple submissions without `submission_id` still create separate leads and emails.
  4. Migration `006` applies cleanly even when duplicate `submission_id` rows already exist, preserves both historical rows, and rejects future duplicates.
- **Before fix:** 3 of 4 tests failed (duplicate leads/emails created, no DB uniqueness).
- **After fix:** all 4 tests passed.
