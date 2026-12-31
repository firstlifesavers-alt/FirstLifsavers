# First LifeSavers Portal — API contract (build to this exactly)

Base: `window.PORTAL_CONFIG.API_BASE` in docs/config.js, e.g. `https://firstlifesavers-portal-api.<account>.workers.dev`.
All API paths below are relative to that base. JSON in/out unless noted.
Auth: `Authorization: Bearer <session_token>` header. Errors: `{error:"message"}` with proper HTTP status.
Lists: `{items:[...]}`. Single: `{item:{...}}` or named keys as noted. Dates ISO strings; date-only fields `YYYY-MM-DD`.

## Roles & user shape
Roles: `admin | instructor | student`. User status: `pending | active | suspended | rejected`.
Public user object: `{id,email,name,phone,role,status,certificate_mode,token_balance,can_see_directory,created_at}`
(certificate_mode/token_balance/can_see_directory only meaningful for instructors; include anyway.)

## Auth
- POST /api/auth/signup-instructor {name,email,phone,password} -> 201 {message} status pending. Duplicate email -> 409.
- POST /api/auth/login {email,password} -> {token,user}. Pending -> 403 "awaiting approval"; suspended -> 403; rejected -> 403.
- POST /api/auth/logout -> {ok:true}
- GET /api/auth/me -> {user}
- POST /api/auth/student-claim-request {email} -> always 200 {message} (no account enumeration). If a student record with that email exists and no user yet, creates claim token, queues email with claim link `${PORTAL_URL}/#/claim?token=...`.
- POST /api/auth/student-claim {token,password,name?} -> {token,user} creates/links student user.
- POST /api/auth/change-password {current_password,new_password} -> {ok:true}

## Certificate types (subjects)
Type: `{id,name,code,validity_months,description,active}`
- GET /api/certificate-types (public, active only unless admin ?all=1)
- POST /api/admin/certificate-types {name,code,validity_months,description} (admin)
- PATCH /api/admin/certificate-types/:id {...,active} (admin)

## Qualifications
Qual: `{id,instructor_id,instructor_name,certificate_type_id,type_name,organization,proof_filename,has_proof,status,expiry_date,admin_note,created_at}`
status: pending|approved|rejected. organization free text e.g. "AHA", "Red Cross".
- GET /api/my/qualifications (instructor own)
- POST /api/my/qualifications (instructor) multipart form: organization_id, certificate_type_id, expiry_date?, proof file (pdf/jpg/png/webp, <=8MB) -> pending. The organization must be allowed to give that certificate (400 otherwise). Legacy `organization` name still accepted.
  Also accept JSON without file (proof optional at API level? No: self-submitted requires proof file -> 400 if missing.)
- GET /api/admin/qualifications?status=pending (admin)
- POST /api/admin/qualifications {instructor_id,organization_id,certificate_type_id,expiry_date?} (admin direct assign -> approved, no proof needed; org/certificate combo validated)
- POST /api/admin/qualifications/:id/approve | /reject {admin_note?}
- GET /api/admin/qualifications/:id/proof (admin) -> file bytes with content-type + disposition.

## Students & notes
Student: `{id,name,email,phone,created_by,instructor_id,instructor_name,created_at}` (instructor_id = owning instructor, null if admin-created w/o instructor)
- GET /api/students?search= (instructor: own only; admin: all; student: 403)
- POST /api/students {name,email,phone,instructor_id?(admin only)} 
- GET /api/students/:id -> {item, certificates:[...], notes:[...], classes:[...]} scoped.
- PATCH /api/students/:id {name,email,phone}
- POST /api/students/:id/notes {body} ; GET notes included in detail. Note: {id,body,author_name,created_at}

## Certificates
Cert: `{id,serial,student_id,student_name,student_email,certificate_type_id,type_name,organization,instructor_id,instructor_name,issue_date,expiry_date,status,renewed_from_id,created_at}`
status computed/stored: active|expired|revoked (expired derived from expiry_date < today when read, unless revoked).
- POST /api/certificates {student_id OR new_student:{name,email,phone}, certificate_type_id, issue_date?, organization?}
  Instructor: must have approved, unexpired qualification for type; organization defaults to qualification's org.
  Token mode: balance>=1 else 402; deduct 1 + ledger. Free mode: no deduct. Admin: any type, no tokens.
  Queues email to student. Returns 201 {item}.
- GET /api/certificates?filter=all|active|expiring30|expiring60|expiring90|expired|revoked&search=
  Instructor own issued; admin all; student own only.
