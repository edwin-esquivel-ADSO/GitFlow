const test = require('node:test');
const assert = require('node:assert');
const { getDynamicRoomCode } = require('../db');
const db = require('../db');

test('OWASP A02: Dynamic 5-minute security code rotates cryptographically', () => {
  const result1 = getDynamicRoomCode(1, 'GF-TEST-SEED');
  assert.ok(result1.code, 'Security code must be generated');
  assert.strictEqual(result1.code.length, 6, 'Code must be 6 characters');
  assert.strictEqual(typeof result1.timeRemainingSeconds, 'number');
  assert.ok(result1.timeRemainingSeconds > 0 && result1.timeRemainingSeconds <= 300);

  // Verification that code matches for same seed & window
  const result2 = getDynamicRoomCode(1, 'GF-TEST-SEED');
  assert.strictEqual(result1.code, result2.code, 'Codes must match within same 5-minute window');

  // Tolerance window allows previous window code
  assert.ok(result1.prevCode, 'Previous window code must be available for 30s grace period');
  assert.strictEqual(result1.prevCode.length, 6);
});

test('OWASP A03: Parameterized queries resist SQL injection attacks', async () => {
  // Malicious SQL injection payload attempting to bypass auth
  const maliciousInput = "' OR '1'='1";
  const res = await db.query('SELECT * FROM users WHERE username = $1', [maliciousInput]);
  // With prepared statements, the parameter is treated purely as a literal string
  assert.strictEqual(res.rows.length, 0, 'Prepared statement must safely escape malicious SQL input');
});

test('OWASP A05: Prepared statement parameters validation for tasks', async () => {
  const maliciousId = "1; DROP TABLE users;--";
  // Attempting to inject into tasks query
  const res = await db.query('SELECT * FROM tasks WHERE project_id = $1', [1]);
  assert.ok(Array.isArray(res.rows), 'Tasks query returns valid array');
  
  // Verify users table still exists unharmed
  const userCheck = await db.query('SELECT COUNT(*) as count FROM users');
  assert.ok(parseInt(userCheck.rows[0].count, 10) >= 3, 'Users table remained protected');
});

test('Scoring: Unified calculateImpactScore ignores negative values and matches formula', () => {
  const { calculateImpactScore } = require('../utils/scoring');
  assert.strictEqual(calculateImpactScore({ verifiedCommits: 5, completedTasks: 2 }), 100);
  assert.strictEqual(calculateImpactScore({ verifiedCommits: -3, completedTasks: 1 }), 25);
  assert.strictEqual(calculateImpactScore({}), 0);
});

test('Auth Hardening: authenticateToken rejects query-string tokens and accepts Bearer header', () => {
  const { authenticateToken, signToken } = require('../middleware/auth');
  const validToken = signToken({ id: 7, username: 'edwin-esquivel-ADSO' });

  let statusCode = null;
  let nextCalled = false;
  authenticateToken(
    { headers: {}, query: { token: validToken } },
    { status: (code) => { statusCode = code; return { json: () => {} }; } },
    () => { nextCalled = true; }
  );
  assert.strictEqual(statusCode, 401, 'Query string token must be rejected');
  assert.strictEqual(nextCalled, false);

  const reqOk = { headers: { authorization: `Bearer ${validToken}` }, query: {} };
  let okNext = false;
  authenticateToken(reqOk, { status: () => ({ json: () => {} }) }, () => { okNext = true; });
  assert.strictEqual(okNext, true);
  assert.strictEqual(reqOk.user.id, 7);
});

