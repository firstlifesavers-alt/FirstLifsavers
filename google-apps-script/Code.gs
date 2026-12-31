/**
 * First LifeSavers — Gmail email sender + log (Google Apps Script)
 * =================================================================
 * The portal submits emails to this web app; it sends them from your
 * Gmail account and writes a log row for every send into the
 * "Logs" sheet of the spreadsheet this script is attached to.
 *
 * SETUP (one time, ~5 minutes — see README.md in this folder):
 *   1. Create a Google Sheet named "First LifeSavers Email Log".
 *   2. Extensions -> Apps Script. Delete the sample code, paste this
 *      whole file, save.
 *   3. Run the function setupSheet once (authorize when asked).
 *      It creates the Logs sheet with headers.
 *   4. Project Settings (gear) -> Script Properties -> add property
 *      EMAIL_SECRET with a long random value you make up.
 *   5. Deploy -> New deployment -> Web app:
 *        Execute as: Me
 *        Who has access: Anyone
 *      Deploy, authorize, and copy the Web app URL.
 *   6. In GitHub repo Settings -> Secrets and variables -> Actions add:
 *        GMAIL_SCRIPT_URL    = the Web app URL from step 5
 *        GMAIL_SCRIPT_SECRET = the same EMAIL_SECRET value from step 4
 *      Then push any change (or re-run the deploy workflow) so the
 *      portal picks them up. Queued emails then send automatically.
 *
 * REQUEST (POST, JSON):
 *   {
 *     "secret":     "must match EMAIL_SECRET script property",
 *     "senderName": "First LifeSavers",        // shown as sender name
 *     "to":         "student@example.com",     // required
 *     "cc":         "optional@example.com",    // optional
 *     "bcc":        "optional@example.com",    // optional
 *     "subject":    "Your certificate",        // required
 *     "htmlBody":   "<p>...</p>",              // HTML version
 *     "textBody":   "plain text version",      // plain-text version
 *     "replyTo":    "office@example.com",      // optional
 *     "attachments": [                          // optional, small files
 *       { "fileName": "cert.pdf", "mimeType": "application/pdf",
 *         "base64": "..." }
 *     ]
 *   }
 *
 * RESPONSE (JSON): { "ok": true, "status": "sent", "remainingQuota": n }
 *               or { "ok": false, "error": "..." }
 *
 * Gmail daily sending quota: about 500 recipients/day for a free
 * Gmail account, about 1,500-2,000/day for Google Workspace.
 * Every send (and every error) is logged in the Logs sheet.
 */

var LOG_SHEET_NAME = 'Logs';
var LOG_HEADERS = [
  'Timestamp', 'To', 'Sender name', 'Subject', 'Status',
  'Error', 'Remaining quota', 'CC', 'BCC', 'Reply-To'
];

/** Run once from the Apps Script editor to create the Logs sheet. */
function setupSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LOG_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(LOG_SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(LOG_HEADERS);
    sheet.getRange(1, 1, 1, LOG_HEADERS.length)
      .setFontWeight('bold').setBackground('#182945').setFontColor('#ffffff');
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, LOG_HEADERS.length, 160);
    sheet.setColumnWidth(4, 320);
    sheet.setColumnWidth(6, 320);
  }
  return 'Logs sheet ready. Remaining Gmail quota today: ' +
    MailApp.getRemainingDailyQuota();
}

function logRow_(values) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(LOG_SHEET_NAME);
    if (!sheet) {
      setupSheet();
      sheet = ss.getSheetByName(LOG_SHEET_NAME);
    }
    sheet.appendRow(values);
  } catch (err) {
    // Logging must never break sending.
  }
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Health check: open the web app URL in a browser. */
function doGet() {
  var configured = !!PropertiesService.getScriptProperties()
    .getProperty('EMAIL_SECRET');
  return jsonOut_({
    ok: true,
    service: 'First LifeSavers Gmail sender',
    secretConfigured: configured,
    remainingQuota: MailApp.getRemainingDailyQuota()
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var data = {};
  try {
    data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    lock.releaseLock();
    return jsonOut_({ ok: false, error: 'Invalid JSON body' });
  }

  var expected = PropertiesService.getScriptProperties()
    .getProperty('EMAIL_SECRET');
  if (!expected) {
    lock.releaseLock();
    return jsonOut_({
      ok: false,
      error: 'EMAIL_SECRET script property is not set'
    });
  }
  if (!data.secret || String(data.secret) !== String(expected)) {
    logRow_([new Date(), data.to || '', data.senderName || '',
      data.subject || '', 'rejected', 'Wrong secret', '', '', '', '']);
    lock.releaseLock();
    return jsonOut_({ ok: false, error: 'Unauthorized' });
  }

  var to = String(data.to || '').trim();
  var subject = String(data.subject || '').trim();
  var textBody = String(data.textBody || data.body || '');
  var htmlBody = String(data.htmlBody || '');
  if (!to || to.indexOf('@') === -1) {
    lock.releaseLock();
    return jsonOut_({ ok: false, error: '"to" email is required' });
  }
  if (!subject) {
    lock.releaseLock();
    return jsonOut_({ ok: false, error: '"subject" is required' });
  }
  if (!textBody && !htmlBody) {
    lock.releaseLock();
    return jsonOut_({ ok: false, error: '"textBody" or "htmlBody" is required' });
  }
  if (!textBody) {
    textBody = htmlBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  var options = {
    name: String(data.senderName || 'First LifeSavers'),
    htmlBody: htmlBody || undefined,
    replyTo: data.replyTo || undefined,
    cc: data.cc || undefined,
    bcc: data.bcc || undefined
  };

  // Optional small base64 attachments.
  if (data.attachments && data.attachments.length) {
    options.attachments = data.attachments.map(function (att) {
      return Utilities.newBlob(
        Utilities.base64Decode(att.base64),
        att.mimeType || 'application/octet-stream',
        att.fileName || 'attachment');
    });
  }

  try {
    GmailApp.sendEmail(to, subject, textBody, options);
    var remaining = MailApp.getRemainingDailyQuota();
    logRow_([new Date(), to, options.name, subject, 'sent', '',
      remaining, data.cc || '', data.bcc || '', data.replyTo || '']);
    lock.releaseLock();
    return jsonOut_({ ok: true, status: 'sent', remainingQuota: remaining });
  } catch (err) {
    var message = String(err && err.message ? err.message : err);
    logRow_([new Date(), to, options.name, subject, 'error', message,
      MailApp.getRemainingDailyQuota(),
      data.cc || '', data.bcc || '', data.replyTo || '']);
    lock.releaseLock();
    return jsonOut_({ ok: false, error: message });
  }
}
