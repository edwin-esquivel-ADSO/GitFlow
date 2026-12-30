const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const {
  extractTaskIds,
  findProjectsByRepo,
  upsertCommitRecord,
  syncProjectWithGitHub
} = require('../services/githubSync');
const { recordRoomActivity } = require('../services/activityDigest');
const { reviewCommit } = require('../services/commitReviewer');

const router = express.Router();

/**
 * Helper to apply task status progression from a commit or PR message
 */
async function applyTaskProgression(projectId, taskIds, message, { moveToReview = false } = {}) {
  let primaryTaskId = null;
  let updatedTask = null;

  for (const candidateId of taskIds) {
    const taskCheck = await db.query('SELECT * FROM tasks WHERE id = $1 AND project_id = $2', [candidateId, projectId]);
    if (taskCheck.rows.length === 0) continue;

    if (!primaryTaskId) primaryTaskId = candidateId;
    const currentTask = taskCheck.rows[0];
    const closeRegex = /(?:fix|fixes|fixed|close|closes|closed|resolve|resolves|resolvido)\s+#\d+/i;

    if (closeRegex.test(message) && currentTask.status !== 'DONE') {
      const res = await db.query(
        "UPDATE tasks SET status = 'DONE', is_archived = true, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *",
        [candidateId]
      );
      updatedTask = res.rows[0];
    } else if (moveToReview && (currentTask.status === 'TODO' || currentTask.status === 'IN_PROGRESS')) {
      const res = await db.query(
        "UPDATE tasks SET status = 'REVIEW', updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *",
        [candidateId]
      );
      updatedTask = res.rows[0];
    } else if (currentTask.status === 'TODO') {
      const res = await db.query(
        "UPDATE tasks SET status = 'IN_PROGRESS', updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *",
        [candidateId]
      );
      updatedTask = res.rows[0];
    }
  }

  return { primaryTaskId, updatedTask };
}

function isProdEnv() {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL === '1' || process.env.VERCEL_ENV === 'production';
}

function verifyGitHubSignature(req) {
  const secret = (process.env.GITHUB_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    if (isProdEnv()) {
      return { ok: false, status: 503, error: 'GITHUB_WEBHOOK_SECRET no configurado en producción.' };
    }
    return { ok: true, skipped: true };
  }

  const signature = req.headers['x-hub-signature-256'];
  if (!signature || typeof signature !== 'string' || !signature.startsWith('sha256=')) {
    return { ok: false, status: 401, error: 'Firma HMAC X-Hub-Signature-256 faltante o inválida.' };
  }

  const rawBody = req.rawBody ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, status: 401, error: 'Firma HMAC X-Hub-Signature-256 inválida.' };
  }

  return { ok: true };
}

/**
 * 1. POST /api/webhook/github
 * Listens for GitHub Webhook events (Push, Pull Request, Ping)
 */