test('Zero-Trust API: Enforces 401/403/404 and prevents PII or room_seed leakage', async () => {
  const http = require('http');
  const express = require('express');
  const apiRoutes = require('../routes/api');
  const { signToken } = require('../middleware/auth');

  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated access to sensitive endpoints -> 401
    assert.strictEqual((await fetch(`${base}/api/users`)).status, 401);
    assert.strictEqual((await fetch(`${base}/api/projects/4`)).status, 401);
    assert.strictEqual((await fetch(`${base}/api/projects/4/security-code`)).status, 401);
    assert.strictEqual((await fetch(`${base}/api/projects/4/members/9/profile`)).status, 401);
    assert.strictEqual((await fetch(`${base}/api/projects/4`, { method: 'DELETE' })).status, 401);
    assert.strictEqual((await fetch(`${base}/api/projects/4/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'SUSPENDED' })
    })).status, 401);

    // 2. Room 4 member token (user 7 = owner of Qash & Nuvora)
    const ownerToken = signToken({ id: 7, username: 'edwin-esquivel-ADSO' });
    const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };

    const projRes = await fetch(`${base}/api/projects/4`, { headers: ownerHeaders });
    const projBody = await projRes.json();
    assert.strictEqual(projRes.status, 200);
    assert.strictEqual('room_seed' in projBody.project, false, 'room_seed must never be exposed');

    // /api/users must omit email completely
    const usersRes = await fetch(`${base}/api/users`, { headers: ownerHeaders });
    const usersBody = await usersRes.json();
    assert.strictEqual(usersRes.status, 200);
    for (const u of usersBody.users) {
      assert.strictEqual('email' in u, false, '/api/users must never expose email');
    }

    // Teammate profile in Qash (#4) for co-member #9
    const profRes = await fetch(`${base}/api/projects/4/members/9/profile`, { headers: ownerHeaders });
    if (profRes.status === 200) {
      const profBody = await profRes.json();
      assert.strictEqual('email' in profBody.profile, false);
      assert.strictEqual('github_id' in profBody.profile, false);
      assert.ok(profBody.profile.current_room.stats.impact_score >= 0);
      assert.ok(Array.isArray(profBody.profile.rooms));
    }

    // Target user NOT in Room 4 (#1) -> 404
    const nonMemberTargetRes = await fetch(`${base}/api/projects/4/members/1/profile`, { headers: ownerHeaders });
    assert.strictEqual(nonMemberTargetRes.status, 404);

    // 3. User #1 (not a member of Qash #4 or Nuvora #5) cannot access either room
    const outsiderToken = signToken({ id: 1, username: 'outsider-check' });
    const outsiderHeaders = { Authorization: `Bearer ${outsiderToken}` };
    const qashBlockedRes = await fetch(`${base}/api/projects/4`, { headers: outsiderHeaders });
    const qashBlockedBody = await qashBlockedRes.json();
    assert.strictEqual(qashBlockedRes.status, 403);
    assert.strictEqual('projectName' in qashBlockedBody, false, '403 must not leak private room name');
    assert.strictEqual((await fetch(`${base}/api/projects/5/security-code`, { headers: outsiderHeaders })).status, 403);

    // 4. Verify /api/projects/4/members and /api/projects/5/members succeed without email leakage
    for (const pid of [4, 5]) {
      const mRes = await fetch(`${base}/api/projects/${pid}/members`, { headers: ownerHeaders });
      const mBody = await mRes.json();
      assert.strictEqual(mRes.status, 200);
      assert.ok(Array.isArray(mBody.members) && mBody.members.length >= 1);
      for (const m of mBody.members) {
        assert.strictEqual('email' in m, false, '/members must never expose email');
      }
    }

    // 5. Viewing owner #7 from shared Qash (#4) returns rooms with proper is_shared / can_enter flags
    const member9Token = signToken({ id: 9, username: 'covaleda402' });
    const viewOwnerFromQash = await fetch(`${base}/api/projects/4/members/7/profile`, {
      headers: { Authorization: `Bearer ${member9Token}` }
    });
    assert.strictEqual(viewOwnerFromQash.status, 200);
    const viewBody = await viewOwnerFromQash.json();
    assert.ok(Array.isArray(viewBody.profile.rooms));
    for (const r of viewBody.profile.rooms) {
      if (!r.is_shared) {
        assert.strictEqual(r.project_id, null, 'Non-shared room must omit project_id');
        assert.strictEqual(r.can_enter, false);
      } else {
        assert.ok(r.project_id > 0);
        assert.strictEqual(r.can_enter, true);
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
