const db = require('../db');
const { sendRoomDigestEmail } = require('../utils/mailer');

const DEFAULT_INACTIVITY_HOURS = 2;
const FLUSH_THROTTLE_MS = 5 * 60 * 1000;
let lastAutoFlushCheck = 0;

/**
 * Queues a room activity event for the 2-hour inactivity digest email.
 */
async function recordRoomActivity({
  projectId,
  actorUserId = null,
  actionType,
  summary,
  metadata = {}
}) {
  if (!projectId || !summary) return null;
  try {
    const res = await db.query(
      `INSERT INTO room_activity_queue (project_id, actor_user_id, action_type, summary, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING *`,
      [projectId, actorUserId, actionType || 'ROOM_UPDATE', summary, JSON.stringify(metadata || {})]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.warn('[ActivityDigest Queue Warn]:', err.message);
    return null;
  }
}

/**
 * Finds rooms that have pending events AND have had zero new activity for >= inactivityHours,
 * claims those events atomically, groups them by actor, and sends one digest email per member.
 */
async function flushDueRoomDigests({ inactivityHours = DEFAULT_INACTIVITY_HOURS, forceProjectId = null } = {}) {
  if (process.env.NODE_ENV === 'test') {
    return { flushedRooms: 0, emailsSent: 0, skippedTest: true };
  }

  let dueRoomsRes;
  if (forceProjectId) {
    dueRoomsRes = await db.query(
      `SELECT DISTINCT project_id
       FROM room_activity_queue
       WHERE emailed_at IS NULL AND project_id = $1`,
      [forceProjectId]
    );
  } else {
    dueRoomsRes = await db.query(
      `SELECT project_id
       FROM room_activity_queue
       WHERE emailed_at IS NULL
       GROUP BY project_id
       HAVING MAX(created_at) <= NOW() - ($1 * INTERVAL '1 hour')`,
      [inactivityHours]
    );
  }

  if (!dueRoomsRes.rows || dueRoomsRes.rows.length === 0) {
    return { flushedRooms: 0, emailsSent: 0 };
  }

  let flushedRooms = 0;
  let emailsSent = 0;

  for (const row of dueRoomsRes.rows) {
    const projectId = Number(row.project_id);
    const client = await db.pool.connect();
    let claimedEvents = [];
    let project = null;
    let recipients = [];

    try {
      await client.query('BEGIN');

      const projRes = await client.query(
        "SELECT id, name, owner_id, status FROM projects WHERE id = $1 AND (status IS NULL OR status != 'DELETED')",
        [projectId]
      );
      if (projRes.rows.length === 0) {
        await client.query('UPDATE room_activity_queue SET emailed_at = CURRENT_TIMESTAMP WHERE project_id = $1 AND emailed_at IS NULL', [projectId]);
        await client.query('COMMIT');
        continue;
      }
      project = projRes.rows[0];

      const claimRes = await client.query(
        `WITH claimed AS (
           UPDATE room_activity_queue
           SET emailed_at = CURRENT_TIMESTAMP
           WHERE project_id = $1 AND emailed_at IS NULL
           RETURNING *
         )
         SELECT c.*, u.username AS actor_username, u.name AS actor_name
         FROM claimed c
         LEFT JOIN users u ON u.id = c.actor_user_id
         ORDER BY c.created_at ASC, c.id ASC`,
        [projectId]
      );
      claimedEvents = claimRes.rows;

      if (claimedEvents.length === 0) {
        await client.query('COMMIT');
        continue;
      }

      const recRes = await client.query(
        `SELECT DISTINCT u.id, u.username, u.name, u.email
         FROM users u
         WHERE (u.id = $2 OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = $1 AND pm.user_id = u.id))
           AND u.email IS NOT NULL AND TRIM(u.email) != ''`,
        [projectId, project.owner_id]
      );
      recipients = recRes.rows;

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[ActivityDigest Claim Error]:', err.message);
      continue;
    } finally {
      client.release();
    }

    // Group events by actor
    const groupsMap = new Map();
    for (const ev of claimedEvents) {
      const key = ev.actor_user_id ? `u_${ev.actor_user_id}` : 'system';
      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          actorUsername: ev.actor_username || 'sistema',
          actorName: ev.actor_name || ev.actor_username || 'Equipo GitFlow',
          items: []
        });
      }
      groupsMap.get(key).items.push({
        action_type: ev.action_type,
        summary: ev.summary,
        created_at: ev.created_at
      });
    }

    const actorGroups = Array.from(groupsMap.values());
    const seenEmails = new Set();

    const results = await Promise.allSettled(
      recipients
        .filter(r => {
          const clean = String(r.email || '').trim().toLowerCase();
          if (!clean || seenEmails.has(clean)) return false;
          seenEmails.add(clean);
          return true;
        })
        .map(r =>
          sendRoomDigestEmail({
            email: r.email.trim(),
            recipientName: r.name || r.username,
            projectName: project.name,
            projectId,
            actorGroups,
            totalEvents: claimedEvents.length
          })
        )
    );

    const sentCount = results.filter(r => r.status === 'fulfilled' && r.value?.success).length;
    flushedRooms++;
    emailsSent += sentCount;
  }

  return { flushedRooms, emailsSent };
}

/**
 * Throttled non-blocking check suitable for serverless request hooks.
 */
function maybeFlushDueRoomDigests() {
  if (process.env.NODE_ENV === 'test' || !db.pool) return;
  const now = Date.now();
  if (now - lastAutoFlushCheck < FLUSH_THROTTLE_MS) return;
  lastAutoFlushCheck = now;

  flushDueRoomDigests({ inactivityHours: DEFAULT_INACTIVITY_HOURS }).catch(err =>
    console.warn('[ActivityDigest AutoFlush Warn]:', err.message)
  );
}

module.exports = {
  recordRoomActivity,
  flushDueRoomDigests,
  maybeFlushDueRoomDigests
};
