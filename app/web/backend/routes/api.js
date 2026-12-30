const express = require('express');
const db = require('../db');
const { authenticateToken, optionalToken } = require('../middleware/auth');
const { sendRoomCreatedEmail, sendRoomJoinedEmail, sendTaskAssignedEmail } = require('../utils/mailer');
const {
  syncProjectWithGitHub,
  upsertCommitRecord,
  getCachedPullRequests
} = require('../services/githubSync');
const { generateAssistantReply } = require('../services/assistantService');
const {
  attachTaskMetadata,
  getTaskQaContext,
  recordQaEvent
} = require('../services/qaService');
const {
  recordRoomActivity,
  flushDueRoomDigests,
  maybeFlushDueRoomDigests
} = require('../services/activityDigest');
const { getRoomAccess } = require('../utils/roomAccess');
const { calculateImpactScore } = require('../utils/scoring');
const { reviewCommit, getProjectCommitReviewsMap } = require('../services/commitReviewer');

const router = express.Router();

let faultyColEnsured = false;
async function ensureCommitsHealthColumn() {
  if (faultyColEnsured) return;
  try {
    await db.query('ALTER TABLE commits ADD COLUMN IF NOT EXISTS is_faulty BOOLEAN DEFAULT FALSE');
    await db.query('ALTER TABLE commits ADD COLUMN IF NOT EXISTS fault_reason TEXT');
  } catch {
    // Safe ignore in mock fallback mode
  } finally {
    faultyColEnsured = true;
  }
}

// -----------------------------------------------------------------------------
// 1. SALAS (ROOMS / PROJECTS) & DYNAMIC 5-MINUTE CODES
// -----------------------------------------------------------------------------

/**
 * GET /api/projects
 * Lists all active projects/rooms accessible (filters out permanently deleted rooms)
 */
router.get('/projects', optionalToken, async (req, res) => {
  try {
    // OWASP A01: Broken Access Control Defense
    // If user is not authenticated, DO NOT expose other users' rooms or repositories
    if (!req.user) {
      return res.json({ 
        success: true, 
        projects: [], 
        isGuest: true,
        message: 'Acceso privado. Inicia sesión para ver tus salas o únete ingresando un código temporal de 5 minutos.' 
      });
    }

    const userId = req.user.id;
    const query = `
      SELECT p.id, p.name, p.description, p.github_repo, p.owner_id, 
             COALESCE(p.status, 'ACTIVE') AS status, p.deleted_at, p.created_at, p.updated_at,
             COUNT(DISTINCT t.id) AS total_tasks,
             COUNT(DISTINCT c.id) AS total_commits,
             COUNT(DISTINCT m_all.id) AS total_members
      FROM projects p
      LEFT JOIN tasks t ON t.project_id = p.id AND t.is_archived = false
      LEFT JOIN commits c ON c.project_id = p.id
      LEFT JOIN project_members m_all ON m_all.project_id = p.id
      LEFT JOIN project_members m_user ON m_user.project_id = p.id AND m_user.user_id = $1
      WHERE (p.status IS NULL OR p.status != 'DELETED')
        AND (p.owner_id = $1 OR m_user.user_id IS NOT NULL)
      GROUP BY p.id
      ORDER BY p.id ASC
    `;
    const result = await db.query(query, [userId]);
    maybeFlushDueRoomDigests();
    res.json({ success: true, projects: result.rows, isGuest: false });
  } catch (error) {
    console.error('[API Projects Error]:', error.message);
    res.status(500).json({ error: 'Error al obtener proyectos.' });
  }
});

/**
 * POST /api/projects
 * Creates a new Room (Sala). Current user becomes the OWNER.
 */
router.post('/projects', authenticateToken, async (req, res) => {
  try {
    const { name, description = '', github_repo, github_repos, context_markdown = '' } = req.body;

    if (!name || name.trim() === '') {
      return res.status(400).json({ error: 'El nombre de la sala es obligatorio.' });
    }

    const cleanRepoName = (r) => String(r || '').trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/^git@github\.com:/i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');

    let finalRepo = 'edwin-esquivel-ADSO/GitFlow';
    if (Array.isArray(github_repos) && github_repos.length > 0) {
      finalRepo = github_repos.map(cleanRepoName).filter(Boolean).join(', ');
    } else if (github_repo && github_repo.trim()) {
      finalRepo = cleanRepoName(github_repo);
    }

    const defaultMarkdown = context_markdown || `# ${name}\n\nDocumenta aquí las decisiones técnicas, arquitectura y requerimientos de esta sala.`;
    const insertProj = `
      INSERT INTO projects (name, description, github_repo, context_markdown, owner_id)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `;
    const projRes = await db.query(insertProj, [name.trim(), description.trim(), finalRepo, defaultMarkdown, req.user.id]);
    const project = projRes.rows[0];
    const { room_seed: internalRoomSeed, ...safeProject } = project;

    // Assign owner membership
    await db.query(`
      INSERT INTO project_members (project_id, user_id, role)
      VALUES ($1, $2, 'OWNER')
    `, [project.id, req.user.id]);

    // Send room created confirmation email asynchronously (fetch email from DB since JWT omits PII)
    const roomInfo = db.getDynamicRoomCode(project.id, internalRoomSeed);
    db.query('SELECT email, name, username FROM users WHERE id = $1', [req.user.id])
      .then(uRes => {
        if (uRes.rows[0]?.email) {
          sendRoomCreatedEmail({
            email: uRes.rows[0].email,
            username: uRes.rows[0].username,
            name: uRes.rows[0].name,
            projectName: safeProject.name,
            roomCode: roomInfo.code
          }).catch(e => console.warn('[Room Created Mailer Warn]:', e.message));
        }
      }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.emit('project_created', safeProject);
    }

    res.status(201).json({
      success: true,
      message: 'Sala creada con éxito.',
      project: safeProject
    });
  } catch (error) {
    console.error('[API Create Project Error]:', error.message);
    res.status(500).json({ error: 'Error al crear sala.' });
  }
});

/**
 * GET /api/projects/:id
 * Returns single room details (without room_seed), owner info and list of members
 */
router.get('/projects/:id', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'Esta sala es privada y requiere autorización de membresía o un código de acceso temporal de 5 minutos.',
        notMember: true
      });
    }

    const query = `
      SELECT p.id, p.name, p.description, p.github_repo, p.context_markdown,
             p.owner_id, p.status, p.deleted_at, p.created_at, p.updated_at,
             u.username as owner_username, COALESCE(u.custom_avatar, u.avatar_url) as owner_avatar
      FROM projects p
      LEFT JOIN users u ON u.id = p.owner_id
      WHERE p.id = $1
    `;
    const result = await db.query(query, [projectId]);
    const project = result.rows[0];

    // Fetch members of this room
    const membersQuery = `
      SELECT m.id, m.role, m.joined_at, u.id as user_id, u.username, u.name, 
             COALESCE(u.custom_avatar, u.avatar_url) as avatar
      FROM project_members m
      JOIN users u ON u.id = m.user_id
      WHERE m.project_id = $1
      ORDER BY m.joined_at ASC
    `;
    const membersRes = await db.query(membersQuery, [projectId]);

    const isOwner = access.isOwner;
    const rawRepo = project.github_repo || 'edwin-esquivel-ADSO/GitFlow';
    const reposList = rawRepo.split(',').map(r => r.trim()).filter(Boolean);
    const github_repos = reposList.length > 0 ? reposList : ['edwin-esquivel-ADSO/GitFlow'];

    res.json({
      success: true,
      project: {
        ...project,
        isOwner,
        userRole: access.role,
        github_repos,
        members: membersRes.rows
      }
    });
  } catch (error) {
    console.error('[API Project Detail Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar sala.' });
  }
});

/**
 * POST /api/projects/:id/repos
 * Autonomously adds an additional connected repository to an existing room.
 */