- GET /api/certificates/:id scoped (student own, instructor issued, admin any)
- POST /api/certificates/:id/renew {issue_date?} -> new cert linked renewed_from_id, same gating/token rules, queues email.
- POST /api/certificates/:id/revoke (admin or issuing instructor) -> revoked; token refund ledger +1 if token was charged.
- GET /api/certificates/verify/:serial (public) -> {valid, student_name,type_name,issue_date,expiry_date,status,organization} minimal, no email/phone.

## Tokens
- GET /api/my/tokens (instructor) -> {balance,mode,items:[ledger {id,delta,reason,certificate_id,created_at}]}
- POST /api/my/tokens/request {amount,note} -> queues admin email + records request; {ok:true}
- POST /api/admin/instructors/:id/tokens {amount,note} (admin grant, amount may be negative for correction, balance never below 0 -> 400)
- PATCH /api/admin/instructors/:id {certificate_mode,can_see_directory,status,name,phone} (admin; status active|suspended)

## Instructors & admin
- GET /api/admin/instructors?status= -> items incl. qualifications summary `qualifications:[{type_name,organization,status}]`, token_balance, certificate_mode, can_see_directory.
- POST /api/admin/instructors {name,email,phone,password?,certificate_mode?} -> creates active instructor; if no password, generate temp password returned once {item,temp_password}.
- POST /api/admin/instructors/:id/approve | /reject | /suspend | /reactivate
- GET /api/directory (instructor) -> 403 if not allowed (global setting AND per-instructor flag); items: {id,name,phone,qualifications:[{type_name,organization}]} approved only.
- GET /api/admin/settings -> {instructors_can_see_directory:bool}; PATCH /api/admin/settings {instructors_can_see_directory}
- GET /api/admin/dashboard -> {counts:{pending_instructors,pending_qualifications,instructors,students,certificates,expiring30,expired,open_jobs,upcoming_classes,queued_emails}}

## Classes & joins
Class: `{id,title,certificate_type_id,type_name,starts_at,ends_at,location,capacity,price_note,description,visibility,created_by,creator_name,creator_role,owner_instructor_id,owner_name,seats_taken,seats_left,status}`
visibility public|private; status scheduled|cancelled|completed. Public listing shows owner_name (instructor name, or "First LifeSavers" for admin).
- GET /api/public/classes -> upcoming public scheduled, with seats_left.
- POST /api/public/classes/:id/join {name,email,phone,note?} -> enrollment {id,status:confirmed|waitlisted}; full -> waitlisted (still 201). Queues confirmation email + owner notification email.
- GET /api/classes (instructor own created/owned; admin all; ?scope=all admin)
- POST /api/classes {title,certificate_type_id?,starts_at,ends_at?,location,capacity,price_note,description,visibility,owner_instructor_id?(admin assign)}
- PATCH /api/classes/:id {...,status} (owner instructor or admin)
- GET /api/classes/:id/enrollments -> joins (owner/admin). Enrollment {id,class_id,name,email,phone,note,status,student_id,created_at}
- POST /api/classes/:id/enrollments {name,email,phone} (owner/admin manual add; creates/links student record owned by class instructor)
- POST /api/classes/:id/issue-certificates {certificate_type_id,issue_date?} (owner/admin) -> issues cert to each confirmed enrollment with student record, per-cert results {issued:[...],skipped:[{enrollment_id,reason}]} token rules apply per cert; stops/skips on insufficient tokens with reason.

## Jobs
Job: `{id,title,certificate_type_id,type_name,starts_at,location,pay_note,description,status,assigned_instructor_id,assigned_name,created_at}`
status open|filled|closed.
- GET /api/jobs (approved instructor: open+own assigned; admin all)
- POST /api/admin/jobs {...}; PATCH /api/admin/jobs/:id {...,status}
- POST /api/jobs/:id/apply {note?} (instructor; if job has type, must hold approved qualification -> else 403)
- GET /api/admin/jobs/:id/applications -> [{id,instructor_id,instructor_name,phone,note,status,created_at}]
- POST /api/admin/jobs/:id/assign {instructor_id} -> status filled, queues email to instructor.

## Email outbox
- GET /api/admin/emails?status= -> [{id,to_email,subject,status,provider,error,created_at,sent_at}] (no body needed; include body_preview)
- POST /api/admin/emails/process -> attempts send queued via configured provider; {sent,failed,skipped}
Email queued on: certificate issued/renewed (to student), instructor approved, class join (to joiner + owner/admin), job assigned, token request (to admin), student claim.
Provider: Resend API if RESEND_API_KEY secret set; else stays queued. From: EMAIL_FROM var. Admin notify address: ADMIN_EMAIL var.

