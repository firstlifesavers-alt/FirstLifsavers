// Tests for the First LifeSavers portal Worker.
// Runs the real schema.sql in node:sqlite behind a D1-compatible wrapper,
// Proof uploads are stored chunked in D1. Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { handleRequest } from '../worker/src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(join(here, '..', 'worker', 'schema.sql'), 'utf8');

function makeFakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const normalize = (params) => params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
  return {
    _db: db,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = normalize(args); return stmt; },
        async first() {
          const row = db.prepare(sql).get(...params);
          return row === undefined ? null : row;
        },
        async all() {
          return { results: db.prepare(sql).all(...params) };
        },
        async run() {
          const info = db.prepare(sql).run(...params);
          return {
            success: true,
            meta: {
              changes: Number(info.changes),
              last_row_id: Number(info.lastInsertRowid),
            },
          };
        },
      };
      return stmt;
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    DB: makeFakeD1(),
    ALLOWED_ORIGINS: 'https://firstlifesavers.com,https://portal.example.com',
    EMAIL_FROM: 'First LifeSavers <portal@firstlifesavers.com>',
    ADMIN_EMAIL: 'admin@firstlifesavers.com',
    PORTAL_URL: 'https://portal.example.com',
    SETUP_CODE: 'test-setup-code',
    ...overrides,
  };
}

async function req(env, method, path, { token, body, form, headers } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await handleRequest(new Request(`http://localhost${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON (proof download) */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function setupAdmin(env) {
  const r = await req(env, 'POST', '/api/setup/first-admin', {
    body: {
      setup_code: 'test-setup-code', name: 'Abe Admin',
      email: 'abe@example.com', phone: '555-0100', password: 'adminpass1',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { token: r.json.token, user: r.json.user };
}

async function makeInstructor(env, adminToken, email, { approve = true } = {}) {
  const signup = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: `Inst ${email}`, email, phone: '555-0111', password: 'instpass1', gender: 'male' },
  });
  assert.equal(signup.status, 201, JSON.stringify(signup.json));
  const list = await req(env, 'GET', '/api/admin/instructors?status=pending',
    { token: adminToken });
  const found = list.json.items.find((i) => i.email === email);
  assert.ok(found, 'pending instructor listed');
  if (approve) {
    const ap = await req(env, 'POST', `/api/admin/instructors/${found.id}/approve`,
      { token: adminToken, body: {} });
    assert.equal(ap.status, 200);
  }
  const login = await req(env, 'POST', '/api/auth/login',
    { body: { email, password: 'instpass1' } });
  return { id: found.id, token: login.json?.token, login };
}

async function typeId(env, code) {
  const r = await req(env, 'GET', '/api/certificate-types');
  const t = r.json.items.find((x) => x.code === code);
  assert.ok(t, `seeded type ${code}`);
  return t.id;
}

function proofForm(typeIdValue, { org = 'AHA', filename = 'card.pdf', type = 'application/pdf', content = '%PDF-fake' } = {}) {
  const form = new FormData();
  form.set('certificate_type_id', String(typeIdValue));
  form.set('organization', org);
  form.set('proof', new File([content], filename, { type }));
  return form;
}

async function qualifyInstructor(env, adminToken, instructor, typeIdValue) {
  const sub = await req(env, 'POST', '/api/my/qualifications', {
    token: instructor.token, form: proofForm(typeIdValue),
  });
  assert.equal(sub.status, 201, JSON.stringify(sub.json));
  const ap = await req(env, 'POST',
    `/api/admin/qualifications/${sub.json.item.id}/approve`,
    { token: adminToken, body: {} });
  assert.equal(ap.status, 200);
  return sub.json.item.id;
}

function futureDate(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

// --------------------------------------------------------------------- tests

test('health, CORS preflight, and unknown route', async () => {
  const env = makeEnv();
  const health = await req(env, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });

  const pre = await req(env, 'OPTIONS', '/api/certificates', {
    headers: {
      Origin: 'https://portal.example.com',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://portal.example.com');
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);

  const local = await req(env, 'OPTIONS', '/api/certificates', {
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:5173');

  const evil = await req(env, 'OPTIONS', '/api/certificates', {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  const missing = await req(env, 'GET', '/api/nope', {});
  assert.equal(missing.status, 401); // auth required before routing
  const admin = await setupAdmin(env);
  const missing2 = await req(env, 'GET', '/api/nope', { token: admin.token });
  assert.equal(missing2.status, 404);
  assert.ok(missing2.json.error);
});

test('first-admin setup: wrong code, success, second attempt blocked', async () => {
  const env = makeEnv();
  const wrong = await req(env, 'POST', '/api/setup/first-admin', {
    body: { setup_code: 'nope', name: 'X', email: 'x@example.com', password: 'password1' },
  });
  assert.equal(wrong.status, 403);

  const admin = await setupAdmin(env);
  assert.equal(admin.user.role, 'admin');
  assert.equal(admin.user.status, 'active');

  const again = await req(env, 'POST', '/api/setup/first-admin', {
    body: {
      setup_code: 'test-setup-code', name: 'Y',
      email: 'y@example.com', password: 'password1',
    },
  });
  assert.equal(again.status, 409);

  const me = await req(env, 'GET', '/api/auth/me', { token: admin.token });
  assert.equal(me.json.user.email, 'abe@example.com');

  const badLogin = await req(env, 'POST', '/api/auth/login',
    { body: { email: 'abe@example.com', password: 'wrongpass' } });
  assert.equal(badLogin.status, 401);
});

test('instructor signup pending -> login blocked -> approve -> login works; duplicate 409', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);

  const inst = await makeInstructor(env, admin.token, 'pending@example.com', { approve: false });
  assert.equal(inst.login.status, 403);
  assert.match(inst.login.json.error, /awaiting approval/i);

  const dupe = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'Dupe', email: 'pending@example.com', password: 'password1', gender: 'female' },
  });
  assert.equal(dupe.status, 409);

  const shortPw = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'Short', email: 'short@example.com', password: 'abc', gender: 'male' },
  });
  assert.equal(shortPw.status, 400);

  const approve = await req(env, 'POST', `/api/admin/instructors/${inst.id}/approve`,
    { token: admin.token, body: {} });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.item.status, 'active');

  const login = await req(env, 'POST', '/api/auth/login',
    { body: { email: 'pending@example.com', password: 'instpass1' } });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);

  // Instructor-approved email queued.
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'pending@example.com'));
});

test('qualification proof flow gates certificate issuance; expiry, serial, email', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'qual@example.com');
  const cpr = await typeId(env, 'CPR-AED');

  // Free mode so tokens don't interfere with this test.
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });

  // JSON submission without proof -> 400.
  const noProof = await req(env, 'POST', '/api/my/qualifications', {
    token: inst.token,
    body: { certificate_type_id: cpr, organization: 'AHA' },
  });
  assert.equal(noProof.status, 400);

  // Bad file type -> 400.
  const badFile = await req(env, 'POST', '/api/my/qualifications', {
    token: inst.token,
    form: proofForm(cpr, { filename: 'evil.exe', type: 'application/octet-stream' }),
  });
  assert.equal(badFile.status, 400);

  const sub = await req(env, 'POST', '/api/my/qualifications', {
    token: inst.token, form: proofForm(cpr),
  });
  assert.equal(sub.status, 201);
  assert.equal(sub.json.item.status, 'pending');
  assert.equal(sub.json.item.has_proof, true);
  assert.equal(sub.json.item.organization, 'AHA');
  // Stored chunked in D1 proof_files under qualifications/<id>/<filename>.
  const proofRows = env.DB._db.prepare(
    'SELECT key FROM proof_files WHERE key = ?')
    .all(`qualifications/${sub.json.item.id}/card.pdf`);
  assert.ok(proofRows.length >= 1);

  // Issuance blocked before approval.
  const blocked = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'Stu One', email: 'stu1@example.com', phone: '555-1' },
      certificate_type_id: cpr,
    },
  });
  assert.equal(blocked.status, 403);

  const approve = await req(env, 'POST',
    `/api/admin/qualifications/${sub.json.item.id}/approve`,
    { token: admin.token, body: {} });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.item.status, 'approved');

  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'Stu One', email: 'stu1@example.com', phone: '555-1' },
      certificate_type_id: cpr, issue_date: '2026-01-15',
    },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  const cert = issued.json.item;
  assert.match(cert.serial, /^FLS-2026-[A-Z0-9]{6}$/);
  assert.equal(cert.issue_date, '2026-01-15');
  assert.equal(cert.expiry_date, '2028-01-15'); // +24 months
  assert.equal(cert.organization, 'AHA'); // defaults to qualification org
  assert.equal(cert.status, 'active');
  assert.equal(cert.student_name, 'Stu One');
  assert.equal(cert.type_name, 'CPR/AED');

  // Email queued to student (no Resend key -> stays queued).
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'stu1@example.com'
    && /certificate/i.test(e.subject)));

  // Public verify: minimal fields, no email/phone.
  const verify = await req(env, 'GET', `/api/certificates/verify/${cert.serial}`);
  assert.equal(verify.status, 200);
  assert.equal(verify.json.valid, true);
  assert.equal(verify.json.student_name, 'Stu One');
  assert.equal(verify.json.student_email, undefined);
  assert.equal(verify.json.phone, undefined);

  const verifyMissing = await req(env, 'GET', '/api/certificates/verify/FLS-2026-ZZZZZZ');
  assert.equal(verifyMissing.json.valid, false);
});

test('token mode: grant 8, issue deducts, insufficient 402, revoke refunds; free mode no deduct', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'tokens@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await qualifyInstructor(env, admin.token, inst, cpr);

  // Default mode is token with 0 balance -> 402.
  const broke = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'A', email: 'a@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(broke.status, 402);

  const grant = await req(env, 'POST', `/api/admin/instructors/${inst.id}/tokens`,
    { token: admin.token, body: { amount: 8, note: 'paid' } });
  assert.equal(grant.status, 200);
  assert.equal(grant.json.balance, 8);

  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'A', email: 'a@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(issued.status, 201);

  let mine = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(mine.json.balance, 7);
  assert.equal(mine.json.mode, 'tokens');
  assert.ok(mine.json.items.some((i) => i.delta === -1 && i.reason === 'certificate_issued'));
  assert.ok(mine.json.items.some((i) => i.delta === 8 && i.reason === 'admin_grant'));

  // Negative correction below zero -> 400.
  const tooMuch = await req(env, 'POST', `/api/admin/instructors/${inst.id}/tokens`,
    { token: admin.token, body: { amount: -99 } });
  assert.equal(tooMuch.status, 400);

  // Drain to 0, then insufficient -> 402.
  await req(env, 'POST', `/api/admin/instructors/${inst.id}/tokens`,
    { token: admin.token, body: { amount: -7, note: 'correction' } });
  const insufficient = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'B', email: 'b@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(insufficient.status, 402);

  // Revoke refunds the charged token.
  const revoke = await req(env, 'POST',
    `/api/certificates/${issued.json.item.id}/revoke`,
    { token: inst.token, body: {} });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.item.status, 'revoked');
  mine = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(mine.json.balance, 1);
  assert.ok(mine.json.items.some(
    (i) => i.delta === 1 && i.reason === 'certificate_revoked_refund'));

  // Double revoke -> 409, no double refund.
  const revoke2 = await req(env, 'POST',
    `/api/certificates/${issued.json.item.id}/revoke`,
    { token: inst.token, body: {} });
  assert.equal(revoke2.status, 409);
  mine = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(mine.json.balance, 1);

  // Token request records + emails admin.
  const request = await req(env, 'POST', '/api/my/tokens/request',
    { token: inst.token, body: { amount: 8, note: 'need more' } });
  assert.equal(request.status, 200);
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'admin@firstlifesavers.com'
    && /token request/i.test(e.subject)));

  // Free mode: no deduction.
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  const freeIssue = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'C', email: 'c@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(freeIssue.status, 201);
  mine = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(mine.json.balance, 1);
  assert.equal(mine.json.mode, 'free');
});

test('renew links renewed_from_id and re-applies gating', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'renew@example.com');
  const bls = await typeId(env, 'BLS');
  await qualifyInstructor(env, admin.token, inst, bls);
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });

  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'Ren', email: 'ren@example.com' },
      certificate_type_id: bls, issue_date: '2024-02-29',
    },
  });
  assert.equal(issued.status, 201);
  assert.equal(issued.json.item.expiry_date, '2026-02-28'); // month-end clamp

  const renewed = await req(env, 'POST',
    `/api/certificates/${issued.json.item.id}/renew`,
    { token: inst.token, body: { issue_date: '2026-03-01' } });
  assert.equal(renewed.status, 201);
  assert.equal(renewed.json.item.renewed_from_id, issued.json.item.id);
  assert.equal(renewed.json.item.expiry_date, '2028-03-01');
  assert.notEqual(renewed.json.item.serial, issued.json.item.serial);
});

test('student claim flow: student sees only own certs', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'claim-inst@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await qualifyInstructor(env, admin.token, inst, cpr);
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });

  const c1 = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'Mine', email: 'mine@example.com' }, certificate_type_id: cpr },
  });
  const c2 = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'Other', email: 'other@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);

  // Claim request: always 200, even for unknown email.
  const unknown = await req(env, 'POST', '/api/auth/student-claim-request',
    { body: { email: 'nobody@example.com' } });
  assert.equal(unknown.status, 200);
  const claimReq = await req(env, 'POST', '/api/auth/student-claim-request',
    { body: { email: 'mine@example.com' } });
  assert.equal(claimReq.status, 200);

  // Pull the claim token out of the queued email body (as the student would).
  const row = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'mine@example.com' AND subject LIKE '%Claim%'",
  ).get();
  assert.ok(row, 'claim email queued');
  const tokenMatch = row.body.match(/token=([A-Za-z0-9_-]+)/);
  assert.ok(tokenMatch);
  assert.ok(row.body.includes('https://portal.example.com/#/claim?token='));

  const claim = await req(env, 'POST', '/api/auth/student-claim',
    { body: { token: tokenMatch[1], password: 'studentpass1' } });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  assert.equal(claim.json.user.role, 'student');

  // Token is single-use.
  const reuse = await req(env, 'POST', '/api/auth/student-claim',
    { body: { token: tokenMatch[1], password: 'studentpass1' } });
  assert.equal(reuse.status, 400);

  const mine = await req(env, 'GET', '/api/certificates', { token: claim.json.token });
  assert.equal(mine.json.items.length, 1);
  assert.equal(mine.json.items[0].id, c1.json.item.id);

  const otherDetail = await req(env, 'GET', `/api/certificates/${c2.json.item.id}`,
    { token: claim.json.token });
  assert.equal(otherDetail.status, 404);

  const studentsList = await req(env, 'GET', '/api/students', { token: claim.json.token });
  assert.equal(studentsList.status, 403);
});

test('suspended instructor blocked at login and on existing session', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'susp@example.com');
  const meBefore = await req(env, 'GET', '/api/auth/me', { token: inst.token });
  assert.equal(meBefore.status, 200);

  const suspend = await req(env, 'POST', `/api/admin/instructors/${inst.id}/suspend`,
    { token: admin.token, body: {} });
  assert.equal(suspend.status, 200);

  const meAfter = await req(env, 'GET', '/api/auth/me', { token: inst.token });
  assert.ok([401, 403].includes(meAfter.status));

  const login = await req(env, 'POST', '/api/auth/login',
    { body: { email: 'susp@example.com', password: 'instpass1' } });
  assert.equal(login.status, 403);
  assert.match(login.json.error, /suspended/i);

  await req(env, 'POST', `/api/admin/instructors/${inst.id}/reactivate`,
    { token: admin.token, body: {} });
  const login2 = await req(env, 'POST', '/api/auth/login',
    { body: { email: 'susp@example.com', password: 'instpass1' } });
  assert.equal(login2.status, 200);
});

test('public classes: owner shown, join routing, capacity waitlist', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const instA = await makeInstructor(env, admin.token, 'classa@example.com');
  const instB = await makeInstructor(env, admin.token, 'classb@example.com');
  const cpr = await typeId(env, 'CPR-AED');

  const created = await req(env, 'POST', '/api/classes', {
    token: instA.token,
    body: {
      title: 'CPR Saturday', certificate_type_id: cpr,
      starts_at: `${futureDate(7)}T10:00:00Z`, location: 'Main St',
      capacity: 1, visibility: 'public',
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const classId = created.json.item.id;
  assert.equal(created.json.item.owner_name, 'Inst classa@example.com');
  assert.equal(created.json.item.seats_left, 1);

  const pub = await req(env, 'GET', '/api/public/classes');
  const listed = pub.json.items.find((c) => c.id === classId);
  assert.ok(listed);
  assert.equal(listed.owner_name, 'Inst classa@example.com');
  assert.equal(listed.type_name, 'CPR/AED');

  const join1 = await req(env, 'POST', `/api/public/classes/${classId}/join`,
    { body: { name: 'Joiner One', email: 'join1@example.com', phone: '555-2' } });
  assert.equal(join1.status, 201);
  assert.equal(join1.json.item.status, 'confirmed');

  const join2 = await req(env, 'POST', `/api/public/classes/${classId}/join`,
    { body: { name: 'Joiner Two', email: 'join2@example.com', phone: '555-3' } });
  assert.equal(join2.status, 201);
  assert.equal(join2.json.item.status, 'waitlisted'); // capacity full

  // Owner and admin see enrollments; other instructor does not.
  const ownerView = await req(env, 'GET', `/api/classes/${classId}/enrollments`,
    { token: instA.token });
  assert.equal(ownerView.json.items.length, 2);
  const adminView = await req(env, 'GET', `/api/classes/${classId}/enrollments`,
    { token: admin.token });
  assert.equal(adminView.json.items.length, 2);
  const otherView = await req(env, 'GET', `/api/classes/${classId}/enrollments`,
    { token: instB.token });
  assert.equal(otherView.status, 404);

  // Join emails: confirmation to joiner + notification to owner instructor.
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'join1@example.com'));
  assert.ok(emails.json.items.some((e) => e.to_email === 'classa@example.com'));

  // Manual add creates a student owned by the class instructor; then
  // issue-certificates issues to confirmed enrollments with student records.
  await qualifyInstructor(env, admin.token, instA, cpr);
  await req(env, 'PATCH', `/api/admin/instructors/${instA.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  const class2 = await req(env, 'POST', '/api/classes', {
    token: instA.token,
    body: {
      title: 'CPR Sunday', certificate_type_id: cpr,
      starts_at: `${futureDate(8)}T10:00:00Z`, capacity: 10, visibility: 'private',
    },
  });
  const class2Id = class2.json.item.id;
  const manual = await req(env, 'POST', `/api/classes/${class2Id}/enrollments`, {
    token: instA.token,
    body: { name: 'Manual Stu', email: 'manual@example.com', phone: '555-4' },
  });
  assert.equal(manual.status, 201);
  assert.ok(manual.json.item.student_id);
  const students = await req(env, 'GET', '/api/students?search=manual',
    { token: instA.token });
  assert.equal(students.json.items.length, 1);
  assert.equal(students.json.items[0].instructor_id, instA.id);

  const issue = await req(env, 'POST', `/api/classes/${class2Id}/issue-certificates`, {
    token: instA.token, body: { certificate_type_id: cpr },
  });
  assert.equal(issue.status, 200, JSON.stringify(issue.json));
  assert.equal(issue.json.issued.length, 1);
  assert.equal(issue.json.skipped.length, 0);
});

test('jobs: unqualified apply 403, qualified apply, assign fills + emails', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const unqualified = await makeInstructor(env, admin.token, 'job-no@example.com');
  const qualified = await makeInstructor(env, admin.token, 'job-yes@example.com');
  const bls = await typeId(env, 'BLS');
  await qualifyInstructor(env, admin.token, qualified, bls);

  const job = await req(env, 'POST', '/api/admin/jobs', {
    token: admin.token,
    body: {
      title: 'BLS class cover', certificate_type_id: bls,
      starts_at: `${futureDate(3)}T09:00:00Z`, location: 'Office', pay_note: '$200',
    },
  });
  assert.equal(job.status, 201);
  const jobId = job.json.item.id;
  assert.equal(job.json.item.status, 'open');

  const denied = await req(env, 'POST', `/api/jobs/${jobId}/apply`,
    { token: unqualified.token, body: { note: 'pick me' } });
  assert.equal(denied.status, 403);

  const applied = await req(env, 'POST', `/api/jobs/${jobId}/apply`,
    { token: qualified.token, body: { note: 'I can do it' } });
  assert.equal(applied.status, 201);

  const apps = await req(env, 'GET', `/api/admin/jobs/${jobId}/applications`,
    { token: admin.token });
  assert.equal(apps.json.items.length, 1);
  assert.equal(apps.json.items[0].instructor_id, qualified.id);
  assert.equal(apps.json.items[0].phone, '555-0111');

  const assign = await req(env, 'POST', `/api/admin/jobs/${jobId}/assign`, {
    token: admin.token, body: { instructor_id: qualified.id },
  });
  assert.equal(assign.status, 200);
  assert.equal(assign.json.item.status, 'filled');
  assert.equal(assign.json.item.assigned_instructor_id, qualified.id);

  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'job-yes@example.com'
    && /assigned/i.test(e.subject)));

  // Filled job no longer open to the other instructor.
  const jobsForOther = await req(env, 'GET', '/api/jobs', { token: unqualified.token });
  assert.ok(!jobsForOther.json.items.some((j) => j.id === jobId));
  const jobsForAssigned = await req(env, 'GET', '/api/jobs', { token: qualified.token });
  assert.ok(jobsForAssigned.json.items.some((j) => j.id === jobId));
});

