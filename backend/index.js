require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');

const { crawlRepository } = require('./crawler');
const { runSecurityScan, generateVulnerabilityFix } = require('./securityScanner');
const { analyzeArchitecture } = require('./architectureAnalyzer');
const { generateGraph } = require('./graph');
const { prepareRepoData, indexPreparedRepo, getRagStatus } = require('./ragIndex');
const { queryRepository, explainNode } = require('./ragService');

const app = express();
app.use(cors());
app.use(express.json());

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/rag/status' || req.originalUrl.startsWith('/api/rag/status'),
    message: { error: 'Too many API requests, please try again later.' }
});

app.use('/api/', apiLimiter);

app.post('/api/audit', async (req, res) => {
    const { repoUrl } = req.body;
    if (!repoUrl) return res.status(400).json({ error: "No URL provided." });

    let repoPath = "";
    let isTempRepo = false;
    try {
        // 1. Clone/Crawl the repository
        console.log(`🔃 Starting clone for: ${repoUrl}`);
        const repoInfo = await crawlRepository(repoUrl);
        repoPath = repoInfo?.path ? path.resolve(repoInfo.path) : '';
        isTempRepo = Boolean(repoInfo?.isTemp);
        
        if (!repoPath || repoPath === "undefined") {
            throw new Error("Failed to generate a valid repository path.");
        }
        console.log(`📂 Working Directory: ${repoPath}`);

        // 2. Build dependency graph & AST chunks first so SAST and GraphRAG share 1-hop context
        console.log("🔍 Analysis started...");

        let graphData = { nodes: [], links: [] };
        try { graphData = await generateGraph(repoPath); } catch (e) { console.error("❌ Graph Error:", e.message); }

        let preparedRag = null;
        try {
            preparedRag = prepareRepoData(repoPath, { repoSource: repoUrl, graphData });
        } catch (e) {
            console.error("⚠️ GraphRAG Prep Error:", e.message);
        }

        let securityResults = { vulnerabilities: [] };
        try {
            securityResults = await runSecurityScan(repoPath, {
                repoId: preparedRag?.repoId,
                graphData
            });
        } catch (e) { console.error("❌ Security Error:", e.message); }
        
        let archResults = { techStack: ["Unknown"], analysis: "Analysis failed", structure: "" };
        try { archResults = await analyzeArchitecture(repoPath); } catch (e) { console.error("❌ Arch Error:", e.message); }

        const projectName = archResults.projectName || path.basename(repoUrl);

        // Kick off vector indexing in the background after llama3 steps complete
        if (preparedRag) {
            indexPreparedRepo({
                repoId: preparedRag.repoId,
                repoSource: repoUrl,
                projectName,
                chunkResult: preparedRag.chunkResult,
                graphData
            }).catch(e => console.error("❌ Background GraphRAG Indexing Error:", e.message));
        }

        console.log("✅ All analyses complete.");
        console.log(`📊 Stats: ${securityResults.vulnerabilities?.length || 0} vulns, ${graphData?.nodes?.length || 0} nodes, ${archResults.structure?.length || 0} chars of architecture.`);

        // 3. Send combined results
        res.json({
            repoId: preparedRag?.repoId || null,
            projectName,
            techStack: archResults.techStack || ["Python", "JavaScript"],
            fileCount: graphData?.nodes?.length || 0,
            vulnerabilities: securityResults.vulnerabilities || [],
            severityCounts: {
                critical: securityResults.vulnerabilities?.filter(v => v.severity === 'CRITICAL').length || 0,
                high: securityResults.vulnerabilities?.filter(v => v.severity === 'HIGH').length || 0,
                medium: securityResults.vulnerabilities?.filter(v => v.severity === 'MEDIUM').length || 0,
                low: securityResults.vulnerabilities?.filter(v => v.severity === 'LOW').length || 0,
            },
            projectSummary: archResults.analysis,
            architecture: archResults.structure,
            graph: graphData,
            lastScanned: new Date().toISOString()
        });

        // 4. Cleanup temp folder after successful audit
        try {
            if (isTempRepo && repoPath && fs.existsSync(repoPath)) {
                console.log(`🧹 Cleaning up temp folder: ${repoPath}`);
                fs.rmSync(repoPath, { recursive: true, force: true });
                console.log("✅ Temp folder cleaned up successfully.");
            }
        } catch (cleanupError) {
            console.warn("⚠️ Failed to cleanup temp folder:", cleanupError.message);
        }

    } catch (error) {
        console.error("❌ Audit Failed:", error.message);
        
        // Cleanup temp folder even on failure
        try {
            if (isTempRepo && repoPath && fs.existsSync(repoPath)) {
                console.log(`🧹 Cleaning up temp folder after failure: ${repoPath}`);
                fs.rmSync(repoPath, { recursive: true, force: true });
                console.log("✅ Temp folder cleaned up after failure.");
            }
        } catch (cleanupError) {
            console.warn("⚠️ Failed to cleanup temp folder after failure:", cleanupError.message);
        }
        
        res.status(500).json({ error: error.message });
    }
});

// ─── GraphRAG Endpoints ──────────────────────────────────────────────────────

app.get('/api/rag/status', async (req, res) => {
    try {
        const repoIdentifier = req.query.repoId || req.query.repoPath || null;
        const status = await getRagStatus(repoIdentifier);
        res.json(status);
    } catch (error) {
        console.error('❌ RAG Status Error:', error.message);
        res.status(500).json({
            ready: false,
            indexing: false,
            chunkCount: 0,
            modelAvailable: false,
            error: error.message
        });
    }
});

app.post('/api/rag/query', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });

    try {
        const { question, repoId, repoPath } = req.body || {};
        const result = await queryRepository({ question, repoId, repoPath, signal: controller.signal });
        if (res.writableEnded) return;
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, canceled: Boolean(result.canceled) });
        }
        return res.json({
            answer: result.answer,
            sources: result.sources,
            graphContext: result.graphContext,
            estimatedTokens: result.estimatedTokens,
            modelUsed: result.modelUsed,
            repoId: result.repoId
        });
    } catch (error) {
        console.error('❌ RAG Query Error:', error.message);
        if (!res.writableEnded) {
            return res.status(500).json({ error: error.message });
        }
    }
});

app.post('/api/rag/node-explain', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });

    try {
        const { nodeId, filePath, repoId, repoPath } = req.body || {};
        const result = await explainNode({ nodeId, filePath, repoId, repoPath, signal: controller.signal });
        if (res.writableEnded) return;
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, canceled: Boolean(result.canceled) });
        }
        return res.json(result);
    } catch (error) {
        console.error('❌ RAG Node Explain Error:', error.message);
        if (!res.writableEnded) {
            return res.status(500).json({ error: error.message });
        }
    }
});

app.post('/api/security/fix', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });

    try {
        const { vulnerability, repoId, repoPath } = req.body || {};
        const result = await generateVulnerabilityFix({
            vulnerability,
            repoId,
            repoPath,
            signal: controller.signal
        });
        if (res.writableEnded) return;
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, canceled: Boolean(result.canceled) });
        }
        return res.json(result);
    } catch (error) {
        console.error('❌ Security Fix Error:', error.message);
        if (!res.writableEnded) {
            return res.status(500).json({ error: error.message });
        }
    }
});

const PORT = 5000;
app.listen(PORT, () => {
    console.log(`🚀 Oracle Backend running on port ${PORT}`);
    console.log(`📡 Ready to audit repositories...`);
});