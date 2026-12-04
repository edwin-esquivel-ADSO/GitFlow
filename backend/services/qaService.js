const db = require('../db');

/**
 * Computes round state and attaches commits + immutable qa_events to tasks.
 */
async function attachTaskMetadata(projectId, tasksList) {
  if (!Array.isArray(tasksList) || tasksList.length === 0) return tasksList;

  const [commitsRes, eventsRes] = await Promise.all([
    db.query(
      `SELECT id, task_id, hash, message, author_name, url, timestamp
       FROM commits
       WHERE project_id = $1 AND task_id IS NOT NULL
       ORDER BY timestamp DESC`,
      [projectId]
    ),
    db.query(
      `SELECT e.id, e.task_id, e.project_id, e.round_number, e.event_type,
              e.actor_user_id, e.content, e.commit_hash, e.created_at,
              u.username AS actor_username,
              u.name AS actor_name,
              COALESCE(u.custom_avatar, u.avatar_url) AS actor_avatar
       FROM task_qa_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.project_id = $1
       ORDER BY e.round_number ASC, e.created_at ASC, e.id ASC`,
      [projectId]
    ).catch(() => ({ rows: [] }))
  ]);

  const commitsByTask = new Map();
  for (const c of commitsRes.rows) {
    const tid = Number(c.task_id);
    if (!commitsByTask.has(tid)) commitsByTask.set(tid, []);
    commitsByTask.get(tid).push(c);
  }

  const eventsByTask = new Map();
  for (const ev of eventsRes.rows) {
    const tid = Number(ev.task_id);
    if (!eventsByTask.has(tid)) eventsByTask.set(tid, []);
    eventsByTask.get(tid).push(ev);
  }

  return tasksList.map(t => {
    const tid = Number(t.id);
    const taskCommits = commitsByTask.get(tid) || [];
    const qaEvents = eventsByTask.get(tid) || [];

    const maxRound = qaEvents.reduce((m, e) => Math.max(m, Number(e.round_number) || 1), 1);
    const returns = qaEvents.filter(e => e.event_type === 'QA_RETURNED');
    const latestReturn = returns.length > 0 ? returns[returns.length - 1] : null;
    const approvals = qaEvents.filter(e => e.event_type === 'QA_APPROVED');
    const latestApproval = approvals.length > 0 ? approvals[approvals.length - 1] : null;

    // An active QA return means the last QA lifecycle event was QA_RETURNED (has not been resubmitted or approved yet)
    const lifecycleEvents = qaEvents.filter(e =>
      e.event_type === 'QA_RETURNED' || e.event_type === 'SENT_TO_QA' || e.event_type === 'QA_APPROVED'
    );
    const lastLifecycle = lifecycleEvents.length > 0 ? lifecycleEvents[lifecycleEvents.length - 1] : null;
    const hasActiveQaReturn = Boolean(lastLifecycle && lastLifecycle.event_type === 'QA_RETURNED');

    // Current working round increments after a QA_RETURNED once developer adds correction or resends
    const currentRound = hasActiveQaReturn ? Math.max(maxRound + 1, returns.length + 1) : maxRound;

    return {
      ...t,
      commits: taskCommits,
      commits_count: taskCommits.length || parseInt(t.commits_count, 10) || 0,
      qa_events: qaEvents,
      current_round: currentRound,
      qa_returns_count: returns.length,
      latest_qa_return: latestReturn,
      latest_qa_approval: latestApproval,
      has_active_qa_return: hasActiveQaReturn
    };
  });
}

/**
 * Fetches all QA events for a single task and determines current round number.
 */
async function getTaskQaContext(taskId) {
  const [eventsRes, latestCommitRes] = await Promise.all([
    db.query(
      `SELECT e.*, u.username AS actor_username, u.name AS actor_name
       FROM task_qa_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.task_id = $1
       ORDER BY e.round_number ASC, e.created_at ASC, e.id ASC`,
      [taskId]
    ).catch(() => ({ rows: [] })),
    db.query(
      'SELECT hash FROM commits WHERE task_id = $1 ORDER BY timestamp DESC LIMIT 1',
      [taskId]
    ).catch(() => ({ rows: [] }))
  ]);

  const events = eventsRes.rows || [];
  const latestCommitHash = latestCommitRes.rows[0]?.hash || null;

  const lifecycleEvents = events.filter(e =>
    e.event_type === 'QA_RETURNED' || e.event_type === 'SENT_TO_QA' || e.event_type === 'QA_APPROVED'
  );
  const lastLifecycle = lifecycleEvents.length > 0 ? lifecycleEvents[lifecycleEvents.length - 1] : null;
  const hasActiveQaReturn = Boolean(lastLifecycle && lastLifecycle.event_type === 'QA_RETURNED');
  const maxRound = events.reduce((m, e) => Math.max(m, Number(e.round_number) || 1), 1);

  return {
    events,
    latestCommitHash,
    hasActiveQaReturn,
    maxRound,
    nextRound: hasActiveQaReturn ? maxRound + 1 : maxRound
  };
}

/**
 * Inserts an immutable QA lifecycle event into task_qa_events.
 */
async function recordQaEvent({
  taskId,
  projectId,
  roundNumber = 1,
  eventType,
  actorUserId = null,
  content = '',
  commitHash = null
}) {
  try {
    const res = await db.query(
      `INSERT INTO task_qa_events (task_id, project_id, round_number, event_type, actor_user_id, content, commit_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [taskId, projectId, roundNumber, eventType, actorUserId, content || null, commitHash || null]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.warn('[QA Event Insert Warn]:', err.message);
    return null;
  }
}

module.exports = {
  attachTaskMetadata,
  getTaskQaContext,
  recordQaEvent
};
