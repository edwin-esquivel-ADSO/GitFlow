const axios = require('axios');
const db = require('../db');

const AUTO_SYNC_COOLDOWN_MS = 30 * 1000;
const lastSyncMap = new Map();
const cachedPullRequestsMap = new Map();

function buildGitHubHeaders() {
  const headers = {
    'User-Agent': 'GitFlow-Platform',
    Accept: 'application/vnd.github+json'
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

/**
 * Extracts task IDs (#123) from commit messages or PR titles/bodies
 * while ignoring GitHub PR references like "Merge pull request #2" or "PR #2".
 */
function extractTaskIds(text) {
  if (!text) return [];
  const sanitized = String(text)
    .replace(/\b(?:merge\s+)?pull\s+request\s+#\d+\b/gi, '')
    .replace(/\bpr\s+#\d+\b/gi, '');
  const matches = [...sanitized.matchAll(/#(\d+)/g)];
  const ids = [];
  for (const m of matches) {
    const num = parseInt(m[1], 10);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) {
      ids.push(num);
    }
  }
  return ids;
}

/**
 * Parses comma-separated GitHub repo slugs from a project record.
 */
function parseProjectRepos(githubRepoStr) {
  return String(githubRepoStr || '')
    .split(',')
    .map(r =>
      r
        .trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/^git@github\.com:/i, '')
        .replace(/\.git$/i, '')
        .replace(/^\/+|\/+$/g, '')
    )
    .filter(Boolean);
}

/**
 * Finds all non-deleted projects connected to a given owner/repo slug.
 */
async function findProjectsByRepo(repoFullName) {
  if (!repoFullName) return [];
  const target = String(repoFullName).trim().toLowerCase();
  const res = await db.query(
    `SELECT * FROM projects
     WHERE (status IS NULL OR status != 'DELETED')
       AND LOWER(github_repo) LIKE '%' || $1 || '%'
     ORDER BY id ASC`,
    [target]
  );
  return res.rows.filter(p =>
    parseProjectRepos(p.github_repo).some(r => r.toLowerCase() === target)
  );
}

/**
 * Upserts a commit into PostgreSQL without duplicating existing records.
 * Returns { commit, isNew }
 */
async function upsertCommitRecord({
  projectId,
  taskId = null,
  userId = null,
  hash,
  message,
  authorName,
  url,
  timestamp
}) {
  const shortHash = String(hash || '').trim().substring(0, 7).toLowerCase();
  if (!shortHash) return { commit: null, isNew: false };

  const existing = await db.query(
    'SELECT id, task_id FROM commits WHERE project_id = $1 AND LOWER(hash) = LOWER($2) LIMIT 1',
    [projectId, shortHash]
  );
  const isNew = existing.rows.length === 0;

  const res = await db.query(
    `INSERT INTO commits (project_id, task_id, user_id, hash, message, author_name, url, timestamp)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (project_id, hash) DO UPDATE
     SET task_id = COALESCE(commits.task_id, EXCLUDED.task_id),
         user_id = COALESCE(commits.user_id, EXCLUDED.user_id),
         url = CASE WHEN commits.url IS NULL OR commits.url = '' THEN EXCLUDED.url ELSE commits.url END
     RETURNING *`,
    [
      projectId,
      taskId,
      userId,
      shortHash,
      message || 'Commit de GitHub',
      authorName || 'developer',
      url || '',
      timestamp || new Date()
    ]
  );

  return { commit: res.rows[0] || null, isNew };
}

/**
 * Syncs commits across branches and Pull Requests from GitHub API for a project.
 */
async function syncProjectWithGitHub(projectId, { force = false, io = null } = {}) {
  const now = Date.now();
  const lastSync = lastSyncMap.get(projectId) || 0;

  if (!force && now - lastSync < AUTO_SYNC_COOLDOWN_MS) {
    return {
      syncedCount: 0,
      skippedCooldown: true,
      reposScanned: 0,
      branchesScanned: 0,
      pullRequests: cachedPullRequestsMap.get(projectId) || [],
      insertedCommits: [],
      warnings: []
    };
  }

  const projRes = await db.query('SELECT id, github_repo FROM projects WHERE id = $1', [projectId]);
  if (projRes.rows.length === 0) {
    return {
      syncedCount: 0,
      skippedCooldown: false,
      reposScanned: 0,
      branchesScanned: 0,
      pullRequests: [],
      insertedCommits: [],
      warnings: ['Sala no encontrada.']
    };
  }

  const repos = parseProjectRepos(projRes.rows[0].github_repo);
  if (repos.length === 0) {
    return {
      syncedCount: 0,
      skippedCooldown: false,
      reposScanned: 0,
      branchesScanned: 0,
      pullRequests: [],
      insertedCommits: [],
      warnings: ['Esta sala no tiene ningún repositorio de GitHub configurado.']
    };
  }

  lastSyncMap.set(projectId, now);

  const tasksRes = await db.query('SELECT id, status FROM tasks WHERE project_id = $1', [projectId]);
  const tasksMap = new Map(tasksRes.rows.map(t => [Number(t.id), t]));

  const usersRes = await db.query('SELECT id, username, name FROM users');
  const usersByLower = new Map();
  for (const u of usersRes.rows) {
    if (u.username) usersByLower.set(String(u.username).toLowerCase(), u);
    if (u.name) usersByLower.set(String(u.name).toLowerCase(), u);
  }

  const headers = buildGitHubHeaders();
  const insertedCommits = [];
  const allPullRequests = [];
  const warnings = [];
  let branchesScanned = 0;

  for (const repo of repos) {
    const seenShasInRepo = new Set();
    let branches = [];

    // 1. Discover branches (main, develop, and open feature branches)
    try {
      const branchesRes = await axios.get(
        `https://api.github.com/repos/${repo}/branches?per_page=20`,
        { headers, timeout: 6000 }
      );
      if (Array.isArray(branchesRes.data)) {
        branches = branchesRes.data.map(b => b.name).filter(Boolean);
      }
    } catch (err) {
      warnings.push(`${repo} branches: ${err.response ? `HTTP ${err.response.status}` : err.message}`);
    }

    if (branches.length === 0) {
      branches = ['main', 'develop'];
    } else {
      // Prioritize main, master, develop first, up to 6 branches
      const priority = ['main', 'master', 'develop'];
      branches.sort((a, b) => {
        const ia = priority.indexOf(a);
        const ib = priority.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b);
      });
      branches = branches.slice(0, 6);
    }

    const rawCommitsToProcess = [];

    // 2 & 3. Fetch branch commits and Pull Requests concurrently for low latency
    const branchPromises = branches.map(branch =>
      axios.get(
        `https://api.github.com/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=30`,
        { headers, timeout: 4500 }
      ).then(res => ({ branch, data: res.data }))
    );

    const [branchResults, pullsResult] = await Promise.all([
      Promise.allSettled(branchPromises),
      axios.get(
        `https://api.github.com/repos/${repo}/pulls?state=all&per_page=15`,
        { headers, timeout: 4500 }
      ).then(r => ({ ok: true, data: r.data })).catch(err => ({ ok: false, err }))
    ]);

    for (let i = 0; i < branchResults.length; i++) {
      const r = branchResults[i];
      if (r.status === 'fulfilled') {
        branchesScanned++;
        const list = Array.isArray(r.value.data) ? r.value.data : [];
        for (const item of list) {
          const shortHash = String(item.sha || '').substring(0, 7).toLowerCase();
          if (shortHash && !seenShasInRepo.has(shortHash)) {
            seenShasInRepo.add(shortHash);
            rawCommitsToProcess.push(item);
          }
        }
      } else if (i === 0) {
        const err = r.reason;
        warnings.push(`${repo}@${branches[0]}: ${err?.response ? `HTTP ${err.response.status}` : err?.message}`);
      }
    }

    // 3. Process Pull Requests (open & closed/merged) and fetch open PR commits concurrently
    if (pullsResult.ok) {
      const pulls = Array.isArray(pullsResult.data) ? pullsResult.data : [];
      const openPrs = [];

      for (const pr of pulls) {
        const linkedTaskIds = extractTaskIds(`${pr.title || ''} ${pr.body || ''} ${pr.head?.ref || ''}`)
          .filter(tid => tasksMap.has(tid));

        allPullRequests.push({
          repo,
          number: pr.number,
          title: pr.title,
          state: pr.merged_at ? 'merged' : pr.state,
          merged: Boolean(pr.merged_at),
          merged_at: pr.merged_at || null,
          merge_commit_sha: pr.merge_commit_sha ? pr.merge_commit_sha.substring(0, 7).toLowerCase() : null,
          html_url: pr.html_url,
          author: pr.user?.login || 'developer',
          head_branch: pr.head?.ref || '',
          base_branch: pr.base?.ref || '',
          updated_at: pr.updated_at,
          linked_task_ids: linkedTaskIds
        });

        if (pr.state === 'open' && openPrs.length < 3) {
          openPrs.push(pr);
        }
      }

      if (openPrs.length > 0) {
        const openPrCommits = await Promise.allSettled(
          openPrs.map(pr =>
            axios.get(
              `https://api.github.com/repos/${repo}/pulls/${pr.number}/commits?per_page=30`,
              { headers, timeout: 4500 }
            )
          )
        );
        for (const r of openPrCommits) {
          if (r.status === 'fulfilled') {
            const prList = Array.isArray(r.value.data) ? r.value.data : [];
            for (const item of prList) {
              const shortHash = String(item.sha || '').substring(0, 7).toLowerCase();
              if (shortHash && !seenShasInRepo.has(shortHash)) {
                seenShasInRepo.add(shortHash);
                rawCommitsToProcess.push(item);
              }
            }
          }
        }
      }
    } else if (pullsResult.err) {
      const err = pullsResult.err;
      warnings.push(`${repo} PRs: ${err.response ? `HTTP ${err.response.status}` : err.message}`);
    }

    // 4. Upsert commits into DB (newest last or newest first, timestamp preserved)
    for (const item of rawCommitsToProcess) {
      const fullSha = item.sha || '';
      const shortHash = fullSha.substring(0, 7).toLowerCase();
      if (!shortHash) continue;

      const commitMsg = (item.commit && item.commit.message) || 'Commit de GitHub';
      const firstLineMsg = commitMsg.split('\n')[0].trim();
      const rawAuthor =
        (item.author && item.author.login) ||
        (item.commit && item.commit.author && item.commit.author.name) ||
        'developer';
      const matchedUser = usersByLower.get(String(rawAuthor).toLowerCase()) || null;
      const authorName = matchedUser ? matchedUser.username : rawAuthor;
      const commitUrl = item.html_url || `https://github.com/${repo}/commit/${fullSha}`;
      const commitDate =
        item.commit && item.commit.author && item.commit.author.date
          ? new Date(item.commit.author.date)
          : new Date();

      const candidateTaskIds = extractTaskIds(commitMsg);
      let taskId = null;
      for (const tid of candidateTaskIds) {
        if (tasksMap.has(tid)) {
          taskId = tid;
          break;
        }
      }

      const { commit: savedCommit, isNew } = await upsertCommitRecord({
        projectId,
        taskId,
        userId: matchedUser ? matchedUser.id : null,
        hash: shortHash,
        message: firstLineMsg,
        authorName,
        url: commitUrl,
        timestamp: commitDate
      });

      if (savedCommit && isNew) {
        insertedCommits.push(savedCommit);

        // Auto-advance TODO task to IN_PROGRESS on new commit
        if (taskId) {
          const matchedTask = tasksMap.get(taskId);
          if (matchedTask && matchedTask.status === 'TODO') {
            const advRes = await db.query(
              "UPDATE tasks SET status = 'IN_PROGRESS', updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *",
              [taskId]
            );
            matchedTask.status = 'IN_PROGRESS';
            if (io && advRes.rows[0]) {
              io.to(`project_${projectId}`).emit('task_status_changed', advRes.rows[0]);
            }
          }
        }
      }
    }
  }

  cachedPullRequestsMap.set(projectId, allPullRequests);

  if (io && insertedCommits.length > 0) {
    for (const savedCommit of insertedCommits) {
      io.to(`project_${projectId}`).emit('new_commit', {
        commit: savedCommit,
        task_id: savedCommit.task_id
      });
    }
  }

  return {
    syncedCount: insertedCommits.length,
    skippedCooldown: false,
    reposScanned: repos.length,
    branchesScanned,
    pullRequests: allPullRequests,
    insertedCommits,
    warnings
  };
}

module.exports = {
  extractTaskIds,
  parseProjectRepos,
  findProjectsByRepo,
  upsertCommitRecord,
  syncProjectWithGitHub,
  getCachedPullRequests: (projectId) => cachedPullRequestsMap.get(projectId) || []
};
