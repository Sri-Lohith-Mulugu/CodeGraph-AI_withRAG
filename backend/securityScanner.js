const axios = require('axios');
const fs = require('fs');
const path = require('path');
const securityRules = require('./securityRules');
const { getVulnerabilityGraphContext, getGraphNeighbors } = require('./ragRetriever');
const { OLLAMA_URL, resolveChatModel } = require('./ragIndex');

const RULE_DEFINITION_FILENAMES = new Set([
    'securityrules.js',
    'securityrules.ts',
    'securityrules.py'
]);

const SCANNABLE_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.py', '.ipynb', '.html']);

function isRuleDefinitionFile(filePath) {
    const base = path.basename(filePath).toLowerCase();
    return RULE_DEFINITION_FILENAMES.has(base) || base.endsWith('.rules.js') || base.endsWith('.rules.ts');
}

function readScannableContent(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (path.extname(filePath).toLowerCase() !== '.ipynb') {
        return raw;
    }
    try {
        const nb = JSON.parse(raw);
        if (Array.isArray(nb.cells)) {
            return nb.cells
                .filter(c => c.cell_type === 'code')
                .map(c => (Array.isArray(c.source) ? c.source.join('') : String(c.source || '')))
                .join('\n');
        }
    } catch {
        // Fallback to raw content if notebook JSON is malformed
    }
    return raw;
}

