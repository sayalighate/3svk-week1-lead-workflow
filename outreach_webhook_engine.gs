/**
 * outreach_webhook_engine.gs - Week 2: Outreach Dispatch, Webhook Ingestion, SLA Escalation
 * Add as a SECOND script file in the same Apps Script project as workflow.gs (Week 1).
 * It reuses cleanText_() and getOrCreateSheet_() from workflow.gs.
 *
 * STATES:  NEW -> QUEUED -> DISPATCHED -> REPLIED | ESCALATED
 *
 * SCRIPT PROPERTIES
 *   DRY_RUN            anything except "false" means NO email is sent (safe default)
 *   WEBHOOK_TOKEN      shared secret for doPost (created by setupWeek2)
 *   SPREADSHEET_ID     set by setupWeek2 so the web app can find the sheet
 *   ALERT_EMAIL        optional; who receives the SLA digest (default: you)
 *   ALLOWED_RECIPIENTS live mode only: comma-separated test addresses you own
 */

var W2 = {
  SHEETS: { QUEUE: 'Outreach_Queue', ESC: 'Escalations', HOOK: 'Webhook_Log' },
  QUEUE_HEAD: ['Created_At', 'Run_ID', 'Lead_ID', 'Recipient', 'Template', 'Subject', 'Body', 'Mode', 'Result'],
  ESC_HEAD: ['Created_At', 'Lead_ID', 'Company', 'Reason', 'Dispatched_At', 'Alerted_At'],
  HOOK_HEAD: ['Received_At', 'Event_ID', 'Lead_ID', 'Event', 'Result', 'Summary'],
  LEAD_COLS: ['Outreach_Status', 'Queued_At', 'Dispatched_At', 'Updated_At', 'Send_Mode'],
  MIN_SCORE: 70,
  SLA_HOURS: 48,
  MAX_SENDS_PER_RUN: 20,
  QUOTA_RESERVE: 5,        // kept back for alert emails
  SEND_PAUSE_MS: 1000,     // rate-limit protection (live mode)
  MAX_PAYLOAD_CHARS: 5000,
  EVENTS: ['replied', 'meeting_booked', 'bounced']
};

var TEMPLATES = {
  Workflow_Audit: {
    subject: 'Free 30-minute workflow audit for {{company}}',
    body: 'Hi {{name}},\n\nWe offer a free 30-minute audit to find repetitive manual steps at {{company}}. ' +
          'Would you like to request one? Just reply to this email.\n\nReference: {{ref}}\n3SVK Ecosystem Platform'
  },
  Workshop_Sponsor: {
    subject: '{{company}} and a hands-on Apps Script lab',
    body: 'Hi {{name}},\n\nWould {{company}} be interested in sponsoring a hands-on Apps Script lab? ' +
          'We can share a one-page brief.\n\nReference: {{ref}}\n3SVK Ecosystem Platform'
  },
  Partner_Referral: {
    subject: 'Verified-certificate pathway for learners at {{company}}',
    body: 'Hi {{name}},\n\nWe would like to explore a verified-certificate pathway for learners at {{company}}, ' +
          'starting with a small pilot group. May we send a verification demo?\n\nReference: {{ref}}\n3SVK Ecosystem Platform'
  }
};

/* ---------------- Setup and runners ---------------- */

/** Run once. Creates tabs, status columns and safe default settings. */
function setupWeek2() {
  var props = PropertiesService.getScriptProperties();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  props.setProperty('SPREADSHEET_ID', ss.getId());
  if (!props.getProperty('DRY_RUN')) props.setProperty('DRY_RUN', 'true');
  if (!props.getProperty('WEBHOOK_TOKEN')) {
    props.setProperty('WEBHOOK_TOKEN', Utilities.getUuid() + Utilities.getUuid());
  }
  getOrCreateSheet_(ss, W2.SHEETS.QUEUE, W2.QUEUE_HEAD);
  getOrCreateSheet_(ss, W2.SHEETS.ESC, W2.ESC_HEAD);
  getOrCreateSheet_(ss, W2.SHEETS.HOOK, W2.HOOK_HEAD);
  getOrCreateSheet_(ss, CONFIG.SHEETS.LOGS, CONFIG.HEADERS.LOGS);
  withLock_(function () { loadLeads_(ss); });
}

