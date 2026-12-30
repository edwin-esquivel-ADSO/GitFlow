const axios = require('axios');
const db = require('../db');
const { sendCommitReviewEmail } = require('../utils/mailer');
const { parseProjectRepos } = require('./githubSync');

const SKIP_FILE_REGEX = /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|\.map$|\.min\.js$|\.min\.css$|\.(?:png|jpg|jpeg|gif|webp|ico|pdf|zip|woff2?|ttf|mp4)$)/i;
const MAX_PATCH_CHARS = 18000;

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
 * Masks potential secrets before sending any diff snippet to an external LLM.
 */
function maskSecrets(text) {
  return String(text || '')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, 'ghp_[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]')
    .replace(/npg_[A-Za-z0-9]{10,}/g, 'npg_[REDACTED]')
    .replace(/re_[A-Za-z0-9_]{12,}/g, 're_[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{25,}/g, 'AIza[REDACTED]')
    .replace(/AKIA[0-9A-Z]{16}/g, 'AKIA[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s"']+/gi, 'postgresql://[REDACTED]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]');
}

/**
 * Layer 1: Deterministic static security & bug checks on added diff lines only (+...).
 * Zero LLM cost and concrete file/line evidence.
 */
function runStaticChecks(files = []) {
  const findings = [];
  const rules = [
    {
      id: 'HARDCODED_SECRET',
      type: 'SECURITY',
      severity: 'HIGH',
      regex: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npg_[A-Za-z0-9]{12,}|re_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{25,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/,
      problem: 'Posible credencial, token o llave privada expuesta directamente en el código.',
      howToFix: 'Elimina el secreto del código, rótalo inmediatamente en el proveedor y léelo desde variables de entorno (.env / Vercel).'
    },
    {
      id: 'DB_URL_LEAK',
      type: 'SECURITY',
      severity: 'HIGH',
      regex: /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s"'`]+/i,
      problem: 'Cadena de conexión a PostgreSQL con credenciales embebidas en el código fuente.',
      howToFix: 'Usa process.env.DATABASE_URL o process.env.NEON_DB_URL y rota la contraseña expuesta.'
    },
    {
      id: 'MERGE_CONFLICT',
      type: 'BUG',
      severity: 'HIGH',
      regex: /^(?:<{7}|={7}|>{7})(?:\s|$)/,
      problem: 'Se encontraron marcadores de conflicto de Git sin resolver.',
      howToFix: 'Resuelve el conflicto conservando la versión correcta del código y vuelve a hacer commit.'
    },
    {
      id: 'EVAL_EXEC',
      type: 'SECURITY',
      severity: 'HIGH',
      regex: /\b(?:eval|new\s+Function)\s*\(/,
      problem: 'Uso de eval() o new Function(), riesgo de ejecución remota de código (XSS/RCE).',
      howToFix: 'Reemplaza la evaluación dinámica por parsing seguro (JSON.parse) o un mapa de funciones permitido.'
    },
    {
      id: 'XSS_SINK',
      type: 'SECURITY',
      severity: 'MEDIUM',
      regex: /dangerouslySetInnerHTML|\.innerHTML\s*=|document\.write\s*\(/,
      problem: 'Inserción directa de HTML sin sanitizar detectada (riesgo potencial de XSS).',
      howToFix: 'Renderiza texto plano en React/DOM o sanitiza estrictamente el HTML con DOMPurify antes de insertarlo.'
    },
    {
      id: 'SQL_TEMPLATE_INTERP',
      type: 'SECURITY',
      severity: 'HIGH',
      regex: /\.query\s*\(\s*`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/i,
      problem: 'Posible interpolación directa de variables en una consulta SQL.',
      howToFix: 'Usa consultas parametrizadas ($1, $2, ...) pasando los valores en el arreglo de parámetros.'
    },
    {
      id: 'TLS_DISABLED',
      type: 'SECURITY',
      severity: 'MEDIUM',
      regex: /rejectUnauthorized\s*:\s*false/,
      problem: 'Validación de certificado TLS deshabilitada (rejectUnauthorized: false).',
      howToFix: 'Habilita la verificación TLS estándar o proporciona el certificado CA correspondiente.'
    },
    {
      id: 'DEBUGGER_LEFT',
      type: 'BUG',
      severity: 'LOW',
      regex: /^\s*debugger\s*;?\s*$/,
      problem: 'Instrucción debugger olvidada en el código.',
      howToFix: 'Elimina la sentencia debugger antes de fusionar o desplegar.'
    }
  ];

  for (const file of files) {
    const filename = String(file.filename || '');
    if (!filename || SKIP_FILE_REGEX.test(filename) || !file.patch) continue;
    // Skip test files for synthetic/mock secret false positives
    const isTestFile = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.[jt]sx?$|\.spec\.[jt]sx?$/i.test(filename);

    let lineNum = 0;
    const lines = String(file.patch).split('\n');
    for (const rawLine of lines) {
      const hunkMatch = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunkMatch) {
        lineNum = parseInt(hunkMatch[1], 10) - 1;
        continue;
      }
      if (rawLine.startsWith('-') && !rawLine.startsWith('---')) continue;
      if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) {
        lineNum++;
        continue;
      }
      lineNum++;
      const added = rawLine.slice(1);

      for (const rule of rules) {
        if (isTestFile && rule.id !== 'MERGE_CONFLICT' && rule.id !== 'DEBUGGER_LEFT') continue;
        if (rule.regex.test(added)) {
          findings.push({
            rule: rule.id,
            type: rule.type,
            severity: rule.severity,
            file: filename,
            line: lineNum > 0 ? lineNum : null,
            problem: rule.problem,
            howToFix: rule.howToFix
          });
          break; // Max 1 static rule per line to avoid spam
        }
      }

      if (findings.length >= 12) return findings;
    }
  }

  return findings;
}

/**
 * Layer 2: Semantic AI review using Gemini 2.5 Flash (with automatic fallback to gemini-2.0-flash if 404).
 */
async function runGeminiReview({ commitHash, commitMessage, task, diffText, staticFindings }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return { skipped: true, reason: 'GEMINI_API_KEY no detectada en este despliegue de Vercel (haz Redeploy tras agregarla).' };
  }
  if (!diffText.trim()) {
    return { skipped: true, reason: 'Diff vacío o archivos omitidos (binarios/lockfiles).' };
  }

  const taskContext = task
    ? `Tarea vinculada #${task.id}: ${task.title}\nDescripción: ${task.description || 'N/A'}\nInstrucciones: ${task.instructions || 'N/A'}`
    : 'Sin tarea vinculada explícitamente.';

  const prompt = [
    'Eres un revisor técnico senior de código para GitFlow. Analiza el siguiente diff de Git y la tarea vinculada.',
    'Reporta SOLO problemas reales y accionables (errores funcionales concretos, vulnerabilidades de seguridad, o requisitos explícitos de la tarea que falten o estén mal).',
    'No inventes problemas de estilo trivial. Si todo se ve bien, devuelve status "OK" y findings [].',
    'Responde EXCLUSIVAMENTE JSON válido con este esquema exacto:',
    '{"status":"OK|WARN|ISSUE","summary":"Resumen breve en español (1-2 frases)","findings":[{"type":"BUG|SECURITY|TASK_REQUIREMENT","severity":"LOW|MEDIUM|HIGH","file":"ruta/archivo","line":12,"problem":"qué falla","howToFix":"cómo solucionarlo"}]}',
    '',
    `Commit: ${commitHash} - ${commitMessage}`,
    taskContext,
    staticFindings.length > 0 ? `Hallazgos estáticos previos: ${JSON.stringify(staticFindings.slice(0, 6))}` : '',
    '',
    'DIFF (posibles secretos ya enmascarados):',
    diffText.slice(0, MAX_PATCH_CHARS)
  ].filter(Boolean).join('\n');

  const configuredModel = (process.env.GEMINI_MODEL || '').trim();
  const modelsToTry = Array.from(
    new Set([configuredModel, 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'].filter(Boolean))
  );
  const errors = [];
  const deadlineMs = Date.now() + 26000;

  for (const model of modelsToTry) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 2500) break;
    const perModelTimeout = Math.min(12000, remainingMs);

    try {
      const thinkingConfig = /^gemini-3/i.test(model)
        ? { thinkingLevel: 'LOW' }
        : /^gemini-2\.5/i.test(model)
        ? { thinkingBudget: 0 }
        : null;

      const requestBody = (withThinking) => ({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
          ...(withThinking && thinkingConfig ? { thinkingConfig } : {})
        }
      });

      let res;
      try {
        res = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          requestBody(true),
          { timeout: perModelTimeout }
        );
      } catch (firstErr) {
        if (
          thinkingConfig &&
          firstErr.response?.status === 400 &&
          /thinking/i.test(firstErr.response?.data?.error?.message || '')
        ) {
          res = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
            requestBody(false),
            { timeout: Math.min(10000, Math.max(2500, deadlineMs - Date.now())) }
          );
        } else {
          throw firstErr;
        }
      }

      const parts = res.data?.candidates?.[0]?.content?.parts || [];
      const rawText = parts
        .filter(p => !p.thought && typeof p.text === 'string')
        .map(p => p.text)
        .join('')
        .trim() || parts[0]?.text || '';
      const text = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      if (!text) {
        errors.push(`${model}: respuesta vacía`);
        continue;
      }
      const parsed = JSON.parse(text);
      const validStatus = ['OK', 'WARN', 'ISSUE'].includes(parsed.status) ? parsed.status : 'OK';
      const validFindings = Array.isArray(parsed.findings)
        ? parsed.findings
            .filter(f => f && f.problem)
            .slice(0, 8)
            .map(f => ({
              type: ['BUG', 'SECURITY', 'TASK_REQUIREMENT'].includes(f.type) ? f.type : 'BUG',
              severity: ['LOW', 'MEDIUM', 'HIGH'].includes(f.severity) ? f.severity : 'MEDIUM',
              file: String(f.file || '').slice(0, 200),
              line: Number.isInteger(Number(f.line)) && Number(f.line) > 0 ? Number(f.line) : null,
              problem: String(f.problem || '').slice(0, 500),
              howToFix: String(f.howToFix || '').slice(0, 500)
            }))
        : [];

      return {
        ok: true,
        model,
        status: validStatus,
        summary: String(parsed.summary || '').slice(0, 500),
        findings: validFindings
      };
    } catch (err) {
      const status = err.response?.status;
      const msg = err.response?.data?.error?.message || err.message;
      const shortErr = `${model} (${status || 'error'}): ${String(msg || '').slice(0, 110)}`;
      errors.push(shortErr);
      console.warn('[CommitReviewer Gemini Warn]:', shortErr);
      // Stop immediately only on authentication/permission failures
      if (status === 401 || status === 403) break;
    }
  }

  return { skipped: true, reason: errors.join(' | ').slice(0, 400) || 'Error desconocido al llamar Gemini.' };
}

function computeWorstStatus(findings) {
  if (!findings || findings.length === 0) return 'OK';
  if (findings.some(f => f.severity === 'HIGH')) return 'ISSUE';
  return 'WARN';
}

function buildCompactDiff(files = []) {
  let out = '';
  for (const f of files) {
    const filename = String(f.filename || '');
    if (!filename || SKIP_FILE_REGEX.test(filename) || !f.patch) continue;
    const section = `\n=== ${filename} (${f.status || 'modified'}) ===\n${maskSecrets(f.patch)}\n`;
    if (out.length + section.length > MAX_PATCH_CHARS) break;
    out += section;
  }
  return out;
}

/**
 * Reviews a commit (static security/bug checks + optional Gemini 2.5 Flash semantic task compliance),
 * stores the result in commit_reviews, and sends ONE email to the commit author if issues/warnings are found.
 */
async function reviewCommit({ projectId, commitHash, repo = null, triggerEmail = true }) {
  const shortHash = String(commitHash || '').trim().substring(0, 7).toLowerCase();
  if (!projectId || !shortHash) return null;

  const commitRes = await db.query(
    `SELECT c.*, u.email AS author_email, u.name AS author_full_name, p.name AS project_name, p.github_repo
     FROM commits c
     JOIN projects p ON p.id = c.project_id
     LEFT JOIN users u ON u.id = c.user_id OR (c.user_id IS NULL AND LOWER(u.username) = LOWER(c.author_name))
     WHERE c.project_id = $1 AND LOWER(c.hash) = $2
     LIMIT 1`,
    [projectId, shortHash]
  );

  if (commitRes.rows.length === 0) return null;
  const commit = commitRes.rows[0];

  // Resolve GitHub repo slug
  let targetRepo = repo ? String(repo).trim() : null;
  if (!targetRepo && commit.url) {
    const urlMatch = String(commit.url).match(/github\.com\/([^/]+\/[^/]+)\/commit\//i);
    if (urlMatch) targetRepo = urlMatch[1];
  }
  if (!targetRepo) {
    const repos = parseProjectRepos(commit.github_repo);
    targetRepo = repos[0] || null;
  }

  let files = [];
  if (targetRepo && !shortHash.startsWith('sim_')) {
    try {
      const ghRes = await axios.get(
        `https://api.github.com/repos/${targetRepo}/commits/${shortHash}`,
        { headers: buildGitHubHeaders(), timeout: 6000 }
      );
      if (Array.isArray(ghRes.data?.files)) {
        files = ghRes.data.files;
      }
    } catch (err) {
      console.warn('[CommitReviewer GitHub Fetch Warn]:', err.response?.status || err.message);
    }
  }

  let linkedTask = null;
  if (commit.task_id) {
    const tRes = await db.query(
      'SELECT id, title, description, instructions, completion_notes FROM tasks WHERE id = $1 AND project_id = $2 LIMIT 1',
      [commit.task_id, projectId]
    );
    linkedTask = tRes.rows[0] || null;
  }

  const staticFindings = runStaticChecks(files);
  const maskedDiff = buildCompactDiff(files);

  const aiResult = await runGeminiReview({
    commitHash: shortHash,
    commitMessage: commit.message,
    task: linkedTask,
    diffText: maskedDiff,
    staticFindings
  });

  // Merge findings (deduplicate by file + problem prefix)
  const merged = [...staticFindings];
  const seen = new Set(merged.map(f => `${f.file}:${f.type}:${String(f.problem).slice(0, 30)}`));
  if (aiResult?.ok && Array.isArray(aiResult.findings)) {
    for (const f of aiResult.findings) {
      const key = `${f.file}:${f.type}:${String(f.problem).slice(0, 30)}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(f);
      }
    }
  }

  const engine = aiResult?.ok ? `static+${aiResult.model}` : 'static';
  const aiNote = aiResult?.ok ? null : (aiResult?.reason || null);
  const status = computeWorstStatus(merged);
  const summary =
    (aiResult?.ok && aiResult.summary) ||
    (files.length === 0
      ? 'No fue posible descargar el diff desde GitHub para inspección profunda.'
      : merged.length === 0
      ? `Inspección estática completada en ${files.length} archivo(s) sin alertas de seguridad ni errores comunes.`
      : `Se detectaron ${merged.length} observación(es) en ${files.length} archivo(s) analizados.`);

  const upsertRes = await db.query(
    `INSERT INTO commit_reviews (project_id, commit_id, task_id, commit_hash, status, engine, summary, findings, author_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     ON CONFLICT (project_id, commit_hash) DO UPDATE
     SET status = EXCLUDED.status,
         engine = EXCLUDED.engine,
         summary = EXCLUDED.summary,
         findings = EXCLUDED.findings,
         task_id = COALESCE(EXCLUDED.task_id, commit_reviews.task_id),
         author_email = COALESCE(EXCLUDED.author_email, commit_reviews.author_email)
     RETURNING *`,
    [
      projectId,
      commit.id,
      commit.task_id || null,
      shortHash,
      status,
      engine,
      summary,
      JSON.stringify(merged),
      commit.author_email || null
    ]
  );

  const saved = upsertRes.rows[0];

  // Send feedback email strictly ONCE per commit when actionable issues/warnings are found
  if (
    triggerEmail &&
    process.env.NODE_ENV !== 'test' &&
    merged.length > 0 &&
    (status === 'ISSUE' || status === 'WARN') &&
    commit.author_email &&
    !saved.emailed_at
  ) {
    const claimRes = await db.query(
      'UPDATE commit_reviews SET emailed_at = CURRENT_TIMESTAMP WHERE id = $1 AND emailed_at IS NULL RETURNING id',
      [saved.id]
    );
    if (claimRes.rows.length > 0) {
      await sendCommitReviewEmail({
        email: commit.author_email,
        recipientName: commit.author_full_name || commit.author_name,
        projectName: commit.project_name,
        projectId,
        commitHash: shortHash,
        commitMessage: commit.message,
        commitUrl: commit.url || '',
        taskId: linkedTask?.id || null,
        taskTitle: linkedTask?.title || '',
        status,
        summary,
        findings: merged,
        engine
      }).catch(err => console.warn('[CommitReviewer Mailer Warn]:', err.message));
      saved.emailed_at = new Date();
    }
  }

  if (saved) saved.ai_note = aiNote;
  return saved;
}

/**
 * Fetches stored commit reviews for a project mapped by lowercase short hash.
 */
async function getProjectCommitReviewsMap(projectId) {
  const res = await db.query(
    'SELECT * FROM commit_reviews WHERE project_id = $1 ORDER BY created_at DESC',
    [projectId]
  ).catch(() => ({ rows: [] }));
  const map = new Map();
  for (const r of res.rows) {
    map.set(String(r.commit_hash || '').toLowerCase(), r);
  }
  return map;
}

module.exports = {
  maskSecrets,
  runStaticChecks,
  reviewCommit,
  getProjectCommitReviewsMap
};
