import React, { useState, useRef, useEffect, useCallback } from 'react';
import axios from 'axios';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Sparkles, Loader2, ArrowUpLeft, ArrowDownRight,
  FileCode2, AlertTriangle, X, ChevronDown, ChevronUp, Square
} from 'lucide-react';

const API_BASE = 'http://localhost:5000';

const NodeImpactPanel = React.memo(function NodeImpactPanel({
  selectedNode,
  repoId,
  repoUrl,
  onSelectFile,
  onClear
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [lastExplainedId, setLastExplainedId] = useState(null);
  const [expandedSymbol, setExpandedSymbol] = useState(null);
  const abortControllerRef = useRef(null);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  const handleExplain = useCallback(async (targetNodeId) => {
    if (!targetNodeId) return;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoading(true);
    setError('');
    setExpandedSymbol(null);
    try {
      const res = await axios.post(
        `${API_BASE}/api/rag/node-explain`,
        {
          nodeId: targetNodeId,
          filePath: targetNodeId,
          repoId,
          repoPath: repoUrl
        },
        { signal: controller.signal }
      );
      setResult(res.data);
      setLastExplainedId(targetNodeId);
    } catch (err) {
      if (axios.isCancel(err) || err.name === 'CanceledError' || err.code === 'ERR_CANCELED') {
        setError('Analysis stopped by user.');
      } else {
        setError(err.response?.data?.error || 'Failed to explain selected node.');
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setLoading(false);
    }
  }, [repoId, repoUrl]);

  if (!selectedNode) {
    return (
      <div className="mt-4 p-4 rounded-xl bg-white/[0.03] border border-white/10 text-xs text-gray-400 flex items-center justify-between">
        <span>Click any file node in the dependency graph to inspect it and run <strong className="text-cyan-300">Explain & Impact Analysis (GraphRAG)</strong>.</span>
      </div>
    );
  }

  const isStale = lastExplainedId !== selectedNode.id;

  return (
    <div className="mt-4 rounded-2xl border border-cyan-500/30 bg-[#080f20] p-5 animate-fade-in">
      {/* Node Header & Action */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div className="min-w-0">
          <div className="text-[10px] font-bold uppercase tracking-widest text-cyan-400 mb-0.5">
            Selected Graph Node
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <FileCode2 size={15} className="text-indigo-400 shrink-0" />
            <span className="font-mono text-sm font-bold text-white break-all">{selectedNode.id}</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-gray-300">
              Complexity: {selectedNode.complexity ?? 1}
            </span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-gray-300">
              Level: {selectedNode.level ?? 0}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {loading ? (
            <button
              onClick={handleStop}
              className="px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-red-200 transition-colors"
            >
              <Loader2 size={14} className="animate-spin" />
              <Square size={11} fill="currentColor" /> Stop Generating
            </button>
          ) : (
            <button
              onClick={() => handleExplain(selectedNode.id)}
              className="btn-glow px-4 py-2 rounded-xl text-xs flex items-center gap-2"
            >
              <Sparkles size={14} />
              Explain & Impact Analysis (GraphRAG)
            </button>
          )}
          <button
            onClick={() => {
              handleStop();
              onClear();
            }}
            className="p-2 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="Clear selected node"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-4 p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-xs text-red-200 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" />
          {error}
        </div>
      )}

      {result && !isStale && (
        <div className="mt-4 space-y-4">
          {/* Upstream & Downstream Pills */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-emerald-500/5 border border-emerald-500/20">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-400 mb-2">
                <ArrowUpLeft size={13} /> 1-Hop Upstream Callers ({result.upstreamCallers?.length || 0})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {result.upstreamCallers?.length ? (
                  result.upstreamCallers.map(caller => (
                    <button
                      key={caller}
                      onClick={() => {
                        onSelectFile?.(caller);
                        handleExplain(caller);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-black/40 hover:bg-emerald-500/20 border border-emerald-500/30 text-[11px] font-mono text-emerald-200 transition-colors"
                    >
                      {caller}
                    </button>
                  ))
                ) : (
                  <span className="text-xs text-gray-500">No internal callers (entry point or standalone)</span>
                )}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-cyan-500/5 border border-cyan-500/20">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-cyan-400 mb-2">
                <ArrowDownRight size={13} /> 1-Hop Downstream Dependencies ({result.downstreamDependencies?.length || 0})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {result.downstreamDependencies?.length ? (
                  result.downstreamDependencies.map(dep => (
                    <button
                      key={dep}
                      onClick={() => {
                        onSelectFile?.(dep);
                        handleExplain(dep);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-black/40 hover:bg-cyan-500/20 border border-cyan-500/30 text-[11px] font-mono text-cyan-200 transition-colors"
                    >
                      {dep}
                    </button>
                  ))
                ) : (
                  <span className="text-xs text-gray-500">No internal imports (leaf module)</span>
                )}
              </div>
            </div>
          </div>

          {/* Grounded Explanation */}
          <div className="p-4 rounded-xl bg-black/30 border border-white/10">
            <div className="md-body text-xs leading-6">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{result.explanation}</ReactMarkdown>
            </div>
          </div>

          {/* AST Symbols */}
          {result.symbols?.length > 0 && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-2">
                AST Syntactic Units in {result.filePath} ({result.symbols.length})
              </div>
              <div className="space-y-1.5">
                {result.symbols.map((sym, i) => {
                  const open = expandedSymbol === i;
                  return (
                    <div key={sym.id || i} className="rounded-lg border border-white/10 bg-white/[0.02] overflow-hidden">
                      <button
                        onClick={() => setExpandedSymbol(open ? null : i)}
                        className="w-full px-3 py-2 flex items-center justify-between text-left hover:bg-white/5 transition-colors"
                      >
                        <div className="flex items-center gap-2 font-mono text-[11px]">
                          <span className="text-indigo-300 font-bold">{sym.symbolName}</span>
                          <span className="px-1.5 py-0.5 rounded bg-white/5 text-gray-400 text-[10px]">{sym.symbolType}</span>
                          <span className="text-gray-500">L{sym.startLine}-{sym.endLine}</span>
                        </div>
                        {open ? <ChevronUp size={13} className="text-gray-400" /> : <ChevronDown size={13} className="text-gray-400" />}
                      </button>
                      {open && (
                        <pre className="p-3 border-t border-white/10 bg-[#050914] overflow-x-auto text-[11px] font-mono text-slate-300 max-h-52">
                          {sym.code}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export default NodeImpactPanel;
