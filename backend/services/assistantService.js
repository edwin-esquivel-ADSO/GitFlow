const db = require('../db');
const { getCachedPullRequests, parseProjectRepos } = require('./githubSync');
const { calculateImpactScore } = require('../utils/scoring');

const ASSISTANT_NAME = 'GitFlow Stack Asistente';

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Generates rich, room-isolated, real-time replies for GitFlow Stack Asistente.
 */
async function generateAssistantReply(projectId, rawMessage) {
  const queryRaw = String(rawMessage || '').trim();
  const queryText = normalizeText(queryRaw);

  // 1. Load room details (exclude sensitive room_seed)
  const projRes = await db.query(
    'SELECT id, name, description, github_repo, context_markdown, owner_id, status FROM projects WHERE id = $1',
    [projectId]
  );
  if (projRes.rows.length === 0) {
    return null;
  }
  const project = projRes.rows[0];
  const repos = parseProjectRepos(project.github_repo);

  // 2. Load room members + owner, tasks, documents, commits, QA rounds in parallel
  const [membersRes, tasksRes, docsRes, commitsRes, qaEventsRes] = await Promise.all([
    db.query(
      `SELECT m.id, m.username, m.name, m.role
       FROM (
         SELECT DISTINCT ON (u.id)
                u.id,
                u.username,
                u.name,
                CASE WHEN u.id = $2 THEN 'OWNER' ELSE COALESCE(pm.role, 'MEMBER') END AS role,
                CASE WHEN u.id = $2 THEN 0 ELSE 1 END AS owner_sort
         FROM users u
         LEFT JOIN project_members pm ON pm.project_id = $1 AND pm.user_id = u.id
         WHERE u.id = $2 OR pm.user_id IS NOT NULL
         ORDER BY u.id
       ) m
       ORDER BY m.owner_sort ASC, m.id ASC`,
      [projectId, project.owner_id]
    ),
    db.query(
      `SELECT t.id, t.project_id, t.title, t.description, t.instructions, t.completion_notes,
              t.status, t.priority, t.assigned_to_user_id, t.is_archived, t.completed_at,
              u.username AS assigned_username, u.name AS assigned_name
       FROM tasks t
       LEFT JOIN users u ON u.id = t.assigned_to_user_id
       WHERE t.project_id = $1
       ORDER BY t.id ASC`,
      [projectId]
    ),
    db.query(
      `SELECT d.id, d.folder_name, d.title, d.file_type, d.content_markdown,
              u.username AS author_username
       FROM project_documents d
       LEFT JOIN users u ON u.id = d.created_by_user_id
       WHERE d.project_id = $1
       ORDER BY d.folder_name ASC, d.id ASC`,
      [projectId]
    ),
    db.query(
      `SELECT c.id, c.task_id, c.user_id, c.hash, c.message, c.author_name,
              c.url, c.is_faulty, c.fault_reason, c.timestamp, t.title AS task_title
       FROM commits c
       LEFT JOIN tasks t ON t.id = c.task_id
       WHERE c.project_id = $1
       ORDER BY c.timestamp DESC`,
      [projectId]
    ),
    db.query(
      `SELECT e.id, e.task_id, e.round_number, e.event_type, e.content, e.commit_hash, e.created_at,
              u.username AS actor_username
       FROM task_qa_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.project_id = $1
       ORDER BY e.round_number DESC, e.created_at DESC, e.id DESC`,
      [projectId]
    ).catch(() => ({ rows: [] }))
  ]);

  const roomUsers = membersRes.rows;
  const allTasks = tasksRes.rows;
  const activeTasks = allTasks.filter(t => t.status !== 'DONE' && !t.is_archived);
  const todoTasks = activeTasks.filter(t => t.status === 'TODO');
  const inProgressTasks = activeTasks.filter(t => t.status === 'IN_PROGRESS');
  const reviewTasks = activeTasks.filter(t => t.status === 'REVIEW');
  const completedTasks = allTasks.filter(t => t.status === 'DONE' || t.is_archived);
  const urgentTasks = activeTasks.filter(t => t.priority === 'URGENT' || t.priority === 'HIGH');

  const documents = docsRes.rows;
  const commits = commitsRes.rows;
  const faultyCommits = commits.filter(c => c.is_faulty === true);
  const qaEvents = qaEventsRes.rows || [];
  const pullRequests = getCachedPullRequests(projectId);
  const openPullRequests = pullRequests.filter(pr => pr.state === 'open' && !pr.merged);

  // Map QA events by task_id for quick lookups
  const qaByTask = new Map();
  for (const ev of qaEvents) {
    const tid = Number(ev.task_id);
    if (!qaByTask.has(tid)) qaByTask.set(tid, []);
    qaByTask.get(tid).push(ev);
  }

  const returnedActiveTasks = activeTasks.filter(t => {
    const evs = qaByTask.get(Number(t.id)) || [];
    const lastLife = evs.find(e => e.event_type === 'QA_RETURNED' || e.event_type === 'SENT_TO_QA' || e.event_type === 'QA_APPROVED');
    return lastLife && lastLife.event_type === 'QA_RETURNED';
  });

  const primaryUserHandle = roomUsers[0] ? `@${roomUsers[0].username}` : '@equipo';
  const defaultSuggestions = [
    '¿Qué sigue y qué es urgente?',
    '¿Qué tareas están en QA o devueltas?',
    'Ver analítica y ranking del equipo',
    'Pull Requests abiertos y commits'
  ];

  const getUserVerifiedCommits = (u) => {
    const uname = String(u.username || '').toLowerCase();
    return commits.filter(
      c => (Number(c.user_id) === Number(u.id) || String(c.author_name || '').toLowerCase() === uname)
        && c.is_faulty !== true
    );
  };

  const findTargetMember = () => {
    return roomUsers.find(u => {
      const uname = normalizeText(u.username);
      if (uname && queryText.includes(uname)) return true;
      const nameParts = normalizeText(u.name).split(/\s+/).filter(p => p.length >= 3);
      return nameParts.some(part => new RegExp(`\\b${part}\\b`, 'i').test(queryText));
    });
  };

  let reply = '';
  const suggestions = [];

  // INTENT 1: Specific task lookup by #ID or "tarea <ID>" (now includes QA rounds & rejection notes!)
  const taskIdMatch = queryRaw.match(/(?:#|tarea\s*#?)(\d+)\b/i);
  if (taskIdMatch && taskIdMatch[1]) {
    const tid = parseInt(taskIdMatch[1], 10);
    const task = allTasks.find(t => Number(t.id) === tid);
    if (task) {
      const taskCommits = commits.filter(c => Number(c.task_id) === tid);
      const taskQa = qaByTask.get(tid) || [];
      const latestReturn = taskQa.find(e => e.event_type === 'QA_RETURNED');
      const latestApproval = taskQa.find(e => e.event_type === 'QA_APPROVED');

      reply = `### Detalle de Tarea **#${task.id}: ${task.title}**\n\n`;
      reply += `- **Estado:** \`${task.status}\` · **Prioridad:** \`${task.priority}\`\n`;
      reply += `- **Responsable:** ${task.assigned_username ? `@${task.assigned_username} (${task.assigned_name || ''})` : 'Sin asignar'}\n`;
      if (taskQa.length > 0) {
        reply += `- **Historial QA:** \`${taskQa.length}\` evento(s) registrado(s)\n`;
      }
      if (task.description) {
        reply += `\n**Descripción:**\n${task.description}\n`;
      }
      if (latestReturn && task.status !== 'DONE') {
        reply += `\n**Última devolución de QA (Ronda #${latestReturn.round_number} · @${latestReturn.actor_username || 'revisor'}):**\n${latestReturn.content || 'Requiere ajustes.'}\n`;
      }
      if (latestApproval && task.status === 'DONE') {
        reply += `\n**Dictamen de aprobación (por @${latestApproval.actor_username || 'QA'}):**\n${latestApproval.content || 'Aprobada en QA.'}\n`;
      }
      if (task.instructions) {
        reply += `\n**Instrucciones paso a paso:**\n${task.instructions.substring(0, 420)}${task.instructions.length > 420 ? '...' : ''}\n`;
      }
      if (taskCommits.length > 0) {
        reply += `\n**Commits vinculados (${taskCommits.length}):**\n`;
        taskCommits.slice(0, 6).forEach(c => {
          const flag = c.is_faulty ? ' [FALLA]' : '';
          reply += `- \`${c.hash}\`${flag}: ${c.message} *(por @${c.author_name})*\n`;
        });
      } else {
        reply += `\n*Aún no tiene commits vinculados en esta sala.*\n`;
      }
      suggestions.push('¿Qué tareas están en QA o devueltas?', '¿Qué sigue y qué es urgente?', 'Ver analítica y ranking del equipo');
      return { reply, suggestions, assistantName: ASSISTANT_NAME };
    }
  }

  // INTENT 2: Next steps / Recommendations / Sprint Priorities
  if (
    queryText.includes('que sigue') ||
    queryText.includes('siguiente') ||
    queryText.includes('recomend') ||
    queryText.includes('prioridad') ||
    queryText.includes('urgente') ||
    queryText.includes('riesgo') ||
    queryText.includes('bloqueo') ||
    queryText.includes('plan')
  ) {
    reply = `### Prioridades y Próximos Pasos — **${project.name}**\n\n`;
    let itemsCount = 0;

    if (faultyCommits.length > 0) {
      itemsCount++;
      reply += `**1. Commits con falla reportada (${faultyCommits.length}):**\n`;
      faultyCommits.slice(0, 3).forEach(c => {
        reply += `- \`${c.hash}\`: ${c.fault_reason || c.message}\n`;
      });
      reply += `\n`;
    }

    if (returnedActiveTasks.length > 0) {
      itemsCount++;
      reply += `**Correcciones pendientes devueltas desde QA (${returnedActiveTasks.length}):**\n`;
      returnedActiveTasks.slice(0, 5).forEach(t => {
        const ret = (qaByTask.get(Number(t.id)) || []).find(e => e.event_type === 'QA_RETURNED');
        const shortNote = ret?.content ? ` — *${ret.content.replace(/\s+/g, ' ').substring(0, 110)}*` : '';
        reply += `- **#${t.id} ${t.title}** (@${t.assigned_username || 'sin asignar'})${shortNote}\n`;
      });
      reply += `\n`;
    }

    if (reviewTasks.length > 0) {
      itemsCount++;
      reply += `**Listas para revisar en QA (${reviewTasks.length}):**\n`;
      reviewTasks.slice(0, 5).forEach(t => {
        reply += `- **#${t.id} ${t.title}** (@${t.assigned_username || 'sin asignar'})\n`;
      });
      reply += `\n`;
    }

    if (openPullRequests.length > 0) {
      itemsCount++;
      reply += `**Pull Requests abiertos por revisar/mergear (${openPullRequests.length}):**\n`;
      openPullRequests.slice(0, 4).forEach(pr => {
        reply += `- **PR #${pr.number}**: ${pr.title} *(@${pr.author})*\n`;
      });
      reply += `\n`;
    }

    if (urgentTasks.length > 0) {
      itemsCount++;
      reply += `**Tareas de prioridad Alta/Urgente (${urgentTasks.length}):**\n`;
      urgentTasks.slice(0, 6).forEach(t => {
        reply += `- **#${t.id} ${t.title}** · \`${t.priority}\` · \`${t.status}\` · @${t.assigned_username || 'sin asignar'}\n`;
      });
    }

    if (itemsCount === 0) {
      reply += `No hay bloqueos, fallas ni tareas urgentes pendientes en **${project.name}**. Puedes crear nuevas tareas desde el Tablero Ágil o sincronizar GitHub.`;
    }
    suggestions.push('Ver analítica y ranking del equipo', 'Pull Requests abiertos y commits', '¿De qué trata esta sala?');
    return { reply, suggestions, assistantName: ASSISTANT_NAME };
  }

  // INTENT 3: Specific team member report (strictly scoped to room members + unified score)
  const targetUser = findTargetMember();
  if (targetUser) {
    const userTasks = activeTasks.filter(t => Number(t.assigned_to_user_id) === Number(targetUser.id));
    const userDone = completedTasks.filter(t => Number(t.assigned_to_user_id) === Number(targetUser.id));
    const userVerifiedCommits = getUserVerifiedCommits(targetUser);
    const impactScore = calculateImpactScore({
      verifiedCommits: userVerifiedCommits.length,
      completedTasks: userDone.length
    });
    const userReturns = returnedActiveTasks.filter(t => Number(t.assigned_to_user_id) === Number(targetUser.id));

    reply = `### Actividad de **${targetUser.name || targetUser.username}** (@${targetUser.username})\n\n`;
    reply += `- **Rol:** \`${targetUser.role || 'MEMBER'}\` · **Puntos en sala:** \`${impactScore} pts\` (${userVerifiedCommits.length} commits verificados · ${userDone.length} cerradas)\n`;
    if (userReturns.length > 0) {
      reply += `- **Correcciones QA activas:** \`${userReturns.length}\` tarea(s)\n`;
    }
    reply += `\n`;

    if (userTasks.length > 0) {
      reply += `**Tareas Activas (${userTasks.length}):**\n`;
      userTasks.slice(0, 8).forEach(t => {
        reply += `- **#${t.id} ${t.title}** · \`${t.status}\` · \`${t.priority}\`\n`;
      });
    } else {
      reply += `No tiene tareas activas pendientes en esta sala.\n`;
    }

    if (userDone.length > 0) {
      reply += `\n**Tareas Completadas (${userDone.length}):**\n`;
      userDone.slice(0, 5).forEach(t => {
        reply += `- ~~#${t.id} ${t.title}~~\n`;
      });
    }

    if (userVerifiedCommits.length > 0) {
      reply += `\n**Commits Recientes (${userVerifiedCommits.length}):**\n`;
      userVerifiedCommits.slice(0, 5).forEach(c => {
        reply += `- \`${c.hash}\`: ${c.message}\n`;
      });
    } else {
      reply += `\n*No hay commits verificados asociados a este miembro en esta sala.*\n`;
    }

    suggestions.push('¿Qué tareas están en QA o devueltas?', 'Ver analítica y ranking del equipo', '¿Qué sigue y qué es urgente?');
  }
  // INTENT 4: QA / Pre-review & returned tasks with exact feedback
  else if (
    queryText.includes('qa') ||
    queryText.includes('revision') ||
    queryText.includes('revisar') ||
    queryText.includes('aprobar') ||
    queryText.includes('devuelta') ||
    queryText.includes('rechaz') ||
    queryText.includes('correccion')
  ) {
    reply = `### Revisión Previa (QA) — **${reviewTasks.length}** en revisión · **${returnedActiveTasks.length}** devuelta(s)\n\n`;
    if (reviewTasks.length > 0) {
      reply += `**Esperando dictamen QA (${reviewTasks.length}):**\n`;
      reviewTasks.forEach(t => {
        const linked = commits.filter(c => Number(c.task_id) === Number(t.id));
        reply += `- **#${t.id} ${t.title}** · @${t.assigned_username || 'Sin asignar'} · \`${linked.length}\` commit(s)\n`;
      });
      reply += `\n`;
    } else {
      reply += `No hay tareas esperando dictamen en **Revisión Previa (QA)**.\n\n`;
    }

    if (returnedActiveTasks.length > 0) {
      reply += `**Devueltas desde QA con ajustes pendientes (${returnedActiveTasks.length}):**\n`;
      returnedActiveTasks.forEach(t => {
        const ret = (qaByTask.get(Number(t.id)) || []).find(e => e.event_type === 'QA_RETURNED');
        reply += `- **#${t.id} ${t.title}** (@${t.assigned_username || 'sin asignar'})\n`;
        if (ret?.content) {
          reply += `  - Motivo (Ronda #${ret.round_number}): ${ret.content.replace(/\s+/g, ' ').substring(0, 180)}\n`;
        }
      });
    }
    suggestions.push('¿Qué sigue y qué es urgente?', 'Ver analítica y ranking del equipo', 'Pull Requests abiertos y commits');
  }
  // INTENT 5: Analytics, Impact Score & Sprint Velocity (unified scoring!)
  else if (
    queryText.includes('analitica') ||
    queryText.includes('metrica') ||
    queryText.includes('ranking') ||
    queryText.includes('impact') ||
    queryText.includes('punto') ||
    queryText.includes('score') ||
    queryText.includes('velocidad') ||
    queryText.includes('estadistica') ||
    queryText.includes('avance')
  ) {
    const total = allTasks.length;
    const completionRate = total > 0 ? Math.round((completedTasks.length / total) * 100) : 0;

    const leaderboard = roomUsers
      .map(u => {
        const uCommits = getUserVerifiedCommits(u).length;
        const uDone = completedTasks.filter(t => Number(t.assigned_to_user_id) === Number(u.id)).length;
        return {
          username: u.username,
          name: u.name,
          commits: uCommits,
          done: uDone,
          score: calculateImpactScore({ verifiedCommits: uCommits, completedTasks: uDone })
        };
      })
      .sort((a, b) => b.score - a.score || b.commits - a.commits);

    reply = `### Analítica de **${project.name}**\n\n`;
    reply += `- **Avance del Sprint:** \`${completionRate}%\` (${completedTasks.length} de ${total} tareas terminadas)\n`;
    reply += `- **Kanban:** \`${todoTasks.length}\` Por Hacer · \`${inProgressTasks.length}\` En Progreso · \`${reviewTasks.length}\` En QA · \`${completedTasks.length}\` Terminadas\n`;
    reply += `- **Commits verificados:** \`${commits.length - faultyCommits.length}\``;
    if (faultyCommits.length > 0) reply += ` · \`${faultyCommits.length}\` con falla`;
    reply += `\n\n**Ranking de Impacto \`(Commits × 10) + (Tareas × 25)\`:**\n`;
    leaderboard.forEach((m, idx) => {
      reply += `- #${idx + 1} **@${m.username}** (${m.name || m.username}): \`${m.score} pts\` · ${m.commits} commits · ${m.done} cerradas\n`;
    });

    suggestions.push('¿Qué sigue y qué es urgente?', '¿Qué tareas están en QA o devueltas?', `¿Qué ha hecho ${primaryUserHandle}?`);
  }
  // INTENT 6: Pull Requests, Merges, Webhook & GitHub sync
  else if (
    queryText.includes('pull request') ||
    /\bpr\b/.test(queryText) ||
    /\bprs\b/.test(queryText) ||
    queryText.includes('merge') ||
    queryText.includes('webhook') ||
    queryText.includes('rama') ||
    queryText.includes('branch') ||
    queryText.includes('sincroniz')
  ) {
    reply = `### GitHub & Pull Requests\n\n`;
    reply += `**Repositorios:** ${repos.map(r => `\`${r}\``).join(', ') || '`Sin configurar`'}\n\n`;
    if (pullRequests.length > 0) {
      reply += `**Pull Requests (${pullRequests.length} · ${openPullRequests.length} abiertos):**\n`;
      pullRequests.slice(0, 6).forEach(pr => {
        reply += `- **PR #${pr.number}** [${pr.merged ? 'MERGED' : pr.state.toUpperCase()}]: ${pr.title} *(${pr.head_branch} → ${pr.base_branch})*\n`;
      });
    } else {
      reply += `*Abre la pestaña **Telemetría Commits** o pulsa **Sincronizar GitHub** para refrescar ramas y Pull Requests.*\n`;
    }
    suggestions.push('Últimos commits', '¿Qué tareas están en QA o devueltas?', 'Ver analítica y ranking del equipo');
  }
  // INTENT 7: Team members & roles
  else if (queryText.includes('miembro') || queryText.includes('equipo') || queryText.includes('integrante') || queryText.includes('lider') || queryText.includes('quien')) {
    reply = `### Equipo de **${project.name}** (${roomUsers.length})\n\n`;
    roomUsers.forEach(u => {
      const roleLabel = u.role === 'OWNER' ? 'Líder' : 'Miembro';
      const score = calculateImpactScore({
        verifiedCommits: getUserVerifiedCommits(u).length,
        completedTasks: completedTasks.filter(t => Number(t.assigned_to_user_id) === Number(u.id)).length
      });
      reply += `- **${u.name || u.username}** (@${u.username}) · ${roleLabel} · \`${score} pts\`\n`;
    });
    suggestions.push(`¿Qué ha hecho ${primaryUserHandle}?`, 'Ver analítica y ranking del equipo', '¿Qué sigue y qué es urgente?');
  }
  // INTENT 8: Room purpose & executive summary
  else if (queryText.includes('trata') || queryText.includes('objetivo') || queryText.includes('resumen') || queryText.includes('contexto') || queryText.includes('que es') || queryText.includes('proyecto')) {
    const total = allTasks.length;
    const rate = total > 0 ? Math.round((completedTasks.length / total) * 100) : 0;
    reply = `### Resumen Ejecutivo: **${project.name}**\n\n`;
    reply += `**Descripción:** ${project.description || 'Sala de desarrollo y telemetría ágil.'}\n`;
    reply += `**Repositorio(s):** ${repos.map(r => `\`${r}\``).join(', ')}\n`;
    reply += `**Progreso:** \`${rate}%\` (${completedTasks.length}/${total} terminadas · ${reviewTasks.length} en QA · ${returnedActiveTasks.length} devueltas · ${commits.length} commits)\n\n`;
    if (project.context_markdown) {
      reply += `**Contexto Técnico:**\n${project.context_markdown.substring(0, 480)}${project.context_markdown.length > 480 ? '...' : ''}\n`;
    }
    suggestions.push('¿Qué sigue y qué es urgente?', '¿Qué documentos hay?', 'Ver analítica y ranking del equipo');
  }
  // INTENT 9: Pending / Active tasks
  else if (queryText.includes('tarea') || queryText.includes('falta') || queryText.includes('pendiente') || queryText.includes('progreso') || queryText.includes('kanban')) {
    reply = `### Tareas Activas (${activeTasks.length} de ${allTasks.length})\n\n`;
    if (activeTasks.length === 0) {
      reply += `Todas las tareas de esta sala están completadas en el historial.\n`;
    } else {
      activeTasks.slice(0, 12).forEach(t => {
        reply += `- **#${t.id} ${t.title}** · \`${t.status}\` · \`${t.priority}\` · @${t.assigned_username || 'Sin asignar'}\n`;
      });
      reply += `\n*Escribe el ID de cualquier tarea (ej. \`#${activeTasks[0]?.id}\`) para ver sus instrucciones, rondas QA y commits.*`;
    }
    suggestions.push('¿Qué tareas están en QA o devueltas?', '¿Qué sigue y qué es urgente?', `¿Qué ha hecho ${primaryUserHandle}?`);
  }
  // INTENT 10: Documents & folders
  else if (queryText.includes('documento') || queryText.includes('archivo') || queryText.includes('carpeta') || queryText.includes('pdf') || queryText.includes('docx') || queryText.includes('manual')) {
    reply = `### Documentos de la Sala (${documents.length})\n\n`;
    if (documents.length === 0) {
      reply += `*Aún no hay documentos cargados. Puedes crear notas o subir archivos en **Documentos & Contexto**.*\n`;
    } else {
      const folders = {};
      documents.forEach(d => {
        const f = d.folder_name || 'General';
        if (!folders[f]) folders[f] = [];
        folders[f].push(d);
      });
      Object.keys(folders).forEach(fName => {
        reply += `**${fName} (${folders[fName].length})**\n`;
        folders[fName].forEach(doc => {
          reply += `- [${String(doc.file_type || 'md').toUpperCase()}] **${doc.title}** *(@${doc.author_username || 'equipo'})*\n`;
        });
        reply += `\n`;
      });
    }
    suggestions.push('¿De qué trata esta sala?', '¿Qué sigue y qué es urgente?', 'Ver analítica y ranking del equipo');
  }
  // INTENT 11: Recent Commits & health
  else if (queryText.includes('commit') || queryText.includes('telemetria') || queryText.includes('push') || queryText.includes('falla')) {
    reply = `### Commits Recientes (${commits.length} registrados)\n\n`;
    if (commits.length === 0) {
      reply += `*No hay commits registrados todavía. Usa **Sincronizar GitHub** en Telemetría.*\n`;
    } else {
      commits.slice(0, 8).forEach(c => {
        const taskTag = c.task_id ? ` · \`#${c.task_id}\`` : '';
        const faultTag = c.is_faulty ? ` [FALLA: ${c.fault_reason || 'reportado'}]` : '';
        reply += `- \`${c.hash}\`: **${c.message}** · @${c.author_name}${taskTag}${faultTag}\n`;
      });
    }
    suggestions.push('Pull Requests abiertos y commits', 'Ver analítica y ranking del equipo', '¿Qué tareas están en QA o devueltas?');
  }
  // INTENT 12: Keyword search inside room knowledge base (context, docs, tasks, QA notes)
  else {
    const stopWords = new Set(['como', 'para', 'sobre', 'donde', 'cual', 'cuales', 'tiene', 'esta', 'este', 'algo', 'todo', 'hola', 'buenas', 'ayuda', 'puedes', 'hacer']);
    const keywords = queryText
      .replace(/[^a-z0-9_\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 4 && !stopWords.has(w));

    const docHits = keywords.length > 0
      ? documents.filter(d => keywords.some(k => normalizeText(`${d.title} ${d.folder_name} ${d.content_markdown}`).includes(k)))
      : [];
    const taskHits = keywords.length > 0
      ? allTasks.filter(t => keywords.some(k => normalizeText(`${t.title} ${t.description} ${t.instructions}`).includes(k)))
      : [];
    const qaHits = keywords.length > 0
      ? qaEvents.filter(e => keywords.some(k => normalizeText(e.content).includes(k)))
      : [];
    const contextHit = keywords.length > 0 && keywords.some(k => normalizeText(project.context_markdown).includes(k));

    if (docHits.length > 0 || taskHits.length > 0 || qaHits.length > 0 || contextHit) {
      reply = `### Resultados en **${project.name}**\n\n`;
      if (contextHit && project.context_markdown) {
        reply += `**Contexto:**\n${project.context_markdown.substring(0, 260)}...\n\n`;
      }
      if (docHits.length > 0) {
        reply += `**Documentos (${docHits.length}):**\n`;
        docHits.slice(0, 4).forEach(d => {
          reply += `- **[${d.folder_name}] ${d.title}**\n`;
        });
        reply += `\n`;
      }
      if (taskHits.length > 0) {
        reply += `**Tareas (${taskHits.length}):**\n`;
        taskHits.slice(0, 5).forEach(t => {
          reply += `- **#${t.id} ${t.title}** · \`${t.status}\` · @${t.assigned_username || 'Sin asignar'}\n`;
        });
        reply += `\n`;
      }
      if (qaHits.length > 0) {
        reply += `**Notas QA relacionadas (${qaHits.length}):**\n`;
        qaHits.slice(0, 3).forEach(e => {
          reply += `- Tarea **#${e.task_id}** (Ronda #${e.round_number}): ${String(e.content || '').replace(/\s+/g, ' ').substring(0, 130)}\n`;
        });
      }
      suggestions.push(...defaultSuggestions.slice(0, 3));
    } else {
      reply = `Hola, soy **${ASSISTANT_NAME}**, el copiloto técnico de **${project.name}**.\n\n`;
      reply += `Puedo ayudarte al instante con:\n`;
      reply += `- **Prioridades y bloqueos** (*"¿Qué sigue y qué es urgente?"*)\n`;
      reply += `- **QA y devoluciones** (*"¿Qué tareas están en QA o devueltas?"* o *"Detalle de #${allTasks[0]?.id || 1}"*)\n`;
      reply += `- **Equipo y puntaje** (*"¿Qué ha hecho ${primaryUserHandle}?"* o *"Ver analítica y ranking"*)\n`;
      reply += `- **GitHub y PRs** (*"Pull Requests abiertos y commits"* o *"Últimos commits"*)\n`;
      reply += `- **Búsqueda interna** en contexto, documentos, tareas y rondas QA.\n`;
      suggestions.push(...defaultSuggestions);
    }
  }

  return {
    reply,
    suggestions,
    assistantName: ASSISTANT_NAME
  };
}

module.exports = {
  ASSISTANT_NAME,
  generateAssistantReply
};