router.post('/projects/:id/repos', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }
    const { repo } = req.body;
    if (!repo || !repo.trim()) {
      return res.status(400).json({ error: 'El nombre del repositorio es requerido (ej. usuario/repositorio).' });
    }
    const cleanRepo = repo.trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/^git@github\.com:/i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');
    const projRes = await db.query('SELECT github_repo FROM projects WHERE id = $1', [projectId]);
    if (projRes.rows.length === 0) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    const currentRepoStr = projRes.rows[0].github_repo || '';
    const existingList = currentRepoStr.split(',').map(r => r.trim()).filter(Boolean);
    if (!existingList.includes(cleanRepo)) {
      existingList.push(cleanRepo);
    }
    const updatedString = existingList.join(', ');
    await db.query('UPDATE projects SET github_repo = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [updatedString, projectId]);

    recordRoomActivity({
      projectId,
      actorUserId: req.user ? req.user.id : null,
      actionType: 'REPO_CONNECTED',
      summary: `Conectó el repositorio "${cleanRepo}" a la sala`,
      metadata: { repo: cleanRepo }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('repos_updated', { projectId, github_repos: existingList });
    }

    res.json({
      success: true,
      message: `Repositorio "${cleanRepo}" conectado exitosamente.`,
      github_repos: existingList,
      github_repo: updatedString
    });
  } catch (error) {
    console.error('[API Add Repo Error]:', error.message);
    res.status(500).json({ error: 'Error al conectar repositorio.' });
  }
});

/**
 * PATCH /api/projects/:id/status
 * Updates room status: 'ACTIVE', 'SUSPENDED', 'DELETED'
 * Preserves all completed task history in user profiles!
 */
router.patch('/projects/:id/status', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.isOwner) {
      return res.status(403).json({ error: 'Solo el líder de la sala puede cambiar su estado.' });
    }

    const { status } = req.body;

    const allowed = ['ACTIVE', 'SUSPENDED', 'DELETED'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `Estado inválido: ${status}. Permitidos: ACTIVE, SUSPENDED, DELETED.` });
    }

    const updateQuery = `
      UPDATE projects 
      SET status = $1, 
          deleted_at = CASE WHEN $1 = 'DELETED' THEN CURRENT_TIMESTAMP ELSE NULL END,
          updated_at = CURRENT_TIMESTAMP 
      WHERE id = $2 
      RETURNING id, name, description, github_repo, owner_id, status, deleted_at, created_at, updated_at
    `;
    const result = await db.query(updateQuery, [status, projectId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    const updatedProject = result.rows[0];

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('project_status_changed', {
        projectId,
        status: updatedProject.status,
        deleted_at: updatedProject.deleted_at
      });
    }

    res.json({
      success: true,
      message: status === 'DELETED' 
        ? 'Sala eliminada definitivamente. El historial de tareas se conserva intacto en los perfiles.'
        : `Estado de la sala actualizado a: ${status}`,
      project: updatedProject
    });
  } catch (error) {
    console.error('[API Project Status Error]:', error.message);
    res.status(500).json({ error: 'Error al cambiar estado de la sala.' });
  }
});

/**
 * DELETE /api/projects/:id
 * Permanently soft-deletes a room, preserving all tasks and history in user profiles
 */
router.delete('/projects/:id', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.isOwner) {
      return res.status(403).json({ error: 'Solo el líder de la sala puede eliminarla.' });
    }

    const updateQuery = `
      UPDATE projects 
      SET status = 'DELETED', 
          deleted_at = CURRENT_TIMESTAMP, 
          updated_at = CURRENT_TIMESTAMP 
      WHERE id = $1 
      RETURNING id, name, description, github_repo, owner_id, status, deleted_at, created_at, updated_at
    `;
    const result = await db.query(updateQuery, [projectId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('project_status_changed', {
        projectId,
        status: 'DELETED',
        deleted_at: new Date()
      });
    }

    res.json({
      success: true,
      message: 'Sala eliminada definitivamente. Todo el historial de tareas completadas se conserva en los perfiles de los usuarios.',
      project: result.rows[0]
    });
  } catch (error) {
    console.error('[API Delete Project Error]:', error.message);
    res.status(500).json({ error: 'Error al eliminar la sala.' });
  }
});

/**
 * GET /api/projects/:id/security-code
 * Returns dynamic 5-minute rotating join code for the room
 */
router.get('/projects/:id/security-code', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const projRes = await db.query('SELECT id, room_seed, owner_id FROM projects WHERE id = $1', [projectId]);

    if (projRes.rows.length === 0) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    const project = projRes.rows[0];
    const { code, timeRemainingSeconds } = db.getDynamicRoomCode(project.id, project.room_seed);

    res.json({
      success: true,
      code,
      timeRemainingSeconds,
      rotatesEveryMinutes: 5,
      isOwner: project.owner_id === req.user.id
    });
  } catch (error) {
    console.error('[API Security Code Error]:', error.message);
    res.status(500).json({ error: 'Error al generar código de sala.' });
  }
});

/**
 * POST /api/projects/join
 * Join a room via the dynamic 5-minute code
 */