test('directory visibility: global + per-instructor flags', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const instA = await makeInstructor(env, admin.token, 'dir-a@example.com');
  const instB = await makeInstructor(env, admin.token, 'dir-b@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await qualifyInstructor(env, admin.token, instB, cpr);

  // Default: global off -> 403.
  let dir = await req(env, 'GET', '/api/directory', { token: instA.token });
  assert.equal(dir.status, 403);

  // Global on but per-instructor flag off -> still 403.
  await req(env, 'PATCH', '/api/admin/settings',
    { token: admin.token, body: { instructors_can_see_directory: true } });
  dir = await req(env, 'GET', '/api/directory', { token: instA.token });
  assert.equal(dir.status, 403);

  // Both on -> list with phone/org, excluding self, including admin.
  await req(env, 'PATCH', `/api/admin/instructors/${instA.id}`,
    { token: admin.token, body: { can_see_directory: true } });
  dir = await req(env, 'GET', '/api/directory', { token: instA.token });
  assert.equal(dir.status, 200, JSON.stringify(dir.json));
  const entryB = dir.json.items.find((i) => i.id === instB.id);
  assert.ok(entryB);
  assert.equal(entryB.phone, '555-0111');
  assert.deepEqual(entryB.qualifications, [{ type_name: 'CPR/AED', organization: 'AHA' }]);
  assert.ok(!dir.json.items.some((i) => i.id === instA.id));
  const entryAdmin = dir.json.items.find((i) => i.id === admin.user.id);
  assert.ok(entryAdmin, 'admin appears in directory as instructor');
  assert.equal(entryAdmin.phone, '555-0100');

  const settings = await req(env, 'GET', '/api/admin/settings', { token: admin.token });
  assert.equal(settings.json.instructors_can_see_directory, true);
});

test('proof download is admin-only and returns file bytes', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'proof@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  const sub = await req(env, 'POST', '/api/my/qualifications', {
    token: inst.token, form: proofForm(cpr, { content: '%PDF-proof-bytes' }),
  });
  const qualId = sub.json.item.id;

  const asInstructor = await req(env, 'GET', `/api/admin/qualifications/${qualId}/proof`,
    { token: inst.token });
  assert.equal(asInstructor.status, 403);

  const asAdmin = await req(env, 'GET', `/api/admin/qualifications/${qualId}/proof`,
    { token: admin.token });
  assert.equal(asAdmin.status, 200);
  assert.equal(asAdmin.text, '%PDF-proof-bytes');
  assert.match(asAdmin.headers.get('content-type'), /application\/pdf/);
  assert.match(asAdmin.headers.get('content-disposition'), /card\.pdf/);
});

test('admin is instructor-capable: issues certs w/o qualification or tokens, own class + join routing, own vs all scoping', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'other-inst@example.com');
  const bls = await typeId(env, 'BLS');

  // Admin has no qualification and 0 tokens, still issues; credited to admin.
  const issued = await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: {
      new_student: { name: 'Admin Stu', email: 'adminstu@example.com' },
      certificate_type_id: bls, organization: 'AHA',
    },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  assert.equal(issued.json.item.instructor_id, admin.user.id);
  assert.equal(issued.json.item.instructor_name, 'Abe Admin');
  const myTokens = await req(env, 'GET', '/api/my/tokens', { token: admin.token });
  assert.equal(myTokens.status, 200);
  assert.equal(myTokens.json.balance, 0);

  // Instructor creates a student + cert; admin "all" sees it, "mine" does not.
  await qualifyInstructor(env, admin.token, inst, bls);
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'Inst Stu', email: 'inststu@example.com' }, certificate_type_id: bls },
  });

  const allStudents = await req(env, 'GET', '/api/students', { token: admin.token });
  assert.equal(allStudents.json.items.length, 2);
  const myStudents = await req(env, 'GET', '/api/students?scope=mine', { token: admin.token });
  assert.equal(myStudents.json.items.length, 1);
  assert.equal(myStudents.json.items[0].email, 'adminstu@example.com');
  assert.equal(myStudents.json.items[0].instructor_id, admin.user.id);

  const allCerts = await req(env, 'GET', '/api/certificates', { token: admin.token });
  assert.equal(allCerts.json.items.length, 2);
  const myCerts = await req(env, 'GET', '/api/certificates?scope=mine', { token: admin.token });
  assert.equal(myCerts.json.items.length, 1);
  assert.equal(myCerts.json.items[0].instructor_id, admin.user.id);

  // Admin creates a public class: under his name, joins routed to him.
  const cls = await req(env, 'POST', '/api/classes', {
    token: admin.token,
    body: {
      title: 'Admin BLS Class', certificate_type_id: bls,
      starts_at: `${futureDate(5)}T10:00:00Z`, capacity: 5, visibility: 'public',
    },
  });
  assert.equal(cls.status, 201);
  assert.equal(cls.json.item.owner_instructor_id, admin.user.id);
  assert.equal(cls.json.item.owner_name, 'Abe Admin');

  const pub = await req(env, 'GET', '/api/public/classes');
  assert.ok(pub.json.items.some((c) => c.id === cls.json.item.id
    && c.owner_name === 'Abe Admin'));

  const join = await req(env, 'POST', `/api/public/classes/${cls.json.item.id}/join`,
    { body: { name: 'Joiner', email: 'ajoin@example.com' } });
  assert.equal(join.status, 201);
  const enrollments = await req(env, 'GET',
    `/api/classes/${cls.json.item.id}/enrollments`, { token: admin.token });
  assert.equal(enrollments.json.items.length, 1);
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'abe@example.com'
    && /join/i.test(e.subject)), 'join notification routed to admin');

  // Admin own classes vs all.
  await req(env, 'POST', '/api/classes', {
    token: inst.token,
    body: { title: 'Inst Class', starts_at: `${futureDate(6)}T10:00:00Z`, visibility: 'public' },
  });
  const allClasses = await req(env, 'GET', '/api/classes', { token: admin.token });
  assert.equal(allClasses.json.items.length, 2);
  const myClasses = await req(env, 'GET', '/api/classes?scope=mine', { token: admin.token });
  assert.equal(myClasses.json.items.length, 1);
  assert.equal(myClasses.json.items[0].title, 'Admin BLS Class');

  // Admin can submit own qualification and apply for a job.
  const sub = await req(env, 'POST', '/api/my/qualifications', {
    token: admin.token, form: proofForm(bls),
  });
  assert.equal(sub.status, 201);
  const job = await req(env, 'POST', '/api/admin/jobs', {
    token: admin.token, body: { title: 'Cover needed', certificate_type_id: bls },
  });
  const apply = await req(env, 'POST', `/api/jobs/${job.json.item.id}/apply`,
    { token: admin.token, body: {} });
  assert.equal(apply.status, 201);

  // Admin cannot be suspended.
  const suspendAdmin = await req(env, 'POST',
    `/api/admin/instructors/${admin.user.id}/suspend`,
    { token: admin.token, body: {} });
  assert.equal(suspendAdmin.status, 400);
});

