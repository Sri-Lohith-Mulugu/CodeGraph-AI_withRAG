const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { LocalIndex } = require('vectra');
const { chunkRepository, sha256 } = require('./ragChunker');

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';
const EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
const PREFERRED_CHAT_MODELS = ['qwen2.5-coder:3b', 'llama3.2:3b', 'llama3:latest'];
const CHAT_MODEL = process.env.OLLAMA_CHAT_MODEL || 'llama3:latest';
const RAG_ROOT = path.join(__dirname, '.codegraph-rag');

const repoStates = new Map();
let latestRepoId = null;

function normalizeRepoSource(repoIdentifier) {
    if (!repoIdentifier || typeof repoIdentifier !== 'string') return '';
    let s = repoIdentifier.trim();
    if (s.toLowerCase().startsWith('file:///')) {
        s = s.replace(/^file:\/\//i, '');
        if (s.startsWith('/')) s = s.slice(1);
    }
    if (/^https?:\/\//i.test(s) || /^git@/i.test(s)) {
        return s.replace(/\.git\/?$/i, '').replace(/\/+$/, '').toLowerCase();
    }
    return path.resolve(s).replace(/\\/g, '/').toLowerCase();
}

function resolveRepoId(repoIdentifier) {
    if (!repoIdentifier) {
        return { repoId: latestRepoId, normalizedSource: '' };
    }
    // If already a 16-char hex repoId matching an existing folder/state
    const trimmed = String(repoIdentifier).trim();
    if (/^[a-f0-9]{16}$/i.test(trimmed) && (repoStates.has(trimmed) || fs.existsSync(path.join(RAG_ROOT, trimmed)))) {
        return { repoId: trimmed, normalizedSource: trimmed };
    }
    const normalizedSource = normalizeRepoSource(trimmed);
    const repoId = sha256(normalizedSource).slice(0, 16);
    return { repoId, normalizedSource };
}

function getRepoDir(repoId) {
    return path.join(RAG_ROOT, repoId);
}

function getManifestPath(repoId) {
    return path.join(getRepoDir(repoId), 'manifest.json');
}

function readManifest(repoId) {
    if (!repoId) return null;
    const manifestPath = getManifestPath(repoId);
    if (!fs.existsSync(manifestPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
        return null;
    }
}

function writeManifest(repoId, manifest) {
    const dir = getRepoDir(repoId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getManifestPath(repoId), JSON.stringify(manifest, null, 2), 'utf8');
}

function findLatestRepoOnDisk() {
    if (!fs.existsSync(RAG_ROOT)) return null;
    try {
        const dirs = fs.readdirSync(RAG_ROOT, { withFileTypes: true }).filter(d => d.isDirectory());
        let newestId = null;
        let newestTime = 0;
        for (const d of dirs) {
            const manifest = readManifest(d.name);
            if (manifest) {
                const ts = Date.parse(manifest.lastIndexed || manifest.updatedAt || 0) || 0;
                if (ts >= newestTime) {
                    newestTime = ts;
                    newestId = d.name;
                }
            }
        }
        return newestId;
    } catch {
        return null;
    }
}

function modelMatches(installedName, targetName) {
    const a = String(installedName || '').toLowerCase();
    const t = String(targetName || '').toLowerCase();
    if (!a || !t) return false;
    if (t.includes(':')) {
        return a === t;
    }
    return a === t || a === `${t}:latest` || a.startsWith(`${t}:`);
}

function pickBestChatModel(installedModels = []) {
    if (process.env.OLLAMA_CHAT_MODEL) {
        const envModel = process.env.OLLAMA_CHAT_MODEL;
        const matched = installedModels.find(m => modelMatches(m, envModel));
        return matched || envModel;
    }
    for (const candidate of PREFERRED_CHAT_MODELS) {
        const matched = installedModels.find(m => modelMatches(m, candidate));
        if (matched) return matched;
    }
    return CHAT_MODEL;
}

async function resolveChatModel() {
    if (process.env.OLLAMA_CHAT_MODEL) {
        return process.env.OLLAMA_CHAT_MODEL;
    }
    const status = await checkOllamaModels();
    return status.activeChatModel || CHAT_MODEL;
}

async function checkOllamaModels() {
    try {
        const resp = await axios.get(`${OLLAMA_URL}/api/tags`, { timeout: 3000 });
        const models = (resp.data?.models || []).map(m => m.name || m.model).filter(Boolean);
        const embedModelAvailable = models.some(m => modelMatches(m, EMBED_MODEL));

        const candidateModels = process.env.OLLAMA_CHAT_MODEL
            ? [process.env.OLLAMA_CHAT_MODEL]
            : PREFERRED_CHAT_MODELS;
        const matchedChatModel = candidateModels
            .map(c => models.find(m => modelMatches(m, c)))
            .find(Boolean) || null;
        const chatModelAvailable = Boolean(matchedChatModel);
        const activeChatModel = matchedChatModel || CHAT_MODEL;

        let message = 'All local Ollama models ready.';
        if (!embedModelAvailable && !chatModelAvailable) {
            message = `Ollama is running, but '${EMBED_MODEL}' and '${activeChatModel}' are not pulled yet. Run: ollama pull ${EMBED_MODEL} && ollama pull ${activeChatModel}`;
        } else if (!embedModelAvailable) {
            message = `Embedding model '${EMBED_MODEL}' is not pulled yet. Run: ollama pull ${EMBED_MODEL}`;
        } else if (!chatModelAvailable) {
            message = `Chat model '${activeChatModel}' is not pulled yet. Run: ollama pull ${activeChatModel}`;
        }

        return {
            reachable: true,
            embedModelAvailable,
            chatModelAvailable,
            activeChatModel,
            models,
            message
        };
    } catch (err) {
        return {
            reachable: false,
            embedModelAvailable: false,
            chatModelAvailable: false,
            activeChatModel: CHAT_MODEL,
            models: [],
            message: `Ollama is not reachable at ${OLLAMA_URL} (${err.message}). Start Ollama locally to enable GraphRAG.`
        };
    }
}

async function embedSingleWithFallback(text) {
    const trimmed = String(text || '').slice(0, 2600);
    const resp = await axios.post(`${OLLAMA_URL}/api/embed`, {
        model: EMBED_MODEL,
        input: [trimmed]
    }, { timeout: 60000 });
    const vec = resp.data?.embeddings?.[0];
    if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('Empty embedding vector returned by Ollama.');
    }
    return vec;
}

async function embedTexts(texts, batchSize = 16) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const results = [];

    for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        try {
            const resp = await axios.post(`${OLLAMA_URL}/api/embed`, {
                model: EMBED_MODEL,
                input: batch
            }, { timeout: 120000 });

            const embeddings = resp.data?.embeddings;
            if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
                throw new Error('Ollama /api/embed returned unexpected embedding count.');
            }
            results.push(...embeddings);
        } catch (err) {
            const detail = err.response?.data?.error || err.message || '';
            if (err.response?.status === 404 || /not found|pull/i.test(detail)) {
                throw new Error(`Embedding model '${EMBED_MODEL}' is not pulled yet. Run: ollama pull ${EMBED_MODEL}`);
            }
            // Retry individually in case one chunk exceeded nomic-embed-text's 2048-token context length
            for (const item of batch) {
                results.push(await embedSingleWithFallback(item));
            }
        }
    }

    return results;
}