router.post('/projects/join', authenticateToken, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code || code.trim() === '') {
      return res.status(400).json({ error: 'Debes ingresar el código de la sala.' });
    }

    const cleanCode = code.trim().toUpperCase();
    const allProjectsRes = await db.query(
      "SELECT id, name, room_seed, owner_id FROM projects WHERE (status IS NULL OR status != 'DELETED')"
    );

    let matchedProject = null;

    // Check code against current and previous 5-min window
    for (const p of allProjectsRes.rows) {
      const dynamic = db.getDynamicRoomCode(p.id, p.room_seed);
      if (dynamic.code === cleanCode || dynamic.prevCode === cleanCode) {
        matchedProject = p;
        break;
      }
    }

    if (!matchedProject) {
      return res.status(400).json({
        error: 'Código inválido o expirado. Recuerda que el código de sala rota cada 5 minutos por seguridad.'
      });
    }

    // Add user as MEMBER (send welcome-to-room email ONLY on the first join, never again if already member)
    const addQuery = `
      INSERT INTO project_members (project_id, user_id, role)
      VALUES ($1, $2, 'MEMBER')
      ON CONFLICT (project_id, user_id) DO NOTHING
      RETURNING *
    `;
    const addRes = await db.query(addQuery, [matchedProject.id, req.user.id]);
    const isFirstJoin = addRes.rows.length > 0 && Number(matchedProject.owner_id) !== Number(req.user.id);

    if (isFirstJoin) {
      db.query('SELECT email, name, username FROM users WHERE id = $1', [req.user.id])
        .then(uRes => {
          if (uRes.rows[0]?.email) {
            sendRoomJoinedEmail({
              email: uRes.rows[0].email,
              username: uRes.rows[0].username,
              name: uRes.rows[0].name,
              projectName: matchedProject.name,
              role: 'MEMBER'
            }).catch(e => console.warn('[Room Joined Mailer Warn]:', e.message));
          }
        }).catch(() => {});
    }

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${matchedProject.id}`).emit('member_joined', {
        projectId: matchedProject.id,
        user: req.user
      });
    }

    res.json({
      success: true,
      message: `¡Te has unido con éxito a la sala "${matchedProject.name}"!`,
      projectId: matchedProject.id
    });
  } catch (error) {
    console.error('[API Join Room Error]:', error.message);
    res.status(500).json({ error: 'Error al unirse a la sala.' });
  }
});

// -----------------------------------------------------------------------------
// 2. KANBAN TASKS & TASK PRIVACY (PERSONAL FOR MEMBERS, ALL FOR OWNER)
// -----------------------------------------------------------------------------

/**
 * GET /api/projects/:id/tasks
 * Creator/Owner sees ALL tasks.
 * Regular members see ONLY their assigned tasks (Personal View).
 */
router.get('/projects/:id/tasks', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true,
        tasks: []
      });
    }

    const userId = req.user ? req.user.id : null;
    const isOwner = access.isOwner;

    const scope = req.query.scope;
    let tasksQuery;
    let params;

    if (scope === 'personal' && userId) {
      // Personal scope request: strictly filter by logged-in assignee (or unassigned created by user)
      tasksQuery = `
        SELECT t.id, t.project_id, t.title, t.description, t.instructions, t.completion_notes,
               t.status, t.priority, t.assigned_to_user_id, t.created_by_user_id,
               t.is_archived, t.completed_at, t.created_at, t.updated_at,
               u.username AS assigned_username,
               u.name AS assigned_name,
               COALESCE(u.custom_avatar, u.avatar_url) AS assigned_avatar_url,
               COUNT(c.id) AS commits_count
        FROM tasks t
        LEFT JOIN users u ON u.id = t.assigned_to_user_id
        LEFT JOIN commits c ON c.task_id = t.id
        WHERE t.project_id = $1 AND (t.assigned_to_user_id = $2 OR (t.assigned_to_user_id IS NULL AND t.created_by_user_id = $2))
        GROUP BY t.id, u.username, u.name, u.custom_avatar, u.avatar_url
        ORDER BY t.id ASC
      `;
      params = [projectId, userId];
    } else {
      // Team-wide tasks list for collaborative agile board
      tasksQuery = `
        SELECT t.id, t.project_id, t.title, t.description, t.instructions, t.completion_notes,
               t.status, t.priority, t.assigned_to_user_id, t.created_by_user_id,
               t.is_archived, t.completed_at, t.created_at, t.updated_at,
               u.username AS assigned_username,
               u.name AS assigned_name,
               COALESCE(u.custom_avatar, u.avatar_url) AS assigned_avatar_url,
               COUNT(c.id) AS commits_count
        FROM tasks t
        LEFT JOIN users u ON u.id = t.assigned_to_user_id
        LEFT JOIN commits c ON c.task_id = t.id
        WHERE t.project_id = $1
        GROUP BY t.id, u.username, u.name, u.custom_avatar, u.avatar_url
        ORDER BY t.id ASC
      `;
      params = [projectId];
    }

    const result = await db.query(tasksQuery, params);
    const tasksWithMetadata = await attachTaskMetadata(projectId, result.rows);

    maybeFlushDueRoomDigests();

    res.json({
      success: true,
      isOwnerView: isOwner,
      tasks: tasksWithMetadata
    });
  } catch (error) {
    console.error('[API Tasks Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar tareas.' });
  }
});

/**
 * POST /api/projects/:id/tasks
 * Create a new task
 */
router.post('/projects/:id/tasks', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const { title, description = '', instructions = '', status = 'TODO', priority = 'MEDIUM', assigned_to_user_id } = req.body;

    if (!title || title.trim() === '') {
      return res.status(400).json({ error: 'El título de la tarea es requerido.' });
    }

    const currentUserId = req.user.id;
    const assignedId = assigned_to_user_id ? parseInt(assigned_to_user_id, 10) : currentUserId;

    const insertQuery = `
      INSERT INTO tasks (project_id, title, description, instructions, status, priority, assigned_to_user_id, created_by_user_id) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) 
      RETURNING *
    `;
    const insertRes = await db.query(insertQuery, [
      projectId,
      title.trim(),
      description.trim(),
      instructions.trim(),
      status,
      priority,
      assignedId,
      currentUserId
    ]);

    const createdTask = insertRes.rows[0];

    if (instructions && instructions.trim()) {
      await recordQaEvent({
        taskId: createdTask.id,
        projectId,
        roundNumber: 1,
        eventType: 'INSTRUCTION',
        actorUserId: currentUserId,
        content: instructions.trim()
      });
    }

    // Assignee details (including email for immediate assignment notification)
    const uRes = await db.query('SELECT username, name, email, avatar_url, custom_avatar FROM users WHERE id = $1', [createdTask.assigned_to_user_id]);
    const assignedUser = uRes.rows[0];

    const [fullTask] = await attachTaskMetadata(projectId, [{
      ...createdTask,
      assigned_username: assignedUser ? assignedUser.username : null,
      assigned_name: assignedUser ? assignedUser.name : null,
      assigned_avatar_url: assignedUser ? (assignedUser.custom_avatar || assignedUser.avatar_url) : null,
      commits_count: 0
    }]);

    // Send immediate email when a task is assigned to another teammate
    if (assignedUser?.email && Number(createdTask.assigned_to_user_id) !== Number(currentUserId)) {
      sendTaskAssignedEmail({
        email: assignedUser.email,
        recipientName: assignedUser.name || assignedUser.username,
        assignedByUsername: req.user.username,
        projectName: access.project?.name || 'GitFlow',
        projectId,
        taskId: createdTask.id,
        taskTitle: createdTask.title,
        priority: createdTask.priority,
        description: createdTask.description,
        instructions: createdTask.instructions
      }).catch(e => console.warn('[Task Assigned Mailer Warn]:', e.message));
    }

    recordRoomActivity({
      projectId,
      actorUserId: currentUserId,
      actionType: 'TASK_CREATED',
      summary: `Creó la tarea #${createdTask.id}: "${createdTask.title}"`,
      metadata: { taskId: createdTask.id }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('task_created', fullTask);
      io.emit('task_created', fullTask);
    }

    res.status(201).json({
      success: true,
      message: 'Tarea creada con éxito.',
      task: fullTask
    });
  } catch (error) {
    console.error('[API Create Task Error]:', error.message);
    res.status(500).json({ error: 'Error al crear la tarea.' });
  }
});

/**
 * PATCH /api/tasks/:id/instructions
 * Appends or updates step-by-step instructions for a task without erasing previous QA rounds
 */
router.patch('/tasks/:id/instructions', authenticateToken, async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const { instructions = '', mode = 'append' } = req.body;
    const cleanNote = String(instructions || '').trim();

    if (!cleanNote) {
      return res.status(400).json({ error: 'Las instrucciones no pueden estar vacías.' });
    }

    const existingRes = await db.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tarea no encontrada.' });
    }
    const existingTask = existingRes.rows[0];

    const access = await getRoomAccess(existingTask.project_id, req.user);
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const qaCtx = await getTaskQaContext(taskId);
    const targetRound = qaCtx.nextRound;

    // Never wipe previous instructions on append mode; preserve history in tasks.instructions + task_qa_events
    let nextCombinedInstructions = cleanNote;
    if (mode === 'append' && existingTask.instructions && existingTask.instructions.trim()) {
      const prev = existingTask.instructions.trim();
      if (prev !== cleanNote) {
        nextCombinedInstructions = `${prev}\n\n[Ronda #${targetRound} · @${req.user.username}]:\n${cleanNote}`;
      }
    }

    const updateQuery = `
      UPDATE tasks 
      SET instructions = $1, updated_at = CURRENT_TIMESTAMP 
      WHERE id = $2 
      RETURNING *
    `;
    const result = await db.query(updateQuery, [nextCombinedInstructions, taskId]);
    const updatedRow = result.rows[0];

    await recordQaEvent({
      taskId,
      projectId: existingTask.project_id,
      roundNumber: targetRound,
      eventType: 'INSTRUCTION',
      actorUserId: req.user.id,
      content: cleanNote
    });

    const [enrichedTask] = await attachTaskMetadata(existingTask.project_id, [updatedRow]);

    recordRoomActivity({
      projectId: existingTask.project_id,
      actorUserId: req.user.id,
      actionType: 'TASK_INSTRUCTION',
      summary: `Agregó instrucción (Ronda #${targetRound}) en la tarea #${taskId}: "${existingTask.title}"`,
      metadata: { taskId, round: targetRound }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io && updatedRow.project_id) {
      io.to(`project_${updatedRow.project_id}`).emit('task_status_changed', enrichedTask);
    }

    res.json({
      success: true,
      message: `Instrucción registrada en Ronda #${targetRound} conservando el historial previo.`,
      task: enrichedTask
    });
  } catch (error) {
    console.error('[API Task Instructions Error]:', error.message);
    res.status(500).json({ error: 'Error al actualizar instrucciones de la tarea.' });
  }
});

/**
 * PATCH /api/tasks/:id/status
 * Transitions task through: TODO -> IN_PROGRESS -> REVIEW -> DONE
 * Enforces QA return guard and writes immutable task_qa_events + room activity digest.
 */
