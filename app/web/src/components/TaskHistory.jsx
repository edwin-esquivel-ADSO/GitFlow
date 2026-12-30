import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { 
  Archive, 
  CheckCircle2, 
  Calendar, 
  GitCommit, 
  User, 
  Clock, 
  Search,
  ListChecks,
  ChevronDown,
  Flame,
  AlertCircle,
  ExternalLink
} from 'lucide-react';

export default function TaskHistory({ projectId = 1 }) {
  const { token, loading: authLoading } = useAuth();
  const [history, setHistory] = useState([]);
  const [isOwner, setIsOwner] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filterText, setFilterText] = useState('');
  const [expandedTasks, setExpandedTasks] = useState({});

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    async function loadHistory() {
      setLoading(true);
      try {
        const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
        const res = await fetch(`/api/projects/${projectId}/history`, { headers });
        const data = await res.json();
        if (!cancelled && data.success) {
          setHistory(Array.isArray(data.history) ? data.history : []);
          setIsOwner(Boolean(data.isOwner));
        }
      } catch (err) {
        console.error('Error loading task history:', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadHistory();
    return () => {
      cancelled = true;
    };
  }, [projectId, token, authLoading]);

  const formatDateTime = (dateStr) => {
    if (!dateStr) return { date: 'Reciente', time: '--:--' };
    const d = new Date(dateStr);
    const dateFormatted = d.toLocaleDateString('es-ES', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
    const timeFormatted = d.toLocaleTimeString('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
    return { date: dateFormatted, time: timeFormatted };
  };

  const getPriorityBadge = (priority) => {
    switch (priority) {
      case 'URGENT':
        return <span className="flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-rose-500/10 text-rose-500 border border-rose-500/30 font-semibold"><Flame className="w-3 h-3" /> Urgente</span>;
      case 'HIGH':
        return <span className="flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/30 font-semibold"><AlertCircle className="w-3 h-3" /> Alta</span>;
      case 'LOW':
        return <span className="flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-semibold">Baja</span>;
      default:
        return <span className="flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-blue-500/10 text-blue-500 border border-blue-500/30 font-semibold">Media</span>;
    }
  };

  const filteredHistory = history.filter(task => 
    !filterText || 
    task.title.toLowerCase().includes(filterText.toLowerCase()) ||
    (task.assigned_username && task.assigned_username.toLowerCase().includes(filterText.toLowerCase()))
  );

  if (authLoading || loading) {
    return (
      <div className="w-full p-10 rounded-2xl glass-panel border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900/60 text-center space-y-2 font-mono text-xs text-slate-500 dark:text-slate-400">
        <div className="w-6 h-6 mx-auto rounded-full border-2 border-cyan-500/40 border-t-brand-cyan animate-spin" />
        <p>Cargando historial de tareas terminadas...</p>
      </div>
    );
  }

  return (
    <div className="w-full space-y-4 font-sans">
      
      {/* Header Bar: Aligned buttons on same line */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-5 rounded-2xl glass-panel border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900/60 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25 shrink-0">
            <Archive className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900 dark:text-white flex flex-wrap items-center gap-2">
              <span>Historial de Tareas Terminadas</span>
              <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30 font-bold whitespace-nowrap shrink-0 leading-tight">
                {history.length} archivadas
              </span>
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              {isOwner 
                ? 'Vista de Administrador: Viendo todas las tareas terminadas por el equipo en esta sala.'
                : 'Vista Personal: Viendo tus tareas terminadas y archivadas con éxito.'}
            </p>
          </div>
        </div>

        {/* Search filter in same line */}
        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 dark:bg-dark-950 border border-slate-300 dark:border-slate-700 rounded-xl text-xs">
            <Search className="w-3.5 h-3.5 text-slate-400" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filtrar en historial..."
              className="bg-transparent text-slate-800 dark:text-slate-200 focus:outline-none text-xs w-36 sm:w-44 font-mono"
            />
          </div>
        </div>
      </div>

      {/* History Cards List: Fully Detailed Cards */}
      <div className="space-y-3">
        {filteredHistory.map((task) => {
          const dt = formatDateTime(task.completed_at || task.updated_at);
          const isExpanded = Boolean(expandedTasks[task.id]);

          return (
            <div
              key={task.id}
              className="p-4 sm:p-5 rounded-2xl glass-card border border-slate-200 dark:border-slate-800/80 hover:border-emerald-500/40 transition-all bg-white dark:bg-dark-900/40 shadow-xs flex flex-col gap-3"
            >
              {/* Card Main Header & Info */}
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                
                {/* Task Info (Left) */}
                <div className="flex items-start gap-3.5 flex-1 min-w-0">
                  <div className="p-2 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5">
                    <CheckCircle2 className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap mb-1">
                      <span className="text-xs font-mono font-bold text-cyan-700 dark:text-brand-cyan px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-500/30">
                        #{task.id}
                      </span>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 font-bold">
                        Finalizada
                      </span>
                      {getPriorityBadge(task.priority)}
                      {task.project_status === 'DELETED' && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30 font-bold">
                          Sala eliminada
                        </span>
                      )}
                      {task.project_status === 'SUSPENDED' && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 font-bold">
                          Sala suspendida
                        </span>
                      )}
                      <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 line-through decoration-emerald-500/60 truncate max-w-md">
                        {task.title}
                      </h4>
                    </div>

                    {task.description && (
                      <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 leading-relaxed line-clamp-2">
                        {task.description}
                      </p>
                    )}
                  </div>
                </div>

                {/* Metadata Details: Responsible Badge & Date/Time */}
                <div className="flex items-center gap-3 text-xs font-mono shrink-0 pl-11 md:pl-0 pt-2 md:pt-0 border-t md:border-t-0 border-slate-200 dark:border-slate-800 flex-wrap justify-between md:justify-end">
                  
                  {/* Responsible Badge */}
                  <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 text-xs" title={`Responsable: @${task.assigned_username || 'dev'}`}>
                    <span className="text-[10px] text-slate-400 uppercase font-semibold">Responsable:</span>
                    <img
                      src={task.assigned_avatar_url || 'https://avatars.githubusercontent.com/u/10101?v=4'}
                      alt={task.assigned_username || 'dev'}
                      className="w-5 h-5 rounded-full border border-slate-300 dark:border-slate-700 object-cover"
                    />
                    <span className="text-slate-800 dark:text-slate-200 font-bold">
                      @{task.assigned_username || 'dev'}
                    </span>
                  </div>

                  {/* Exact Completion Date and Time */}
                  <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded-xl border border-emerald-500/25">
                    <Calendar className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                    <span>{dt.date}</span>
                    <span className="text-emerald-400 dark:text-emerald-600">•</span>
                    <Clock className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                    <span>{dt.time}</span>
                  </div>

                  {/* Commits Badge */}
                  <div 
                    className="flex items-center gap-1 text-[11px] font-mono text-cyan-700 dark:text-brand-cyan px-2 py-1 rounded-xl bg-cyan-500/10 border border-cyan-500/20"
                    title="Commits vinculados a esta tarea"
                  >
                    <GitCommit className="w-3.5 h-3.5" />
                    <span className="font-bold">{task.commits_count || 1}</span>
                  </div>
                </div>

              </div>

              {/* Expandable Completion Notes and Steps */}
              <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800/60 w-full">
                <button
                  type="button"
                  onClick={() => setExpandedTasks(prev => ({ ...prev, [task.id]: !prev[task.id] }))}
                  className="flex items-center justify-between w-full text-xs font-mono text-cyan-600 dark:text-brand-cyan hover:underline py-1"
                >
                  <span className="flex items-center gap-1.5 font-semibold">
                    <ListChecks className="w-4 h-4 text-emerald-500" />
                    <span>{isExpanded ? 'Ocultar notas de finalización' : 'Ver notas de finalización y pasos cumplidos'}</span>
                  </span>
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                </button>

                {isExpanded && (() => {
                  const events = Array.isArray(task.qa_events) ? task.qa_events : [];
                  const initialInstr = events.filter(e => e.event_type === 'INSTRUCTION');
                  const returnedRounds = events.filter(e => e.event_type === 'QA_RETURNED');
                  const approvalEvent = events.filter(e => e.event_type === 'QA_APPROVED').slice(-1)[0];

                  return (
                    <div className="mt-2.5 p-3.5 rounded-xl bg-slate-50 dark:bg-dark-950/80 border border-slate-200 dark:border-slate-800 text-xs space-y-3 animate-fade-in font-sans">
                      {/* 1. Initial & Round Instructions */}
                      <div>
                        <span className="text-[10px] font-mono font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">
                          📜 Instrucciones Iniciales y Pasos Documentados:
                        </span>
                        {initialInstr.length > 0 ? (
                          <div className="space-y-1.5">
                            {initialInstr.map(ev => (
                              <div key={ev.id} className="p-2 rounded-lg bg-white dark:bg-dark-900 border border-slate-200 dark:border-slate-800">
                                <span className="text-[10px] font-mono text-cyan-700 dark:text-brand-cyan font-bold block mb-0.5">
                                  Ronda #{ev.round_number} {ev.actor_username ? `· @${ev.actor_username}` : ''}
                                </span>
                                <div className="whitespace-pre-line text-slate-800 dark:text-slate-200 leading-relaxed font-mono text-[11px]">
                                  {ev.content}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : task.instructions ? (
                          <div className="whitespace-pre-line text-slate-800 dark:text-slate-200 leading-relaxed font-sans">
                            {task.instructions}
                          </div>
                        ) : (
                          <p className="text-slate-500 italic font-mono text-[11px]">
                            La tarea se finalizó sin pasos específicos documentados.
                          </p>
                        )}
                      </div>

                      {/* 2. QA Returned Rounds (if any) */}
                      {returnedRounds.length > 0 && (
                        <div>
                          <span className="text-[10px] font-mono font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider block mb-1">
                            ↺ Rondas Devueltas en QA ({returnedRounds.length}):
                          </span>
                          <div className="space-y-1.5">
                            {returnedRounds.map(ev => (
                              <div key={ev.id} className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30">
                                <div className="flex items-center justify-between text-[10px] font-mono text-amber-800 dark:text-amber-300 font-bold">
                                  <span>Ronda #{ev.round_number} · {ev.actor_username ? `@${ev.actor_username}` : 'Revisor QA'}</span>
                                  <span>{ev.commit_hash ? `Commit ${ev.commit_hash}` : ''}</span>
                                </div>
                                <p className="text-slate-800 dark:text-amber-100 text-[11px] mt-0.5 whitespace-pre-line">
                                  {ev.content}
                                </p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* 3. Final QA Approval Verdict */}
                      {(approvalEvent || task.completion_notes) && (
                        <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30">
                          <div className="flex items-center justify-between text-[10px] font-mono text-emerald-700 dark:text-emerald-400 font-bold mb-0.5">
                            <span>
                              ✓ Dictamen Final de Aprobación {approvalEvent?.actor_username ? `por @${approvalEvent.actor_username}` : ''}
                            </span>
                            {approvalEvent?.commit_hash && <span>Commit {approvalEvent.commit_hash}</span>}
                          </div>
                          <p className="text-slate-800 dark:text-emerald-100 text-[11px] whitespace-pre-line">
                            {approvalEvent?.content || task.completion_notes}
                          </p>
                        </div>
                      )}

                      {/* 4. Linked Commits */}
                      {Array.isArray(task.commits) && task.commits.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {task.commits.map(c => (
                            <a
                              key={c.id || c.hash}
                              href={c.url || '#'}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-cyan-500/10 text-cyan-700 dark:text-brand-cyan border border-cyan-500/30 font-mono text-[10px] font-bold hover:bg-cyan-500/20"
                            >
                              <span>{c.hash}</span>
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          ))}
                        </div>
                      )}

                      <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/60 flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-slate-400 flex-wrap gap-2">
                        <span>Creada por: @{task.created_by_username || 'edwin-esquivel'}</span>
                        <span className="text-emerald-600 dark:text-emerald-400 font-semibold">✓ Verificación completa y archivada</span>
                      </div>
                    </div>
                  );
                })()}
              </div>

            </div>
          );
        })}

        {filteredHistory.length === 0 && !loading && (
          <div className="p-12 text-center rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 font-mono">
            No se encontraron tareas terminadas en el historial. Mueve tareas a "Terminada" en el Kanban para archivarlas aquí.
          </div>
        )}
      </div>

    </div>
  );
}
