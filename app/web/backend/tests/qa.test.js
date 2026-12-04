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
    assert.strictEqual(t18.has_active_qa_return, true);
    assert.ok(t18.qa_returns_count >= 1);
    assert.ok(t18.latest_qa_return);
  }
});

test('Room Digest Mailer: Formats and queues 2-hour inactivity digest email', async () => {
  const { sendRoomDigestEmail } = require('../utils/mailer');
  const invalid = await sendRoomDigestEmail({ email: 'bad-email', projectName: 'Qash', projectId: 4, actorGroups: [], totalEvents: 0 });
  assert.strictEqual(invalid.success, false);

  const valid = await sendRoomDigestEmail({
    email: 'developer@example.com',
    recipientName: 'Edwin',
    projectName: 'Qash',
    projectId: 4,
    totalEvents: 2,
    actorGroups: [
      {
        actorUsername: 'edwin-esquivel-ADSO',
        actorName: 'Edwin',
        items: [
          { summary: 'Devolvió desde QA la tarea #18', created_at: new Date() },
          { summary: 'Agregó documento "Guía QA"', created_at: new Date() }
        ]
      }
    ]
  });
  assert.strictEqual(valid.success, true);
});
