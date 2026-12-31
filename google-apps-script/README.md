# Gmail email sender — Google Sheet + Apps Script

Portal emails are sent by **Gmail** through a small Google Apps Script
web app attached to a Google Sheet. The portal submits each email
(sender name, to, cc/bcc, subject, HTML body, text body, reply-to) and
the script sends it from your Gmail account and **logs every send** in
the sheet. Free within Gmail's daily quota (about **500 recipients/day**
for a free Gmail account, about **1,500–2,000/day** for Google
Workspace).

Until this is connected, portal emails simply stay **queued** in
Admin → Email outbox — nothing breaks and nothing is lost. Once
connected, queued emails send automatically (or press
"Send queued emails now").

## One-time setup (Abe — about 5 minutes)

1. Go to [sheets.google.com](https://sheets.google.com) signed in with
   the Gmail account that should send the emails. Create a blank
   spreadsheet and name it **First LifeSavers Email Log**.
2. In the sheet: **Extensions → Apps Script**.
3. Delete the sample `function myFunction() {}` code, paste the whole
   contents of [`Code.gs`](Code.gs) from this folder, and save
   (disk icon / Ctrl+S). Name the project e.g. "First LifeSavers Email".
4. At the top, choose the function **`setupSheet`** and click **Run**.
   Google asks for authorization — allow it (it needs Gmail sending +
   this spreadsheet). This creates the **Logs** sheet with headers.
5. Click the **gear icon (Project Settings)** on the left →
   scroll to **Script Properties** → **Add script property**:
   - Property: `EMAIL_SECRET`
   - Value: a long random password you make up (30+ characters).
     This is the shared secret — the portal must present it, so nobody
     else can send mail through your script. **Never paste it in chat.**
6. Click **Deploy → New deployment**. Click the gear next to
   "Select type" and choose **Web app**. Set:
   - Description: `First LifeSavers email sender`
   - Execute as: **Me**
   - Who has access: **Anyone**
   Click **Deploy**, authorize if asked, and **copy the Web app URL**
   (it ends in `/exec`). Opening that URL in a browser should show
   `{"ok":true,...}`.
7. In GitHub, open the portal repository
   (**firstlifesavers-alt/FirstLifsavers**) →
   **Settings → Secrets and variables → Actions → New repository secret**
   and add both:
   - `GMAIL_SCRIPT_URL` — the Web app URL from step 6
   - `GMAIL_SCRIPT_SECRET` — the same `EMAIL_SECRET` value from step 5
8. Trigger a deploy so the portal picks up the secrets: push any small
   change, or in GitHub go to **Actions → Deploy portal → Run workflow**.
9. In the portal go to **Admin → Email outbox**. It should now say
   **Gmail connected**. Press **Send test email** — it sends to your
   admin email. Check your inbox and the **Logs** sheet: one row,
   status `sent`.

## Notes

- Sender name is **First LifeSavers**; the sending address is the Gmail
  account that owns the sheet/script. Use Reply-To in the portal if
  replies should go elsewhere.
- If you ever change `Code.gs`, use **Deploy → Manage deployments →
  edit (pencil) → Version: New version → Deploy** so the same URL
  keeps working.
- If the secret leaks, change `EMAIL_SECRET` in Script Properties and
  `GMAIL_SCRIPT_SECRET` in GitHub, then redeploy.
- Attachments: the script accepts small base64 attachments, but the
  portal does not send attachments yet (certificates are downloaded
  from the portal instead).