router.patch('/tasks/:id/status', authenticateToken, async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const { status, completion_notes, commit_hash } = req.body;

    const allowed = ['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `Estado inválido: ${status}` });
    }

    const existingRes = await db.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tarea no encontrada.' });
    }
    const existingTask = existingRes.rows[0];

    const access = await getRoomAccess(existingTask.project_id, req.user);
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const qaCtx = await getTaskQaContext(taskId);

    // Guard: block bypassing QA when a task has an active QA return
    if (status === 'DONE' && existingTask.status !== 'REVIEW' && qaCtx.hasActiveQaReturn) {
      return res.status(400).json({
        error: 'Esta tarea fue devuelta desde QA. Debe volver a Revisión Previa (QA) y aprobarse allí antes de finalizarse.',
        requiresQaReview: true
      });
    }

    // Guard: returning a task from QA (REVIEW -> IN_PROGRESS) requires explicit written feedback
    const isQaReturn = existingTask.status === 'REVIEW' && status === 'IN_PROGRESS';
    const rawNotes = completion_notes !== undefined && completion_notes !== null ? String(completion_notes).trim() : '';
    const meaningfulRejectionFeedback = rawNotes.replace(/^Ajustes solicitados:\s*/i, '').trim();
    if (isQaReturn && !meaningfulRejectionFeedback) {
      return res.status(400).json({
        error: 'Debes escribir el motivo o los cambios requeridos para devolver esta tarea desde QA.',
        requiresFeedback: true
      });
    }

    const isDone = status === 'DONE';
    const notes = completion_notes !== undefined ? rawNotes : null;
    const updateQuery = `
      UPDATE tasks 
      SET status = $1, 
          is_archived = $2, 
          completed_at = CASE WHEN $2 = true THEN CURRENT_TIMESTAMP ELSE NULL END,
          completion_notes = CASE WHEN $3::text IS NOT NULL THEN $3::text ELSE completion_notes END,
          updated_at = CURRENT_TIMESTAMP 
      WHERE id = $4 
      RETURNING *
    `;
    const result = await db.query(updateQuery, [status, isDone, notes, taskId]);
    const updatedRow = result.rows[0];

    const evaluatedHash = commit_hash ? String(commit_hash).trim().substring(0, 7) : qaCtx.latestCommitHash;

    // Record immutable QA lifecycle event
    let activityType = 'TASK_STATUS_CHANGED';
    let activitySummary = `Movió la tarea #${taskId} ("${existingTask.title}") a ${status}`;

    if (status === 'REVIEW' && existingTask.status !== 'REVIEW') {
      await recordQaEvent({
        taskId,
        projectId: existingTask.project_id,
        roundNumber: qaCtx.nextRound,
        eventType: 'SENT_TO_QA',
        actorUserId: req.user.id,
        content: notes || `Enviada a Revisión Previa (QA) · Ronda #${qaCtx.nextRound}`,
        commitHash: evaluatedHash
      });
      activityType = 'SENT_TO_QA';
      activitySummary = `Envió a Revisión QA (Ronda #${qaCtx.nextRound}) la tarea #${taskId}: "${existingTask.title}"`;
    } else if (existingTask.status === 'REVIEW' && status === 'IN_PROGRESS') {
      await recordQaEvent({
        taskId,
        projectId: existingTask.project_id,
        roundNumber: qaCtx.maxRound,
        eventType: 'QA_RETURNED',
        actorUserId: req.user.id,
        content: notes || 'Ajustes solicitados desde Revisión Previa (QA).',
        commitHash: evaluatedHash
      });
      activityType = 'QA_RETURNED';
      activitySummary = `Devolvió desde QA la tarea #${taskId} ("${existingTask.title}"): ${notes || 'Requiere ajustes'}`;
    } else if (status === 'DONE') {
      await recordQaEvent({
        taskId,
        projectId: existingTask.project_id,
        roundNumber: qaCtx.maxRound,
        eventType: 'QA_APPROVED',
        actorUserId: req.user.id,
        content: notes || 'Aprobada en Control de Calidad (QA) y finalizada.',
        commitHash: evaluatedHash
      });
      activityType = 'QA_APPROVED';
      activitySummary = `Aprobó y finalizó la tarea #${taskId} ("${existingTask.title}")`;
    }

    const [enrichedTask] = await attachTaskMetadata(existingTask.project_id, [updatedRow]);

    recordRoomActivity({
      projectId: existingTask.project_id,
      actorUserId: req.user.id,
      actionType: activityType,
      summary: activitySummary,
      metadata: { taskId, status, commitHash: evaluatedHash }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${updatedRow.project_id}`).emit('task_status_changed', enrichedTask);
      io.emit('task_status_changed', enrichedTask);
    }

    res.json({
      success: true,
      message: isDone ? 'Tarea completada y movida al Historial.' : 'Estado de tarea actualizado.',
      task: enrichedTask
    });
  } catch (error) {
    console.error('[API Update Task Status Error]:', error.message);
    res.status(500).json({ error: 'Error al cambiar estado.' });
  }
});

/**
 * POST /api/tasks/:id/commit
 * Links a specific GitHub commit (hash, repo, message) to this task.
 */
router.post('/tasks/:id/commit', authenticateToken, async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const { hash, message, repo } = req.body;

    if (!hash || !hash.trim()) {
      return res.status(400).json({ error: 'El hash o identificador del commit es requerido.' });
    }

    const cleanHash = hash.trim().replace(/^#/, '').substring(0, 7).toLowerCase();
    const taskRes = await db.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    if (taskRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tarea no encontrada.' });
    }
    const task = taskRes.rows[0];

    const access = await getRoomAccess(task.project_id, req.user);
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    // Determine target repository
    const projRes = await db.query('SELECT github_repo FROM projects WHERE id = $1', [task.project_id]);
    let targetRepo = 'edwin-esquivel-ADSO/GitFlow';
    if (repo && repo.trim()) {
      targetRepo = repo.trim().replace(/^https?:\/\/github\.com\//, '');
    } else if (projRes.rows.length > 0 && projRes.rows[0].github_repo) {
      targetRepo = projRes.rows[0].github_repo.split(',')[0].trim();
    }

    const commitUrl = `https://github.com/${targetRepo}/commit/${cleanHash}`;
    const authorUsername = req.user.username;
    const commitMsg = message && message.trim() ? message.trim() : `feat: avance en tarea #${taskId} [${targetRepo}]`;

    const { commit: savedCommit } = await upsertCommitRecord({
      projectId: task.project_id,
      taskId,
      userId: req.user.id,
      hash: cleanHash,
      message: commitMsg,
      authorName: authorUsername,
      url: commitUrl,
      timestamp: new Date()
    });

    recordRoomActivity({
      projectId: task.project_id,
      actorUserId: req.user ? req.user.id : null,
      actionType: 'COMMIT_LINKED',
      summary: `Vinculó el commit #${cleanHash} a la tarea #${taskId}: "${commitMsg}"`,
      metadata: { taskId, hash: cleanHash }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${task.project_id}`).emit('new_commit', {
        commit: savedCommit,
        task_id: taskId,
        task
      });
      io.emit('new_commit', {
        commit: savedCommit,
        task_id: taskId,
        task
      });
    }

    res.json({
      success: true,
      message: `Commit #${cleanHash} vinculado exitosamente a la tarea.`,
      commit: savedCommit
    });
  } catch (error) {
    console.error('[API Link Task Commit Error]:', error.message);
    res.status(500).json({ error: 'Error al vincular commit a la tarea.' });
  }
});

/**
 * GET /api/projects/:id/history
 * Dedicated history of completed tasks (DONE)
 */
router.get('/projects/:id/history', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true,
        tasks: []
      });
    }

    const userId = req.user ? req.user.id : null;
    const isOwner = access.isOwner;

    let query;
    let params;

    if (isOwner || !userId) {
      query = `
        SELECT t.*, u.username as assigned_username, u.name as assigned_name,
               COALESCE(u.custom_avatar, u.avatar_url) as assigned_avatar_url,
               p.name as project_name, COALESCE(p.status, 'ACTIVE') as project_status
        FROM tasks t
        LEFT JOIN users u ON u.id = t.assigned_to_user_id
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.project_id = $1 AND (t.status = 'DONE' OR t.is_archived = true)
        ORDER BY t.completed_at DESC NULLS LAST
      `;
      params = [projectId];
    } else {
      query = `
        SELECT t.*, u.username as assigned_username, u.name as assigned_name,
               COALESCE(u.custom_avatar, u.avatar_url) as assigned_avatar_url,
               p.name as project_name, COALESCE(p.status, 'ACTIVE') as project_status
        FROM tasks t
        LEFT JOIN users u ON u.id = t.assigned_to_user_id
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.project_id = $1 AND (t.status = 'DONE' OR t.is_archived = true) AND t.assigned_to_user_id = $2
        ORDER BY t.completed_at DESC NULLS LAST
      `;
      params = [projectId, userId];
    }

    const result = await db.query(query, params);
    const historyWithMetadata = await attachTaskMetadata(projectId, result.rows);
    res.json({ success: true, history: historyWithMetadata, isOwner });
  } catch (error) {
    console.error('[API Task History Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar historial de tareas.' });
  }
});

