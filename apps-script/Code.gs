/**
 * Bay Area Local Networks - form intake web app (Google Apps Script)
 *
 * Bind this script to the Google Sheet that holds submissions
 * (Sheet > Extensions > Apps Script), paste this file in as Code.gs.
 *
 * Script properties (Project Settings > Script properties):
 *   TURNSTILE_SECRET  required. Cloudflare Turnstile secret key.
 *                     Test secret (always passes): 1x0000000000000000000000000000000AA
 *   WEBAPP_URL        recommended. The deployed /exec URL, used in confirmation emails.
 *   ADMIN_EMAIL       optional. Gets a notice for each new event submission.
 *
 * Flow per POST: honeypot -> fill-time check -> Turnstile siteverify
 *   -> field validation -> rate limit -> write row (under lock) -> JSON reply.
 * Newsletter uses double opt-in: rows start verified = n until the
 * confirm button on the emailed link is pressed.
 */

var CONFIG = {
  SITE_NAME: 'Bay Area Local Networks',
  SITE_URL: 'https://localareanetworks.events',
  ALLOWED_HOSTNAMES: ['localareanetworks.events', 'www.localareanetworks.events'],
  TABS: { SUBSCRIBERS: 'Newsletter', EVENTS: 'Events', REJECTS: 'Rejects' },
  MIN_FILL_MS: 3000,                 // faster than this = bot
  MAX_FILL_MS: 2 * 60 * 60 * 1000,   // page open longer than 2 h = stale
  RATE_LIMIT_MAX: 3,                 // submissions per key per window
  RATE_LIMIT_WINDOW_S: 3600,
  TIMEZONE: 'America/Los_Angeles',
  EVENT_MAX_DAYS_AHEAD: 365,
  CATEGORIES: ['Music', 'Art', 'Tech', 'Community', 'Food', 'Workshop', 'Other']
};

var HEADERS = {
  Newsletter: ['submitted_at', 'email', 'name', 'zip', 'consent', 'verified', 'confirmed_at', 'status', 'token', 'source'],
  Events: ['submitted_at', 'status', 'title', 'date', 'start_time', 'end_time', 'venue', 'address', 'city', 'url',
           'category', 'description', 'organizer_email', 'source'],
  Rejects: ['logged_at', 'form', 'reason']
};

var EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[A-Za-z]{2,}$/;
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

/** Run once from the editor to create the tabs and header rows. */
function setup() {
  Object.keys(HEADERS).forEach(function (name) { sheet_(name); });
}

function doPost(e) {
  var form = 'unknown';
  try {
    var data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    form = (data.form === 'subscribe' || data.form === 'event') ? data.form : 'unknown';
    if (form === 'unknown') return reject_(form, 'unknown form', 'The submission was not accepted.');

    // 1. Honeypot. Reply "ok" so the bot learns nothing.
    if (str_(data.website)) {
      logReject_(form, 'honeypot');
      return json_({ ok: true, message: 'Received. Thank you.' });
    }

    // 2. Fill time
    var elapsed = Date.now() - Number(data.loaded_at);
    if (!isFinite(elapsed) || elapsed < CONFIG.MIN_FILL_MS || elapsed > CONFIG.MAX_FILL_MS) {
      return reject_(form, 'timing ' + elapsed, 'The page expired or was submitted too quickly. Reload the page and try again.');
    }

    // 3. Turnstile
    var ts = verifyTurnstile_(str_(data.turnstile_token), form);
    if (!ts.ok) return reject_(form, 'turnstile ' + ts.reason, 'Verification failed. Reload the page and try again.');

    // 4. Form-specific validation and write
    var result = form === 'subscribe' ? handleSubscribe_(data) : handleEvent_(data);
    if (!result.ok) return reject_(form, result.reason, result.message);
    return json_({ ok: true, message: result.message });
  } catch (err) {
    logReject_(form, 'server error: ' + (err && err.message ? err.message : err));
    return json_({ ok: false, message: 'Something went wrong on our side. Please try again later.' });
  }
}

