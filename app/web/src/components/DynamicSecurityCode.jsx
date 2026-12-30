import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { ShieldCheck, Copy, Check, Clock, RefreshCw, KeyRound } from 'lucide-react';

export default function DynamicSecurityCode({ projectId }) {
  const { token } = useAuth();
  const [codeData, setCodeData] = useState(null);
  const [secondsLeft, setSecondsLeft] = useState(300);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  const fetchCode = async () => {
    // Only attempt fetch if a valid projectId and auth token exist
    if (!projectId || projectId === 'null' || !token) {
      setCodeData(null);
      return;
    }

    try {
      const res = await fetch(`/api/projects/${projectId}/security-code`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      if (!res.ok) {
        return;
      }
      const data = await res.json();
      if (data.success) {
        setCodeData(data);
        setSecondsLeft(data.timeRemainingSeconds);
      }
    } catch (_) {
      // Gracefully silent on transient network glitches
    }
  };

  useEffect(() => {
    if (!projectId || projectId === 'null' || !token) {
      setCodeData(null);
      return;
    }

    fetchCode();
    const interval = setInterval(() => {
      setSecondsLeft(prev => {
        if (prev <= 1) {
          fetchCode();
          return 300;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [projectId, token]);

  const handleCopy = async () => {
    const value = codeData?.code;
    if (!value) return;

    let ok = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        ok = true;
      }
    } catch (_) {
      ok = false;
    }

    // Legacy fallback for mobile browsers or non-HTTPS origins
    if (!ok && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = value;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.top = '-9999px';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, value.length);
        ok = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch (_) {
        ok = false;
      }
    }

    if (ok) {
      setCopyError(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setCopied(false);
      setCopyError(true);
      setTimeout(() => setCopyError(false), 3000);
    }
  };

  // If no room is active or user doesn't have a room yet, do not render widget
  if (!projectId || projectId === 'null' || !codeData) {
    return null;
  }

  const minutes = Math.floor(secondsLeft / 60);
  const seconds = secondsLeft % 60;
  const timeFormatted = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  const progressPercent = Math.round((secondsLeft / 300) * 100);

  return (
    <div className="p-3.5 rounded-2xl glass-card border border-brand-cyan/20 relative overflow-hidden">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[10px] font-mono uppercase tracking-wider text-slate-400 dark:text-slate-400 flex items-center gap-1.5 font-bold">
          <KeyRound className="w-3.5 h-3.5 text-brand-cyan" />
          Código de Sala (5 min)
        </span>
        <span className="text-[10px] font-mono text-brand-cyan flex items-center gap-1">
          <Clock className="w-3 h-3" />
          {timeFormatted}
        </span>
      </div>

      <div className="flex items-center justify-between gap-2 bg-slate-100 dark:bg-dark-900/90 rounded-xl p-2.5 border border-slate-200 dark:border-slate-800">
        <span className="font-mono text-base font-extrabold tracking-widest text-slate-800 dark:text-white select-all">
          {codeData ? codeData.code : '------'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-mono font-bold transition-all shadow-sm cursor-pointer shrink-0 active:scale-95"
          title="Copiar código para compartir"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 text-emerald-500" />
              <span className="text-emerald-600 dark:text-emerald-400">Copiado</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" />
              <span>Copiar</span>
            </>
          )}
        </button>
      </div>

      {copyError && (
        <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-1.5 font-mono text-center">
          No se pudo copiar automáticamente. Mantén presionado el código para copiarlo.
        </p>
      )}

      {/* Expiration Progress Bar */}
      <div className="w-full bg-slate-200 dark:bg-slate-800 h-1 rounded-full mt-2 overflow-hidden">
        <div 
          className="bg-brand-cyan h-full transition-all duration-1000 rounded-full"
          style={{ width: `${progressPercent}%` }}
        />
      </div>

      <p className="text-[9px] text-slate-500 mt-1.5 font-mono text-center">
        Rota cada 5 min para máxima seguridad.
      </p>
    </div>
  );
}