## Misc
- GET /api/health -> {ok:true}
- CORS: allow origins from ALLOWED_ORIGINS var (comma list) + localhost any port in dev; handle OPTIONS.
- First admin: POST /api/setup/first-admin {setup_code,name,email,password} only when no admin exists and setup_code == SETUP_CODE secret; else 403/409.

## Instructor chat (approved instructors + admin only; students/pending/suspended -> 403)
Message: `{id,body(null if deleted),deleted,is_announcement,mention_all,mentions:[{user_id,name,handle}],reactions:[{emoji,count,user_ids,names,mine}],author:{id,name,role,handle},parent:{id,author_name,body,deleted}|null,mine,edited_at,created_at}`
Handles are stable, stored in chat_members, derived from name (unique; `all` reserved).
- GET /api/chat/members -> {items:[{id,name,role,handle,is_me}],me_handle}
- GET /api/chat/messages?limit=&before_id=&after_id=&around_id= -> {items (ascending),has_more_older,pinned_announcement,me_handle,unread_notifications}
- POST /api/chat/messages {body,parent_id?,announcement?} -> 201 {item}; announcement admin-only (403 otherwise); mentions/@all parsed server-side; notifications created (never for author); max 2000 chars, 20/min rate limit.
- PATCH /api/chat/messages/:id {body} own message only; newly mentioned users notified.
- DELETE /api/chat/messages/:id own message, or any message for admin; soft delete (body null, placeholder keeps reply context), reactions cleared.
- POST /api/chat/messages/:id/reactions {emoji} toggles own reaction; emoji must be one of 👍 ❤️ 😂 🎉 👏 🙏 🔥 ✅.
- GET /api/chat/notifications?limit= -> {items:[{id,type:mention|all|announcement,message_id,actor_name,snippet,is_announcement,read,created_at}],unread_count}
- POST /api/chat/notifications/read {ids:[...]} or {all:true} -> {ok,unread_count}
- GET /api/chat/unread-count -> {unread_count}


## Admins, gender, organizations, public page
- POST /api/auth/signup-instructor requires gender (male|female); admin-created instructors too. PATCH /api/auth/profile {name?,phone?,gender?}; admin PATCH instructor also accepts gender + show_on_public_page.
- POST /api/admin/instructors/:id/promote | /demote (admin). Self-demote and last-admin demote -> 400. Suspend/reject: self -> 400, any admin -> 400 (demote first), last admin protected.
- GET /api/organizations (instructor/admin; ?all=1 includes inactive) -> items with certificate_types + certificate_type_ids for dropdowns.
- POST /api/admin/organizations {name,short_name?,certificate_type_ids?}; PATCH /api/admin/organizations/:id {name?,short_name?,active?,certificate_type_ids?}.
- GET /api/public/instructors (no auth) -> {published, items:[{name,role,gender,qualifications,phone?}]}; unpublished -> empty; active + shown instructors only; phone only when admin enabled it; email never.
- Admin settings also: public_instructors_published, public_instructors_show_phone.

## Profile pictures, included qualifications, chat images
- POST /api/auth/profile-picture (instructor/admin) multipart: picture file (jpg/png/webp, <=2MB after client resize to 512x512), privacy? (private|instructors|public, default instructors). DELETE /api/auth/profile-picture removes own; DELETE /api/admin/instructors/:id/profile-picture admin moderation. PATCH /api/auth/profile {avatar_privacy} changes level anytime.
- GET /api/users/:id/avatar[?v=] -> image bytes or 404. Privacy enforced: private = owner+admin; instructors = + approved instructors; public = + anyone only while public page published and instructor shown there. Chat/directory/admin payloads carry has_avatar/avatar_version only when viewer may see it; public instructors payload carries avatar_url only for public-level pictures. Students have no profile pictures.
- GET /api/organizations items include implications:[{from_certificate_type_id,from_name,to_certificate_type_id,to_name}]. POST/PATCH admin organizations accept implications:[{from_certificate_type_id,to_certificate_type_id}] (both must be certificates the org can give; from != to). Seeded: Heartsaver type (24mo), AHA includes Heartsaver, rule AHA BLS -> Heartsaver (seed-once; admin can remove). Implied qualifications count in issuance/job gating, appear in summaries/public page as {implied:true,included_with}, and GET /api/my/qualifications returns implied_items. Direct qualification still possible; implied disappears if source rejected/expired or rule removed.
- POST /api/chat/messages also accepts multipart: body? (caption, may be empty with image), parent_id?, announcement?, image file (jpg/png/webp/gif, <=5MB, magic-byte checked). Message shape gains image:{content_type,size}|null. GET /api/chat/messages/:id/image (chat-eligible only; student 403, anonymous 401) -> bytes; deleting the message deletes the image. Announcements remain admin-only (403 otherwise, toggle hidden for non-admins) and may include an image.


