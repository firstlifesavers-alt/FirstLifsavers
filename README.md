# First LifeSavers — Login Portal (v1)

A separate portal for First LifeSavers. **The existing website is not touched.**
The portal lives in its own folder and talks to its own backend.

## What it does

- **Admin (Abe) logs in once and is also an instructor.** One account: admin tools
  plus full instructor tools (own students, notes, classes, issue certificates).
  Admin can issue any certificate type, with no token limits.
- **Instructors** sign up themselves, upload proof of what they can teach
  (e.g. AHA / Red Cross card), and wait for admin approval. They can only issue
  certificates for approved qualifications. They manage their students and
  notes, create classes, see expirations (30/60/90 days) and renew.
- **Tokens:** admin sets each instructor to *free* (unlimited certificates) or
  *tokens* (1 token per certificate; admin adds tokens, e.g. 8 tokens after
  payment outside the system). Revoking a certificate refunds the token.
- **Students** use the **"See my certificates"** button: they claim their
  account with the email their instructor used, then see only their own
  certificates, expiry dates, and a printable certificate.
- **Public classes page** (`classes.html`): anyone can see public classes,
  who opened each class (instructor name, or First LifeSavers), seats left,
  and join. Joins go to that instructor; admin sees all joins.
- **Jobs:** admin posts jobs needing an instructor; qualified instructors
  apply; admin assigns.
- **Admins:** an admin can make another instructor an admin too (they stay an
  instructor). Nobody can suspend themselves, admins cannot be suspended
  (remove admin first), and the last admin cannot be demoted.
- **Gender:** every instructor selects male or female at signup; editable in
  Account and by admin.
- **Organizations:** Admin → Organizations. Each organization (seeded: AHA,
  Red Cross) is set with the certificates it can give (AHA → BLS + CPR/AED,
  Red Cross → First Aid + CPR/AED). Assigning what an instructor can teach —
  and instructors submitting proof — uses Organization → Certificate
  dropdowns, and the server rejects combinations the organization cannot
  give. One instructor can hold e.g. BLS under AHA and First Aid under
  Red Cross.
- **Public instructors page:** Admin → Instructors & tokens → publish toggle.
  When on, `instructors.html` lists active instructors (name, gender, what
  they can teach); phone numbers hidden unless admin enables them, and each
  instructor can be hidden individually.
- **Instructor directory:** admin controls whether instructors can see other
  instructors (name, what they teach, AHA/Red Cross, phone) — globally and
  per instructor.
- **Instructor chat:** a Slack-like channel for approved instructors + admin
  (students and pending/suspended accounts cannot access it). Replies,
  emoji reactions, edit your own message, admin can delete any message,
  @mentions with autocomplete (your own @name is highlighted), @all,
  auto-linked URLs, in-app notifications with a bell/badge for mentions,
  @all and announcements, and admin announcements pinned at the top of
  the chat. Images can be attached to messages (including announcements;
  announcements themselves are admin-only), with an optional caption;
  photos are resized in the browser and stored chunked in D1, served only
  to chat-eligible instructors/admin. Polls every few seconds; still
  free-tier only (D1 tables).
- **Profile pictures:** instructors (and admin) upload a picture from
  Account, with a privacy choice — Private (only themselves + admin),
  Instructors only (other approved instructors in chat/directory; the
  default), or Public (also on the published public instructors page).
  Everywhere else an initials avatar shows. Clicking your profile at the
  top opens Account. Admin can remove an instructor's picture.
- **Multiple organizations + included qualifications:** one instructor can
  teach for several organizations (e.g. BLS under the AHA and First Aid
  under the Red Cross); qualifications are grouped by organization.
  Admin → Organizations sets included-qualification rules per organization
  ("qualifying for X also qualifies for Y") — seeded: AHA BLS → Heartsaver,
  so a BLS-qualified AHA instructor can issue Heartsaver certificates and
  shows "Heartsaver (included with BLS)" with no separate qualification.
- **Instructor certificate (1 year):** every approved instructor (admin too)
  gets a First LifeSavers Instructor Certificate listing what they can teach
  by organization. They may teach/issue for one year; after expiry issuing
  and class creation are blocked until an admin renews (Admin → Instructors
  & tokens → Renew cert; early renewal extends from the current expiry).
  Instructors view/download theirs under "My instructor certificate".
