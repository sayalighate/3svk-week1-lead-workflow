## Demo Sheet : https://docs.google.com/spreadsheets/d/1UMGbVJSuev8Qqblp1Z7Ww8WTPL68lES1Q4Rvg808W2w/edit?usp=sharing

# 3SVK Week 1 — B2B Lead Enrichment & Verification Funnel (workflow.gs)

Google Apps Script module that cleans, deduplicates, scores and routes synthetic B2B leads.

## Flow
`Raw_Sample_Leads` -> normalize -> dedupe vs `Leads_Master` -> score (0-100) -> `Clean_Leads` / `Review_Needed` -> `Run_Logs`

## Setup
1. Create a Google Sheet. Open **Extensions > Apps Script**.
2. Paste `workflow.gs`, save.
3. (Optional) **Project Settings > Script properties**: `ENRICH_URL`, `ENRICH_API_KEY`, `REFERRAL_SALT`.
4. Run `runTestPipeline()` and authorize.

## Scoring (max 100)
Org type 40 + Team size 25 + Automation readiness 25 + Data completeness 10.
Tiers: `Workshop_Sponsor`, `Workflow_Audit`, `Partner_Referral`, `Nurture_Watchlist`.

## Resilience
- Exponential backoff with jitter (4 attempts)
- `LockService` script lock, always released in `finally`
- Keys/URLs/salts only from `PropertiesService`
- Daily run and fetch counters; quota hit ends gracefully with status `PARTIAL` / `QUOTA_STOP`

## Privacy
Only synthetic data. Public certificate records are built with a whitelist (`cert_id`, `programme`, `issue_date`, `status`). Partner touchpoints use a salted one-way `Referral_Code`.

## Outreach & Pitch Brief Template
See the `Outreach_Brief` tab (5 rows, research/copy templates only).

# Week 2: Outreach Dispatch, Webhook and SLA Engine

Extends the Week 1 lead pipeline (`workflow.gs`). Synthetic data only; `DRY_RUN` is on by default.

## Setup

1. Open your Week 1 Google Sheet, then **Extensions > Apps Script**.
2. Keep `workflow.gs`. Add a new script file `outreach_webhook_engine` and paste the code.
3. If `Clean_Leads` is empty, run `runTestPipeline`.
4. Run `runWeek2Pipeline` and allow the permissions.
5. Run `resetDemo` (rebuilds the demo data and tests the webhook), then `demoSlaBreach`. Check the logs and tabs.
6. Run `installSlaTrigger` for the hourly check.
7. **Deploy > New deployment > Web app**. Execute as: Me. Who has access: Anyone. Copy the `/exec` URL.

After editing code, update the deployment with a new version, or the URL keeps running the old code.

## States

`NEW > QUEUED > DISPATCHED > REPLIED` or `ESCALATED`. A blank status means NEW.

## Webhook test payloads

Get `WEBHOOK_TOKEN` from **Project Settings > Script Properties**. Use a `Lead_ID` from `Clean_Leads` with status DISPATCHED. Never commit the real token or URL.

```bash
URL="PASTE_EXEC_URL"

# reply (expect UPDATED; send it again and expect DUPLICATE_IGNORED)
curl -L -H "Content-Type: application/json" "$URL" \
  -d '{"token":"YOUR_TOKEN","event_id":"evt-001","lead_id":"L-xxxxxxxx","event":"replied"}'

# bounce (use a different DISPATCHED lead)
curl -L -H "Content-Type: application/json" "$URL" \
  -d '{"token":"YOUR_TOKEN","event_id":"evt-002","lead_id":"L-yyyyyyyy","event":"bounced"}'

# wrong token (expect UNAUTHORIZED)
curl -L -H "Content-Type: application/json" "$URL" \
  -d '{"token":"wrong","event_id":"evt-003","lead_id":"L-xxxxxxxx","event":"replied"}'
```

Events: `replied`, `meeting_booked`, `bounced`. Apps Script always returns HTTP 200, so read `ok` and `code`.

## Duplicate protection

- `LockService` lets only one run change states at a time.
- Only NEW leads are picked.
- `Outreach_Queue` is a second record: a `Lead_ID` already there is never sent again.
- QUEUED is saved before sending. An unclear failure stays QUEUED and is marked `CHECK_MANUALLY`.
- Webhook `event_id` values are remembered.

## Limits

- `runTestPipeline` (Week 1) clears `Clean_Leads`, including statuses. The queue still blocks resends, but do not run it again after dispatching. To restart a demo, run `resetDemo`.
- Live mode sends only to addresses listed in `ALLOWED_RECIPIENTS`.
