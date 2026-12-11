const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const babelParser = require('@babel/parser');

const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', 'temp', '.venv', 'venv',
    '__pycache__', '.codegraph-rag', '.next', '.cache', 'coverage', '.idea', '.vscode'
]);

const IGNORED_FILES = new Set([
    'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'composer.lock', 'poetry.lock'
]);

const JS_TS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);
const TEXT_SUPPORTED_EXTS = new Set([
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
    '.py', '.go', '.java',
    '.md', '.markdown', '.json', '.yml', '.yaml', '.txt',
    '.css', '.scss', '.html', '.sql', '.sh', '.env.example', '.toml'
]);

const MAX_FILE_BYTES = 250 * 1024;
const FALLBACK_WINDOW_LINES = 60;
const FALLBACK_OVERLAP_LINES = 10;
const MAX_AST_CHUNK_LINES = 120;
const MAX_AST_CHUNK_CHARS = 4200;

function sha256(text) {
    return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeRelPath(repoRoot, fullPath) {
    return path.relative(repoRoot, fullPath).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSupportedFile(filePath) {
    const base = path.basename(filePath);
    if (IGNORED_FILES.has(base)) return false;
    if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map')) return false;
    const ext = path.extname(base).toLowerCase();
    return TEXT_SUPPORTED_EXTS.has(ext) || base === 'Dockerfile' || base === '.env.example';
}

function walkRepoFiles(repoRoot) {
    const files = [];
    const visit = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name) && !IGNORED_DIRS.has(entry.name.toLowerCase())) {
                    visit(fullPath);
                }
            } else if (entry.isFile() && isSupportedFile(fullPath)) {
                try {
                    const stats = fs.statSync(fullPath);
                    if (stats.size > 0 && stats.size <= MAX_FILE_BYTES) {
                        files.push(fullPath);
                    }
                } catch {
                    // ignore unreadable file
                }
            }
        }
    };
    visit(repoRoot);
    return files;
}

function buildEmbeddedText({ filePath, symbolName, symbolType, imports, code }) {
    const importsList = Array.isArray(imports) && imports.length > 0
        ? imports.slice(0, 12).join(', ')
        : 'none';
    return `File: ${filePath} | Symbol: ${symbolName} (${symbolType}) | Imports: ${importsList}\n\n${code}`;
}

function makeChunk({ filePath, symbolName, symbolType, startLine, endLine, imports, code }) {
    const cleanCode = String(code || '').replace(/\r\n/g, '\n');
    const embeddedText = buildEmbeddedText({
        filePath,
        symbolName,
        symbolType,
        imports,
        code: cleanCode
    });
    return {
        id: sha256(`${filePath}:${symbolName}:${symbolType}:${startLine}-${endLine}`),
        filePath,
        symbolName,
        symbolType,
        startLine,
        endLine,
        imports: imports || [],
        contentHash: sha256(embeddedText),
        code: cleanCode,
        embeddedText
    };
}

function splitLargeUnit({ filePath, symbolName, symbolType, startLine, endLine, imports, lines }) {
    const sliceLines = lines.slice(startLine - 1, endLine);
    const joined = sliceLines.join('\n');
    if (sliceLines.length <= MAX_AST_CHUNK_LINES && joined.length <= MAX_AST_CHUNK_CHARS) {
        return [makeChunk({
            filePath,
            symbolName,
            symbolType,
            startLine,
            endLine,
            imports,
            code: joined
        })];
    }

    const subChunks = [];
    const windowSize = 60;
    const overlap = 10;
    const step = windowSize - overlap;
    let offset = 0;
    let part = 1;
    const totalParts = Math.max(1, Math.ceil((sliceLines.length - overlap) / step));

    while (offset < sliceLines.length) {
        let slice = sliceLines.slice(offset, offset + windowSize);
        // Also ensure character budget for nomic-embed-text (2048 tokens)
        while (slice.length > 10 && slice.join('\n').length > MAX_AST_CHUNK_CHARS) {
            slice = slice.slice(0, Math.floor(slice.length * 0.8));
        }
        const subStart = startLine + offset;
        const subEnd = subStart + slice.length - 1;
        subChunks.push(makeChunk({
            filePath,
            symbolName: totalParts > 1 ? `${symbolName} [part ${part}]` : symbolName,
            symbolType,
            startLine: subStart,
            endLine: subEnd,
            imports,
            code: slice.join('\n')
        }));
        if (offset + slice.length >= sliceLines.length) break;
        offset += Math.max(1, slice.length - overlap);
        part += 1;
    }

    return subChunks;
}

