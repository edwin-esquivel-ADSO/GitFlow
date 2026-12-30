import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import {
  X,
  Lock,
  ExternalLink,
  Award,
  CheckCircle2,
  GitCommit,
  ShieldCheck,
  Calendar,
  FolderKanban
} from 'lucide-react';

function safeAvatarUrl(url, seed) {
  if (typeof url === 'string' && /^https:\/\//i.test(url.trim())) {
    return url.trim();
  }
  return `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(seed || 'dev')}`;
}

export default function MemberProfileModal({ projectId, userId, isOpen, onClose }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState(null);
  const [profile, setProfile] = useState(null);

  useEffect(() => {
    if (!isOpen || !projectId || !userId || !token) return;
    let cancelled = false;

    async function loadProfile() {
      setLoading(true);
      setErrorMsg(null);
      setProfile(null);
      try {
        const res = await fetch(`/api/projects/${projectId}/members/${userId}/profile`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const data = await res.json();
        if (!cancelled) {
          if (res.ok && data.success && data.profile) {
            setProfile(data.profile);
          } else {
            setErrorMsg(data.error || 'No se pudo cargar el perfil del miembro.');
          }
        }
      } catch (_) {
        if (!cancelled) {
          setErrorMsg('Error de conexión al consultar el perfil.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadProfile();
    return () => {
      cancelled = true;
    };
  }, [isOpen, projectId, userId, token]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-4 bg-dark-950/80 backdrop-blur-sm animate-fade-in font-sans"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Perfil de miembro de la sala"
    >
      <div
        className="glass-panel w-full max-w-lg p-5 sm:p-6 rounded-3xl border border-slate-300 dark:border-slate-700 shadow-2xl bg-white dark:bg-dark-900 max-h-[90vh] overflow-y-auto space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2 text-xs font-mono text-cyan-700 dark:text-brand-cyan font-bold">
            <ShieldCheck className="w-4 h-4" />
            <span>Perfil Verificado de Sala</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            aria-label="Cerrar perfil"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading && (
          <div className="py-10 text-center space-y-2 text-xs font-mono text-slate-500">
            <div className="w-6 h-6 mx-auto rounded-full border-2 border-cyan-500/30 border-t-brand-cyan animate-spin" />
            <p>Cargando perfil seguro...</p>
          </div>
        )}

        {!loading && errorMsg && (
          <div className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-400 text-xs font-mono text-center">
            {errorMsg}
          </div>
        )}

        {!loading && profile && (
          <div className="space-y-4">
            {/* Identity Card (No email or private credentials exposed) */}
            <div className="flex items-center gap-3.5 p-3.5 rounded-2xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800">
              <img
                src={safeAvatarUrl(profile.avatar_url, profile.username)}
                alt={profile.username}
                onError={(e) => {
                  e.currentTarget.src = safeAvatarUrl('', profile.username);
                }}
                className="w-14 h-14 rounded-2xl border border-slate-300 dark:border-slate-700 object-cover shrink-0"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base font-bold text-slate-900 dark:text-white truncate">
                    {profile.name || profile.username}
                  </h3>
                  <span className={`px-2 py-0.5 rounded-lg text-[10px] font-mono font-bold border ${
                    profile.current_room?.role === 'OWNER'
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30'
                      : 'bg-cyan-500/10 text-cyan-700 dark:text-brand-cyan border-cyan-500/25'
                  }`}>
                    {profile.current_room?.role === 'OWNER' ? 'Líder' : 'Miembro'}
                  </span>
                </div>
                <span className="text-xs font-mono text-cyan-700 dark:text-brand-cyan block">
                  @{profile.username}
                </span>
                <span className="text-[10px] font-mono text-slate-500 flex items-center gap-1 mt-1">
                  <Calendar className="w-3 h-3" />
                  En GitFlow desde {profile.member_since ? new Date(profile.member_since).toLocaleDateString('es-ES', { month: 'short', year: 'numeric' }) : '—'}
                </span>
              </div>
            </div>

            {profile.bio && (
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed px-1">
                {profile.bio}
              </p>
            )}

            {/* Impact Score & Activity Metrics */}
            <div className="grid grid-cols-2 gap-3">
              <div className="p-3.5 rounded-2xl bg-cyan-500/5 border border-cyan-500/25 space-y-1.5">
                <span className="text-[10px] font-mono font-bold text-cyan-700 dark:text-brand-cyan uppercase tracking-wider block">
                  En esta sala
                </span>
                <div className="text-xl font-extrabold font-mono text-slate-900 dark:text-white flex items-baseline gap-1">
                  {profile.current_room?.stats?.impact_score || 0}
                  <span className="text-[10px] font-normal text-slate-500">pts</span>
                </div>
                <div className="flex items-center gap-3 text-[11px] font-mono text-slate-600 dark:text-slate-400">
                  <span className="flex items-center gap-1">
                    <GitCommit className="w-3 h-3 text-cyan-600 dark:text-brand-cyan" />
                    {profile.current_room?.stats?.verified_commits || 0}
                  </span>
                  <span className="flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                    {profile.current_room?.stats?.completed_tasks || 0}
                  </span>
                </div>
              </div>

              <div className="p-3.5 rounded-2xl bg-amber-500/5 border border-amber-500/25 space-y-1.5">
                <span className="text-[10px] font-mono font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wider flex items-center gap-1">
                  <Award className="w-3 h-3" />
                  Score Global
                </span>
                <div className="text-xl font-extrabold font-mono text-slate-900 dark:text-white flex items-baseline gap-1">
                  {profile.global_stats?.impact_score || 0}
                  <span className="text-[10px] font-normal text-slate-500">pts</span>
                </div>
                <div className="flex items-center gap-3 text-[11px] font-mono text-slate-600 dark:text-slate-400">
                  <span className="flex items-center gap-1">
                    <GitCommit className="w-3 h-3 text-cyan-600 dark:text-brand-cyan" />
                    {profile.global_stats?.verified_commits || 0}
                  </span>
                  <span className="flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                    {profile.global_stats?.completed_tasks || 0}
                  </span>
                </div>
              </div>
            </div>

            {/* Rooms List (Read-only for non-shared rooms; NO repo/ID leaked) */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs font-mono text-slate-600 dark:text-slate-400 px-1">
                <span className="font-bold flex items-center gap-1.5">
                  <FolderKanban className="w-3.5 h-3.5 text-cyan-600 dark:text-brand-cyan" />
                  Salas en las que participa ({profile.rooms?.length || 0})
                </span>
              </div>

              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {(profile.rooms || []).map((room, idx) => {
                  const canEnter = Boolean(room.can_enter && room.is_shared && room.project_id);
                  if (canEnter) {
                    return (
                      <button
                        key={`shared-${room.project_id}`}
                        type="button"
                        onClick={() => {
                          onClose();
                          navigate(`/projects/${room.project_id}`);
                        }}
                        className="w-full p-2.5 px-3 rounded-xl bg-cyan-500/5 hover:bg-cyan-500/15 border border-cyan-500/25 flex items-center justify-between gap-2 text-left transition-colors"
                      >
                        <div className="min-w-0">
                          <span className="text-xs font-bold text-slate-900 dark:text-white truncate block">
                            {room.name}
                          </span>
                          <span className="text-[10px] font-mono text-cyan-700 dark:text-brand-cyan">
                            Sala compartida · {room.role === 'OWNER' ? 'Líder' : 'Miembro'}
                          </span>
                        </div>
                        <ExternalLink className="w-3.5 h-3.5 text-cyan-600 dark:text-brand-cyan shrink-0" />
                      </button>
                    );
                  }

                  return (
                    <div
                      key={`locked-${idx}-${room.name}`}
                      className="w-full p-2.5 px-3 rounded-xl bg-slate-50 dark:bg-dark-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 truncate block">
                          {room.name}
                        </span>
                        <span className="text-[10px] font-mono text-slate-500">
                          Solo lectura · {room.role === 'OWNER' ? 'Líder' : 'Miembro'}
                          {room.status === 'SUSPENDED' ? ' · Suspendida' : ''}
                        </span>
                      </div>
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-800 text-slate-500 dark:text-slate-400 text-[10px] font-mono shrink-0"
                        title="No perteneces a esta sala"
                      >
                        <Lock className="w-3 h-3" />
                        Privada
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-[10px] font-mono text-emerald-800 dark:text-emerald-300">
              Privacidad protegida: no se muestran correos, repositorios ni contenido de salas en las que no eres miembro.
            </div>
          </div>
        )}

        <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white dark:text-brand-cyan border border-slate-700 transition-colors"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
}