/** Confirm / unsubscribe landing page. Uses a button, not the bare link, so email link scanners cannot confirm or unsubscribe. */
function doGet(e) {
  var p = (e && e.parameter) || {};
  var action = p.action === 'confirm' || p.action === 'unsubscribe' ? p.action : '';
  var token = UUID_RE.test(p.token || '') ? p.token : '';
  if (!action || !token) {
    return page_('<p>Nothing to see here. Visit <a href="' + CONFIG.SITE_URL + '" target="_top">' + esc_(CONFIG.SITE_NAME) + '</a>.</p>');
  }
  var label = action === 'confirm' ? 'Confirm subscription' : 'Unsubscribe';
  var intro = action === 'confirm'
    ? 'Press the button to confirm the newsletter subscription.'
    : 'Press the button to stop receiving the newsletter.';
  var body =
    '<p id="msg">' + intro + '</p>' +
    '<button id="b" style="font:inherit;padding:.7rem 1.2rem;border:0;border-radius:8px;background:#0b6e4f;color:#fff;cursor:pointer">' + label + '</button>' +
    '<script>' +
    'document.getElementById("b").onclick=function(){var b=this;b.disabled=true;' +
    'google.script.run.withSuccessHandler(function(m){document.getElementById("msg").textContent=m;b.remove();})' +
    '.withFailureHandler(function(){document.getElementById("msg").textContent="Something went wrong. Please try again.";b.disabled=false;})' +
    '.applyAction(' + JSON.stringify(action) + ',' + JSON.stringify(token) + ');};' +
    '</script>';
  return page_(body);
}