function dedupeVulnerabilities(vulnerabilities) {
    const seen = new Set();
    return vulnerabilities.filter(vuln => {
        const key = vuln.ruleId
            ? `${vuln.ruleId}|${vuln.file || ''}`
            : `${vuln.severity}|${vuln.title}|${vuln.file || ''}|${vuln.category || ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function consolidateVulnerabilities(vulnerabilities) {
    const grouped = new Map();
    vulnerabilities.forEach(vuln => {
        const key = vuln.ruleId ? vuln.ruleId : `${vuln.severity}|${vuln.title}`;
        if (!grouped.has(key)) {
            grouped.set(key, {
                ...vuln,
                occurrences: 1,
                files: vuln.file ? [vuln.file] : []
            });
        } else {
            const existing = grouped.get(key);
            existing.occurrences += 1;
            if (vuln.file && !existing.files.includes(vuln.file)) {
                existing.files.push(vuln.file);
            }
        }
    });

    return Array.from(grouped.values()).map(item => {
        if (item.files.length > 1) {
            item.file = item.files[0];
            item.summary = `${item.title} (${item.occurrences} occurrences across ${item.files.length} files)`;
        }
        return item;
    });
}

function filterTopVulnerabilities(vulnerabilities, maxResults = 8) {
    const ranked = consolidateVulnerabilities(dedupeVulnerabilities(vulnerabilities));
    const buckets = {
        CRITICAL: [],
        HIGH: [],
        MEDIUM: [],
        LOW: []
    };

    ranked.forEach(vuln => {
        const severity = (vuln.severity || 'LOW').toUpperCase();
        if (!buckets[severity]) buckets.LOW.push(vuln);
        else buckets[severity].push(vuln);
    });

    Object.values(buckets).forEach(bucket => {
        bucket.sort((a, b) => (b.occurrences || 0) - (a.occurrences || 0));
    });

    const selected = [
        ...buckets.CRITICAL.slice(0, 5),
        ...buckets.HIGH.slice(0, 5),
        ...buckets.MEDIUM.slice(0, 3),
        ...buckets.LOW.slice(0, 1)
    ];

    return selected.slice(0, maxResults);
}

function attachStaticGraphImpact(vulnerabilities, graphData) {
    if (!graphData || !Array.isArray(vulnerabilities)) return vulnerabilities;
    return vulnerabilities.map(v => {
        if (!v?.file || v.file === 'N/A') return v;
        const { upstreamCallers, downstreamDeps } = getGraphNeighbors(graphData, v.file);
        return {
            ...v,
            graphImpact: {
                upstreamCallers: upstreamCallers || [],
                downstreamDeps: downstreamDeps || []
            }
        };
    });
}

async function generateVulnerabilityFix({ vulnerability, repoId, repoPath, graphData, signal } = {}) {
    if (!vulnerability || !vulnerability.title) {
        return { ok: false, status: 400, error: 'Vulnerability payload is required.' };
    }

    const filePath = vulnerability.file && vulnerability.file !== 'N/A' ? vulnerability.file : '';
    const graphCtx = filePath
        ? await getVulnerabilityGraphContext({
            repoId,
            repoPath,
            filePath,
            graphData,
            maxTokens: 1500
        })
        : null;

    const upstreamCallers = graphCtx?.upstreamCallers || vulnerability.graphImpact?.upstreamCallers || [];
    const downstreamDeps = graphCtx?.downstreamDeps || vulnerability.graphImpact?.downstreamDeps || [];
    const contextText = graphCtx?.contextText || `(No AST/graph context found for ${filePath || 'vulnerability'})`;

    const modelUsed = await resolveChatModel();
    const prompt = `You are a senior application security engineer generating a minimal, signature-safe remediation fix.

VULNERABILITY:
- Rule ID: ${vulnerability.ruleId || 'CUSTOM'}
- Title: ${vulnerability.title}
- Severity: ${vulnerability.severity || 'MEDIUM'}
- File: ${filePath || 'N/A'}
- Baseline Recommendation: ${vulnerability.recommendation || 'Sanitize and harden affected code.'}

AST CODE & 1-HOP DEPENDENCY CONTEXT:
${contextText}

Provide a concise, actionable remediation fix (3-5 sentences, optionally with a short code snippet) tailored to ${filePath || 'this code'}. Explicitly preserve existing exported function signatures and imports used by 1-hop upstream callers (${upstreamCallers.join(', ') || 'none'}).`;

    try {
        const response = await axios.post(`${OLLAMA_URL}/api/generate`, {
            model: modelUsed,
            prompt,
            stream: false,
            options: {
                temperature: 0.1,
                num_ctx: 4096,
                num_predict: 380
            }
        }, { timeout: 300000, signal });

        const fix = String(response.data?.response || '').trim();
        if (!fix) {
            return { ok: false, status: 502, error: 'Empty remediation returned by Ollama.' };
        }

        return {
            ok: true,
            fix,
            modelUsed,
            graphImpact: {
                upstreamCallers,
                downstreamDeps
            },
            contextTokens: graphCtx?.estimatedTokens || 0
        };
    } catch (err) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED' || signal?.aborted) {
            return { ok: false, status: 499, canceled: true, error: 'Fix generation cancelled.' };
        }
        return {
            ok: false,
            status: 502,
            error: `Failed to generate AI fix with '${modelUsed}': ${err.message}`
        };
    }
}

async function runSecurityScan(repoPath, options = {}) {
    const vulnerabilities = [];
    try {
        const cleanPath = String(repoPath);

        // 1. Fast, deterministic rule-based SAST scan
        const filesToScan = [];
        const getAllFiles = (dir) => {
            const files = fs.readdirSync(dir);
            files.forEach(file => {
                const p = path.join(dir, file);
                if (fs.statSync(p).isDirectory()) {
                    if (!['node_modules', '.git', 'dist', 'build', 'temp', '.venv', 'venv', '.codegraph-rag'].includes(file)) {
                        getAllFiles(p);
                    }
                } else if (SCANNABLE_EXTENSIONS.has(path.extname(p).toLowerCase()) && !isRuleDefinitionFile(p)) {
                    filesToScan.push(p);
                }
            });
        };

        getAllFiles(cleanPath);

        const scannedFiles = filesToScan.slice(0, 40).map(filePath => {
            try {
                const ext = path.extname(filePath).toLowerCase();
                const rawContent = readScannableContent(filePath);
                // Strip comment-only lines so docstrings/comments (e.g. "// app.get(...)") don't trigger SAST regexes
                const content = rawContent
                    .split('\n')
                    .filter(line => {
                        const t = line.trim();
                        return !(t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || t.startsWith('/*'));
                    })
                    .join('\n');
                return { filePath, ext, content };
            } catch {
                return null;
            }
        }).filter(Boolean);

        const repoHasRateLimiting = scannedFiles.some(f =>
            /express-rate-limit|\brateLimit\s*\(|\bslowDown\s*\(|\brateLimiter\b/i.test(f.content)
        );

        scannedFiles.forEach(({ filePath, ext, content }) => {
            securityRules.forEach(rule => {
                if (Array.isArray(rule.extensions) && !rule.extensions.includes(ext)) {
                    return;
                }
                if (rule.id === 'NO_RATE_LIMITING' && repoHasRateLimiting) {
                    return;
                }
                if (rule.pattern.global) {
                    rule.pattern.lastIndex = 0;
                }
                if (rule.pattern.test(content)) {
                    vulnerabilities.push({
                        ruleId: rule.id,
                        severity: rule.severity,
                        title: rule.description,
                        file: path.relative(cleanPath, filePath).replace(/\\/g, '/'),
                        recommendation: rule.fix,
                        category: rule.category
                    });
                }
            });
        });

        // Optional legacy AI scan only when explicitly requested so /api/audit remains fast and non-blocking
        if (options.includeAiScan === true) {
            let context = 'Analyze these files for complex architectural and ML security risks:\n';
            const priorityFiles = ['package.json', 'requirements.txt', 'server.js', 'app.js', 'index.js', 'auth.js', 'app.py', 'main.py', 'model.py'];
            priorityFiles.forEach(f => {
                const p = path.join(cleanPath, f);
                if (fs.existsSync(p)) {
                    try {
                        context += `\n--- ${f} ---\n${fs.readFileSync(p, 'utf8').substring(0, 1500)}`;
                    } catch { }
                }
            });

            try {
                const chatModel = await resolveChatModel();
                const response = await axios.post(`${OLLAMA_URL}/api/generate`, {
                    model: chatModel,
                    prompt: `${context}\n\nAct as a security architect. Identify 3-5 logical, architectural, or ML-specific security vulnerabilities (model loading, tensor operations, input validation, ML data pipeline security). Return ONLY JSON: {"vulnerabilities": [{"severity": "HIGH|MEDIUM|LOW", "title": "...", "file": "...", "recommendation": "...", "category": "..."}]}`,
                    stream: false,
                    format: 'json'
                }, { timeout: 25000 });

                const responseText = response.data.response;
                const jsonMatch = responseText.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                    const aiVulns = JSON.parse(jsonMatch[0]).vulnerabilities || [];
                    vulnerabilities.push(...aiVulns);
                }
            } catch (aiErr) {
                console.warn('AI scan skipped:', aiErr.message);
            }
        }

        const topVulns = filterTopVulnerabilities(vulnerabilities);
        return { vulnerabilities: attachStaticGraphImpact(topVulns, options.graphData) };
    } catch (err) {
        console.error('Scanner Error:', err.message);
        const finalVulns = filterTopVulnerabilities(vulnerabilities);
        return {
            vulnerabilities: finalVulns.length > 0
                ? attachStaticGraphImpact(finalVulns, options.graphData)
                : [{ severity: 'LOW', title: 'Basic Scan Completed', file: 'N/A', recommendation: 'Run with Ollama for AI-powered security analysis.' }]
        };
    }
}

module.exports = {
    runSecurityScan,
    generateVulnerabilityFix
};