- **Two separate logins:** Instructor login (`#/instructor-login`) and
  student "See my certificates" (`#/student-login`); the old `#/login`
  redirects. Students get accounts by email invite (claim link to set a
  password) when added or issued a certificate, can resend invites, and can
  request an emailed sign-in link. Public headers are one row: logo left,
  "My certificates" + instructor-login icon on mobile.
- **Certificate approval (optional):** Admin can require approval for
  instructor-issued certificates, globally and/or per instructor
  (inherit/always/never). Pending certificates are not valid or
  downloadable; approving activates + emails the student, rejecting
  refunds the token. Default: off. Admin → Certificate approvals.
- **Email via Gmail:** certificate issued/approved, instructor approved,
  instructor certificate issued/renewed/expiring, student invite/sign-in
  link, class join, job assigned, token requests — queued in an outbox and
  sent by Gmail through a Google Sheet + Apps Script that logs every send
  (see `google-apps-script/README.md`). Sender name "First LifeSavers".
  Until Gmail is connected, emails stay queued safely (Admin → Email
  outbox shows status, counts, and a test-email button). Resend remains an
  optional fallback. Exact email wording is still placeholder.
- **Certificate design:** professional printable certificates (landscape,
  logo, seal, serial, signature line) for students and instructors.
  Admin sees both previews under Admin → Certificate design.

## How it's built (architecture)

```
GitHub Pages (this repo, docs/ folder)               Cloudflare (free tier is fine)
┌─────────────────────────────────────────┐          ┌──────────────────────────────┐
│ docs/      static HTML/CSS/JS, no build │  HTTPS   │ Worker  worker/src/index.js  │
│  index.html   portal app (all logins)   │ ───────► │  API, auth, permissions      │
│  classes.html public classes page       │          │ D1 database  (all records)   │
│  config.js    API address (one line)    │          │ proof uploads stored in D1    │
└─────────────────────────────────────────┘          │ Gmail Apps Script (email)     │
                                                      └──────────────────────────────┘
```

- Passwords are hashed (PBKDF2), sessions are hashed tokens in the database,
  suspended/pending users are blocked, every API route checks permissions,
  proof files are private (admin-only download), no secrets in the code.

## Deploy — it runs itself (recommended)

GitHub Actions deploys everything on every push to `main`: it creates the
Cloudflare database if needed, applies the schema, sets the
setup code, deploys the Worker, writes the live API address into
`docs/config.js`, and enables GitHub Pages from `docs/`.

One-time setup — add three repository secrets in GitHub under
**Settings → Secrets and variables → Actions → New repository secret**:

1. `CLOUDFLARE_API_TOKEN` — create at dash.cloudflare.com/profile/api-tokens
   (Create Token → Custom token) with account permissions:
   Workers Scripts: Edit, D1: Edit, Account Settings: Read.
   No R2 and no paid plan anywhere: proof uploads are stored in the
   free D1 database.
2. `CLOUDFLARE_ACCOUNT_ID` — shown in the Cloudflare dashboard
   (Workers & Pages overview, or in the dashboard URL).
3. `SETUP_CODE` — a code you invent; you will type it once at
   `https://app.firstlifesavers.com/#/setup` to create your admin account.

Then push any change (or Actions → Deploy portal → Run workflow) and watch
it deploy. The manual steps below remain as a fallback.

## Deploy — manual step by step (fallback)

### Part 1: Cloudflare backend (about 15 minutes)