test('students, notes, scoping between instructors', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const instA = await makeInstructor(env, admin.token, 'scope-a@example.com');
  const instB = await makeInstructor(env, admin.token, 'scope-b@example.com');

  const created = await req(env, 'POST', '/api/students', {
    token: instA.token,
    body: { name: 'Scoped Stu', email: 'scoped@example.com', phone: '555-9' },
  });
  assert.equal(created.status, 201);
  const studentId = created.json.item.id;
  assert.equal(created.json.item.instructor_id, instA.id);

  const note = await req(env, 'POST', `/api/students/${studentId}/notes`, {
    token: instA.token, body: { body: 'Did great in class' },
  });
  assert.equal(note.status, 201);

  const detail = await req(env, 'GET', `/api/students/${studentId}`, { token: instA.token });
  assert.equal(detail.json.notes.length, 1);
  assert.equal(detail.json.notes[0].body, 'Did great in class');
  assert.ok(Array.isArray(detail.json.certificates));
  assert.ok(Array.isArray(detail.json.classes));

  const otherDetail = await req(env, 'GET', `/api/students/${studentId}`,
    { token: instB.token });
  assert.equal(otherDetail.status, 404);
  const otherList = await req(env, 'GET', '/api/students', { token: instB.token });
  assert.equal(otherList.json.items.length, 0);
  const adminDetail = await req(env, 'GET', `/api/students/${studentId}`,
    { token: admin.token });
  assert.equal(adminDetail.status, 200);
});

test('certificate filters, dashboard, types admin CRUD, change password, logout', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const cpr = await typeId(env, 'CPR-AED');

  // Expiring within 30 days: issue 23 months + ~20 days ago via issue_date.
  const soonIssue = new Date(Date.now() - (24 * 30 - 10) * 86400000);
  const issueStr = soonIssue.toISOString().slice(0, 10);
  await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: {
      new_student: { name: 'Soon', email: 'soon@example.com' },
      certificate_type_id: cpr, issue_date: issueStr,
    },
  });
  await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: {
      new_student: { name: 'Old', email: 'old@example.com' },
      certificate_type_id: cpr, issue_date: '2020-01-01',
    },
  });

  const expiring = await req(env, 'GET', '/api/certificates?filter=expiring30',
    { token: admin.token });
  assert.equal(expiring.json.items.length, 1);
  assert.equal(expiring.json.items[0].student_email, 'soon@example.com');
  const expired = await req(env, 'GET', '/api/certificates?filter=expired',
    { token: admin.token });
  assert.equal(expired.json.items.length, 1);
  assert.equal(expired.json.items[0].status, 'expired');

  const dash = await req(env, 'GET', '/api/admin/dashboard', { token: admin.token });
  assert.equal(dash.json.counts.certificates, 2);
  assert.equal(dash.json.counts.expired, 1);
  assert.equal(dash.json.counts.students, 2);
  assert.ok(dash.json.counts.queued_emails >= 2);

  // Types: create, hide, public list excludes inactive, admin ?all=1 includes.
  const newType = await req(env, 'POST', '/api/admin/certificate-types', {
    token: admin.token,
    body: { name: 'Pediatric CPR', code: 'PED-CPR', validity_months: 12 },
  });
  assert.equal(newType.status, 201);
  await req(env, 'PATCH', `/api/admin/certificate-types/${newType.json.item.id}`, {
    token: admin.token, body: { active: false },
  });
  const pubTypes = await req(env, 'GET', '/api/certificate-types');
  assert.ok(!pubTypes.json.items.some((t) => t.code === 'PED-CPR'));
  const allTypes = await req(env, 'GET', '/api/certificate-types?all=1',
    { token: admin.token });
  assert.ok(allTypes.json.items.some((t) => t.code === 'PED-CPR' && t.active === false));

  // Change password + logout invalidates session.
  const change = await req(env, 'POST', '/api/auth/change-password', {
    token: admin.token,
    body: { current_password: 'adminpass1', new_password: 'newadminpass1' },
  });
  assert.equal(change.status, 200);
  const relogin = await req(env, 'POST', '/api/auth/login',
    { body: { email: 'abe@example.com', password: 'newadminpass1' } });
  assert.equal(relogin.status, 200);
  const logout = await req(env, 'POST', '/api/auth/logout', { token: relogin.json.token });
  assert.deepEqual(logout.json, { ok: true });
  const meAfter = await req(env, 'GET', '/api/auth/me', { token: relogin.json.token });
  assert.equal(meAfter.status, 401);
});

test('email process: skipped without Resend key, sends with key (mocked fetch)', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: { new_student: { name: 'Mail', email: 'mail@example.com' }, certificate_type_id: cpr },
  });

  const skipped = await req(env, 'POST', '/api/admin/emails/process',
    { token: admin.token, body: {} });
  assert.equal(skipped.json.sent, 0);
  assert.ok(skipped.json.skipped >= 1);

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: 're_123' }), { status: 200 });
  };
  try {
    env.RESEND_API_KEY = 're_test_key';
    const processed = await req(env, 'POST', '/api/admin/emails/process',
      { token: admin.token, body: {} });
    assert.equal(processed.json.sent, 1);
    assert.equal(processed.json.failed, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    const sentBody = JSON.parse(calls[0].init.body);
    assert.deepEqual(sentBody.to, ['mail@example.com']);
    assert.match(sentBody.from, /portal@firstlifesavers\.com/);
  } finally {
    globalThis.fetch = originalFetch;
    delete env.RESEND_API_KEY;
  }
  const sent = await req(env, 'GET', '/api/admin/emails?status=sent',
    { token: admin.token });
  assert.equal(sent.json.items.length, 1);
  assert.equal(sent.json.items[0].provider, 'resend');
  assert.ok(sent.json.items[0].sent_at);
});

test('admin creates instructor with temp password; validation errors are {error}', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const created = await req(env, 'POST', '/api/admin/instructors', {
    token: admin.token,
    body: { name: 'Temp Inst', email: 'temp@example.com', phone: '555-7', gender: 'female' },
  });
  assert.equal(created.status, 201);
  assert.ok(created.json.temp_password);
  assert.equal(created.json.item.status, 'active');
  const login = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'temp@example.com', password: created.json.temp_password },
  });
  assert.equal(login.status, 200);

  const invalid = await req(env, 'POST', '/api/students', {
    token: admin.token, body: { name: 'No Email' },
  });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.json.error);

  const badEmail = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'Bad', email: 'not-an-email', password: 'password1', gender: 'male' },
  });
  assert.equal(badEmail.status, 400);
});

// ------------------------------------------------------------- instructor chat

import { createRequire } from 'node:module';
const { renderChatBody, containsAllMention, renderComposerHighlights } =
  createRequire(import.meta.url)('../docs/chat-text.js');

async function makeStudentAccount(env, adminToken) {
  // Instructor issues a cert to a student, student claims account.
  const inst = await makeInstructor(env, adminToken, `chat-teacher-${Date.now()}@example.com`);
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: adminToken, body: { certificate_mode: 'free' } });
  const cpr = await typeId(env, 'CPR-AED');
  await qualifyInstructor(env, adminToken, inst, cpr);
  const email = `chat-student-${Date.now()}@example.com`;
  const cert = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'Chat Student', email }, certificate_type_id: cpr },
  });
  assert.equal(cert.status, 201, JSON.stringify(cert.json));
  await req(env, 'POST', '/api/auth/student-claim-request', { body: { email } });
  const claimEmail = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = ? AND subject LIKE '%Claim%'",
  ).get(email);
  assert.ok(claimEmail, 'claim email queued');
  const tokenMatch = String(claimEmail.body).match(/token=([A-Za-z0-9_-]+)/);
  assert.ok(tokenMatch, 'claim token in email');
  const claim = await req(env, 'POST', '/api/auth/student-claim', {
    body: { token: tokenMatch[1], password: 'studentpass1' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  return { token: claim.json.token, user: claim.json.user };
}

test('chat: students and pending instructors blocked, approved can post/list', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'chat1@example.com');
  const pending = await makeInstructor(env, admin.token, 'chat-pending@example.com',
    { approve: false });
  assert.equal(pending.login.status, 403);
  const student = await makeStudentAccount(env, admin.token);

  for (const path of ['/api/chat/messages', '/api/chat/members',
                      '/api/chat/notifications', '/api/chat/unread-count']) {
    const r = await req(env, 'GET', path, { token: student.token });
    assert.equal(r.status, 403, `${path} student blocked`);
  }
  const studentPost = await req(env, 'POST', '/api/chat/messages',
    { token: student.token, body: { body: 'hi' } });
  assert.equal(studentPost.status, 403);
  const anon = await req(env, 'GET', '/api/chat/messages');
  assert.equal(anon.status, 401);

  const post = await req(env, 'POST', '/api/chat/messages',
    { token: inst.token, body: { body: 'Hello instructors!' } });
  assert.equal(post.status, 201, JSON.stringify(post.json));
  assert.equal(post.json.item.body, 'Hello instructors!');
  assert.ok(post.json.item.author.handle, 'author has a handle');

  const list = await req(env, 'GET', '/api/chat/messages', { token: admin.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  assert.ok(list.json.me_handle, 'me_handle present');

  const members = await req(env, 'GET', '/api/chat/members', { token: inst.token });
  assert.ok(members.json.items.some((m) => m.role === 'admin' && m.handle));
  assert.ok(members.json.items.every((m) => m.handle !== 'all'));

  const empty = await req(env, 'POST', '/api/chat/messages',
    { token: inst.token, body: { body: '   ' } });
  assert.equal(empty.status, 400);
  const tooLong = await req(env, 'POST', '/api/chat/messages',
    { token: inst.token, body: { body: 'x'.repeat(2001) } });
  assert.equal(tooLong.status, 400);
});

test('chat: reply, edit own only, delete own, admin deletes any', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'chat-a@example.com');
  const b = await makeInstructor(env, admin.token, 'chat-b@example.com');

  const first = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, body: { body: 'First message' } });
  const firstId = first.json.item.id;

  const reply = await req(env, 'POST', '/api/chat/messages',
    { token: b.token, body: { body: 'Replying here', parent_id: firstId } });
  assert.equal(reply.status, 201);
  assert.equal(reply.json.item.parent.id, firstId);
  assert.equal(reply.json.item.parent.body, 'First message');

  const editOther = await req(env, 'PATCH', `/api/chat/messages/${firstId}`,
    { token: b.token, body: { body: 'hijack' } });
  assert.equal(editOther.status, 403);
  const editOwn = await req(env, 'PATCH', `/api/chat/messages/${firstId}`,
    { token: a.token, body: { body: 'First message (fixed)' } });
  assert.equal(editOwn.status, 200);
  assert.equal(editOwn.json.item.body, 'First message (fixed)');
  assert.ok(editOwn.json.item.edited_at);

  const deleteOther = await req(env, 'DELETE', `/api/chat/messages/${firstId}`,
    { token: b.token });
  assert.equal(deleteOther.status, 403);

  // Admin deletes someone else's message; placeholder keeps reply context.
  const adminDelete = await req(env, 'DELETE', `/api/chat/messages/${firstId}`,
    { token: admin.token });
  assert.equal(adminDelete.status, 200);
  assert.equal(adminDelete.json.item.deleted, true);
  assert.equal(adminDelete.json.item.body, null);

  const list = await req(env, 'GET', '/api/chat/messages', { token: a.token });
  const replyListed = list.json.items.find((m) => m.id === reply.json.item.id);
  assert.equal(replyListed.parent.deleted, true);
  assert.equal(replyListed.parent.body, null);

  // Delete own.
  const ownDelete = await req(env, 'DELETE',
    `/api/chat/messages/${reply.json.item.id}`, { token: b.token });
  assert.equal(ownDelete.status, 200);
  assert.equal(ownDelete.json.item.deleted, true);
});

test('chat: reactions toggle with counts and mine flag', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'react-a@example.com');
  const b = await makeInstructor(env, admin.token, 'react-b@example.com');
  const msg = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, body: { body: 'React to me' } });
  const id = msg.json.item.id;

  const bad = await req(env, 'POST', `/api/chat/messages/${id}/reactions`,
    { token: b.token, body: { emoji: '💩' } });
  assert.equal(bad.status, 400);

  let r = await req(env, 'POST', `/api/chat/messages/${id}/reactions`,
    { token: b.token, body: { emoji: '👍' } });
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.item.reactions.map((x) => [x.emoji, x.count, x.mine]),
    [['👍', 1, true]]);

  r = await req(env, 'POST', `/api/chat/messages/${id}/reactions`,
    { token: admin.token, body: { emoji: '👍' } });
  assert.equal(r.json.item.reactions[0].count, 2);
  assert.equal(r.json.item.reactions[0].names.length, 2);

  // Toggle off.
  r = await req(env, 'POST', `/api/chat/messages/${id}/reactions`,
    { token: b.token, body: { emoji: '👍' } });
  assert.equal(r.json.item.reactions[0].count, 1);
  assert.equal(r.json.item.reactions[0].mine, false);
});

test('chat: mentions, @all, notifications, no self-notification, mark read', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'mention-a@example.com');
  const b = await makeInstructor(env, admin.token, 'mention-b@example.com');
  const members = await req(env, 'GET', '/api/chat/members', { token: a.token });
  const bMember = members.json.items.find((m) => m.id === b.id);
  const aMember = members.json.items.find((m) => m.id === a.id);

  // A mentions B and themselves; only B is notified.
  const post = await req(env, 'POST', '/api/chat/messages', {
    token: a.token,
    body: { body: `Hi @${bMember.handle} and @${aMember.handle}, see https://example.com/x` },
  });
  assert.equal(post.status, 201);
  assert.deepEqual(
    post.json.item.mentions.map((m) => m.user_id).sort(),
    [a.id, b.id].sort());
  assert.equal(post.json.item.mention_all, false);

  let notes = await req(env, 'GET', '/api/chat/notifications', { token: b.token });
  assert.equal(notes.json.unread_count, 1);
  assert.equal(notes.json.items[0].type, 'mention');
  assert.equal(notes.json.items[0].message_id, post.json.item.id);
  notes = await req(env, 'GET', '/api/chat/notifications', { token: a.token });
  assert.equal(notes.json.unread_count, 0, 'no self-notification');

  // Unknown handle: no mention, no notification.
  const unknown = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, body: { body: 'Hi @nobody-here' } });
  assert.deepEqual(unknown.json.item.mentions, []);

  // @all notifies everyone else (admin + B), not the author.
  const allPost = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, body: { body: '@all class tomorrow at 9' } });
  assert.equal(allPost.json.item.mention_all, true);
  notes = await req(env, 'GET', '/api/chat/notifications', { token: b.token });
  assert.equal(notes.json.unread_count, 2);
  assert.equal(notes.json.items[0].type, 'all');
  const adminNotes = await req(env, 'GET', '/api/chat/notifications',
    { token: admin.token });
  assert.equal(adminNotes.json.unread_count, 1);
  assert.equal(adminNotes.json.items[0].type, 'all');
  const count = await req(env, 'GET', '/api/chat/unread-count', { token: a.token });
  assert.equal(count.json.unread_count, 0);

  // Mark one read, then all read.
  const firstNoteId = notes.json.items[1].id;
  let read = await req(env, 'POST', '/api/chat/notifications/read',
    { token: b.token, body: { ids: [firstNoteId] } });
  assert.equal(read.json.unread_count, 1);
  read = await req(env, 'POST', '/api/chat/notifications/read',
    { token: b.token, body: { all: true } });
  assert.equal(read.json.unread_count, 0);

  // Editing to add a mention notifies the newly mentioned person.
  const plain = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, body: { body: 'plain message' } });
  await req(env, 'PATCH', `/api/chat/messages/${plain.json.item.id}`, {
    token: a.token, body: { body: `plain message @${bMember.handle}` },
  });
  notes = await req(env, 'GET', '/api/chat/notifications', { token: b.token });
  assert.equal(notes.json.unread_count, 1);
  assert.equal(notes.json.items[0].type, 'mention');
});

