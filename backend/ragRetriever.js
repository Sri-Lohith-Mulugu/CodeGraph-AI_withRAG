const { embedTexts, loadRepoContext } = require('./ragIndex');
const { buildFileSummary } = require('./ragChunker');

const DEFAULT_TOKEN_BUDGET = 3500;
const CHARS_PER_TOKEN = 4;

function estimateTokens(text) {
    return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

function truncateToTokens(text, maxTokens) {
    const maxChars = Math.max(80, maxTokens * CHARS_PER_TOKEN);
    const str = String(text || '');
    if (str.length <= maxChars) return str;
    return `${str.slice(0, maxChars - 20)}\n... [truncated]`;
}

function normalizeGraphPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveMatchingFile(targetPath, availableFiles) {
    const normTarget = normalizeGraphPath(targetPath);
    if (!normTarget) return null;
    if (availableFiles.includes(normTarget)) return normTarget;

    const lowerTarget = normTarget.toLowerCase();
    const exactLower = availableFiles.find(f => f.toLowerCase() === lowerTarget);
    if (exactLower) return exactLower;

    // Match suffix (e.g., graph node "index.js" vs "backend/index.js" or vice versa)
    const suffixMatch = availableFiles.find(
        f => f.toLowerCase().endsWith(`/${lowerTarget}`) || lowerTarget.endsWith(`/${f.toLowerCase()}`)
    );
    return suffixMatch || normTarget;
}

function getGraphNeighbors(graph, targetFilePath) {
    const links = graph?.links || [];
    const nodes = graph?.nodes || [];
    const nodeIds = nodes.map(n => normalizeGraphPath(n.id || n.name));
    const matchedNode = resolveMatchingFile(targetFilePath, nodeIds);

    const upstreamSet = new Set();
    const downstreamSet = new Set();

    for (const link of links) {
        const src = normalizeGraphPath(typeof link.source === 'object' ? link.source.id : link.source);
        const tgt = normalizeGraphPath(typeof link.target === 'object' ? link.target.id : link.target);
        if (!src || !tgt) continue;

        if (tgt === matchedNode) upstreamSet.add(src);
        if (src === matchedNode) downstreamSet.add(tgt);
    }

    return {
        matchedNode,
        upstreamCallers: [...upstreamSet],
        downstreamDeps: [...downstreamSet]
    };
}

function getNeighborSummary(neighborFile, manifest) {
    const summaries = manifest?.fileSummaries || {};
    const summaryKeys = Object.keys(summaries);
    const resolved = resolveMatchingFile(neighborFile, summaryKeys);

    if (resolved && summaries[resolved]) {
        return { filePath: resolved, summary: summaries[resolved] };
    }

    const chunks = (manifest?.chunks || []).filter(
        c => normalizeGraphPath(c.filePath).toLowerCase() === normalizeGraphPath(neighborFile).toLowerCase()
    );
    if (chunks.length > 0) {
        return {
            filePath: chunks[0].filePath,
            summary: buildFileSummary(chunks[0].filePath, chunks)
        };
    }

    return {
        filePath: neighborFile,
        summary: `File: ${neighborFile}\n(External or unchunked dependency in graph)`
    };
}

function formatPrimaryChunk(chunk) {
    return [
        `[${chunk.filePath}:${chunk.startLine}-${chunk.endLine}] Symbol: ${chunk.symbolName} (${chunk.symbolType})`,
        chunk.imports ? `Imports: ${Array.isArray(chunk.imports) ? chunk.imports.join(', ') : chunk.imports}` : null,
        '```',
        chunk.code,
        '```'
    ].filter(Boolean).join('\n');
}

async function retrieveGraphRagContext(question, { repoId, repoPath, topK = 4, tokenBudget = DEFAULT_TOKEN_BUDGET } = {}) {
    const ctx = await loadRepoContext(repoId || repoPath);
    if (!ctx || !ctx.manifest) {
        return {
            ok: false,
            error: 'No indexed repository found. Please run an audit on a repository first.'
        };
    }

    if (!ctx.index) {
        return {
            ok: false,
            error: 'Vector index has not been built yet. Ensure Ollama is running with nomic-embed-text pulled.'
        };
    }

    const [queryVector] = await embedTexts([question]);
    const results = await ctx.index.queryItems(queryVector, question, topK);

    const primaryChunks = results.map(r => ({
        id: r.item.id,
        score: Number((r.score || 0).toFixed(4)),
        filePath: r.item.metadata.filePath,
        symbolName: r.item.metadata.symbolName,
        symbolType: r.item.metadata.symbolType,
        startLine: Number(r.item.metadata.startLine || 1),
        endLine: Number(r.item.metadata.endLine || 1),
        imports: r.item.metadata.imports || '',
        code: r.item.metadata.code || ''
    }));

    const graph = ctx.manifest.graph || { nodes: [], links: [] };
    const matchedFiles = [...new Set(primaryChunks.map(c => c.filePath))];

    const upstreamMap = new Map();
    const downstreamMap = new Map();

    for (const file of matchedFiles) {
        const { upstreamCallers, downstreamDeps } = getGraphNeighbors(graph, file);
        for (const caller of upstreamCallers) {
            if (!upstreamMap.has(caller)) {
                upstreamMap.set(caller, { target: file, ...getNeighborSummary(caller, ctx.manifest) });
            }
        }
        for (const dep of downstreamDeps) {
            if (!downstreamMap.has(dep)) {
                downstreamMap.set(dep, { source: file, ...getNeighborSummary(dep, ctx.manifest) });
            }
        }
    }

    // Enforce ~3,500-token budget: ~70% primary AST chunks, ~30% 1-hop graph neighbors
    const primaryBudget = Math.floor(tokenBudget * 0.7);
    const neighborBudget = tokenBudget - primaryBudget;

    const primaryBlocks = [];
    let primaryTokensUsed = 0;
    for (const chunk of primaryChunks) {
        const formatted = formatPrimaryChunk(chunk);
        const tokens = estimateTokens(formatted);
        if (primaryTokensUsed + tokens <= primaryBudget) {
            primaryBlocks.push(formatted);
            primaryTokensUsed += tokens;
        } else {
            const remaining = primaryBudget - primaryTokensUsed;
            if (remaining > 120) {
                primaryBlocks.push(truncateToTokens(formatted, remaining));
                primaryTokensUsed += remaining;
            }
            break;
        }
    }

    const neighborBlocks = [];
    let neighborTokensUsed = 0;
    const upstreamList = [...upstreamMap.values()];
    const downstreamList = [...downstreamMap.values()];

    for (const item of upstreamList) {
        const entry = `[UPSTREAM CALLER of ${item.target}] ${item.summary}`;
        const t = estimateTokens(entry);
        if (neighborTokensUsed + t <= neighborBudget) {
            neighborBlocks.push(entry);
            neighborTokensUsed += t;
        }
    }
    for (const item of downstreamList) {
        const entry = `[DOWNSTREAM DEP of ${item.source}] ${item.summary}`;
        const t = estimateTokens(entry);
        if (neighborTokensUsed + t <= neighborBudget) {
            neighborBlocks.push(entry);
            neighborTokensUsed += t;
        }
    }

    const contextSections = [
        '### PRIMARY SEMANTIC AST MATCHES',
        primaryBlocks.join('\n\n') || '(No matching chunks)',
        '',
        '### 1-HOP DEPENDENCY GRAPH NEIGHBORS',
        neighborBlocks.join('\n\n') || '(No 1-hop graph neighbors found)'
    ];
    const contextText = contextSections.join('\n');

    return {
        ok: true,
        repoId: ctx.repoId,
        projectName: ctx.manifest.projectName,
        primaryChunks,
        upstreamCallers: upstreamList.map(u => u.filePath),
        downstreamDeps: downstreamList.map(d => d.filePath),
        graphContext: {
            matchedFiles,
            upstreamCallers: upstreamList.map(u => ({ filePath: u.filePath, callsInto: u.target })),
            downstreamDependencies: downstreamList.map(d => ({ filePath: d.filePath, calledBy: d.source }))
        },
        contextText,
        estimatedTokens: estimateTokens(contextText)
    };
}

async function retrieveNodeContext({ repoId, repoPath, filePath, graphData, tokenBudget = DEFAULT_TOKEN_BUDGET } = {}) {
    const ctx = await loadRepoContext(repoId || repoPath);
    const manifest = ctx?.manifest;
    const graph = graphData || manifest?.graph || { nodes: [], links: [] };
    const chunks = manifest?.chunks || [];

    const allChunkFiles = [...new Set(chunks.map(c => normalizeGraphPath(c.filePath)))];
    const resolvedFile = resolveMatchingFile(filePath, allChunkFiles);

    const nodeChunks = chunks.filter(
        c => normalizeGraphPath(c.filePath).toLowerCase() === normalizeGraphPath(resolvedFile).toLowerCase()
    );

    const { upstreamCallers, downstreamDeps } = getGraphNeighbors(graph, resolvedFile);
    const upstreamSummaries = upstreamCallers.map(caller => getNeighborSummary(caller, manifest));
    const downstreamSummaries = downstreamDeps.map(dep => getNeighborSummary(dep, manifest));

    const nodeBudget = Math.floor(tokenBudget * 0.65);
    const neighborBudget = tokenBudget - nodeBudget;

    const nodeBlocks = [];
    let nodeTokens = 0;
    for (const c of nodeChunks) {
        const formatted = formatPrimaryChunk(c);
        const t = estimateTokens(formatted);
        if (nodeTokens + t <= nodeBudget) {
            nodeBlocks.push(formatted);
            nodeTokens += t;
        } else {
            const rem = nodeBudget - nodeTokens;
            if (rem > 100) {
                nodeBlocks.push(truncateToTokens(formatted, rem));
                nodeTokens += rem;
            }
            break;
        }
    }

    const neighborBlocks = [];
    let neighborTokens = 0;
    for (const u of upstreamSummaries) {
        const entry = `[UPSTREAM CALLER -> imports ${resolvedFile}]\n${u.summary}`;
        const t = estimateTokens(entry);
        if (neighborTokens + t <= neighborBudget) {
            neighborBlocks.push(entry);
            neighborTokens += t;
        }
    }
    for (const d of downstreamSummaries) {
        const entry = `[DOWNSTREAM DEPENDENCY <- imported by ${resolvedFile}]\n${d.summary}`;
        const t = estimateTokens(entry);
        if (neighborTokens + t <= neighborBudget) {
            neighborBlocks.push(entry);
            neighborTokens += t;
        }
    }

    const contextText = [
        `### TARGET FILE AST CHUNKS (${resolvedFile})`,
        nodeBlocks.join('\n\n') || `(No AST chunks found for ${resolvedFile})`,
        '',
        '### 1-HOP UPSTREAM CALLERS & DOWNSTREAM DEPENDENCIES',
        neighborBlocks.join('\n\n') || '(No 1-hop dependencies detected in graph)'
    ].join('\n');

    return {
        ok: true,
        repoId: ctx?.repoId || null,
        filePath: resolvedFile,
        nodeChunks,
        upstreamCallers: upstreamSummaries.map(u => u.filePath),
        downstreamDeps: downstreamSummaries.map(d => d.filePath),
        contextText,
        estimatedTokens: estimateTokens(contextText)
    };
}

async function getVulnerabilityGraphContext({ repoId, repoPath, filePath, graphData, maxTokens = 1200 } = {}) {
    try {
        return await retrieveNodeContext({
            repoId,
            repoPath,
            filePath,
            graphData,
            tokenBudget: maxTokens
        });
    } catch {
        return null;
    }
}

module.exports = {
    DEFAULT_TOKEN_BUDGET,
    estimateTokens,
    getGraphNeighbors,
    retrieveGraphRagContext,
    retrieveNodeContext,
    getVulnerabilityGraphContext
};