/** Sample runner: safe to run again and again. */
function runWeek2Pipeline() {
  setupWeek2();
  dispatchOutreach();
  checkSlaBreaches();
}

/** Run once to check SLAs every hour (removes older copies of the trigger first). */
function installSlaTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkSlaBreaches') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkSlaBreaches').timeBased().everyHours(1).create();
}

/* ---------------- Dispatch ---------------- */

function dispatchOutreach() {
  var ss = getBook_();
  var runId = Utilities.getUuid().slice(0, 8);
  var started = Date.now();
  var m = { scanned: 0, dispatched: 0, alreadyQueued: 0, blocked: 0, failed: 0, quotaStop: false };

  var ran = withLock_(function () {
    var dry = isDryRun_();
    var leads = loadLeads_(ss);
    var queue = getOrCreateSheet_(ss, W2.SHEETS.QUEUE, W2.QUEUE_HEAD);
    var ledger = columnSet_(queue, 3);   // Lead_IDs that already have a message
    var allowed = String(PropertiesService.getScriptProperties().getProperty('ALLOWED_RECIPIENTS') || '')
      .toLowerCase().split(',').map(function (s) { return s.trim(); });

    for (var i = 0; i < leads.rows.length; i++) {
      var lead = leads.rows[i];
      if (!lead.Lead_ID) continue;
      m.scanned++;
      if (statusOf_(lead) !== 'NEW') continue;
      if (!(Number(lead.Score) >= W2.MIN_SCORE) || !TEMPLATES[lead.Tier]) continue;
      // Second guard: survives even if the status columns are cleared by a Week 1 re-run.
      if (ledger[lead.Lead_ID]) { m.alreadyQueued++; continue; }
      if (m.dispatched >= W2.MAX_SENDS_PER_RUN) break;

      var to = String(lead.Email).toLowerCase();
      if (!dry && allowed.indexOf(to) === -1) { m.blocked++; continue; }
      if (!dry && MailApp.getRemainingDailyQuota() <= W2.QUOTA_RESERVE) { m.quotaStop = true; break; }

      var msg = render_(lead);
      var mode = dry ? 'DRY_RUN' : 'LIVE';

      // Record the intent BEFORE sending. A crash now leaves QUEUED, which is never auto-resent.
      setLead_(leads, lead, { Outreach_Status: 'QUEUED', Queued_At: new Date(), Updated_At: new Date(), Send_Mode: mode });
      queue.appendRow([new Date(), runId, lead.Lead_ID, safe_(to), lead.Tier,
                       safe_(msg.subject), safe_(msg.body), mode, 'PENDING']);
      var queueRow = queue.getLastRow();
      ledger[lead.Lead_ID] = true;
      SpreadsheetApp.flush();

      try {
        if (!dry) {
          sendWithBackoff_(to, msg.subject, msg.body);
          Utilities.sleep(W2.SEND_PAUSE_MS);
        }
        queue.getRange(queueRow, 9).setValue(dry ? 'SIMULATED' : 'SENT');
        setLead_(leads, lead, { Outreach_Status: 'DISPATCHED', Dispatched_At: new Date(), Updated_At: new Date() });
        m.dispatched++;
      } catch (err) {
        // The send may or may not have happened, so a person must check it.
        queue.getRange(queueRow, 9).setValue(safe_('CHECK_MANUALLY: ' + String(err).slice(0, 150)));
        m.failed++;
      }
    }
  });

  m.ms = Date.now() - started;
  logMetrics_(ss, runId, m.scanned, !ran ? 'W2_SKIPPED_LOCKED' : (m.failed || m.quotaStop ? 'W2_PARTIAL' : 'W2_DISPATCH_OK'), m);
  return m;
}

