/**
 * workflow.gs — B2B Lead Enrichment, Deduplication & Verification-Funnel Module
 * Project : 3SVK Ecosystem Platform (Week 1, TSK-DCF9295F)
 *
 * WHAT THIS FILE DOES
 *   Raw_Sample_Leads --> clean/normalize --> dedupe vs Leads_Master --> score --> route
 *     -> Clean_Leads    (good, new, scored records)
 *     -> Review_Needed  (incomplete / duplicate / conflicting records)
 *     -> Run_Logs       (one row per run: counts, status, quota info)
 *
 * HOW TO RUN
 *   1. Paste this file into Extensions > Apps Script of a Google Sheet.
 *   2. Select runTestPipeline in the toolbar and click Run (authorize once).
 *
 * SCRIPT PROPERTIES (Project Settings > Script properties) — never hardcode these:
 *   ENRICH_URL     (optional) HTTPS endpoint for domain enrichment, e.g. a webhook
 *   ENRICH_API_KEY (optional) key sent as a Bearer token
 *   REFERRAL_SALT  secret salt used to create opaque referral codes
 *
 * DATA POLICY: synthetic / public / anonymized B2B data only.
 */

/* =====================================================================
 * SECTION 0 — CONFIGURATION (single place to tune behaviour)
 * ===================================================================== */
var CONFIG = {
  SHEETS: {
    RAW: 'Raw_Sample_Leads',
    CLEAN: 'Clean_Leads',
    REVIEW: 'Review_Needed',
    MASTER: 'Leads_Master',
    LOGS: 'Run_Logs',
    FUNNEL: 'Funnel_Map',
    OUTREACH: 'Outreach_Brief'
  },
  HEADERS: {
    RAW: ['Company', 'Contact_Name', 'Email', 'Website', 'Org_Type', 'Team_Size', 'Automation_Signals', 'Source'],
    CLEAN: ['Lead_ID', 'Company', 'Contact_Name', 'Email', 'Root_Domain', 'Org_Type', 'Team_Size',
            'Automation_Signals', 'Score', 'Tier', 'Referral_Code', 'Processed_At'],
    REVIEW: ['Company', 'Contact_Name', 'Email', 'Website', 'Org_Type', 'Team_Size',
             'Automation_Signals', 'Reason', 'Processed_At'],
    MASTER: ['Email', 'Root_Domain', 'Company_Key', 'Company'],
    LOGS: ['Timestamp', 'Run_ID', 'Rows_In', 'Clean', 'Review', 'Duplicates', 'Enrich_Calls',
           'Runs_Today', 'Status', 'Message']
  },
  // Domains that say nothing about the company (ignored when deriving root domain).
  FREE_MAIL: ['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.in', 'outlook.com', 'hotmail.com',
              'live.com', 'icloud.com', 'rediffmail.com', 'proton.me', 'protonmail.com', 'aol.com',
              'zoho.com', 'mail.com', 'gmx.com'],
  // Two-part public suffixes so "abc.co.in" -> "abc.co.in" (not "co.in").
  MULTI_TLDS: ['co.in', 'org.in', 'net.in', 'ac.in', 'edu.in', 'gov.in', 'co.uk', 'org.uk', 'ac.uk',
               'com.au', 'co.nz', 'co.za', 'com.sg', 'com.br'],
  // Words that mark a company as "automation ready" (each hit = 5 pts, max 25).
  AUTOMATION_KEYWORDS: ['crm', 'zapier', 'api', 'sheets', 'workflow', 'automation', 'erp', 'whatsapp',
                        'google workspace', 'webhook', 'no-code', 'integration', 'lms'],
  // Guards
  MAX_ROWS_PER_RUN: 500,
  MAX_RUNS_PER_DAY: 50,
  MAX_FETCH_PER_DAY: 200,
  RETRY: { ATTEMPTS: 4, BASE_DELAY_MS: 500, MAX_DELAY_MS: 8000 },
  LOCK_WAIT_MS: 30000
};