test('chat: admin announcements notify all instructors; non-admin blocked', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'announce-a@example.com');
  const b = await makeInstructor(env, admin.token, 'announce-b@example.com');

  const blocked = await req(env, 'POST', '/api/chat/messages', {
    token: a.token, body: { body: 'fake announcement', announcement: true },
  });
  assert.equal(blocked.status, 403);

  const ann = await req(env, 'POST', '/api/chat/messages', {
    token: admin.token,
    body: { body: 'Office closed Friday', announcement: true },
  });
  assert.equal(ann.status, 201);
  assert.equal(ann.json.item.is_announcement, true);

  for (const inst of [a, b]) {
    const notes = await req(env, 'GET', '/api/chat/notifications',
      { token: inst.token });
    assert.equal(notes.json.unread_count, 1);
    assert.equal(notes.json.items[0].type, 'announcement');
  }
  const adminNotes = await req(env, 'GET', '/api/chat/notifications',
    { token: admin.token });
  assert.equal(adminNotes.json.unread_count, 0, 'admin not notified of own announcement');

  const list = await req(env, 'GET', '/api/chat/messages', { token: a.token });
  assert.equal(list.json.pinned_announcement.id, ann.json.item.id);
  assert.equal(list.json.pinned_announcement.body, 'Office closed Friday');
});

test('chat text rendering: links colored, mentions colored, mine highlighted, XSS escaped', () => {
  const mentions = [
    { handle: 'abe-admin', name: 'Abe Admin', user_id: 1 },
    { handle: 'inst-b', name: 'Inst B', user_id: 2 },
  ];
  const html = renderChatBody(
    'Hi @inst-b and @abe-admin @all see https://example.com/a?x=1&y=2, then <script>alert(1)</script> javascript:alert(2)',
    mentions, 'abe-admin');
  assert.match(html, /class="mention"[^>]*>@inst-b</);
  assert.match(html, /class="mention mention-me"[^>]*>@abe-admin</);
  assert.match(html, /class="mention mention-all">@all</);
  assert.match(html,
    /<a class="chat-link" href="https:\/\/example\.com\/a\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);

  const unknown = renderChatBody('Hi @stranger', mentions, 'abe-admin');
  assert.doesNotMatch(unknown, /class="mention/);
  assert.match(unknown, /@stranger/);

  const quoted = renderChatBody('"><img src=x onerror=alert(1)>', [], null);
  assert.doesNotMatch(quoted, /<img/);
});

test('chat composer: mention highlight tokens + @all detection + confirm UI', () => {
  const members = [{ handle: 'yaakov-cohen' }, { handle: 'abe-admin' }];
  // Valid instructor mention highlighted; @all in its own amber class;
  // unknown / partially-deleted handles stay plain; text is escaped.
  const html = renderComposerHighlights(
    'Hi @yaakov-cohen and @all, not @stranger or @yaakov-cohe <b>x</b>',
    members);
  assert.match(html,
    /<span class="composer-mention">@yaakov-cohen<\/span>/);
  assert.match(html,
    /<span class="composer-mention composer-mention-all">@all<\/span>/);
  assert.doesNotMatch(html, /composer-mention[^>]*>@stranger/);
  assert.doesNotMatch(html, /composer-mention[^>]*>@yaakov-cohe</);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  // Email-like text is not a mention; trailing newline keeps a
  // following character so the backdrop stays the same height.
  assert.doesNotMatch(
    renderComposerHighlights('mail a@yaakov-cohen', members),
    /composer-mention/);
  assert.ok(renderComposerHighlights('line\n', members).endsWith('\n '));

  // @all confirmation triggers only on a real @all token.
  for (const yes of ['@all', 'hi @all!', '(@all)', 'line\n@all please',
    '@ALL heads up']) {
    assert.equal(containsAllMention(yes), true, yes);
  }
  for (const no of ['a@all', 'mail me at x@all.com', '@allison',
    '@all-hands', '@@all', 'no mention', '@yaakov-cohen']) {
    assert.equal(containsAllMention(no), false, no);
  }

  // UI wiring: backdrop overlay, confirm dialog (Continue/Edit),
  // amber @all dropdown row, compact mobile composer controls.
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  for (const marker of [
    'chat-input-wrap', 'chat-input-backdrop', 'enhanceChatMentionInput',
    'renderComposerHighlights', 'containsAllMention(text)',
    'confirmAllMention', 'chat-all-confirm', 'Notify all instructors?',
    'will notify ', 'all instructors. Continue or edit?',
    'id="chat-all-edit"', 'id="chat-all-continue"',
    'chat-mention-choice-all', 'Notify everyone',
    'chat-announce-label', 'chat-image-label', 'chat-send-label',
  ]) {
    assert.ok(appJs.includes(marker), `app.js missing ${marker}`);
  }
  const css = readFileSync(new URL('../docs/styles.css', import.meta.url), 'utf8');
  for (const marker of [
    '.chat-input-backdrop', '.composer-mention-all',
    '.chat-mention-choice-all', '.chat-confirm-backdrop',
    '.chat-announce-label { display: none; }',
    '.chat-image-label { display: none; }',
  ]) {
    assert.ok(css.includes(marker), `styles.css missing ${marker}`);
  }
});

// ------------------------------------------- admins, gender, organizations

test('admin cannot suspend self; promote/demote with last-admin guards', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'second@example.com');

  const selfSuspend = await req(env, 'POST',
    `/api/admin/instructors/${admin.user.id}/suspend`,
    { token: admin.token, body: {} });
  assert.equal(selfSuspend.status, 400);
  assert.match(selfSuspend.json.error, /suspend yourself/i);

  const selfPatch = await req(env, 'PATCH',
    `/api/admin/instructors/${admin.user.id}`,
    { token: admin.token, body: { status: 'suspended' } });
  assert.equal(selfPatch.status, 400);

  const selfDemote = await req(env, 'POST',
    `/api/admin/instructors/${admin.user.id}/demote`,
    { token: admin.token, body: {} });
  assert.equal(selfDemote.status, 400);

  // Instructor cannot promote anyone.
  const forbidden = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/promote`,
    { token: inst.token, body: {} });
  assert.equal(forbidden.status, 403);

  const promoted = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/promote`,
    { token: admin.token, body: {} });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.json));
  assert.equal(promoted.json.item.role, 'admin');
  assert.equal(promoted.json.item.certificate_mode, 'free');

  // The new admin has admin powers and still cannot suspend themselves.
  const listAsNewAdmin = await req(env, 'GET', '/api/admin/instructors',
    { token: inst.token });
  assert.equal(listAsNewAdmin.status, 200);
  const newAdminSelfSuspend = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/suspend`,
    { token: inst.token, body: {} });
  assert.equal(newAdminSelfSuspend.status, 400);
  // Admins cannot be suspended at all (demote first).
  const suspendAdmin = await req(env, 'POST',
    `/api/admin/instructors/${admin.user.id}/suspend`,
    { token: inst.token, body: {} });
  assert.equal(suspendAdmin.status, 400);

  const demoted = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/demote`,
    { token: admin.token, body: {} });
  assert.equal(demoted.status, 200);
  assert.equal(demoted.json.item.role, 'instructor');
  const listAfterDemote = await req(env, 'GET', '/api/admin/instructors',
    { token: inst.token });
  assert.equal(listAfterDemote.status, 403);
});

