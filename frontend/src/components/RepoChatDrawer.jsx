import React, { useState, useEffect, useRef, useCallback } from 'react';
import axios from 'axios';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  MessageSquareCode, X, Send, Loader2, Sparkles,
  FileCode2, GitFork, AlertCircle, CheckCircle2, ChevronDown, ChevronUp, Square
} from 'lucide-react';

const API_BASE = 'http://localhost:5000';

const STARTER_QUESTIONS = [
  'Summarize the core architecture',
  'Trace the main request flow',
  'Where are external APIs or databases called?'
];

const StatusBadge = React.memo(function StatusBadge({ status }) {
  if (!status) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-white/5 border border-white/10 text-gray-400">
        <Loader2 size={11} className="animate-spin" /> Checking RAG...
      </span>
    );
  }
  if (status.indexing) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-indigo-500/15 border border-indigo-400/30 text-indigo-300">
        <Loader2 size={11} className="animate-spin" /> Indexing...
      </span>
    );
  }
  if (status.ready) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-500/15 border border-emerald-400/30 text-emerald-300">
        <CheckCircle2 size={11} /> RAG Ready · {status.chunkCount} chunks
      </span>
    );
  }
  return (
    <span
      title={status.message || 'RAG unavailable'}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-500/15 border border-amber-400/30 text-amber-300"
    >
      <AlertCircle size={11} /> {status.modelAvailable === false ? 'Pull nomic-embed-text' : 'Not Indexed'}
    </span>
  );
});

const CodePreview = React.memo(function CodePreview({ source, onClose }) {
  if (!source) return null;
  const lines = String(source.code || '').split('\n');
  const startLine = Number(source.startLine || 1);

  return (
    <div className="mt-3 rounded-xl border border-indigo-500/30 bg-[#060b18] overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 bg-indigo-500/10 border-b border-indigo-500/20">
        <div className="flex items-center gap-2 min-w-0">
          <FileCode2 size={13} className="text-cyan-400 shrink-0" />
          <span className="text-xs font-mono text-indigo-200 truncate">
            {source.filePath}:{source.startLine}-{source.endLine}
          </span>
          {source.symbolName && (
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/5 text-gray-300 border border-white/10">
              {source.symbolName} ({source.symbolType})
            </span>
          )}
        </div>
        <button
          onClick={onClose}
          className="text-gray-400 hover:text-white p-1 rounded transition-colors"
          aria-label="Close code preview"
        >
          <X size={13} />
        </button>
      </div>
      <div className="max-h-60 overflow-auto p-3 font-mono text-[11px] leading-5">
        {lines.map((line, idx) => (
          <div key={idx} className="flex gap-3 hover:bg-white/5 px-1 rounded">
            <span className="select-none text-gray-600 w-9 text-right shrink-0">
              {startLine + idx}
            </span>
            <span className="text-slate-200 whitespace-pre">{line}</span>
          </div>
        ))}
      </div>
    </div>
  );
});

