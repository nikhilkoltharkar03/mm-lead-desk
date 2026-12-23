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