test('gender required on signup, saved, editable in profile and by admin', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);

  const noGender = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'No Gender', email: 'nog@example.com', password: 'password1' },
  });
  assert.equal(noGender.status, 400);
  assert.match(noGender.json.error, /gender/i);

  const badGender = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'Bad', email: 'badg@example.com', password: 'password1', gender: 'x' },
  });
  assert.equal(badGender.status, 400);

  const inst = await makeInstructor(env, admin.token, 'gender@example.com');
  const list = await req(env, 'GET', '/api/admin/instructors',
    { token: admin.token });
  const found = list.json.items.find((i) => i.id === inst.id);
  assert.equal(found.gender, 'male');

  const profile = await req(env, 'PATCH', '/api/auth/profile', {
    token: inst.token, body: { gender: 'female', phone: '555-2222' },
  });
  assert.equal(profile.status, 200, JSON.stringify(profile.json));
  assert.equal(profile.json.user.gender, 'female');

  const adminEdit = await req(env, 'PATCH',
    `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { gender: 'male' } });
  assert.equal(adminEdit.status, 200);
  assert.equal(adminEdit.json.item.gender, 'male');

  // Admin (existing account, no gender yet) can set it in profile.
  const adminProfile = await req(env, 'PATCH', '/api/auth/profile', {
    token: admin.token, body: { gender: 'male' },
  });
  assert.equal(adminProfile.status, 200);
  assert.equal(adminProfile.json.user.gender, 'male');
});

test('organizations: seeded mapping, CRUD, qualification combo validation', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'orgs@example.com');
  const bls = await typeId(env, 'BLS');
  const firstAid = await typeId(env, 'FIRST-AID');
  const cpr = await typeId(env, 'CPR-AED');

  const orgs = await req(env, 'GET', '/api/organizations?all=1',
    { token: admin.token });
  assert.equal(orgs.status, 200);
  const aha = orgs.json.items.find((o) => o.short_name === 'AHA');
  const rc = orgs.json.items.find((o) => o.name === 'Red Cross');
  assert.ok(aha && rc, 'seeded organizations');
  assert.ok(aha.certificate_type_ids.includes(bls));
  assert.ok(aha.certificate_type_ids.includes(cpr));
  assert.ok(!aha.certificate_type_ids.includes(firstAid));
  assert.ok(rc.certificate_type_ids.includes(firstAid));

  // Abe's example: BLS under AHA and First Aid under Red Cross.
  const q1 = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: { instructor_id: inst.id, certificate_type_id: bls, organization_id: aha.id },
  });
  assert.equal(q1.status, 201, JSON.stringify(q1.json));
  assert.equal(q1.json.item.organization, 'AHA');
  const q2 = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: { instructor_id: inst.id, certificate_type_id: firstAid, organization_id: rc.id },
  });
  assert.equal(q2.status, 201, JSON.stringify(q2.json));
  assert.equal(q2.json.item.organization, 'Red Cross');

  // Invalid combination rejected: First Aid under AHA.
  const bad = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: { instructor_id: inst.id, certificate_type_id: firstAid, organization_id: aha.id },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /cannot give/i);

  // Instructor submitting with proof is validated the same way.
  const badForm = new FormData();
  badForm.set('certificate_type_id', String(firstAid));
  badForm.set('organization_id', String(aha.id));
  badForm.set('proof', new File(['%PDF-fake'], 'card.pdf', { type: 'application/pdf' }));
  const badSubmit = await req(env, 'POST', '/api/my/qualifications',
    { token: inst.token, formData: badForm });
  assert.equal(badSubmit.status, 400);

  // Legacy free-text organization still works (registered automatically).
  const legacy = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: { instructor_id: inst.id, certificate_type_id: cpr, organization: 'Some Institute' },
  });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.json));

  // Admin adds an organization and sets its certificates.
  const created = await req(env, 'POST', '/api/admin/organizations', {
    token: admin.token,
    body: { name: 'National Safety Council', short_name: 'NSC' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const mapped = await req(env, 'PATCH',
    `/api/admin/organizations/${created.json.item.id}`, {
      token: admin.token, body: { certificate_type_ids: [firstAid] },
    });
  assert.equal(mapped.status, 200);
  assert.deepEqual(mapped.json.item.certificate_type_ids, [firstAid]);

  const q3 = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: {
      instructor_id: inst.id, certificate_type_id: firstAid,
      organization_id: created.json.item.id,
    },
  });
  assert.equal(q3.status, 201);
  assert.equal(q3.json.item.organization, 'NSC');

  // Deactivated organization cannot be used; instructors cannot manage orgs.
  await req(env, 'PATCH', `/api/admin/organizations/${created.json.item.id}`,
    { token: admin.token, body: { active: false } });
  const inactive = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: {
      instructor_id: inst.id, certificate_type_id: firstAid,
      organization_id: created.json.item.id,
    },
  });
  assert.equal(inactive.status, 400);
  const forbidden = await req(env, 'POST', '/api/admin/organizations', {
    token: inst.token, body: { name: 'Nope' },
  });
  assert.equal(forbidden.status, 403);
  const dropdown = await req(env, 'GET', '/api/organizations',
    { token: inst.token });
  assert.equal(dropdown.status, 200);
  assert.ok(!dropdown.json.items.some((o) => o.name === 'National Safety Council'),
    'inactive org hidden from dropdown data');
});

test('public instructors page: publish toggle, approved only, phone hidden by default', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'public@example.com');
  const pending = await makeInstructor(env, admin.token, 'pending2@example.com',
    { approve: false });
  const cpr = await typeId(env, 'CPR-AED');
  await qualifyInstructor(env, admin.token, inst, cpr);

  let pub = await req(env, 'GET', '/api/public/instructors');
  assert.equal(pub.status, 200);
  assert.equal(pub.json.published, false);
  assert.equal(pub.json.items.length, 0);

  await req(env, 'PATCH', '/api/admin/settings', {
    token: admin.token, body: { public_instructors_published: true },
  });
  pub = await req(env, 'GET', '/api/public/instructors');
  assert.equal(pub.json.published, true);
  const names = pub.json.items.map((i) => i.name);
  assert.ok(names.some((n) => n.includes('public@example.com')));
  assert.ok(!names.some((n) => n.includes('pending2@example.com')),
    'pending instructor not public');
  const shown = pub.json.items.find((i) => i.name.includes('public@example.com'));
  assert.equal(shown.gender, 'male');
  assert.ok(shown.qualifications.some((q) => q.type_name.includes('CPR')));
  assert.equal(shown.phone, undefined, 'phone hidden by default');
  assert.equal(shown.email, undefined, 'email never public');

  // Per-instructor hide.
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`, {
    token: admin.token, body: { show_on_public_page: false },
  });
  pub = await req(env, 'GET', '/api/public/instructors');
  assert.ok(!pub.json.items.some((i) => i.name.includes('public@example.com')));

  // Phone only when admin enables it.
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`, {
    token: admin.token, body: { show_on_public_page: true },
  });
  await req(env, 'PATCH', '/api/admin/settings', {
    token: admin.token, body: { public_instructors_show_phone: true },
  });
  pub = await req(env, 'GET', '/api/public/instructors');
  const withPhone = pub.json.items.find((i) => i.name.includes('public@example.com'));
  assert.equal(withPhone.phone, '555-0111');

  // Unpublish hides everything again.
  await req(env, 'PATCH', '/api/admin/settings', {
    token: admin.token, body: { public_instructors_published: false },
  });
  pub = await req(env, 'GET', '/api/public/instructors');
  assert.equal(pub.json.published, false);
  assert.equal(pub.json.items.length, 0);
});

// ---------------------------------------------------------- profile pictures

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const PNG_BYTES = new Uint8Array(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);

function pictureForm({ filename = 'me.jpg', type = 'image/jpeg',
  bytes = JPEG_BYTES, privacy } = {}) {
  const form = new FormData();
  form.set('picture', new File([bytes], filename, { type }));
  if (privacy) form.set('privacy', privacy);
  return form;
}

test('profile picture: upload, validation, replace, remove', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'pic@example.com');

  // Default privacy is instructors-only.
  const up = await req(env, 'POST', '/api/auth/profile-picture',
    { token: inst.token, form: pictureForm() });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.user.has_avatar, true);
  assert.equal(up.json.user.avatar_privacy, 'instructors');

  const got = await req(env, 'GET', `/api/users/${inst.id}/avatar`,
    { token: inst.token });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.match(got.headers.get('cache-control'), /must-revalidate/);

  // Wrong type, spoofed content, oversize, bad privacy all rejected.
  const badExt = await req(env, 'POST', '/api/auth/profile-picture',
    { token: inst.token, form: pictureForm({ filename: 'me.gif', type: 'image/gif' }) });
  assert.equal(badExt.status, 400);
  const spoofed = await req(env, 'POST', '/api/auth/profile-picture', {
    token: inst.token,
    form: pictureForm({ filename: 'me.jpg', bytes: new TextEncoder().encode('not an image') }),
  });
  assert.equal(spoofed.status, 400);
  const big = new Uint8Array(2 * 1024 * 1024 + 10);
  big.set([0xff, 0xd8, 0xff]);
  const tooBig = await req(env, 'POST', '/api/auth/profile-picture',
    { token: inst.token, form: pictureForm({ bytes: big }) });
  assert.equal(tooBig.status, 400);
  const badPrivacy = await req(env, 'PATCH', '/api/auth/profile',
    { token: inst.token, body: { avatar_privacy: 'everyone' } });
  assert.equal(badPrivacy.status, 400);

  // Replace with PNG + explicit privacy.
  const replaced = await req(env, 'POST', '/api/auth/profile-picture', {
    token: inst.token,
    form: pictureForm({
      filename: 'me.png', type: 'image/png', bytes: PNG_BYTES, privacy: 'private',
    }),
  });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.user.avatar_privacy, 'private');
  const gotPng = await req(env, 'GET', `/api/users/${inst.id}/avatar`,
    { token: inst.token });
  assert.equal(gotPng.headers.get('content-type'), 'image/png');

  // Remove own picture; privacy preference is kept for next upload.
  const removed = await req(env, 'DELETE', '/api/auth/profile-picture',
    { token: inst.token });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.user.has_avatar, false);
  assert.equal(removed.json.user.avatar_privacy, 'private');
  const gone = await req(env, 'GET', `/api/users/${inst.id}/avatar`,
    { token: inst.token });
  assert.equal(gone.status, 404);

  // Students cannot upload profile pictures.
  const student = await makeStudentAccount(env, admin.token);
  const studentUp = await req(env, 'POST', '/api/auth/profile-picture',
    { token: student.token, form: pictureForm() });
  assert.equal(studentUp.status, 403);
});

test('profile picture privacy matrix: private / instructors / public', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const owner = await makeInstructor(env, admin.token, 'owner@example.com');
  const other = await makeInstructor(env, admin.token, 'other@example.com');
  const student = await makeStudentAccount(env, admin.token);

  // Pending instructor with a (manually inserted) session: treated as public.
  const pending = await makeInstructor(env, admin.token, 'pending@example.com',
    { approve: false });
  const pendingToken = 'pending-test-token';
  const hash = [...new Uint8Array(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(pendingToken)))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  env.DB._db.prepare(
    'INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
  ).run(pending.id, hash, '2999-01-01T00:00:00.000Z', new Date().toISOString());

  const viewers = {
    anonymous: {},
    student: { token: student.token },
    pending: { token: pendingToken },
    instructor: { token: other.token },
    owner: { token: owner.token },
    admin: { token: admin.token },
  };
  const avatar = (viewer) => req(env, 'GET', `/api/users/${owner.id}/avatar`, viewer);

  for (const [privacy, allowed] of [
    ['private', ['owner', 'admin']],
    ['instructors', ['instructor', 'owner', 'admin']],
    // Public but page not published yet: anonymous/student/pending still no.
    ['public', ['instructor', 'owner', 'admin']],
  ]) {
    const up = await req(env, 'POST', '/api/auth/profile-picture',
      { token: owner.token, form: pictureForm({ privacy }) });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    for (const [name, viewer] of Object.entries(viewers)) {
      const res = await avatar(viewer);
      assert.equal(res.status, allowed.includes(name) ? 200 : 404,
        `${privacy} picture viewed by ${name}`);
    }
    // Payload filtering: directory/chat only flag the picture when allowed.
    const members = await req(env, 'GET', '/api/chat/members',
      { token: other.token });
    const ownerMember = members.json.items.find((m) => m.id === owner.id);
    assert.equal(ownerMember.has_avatar, privacy !== 'private',
      `chat member has_avatar for ${privacy}`);
  }

  // Publish the public page: now public picture is visible to everyone,
  // and the public payload carries avatar_url.
  await req(env, 'PATCH', '/api/admin/settings',
    { token: admin.token, body: { public_instructors_published: true } });
  for (const [name, viewer] of Object.entries(viewers)) {
    const res = await avatar(viewer);
    assert.equal(res.status, 200, `published public picture viewed by ${name}`);
  }
  let pub = await req(env, 'GET', '/api/public/instructors');
  let pubOwner = pub.json.items.find((i) => i.name.includes('owner@'));
  assert.ok(pubOwner.avatar_url, 'public avatar_url present');
  assert.match(pubOwner.avatar_url, new RegExp(`^/api/users/${owner.id}/avatar`));

  // Downgrade to instructors-only: public page + anonymous lose it at once.
  await req(env, 'PATCH', '/api/auth/profile',
    { token: owner.token, body: { avatar_privacy: 'instructors' } });
  assert.equal((await avatar(viewers.anonymous)).status, 404);
  pub = await req(env, 'GET', '/api/public/instructors');
  pubOwner = pub.json.items.find((i) => i.name.includes('owner@'));
  assert.equal(pubOwner.avatar_url, null);

  // Admin moderation: remove someone else's picture; instructor cannot.
  const otherRemove = await req(env, 'DELETE',
    `/api/admin/instructors/${owner.id}/profile-picture`,
    { token: other.token });
  assert.equal(otherRemove.status, 403);
  const adminRemove = await req(env, 'DELETE',
    `/api/admin/instructors/${owner.id}/profile-picture`,
    { token: admin.token });
  assert.equal(adminRemove.status, 200);
  assert.equal(adminRemove.json.item.has_avatar, false);
  assert.equal((await avatar(viewers.owner)).status, 404);
});

test('header profile links to account page (markup)', () => {
  const appJs = readFileSync(join(here, '..', 'docs', 'app.js'), 'utf8');
  // Mobile top bar + sidebar/drawer user card both link the profile to #/account.
  assert.ok(appJs.includes('profile-link profile-link-top'));
  assert.ok((appJs.match(/href="#\/account"/g) || []).length >= 2);
  assert.ok(appJs.includes('aria-label="Open your account"'));
  // Privacy options + upload wired on the account page.
  for (const level of ['private', 'instructors', 'public']) {
    assert.ok(appJs.includes(`value: "${level}"`), `privacy option ${level}`);
  }
  assert.ok(appJs.includes('/api/auth/profile-picture'));
});

// ------------------------------------------- qualification implications

async function orgByShortName(env, token, shortName) {
  const r = await req(env, 'GET', '/api/organizations?all=1', { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const org = r.json.items.find((o) => o.short_name === shortName
    || o.name === shortName);
  assert.ok(org, `organization ${shortName}`);
  return org;
}

test('implications: AHA BLS also qualifies for Heartsaver (seeded rule)', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'bls@example.com');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  const bls = await typeId(env, 'BLS');
  const heartsaver = await typeId(env, 'HEARTSAVER');
  const firstAid = await typeId(env, 'FIRST-AID');

  // Heartsaver type seeded; AHA includes it; seeded rule BLS -> Heartsaver.
  const aha = await orgByShortName(env, admin.token, 'AHA');
  assert.ok(aha.certificate_type_ids.includes(heartsaver),
    'AHA can give Heartsaver');
  assert.ok(aha.implications.some((r) =>
    r.from_certificate_type_id === bls
    && r.to_certificate_type_id === heartsaver), 'seeded BLS -> Heartsaver rule');

  // Before BLS approval: Heartsaver issuance blocked.
  const blocked = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'HS One', email: 'hs1@example.com' },
      certificate_type_id: heartsaver,
    },
  });
  assert.equal(blocked.status, 403);

  // Approve BLS under AHA -> Heartsaver issuance works, org defaults to AHA.
  const blsQualId = await qualifyInstructor(env, admin.token, inst, bls);
  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'HS Two', email: 'hs2@example.com' },
      certificate_type_id: heartsaver,
    },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  assert.equal(issued.json.item.type_name, 'Heartsaver');
  assert.equal(issued.json.item.organization, 'AHA');

  // Unrelated certificate still blocked.
  const unrelated = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'FA One', email: 'fa1@example.com' },
      certificate_type_id: firstAid,
    },
  });
  assert.equal(unrelated.status, 403);

  // My qualifications shows Heartsaver as implied/included with BLS.
  const mine = await req(env, 'GET', '/api/my/qualifications',
    { token: inst.token });
  assert.equal(mine.json.implied_items.length, 1);
  assert.equal(mine.json.implied_items[0].type_name, 'Heartsaver');
  assert.equal(mine.json.implied_items[0].included_with, 'BLS');
  assert.equal(mine.json.implied_items[0].organization, 'AHA');

  // Rejecting (removing) the source BLS qualification removes the implied one.
  const reject = await req(env, 'POST',
    `/api/admin/qualifications/${blsQualId}/reject`,
    { token: admin.token, body: {} });
  assert.equal(reject.status, 200);
  const afterReject = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'HS Three', email: 'hs3@example.com' },
      certificate_type_id: heartsaver,
    },
  });
  assert.equal(afterReject.status, 403);
  const mineAfter = await req(env, 'GET', '/api/my/qualifications',
    { token: inst.token });
  assert.equal(mineAfter.json.implied_items.length, 0);
});

test('implications: admin can add/remove rules; invalid rules rejected', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'rules@example.com');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  const bls = await typeId(env, 'BLS');
  const heartsaver = await typeId(env, 'HEARTSAVER');
  const firstAid = await typeId(env, 'FIRST-AID');
  const aha = await orgByShortName(env, admin.token, 'AHA');
  await qualifyInstructor(env, admin.token, inst, bls);

  // Invalid: First Aid is not an AHA certificate; self-implication.
  const invalid = await req(env, 'PATCH', `/api/admin/organizations/${aha.id}`, {
    token: admin.token,
    body: { implications: [
      { from_certificate_type_id: bls, to_certificate_type_id: firstAid }] },
  });
  assert.equal(invalid.status, 400);
  const selfRule = await req(env, 'PATCH', `/api/admin/organizations/${aha.id}`, {
    token: admin.token,
    body: { implications: [
      { from_certificate_type_id: bls, to_certificate_type_id: bls }] },
  });
  assert.equal(selfRule.status, 400);

  // Remove the seeded rule -> Heartsaver no longer implied.
  const removed = await req(env, 'PATCH', `/api/admin/organizations/${aha.id}`,
    { token: admin.token, body: { implications: [] } });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.item.implications.length, 0);
  const blocked = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'HS Blocked', email: 'hsb@example.com' },
      certificate_type_id: heartsaver,
    },
  });
  assert.equal(blocked.status, 403);

  // Add it back -> works again.
  const added = await req(env, 'PATCH', `/api/admin/organizations/${aha.id}`, {
    token: admin.token,
    body: { implications: [
      { from_certificate_type_id: bls, to_certificate_type_id: heartsaver }] },
  });
  assert.equal(added.status, 200);
  assert.equal(added.json.item.implications.length, 1);
  assert.equal(added.json.item.implications[0].from_name, 'BLS');
  assert.equal(added.json.item.implications[0].to_name, 'Heartsaver');
  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'HS Back', email: 'hsback@example.com' },
      certificate_type_id: heartsaver,
    },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));

  // Non-admin cannot change rules.
  const forbidden = await req(env, 'PATCH', `/api/admin/organizations/${aha.id}`,
    { token: inst.token, body: { implications: [] } });
  assert.equal(forbidden.status, 403);
});

test('multi-organization instructor: BLS@AHA + First Aid@Red Cross', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'multi@example.com');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  const bls = await typeId(env, 'BLS');
  const firstAid = await typeId(env, 'FIRST-AID');
  const aha = await orgByShortName(env, admin.token, 'AHA');
  const redCross = await orgByShortName(env, admin.token, 'Red Cross');

  for (const [org, type] of [[aha, bls], [redCross, firstAid]]) {
    const assign = await req(env, 'POST', '/api/admin/qualifications', {
      token: admin.token,
      body: {
        instructor_id: inst.id, organization_id: org.id,
        certificate_type_id: type,
      },
    });
    assert.equal(assign.status, 201, JSON.stringify(assign.json));
  }

  // Admin summary shows both organizations + implied Heartsaver.
  const list = await req(env, 'GET', '/api/admin/instructors?status=active',
    { token: admin.token });
  const row = list.json.items.find((i) => i.id === inst.id);
  const labels = row.qualifications.map((q) =>
    `${q.type_name}@${q.organization}${q.implied ? ' (implied)' : ''}`);
  assert.ok(labels.includes('BLS@AHA'), labels.join(', '));
  assert.ok(labels.includes('First Aid@Red Cross'), labels.join(', '));
  assert.ok(labels.includes('Heartsaver@AHA (implied)'), labels.join(', '));

  // Can issue under both organizations.
  for (const [type, email] of [[bls, 'm1@example.com'], [firstAid, 'm2@example.com']]) {
    const issued = await req(env, 'POST', '/api/certificates', {
      token: inst.token,
      body: {
        new_student: { name: 'Multi Student', email },
        certificate_type_id: type,
      },
    });
    assert.equal(issued.status, 201, JSON.stringify(issued.json));
  }

  // Public page (published) shows both orgs + implied Heartsaver label data.
  await req(env, 'PATCH', '/api/admin/settings',
    { token: admin.token, body: { public_instructors_published: true } });
  const pub = await req(env, 'GET', '/api/public/instructors');
  const pubRow = pub.json.items.find((i) => i.name.includes('multi@'));
  const pubLabels = pubRow.qualifications.map((q) =>
    `${q.type_name}@${q.organization}${q.implied ? ` (included with ${q.included_with})` : ''}`);
  assert.ok(pubLabels.includes('BLS@AHA'), pubLabels.join(', '));
  assert.ok(pubLabels.includes('First Aid@Red Cross'), pubLabels.join(', '));
  assert.ok(pubLabels.includes('Heartsaver@AHA (included with BLS)'),
    pubLabels.join(', '));
});

// ---------------------------------------------------------- chat images

function chatImageForm({ caption = '', announcement = false, parentId,
  bytes = JPEG_BYTES, name = 'photo.jpg', type = 'image/jpeg' } = {}) {
  const form = new FormData();
  form.append('body', caption);
  if (parentId) form.append('parent_id', String(parentId));
  form.append('announcement', announcement ? '1' : '0');
  form.append('image', new File([bytes], name, { type }));
  return form;
}

test('chat images: upload, caption, fetch permissions, validation', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'img-a@example.com');
  const b = await makeInstructor(env, admin.token, 'img-b@example.com');
  const student = await makeStudentAccount(env, admin.token);

  // Image with caption + mention.
  const posted = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, form: chatImageForm({ caption: 'Class photo @all' }) });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  assert.equal(posted.json.item.image.content_type, 'image/jpeg');
  assert.equal(posted.json.item.body, 'Class photo @all');
  const msgId = posted.json.item.id;

  // Instructor + admin can fetch; student 403; anonymous 401.
  for (const [token, want] of [[b.token, 200], [admin.token, 200],
    [student.token, 403], [null, 401]]) {
    const r = await req(env, 'GET', `/api/chat/messages/${msgId}/image`,
      token ? { token } : {});
    assert.equal(r.status, want, `fetch as ${want}`);
    if (want === 200) {
      assert.equal(r.headers.get('content-type'), 'image/jpeg');
      assert.ok(r.text.length > 0);
    }
  }

  // Image-only message (no caption) works; GIF accepted.
  const gifBytes = new TextEncoder().encode('GIF89a' + 'x'.repeat(20));
  const gif = await req(env, 'POST', '/api/chat/messages', {
    token: a.token,
    form: chatImageForm({ bytes: gifBytes, name: 'anim.gif', type: 'image/gif' }),
  });
  assert.equal(gif.status, 201, JSON.stringify(gif.json));
  assert.equal(gif.json.item.image.content_type, 'image/gif');
  assert.equal(gif.json.item.body, '');

  // Invalid type / spoofed / oversize rejected.
  const badExt = await req(env, 'POST', '/api/chat/messages', {
    token: a.token,
    form: chatImageForm({ name: 'x.bmp', type: 'image/bmp' }),
  });
  assert.equal(badExt.status, 400);
  const spoof = await req(env, 'POST', '/api/chat/messages', {
    token: a.token,
    form: chatImageForm({ bytes: new TextEncoder().encode('not an image') }),
  });
  assert.equal(spoof.status, 400);
  const big = new Uint8Array(5 * 1024 * 1024 + 1);
  big.set(JPEG_BYTES.subarray(0, 4));
  const oversize = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, form: chatImageForm({ bytes: big }) });
  assert.equal(oversize.status, 400);

  // Student cannot post chat images.
  const studentPost = await req(env, 'POST', '/api/chat/messages',
    { token: student.token, form: chatImageForm({ caption: 'hi' }) });
  assert.equal(studentPost.status, 403);

  // Reactions, reply, edit caption (even to empty) work on image messages.
  const react = await req(env, 'POST',
    `/api/chat/messages/${msgId}/reactions`,
    { token: b.token, body: { emoji: '👍' } });
  assert.equal(react.status, 200);
  const reply = await req(env, 'POST', '/api/chat/messages',
    { token: b.token, body: { body: 'Nice!', parent_id: msgId } });
  assert.equal(reply.status, 201);
  const edit = await req(env, 'PATCH', `/api/chat/messages/${msgId}`,
    { token: a.token, body: { body: '' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.item.body, '');
  assert.ok(edit.json.item.image);
});

test('chat images: announcement with image is admin-only; delete removes image', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const a = await makeInstructor(env, admin.token, 'ann-img@example.com');

  // Instructor announcement (with image) blocked; normal image fine.
  const blocked = await req(env, 'POST', '/api/chat/messages', {
    token: a.token,
    form: chatImageForm({ caption: 'announce', announcement: true }),
  });
  assert.equal(blocked.status, 403);
  const normal = await req(env, 'POST', '/api/chat/messages',
    { token: a.token, form: chatImageForm({ caption: 'normal' }) });
  assert.equal(normal.status, 201);

  // Admin announcement with image works and pins with image data.
  const ann = await req(env, 'POST', '/api/chat/messages', {
    token: admin.token,
    form: chatImageForm({ caption: 'New AED trainer!', announcement: true }),
  });
  assert.equal(ann.status, 201, JSON.stringify(ann.json));
  assert.equal(ann.json.item.is_announcement, true);
  assert.ok(ann.json.item.image);
  const list = await req(env, 'GET', '/api/chat/messages', { token: a.token });
  assert.equal(list.json.pinned_announcement.id, ann.json.item.id);
  assert.ok(list.json.pinned_announcement.image);

  // Deleting a message removes/blocks its image.
  const msgId = normal.json.item.id;
  const del = await req(env, 'DELETE', `/api/chat/messages/${msgId}`,
    { token: a.token });
  assert.equal(del.status, 200);
  assert.equal(del.json.item.image, null);
  const gone = await req(env, 'GET', `/api/chat/messages/${msgId}/image`,
    { token: a.token });
  assert.equal(gone.status, 404);
  const chunks = env.DB._db.prepare(
    'SELECT COUNT(*) AS n FROM chat_attachment_files').get();
  // Only the announcement image chunks remain.
  const attachments = env.DB._db.prepare(
    'SELECT COUNT(*) AS n FROM chat_attachments').get();
  assert.equal(attachments.n, 1);
  assert.ok(chunks.n >= 1);

  // Announcement toggle is admin-only in the UI markup.
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  assert.ok(appJs.includes('isAdmin\n            ? \'<label class="checkbox-row chat-announce-toggle" \''),
    'announcement toggle rendered only for admins');
  assert.ok(appJs.includes('id="chat-image-file"'), 'attach input exists');
});

test('management screens show the list first, then the add option', () => {
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  // Each pair: [list marker, add marker] — list must appear first in source,
  // which is the render order in the setView() call for that screen.
  const pairs = [
    ['listSectionHtml("Instructors"', 'addSectionHtml("Add instructor"'],
    ['listSectionHtml("Qualifications"', 'addSectionHtml("Assign what an instructor can teach"'],
    ['listScopeHtml("Organizations"', 'addSectionHtml("Add organization"'],
    ['listSectionHtml("Certificate types"', 'addSectionHtml(editing ? "Edit certificate type"'],
    ['listSectionHtml("Your qualifications by organization"', 'addSectionHtml("Add a qualification"'],
    ['listSectionHtml("Token history"', 'addSectionHtml("Request more tokens"'],
    ['listSectionHtml(isAdmin ? "Students"', 'addSectionHtml("Add student"'],
    ['listSectionHtml(isAdmin ? "Classes"', 'addSectionHtml(editing ? "Edit class"'],
    ['listSectionHtml("Roster"', 'addSectionHtml("Add student manually"'],
    // Jobs: form const is defined first but rendered after the list.
    ['listScopeHtml(isAdmin ? "Jobs"', '    adminForm);'],
  ];
  for (const [listMarker, addMarker] of pairs) {
    const listAt = appJs.indexOf(listMarker);
    const addAt = appJs.indexOf(addMarker);
    assert.ok(listAt !== -1, `list marker missing: ${listMarker}`);
    assert.ok(addAt !== -1, `add marker missing: ${addMarker}`);
    assert.ok(listAt < addAt,
      `list must come before add: ${listMarker} vs ${addMarker}`);
  }
});

test('every list tab has a top Add button (where adding applies) and search', () => {
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  // Shared machinery: header with top Add button + live search, wired
  // for every rendered view, filtering loaded rows/cards in place.
  for (const marker of [
    'function listHeadHtml', 'data-open-add', 'data-list-search',
    'data-list-clear', 'data-list-no-matches', 'function wireListTools',
    'wireListTools(view)',
  ]) {
    assert.ok(appJs.includes(marker), `missing list-tools marker: ${marker}`);
  }
  // Top Add labels per screen (role-gated where needed).
  for (const label of [
    'addLabel: "Add instructor"',
    'addLabel: "Assign qualification"',
    'addLabel: "Add organization"',
    'addLabel: "Add certificate type"',
    'addLabel: "Add a qualification"',
    'addLabel: data.mode === "tokens" ? "Request tokens" : ""',
    'addLabel: "Add student"',
    'addLabel: "Create a class"',
    'addLabel: isAdmin ? "Post a job" : ""',
    'addLabel: role !== "student" ? "Issue certificate" : ""',
  ]) {
    assert.ok(appJs.includes(label), `missing top Add button: ${label}`);
  }
  // Search placeholder on every list tab, incl. list-only ones
  // (emails, directory, certificates).
  const placeholders = appJs.match(/searchPlaceholder:/g) || [];
  assert.ok(placeholders.length >= 12,
    `expected search on all list tabs, found ${placeholders.length}`);
  // Students/certificates use the one live search box, not the old
  // server-search toolbars.
  assert.ok(!appJs.includes('id="student-search"'), 'old student search gone');
  assert.ok(!appJs.includes('id="cert-search"'), 'old certificate search gone');
  // Card lists mark their cards as search items.
  const items = appJs.match(/data-search-item/g) || [];
  assert.ok(items.length >= 4, 'org/directory/job cards are search items');
});

// ------------------------------------------------- 2026-12-31 build tests

test('instructor certificate: issued on approval, 1-year expiry, admin too', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const me = await req(env, 'GET', '/api/auth/me', { token: admin.token });
  assert.ok(me.json.user.instructor_certificate, 'admin gets a certificate');
  assert.match(me.json.user.instructor_certificate.serial, /^FLS-INST-/);

  const inst = await makeInstructor(env, admin.token, 'cert1@example.com');
  const mine = await req(env, 'GET', '/api/my/instructor-certificate',
    { token: inst.token });
  assert.equal(mine.status, 200);
  assert.equal(mine.json.item.expired, false);
  const issued = new Date(mine.json.item.issued_date + 'T00:00:00Z');
  const expiry = new Date(mine.json.item.expiry_date + 'T00:00:00Z');
  const days = (expiry - issued) / 86400000;
  assert.ok(days >= 364 && days <= 366, `one year validity, got ${days}d`);

  // Admin can view any instructor certificate; students cannot.
  const adminView = await req(env, 'GET',
    `/api/admin/instructors/${inst.id}/instructor-certificate`,
    { token: admin.token });
  assert.equal(adminView.status, 200);
  assert.equal(adminView.json.item.serial, mine.json.item.serial);

  // Verify by serial.
  const verify = await req(env, 'GET',
    `/api/certificates/verify/${mine.json.item.serial}`);
  assert.equal(verify.json.valid, true);
  assert.match(verify.json.type_name, /Instructor Certificate/);
});

test('instructor certificate expiry blocks issuing + classes; admin renews', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'expired@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'free' } });
  await qualifyInstructor(env, admin.token, inst, cpr);

  // Expire the instructor certificate directly in the DB.
  env.DB._db.prepare(
    "UPDATE instructor_certificates SET expiry_date = '2020-01-01' WHERE user_id = ?")
    .run(inst.id);

  const issue = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'S', email: 's1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(issue.status, 403);
  assert.match(issue.json.error, /instructor certificate expired/i);

  const cls = await req(env, 'POST', '/api/classes', {
    token: inst.token,
    body: { title: 'CPR class', starts_at: futureDate(7) },
  });
  assert.equal(cls.status, 403);
  assert.match(cls.json.error, /expired/i);

  // Login + viewing own data still work; banner data present.
  const login = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'expired@example.com', password: 'instpass1', login_type: 'instructor' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.user.instructor_certificate.expired, true);

  // Admin sees expired filter, renews: expiry = today + 1 year, log kept.
  const expiredList = await req(env, 'GET',
    '/api/admin/instructors?status=expired', { token: admin.token });
  assert.ok(expiredList.json.items.some((i) => i.id === inst.id));
  const renew = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/renew-instructor-certificate`,
    { token: admin.token, body: {} });
  assert.equal(renew.status, 200);
  assert.equal(renew.json.item.expired, false);
  assert.ok(renew.json.item.expiry_date > futureDate(360));
  assert.equal(renew.json.renewals.length, 1);
  assert.equal(renew.json.renewals[0].previous_expiry_date, '2020-01-01');

  // Issuing works again; renewal email queued.
  const issue2 = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'S', email: 's1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(issue2.status, 201, JSON.stringify(issue2.json));
  const emails = await req(env, 'GET', '/api/admin/emails?status=queued',
    { token: admin.token });
  assert.ok(emails.json.items.some(
    (e) => e.to_email === 'expired@example.com' && /renewed/i.test(e.subject)));
});

