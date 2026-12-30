import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useUIFeedback } from '../context/UIFeedbackContext';
import { 
  ShieldCheck, 
  CheckCircle2, 
  RotateCcw, 
  ListChecks, 
  GitCommit,
  GitPullRequest,
  User, 
  Clock, 
  Calendar, 
  AlertCircle, 
  Flame, 
  Search, 
  ArrowRight, 
  ChevronDown, 
  ChevronUp, 
  Check, 
  FileText,
  Layers,
  Sparkles,
  ExternalLink
} from 'lucide-react';

export default function PreReviewSection({ projectId = 1, onSwitchToKanban, onSwitchToHistory }) {
  const { token, user, loading: authLoading } = useAuth();
  const { socket } = useSocket();
  const { showToast, confirm } = useUIFeedback();
  const [tasks, setTasks] = useState([]);
  const [pullRequests, setPullRequests] = useState([]);
  const [commitReviewsMap, setCommitReviewsMap] = useState({});
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState({});
  const [reviewNotes, setReviewNotes] = useState({});
  const [checklists, setChecklists] = useState({});
  const [expandedInstructions, setExpandedInstructions] = useState({});
  const [filterText, setFilterText] = useState('');
  const [bannerNotice, setBannerNotice] = useState(null);

  const fetchTasks = async () => {
    try {
      const headers = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const [tasksRes, ghRes, revRes] = await Promise.all([
        fetch(`/api/projects/${projectId}/tasks`, { headers }),
        fetch(`/api/projects/${projectId}/github-activity`, { headers }).catch(() => null),
        fetch(`/api/projects/${projectId}/commit-reviews`, { headers }).catch(() => null)
      ]);
      const data = await tasksRes.json();
      if (data.success) {
        setTasks(data.tasks);
      }
      if (ghRes && ghRes.ok) {
        const ghData = await ghRes.json().catch(() => null);
        if (ghData?.success && Array.isArray(ghData.pullRequests)) {
          setPullRequests(ghData.pullRequests);
        }
      }
      if (revRes && revRes.ok) {
        const revData = await revRes.json().catch(() => null);
        if (revData?.success && Array.isArray(revData.reviews)) {
          const map = {};
          for (const r of revData.reviews) {
            if (r.commit_hash) map[String(r.commit_hash).toLowerCase()] = r;
          }
          setCommitReviewsMap(map);
        }
      }
    } catch (err) {
      console.error('Error fetching review tasks:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (authLoading) return;
    fetchTasks();
  }, [projectId, token, authLoading]);

  // Real-time synchronization via socket
  useEffect(() => {
    if (!socket) return;
    const handleUpdate = () => {
      fetchTasks();
    };
    socket.on('task_status_changed', handleUpdate);
    socket.on('task_created', handleUpdate);

    return () => {
      socket.off('task_status_changed', handleUpdate);
      socket.off('task_created', handleUpdate);
    };
  }, [socket, projectId]);

  // Filter tasks in REVIEW
  const reviewTasks = tasks.filter(t => t.status === 'REVIEW' && !t.is_archived);

  // Search filter
  const displayedTasks = reviewTasks.filter(t => {
    if (!filterText.trim()) return true;
    const term = filterText.toLowerCase();
    return (
      t.title.toLowerCase().includes(term) ||
      (t.description && t.description.toLowerCase().includes(term)) ||
      (t.instructions && t.instructions.toLowerCase().includes(term)) ||
      (t.assigned_name && t.assigned_name.toLowerCase().includes(term)) ||
      (t.assigned_username && t.assigned_username.toLowerCase().includes(term))
    );
  });

  const toggleChecklist = (taskId, itemKey) => {
    setChecklists(prev => {
      const current = prev[taskId] || {};
      return {
        ...prev,
        [taskId]: {
          ...current,
          [itemKey]: !current[itemKey]
        }
      };
    });
  };

  const toggleInstructions = (taskId) => {
    setExpandedInstructions(prev => ({
      ...prev,
      [taskId]: !prev[taskId]
    }));
  };

  const getOpenPullRequestsForTask = (task) => {
    if (!Array.isArray(pullRequests) || pullRequests.length === 0) return [];
    const referencedPrNumbers = new Set();
    for (const c of (task.commits || [])) {
      const msgMatches = String(c.message || '').matchAll(/\bPR\s*#(\d+)|\/pull\/(\d+)/gi);
      for (const m of msgMatches) {
        const n = Number(m[1] || m[2]);
        if (n) referencedPrNumbers.add(n);
      }
    }
    return pullRequests.filter(pr => {
      if (pr.merged || pr.state !== 'open') return false;
      const byTaskId = Array.isArray(pr.linked_task_ids) && pr.linked_task_ids.includes(Number(task.id));
      const byCommitPrRef = referencedPrNumbers.has(Number(pr.number));
      return byTaskId || byCommitPrRef;
    });
  };

  const handleApprove = async (task) => {
    const openPrs = getOpenPullRequestsForTask(task);
    if (openPrs.length > 0) {
      const prNums = openPrs.map(p => `PR #${p.number}`).join(', ');
      const proceedWithOpenPr = await confirm({
        title: 'Pull Request aún abierto en GitHub',
        message: `${prNums} vinculado a esta tarea todavía está abierto y sin merge en GitHub. ¿Deseas aprobar y finalizar la tarea de todas formas?`,
        confirmText: 'Aprobar de todas formas',
        cancelText: 'Esperar Merge',
        type: 'warning'
      });
      if (!proceedWithOpenPr) return;
    }

    setActionLoading(prev => ({ ...prev, [task.id]: 'approving' }));
    try {
      const note = reviewNotes[task.id] || 'Aprobado en Control de Calidad (QA) tras verificación exitosa.';
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`/api/tasks/${task.id}/status`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          status: 'DONE',
          commit_hash: task.commits?.[0]?.hash || null,
          completion_notes: note
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Tarea #${task.id} "${task.title}" aprobada y movida al Historial Terminado.`, 'success');
        setBannerNotice({
          type: 'success',
          text: `Tarea #${task.id} "${task.title}" aprobada y archivada exitosamente en el Historial.`
        });
        // Optimistic local update
        setTasks(prev => prev.filter(t => t.id !== task.id));
      } else {
        showToast(data.error || 'Error al aprobar la tarea.', 'error');
      }
    } catch (err) {
      console.error('Error approving task:', err);
      showToast('Error de conexión al aprobar la tarea.', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, [task.id]: null }));
    }
  };

  const handleReject = async (task) => {
    const feedback = (reviewNotes[task.id] || '').trim();
    if (!feedback) {
      showToast('Debes escribir en "Notas de Revisión / Dictamen de QA" qué cambios debe corregir el desarrollador.', 'error');
      return;
    }

    setActionLoading(prev => ({ ...prev, [task.id]: 'rejecting' }));
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`/api/tasks/${task.id}/status`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          status: 'IN_PROGRESS',
          commit_hash: task.commits?.[0]?.hash || null,
          completion_notes: `Ajustes solicitados: ${feedback}`
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Tarea #${task.id} devuelta a "En Progreso" para correcciones.`, 'warning');
        setBannerNotice({
          type: 'warning',
          text: `Tarea #${task.id} devuelta a "En Progreso" para correcciones.`
        });
        setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: 'IN_PROGRESS' } : t));
      } else {
        showToast(data.error || 'Error al solicitar ajustes.', 'error');
      }
    } catch (err) {
      console.error('Error rejecting task:', err);
      showToast('Error de conexión al devolver la tarea.', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, [task.id]: null }));
    }
  };

  const getPriorityBadge = (priority) => {
    switch (priority) {
      case 'URGENT':
        return (
          <span className="flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/30">
            <Flame className="w-3 h-3 text-rose-500 fill-rose-500" />
            Urgente
          </span>
        );
      case 'HIGH':
        return (
          <span className="flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/30">
            <AlertCircle className="w-3 h-3 text-amber-500" />
            Alta
          </span>
        );
      case 'LOW':
        return (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-200/60 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-700">
            Baja
          </span>
        );
      default:
        return (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/30">
            Media
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      
      {/* 1. Header Banner */}
      <div className="glass-panel p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900 shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <div className="w-9 h-9 rounded-2xl bg-amber-500/15 dark:bg-amber-400/10 border border-amber-500/30 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              </div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <span>Control de Calidad & Revisión Previa (QA)</span>
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 max-w-2xl leading-relaxed">
              Puerta de control previa al cierre definitivo. Cada tarea en revisión debe ser verificada minuciosamente contra sus instrucciones y código antes de ser autorizada para el Historial Terminado.
            </p>
          </div>

          {/* Quick Counter & Nav Buttons */}
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-2xl bg-amber-500/10 dark:bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs font-mono font-bold">
              <span>Pendientes QA:</span>
              <span className="text-sm px-2 py-0.5 rounded-full bg-amber-500 text-dark-950 font-black">
                {reviewTasks.length}
              </span>
            </div>

            {onSwitchToKanban && (
              <button
                onClick={onSwitchToKanban}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition-colors"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Ver Tablero</span>
              </button>
            )}

            {onSwitchToHistory && (
              <button
                onClick={onSwitchToHistory}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-colors"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Ver Historial</span>
              </button>
            )}
          </div>
        </div>

        {/* Temporary Banner Notice */}
        {bannerNotice && (
          <div className={`mt-4 p-3 rounded-2xl text-xs font-mono flex items-center justify-between gap-2 border ${
            bannerNotice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
              : 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300'
          }`}>
            <div className="flex items-center gap-2">
              {bannerNotice.type === 'success' ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> : <AlertCircle className="w-4 h-4 text-amber-500" />}
              <span>{bannerNotice.text}</span>
            </div>
            <button 
              onClick={() => setBannerNotice(null)}
              className="text-[11px] font-bold underline opacity-80 hover:opacity-100"
            >
              Cerrar
            </button>
          </div>
        )}

        {/* Search bar when multiple tasks */}
        {reviewTasks.length > 1 && (
          <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800">
            <div className="relative max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Filtrar por tarea, instrucciones o responsable..."
                className="w-full pl-9 pr-4 py-2 text-xs rounded-xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-brand-cyan"
              />
            </div>
          </div>
        )}
      </div>

      {/* 2. Tasks in Review List */}
      {loading ? (
        <div className="p-12 text-center text-xs font-mono text-slate-500">
          Cargando tareas en revisión previa...
        </div>
      ) : displayedTasks.length === 0 ? (
        <div className="glass-panel p-8 sm:p-12 rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900 text-center space-y-4">
          <div className="w-16 h-16 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto shadow-sm">
            <ShieldCheck className="w-8 h-8" />
          </div>
          <div className="max-w-md mx-auto space-y-1">
            <h3 className="text-base font-bold text-slate-900 dark:text-white">
              {filterText ? 'No se encontraron tareas con ese filtro' : '¡Todo en orden! No hay tareas pendientes de QA'}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              {filterText 
                ? 'Intenta con otro término de búsqueda.' 
                : 'Cuando un desarrollador complete su labor en una tarea y la mueva a "En Revisión (QA)" desde el Tablero Ágil, aparecerá aquí para su verificación técnica antes de pasar a Finalizado.'}
            </p>
          </div>
          {onSwitchToKanban && (
            <button
              onClick={onSwitchToKanban}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white dark:bg-slate-800 dark:text-white hover:bg-cyan-600 dark:hover:bg-brand-cyan dark:hover:text-dark-950 transition-colors shadow-xs"
            >
              <Layers className="w-4 h-4" />
              <span>Ir al Tablero Ágil</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {displayedTasks.map((task) => {
            const taskChecklist = checklists[task.id] || {};
            const isInstrExpanded = expandedInstructions[task.id];
            const isApproving = actionLoading[task.id] === 'approving';
            const isRejecting = actionLoading[task.id] === 'rejecting';

            return (
              <div 
                key={task.id}
                className="glass-panel p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900 shadow-sm transition-all hover:border-slate-300 dark:hover:border-slate-700"
              >
                {/* Header line of card */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <span className="font-mono text-xs font-black text-cyan-600 dark:text-brand-cyan bg-cyan-500/10 px-2 py-0.5 rounded-lg border border-cyan-500/20">
                      #{task.id}
                    </span>
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/30 flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      EN REVISIÓN (QA · Ronda #{task.current_round || 1})
                    </span>
                    {task.qa_returns_count > 0 && (
                      <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/30">
                        ↺ {task.qa_returns_count} devuelta(s) previa(s)
                      </span>
                    )}
                    {getPriorityBadge(task.priority)}
                  </div>

                  {/* Responsible user badge */}
                  <div className="flex items-center gap-2 px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 text-xs self-start sm:self-auto">
                    <div className="w-5 h-5 rounded-full bg-gradient-to-tr from-brand-cyan to-brand-violet flex items-center justify-center text-[10px] font-bold text-dark-950 shrink-0">
                      {task.assigned_name ? task.assigned_name[0].toUpperCase() : 'U'}
                    </div>
                    <span className="font-semibold text-slate-800 dark:text-slate-200 text-xs">
                      {task.assigned_name || 'Sin asignar'}
                    </span>
                    {task.assigned_username && (
                      <span className="font-mono text-[10px] text-slate-600 dark:text-slate-400">
                        @{task.assigned_username}
                      </span>
                    )}
                  </div>
                </div>

                {/* Task Title & Description */}
                <div className="py-3 space-y-1.5">
                  <h3 className="text-base font-bold text-slate-900 dark:text-white leading-snug">
                    {task.title}
                  </h3>
                  {task.description && (
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                      {task.description}
                    </p>
                  )}
                </div>

                {/* Open PR Warning Banner (if linked GitHub PR is still unmerged) */}
                {(() => {
                  const openPrs = getOpenPullRequestsForTask(task);
                  if (openPrs.length === 0) return null;
                  return (
                    <div className="mb-3 p-3 rounded-2xl bg-amber-500/10 border border-amber-500/35 text-xs space-y-1.5">
                      <div className="flex items-center gap-2 font-mono font-bold text-amber-800 dark:text-amber-300">
                        <GitPullRequest className="w-4 h-4 shrink-0" />
                        <span>Advertencia GitHub: Pull Request abierto sin merge</span>
                      </div>
                      <div className="flex flex-wrap gap-2 pl-6">
                        {openPrs.map(pr => (
                          <a
                            key={`${pr.repo}-${pr.number}`}
                            href={pr.html_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/80 dark:bg-dark-950 border border-amber-500/40 text-amber-900 dark:text-amber-200 font-mono text-[11px] hover:border-amber-500"
                          >
                            <span className="font-bold">PR #{pr.number}</span>
                            <span className="truncate max-w-[200px] font-sans">{pr.title}</span>
                            <ExternalLink className="w-3 h-3 shrink-0" />
                          </a>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* Linked Commits telemetry indicator with direct GitHub links */}
                {(task.commits_count > 0 || (Array.isArray(task.commits) && task.commits.length > 0)) && (
                  <div className="mb-3 p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 space-y-2">
                    <div className="flex items-center gap-2 text-xs font-mono font-bold text-emerald-700 dark:text-emerald-400">
                      <GitCommit className="w-3.5 h-3.5" />
                      <span>{task.commits?.length || task.commits_count} commit(s) vinculados a esta tarea</span>
                    </div>
                    {Array.isArray(task.commits) && task.commits.length > 0 && (
                      <div className="space-y-1.5">
                        {task.commits.map(c => {
                          const review = commitReviewsMap[String(c.hash || '').toLowerCase()];
                          return (
                          <div key={c.id || c.hash} className="space-y-1.5 bg-white/70 dark:bg-dark-950/70 px-2.5 py-1.5 rounded-xl border border-emerald-500/20">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <div className="min-w-0 truncate">
                                <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">{c.message}</span>
                                <span className="text-[10px] font-mono text-slate-500 ml-2">@{c.author_name || 'dev'}</span>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {review && (
                                  <span className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${
                                    review.status === 'ISSUE'
                                      ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                                      : review.status === 'WARN'
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                                  }`}>
                                    {review.status === 'OK' ? 'Scan OK' : `${review.findings?.length || 1} alerta(s)`}
                                  </span>
                                )}
                                <a
                                  href={c.url || '#'}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-cyan-500/10 text-cyan-700 dark:text-brand-cyan border border-cyan-500/30 font-mono text-[10px] font-bold hover:bg-cyan-500/20"
                                  title="Ver commit en GitHub"
                                >
                                  <span>{c.hash}</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              </div>
                            </div>
                            {review && Array.isArray(review.findings) && review.findings.length > 0 && (
                              <div className="space-y-1 pl-2 border-l-2 border-amber-500/40 text-[10.5px]">
                                {review.findings.slice(0, 3).map((f, idx) => (
                                  <div key={idx} className="text-slate-700 dark:text-slate-300">
                                    <span className="font-mono font-bold text-amber-700 dark:text-amber-400">
                                      [{f.type}] {f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}
                                    </span>
                                    <span>{f.problem}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Current Round Instructions vs Past QA Rounds History */}
                <div className="mb-4 space-y-2.5">
                  {/* Current Round Instructions */}
                  {(() => {
                    const events = Array.isArray(task.qa_events) ? task.qa_events : [];
                    const currentRoundNum = task.current_round || 1;
                    const currentRoundInstr = events.filter(
                      e => e.event_type === 'INSTRUCTION' && Number(e.round_number) === Number(currentRoundNum)
                    );
                    const pastEvents = events.filter(e => Number(e.round_number) < Number(currentRoundNum));

                    return (
                      <>
                        {currentRoundInstr.length > 0 && (
                          <div className="p-3.5 rounded-2xl border border-cyan-500/30 bg-cyan-500/5 text-xs space-y-1.5">
                            <span className="font-mono font-bold text-cyan-700 dark:text-brand-cyan block">
                              ✨ Instrucciones / Correcciones de Ronda Actual (#{currentRoundNum}):
                            </span>
                            {currentRoundInstr.map(ev => (
                              <div key={ev.id} className="pl-2 border-l-2 border-brand-cyan space-y-0.5">
                                <span className="text-[10px] font-mono text-slate-500 block">
                                  {ev.actor_username ? `@${ev.actor_username}` : 'Equipo'} · {new Date(ev.created_at).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' })}
                                </span>
                                <div className="whitespace-pre-wrap font-mono text-slate-800 dark:text-slate-200 leading-relaxed">
                                  {ev.content}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-dark-950/70 overflow-hidden">
                          <button
                            onClick={() => toggleInstructions(task.id)}
                            className="w-full flex items-center justify-between p-3 text-left text-xs font-bold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-dark-900 transition-colors"
                          >
                            <div className="flex items-center gap-2">
                              <ListChecks className="w-4 h-4 text-cyan-600 dark:text-brand-cyan" />
                              <span>
                                {pastEvents.length > 0
                                  ? `📜 Rondas Pasadas e Instrucciones Previas (${pastEvents.length})`
                                  : 'Instrucciones de Paso a Paso Asignadas'}
                              </span>
                              {(task.instructions || events.length > 0) && (
                                <span className="text-[10px] bg-cyan-500/15 text-cyan-700 dark:text-brand-cyan px-1.5 py-0.2 rounded font-mono">
                                  Documentadas
                                </span>
                              )}
                            </div>
                            {isInstrExpanded ? (
                              <ChevronUp className="w-4 h-4 text-slate-400" />
                            ) : (
                              <ChevronDown className="w-4 h-4 text-slate-400" />
                            )}
                          </button>

                          {isInstrExpanded && (
                            <div className="p-3.5 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-700 dark:text-slate-300 bg-white dark:bg-dark-950 space-y-2">
                              {events.length > 0 ? (
                                events.map(ev => (
                                  <div
                                    key={ev.id}
                                    className={`p-2.5 rounded-xl border ${
                                      ev.event_type === 'QA_RETURNED'
                                        ? 'bg-amber-500/10 border-amber-500/30'
                                        : 'bg-slate-50 dark:bg-dark-900 border-slate-200 dark:border-slate-800'
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-2 text-[10px] font-bold mb-1">
                                      <span className="text-cyan-700 dark:text-brand-cyan">
                                        Ronda #{ev.round_number} · {
                                          ev.event_type === 'INSTRUCTION' ? 'Instrucción'
                                          : ev.event_type === 'SENT_TO_QA' ? 'Enviada a QA'
                                          : ev.event_type === 'QA_RETURNED' ? '↺ Devuelta QA'
                                          : '✓ Aprobada QA'
                                        }
                                      </span>
                                      <span className="text-slate-500">
                                        {ev.actor_username ? `@${ev.actor_username}` : 'Revisor QA'}
                                        {ev.commit_hash ? ` · Commit ${ev.commit_hash}` : ''}
                                      </span>
                                    </div>
                                    {ev.content && (
                                      <div className="whitespace-pre-wrap leading-relaxed text-[11px]">
                                        {ev.content}
                                      </div>
                                    )}
                                  </div>
                                ))
                              ) : task.instructions ? (
                                <div className="whitespace-pre-wrap leading-relaxed py-2 pl-2 border-l-2 border-brand-cyan">
                                  {task.instructions}
                                </div>
                              ) : (
                                <p className="text-slate-400 italic py-1">
                                  No se definieron instrucciones de paso a paso para esta tarea.
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    );
                  })()}
                </div>

                {/* Verification Checklist for QA Reviewer */}
                <div className="p-4 rounded-2xl bg-amber-500/5 dark:bg-amber-400/5 border border-amber-500/20 mb-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-amber-500" />
                      Lista de Chequeo Técnico (QA):
                    </span>
                    <span className="text-[11px] font-mono text-slate-600 dark:text-slate-400">
                      {Object.values(taskChecklist).filter(Boolean).length} de 4 validados
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    <label 
                      onClick={() => toggleChecklist(task.id, 'tests')}
                      className="flex items-center gap-2 p-2 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 cursor-pointer hover:border-brand-cyan transition-colors"
                    >
                      <div className={`w-4 h-4 rounded-md border flex items-center justify-center transition-colors ${
                        taskChecklist.tests 
                          ? 'bg-emerald-500 border-emerald-500 text-white' 
                          : 'border-slate-300 dark:border-slate-700'
                      }`}>
                        {taskChecklist.tests && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                      <span className="text-slate-700 dark:text-slate-300 select-none">
                        Funcionalidad y pruebas locales OK
                      </span>
                    </label>

                    <label 
                      onClick={() => toggleChecklist(task.id, 'instructions')}
                      className="flex items-center gap-2 p-2 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 cursor-pointer hover:border-brand-cyan transition-colors"
                    >
                      <div className={`w-4 h-4 rounded-md border flex items-center justify-center transition-colors ${
                        taskChecklist.instructions 
                          ? 'bg-emerald-500 border-emerald-500 text-white' 
                          : 'border-slate-300 dark:border-slate-700'
                      }`}>
                        {taskChecklist.instructions && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                      <span className="text-slate-700 dark:text-slate-300 select-none">
                        Paso a paso cumplido cabalmente
                      </span>
                    </label>

                    <label 
                      onClick={() => toggleChecklist(task.id, 'cleanCode')}
                      className="flex items-center gap-2 p-2 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 cursor-pointer hover:border-brand-cyan transition-colors"
                    >
                      <div className={`w-4 h-4 rounded-md border flex items-center justify-center transition-colors ${
                        taskChecklist.cleanCode 
                          ? 'bg-emerald-500 border-emerald-500 text-white' 
                          : 'border-slate-300 dark:border-slate-700'
                      }`}>
                        {taskChecklist.cleanCode && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                      <span className="text-slate-700 dark:text-slate-300 select-none">
                        Código limpio, sin credenciales ni fugas
                      </span>
                    </label>

                    <label 
                      onClick={() => toggleChecklist(task.id, 'responsive')}
                      className="flex items-center gap-2 p-2 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 cursor-pointer hover:border-brand-cyan transition-colors"
                    >
                      <div className={`w-4 h-4 rounded-md border flex items-center justify-center transition-colors ${
                        taskChecklist.responsive 
                          ? 'bg-emerald-500 border-emerald-500 text-white' 
                          : 'border-slate-300 dark:border-slate-700'
                      }`}>
                        {taskChecklist.responsive && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                      <span className="text-slate-700 dark:text-slate-300 select-none">
                        Responsive móvil y estilo verificado
                      </span>
                    </label>
                  </div>
                </div>

                {/* Review / Completion Feedback textarea */}
                <div className="mb-4">
                  <label className="block text-xs font-mono text-slate-600 dark:text-slate-300 mb-1">
                    Notas de Revisión / Dictamen de QA:
                  </label>
                  <textarea
                    rows="2"
                    value={reviewNotes[task.id] || ''}
                    onChange={(e) => setReviewNotes(prev => ({ ...prev, [task.id]: e.target.value }))}
                    placeholder="Obligatorio para Solicitar Ajustes: describe qué se debe corregir..."
                    className="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-brand-cyan resize-none"
                  />
                  {!(reviewNotes[task.id] || '').trim() && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1 font-mono">
                      Para rechazar o solicitar ajustes debes escribir el motivo arriba.
                    </p>
                  )}
                </div>

                {/* Action buttons line */}
                <div className="flex flex-col sm:flex-row items-center justify-end gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <button
                    onClick={() => handleReject(task)}
                    disabled={isRejecting || isApproving || !(reviewNotes[task.id] || '').trim()}
                    title={!(reviewNotes[task.id] || '').trim() ? 'Escribe el motivo arriba para habilitar Solicitar Ajustes' : 'Devolver a En Progreso con los cambios solicitados'}
                    className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-amber-700 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{isRejecting ? 'Devolviendo...' : 'Solicitar Ajustes (Rechazar)'}</span>
                  </button>

                  <button
                    onClick={() => handleApprove(task)}
                    disabled={isRejecting || isApproving}
                    className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 shadow-md shadow-emerald-600/20 transition-all disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>{isApproving ? 'Aprobando y Finalizando...' : 'Aprobar y Finalizar (DONE)'}</span>
                  </button>
                </div>

              </div>
            );
          })}
        </div>
      )}

    </div>
  );
}