/* =====================================================================
 * SECTION 1 — DATA HYGIENE & NORMALIZATION
 * ===================================================================== */

/** Trim and collapse inner whitespace. Always returns a string. */
function cleanText_(v) {
  return (v === null || v === undefined) ? '' : String(v).replace(/\s+/g, ' ').trim();
}

/** "acme   TECH pvt ltd" -> "Acme Tech Pvt Ltd". Keeps short all-caps tokens like IT/AI. */
function toTitleCase_(v) {
  var s = cleanText_(v);
  if (!s) return '';
  return s.toLowerCase().split(' ').map(function (w) {
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}

/** Lowercase + trim an email; returns '' if it is not structurally valid. */
function normalizeEmail_(v) {
  var e = cleanText_(v).toLowerCase();
  var re = /^[a-z0-9._%+\-]+@[a-z0-9\-]+(\.[a-z0-9\-]+)*\.[a-z]{2,}$/;
  return re.test(e) ? e : '';
}

/** Root domain from a host: "mail.eng.acme.co.in" -> "acme.co.in". */
function rootFromHost_(host) {
  var parts = cleanText_(host).toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length < 2) return '';
  var lastTwo = parts.slice(-2).join('.');
  if (CONFIG.MULTI_TLDS.indexOf(lastTwo) !== -1 && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/** Extract host from a URL-ish string ("https://www.acme.com/about" -> "acme.com"). */
function hostFromUrl_(url) {
  var s = cleanText_(url).toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').split(/[\/?#]/)[0].split(':')[0];
  return s;
}

function isFreeMail_(domain) {
  return CONFIG.FREE_MAIL.indexOf(domain) !== -1;
}

/**
 * Pick the best root domain: prefer a business email domain; if the email is
 * free-mail (gmail etc.) fall back to the website. Returns '' if none usable.
 */
function deriveRootDomain_(email, website) {
  if (email) {
    var d = rootFromHost_(email.split('@')[1]);
    if (d && !isFreeMail_(d)) return d;
  }
  var w = rootFromHost_(hostFromUrl_(website));
  return (w && !isFreeMail_(w)) ? w : '';
}

/** Company key = lowercase letters/digits only, legal suffixes removed. */
function companyKey_(company) {
  return cleanText_(company).toLowerCase()
    .replace(/\b(pvt|private|ltd|limited|llp|inc|llc|corp|co|technologies|technology|solutions)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/** Map free-text org type onto a fixed code used by the scorer. */
function normalizeOrgType_(v) {
  var s = cleanText_(v).toLowerCase();
  if (/edtech|college|university|institute|school|academy/.test(s)) return 'EDTECH_PARTNER';
  if (/training|workshop|sponsor|bootcamp/.test(s)) return 'TRAINING_SPONSOR';
  if (/msme|saas|software|startup|sme|agency/.test(s)) return 'MSME_SAAS';
  return 'OTHER';
}

/** "50-100", "~200", "1,200" -> a single representative number (lower bound). */
function parseTeamSize_(v) {
  var m = cleanText_(v).replace(/,/g, '').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

/** Turn a raw row (array) into a normalized record object. */
function normalizeRecord_(row) {
  var email = normalizeEmail_(row[2]);
  var website = cleanText_(row[3]);
  return {
    company: toTitleCase_(row[0]),
    contact: toTitleCase_(row[1]),
    email: email,
    emailRaw: cleanText_(row[2]).toLowerCase(),
    website: website,
    orgType: normalizeOrgType_(row[4]),
    teamSize: parseTeamSize_(row[5]),
    signals: cleanText_(row[6]).toLowerCase(),
    domain: deriveRootDomain_(email, website),
    key: companyKey_(row[0])
  };
}

/* =====================================================================
 * SECTION 2 — DEDUPLICATION & ROUTING
 * ===================================================================== */

/** Reads Leads_Master into fast lookup sets. */
function loadMasterIndex_(ss) {
  var idx = { emails: {}, domainKeys: {} };
  var sh = ss.getSheetByName(CONFIG.SHEETS.MASTER);
  if (!sh || sh.getLastRow() < 2) return idx;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues();
  rows.forEach(function (r) {
    var e = normalizeEmail_(r[0]);
    if (e) idx.emails[e] = true;
    if (r[1] && r[2]) idx.domainKeys[String(r[1]).toLowerCase() + '|' + r[2]] = true;
  });
  return idx;
}

/**
 * Decide where a record goes. Returns {route:'CLEAN'|'REVIEW', reason:''}.
 * Order matters: incomplete first, then duplicates, then conflicts.
 */
function routeRecord_(rec, master, seenInBatch) {
  var problems = [];
  if (!rec.company) problems.push('Missing company');
  if (!rec.email) problems.push(rec.emailRaw ? 'Invalid email format' : 'Missing email');
  if (!rec.domain) problems.push('No usable business domain (free-mail and no website)');
  if (problems.length) return { route: 'REVIEW', reason: problems.join('; ') };

  if (master.emails[rec.email]) return { route: 'REVIEW', reason: 'Duplicate: email already in Leads_Master' };
  var dk = rec.domain + '|' + rec.key;
  if (master.domainKeys[dk]) return { route: 'REVIEW', reason: 'Duplicate: domain+company already in Leads_Master' };

  if (seenInBatch.emails[rec.email]) return { route: 'REVIEW', reason: 'Duplicate: email repeated in this batch' };
  if (seenInBatch.domainKeys[dk]) return { route: 'REVIEW', reason: 'Duplicate: domain+company repeated in this batch' };

  // Conflict: same domain already seen but a DIFFERENT company name -> human check.
  var prior = master.domainOwner && master.domainOwner[rec.domain];
  if (prior && prior !== rec.key) return { route: 'REVIEW', reason: 'Conflict: domain used by a different company' };

  seenInBatch.emails[rec.email] = true;
  seenInBatch.domainKeys[dk] = true;
  return { route: 'CLEAN', reason: '' };
}

/* =====================================================================
 * SECTION 3 — REVENUE-FIT SCORING (deterministic, 0–100, non-sales)
 *   Org type 40 + Team size 25 + Automation readiness 25 + Completeness 10
 * ===================================================================== */
function scoreLead_(rec) {
  var orgPts = { EDTECH_PARTNER: 40, TRAINING_SPONSOR: 40, MSME_SAAS: 35, OTHER: 10 }[rec.orgType] || 10;

  var sizePts = 0, n = rec.teamSize;
  if (n !== null) sizePts = n >= 200 ? 25 : n >= 50 ? 20 : n >= 10 ? 15 : n >= 1 ? 8 : 0;

  var hits = CONFIG.AUTOMATION_KEYWORDS.filter(function (k) { return rec.signals.indexOf(k) !== -1; }).length;
  var autoPts = Math.min(25, hits * 5);

  var compPts = (rec.email ? 5 : 0) + (rec.website ? 5 : 0);

  var score = Math.min(100, orgPts + sizePts + autoPts + compPts);
  return { score: score, tier: tierFor_(rec, score, hits) };
}

/** Tier tags: Workshop_Sponsor | Workflow_Audit | Partner_Referral | Nurture_Watchlist */
function tierFor_(rec, score, signalHits) {
  if (score < 40) return 'Nurture_Watchlist';
  if (rec.orgType === 'TRAINING_SPONSOR') return 'Workshop_Sponsor';
  if (rec.orgType === 'EDTECH_PARTNER') return 'Partner_Referral';
  if (rec.orgType === 'MSME_SAAS' && (signalHits >= 2 || score >= 55)) return 'Workflow_Audit';
  return 'Nurture_Watchlist';
}

/* =====================================================================
 * SECTION 4 — RESILIENCE & QUOTA GUARDS
 * ===================================================================== */

/** Retry fn() with exponential backoff + jitter. Throws after the last attempt. */
function withRetry_(fn, label) {
  var r = CONFIG.RETRY, lastErr;
  for (var attempt = 1; attempt <= r.ATTEMPTS; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt === r.ATTEMPTS) break;
      var delay = Math.min(r.MAX_DELAY_MS, r.BASE_DELAY_MS * Math.pow(2, attempt - 1));
      delay += Math.floor(Math.random() * 250); // jitter avoids synchronized retries
      Logger.log('[retry] %s attempt %s failed: %s — waiting %sms', label, attempt, err, delay);
      Utilities.sleep(delay);
    }
  }
  throw new Error(label + ' failed after ' + r.ATTEMPTS + ' attempts: ' + lastErr);
}

function todayKey_(prefix) {
  return prefix + '_' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function getCounter_(prefix) {
  return parseInt(PropertiesService.getScriptProperties().getProperty(todayKey_(prefix)) || '0', 10);
}

function addCounter_(prefix, by) {
  var p = PropertiesService.getScriptProperties(), k = todayKey_(prefix);
  var v = parseInt(p.getProperty(k) || '0', 10) + by;
  p.setProperty(k, String(v));
  return v;
}

/** Optional enrichment of a domain. Returns {} (never throws) so the pipeline keeps going. */
function enrichDomain_(domain, state) {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('ENRICH_URL');
  if (!url) return {};                                   // enrichment is optional
  if (getCounter_('FETCH') >= CONFIG.MAX_FETCH_PER_DAY) { // graceful quota stop
    state.quotaHit = true;
    return {};
  }
  var key = props.getProperty('ENRICH_API_KEY');
  try {
    var res = withRetry_(function () {
      var r = UrlFetchApp.fetch(url + '?domain=' + encodeURIComponent(domain), {
        method: 'get',
        muteHttpExceptions: true,
        headers: key ? { Authorization: 'Bearer ' + key } : {}
      });
      var code = r.getResponseCode();
      if (code === 429 || code >= 500) throw new Error('HTTP ' + code); // retryable
      return r;
    }, 'enrich:' + domain);
    addCounter_('FETCH', 1);
    state.enrichCalls++;
    return JSON.parse(res.getContentText() || '{}');
  } catch (e) {
    state.errors.push('enrich ' + domain + ': ' + e);
    return {};
  }
}

/* =====================================================================
 * SECTION 5 — MAIN PIPELINE
 * ===================================================================== */

/** Entry point. Safe against concurrent runs and daily quota exhaustion. */
function runPipeline() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var lock = LockService.getScriptLock();
  var runId = Utilities.getUuid().slice(0, 8);
  var state = { enrichCalls: 0, quotaHit: false, errors: [] };
  var counts = { rows: 0, clean: 0, review: 0, dups: 0 };

  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) {
    logRun_(ss, runId, counts, state, 'SKIPPED', 'Another run holds the lock');
    return;
  }
  try {
    var runsToday = addCounter_('RUNS', 1);
    if (runsToday > CONFIG.MAX_RUNS_PER_DAY) {
      logRun_(ss, runId, counts, state, 'QUOTA_STOP', 'Daily run cap reached (' + CONFIG.MAX_RUNS_PER_DAY + ')');
      return;
    }

    var raw = ss.getSheetByName(CONFIG.SHEETS.RAW);
    if (!raw || raw.getLastRow() < 2) {
      logRun_(ss, runId, counts, state, 'EMPTY', 'No rows in ' + CONFIG.SHEETS.RAW);
      return;
    }
    var n = Math.min(raw.getLastRow() - 1, CONFIG.MAX_ROWS_PER_RUN);
    var rows = raw.getRange(2, 1, n, CONFIG.HEADERS.RAW.length).getValues();
    counts.rows = rows.length;

    var master = loadMasterIndex_(ss);
    var seen = { emails: {}, domainKeys: {} };
    var salt = PropertiesService.getScriptProperties().getProperty('REFERRAL_SALT');
    var now = new Date();
    var cleanOut = [], reviewOut = [], enrichedDomains = {};

    rows.forEach(function (row) {
      if (row.join('').trim() === '') return;           // skip fully blank rows
      var rec = normalizeRecord_(row);
      var route = routeRecord_(rec, master, seen);

      if (route.route === 'REVIEW') {
        if (route.reason.indexOf('Duplicate') === 0) counts.dups++;
        reviewOut.push([rec.company, rec.contact, rec.emailRaw, rec.website, rec.orgType,
                        rec.teamSize === null ? '' : rec.teamSize, rec.signals, route.reason, now]);
        return;
      }
      if (!enrichedDomains[rec.domain]) enrichedDomains[rec.domain] = enrichDomain_(rec.domain, state);
      var extra = enrichedDomains[rec.domain];
      if (extra.employees && rec.teamSize === null) rec.teamSize = parseTeamSize_(extra.employees);

      var s = scoreLead_(rec);
      cleanOut.push([makeLeadId_(rec), rec.company, rec.contact, rec.email, rec.domain, rec.orgType,
                     rec.teamSize === null ? '' : rec.teamSize, rec.signals, s.score, s.tier,
                     salt ? makeReferralCode_(rec, salt) : '', now]);
    });

    counts.clean = cleanOut.length;
    counts.review = reviewOut.length;
    appendRows_(ss, CONFIG.SHEETS.CLEAN, CONFIG.HEADERS.CLEAN, cleanOut);
    appendRows_(ss, CONFIG.SHEETS.REVIEW, CONFIG.HEADERS.REVIEW, reviewOut);

    var status = state.quotaHit ? 'PARTIAL' : (state.errors.length ? 'OK_WITH_WARNINGS' : 'OK');
    var msg = state.quotaHit ? 'Fetch quota reached; remaining domains not enriched. ' : '';
    msg += state.errors.slice(0, 3).join(' | ');
    logRun_(ss, runId, counts, state, status, msg);
  } catch (err) {
    logRun_(ss, runId, counts, state, 'ERROR', String(err));
    throw err;
  } finally {
    lock.releaseLock();                                  // ALWAYS release
  }
}

/** Batch-append rows (one setValues call = fast and quota-friendly). */
function appendRows_(ss, sheetName, headers, rows) {
  var sh = getOrCreateSheet_(ss, sheetName, headers);
  if (!rows.length) return;
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
}

function getOrCreateSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (headers && sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function logRun_(ss, runId, c, state, status, message) {
  var sh = getOrCreateSheet_(ss, CONFIG.SHEETS.LOGS, CONFIG.HEADERS.LOGS);
  sh.appendRow([new Date(), runId, c.rows, c.clean, c.review, c.dups, state.enrichCalls,
                getCounter_('RUNS'), status, message || '']);
}

function makeLeadId_(rec) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, rec.domain + '|' + rec.email);
  return 'L-' + bytes.slice(0, 4).map(function (b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('');
}

/* =====================================================================
 * SECTION 6 — VERIFICATION FUNNEL MAPPING (no PII in public records)
 *
 *   PRIVATE (Sheets)                         PUBLIC (certificates.json)
 *   Clean_Leads.Lead_ID, email, contact  X   never copied
 *   Clean_Leads.Referral_Code  ------------>  opaque code only (one-way hash)
 *   Certificate: cert_id, programme, issue_date, status  -> allowed
 * ===================================================================== */

/** One-way, salted code so a partner touchpoint can be counted but not traced to a person. */
function makeReferralCode_(rec, salt) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + rec.domain);
  return 'REF-' + bytes.slice(0, 5).map(function (b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('').toUpperCase();
}

var FUNNEL_SCHEMA = [
  // [field, lives in, public?, note]
  ['cert_id',         'certificates.json', 'PUBLIC',  'Needed for verify.html lookup'],
  ['programme',       'certificates.json', 'PUBLIC',  'e.g. AI Automation Internship'],
  ['issue_date',      'certificates.json', 'PUBLIC',  'ISO date'],
  ['status',          'certificates.json', 'PUBLIC',  'valid / revoked'],
  ['referral_code',   'Clean_Leads',       'INTERNAL','Opaque hash; join key for partner attribution only'],
  ['lead_id',         'Clean_Leads',       'INTERNAL','Hash of domain+email; never published'],
  ['email',           'Clean_Leads',       'PRIVATE', 'PII — never leaves the Sheet'],
  ['contact_name',    'Clean_Leads',       'PRIVATE', 'PII — never leaves the Sheet']
];

/** Whitelist filter: only these keys may ever be written to certificates.json. */
function toPublicCertificate_(cert) {
  var allowed = ['cert_id', 'programme', 'issue_date', 'status'];
  var out = {};
  allowed.forEach(function (k) { if (cert[k] !== undefined) out[k] = cert[k]; });
  return out;
}

/** Writes the mapping table to a Funnel_Map tab (useful as documentation in your demo sheet). */
function buildFunnelMap() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = getOrCreateSheet_(ss, CONFIG.SHEETS.FUNNEL, ['Field', 'Stored_In', 'Visibility', 'Note']);
  if (sh.getLastRow() < 2) sh.getRange(2, 1, FUNNEL_SCHEMA.length, 4).setValues(FUNNEL_SCHEMA);
}

/* =====================================================================
 * SECTION 7 — OUTREACH & PITCH BRIEF TEMPLATE (research/copy only)
 * ===================================================================== */
function buildOutreachBrief() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var h = ['Segment', 'Value_Proposition_Angle', 'Evidence_To_Cite', 'Suggested_Format', 'Success_Signal'];
  var sh = getOrCreateSheet_(ss, CONFIG.SHEETS.OUTREACH, h);
  if (sh.getLastRow() > 1) return;
  sh.getRange(2, 1, 5, 5).setValues([
    ['MSME / SaaS', 'Free 30-min workflow audit to find repetitive manual steps', 'Public process pain-points, job posts', 'Audit checklist PDF', 'Reply requesting audit'],
    ['EdTech / College', 'Co-host a student automation workshop', 'Placement/skills pages', 'Workshop outline', 'Agreed date window'],
    ['Training provider', 'Sponsor a hands-on Apps Script lab', 'Past workshop listings', 'One-page sponsorship brief', 'Sponsor interest note'],
    ['Partner / referral', 'Verified-certificate pathway for their learners', 'Public verify portal demo', 'Verification demo link', 'Pilot cohort size'],
    ['Ecosystem sponsor', 'Visibility in an open automation-template library', 'Community size, template usage', 'Sponsor deck (template)', 'Intro call booked']
  ]);
}

/* =====================================================================
 * SECTION 8 — TEST HARNESS
 * ===================================================================== */

/** One-click demo: builds all tabs, loads 18 synthetic rows, runs the pipeline. */
function runTestPipeline() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('REFERRAL_SALT')) props.setProperty('REFERRAL_SALT', Utilities.getUuid());

  setupSampleData_(ss);
  [CONFIG.SHEETS.CLEAN, CONFIG.SHEETS.REVIEW].forEach(function (name) {   // fresh output each test
    var sh = ss.getSheetByName(name);
    if (sh && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  });
  runPipeline();
  buildFunnelMap();
  buildOutreachBrief();
  Logger.log('Done. Open Clean_Leads, Review_Needed and Run_Logs.');
}

function setupSampleData_(ss) {
  getOrCreateSheet_(ss, CONFIG.SHEETS.CLEAN, CONFIG.HEADERS.CLEAN);
  getOrCreateSheet_(ss, CONFIG.SHEETS.REVIEW, CONFIG.HEADERS.REVIEW);
  getOrCreateSheet_(ss, CONFIG.SHEETS.LOGS, CONFIG.HEADERS.LOGS);

  var master = getOrCreateSheet_(ss, CONFIG.SHEETS.MASTER, CONFIG.HEADERS.MASTER);
  if (master.getLastRow() < 2) {
    master.getRange(2, 1, 2, 4).setValues([
      ['hello@brightlearn.example', 'brightlearn.example', companyKey_('BrightLearn Academy'), 'BrightLearn Academy'],
      ['team@flowsoft.example', 'flowsoft.example', companyKey_('FlowSoft Pvt Ltd'), 'FlowSoft Pvt Ltd']
    ]);
  }

  var raw = getOrCreateSheet_(ss, CONFIG.SHEETS.RAW, CONFIG.HEADERS.RAW);
  if (raw.getLastRow() > 1) return;
  // 18 SYNTHETIC rows — includes deliberate edge cases (see comments).
  var data = [
    ['  nova   edtech ', 'asha rao', 'ASHA@NovaEdTech.example ', 'https://www.novaedtech.example', 'EdTech', '120', 'LMS, API, workflow', 'public'],
    ['pixel saas pvt ltd', 'ravi k', 'ravi@pixelsaas.example', 'pixelsaas.example', 'SaaS startup', '45', 'crm, zapier, sheets', 'public'],
    ['Skill Forge Training', 'meera j', 'meera@skillforge.example', 'skillforge.example', 'Training provider', '30', 'whatsapp', 'public'],
    ['Metro Institute of Tech', 'dr. nair', 'admin@metro.ac.in', 'https://metro.ac.in', 'College', '400', 'erp, lms', 'public'],
    ['Greenleaf MSME Works', 'sana p', 'sana@greenleaf.example', '', 'MSME', '12', 'sheets', 'public'],
    ['BrightLearn Academy', 'kiran', 'hello@brightlearn.example', 'brightlearn.example', 'EdTech', '80', 'api', 'public'],       // dup: master email
    ['FlowSoft Pvt Ltd', 'tom', 'tom@flowsoft.example', 'flowsoft.example', 'SaaS', '60', 'crm', 'public'],                       // dup: master domain+company
    ['Nova EdTech', 'asha rao', 'asha@novaedtech.example', 'novaedtech.example', 'EdTech', '120', 'api', 'public'],               // dup: in batch
    ['No Email Co', 'x', '', 'noemail.example', 'MSME', '10', '', 'public'],                                                      // missing email
    ['Bad Email Inc', 'y', 'not-an-email', 'bademail.example', 'SaaS', '10', '', 'public'],                                       // invalid email
    ['Freemail Only Ltd', 'z', 'owner@gmail.com', '', 'MSME', '5', '', 'public'],                                                 // free-mail, no site
    ['Freemail With Site', 'w', 'owner@gmail.com', 'https://www.freesite.example', 'MSME', '8', 'sheets', 'public'],              // free-mail, site ok
    ['', 'nobody', 'a@b.example', 'b.example', 'SaaS', '5', '', 'public'],                                                        // missing company
    ['Codebridge Workshops', 'lena', 'lena@codebridge.co.in', 'codebridge.co.in', 'workshop sponsor', '25', 'api, webhook, workflow', 'public'], // multi-part TLD
    ['Orbit Analytics', 'dev', 'dev@orbit.example', 'orbit.example', 'SaaS', '1,200', 'automation, crm, api, erp, workflow', 'public'],        // size with comma
    ['Pebble Crafts', 'ira', 'ira@pebble.example', 'pebble.example', 'Handicraft retailer', '3', '', 'public'],                   // OTHER org
    ['Lumen Academy', 'omar', 'omar@lumen.example', 'lumen.example', 'academy', '~60', 'lms, whatsapp', 'public'],                // "~60"
    ['Sprout Agency', 'tia', 'tia@sprout.example', 'sprout.example', 'agency', '50-100', 'sheets, integration', 'public']        // range
  ];
  raw.getRange(2, 1, data.length, 8).setValues(data);
}