test('early renewal extends from current expiry (no lost time)', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'early@example.com');
  const before = await req(env, 'GET', '/api/my/instructor-certificate',
    { token: inst.token });
  const renew = await req(env, 'POST',
    `/api/admin/instructors/${inst.id}/renew-instructor-certificate`,
    { token: admin.token, body: {} });
  const expected = new Date(before.json.item.expiry_date + 'T00:00:00Z');
  expected.setUTCFullYear(expected.getUTCFullYear() + 1);
  assert.equal(renew.json.item.expiry_date,
    expected.toISOString().slice(0, 10));
});

test('gmail email: payload shape, secret, success/failure, queue unconfigured', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: { new_student: { name: 'Mail', email: 'mail2@example.com' }, certificate_type_id: cpr },
  });

  // Unconfigured: stays queued, status says Gmail not connected.
  const list = await req(env, 'GET', '/api/admin/emails', { token: admin.token });
  assert.equal(list.json.email.gmail_configured, false);
  assert.ok(list.json.email.counts.queued >= 1);
  const skipped = await req(env, 'POST', '/api/admin/emails/process',
    { token: admin.token, body: {} });
  assert.equal(skipped.json.sent, 0);
  assert.match(skipped.json.message, /Gmail is not connected/i);
  const testQueued = await req(env, 'POST', '/api/admin/emails/test',
    { token: admin.token, body: {} });
  assert.equal(testQueued.json.status, 'queued');
  assert.match(testQueued.json.message, /not connected/i);

  // Configured: mocked Apps Script endpoint receives the full payload.
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, status: 'sent', remainingQuota: 499 }),
      { status: 200 });
  };
  try {
    env.GMAIL_SCRIPT_URL = 'https://script.google.com/macros/s/TEST/exec';
    env.GMAIL_SCRIPT_SECRET = 'test-gmail-secret';
    const processed = await req(env, 'POST', '/api/admin/emails/process',
      { token: admin.token, body: {} });
    assert.equal(processed.json.failed, 0);
    assert.ok(processed.json.sent >= 2);
    assert.equal(calls[0].url, env.GMAIL_SCRIPT_URL);
    const payload = JSON.parse(calls[0].init.body);
    assert.equal(payload.secret, 'test-gmail-secret');
    assert.equal(payload.senderName, 'First LifeSavers');
    assert.equal(payload.to, 'mail2@example.com');
    assert.match(payload.subject, /certificate/i);
    assert.match(payload.htmlBody, /First/);
    assert.match(payload.textBody, /Serial:/);
    assert.match(payload.textBody, /student-login|claim\?token=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const sent = await req(env, 'GET', '/api/admin/emails?status=sent',
    { token: admin.token });
  assert.ok(sent.json.items.every((e) => e.provider === 'gmail'));
  assert.equal(sent.json.email.gmail_configured, true);

  // Failure response marks the email failed with the error.
  globalThis.fetch = async () => new Response(
    JSON.stringify({ ok: false, error: 'Quota exceeded' }), { status: 200 });
  try {
    const testFail = await req(env, 'POST', '/api/admin/emails/test',
      { token: admin.token, body: { to: 'abe@example.com' } });
    assert.equal(testFail.json.status, 'failed');
    assert.match(testFail.json.error, /Quota exceeded/);
  } finally {
    globalThis.fetch = originalFetch;
    delete env.GMAIL_SCRIPT_URL;
    delete env.GMAIL_SCRIPT_SECRET;
  }
});