## 2026-12-31 additions
- POST /api/auth/login accepts login_type: "instructor" | "student".
  Wrong-door credentials -> 403 directing to the other login. No
  login_type = legacy combined login.
- POST /api/auth/student-magic-link-request {email} -> always 200;
  emails a 60-minute single-use sign-in link if a student account exists
  (max 3/hour/email). POST /api/auth/student-magic-link {token} -> session.
- POST /api/students queues an invite email (claim link) when the student
  has no account. POST /api/students/:id/invite resends invite (or a
  sign-in link if they already have an account). Student shape adds
  has_account. Certificate emails include the claim/sign-in link.
- Instructor certificate: GET /api/my/instructor-certificate,
  GET /api/admin/instructors/:id/instructor-certificate,
  POST /api/admin/instructors/:id/renew-instructor-certificate
  (extends 1 year from max(today, current expiry); renewal history kept).
  Issued automatically on approval/admin-create/setup; existing approved
  instructors backfilled issued today. Expired instructor certificate
  blocks certificate issuance and class creation (403) for instructors.
  Admin list ?status=expiring|expired filters by instructor cert expiry.
  Public user adds instructor_certificate, certificate_approval_mode,
  certificate_approval_required. Verify endpoint also resolves
  instructor certificate serials (FLS-INST-...).
- Certificate approval: settings key certificates_need_admin_approval
  (default off) via GET/PATCH /api/admin/settings; per-instructor
  certificate_approval_mode inherit|always|never via
  PATCH /api/admin/instructors/:id. Pending certs have
  status "pending_approval" (not valid/downloadable, token charged at
  issue). GET /api/admin/certificate-approvals?status=pending|approved|
  rejected|all; POST /api/admin/certificate-approvals/:id/approve|reject
  {reason?} (reject refunds token). Cert filter ?filter=pending.
- Email: Gmail Apps Script primary (GMAIL_SCRIPT_URL +
  GMAIL_SCRIPT_SECRET secrets; payload secret, senderName, to, cc, bcc,
  subject, htmlBody, textBody, replyTo), Resend fallback, else queued.
  GET /api/admin/emails adds email:{gmail_configured, resend_configured,
  sender_name, counts}. POST /api/admin/emails/test {to?} sends/queues a
  test email. See google-apps-script/README.md.
- Notifications: GET /api/notifications, POST /api/notifications/read,
  GET /api/notifications/unread-count (adds pending_certificate_approvals
  for admin). Dashboard counts add pending_certificate_approvals,
  instructor_certificates_expiring, instructor_certificates_expired.

## First LifeSavers organization, certificate downloads, instructor feedback

- **First LifeSavers is its own certificate organization** (seeded alongside
  AHA/Red Cross; seed-once so admin edits persist). Default certificates it
  holds: BLS, Heartsaver, CPR/AED, First Aid — admin edits in
  Admin → Organizations (certificate checkboxes) and sets its stages
  (included-qualification rules; seeded BLS -> Heartsaver under
  First LifeSavers too). Instructors can be qualified under
  First LifeSavers like any organization and issue its certificates.
  The Instructor Certificate authorizes teaching through First LifeSavers
  only — not eligibility with AHA/Red Cross/other platforms.
- **Certificate downloads** are client-side (`docs/cert-download.js`, no
  server/cost): letter 8.5x11in landscape (3300x2550px, PDF 792x612pt) or
  business card 3.5x2in (1050x600px, PDF 252x144pt), each as PDF or PNG.
  Available on student certificates, instructor certificates, and the
  Admin → Certificate design samples. Pending/rejected certificates have
  no download.
- **Instructor feedback**: POST /api/public/instructors/:id/feedback
  {author_name?, author_email?, rating? 1-5, body, website honeypot} ->
  201 pending (404 if page unpublished/instructor not listed, 429 rate
  limit 5/hour/IP+email). GET /api/public/instructors items include
  id, feedback[] (approved only), feedback_count, average_rating; author
  email is never public. Admin: GET /api/admin/instructor-feedback?status=
  pending|approved|hidden|all -> {items, counts};
  PATCH /api/admin/instructor-feedback/:id {status} approve/hide;
  DELETE same. Admins are notified in-app (pending_instructor_feedback in
  GET /api/notifications/unread-count) + queued email to ADMIN_EMAIL.
- **Public page headers** (classes/instructors/sample): logged out shows
  See my certificates + Instructor login; logged in shows who + Open
  portal (students: My certificates) + Log out (`docs/public-header.js`).