const RepoChatDrawer = React.memo(function RepoChatDrawer({
  isOpen,
  onClose,
  repoId,
  repoUrl,
  projectName,
  onStatusChange
}) {
  const [status, setStatus] = useState(null);
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]);
  const [asking, setAsking] = useState(false);
  const [activePreview, setActivePreview] = useState({});
  const [expandedGraphIdx, setExpandedGraphIdx] = useState(null);
  const scrollRef = useRef(null);
  const abortControllerRef = useRef(null);

  // Reset conversation & cancel in-flight query when switching repo
  useEffect(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setAsking(false);
    setMessages([]);
    setActivePreview({});
    setExpandedGraphIdx(null);
  }, [repoId]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // Poll /api/rag/status while drawer is open or while indexing
  useEffect(() => {
    if (!repoId && !repoUrl) return undefined;
    let cancelled = false;
    let timer = null;

    const fetchStatus = async () => {
      try {
        const params = repoId ? { repoId } : { repoPath: repoUrl };
        const res = await axios.get(`${API_BASE}/api/rag/status`, { params });
        if (cancelled) return;
        setStatus(res.data);
        onStatusChange?.(res.data);

        if (res.data.indexing || (!res.data.ready && res.data.modelAvailable && isOpen)) {
          timer = setTimeout(fetchStatus, 2500);
        }
      } catch {
        if (!cancelled) {
          setStatus({ ready: false, indexing: false, chunkCount: 0, modelAvailable: false, message: 'Backend unreachable' });
        }
      }
    };

    fetchStatus();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [repoId, repoUrl, isOpen, onStatusChange]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, asking]);

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  const sendQuestion = useCallback(async (text) => {
    const q = String(text ?? question).trim();
    if (!q || asking) return;

    setQuestion('');
    setMessages(prev => [...prev, { role: 'user', content: q }]);
    setAsking(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const res = await axios.post(
        `${API_BASE}/api/rag/query`,
        { question: q, repoId, repoPath: repoUrl },
        { signal: controller.signal }
      );
      setMessages(prev => [
        ...prev,
        {
          role: 'assistant',
          content: res.data.answer,
          sources: res.data.sources || [],
          graphContext: res.data.graphContext || null,
          estimatedTokens: res.data.estimatedTokens,
          modelUsed: res.data.modelUsed
        }
      ]);
    } catch (err) {
      if (axios.isCancel(err) || err.name === 'CanceledError' || err.code === 'ERR_CANCELED') {
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            isCanceled: true,
            content: '_Generation stopped by user._',
            sources: []
          }
        ]);
      } else {
        const errMsg = err.response?.data?.error || 'Failed to query GraphRAG endpoint.';
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            isError: true,
            content: errMsg,
            sources: []
          }
        ]);
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setAsking(false);
    }
  }, [question, asking, repoId, repoUrl]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-sm animate-fade-in">
      <div
        className="w-full max-w-xl h-full flex flex-col border-l border-white/10 shadow-2xl"
        style={{ background: 'linear-gradient(180deg, #0b1224 0%, #060b18 100%)' }}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between bg-white/[0.03]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
              <MessageSquareCode size={18} className="text-indigo-400" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm font-bold text-white truncate">Repo Chat · GraphRAG</h3>
                <StatusBadge status={status} />
              </div>
              <p className="text-[11px] text-gray-400 truncate mt-0.5">
                {projectName || 'Active Repository'} · Model: {status?.activeChatModel || 'llama3:latest'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="Close chat drawer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Warning banner when model missing */}
        {status && !status.indexing && !status.modelAvailable && (
          <div className="mx-4 mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 flex items-start gap-2">
            <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-400" />
            <span>{status.message || 'Pull nomic-embed-text in Ollama to enable semantic queries.'}</span>
          </div>
        )}

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-5 space-y-5">
          {messages.length === 0 && (
            <div className="text-center py-8 px-4">
              <Sparkles size={28} className="text-indigo-400 mx-auto mb-3 opacity-80" />
              <h4 className="text-sm font-bold text-white mb-1">Ask anything about {projectName || 'this codebase'}</h4>
              <p className="text-xs text-gray-400 mb-6">
                Answers are grounded in AST syntactic chunks and 1-hop dependency neighbors with exact line citations.
              </p>
              <div className="flex flex-col gap-2 max-w-md mx-auto">
                {STARTER_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    onClick={() => sendQuestion(q)}
                    disabled={asking || status?.indexing}
                    className="text-left px-4 py-2.5 rounded-xl bg-white/[0.04] hover:bg-indigo-500/15 border border-white/10 hover:border-indigo-400/40 text-xs text-slate-200 transition-all disabled:opacity-50"
                  >
                    “{q}”
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg, idx) => (
            <div key={idx} className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}>
              <div
                className={`max-w-[92%] rounded-2xl px-4 py-3 text-sm ${
                  msg.role === 'user'
                    ? 'bg-indigo-600/30 border border-indigo-400/30 text-white'
                    : msg.isError
                      ? 'bg-red-500/15 border border-red-500/30 text-red-200'
                      : msg.isCanceled
                        ? 'bg-white/[0.02] border border-white/10 text-gray-400'
                        : 'bg-white/[0.04] border border-white/10 text-slate-200'
                }`}
              >
                {msg.role === 'user' ? (
                  <p className="whitespace-pre-wrap">{msg.content}</p>
                ) : (
                  <div className="md-body text-xs leading-6">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                  </div>
                )}

                {/* Clickable Citations */}
                {msg.sources && msg.sources.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-white/10">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-2">
                      Retrieved AST Sources (click to preview code)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {msg.sources.map((src, sIdx) => {
                        const isSelected = activePreview[idx]?.id === src.id;
                        return (
                          <button
                            key={src.id || sIdx}
                            onClick={() =>
                              setActivePreview(prev => ({
                                ...prev,
                                [idx]: isSelected ? null : src
                              }))
                            }
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-mono transition-all border ${
                              isSelected
                                ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                                : 'bg-black/30 border-white/10 text-indigo-300 hover:border-indigo-400/40'
                            }`}
                          >
                            <FileCode2 size={11} />
                            {src.filePath}:{src.startLine}-{src.endLine}
                          </button>
                        );
                      })}
                    </div>

                    {activePreview[idx] && (
                      <CodePreview
                        source={activePreview[idx]}
                        onClose={() => setActivePreview(prev => ({ ...prev, [idx]: null }))}
                      />
                    )}
                  </div>
                )}

                {/* 1-Hop Graph Context */}
                {msg.graphContext && (
                  <div className="mt-2.5">
                    <button
                      onClick={() => setExpandedGraphIdx(expandedGraphIdx === idx ? null : idx)}
                      className="inline-flex items-center gap-1.5 text-[11px] text-gray-400 hover:text-cyan-300 transition-colors"
                    >
                      <GitFork size={11} />
                      1-Hop Graph Context ({msg.graphContext.upstreamCallers?.length || 0} callers · {msg.graphContext.downstreamDependencies?.length || 0} deps)
                      {expandedGraphIdx === idx ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </button>
                    {expandedGraphIdx === idx && (
                      <div className="mt-2 p-2.5 rounded-lg bg-black/30 border border-white/10 text-[11px] space-y-1.5 font-mono">
                        <div>
                          <span className="text-emerald-400 font-bold">Upstream Callers: </span>
                          <span className="text-gray-300">
                            {msg.graphContext.upstreamCallers?.length
                              ? msg.graphContext.upstreamCallers.map(u => u.filePath).join(', ')
                              : 'None'}
                          </span>
                        </div>
                        <div>
                          <span className="text-cyan-400 font-bold">Downstream Deps: </span>
                          <span className="text-gray-300">
                            {msg.graphContext.downstreamDependencies?.length
                              ? msg.graphContext.downstreamDependencies.map(d => d.filePath).join(', ')
                              : 'None'}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}

          {asking && (
            <div className="flex items-center gap-3 text-xs text-indigo-300 bg-indigo-500/10 border border-indigo-500/20 rounded-xl px-4 py-3 w-fit">
              <Loader2 size={14} className="animate-spin" />
              <span>Generating grounded answer via local Ollama...</span>
              <button
                onClick={handleStop}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-red-200 font-bold text-[11px] transition-colors"
              >
                <Square size={10} fill="currentColor" /> Stop Generating
              </button>
            </div>
          )}
        </div>

        {/* Input */}
        <div className="p-4 border-t border-white/10 bg-black/30">
          <div className="flex gap-2">
            <input
              type="text"
              value={question}
              onChange={e => setQuestion(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && sendQuestion()}
              placeholder={status?.indexing ? 'Waiting for vector indexing...' : 'Ask about functions, routes, or architecture...'}
              disabled={asking}
              className="input-dark flex-1 rounded-xl px-3.5 py-2.5 text-xs"
            />
            {asking ? (
              <button
                onClick={handleStop}
                className="px-4 rounded-xl flex items-center gap-1.5 text-xs font-bold bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-red-200 transition-colors"
              >
                <Square size={12} fill="currentColor" /> Stop
              </button>
            ) : (
              <button
                onClick={() => sendQuestion()}
                disabled={!question.trim()}
                className="btn-glow px-4 rounded-xl flex items-center gap-1.5 text-xs"
              >
                <Send size={14} /> Ask
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

export default RepoChatDrawer;