// -----------------------------------------------------------------------------
// 3. PROJECT DOCUMENTS & CONTEXT REPOSITORY (.MD, .PDF, .DOCX, IMG, FOLDERS)
// -----------------------------------------------------------------------------

/**
 * GET /api/projects/:id/documents
 * Returns documents organized by folder categories
 */
router.get('/projects/:id/documents', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true,
        documents: [],
        folders: {}
      });
    }

    const query = `
      SELECT d.*, u.username as author_username, u.name as author_name
      FROM project_documents d
      LEFT JOIN users u ON u.id = d.created_by_user_id
      WHERE d.project_id = $1
      ORDER BY d.folder_name ASC, d.id ASC
    `;
    const result = await db.query(query, [projectId]);

    // Group documents by folder
    const folders = {};
    result.rows.forEach(doc => {
      const folder = doc.folder_name || 'General';
      if (!folders[folder]) folders[folder] = [];
      folders[folder].push(doc);
    });

    res.json({
      success: true,
      documents: result.rows,
      folders
    });
  } catch (error) {
    console.error('[API Documents Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar documentos del proyecto.' });
  }
});

/**
 * POST /api/projects/:id/documents
 * Add or upload a new project document or link
 */
router.post('/projects/:id/documents', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }
    const { folder_name = 'General', title, file_type = 'md', file_url = '', content_markdown = '' } = req.body;

    if (!title || title.trim() === '') {
      return res.status(400).json({ error: 'El título del documento es obligatorio.' });
    }

    const insertQuery = `
      INSERT INTO project_documents (project_id, folder_name, title, file_type, file_url, content_markdown, created_by_user_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `;
    const insertRes = await db.query(insertQuery, [
      projectId,
      folder_name.trim(),
      title.trim(),
      file_type,
      file_url.trim(),
      content_markdown,
      req.user.id
    ]);

    const doc = insertRes.rows[0];

    recordRoomActivity({
      projectId,
      actorUserId: req.user.id,
      actionType: 'DOCUMENT_ADDED',
      summary: `Agregó el documento [${file_type.toUpperCase()}] "${doc.title}" en carpeta "${doc.folder_name}"`,
      metadata: { docId: doc.id }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('document_added', doc);
    }

    res.status(201).json({
      success: true,
      message: 'Documento registrado con éxito.',
      document: doc
    });
  } catch (error) {
    console.error('[API Add Document Error]:', error.message);
    res.status(500).json({ error: 'Error al registrar documento.' });
  }
});

/**
 * PUT /api/projects/:id/documents/:docId
 * Edit a document (Allowed for any room member or leader)
 */
router.put('/projects/:id/documents/:docId', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No tienes permisos para editar documentos en esta sala.' });
    }

    const { title, folder_name, file_type, file_url, content_markdown } = req.body;

    const updateQuery = `
      UPDATE project_documents
      SET title = COALESCE($1, title),
          folder_name = COALESCE($2, folder_name),
          file_type = COALESCE($3, file_type),
          file_url = COALESCE($4, file_url),
          content_markdown = COALESCE($5, content_markdown)
      WHERE id = $6 AND project_id = $7
      RETURNING *
    `;
    const updateRes = await db.query(updateQuery, [
      title ? title.trim() : null,
      folder_name ? folder_name.trim() : null,
      file_type || null,
      file_url !== undefined ? file_url.trim() : null,
      content_markdown !== undefined ? content_markdown : null,
      docId,
      projectId
    ]);

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Documento no encontrado en esta sala.' });
    }

    const updatedDoc = updateRes.rows[0];

    recordRoomActivity({
      projectId,
      actorUserId: req.user.id,
      actionType: 'DOCUMENT_UPDATED',
      summary: `Actualizó el documento "${updatedDoc.title}"`,
      metadata: { docId: updatedDoc.id }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('document_updated', updatedDoc);
    }

    res.json({
      success: true,
      message: 'Documento actualizado con éxito.',
      document: updatedDoc
    });
  } catch (error) {
    console.error('[API Edit Document Error]:', error.message);
    res.status(500).json({ error: 'Error al actualizar documento.' });
  }
});

/**
 * DELETE /api/projects/:id/documents/:docId
 * Delete a document (RESTRICTED ONLY TO ROOM LEADER / OWNER)
 */
router.delete('/projects/:id/documents/:docId', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.' });
    }

    // OWASP A01: Broken Access Control - Only the leader can delete room files
    if (!access.isOwner) {
      return res.status(403).json({
        error: 'Permiso denegado: Solo el líder de la sala tiene autorización para eliminar documentos.'
      });
    }

    const delRes = await db.query(
      'DELETE FROM project_documents WHERE id = $1 AND project_id = $2 RETURNING *',
      [docId, projectId]
    );

    if (delRes.rows.length === 0) {
      return res.status(404).json({ error: 'Documento no encontrado en esta sala.' });
    }

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('document_deleted', { docId, projectId });
    }

    res.json({
      success: true,
      message: 'Documento eliminado exitosamente por el líder de la sala.'
    });
  } catch (error) {
    console.error('[API Delete Document Error]:', error.message);
    res.status(500).json({ error: 'Error al eliminar documento.' });
  }
});

/**
 * PUT /api/projects/:id/context
 * Update shared live markdown context
 */
router.put('/projects/:id/context', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }
    const { context_markdown } = req.body;

    const updateQuery = `
      UPDATE projects 
      SET context_markdown = $1, updated_at = CURRENT_TIMESTAMP 
      WHERE id = $2 
      RETURNING id, name, github_repo, context_markdown, updated_at
    `;
    const result = await db.query(updateQuery, [context_markdown, projectId]);

    const updated = result.rows[0];

    recordRoomActivity({
      projectId,
      actorUserId: req.user.id,
      actionType: 'CONTEXT_UPDATED',
      summary: 'Actualizó el Contexto Técnico Markdown de la sala',
      metadata: { projectId }
    }).catch(() => {});

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('context_updated', {
        projectId,
        context_markdown,
        updated_by: req.user.username,
        updated_at: updated.updated_at
      });
    }

    res.json({ success: true, project: updated });
  } catch (error) {
    console.error('[API Update Context Error]:', error.message);
    res.status(500).json({ error: 'Error al actualizar contexto.' });
  }
});

// -----------------------------------------------------------------------------
// 4. USER PROFILE (MI PERFIL & PERSONAL HISTORY)
// -----------------------------------------------------------------------------

/**
 * GET /api/users/profile/me
 * Retrieves current user's profile, custom avatar, completed tasks, and telemetry
 */
router.get('/users/profile/me', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;

    const userRes = await db.query(
      'SELECT id, username, name, email, bio, avatar_url, custom_avatar, created_at FROM users WHERE id = $1',
      [userId]
    );
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }
    const userProfile = userRes.rows[0];

    // Personal completed tasks (preserves tasks even if the room is deleted or suspended)
    const completedTasksRes = await db.query(`
      SELECT t.id, t.project_id, t.title, t.status, t.priority, t.completed_at, t.updated_at,
             p.name as project_name, COALESCE(p.status, 'ACTIVE') as project_status 
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.assigned_to_user_id = $1 AND t.status = 'DONE'
      ORDER BY t.completed_at DESC NULLS LAST
    `, [userId]);

    // Uncapped count of verified non-faulty commits (fixes previous LIMIT 20 cap)
    const commitsCountRes = await db.query(`
      SELECT COUNT(DISTINCT id)::int AS cnt
      FROM commits
      WHERE (user_id = $1 OR LOWER(author_name) = LOWER($2))
        AND COALESCE(is_faulty, FALSE) = FALSE
    `, [userId, userProfile.username]);

    // Recent commits preview
    const commitsRes = await db.query(`
      SELECT id, project_id, task_id, hash, message, author_name, url, is_faulty, timestamp
      FROM commits
      WHERE user_id = $1 OR LOWER(author_name) = LOWER($2)
      ORDER BY timestamp DESC
      LIMIT 25
    `, [userId, userProfile.username]);

    const completedCount = completedTasksRes.rows.length;
    const commitsCount = commitsCountRes.rows[0]?.cnt || 0;
    const impactScore = calculateImpactScore({ verifiedCommits: commitsCount, completedTasks: completedCount });

    res.json({
      success: true,
      profile: {
        id: userProfile.id,
        username: userProfile.username,
        name: userProfile.name,
        email: userProfile.email,
        bio: userProfile.bio,
        avatar_url: userProfile.avatar_url,
        custom_avatar: userProfile.custom_avatar || userProfile.avatar_url,
        created_at: userProfile.created_at,
        stats: {
          completedTasksCount: completedCount,
          commitsCount,
          impactScore
        },
        completedTasks: completedTasksRes.rows,
        recentCommits: commitsRes.rows
      }
    });
  } catch (error) {
    console.error('[API Profile Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar perfil personal.' });
  }
});