/** Retry ONLY short-term rate-limit errors (the mail was rejected, so retrying is safe). */
function sendWithBackoff_(to, subject, body) {
  for (var attempt = 1; ; attempt++) {
    try {
      MailApp.sendEmail(to, subject, body);
      return;
    } catch (err) {
      if (attempt >= 4 || !/too many times in a short time|rate limit/i.test(String(err))) throw err;
      Utilities.sleep(1000 * Math.pow(2, attempt - 1));
    }
  }
}

function render_(lead) {
  var data = {
    name: cleanText_(lead.Contact_Name) || 'there',
    company: cleanText_(lead.Company),
    ref: cleanText_(lead.Referral_Code) || lead.Lead_ID
  };
  var fill = function (text) {
    return text.replace(/\{\{(\w+)\}\}/g, function (all, key) { return data[key] !== undefined ? data[key] : all; });
  };
  var t = TEMPLATES[lead.Tier];
  return { subject: fill(t.subject), body: fill(t.body) };
}

/* ---------------- Webhook ---------------- */

/**
 * JSON body: { "token": "...", "event_id": "evt-001", "lead_id": "L-1a2b3c4d", "event": "replied" }
 * Apps Script cannot read request headers, so the token travels in the body.
 * Web apps always answer HTTP 200, so check "ok" and "code" in the reply.
 */
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (!raw || raw.length > W2.MAX_PAYLOAD_CHARS) return reply_(false, 'BAD_PAYLOAD');
    var p;
    try { p = JSON.parse(raw); } catch (x) { return reply_(false, 'BAD_JSON'); }
    if (!p || typeof p !== 'object') return reply_(false, 'BAD_PAYLOAD');

    var expected = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
    if (!expected || p.token !== expected) return reply_(false, 'UNAUTHORIZED');   // nothing is written

    var idOk = function (v) { return typeof v === 'string' && /^[A-Za-z0-9_\-]{3,64}$/.test(v); };
    if (!idOk(p.event_id) || !idOk(p.lead_id) || W2.EVENTS.indexOf(p.event) === -1) {
      return reply_(false, 'INVALID_FIELDS');
    }

    var result = 'BUSY_RETRY_LATER';
    withLock_(function () { result = applyEvent_(getBook_(), p); });
    return reply_(['UPDATED', 'NO_CHANGE', 'DUPLICATE_IGNORED'].indexOf(result) !== -1, result);
  } catch (err) {
    console.error('doPost: ' + err);
    return reply_(false, 'SERVER_ERROR');
  }
}

function applyEvent_(ss, p) {
  var hook = getOrCreateSheet_(ss, W2.SHEETS.HOOK, W2.HOOK_HEAD);
  var seen = hook.getLastRow() < 2 ? [] : hook.getRange(2, 1, hook.getLastRow() - 1, 6).getValues();
  var done = seen.some(function (r) { return r[1] === p.event_id && (r[4] === 'UPDATED' || r[4] === 'NO_CHANGE'); });

  var result;
  if (done) {
    result = 'DUPLICATE_IGNORED';
  } else {
    var leads = loadLeads_(ss);
    var lead = leads.rows.filter(function (l) { return l.Lead_ID === p.lead_id; })[0];
    var status = lead ? statusOf_(lead) : '';
    if (!lead) result = 'LEAD_NOT_FOUND';
    else if (status === 'NEW') result = 'INVALID_TRANSITION';   // we never contacted this lead
    else if (p.event === 'bounced') {
      if (status === 'REPLIED') result = 'INVALID_TRANSITION';
      else {
        addEscalation_(ss, lead, 'BOUNCED');
        setLead_(leads, lead, { Outreach_Status: 'ESCALATED', Updated_At: new Date() });
        result = 'UPDATED';
      }
    } else if (status === 'REPLIED') result = 'NO_CHANGE';
    else {
      setLead_(leads, lead, { Outreach_Status: 'REPLIED', Updated_At: new Date() });
      result = 'UPDATED';
    }
  }
  // Safe summary: field names and size only. Never the token, email or message text.
  var summary = 'fields=' + Object.keys(p).filter(function (k) { return k !== 'token'; })
    .join(',').slice(0, 100) + '; chars=' + JSON.stringify(p).length;
  hook.appendRow([new Date(), p.event_id, p.lead_id, p.event, result, safe_(summary)]);
  return result;
}

