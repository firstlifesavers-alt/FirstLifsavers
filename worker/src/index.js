// First LifeSavers portal — Cloudflare Worker backend.
// Plain JavaScript, no dependencies. Implements API-CONTRACT.md exactly.
// Bindings: DB (D1). Proof uploads are stored chunked in D1, so no R2
// bucket (and no paid plan) is needed. Vars: ALLOWED_ORIGINS, EMAIL_FROM,
// ADMIN_EMAIL, PORTAL_URL. Secrets: SETUP_CODE, GMAIL_SCRIPT_URL +
// GMAIL_SCRIPT_SECRET (Gmail via Google Sheet Apps Script, primary email
// sender), RESEND_API_KEY (fallback).

const PBKDF2_ITERATIONS = 100000; // Cloudflare WebCrypto caps PBKDF2 at 100k.
const SESSION_DAYS = 30;
const CLAIM_TOKEN_DAYS = 7;
const MAGIC_LINK_MINUTES = 60;
const INSTRUCTOR_CERT_MONTHS = 12; // teach for a year, then admin renews
const EMAIL_SENDER_NAME = 'First LifeSavers';
const MAX_PROOF_BYTES = 8 * 1024 * 1024;
const PROOF_TYPES = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // client resizes to 512px first
const AVATAR_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};
const AVATAR_PRIVACY_LEVELS = ['private', 'instructors', 'public'];
const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
const CHAT_IMAGE_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', gif: 'image/gif',
};

// ---------------------------------------------------------------- utilities

function nowIso() {
  return new Date().toISOString();
}
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  const pad = (n) => String(n).padStart(2, '0');
  return `${ny}-${pad(nm)}-${pad(nd)}`;
}
function addDaysIso(days) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}
function str(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}
function intOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}
function boolVal(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function fail(status, message) {
  throw new ApiError(status, message);
}

// ------------------------------------------------------------------- crypto

const enc = new TextEncoder();
function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomToken(bytes = 32) {
  return bytesToB64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function constantTimeEqual(a, b) {
  const ba = typeof a === 'string' ? enc.encode(a) : a;
  const bb = typeof b === 'string' ? enc.encode(b) : b;
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ba[i % ba.length] || 0) ^ (bb[i % bb.length] || 0);
  }
  return diff === 0;
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, 256);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToB64url(salt)}$${bytesToB64url(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  try {
    const [scheme, iterStr, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'pbkdf2-sha256') return false;
    const iterations = parseInt(iterStr, 10);
    if (!iterations || iterations < 1) return false;
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: b64urlToBytes(saltB64), iterations }, key, 256);
    return constantTimeEqual(new Uint8Array(bits), b64urlToBytes(hashB64));
  } catch {
    return false;
  }
}
function tempPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
function makeSerial(issueDate) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const suffix = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `FLS-${issueDate.slice(0, 4)}-${suffix}`;
}

// ----------------------------------------------------------------------- db

async function one(env, sql, ...params) {
  return env.DB.prepare(sql).bind(...params).first();
}
async function all(env, sql, ...params) {
  const res = await env.DB.prepare(sql).bind(...params).all();
  return res.results || [];
}
async function run(env, sql, ...params) {
  return env.DB.prepare(sql).bind(...params).run();
}
function changesOf(res) {
  return (res && res.meta && res.meta.changes) || 0;
}
function lastIdOf(res) {
  return res && res.meta ? res.meta.last_row_id : null;
}

// -------------------------------------------------------------------- shapes

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    phone: u.phone,
    role: u.role,
    status: u.status,
    certificate_mode: u.certificate_mode,
    token_balance: u.token_balance,
    can_see_directory: !!u.can_see_directory,
    gender: u.gender || null,
    has_avatar: !!u.avatar_content_type,
    avatar_privacy: u.avatar_privacy || 'instructors',
    avatar_version: u.avatar_updated_at || null,
    show_on_public_page: u.show_on_public_page === undefined
      ? true : !!u.show_on_public_page,
    certificate_approval_mode: u.certificate_approval_mode || 'inherit',
    certificate_approval_required:
      u._certificate_approval_required === undefined
        ? null : !!u._certificate_approval_required,
    instructor_certificate: u.instructor_cert_serial ? {
      serial: u.instructor_cert_serial,
      issued_date: u.instructor_cert_issued_date,
      expiry_date: u.instructor_cert_expiry_date,
      expired: u.instructor_cert_expiry_date < todayStr(),
    } : null,
    created_at: u.created_at,
  };
}
function typeShape(t) {
  return {
    id: t.id, name: t.name, code: t.code,
    validity_months: t.validity_months, description: t.description,
    active: !!t.active,
  };
}
function qualShape(q) {
  return {
    id: q.id, instructor_id: q.instructor_id, instructor_name: q.instructor_name,
    certificate_type_id: q.certificate_type_id, type_name: q.type_name,
    organization: q.organization, proof_filename: q.proof_filename,
    has_proof: !!q.proof_key, status: q.status, expiry_date: q.expiry_date,
    admin_note: q.admin_note, created_at: q.created_at,
  };
}
function studentShape(s) {
  return {
    id: s.id, name: s.name, email: s.email, phone: s.phone,
    created_by: s.created_by, instructor_id: s.instructor_id,
    instructor_name: s.instructor_name || null, created_at: s.created_at,
    has_account: !!s.user_id,
  };
}
function certStatus(c) {
  if (c.approval_state === 'pending') return 'pending_approval';
  if (c.approval_state === 'rejected') return 'rejected';
  if (c.status === 'revoked') return 'revoked';
  return c.expiry_date < todayStr() ? 'expired' : 'active';
}
function certShape(c) {
  return {
    id: c.id, serial: c.serial, student_id: c.student_id,
    student_name: c.student_name, student_email: c.student_email,
    certificate_type_id: c.certificate_type_id, type_name: c.type_name,
    organization: c.organization, instructor_id: c.instructor_id,
    instructor_name: c.instructor_name, issue_date: c.issue_date,
    expiry_date: c.expiry_date, status: certStatus(c),
    approval_state: c.approval_state || null,
    approval_reason: c.approval_reason || null,
    renewed_from_id: c.renewed_from_id, created_at: c.created_at,
  };
}
function classShape(c) {
  const taken = c.seats_taken || 0;
  return {
    id: c.id, title: c.title, certificate_type_id: c.certificate_type_id,
    type_name: c.type_name || null, starts_at: c.starts_at, ends_at: c.ends_at,
    location: c.location, capacity: c.capacity, price_note: c.price_note,
    description: c.description, visibility: c.visibility,
    created_by: c.created_by, creator_name: c.creator_name,
    creator_role: c.creator_role, owner_instructor_id: c.owner_instructor_id,
    owner_name: c.owner_name || c.creator_name || 'First LifeSavers',
    seats_taken: taken,
    seats_left: c.capacity === null || c.capacity === undefined
      ? null : Math.max(c.capacity - taken, 0),
    status: c.status,
  };
}
function enrollmentShape(e) {
  return {
    id: e.id, class_id: e.class_id, name: e.name, email: e.email,
    phone: e.phone, note: e.note, status: e.status,
    student_id: e.student_id, created_at: e.created_at,
  };
}
function jobShape(j) {
  return {
    id: j.id, title: j.title, certificate_type_id: j.certificate_type_id,
    type_name: j.type_name || null, starts_at: j.starts_at,
    location: j.location, pay_note: j.pay_note, description: j.description,
    status: j.status, assigned_instructor_id: j.assigned_instructor_id,
    assigned_name: j.assigned_name || null, created_at: j.created_at,
  };
}

// --------------------------------------------------------------------- email

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Simple HTML version of a plain-text email (paragraphs + links). */
function textToHtml(text) {
  const paragraphs = String(text || '').split(/\n{2,}/).map((para) => {
    const linked = escapeHtml(para).replace(
      /(https?:\/\/[^\s<]+)/g,
      '<a href="$1" style="color:#D3213A">$1</a>');
    return `<p style="margin:0 0 14px">${linked.replace(/\n/g, '<br>')}</p>`;
  }).join('');
  return '<div style="font-family:Arial,Helvetica,sans-serif;color:#182945;' +
    'font-size:16px;line-height:1.5;max-width:560px">' +
    '<div style="margin-bottom:16px">' +
    '<img src="https://app.firstlifesavers.com/assets/logo-horizontal.png" ' +
    'alt="First LifeSavers" width="280" ' +
    'style="display:block;width:280px;max-width:100%;height:auto"></div>' +
    paragraphs + '</div>';
}

function gmailConfigured(env) {
  return !!(env.GMAIL_SCRIPT_URL && env.GMAIL_SCRIPT_SECRET);
}
function resendConfigured(env) {
  return !!(env.RESEND_API_KEY && env.EMAIL_FROM);
}
function emailConfigured(env) {
  return gmailConfigured(env) || resendConfigured(env);
}

async function emailRowDetails(env, emailRow) {
  if (emailRow._details) return emailRow._details;
  const row = await one(env,
    'SELECT * FROM email_details WHERE email_id = ?', emailRow.id);
  return row || {};
}

/**
 * Send one outbox row. Gmail (Google Sheet Apps Script) is the primary
 * sender when GMAIL_SCRIPT_URL + GMAIL_SCRIPT_SECRET are configured;
 * Resend is the fallback. Returns 'sent' | 'failed' | 'skipped'
 * (skipped = no sender configured yet, email stays queued).
 * Never throws.
 */
async function attemptSend(env, emailRow) {
  if (!emailConfigured(env)) return 'skipped';
  const details = await emailRowDetails(env, emailRow);
  const senderName = details.sender_name || EMAIL_SENDER_NAME;
  const htmlBody = details.html_body || textToHtml(emailRow.body);
  try {
    if (gmailConfigured(env)) {
      // Apps Script web app: sends via GmailApp and logs the row in the
      // Google Sheet. Payload: secret, senderName, to, cc, bcc, subject,
      // htmlBody, textBody, replyTo.
      const res = await fetch(env.GMAIL_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: env.GMAIL_SCRIPT_SECRET,
          senderName,
          to: emailRow.to_email,
          cc: details.cc || undefined,
          bcc: details.bcc || undefined,
          subject: emailRow.subject,
          htmlBody,
          textBody: emailRow.body,
          replyTo: details.reply_to || undefined,
        }),
        redirect: 'follow',
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* non-JSON reply */ }
      if (res.ok && data && data.ok) {
        await run(env,
          "UPDATE email_outbox SET status='sent', provider='gmail', error=NULL, sent_at=? WHERE id=?",
          nowIso(), emailRow.id);
        return 'sent';
      }
      const detail = (data && data.error) || text.slice(0, 500);
      await run(env,
        "UPDATE email_outbox SET status='failed', provider='gmail', error=? WHERE id=?",
        `Gmail Apps Script HTTP ${res.status}: ${detail}`, emailRow.id);
      return 'failed';
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [emailRow.to_email],
        cc: details.cc ? [details.cc] : undefined,
        bcc: details.bcc ? [details.bcc] : undefined,
        reply_to: details.reply_to || undefined,
        subject: emailRow.subject,
        text: emailRow.body,
        html: htmlBody,
      }),
    });
    if (res.ok) {
      await run(env,
        "UPDATE email_outbox SET status='sent', provider='resend', error=NULL, sent_at=? WHERE id=?",
        nowIso(), emailRow.id);
      return 'sent';
    }
    let detail = '';
    try { detail = (await res.text()).slice(0, 500); } catch { /* ignore */ }
    await run(env,
      "UPDATE email_outbox SET status='failed', provider='resend', error=? WHERE id=?",
      `Resend HTTP ${res.status}: ${detail}`, emailRow.id);
    return 'failed';
  } catch (err) {
    try {
      await run(env,
        "UPDATE email_outbox SET status='failed', provider=?, error=? WHERE id=?",
        gmailConfigured(env) ? 'gmail' : 'resend',
        String(err && err.message ? err.message : err).slice(0, 500),
        emailRow.id);
    } catch { /* ignore */ }
    return 'failed';
  }
}

/**
 * Queue an email in the outbox and best-effort send it immediately when a
 * sender is configured. Until Abe connects Gmail, emails stay queued
 * (nothing breaks) and the admin outbox says "Gmail not connected yet".
 * opts: { senderName, htmlBody, replyTo, cc, bcc }
 */
async function queueEmail(env, toEmail, subject, body, opts = {}) {
  try {
    if (!toEmail) return null;
    const res = await run(env,
      'INSERT INTO email_outbox (to_email, subject, body, status, created_at) VALUES (?, ?, ?, ?, ?)',
      toEmail, subject, body, 'queued', nowIso());
    const id = lastIdOf(res);
    const details = {
      sender_name: opts.senderName || EMAIL_SENDER_NAME,
      html_body: opts.htmlBody || textToHtml(body),
      reply_to: opts.replyTo || null,
      cc: opts.cc || null,
      bcc: opts.bcc || null,
    };
    await run(env,
      `INSERT INTO email_details (email_id, sender_name, html_body, reply_to, cc, bcc)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id, details.sender_name, details.html_body, details.reply_to,
      details.cc, details.bcc);
    if (emailConfigured(env)) {
      await attemptSend(env,
        { id, to_email: toEmail, subject, body, _details: details });
    }
    return id;
  } catch {
    return null;
  }
}

/** In-app notification (approvals, renewals). Never fails the request. */
async function notifyUser(env, userId, type, title, body, link) {
  try {
    if (!userId) return;
    await run(env,
      `INSERT INTO user_notifications (user_id, type, title, body, link, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      userId, type, title, body || null, link || null, nowIso());
  } catch { /* ignore */ }
}

async function notifyAdmins(env, type, title, body, link) {
  const admins = await all(env,
    "SELECT id FROM users WHERE role = 'admin' AND status = 'active'");
  for (const a of admins) await notifyUser(env, a.id, type, title, body, link);
  return admins;
}

// ---------------------------------------------------------------- validation

function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || String(body[f]).trim() === '') {
      fail(400, `${f} is required`);
    }
  }
}
function validEmail(email) {
  if (!email || !EMAIL_RE.test(email)) fail(400, 'A valid email is required');
  return email.toLowerCase();
}
function validPassword(password) {
  if (!password || String(password).length < 8) {
    fail(400, 'Password must be at least 8 characters');
  }
  return String(password);
}
function validDateField(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (!isValidDateStr(value)) fail(400, `${field} must be a valid YYYY-MM-DD date`);
  return value;
}
function validDateTimeField(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value);
  if (isValidDateStr(s)) return s;
  if (Number.isNaN(Date.parse(s))) fail(400, `${field} must be a valid date/time`);
  return s;
}

// ---------------------------------------------------------------------- auth

async function createSession(env, userId) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  await run(env,
    'INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
    userId, tokenHash, addDaysIso(SESSION_DAYS), nowIso());
  return token;
}

async function authenticate(env, request) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) fail(401, 'Authentication required');
  const tokenHash = await sha256Hex(match[1].trim());
  const row = await one(env,
    `SELECT s.id AS session_id, s.expires_at, u.*,
            x.gender, x.show_on_public_page,
            pp.content_type AS avatar_content_type,
            pp.privacy AS avatar_privacy,
            pp.updated_at AS avatar_updated_at,
            ic.serial AS instructor_cert_serial,
            ic.issued_date AS instructor_cert_issued_date,
            ic.expiry_date AS instructor_cert_expiry_date,
            cas.mode AS certificate_approval_mode
       FROM sessions s JOIN users u ON u.id = s.user_id
       LEFT JOIN user_extras x ON x.user_id = u.id
       LEFT JOIN profile_pictures pp ON pp.user_id = u.id
       LEFT JOIN instructor_certificates ic ON ic.user_id = u.id
       LEFT JOIN certificate_approval_settings cas ON cas.user_id = u.id
      WHERE s.token_hash = ?`, tokenHash);
  if (!row) fail(401, 'Invalid or expired session');
  if (row.expires_at <= nowIso()) {
    await run(env, 'DELETE FROM sessions WHERE id = ?', row.session_id);
    fail(401, 'Invalid or expired session');
  }
  // Status is re-checked on every request so suspension takes effect at once.
  if (row.status === 'pending') fail(403, 'Your account is awaiting approval');
  if (row.status === 'suspended') fail(403, 'Your account is suspended');
  if (row.status === 'rejected') fail(403, 'Your account was not approved');
  if (row.status !== 'active') fail(403, 'Your account is not active');
  row._token_hash = tokenHash;
  return row;
}

// The admin account is also instructor-capable (one login): admin passes
// instructor-role checks everywhere. Admin-only routes stay admin-only.
function isInstructor(user) {
  return user.role === 'instructor' || user.role === 'admin';
}
function requireRole(user, ...roles) {
  if (roles.includes(user.role)) return;
  if (roles.includes('instructor') && user.role === 'admin') return;
  fail(403, 'You do not have access to this');
}

const USER_SELECT = `
  SELECT u.*, x.gender, x.show_on_public_page,
         pp.content_type AS avatar_content_type,
         pp.privacy AS avatar_privacy,
         pp.updated_at AS avatar_updated_at,
         ic.serial AS instructor_cert_serial,
         ic.issued_date AS instructor_cert_issued_date,
         ic.expiry_date AS instructor_cert_expiry_date,
         cas.mode AS certificate_approval_mode
    FROM users u
    LEFT JOIN user_extras x ON x.user_id = u.id
    LEFT JOIN profile_pictures pp ON pp.user_id = u.id
    LEFT JOIN instructor_certificates ic ON ic.user_id = u.id
    LEFT JOIN certificate_approval_settings cas ON cas.user_id = u.id`;

async function getUserByEmail(env, email) {
  return one(env, `${USER_SELECT} WHERE u.email = ? COLLATE NOCASE`, email);
}
async function getUserById(env, id) {
  return one(env, `${USER_SELECT} WHERE u.id = ?`, id);
}

function validGender(value, required) {
  const g = String(value || '').trim().toLowerCase();
  if (!g) {
    if (required) fail(400, 'gender is required (male or female)');
    return null;
  }
  if (!['male', 'female'].includes(g)) {
    fail(400, 'gender must be male or female');
  }
  return g;
}

async function setUserExtras(env, userId, { gender, showOnPublicPage }) {
  const existing = await one(env,
    'SELECT * FROM user_extras WHERE user_id = ?', userId);
  const nextGender = gender !== undefined ? gender : (existing ? existing.gender : null);
  const nextShow = showOnPublicPage !== undefined
    ? (showOnPublicPage ? 1 : 0)
    : (existing ? existing.show_on_public_page : 1);
  await run(env,
    `INSERT INTO user_extras (user_id, gender, show_on_public_page, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       gender = excluded.gender,
       show_on_public_page = excluded.show_on_public_page,
       updated_at = excluded.updated_at`,
    userId, nextGender, nextShow, nowIso());
}

async function insertUser(env, { name, email, phone, password, role, status, certificateMode, canSeeDirectory, gender }) {
  const hash = await hashPassword(password);
  const ts = nowIso();
  try {
    const res = await run(env,
      `INSERT INTO users (email, name, phone, password_hash, role, status,
                          certificate_mode, token_balance, can_see_directory,
                          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      email, name, phone || null, hash, role, status,
      certificateMode || 'tokens', canSeeDirectory ? 1 : 0, ts, ts);
    const newId = lastIdOf(res);
    if (gender) await setUserExtras(env, newId, { gender });
    return getUserById(env, newId);
  } catch (err) {
    if (String(err && err.message).includes('UNIQUE')) {
      fail(409, 'An account with this email already exists');
    }
    throw err;
  }
}

// ------------------------------------------- instructor certificate (1 year)
// Every approved instructor (admin included) gets a First LifeSavers
// Instructor Certificate and may teach/issue for one year. After expiry
// an admin must renew it. Existing approved instructors are backfilled
// lazily with a certificate issued today (expiry one year from now),
// since their original approval date was not recorded.

function instructorCertShape(row, user, qualifications) {
  if (!row) return null;
  return {
    user_id: row.user_id,
    instructor_name: user ? user.name : row.instructor_name,
    serial: row.serial,
    issued_date: row.issued_date,
    expiry_date: row.expiry_date,
    expired: row.expiry_date < todayStr(),
    status: row.expiry_date < todayStr() ? 'expired' : 'active',
    qualifications: qualifications || [],
  };
}

async function getInstructorCertificateRow(env, userId) {
  return one(env,
    `SELECT ic.*, u.name AS instructor_name
       FROM instructor_certificates ic JOIN users u ON u.id = ic.user_id
      WHERE ic.user_id = ?`, userId);
}

async function ensureInstructorCertificate(env, user) {
  if (!user || !isInstructor(user) || user.status !== 'active') return null;
  let row = await getInstructorCertificateRow(env, user.id);
  if (row) return row;
  const issued = todayStr();
  const expiry = addMonths(issued, INSTRUCTOR_CERT_MONTHS);
  for (let attempt = 0; attempt < 10 && !row; attempt++) {
    try {
      await run(env,
        `INSERT INTO instructor_certificates
           (user_id, serial, issued_date, expiry_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        user.id, makeSerial(issued).replace('FLS-', 'FLS-INST-'),
        issued, expiry, nowIso(), nowIso());
      row = await getInstructorCertificateRow(env, user.id);
    } catch (err) {
      if (String(err && err.message).includes('UNIQUE')) {
        row = await getInstructorCertificateRow(env, user.id);
        if (!row) continue; // serial collision: retry with a fresh serial
      } else {
        throw err;
      }
    }
  }
  return row;
}

/** Backfill certificates for every active instructor/admin missing one. */
async function ensureAllInstructorCertificates(env) {
  const missing = await all(env,
    `SELECT u.* FROM users u
       LEFT JOIN instructor_certificates ic ON ic.user_id = u.id
      WHERE u.role IN ('instructor', 'admin') AND u.status = 'active'
        AND ic.user_id IS NULL`);
  for (const u of missing) await ensureInstructorCertificate(env, u);
  return missing.length;
}

/**
 * Block teaching actions when the instructor certificate has expired.
 * Admins are exempt from the block (they renew certificates, including
 * their own) but still hold a certificate with an expiry date.
 */
