const db = require('../db');
const { getCachedPullRequests, parseProjectRepos } = require('./githubSync');

const ASSISTANT_NAME = 'GitFlow Stack Asistente';

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Generates contextual, room-isolated replies for GitFlow Stack Asistente.
 */
async function generateAssistantReply(projectId, rawMessage) {
  const queryRaw = String(rawMessage || '').trim();
  const queryText = normalizeText(queryRaw);

  // 1. Load room details
  const projRes = await db.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  if (projRes.rows.length === 0) {
    return null;
  }
  const project = projRes.rows[0];
  const repos = parseProjectRepos(project.github_repo);

  // 2. Load room members + owner (strictly scoped to this room)
  const membersRes = await db.query(
    `SELECT DISTINCT u.id, u.username, u.name,
            CASE WHEN u.id = $2 THEN 'OWNER' ELSE COALESCE(pm.role, 'MEMBER') END AS role
     FROM users u
     LEFT JOIN project_members pm ON pm.project_id = $1 AND pm.user_id = u.id
     WHERE u.id = $2 OR pm.user_id IS NOT NULL
     ORDER BY u.id ASC`,
    [projectId, project.owner_id]
  );
  const roomUsers = membersRes.rows.length > 0
    ? membersRes.rows
    : (await db.query('SELECT id, username, name FROM users ORDER BY id ASC')).rows;

  // 3. Load tasks, documents, commits, and cached PRs
  const [tasksRes, docsRes, commitsRes] = await Promise.all([
    db.query(
      `SELECT t.*, u.username AS assigned_username, u.name AS assigned_name
       FROM tasks t
       LEFT JOIN users u ON u.id = t.assigned_to_user_id
       WHERE t.project_id = $1
       ORDER BY t.id ASC`,
      [projectId]
    ),
    db.query(
      `SELECT d.*, u.username AS author_username, u.name AS author_name
       FROM project_documents d
       LEFT JOIN users u ON u.id = d.created_by_user_id
       WHERE d.project_id = $1
       ORDER BY d.folder_name ASC, d.id ASC`,
      [projectId]
    ),
    db.query(
      `SELECT c.*, t.title AS task_title
       FROM commits c
       LEFT JOIN tasks t ON t.id = c.task_id
       WHERE c.project_id = $1
       ORDER BY c.timestamp DESC`,
      [projectId]
    )
  ]);

  const allTasks = tasksRes.rows;
  const activeTasks = allTasks.filter(t => t.status !== 'DONE' && !t.is_archived);
  const todoTasks = activeTasks.filter(t => t.status === 'TODO');
  const inProgressTasks = activeTasks.filter(t => t.status === 'IN_PROGRESS');
  const reviewTasks = activeTasks.filter(t => t.status === 'REVIEW');
  const completedTasks = allTasks.filter(t => t.status === 'DONE' || t.is_archived);

  const documents = docsRes.rows;
  const commits = commitsRes.rows;
  const pullRequests = getCachedPullRequests(projectId);

  const primaryUserHandle = roomUsers[0] ? `@${roomUsers[0].username}` : '@equipo';
  const defaultSuggestions = [
    '¿De qué trata esta sala?',
    '¿Qué tareas faltan por hacer?',
    `¿Qué ha hecho ${primaryUserHandle}?`,
    'Ver analítica y ranking del equipo'
  ];

  // Helper: find matching room member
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

  // INTENT 1: Specific task lookup by #ID or "tarea <ID>"
  const taskIdMatch = queryRaw.match(/(?:#|tarea\s*#?)(\d+)\b/i);
  if (taskIdMatch && taskIdMatch[1]) {
    const tid = parseInt(taskIdMatch[1], 10);
    const task = allTasks.find(t => Number(t.id) === tid);
    if (task) {
      const taskCommits = commits.filter(c => Number(c.task_id) === tid);
      reply = `### 📌 Detalle de Tarea **#${task.id}: ${task.title}**\n\n`;
      reply += `- **Estado:** \`${task.status}\` · **Prioridad:** \`${task.priority}\`\n`;
      reply += `- **Responsable:** ${task.assigned_username ? `@${task.assigned_username} (${task.assigned_name || ''})` : 'Sin asignar'}\n`;
      if (task.description) {
        reply += `\n**Descripción:**\n${task.description}\n`;
      }
      if (task.instructions) {
        reply += `\n**Instrucciones paso a paso:**\n${task.instructions.substring(0, 450)}${task.instructions.length > 450 ? '...' : ''}\n`;
      }
      if (taskCommits.length > 0) {
        reply += `\n**📡 Commits vinculados (${taskCommits.length}):**\n`;
        taskCommits.slice(0, 5).forEach(c => {
          reply += `- \`${c.hash}\`: ${c.message} *(por @${c.author_name})*\n`;
        });
      } else {
        reply += `\n*Aún no tiene commits vinculados en esta sala.*\n`;
      }
      suggestions.push('¿Qué tareas están en QA?', '¿Qué tareas faltan?', 'Ver analítica del equipo');
      return { reply, suggestions, assistantName: ASSISTANT_NAME };
    }
  }

  // INTENT 2: Specific team member report (scoped to room members)
  const targetUser = findTargetMember();
  if (targetUser) {
    const unameLower = String(targetUser.username || '').toLowerCase();
    const userTasks = activeTasks.filter(t => Number(t.assigned_to_user_id) === Number(targetUser.id));
    const userDone = completedTasks.filter(t => Number(t.assigned_to_user_id) === Number(targetUser.id));
    const userCommits = commits.filter(
      c => Number(c.user_id) === Number(targetUser.id) || String(c.author_name || '').toLowerCase() === unameLower
    );
    const impactScore = (userCommits.length * 10) + (userDone.length * 25);

    reply = `### 👤 Reporte de Actividad: **${targetUser.name || targetUser.username}** (@${targetUser.username})\n\n`;
    reply += `- **Rol en sala:** \`${targetUser.role || 'MEMBER'}\` · **Impact Score:** \`${impactScore} pts\` (${userCommits.length} commits · ${userDone.length} cerradas)\n\n`;

    if (userTasks.length > 0) {
      reply += `**📋 Tareas Activas (${userTasks.length}):**\n`;
      userTasks.slice(0, 8).forEach(t => {
        reply += `- **#${t.id} ${t.title}** · \`${t.status}\` · \`${t.priority}\`\n`;
      });
    } else {
      reply += `✅ **No tiene tareas activas pendientes** en esta sala actualmente.\n`;
    }

    if (userDone.length > 0) {
      reply += `\n**🏆 Tareas Completadas (${userDone.length}):**\n`;
      userDone.slice(0, 5).forEach(t => {
        reply += `- ~~#${t.id} ${t.title}~~ *(Completada)*\n`;
      });
    }

    if (userCommits.length > 0) {
      reply += `\n**📡 Commits Recientes (${userCommits.length}):**\n`;
      userCommits.slice(0, 5).forEach(c => {
        reply += `- \`${c.hash}\`: ${c.message}\n`;
      });
    } else {
      reply += `\n*No hay commits recientes asociados a este desarrollador en esta sala.*\n`;
    }

    suggestions.push('¿Qué tareas están en QA?', 'Ver analítica del equipo', '¿Qué tareas faltan?');
  }
  // INTENT 3: QA / Pre-review tasks
  else if (queryText.includes('qa') || queryText.includes('revision') || queryText.includes('revisar') || queryText.includes('aprobar')) {
    reply = `### 🛡️ Control de Calidad & Revisión Previa (QA) — ${reviewTasks.length} tarea(s)\n\n`;
    if (reviewTasks.length === 0) {
      reply += `✅ No hay tareas pendientes de revisión en este momento.\n`;
    } else {
      reviewTasks.forEach(t => {
        const linked = commits.filter(c => Number(c.task_id) === Number(t.id));
        reply += `- **#${t.id} ${t.title}**\n  - Responsable: **@${t.assigned_username || 'Sin asignar'}** · Commits: \`${linked.length}\`\n`;
      });
      reply += `\n💡 *Puedes inspeccionar los commits y aprobarlas desde la pestaña **Revisión Previa (QA)**.*`;
    }
    suggestions.push('¿Qué tareas faltan por hacer?', 'Ver analítica del equipo', '¿Cuáles fueron los últimos commits?');
  }
  // INTENT 4: Analytics, Impact Score & Sprint Velocity
  else if (
    queryText.includes('analitica') ||
    queryText.includes('metrica') ||
    queryText.includes('ranking') ||
    queryText.includes('impact') ||
    queryText.includes('velocidad') ||
    queryText.includes('estadistica') ||
    queryText.includes('avance')
  ) {
    const total = allTasks.length;
    const completionRate = total > 0 ? Math.round((completedTasks.length / total) * 100) : 0;

    const leaderboard = roomUsers
      .map(u => {
        const uname = String(u.username || '').toLowerCase();
        const uCommits = commits.filter(
          c => Number(c.user_id) === Number(u.id) || String(c.author_name || '').toLowerCase() === uname
        ).length;
        const uDone = completedTasks.filter(t => Number(t.assigned_to_user_id) === Number(u.id)).length;
        return {
          username: u.username,
          name: u.name,
          commits: uCommits,
          done: uDone,
          score: (uCommits * 10) + (uDone * 25)
        };
      })
      .sort((a, b) => b.score - a.score || b.commits - a.commits);

    reply = `### 📊 Analítica de la Sala: **${project.name}**\n\n`;
    reply += `- **Velocidad de Sprint:** \`${completionRate}%\` (${completedTasks.length} de ${total} tareas terminadas)\n`;
    reply += `- **Desglose Kanban:** \`${todoTasks.length}\` Por Hacer · \`${inProgressTasks.length}\` En Progreso · \`${reviewTasks.length}\` En QA · \`${completedTasks.length}\` Terminadas\n`;
    reply += `- **Commits registrados:** \`${commits.length}\`\n\n`;
    reply += '**🏆 Ranking de Impacto `(Commits × 10) + (Tareas × 25)`:**\n';
    leaderboard.forEach((m, idx) => {
      reply += `- #${idx + 1} **@${m.username}** (${m.name || m.username}): \`${m.score} pts\` · ${m.commits} commits · ${m.done} cerradas\n`;
    });

    suggestions.push('¿Qué tareas están en QA?', '¿Cuáles fueron los últimos commits?', `¿Qué ha hecho ${primaryUserHandle}?`);
  }
  // INTENT 5: Pull Requests, Merges, Webhook & GitHub sync
  else if (
    queryText.includes('pull request') ||
    /\bpr\b/.test(queryText) ||
    queryText.includes('merge') ||
    queryText.includes('webhook') ||
    queryText.includes('rama') ||
    queryText.includes('branch') ||
    queryText.includes('sincroniz')
  ) {
    reply = `### 🔀 GitHub, Pull Requests & Webhooks\n\n`;
    reply += `**Repositorios conectados:** ${repos.map(r => `\`${r}\``).join(', ') || '`Sin configurar`'}\n\n`;
    if (pullRequests.length > 0) {
      reply += `**Pull Requests recientes (${pullRequests.length}):**\n`;
      pullRequests.slice(0, 5).forEach(pr => {
        reply += `- **PR #${pr.number}** [${pr.merged ? 'MERGED' : pr.state.toUpperCase()}]: ${pr.title} *(${pr.head_branch} → ${pr.base_branch})*\n`;
      });
    } else {
      reply += `*Abre la pestaña **Telemetría Commits** o pulsa **Sincronizar GitHub** para cargar el último estado de ramas y Pull Requests.*\n`;
    }
    reply += `\n**Endpoint Webhook en Tiempo Real:** \`/api/webhook/github\` (eventos \`Push\` y \`Pull requests\`).`;
    suggestions.push('¿Cuáles fueron los últimos commits?', 'Ver analítica del equipo', '¿Qué tareas faltan?');
  }
  // INTENT 6: Team members & roles
  else if (queryText.includes('miembro') || queryText.includes('equipo') || queryText.includes('integrante') || queryText.includes('lider') || queryText.includes('quien')) {
    reply = `### 👥 Equipo de la Sala **${project.name}** (${roomUsers.length})\n\n`;
    roomUsers.forEach(u => {
      reply += `- **${u.name || u.username}** (@${u.username}) · Rol: \`${u.role || 'MEMBER'}\`\n`;
    });
    suggestions.push(`¿Qué ha hecho ${primaryUserHandle}?`, 'Ver analítica del equipo', '¿Qué tareas faltan?');
  }
  // INTENT 7: Room purpose & technical context
  else if (queryText.includes('trata') || queryText.includes('objetivo') || queryText.includes('resumen') || queryText.includes('contexto') || queryText.includes('que es') || queryText.includes('proyecto')) {
    reply = `### 🎯 Propósito de la Sala: **${project.name}**\n\n`;
    reply += `**Descripción:** ${project.description || 'Sala de desarrollo y telemetría ágil.'}\n\n`;
    reply += `**Repositorio(s) de GitHub:** ${repos.map(r => `\`${r}\``).join(', ')}\n\n`;
    reply += `**Contexto Técnico Documentado:**\n`;
    reply += `${project.context_markdown ? project.context_markdown.substring(0, 500) + (project.context_markdown.length > 500 ? '...' : '') : 'Contexto técnico en proceso de redacción.'}\n\n`;
    reply += `📊 **Resumen del Sprint:** \`${activeTasks.length}\` activas (${reviewTasks.length} en QA) · \`${completedTasks.length}\` completadas · \`${commits.length}\` commits.`;

    suggestions.push('¿Qué tareas faltan por hacer?', '¿Qué documentos hay?', 'Ver analítica del equipo');
  }
  // INTENT 8: Pending / Active tasks
  else if (queryText.includes('tarea') || queryText.includes('falta') || queryText.includes('pendiente') || queryText.includes('progreso') || queryText.includes('kanban')) {
    reply = `### 📋 Tareas Activas en la Sala (${activeTasks.length} de ${allTasks.length})\n\n`;
    if (activeTasks.length === 0) {
      reply += `🎉 ¡Excelente! Todas las tareas de esta sala han sido completadas y movidas al historial.\n`;
    } else {
      activeTasks.slice(0, 12).forEach(t => {
        reply += `- **#${t.id} ${t.title}**\n  - Estado: \`${t.status}\` · Prioridad: \`${t.priority}\` · Asignado: **@${t.assigned_username || 'Sin asignar'}**\n`;
      });
      reply += `\n💡 *Tip: Escribe el ID de cualquier tarea (ej. \`#${activeTasks[0]?.id}\`) para ver sus instrucciones y commits.*`;
    }
    suggestions.push('¿Qué tareas están en QA?', `¿Qué ha hecho ${primaryUserHandle}?`, '¿Cuáles fueron los últimos commits?');
  }
  // INTENT 9: Documents & folders
  else if (queryText.includes('documento') || queryText.includes('archivo') || queryText.includes('carpeta') || queryText.includes('pdf') || queryText.includes('docx') || queryText.includes('manual')) {
    reply = `### 📁 Repositorio de Documentos de la Sala (${documents.length} archivos)\n\n`;
    if (documents.length === 0) {
      reply += `*Aún no hay documentos cargados en esta sala. Puedes subir archivos o crear notas Markdown en la pestaña **Documentos & Contexto**.*\n`;
    } else {
      const folders = {};
      documents.forEach(d => {
        const f = d.folder_name || 'General';
        if (!folders[f]) folders[f] = [];
        folders[f].push(d);
      });

      Object.keys(folders).forEach(fName => {
        reply += `**📂 Carpeta: ${fName} (${folders[fName].length})**\n`;
        folders[fName].forEach(doc => {
          const authorLabel = doc.author_username ? `@${doc.author_username}` : 'equipo';
          reply += `- [${String(doc.file_type || 'md').toUpperCase()}] **${doc.title}** *(Autor: ${authorLabel})*\n`;
        });
        reply += `\n`;
      });
    }
    suggestions.push('¿De qué trata esta sala?', '¿Qué tareas faltan?', 'Ver analítica del equipo');
  }
  // INTENT 10: Recent Commits
  else if (queryText.includes('commit') || queryText.includes('telemetria') || queryText.includes('push')) {
    reply = `### 📡 Telemetría de Commits Recientes (${commits.length} registrados)\n\n`;
    if (commits.length === 0) {
      reply += `*No hay commits registrados todavía. Usa **Sincronizar GitHub** en la pestaña de Telemetría.*\n`;
    } else {
      commits.slice(0, 7).forEach(c => {
        const taskTag = c.task_id ? ` · Tarea \`#${c.task_id}\`` : '';
        reply += `- \`${c.hash}\`: **${c.message}** · @${c.author_name}${taskTag}\n`;
      });
    }
    suggestions.push('Ver Pull Requests y merges', 'Ver analítica del equipo', '¿Qué tareas están en QA?');
  }
  // INTENT 11: Keyword search inside room knowledge base (context, documents, tasks)
  else {
    const stopWords = new Set(['como', 'para', 'sobre', 'donde', 'cual', 'cuales', 'tiene', 'esta', 'este', 'algo', 'todo', 'hola', 'buenas', 'ayuda', 'puedes', 'hacer']);
    const keywords = queryText
      .replace(/[^a-z0-9_\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 4 && !stopWords.has(w));

    const docHits = keywords.length > 0
      ? documents.filter(d => {
          const haystack = normalizeText(`${d.title} ${d.folder_name} ${d.content_markdown}`);
          return keywords.some(k => haystack.includes(k));
        })
      : [];

    const taskHits = keywords.length > 0
      ? allTasks.filter(t => {
          const haystack = normalizeText(`${t.title} ${t.description} ${t.instructions}`);
          return keywords.some(k => haystack.includes(k));
        })
      : [];

    const contextHit = keywords.length > 0 && keywords.some(k => normalizeText(project.context_markdown).includes(k));

    if (docHits.length > 0 || taskHits.length > 0 || contextHit) {
      reply = `### 🔎 Resultados en la base de conocimiento de **${project.name}**\n\n`;
      if (contextHit && project.context_markdown) {
        reply += `**📘 Contexto del Proyecto:**\n${project.context_markdown.substring(0, 300)}...\n\n`;
      }
      if (docHits.length > 0) {
        reply += `**📁 Documentos relacionados (${docHits.length}):**\n`;
        docHits.slice(0, 4).forEach(d => {
          const snippet = d.content_markdown ? ` — *${d.content_markdown.replace(/\s+/g, ' ').substring(0, 120)}...*` : '';
          reply += `- **[${d.folder_name}] ${d.title}**${snippet}\n`;
        });
        reply += `\n`;
      }
      if (taskHits.length > 0) {
        reply += `**📋 Tareas relacionadas (${taskHits.length}):**\n`;
        taskHits.slice(0, 5).forEach(t => {
          reply += `- **#${t.id} ${t.title}** · \`${t.status}\` · @${t.assigned_username || 'Sin asignar'}\n`;
        });
      }
      suggestions.push(...defaultSuggestions.slice(0, 3));
    } else {
      // DEFAULT / HELP CASE
      reply = `Hola, soy **${ASSISTANT_NAME}**, el copiloto técnico de la sala **${project.name}**.\n\n`;
      reply += `Puedo ayudarte en tiempo real con:\n`;
      reply += `- 🎯 **Contexto y documentación** (*"¿De qué trata esta sala?"* o *"¿Qué documentos hay?"*)\n`;
      reply += `- 📋 **Tablero y tareas por ID** (*"¿Qué tareas faltan?"*, *"¿Qué hay en QA?"* o *"Detalle de #${allTasks[0]?.id || 1}"*)\n`;
      reply += `- 👤 **Actividad por integrante** (*"¿Qué ha hecho ${primaryUserHandle}?"* o *"¿Quiénes son los miembros?"*)\n`;
      reply += `- 📊 **Analítica y GitHub** (*"Ver analítica y ranking"*, *"Últimos commits"* o *"Pull Requests y merges"*)\n`;
      reply += `- 🔎 **Búsqueda en documentos y tareas** (escribe cualquier tema técnico guardado en la sala)\n`;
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