1. Create a free account at cloudflare.com (if you don't have one).
2. On your computer install Node.js (nodejs.org), then in a terminal:
   ```bash
   cd worker
   npm install -g wrangler
   wrangler login
   ```
3. Create the database:
   ```bash
   wrangler d1 create firstlifesavers-portal
   ```
   The first command prints a `database_id` — copy it.
4. Set up the config:
   ```bash
   cp wrangler.toml.example wrangler.toml
   ```
   Open `wrangler.toml` and paste the `database_id`. Check `ALLOWED_ORIGINS`
   (your site address), `ADMIN_EMAIL`, and `PORTAL_URL`.
5. Create the tables:
   ```bash
   wrangler d1 execute firstlifesavers-portal --remote --file=schema.sql
   ```
6. Set the one-time setup code (you invent it; keep it private):
   ```bash
   wrangler secret put SETUP_CODE
   ```
7. Deploy:
   ```bash
   wrangler deploy
   ```
   It prints your API address, like
   `https://firstlifesavers-portal-api.<your-account>.workers.dev`.
   Open `<that address>/api/health` in a browser — it should say `{"ok":true}`.

### Part 2: Frontend on GitHub (this repo, existing site untouched)

This repository (`firstlifesavers-alt/FirstLifsavers`) holds the portal:
`docs/` is the frontend, `worker/` is the Cloudflare backend.

1. Open `docs/config.js` and set `API_BASE` to the Worker address from
   step 7 above (no trailing slash).
2. In this repo on GitHub: Settings → Pages → Build and deployment →
   Deploy from a branch → branch `main`, folder `/docs` → Save.
3. Wait a minute for GitHub Pages. The portal is then at
   `https://app.firstlifesavers.com/` and public classes at
   `https://app.firstlifesavers.com/classes.html`. The existing main site
   stays completely separate. To attach the domain: repo Settings -> Pages ->
   Custom domain -> `app.firstlifesavers.com`, and add a DNS CNAME record
   `app` -> `firstlifesavers-alt.github.io`.
4. Optional later: add "Portal login", "See my certificates", and "Classes"
   links to the main site menu. Not done now, per your instruction.

### Part 3: Create your admin account (first login)

1. Open `https://app.firstlifesavers.com/#/setup`
2. Enter the `SETUP_CODE` you set, your name, email, and a password.
3. That's it — this one account is admin **and** instructor. The setup page
   stops working after the first admin exists.

### Email setup — Gmail via Google Sheet (when you're ready)

Follow **`google-apps-script/README.md`**: create the "First LifeSavers
Email Log" sheet, paste `Code.gs`, run `setupSheet`, set the
`EMAIL_SECRET` script property, deploy the web app, then add the
`GMAIL_SCRIPT_URL` + `GMAIL_SCRIPT_SECRET` repository secrets in GitHub
and redeploy. Admin → Email outbox then shows "Gmail connected" and a
test-email button; every send is logged in the sheet. Gmail quota is
about 500 recipients/day (free) or 1,500–2,000/day (Workspace).
Exact email wording will be finalized in the next build.

## Day-to-day use

- **Approve an instructor:** Admin → Instructors (approve signup), then
  Admin → Qualification approvals (open the proof, approve what they can teach).
- **Tokens:** Admin → Instructors → set mode to Tokens, Grant tokens (e.g. 8).
- **Issue a certificate:** Issue certificate → pick/new student → type → issue.
  The student gets an email (once email is set up) and can use
  "See my certificates".
- **Renewals:** My certificates → filter Expiring 30/60/90 days → Renew.
- **Download a certificate:** open it → Download certificate → Letter
  (8.5 × 11) or Business card (3.5 × 2), PDF or image.
- **First LifeSavers certificates:** First LifeSavers holds its own
  certificates like the Red Cross/AHA hold theirs. Admin → Organizations
  → First LifeSavers card: tick which certificates First LifeSavers holds
  and set its stages (e.g. BLS also qualifies for Heartsaver).
- **Instructor feedback:** visitors send feedback from the public
  instructors page; it shows only after approval in
  Admin → Instructor feedback (approve / hide / delete).
- **Public class:** My classes → New class → Visibility: Public. It appears on
  `classes.html` with your/the instructor's name; joins land in that
  instructor's class roster (admin sees all).

## What Abe needs to decide / provide next

1. **Email wording** — exact text for certificate email, approval email, class
   join confirmation (next build, as you said).
2. **Certificate types + validity** — seeded with CPR/AED, First Aid, BLS at
   24 months each. Confirm the real list and how long each lasts. Admin can
   edit these in the portal (Admin → Cert types).
3. **Token price / payment** — how instructors pay for tokens (currently admin
   adds tokens manually after payment outside the system).
4. **Certificate design** — check `docs/certificate-sample.html`: logo,
   wording, signature (printed name vs. signature image), seal.
5. **Cloudflare + GitHub access** — deploy needs your Cloudflare account and
   adding `portal/` to your GitHub repo (steps above, or connect GitHub and
   Cooper can help push it).
6. Should the main site menu link to Portal / Classes / See my certificates?

## For developers

- `API-CONTRACT.md` — the exact API both sides were built to.
- `tests/portal.test.js` — 50 automated tests (real schema on SQLite, fake
  D1): run `node --test "tests/*.test.js"` from the project root.
- Local dev: `cd worker && cp .dev.vars.example .dev.vars && wrangler dev`,
  point `docs/config.js` at `http://localhost:8787`, serve `docs/`
  with any static server.
