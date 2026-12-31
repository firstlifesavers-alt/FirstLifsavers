// Tests for the First LifeSavers portal Worker.
// Runs the real schema.sql in node:sqlite behind a D1-compatible wrapper,
// and a Map-backed fake R2. Run: node --test tests/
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

function makeFakeR2() {
  const store = new Map();
  return {
    _store: store,
    async put(key, value, options) {
      const bytes = value instanceof ArrayBuffer
        ? new Uint8Array(value) : new Uint8Array(value);
      store.set(key, { bytes, contentType: options?.httpMetadata?.contentType });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        httpMetadata: { contentType: entry.contentType },
        async arrayBuffer() {
          return entry.bytes.buffer.slice(
            entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
        },
      };
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    DB: makeFakeD1(),
    PROOFS: makeFakeR2(),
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
    body: { name: `Inst ${email}`, email, phone: '555-0111', password: 'instpass1' },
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
    body: { name: 'Dupe', email: 'pending@example.com', password: 'password1' },
  });
  assert.equal(dupe.status, 409);

  const shortPw = await req(env, 'POST', '/api/auth/signup-instructor', {
    body: { name: 'Short', email: 'short@example.com', password: 'abc' },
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
  // Stored in R2 under qualifications/<id>/<filename>.
  assert.ok([...env.PROOFS._store.keys()]
    .some((k) => k === `qualifications/${sub.json.item.id}/card.pdf`));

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
    body: { name: 'Temp Inst', email: 'temp@example.com', phone: '555-7' },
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
    body: { name: 'Bad', email: 'not-an-email', password: 'password1' },
  });
  assert.equal(badEmail.status, 400);
});