async function requireTeachingValid(env, user) {
  if (!user || user.role !== 'instructor') return null;
  const row = await ensureInstructorCertificate(env, user);
  if (row && row.expiry_date < todayStr()) {
    fail(403,
      `Your First LifeSavers instructor certificate expired on ` +
      `${row.expiry_date}. Ask an admin to renew it before teaching ` +
      `or issuing certificates.`);
  }
  return row;
}

/** Queue a one-time "expiring soon" email per expiry date (checked lazily). */
async function checkInstructorCertExpiring(env) {
  try {
    const soon = new Date(Date.now() + 30 * 86400000)
      .toISOString().slice(0, 10);
    const rows = await all(env,
      `SELECT ic.*, u.name, u.email FROM instructor_certificates ic
         JOIN users u ON u.id = ic.user_id
        WHERE u.status = 'active' AND ic.expiry_date >= ?
          AND ic.expiry_date <= ?`, todayStr(), soon);
    for (const r of rows) {
      const key = `instructor_cert_expiring_notified_${r.user_id}_${r.expiry_date}`;
      if ((await getSetting(env, key, '')) === '1') continue;
      await run(env,
        `INSERT INTO settings (key, value) VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'`, key);
      await queueEmail(env, r.email,
        'Your First LifeSavers instructor certificate expires soon',
        `Hello ${r.name},\n\nYour First LifeSavers instructor ` +
        `certificate (${r.serial}) expires on ${r.expiry_date}. ` +
        `Please ask an admin to renew it so you can keep teaching ` +
        `and issuing certificates.` +
        (env.PORTAL_URL
          ? `\n\nInstructor login: ${env.PORTAL_URL}/#/instructor-login`
          : '') +
        `\n\nFirst LifeSavers`);
      await notifyUser(env, r.user_id, 'instructor_certificate_expiring',
        'Instructor certificate expires soon',
        `Your instructor certificate expires on ${r.expiry_date}. ` +
        'Ask an admin to renew it.', '#/my/instructor-certificate');
    }
  } catch { /* never fail the main request */ }
}

// ---------------------------------------------- certificate approval setting

async function certificateApprovalRequired(env, issuer) {
  if (!issuer || issuer.role !== 'instructor') return false; // admin: never
  const mode = issuer.certificate_approval_mode || 'inherit';
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  return (await getSetting(env, 'certificates_need_admin_approval', '0')) === '1';
}

/** Attach computed fields publicUser() needs (approval + instructor cert). */
async function enrichUser(env, user) {
  if (!user) return user;
  if (isInstructor(user) && user.status === 'active') {
    await ensureInstructorCertificate(env, user);
    const fresh = await getUserById(env, user.id);
    if (fresh) Object.assign(user, fresh);
  }
  user._certificate_approval_required =
    await certificateApprovalRequired(env, user);
  return user;
}

// ------------------------------------------------------------- domain queries

const QUAL_SELECT = `
  SELECT q.*, u.name AS instructor_name, t.name AS type_name
    FROM qualifications q
    JOIN users u ON u.id = q.instructor_id
    JOIN certificate_types t ON t.id = q.certificate_type_id`;

const STUDENT_SELECT = `
  SELECT s.*, iu.name AS instructor_name
    FROM students s
    LEFT JOIN users iu ON iu.id = s.instructor_id`;

const CERT_SELECT = `
  SELECT c.*, s.name AS student_name, s.email AS student_email,
         s.user_id AS student_user_id, s.instructor_id AS student_instructor_id,
         t.name AS type_name, iu.name AS instructor_name,
         ca.state AS approval_state, ca.decision_reason AS approval_reason
    FROM certificates c
    JOIN students s ON s.id = c.student_id
    JOIN certificate_types t ON t.id = c.certificate_type_id
    LEFT JOIN users iu ON iu.id = c.instructor_id
    LEFT JOIN certificate_approvals ca ON ca.certificate_id = c.id`;

const CLASS_SELECT = `
  SELECT cl.*, t.name AS type_name, cu.name AS creator_name,
         cu.role AS creator_role, ou.name AS owner_name,
         (SELECT COUNT(*) FROM enrollments e
           WHERE e.class_id = cl.id AND e.status = 'confirmed') AS seats_taken
    FROM classes cl
    LEFT JOIN certificate_types t ON t.id = cl.certificate_type_id
    LEFT JOIN users cu ON cu.id = cl.created_by
    LEFT JOIN users ou ON ou.id = cl.owner_instructor_id`;

const JOB_SELECT = `
  SELECT j.*, t.name AS type_name, au.name AS assigned_name
    FROM jobs j
    LEFT JOIN certificate_types t ON t.id = j.certificate_type_id
    LEFT JOIN users au ON au.id = j.assigned_instructor_id`;

async function getType(env, id) {
  const t = await one(env, 'SELECT * FROM certificate_types WHERE id = ?', id);
  if (!t) fail(400, 'Unknown certificate type');
  return t;
}

// A student is visible to: admin (all), its owning/creating instructor.
function studentVisibleTo(student, user) {
  if (user.role === 'admin') return true;
  if (user.role === 'instructor') {
    return student.instructor_id === user.id || student.created_by === user.id;
  }
  return false;
}
async function getScopedStudent(env, user, id) {
  const s = await one(env, `${STUDENT_SELECT} WHERE s.id = ?`, id);
  if (!s || !studentVisibleTo(s, user)) fail(404, 'Student not found');
  return s;
}

function certVisibleTo(cert, user) {
  if (user.role === 'admin') return true;
  if (user.role === 'instructor') return cert.instructor_id === user.id;
  if (user.role === 'student') return cert.student_user_id === user.id;
  return false;
}
async function getScopedCert(env, user, id) {
  const c = await one(env, `${CERT_SELECT} WHERE c.id = ?`, id);
  if (!c || !certVisibleTo(c, user)) fail(404, 'Certificate not found');
  return c;
}

function classOwnedBy(cls, user) {
  return user.role === 'admin'
    || cls.owner_instructor_id === user.id
    || cls.created_by === user.id;
}
async function getClass(env, id) {
  return one(env, `${CLASS_SELECT} WHERE cl.id = ?`, id);
}
async function getOwnedClass(env, user, id) {
  const cls = await getClass(env, id);
  if (!cls || !classOwnedBy(cls, user)) fail(404, 'Class not found');
  return cls;
}

async function approvedQualification(env, instructorId, typeId, issueDate) {
  const direct = await one(env,
    `SELECT * FROM qualifications
      WHERE instructor_id = ? AND certificate_type_id = ? AND status = 'approved'
        AND (expiry_date IS NULL OR (expiry_date >= ? AND expiry_date >= ?))
      ORDER BY expiry_date DESC LIMIT 1`,
    instructorId, typeId, todayStr(), issueDate);
  if (direct) return direct;
  // Implied qualification: an admin-set rule for an organization says
  // qualifying for X also qualifies for Y (seeded: AHA BLS -> Heartsaver).
  // The source qualification must itself be approved and unexpired, and
  // both certificates must still be ones the organization can give.
  const implied = await one(env,
    `SELECT q.*, ft.name AS implied_from_name
       FROM qualifications q
       JOIN organizations o
         ON q.organization = o.name OR q.organization = o.short_name
       JOIN organization_qualification_implications imp
         ON imp.organization_id = o.id
        AND imp.from_certificate_type_id = q.certificate_type_id
        AND imp.to_certificate_type_id = ?
       JOIN certificate_types ft ON ft.id = imp.from_certificate_type_id
       JOIN organization_certificates oc_from
         ON oc_from.organization_id = o.id
        AND oc_from.certificate_type_id = imp.from_certificate_type_id
       JOIN organization_certificates oc_to
         ON oc_to.organization_id = o.id
        AND oc_to.certificate_type_id = imp.to_certificate_type_id
      WHERE q.instructor_id = ? AND q.status = 'approved' AND o.active = 1
        AND (q.expiry_date IS NULL OR (q.expiry_date >= ? AND q.expiry_date >= ?))
      ORDER BY q.expiry_date DESC LIMIT 1`,
    typeId, instructorId, todayStr(), issueDate);
  if (implied) implied.implied = true;
  return implied || null;
}

async function linkStudentUser(env, student) {
  // If a student account already exists for this email, link the record.
  if (student.user_id) return student;
  const u = await getUserByEmail(env, student.email);
  if (u && u.role === 'student') {
    await run(env, 'UPDATE students SET user_id = ?, updated_at = ? WHERE id = ?',
      u.id, nowIso(), student.id);
    student.user_id = u.id;
  }
  return student;
}

async function createStudentRecord(env, { name, email, phone, createdBy, instructorId }) {
  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO students (name, email, phone, created_by, instructor_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    name, email, phone || null, createdBy || null, instructorId || null, ts, ts);
  const s = await one(env, `${STUDENT_SELECT} WHERE s.id = ?`, lastIdOf(res));
  return linkStudentUser(env, s);
}

// ------------------------------------------------------- student invites
// Students get accounts by email invite: a secure claim link to set a
// password, then they sign in at "See my certificates" to view/download.

async function createClaimToken(env, student) {
  await run(env,
    'UPDATE claim_tokens SET used_at = ? WHERE email = ? COLLATE NOCASE AND used_at IS NULL',
    nowIso(), student.email.toLowerCase());
  const raw = randomToken(32);
  await run(env,
    `INSERT INTO claim_tokens (email, student_id, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    student.email.toLowerCase(), student.id, await sha256Hex(raw),
    addDaysIso(CLAIM_TOKEN_DAYS), nowIso());
  return raw;
}

/**
 * The "see/download your certificates" link block for a student email:
 * a claim link (set password) when they have no account yet, otherwise
 * the See my certificates login. Creates a fresh claim token.
 */
async function studentAccessLinkText(env, student) {
  const base = env.PORTAL_URL || '';
  const fresh = await one(env, 'SELECT * FROM students WHERE id = ?', student.id);
  const linked = fresh ? await linkStudentUser(env, fresh) : student;
  if (linked.user_id) {
    return `\n\nSee and download your certificates: sign in at ` +
      `${base}/#/student-login (See my certificates) with this email ` +
      `address. Forgot your password? Use "Email me a sign-in link" there.`;
  }
  const raw = await createClaimToken(env, linked);
  return `\n\nSee and download your certificates: set up your student ` +
    `account here (link expires in ${CLAIM_TOKEN_DAYS} days):\n` +
    `${base}/#/claim?token=${encodeURIComponent(raw)}\n` +
    `After that, sign in anytime at ${base}/#/student-login ` +
    `(See my certificates).`;
}

/** Invite email when a student record is added (no certificate yet). */
async function queueStudentInvite(env, student) {
  if (!student || !student.email) return null;
  const linked = await linkStudentUser(env, student);
  if (linked.user_id) return null; // already has an account
  const link = await studentAccessLinkText(env, linked);
  return queueEmail(env, linked.email,
    'Your First LifeSavers student account',
    `Hello ${linked.name},\n\n` +
    `A First LifeSavers student account was created for you.` + link +
    `\n\nFirst LifeSavers`);
}

// Issue a certificate. `issuer` is the acting user (admin or instructor) and
// is credited as the certificate's instructor. Admin: any type, no
// qualification gating, no token deduction. Instructor: approved unexpired
// qualification required; token mode deducts 1.
// Throws ApiError (403 qualification, 402 tokens). Returns the cert row.
async function issueCertificate(env, {
  issuer, student, type, issueDate, organization, renewedFromId,
}) {
  let org = str(organization);
  let tokenCharged = 0;

  if (issuer.role === 'instructor') {
    await requireTeachingValid(env, issuer);
    const qual = await approvedQualification(env, issuer.id, type.id, issueDate);
    if (!qual) {
      fail(403, `You do not hold an approved, unexpired qualification for ${type.name}`);
    }
    if (!org) org = qual.organization;
    if (issuer.certificate_mode === 'tokens') {
      const res = await run(env,
        `UPDATE users SET token_balance = token_balance - 1, updated_at = ?
          WHERE id = ? AND token_balance >= 1`, nowIso(), issuer.id);
      if (changesOf(res) === 0) {
        fail(402, 'Insufficient tokens. Request more tokens from the admin.');
      }
      tokenCharged = 1;
      issuer.token_balance -= 1;
    }
  }

  const expiryDate = addMonths(issueDate, type.validity_months);
  const instructorId = issuer.id;
  let certId = null;
  for (let attempt = 0; attempt < 10 && certId === null; attempt++) {
    try {
      const ts = nowIso();
      const res = await run(env,
        `INSERT INTO certificates (serial, student_id, certificate_type_id, organization,
                                   instructor_id, issue_date, expiry_date, status,
                                   renewed_from_id, token_charged, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        makeSerial(issueDate), student.id, type.id, org, instructorId,
        issueDate, expiryDate, renewedFromId || null, tokenCharged, ts, ts);
      certId = lastIdOf(res);
    } catch (err) {
      if (!String(err && err.message).includes('UNIQUE')) {
        // Roll the token back if the insert failed for a real reason.
        if (tokenCharged) {
          await run(env,
            'UPDATE users SET token_balance = token_balance + 1 WHERE id = ?', issuer.id);
        }
        throw err;
      }
      // Serial collision: retry with a fresh serial.
    }
  }
  if (certId === null) fail(500, 'Could not generate a unique certificate serial');

  if (tokenCharged) {
    await run(env,
      `INSERT INTO token_ledger (instructor_id, delta, reason, certificate_id, created_at)
       VALUES (?, -1, 'certificate_issued', ?, ?)`, issuer.id, certId, nowIso());
  }

  // Admin-approval rule (global setting + per-instructor override).
  // Token is charged at issue time and refunded if admin rejects.
  const needsApproval = await certificateApprovalRequired(env, issuer);
  if (needsApproval) {
    await run(env,
      `INSERT INTO certificate_approvals
         (certificate_id, state, requested_by, created_at)
       VALUES (?, 'pending', ?, ?)`, certId, issuer.id, nowIso());
  }

  const cert = await one(env, `${CERT_SELECT} WHERE c.id = ?`, certId);
  const studentRow = await one(env,
    `${STUDENT_SELECT} WHERE s.id = ?`, student.id);
  const access = await studentAccessLinkText(env, studentRow || student);
  if (needsApproval) {
    await queueEmail(env, cert.student_email,
      `Your ${type.name} certificate is pending approval`,
      `Hello ${cert.student_name},\n\n` +
      `Your ${type.name} certificate has been submitted and is pending ` +
      `admin approval. It becomes valid (and downloadable) once approved.\n` +
      `Serial: ${cert.serial}\nIssue date: ${cert.issue_date}\n` +
      `Expiry date: ${cert.expiry_date}` +
      (org ? `\nOrganization: ${org}` : '') + access +
      `\n\nFirst LifeSavers`);
    const admins = await notifyAdmins(env, 'certificate_approval',
      'Certificate needs approval',
      `${issuer.name} issued a ${type.name} certificate to ` +
      `${cert.student_name} (${cert.serial}).`,
      '#/admin/certificate-approvals');
    const adminEmails = new Set(admins.map((a) => a.id));
    const adminRows = await all(env,
      "SELECT email FROM users WHERE role = 'admin' AND status = 'active'");
    for (const a of adminRows) {
      await queueEmail(env, a.email,
        `Certificate approval needed: ${type.name} for ${cert.student_name}`,
        `${issuer.name} issued a ${type.name} certificate to ` +
        `${cert.student_name} (serial ${cert.serial}). It needs your ` +
        `approval before it is valid.` +
        (env.PORTAL_URL
          ? `\n\nReview it: ${env.PORTAL_URL}/#/admin/certificate-approvals`
          : '') +
        `\n\nFirst LifeSavers`);
    }
    void adminEmails;
  } else {
    await queueEmail(env, cert.student_email,
      `Your ${type.name} certificate from First LifeSavers`,
      `Hello ${cert.student_name},\n\n` +
      `Your ${type.name} certificate has been issued.\n` +
      `Serial: ${cert.serial}\nIssue date: ${cert.issue_date}\nExpiry date: ${cert.expiry_date}` +
      (org ? `\nOrganization: ${org}` : '') + access +
      `\n\nFirst LifeSavers`);
  }
  return cert;
}

// ------------------------------------------------------------------- handlers