function prepareRepoData(repoPath, { repoSource, projectName, graphData } = {}) {
    const sourceKey = repoSource || repoPath;
    const { repoId } = resolveRepoId(sourceKey);
    latestRepoId = repoId;

    const chunkResult = chunkRepository(repoPath);
    const existing = readManifest(repoId) || {};

    const manifest = {
        repoId,
        repoSource: sourceKey,
        projectName: projectName || existing.projectName || path.basename(repoPath),
        ready: existing.ready || false,
        chunkCount: chunkResult.chunks.length,
        graph: graphData || existing.graph || { nodes: [], links: [] },
        fileSummaries: chunkResult.fileSummaries,
        chunks: chunkResult.chunks.map(c => ({
            id: c.id,
            filePath: c.filePath,
            symbolName: c.symbolName,
            symbolType: c.symbolType,
            startLine: c.startLine,
            endLine: c.endLine,
            imports: c.imports,
            contentHash: c.contentHash,
            code: c.code
        })),
        updatedAt: new Date().toISOString(),
        lastIndexed: existing.lastIndexed || null
    };

    writeManifest(repoId, manifest);

    repoStates.set(repoId, {
        repoId,
        repoSource: sourceKey,
        projectName: manifest.projectName,
        ready: existing.ready || false,
        indexing: false,
        chunkCount: chunkResult.chunks.length,
        skippedUnchanged: 0,
        embeddedCount: 0,
        error: null,
        lastIndexed: existing.lastIndexed || null
    });

    return { repoId, chunkResult, manifest };
}

