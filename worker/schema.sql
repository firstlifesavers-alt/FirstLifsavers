-- First LifeSavers portal — Cloudflare D1 schema (SQLite dialect)
-- Apply with: wrangler d1 execute <db-name> --file=schema.sql
-- NOTE: The seeded certificate types and their validity periods below
-- (CPR/AED 24 months, First Aid 24 months, BLS 24 months) are PLACEHOLDERS.
-- Abe must confirm the real subjects and validity periods; they can be
-- changed later from the admin portal (certificate types are editable).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL,
  phone TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'instructor', 'student')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'suspended', 'rejected')),
  certificate_mode TEXT NOT NULL DEFAULT 'tokens'
    CHECK (certificate_mode IN ('free', 'tokens')),
  token_balance INTEGER NOT NULL DEFAULT 0 CHECK (token_balance >= 0),
  can_see_directory INTEGER NOT NULL DEFAULT 0 CHECK (can_see_directory IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users (role, status);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS certificate_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL COLLATE NOCASE,
  validity_months INTEGER NOT NULL CHECK (validity_months > 0),
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_certificate_types_code
  ON certificate_types (code COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS qualifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instructor_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  certificate_type_id INTEGER NOT NULL REFERENCES certificate_types (id),
  organization TEXT NOT NULL,
  proof_key TEXT,
  proof_filename TEXT,
  proof_content_type TEXT,
  proof_size INTEGER,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  expiry_date TEXT,
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qualifications_instructor
  ON qualifications (instructor_id, status);
CREATE INDEX IF NOT EXISTS idx_qualifications_status ON qualifications (status);
CREATE INDEX IF NOT EXISTS idx_qualifications_type
  ON qualifications (certificate_type_id);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  phone TEXT,
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  instructor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_students_email ON students (email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_students_instructor ON students (instructor_id);
CREATE INDEX IF NOT EXISTS idx_students_user ON students (user_id);
CREATE INDEX IF NOT EXISTS idx_students_created_by ON students (created_by);

CREATE TABLE IF NOT EXISTS student_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_student_notes_student ON student_notes (student_id);

CREATE TABLE IF NOT EXISTS certificates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  serial TEXT NOT NULL,
  student_id INTEGER NOT NULL REFERENCES students (id),
  certificate_type_id INTEGER NOT NULL REFERENCES certificate_types (id),
  organization TEXT,
  instructor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  issue_date TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  renewed_from_id INTEGER REFERENCES certificates (id) ON DELETE SET NULL,
  token_charged INTEGER NOT NULL DEFAULT 0 CHECK (token_charged IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_certificates_serial ON certificates (serial);
CREATE INDEX IF NOT EXISTS idx_certificates_student ON certificates (student_id);
CREATE INDEX IF NOT EXISTS idx_certificates_instructor ON certificates (instructor_id);
CREATE INDEX IF NOT EXISTS idx_certificates_expiry ON certificates (expiry_date);
CREATE INDEX IF NOT EXISTS idx_certificates_status ON certificates (status);

CREATE TABLE IF NOT EXISTS token_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instructor_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  certificate_id INTEGER REFERENCES certificates (id) ON DELETE SET NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_ledger_instructor
  ON token_ledger (instructor_id, created_at);

CREATE TABLE IF NOT EXISTS token_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instructor_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_requests_instructor
  ON token_requests (instructor_id);
CREATE INDEX IF NOT EXISTS idx_token_requests_status ON token_requests (status);

CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  certificate_type_id INTEGER REFERENCES certificate_types (id) ON DELETE SET NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  location TEXT,
  capacity INTEGER CHECK (capacity IS NULL OR capacity > 0),
  price_note TEXT,
  description TEXT,
  visibility TEXT NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'private')),
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  owner_instructor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'cancelled', 'completed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_classes_visibility_status_start
  ON classes (visibility, status, starts_at);
CREATE INDEX IF NOT EXISTS idx_classes_owner ON classes (owner_instructor_id);
CREATE INDEX IF NOT EXISTS idx_classes_created_by ON classes (created_by);

CREATE TABLE IF NOT EXISTS enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id INTEGER NOT NULL REFERENCES classes (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  phone TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'waitlisted', 'cancelled')),
  student_id INTEGER REFERENCES students (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_enrollments_class ON enrollments (class_id, status);
CREATE INDEX IF NOT EXISTS idx_enrollments_email ON enrollments (email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_enrollments_student ON enrollments (student_id);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  certificate_type_id INTEGER REFERENCES certificate_types (id) ON DELETE SET NULL,
  starts_at TEXT,
  location TEXT,
  pay_note TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'closed')),
  assigned_instructor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, starts_at);
CREATE INDEX IF NOT EXISTS idx_jobs_assigned ON jobs (assigned_instructor_id);

