import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useUIFeedback } from '../context/UIFeedbackContext';
import { 
  ShieldCheck, 
  RotateCcw, 
  AlertTriangle, 
  CheckCircle2, 
  Clock, 
  GitCommit, 
  Terminal,
  Sparkles,
  ExternalLink,
  Flame,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  Activity,
  Layers,
  ArrowRight
} from 'lucide-react';

export default function CommitRollbackManager({ projectId = 1, project, refreshKey = 0 }) {
  const { token, loading: authLoading } = useAuth();
  const { socket } = useSocket();
  const { showToast, confirm } = useUIFeedback();

  const [healthData, setHealthData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState(null);
  const [restoring, setRestoring] = useState(false);
  const [showExplainer, setShowExplainer] = useState(false);
  const [reviewingHash, setReviewingHash] = useState(null);
  const [expandedReviews, setExpandedReviews] = useState({});

  const defaultRepo = project?.github_repos?.[0] || project?.github_repo || 'edwin-esquivel-ADSO/GitFlow';

  const fetchHealth = async () => {
    try {
      setErrorMsg(null);
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const res = await fetch(`/api/projects/${projectId}/commit-health`, { headers });
      const data = await res.json();
      if (res.ok && data.success) {
        setHealthData(data);
      } else {
        setErrorMsg(data.error || 'No se pudo cargar el estado de salud de los commits.');
      }
    } catch (err) {
      console.error('Error fetching commit health:', err);
      setErrorMsg('Error de conexión al evaluar salud de commits.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (authLoading) return;
    fetchHealth();
  }, [projectId, token, refreshKey, authLoading]);

  useEffect(() => {
    if (!socket) return;
    socket.on('new_commit', fetchHealth);
    socket.on('project_rolled_back', fetchHealth);
    socket.on('commit_health_changed', fetchHealth);
    return () => {
      socket.off('new_commit', fetchHealth);
      socket.off('project_rolled_back', fetchHealth);
      socket.off('commit_health_changed', fetchHealth);
    };
  }, [socket, projectId, token]);

  // Execute Rollback
  const handleRollback = async () => {
    const ok = await confirm({
      title: 'Restaurar al Último Respaldo Estable',
      message: `¿Deseas restaurar las tareas y estado del proyecto al último punto funcional verificado (${healthData?.lastStableCommit?.hash || 'estable'})? Las tareas que hayan sido afectadas por commits con errores volverán a "En Progreso" para ser corregidas.`,
      confirmText: 'Confirmar Restauración',
      cancelText: 'Cancelar',
      type: 'warning'
    });
    if (!ok) return;

    setRestoring(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        }
      });
      const data = await res.json();
      if (res.ok) {
        showToast(data.message || 'Restauración completada con éxito.', 'success');
        fetchHealth();
      } else {
        showToast(data.error || 'Error al ejecutar restauración.', 'error');
      }
    } catch (err) {
      showToast('Error de conexión al restaurar.', 'error');
    } finally {
      setRestoring(false);
    }
  };

  // Run on-demand automated static + optional Gemini AI review for a commit
  const handleReviewCommit = async (commitHash) => {
    setReviewingHash(commitHash);
    try {
      const res = await fetch(`/api/projects/${projectId}/commits/${commitHash}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ notifyAuthor: true })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const status = data.review?.status;
        const noteSuffix = data.review?.ai_note ? ` (${data.review.ai_note})` : '';
        showToast(
          (data.message || 'Revisión completada.') + noteSuffix,
          status === 'ISSUE' ? 'error' : status === 'WARN' ? 'warning' : 'success'
        );
        setExpandedReviews(prev => ({ ...prev, [commitHash]: true }));
        fetchHealth();
      } else {
        showToast(data.error || 'No se pudo analizar el commit.', 'error');
      }
    } catch (err) {
      showToast('Error de conexión al analizar el commit.', 'error');
    } finally {
      setReviewingHash(null);
    }
  };

  // Toggle commit health (Dañino vs Estable) with verifiable reason
  const handleToggleFaulty = async (commitHash, currentFaulty) => {
    let reason = null;
    if (!currentFaulty) {
      const entered = window.prompt(
        `Describe brevemente qué falla o regla afectó el commit #${commitHash} (ej. archivo/error/test fallido):`,
        'Falla verificada en pruebas o revisión QA'
      );
      if (entered === null) return;
      reason = entered.trim() || 'Reportado manualmente por el equipo en auditoría.';
    }

    try {
      const res = await fetch(`/api/projects/${projectId}/commits/${commitHash}/toggle-faulty`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ is_faulty: !currentFaulty, reason })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(data.message, !currentFaulty ? 'warning' : 'success');
        fetchHealth();
      } else {
        showToast(data.error || 'Error al actualizar commit.', 'error');
      }
    } catch (err) {
      showToast('Error de conexión al actualizar estado del commit.', 'error');
    }
  };

  if (loading) {
    return (
      <div className="p-6 rounded-3xl glass-panel border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900/60 text-center text-xs font-mono text-slate-500">
        Evaluando salud de commits y puntos de restauración...
      </div>
    );
  }

  if (errorMsg || !healthData) {
    return (
      <div className="p-5 rounded-3xl border border-rose-500/30 bg-rose-500/10 text-center space-y-2">
        <p className="text-xs font-mono font-bold text-rose-500">
          {errorMsg || 'No se pudo cargar el control de commits.'}
        </p>
        <button
          type="button"
          onClick={fetchHealth}
          className="text-xs font-mono font-semibold px-3 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-slate-800"
        >
          Reintentar
        </button>
      </div>
    );
  }

  const faultyCommits = healthData.faultyCommits || [];
  const evaluatedCommits = healthData.evaluatedCommits || [];

  return (
    <div className="p-5 sm:p-6 rounded-3xl glass-panel border border-slate-200 dark:border-slate-800 bg-white dark:bg-dark-900/60 shadow-sm space-y-5 font-sans">
      
      {/* Top Banner with Rollback Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <h4 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
              <span>Control de Commits y Respaldo Continuo</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-bold border border-emerald-500/30">
                Rollback Engine Activo
              </span>
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Rastreo automático de telemetría de commits, detección de cambios dañinos y restauración a puntos seguros.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto shrink-0">
          <button
            type="button"
            onClick={() => setShowExplainer(!showExplainer)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-700 dark:text-brand-cyan border border-cyan-500/30 transition-all font-mono"
            title="¿Cómo funciona la telemetría en GitFlow?"
          >
            <HelpCircle className="w-3.5 h-3.5" />
            <span>¿Cómo funciona el flujo?</span>
          </button>

          <button
            onClick={handleRollback}
            disabled={restoring}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-dark-950 transition-all shadow-md shadow-amber-500/20 disabled:opacity-50"
            title="Restaurar tareas y estado al último commit verificado"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${restoring ? 'animate-spin' : ''}`} />
            <span>{restoring ? 'Restaurando...' : 'Restaurar a Último Respaldo'}</span>
          </button>
        </div>
      </div>

      {/* Interactive Telemetry Flow Explainer Card (Collapsible) */}
      {showExplainer && (
        <div className="p-4 sm:p-5 rounded-2xl bg-cyan-500/5 dark:bg-cyan-500/10 border border-cyan-500/25 space-y-3 animate-fade-in text-xs font-sans">
          <div className="flex items-center justify-between pb-2 border-b border-cyan-500/20">
            <h5 className="font-bold text-cyan-900 dark:text-brand-cyan flex items-center gap-2">
              <Activity className="w-4 h-4 text-brand-cyan" />
              <span>Flujo de Telemetría Ágil y Medición de Commits:</span>
            </h5>
            <button
              onClick={() => setShowExplainer(false)}
              className="text-[11px] font-mono text-cyan-700 dark:text-brand-cyan underline"
            >
              Ocultar
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-slate-700 dark:text-slate-300">
            <div className="p-3 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[10px] font-mono font-bold text-cyan-600 dark:text-brand-cyan block">PASO 1</span>
              <strong className="block text-slate-900 dark:text-white">Push en GitHub / Local</strong>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                El desarrollador hace commit con <code>#ID</code> o vincula el commit hash al mover la tarea a QA o Terminar.
              </p>
            </div>

            <div className="p-3 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[10px] font-mono font-bold text-cyan-600 dark:text-brand-cyan block">PASO 2</span>
              <strong className="block text-slate-900 dark:text-white">Ingesta de Telemetría</strong>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                El webhook o API vincula el commit al repositorio exacto (soporta múltiples repositorios conectados, ej. Frontend y Backend) y emite por WebSocket.
              </p>
            </div>

            <div className="p-3 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[10px] font-mono font-bold text-cyan-600 dark:text-brand-cyan block">PASO 3</span>
              <strong className="block text-slate-900 dark:text-white">Auditoría Verificable</strong>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Los commits sin reportes de falla son <strong>Estables</strong>; solo se marcan como <strong>Dañinos</strong> cuando el equipo o CI registra un motivo específico.
              </p>
            </div>

            <div className="p-3 rounded-xl bg-white dark:bg-dark-950 border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[10px] font-mono font-bold text-cyan-600 dark:text-brand-cyan block">PASO 4</span>
              <strong className="block text-slate-900 dark:text-white">Rollback Resiliente</strong>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Al restaurar, las tareas afectadas se reubican en <em>En Progreso</em> y el sistema asegura el código en el último respaldo funcional.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Faulty Commits Alert Banner (if errors detected) */}
      {faultyCommits.length > 0 && (
        <div className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-800 dark:text-rose-200 text-xs space-y-2 animate-fade-in">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="w-4 h-4 text-rose-500" />
            <span>⚠️ ALERTA DE INTEGRIDAD: Se han detectado commits dañinos o con errores:</span>
          </div>
          <div className="space-y-1.5 pl-6">
            {faultyCommits.map(fc => (
              <div key={fc.hash} className="space-y-0.5 font-mono text-[11px]">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-700 dark:text-rose-300 font-bold">
                    #{fc.hash}
                  </span>
                  <span>{fc.message}</span>
                  <span className="text-slate-500">(@{fc.author_name})</span>
                </div>
                {fc.fault_reason && (
                  <div className="text-[10px] text-rose-700 dark:text-rose-300 pl-1">
                    Motivo: {fc.fault_reason}
                  </div>
                )}
              </div>
            ))}
          </div>
          <p className="text-[11px] text-rose-700 dark:text-rose-300 pl-6">
            Puedes pulsar <strong>"Restaurar a Último Respaldo"</strong> arriba para revertir de inmediato las tareas afectadas al último commit estable funcional ({healthData.lastStableCommit?.hash}).
          </p>
        </div>
      )}

      {/* Stable Point & Commits Status Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        
        {/* Left: Last Known Good Commit Card */}
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
          <span className="text-[10px] font-mono font-bold text-slate-500 uppercase tracking-wider block">
            ÚLTIMO RESPALDO ESTABLE VERIFICADO
          </span>
          <div className="flex items-center gap-2 flex-wrap">
            <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            <span className="font-mono text-xs font-bold text-slate-900 dark:text-white px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25">
              #{healthData.lastStableCommit?.hash || '7a9f1b2'}
            </span>
            <span className="text-xs text-slate-600 dark:text-slate-400 truncate max-w-[200px]">
              {healthData.lastStableCommit?.message || 'feat: configuración inicial estable'}
            </span>
            {healthData.lastStableCommit?.url && (
              <a
                href={healthData.lastStableCommit.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-slate-400 hover:text-brand-cyan"
                title="Abrir en GitHub"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
          <span className="text-[10px] font-mono text-slate-500 block pt-1">
            Respaldo asegurado en base de datos • Listo para recuperación inmediata
          </span>
        </div>

        {/* Right: Health Metrics */}
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <span className="text-[10px] font-mono font-bold text-slate-500 uppercase tracking-wider block mb-1">
              ESTADO DE INTEGRIDAD DEL CÓDIGO
            </span>
            {faultyCommits.length === 0 ? (
              <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 font-mono flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                100% Sin errores bloqueantes (Saludable)
              </span>
            ) : (
              <span className="text-xs font-bold text-rose-600 dark:text-rose-400 font-mono flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                {faultyCommits.length} commit(s) con fallas detectadas
              </span>
            )}
          </div>
          <div className="text-right font-mono">
            <span className="text-xs text-slate-500 block">Commits Auditados</span>
            <span className="text-sm font-bold text-slate-900 dark:text-white">{healthData.totalTracked || 6}</span>
          </div>
        </div>

      </div>

      {/* Audited Commits List with Healthy vs Faulty Badges and Actions */}
      <div className="space-y-2 pt-2">
        <span className="text-xs font-mono font-bold text-slate-700 dark:text-slate-300 flex items-center justify-between px-1">
          <span>Historial de Commits Auditados ({evaluatedCommits.length})</span>
          <span className="text-[10px] text-slate-400 font-normal">
            Haz clic en el enlace para abrir el commit en GitHub
          </span>
        </span>

        <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
          {evaluatedCommits.map(c => {
            const commitUrl = c.url || `https://github.com/${defaultRepo}/commit/${c.hash}`;
            return (
              <div
                key={c.hash}
                className={`p-3 rounded-2xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 text-xs transition-colors min-w-0 ${
                  c.is_faulty
                    ? 'bg-rose-500/5 dark:bg-rose-500/10 border-rose-500/30'
                    : 'bg-slate-50 dark:bg-dark-950 border-slate-200 dark:border-slate-800 hover:border-brand-cyan/30'
                }`}
              >
                <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
                  {c.is_faulty ? (
                    <span className="p-1.5 rounded-xl bg-rose-500/20 text-rose-500 shrink-0">
                      <AlertTriangle className="w-3.5 h-3.5" />
                    </span>
                  ) : (
                    <span className="p-1.5 rounded-xl bg-emerald-500/20 text-emerald-500 shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    </span>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-slate-900 dark:text-white break-words line-clamp-2 sm:truncate">
                        {c.message}
                      </span>
                      {c.task_id && (
                        <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-cyan-500/10 text-cyan-700 dark:text-brand-cyan border border-cyan-500/30 font-bold shrink-0">
                          #{c.task_id}
                        </span>
                      )}
                      {c.is_faulty && (
                        <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-600 dark:text-rose-400 font-bold shrink-0">
                          Dañino / Falla
                        </span>
                      )}
                      {c.review && (
                        <button
                          type="button"
                          onClick={() => setExpandedReviews(prev => ({ ...prev, [c.hash]: !prev[c.hash] }))}
                          className={`text-[10px] font-mono px-1.5 py-0.2 rounded border font-bold shrink-0 cursor-pointer ${
                            c.review.status === 'ISSUE'
                              ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30'
                              : c.review.status === 'WARN'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30'
                              : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30'
                          }`}
                          title="Ver detalle de la revisión automática"
                        >
                          {c.review.status === 'ISSUE'
                            ? `Revisión: ${c.review.findings?.length || 1} alerta(s)`
                            : c.review.status === 'WARN'
                            ? `Revisión: ${c.review.findings?.length || 1} aviso(s)`
                            : 'Revisión OK'}
                        </button>
                      )}
                    </div>
                    {c.is_faulty && c.fault_reason && (
                      <p className="text-[11px] font-mono text-rose-600 dark:text-rose-300 mt-0.5 break-words" title={c.fault_reason}>
                        Motivo: {c.fault_reason}
                      </p>
                    )}
                    {c.review && expandedReviews[c.hash] && (
                      <div className="mt-2 p-2.5 rounded-xl bg-white dark:bg-dark-900 border border-slate-200 dark:border-slate-700 space-y-1.5 text-[11px]">
                        <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
                          <span>Motor: {c.review.engine}</span>
                          {c.review.emailed_at && <span className="text-emerald-600 dark:text-emerald-400">Correo enviado</span>}
                        </div>
                        {c.review.summary && (
                          <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{c.review.summary}</p>
                        )}
                        {Array.isArray(c.review.findings) && c.review.findings.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {c.review.findings.map((f, fIdx) => (
                              <div
                                key={`${c.hash}-f-${fIdx}`}
                                className={`p-2 rounded-lg border text-[10.5px] space-y-0.5 ${
                                  f.severity === 'HIGH'
                                    ? 'bg-rose-500/10 border-rose-500/30 text-rose-800 dark:text-rose-200'
                                    : f.severity === 'MEDIUM'
                                    ? 'bg-amber-500/10 border-amber-500/30 text-amber-900 dark:text-amber-200'
                                    : 'bg-slate-100 dark:bg-dark-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                                }`}
                              >
                                <div className="font-mono font-bold">
                                  {f.type} · {f.severity}{f.file ? ` · ${f.file}${f.line ? `:${f.line}` : ''}` : ''}
                                </div>
                                <div>{f.problem}</div>
                                {f.howToFix && <div className="opacity-90"><strong>Solución:</strong> {f.howToFix}</div>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 block mt-0.5 truncate">
                      @{c.author_name} • {new Date(c.timestamp).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 self-end sm:self-center flex-wrap justify-end">
                  <button
                    type="button"
                    onClick={() => handleReviewCommit(c.hash)}
                    disabled={reviewingHash === c.hash}
                    className="text-[10px] font-mono px-2 py-1 rounded-lg border bg-cyan-500/10 text-cyan-700 dark:text-brand-cyan border-cyan-500/30 hover:bg-cyan-500/20 disabled:opacity-50"
                    title="Analizar diff, seguridad y requisitos de tarea"
                  >
                    {reviewingHash === c.hash ? 'Analizando...' : 'Analizar'}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleToggleFaulty(c.hash, c.is_faulty)}
                    className={`text-[10px] font-mono px-2 py-1 rounded-lg border transition-colors ${
                      c.is_faulty
                        ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/30 hover:bg-emerald-500/20'
                        : 'bg-rose-500/10 text-rose-600 border-rose-500/30 hover:bg-rose-500/20'
                    }`}
                    title={c.is_faulty ? 'Marcar commit como funcional/estable' : 'Marcar commit como dañino/con error'}
                  >
                    {c.is_faulty ? 'Marcar Estable' : 'Reportar Falla'}
                  </button>

                  <a
                    href={commitUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 font-mono font-bold px-2 py-1 rounded-lg bg-slate-200/60 dark:bg-dark-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-brand-cyan transition-colors"
                    title="Ver diff del commit en GitHub"
                  >
                    <span>{c.hash}</span>
                    <ExternalLink className="w-3 h-3 text-slate-400" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      </div>

    </div>
  );
}