/** Called from the doGet page via google.script.run. */
function applyAction(action, token) {
  if ((action !== 'confirm' && action !== 'unsubscribe') || !UUID_RE.test(String(token))) {
    return 'That link is not valid.';
  }
  return withLock_(function () {
    var sh = sheet_(CONFIG.TABS.SUBSCRIBERS);
    var hit = findRow_(sh, 'token', token);
    if (!hit) return 'That link is not valid or has already been replaced by a newer one.';
    if (action === 'confirm') {
      setCells_(sh, hit.row, { verified: 'y', confirmed_at: now_(), status: 'active' });
      return 'Subscription confirmed. Thank you.';
    }
    setCells_(sh, hit.row, { status: 'unsubscribed' });
    return 'Unsubscribed. No further newsletters will be sent to this address.';
  });
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

function handleSubscribe_(d) {
  var email = normEmail_(d.email);
  if (!EMAIL_RE.test(email) || email.length > 254) return fail_('bad email', 'Please enter a valid email address.');
  var name = clean_(d.name, 80);
  var zip = str_(d.zip);
  if (zip && !/^\d{5}$/.test(zip)) return fail_('bad zip', 'ZIP code must be 5 digits.');
  if (d.consent !== 'yes') return fail_('no consent', 'Please check the consent box to continue.');
  if (rateLimited_('sub:' + email)) return fail_('rate limit', 'Too many attempts. Please try again in an hour.');
  if (MailApp.getRemainingDailyQuota() < 1) return fail_('mail quota', 'Signups are paused for today. Please try again tomorrow.');

  // Same reply whether or not the address is already on the list (no account enumeration).
  var generic = 'Almost done. Check your inbox for a confirmation email to finish subscribing.';

  var token = withLock_(function () {
    var sh = sheet_(CONFIG.TABS.SUBSCRIBERS);
    var hit = findRow_(sh, 'email', email);
    if (hit && hit.values.verified === 'y' && hit.values.status === 'active') return null; // already subscribed
    var t = Utilities.getUuid();
    if (hit) {
      setCells_(sh, hit.row, { token: t, status: 'pending', verified: 'n', name: name || hit.values.name, zip: zip || hit.values.zip });
    } else {
      appendObj_(sh, {
        submitted_at: now_(), email: email, name: name, zip: zip, consent: 'yes',
        verified: 'n', confirmed_at: '', status: 'pending', token: t, source: 'site'
      });
    }
    return t;
  });

  if (token) sendConfirmEmail_(email, name, token);
  return ok_(generic);
}

function handleEvent_(d) {
  var title = clean_(d.title, 120);
  if (title.length < 3) return fail_('bad title', 'Event title must be 3 to 120 characters.');

  var date = str_(d.date);
  if (!validDate_(date)) return fail_('bad date', 'Please enter a valid date.');
  var today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  var maxDate = Utilities.formatDate(new Date(Date.now() + CONFIG.EVENT_MAX_DAYS_AHEAD * 864e5), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  if (date < today) return fail_('date past', 'The event date cannot be in the past.');
  if (date > maxDate) return fail_('date far', 'Events can be submitted up to 12 months ahead.');

  var start = str_(d.start_time);
  var end = str_(d.end_time);
  if (!TIME_RE.test(start)) return fail_('bad start', 'Please enter a valid start time.');
  if (end && !TIME_RE.test(end)) return fail_('bad end', 'Please enter a valid end time.');
  if (end && end <= start) return fail_('end before start', 'End time must be after start time.');

  var venue = clean_(d.venue, 120);
  var address = clean_(d.address, 200);
  var city = clean_(d.city, 60);
  if (venue.length < 2) return fail_('bad venue', 'Please enter the venue name.');
  if (address.length < 3) return fail_('bad address', 'Please enter the street address.');
  if (city.length < 2) return fail_('bad city', 'Please enter the city.');

  var url = str_(d.url);
  if (url && (url.length > 300 || !/^https:\/\/[^\s<>"']+\.[^\s<>"']+$/i.test(url))) {
    return fail_('bad url', 'The event link must be a full address starting with https://');
  }

  var category = str_(d.category);
  if (CONFIG.CATEGORIES.indexOf(category) === -1) return fail_('bad category', 'Please choose a category.');

  var description = clean_(d.description, 1000, true);
  if (description.length < 10) return fail_('short description', 'Description must be at least 10 characters.');
  if (/(https?:\/\/|www\.)/i.test(description)) return fail_('link in description', 'Please remove links from the description and use the event link field instead.');

  var email = normEmail_(d.organizer_email);
  if (!EMAIL_RE.test(email) || email.length > 254) return fail_('bad organizer email', 'Please enter a valid organizer email.');
  if (rateLimited_('evt:' + email)) return fail_('rate limit', 'Too many submissions from this email. Please try again in an hour.');

  withLock_(function () {
    appendObj_(sheet_(CONFIG.TABS.EVENTS), {
      submitted_at: now_(), status: 'pending', title: title, date: date, start_time: start, end_time: end,
      venue: venue, address: address, city: city, url: url, category: category,
      description: description, organizer_email: email, source: 'site'
    });
  });

  notifyAdmin_(title, date, city);
  return ok_('Thank you. The event was received and will be reviewed before it is published.');
}

/* ------------------------------------------------------------------ */
/* Turnstile                                                           */
/* ------------------------------------------------------------------ */

function verifyTurnstile_(token, expectedAction) {
  if (!token) return { ok: false, reason: 'missing token' };
  if (token.length > 2048) return { ok: false, reason: 'token too long' };
  var secret = PropertiesService.getScriptProperties().getProperty('TURNSTILE_SECRET');
  if (!secret) throw new Error('TURNSTILE_SECRET script property is not set');

  var res = UrlFetchApp.fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'post',
    payload: { secret: secret, response: token, idempotency_key: Utilities.getUuid() },
    muteHttpExceptions: true
  });
  var body;
  try { body = JSON.parse(res.getContentText()); } catch (e) { return { ok: false, reason: 'bad siteverify reply' }; }
  if (!body.success) return { ok: false, reason: (body['error-codes'] || []).join(',') || 'failed' };

  // Test secrets return a dummy hostname/action, so skip these two checks in test mode.
  var testMode = secret.indexOf('1x0000') === 0 || secret.indexOf('2x0000') === 0 || secret.indexOf('3x0000') === 0;
  if (!testMode) {
    if (CONFIG.ALLOWED_HOSTNAMES.indexOf(body.hostname) === -1) return { ok: false, reason: 'hostname ' + body.hostname };
    if (body.action !== expectedAction) return { ok: false, reason: 'action ' + body.action };
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Email                                                               */
/* ------------------------------------------------------------------ */

function webAppUrl_() {
  return PropertiesService.getScriptProperties().getProperty('WEBAPP_URL') || ScriptApp.getService().getUrl();
}

function sendConfirmEmail_(email, name, token) {
  var base = webAppUrl_();
  var confirmUrl = base + '?action=confirm&token=' + encodeURIComponent(token);
  var unsubUrl = base + '?action=unsubscribe&token=' + encodeURIComponent(token);
  var hi = name ? 'Hi ' + name + ',' : 'Hi,';
  var plain = hi + '\n\nConfirm the subscription to the ' + CONFIG.SITE_NAME + ' newsletter here:\n' + confirmUrl +
    '\n\nIf this request was not made by you, ignore this email and nothing further will be sent.\n\n' +
    'Unsubscribe: ' + unsubUrl + '\n';
  var html = '<p>' + esc_(hi) + '</p>' +
    '<p>Confirm the subscription to the ' + esc_(CONFIG.SITE_NAME) + ' newsletter:</p>' +
    '<p><a href="' + esc_(confirmUrl) + '" style="display:inline-block;padding:10px 18px;background:#0b6e4f;color:#fff;border-radius:8px;text-decoration:none">Confirm subscription</a></p>' +
    '<p style="color:#5b5b5b">If this request was not made by you, ignore this email and nothing further will be sent.</p>' +
    '<p style="color:#5b5b5b;font-size:12px"><a href="' + esc_(unsubUrl) + '">Unsubscribe</a></p>';
  MailApp.sendEmail({
    to: email,
    subject: 'Confirm your subscription to ' + CONFIG.SITE_NAME,
    body: plain,
    htmlBody: html,
    name: CONFIG.SITE_NAME
  });
}

function notifyAdmin_(title, date, city) {
  var admin = PropertiesService.getScriptProperties().getProperty('ADMIN_EMAIL');
  if (!admin || MailApp.getRemainingDailyQuota() < 5) return;
  MailApp.sendEmail({
    to: admin,
    subject: '[BALN] New event pending review: ' + title,
    body: 'Title: ' + title + '\nDate: ' + date + '\nCity: ' + city + '\n\nReview: ' + SpreadsheetApp.getActive().getUrl()
  });
}

/* ------------------------------------------------------------------ */
/* Sheet helpers                                                       */
/* ------------------------------------------------------------------ */

function sheet_(name) {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function headerMap_(sh) {
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  var map = {};
  head.forEach(function (h, i) { map[String(h)] = i; });
  return map;
}

function appendObj_(sh, obj) {
  var map = headerMap_(sh);
  var row = new Array(Object.keys(map).length).fill('');
  Object.keys(obj).forEach(function (k) { if (k in map) row[map[k]] = safeCell_(obj[k]); });
  sh.appendRow(row);
}

function findRow_(sh, col, value) {
  var map = headerMap_(sh);
  if (!(col in map) || sh.getLastRow() < 2) return null;
  var values = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  for (var i = values.length - 1; i >= 0; i--) {
    if (String(values[i][map[col]]) === String(value)) {
      var obj = {};
      Object.keys(map).forEach(function (k) { obj[k] = String(values[i][map[k]]); });
      return { row: i + 2, values: obj };
    }
  }
  return null;
}

function setCells_(sh, row, obj) {
  var map = headerMap_(sh);
  Object.keys(obj).forEach(function (k) {
    if (k in map) sh.getRange(row, map[k] + 1).setValue(safeCell_(obj[k]));
  });
}

function logReject_(form, reason) {
  try {
    appendObj_(sheet_(CONFIG.TABS.REJECTS), { logged_at: now_(), form: form, reason: String(reason).slice(0, 300) });
  } catch (e) { /* logging must never break the reply */ }
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ------------------------------------------------------------------ */
/* Validation and output helpers                                       */
/* ------------------------------------------------------------------ */

function rateLimited_(key) {
  var cache = CacheService.getScriptCache();
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, key, Utilities.Charset.UTF_8);
  var k = 'rl_' + Utilities.base64EncodeWebSafe(digest);
  var n = Number(cache.get(k) || 0);
  if (n >= CONFIG.RATE_LIMIT_MAX) return true;
  cache.put(k, String(n + 1), CONFIG.RATE_LIMIT_WINDOW_S);
  return false;
}

function str_(v) { return v == null ? '' : String(v).trim(); }

function normEmail_(v) { return str_(v).toLowerCase(); }

/** Strip tags and control characters, collapse spaces, cap length. */
function clean_(v, max, keepNewlines) {
  var s = str_(v).replace(/<[^>]*>/g, '');
  s = keepNewlines
    ? s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n')
    : s.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ');
  return s.trim().slice(0, max);
}

/** Block spreadsheet formula injection (=, +, -, @ at the start of a cell). */
function safeCell_(v) {
  var s = v == null ? '' : String(v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function validDate_(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  var d = new Date(s + 'T12:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

function now_() { return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, "yyyy-MM-dd'T'HH:mm:ssXXX"); }

function esc_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function ok_(message) { return { ok: true, message: message }; }
function fail_(reason, message) { return { ok: false, reason: reason, message: message }; }

function reject_(form, reason, message) {
  logReject_(form, reason);
  return json_({ ok: false, message: message });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function page_(bodyHtml) {
  return HtmlService.createHtmlOutput(
    '<div style="font-family:system-ui,sans-serif;max-width:480px;margin:3rem auto;padding:0 1rem;line-height:1.5">' +
    '<h1 style="font-size:1.4rem">' + esc_(CONFIG.SITE_NAME) + '</h1>' + bodyHtml + '</div>'
  ).setTitle(CONFIG.SITE_NAME).addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