async function indexPreparedRepo({ repoId, repoSource, projectName, chunkResult, graphData }) {
    latestRepoId = repoId;
    const prevState = repoStates.get(repoId) || {};
    repoStates.set(repoId, {
        ...prevState,
        repoId,
        repoSource: repoSource || prevState.repoSource,
        projectName: projectName || prevState.projectName,
        ready: false,
        indexing: true,
        chunkCount: chunkResult.chunks.length,
        error: null
    });

    try {
        const modelStatus = await checkOllamaModels();
        if (!modelStatus.reachable || !modelStatus.embedModelAvailable) {
            const errMsg = modelStatus.message;
            repoStates.set(repoId, {
                ...repoStates.get(repoId),
                ready: false,
                indexing: false,
                modelAvailable: false,
                error: errMsg
            });
            return { ok: false, repoId, error: errMsg, modelAvailable: false };
        }

        const repoDir = getRepoDir(repoId);
        fs.mkdirSync(repoDir, { recursive: true });
        const index = new LocalIndex(repoDir);

        if (!(await index.isIndexCreated())) {
            await index.createIndex({
                version: 1,
                metadata_config: { indexed: ['filePath', 'symbolType', 'contentHash'] }
            });
        }

        const existingItems = await index.listItems();
        const existingHashById = new Map();
        for (const item of existingItems) {
            if (item?.id) {
                existingHashById.set(item.id, item.metadata?.contentHash || '');
            }
        }

        const desiredIds = new Set(chunkResult.chunks.map(c => c.id));
        const toDelete = [];
        for (const existingId of existingHashById.keys()) {
            if (!desiredIds.has(existingId)) {
                toDelete.push(existingId);
            }
        }

        const toEmbed = chunkResult.chunks.filter(c => existingHashById.get(c.id) !== c.contentHash);
        const skippedUnchanged = chunkResult.chunks.length - toEmbed.length;

        let embeddedItems = [];
        if (toEmbed.length > 0) {
            const vectors = await embedTexts(toEmbed.map(c => c.embeddedText));
            embeddedItems = toEmbed.map((c, idx) => ({
                id: c.id,
                vector: vectors[idx],
                metadata: {
                    id: c.id,
                    filePath: c.filePath,
                    symbolName: c.symbolName,
                    symbolType: c.symbolType,
                    startLine: c.startLine,
                    endLine: c.endLine,
                    imports: (c.imports || []).slice(0, 12).join(', '),
                    contentHash: c.contentHash,
                    code: c.code
                }
            }));
        }

        if (toDelete.length > 0 || embeddedItems.length > 0) {
            await index.beginUpdate();
            try {
                if (toDelete.length > 0) {
                    await index.deleteItems(toDelete);
                }
                for (const item of embeddedItems) {
                    await index.upsertItem(item);
                }
                await index.endUpdate();
            } catch (err) {
                index.cancelUpdate();
                throw err;
            }
        }

        const now = new Date().toISOString();
        const existingManifest = readManifest(repoId) || {};
        writeManifest(repoId, {
            ...existingManifest,
            repoId,
            repoSource: repoSource || existingManifest.repoSource,
            projectName: projectName || existingManifest.projectName,
            ready: true,
            chunkCount: chunkResult.chunks.length,
            graph: graphData || existingManifest.graph || { nodes: [], links: [] },
            fileSummaries: chunkResult.fileSummaries,
            chunks: chunkResult.chunks.map(c => ({
                id: c.id,
                filePath: c.filePath,
                symbolName: c.symbolName,
                symbolType: c.symbolType,
                startLine: c.startLine,
                endLine: c.endLine,
                imports: c.imports,
                contentHash: c.contentHash,
                code: c.code
            })),
            lastIndexed: now,
            updatedAt: now
        });

        repoStates.set(repoId, {
            repoId,
            repoSource: repoSource || existingManifest.repoSource,
            projectName: projectName || existingManifest.projectName,
            ready: true,
            indexing: false,
            chunkCount: chunkResult.chunks.length,
            skippedUnchanged,
            embeddedCount: embeddedItems.length,
            modelAvailable: true,
            error: null,
            lastIndexed: now
        });

        console.log(`🧠 GraphRAG indexed [${repoId}]: ${chunkResult.chunks.length} chunks (${embeddedItems.length} embedded, ${skippedUnchanged} cached, ${toDelete.length} pruned)`);
        return {
            ok: true,
            repoId,
            chunkCount: chunkResult.chunks.length,
            embeddedCount: embeddedItems.length,
            skippedUnchanged
        };
    } catch (err) {
        console.error(`❌ GraphRAG indexing error [${repoId}]:`, err.message);
        repoStates.set(repoId, {
            ...repoStates.get(repoId),
            ready: false,
            indexing: false,
            error: err.message
        });
        return { ok: false, repoId, error: err.message };
    }
}