router.post('/github', async (req, res) => {
  const sigCheck = verifyGitHubSignature(req);
  if (!sigCheck.ok) {
    return res.status(sigCheck.status).json({ error: sigCheck.error });
  }

  const event = req.headers['x-github-event'] || 'push';
  const payload = req.body || {};

  // Handle GitHub Ping event
  if (event === 'ping') {
    console.log('[GitHub Webhook] Received Ping event. Webhook is healthy.');
    return res.status(200).json({ message: 'Pong! Webhook configured successfully on GitFlow.' });
  }

  if (event !== 'push' && event !== 'pull_request') {
    return res.status(200).json({ message: `Ignored event: ${event}` });
  }

  try {
    const io = req.app.get('socketio');
    const repoFullName = payload.repository ? payload.repository.full_name : null;

    // Find all associated non-deleted projects in DB (case-insensitive & multi-repo aware)
    const matchedProjects = repoFullName ? await findProjectsByRepo(repoFullName) : [];
    if (matchedProjects.length === 0) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Repositorio no vinculado a ninguna sala activa.'
      });
    }

    // Handle Pull Request events (opened, synchronize, reopened, closed/merged)
    if (event === 'pull_request') {
      const pr = payload.pull_request || {};
      const action = payload.action || 'opened';
      const prAuthor = (pr.user && pr.user.login) || 'developer';
      const prText = `${pr.title || ''} ${pr.body || ''} ${(pr.head && pr.head.ref) || ''}`;
      const taskIds = extractTaskIds(prText);
      const isMerged = action === 'closed' && Boolean(pr.merged);

      const processed = [];

      for (const proj of matchedProjects) {
        const projectId = proj.id;

        const userRes = await db.query('SELECT id, username FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [prAuthor]);
        const userId = userRes.rows[0] ? userRes.rows[0].id : null;
        const canonicalAuthor = userRes.rows[0] ? userRes.rows[0].username : prAuthor;

        const { primaryTaskId, updatedTask } = await applyTaskProgression(
          projectId,
          taskIds,
          prText,
          { moveToReview: action === 'opened' || action === 'reopened' }
        );

        // If PR is merged and has a merge commit SHA, upsert it immediately
        if (isMerged && pr.merge_commit_sha) {
          const mergeMsg = `Merge pull request #${pr.number} from ${(pr.head && pr.head.ref) || 'branch'}: ${pr.title || ''}`.trim();
          const mergeUrl = payload.repository
            ? `${payload.repository.html_url}/commit/${pr.merge_commit_sha}`
            : pr.html_url || '';

          const { commit: savedCommit } = await upsertCommitRecord({
            projectId,
            taskId: primaryTaskId,
            userId,
            hash: pr.merge_commit_sha,
            message: mergeMsg,
            authorName: canonicalAuthor,
            url: mergeUrl,
            timestamp: pr.merged_at ? new Date(pr.merged_at) : new Date()
          });

          if (savedCommit) {
            processed.push(savedCommit);
            if (io) {
              io.to(`project_${projectId}`).emit('new_commit', {
                commit: savedCommit,
                task_id: primaryTaskId,
                task: updatedTask,
                author: { username: canonicalAuthor, avatar_url: `https://github.com/${canonicalAuthor}.png` },
                repo: repoFullName,
                received_at: new Date()
              });
            }
          }
        }

        if (io) {
          io.to(`project_${projectId}`).emit('pull_request_event', {
            projectId,
            action: isMerged ? 'merged' : action,
            number: pr.number,
            title: pr.title,
            html_url: pr.html_url,
            author: canonicalAuthor
          });
          if (updatedTask) {
            io.to(`project_${projectId}`).emit('task_status_changed', updatedTask);
          }
        }

        // Sync PR branch/merge commits immediately in background
        syncProjectWithGitHub(projectId, { force: true, io }).catch(err =>
          console.warn('[Webhook PR Sync Warn]:', err.message)
        );

        recordRoomActivity({
          projectId,
          actorUserId: userId,
          actionType: isMerged ? 'PR_MERGED' : 'PR_EVENT',
          summary: `PR #${pr.number || '?'} (${isMerged ? 'merged' : action}): "${pr.title || ''}"`,
          metadata: { prNumber: pr.number, action }
        }).catch(() => {});
      }

      return res.status(200).json({
        success: true,
        event: 'pull_request',
        action: isMerged ? 'merged' : action,
        commits: processed,
        message: `Pull Request #${pr.number || '?'} (${isMerged ? 'merged' : action}) procesado.`
      });
    }

    // Handle Push events
    const commits = payload.commits || [];
    if (commits.length === 0) {
      return res.status(200).json({ message: 'No commits in payload to process.' });
    }

    const processed = [];

    for (const proj of matchedProjects) {
      const projectId = proj.id;

      for (const commit of commits) {
        const commitHash = (commit.id || commit.sha || 'hash_' + Date.now()).substring(0, 7).toLowerCase();
        const commitMessage = commit.message || 'Sin mensaje de commit';
        const firstLineMsg = commitMessage.split('\n')[0].trim();
        const commitUrl = commit.url || (payload.repository ? `${payload.repository.html_url}/commit/${commit.id}` : '');
        const rawAuthor = (commit.author && (commit.author.username || commit.author.name)) || 'developer';
        const commitTimestamp = commit.timestamp ? new Date(commit.timestamp) : new Date();

        const userRes = await db.query('SELECT id, username FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [rawAuthor]);
        const userId = userRes.rows[0] ? userRes.rows[0].id : null;
        const authorUsername = userRes.rows[0] ? userRes.rows[0].username : rawAuthor;

        const taskIds = extractTaskIds(commitMessage);
        const { primaryTaskId: taskId, updatedTask } = await applyTaskProgression(projectId, taskIds, commitMessage);

        const { commit: savedCommit } = await upsertCommitRecord({
          projectId,
          taskId,
          userId,
          hash: commitHash,
          message: firstLineMsg,
          authorName: authorUsername,
          url: commitUrl,
          timestamp: commitTimestamp
        });

        if (savedCommit) {
          processed.push(savedCommit);

          recordRoomActivity({
            projectId,
            actorUserId: userId,
            actionType: 'WEBHOOK_COMMIT',
            summary: `Push GitHub ${commitHash}${taskId ? ` (#${taskId})` : ''}: "${firstLineMsg}"`,
            metadata: { hash: commitHash, taskId }
          }).catch(() => {});

          // Automatic hybrid static + optional Gemini AI review (non-blocking, max 3 latest commits per push)
          if (processed.length <= 3) {
            reviewCommit({
              projectId,
              commitHash,
              repo: repoFullName,
              triggerEmail: true
            }).catch(err => console.warn('[Webhook Auto-Review Warn]:', err.message));
          }

          if (io) {
            const eventPayload = {
              commit: savedCommit,
              task_id: taskId,
              task: updatedTask,
              author: {
                username: authorUsername,
                avatar_url: `https://github.com/${authorUsername}.png`
              },
              repo: repoFullName,
              received_at: new Date()
            };

            io.emit('new_commit', eventPayload);
            io.to(`project_${projectId}`).emit('new_commit', eventPayload);

            if (updatedTask) {
              io.emit('task_status_changed', updatedTask);
              io.to(`project_${projectId}`).emit('task_status_changed', updatedTask);
            }
          }
        }
      }
    }

    console.log(`[GitHub Webhook] Processed ${processed.length} commit(s) successfully.`);

    return res.status(200).json({
      success: true,
      message: `${processed.length} commit(s) vinculados y telemetría transmitida.`,
      commits: processed
    });
  } catch (error) {
    console.error('[GitHub Webhook Error]:', error.message);
    return res.status(500).json({
      error: 'Error al procesar el webhook de GitHub.',
      details: error.message
    });
  }
});

/**
 * 2. POST /api/webhook/simulate
 * Developer endpoint to simulate GitHub commits without configuring ngrok/smee.
 */
router.post('/simulate', async (req, res) => {
  if (isProdEnv()) {
    return res.status(403).json({
      error: 'El endpoint de simulación está deshabilitado en producción por seguridad.'
    });
  }
  const {
    message = 'feat: telemetría en tiempo real #3',
    author = 'edwin-esquivel',
    repo = 'edwin-esquivel-ADSO/GitFlow',
    taskId = 3
  } = req.body;

  const mockPayload = {
    repository: {
      full_name: repo,
      html_url: `https://github.com/${repo}`
    },
    commits: [
      {
        id: Math.random().toString(16).substring(2, 9) + 'f0a1',
        message: message.includes('#') ? message : `${message} #${taskId}`,
        timestamp: new Date().toISOString(),
        url: `https://github.com/${repo}/commit/sim_${Date.now()}`,
        author: {
          username: author,
          name: author
        }
      }
    ]
  };

  req.body = mockPayload;
  req.headers['x-github-event'] = 'push';

  // Delegate to webhook handler
  return router.handle(req, res);
});

module.exports = router;