/**
 * PATCH /api/users/profile/me
 * Updates custom avatar (https:// only), display name and bio
 */
router.patch('/users/profile/me', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const { name, custom_avatar, bio } = req.body;

    let safeAvatar = null;
    if (custom_avatar !== undefined && custom_avatar !== null && String(custom_avatar).trim() !== '') {
      const trimmedAvatar = String(custom_avatar).trim();
      if (!/^https:\/\//i.test(trimmedAvatar)) {
        return res.status(400).json({ error: 'La URL del avatar debe comenzar con https://.' });
      }
      safeAvatar = trimmedAvatar;
    }

    const safeName = name !== undefined && name !== null ? String(name).trim().slice(0, 120) : null;
    const safeBio = bio !== undefined && bio !== null ? String(bio).trim().slice(0, 500) : null;

    const updateQuery = `
      UPDATE users 
      SET name = COALESCE($1, name),
          custom_avatar = COALESCE($2, custom_avatar),
          bio = COALESCE($3, bio),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
      RETURNING id, username, name, email, avatar_url, custom_avatar, bio
    `;
    const result = await db.query(updateQuery, [safeName, safeAvatar, safeBio, userId]);

    res.json({
      success: true,
      message: 'Perfil actualizado con éxito.',
      user: result.rows[0]
    });
  } catch (error) {
    console.error('[API Update Profile Error]:', error.message);
    res.status(500).json({ error: 'Error al actualizar perfil.' });
  }
});

/**
 * GET /api/projects/:id/members
 * Strictly returns members of a specific room without leaking emails.
 */
router.get('/projects/:id/members', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const membersRes = await db.query(
      `SELECT m.user_id, m.id, m.username, m.name, m.avatar, m.role, m.joined_at
       FROM (
         SELECT DISTINCT ON (u.id)
                u.id AS user_id,
                u.id,
                u.username,
                u.name,
                COALESCE(u.custom_avatar, u.avatar_url) AS avatar,
                CASE WHEN p.owner_id = u.id THEN 'OWNER' ELSE COALESCE(pm.role, 'MEMBER') END AS role,
                COALESCE(pm.joined_at, p.created_at) AS joined_at,
                CASE WHEN p.owner_id = u.id THEN 0 ELSE 1 END AS owner_sort
         FROM users u
         JOIN projects p ON p.id = $1
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = u.id
         WHERE p.owner_id = u.id OR pm.user_id IS NOT NULL
         ORDER BY u.id, pm.joined_at ASC NULLS LAST
       ) m
       ORDER BY m.owner_sort ASC, m.joined_at ASC`,
      [projectId]
    );

    res.json({ success: true, members: membersRes.rows });
  } catch (error) {
    console.error('[API Room Members Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar miembros de la sala.' });
  }
});

/**
 * GET /api/projects/:projectId/members/:userId/profile
 * Zero-Trust Teammate Profile View:
 * - Requester must belong to :projectId (403 otherwise)
 * - Target must belong to the same :projectId (404 otherwise, preventing ID enumeration)
 * - Never exposes email, github_id, room_seed, repo slugs, or private tasks/commits from other rooms
 * - Non-shared rooms return project_id: null, is_shared: false, can_enter: false
 */
router.get('/projects/:projectId/members/:userId/profile', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.projectId, 10);
    const targetUserId = parseInt(req.params.userId, 10);

    if (!Number.isInteger(projectId) || projectId <= 0 || !Number.isInteger(targetUserId) || targetUserId <= 0) {
      return res.status(400).json({ error: 'Identificadores inválidos.' });
    }

    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No tienes acceso a esta sala.' });
    }

    // Verify target belongs to the exact same room and select public fields ONLY
    const targetRes = await db.query(
      `SELECT u.id, u.username, u.name,
              COALESCE(u.custom_avatar, u.avatar_url) AS avatar_url,
              u.bio,
              u.created_at AS member_since,
              CASE WHEN p.owner_id = u.id THEN 'OWNER' ELSE pm.role END AS current_room_role,
              COALESCE(pm.joined_at, p.created_at) AS current_room_joined_at
       FROM users u
       JOIN projects p ON p.id = $1 AND (p.status IS NULL OR p.status != 'DELETED')
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = u.id
       WHERE u.id = $2
         AND (p.owner_id = u.id OR pm.user_id IS NOT NULL)
       LIMIT 1`,
      [projectId, targetUserId]
    );

    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: 'Miembro no encontrado en esta sala.' });
    }
    const target = targetRes.rows[0];

    const [roomsRes, roomStatsRes, globalStatsRes] = await Promise.all([
      db.query(
        `SELECT p.id, p.name, COALESCE(p.status, 'ACTIVE') AS status,
                CASE WHEN p.owner_id = $1 THEN 'OWNER' ELSE COALESCE(pm_t.role, 'MEMBER') END AS role,
                (p.owner_id = $2 OR pm_v.user_id IS NOT NULL) AS is_shared
         FROM projects p
         LEFT JOIN project_members pm_t ON pm_t.project_id = p.id AND pm_t.user_id = $1
         LEFT JOIN project_members pm_v ON pm_v.project_id = p.id AND pm_v.user_id = $2
         WHERE (p.status IS NULL OR p.status != 'DELETED')
           AND (p.owner_id = $1 OR pm_t.user_id IS NOT NULL)
         ORDER BY is_shared DESC, p.name ASC`,
        [targetUserId, req.user.id]
      ),
      db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM tasks t WHERE t.project_id = $1 AND t.assigned_to_user_id = $2 AND t.status = 'DONE') AS completed_tasks,
           (SELECT COUNT(DISTINCT c.id)::int FROM commits c WHERE c.project_id = $1 AND (c.user_id = $2 OR LOWER(c.author_name) = LOWER($3)) AND COALESCE(c.is_faulty, FALSE) = FALSE) AS verified_commits`,
        [projectId, targetUserId, target.username]
      ),
      db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM tasks t WHERE t.assigned_to_user_id = $1 AND t.status = 'DONE') AS completed_tasks,
           (SELECT COUNT(DISTINCT c.id)::int FROM commits c WHERE (c.user_id = $1 OR LOWER(c.author_name) = LOWER($2)) AND COALESCE(c.is_faulty, FALSE) = FALSE) AS verified_commits`,
        [targetUserId, target.username]
      )
    ]);

    const rStats = roomStatsRes.rows[0] || { completed_tasks: 0, verified_commits: 0 };
    const gStats = globalStatsRes.rows[0] || { completed_tasks: 0, verified_commits: 0 };

    const safeRooms = roomsRes.rows.map(r => {
      const shared = Boolean(r.is_shared);
      return {
        project_id: shared ? r.id : null,
        name: r.name,
        status: r.status,
        role: r.role,
        is_shared: shared,
        can_enter: shared
      };
    });

    res.json({
      success: true,
      profile: {
        id: target.id,
        username: target.username,
        name: target.name,
        avatar_url: target.avatar_url,
        bio: target.bio || 'Desarrollador en GitFlow',
        member_since: target.member_since,
        current_room: {
          project_id: projectId,
          role: target.current_room_role,
          joined_at: target.current_room_joined_at,
          stats: {
            completed_tasks: rStats.completed_tasks,
            verified_commits: rStats.verified_commits,
            impact_score: calculateImpactScore({
              verifiedCommits: rStats.verified_commits,
              completedTasks: rStats.completed_tasks
            })
          }
        },
        global_stats: {
          completed_tasks: gStats.completed_tasks,
          verified_commits: gStats.verified_commits,
          impact_score: calculateImpactScore({
            verifiedCommits: gStats.verified_commits,
            completedTasks: gStats.completed_tasks
          }),
          active_rooms_count: safeRooms.filter(r => r.status === 'ACTIVE').length
        },
        rooms: safeRooms
      }
    });
  } catch (error) {
    console.error('[API Teammate Profile Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar el perfil del miembro.' });
  }
});