function reply_(ok, code) {
  return ContentService.createTextOutput(JSON.stringify({ ok: ok, code: code }))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- SLA escalation ---------------- */

function checkSlaBreaches() {
  var ss = getBook_();
  var runId = Utilities.getUuid().slice(0, 8);
  var m = { escalated: 0, alerted: 0, alertError: '' };
  var scanned = 0;

  var ran = withLock_(function () {
    var leads = loadLeads_(ss);
    var cutoff = Date.now() - W2.SLA_HOURS * 3600 * 1000;
    leads.rows.forEach(function (lead) {
      if (!lead.Lead_ID) return;
      scanned++;
      if (statusOf_(lead) !== 'DISPATCHED' || !lead.Dispatched_At) return;
      if (new Date(lead.Dispatched_At).getTime() > cutoff) return;
      addEscalation_(ss, lead, 'NO_REPLY_48H');
      setLead_(leads, lead, { Outreach_Status: 'ESCALATED', Updated_At: new Date() });
      m.escalated++;
    });
    try {
      m.alerted = sendDigest_(ss, runId);
    } catch (err) {
      m.alertError = String(err).slice(0, 150);   // rows stay un-alerted and are retried next run
    }
  });

  logMetrics_(ss, runId, scanned, !ran ? 'W2_SKIPPED_LOCKED' : (m.alertError ? 'W2_ALERT_FAILED' : 'W2_SLA_OK'), m);
  return m;
}

function addEscalation_(ss, lead, reason) {
  var sh = getOrCreateSheet_(ss, W2.SHEETS.ESC, W2.ESC_HEAD);
  var rows = sh.getLastRow() < 2 ? [] : sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues();
  if (rows.some(function (r) { return r[1] === lead.Lead_ID && r[3] === reason; })) return;
  sh.appendRow([new Date(), lead.Lead_ID, safe_(lead.Company), reason, lead.Dispatched_At || '', '']);
}

/** ONE email covering every escalation not yet alerted. */
function sendDigest_(ss, runId) {
  var sh = getOrCreateSheet_(ss, W2.SHEETS.ESC, W2.ESC_HEAD);
  if (sh.getLastRow() < 2) return 0;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues();
  var pending = [];
  rows.forEach(function (r, i) { if (!r[5]) pending.push({ row: i + 2, text: r[1] + ' | ' + r[2] + ' | ' + r[3] }); });
  if (!pending.length) return 0;

  var dry = isDryRun_();
  var to = PropertiesService.getScriptProperties().getProperty('ALERT_EMAIL') || Session.getEffectiveUser().getEmail();
  var subject = 'SLA digest: ' + pending.length + ' lead(s) need follow-up';
  var body = pending.map(function (x) { return x.text; }).join('\n');
  if (!dry) {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('No mail quota left for the alert');
    sendWithBackoff_(to, subject, body);
  }
  getOrCreateSheet_(ss, W2.SHEETS.QUEUE, W2.QUEUE_HEAD).appendRow(
    [new Date(), runId, 'DIGEST', to, 'SLA_Digest', subject, safe_(body), dry ? 'DRY_RUN' : 'LIVE', dry ? 'SIMULATED' : 'SENT']);
  pending.forEach(function (x) { sh.getRange(x.row, 6).setValue(new Date()); });
  return pending.length;
}

/* ---------------- Helpers ---------------- */

function isDryRun_() {
  return String(PropertiesService.getScriptProperties().getProperty('DRY_RUN')).trim().toLowerCase() !== 'false';
}

function getBook_() {
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

/** Returns false (and does nothing) if another run holds the lock. */
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) return false;
  try {
    fn();
    SpreadsheetApp.flush();
    return true;
  } finally {
    lock.releaseLock();
  }
}