async function handleSetupFirstAdmin(env, body) {
  const existingAdmin = await one(env,
    "SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  if (existingAdmin) fail(409, 'An admin account already exists');
  const provided = String(body.setup_code || '');
  const expected = String(env.SETUP_CODE || '');
  const [a, b] = await Promise.all([sha256Hex(provided), sha256Hex(expected)]);
  if (!expected || !constantTimeEqual(a, b)) fail(403, 'Invalid setup code');
  requireFields(body, ['name', 'email', 'password']);
  const email = validEmail(str(body.email));
  const password = validPassword(body.password);
  if (await getUserByEmail(env, email)) {
    fail(409, 'An account with this email already exists');
  }
  // One combined account: admin who is also an instructor (no qualification
  // gating and no token deduction when the admin issues certificates).
  const user = await insertUser(env, {
    name: str(body.name), email, phone: str(body.phone), password,
    role: 'admin', status: 'active', certificateMode: 'free', canSeeDirectory: true,
    gender: validGender(body.gender, false),
  });
  await ensureInstructorCertificate(env, user);
  await enrichUser(env, user);
  const token = await createSession(env, user.id);
  return [201, { token, user: publicUser(user), item: publicUser(user) }];
}

async function handleSignupInstructor(env, body) {
  requireFields(body, ['name', 'email', 'password']);
  const gender = validGender(body.gender, true);
  const email = validEmail(str(body.email));
  const password = validPassword(body.password);
  if (await getUserByEmail(env, email)) {
    fail(409, 'An account with this email already exists');
  }
  await insertUser(env, {
    name: str(body.name), email, phone: str(body.phone), password,
    role: 'instructor', status: 'pending', gender,
  });
  return [201, { message: 'Your instructor account request was received and is awaiting approval.' }];
}

async function handleLogin(env, body) {
  requireFields(body, ['email', 'password']);
  const email = String(body.email).trim().toLowerCase();
  const user = await getUserByEmail(env, email);
  if (!user || !(await verifyPassword(String(body.password), user.password_hash))) {
    fail(401, 'Invalid email or password');
  }
  if (user.status === 'pending') fail(403, 'Your account is awaiting approval');
  if (user.status === 'suspended') fail(403, 'Your account is suspended');
  if (user.status === 'rejected') fail(403, 'Your account was not approved');
  if (user.status !== 'active') fail(403, 'Your account is not active');
  // Two separate logins: instructor login is for instructors/admin,
  // "See my certificates" login is for students. The old combined login
  // (no login_type) still works for compatibility.
  const loginType = str(body.login_type);
  if (loginType === 'instructor' && user.role === 'student') {
    fail(403,
      'This is the instructor login. Students sign in at ' +
      '"See my certificates" to view and download their certificates.');
  }
  if (loginType === 'student' && user.role !== 'student') {
    fail(403,
      'This is the student "See my certificates" login. Instructors ' +
      'sign in at the instructor login.');
  }
  await enrichUser(env, user);
  if (isInstructor(user)) await checkInstructorCertExpiring(env);
  const token = await createSession(env, user.id);
  return [200, { token, user: publicUser(user) }];
}

/** "Email me a sign-in link" for students. Always generic 200. */
async function handleStudentMagicLinkRequest(env, body) {
  const message =
    'If a student account exists for that email, a sign-in link has been sent.';
  const email = str(body.email);
  if (!email || !EMAIL_RE.test(email)) return [200, { message }];
  try {
    const user = await getUserByEmail(env, email.toLowerCase());
    if (user && user.role === 'student' && user.status === 'active') {
      // Basic rate limit: at most 3 links per email per hour.
      const hourAgo = new Date(Date.now() - 3600000).toISOString();
      const recent = await one(env,
        `SELECT COUNT(*) AS n FROM student_login_tokens
          WHERE email = ? COLLATE NOCASE AND created_at >= ?`,
        email.toLowerCase(), hourAgo);
      if (!recent || recent.n < 3) {
        await run(env,
          `UPDATE student_login_tokens SET used_at = ?
            WHERE email = ? COLLATE NOCASE AND used_at IS NULL`,
          nowIso(), email.toLowerCase());
        const raw = randomToken(32);
        await run(env,
          `INSERT INTO student_login_tokens
             (email, user_id, token_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          email.toLowerCase(), user.id, await sha256Hex(raw),
          new Date(Date.now() + MAGIC_LINK_MINUTES * 60000).toISOString(),
          nowIso());
        const base = env.PORTAL_URL || '';
        await queueEmail(env, email.toLowerCase(),
          'Your First LifeSavers sign-in link',
          `Hello ${user.name},\n\n` +
          `Use this link to sign in and see/download your certificates:\n` +
          `${base}/#/student-login?token=${encodeURIComponent(raw)}\n\n` +
          `The link expires in ${MAGIC_LINK_MINUTES} minutes and can be ` +
          `used once. If you did not ask for it, ignore this email.` +
          `\n\nFirst LifeSavers`);
      }
    }
  } catch { /* still generic */ }
  return [200, { message }];
}

async function handleStudentMagicLink(env, body) {
  requireFields(body, ['token']);
  const tokenHash = await sha256Hex(String(body.token));
  const row = await one(env,
    'SELECT * FROM student_login_tokens WHERE token_hash = ?', tokenHash);
  if (!row || row.used_at || row.expires_at <= nowIso()) {
    fail(400, 'This sign-in link is invalid or has expired. ' +
      'Ask for a new one at "See my certificates".');
  }
  const user = await getUserById(env, row.user_id);
  if (!user || user.role !== 'student' || user.status !== 'active') {
    fail(400, 'This sign-in link is invalid or has expired.');
  }
  await run(env,
    'UPDATE student_login_tokens SET used_at = ? WHERE id = ?',
    nowIso(), row.id);
  const token = await createSession(env, user.id);
  return [200, { token, user: publicUser(user) }];
}

async function handleStudentClaimRequest(env, body) {
  // Always 200: no account enumeration.
  const message = 'If a student record exists for that email, a claim link has been sent.';
  const email = str(body.email);
  if (!email || !EMAIL_RE.test(email)) return [200, { message }];
  try {
    const student = await one(env,
      'SELECT * FROM students WHERE email = ? COLLATE NOCASE ORDER BY id LIMIT 1',
      email.toLowerCase());
    const existingUser = await getUserByEmail(env, email.toLowerCase());
    if (student && !existingUser) {
      const raw = await createClaimToken(env, student);
      const base = env.PORTAL_URL || '';
      await queueEmail(env, email.toLowerCase(),
        'Claim your First LifeSavers student account',
        `Hello ${student.name},\n\n` +
        `Use this link to set up your First LifeSavers student account and view/download your certificates:\n` +
        `${base}/#/claim?token=${encodeURIComponent(raw)}\n\n` +
        `The link expires in ${CLAIM_TOKEN_DAYS} days. After that, sign ` +
        `in at ${base}/#/student-login (See my certificates).` +
        `\n\nFirst LifeSavers`);
    } else if (student && existingUser && existingUser.role === 'student') {
      await handleStudentMagicLinkRequest(env, { email });
    }
  } catch {
    // Still return the generic message.
  }
  return [200, { message }];
}

async function handleStudentClaim(env, body) {
  requireFields(body, ['token', 'password']);
  const password = validPassword(body.password);
  const tokenHash = await sha256Hex(String(body.token));
  const claim = await one(env,
    'SELECT * FROM claim_tokens WHERE token_hash = ?', tokenHash);
  if (!claim || claim.used_at || claim.expires_at <= nowIso()) {
    fail(400, 'This claim link is invalid or has expired');
  }
  const students = await all(env,
    'SELECT * FROM students WHERE email = ? COLLATE NOCASE', claim.email);
  if (students.length === 0) fail(400, 'This claim link is invalid or has expired');
  let user = await getUserByEmail(env, claim.email);
  if (user && user.role !== 'student') {
    fail(409, 'An account with this email already exists');
  }
  if (!user) {
    user = await insertUser(env, {
      name: str(body.name) || students[0].name,
      email: claim.email,
      phone: students[0].phone,
      password, role: 'student', status: 'active',
    });
  } else {
    await run(env, 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
      await hashPassword(password), nowIso(), user.id);
    user = await getUserById(env, user.id);
  }
  await run(env,
    'UPDATE students SET user_id = ?, updated_at = ? WHERE email = ? COLLATE NOCASE',
    user.id, nowIso(), claim.email);
  await run(env, 'UPDATE claim_tokens SET used_at = ? WHERE id = ?', nowIso(), claim.id);
  const token = await createSession(env, user.id);
  return [200, { token, user: publicUser(user) }];
}

// ---------------------------------------------------------- certificate types

async function handleListTypes(env, user, url) {
  const wantAll = url.searchParams.get('all') === '1' && user && user.role === 'admin';
  const rows = wantAll
    ? await all(env, 'SELECT * FROM certificate_types ORDER BY name')
    : await all(env, 'SELECT * FROM certificate_types WHERE active = 1 ORDER BY name');
  return [200, { items: rows.map(typeShape) }];
}

function validateTypeFields(body, partial) {
  const out = {};
  if (!partial || body.name !== undefined) {
    if (!str(body.name)) fail(400, 'name is required');
    out.name = str(body.name);
  }
  if (!partial || body.code !== undefined) {
    if (!str(body.code)) fail(400, 'code is required');
    out.code = str(body.code).toUpperCase();
  }
  if (!partial || body.validity_months !== undefined) {
    const months = intOrNull(body.validity_months);
    if (!months || months <= 0) fail(400, 'validity_months must be a positive number');
    out.validity_months = months;
  }
  if (body.description !== undefined) out.description = str(body.description);
  if (body.active !== undefined) out.active = boolVal(body.active) ? 1 : 0;
  return out;
}


// Proof files live in D1 (proof_files table), base64 in chunks, so the whole
// system stays on free tiers with no R2 bucket. Chunk size keeps each row
// well under D1 row limits.
const PROOF_CHUNK_CHARS = 400000;

async function putProof(env, key, arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let bin = '';
  const step = 32768;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  const b64 = btoa(bin);
  await run(env, 'DELETE FROM proof_files WHERE key = ?', key);
  for (let i = 0, idx = 0; i < b64.length; i += PROOF_CHUNK_CHARS, idx++) {
    await run(env,
      'INSERT INTO proof_files (key, chunk_index, data) VALUES (?, ?, ?)',
      key, idx, b64.slice(i, i + PROOF_CHUNK_CHARS));
  }
}

async function getProof(env, key) {
  const rows = await all(env,
    'SELECT data FROM proof_files WHERE key = ? ORDER BY chunk_index', key);
  if (!rows.length) return null;
  const bin = atob(rows.map((r) => r.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ------------------------------------------------------- profile pictures
// Stored chunked in D1 like proof uploads (free tier, no R2). Privacy:
// 'private' = only the instructor + admin; 'instructors' = other approved
// instructors + admin; 'public' = also the published public page.

function validAvatarPrivacy(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!AVATAR_PRIVACY_LEVELS.includes(v)) {
    fail(400, 'avatar_privacy must be private, instructors, or public');
  }
  return v;
}

async function putAvatarBytes(env, userId, arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let bin = '';
  const step = 32768;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  const b64 = btoa(bin);
  await run(env, 'DELETE FROM profile_picture_files WHERE user_id = ?', userId);
  for (let i = 0, idx = 0; i < b64.length; i += PROOF_CHUNK_CHARS, idx++) {
    await run(env,
      'INSERT INTO profile_picture_files (user_id, chunk_index, data) VALUES (?, ?, ?)',
      userId, idx, b64.slice(i, i + PROOF_CHUNK_CHARS));
  }
}

async function getAvatarBytes(env, userId) {
  const rows = await all(env,
    `SELECT data FROM profile_picture_files
      WHERE user_id = ? ORDER BY chunk_index`, userId);
  if (!rows.length) return null;
  const bin = atob(rows.map((r) => r.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deleteAvatar(env, userId) {
  await run(env, 'DELETE FROM profile_picture_files WHERE user_id = ?', userId);
  // Keep the privacy preference for the next upload; drop the picture itself.
  await run(env,
    `UPDATE profile_pictures SET content_type = NULL, size = NULL, updated_at = ?
      WHERE user_id = ?`, nowIso(), userId);
}

/** Sniff the real image type from magic bytes (never trust name/type alone). */
function sniffImageType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8
      && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50
      && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12
      && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 6
      && String.fromCharCode(...bytes.subarray(0, 6)).startsWith('GIF8')) {
    return 'image/gif';
  }
  return null;
}

/**
 * May `viewer` (null = anonymous/student/pending) see owner's picture?
 * Owner row needs: id, role, status, show_on_public_page,
 * avatar_content_type, avatar_privacy.
 */
async function canSeeAvatar(env, viewer, owner) {
  if (!owner || !owner.avatar_content_type) return false;
  if (viewer && (viewer.id === owner.id || viewer.role === 'admin')) return true;
  const privacy = owner.avatar_privacy || 'instructors';
  if (viewer && isInstructor(viewer)) return privacy !== 'private';
  if (privacy !== 'public') return false;
  // Anonymous/student/pending: public pictures only while the public page
  // is published and this instructor is shown on it.
  if (!isInstructor(owner) || owner.status !== 'active') return false;
  if (owner.show_on_public_page !== undefined && !owner.show_on_public_page) {
    return false;
  }
  return (await getSetting(env, 'public_instructors_published', '0')) === '1';
}

/** Avatar fields for payloads shown to an instructor/admin viewer. */
function avatarFieldsFor(viewer, row) {
  const visible = !!row.avatar_content_type && (
    (row.avatar_privacy || 'instructors') !== 'private'
    || (viewer && (viewer.id === row.id || viewer.role === 'admin')));
  return {
    has_avatar: visible,
    avatar_version: visible ? (row.avatar_updated_at || null) : null,
  };
}

async function handleUploadProfilePicture(env, user, request) {
  requireRole(user, 'instructor'); // admin passes as instructor-capable
  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.includes('multipart/form-data')) {
    fail(400, 'A picture file is required (submit as multipart form data)');
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    fail(400, 'Invalid form data');
  }
  const picture = form.get('picture');
  if (!picture || typeof picture === 'string' || !picture.name) {
    fail(400, 'A picture file is required');
  }
  if (picture.size === 0) fail(400, 'Picture file is empty');
  if (picture.size > MAX_AVATAR_BYTES) {
    fail(400, 'Picture must be 2MB or smaller');
  }
  const ext = (picture.name.split('.').pop() || '').toLowerCase();
  const expectedMime = AVATAR_TYPES[ext];
  if (!expectedMime) fail(400, 'Picture must be a JPG, PNG, or WebP image');
  if (picture.type && picture.type !== 'application/octet-stream'
      && picture.type !== expectedMime) {
    fail(400, 'Picture must be a JPG, PNG, or WebP image');
  }
  const buffer = await picture.arrayBuffer();
  if (sniffImageType(new Uint8Array(buffer)) !== expectedMime) {
    fail(400, 'Picture must be a JPG, PNG, or WebP image');
  }
  const existing = await one(env,
    'SELECT * FROM profile_pictures WHERE user_id = ?', user.id);
  const privacy = form.get('privacy')
    ? validAvatarPrivacy(form.get('privacy'))
    : (existing ? existing.privacy : 'instructors');
  const ts = nowIso();
  await putAvatarBytes(env, user.id, buffer);
  await run(env,
    `INSERT INTO profile_pictures (user_id, content_type, size, privacy, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       content_type = excluded.content_type, size = excluded.size,
       privacy = excluded.privacy, updated_at = excluded.updated_at`,
    user.id, expectedMime, picture.size, privacy, ts);
  const updated = await getUserById(env, user.id);
  return [200, { item: publicUser(updated), user: publicUser(updated) }];
}

async function handleDeleteProfilePicture(env, user, targetId) {
  // Own picture, or admin removing an instructor's picture (moderation).
  if (targetId !== user.id && user.role !== 'admin') {
    fail(403, 'You can only remove your own profile picture');
  }
  const target = await getUserById(env, targetId);
  if (!target || !isInstructor(target)) fail(404, 'Instructor not found');
  await deleteAvatar(env, targetId);
  const updated = await getUserById(env, targetId);
  return [200, { item: publicUser(updated), user: publicUser(updated) }];
}

async function handleGetAvatar(env, request, id, corsHeaders) {
  const owner = await getUserById(env, id);
  if (!owner || !owner.avatar_content_type) fail(404, 'No profile picture');
  // Optional auth: anonymous/student/pending viewers are treated as public.
  let viewer = null;
  if (request.headers.get('Authorization')) {
    try { viewer = await authenticate(env, request); } catch { viewer = null; }
  }
  if (!(await canSeeAvatar(env, viewer, owner))) {
    fail(404, 'No profile picture');
  }
  const bytes = await getAvatarBytes(env, id);
  if (!bytes) fail(404, 'No profile picture');
  return new Response(bytes, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': owner.avatar_content_type,
      // Privacy changes take effect immediately; the ?v= version in the
      // URL busts caches when the picture itself changes.
      'Cache-Control': 'private, max-age=0, must-revalidate',
      ETag: `"avatar-${id}-${owner.avatar_updated_at || ''}"`,
    },
  });
}


// ------------------------------------------------------------- organizations
// An organization (AHA, Red Cross, ...) can give certain certificate types.
// A qualification is always "certificate X under organization Y", and the
// combination must be one the admin allowed for that organization.

async function organizationShape(env, org) {
  const types = await all(env,
    `SELECT t.id, t.code, t.name, t.active
       FROM organization_certificates oc
       JOIN certificate_types t ON t.id = oc.certificate_type_id
      WHERE oc.organization_id = ? ORDER BY t.name`, org.id);
  const implications = await all(env,
    `SELECT imp.from_certificate_type_id, imp.to_certificate_type_id,
            ft.name AS from_name, tt.name AS to_name
       FROM organization_qualification_implications imp
       JOIN certificate_types ft ON ft.id = imp.from_certificate_type_id
       JOIN certificate_types tt ON tt.id = imp.to_certificate_type_id
      WHERE imp.organization_id = ?
      ORDER BY ft.name, tt.name`, org.id);
  return {
    id: org.id, name: org.name, short_name: org.short_name,
    display_name: org.short_name || org.name,
    active: !!org.active,
    certificate_types: types.map((x) => ({
      id: x.id, code: x.code, name: x.name, active: !!x.active,
    })),
    certificate_type_ids: types.map((x) => x.id),
    implications: implications.map((x) => ({
      from_certificate_type_id: x.from_certificate_type_id,
      from_name: x.from_name,
      to_certificate_type_id: x.to_certificate_type_id,
      to_name: x.to_name,
    })),
  };
}

async function setOrganizationImplications(env, orgId, rules) {
  if (!Array.isArray(rules)) fail(400, 'implications must be a list');
  const allowed = new Set((await all(env,
    `SELECT certificate_type_id FROM organization_certificates
      WHERE organization_id = ?`, orgId)).map((r) => r.certificate_type_id));
  const clean = [];
  const seen = new Set();
  for (const rule of rules) {
    const fromId = intOrNull(rule && rule.from_certificate_type_id);
    const toId = intOrNull(rule && rule.to_certificate_type_id);
    if (!fromId || !toId) {
      fail(400, 'Each implication needs from_certificate_type_id and to_certificate_type_id');
    }
    if (fromId === toId) {
      fail(400, 'A certificate cannot imply itself');
    }
    await getType(env, fromId);
    await getType(env, toId);
    if (!allowed.has(fromId) || !allowed.has(toId)) {
      fail(400,
        'Implication certificates must both be certificates this ' +
        'organization can give (select them above first)');
    }
    const key = `${fromId}->${toId}`;
    if (!seen.has(key)) { seen.add(key); clean.push([fromId, toId]); }
  }
  await run(env,
    'DELETE FROM organization_qualification_implications WHERE organization_id = ?',
    orgId);
  for (const [fromId, toId] of clean) {
    await run(env,
      `INSERT OR IGNORE INTO organization_qualification_implications
         (organization_id, from_certificate_type_id, to_certificate_type_id, created_at)
       VALUES (?, ?, ?, ?)`, orgId, fromId, toId, nowIso());
  }
}

async function listOrganizations(env, activeOnly) {
  const rows = await all(env,
    `SELECT * FROM organizations ${activeOnly ? 'WHERE active = 1' : ''}
      ORDER BY name COLLATE NOCASE`);
  const out = [];
  for (const r of rows) out.push(await organizationShape(env, r));
  return out;
}

// Existing qualifications used free-text organization names. If a name does
// not match a known organization yet, create it (and allow that certificate)
// so old data keeps working; the admin can tidy it up afterwards.
async function ensureOrganizationForLegacyName(env, name, typeId) {
  const ts = nowIso();
  await run(env,
    `INSERT OR IGNORE INTO organizations (name, short_name, active, created_at, updated_at)
     VALUES (?, NULL, 1, ?, ?)`, name, ts, ts);
  const org = await one(env,
    'SELECT * FROM organizations WHERE name = ? COLLATE NOCASE OR short_name = ? COLLATE NOCASE LIMIT 1',
    name, name);
  if (org && typeId) {
    await run(env,
      `INSERT OR IGNORE INTO organization_certificates
         (organization_id, certificate_type_id) VALUES (?, ?)`, org.id, typeId);
  }
  return org;
}

// Resolve + validate an organization/certificate combination for a
// qualification. Accepts organization_id (dropdowns) or organization (name).
// Returns the display name to store on the qualification.
async function resolveQualificationOrganization(env, organizationId, organizationName, type) {
  let org = null;
  const id = intOrNull(organizationId);
  if (id) {
    org = await one(env, 'SELECT * FROM organizations WHERE id = ?', id);
    if (!org) fail(400, 'Unknown organization');
  } else if (str(organizationName)) {
    const name = str(organizationName);
    org = await one(env,
      'SELECT * FROM organizations WHERE name = ? COLLATE NOCASE OR short_name = ? COLLATE NOCASE LIMIT 1',
      name, name);
    if (!org) {
      // Legacy free-text name: keep it working by registering it.
      org = await ensureOrganizationForLegacyName(env, name, type.id);
    }
  } else {
    fail(400, 'organization is required');
  }
  if (!org.active) fail(400, `${org.short_name || org.name} is not active`);
  const allowed = await one(env,
    `SELECT 1 AS ok FROM organization_certificates
      WHERE organization_id = ? AND certificate_type_id = ?`, org.id, type.id);
  if (!allowed) {
    fail(400,
      `${org.short_name || org.name} cannot give ${type.name}. ` +
      'An admin can change this under Admin → Organizations.');
  }
  return org.short_name || org.name;
}

async function handleListOrganizations(env, url) {
  const allOrgs = url.searchParams.get('all') === '1';
  return [200, { items: await listOrganizations(env, !allOrgs) }];
}

async function handleAdminCreateOrganization(env, body) {
  requireFields(body, ['name']);
  const name = str(body.name);
  const dupe = await one(env,
    'SELECT id FROM organizations WHERE name = ? COLLATE NOCASE', name);
  if (dupe) fail(409, 'An organization with this name already exists');
  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO organizations (name, short_name, active, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?)`,
    name, str(body.short_name) || null, ts, ts);
  const org = await one(env, 'SELECT * FROM organizations WHERE id = ?', lastIdOf(res));
  if (Array.isArray(body.certificate_type_ids)) {
    await setOrganizationCertificates(env, org.id, body.certificate_type_ids);
  }
  if (body.implications !== undefined) {
    await setOrganizationImplications(env, org.id, body.implications);
  }
  return [201, { item: await organizationShape(env, org) }];
}

async function setOrganizationCertificates(env, orgId, typeIds) {
  const ids = [...new Set((typeIds || []).map(intOrNull).filter(Boolean))];
  for (const typeId of ids) await getType(env, typeId);
  await run(env,
    'DELETE FROM organization_certificates WHERE organization_id = ?', orgId);
  for (const typeId of ids) {
    await run(env,
      `INSERT OR IGNORE INTO organization_certificates
         (organization_id, certificate_type_id) VALUES (?, ?)`, orgId, typeId);
  }
}

async function handleAdminPatchOrganization(env, id, body) {
  const org = await one(env, 'SELECT * FROM organizations WHERE id = ?', id);
  if (!org) fail(404, 'Organization not found');
  const sets = [];
  const params = [];
  if (body.name !== undefined) {
    if (!str(body.name)) fail(400, 'name is required');
    const dupe = await one(env,
      'SELECT id FROM organizations WHERE name = ? COLLATE NOCASE AND id != ?',
      str(body.name), id);
    if (dupe) fail(409, 'An organization with this name already exists');
    sets.push('name = ?');
    params.push(str(body.name));
  }
  if (body.short_name !== undefined) {
    sets.push('short_name = ?');
    params.push(str(body.short_name) || null);
  }
  if (body.active !== undefined) {
    sets.push('active = ?');
    params.push(boolVal(body.active) ? 1 : 0);
  }
  if (sets.length) {
    sets.push('updated_at = ?');
    params.push(nowIso(), id);
    await run(env, `UPDATE organizations SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  if (body.certificate_type_ids !== undefined) {
    if (!Array.isArray(body.certificate_type_ids)) {
      fail(400, 'certificate_type_ids must be a list');
    }
    await setOrganizationCertificates(env, id, body.certificate_type_ids);
  }
  if (body.implications !== undefined) {
    await setOrganizationImplications(env, id, body.implications);
  }
  const updated = await one(env, 'SELECT * FROM organizations WHERE id = ?', id);
  return [200, { item: await organizationShape(env, updated) }];
}

// ------------------------------------------------- admins, profile, public

async function handlePromoteInstructor(env, actor, id) {
  const target = await getInstructorOr404(env, id);
  if (target.role === 'admin') return [200, { item: publicUser(target) }];
  if (target.status !== 'active') {
    fail(400, 'Only an active instructor can be made an admin');
  }
  await run(env,
    "UPDATE users SET role = 'admin', certificate_mode = 'free', updated_at = ? WHERE id = ?",
    nowIso(), id);
  const updated = await getUserById(env, id);
  return [200, { item: publicUser(updated) }];
}

async function handleDemoteInstructor(env, actor, id) {
  const target = await getInstructorOr404(env, id);
  if (target.role !== 'admin') return [200, { item: publicUser(target) }];
  if (actor.id === id) fail(400, 'You cannot remove your own admin access');
  if ((await activeAdminCount(env)) <= 1) {
    fail(400, 'This is the last admin — admin access cannot be removed');
  }
  await run(env,
    "UPDATE users SET role = 'instructor', updated_at = ? WHERE id = ?",
    nowIso(), id);
  const updated = await getUserById(env, id);
  return [200, { item: publicUser(updated) }];
}

async function handleUpdateProfile(env, user, body) {
  const sets = [];
  const params = [];
  if (body.name !== undefined) {
    if (!str(body.name)) fail(400, 'name is required');
    sets.push('name = ?');
    params.push(str(body.name));
  }
  if (body.phone !== undefined) {
    sets.push('phone = ?');
    params.push(str(body.phone));
  }
  const extras = {};
  if (body.gender !== undefined) {
    if (!isInstructor(user)) fail(400, 'gender is only for instructors');
    extras.gender = validGender(body.gender, true);
  }
  let avatarPrivacy = null;
  if (body.avatar_privacy !== undefined) {
    if (!isInstructor(user)) {
      fail(400, 'Profile pictures are only for instructors');
    }
    avatarPrivacy = validAvatarPrivacy(body.avatar_privacy);
  }
  if (sets.length === 0 && Object.keys(extras).length === 0
      && avatarPrivacy === null) {
    fail(400, 'Nothing to update');
  }
  if (sets.length) {
    sets.push('updated_at = ?');
    params.push(nowIso(), user.id);
    await run(env, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  if (Object.keys(extras).length) await setUserExtras(env, user.id, extras);
  if (avatarPrivacy !== null) {
    await run(env,
      `INSERT INTO profile_pictures (user_id, content_type, size, privacy, updated_at)
       VALUES (?, NULL, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         privacy = excluded.privacy, updated_at = excluded.updated_at`,
      user.id, avatarPrivacy, nowIso());
  }
  const updated = await getUserById(env, user.id);
  return [200, { item: publicUser(updated), user: publicUser(updated) }];
}

// Public instructors page data. Only what the admin published: approved
// (active) instructors who are shown on the page, with their approved
// qualifications. Phone numbers only if the admin enabled them.
async function handlePublicInstructors(env) {
  const published = (await getSetting(env, 'public_instructors_published', '0')) === '1';
  if (!published) return [200, { published: false, items: [] }];
  const showPhone = (await getSetting(env, 'public_instructors_show_phone', '0')) === '1';
  const rows = await all(env,
    `${USER_SELECT}
      WHERE u.role IN ('instructor', 'admin') AND u.status = 'active'
        AND COALESCE(x.show_on_public_page, 1) = 1
      ORDER BY u.name`);
  const quals = await qualificationsSummary(env, rows.map((r) => r.id), true);
  const feedback = await approvedFeedbackFor(env, rows.map((r) => r.id));
  return [200, {
    published: true,
    items: rows.map((r) => {
      const approved = feedback.get(r.id) || [];
      const rated = approved.filter((f) => f.rating);
      const item = {
        id: r.id,
        name: r.name,
        role: r.role,
        gender: r.gender || null,
        qualifications: quals.get(r.id) || [],
        // Only public-level pictures are exposed on the published page.
        avatar_url: r.avatar_content_type
          && (r.avatar_privacy || 'instructors') === 'public'
          ? `/api/users/${r.id}/avatar?v=${encodeURIComponent(r.avatar_updated_at || '')}`
          : null,
        // Only admin-approved feedback is ever exposed publicly.
        feedback: approved,
        feedback_count: approved.length,
        average_rating: rated.length
          ? Math.round((rated.reduce((a, f) => a + f.rating, 0) / rated.length) * 10) / 10
          : null,
      };
      if (showPhone && r.phone) item.phone = r.phone;
      return item;
    }),
  }];
}


// ------------------------------------------------- instructor feedback
// Visitors on the published instructors page can send feedback about an
// instructor. It starts 'pending' and is NOT shown anywhere public; an
// admin approves it (shown on the public page) or hides it.

async function approvedFeedbackFor(env, instructorIds) {
  const map = new Map();
  if (!instructorIds.length) return map;
  const placeholders = instructorIds.map(() => '?').join(',');
  const rows = await all(env,
    `SELECT id, instructor_id, author_name, rating, body, created_at
       FROM instructor_feedback
      WHERE instructor_id IN (${placeholders}) AND status = 'approved'
      ORDER BY created_at DESC, id DESC LIMIT 500`, ...instructorIds);
  for (const r of rows) {
    if (!map.has(r.instructor_id)) map.set(r.instructor_id, []);
    map.get(r.instructor_id).push({
      id: r.id,
      author_name: r.author_name || 'Anonymous',
      rating: r.rating || null,
      body: r.body,
      created_at: r.created_at,
    });
  }
  return map;
}

function feedbackShape(r) {
  return {
    id: r.id,
    instructor_id: r.instructor_id,
    instructor_name: r.instructor_name || null,
    author_name: r.author_name || null,
    author_email: r.author_email || null,
    rating: r.rating || null,
    body: r.body,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
    decided_at: r.decided_at || null,
  };
}

async function handleSubmitInstructorFeedback(env, request, instructorId, body) {
  const published = (await getSetting(env, 'public_instructors_published', '0')) === '1';
  if (!published) {
    fail(404, 'The instructors page is not published, so feedback is closed.');
  }
  const instructor = await one(env,
    `${USER_SELECT}
      WHERE u.id = ? AND u.role IN ('instructor', 'admin')
        AND u.status = 'active' AND COALESCE(x.show_on_public_page, 1) = 1`,
    instructorId);
  if (!instructor) fail(404, 'Instructor not found on the public page');

  // Honeypot: real visitors never fill the hidden "website" field.
  // Pretend success, store nothing.
  if (str(body.website)) {
    return [201, { ok: true, status: 'pending',
      message: 'Thank you — your feedback was sent for admin review.' }];
  }

  const text = str(body.body);
  if (!text || text.length < 3) fail(400, 'Please write a little feedback first.');
  if (text.length > 1000) fail(400, 'Feedback must be 1000 characters or less.');
  const authorName = str(body.author_name);
  if (authorName && authorName.length > 80) {
    fail(400, 'Name must be 80 characters or less.');
  }
  let authorEmail = null;
  if (str(body.author_email)) authorEmail = validEmail(str(body.author_email));
  let rating = null;
  if (body.rating !== undefined && body.rating !== null && body.rating !== '') {
    rating = intOrNull(body.rating);
    if (!rating || rating < 1 || rating > 5) {
      fail(400, 'Rating must be between 1 and 5 stars.');
    }
  }

  // Rate limit: max 5 feedback submissions per hour per IP/email.
  const ip = request.headers.get('CF-Connecting-IP')
    || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'unknown';
  const submitterKey = await sha256Hex(`${ip}|${authorEmail || ''}`);
  const since = new Date(Date.now() - 3600000).toISOString();
  const recent = await one(env,
    `SELECT COUNT(*) AS n FROM instructor_feedback
      WHERE submitter_key = ? AND created_at >= ?`, submitterKey, since);
  if (recent && recent.n >= 5) {
    fail(429, 'Too much feedback sent — please try again in an hour.');
  }

  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO instructor_feedback
       (instructor_id, author_name, author_email, rating, body, status,
        submitter_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    instructorId, authorName, authorEmail, rating, text, submitterKey, ts, ts);

  await notifyAdmins(env, 'instructor_feedback',
    `New feedback for ${instructor.name}`,
    'Feedback from the public instructors page is waiting for your approval.',
    '#/admin/instructor-feedback');
  if (env.ADMIN_EMAIL) {
    await queueEmail(env, env.ADMIN_EMAIL,
      `New instructor feedback to review: ${instructor.name}`,
      `Someone sent feedback about ${instructor.name} on the public ` +
      'instructors page. It is pending and not shown publicly. ' +
      `Review it in the portal: ${env.PORTAL_URL || ''}/#/admin/instructor-feedback`);
  }
  return [201, {
    ok: true, id: lastIdOf(res), status: 'pending',
    message: 'Thank you — your feedback was sent for admin review. ' +
      'It will appear on this page once an admin approves it.',
  }];
}

async function handleAdminListFeedback(env, url) {
  const status = str(url.searchParams.get('status')) || 'pending';
  const where = ['pending', 'approved', 'hidden'].includes(status)
    ? 'WHERE f.status = ?' : '';
  const rows = await all(env,
    `SELECT f.*, u.name AS instructor_name
       FROM instructor_feedback f
       JOIN users u ON u.id = f.instructor_id
       ${where}
      ORDER BY f.created_at DESC, f.id DESC LIMIT 500`,
    ...(['pending', 'approved', 'hidden'].includes(status) ? [status] : []));
  const counts = { pending: 0, approved: 0, hidden: 0 };
  for (const r of await all(env,
    'SELECT status, COUNT(*) AS n FROM instructor_feedback GROUP BY status')) {
    if (counts[r.status] !== undefined) counts[r.status] = r.n;
  }
  return [200, { items: rows.map(feedbackShape), counts }];
}

async function handleAdminUpdateFeedback(env, actor, id, body) {
  const status = str(body.status);
  if (!['pending', 'approved', 'hidden'].includes(status)) {
    fail(400, 'status must be pending, approved, or hidden');
  }
  const existing = await one(env,
    'SELECT * FROM instructor_feedback WHERE id = ?', id);
  if (!existing) fail(404, 'Feedback not found');
  const ts = nowIso();
  await run(env,
    `UPDATE instructor_feedback
        SET status = ?, updated_at = ?, decided_by = ?, decided_at = ?
      WHERE id = ?`, status, ts, actor.id, ts, id);
  const row = await one(env,
    `SELECT f.*, u.name AS instructor_name FROM instructor_feedback f
       JOIN users u ON u.id = f.instructor_id WHERE f.id = ?`, id);
  return [200, { item: feedbackShape(row) }];
}

async function handleAdminDeleteFeedback(env, id) {
  const existing = await one(env,
    'SELECT id FROM instructor_feedback WHERE id = ?', id);
  if (!existing) fail(404, 'Feedback not found');
  await run(env, 'DELETE FROM instructor_feedback WHERE id = ?', id);
  return [200, { ok: true }];
}

// ------------------------------------------------------------- qualifications

async function handleSubmitQualification(env, user, request) {
  requireRole(user, 'instructor');
  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.includes('multipart/form-data')) {
    fail(400, 'A proof file is required (submit as multipart form data)');
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    fail(400, 'Invalid form data');
  }
  const typeId = intOrNull(form.get('certificate_type_id'));
  if (!typeId) fail(400, 'certificate_type_id is required');
  const type = await getType(env, typeId);
  const organization = await resolveQualificationOrganization(
    env, form.get('organization_id'), form.get('organization'), type);
  const expiryDate = validDateField(str(form.get('expiry_date')), 'expiry_date');
  const proof = form.get('proof');
  if (!proof || typeof proof === 'string' || !proof.name) {
    fail(400, 'A proof file is required');
  }
  if (proof.size === 0) fail(400, 'Proof file is empty');
  if (proof.size > MAX_PROOF_BYTES) fail(400, 'Proof file must be 8MB or smaller');
  const ext = (proof.name.split('.').pop() || '').toLowerCase();
  const expectedMime = PROOF_TYPES[ext];
  if (!expectedMime) fail(400, 'Proof must be a PDF, JPG, PNG, or WebP file');
  if (proof.type && proof.type !== 'application/octet-stream' && proof.type !== expectedMime) {
    fail(400, 'Proof must be a PDF, JPG, PNG, or WebP file');
  }

  const ts = nowIso();
  const safeName = proof.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-100);
  const res = await run(env,
    `INSERT INTO qualifications (instructor_id, certificate_type_id, organization,
                                 proof_filename, proof_content_type, proof_size,
                                 status, expiry_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    user.id, type.id, organization, safeName, expectedMime, proof.size,
    expiryDate, ts, ts);
  const qualId = lastIdOf(res);
  const key = `qualifications/${qualId}/${safeName}`;
  try {
    await putProof(env, key, await proof.arrayBuffer());
  } catch (err) {
    await run(env, 'DELETE FROM qualifications WHERE id = ?', qualId);
    throw err;
  }
  await run(env, 'UPDATE qualifications SET proof_key = ? WHERE id = ?', key, qualId);
  const row = await one(env, `${QUAL_SELECT} WHERE q.id = ?`, qualId);
  return [201, { item: qualShape(row) }];
}

async function handleAdminCreateQualification(env, body) {
  requireFields(body, ['instructor_id', 'certificate_type_id']);
  const instructor = await getUserById(env, intOrNull(body.instructor_id));
  if (!instructor || !isInstructor(instructor)) fail(400, 'Unknown instructor');
  const type = await getType(env, intOrNull(body.certificate_type_id));
  const organization = await resolveQualificationOrganization(
    env, body.organization_id, body.organization, type);
  const expiryDate = validDateField(body.expiry_date, 'expiry_date');
  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO qualifications (instructor_id, certificate_type_id, organization,
                                 status, expiry_date, created_at, updated_at)
     VALUES (?, ?, ?, 'approved', ?, ?, ?)`,
    instructor.id, type.id, organization, expiryDate, ts, ts);
  const row = await one(env, `${QUAL_SELECT} WHERE q.id = ?`, lastIdOf(res));
  return [201, { item: qualShape(row) }];
}

async function handleQualDecision(env, id, decision, body) {
  const q = await one(env, 'SELECT * FROM qualifications WHERE id = ?', id);
  if (!q) fail(404, 'Qualification not found');
  await run(env,
    'UPDATE qualifications SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?',
    decision, str(body.admin_note), nowIso(), id);
  const row = await one(env, `${QUAL_SELECT} WHERE q.id = ?`, id);
  return [200, { item: qualShape(row) }];
}

async function handleProofDownload(env, id, corsHeaders) {
  const q = await one(env, 'SELECT * FROM qualifications WHERE id = ?', id);
  if (!q) fail(404, 'Qualification not found');
  if (!q.proof_key) fail(404, 'No proof file for this qualification');
  const bytes = await getProof(env, q.proof_key);
  if (!bytes) fail(404, 'Proof file not found');
  const contentType = q.proof_content_type || 'application/octet-stream';
  const filename = (q.proof_filename || 'proof').replace(/"/g, '');
  const headers = {
    ...corsHeaders,
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${filename}"`,
  };
  return new Response(bytes, { status: 200, headers });
}

// ------------------------------------------------------------------- students

async function handleListStudents(env, user, url) {
  requireRole(user, 'admin', 'instructor');
  const search = str(url.searchParams.get('search'));
  const where = [];
  const params = [];
  if (user.role === 'instructor' || url.searchParams.get('scope') === 'mine') {
    where.push('(s.instructor_id = ? OR s.created_by = ?)');
    params.push(user.id, user.id);
  }
  if (search) {
    where.push('(s.name LIKE ? OR s.email LIKE ? OR s.phone LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }
  const sql = `${STUDENT_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY s.name LIMIT 500`;
  const rows = await all(env, sql, ...params);
  return [200, { items: rows.map(studentShape) }];
}

async function handleCreateStudent(env, user, body) {
  requireRole(user, 'admin', 'instructor');
  requireFields(body, ['name', 'email']);
  const email = validEmail(str(body.email));
  let instructorId = user.id; // admin's/instructor's own student by default
  if (user.role === 'admin' && body.instructor_id !== undefined) {
    if (body.instructor_id === null) {
      instructorId = null;
    } else {
      const instructor = await getUserById(env, intOrNull(body.instructor_id));
      if (!instructor || !isInstructor(instructor)) fail(400, 'Unknown instructor');
      instructorId = instructor.id;
    }
  }
  const student = await createStudentRecord(env, {
    name: str(body.name), email, phone: str(body.phone),
    createdBy: user.id, instructorId,
  });
  // Student accounts are by email invite (claim link to set a password).
  await queueStudentInvite(env, student);
  const row = await one(env, `${STUDENT_SELECT} WHERE s.id = ?`, student.id);
  return [201, { item: studentShape(row) }];
}

async function handleStudentInvite(env, user, id) {
  requireRole(user, 'admin', 'instructor');
  const student = await getScopedStudent(env, user, id);
  if (!student.email) fail(400, 'This student has no email address');
  const linked = await linkStudentUser(env, student);
  if (linked.user_id) {
    await handleStudentMagicLinkRequest(env, { email: linked.email });
    return [200, {
      ok: true, has_account: true,
      message: 'This student already has an account — a sign-in link was emailed.',
    }];
  }
  const access = await studentAccessLinkText(env, linked);
  await queueEmail(env, linked.email,
    'Your First LifeSavers student account',
    `Hello ${linked.name},\n\n` +
    `You are invited to see and download your First LifeSavers ` +
    `certificates online.` + access + `\n\nFirst LifeSavers`);
  return [200, {
    ok: true, has_account: false,
    message: 'Invite email queued for ' + linked.email + '.',
  }];
}

async function handleStudentDetail(env, user, id) {
  requireRole(user, 'admin', 'instructor');
  const student = await getScopedStudent(env, user, id);
  const certs = await all(env,
    `${CERT_SELECT} WHERE c.student_id = ? ORDER BY c.issue_date DESC`, id);
  const notes = await all(env,
    `SELECT n.id, n.body, n.created_at, u.name AS author_name
       FROM student_notes n LEFT JOIN users u ON u.id = n.author_id
      WHERE n.student_id = ? ORDER BY n.created_at DESC`, id);
  const classes = await all(env,
    `SELECT e.id AS enrollment_id, e.status AS enrollment_status,
            cl.id AS class_id, cl.title, cl.starts_at, cl.ends_at, cl.location,
            cl.status AS class_status
       FROM enrollments e JOIN classes cl ON cl.id = e.class_id
      WHERE e.student_id = ? ORDER BY cl.starts_at DESC`, id);
  return [200, {
    item: studentShape(student),
    certificates: certs.map(certShape),
    notes: notes.map((n) => ({
      id: n.id, body: n.body, author_name: n.author_name, created_at: n.created_at,
    })),
    classes: classes.map((c) => ({
      id: c.enrollment_id, enrollment_id: c.enrollment_id, class_id: c.class_id,
      title: c.title, starts_at: c.starts_at, ends_at: c.ends_at,
      location: c.location, class_status: c.class_status,
      enrollment_status: c.enrollment_status, status: c.enrollment_status,
    })),
  }];
}

// --------------------------------------------------------------- certificates

async function resolveStudentForCert(env, user, body) {
  if (body.student_id !== undefined && body.student_id !== null) {
    return getScopedStudent(env, user, intOrNull(body.student_id));
  }
  if (body.new_student && typeof body.new_student === 'object') {
    const ns = body.new_student;
    requireFields(ns, ['name', 'email']);
    const email = validEmail(str(ns.email));
    // Reuse an existing record in the issuer's scope with the same email.
    let existing;
    if (user.role === 'instructor') {
      existing = await one(env,
        `${STUDENT_SELECT} WHERE s.email = ? COLLATE NOCASE
           AND (s.instructor_id = ? OR s.created_by = ?) ORDER BY s.id LIMIT 1`,
        email, user.id, user.id);
    } else {
      existing = await one(env,
        `${STUDENT_SELECT} WHERE s.email = ? COLLATE NOCASE ORDER BY s.id LIMIT 1`, email);
    }
    if (existing) return existing;
    return createStudentRecord(env, {
      name: str(ns.name), email, phone: str(ns.phone),
      createdBy: user.id, instructorId: user.id,
    });
  }
  fail(400, 'student_id or new_student is required');
}

async function handleCreateCertificate(env, user, body) {
  requireRole(user, 'admin', 'instructor');
  requireFields(body, ['certificate_type_id']);
  const type = await getType(env, intOrNull(body.certificate_type_id));
  const issueDate = validDateField(body.issue_date, 'issue_date') || todayStr();
  const student = await resolveStudentForCert(env, user, body);
  const cert = await issueCertificate(env, {
    issuer: user, student, type, issueDate, organization: body.organization,
  });
  return [201, { item: certShape(cert) }];
}

async function handleListCertificates(env, user, url) {
  const filter = url.searchParams.get('filter') || 'all';
  const search = str(url.searchParams.get('search'));
  const where = [];
  const params = [];
  if (user.role === 'instructor' || url.searchParams.get('scope') === 'mine') {
    where.push('c.instructor_id = ?');
    params.push(user.id);
  } else if (user.role === 'student') {
    where.push('s.user_id = ?');
    params.push(user.id);
  }
  const today = todayStr();
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  switch (filter) {
    case 'all': break;
    case 'pending':
      where.push("ca.state = 'pending'");
      break;
    case 'active':
      where.push("c.status != 'revoked' AND c.expiry_date >= ? " +
        "AND (ca.state IS NULL OR ca.state = 'approved')");
      params.push(today);
      break;
    case 'expiring30': case 'expiring60': case 'expiring90': {
      const days = Number(filter.replace('expiring', ''));
      where.push("c.status != 'revoked' AND c.expiry_date >= ? AND c.expiry_date <= ? " +
        "AND (ca.state IS NULL OR ca.state = 'approved')");
      params.push(today, inDays(days));
      break;
    }
    case 'expired':
      where.push("c.status != 'revoked' AND c.expiry_date < ? " +
        "AND (ca.state IS NULL OR ca.state = 'approved')");
      params.push(today);
      break;
    case 'revoked':
      where.push("c.status = 'revoked'");
      break;
    default:
      fail(400, 'Unknown filter');
  }
  if (search) {
    where.push('(s.name LIKE ? OR s.email LIKE ? OR c.serial LIKE ? OR t.name LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }
  const sql = `${CERT_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY c.issue_date DESC, c.id DESC LIMIT 500`;
  const rows = await all(env, sql, ...params);
  return [200, { items: rows.map(certShape) }];
}

async function handleRenewCertificate(env, user, id, body) {
  requireRole(user, 'admin', 'instructor');
  const original = await getScopedCert(env, user, id);
  if (original.status === 'revoked') fail(409, 'A revoked certificate cannot be renewed');
  if (original.approval_state === 'pending') {
    fail(409, 'This certificate is pending admin approval');
  }
  if (original.approval_state === 'rejected') {
    fail(409, 'This certificate was rejected and cannot be renewed');
  }
  const type = await getType(env, original.certificate_type_id);
  const issueDate = validDateField(body.issue_date, 'issue_date') || todayStr();
  const student = await one(env, `${STUDENT_SELECT} WHERE s.id = ?`, original.student_id);
  const cert = await issueCertificate(env, {
    issuer: user, student, type, issueDate,
    organization: body.organization || original.organization,
    renewedFromId: original.id,
  });
  return [201, { item: certShape(cert) }];
}

async function handleRevokeCertificate(env, user, id) {
  requireRole(user, 'admin', 'instructor');
  const cert = await getScopedCert(env, user, id);
  if (cert.status === 'revoked') fail(409, 'Certificate is already revoked');
  if (cert.approval_state === 'pending') {
    fail(409, 'This certificate is pending admin approval — an admin can reject it instead');
  }
  if (cert.approval_state === 'rejected') {
    fail(409, 'This certificate was rejected; it is not valid');
  }
  const res = await run(env,
    "UPDATE certificates SET status = 'revoked', updated_at = ? WHERE id = ? AND status != 'revoked'",
    nowIso(), id);
  if (changesOf(res) === 0) fail(409, 'Certificate is already revoked');
  if (cert.token_charged && cert.instructor_id) {
    const instructor = await getUserById(env, cert.instructor_id);
    if (instructor && instructor.role === 'instructor') {
      await run(env,
        'UPDATE users SET token_balance = token_balance + 1, updated_at = ? WHERE id = ?',
        nowIso(), cert.instructor_id);
      await run(env,
        `INSERT INTO token_ledger (instructor_id, delta, reason, certificate_id, created_at)
         VALUES (?, 1, 'certificate_revoked_refund', ?, ?)`,
        cert.instructor_id, id, nowIso());
    }
  }
  const row = await one(env, `${CERT_SELECT} WHERE c.id = ?`, id);
  return [200, { item: certShape(row) }];
}

async function handleVerifyCertificate(env, serial) {
  const cert = await one(env, `${CERT_SELECT} WHERE c.serial = ?`, serial);
  if (cert) {
    const status = certStatus(cert);
    return [200, {
      valid: status === 'active',
      student_name: cert.student_name,
      type_name: cert.type_name,
      issue_date: cert.issue_date,
      expiry_date: cert.expiry_date,
      status,
      organization: cert.organization,
    }];
  }
  // Instructor certificates verify by serial too (serial stays private
  // until the instructor shares the certificate itself).
  const ic = await one(env,
    `SELECT ic.*, u.name AS instructor_name, u.status AS user_status
       FROM instructor_certificates ic JOIN users u ON u.id = ic.user_id
      WHERE ic.serial = ?`, serial);
  if (ic) {
    const expired = ic.expiry_date < todayStr();
    const valid = !expired && ic.user_status === 'active';
    return [200, {
      valid,
      student_name: ic.instructor_name,
      type_name: 'First LifeSavers Instructor Certificate',
      issue_date: ic.issued_date,
      expiry_date: ic.expiry_date,
      status: expired ? 'expired' : (valid ? 'active' : 'inactive'),
      organization: 'First LifeSavers',
    }];
  }
  return [200, {
    valid: false, student_name: null, type_name: null, issue_date: null,
    expiry_date: null, status: 'not_found', organization: null,
  }];
}

// ------------------------------------------------- certificate approvals

async function handleListCertificateApprovals(env, url) {
  const status = str(url.searchParams.get('status')) || 'pending';
  const rows = status === 'all'
    ? await all(env,
      `${CERT_SELECT} WHERE ca.state IS NOT NULL
        ORDER BY ca.created_at DESC LIMIT 500`)
    : await all(env,
      `${CERT_SELECT} WHERE ca.state = ?
        ORDER BY ca.created_at DESC LIMIT 500`, status);
  return [200, {
    items: rows.map(certShape),
    pending_count: rows.filter((r) => r.approval_state === 'pending').length,
    certificates_need_admin_approval:
      (await getSetting(env, 'certificates_need_admin_approval', '0')) === '1',
  }];
}

async function handleCertificateApprovalDecision(env, admin, id, decision, body) {
  const cert = await one(env, `${CERT_SELECT} WHERE c.id = ?`, id);
  if (!cert) fail(404, 'Certificate not found');
  if (cert.approval_state !== 'pending') {
    fail(409, 'This certificate is not pending approval');
  }
  const reason = str(body && body.reason);
  const res = await run(env,
    `UPDATE certificate_approvals
        SET state = ?, decided_by = ?, decision_reason = ?, decided_at = ?
      WHERE certificate_id = ? AND state = 'pending'`,
    decision, admin.id, reason, nowIso(), id);
  if (changesOf(res) === 0) fail(409, 'This certificate is not pending approval');
  const student = await one(env,
    `${STUDENT_SELECT} WHERE s.id = ?`, cert.student_id);
  if (decision === 'approved') {
    const access = student ? await studentAccessLinkText(env, student) : '';
    await queueEmail(env, cert.student_email,
      `Your ${cert.type_name} certificate from First LifeSavers`,
      `Hello ${cert.student_name},\n\n` +
      `Your ${cert.type_name} certificate has been approved and is now valid.\n` +
      `Serial: ${cert.serial}\nIssue date: ${cert.issue_date}\n` +
      `Expiry date: ${cert.expiry_date}` +
      (cert.organization ? `\nOrganization: ${cert.organization}` : '') +
      access + `\n\nFirst LifeSavers`);
    if (cert.instructor_id) {
      await notifyUser(env, cert.instructor_id, 'certificate_approved',
        'Certificate approved',
        `Your ${cert.type_name} certificate for ${cert.student_name} ` +
        `(${cert.serial}) was approved.`, '#/certificates');
      const instructor = await getUserById(env, cert.instructor_id);
      if (instructor) {
        await queueEmail(env, instructor.email,
          `Certificate approved: ${cert.type_name} for ${cert.student_name}`,
          `Hello ${instructor.name},\n\nThe ${cert.type_name} ` +
          `certificate you issued to ${cert.student_name} ` +
          `(serial ${cert.serial}) was approved and is now valid.` +
          `\n\nFirst LifeSavers`);
      }
    }
  } else {
    // Rejected: refund the token charged at issue time; keep the record
    // as an audit trail (never deleted, never valid).
    if (cert.token_charged && cert.instructor_id) {
      const instructor = await getUserById(env, cert.instructor_id);
      if (instructor && instructor.role === 'instructor') {
        await run(env,
          'UPDATE users SET token_balance = token_balance + 1, updated_at = ? WHERE id = ?',
          nowIso(), cert.instructor_id);
        await run(env,
          `INSERT INTO token_ledger (instructor_id, delta, reason, certificate_id, created_at)
           VALUES (?, 1, 'certificate_rejected_refund', ?, ?)`,
          cert.instructor_id, id, nowIso());
      }
    }
    if (cert.instructor_id) {
      await notifyUser(env, cert.instructor_id, 'certificate_rejected',
        'Certificate rejected',
        `Your ${cert.type_name} certificate for ${cert.student_name} ` +
        `(${cert.serial}) was rejected.` +
        (reason ? ` Reason: ${reason}` : '') +
        (cert.token_charged ? ' Your token was refunded.' : ''),
        '#/certificates');
      const instructor = await getUserById(env, cert.instructor_id);
      if (instructor) {
        await queueEmail(env, instructor.email,
          `Certificate rejected: ${cert.type_name} for ${cert.student_name}`,
          `Hello ${instructor.name},\n\nThe ${cert.type_name} ` +
          `certificate you issued to ${cert.student_name} ` +
          `(serial ${cert.serial}) was rejected and is not valid.` +
          (reason ? `\nReason: ${reason}` : '') +
          (cert.token_charged ? `\nYour token was refunded.` : '') +
          `\n\nFirst LifeSavers`);
      }
    }
  }
  const row = await one(env, `${CERT_SELECT} WHERE c.id = ?`, id);
  return [200, { item: certShape(row) }];
}

// ------------------------------------------- instructor certificate views

async function instructorCertificatePayload(env, user) {
  const row = await ensureInstructorCertificate(env, user);
  const quals = await qualificationsSummary(env, [user.id], true);
  const renewals = await all(env,
    `SELECT r.id, r.previous_expiry_date, r.new_expiry_date, r.created_at,
            u.name AS renewed_by_name
       FROM instructor_certificate_renewals r
       LEFT JOIN users u ON u.id = r.renewed_by
      WHERE r.user_id = ? ORDER BY r.created_at DESC`, user.id);
  return {
    item: instructorCertShape(row, user, quals.get(user.id) || []),
    renewals,
  };
}

async function handleRenewInstructorCertificate(env, admin, id) {
  const instructor = await getInstructorOr404(env, id);
  if (instructor.status !== 'active') {
    fail(400, 'Only an active instructor can be renewed');
  }
  const row = await ensureInstructorCertificate(env, instructor);
  // Early renewal does not lose time: extend from the later of today
  // and the current expiry, by one year.
  const base = row.expiry_date > todayStr() ? row.expiry_date : todayStr();
  const newExpiry = addMonths(base, INSTRUCTOR_CERT_MONTHS);
  await run(env,
    `UPDATE instructor_certificates
        SET issued_date = ?, expiry_date = ?, updated_at = ?
      WHERE user_id = ?`, todayStr(), newExpiry, nowIso(), id);
  await run(env,
    `INSERT INTO instructor_certificate_renewals
       (user_id, renewed_by, previous_expiry_date, new_expiry_date, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    id, admin.id, row.expiry_date, newExpiry, nowIso());
  await notifyUser(env, id, 'instructor_certificate_renewed',
    'Instructor certificate renewed',
    `Your First LifeSavers instructor certificate was renewed until ` +
    `${newExpiry}.`, '#/my/instructor-certificate');
  await queueEmail(env, instructor.email,
    'Your First LifeSavers instructor certificate was renewed',
    `Hello ${instructor.name},\n\nYour First LifeSavers instructor ` +
    `certificate (${row.serial}) was renewed. You may teach and issue ` +
    `certificates until ${newExpiry}.` +
    (env.PORTAL_URL
      ? `\n\nView/download it: ${env.PORTAL_URL}/#/my/instructor-certificate`
      : '') +
    `\n\nFirst LifeSavers`);
  const payload = await instructorCertificatePayload(env, instructor);
  const updated = await getUserById(env, id);
  return [200, { ...payload, user: publicUser(updated) }];
}

// --------------------------------------------------------------------- tokens

async function handleMyTokens(env, user) {
  requireRole(user, 'instructor');
  const items = await all(env,
    `SELECT id, delta, reason, certificate_id, created_at
       FROM token_ledger WHERE instructor_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 200`, user.id);
  return [200, { balance: user.token_balance, mode: user.certificate_mode, items }];
}

async function handleTokenRequest(env, user, body) {
  requireRole(user, 'instructor');
  const amount = intOrNull(body.amount);
  if (!amount || amount <= 0) fail(400, 'amount must be a positive number');
  await run(env,
    'INSERT INTO token_requests (instructor_id, amount, note, created_at) VALUES (?, ?, ?, ?)',
    user.id, amount, str(body.note), nowIso());
  if (env.ADMIN_EMAIL) {
    await queueEmail(env, env.ADMIN_EMAIL,
      `Token request from ${user.name}`,
      `${user.name} (${user.email}) requested ${amount} certificate token(s).` +
      (str(body.note) ? `\n\nNote: ${str(body.note)}` : '') +
      `\n\nCurrent balance: ${user.token_balance} (mode: ${user.certificate_mode}).`);
  }
  return [200, { ok: true }];
}

async function handleAdminGrantTokens(env, instructorId, body) {
  const amount = intOrNull(body.amount);
  if (!amount) fail(400, 'amount must be a non-zero number');
  const instructor = await getUserById(env, instructorId);
  if (!instructor || !isInstructor(instructor)) fail(404, 'Instructor not found');
  if (instructor.token_balance + amount < 0) {
    fail(400, 'Token balance cannot go below 0');
  }
  const res = await run(env,
    `UPDATE users SET token_balance = token_balance + ?, updated_at = ?
      WHERE id = ? AND token_balance + ? >= 0`,
    amount, nowIso(), instructorId, amount);
  if (changesOf(res) === 0) fail(400, 'Token balance cannot go below 0');
  await run(env,
    `INSERT INTO token_ledger (instructor_id, delta, reason, note, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    instructorId, amount, amount > 0 ? 'admin_grant' : 'admin_adjustment',
    str(body.note), nowIso());
  // Mark pending requests approved when tokens are granted.
  if (amount > 0) {
    await run(env,
      "UPDATE token_requests SET status = 'approved' WHERE instructor_id = ? AND status = 'pending'",
      instructorId);
  }
  const updated = await getUserById(env, instructorId);
  return [200, { ok: true, balance: updated.token_balance, item: publicUser(updated) }];
}

// ---------------------------------------------------------- instructors/admin

async function qualificationsSummary(env, instructorIds, approvedOnly) {
  const map = new Map();
  if (instructorIds.length === 0) return map;
  const placeholders = instructorIds.map(() => '?').join(',');
  const rows = await all(env,
    `SELECT q.instructor_id, q.organization, q.status, q.certificate_type_id,
            t.name AS type_name
       FROM qualifications q JOIN certificate_types t ON t.id = q.certificate_type_id
      WHERE q.instructor_id IN (${placeholders})
        ${approvedOnly ? "AND q.status = 'approved'" : ''}
      ORDER BY t.name`, ...instructorIds);
  const directKeys = new Set();
  for (const r of rows) {
    if (!map.has(r.instructor_id)) map.set(r.instructor_id, []);
    map.get(r.instructor_id).push(approvedOnly
      ? { type_name: r.type_name, organization: r.organization }
      : { type_name: r.type_name, organization: r.organization, status: r.status });
    if (r.status === 'approved') {
      directKeys.add(`${r.instructor_id}|${r.certificate_type_id}|${r.organization}`);
    }
  }
  // Implied qualifications (admin rules, e.g. AHA BLS -> Heartsaver): shown
  // labeled as included with the source certificate, never as a duplicate
  // manual entry. Only from approved, unexpired source qualifications.
  const implied = await all(env,
    `SELECT q.instructor_id, q.organization, q.expiry_date,
            imp.to_certificate_type_id, tt.name AS type_name,
            ft.name AS included_with
       FROM qualifications q
       JOIN organizations o
         ON q.organization = o.name OR q.organization = o.short_name
       JOIN organization_qualification_implications imp
         ON imp.organization_id = o.id
        AND imp.from_certificate_type_id = q.certificate_type_id
       JOIN certificate_types ft ON ft.id = imp.from_certificate_type_id
       JOIN certificate_types tt ON tt.id = imp.to_certificate_type_id
       JOIN organization_certificates oc_from
         ON oc_from.organization_id = o.id
        AND oc_from.certificate_type_id = imp.from_certificate_type_id
       JOIN organization_certificates oc_to
         ON oc_to.organization_id = o.id
        AND oc_to.certificate_type_id = imp.to_certificate_type_id
      WHERE q.instructor_id IN (${placeholders})
        AND q.status = 'approved' AND o.active = 1
        AND (q.expiry_date IS NULL OR q.expiry_date >= ?)
      ORDER BY tt.name`, ...instructorIds, todayStr());
  const impliedSeen = new Set();
  for (const r of implied) {
    const key = `${r.instructor_id}|${r.to_certificate_type_id}|${r.organization}`;
    if (directKeys.has(key) || impliedSeen.has(key)) continue;
    impliedSeen.add(key);
    if (!map.has(r.instructor_id)) map.set(r.instructor_id, []);
    const entry = {
      type_name: r.type_name, organization: r.organization,
      certificate_type_id: r.to_certificate_type_id,
      implied: true, included_with: r.included_with,
    };
    if (!approvedOnly) entry.status = 'approved';
    map.get(r.instructor_id).push(entry);
  }
  return map;
}

async function handleAdminListInstructors(env, url) {
  await ensureAllInstructorCertificates(env);
  const status = str(url.searchParams.get('status'));
  let rows;
  if (status === 'expired' || status === 'expiring') {
    const soon = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    rows = status === 'expired'
      ? await all(env,
        `${USER_SELECT} WHERE u.role IN ('instructor', 'admin')
           AND u.status = 'active' AND ic.expiry_date < ? ORDER BY ic.expiry_date`,
        todayStr())
      : await all(env,
        `${USER_SELECT} WHERE u.role IN ('instructor', 'admin')
           AND u.status = 'active' AND ic.expiry_date >= ?
           AND ic.expiry_date <= ? ORDER BY ic.expiry_date`,
        todayStr(), soon);
  } else {
    rows = status
      ? await all(env,
        `${USER_SELECT} WHERE u.role IN ('instructor', 'admin') AND u.status = ? ORDER BY u.name`, status)
      : await all(env,
        `${USER_SELECT} WHERE u.role IN ('instructor', 'admin') ORDER BY u.name`);
  }
  const quals = await qualificationsSummary(env, rows.map((r) => r.id), false);
  return [200, {
    items: rows.map((r) => ({
      ...publicUser(r),
      qualifications: quals.get(r.id) || [],
    })),
  }];
}

async function handleAdminCreateInstructor(env, body) {
  requireFields(body, ['name', 'email']);
  const gender = validGender(body.gender, true);
  const email = validEmail(str(body.email));
  if (await getUserByEmail(env, email)) {
    fail(409, 'An account with this email already exists');
  }
  let mode = 'tokens';
  if (body.certificate_mode !== undefined) {
    if (!['free', 'tokens'].includes(body.certificate_mode)) {
      fail(400, 'certificate_mode must be free or tokens');
    }
    mode = body.certificate_mode;
  }
  const generated = !body.password;
  const password = generated ? tempPassword() : validPassword(body.password);
  const user = await insertUser(env, {
    name: str(body.name), email, phone: str(body.phone), password,
    role: 'instructor', status: 'active', certificateMode: mode, gender,
  });
  const cert = await ensureInstructorCertificate(env, user);
  await enrichUser(env, user);
  await queueEmail(env, user.email,
    'Welcome to First LifeSavers — your instructor certificate',
    `Hello ${user.name},\n\nYour First LifeSavers instructor account ` +
    `is ready. Your instructor certificate (${cert.serial}) lets you ` +
    `teach and issue certificates until ${cert.expiry_date}; an admin ` +
    `renews it each year.` +
    (env.PORTAL_URL
      ? `\n\nInstructor login: ${env.PORTAL_URL}/#/instructor-login` +
        `\nView/download your instructor certificate: ` +
        `${env.PORTAL_URL}/#/my/instructor-certificate`
      : '') +
    `\n\nFirst LifeSavers`);
  const out = { item: publicUser(user) };
  if (generated) out.temp_password = password;
  return [201, out];
}

async function getInstructorOr404(env, id) {
  const u = await getUserById(env, id);
  if (!u || !isInstructor(u)) fail(404, 'Instructor not found');
  return u;
}

async function activeAdminCount(env) {
  const row = await one(env,
    "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'");
  return row ? row.n : 0;
}

async function handleInstructorStatus(env, actor, id, action) {
  const instructor = await getInstructorOr404(env, id);
  if ((action === 'suspend' || action === 'reject') && actor.id === id) {
    fail(400, 'You cannot suspend yourself');
  }
  if (instructor.role === 'admin' && (action === 'suspend' || action === 'reject')) {
    if ((await activeAdminCount(env)) <= 1) {
      fail(400, 'This is the last admin — they cannot be suspended');
    }
    fail(400, 'Admin accounts cannot be suspended — remove admin first');
  }
  if (action === 'approve') {
    if (instructor.status === 'active') {
      return [200, { item: publicUser(instructor) }];
    }
    await run(env,
      "UPDATE users SET status = 'active', updated_at = ? WHERE id = ?", nowIso(), id);
    const approvedUser = await getUserById(env, id);
    const cert = await ensureInstructorCertificate(env, approvedUser);
    const portal = env.PORTAL_URL
      ? `\n\nInstructor login: ${env.PORTAL_URL}/#/instructor-login` +
        `\nView/download your instructor certificate: ` +
        `${env.PORTAL_URL}/#/my/instructor-certificate`
      : '';
    await queueEmail(env, instructor.email,
      'Your First LifeSavers instructor account is approved',
      `Hello ${instructor.name},\n\nYour instructor account has been approved. ` +
      `You can now sign in, submit your qualifications, and manage your students and classes.\n\n` +
      `Your First LifeSavers instructor certificate (${cert.serial}) ` +
      `lets you teach and issue certificates until ${cert.expiry_date}; ` +
      `an admin renews it each year.` +
      portal + `\n\nFirst LifeSavers`);
  } else if (action === 'reject') {
    await run(env,
      "UPDATE users SET status = 'rejected', updated_at = ? WHERE id = ?", nowIso(), id);
    await run(env, 'DELETE FROM sessions WHERE user_id = ?', id);
  } else if (action === 'suspend') {
    await run(env,
      "UPDATE users SET status = 'suspended', updated_at = ? WHERE id = ?", nowIso(), id);
    await run(env, 'DELETE FROM sessions WHERE user_id = ?', id);
  } else if (action === 'reactivate') {
    await run(env,
      "UPDATE users SET status = 'active', updated_at = ? WHERE id = ?", nowIso(), id);
  }
  const updated = await getUserById(env, id);
  return [200, { item: publicUser(updated) }];
}

async function handleAdminPatchInstructor(env, actor, id, body) {
  const target = await getInstructorOr404(env, id);
  if (body.status === 'suspended' && actor.id === id) {
    fail(400, 'You cannot suspend yourself');
  }
  if (target.role === 'admin' && body.status === 'suspended') {
    if ((await activeAdminCount(env)) <= 1) {
      fail(400, 'This is the last admin — they cannot be suspended');
    }
    fail(400, 'Admin accounts cannot be suspended — remove admin first');
  }
  const sets = [];
  const params = [];
  if (body.certificate_mode !== undefined) {
    if (!['free', 'tokens'].includes(body.certificate_mode)) {
      fail(400, 'certificate_mode must be free or tokens');
    }
    sets.push('certificate_mode = ?');
    params.push(body.certificate_mode);
  }
  if (body.can_see_directory !== undefined) {
    sets.push('can_see_directory = ?');
    params.push(boolVal(body.can_see_directory) ? 1 : 0);
  }
  if (body.status !== undefined) {
    if (!['active', 'suspended'].includes(body.status)) {
      fail(400, 'status must be active or suspended');
    }
    sets.push('status = ?');
    params.push(body.status);
  }
  if (body.name !== undefined) {
    if (!str(body.name)) fail(400, 'name is required');
    sets.push('name = ?');
    params.push(str(body.name));
  }
  if (body.phone !== undefined) {
    sets.push('phone = ?');
    params.push(str(body.phone));
  }
  const extras = {};
  if (body.gender !== undefined) extras.gender = validGender(body.gender, true);
  if (body.show_on_public_page !== undefined) {
    extras.showOnPublicPage = boolVal(body.show_on_public_page);
  }
  let approvalMode = null;
  if (body.certificate_approval_mode !== undefined) {
    approvalMode = String(body.certificate_approval_mode);
    if (!['inherit', 'always', 'never'].includes(approvalMode)) {
      fail(400, 'certificate_approval_mode must be inherit, always, or never');
    }
  }
  if (sets.length === 0 && Object.keys(extras).length === 0
      && approvalMode === null) {
    fail(400, 'Nothing to update');
  }
  if (approvalMode !== null) {
    await run(env,
      `INSERT INTO certificate_approval_settings (user_id, mode, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         mode = excluded.mode, updated_at = excluded.updated_at`,
      id, approvalMode, nowIso());
  }
  if (sets.length) {
    sets.push('updated_at = ?');
    params.push(nowIso(), id);
    await run(env, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  if (Object.keys(extras).length) await setUserExtras(env, id, extras);
  if (body.status === 'suspended') {
    await run(env, 'DELETE FROM sessions WHERE user_id = ?', id);
  }
  const updated = await getUserById(env, id);
  return [200, { item: publicUser(updated) }];
}

async function getSetting(env, key, fallback) {
  const row = await one(env, 'SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}

async function handleDirectory(env, user) {
  requireRole(user, 'admin', 'instructor');
  if (user.role === 'instructor') {
    const globalOn = (await getSetting(env, 'instructors_can_see_directory', '0')) === '1';
    if (!globalOn || !user.can_see_directory) {
      fail(403, 'The instructor directory is not available');
    }
  }
  const rows = await all(env,
    `${USER_SELECT}
      WHERE u.role IN ('instructor', 'admin') AND u.status = 'active' AND u.id != ?
      ORDER BY u.name`, user.id);
  const quals = await qualificationsSummary(env, rows.map((r) => r.id), true);
  return [200, {
    items: rows.map((r) => ({
      id: r.id, name: r.name, phone: r.phone, role: r.role,
      gender: r.gender || null,
      ...avatarFieldsFor(user, r),
      qualifications: quals.get(r.id) || [],
    })),
  }];
}

async function handleDashboard(env) {
  await ensureAllInstructorCertificates(env);
  const today = todayStr();
  const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const count = async (sql, ...params) => {
    const row = await one(env, sql, ...params);
    return row ? row.n : 0;
  };
  const counts = {
    pending_instructors: await count(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'instructor' AND status = 'pending'"),
    pending_qualifications: await count(
      "SELECT COUNT(*) AS n FROM qualifications WHERE status = 'pending'"),
    instructors: await count(
      "SELECT COUNT(*) AS n FROM users WHERE role IN ('instructor', 'admin') AND status = 'active'"),
    students: await count('SELECT COUNT(*) AS n FROM students'),
    certificates: await count('SELECT COUNT(*) AS n FROM certificates'),
    expiring30: await count(
      "SELECT COUNT(*) AS n FROM certificates WHERE status != 'revoked' AND expiry_date >= ? AND expiry_date <= ?",
      today, in30),
    expired: await count(
      "SELECT COUNT(*) AS n FROM certificates WHERE status != 'revoked' AND expiry_date < ?",
      today),
    open_jobs: await count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'open'"),
    upcoming_classes: await count(
      "SELECT COUNT(*) AS n FROM classes WHERE status = 'scheduled' AND substr(starts_at, 1, 10) >= ?",
      today),
    queued_emails: await count(
      "SELECT COUNT(*) AS n FROM email_outbox WHERE status = 'queued'"),
    pending_certificate_approvals: await count(
      "SELECT COUNT(*) AS n FROM certificate_approvals WHERE state = 'pending'"),
    instructor_certificates_expiring: await count(
      `SELECT COUNT(*) AS n FROM instructor_certificates ic
         JOIN users u ON u.id = ic.user_id
        WHERE u.status = 'active' AND ic.expiry_date >= ?
          AND ic.expiry_date <= ?`, today, in30),
    instructor_certificates_expired: await count(
      `SELECT COUNT(*) AS n FROM instructor_certificates ic
         JOIN users u ON u.id = ic.user_id
        WHERE u.status = 'active' AND ic.expiry_date < ?`, today),
  };
  await ensureAllInstructorCertificates(env);
  await checkInstructorCertExpiring(env);
  return [200, { counts }];
}

// -------------------------------------------------------------------- classes

function validateClassFields(body, partial) {
  const out = {};
  if (!partial || body.title !== undefined) {
    if (!str(body.title)) fail(400, 'title is required');
    out.title = str(body.title);
  }
  if (body.certificate_type_id !== undefined) {
    out.certificate_type_id = body.certificate_type_id === null
      ? null : intOrNull(body.certificate_type_id);
    if (body.certificate_type_id !== null && !out.certificate_type_id) {
      fail(400, 'certificate_type_id must be a number');
    }
  }
  if (!partial || body.starts_at !== undefined) {
    const v = validDateTimeField(body.starts_at, 'starts_at');
    if (!v) fail(400, 'starts_at is required');
    out.starts_at = v;
  }
  if (body.ends_at !== undefined) out.ends_at = validDateTimeField(body.ends_at, 'ends_at');
  if (body.location !== undefined) out.location = str(body.location);
  if (body.capacity !== undefined) {
    if (body.capacity === null || body.capacity === '') {
      out.capacity = null;
    } else {
      const cap = intOrNull(body.capacity);
      if (!cap || cap <= 0) fail(400, 'capacity must be a positive number');
      out.capacity = cap;
    }
  }
  if (body.price_note !== undefined) out.price_note = str(body.price_note);
  if (body.description !== undefined) out.description = str(body.description);
  if (body.visibility !== undefined) {
    if (!['public', 'private'].includes(body.visibility)) {
      fail(400, 'visibility must be public or private');
    }
    out.visibility = body.visibility;
  }
  if (body.status !== undefined) {
    if (!['scheduled', 'cancelled', 'completed'].includes(body.status)) {
      fail(400, 'status must be scheduled, cancelled, or completed');
    }
    out.status = body.status;
  }
  return out;
}

async function handlePublicClasses(env) {
  const rows = await all(env,
    `${CLASS_SELECT}
      WHERE cl.visibility = 'public' AND cl.status = 'scheduled'
        AND substr(cl.starts_at, 1, 10) >= ?
      ORDER BY cl.starts_at LIMIT 200`, todayStr());
  return [200, { items: rows.map(classShape) }];
}

async function enrollmentStatusFor(env, cls) {
  if (cls.capacity === null || cls.capacity === undefined) return 'confirmed';
  const row = await one(env,
    "SELECT COUNT(*) AS n FROM enrollments WHERE class_id = ? AND status = 'confirmed'",
    cls.id);
  return row.n < cls.capacity ? 'confirmed' : 'waitlisted';
}

async function handlePublicJoin(env, classId, body) {
  requireFields(body, ['name', 'email']);
  const email = validEmail(str(body.email));
  const cls = await getClass(env, classId);
  if (!cls || cls.visibility !== 'public') fail(404, 'Class not found');
  if (cls.status !== 'scheduled') fail(409, 'This class is not open for joining');
  const existing = await one(env,
    `SELECT * FROM enrollments
      WHERE class_id = ? AND email = ? COLLATE NOCASE AND status != 'cancelled'
      ORDER BY id LIMIT 1`, classId, email);
  if (existing) return [201, { item: enrollmentShape(existing), ...enrollmentShape(existing) }];

  // Link an existing student record owned by the class instructor, if any.
  let studentId = null;
  const classOwnerId = cls.owner_instructor_id || cls.created_by;
  if (classOwnerId) {
    const s = await one(env,
      `SELECT id FROM students WHERE email = ? COLLATE NOCASE
         AND (instructor_id = ? OR created_by = ?) ORDER BY id LIMIT 1`,
      email, classOwnerId, classOwnerId);
    if (s) studentId = s.id;
  }
  const status = await enrollmentStatusFor(env, cls);
  const res = await run(env,
    `INSERT INTO enrollments (class_id, name, email, phone, note, status, student_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    classId, str(body.name), email, str(body.phone), str(body.note),
    status, studentId, nowIso());
  const enrollment = await one(env, 'SELECT * FROM enrollments WHERE id = ?', lastIdOf(res));

  const when = cls.starts_at;
  await queueEmail(env, email,
    status === 'confirmed'
      ? `You're booked: ${cls.title}`
      : `Waitlist: ${cls.title}`,
    `Hello ${str(body.name)},\n\n` +
    (status === 'confirmed'
      ? `You are confirmed for "${cls.title}" on ${when}` +
        (cls.location ? ` at ${cls.location}` : '') + '.'
      : `The class "${cls.title}" on ${when} is full, so you have been added to the waitlist. ` +
        `We will contact you if a seat opens.`) +
    `\n\nFirst LifeSavers`);

  // Notify the owner instructor, or the admin for admin-run classes.
  let notifyEmail = env.ADMIN_EMAIL || null;
  if (classOwnerId) {
    const owner = await getUserById(env, classOwnerId);
    if (owner) notifyEmail = owner.email;
  }
  if (notifyEmail) {
    await queueEmail(env, notifyEmail,
      `New ${status} join for ${cls.title}`,
      `${str(body.name)} (${email}${str(body.phone) ? ', ' + str(body.phone) : ''}) ` +
      `${status === 'confirmed' ? 'joined' : 'joined the waitlist for'} ` +
      `"${cls.title}" on ${when}.` +
      (str(body.note) ? `\n\nNote: ${str(body.note)}` : ''));
  }
  return [201, { item: enrollmentShape(enrollment), ...enrollmentShape(enrollment) }];
}

async function handleListClasses(env, user, url) {
  requireRole(user, 'admin', 'instructor');
  let rows;
  if (user.role === 'admin' && !(url && url.searchParams.get('scope') === 'mine')) {
    rows = await all(env, `${CLASS_SELECT} ORDER BY cl.starts_at DESC LIMIT 500`);
  } else {
    rows = await all(env,
      `${CLASS_SELECT}
        WHERE cl.owner_instructor_id = ? OR cl.created_by = ?
        ORDER BY cl.starts_at DESC LIMIT 500`, user.id, user.id);
  }
  return [200, { items: rows.map(classShape) }];
}

async function handleCreateClass(env, user, body) {
  requireRole(user, 'admin', 'instructor');
  await requireTeachingValid(env, user);
  const fields = validateClassFields(body, false);
  if (fields.certificate_type_id) await getType(env, fields.certificate_type_id);
  let ownerId = user.id; // admin's/instructor's own class by default
  if (user.role === 'admin'
      && body.owner_instructor_id !== undefined && body.owner_instructor_id !== null) {
    const owner = await getInstructorOr404(env, intOrNull(body.owner_instructor_id));
    ownerId = owner.id;
  }
  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO classes (title, certificate_type_id, starts_at, ends_at, location,
                          capacity, price_note, description, visibility, created_by,
                          owner_instructor_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
    fields.title, fields.certificate_type_id || null, fields.starts_at,
    fields.ends_at || null, fields.location || null,
    fields.capacity === undefined ? null : fields.capacity,
    fields.price_note || null, fields.description || null,
    fields.visibility || 'public', user.id, ownerId, ts, ts);
  const cls = await getClass(env, lastIdOf(res));
  return [201, { item: classShape(cls) }];
}

async function handlePatchClass(env, user, id, body) {
  requireRole(user, 'admin', 'instructor');
  await getOwnedClass(env, user, id);
  const fields = validateClassFields(body, true);
  if (fields.certificate_type_id) await getType(env, fields.certificate_type_id);
  if (user.role === 'admin'
      && body.owner_instructor_id !== undefined) {
    if (body.owner_instructor_id === null) {
      fields.owner_instructor_id = null;
    } else {
      const owner = await getInstructorOr404(env, intOrNull(body.owner_instructor_id));
      fields.owner_instructor_id = owner.id;
    }
  }
  const keys = Object.keys(fields);
  if (keys.length === 0) fail(400, 'Nothing to update');
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  await run(env,
    `UPDATE classes SET ${sets}, updated_at = ? WHERE id = ?`,
    ...keys.map((k) => fields[k]), nowIso(), id);
  const cls = await getClass(env, id);
  return [200, { item: classShape(cls) }];
}

async function handleListEnrollments(env, user, classId) {
  requireRole(user, 'admin', 'instructor');
  await getOwnedClass(env, user, classId);
  const rows = await all(env,
    'SELECT * FROM enrollments WHERE class_id = ? ORDER BY created_at, id', classId);
  return [200, { items: rows.map(enrollmentShape) }];
}

async function handleManualEnrollment(env, user, classId, body) {
  requireRole(user, 'admin', 'instructor');
  const cls = await getOwnedClass(env, user, classId);
  requireFields(body, ['name', 'email']);
  const email = validEmail(str(body.email));
  const existing = await one(env,
    `SELECT * FROM enrollments
      WHERE class_id = ? AND email = ? COLLATE NOCASE AND status != 'cancelled'
      ORDER BY id LIMIT 1`, classId, email);
  if (existing) return [201, { item: enrollmentShape(existing) }];

  // Creates/links a student record owned by the class instructor.
  const ownerId = cls.owner_instructor_id || cls.created_by || null;
  let student = ownerId
    ? await one(env,
      `${STUDENT_SELECT} WHERE s.email = ? COLLATE NOCASE
         AND (s.instructor_id = ? OR s.created_by = ?) ORDER BY s.id LIMIT 1`,
      email, ownerId, ownerId)
    : await one(env,
      `${STUDENT_SELECT} WHERE s.email = ? COLLATE NOCASE ORDER BY s.id LIMIT 1`, email);
  if (!student) {
    student = await createStudentRecord(env, {
      name: str(body.name), email, phone: str(body.phone),
      createdBy: user.id, instructorId: ownerId,
    });
  }
  const status = await enrollmentStatusFor(env, cls);
  const res = await run(env,
    `INSERT INTO enrollments (class_id, name, email, phone, note, status, student_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    classId, str(body.name), email, str(body.phone), str(body.note),
    status, student.id, nowIso());
  const enrollment = await one(env, 'SELECT * FROM enrollments WHERE id = ?', lastIdOf(res));
  if (student) await queueStudentInvite(env, student);
  return [201, { item: enrollmentShape(enrollment) }];
}

async function handleIssueClassCertificates(env, user, classId, body) {
  requireRole(user, 'admin', 'instructor');
  const cls = await getOwnedClass(env, user, classId);
  const typeId = intOrNull(body.certificate_type_id) || cls.certificate_type_id;
  if (!typeId) fail(400, 'certificate_type_id is required');
  const type = await getType(env, typeId);
  const issueDate = validDateField(body.issue_date, 'issue_date') || todayStr();
  const enrollments = await all(env,
    `SELECT * FROM enrollments
      WHERE class_id = ? AND status = 'confirmed' ORDER BY id`, classId);
  const issued = [];
  const skipped = [];
  for (const enrollment of enrollments) {
    if (!enrollment.student_id) {
      skipped.push({ enrollment_id: enrollment.id, reason: 'no_student_record' });
      continue;
    }
    const student = await one(env,
      `${STUDENT_SELECT} WHERE s.id = ?`, enrollment.student_id);
    if (!student) {
      skipped.push({ enrollment_id: enrollment.id, reason: 'no_student_record' });
      continue;
    }
    try {
      const cert = await issueCertificate(env, {
        issuer: user, student, type, issueDate,
        organization: body.organization,
      });
      issued.push(certShape(cert));
    } catch (err) {
      if (err instanceof ApiError) {
        skipped.push({ enrollment_id: enrollment.id, reason: err.message });
      } else {
        throw err;
      }
    }
  }
  return [200, { issued, skipped }];
}

// ----------------------------------------------------------------------- jobs

function validateJobFields(body, partial) {
  const out = {};
  if (!partial || body.title !== undefined) {
    if (!str(body.title)) fail(400, 'title is required');
    out.title = str(body.title);
  }
  if (body.certificate_type_id !== undefined) {
    out.certificate_type_id = body.certificate_type_id === null
      ? null : intOrNull(body.certificate_type_id);
    if (body.certificate_type_id !== null && !out.certificate_type_id) {
      fail(400, 'certificate_type_id must be a number');
    }
  }
  if (body.starts_at !== undefined) {
    out.starts_at = validDateTimeField(body.starts_at, 'starts_at');
  }
  if (body.location !== undefined) out.location = str(body.location);
  if (body.pay_note !== undefined) out.pay_note = str(body.pay_note);
  if (body.description !== undefined) out.description = str(body.description);
  if (body.status !== undefined) {
    if (!['open', 'filled', 'closed'].includes(body.status)) {
      fail(400, 'status must be open, filled, or closed');
    }
    out.status = body.status;
  }
  return out;
}

async function handleListJobs(env, user) {
  requireRole(user, 'admin', 'instructor');
  let rows;
  if (user.role === 'admin') {
    rows = await all(env, `${JOB_SELECT} ORDER BY j.created_at DESC LIMIT 500`);
  } else {
    rows = await all(env,
      `${JOB_SELECT}
        WHERE j.status = 'open' OR j.assigned_instructor_id = ?
        ORDER BY j.created_at DESC LIMIT 500`, user.id);
  }
  return [200, { items: rows.map(jobShape) }];
}

async function handleApplyJob(env, user, jobId, body) {
  requireRole(user, 'instructor');
  const job = await one(env, 'SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) fail(404, 'Job not found');
  if (job.status !== 'open') fail(409, 'This job is not open');
  if (job.certificate_type_id && user.role !== 'admin') {
    const qual = await approvedQualification(
      env, user.id, job.certificate_type_id, todayStr());
    if (!qual) {
      const type = await one(env,
        'SELECT name FROM certificate_types WHERE id = ?', job.certificate_type_id);
      fail(403, `You must hold an approved qualification for ${type ? type.name : 'this subject'} to apply`);
    }
  }
  const existing = await one(env,
    'SELECT id FROM job_applications WHERE job_id = ? AND instructor_id = ?',
    jobId, user.id);
  if (existing) fail(409, 'You have already applied for this job');
  const res = await run(env,
    `INSERT INTO job_applications (job_id, instructor_id, note, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
    jobId, user.id, str(body.note), nowIso());
  return [201, {
    ok: true,
    item: {
      id: lastIdOf(res), job_id: jobId, instructor_id: user.id,
      note: str(body.note), status: 'pending', created_at: nowIso(),
    },
  }];
}

async function handleAssignJob(env, jobId, body) {
  requireFields(body, ['instructor_id']);
  const job = await one(env, 'SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) fail(404, 'Job not found');
  const instructor = await getInstructorOr404(env, intOrNull(body.instructor_id));
  if (instructor.status !== 'active') fail(400, 'Instructor is not active');
  await run(env,
    "UPDATE jobs SET status = 'filled', assigned_instructor_id = ?, updated_at = ? WHERE id = ?",
    instructor.id, nowIso(), jobId);
  await run(env,
    "UPDATE job_applications SET status = 'assigned' WHERE job_id = ? AND instructor_id = ?",
    jobId, instructor.id);
  await run(env,
    "UPDATE job_applications SET status = 'rejected' WHERE job_id = ? AND instructor_id != ? AND status = 'pending'",
    jobId, instructor.id);
  await queueEmail(env, instructor.email,
    `You've been assigned: ${job.title}`,
    `Hello ${instructor.name},\n\nYou have been assigned to "${job.title}"` +
    (job.starts_at ? ` on ${job.starts_at}` : '') +
    (job.location ? ` at ${job.location}` : '') + '.' +
    (job.pay_note ? `\nPay: ${job.pay_note}` : '') +
    (job.description ? `\n\n${job.description}` : '') +
    `\n\nFirst LifeSavers`);
  const row = await one(env, `${JOB_SELECT} WHERE j.id = ?`, jobId);
  return [200, { item: jobShape(row) }];
}

// ---------------------------------------------------------------------- email

async function emailStatusPayload(env) {
  const counts = { queued: 0, sent: 0, failed: 0 };
  const rows = await all(env,
    'SELECT status, COUNT(*) AS n FROM email_outbox GROUP BY status');
  for (const r of rows) counts[r.status] = r.n;
  return {
    gmail_configured: gmailConfigured(env),
    resend_configured: resendConfigured(env),
    sender_name: EMAIL_SENDER_NAME,
    counts,
  };
}

async function handleListEmails(env, url) {
  const status = str(url.searchParams.get('status'));
  const rows = status
    ? await all(env,
      `SELECT e.*, d.sender_name FROM email_outbox e
         LEFT JOIN email_details d ON d.email_id = e.id
        WHERE e.status = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 200`,
      status)
    : await all(env,
      `SELECT e.*, d.sender_name FROM email_outbox e
         LEFT JOIN email_details d ON d.email_id = e.id
        ORDER BY e.created_at DESC, e.id DESC LIMIT 200`);
  return [200, {
    items: rows.map((r) => ({
      id: r.id, to_email: r.to_email, subject: r.subject, status: r.status,
      provider: r.provider, error: r.error, created_at: r.created_at,
      sent_at: r.sent_at, body_preview: (r.body || '').slice(0, 200),
      sender_name: r.sender_name || EMAIL_SENDER_NAME,
    })),
    email: await emailStatusPayload(env),
  }];
}

async function handleProcessEmails(env) {
  const queued = await all(env,
    `SELECT * FROM email_outbox WHERE status IN ('queued', 'failed')
      ORDER BY created_at, id LIMIT 50`);
  if (!emailConfigured(env)) {
    return [200, {
      sent: 0, failed: 0, skipped: queued.length,
      email: await emailStatusPayload(env),
      message: 'Gmail is not connected yet — emails stay queued safely.',
    }];
  }
  let sent = 0;
  let failed = 0;
  for (const row of queued) {
    const result = await attemptSend(env, row);
    if (result === 'sent') sent++;
    else if (result === 'failed') failed++;
  }
  return [200, {
    sent, failed, skipped: 0, email: await emailStatusPayload(env),
  }];
}

async function handleTestEmail(env, user, body) {
  const to = validEmail(str(body && body.to) || user.email);
  const id = await queueEmail(env, to,
    'Test email from First LifeSavers portal',
    `Hello ${user.name},\n\nThis is a test email from the First ` +
    `LifeSavers portal, sent by Gmail through your Google Sheet ` +
    `Apps Script. If you can read this, email sending works. The ` +
    `send is also logged in your "First LifeSavers Email Log" sheet.` +
    `\n\nFirst LifeSavers`);
  const row = id
    ? await one(env, 'SELECT status, provider, error FROM email_outbox WHERE id = ?', id)
    : null;
  return [200, {
    ok: true,
    to,
    status: row ? row.status : 'queued',
    provider: row ? row.provider : null,
    error: row ? row.error : null,
    email: await emailStatusPayload(env),
    message: !emailConfigured(env)
      ? 'Gmail is not connected yet — the test email is queued and ' +
        'will send once Gmail is connected.'
      : (row && row.status === 'sent'
        ? 'Test email sent to ' + to + '.'
        : 'Test email queued for ' + to + '.'),
  }];
}

// ---------------------------------------------------------- notifications

async function handleListNotifications(env, user, url) {
  const rows = await all(env,
    `SELECT id, type, title, body, link, read_at, created_at
       FROM user_notifications WHERE user_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 100`, user.id);
  const unread = rows.filter((r) => !r.read_at).length;
  return [200, { items: rows, unread_count: unread }];
}

async function handleNotificationsRead(env, user, body) {
  if (body && body.id) {
    await run(env,
      `UPDATE user_notifications SET read_at = ?
        WHERE id = ? AND user_id = ? AND read_at IS NULL`,
      nowIso(), intOrNull(body.id), user.id);
  } else {
    await run(env,
      `UPDATE user_notifications SET read_at = ?
        WHERE user_id = ? AND read_at IS NULL`, nowIso(), user.id);
  }
  return [200, { ok: true }];
}

async function handleNotificationsUnreadCount(env, user) {
  const row = await one(env,
    `SELECT COUNT(*) AS n FROM user_notifications
      WHERE user_id = ? AND read_at IS NULL`, user.id);
  let pendingApprovals = 0;
  let pendingFeedback = 0;
  if (user.role === 'admin') {
    const p = await one(env,
      "SELECT COUNT(*) AS n FROM certificate_approvals WHERE state = 'pending'");
    pendingApprovals = p ? p.n : 0;
    const f = await one(env,
      "SELECT COUNT(*) AS n FROM instructor_feedback WHERE status = 'pending'");
    pendingFeedback = f ? f.n : 0;
  }
  return [200, {
    unread_count: row ? row.n : 0,
    pending_certificate_approvals: pendingApprovals,
    pending_instructor_feedback: pendingFeedback,
  }];
}

// ------------------------------------------------------------ instructor chat
// One shared channel for approved (active) instructors + admin. Students and
// pending/suspended/rejected accounts cannot access it (authenticate() already
// blocks non-active accounts; requireChatUser blocks students).

const CHAT_MAX_BODY = 2000;
const CHAT_EMOJIS = ['👍', '❤️', '😂', '🎉', '👏', '🙏', '🔥', '✅'];

async function putChatImageBytes(env, attachmentId, arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let bin = '';
  const step = 32768;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  const b64 = btoa(bin);
  for (let i = 0, idx = 0; i < b64.length; i += PROOF_CHUNK_CHARS, idx++) {
    await run(env,
      'INSERT INTO chat_attachment_files (attachment_id, chunk_index, data) VALUES (?, ?, ?)',
      attachmentId, idx, b64.slice(i, i + PROOF_CHUNK_CHARS));
  }
}

async function getChatImageBytes(env, attachmentId) {
  const rows = await all(env,
    `SELECT data FROM chat_attachment_files
      WHERE attachment_id = ? ORDER BY chunk_index`, attachmentId);
  if (!rows.length) return null;
  const bin = atob(rows.map((r) => r.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Validate an uploaded chat image; returns {buffer, mime, size}. */
async function validateChatImage(image) {
  if (!image || typeof image === 'string' || !image.name) {
    fail(400, 'An image file is required');
  }
  if (image.size === 0) fail(400, 'Image file is empty');
  if (image.size > MAX_CHAT_IMAGE_BYTES) {
    fail(400, 'Image must be 5MB or smaller');
  }
  const ext = (image.name.split('.').pop() || '').toLowerCase();
  const expectedMime = CHAT_IMAGE_TYPES[ext];
  if (!expectedMime) fail(400, 'Image must be a JPG, PNG, WebP, or GIF');
  if (image.type && image.type !== 'application/octet-stream'
      && image.type !== expectedMime) {
    fail(400, 'Image must be a JPG, PNG, WebP, or GIF');
  }
  const buffer = await image.arrayBuffer();
  if (sniffImageType(new Uint8Array(buffer)) !== expectedMime) {
    fail(400, 'Image must be a JPG, PNG, WebP, or GIF');
  }
  return { buffer, mime: expectedMime, size: image.size };
}

async function handleChatImage(env, user, messageId, corsHeaders) {
  requireChatUser(user); // approved instructors + admin only
  const row = await one(env,
    `SELECT msg.deleted_at, att.id AS attachment_id, att.content_type
       FROM chat_messages msg
       JOIN chat_attachments att ON att.message_id = msg.id
      WHERE msg.id = ?`, messageId);
  if (!row || row.deleted_at) fail(404, 'Image not found');
  const bytes = await getChatImageBytes(env, row.attachment_id);
  if (!bytes) fail(404, 'Image not found');
  return new Response(bytes, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': row.content_type,
      'Cache-Control': 'private, max-age=0, must-revalidate',
    },
  });
}

function requireChatUser(user) {
  if (!isInstructor(user)) fail(403, 'Instructor chat is for instructors only');
}

function chatHandleBase(name) {
  const base = String(name || 'instructor').toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  return base || 'instructor';
}

/** Ensure every active instructor/admin has a stable unique @handle. */
async function ensureChatMembers(env) {
  const users = await all(env,
    `SELECT id, name FROM users
      WHERE role IN ('admin', 'instructor') AND status = 'active'
      ORDER BY id`);
  const existing = await all(env, 'SELECT user_id, handle FROM chat_members');
  const byUser = new Map(existing.map((r) => [r.user_id, r.handle]));
  const taken = new Set(existing.map((r) => String(r.handle).toLowerCase()));
  taken.add('all');
  for (const u of users) {
    if (byUser.has(u.id)) continue;
    let handle = chatHandleBase(u.name);
    if (taken.has(handle)) handle = `${handle}-${u.id}`;
    while (taken.has(handle)) handle = `${handle}-${u.id}`;
    await run(env,
      'INSERT OR IGNORE INTO chat_members (user_id, handle, created_at) VALUES (?, ?, ?)',
      u.id, handle, nowIso());
    const row = await one(env,
      'SELECT handle FROM chat_members WHERE user_id = ?', u.id);
    if (row) {
      byUser.set(u.id, row.handle);
      taken.add(String(row.handle).toLowerCase());
    }
  }
  return users;
}

async function chatMembers(env, me) {
  await ensureChatMembers(env);
  const rows = await all(env,
    `SELECT u.id, u.name, u.role, m.handle,
            pp.content_type AS avatar_content_type,
            pp.privacy AS avatar_privacy,
            pp.updated_at AS avatar_updated_at
       FROM users u JOIN chat_members m ON m.user_id = u.id
       LEFT JOIN profile_pictures pp ON pp.user_id = u.id
      WHERE u.role IN ('admin', 'instructor') AND u.status = 'active'
      ORDER BY CASE u.role WHEN 'admin' THEN 0 ELSE 1 END, u.name COLLATE NOCASE`);
  return rows.map((r) => ({
    id: r.id, name: r.name, role: r.role, handle: r.handle,
    is_me: !!me && r.id === me.id,
    ...avatarFieldsFor(me, r),
  }));
}

/** Parse @mentions server-side against real member handles (never trust client). */
function parseMentions(body, members) {
  const byHandle = new Map(members.map((m) => [m.handle.toLowerCase(), m]));
  const mentioned = new Map();
  let mentionAll = false;
  const re = /(^|[^\w@])@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
  let match;
  while ((match = re.exec(body)) !== null) {
    const handle = match[2].toLowerCase();
    if (handle === 'all') { mentionAll = true; continue; }
    const member = byHandle.get(handle);
    if (member) mentioned.set(member.id, member);
  }
  return { mentioned: [...mentioned.values()], mentionAll };
}

async function notifyChat(env, { messageId, author, members, mentioned, mentionAll, announcement }) {
  // One notification per person per message; announcement > mention > @all.
  const targets = new Map(); // userId -> type
  if (mentionAll) {
    for (const m of members) targets.set(m.id, 'all');
  }
  for (const m of mentioned) targets.set(m.id, 'mention');
  if (announcement) {
    for (const m of members) {
      if (m.role === 'instructor') targets.set(m.id, 'announcement');
    }
  }
  targets.delete(author.id); // never notify yourself
  const ts = nowIso();
  for (const [userId, type] of targets) {
    await run(env,
      `INSERT OR IGNORE INTO chat_notifications
         (user_id, message_id, actor_id, type, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      userId, messageId, author.id, type, ts);
  }
}

async function chatMessageShapes(env, rows, me) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const mentionRows = await all(env,
    `SELECT cm.message_id, cm.user_id, u.name, m.handle
       FROM chat_mentions cm
       JOIN users u ON u.id = cm.user_id
       LEFT JOIN chat_members m ON m.user_id = cm.user_id
      WHERE cm.message_id IN (${placeholders})`, ...ids);
  const reactionRows = await all(env,
    `SELECT r.message_id, r.user_id, r.emoji, u.name
       FROM chat_reactions r JOIN users u ON u.id = r.user_id
      WHERE r.message_id IN (${placeholders})
      ORDER BY r.created_at, r.user_id`, ...ids);
  const mentionsBy = new Map();
  for (const r of mentionRows) {
    if (!mentionsBy.has(r.message_id)) mentionsBy.set(r.message_id, []);
    mentionsBy.get(r.message_id).push(
      { user_id: r.user_id, name: r.name, handle: r.handle });
  }
  const reactionsBy = new Map();
  for (const r of reactionRows) {
    if (!reactionsBy.has(r.message_id)) reactionsBy.set(r.message_id, new Map());
    const byEmoji = reactionsBy.get(r.message_id);
    if (!byEmoji.has(r.emoji)) {
      byEmoji.set(r.emoji, { emoji: r.emoji, count: 0, user_ids: [], names: [], mine: false });
    }
    const entry = byEmoji.get(r.emoji);
    entry.count += 1;
    entry.user_ids.push(r.user_id);
    entry.names.push(r.name);
    if (me && r.user_id === me.id) entry.mine = true;
  }
  return rows.map((r) => {
    const deleted = !!r.deleted_at;
    return {
      id: r.id,
      body: deleted ? null : r.body,
      deleted,
      is_announcement: !!r.is_announcement,
      mention_all: !!r.mention_all,
      mentions: mentionsBy.get(r.id) || [],
      image: !deleted && r.image_content_type ? {
        content_type: r.image_content_type,
        size: r.image_size,
      } : null,
      reactions: [...(reactionsBy.get(r.id) || new Map()).values()],
      author: {
        id: r.author_id, name: r.author_name, role: r.author_role,
        handle: r.author_handle,
        ...avatarFieldsFor(me, {
          id: r.author_id,
          avatar_content_type: r.author_avatar_content_type,
          avatar_privacy: r.author_avatar_privacy,
          avatar_updated_at: r.author_avatar_updated_at,
        }),
      },
      parent: r.parent_id ? {
        id: r.parent_id,
        author_name: r.parent_author_name,
        body: r.parent_deleted_at ? null : r.parent_body,
        deleted: !!r.parent_deleted_at,
      } : null,
      mine: !!me && r.author_id === me.id,
      edited_at: r.edited_at,
      created_at: r.created_at,
    };
  });
}

const CHAT_SELECT = `
  SELECT msg.*, u.name AS author_name, u.role AS author_role,
         m.handle AS author_handle,
         pp.content_type AS author_avatar_content_type,
         pp.privacy AS author_avatar_privacy,
         pp.updated_at AS author_avatar_updated_at,
         att.content_type AS image_content_type,
         att.size AS image_size,
         p.body AS parent_body, p.deleted_at AS parent_deleted_at,
         pu.name AS parent_author_name
    FROM chat_messages msg
    JOIN users u ON u.id = msg.author_id
    LEFT JOIN chat_members m ON m.user_id = msg.author_id
    LEFT JOIN profile_pictures pp ON pp.user_id = msg.author_id
    LEFT JOIN chat_attachments att ON att.message_id = msg.id
    LEFT JOIN chat_messages p ON p.id = msg.parent_id
    LEFT JOIN users pu ON pu.id = p.author_id`;

async function getChatMessage(env, id, me) {
  const row = await one(env, `${CHAT_SELECT} WHERE msg.id = ?`, id);
  if (!row) return null;
  const [shape] = await chatMessageShapes(env, [row], me);
  return shape;
}

async function handleChatMembers(env, user) {
  requireChatUser(user);
  const members = await chatMembers(env, user);
  const me = members.find((m) => m.id === user.id) || null;
  return [200, { items: members, me_handle: me ? me.handle : null }];
}

async function handleChatList(env, user, url) {
  requireChatUser(user);
  const members = await chatMembers(env, user);
  const me = members.find((m) => m.id === user.id) || null;
  const limitRaw = intOrNull(url.searchParams.get('limit'));
  const limit = Math.min(Math.max(limitRaw || 50, 1), 100);
  const beforeId = intOrNull(url.searchParams.get('before_id'));
  const afterId = intOrNull(url.searchParams.get('after_id'));
  const aroundId = intOrNull(url.searchParams.get('around_id'));

  let rows;
  let hasMoreOlder = false;
  if (aroundId) {
    const before = await all(env,
      `${CHAT_SELECT} WHERE msg.id <= ? ORDER BY msg.id DESC LIMIT ?`,
      aroundId, Math.ceil(limit / 2));
    const after = await all(env,
      `${CHAT_SELECT} WHERE msg.id > ? ORDER BY msg.id ASC LIMIT ?`,
      aroundId, Math.floor(limit / 2));
    rows = before.reverse().concat(after);
    hasMoreOlder = rows.length > 0;
  } else if (afterId) {
    rows = await all(env,
      `${CHAT_SELECT} WHERE msg.id > ? ORDER BY msg.id ASC LIMIT ?`,
      afterId, limit);
  } else if (beforeId) {
    rows = await all(env,
      `${CHAT_SELECT} WHERE msg.id < ? ORDER BY msg.id DESC LIMIT ?`,
      beforeId, limit + 1);
    hasMoreOlder = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  } else {
    rows = await all(env,
      `${CHAT_SELECT} ORDER BY msg.id DESC LIMIT ?`, limit + 1);
    hasMoreOlder = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  }

  const pinnedRow = await one(env,
    `${CHAT_SELECT}
      WHERE msg.is_announcement = 1 AND msg.deleted_at IS NULL
      ORDER BY msg.id DESC LIMIT 1`);
  const pinned = pinnedRow
    ? (await chatMessageShapes(env, [pinnedRow], user))[0] : null;
  const unread = await one(env,
    `SELECT COUNT(*) AS n FROM chat_notifications
      WHERE user_id = ? AND read_at IS NULL`, user.id);

  return [200, {
    items: await chatMessageShapes(env, rows, user),
    has_more_older: hasMoreOlder,
    pinned_announcement: pinned,
    me_handle: me ? me.handle : null,
    unread_notifications: unread ? unread.n : 0,
  }];
}

function validChatBody(body, allowEmpty) {
  const text = str(body && body.body) || '';
  if (!text && !allowEmpty) fail(400, 'Message cannot be empty');
  if (text.length > CHAT_MAX_BODY) {
    fail(400, `Message must be ${CHAT_MAX_BODY} characters or less`);
  }
  return text;
}

async function handleChatPost(env, user, body, request) {
  requireChatUser(user);
  let image = null;
  const contentType = request
    ? (request.headers.get('Content-Type') || '') : '';
  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    body = {
      body: form.get('body') || '',
      parent_id: form.get('parent_id'),
      announcement: form.get('announcement'),
    };
    const file = form.get('image');
    if (file && typeof file !== 'string' && file.size > 0) {
      image = await validateChatImage(file);
    }
  }
  const text = validChatBody(body, !!image);
  const announcement = boolVal(body.announcement);
  if (announcement && user.role !== 'admin') {
    fail(403, 'Only admin can post announcements');
  }
  let parentId = intOrNull(body.parent_id);
  if (parentId) {
    const parent = await one(env,
      'SELECT id FROM chat_messages WHERE id = ?', parentId);
    if (!parent) fail(400, 'Reply target not found');
  } else {
    parentId = null;
  }
  // Rate sanity: at most 20 messages per minute per author.
  const recent = await one(env,
    `SELECT COUNT(*) AS n FROM chat_messages
      WHERE author_id = ? AND created_at > ?`,
    user.id, new Date(Date.now() - 60000).toISOString());
  if (recent && recent.n >= 20) {
    fail(429, 'You are sending messages too fast — wait a moment');
  }
  const members = await chatMembers(env, user);
  const { mentioned, mentionAll } = parseMentions(text, members);
  const ts = nowIso();
  const res = await run(env,
    `INSERT INTO chat_messages
       (author_id, parent_id, body, is_announcement, mention_all,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    user.id, parentId, text, announcement ? 1 : 0, mentionAll ? 1 : 0, ts, ts);
  const messageId = lastIdOf(res);
  if (image) {
    const att = await run(env,
      `INSERT INTO chat_attachments (message_id, content_type, size, created_at)
       VALUES (?, ?, ?, ?)`,
      messageId, image.mime, image.size, ts);
    await putChatImageBytes(env, lastIdOf(att), image.buffer);
  }
  for (const m of mentioned) {
    await run(env,
      'INSERT OR IGNORE INTO chat_mentions (message_id, user_id) VALUES (?, ?)',
      messageId, m.id);
  }
  await notifyChat(env, {
    messageId, author: user, members, mentioned, mentionAll, announcement,
  });
  return [201, { item: await getChatMessage(env, messageId, user) }];
}

async function handleChatEdit(env, user, id, body) {
  requireChatUser(user);
  const msg = await one(env, 'SELECT * FROM chat_messages WHERE id = ?', id);
  if (!msg || msg.deleted_at) fail(404, 'Message not found');
  if (msg.author_id !== user.id) fail(403, 'You can only edit your own messages');
  const hasImage = await one(env,
    'SELECT id FROM chat_attachments WHERE message_id = ?', id);
  const text = validChatBody(body, !!hasImage);
  const members = await chatMembers(env, user);
  const oldMentions = await all(env,
    'SELECT user_id FROM chat_mentions WHERE message_id = ?', id);
  const oldIds = new Set(oldMentions.map((r) => r.user_id));
  const { mentioned, mentionAll } = parseMentions(text, members);
  const ts = nowIso();
  await run(env,
    `UPDATE chat_messages
        SET body = ?, mention_all = ?, edited_at = ?, updated_at = ?
      WHERE id = ?`,
    text, mentionAll ? 1 : 0, ts, ts, id);
  await run(env, 'DELETE FROM chat_mentions WHERE message_id = ?', id);
  for (const m of mentioned) {
    await run(env,
      'INSERT OR IGNORE INTO chat_mentions (message_id, user_id) VALUES (?, ?)',
      id, m.id);
  }
  // Notify only people newly mentioned by this edit (and @all if newly added).
  const newly = mentioned.filter((m) => !oldIds.has(m.id));
  await notifyChat(env, {
    messageId: id, author: user, members,
    mentioned: newly,
    mentionAll: mentionAll && !msg.mention_all,
    announcement: false,
  });
  return [200, { item: await getChatMessage(env, id, user) }];
}

async function handleChatDelete(env, user, id) {
  requireChatUser(user);
  const msg = await one(env, 'SELECT * FROM chat_messages WHERE id = ?', id);
  if (!msg || msg.deleted_at) fail(404, 'Message not found');
  if (msg.author_id !== user.id && user.role !== 'admin') {
    fail(403, 'You can only delete your own messages');
  }
  const ts = nowIso();
  await run(env,
    `UPDATE chat_messages
        SET body = '', deleted_at = ?, deleted_by = ?, updated_at = ?
      WHERE id = ?`,
    ts, user.id, ts, id);
  await run(env, 'DELETE FROM chat_reactions WHERE message_id = ?', id);
  const attachment = await one(env,
    'SELECT id FROM chat_attachments WHERE message_id = ?', id);
  if (attachment) {
    await run(env,
      'DELETE FROM chat_attachment_files WHERE attachment_id = ?',
      attachment.id);
    await run(env, 'DELETE FROM chat_attachments WHERE id = ?', attachment.id);
  }
  return [200, { item: await getChatMessage(env, id, user) }];
}

async function handleChatReact(env, user, id, body) {
  requireChatUser(user);
  const emoji = str(body.emoji);
  if (!CHAT_EMOJIS.includes(emoji)) fail(400, 'Unsupported reaction');
  const msg = await one(env, 'SELECT * FROM chat_messages WHERE id = ?', id);
  if (!msg || msg.deleted_at) fail(404, 'Message not found');
  const existing = await one(env,
    `SELECT message_id FROM chat_reactions
      WHERE message_id = ? AND user_id = ? AND emoji = ?`,
    id, user.id, emoji);
  if (existing) {
    await run(env,
      `DELETE FROM chat_reactions
        WHERE message_id = ? AND user_id = ? AND emoji = ?`,
      id, user.id, emoji);
  } else {
    await run(env,
      `INSERT OR IGNORE INTO chat_reactions (message_id, user_id, emoji, created_at)
       VALUES (?, ?, ?, ?)`,
      id, user.id, emoji, nowIso());
  }
  return [200, { item: await getChatMessage(env, id, user) }];
}

async function handleChatNotifications(env, user, url) {
  requireChatUser(user);
  const limitRaw = intOrNull(url.searchParams.get('limit'));
  const limit = Math.min(Math.max(limitRaw || 50, 1), 100);
  const rows = await all(env,
    `SELECT n.id, n.type, n.read_at, n.created_at, n.message_id,
            a.name AS actor_name, msg.body AS message_body,
            msg.deleted_at AS message_deleted_at,
            msg.is_announcement
       FROM chat_notifications n
       JOIN chat_messages msg ON msg.id = n.message_id
       LEFT JOIN users a ON a.id = n.actor_id
      WHERE n.user_id = ?
      ORDER BY n.id DESC LIMIT ?`, user.id, limit);
  const unread = await one(env,
    `SELECT COUNT(*) AS n FROM chat_notifications
      WHERE user_id = ? AND read_at IS NULL`, user.id);
  return [200, {
    items: rows.map((r) => ({
      id: r.id, type: r.type, message_id: r.message_id,
      actor_name: r.actor_name,
      snippet: r.message_deleted_at ? null : String(r.message_body || '').slice(0, 140),
      is_announcement: !!r.is_announcement,
      read: !!r.read_at, created_at: r.created_at,
    })),
    unread_count: unread ? unread.n : 0,
  }];
}

async function handleChatNotificationsRead(env, user, body) {
  requireChatUser(user);
  const ts = nowIso();
  if (boolVal(body.all)) {
    await run(env,
      `UPDATE chat_notifications SET read_at = ?
        WHERE user_id = ? AND read_at IS NULL`, ts, user.id);
  } else {
    const ids = Array.isArray(body.ids)
      ? body.ids.map((v) => intOrNull(v)).filter(Boolean).slice(0, 200) : [];
    if (!ids.length) fail(400, 'ids or all is required');
    const placeholders = ids.map(() => '?').join(',');
    await run(env,
      `UPDATE chat_notifications SET read_at = ?
        WHERE user_id = ? AND read_at IS NULL AND id IN (${placeholders})`,
      ts, user.id, ...ids);
  }
  const unread = await one(env,
    `SELECT COUNT(*) AS n FROM chat_notifications
      WHERE user_id = ? AND read_at IS NULL`, user.id);
  return [200, { ok: true, unread_count: unread ? unread.n : 0 }];
}

async function handleChatUnreadCount(env, user) {
  requireChatUser(user);
  const unread = await one(env,
    `SELECT COUNT(*) AS n FROM chat_notifications
      WHERE user_id = ? AND read_at IS NULL`, user.id);
  return [200, { unread_count: unread ? unread.n : 0 }];
}

// ------------------------------------------------------------------ CORS/http

function corsHeaders(env, request) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  let ok = allowed.includes(origin) || allowed.includes('*');
  if (!ok) {
    try {
      const u = new URL(origin);
      // Localhost on any port is allowed for development.
      ok = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    } catch { ok = false; }
  }
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(status, data, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors },
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(400, 'JSON body must be an object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    fail(400, 'Invalid JSON body');
  }
}

// --------------------------------------------------------------------- router

export async function handleRequest(request, env) {
  const cors = corsHeaders(env, request);
  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;
    const seg = path.split('/').filter(Boolean); // e.g. ['api','classes','3','join']
    const idAt = (i) => {
      const n = Number(seg[i]);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    const respond = ([status, data]) => jsonResponse(status, data, cors);

    // ---- public routes
    if (method === 'GET' && path === '/api/health') {
      return respond([200, { ok: true }]);
    }
    if (method === 'POST' && path === '/api/setup/first-admin') {
      return respond(await handleSetupFirstAdmin(env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/signup-instructor') {
      return respond(await handleSignupInstructor(env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/login') {
      return respond(await handleLogin(env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/student-claim-request') {
      return respond(await handleStudentClaimRequest(env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/student-claim') {
      return respond(await handleStudentClaim(env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/student-magic-link-request') {
      return respond(await handleStudentMagicLinkRequest(
        env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/student-magic-link') {
      return respond(await handleStudentMagicLink(
        env, await readJsonBody(request)));
    }
    if (method === 'POST' && path === '/api/auth/logout') {
      const header = request.headers.get('Authorization') || '';
      const match = header.match(/^Bearer\s+(.+)$/i);
      if (match) {
        await run(env, 'DELETE FROM sessions WHERE token_hash = ?',
          await sha256Hex(match[1].trim()));
      }
      return respond([200, { ok: true }]);
    }
    if (method === 'GET' && path === '/api/certificate-types') {
      // Public; an admin token (if sent) unlocks ?all=1.
      let user = null;
      if (request.headers.get('Authorization')) {
        try { user = await authenticate(env, request); } catch { user = null; }
      }
      return respond(await handleListTypes(env, user, url));
    }
    if (method === 'GET' && path === '/api/public/instructors') {
      return respond(await handlePublicInstructors(env));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'public'
        && seg[2] === 'instructors' && idAt(3) && seg[4] === 'feedback'
        && seg.length === 5) {
      return respond(await handleSubmitInstructorFeedback(
        env, request, idAt(3), await readJsonBody(request)));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'users'
        && idAt(2) && seg[3] === 'avatar' && seg.length === 4) {
      return await handleGetAvatar(env, request, idAt(2), cors);
    }
    if (method === 'GET' && path === '/api/public/classes') {
      return respond(await handlePublicClasses(env));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'public'
        && seg[2] === 'classes' && idAt(3) && seg[4] === 'join' && seg.length === 5) {
      return respond(await handlePublicJoin(env, idAt(3), await readJsonBody(request)));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'certificates'
        && seg[2] === 'verify' && seg[3] && seg.length === 4) {
      return respond(await handleVerifyCertificate(env, decodeURIComponent(seg[3])));
    }

    // ---- everything below requires an active session
    const user = await authenticate(env, request);
    const body = (method === 'POST' || method === 'PATCH' || method === 'PUT')
      && !(request.headers.get('Content-Type') || '').includes('multipart/form-data')
      ? await readJsonBody(request)
      : {};

    if (method === 'GET' && path === '/api/auth/me') {
      await enrichUser(env, user);
      return respond([200, { user: publicUser(user) }]);
    }
    if (method === 'GET' && path === '/api/my/instructor-certificate') {
      requireRole(user, 'instructor');
      return respond([200, await instructorCertificatePayload(env, user)]);
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3)
        && seg[4] === 'instructor-certificate' && seg.length === 5) {
      requireRole(user, 'admin');
      const instructor = await getInstructorOr404(env, idAt(3));
      return respond([200, await instructorCertificatePayload(env, instructor)]);
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3)
        && seg[4] === 'renew-instructor-certificate' && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleRenewInstructorCertificate(env, user, idAt(3)));
    }
    if (method === 'GET' && path === '/api/notifications') {
      return respond(await handleListNotifications(env, user, url));
    }
    if (method === 'POST' && path === '/api/notifications/read') {
      return respond(await handleNotificationsRead(env, user, body));
    }
    if (method === 'GET' && path === '/api/notifications/unread-count') {
      return respond(await handleNotificationsUnreadCount(env, user));
    }
    if (method === 'POST' && path === '/api/auth/change-password') {
      requireFields(body, ['current_password', 'new_password']);
      const fresh = await getUserById(env, user.id);
      if (!(await verifyPassword(String(body.current_password), fresh.password_hash))) {
        fail(401, 'Current password is incorrect');
      }
      const newPassword = validPassword(body.new_password);
      await run(env, 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
        await hashPassword(newPassword), nowIso(), user.id);
      await run(env,
        'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?',
        user.id, user._token_hash);
      return respond([200, { ok: true }]);
    }

    // ---- certificate types (admin)
    if (method === 'POST' && path === '/api/admin/certificate-types') {
      requireRole(user, 'admin');
      const fields = validateTypeFields(body, false);
      const dupe = await one(env,
        'SELECT id FROM certificate_types WHERE code = ? COLLATE NOCASE', fields.code);
      if (dupe) fail(409, 'A certificate type with this code already exists');
      const ts = nowIso();
      const res = await run(env,
        `INSERT INTO certificate_types (name, code, validity_months, description, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        fields.name, fields.code, fields.validity_months,
        fields.description || null,
        fields.active === undefined ? 1 : fields.active, ts, ts);
      const row = await one(env, 'SELECT * FROM certificate_types WHERE id = ?', lastIdOf(res));
      return respond([201, { item: typeShape(row) }]);
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'certificate-types' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      const existing = await one(env,
        'SELECT * FROM certificate_types WHERE id = ?', idAt(3));
      if (!existing) fail(404, 'Certificate type not found');
      const fields = validateTypeFields(body, true);
      if (fields.code) {
        const dupe = await one(env,
          'SELECT id FROM certificate_types WHERE code = ? COLLATE NOCASE AND id != ?',
          fields.code, idAt(3));
        if (dupe) fail(409, 'A certificate type with this code already exists');
      }
      const keys = Object.keys(fields);
      if (keys.length === 0) fail(400, 'Nothing to update');
      await run(env,
        `UPDATE certificate_types SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ?
          WHERE id = ?`,
        ...keys.map((k) => fields[k]), nowIso(), idAt(3));
      const row = await one(env, 'SELECT * FROM certificate_types WHERE id = ?', idAt(3));
      return respond([200, { item: typeShape(row) }]);
    }

    // ---- qualifications
    if (method === 'GET' && path === '/api/my/qualifications') {
      requireRole(user, 'instructor');
      const rows = await all(env,
        `${QUAL_SELECT} WHERE q.instructor_id = ? ORDER BY q.created_at DESC`, user.id);
      const summary = await qualificationsSummary(env, [user.id], true);
      const impliedItems = (summary.get(user.id) || [])
        .filter((q) => q.implied);
      return respond([200, {
        items: rows.map(qualShape),
        implied_items: impliedItems,
      }]);
    }
    if (method === 'POST' && path === '/api/my/qualifications') {
      return respond(await handleSubmitQualification(env, user, request));
    }
    if (method === 'GET' && path === '/api/admin/qualifications') {
      requireRole(user, 'admin');
      const status = str(url.searchParams.get('status'));
      const rows = status
        ? await all(env, `${QUAL_SELECT} WHERE q.status = ? ORDER BY q.created_at DESC`, status)
        : await all(env, `${QUAL_SELECT} ORDER BY q.created_at DESC LIMIT 500`);
      return respond([200, { items: rows.map(qualShape) }]);
    }
    if (method === 'POST' && path === '/api/admin/qualifications') {
      requireRole(user, 'admin');
      return respond(await handleAdminCreateQualification(env, body));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'qualifications' && idAt(3)
        && (seg[4] === 'approve' || seg[4] === 'reject') && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleQualDecision(
        env, idAt(3), seg[4] === 'approve' ? 'approved' : 'rejected', body));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'qualifications' && idAt(3) && seg[4] === 'proof'
        && seg.length === 5) {
      requireRole(user, 'admin');
      return await handleProofDownload(env, idAt(3), cors);
    }

    // ---- students & notes
    if (method === 'GET' && path === '/api/students') {
      return respond(await handleListStudents(env, user, url));
    }
    if (method === 'POST' && path === '/api/students') {
      return respond(await handleCreateStudent(env, user, body));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'students'
        && idAt(2) && seg.length === 3) {
      return respond(await handleStudentDetail(env, user, idAt(2)));
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'students'
        && idAt(2) && seg.length === 3) {
      requireRole(user, 'admin', 'instructor');
      await getScopedStudent(env, user, idAt(2));
      const sets = [];
      const params = [];
      if (body.name !== undefined) {
        if (!str(body.name)) fail(400, 'name is required');
        sets.push('name = ?'); params.push(str(body.name));
      }
      if (body.email !== undefined) {
        sets.push('email = ?'); params.push(validEmail(str(body.email)));
      }
      if (body.phone !== undefined) {
        sets.push('phone = ?'); params.push(str(body.phone));
      }
      if (sets.length === 0) fail(400, 'Nothing to update');
      sets.push('updated_at = ?');
      params.push(nowIso(), idAt(2));
      await run(env, `UPDATE students SET ${sets.join(', ')} WHERE id = ?`, ...params);
      if (body.email !== undefined) {
        const updated = await one(env, 'SELECT * FROM students WHERE id = ?', idAt(2));
        await linkStudentUser(env, updated);
      }
      const row = await one(env, `${STUDENT_SELECT} WHERE s.id = ?`, idAt(2));
      return respond([200, { item: studentShape(row) }]);
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'students'
        && idAt(2) && seg[3] === 'notes' && seg.length === 4) {
      requireRole(user, 'admin', 'instructor');
      await getScopedStudent(env, user, idAt(2));
      requireFields(body, ['body']);
      const res = await run(env,
        'INSERT INTO student_notes (student_id, author_id, body, created_at) VALUES (?, ?, ?, ?)',
        idAt(2), user.id, str(body.body), nowIso());
      return respond([201, {
        item: {
          id: lastIdOf(res), body: str(body.body),
          author_name: user.name, created_at: nowIso(),
        },
      }]);
    }

    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'students'
        && idAt(2) && seg[3] === 'invite' && seg.length === 4) {
      return respond(await handleStudentInvite(env, user, idAt(2)));
    }

    // ---- certificates
    if (method === 'POST' && path === '/api/certificates') {
      return respond(await handleCreateCertificate(env, user, body));
    }
    if (method === 'GET' && path === '/api/certificates') {
      return respond(await handleListCertificates(env, user, url));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'certificates'
        && idAt(2) && seg.length === 3) {
      const cert = await getScopedCert(env, user, idAt(2));
      return respond([200, { item: certShape(cert) }]);
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'certificates'
        && idAt(2) && seg[3] === 'renew' && seg.length === 4) {
      return respond(await handleRenewCertificate(env, user, idAt(2), body));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'certificates'
        && idAt(2) && seg[3] === 'revoke' && seg.length === 4) {
      return respond(await handleRevokeCertificate(env, user, idAt(2)));
    }
    if (method === 'GET' && path === '/api/admin/certificate-approvals') {
      requireRole(user, 'admin');
      return respond(await handleListCertificateApprovals(env, url));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'certificate-approvals' && idAt(3)
        && (seg[4] === 'approve' || seg[4] === 'reject') && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleCertificateApprovalDecision(
        env, user, idAt(3),
        seg[4] === 'approve' ? 'approved' : 'rejected', body));
    }

    // ---- tokens
    if (method === 'GET' && path === '/api/my/tokens') {
      return respond(await handleMyTokens(env, user));
    }
    if (method === 'POST' && path === '/api/my/tokens/request') {
      return respond(await handleTokenRequest(env, user, body));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3) && seg[4] === 'tokens'
        && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleAdminGrantTokens(env, idAt(3), body));
    }

    // ---- instructors & admin
    if (method === 'GET' && path === '/api/admin/instructors') {
      requireRole(user, 'admin');
      return respond(await handleAdminListInstructors(env, url));
    }
    if (method === 'POST' && path === '/api/admin/instructors') {
      requireRole(user, 'admin');
      return respond(await handleAdminCreateInstructor(env, body));
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      return respond(await handleAdminPatchInstructor(env, user, idAt(3), body));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3)
        && ['approve', 'reject', 'suspend', 'reactivate'].includes(seg[4])
        && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleInstructorStatus(env, user, idAt(3), seg[4]));
    }
    if (method === 'GET' && path === '/api/directory') {
      return respond(await handleDirectory(env, user));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3)
        && ['promote', 'demote'].includes(seg[4]) && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(seg[4] === 'promote'
        ? await handlePromoteInstructor(env, user, idAt(3))
        : await handleDemoteInstructor(env, user, idAt(3)));
    }
    if (method === 'PATCH' && path === '/api/auth/profile') {
      return respond(await handleUpdateProfile(env, user, body));
    }
    if (method === 'POST' && path === '/api/auth/profile-picture') {
      return respond(await handleUploadProfilePicture(env, user, request));
    }
    if (method === 'DELETE' && path === '/api/auth/profile-picture') {
      return respond(await handleDeleteProfilePicture(env, user, user.id));
    }
    if (method === 'DELETE' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructors' && idAt(3)
        && seg[4] === 'profile-picture' && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleDeleteProfilePicture(env, user, idAt(3)));
    }
    if (method === 'GET' && path === '/api/organizations') {
      requireRole(user, 'admin', 'instructor');
      return respond(await handleListOrganizations(env, url));
    }
    if (method === 'POST' && path === '/api/admin/organizations') {
      requireRole(user, 'admin');
      return respond(await handleAdminCreateOrganization(env, body));
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'organizations' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      return respond(await handleAdminPatchOrganization(env, idAt(3), body));
    }
    if (method === 'GET' && path === '/api/admin/instructor-feedback') {
      requireRole(user, 'admin');
      return respond(await handleAdminListFeedback(env, url));
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructor-feedback' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      return respond(await handleAdminUpdateFeedback(env, user, idAt(3), body));
    }
    if (method === 'DELETE' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'instructor-feedback' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      return respond(await handleAdminDeleteFeedback(env, idAt(3)));
    }
    if (method === 'GET' && path === '/api/admin/settings') {
      requireRole(user, 'admin');
      return respond([200, {
        instructors_can_see_directory:
          (await getSetting(env, 'instructors_can_see_directory', '0')) === '1',
        public_instructors_published:
          (await getSetting(env, 'public_instructors_published', '0')) === '1',
        public_instructors_show_phone:
          (await getSetting(env, 'public_instructors_show_phone', '0')) === '1',
        certificates_need_admin_approval:
          (await getSetting(env, 'certificates_need_admin_approval', '0')) === '1',
      }]);
    }
    if (method === 'PATCH' && path === '/api/admin/settings') {
      requireRole(user, 'admin');
      const keys = [
        'instructors_can_see_directory',
        'public_instructors_published',
        'public_instructors_show_phone',
        'certificates_need_admin_approval',
      ];
      const provided = keys.filter((k) => body[k] !== undefined);
      if (provided.length === 0) fail(400, 'Nothing to update');
      for (const key of provided) {
        await run(env,
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          key, boolVal(body[key]) ? '1' : '0');
      }
      return respond([200, {
        instructors_can_see_directory:
          (await getSetting(env, 'instructors_can_see_directory', '0')) === '1',
        public_instructors_published:
          (await getSetting(env, 'public_instructors_published', '0')) === '1',
        public_instructors_show_phone:
          (await getSetting(env, 'public_instructors_show_phone', '0')) === '1',
        certificates_need_admin_approval:
          (await getSetting(env, 'certificates_need_admin_approval', '0')) === '1',
      }]);
    }
    if (method === 'GET' && path === '/api/admin/dashboard') {
      requireRole(user, 'admin');
      return respond(await handleDashboard(env));
    }

    // ---- classes
    if (method === 'GET' && path === '/api/classes') {
      return respond(await handleListClasses(env, user, url));
    }
    if (method === 'POST' && path === '/api/classes') {
      return respond(await handleCreateClass(env, user, body));
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'classes'
        && idAt(2) && seg.length === 3) {
      return respond(await handlePatchClass(env, user, idAt(2), body));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'classes'
        && idAt(2) && seg[3] === 'enrollments' && seg.length === 4) {
      return respond(await handleListEnrollments(env, user, idAt(2)));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'classes'
        && idAt(2) && seg[3] === 'enrollments' && seg.length === 4) {
      return respond(await handleManualEnrollment(env, user, idAt(2), body));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'classes'
        && idAt(2) && seg[3] === 'issue-certificates' && seg.length === 4) {
      return respond(await handleIssueClassCertificates(env, user, idAt(2), body));
    }

    // ---- jobs
    if (method === 'GET' && path === '/api/jobs') {
      return respond(await handleListJobs(env, user));
    }
    if (method === 'POST' && path === '/api/admin/jobs') {
      requireRole(user, 'admin');
      const fields = validateJobFields(body, false);
      if (fields.certificate_type_id) await getType(env, fields.certificate_type_id);
      const ts = nowIso();
      const res = await run(env,
        `INSERT INTO jobs (title, certificate_type_id, starts_at, location, pay_note,
                           description, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fields.title, fields.certificate_type_id || null, fields.starts_at || null,
        fields.location || null, fields.pay_note || null, fields.description || null,
        fields.status || 'open', user.id, ts, ts);
      const row = await one(env, `${JOB_SELECT} WHERE j.id = ?`, lastIdOf(res));
      return respond([201, { item: jobShape(row) }]);
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'jobs' && idAt(3) && seg.length === 4) {
      requireRole(user, 'admin');
      const existing = await one(env, 'SELECT * FROM jobs WHERE id = ?', idAt(3));
      if (!existing) fail(404, 'Job not found');
      const fields = validateJobFields(body, true);
      if (fields.certificate_type_id) await getType(env, fields.certificate_type_id);
      const keys = Object.keys(fields);
      if (keys.length === 0) fail(400, 'Nothing to update');
      await run(env,
        `UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ?
          WHERE id = ?`,
        ...keys.map((k) => fields[k]), nowIso(), idAt(3));
      const row = await one(env, `${JOB_SELECT} WHERE j.id = ?`, idAt(3));
      return respond([200, { item: jobShape(row) }]);
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'jobs'
        && idAt(2) && seg[3] === 'apply' && seg.length === 4) {
      return respond(await handleApplyJob(env, user, idAt(2), body));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'jobs' && idAt(3) && seg[4] === 'applications'
        && seg.length === 5) {
      requireRole(user, 'admin');
      const job = await one(env, 'SELECT id FROM jobs WHERE id = ?', idAt(3));
      if (!job) fail(404, 'Job not found');
      const rows = await all(env,
        `SELECT a.id, a.instructor_id, u.name AS instructor_name, u.phone,
                a.note, a.status, a.created_at
           FROM job_applications a JOIN users u ON u.id = a.instructor_id
          WHERE a.job_id = ? ORDER BY a.created_at`, idAt(3));
      return respond([200, { items: rows }]);
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'admin'
        && seg[2] === 'jobs' && idAt(3) && seg[4] === 'assign' && seg.length === 5) {
      requireRole(user, 'admin');
      return respond(await handleAssignJob(env, idAt(3), body));
    }


    // ---- instructor chat
    if (method === 'GET' && path === '/api/chat/members') {
      return respond(await handleChatMembers(env, user));
    }
    if (method === 'GET' && path === '/api/chat/messages') {
      return respond(await handleChatList(env, user, url));
    }
    if (method === 'POST' && path === '/api/chat/messages') {
      return respond(await handleChatPost(env, user, body, request));
    }
    if (method === 'GET' && seg[0] === 'api' && seg[1] === 'chat'
        && seg[2] === 'messages' && idAt(3) && seg[4] === 'image'
        && seg.length === 5) {
      return await handleChatImage(env, user, idAt(3), cors);
    }
    if (method === 'PATCH' && seg[0] === 'api' && seg[1] === 'chat'
        && seg[2] === 'messages' && idAt(3) && seg.length === 4) {
      return respond(await handleChatEdit(env, user, idAt(3), body));
    }
    if (method === 'DELETE' && seg[0] === 'api' && seg[1] === 'chat'
        && seg[2] === 'messages' && idAt(3) && seg.length === 4) {
      return respond(await handleChatDelete(env, user, idAt(3)));
    }
    if (method === 'POST' && seg[0] === 'api' && seg[1] === 'chat'
        && seg[2] === 'messages' && idAt(3) && seg[4] === 'reactions'
        && seg.length === 5) {
      return respond(await handleChatReact(env, user, idAt(3), body));
    }
    if (method === 'GET' && path === '/api/chat/notifications') {
      return respond(await handleChatNotifications(env, user, url));
    }
    if (method === 'POST' && path === '/api/chat/notifications/read') {
      return respond(await handleChatNotificationsRead(env, user, body));
    }
    if (method === 'GET' && path === '/api/chat/unread-count') {
      return respond(await handleChatUnreadCount(env, user));
    }

    // ---- email outbox
    if (method === 'GET' && path === '/api/admin/emails') {
      requireRole(user, 'admin');
      return respond(await handleListEmails(env, url));
    }
    if (method === 'POST' && path === '/api/admin/emails/process') {
      requireRole(user, 'admin');
      return respond(await handleProcessEmails(env));
    }
    if (method === 'POST' && path === '/api/admin/emails/test') {
      requireRole(user, 'admin');
      return respond(await handleTestEmail(env, user, body));
    }

    fail(404, 'Not found');
  } catch (err) {
    if (err instanceof ApiError) {
      return jsonResponse(err.status, { error: err.message }, cors);
    }
    console.error(err);
    return jsonResponse(500, { error: 'Internal server error' }, cors);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