async function indexRepository(repoPath, options = {}) {
    const prepared = prepareRepoData(repoPath, options);
    return indexPreparedRepo({
        repoId: prepared.repoId,
        repoSource: options.repoSource || repoPath,
        projectName: options.projectName,
        chunkResult: prepared.chunkResult,
        graphData: options.graphData
    });
}

async function getRagStatus(repoIdentifier) {
    let { repoId } = resolveRepoId(repoIdentifier);
    if (!repoId) {
        repoId = findLatestRepoOnDisk();
        if (repoId) latestRepoId = repoId;
    }

    const modelStatus = await checkOllamaModels();
    const state = repoId ? repoStates.get(repoId) : null;
    const manifest = repoId ? readManifest(repoId) : null;

    let indexExists = false;
    let vectorCount = 0;
    if (repoId) {
        const idx = new LocalIndex(getRepoDir(repoId));
        indexExists = await idx.isIndexCreated();
        if (indexExists) {
            try {
                const stats = await idx.getIndexStats();
                vectorCount = stats.items || 0;
            } catch {
                vectorCount = 0;
            }
        }
    }

    const indexing = Boolean(state?.indexing);
    const ready = !indexing && Boolean(
        (state?.ready ?? manifest?.ready) &&
        indexExists &&
        modelStatus.embedModelAvailable
    );
    const chunkCount = state?.chunkCount ?? manifest?.chunkCount ?? vectorCount ?? 0;

    return {
        repoId: repoId || null,
        projectName: state?.projectName || manifest?.projectName || null,
        ready,
        indexing,
        chunkCount,
        modelAvailable: modelStatus.embedModelAvailable,
        chatModelAvailable: modelStatus.chatModelAvailable,
        activeChatModel: modelStatus.activeChatModel,
        ollamaReachable: modelStatus.reachable,
        message: state?.error || modelStatus.message,
        lastIndexed: state?.lastIndexed || manifest?.lastIndexed || null
    };
}

async function loadRepoContext(repoIdentifier) {
    let { repoId } = resolveRepoId(repoIdentifier);
    if (!repoId) {
        repoId = findLatestRepoOnDisk();
        if (repoId) latestRepoId = repoId;
    }
    if (!repoId) return null;

    const manifest = readManifest(repoId);
    const repoDir = getRepoDir(repoId);
    const index = new LocalIndex(repoDir);
    const hasIndex = await index.isIndexCreated();

    return {
        repoId,
        repoDir,
        manifest,
        index: hasIndex ? index : null
    };
}

module.exports = {
    OLLAMA_URL,
    EMBED_MODEL,
    CHAT_MODEL,
    PREFERRED_CHAT_MODELS,
    RAG_ROOT,
    resolveRepoId,
    resolveChatModel,
    pickBestChatModel,
    checkOllamaModels,
    embedTexts,
    prepareRepoData,
    indexPreparedRepo,
    indexRepository,
    getRagStatus,
    loadRepoContext,
    readManifest
};
