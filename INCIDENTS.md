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