test('one login behind both doors: any account, lands by role', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'sep-inst@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: { new_student: { name: 'Stu', email: 'sep-stu@example.com' }, certificate_type_id: cpr },
  });
  // Student claims account via token from DB (invite email link).
  const claimRow = env.DB._db.prepare(
    "SELECT token_hash FROM claim_tokens WHERE email = 'sep-stu@example.com' AND used_at IS NULL")
    .get();
  assert.ok(claimRow, 'invite claim token created on issue');
  // Recover raw token from queued email body.
  const emails = await req(env, 'GET', '/api/admin/emails', { token: admin.token });
  assert.ok(emails.json.items.some((e) => e.to_email === 'sep-stu@example.com'));

  // Instructor credentials at "See my certificates" login: works,
  // lands on the instructor dashboard (role in response drives it).
  const instAtStudent = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'sep-inst@example.com', password: 'instpass1', login_type: 'student' },
  });
  assert.equal(instAtStudent.status, 200, JSON.stringify(instAtStudent.json));
  assert.equal(instAtStudent.json.user.role, 'instructor');
  assert.ok(instAtStudent.json.token);

  // Claim the student account using a fresh claim request token in email.
  await req(env, 'POST', '/api/auth/student-claim-request',
    { body: { email: 'sep-stu@example.com' } });
  const outbox = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'sep-stu@example.com' ORDER BY id DESC")
    .get();
  const raw = outbox.body.match(/claim\?token=([A-Za-z0-9_-]+)/)[1];
  const claim = await req(env, 'POST', '/api/auth/student-claim',
    { body: { token: raw, password: 'studentpass1' } });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  assert.equal(claim.json.user.role, 'student');

  // Student credentials at instructor login: works, lands on
  // See my certificates (student dashboard).
  const stuAtInstructor = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'sep-stu@example.com', password: 'studentpass1', login_type: 'instructor' },
  });
  assert.equal(stuAtInstructor.status, 200, JSON.stringify(stuAtInstructor.json));
  assert.equal(stuAtInstructor.json.user.role, 'student');
  // Wrong password still rejected at either door.
  for (const login_type of ['student', 'instructor']) {
    const bad = await req(env, 'POST', '/api/auth/login', {
      body: { email: 'sep-inst@example.com', password: 'wrongpass', login_type },
    });
    assert.equal(bad.status, 401);
  }

  // Correct doors + legacy combined login.
  const stuLogin = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'sep-stu@example.com', password: 'studentpass1', login_type: 'student' },
  });
  assert.equal(stuLogin.status, 200);
  const legacy = await req(env, 'POST', '/api/auth/login', {
    body: { email: 'sep-stu@example.com', password: 'studentpass1' },
  });
  assert.equal(legacy.status, 200);

  // Student session cannot use instructor APIs.
  const students = await req(env, 'GET', '/api/students', { token: stuLogin.json.token });
  assert.equal(students.status, 403);
  const myCerts = await req(env, 'GET', '/api/certificates', { token: stuLogin.json.token });
  assert.equal(myCerts.status, 200);
  assert.equal(myCerts.json.items.length, 1);
  void inst;
});

test('student invite on add + resend + magic sign-in link', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const created = await req(env, 'POST', '/api/students', {
    token: admin.token,
    body: { name: 'Invitee', email: 'invitee@example.com', phone: '555-1' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.item.has_account, false);
  const inviteEmail = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'invitee@example.com' ORDER BY id DESC")
    .get();
  assert.match(inviteEmail.body, /claim\?token=/);

  const resend = await req(env, 'POST',
    `/api/students/${created.json.item.id}/invite`,
    { token: admin.token, body: {} });
  assert.equal(resend.status, 200);
  assert.equal(resend.json.has_account, false);

  const latest = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'invitee@example.com' ORDER BY id DESC")
    .get();
  const raw = latest.body.match(/claim\?token=([A-Za-z0-9_-]+)/)[1];
  const claim = await req(env, 'POST', '/api/auth/student-claim',
    { body: { token: raw, password: 'studentpass1' } });
  assert.equal(claim.status, 200);

  // Magic link: request, use once, reuse rejected, rate limit generic.
  const magicReq = await req(env, 'POST', '/api/auth/student-magic-link-request',
    { body: { email: 'invitee@example.com' } });
  assert.equal(magicReq.status, 200);
  const magicEmail = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'invitee@example.com' ORDER BY id DESC")
    .get();
  const magicRaw = magicEmail.body.match(/student-login\?token=([A-Za-z0-9_-]+)/)[1];
  const magic = await req(env, 'POST', '/api/auth/student-magic-link',
    { body: { token: magicRaw } });
  assert.equal(magic.status, 200);
  assert.equal(magic.json.user.role, 'student');
  const reuse = await req(env, 'POST', '/api/auth/student-magic-link',
    { body: { token: magicRaw } });
  assert.equal(reuse.status, 400);

  // Unknown email: same generic message, no enumeration.
  const unknown = await req(env, 'POST', '/api/auth/student-magic-link-request',
    { body: { email: 'nobody@example.com' } });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.message, magicReq.json.message);
});

test('certificate approval: global on, pending not valid, approve activates', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'appr@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`,
    { token: admin.token, body: { certificate_mode: 'tokens' } });
  await req(env, 'POST', `/api/admin/instructors/${inst.id}/tokens`,
    { token: admin.token, body: { amount: 8 } });
  await qualifyInstructor(env, admin.token, inst, cpr);

  // Default OFF: instant issue.
  const instant = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'A', email: 'a1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(instant.json.item.status, 'active');

  // Global ON: pending, token charged, verify not valid, admin notified.
  await req(env, 'PATCH', '/api/admin/settings',
    { token: admin.token, body: { certificates_need_admin_approval: true } });
  const pending = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'B', email: 'b1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(pending.status, 201);
  assert.equal(pending.json.item.status, 'pending_approval');
  const verify = await req(env, 'GET',
    `/api/certificates/verify/${pending.json.item.serial}`);
  assert.equal(verify.json.valid, false);
  assert.equal(verify.json.status, 'pending_approval');

  const approvals = await req(env, 'GET', '/api/admin/certificate-approvals',
    { token: admin.token });
  assert.equal(approvals.json.items.length, 1);
  const notifs = await req(env, 'GET', '/api/notifications', { token: admin.token });
  assert.ok(notifs.json.items.some((n) => n.type === 'certificate_approval'));
  const unread = await req(env, 'GET', '/api/notifications/unread-count',
    { token: admin.token });
  assert.equal(unread.json.pending_certificate_approvals, 1);

  // Student sees pending; active filter excludes it.
  const activeList = await req(env, 'GET', '/api/certificates?filter=active',
    { token: inst.token });
  assert.ok(!activeList.json.items.some((c) => c.id === pending.json.item.id));

  const approve = await req(env, 'POST',
    `/api/admin/certificate-approvals/${pending.json.item.id}/approve`,
    { token: admin.token, body: {} });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.item.status, 'active');
  const verify2 = await req(env, 'GET',
    `/api/certificates/verify/${pending.json.item.serial}`);
  assert.equal(verify2.json.valid, true);
  const studentEmail = env.DB._db.prepare(
    "SELECT body FROM email_outbox WHERE to_email = 'b1@example.com' ORDER BY id DESC")
    .get();
  assert.match(studentEmail.body, /approved and is now valid/);
  assert.match(studentEmail.body, /student-login|claim\?token=/);
});

test('certificate approval: reject refunds token; per-instructor overrides', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'rej@example.com');
  const cpr = await typeId(env, 'CPR-AED');
  await req(env, 'POST', `/api/admin/instructors/${inst.id}/tokens`,
    { token: admin.token, body: { amount: 2 } });
  await qualifyInstructor(env, admin.token, inst, cpr);

  // Per-instructor "always" while global is OFF.
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`, {
    token: admin.token, body: { certificate_approval_mode: 'always' },
  });
  const pending = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'C', email: 'c1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(pending.json.item.status, 'pending_approval');
  let tokens = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(tokens.json.balance, 1);

  const reject = await req(env, 'POST',
    `/api/admin/certificate-approvals/${pending.json.item.id}/reject`,
    { token: admin.token, body: { reason: 'Wrong course date' } });
  assert.equal(reject.status, 200);
  assert.equal(reject.json.item.status, 'rejected');
  assert.equal(reject.json.item.approval_reason, 'Wrong course date');
  tokens = await req(env, 'GET', '/api/my/tokens', { token: inst.token });
  assert.equal(tokens.json.balance, 2, 'token refunded on reject');
  const verify = await req(env, 'GET',
    `/api/certificates/verify/${pending.json.item.serial}`);
  assert.equal(verify.json.valid, false);
  assert.equal(verify.json.status, 'rejected');
  const instNotifs = await req(env, 'GET', '/api/notifications',
    { token: inst.token });
  assert.ok(instNotifs.json.items.some(
    (n) => n.type === 'certificate_rejected' && /Wrong course date/.test(n.body)));

  // Per-instructor "never" while global is ON: instant issue.
  await req(env, 'PATCH', '/api/admin/settings',
    { token: admin.token, body: { certificates_need_admin_approval: true } });
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`, {
    token: admin.token, body: { certificate_approval_mode: 'never' },
  });
  const instant = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: { new_student: { name: 'D', email: 'd1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(instant.json.item.status, 'active');

  // Admin's own certificates never need approval.
  const adminCert = await req(env, 'POST', '/api/certificates', {
    token: admin.token,
    body: { new_student: { name: 'E', email: 'e1@example.com' }, certificate_type_id: cpr },
  });
  assert.equal(adminCert.json.item.status, 'active');
});