function createLineFallbackChunks(filePath, lines, imports = [], startOffset = 0, endLimit = lines.length) {
    const chunks = [];
    const total = Math.min(endLimit, lines.length);
    if (startOffset >= total) return chunks;

    const step = FALLBACK_WINDOW_LINES - FALLBACK_OVERLAP_LINES;
    let idx = startOffset;

    while (idx < total) {
        let slice = lines.slice(idx, Math.min(idx + FALLBACK_WINDOW_LINES, total));
        while (slice.length > 10 && slice.join('\n').length > MAX_AST_CHUNK_CHARS) {
            slice = slice.slice(0, Math.floor(slice.length * 0.8));
        }
        const startLine = idx + 1;
        const endLine = idx + slice.length;
        const code = slice.join('\n');
        if (code.trim().length > 0) {
            chunks.push(makeChunk({
                filePath,
                symbolName: `lines ${startLine}-${endLine}`,
                symbolType: 'block',
                startLine,
                endLine,
                imports,
                code
            }));
        }
        if (idx + slice.length >= total) break;
        idx += Math.max(1, Math.min(step, slice.length - FALLBACK_OVERLAP_LINES));
    }

    return chunks;
}

function getCalleeName(node) {
    if (!node) return '';
    if (node.type === 'Identifier') return node.name;
    if (node.type === 'MemberExpression') {
        const obj = getCalleeName(node.object);
        const prop = node.property?.name || node.property?.value || '';
        return obj && prop ? `${obj}.${prop}` : (prop || obj);
    }
    return '';
}