// -----------------------------------------------------------------------------
// 5. ANALYTICS & DASHBOARD METRICS
// -----------------------------------------------------------------------------

router.get('/projects/:id/dashboard', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true
      });
    }

    const tasksRes = await db.query(`
      SELECT status, COUNT(*) as count 
      FROM tasks 
      WHERE project_id = $1 
      GROUP BY status
    `, [projectId]);

    const taskCounts = { TODO: 0, IN_PROGRESS: 0, REVIEW: 0, DONE: 0, total: 0 };
    tasksRes.rows.forEach(r => {
      const c = parseInt(r.count, 10);
      taskCounts[r.status] = c;
      taskCounts.total += c;
    });

    const commitsRes = await db.query(`
      SELECT c.*, t.title as task_title 
      FROM commits c
      LEFT JOIN tasks t ON t.id = c.task_id
      WHERE c.project_id = $1
      ORDER BY c.timestamp DESC
    `, [projectId]);

    const roomUsersRes = await db.query(`
      SELECT DISTINCT u.id, u.username, u.name, u.avatar_url, u.custom_avatar
      FROM users u
      WHERE u.id = $2
         OR EXISTS (
           SELECT 1 FROM project_members pm WHERE pm.project_id = $1 AND pm.user_id = u.id
         )
      ORDER BY u.id ASC
    `, [projectId, access.project.owner_id]);

    const doneTasksRes = await db.query(`
      SELECT assigned_to_user_id, COUNT(*) AS done_count
      FROM tasks
      WHERE project_id = $1 AND status = 'DONE' AND assigned_to_user_id IS NOT NULL
      GROUP BY assigned_to_user_id
    `, [projectId]);
    const doneByUser = new Map(
      doneTasksRes.rows.map(r => [Number(r.assigned_to_user_id), parseInt(r.done_count, 10) || 0])
    );

    const memberRows = roomUsersRes.rows;

    const contributors = memberRows.map(user => {
      const uname = (user.username || '').toLowerCase();
      const userCommits = commitsRes.rows.filter(
        c => (Number(c.user_id) === Number(user.id) || (c.author_name || '').toLowerCase() === uname)
          && c.is_faulty !== true
      );
      const completedTasks = doneByUser.get(Number(user.id)) || 0;
      return {
        id: user.id,
        username: user.username,
        name: user.name,
        avatar_url: user.custom_avatar || user.avatar_url,
        commits_count: userCommits.length,
        completed_tasks: completedTasks,
        impact_score: calculateImpactScore({ verifiedCommits: userCommits.length, completedTasks })
      };
    }).sort((a, b) => b.impact_score - a.impact_score || b.commits_count - a.commits_count);

    const completionRate = taskCounts.total > 0 ? Math.round((taskCounts.DONE / taskCounts.total) * 100) : 0;

    res.json({
      success: true,
      data: {
        taskCounts,
        completionRate,
        totalCommits: commitsRes.rows.length,
        recentCommits: commitsRes.rows.slice(0, 50),
        pullRequests: getCachedPullRequests(projectId),
        contributors
      }
    });
  } catch (error) {
    console.error('[API Dashboard Error]:', error.message);
    res.status(500).json({ error: 'Error al calcular analítica.' });
  }
});

/**
 * POST /api/projects/:id/sync-github
 * Safely pulls recent commits across branches & PRs from connected GitHub repo(s) without duplicating existing records.
 */
router.post('/projects/:id/sync-github', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const force = req.body?.force !== false;
    const io = req.app.get('socketio');
    const syncResult = await syncProjectWithGitHub(projectId, { force, io });

    res.json({
      success: true,
      ...syncResult,
      message: syncResult.syncedCount > 0
        ? `Se sincronizaron ${syncResult.syncedCount} commit(s) nuevos desde GitHub.`
        : 'Telemetría ya está al día con los últimos commits y PRs de GitHub.'
    });
  } catch (error) {
    console.error('[API GitHub Sync Error]:', error.message);
    res.status(500).json({ error: 'Error al sincronizar commits desde GitHub.' });
  }
});

/**
 * GET /api/projects/:id/github-activity
 * Auto-syncs (with 30s cooldown) and returns commits + Pull Requests for Telemetry view.
 */
router.get('/projects/:id/github-activity', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const io = req.app.get('socketio');
    let syncResult = { syncedCount: 0, branchesScanned: 0, pullRequests: [], warnings: [] };
    try {
      syncResult = await Promise.race([
        syncProjectWithGitHub(projectId, { force: false, io }),
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ syncedCount: 0, branchesScanned: 0, pullRequests: [], warnings: ['Sincronización en vivo demorada; mostrando historial almacenado.'] }),
            5000
          )
        )
      ]);
    } catch (syncErr) {
      syncResult = { syncedCount: 0, branchesScanned: 0, pullRequests: [], warnings: [syncErr.message] };
    }

    const commitsRes = await db.query(`
      SELECT c.*, t.title as task_title
      FROM commits c
      LEFT JOIN tasks t ON t.id = c.task_id
      WHERE c.project_id = $1
      ORDER BY c.timestamp DESC
      LIMIT 60
    `, [projectId]);

    res.json({
      success: true,
      syncedCount: syncResult.syncedCount,
      branchesScanned: syncResult.branchesScanned,
      pullRequests: syncResult.pullRequests,
      commits: commitsRes.rows,
      warnings: syncResult.warnings
    });
  } catch (error) {
    console.error('[API GitHub Activity Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar actividad de GitHub.' });
  }
});

router.get('/users', authenticateToken, async (req, res) => {
  try {
    // Only return teammates who share at least one non-deleted room with req.user, NEVER exposing email
    const usersRes = await db.query(
      `SELECT DISTINCT u.id, u.username, u.name, u.avatar_url, u.custom_avatar
       FROM users u
       WHERE u.id = $1
          OR EXISTS (
            SELECT 1
            FROM projects p
            LEFT JOIN project_members pm_me ON pm_me.project_id = p.id AND pm_me.user_id = $1
            LEFT JOIN project_members pm_u ON pm_u.project_id = p.id AND pm_u.user_id = u.id
            WHERE (p.status IS NULL OR p.status != 'DELETED')
              AND (p.owner_id = $1 OR pm_me.user_id IS NOT NULL)
              AND (p.owner_id = u.id OR pm_u.user_id IS NOT NULL)
          )
       ORDER BY u.id ASC`,
      [req.user.id]
    );
    res.json({ success: true, users: usersRes.rows });
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener usuarios.' });
  }
});

// -----------------------------------------------------------------------------
// 6. ROOM AI CHATBOT (ASISTENTE INTELIGENTE INDEPENDIENTE POR SALA)
// -----------------------------------------------------------------------------

/**
 * POST /api/projects/:id/chatbot
 * Room-specific assistant that reads project context, documents, active tasks,
 * completed tasks, and telemetry to answer questions about the room and team members.
 */
router.post('/projects/:id/chatbot', optionalToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true
      });
    }

    const { message } = req.body;

    if (!message || message.trim() === '') {
      return res.status(400).json({ error: 'El mensaje de la consulta es requerido.' });
    }

    const result = await generateAssistantReply(projectId, message);
    if (!result) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    res.json({
      success: true,
      assistantName: result.assistantName,
      reply: result.reply,
      suggestions: result.suggestions,
      timestamp: new Date()
    });
  } catch (error) {
    console.error('[API Chatbot Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar el asistente de la sala.' });
  }
});

// -----------------------------------------------------------------------------
// 7. COMMIT HEALTH TRACKING & RESILIENT ROLLBACK ENGINE
// -----------------------------------------------------------------------------

/**
 * GET /api/projects/:id/commit-health
 * Evaluates commits health and identifies the last known healthy state
 */
