const test = require('node:test');
const assert = require('node:assert');
const db = require('../db');

test('QA Review: Approve task moves it to DONE with notes and timestamp', async () => {
  const approvalNote = 'Aprobado en QA: Todas las pruebas pasaron satisfactoriamente.';
  const updateRes = await db.query(`
    UPDATE tasks 
    SET status = 'DONE', 
        is_archived = true, 
        completed_at = CURRENT_TIMESTAMP,
        completion_notes = $1,
        updated_at = CURRENT_TIMESTAMP 
    WHERE id = $2 
    RETURNING id, status, is_archived, completed_at, completion_notes
  `, [approvalNote, 2]);

  assert.ok(updateRes.rows.length > 0);
  const task = updateRes.rows[0];
  assert.strictEqual(task.status, 'DONE');
  assert.strictEqual(task.is_archived, true);
  assert.ok(task.completed_at !== null);
  assert.strictEqual(task.completion_notes, approvalNote);
});

test('QA Review: Reject/Return task sends it back to IN_PROGRESS with requested changes', async () => {
  const feedback = 'Ajustes solicitados: Corregir contraste en modo claro.';
  const updateRes = await db.query(`
    UPDATE tasks 
    SET status = 'IN_PROGRESS', 
        is_archived = false, 
        completed_at = NULL,
        completion_notes = $1,
        updated_at = CURRENT_TIMESTAMP 
    WHERE id = $2 
    RETURNING id, status, is_archived, completed_at, completion_notes
  `, [feedback, 2]);

  assert.ok(updateRes.rows.length > 0);
  const task = updateRes.rows[0];
  assert.strictEqual(task.status, 'IN_PROGRESS');
  assert.strictEqual(task.is_archived, false);
  assert.strictEqual(task.completed_at, null);
  assert.strictEqual(task.completion_notes, feedback);
});

test('QA Rounds Service: Attaches immutable qa_events and active return state cleanly', async () => {
  const { attachTaskMetadata } = require('../services/qaService');
  const tasksRes = await db.query('SELECT * FROM tasks WHERE project_id = $1 ORDER BY id ASC', [4]);
  const enriched = await attachTaskMetadata(4, tasksRes.rows);
  assert.ok(Array.isArray(enriched));
  const t18 = enriched.find(t => t.id === 18);
  if (t18) {
    assert.ok(Array.isArray(t18.qa_events));
    assert.ok(t18.qa_events.length >= 2);
    assert.strictEqual(typeof t18.has_active_qa_return, 'boolean');
    assert.ok(t18.qa_returns_count >= 1);
    assert.ok(t18.latest_qa_return);
  }
});

test('Room Digest Mailer: Formats corporate light inactivity digest without dark neon styling', async () => {
  const { sendRoomDigestEmail } = require('../utils/mailer');
  const invalid = await sendRoomDigestEmail({ email: 'bad-email', projectName: 'Qash', projectId: 4, actorGroups: [], totalEvents: 0 });
  assert.strictEqual(invalid.success, false);

  const valid = await sendRoomDigestEmail({
    email: 'developer@example.com',
    recipientName: 'Alejo | Stack',
    projectName: 'Qash',
    projectId: 4,
    totalEvents: 2,
    inactivityHours: 3,
    githubRepo: 'edwin-esquivel-ADSO/Qash',
    roomStats: { todo: 2, inProgress: 3, review: 1, done: 6 },
    actorGroups: [
      {
        actorUsername: 'covaleda402',
        actorName: 'Jose Covaleda',
        items: [
          {
            action_type: 'COMMIT_LINKED',
            summary: 'Vinculó commit #eb055e6: https://github.com/edwin-esquivel-ADSO/Qash/pull/11',
            created_at: new Date()
          },
          {
            action_type: 'QA_RETURNED',
            summary: 'Devolvió desde QA la tarea #18 ("B1"): Ajustes solicitados en validaciones',
            created_at: new Date()
          }
        ]
      }
    ]
  });
  assert.strictEqual(valid.success, true);
  assert.ok(valid.html.includes('#F4F5F7'));
  assert.ok(valid.html.includes('#FFFFFF'));
  assert.ok(!valid.html.includes('#0b0f19'));
  assert.ok(!valid.html.includes('compromisos realizados'));
  assert.ok(valid.html.includes('Cambios solicitados en QA:'));
  assert.ok(valid.html.includes('Estado actual de la sala'));
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(valid.subject));
});

test('Commit Reviewer: Masks secrets and flags static security/bug issues accurately', () => {
  const { maskSecrets, runStaticChecks } = require('../services/commitReviewer');

  const masked = maskSecrets('const t = "ghp_1234567890abcdefghij12345"; const d = "postgresql://user:pass@host/db";');
  assert.ok(masked.includes('ghp_[REDACTED]'));
  assert.ok(masked.includes('postgresql://[REDACTED]'));

  const findings = runStaticChecks([
    {
      filename: 'src/auth.js',
      patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const x = eval(userInput);\n+debugger;'
    },
    {
      filename: 'src/security.js',
      patch: '@@ -1,1 +1,1 @@\n+// fail-closed validation handled properly'
    }
  ]);
  assert.strictEqual(findings.length, 2);
  assert.strictEqual(findings[0].type, 'SECURITY');
  assert.strictEqual(findings[0].file, 'src/auth.js');
  assert.strictEqual(findings[1].type, 'BUG');
});

test('Task Assigned & Commit Review Mailers: Produce clean light corporate HTML', async () => {
  const { sendTaskAssignedEmail, sendCommitReviewEmail } = require('../utils/mailer');
  const tMail = await sendTaskAssignedEmail({
    email: 'dev@example.com',
    recipientName: 'Jose',
    assignedByUsername: 'edwin-esquivel-ADSO',
    projectName: 'Qash',
    projectId: 4,
    taskId: 28,
    taskTitle: 'Revisar historial móvil',
    priority: 'HIGH',
    instructions: '1. Corregir filtro.'
  });
  assert.strictEqual(tMail.success, true);
  assert.ok(tMail.html.includes('#F4F5F7'));

  const rMail = await sendCommitReviewEmail({
    email: 'dev@example.com',
    recipientName: 'Jose',
    projectName: 'Qash',
    projectId: 4,
    commitHash: 'abc1234',
    commitMessage: 'feat: prueba',
    status: 'ISSUE',
    summary: 'Se encontró un hallazgo de seguridad.',
    engine: 'static',
    findings: [
      { type: 'SECURITY', severity: 'HIGH', file: 'src/api.js', line: 10, problem: 'Uso de eval()', howToFix: 'Usar JSON.parse()' }
    ]
  });
  assert.strictEqual(rMail.success, true);
  assert.ok(rMail.html.includes('Cómo solucionarlo:'));
});