test('separate login + one-row header + design/approvals screens (markup)', () => {
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  for (const marker of [
    'viewInstructorLogin', 'viewStudentLogin', 'login_type = "instructor"',
    'login_type = "student"', 'student-magic-link-request',
    'btn-instructor-login', 'aria-label="Instructor login"',
    'btn-my-certs', 'label-short',
    'viewAdminCertificateDesign', 'viewAdminCertificateApprovals',
    'viewMyInstructorCertificate', 'instructorCertificateHtml',
    'Certificate approvals', 'Certificate design',
    'Gmail not connected yet', 'Send test email',
    'data-approval-badge', 'Renew cert (1 year)',
  ]) {
    assert.ok(appJs.includes(marker), `missing marker: ${marker}`);
  }
  const classesHtml = readFileSync(
    new URL('../docs/classes.html', import.meta.url), 'utf8');
  assert.ok(classesHtml.includes('index.html#/student-login'));
  assert.ok(classesHtml.includes('index.html#/instructor-login'));
  assert.ok(classesHtml.includes('btn-instructor-login'));
  const css = readFileSync(new URL('../docs/styles.css', import.meta.url), 'utf8');
  assert.ok(css.includes('.site-header .bar { flex-wrap: nowrap; }'),
    'public header is one row');
  assert.ok(css.includes(
    '.site-header .wordmark-text, .topbar .wordmark-text { display: none; }'),
    'mobile header shows only the heart icon, both buttons keep text');
  assert.ok(classesHtml.includes(
    '<span class="label-full">See my certificates</span>'));
  // Header button says just "Login" (form itself says Instructor).
  assert.ok(classesHtml.includes(
    '<span class="label-full">Login</span>'));
  assert.ok(!classesHtml.includes(
    '<span class="label-full">Instructor login</span>'));
  // Real logo from Abe's logo pack: white horizontal in the navy
  // header, heart icon only on mobile, stacked logo on login pages.
  assert.ok(classesHtml.includes('assets/logo-horizontal-white.svg'));
  assert.ok(appJs.includes('assets/logo-stacked.svg'));
  assert.ok(appJs.includes('assets/logo-horizontal.svg'),
    'certificates use the real horizontal logo');
  for (const asset of ['logo-horizontal.svg', 'logo-horizontal-white.svg',
    'logo-stacked.svg', 'logo-stacked-white.svg', 'logo-horizontal.png']) {
    assert.ok(readFileSync(new URL(`../docs/assets/${asset}`,
      import.meta.url)).length > 1000, `logo asset present: ${asset}`);
  }
  const certDownload = readFileSync(
    new URL('../docs/cert-download.js', import.meta.url), 'utf8');
  assert.ok(certDownload.includes('assets/logo-horizontal.svg'));
  assert.ok(certDownload.includes('assets/logo-stacked-white.svg'));
  const codeGs = readFileSync(
    new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  for (const marker of ['GmailApp.sendEmail', 'EMAIL_SECRET', 'setupSheet',
    'senderName', 'htmlBody', 'logRow_']) {
    assert.ok(codeGs.includes(marker), `Code.gs missing ${marker}`);
  }
});

test('First LifeSavers is its own organization with stages (BLS -> Heartsaver)', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const orgs = await req(env, 'GET', '/api/organizations?all=1',
    { token: admin.token });
  const fls = orgs.json.items.find((o) => o.name === 'First LifeSavers');
  assert.ok(fls, 'First LifeSavers organization seeded');
  const held = fls.certificate_types.map((t) => t.code).sort();
  assert.deepEqual(held, ['BLS', 'CPR-AED', 'FIRST-AID', 'HEARTSAVER'],
    'FLS default certificates admin can edit');
  const bls = await typeId(env, 'BLS');
  const heartsaver = await typeId(env, 'HEARTSAVER');
  assert.ok(fls.implications.some((r) => r.from_certificate_type_id === bls
    && r.to_certificate_type_id === heartsaver),
  'seeded FLS stage rule BLS -> Heartsaver');

  // Instructor qualified for BLS under First LifeSavers can issue
  // Heartsaver through First LifeSavers (stage rule), shown as included.
  const inst = await makeInstructor(env, admin.token, 'fls-inst@example.com');
  await req(env, 'PATCH', `/api/admin/instructors/${inst.id}`, {
    token: admin.token, body: { certificate_mode: 'free' },
  });
  const assign = await req(env, 'POST', '/api/admin/qualifications', {
    token: admin.token,
    body: {
      instructor_id: inst.id, certificate_type_id: bls,
      organization_id: fls.id,
    },
  });
  assert.equal(assign.status, 201, JSON.stringify(assign.json));
  assert.equal(assign.json.item.organization, 'First LifeSavers');

  const issued = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'Stage Student', email: 'stage@example.com' },
      certificate_type_id: heartsaver,
      organization: 'First LifeSavers',
    },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  assert.equal(issued.json.item.organization, 'First LifeSavers');
  assert.equal(issued.json.item.type_name, 'Heartsaver');

  // Public page shows "Heartsaver · First LifeSavers (included with BLS)".
  await req(env, 'PATCH', '/api/admin/settings', {
    token: admin.token, body: { public_instructors_published: true },
  });
  const pub = await req(env, 'GET', '/api/public/instructors');
  const listed = pub.json.items.find((i) => i.id === inst.id);
  assert.ok(listed, 'instructor listed with id');
  assert.ok(listed.qualifications.some((q) => q.type_name === 'Heartsaver'
    && q.organization === 'First LifeSavers' && q.implied
    && q.included_with === 'BLS'), 'implied Heartsaver under FLS shown');

  // Admin can edit which certificates First LifeSavers holds; removing
  // Heartsaver breaks the stage (implied qualification disappears).
  const withoutHeartsaver = fls.certificate_type_ids
    .filter((id) => id !== heartsaver);
  const patched = await req(env, 'PATCH',
    `/api/admin/organizations/${fls.id}`, {
      token: admin.token,
      body: { certificate_type_ids: withoutHeartsaver },
    });
  assert.equal(patched.status, 200);
  const blocked = await req(env, 'POST', '/api/certificates', {
    token: inst.token,
    body: {
      new_student: { name: 'Stage Two', email: 'stage2@example.com' },
      certificate_type_id: heartsaver,
      organization: 'First LifeSavers',
    },
  });
  assert.equal(blocked.status, 403,
    'stage gone when FLS no longer holds Heartsaver');

  // Instructor certificate wording: teach through First LifeSavers only.
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  for (const marker of [
    'authorized to teach through',
    'First LifeSavers holds its own certificates',
    'not a certification from the AHA, the Red Cross',
    'Our own certificates',
    'Included qualifications (stages)',
  ]) {
    assert.ok(appJs.includes(marker), `missing wording: ${marker}`);
  }
});

test('public instructor feedback: pending, approve shows, hide, delete, guards', async () => {
  const env = makeEnv();
  const admin = await setupAdmin(env);
  const inst = await makeInstructor(env, admin.token, 'fb-inst@example.com');

  // Page unpublished: feedback closed.
  let r = await req(env, 'POST',
    `/api/public/instructors/${inst.id}/feedback`,
    { body: { body: 'Great class!', rating: 5 } });
  assert.equal(r.status, 404);

  await req(env, 'PATCH', '/api/admin/settings', {
    token: admin.token, body: { public_instructors_published: true },
  });

  // Validation.
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`,
    { body: { body: 'x' } });
  assert.equal(r.status, 400);
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`,
    { body: { body: 'Great class!', rating: 9 } });
  assert.equal(r.status, 400);
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`,
    { body: { body: 'Great class!', author_email: 'not-an-email' } });
  assert.equal(r.status, 400);
  r = await req(env, 'POST', '/api/public/instructors/99999/feedback',
    { body: { body: 'Great class!' } });
  assert.equal(r.status, 404);

  // Honeypot: pretend success, store nothing.
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`,
    { body: { body: 'Spam spam spam', website: 'http://spam.example' } });
  assert.equal(r.status, 201);
  let adminList = await req(env, 'GET',
    '/api/admin/instructor-feedback?status=all', { token: admin.token });
  assert.equal(adminList.json.items.length, 0, 'honeypot stored nothing');

  // Real submission: pending, NOT public, admin notified.
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`, {
    body: {
      author_name: 'Happy Student', author_email: 'happy@example.com',
      rating: 5, body: 'Excellent instructor, very clear!',
    },
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.status, 'pending');
  const feedbackId = r.json.id;
  let pub = await req(env, 'GET', '/api/public/instructors');
  let listed = pub.json.items.find((i) => i.id === inst.id);
  assert.equal(listed.feedback_count, 0, 'pending feedback not public');
  const notifs = await req(env, 'GET', '/api/notifications/unread-count',
    { token: admin.token });
  assert.equal(notifs.json.pending_instructor_feedback, 1);

  // Non-admin cannot moderate or list.
  r = await req(env, 'GET', '/api/admin/instructor-feedback',
    { token: inst.token });
  assert.equal(r.status, 403);
  r = await req(env, 'PATCH', `/api/admin/instructor-feedback/${feedbackId}`,
    { token: inst.token, body: { status: 'approved' } });
  assert.equal(r.status, 403, 'instructor cannot approve own feedback');

  // Admin approves: shows publicly, email never exposed.
  r = await req(env, 'PATCH', `/api/admin/instructor-feedback/${feedbackId}`,
    { token: admin.token, body: { status: 'approved' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.item.status, 'approved');
  pub = await req(env, 'GET', '/api/public/instructors');
  listed = pub.json.items.find((i) => i.id === inst.id);
  assert.equal(listed.feedback_count, 1);
  assert.equal(listed.average_rating, 5);
  assert.equal(listed.feedback[0].author_name, 'Happy Student');
  assert.equal(listed.feedback[0].body, 'Excellent instructor, very clear!');
  assert.ok(!JSON.stringify(listed).includes('happy@example.com'),
    'author email never public');

  // Admin hides: gone from public page, still in admin hidden tab.
  r = await req(env, 'PATCH', `/api/admin/instructor-feedback/${feedbackId}`,
    { token: admin.token, body: { status: 'hidden' } });
  assert.equal(r.status, 200);
  pub = await req(env, 'GET', '/api/public/instructors');
  listed = pub.json.items.find((i) => i.id === inst.id);
  assert.equal(listed.feedback_count, 0, 'hidden feedback not public');
  adminList = await req(env, 'GET',
    '/api/admin/instructor-feedback?status=hidden', { token: admin.token });
  assert.equal(adminList.json.items.length, 1);
  assert.equal(adminList.json.counts.hidden, 1);
  assert.equal(adminList.json.items[0].author_email, 'happy@example.com',
    'admin sees email for follow-up');

  // Delete.
  r = await req(env, 'DELETE', `/api/admin/instructor-feedback/${feedbackId}`,
    { token: admin.token });
  assert.equal(r.status, 200);
  adminList = await req(env, 'GET',
    '/api/admin/instructor-feedback?status=all', { token: admin.token });
  assert.equal(adminList.json.items.length, 0);

  // Rate limit: 5 per hour per IP/email, 6th blocked.
  for (let i = 0; i < 5; i++) {
    const ok = await req(env, 'POST',
      `/api/public/instructors/${inst.id}/feedback`, {
        body: { body: `Feedback number ${i} here` },
        headers: { 'CF-Connecting-IP': '203.0.113.99' },
      });
    assert.equal(ok.status, 201, `submission ${i}`);
  }
  r = await req(env, 'POST', `/api/public/instructors/${inst.id}/feedback`, {
    body: { body: 'One too many feedback' },
    headers: { 'CF-Connecting-IP': '203.0.113.99' },
  });
  assert.equal(r.status, 429, 'rate limited');
});

test('certificate downloads: sizes, filenames, PDF page size (unit)', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const CertDownload = require('../docs/cert-download.js');

  assert.equal(CertDownload.SPECS.letter.pxW, 3300);
  assert.equal(CertDownload.SPECS.letter.pxH, 2550);
  assert.equal(CertDownload.SPECS.letter.ptW, 792); // 11in
  assert.equal(CertDownload.SPECS.letter.ptH, 612); // 8.5in
  assert.equal(CertDownload.SPECS.card.pxW, 1050);
  assert.equal(CertDownload.SPECS.card.pxH, 600);
  assert.equal(CertDownload.SPECS.card.ptW, 252); // 3.5in
  assert.equal(CertDownload.SPECS.card.ptH, 144); // 2in

  const data = { name: 'Yaakov Cohen', serial: 'FLS-2026-ABC123' };
  assert.equal(CertDownload.filenameFor(data, 'letter', 'pdf'),
    'yaakov-cohen-fls-2026-abc123-letter.pdf');
  assert.equal(CertDownload.filenameFor(data, 'card', 'png'),
    'yaakov-cohen-fls-2026-abc123-business-card.png');

  // Minimal fake JPEG bytes; PDF must carry exact MediaBox + image dims.
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const letterPdf = Buffer.from(CertDownload.buildPdfFromJpeg(
    fakeJpeg, 3300, 2550, 792, 612)).toString('latin1');
  assert.ok(letterPdf.startsWith('%PDF-1.4'));
  assert.ok(letterPdf.includes('/MediaBox [0 0 792 612]'));
  assert.ok(letterPdf.includes('/Width 3300 /Height 2550'));
  assert.ok(letterPdf.includes('/Filter /DCTDecode'));
  assert.ok(letterPdf.includes('%%EOF'));
  const cardPdf = Buffer.from(CertDownload.buildPdfFromJpeg(
    fakeJpeg, 1050, 600, 252, 144)).toString('latin1');
  assert.ok(cardPdf.includes('/MediaBox [0 0 252 144]'));
  assert.ok(cardPdf.includes('/Width 1050 /Height 600'));
});

test('classes login always visible + downloads + feedback UI (markup)', () => {
  const classesHtml = readFileSync(
    new URL('../docs/classes.html', import.meta.url), 'utf8');
  const instructorsHtml = readFileSync(
    new URL('../docs/instructors.html', import.meta.url), 'utf8');
  for (const html of [classesHtml, instructorsHtml]) {
    assert.ok(html.includes('index.html#/student-login'),
      'See my certificates login in header');
    assert.ok(html.includes('index.html#/instructor-login'),
      'Instructor login in header');
    assert.ok(html.includes('public-header.js'),
      'logged-in header state script included');
  }
  const publicHeader = readFileSync(
    new URL('../docs/public-header.js', import.meta.url), 'utf8');
  for (const marker of ['Open portal', 'My certificates', 'Log out',
    'fls_portal_token', '/api/auth/me', '/api/auth/logout']) {
    assert.ok(publicHeader.includes(marker),
      `public-header missing ${marker}`);
  }
  const instructorsJs = readFileSync(
    new URL('../docs/instructors.js', import.meta.url), 'utf8');
  for (const marker of ['Send feedback', 'data-feedback-form',
    '/feedback', 'feedbackHtml', 'wireFeedback', 'hp-field']) {
    assert.ok(instructorsJs.includes(marker),
      `instructors.js missing ${marker}`);
  }
  const appJs = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  for (const marker of [
    'viewAdminInstructorFeedback', 'Instructor feedback',
    'data-feedback-badge', 'certDownloadMenuHtml', 'wireCertDownloads',
    'Letter PDF', 'Letter image', 'Business card PDF',
    'Business card image', 'studentCertDownloadData',
    'instructorCertDownloadData', 'Download certificate',
  ]) {
    assert.ok(appJs.includes(marker), `app.js missing ${marker}`);
  }
  const indexHtml = readFileSync(
    new URL('../docs/index.html', import.meta.url), 'utf8');
  assert.ok(indexHtml.includes('cert-download.js'));
});
