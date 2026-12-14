import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useUIFeedback } from '../context/UIFeedbackContext';
import { 
  GitCommit, 
  GitPullRequest,
  GitMerge,
  ExternalLink, 
  Radio, 
  Clock,
  RefreshCw
} from 'lucide-react';

export default function ActivityFeed({ projectId = 1, project, onSynced }) {
  const { token, loading: authLoading } = useAuth();
  const { socket } = useSocket();
  const { showToast } = useUIFeedback();
  const [commits, setCommits] = useState([]);
  const [pullRequests, setPullRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const [latestIncoming, setLatestIncoming] = useState(null);

  const defaultRepo = project?.github_repos?.[0] || project?.github_repo || 'edwin-esquivel-ADSO/GitFlow';

  const fetchCommits = async () => {
    setErrorMsg(null);
    try {
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const res = await fetch(`/api/projects/${projectId}/github-activity`, { headers });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.commits)) setCommits(data.commits);
        if (Array.isArray(data.pullRequests)) setPullRequests(data.pullRequests);
        if (data.syncedCount > 0 && onSynced) onSynced();
      } else {
        // Fallback to dashboard endpoint
        const dashRes = await fetch(`/api/projects/${projectId}/dashboard`, { headers });
        const dashData = await dashRes.json();
        if (dashRes.ok && dashData.success && dashData.data?.recentCommits) {
          setCommits(dashData.data.recentCommits);
        } else {
          setErrorMsg(data.error || dashData.error || 'No se pudo cargar la telemetría de GitHub.');
        }
      }
    } catch (err) {
      console.error('[ActivityFeed] Error loading commits:', err);
      setErrorMsg('Error de conexión al consultar actividad de GitHub.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (authLoading) return;
    setLoading(true);
    fetchCommits();
  }, [projectId, token, authLoading]);

  const handleSyncGitHub = async () => {
    setSyncing(true);
    try {
      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      };
      const res = await fetch(`/api/projects/${projectId}/sync-github`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ force: true })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.pullRequests)) setPullRequests(data.pullRequests);
        showToast(data.message || 'Commits sincronizados desde GitHub.', data.syncedCount > 0 ? 'success' : 'info');
        await fetchCommits();
        if (onSynced) onSynced();
      } else {
        showToast(data.error || 'No se pudo sincronizar con GitHub.', 'error');
      }
    } catch (err) {
      console.error('[ActivityFeed] Sync error:', err);
      showToast('Error de conexión al sincronizar GitHub.', 'error');
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    if (!socket) return;

    const handleNewCommit = (payload) => {
      const newCommitRecord = {
        id: payload.commit.id || Date.now(),
        hash: payload.commit.hash,
        message: payload.commit.message,
        author_name: payload.commit.author_name,
        task_id: payload.task_id,
        task_title: payload.task ? payload.task.title : null,
        url: payload.commit.url,
        timestamp: payload.commit.timestamp || new Date()
      };

      setLatestIncoming(newCommitRecord.hash);
      setTimeout(() => setLatestIncoming(null), 4000);

      setCommits(prev => [newCommitRecord, ...prev.filter(c => c.hash !== newCommitRecord.hash)]);
    };

    const handlePullRequestEvent = () => {
      fetchCommits();
    };

    socket.on('new_commit', handleNewCommit);
    socket.on('pull_request_event', handlePullRequestEvent);

    return () => {
      socket.off('new_commit', handleNewCommit);
      socket.off('pull_request_event', handlePullRequestEvent);
    };
  }, [socket, projectId, token]);

  const formatRelativeTime = (timestamp) => {
    const diff = Math.floor((new Date() - new Date(timestamp)) / 1000);
    if (diff < 60) return 'hace un momento';
    if (diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
    if (diff < 86400) return `hace ${Math.floor(diff / 3600)} h`;
    return new Date(timestamp).toLocaleDateString('es-ES', { month: 'short', day: 'numeric' });
  };

  return (
    <div className="w-full rounded-2xl glass-panel border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
      
      {/* Feed Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-dark-900/60">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-cyan-500/15 text-cyan-700 dark:text-brand-cyan shrink-0">
            <Radio className="w-4 h-4 animate-pulse" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              Telemetría de Commits en Vivo
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 font-bold">
                Live Feed
              </span>
            </h3>
            <p className="text-[11px] text-slate-600 dark:text-slate-400">
              Sincronización de pushes, webhooks y commits vinculados desde GitHub.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSyncGitHub}
            disabled={syncing}
            className="flex items-center gap-1.5 text-xs font-mono font-semibold px-3 py-1.5 rounded-xl bg-cyan-500/15 text-cyan-700 dark:text-brand-cyan border border-cyan-500/30 hover:bg-cyan-500/25 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Sincronizando...' : 'Sincronizar GitHub'}</span>
          </button>
          <span className="text-xs font-mono font-bold text-slate-700 dark:text-slate-300">
            {commits.length} commits
          </span>
        </div>
      </div>

      {/* Pull Requests & Merges Strip */}
      {pullRequests.length > 0 && (
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-100/60 dark:bg-dark-950/60 space-y-2">
          <div className="flex items-center justify-between text-[11px] font-mono font-bold text-slate-600 dark:text-slate-400">
            <span className="flex items-center gap-1.5">
              <GitPullRequest className="w-3.5 h-3.5 text-purple-500" />
              <span>Pull Requests & Merges ({pullRequests.length})</span>
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {pullRequests.slice(0, 6).map((pr) => (
              <a
                key={`${pr.repo}-${pr.number}`}
                href={pr.html_url}
                target="_blank"
                rel="noopener noreferrer"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[11px] font-mono border transition-colors ${
                  pr.merged
                    ? 'bg-purple-500/10 text-purple-700 dark:text-purple-300 border-purple-500/30 hover:bg-purple-500/20'
                    : pr.state === 'open'
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20'
                    : 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                }`}
                title={`${pr.title} (${pr.head_branch} → ${pr.base_branch})`}
              >
                {pr.merged ? <GitMerge className="w-3 h-3" /> : <GitPullRequest className="w-3 h-3" />}
                <span className="font-bold">PR #{pr.number}</span>
                <span className="uppercase text-[9px] px-1 rounded bg-black/5 dark:bg-white/10">
                  {pr.merged ? 'Merged' : pr.state === 'open' ? 'Open' : 'Closed'}
                </span>
                <span className="truncate max-w-[160px] font-sans">{pr.title}</span>
                {pr.merge_commit_sha && (
                  <span className="text-[10px] opacity-80">({pr.merge_commit_sha})</span>
                )}
                <ExternalLink className="w-2.5 h-2.5 opacity-60" />
              </a>
            ))}
          </div>
        </div>
      )}

      {/* Commit Stream List with High Contrast in Both Modes */}
      <div className="divide-y divide-slate-200 dark:divide-slate-800/80 max-h-[550px] overflow-y-auto">
        {commits.map((commit) => {
          const isFresh = latestIncoming === commit.hash;

          return (
            <div
              key={commit.id || commit.hash}
              className={`p-4 transition-all hover:bg-slate-100/70 dark:hover:bg-slate-800/40 ${
                isFresh ? 'bg-cyan-500/10 border-l-4 border-l-brand-cyan animate-fade-in' : ''
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <img
                    src={`https://github.com/${commit.author_name}.png`}
                    onError={(e) => {
                      e.target.src = 'https://avatars.githubusercontent.com/u/10101?v=4';
                    }}
                    alt={commit.author_name}
                    className="w-7 h-7 rounded-full border border-slate-300 dark:border-slate-700 mt-0.5 shrink-0 object-cover"
                  />

                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs sm:text-sm font-bold text-slate-900 dark:text-slate-100 leading-snug">
                        {commit.message}
                      </span>
                      {commit.task_id && (
                        <span className="text-[10px] font-mono font-bold text-cyan-700 dark:text-brand-cyan px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-500/30 shrink-0">
                          #{commit.task_id}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 sm:gap-3 mt-1.5 text-[11px] font-mono text-slate-600 dark:text-slate-400 flex-wrap">
                      <span className="text-slate-800 dark:text-slate-200 font-bold">
                        @{commit.author_name}
                      </span>
                      <span>•</span>
                      <span className="flex items-center gap-1 text-slate-600 dark:text-slate-400">
                        <Clock className="w-3 h-3 text-cyan-600 dark:text-brand-cyan" />
                        {formatRelativeTime(commit.timestamp)}
                      </span>
                      {commit.task_title && (
                        <>
                          <span>•</span>
                          <span className="text-slate-700 dark:text-slate-300 truncate max-w-[200px]">
                            {commit.task_title}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={commit.url || `https://github.com/${defaultRepo}/commit/${commit.hash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 text-[11px] font-mono font-semibold px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-dark-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:text-brand-cyan hover:border-brand-cyan/40 transition-colors"
                    title="Ver commit en GitHub"
                  >
                    <GitCommit className="w-3 h-3 text-slate-400" />
                    <span>{commit.hash}</span>
                    <ExternalLink className="w-3 h-3 text-slate-400" />
                  </a>
                </div>
              </div>
            </div>
          );
        })}

        {loading && (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">
            Sincronizando telemetría de commits y PRs en vivo...
          </div>
        )}

        {errorMsg && !loading && commits.length === 0 && (
          <div className="p-6 text-center text-xs text-rose-600 dark:text-rose-400 font-mono space-y-2">
            <p>{errorMsg}</p>
            <button
              type="button"
              onClick={fetchCommits}
              className="px-3 py-1 rounded-lg bg-rose-500/10 border border-rose-500/30 hover:bg-rose-500/20"
            >
              Reintentar
            </button>
          </div>
        )}

        {commits.length === 0 && !loading && !errorMsg && (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">
            No se han registrado commits todavía. Pulsa "Sincronizar GitHub", haz un push o pulsa "Simular Push".
          </div>
        )}
      </div>
    </div>
  );
}
