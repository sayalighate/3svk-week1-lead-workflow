##Demo Sheet : https://docs.google.com/spreadsheets/d/1UMGbVJSuev8Qqblp1Z7Ww8WTPL68lES1Q4Rvg808W2w/edit?usp=sharing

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
