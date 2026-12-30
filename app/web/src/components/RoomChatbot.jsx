import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { 
  Bot, 
  Send, 
  Sparkles, 
  X, 
  Minimize2, 
  Maximize2, 
  RotateCcw
} from 'lucide-react';

const buildWelcomeMessage = (projectName) => ({
  sender: 'bot',
  text: `👋 ¡Hola! Soy **GitFlow Stack Asistente**, el copiloto técnico de la sala **${projectName}**.\n\nPuedo leer el contexto y documentos, detallar cualquier tarea por \`#ID\`, revisar tareas en QA, calcular el ranking de impacto, mostrar commits/PRs o reportar el avance de cualquier integrante.`,
  suggestions: [
    '¿De qué trata esta sala?',
    '¿Qué tareas faltan por hacer?',
    '¿Qué tareas están en QA?',
    'Ver analítica y ranking del equipo'
  ],
  time: new Date()
});

export default function RoomChatbot({ projectId = 1, projectName = 'GitFlow' }) {
  const { token } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [messages, setMessages] = useState(() => [buildWelcomeMessage(projectName)]);
  const [inputText, setInputText] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const messagesEndRef = useRef(null);

  useEffect(() => {
    setMessages([buildWelcomeMessage(projectName)]);
  }, [projectId, projectName]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
    }
  }, [messages, isOpen]);

  const handleResetChat = () => {
    setMessages([buildWelcomeMessage(projectName)]);
  };

  const handleSendMessage = async (customMessage) => {
    const textToSend = customMessage || inputText;
    if (!textToSend.trim() || isTyping) return;

    const userMsg = {
      sender: 'user',
      text: textToSend,
      time: new Date()
    };

    setMessages(prev => [...prev, userMsg]);
    setInputText('');
    setIsTyping(true);

    try {
      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      };
      const res = await fetch(`/api/projects/${projectId}/chatbot`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: textToSend })
      });

      const data = await res.json();
      if (res.ok && data.reply) {
        setMessages(prev => [
          ...prev,
          {
            sender: 'bot',
            text: data.reply,
            suggestions: data.suggestions || [],
            time: new Date()
          }
        ]);
      } else {
        setMessages(prev => [
          ...prev,
          {
            sender: 'bot',
            text: data.error || 'Disculpa, no pude procesar tu consulta en este momento.',
            suggestions: ['¿De qué trata esta sala?', '¿Qué tareas faltan?'],
            time: new Date()
          }
        ]);
      }
    } catch (err) {
      console.error('Error querying room chatbot:', err);
      setMessages(prev => [
        ...prev,
        {
          sender: 'bot',
          text: 'Error de conexión con GitFlow Stack Asistente.',
          suggestions: [],
          time: new Date()
        }
      ]);
    } finally {
      setIsTyping(false);
    }
  };

  // Parse inline text: bold, code, strikethrough, and strip loose asterisks
  const parseInlineFormatting = (text) => {
    if (!text) return null;
    const tokens = text.split(/(\*\*.*?\*\*|`.*?`|~~.*?~~|\*.*?\*)/g);
    return tokens.map((token, i) => {
      if (!token) return null;
      if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
        return (
          <strong key={i} className="font-bold text-slate-900 dark:text-white">
            {token.slice(2, -2).replace(/\*/g, '')}
          </strong>
        );
      }
      if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
        return (
          <code key={i} className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-dark-900 text-cyan-700 dark:text-brand-cyan border border-slate-300 dark:border-slate-800">
            {token.slice(1, -1)}
          </code>
        );
      }
      if (token.startsWith('~~') && token.endsWith('~~') && token.length >= 4) {
        return (
          <del key={i} className="line-through text-slate-400 dark:text-slate-500">
            {token.slice(2, -2)}
          </del>
        );
      }
      if (token.startsWith('*') && token.endsWith('*') && token.length >= 2 && !token.startsWith('**')) {
        return (
          <em key={i} className="italic text-slate-700 dark:text-slate-300">
            {token.slice(1, -1).replace(/\*/g, '')}
          </em>
        );
      }
      // Remove any loose asterisks or trailing Markdown markers
      const cleaned = token.replace(/\*{1,3}/g, '');
      return cleaned;
    });
  };

  const renderSimpleMarkdown = (text, isUser = false) => {
    if (!text) return null;
    if (isUser) {
      return text.split('\n').map((line, idx) => (
        <p key={idx} className="leading-relaxed mb-0.5 last:mb-0 font-sans">
          {line}
        </p>
      ));
    }

    return text.split('\n').map((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('### ')) {
        const headerText = trimmed.replace(/^###\s+/, '');
        return (
          <h4 key={idx} className="font-bold text-slate-900 dark:text-white text-xs sm:text-[13px] mt-2.5 mb-1.5 flex items-center gap-1.5 border-b border-slate-200/60 dark:border-slate-800 pb-1 font-sans">
            {parseInlineFormatting(headerText)}
          </h4>
        );
      }
      if (trimmed.startsWith('## ')) {
        const headerText = trimmed.replace(/^##\s+/, '');
        return (
          <h3 key={idx} className="font-bold text-cyan-600 dark:text-brand-cyan text-sm mt-3 mb-1.5 font-sans">
            {parseInlineFormatting(headerText)}
          </h3>
        );
      }
      if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        const itemText = trimmed.replace(/^[-*]\s+/, '');
        return (
          <li key={idx} className="ml-4 list-disc text-xs text-slate-700 dark:text-slate-200 leading-relaxed py-0.5 font-sans">
            {parseInlineFormatting(itemText)}
          </li>
        );
      }
      if (trimmed === '') {
        return <div key={idx} className="h-1.5" />;
      }
      return (
        <p key={idx} className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed mb-1 font-sans">
          {parseInlineFormatting(line)}
        </p>
      );
    });
  };

  return (
    <>
      {/* Floating Trigger Button: Animated circular robot on mobile & web, expands on hover */}
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          className="fixed bottom-20 md:bottom-6 right-5 z-40 h-12 px-3.5 hover:px-4 focus-visible:px-4 rounded-full bg-gradient-to-tr from-brand-cyan to-brand-violet text-dark-950 font-bold text-xs shadow-xl shadow-brand-cyan/30 hover:scale-105 active:scale-95 transition-all duration-200 flex items-center justify-center group animate-bot-float"
          title="GitFlow Stack Asistente"
          aria-label="Abrir GitFlow Stack Asistente"
        >
          <span className="relative flex items-center justify-center shrink-0">
            <span className="absolute -inset-1 rounded-full bg-white/30 animate-ping opacity-40 pointer-events-none" />
            <Bot className="w-5 h-5 text-dark-950 relative z-10 animate-bot-wiggle group-hover:rotate-12" />
          </span>
          <span className="max-w-0 overflow-hidden whitespace-nowrap opacity-0 group-hover:max-w-[210px] group-hover:opacity-100 group-hover:ml-2 group-focus-visible:max-w-[210px] group-focus-visible:opacity-100 group-focus-visible:ml-2 font-extrabold tracking-tight transition-all duration-250">
            GitFlow Stack Asistente
          </span>
        </button>
      )}

      {/* Chatbot Window */}
      {isOpen && (
        <div
          className={`fixed bottom-20 md:bottom-6 right-3 sm:right-6 z-50 rounded-3xl glass-panel border border-slate-300 dark:border-slate-700 shadow-2xl bg-white dark:bg-dark-900 flex flex-col overflow-hidden animate-fade-in font-sans transition-all ${
            isExpanded
              ? 'w-[calc(100vw-1.5rem)] sm:w-[560px] h-[660px] max-h-[88vh]'
              : 'w-[calc(100vw-1.5rem)] sm:w-[430px] h-[560px] max-h-[82vh]'
          }`}
        >
          
          {/* Header */}
          <div className="p-3.5 px-4 bg-slate-100 dark:bg-dark-950/90 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-brand-cyan to-brand-violet flex items-center justify-center text-dark-950 shadow-sm">
                <Bot className="w-4 h-4 animate-bot-wiggle" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5 font-sans">
                  GitFlow Stack Asistente
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                </h3>
                <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono truncate max-w-[210px]">
                  Copiloto de {projectName}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleResetChat}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white transition-colors"
                title="Reiniciar conversación"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setIsExpanded(prev => !prev)}
                className="hidden sm:inline-flex p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white transition-colors"
                title={isExpanded ? 'Contraer ventana' : 'Ampliar ventana'}
              >
                {isExpanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white transition-colors"
                title="Cerrar chat"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Messages Feed */}
          <div className="flex-1 p-3.5 sm:p-4 overflow-y-auto space-y-3">
            {messages.map((msg, index) => (
              <div
                key={index}
                className={`flex flex-col ${msg.sender === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[90%] sm:max-w-[85%] p-3.5 rounded-2xl text-xs sm:text-[13px] font-sans ${
                    msg.sender === 'user'
                      ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-slate-100 dark:border dark:border-slate-700/80 font-medium rounded-tr-none shadow-sm'
                      : 'bg-slate-100 dark:bg-dark-950/90 border border-slate-200 dark:border-slate-800 rounded-tl-none text-slate-800 dark:text-slate-200 shadow-sm'
                  }`}
                >
                  {renderSimpleMarkdown(msg.text, msg.sender === 'user')}
                </div>

                {/* Suggestions Chips below bot message */}
                {msg.sender === 'bot' && msg.suggestions && msg.suggestions.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap mt-2 max-w-[95%]">
                    {msg.suggestions.map((sug, sIdx) => (
                      <button
                        key={sIdx}
                        onClick={() => handleSendMessage(sug)}
                        className="text-[10px] font-mono px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800/80 hover:bg-brand-cyan/20 hover:text-brand-cyan text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 transition-colors"
                      >
                        {sug}
                      </button>
                    ))}
                  </div>
                )}

                <span className="text-[9px] text-slate-400 mt-1 font-mono px-1">
                  {new Date(msg.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            ))}

            {isTyping && (
              <div className="flex items-center gap-2 p-3 max-w-[75%] rounded-2xl bg-slate-100 dark:bg-dark-950/80 border border-slate-200 dark:border-slate-800 text-xs text-slate-500 font-mono">
                <Sparkles className="w-3.5 h-3.5 text-brand-cyan animate-spin" />
                <span>GitFlow Stack Asistente analizando...</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Quick Actions Bar */}
          <div className="px-3 py-1.5 border-t border-slate-200 dark:border-slate-800/80 bg-slate-50/70 dark:bg-dark-950/60 flex items-center gap-1.5 overflow-x-auto scrollbar-none">
            {[
              { label: '¿Qué sigue?', q: '¿Qué sigue y qué es urgente?' },
              { label: 'QA / Devueltas', q: '¿Qué tareas están en QA o devueltas?' },
              { label: 'Analítica', q: 'Ver analítica y ranking del equipo' },
              { label: 'PRs', q: 'Pull Requests abiertos y commits' },
              { label: 'Resumen', q: '¿De qué trata esta sala?' },
              { label: 'Miembros', q: '¿Quiénes son los miembros del equipo?' },
              { label: 'Docs', q: '¿Qué documentos hay en las carpetas?' }
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => handleSendMessage(item.q)}
                disabled={isTyping}
                className="shrink-0 text-[10px] font-mono px-2 py-0.5 rounded-lg bg-white dark:bg-dark-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-brand-cyan hover:text-cyan-700 dark:hover:text-brand-cyan transition-colors"
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Input Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSendMessage();
            }}
            className="p-3 bg-slate-50 dark:bg-dark-950 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2"
          >
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="Pregunta por una tarea (#18), miembro, PR o documento..."
              className="flex-1 px-3 py-2 text-xs sm:text-[13px] rounded-xl bg-white dark:bg-dark-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-brand-cyan font-sans"
            />
            <button
              type="submit"
              disabled={isTyping || !inputText.trim()}
              className="p-2.5 rounded-xl bg-brand-cyan hover:bg-cyan-300 text-dark-950 disabled:opacity-40 transition-all shrink-0 shadow-md shadow-brand-cyan/20"
              title="Enviar consulta"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </form>

        </div>
      )}
    </>
  );
}