CREATE TABLE IF NOT EXISTS job_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  instructor_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'assigned', 'rejected')),
  created_at TEXT NOT NULL,
  UNIQUE (job_id, instructor_id)
);
CREATE INDEX IF NOT EXISTS idx_job_applications_job ON job_applications (job_id);
CREATE INDEX IF NOT EXISTS idx_job_applications_instructor
  ON job_applications (instructor_id);

CREATE TABLE IF NOT EXISTS email_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed')),
  provider TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON email_outbox (status, created_at);

CREATE TABLE IF NOT EXISTS claim_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE,
  student_id INTEGER REFERENCES students (id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_tokens_hash ON claim_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_claim_tokens_email ON claim_tokens (email COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Placeholder seed data (see note at top): Abe to confirm subjects/validity.
INSERT OR IGNORE INTO certificate_types
  (name, code, validity_months, description, active, created_at, updated_at)
VALUES
  ('CPR/AED', 'CPR-AED', 24, 'CPR and AED certification (placeholder validity — to confirm).', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
  ('First Aid', 'FIRST-AID', 24, 'First Aid certification (placeholder validity — to confirm).', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
  ('BLS', 'BLS', 24, 'Basic Life Support certification (placeholder validity — to confirm).', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO settings (key, value)
VALUES ('instructors_can_see_directory', '0');

-- Instructor proof uploads, stored chunked (base64) in D1 so no R2 bucket
-- or paid plan is needed.
CREATE TABLE IF NOT EXISTS proof_files (
  key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (key, chunk_index)
);

-- Instructor chat (Slack-like channel for approved instructors + admin).
-- Handles are assigned once and stored, so @mentions stay stable even if
-- two instructors share a name.
CREATE TABLE IF NOT EXISTS chat_members (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  handle TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_members_handle
  ON chat_members (handle COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES chat_messages (id) ON DELETE SET NULL,
  body TEXT NOT NULL DEFAULT '',
  is_announcement INTEGER NOT NULL DEFAULT 0 CHECK (is_announcement IN (0, 1)),
  mention_all INTEGER NOT NULL DEFAULT 0 CHECK (mention_all IN (0, 1)),
  edited_at TEXT,
  deleted_at TEXT,
  deleted_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_created
  ON chat_messages (created_at, id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_parent
  ON chat_messages (parent_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_announcement
  ON chat_messages (is_announcement, id);

CREATE TABLE IF NOT EXISTS chat_mentions (
  message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_mentions_user ON chat_mentions (user_id);

CREATE TABLE IF NOT EXISTS chat_reactions (
  message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_chat_reactions_message
  ON chat_reactions (message_id);

CREATE TABLE IF NOT EXISTS chat_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  type TEXT NOT NULL CHECK (type IN ('mention', 'all', 'announcement')),
  read_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, message_id, type)
);
CREATE INDEX IF NOT EXISTS idx_chat_notifications_user
  ON chat_notifications (user_id, read_at, created_at);

-- Instructor extras kept in a side table so schema re-applies stay idempotent
-- (SQLite has no ADD COLUMN IF NOT EXISTS). gender: 'male' | 'female'.
CREATE TABLE IF NOT EXISTS user_extras (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  gender TEXT CHECK (gender IN ('male', 'female')),
  show_on_public_page INTEGER NOT NULL DEFAULT 1
    CHECK (show_on_public_page IN (0, 1)),
  updated_at TEXT NOT NULL
);

-- Organizations an instructor can be qualified under (AHA, Red Cross, ...),
-- and which certificate types each organization can give.
CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE,
  short_name TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_name
  ON organizations (name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS organization_certificates (
  organization_id INTEGER NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  certificate_type_id INTEGER NOT NULL REFERENCES certificate_types (id) ON DELETE CASCADE,
  PRIMARY KEY (organization_id, certificate_type_id)
);

-- Seed organizations Abe named, with the certificates they can give.
-- AHA -> BLS + CPR/AED; Red Cross -> First Aid + CPR/AED. Admin can change.
INSERT OR IGNORE INTO organizations (name, short_name, active, created_at, updated_at)
VALUES
  ('American Heart Association', 'AHA', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
  ('Red Cross', 'Red Cross', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO organization_certificates (organization_id, certificate_type_id)
SELECT o.id, t.id FROM organizations o, certificate_types t
WHERE o.short_name = 'AHA' AND t.code IN ('BLS', 'CPR-AED');

INSERT OR IGNORE INTO organization_certificates (organization_id, certificate_type_id)
SELECT o.id, t.id FROM organizations o, certificate_types t
WHERE o.name = 'Red Cross' AND t.code IN ('FIRST-AID', 'CPR-AED');

-- Public instructors page settings (admin-controlled, off by default,
-- phone numbers hidden unless admin explicitly enables them).
INSERT OR IGNORE INTO settings (key, value)
VALUES ('public_instructors_published', '0');
INSERT OR IGNORE INTO settings (key, value)
VALUES ('public_instructors_show_phone', '0');

-- Instructor profile pictures. Metadata + privacy level here; image bytes
-- chunked (base64) in profile_picture_files, same free-tier D1 pattern as
-- proof uploads (no R2). privacy: 'private' (only the instructor + admin),
-- 'instructors' (other approved instructors + admin), 'public' (also the
-- published public instructors page). A row with content_type NULL means
-- the instructor picked a privacy level but has no picture right now.
CREATE TABLE IF NOT EXISTS profile_pictures (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  content_type TEXT,
  size INTEGER,
  privacy TEXT NOT NULL DEFAULT 'instructors'
    CHECK (privacy IN ('private', 'instructors', 'public')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_picture_files (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (user_id, chunk_index)
);

-- Heartsaver (AHA course). Validity is a placeholder admin can edit.
INSERT OR IGNORE INTO certificate_types
  (name, code, validity_months, description, active, created_at, updated_at)
VALUES
  ('Heartsaver', 'HEARTSAVER', 24,
   'AHA Heartsaver certification (placeholder validity — to confirm).', 1,
   '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

-- Qualification implication rules, set by admin per organization:
-- "qualifying for X under this organization also qualifies for Y"
-- (seeded example: AHA BLS -> Heartsaver). Implied qualifications are
-- computed from the source qualification, never stored as separate rows,
-- so removing/rejecting/expiring the source removes the implied one too.
CREATE TABLE IF NOT EXISTS organization_qualification_implications (
  organization_id INTEGER NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  from_certificate_type_id INTEGER NOT NULL
    REFERENCES certificate_types (id) ON DELETE CASCADE,
  to_certificate_type_id INTEGER NOT NULL
    REFERENCES certificate_types (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, from_certificate_type_id, to_certificate_type_id),
  CHECK (from_certificate_type_id != to_certificate_type_id)
);

-- Seed once (guarded by a settings flag so an admin removing the rule or
-- the AHA/Heartsaver mapping is not undone by the next schema re-apply):
-- AHA can give Heartsaver, and AHA BLS also qualifies for Heartsaver.
INSERT OR IGNORE INTO organization_certificates (organization_id, certificate_type_id)
SELECT o.id, t.id FROM organizations o, certificate_types t
WHERE o.short_name = 'AHA' AND t.code = 'HEARTSAVER'
  AND NOT EXISTS (
    SELECT 1 FROM settings WHERE key = 'seeded_aha_bls_heartsaver');

INSERT OR IGNORE INTO organization_qualification_implications
  (organization_id, from_certificate_type_id, to_certificate_type_id, created_at)
SELECT o.id, f.id, t.id, '1970-01-01T00:00:00.000Z'
  FROM organizations o, certificate_types f, certificate_types t
 WHERE o.short_name = 'AHA' AND f.code = 'BLS' AND t.code = 'HEARTSAVER'
   AND NOT EXISTS (
     SELECT 1 FROM settings WHERE key = 'seeded_aha_bls_heartsaver');

INSERT OR IGNORE INTO settings (key, value)
VALUES ('seeded_aha_bls_heartsaver', '1');

-- Chat image attachments, chunked in D1 like proofs/avatars (free tier).
-- Served only to chat-eligible users (approved instructors + admin);
-- deleting the message deletes the image bytes too.
CREATE TABLE IF NOT EXISTS chat_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL UNIQUE
    REFERENCES chat_messages (id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_attachment_files (
  attachment_id INTEGER NOT NULL
    REFERENCES chat_attachments (id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (attachment_id, chunk_index)
);

-- =====================================================================
-- 2026-12-31 build: instructor certificates (1-year teaching validity),
-- certificate issuance approval, Gmail-via-Apps-Script email details,
-- student magic sign-in links, in-app notifications.
-- All new state lives in side tables so schema re-applies stay
-- idempotent (SQLite has no ADD COLUMN IF NOT EXISTS, and the
-- certificates.status CHECK cannot be widened in place).
-- =====================================================================

-- Every approved instructor (admin included) holds a First LifeSavers
-- Instructor Certificate. They may teach/issue until expiry_date
-- (1 year); an admin renews it. Serial is private (not on public page).
CREATE TABLE IF NOT EXISTS instructor_certificates (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  serial TEXT NOT NULL,
  issued_date TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_instructor_certificates_serial
  ON instructor_certificates (serial);
CREATE INDEX IF NOT EXISTS idx_instructor_certificates_expiry
  ON instructor_certificates (expiry_date);

CREATE TABLE IF NOT EXISTS instructor_certificate_renewals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  renewed_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  previous_expiry_date TEXT,
  new_expiry_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_instructor_cert_renewals_user
  ON instructor_certificate_renewals (user_id, created_at);

-- Certificate issuance approval. A row exists only for certificates
-- that needed approval: state pending -> approved | rejected.
-- Pending/rejected certificates are not valid and cannot be downloaded.
CREATE TABLE IF NOT EXISTS certificate_approvals (
  certificate_id INTEGER PRIMARY KEY
    REFERENCES certificates (id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'approved', 'rejected')),
  requested_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  decision_reason TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_certificate_approvals_state
  ON certificate_approvals (state, created_at);

-- Per-instructor override of the global approval setting:
-- 'inherit' (use global), 'always' (needs approval), 'never'.
CREATE TABLE IF NOT EXISTS certificate_approval_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'inherit'
    CHECK (mode IN ('inherit', 'always', 'never')),
  updated_at TEXT NOT NULL
);

-- Global: certificates issued by instructors need admin approval.
-- Default OFF so existing behavior is unchanged until admin turns it on.
INSERT OR IGNORE INTO settings (key, value)
VALUES ('certificates_need_admin_approval', '0');

-- Extra email fields for the Gmail Apps Script sender (sender name,
-- HTML body, reply-to, cc/bcc). email_outbox keeps to/subject/text.
CREATE TABLE IF NOT EXISTS email_details (
  email_id INTEGER PRIMARY KEY
    REFERENCES email_outbox (id) ON DELETE CASCADE,
  sender_name TEXT,
  html_body TEXT,
  reply_to TEXT,
  cc TEXT,
  bcc TEXT
);

-- Student magic sign-in links ("email me a sign-in link").
-- Short-lived, single-use, hashed at rest like claim tokens.
CREATE TABLE IF NOT EXISTS student_login_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE,
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_student_login_tokens_hash
  ON student_login_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_student_login_tokens_email
  ON student_login_tokens (email COLLATE NOCASE, created_at);

-- In-app notifications (certificate approvals, renewals, ...).
CREATE TABLE IF NOT EXISTS user_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_notifications_user
  ON user_notifications (user_id, read_at, created_at);

-- =====================================================================
-- 2026-12-31 (later): First LifeSavers is its OWN certificate
-- organization (like AHA / Red Cross hold theirs), and public
-- instructor feedback with admin approval.
-- =====================================================================

-- Seed the First LifeSavers organization once (guarded by a settings
-- flag so admin edits to its certificates / stage rules are not undone
-- by the next schema re-apply). Default certificates First LifeSavers
-- holds: BLS, Heartsaver, CPR/AED, First Aid — admin-editable in
-- Admin -> Organizations. Stage rule seeded: under First LifeSavers,
-- BLS also qualifies for Heartsaver.
INSERT OR IGNORE INTO organizations (name, short_name, active, created_at, updated_at)
VALUES ('First LifeSavers', 'First LifeSavers', 1,
        '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO organization_certificates (organization_id, certificate_type_id)
SELECT o.id, t.id FROM organizations o, certificate_types t
WHERE o.name = 'First LifeSavers'
  AND t.code IN ('BLS', 'HEARTSAVER', 'CPR-AED', 'FIRST-AID')
  AND NOT EXISTS (
    SELECT 1 FROM settings WHERE key = 'seeded_firstlifesavers_org');

INSERT OR IGNORE INTO organization_qualification_implications
  (organization_id, from_certificate_type_id, to_certificate_type_id, created_at)
SELECT o.id, f.id, t.id, '1970-01-01T00:00:00.000Z'
  FROM organizations o, certificate_types f, certificate_types t
 WHERE o.name = 'First LifeSavers' AND f.code = 'BLS' AND t.code = 'HEARTSAVER'
   AND NOT EXISTS (
     SELECT 1 FROM settings WHERE key = 'seeded_firstlifesavers_org');

INSERT OR IGNORE INTO settings (key, value)
VALUES ('seeded_firstlifesavers_org', '1');

-- Public feedback about an instructor, submitted from the published
-- instructors page. Starts 'pending' (never shown publicly); an admin
-- approves it ('approved' = shown) or hides it ('hidden'). Email is
-- stored for admin follow-up only and is never shown publicly.
-- submitter_key is a hashed IP/email key used only for rate limiting.
CREATE TABLE IF NOT EXISTS instructor_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instructor_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  author_name TEXT,
  author_email TEXT,
  rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'hidden')),
  submitter_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_instructor_feedback_instructor
  ON instructor_feedback (instructor_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_instructor_feedback_status
  ON instructor_feedback (status, created_at);
CREATE INDEX IF NOT EXISTS idx_instructor_feedback_submitter
  ON instructor_feedback (submitter_key, created_at);