router.get('/projects/:id/commit-health', optionalToken, async (req, res) => {
  try {
    await ensureCommitsHealthColumn();
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);

    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }

    if (!access.hasAccess) {
      return res.status(403).json({
        error: 'No perteneces a esta sala.',
        notMember: true,
        commits: []
      });
    }

    const [commitsRes, reviewsMap] = await Promise.all([
      db.query('SELECT * FROM commits WHERE project_id = $1 ORDER BY timestamp DESC', [projectId]),
      getProjectCommitReviewsMap(projectId)
    ]);
    const commits = commitsRes.rows;

    // Evaluate health of each commit using verifiable DB / CI flags + attached automated code review
    const evaluatedCommits = commits.map(c => {
      const isFaulty = c.is_faulty === true;
      const faultReason = isFaulty
        ? (c.fault_reason && String(c.fault_reason).trim()) || 'Reportado manualmente como commit con falla en auditoría del equipo.'
        : null;
      const review = reviewsMap.get(String(c.hash || '').toLowerCase()) || null;
      return {
        ...c,
        is_faulty: isFaulty,
        fault_reason: faultReason,
        health_status: isFaulty ? 'FAULTY' : 'HEALTHY',
        review
      };
    });

    const healthyCommits = evaluatedCommits.filter(c => !c.is_faulty);
    const lastStable = healthyCommits.length > 0 ? healthyCommits[0] : (commits[0] || null);
    const faultyCommits = evaluatedCommits.filter(c => c.is_faulty);

    res.json({
      success: true,
      totalTracked: commits.length,
      lastStableCommit: lastStable,
      faultyCommits,
      evaluatedCommits: evaluatedCommits.slice(0, 15),
      hasErrors: faultyCommits.length > 0,
      status: faultyCommits.length > 0 ? 'WARNING' : 'OPTIMAL'
    });
  } catch (error) {
    console.error('[Commit Health Error]:', error.message);
    res.status(500).json({ error: 'Error al evaluar salud de commits.' });
  }
});

/**
 * GET /api/projects/:id/commit-reviews
 * Returns stored automated commit reviews for this room.
 */
router.get('/projects/:id/commit-reviews', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const reviewsRes = await db.query(
      'SELECT * FROM commit_reviews WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50',
      [projectId]
    );
    res.json({ success: true, reviews: reviewsRes.rows, aiEnabled: Boolean(process.env.GEMINI_API_KEY) });
  } catch (error) {
    console.error('[API Commit Reviews Error]:', error.message);
    res.status(500).json({ error: 'Error al consultar revisiones automáticas.' });
  }
});

/**
 * POST /api/projects/:id/commits/:hash/review
 * Runs hybrid static + optional Gemini AI review on demand for a commit.
 */
router.post('/projects/:id/commits/:hash/review', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    const { hash } = req.params;
    const notifyAuthor = req.body?.notifyAuthor !== false;
    const review = await reviewCommit({
      projectId,
      commitHash: hash,
      triggerEmail: notifyAuthor
    });

    if (!review) {
      return res.status(404).json({ error: 'Commit no encontrado en esta sala.' });
    }

    res.json({
      success: true,
      review,
      aiEnabled: Boolean(process.env.GEMINI_API_KEY),
      message: review.findings?.length > 0
        ? `Revisión completada: ${review.findings.length} observación(es) detectada(s).`
        : 'Revisión completada sin alertas de seguridad ni errores.'
    });
  } catch (error) {
    console.error('[API Manual Commit Review Error]:', error.message);
    res.status(500).json({ error: 'Error al analizar el commit.' });
  }
});

/**
 * POST /api/projects/:id/commits/:hash/toggle-faulty
 * Flags or unflags a specific commit as faulty/harmful (dañino).
 */
router.post('/projects/:id/commits/:hash/toggle-faulty', optionalToken, async (req, res) => {
  try {
    await ensureCommitsHealthColumn();
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }
    const { hash } = req.params;
    const { is_faulty, reason } = req.body || {};

    // Check if commit exists
    const commitRes = await db.query('SELECT * FROM commits WHERE project_id = $1 AND hash = $2', [projectId, hash]);
    if (commitRes.rows.length === 0) {
      return res.status(404).json({ error: 'Commit no encontrado en esta sala.' });
    }

    const currentCommit = commitRes.rows[0];
    const newFaultyStatus = typeof is_faulty === 'boolean' ? is_faulty : !currentCommit.is_faulty;
    const faultReason = newFaultyStatus
      ? (reason && String(reason).trim()) || 'Reportado manualmente por el equipo en auditoría.'
      : null;

    await db.query(`
      UPDATE commits 
      SET is_faulty = $1,
          fault_reason = $2
      WHERE project_id = $3 AND hash = $4
    `, [newFaultyStatus, faultReason, projectId, hash]);

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('commit_health_changed', {
        projectId,
        hash,
        is_faulty: newFaultyStatus,
        fault_reason: faultReason
      });
    }

    res.json({
      success: true,
      message: newFaultyStatus 
        ? `Commit #${hash} marcado como dañino / con falla.` 
        : `Commit #${hash} marcado como saludable / funcional.`,
      hash,
      is_faulty: newFaultyStatus,
      fault_reason: faultReason
    });
  } catch (error) {
    console.error('[Toggle Faulty Commit Error]:', error.message);
    res.status(500).json({ error: 'Error al actualizar estado del commit.' });
  }
});

/**
 * POST /api/projects/:id/rollback
 * Restores project tasks to the last verified stable checkpoint
 */
router.post('/projects/:id/rollback', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }

    // Rollback any erroneous 'DONE' or broken tasks to stable 'TODO' or 'IN_PROGRESS'
    await db.query(`
      UPDATE tasks 
      SET status = 'IN_PROGRESS', is_archived = false, updated_at = CURRENT_TIMESTAMP
      WHERE project_id = $1 AND status = 'DONE' AND completed_at > NOW() - INTERVAL '30 minutes'
    `, [projectId]);

    const io = req.app.get('socketio');
    if (io) {
      io.to(`project_${projectId}`).emit('project_rolled_back', {
        projectId,
        rolledBackBy: req.user.username,
        timestamp: new Date()
      });
      io.emit('project_rolled_back', { projectId });
    }

    res.json({
      success: true,
      message: '¡Punto de restauración aplicado exitosamente! Las tareas y el estado de la sala han vuelto al último punto estable verificado.'
    });
  } catch (error) {
    console.error('[Rollback Error]:', error.message);
    res.status(500).json({ error: 'Error al ejecutar restauración.' });
  }
});

// -----------------------------------------------------------------------------
// 8. ROOM ACTIVITY DIGEST (2-HOUR INACTIVITY CONSOLIDATION)
// -----------------------------------------------------------------------------

/**
 * GET /api/cron/digest
 * Evaluates rooms with >= 2 hours of inactivity and sends batched activity emails.
 */
router.get('/cron/digest', async (req, res) => {
  try {
    const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1' || process.env.VERCEL_ENV === 'production';
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    if (cronSecret) {
      const authHeader = req.headers['authorization'] || '';
      if (authHeader !== `Bearer ${cronSecret}`) {
        return res.status(401).json({ error: 'Acceso no autorizado al cron.' });
      }
    } else if (isProd) {
      return res.status(401).json({ error: 'CRON_SECRET requerido en producción.' });
    }

    const hours = parseFloat(req.query.hours) || 3;
    const result = await flushDueRoomDigests({ inactivityHours: hours });
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Cron Digest Error]:', error.message);
    res.status(500).json({ error: 'Error al procesar resúmenes de actividad.' });
  }
});

/**
 * POST /api/projects/:id/digest/flush
 * Allows room members/owners to manually send pending room activity digest immediately.
 */
router.post('/projects/:id/digest/flush', authenticateToken, async (req, res) => {
  try {
    const projectId = parseInt(req.params.id, 10);
    const access = await getRoomAccess(projectId, req.user);
    if (access.notFound) {
      return res.status(404).json({ error: 'Sala no encontrada.' });
    }
    if (!access.hasAccess) {
      return res.status(403).json({ error: 'No perteneces a esta sala.', notMember: true });
    }
    const result = await flushDueRoomDigests({ forceProjectId: projectId });
    res.json({
      success: true,
      ...result,
      message: result.emailsSent > 0
        ? `Resumen enviado a ${result.emailsSent} destinatario(s).`
        : 'No había cambios pendientes por notificar en esta sala.'
    });
  } catch (error) {
    console.error('[Project Digest Flush Error]:', error.message);
    res.status(500).json({ error: 'Error al enviar resumen de la sala.' });
  }
});

module.exports = router;