function extractJsTsAstChunks(filePath, content) {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    let ast;
    try {
        ast = babelParser.parse(content, {
            sourceType: 'unambiguous',
            errorRecovery: true,
            plugins: [
                'jsx',
                'typescript',
                'decorators-legacy',
                'classProperties',
                'classPrivateProperties',
                'classPrivateMethods',
                'objectRestSpread',
                'optionalChaining',
                'nullishCoalescingOperator',
                'dynamicImport',
                'topLevelAwait'
            ]
        });
    } catch {
        return createLineFallbackChunks(filePath, lines);
    }

    const imports = new Set();
    const units = [];
    const seenKeys = new Set();

    const addUnit = (symbolName, symbolType, startLine, endLine) => {
        if (!startLine || !endLine || endLine < startLine) return;
        const key = `${symbolType}:${symbolName}:${startLine}:${endLine}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        units.push({ symbolName, symbolType, startLine, endLine });
    };

    const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'use', 'all']);

    function walkNode(node, parentClassName = null) {
        if (!node || typeof node !== 'object') return;

        if (node.type === 'ImportDeclaration' && node.source?.value) {
            imports.add(node.source.value);
        }

        if (
            node.type === 'CallExpression' &&
            node.callee?.type === 'Identifier' &&
            node.callee.name === 'require' &&
            node.arguments?.[0]?.type === 'StringLiteral'
        ) {
            imports.add(node.arguments[0].value);
        }

        // Route handler detection: app.get('/path', ...), router.post('/path', ...)
        if (
            node.type === 'CallExpression' &&
            node.callee?.type === 'MemberExpression' &&
            node.callee.property?.type === 'Identifier' &&
            HTTP_METHODS.has(node.callee.property.name.toLowerCase()) &&
            node.arguments?.[0]?.type === 'StringLiteral'
        ) {
            const receiver = getCalleeName(node.callee.object);
            const method = node.callee.property.name.toUpperCase();
            const routePath = node.arguments[0].value;
            if (/(app|router|server|api|route)/i.test(receiver) || routePath.startsWith('/')) {
                addUnit(
                    `${method} ${routePath}`,
                    'route',
                    node.loc?.start?.line,
                    node.loc?.end?.line
                );
            }
        }

        if (node.type === 'FunctionDeclaration' && node.loc) {
            const name = node.id?.name || 'anonymous';
            addUnit(name, 'function', node.loc.start.line, node.loc.end.line);
            return;
        }

        if (node.type === 'ClassDeclaration' && node.loc) {
            const className = node.id?.name || 'AnonymousClass';
            const classSpan = node.loc.end.line - node.loc.start.line + 1;
            const methods = (node.body?.body || []).filter(
                m => (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') && m.loc
            );

            if (methods.length === 0 || classSpan <= 70) {
                addUnit(className, 'class', node.loc.start.line, node.loc.end.line);
            } else {
                const firstMethodStart = Math.min(...methods.map(m => m.loc.start.line));
                if (firstMethodStart > node.loc.start.line) {
                    addUnit(`${className} (definition)`, 'class', node.loc.start.line, firstMethodStart - 1);
                }
            }

            for (const m of methods) {
                const mName = m.key?.name || m.key?.id?.name || m.key?.value || 'method';
                addUnit(`${className}.${mName}`, 'method', m.loc.start.line, m.loc.end.line);
            }
            return;
        }

        if (node.type === 'VariableDeclaration' && node.loc) {
            for (const decl of node.declarations || []) {
                const name = decl.id?.name;
                let init = decl.init;
                // Unwrap React.memo(...) / React.forwardRef(...) / useCallback(...)
                if (
                    init?.type === 'CallExpression' &&
                    init.arguments?.[0] &&
                    (init.arguments[0].type === 'ArrowFunctionExpression' || init.arguments[0].type === 'FunctionExpression')
                ) {
                    init = init.arguments[0];
                }
                if (name && init && (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')) {
                    addUnit(name, 'function', node.loc.start.line, node.loc.end.line);
                }
            }
        }

        if (node.type === 'ExportDefaultDeclaration' && node.loc) {
            const decl = node.declaration;
            if (decl?.type === 'FunctionDeclaration') {
                addUnit(decl.id?.name || 'default', 'function', node.loc.start.line, node.loc.end.line);
                return;
            }
            if (decl?.type === 'ClassDeclaration') {
                walkNode(decl, parentClassName);
                return;
            }
            if (decl?.type === 'ArrowFunctionExpression' || decl?.type === 'FunctionExpression') {
                addUnit('default', 'function', node.loc.start.line, node.loc.end.line);
                return;
            }
        }

        if (node.type === 'ExportNamedDeclaration' && node.declaration) {
            walkNode(node.declaration, parentClassName);
            return;
        }

        // Recurse into program body or expression statements (like top-level app.post(...) calls)
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments') continue;
            const val = node[key];
            if (Array.isArray(val)) {
                for (const item of val) {
                    if (item && typeof item.type === 'string') walkNode(item, parentClassName);
                }
            } else if (val && typeof val.type === 'string') {
                walkNode(val, parentClassName);
            }
        }
    }

    walkNode(ast.program);

    const importList = [...imports];
    if (units.length === 0) {
        return createLineFallbackChunks(filePath, lines, importList);
    }

    // Sort units by startLine and build chunks
    units.sort((a, b) => a.startLine - b.startLine);
    const chunks = [];
    for (const u of units) {
        chunks.push(...splitLargeUnit({
            filePath,
            symbolName: u.symbolName,
            symbolType: u.symbolType,
            startLine: u.startLine,
            endLine: u.endLine,
            imports: importList,
            lines
        }));
    }

    return chunks;
}

function extractPythonChunks(filePath, content) {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const imports = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('import ') || trimmed.startsWith('from ')) {
            imports.push(trimmed);
        }
    }

    const units = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        const indent = line.search(/\S/);

        // Collect decorators immediately preceding def/class
        if (trimmed.startsWith('@')) {
            let j = i;
            const decorators = [];
            while (j < lines.length && lines[j].trim().startsWith('@')) {
                decorators.push(lines[j].trim());
                j += 1;
            }
            if (j < lines.length && /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.test(lines[j])) {
                const match = lines[j].match(/^\s*(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
                const declIndent = lines[j].search(/\S/);
                const kind = match[1];
                const name = match[2];
                const isRoute = decorators.some(d => /\.(route|get|post|put|delete|patch)\s*\(/i.test(d));
                let end = j;
                for (let k = j + 1; k < lines.length; k += 1) {
                    const kTrim = lines[k].trim();
                    if (!kTrim || kTrim.startsWith('#')) continue;
                    const kIndent = lines[k].search(/\S/);
                    if (kIndent <= declIndent) break;
                    end = k;
                }
                units.push({
                    symbolName: name,
                    symbolType: isRoute ? 'route' : (kind === 'class' ? 'class' : (declIndent > 0 ? 'method' : 'function')),
                    startLine: i + 1,
                    endLine: end + 1
                });
                i = end + 1;
                continue;
            }
        }

        const match = line.match(/^\s*(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (match && indent >= 0) {
            const kind = match[1];
            const name = match[2];
            let end = i;
            for (let k = i + 1; k < lines.length; k += 1) {
                const kTrim = lines[k].trim();
                if (!kTrim || kTrim.startsWith('#')) continue;
                const kIndent = lines[k].search(/\S/);
                if (kIndent <= indent) break;
                end = k;
            }
            units.push({
                symbolName: name,
                symbolType: kind === 'class' ? 'class' : (indent > 0 ? 'method' : 'function'),
                startLine: i + 1,
                endLine: end + 1
            });
            i = end + 1;
            continue;
        }
        i += 1;
    }

    if (units.length === 0) {
        return createLineFallbackChunks(filePath, lines, imports);
    }

    const chunks = [];
    for (const u of units) {
        chunks.push(...splitLargeUnit({
            filePath,
            symbolName: u.symbolName,
            symbolType: u.symbolType,
            startLine: u.startLine,
            endLine: u.endLine,
            imports,
            lines
        }));
    }
    return chunks;
}

function findBraceEnd(lines, startIdx) {
    let depth = 0;
    let opened = false;
    for (let i = startIdx; i < lines.length; i += 1) {
        const line = lines[i];
        for (let c = 0; c < line.length; c += 1) {
            if (line[c] === '{') {
                depth += 1;
                opened = true;
            } else if (line[c] === '}') {
                depth -= 1;
                if (opened && depth <= 0) {
                    return i;
                }
            }
        }
    }
    return Math.min(lines.length - 1, startIdx + 59);
}

function extractBraceLangChunks(filePath, content, ext) {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const imports = [];
    for (const line of lines) {
        const t = line.trim();
        if (t.startsWith('import ') || t.startsWith('"') && ext === '.go') {
            imports.push(t.replace(/["();]/g, '').trim());
        }
    }

    const units = [];
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (ext === '.go') {
            const funcMatch = line.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
            const typeMatch = line.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/);
            if (funcMatch) {
                const end = findBraceEnd(lines, i);
                units.push({ symbolName: funcMatch[1], symbolType: 'function', startLine: i + 1, endLine: end + 1 });
                i = end;
            } else if (typeMatch) {
                const end = findBraceEnd(lines, i);
                units.push({ symbolName: typeMatch[1], symbolType: 'class', startLine: i + 1, endLine: end + 1 });
                i = end;
            }
        } else if (ext === '.java') {
            const classMatch = line.match(/\b(class|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/);
            const methodMatch = line.match(/^\s*(?:public|private|protected|static|\s)+[\w<>\[\]]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:throws\s+[\w,\s]+)?\{/);
            if (classMatch && !line.trim().startsWith('//')) {
                const end = findBraceEnd(lines, i);
                units.push({ symbolName: classMatch[2], symbolType: 'class', startLine: i + 1, endLine: end + 1 });
            } else if (methodMatch && !line.trim().startsWith('//')) {
                const end = findBraceEnd(lines, i);
                units.push({ symbolName: methodMatch[1], symbolType: 'method', startLine: i + 1, endLine: end + 1 });
                i = end;
            }
        }
    }

    if (units.length === 0) {
        return createLineFallbackChunks(filePath, lines, imports);
    }

    const chunks = [];
    for (const u of units) {
        chunks.push(...splitLargeUnit({
            filePath,
            symbolName: u.symbolName,
            symbolType: u.symbolType,
            startLine: u.startLine,
            endLine: u.endLine,
            imports,
            lines
        }));
    }
    return chunks;
}

function chunkFile(repoRoot, fullPath) {
    const filePath = normalizeRelPath(repoRoot, fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    let content;
    try {
        content = fs.readFileSync(fullPath, 'utf8');
    } catch {
        return [];
    }
    if (!content || !content.trim()) return [];

    if (JS_TS_EXTS.has(ext)) {
        return extractJsTsAstChunks(filePath, content);
    }
    if (ext === '.py') {
        return extractPythonChunks(filePath, content);
    }
    if (ext === '.go' || ext === '.java') {
        return extractBraceLangChunks(filePath, content, ext);
    }

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    return createLineFallbackChunks(filePath, lines);
}

function buildFileSummary(filePath, chunks) {
    if (!chunks || chunks.length === 0) return '';
    const imports = [...new Set(chunks.flatMap(c => c.imports || []))].slice(0, 10);
    const symbols = chunks.slice(0, 12).map(c => {
        const firstLine = (c.code || '').split('\n').find(l => l.trim().length > 0) || '';
        const sig = firstLine.trim().slice(0, 110);
        return `- ${c.symbolName} (${c.symbolType}, L${c.startLine}-${c.endLine}): ${sig}`;
    });
    return [
        `File: ${filePath}`,
        `Imports: ${imports.length ? imports.join(', ') : 'none'}`,
        `Symbols:\n${symbols.join('\n')}`
    ].join('\n');
}

function chunkRepository(repoPath) {
    const repoRoot = path.resolve(String(repoPath));
    const files = walkRepoFiles(repoRoot);
    const allChunks = [];
    const fileSummaries = {};

    for (const fullPath of files) {
        const fileChunks = chunkFile(repoRoot, fullPath);
        if (fileChunks.length > 0) {
            allChunks.push(...fileChunks);
            const relPath = fileChunks[0].filePath;
            fileSummaries[relPath] = buildFileSummary(relPath, fileChunks);
        }
    }

    return {
        repoRoot,
        fileCount: files.length,
        chunks: allChunks,
        fileSummaries
    };
}

module.exports = {
    chunkRepository,
    chunkFile,
    buildFileSummary,
    sha256,
    normalizeRelPath
};