/** Reads Clean_Leads by header name, adding the Week 2 columns if missing. */
function loadLeads_(ss) {
  var sh = ss.getSheetByName(CONFIG.SHEETS.CLEAN);
  if (!sh || sh.getLastRow() < 1) throw new Error('Clean_Leads is missing. Run runTestPipeline (Week 1) first.');
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  W2.LEAD_COLS.forEach(function (c) {
    if (head.indexOf(c) === -1) {
      head.push(c);
      sh.getRange(1, head.length).setValue(c);
    }
  });
  var values = sh.getLastRow() < 2 ? [] : sh.getRange(2, 1, sh.getLastRow() - 1, head.length).getValues();
  var rows = values.map(function (v, i) {
    var o = { _row: i + 2 };
    head.forEach(function (h, j) { o[h] = v[j]; });
    return o;
  });
  return { sheet: sh, head: head, rows: rows };
}

function setLead_(leads, lead, changes) {
  Object.keys(changes).forEach(function (k) {
    lead[k] = changes[k];
    leads.sheet.getRange(lead._row, leads.head.indexOf(k) + 1).setValue(changes[k]);
  });
}

function statusOf_(lead) {
  return String(lead.Outreach_Status || 'NEW');
}

function columnSet_(sh, col) {
  var out = {};
  if (sh.getLastRow() < 2) return out;
  sh.getRange(2, col, sh.getLastRow() - 1, 1).getValues().forEach(function (r) { out[r[0]] = true; });
  return out;
}

/** Stops text such as "=HYPERLINK(...)" from running as a sheet formula. */
function safe_(v) {
  var s = String(v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

/** Reuses the Week 1 Run_Logs columns; Week 2 metrics go in Message as JSON. */
function logMetrics_(ss, runId, scanned, status, metrics) {
  getOrCreateSheet_(ss, CONFIG.SHEETS.LOGS, CONFIG.HEADERS.LOGS)
    .appendRow([new Date(), runId, scanned, '', '', '', '', '', status, JSON.stringify(metrics)]);
}

/* ---------------- Demo helpers (dry run only) ---------------- */

/** Makes the first DISPATCHED lead look 3 days old, then runs the SLA check. */
function demoSlaBreach() {
  if (!isDryRun_()) throw new Error('Demo helpers work only in DRY_RUN');
  var ss = getBook_();
  withLock_(function () {
    var leads = loadLeads_(ss);
    var lead = leads.rows.filter(function (l) { return statusOf_(l) === 'DISPATCHED'; })[0];
    if (lead) setLead_(leads, lead, { Dispatched_At: new Date(Date.now() - 72 * 3600 * 1000) });
  });
  checkSlaBreaches();
}

/** Calls doPost from the editor: a good request, the same one again, then a wrong token. */
function demoWebhook() {
  if (!isDryRun_()) throw new Error('Demo helpers work only in DRY_RUN');
  var lead = loadLeads_(getBook_()).rows.filter(function (l) { return statusOf_(l) === 'DISPATCHED'; })[0];
  if (!lead) throw new Error('No DISPATCHED lead. Run runWeek2Pipeline first.');
  var token = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
  var body = { token: token, event_id: 'evt-' + Date.now(), lead_id: lead.Lead_ID, event: 'replied' };
  var call = function (b) { Logger.log(doPost({ postData: { contents: JSON.stringify(b) } }).getContent()); };
  call(body);
  call(body);
  body.token = 'wrong';
  call(body);
}

/** One click: clears the demo data (keeps headings), rebuilds leads, dispatches, tests the webhook. */
function resetDemo() {
  if (!isDryRun_()) throw new Error('Demo helpers work only in DRY_RUN');
  setupWeek2();
  var ss = getBook_();
  [CONFIG.SHEETS.CLEAN, CONFIG.SHEETS.REVIEW, W2.SHEETS.QUEUE, W2.SHEETS.ESC, W2.SHEETS.HOOK].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (sh && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  });
  runTestPipeline();
  var m = dispatchOutreach();
  Logger.log('Dispatch result: ' + JSON.stringify(m));
  if (!m.dispatched) throw new Error('Nothing dispatched. Send a screenshot of this log and Clean_Leads.');
  demoWebhook();
}