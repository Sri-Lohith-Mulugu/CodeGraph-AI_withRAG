# ⚡ CodeGraph AI (GraphRAG Edition)
### *AST-Aware GraphRAG & Repository Audit Platform*

CodeGraph AI is a full-stack repository intelligence platform that combines **static analysis, dependency-graph reasoning and Retrieval-Augmented Generation (RAG)** to give deep, grounded insight into any codebase. Paste a GitHub URL and get an AI executive summary, a SAST security audit, an architecture map, an interactive dependency graph — and a **chat interface that answers architectural questions with clickable file/line citations**.

The entire system runs **100% locally — zero paid APIs and zero external databases.** No MongoDB, no separate Python server. Everything runs on **Node.js/Express, React/Vite, Tree-sitter, Vectra and local Ollama**.

---

## 🖥️ Demo

### 📋 Summary — AI-Generated Technical Executive Summary
![Summary Tab](https://github.com/Sri-Lohith-Mulugu/CodeGraph-AI/blob/main/screenshots/summary.png?raw=true)

### 🔒 Security — Vulnerability Assessment with Severity Ratings
![Security Tab](https://github.com/Sri-Lohith-Mulugu/CodeGraph-AI/blob/main/screenshots/security.png?raw=true)

### 🏗️ Architecture — Full Architectural Analysis & Data Flow
![Architecture Tab](https://github.com/Sri-Lohith-Mulugu/CodeGraph-AI/blob/main/screenshots/architecture.png?raw=true)

### 🕸️ File Graph — Interactive Dependency Topology
![File Graph Tab](https://github.com/Sri-Lohith-Mulugu/CodeGraph-AI/blob/main/screenshots/filegraph.png?raw=true)

---

## 🚀 Key Features

### 🧬 AST-Aware GraphRAG Pipeline — Chat with Any Codebase
Ask questions like *"How does authentication flow through this app?"* and get answers grounded in the actual code, with clickable `[filePath:startLine-endLine]` citations.

- **Semantic AST Chunking** (`backend/ragChunker.js`) — Uses **Tree-sitter** to extract complete syntactic units (functions, methods, classes, Express routes) instead of naive text slicing. Each chunk carries metadata: `filePath`, `symbolName`, `symbolType`, `startLine`, `endLine`, `imports`. Config and Markdown files fall back to line-overlapping chunks.
- **Local Vector Store + SHA-256 Incremental Caching** (`backend/ragIndex.js`) — Chunks are embedded via Ollama (`nomic-embed-text`) into a pure-JS, file-backed **Vectra** index stored at `backend/.codegraph-rag/<repoId>/`. File contents are hashed with SHA-256 so repeat scans skip unchanged files (**~58s initial index → ~150ms cache hit**).
- **Hybrid Vector + 1-Hop Graph Retrieval** (`backend/ragRetriever.js`) — Retrieves the **top 4 semantic AST matches** by cosine similarity, then expands **1-hop upstream callers** and **1-hop downstream dependencies** using the dependency graph from `graph.js`, all within a **~3,500-token context budget** for fast local inference.
- **Grounded Generation with Citations** (`backend/ragService.js`) — Local Ollama generation using `qwen2.5-coder:3b` (preferred for fast CPU inference), with automatic fallback to `llama3.2:3b` or `llama3:latest`. Answers include clickable citations, and in-flight requests can be cancelled via `AbortController`.

### 💥 Interactive Node Impact & Blast-Radius Analysis
- Click any node in the force-directed dependency graph (`NodeImpactPanel.jsx` → `POST /api/rag/node-explain`)
- Triggers a targeted GraphRAG explanation of the file's **architectural role, upstream callers, downstream dependencies and breaking-change blast radius**

### 🛠️ Context-Aware On-Demand SAST Remediation
- Click **"Generate AI Fix"** on a vulnerability (`securityScanner.js` → `POST /api/security/fix`)
- Retrieves the flagged symbol **plus its 1-hop callers/callees**, so Ollama generates fixes that **preserve existing function signatures**
- **Hardened SAST engine:**
  - Excludes rule definitions from self-scanning
  - Restricts Python/ML rules (`torch.load`, tensor shape checks) to `.py` / `.ipynb` files
  - Ignores comment-only lines
  - API protection via `express-rate-limit`

### 📋 Summary Tab
- AI-generated **Technical Executive Summary** across 4 dimensions of insight
- Core Objective analysis — "The Why"
- Architectural Stack breakdown — "The How"
- Data Flow & Request Lifecycle mapping
- Results & Impact assessment
- Downloadable PDF report

### 🔒 Security Tab — SAST Engine
- Automated vulnerability detection with **HIGH / MEDIUM / CRITICAL** severity ratings
- Detects: `eval()` usage, unsafe model deserialization, debug mode exposure, GPU memory leaks, tensor shape issues
- Specific **FIX recommendations** per vulnerability, plus on-demand context-aware AI fixes
- File-level attribution — knows exactly which file contains each issue

### 🏗️ Architecture Tab
- Full **Architectural Analysis** with visual tier diagram
- Maps: Server Tier, Client Tier, Network Layer, Data Persistence Tier, Response & Output Tier
- Shows HTTP request lifecycle, JSON serialization flow and cache strategy
- Identifies separation of concerns and modular service boundaries

### 🕸️ File Graph Tab
- **Interactive Dependency Topology** — drag nodes to explore, click nodes for impact analysis
- Color-coded by language: React/JSX, JavaScript, Python, TypeScript
- Identifies high-complexity files and circular dependencies

### ⚡ UI Performance Optimizations
- Memoized React state (`React.memo`, `useMemo`)
- Force-graph physics cooldown settings (`cooldownTicks`, `d3AlphaDecay`)
- Result: typing in the Repo Chat Drawer (`RepoChatDrawer.jsx`) never re-renders or shakes the dependency graph

---

## 🛠️ Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React.js, Tailwind CSS, Vite, Force-Directed Graph Visualization |
| Backend | Node.js, Express.js, `express-rate-limit` |
| Code Parsing & Analysis | Tree-sitter AST Parser, Custom SAST Rule Engine |
| GraphRAG & Vector Store | Vectra (local file-backed vector index), SHA-256 Incremental Cache, 1-Hop Dependency Graph Expansion |
| Local AI Inference | Ollama (`nomic-embed-text` for embeddings, `qwen2.5-coder:3b` / `llama3` for generation) |

---

## 🧠 AI & Analysis Pipeline

```
User submits GitHub repo URL
        ↓
Node.js backend crawls repository structure
        ↓
Tree-sitter parses files → semantic AST chunks (functions, classes, routes)
        ↓
SHA-256 check → only changed files are embedded (Ollama nomic-embed-text)
        ↓
Chunks stored in local Vectra index (backend/.codegraph-rag/<repoId>/)
        ↓
Security scan + architecture mapping + dependency graph built
        ↓
Ollama generates AI-powered executive summary
        ↓
React frontend renders interactive dashboard + Repo Chat Drawer
```

### 💬 GraphRAG Query Flow

```
User question (or clicked graph node / flagged vulnerability)
        ↓
Embed query → top 4 AST chunks via cosine similarity (Vectra)
        ↓
Expand 1-hop upstream callers + 1-hop downstream dependencies (graph.js)
        ↓
Trim to ~3,500-token context budget
        ↓
Local Ollama (qwen2.5-coder:3b → llama3.2:3b → llama3:latest fallback)
        ↓
Grounded answer with [filePath:startLine-endLine] citations
```

---

## 📁 Project Structure

```
CodeGraph-AI_withRAG/
│
├── start.bat                    # One-click startup script (Windows)
│
├── backend/                     # Node.js + Express backend
│   ├── index.js                 # Server entry point & API routes
│   ├── crawler.js               # Repository file system crawler
│   ├── architectureAnalyzer.js  # Architecture tier mapping
│   ├── graph.js                 # Dependency graph builder
│   ├── securityScanner.js       # SAST detection + context-aware AI fixes
│   ├── securityRules.js         # Security rule definitions
│   ├── ragChunker.js            # Tree-sitter semantic AST chunking
│   ├── ragIndex.js              # Vectra index + SHA-256 incremental cache
│   ├── ragRetriever.js          # Hybrid vector + 1-hop graph retrieval
│   ├── ragService.js            # Grounded generation with citations (Ollama)
│   └── package.json
│
├── frontend/                    # React.js + Tailwind CSS frontend
│   ├── src/
│   │   ├── App.jsx              # Main dashboard component
│   │   ├── components/
│   │   │   ├── DependencyGraph.jsx  # Interactive force-directed file graph
│   │   │   ├── RepoChatDrawer.jsx   # Chat with the codebase (GraphRAG)
│   │   │   └── NodeImpactPanel.jsx  # Node impact & blast-radius panel
│   │   └── index.css
│   ├── public/
│   └── package.json
│
├── screenshots/                 # Demo output screenshots
│   ├── summary.png
│   ├── security.png
│   ├── architecture.png
│   └── filegraph.png
│
└── .gitignore
```

---

## ⚙️ Installation & Setup

### Prerequisites
- Windows
- Node.js v18+ (includes npm)
- Ollama installed from [ollama.com](https://ollama.com)

> No MongoDB, Python or paid API keys required.

### 1. Clone the repository

```bash
git clone https://github.com/Sri-Lohith-Mulugu/CodeGraph-AI_withRAG.git
cd CodeGraph-AI_withRAG
```

### 2. Run the startup file

After cloning the repository, double-click **`start.bat`** in the project root.

Alternatively, run it from Command Prompt:

```bat
start.bat
```

The startup file automatically:
- Starts the Ollama service.
- Downloads the required Ollama models (`nomic-embed-text` and `qwen2.5-coder:3b`).
- Installs backend and frontend npm dependencies.
- Starts the backend and frontend development servers.
- Opens the application in your default browser.

Open the application at:

**http://localhost:5173**

> **First launch:** Model downloads and dependency installation may take some time. Keep the terminal windows open while using the application.

---

## 🔌 How to Use

1. Open the app in your browser
2. Paste any **GitHub repository URL** in the input field
3. Click **"Run Audit"**
4. Navigate through the tabs:
   - **Summary** — AI executive analysis
   - **Security** — vulnerability findings with fixes (click **Generate AI Fix** for context-aware remediation)
   - **Architecture** — system design diagram
   - **File Graph** — interactive dependency map (click a node for blast-radius analysis)
5. Open the **Repo Chat Drawer** to ask questions about the codebase and follow the `[filePath:startLine-endLine]` citations
6. Download the **JSON Report** for detailed findings

---

## ⚡ Performance Optimization

The primary technical challenge was making deep repository intelligence fast enough to run on a laptop CPU with small local models. This was solved through:

- **Optimized directory traversal** — skips non-essential directories (`node_modules`, `.git`, `dist`)
- **SHA-256 incremental indexing** — unchanged files are never re-embedded (~58s initial index → ~150ms cache hit)
- **Tight context budgeting** — top 4 AST matches + 1-hop graph neighbors, capped at ~3,500 tokens
- **Small, fast local models** — `qwen2.5-coder:3b` with automatic fallback to other installed models
- **Request cancellation** — `AbortController` cancels stale chat requests
- **Render isolation** — `React.memo`, `useMemo` and force-graph `cooldownTicks` / `d3AlphaDecay` keep the graph stable while the user types

---

## 🌍 Real-World Applications

- 💬 **Codebase Q&A** — ask architectural questions and get cited, grounded answers
- 🔍 **Code Review Automation** — AI-powered pre-review analysis
- 🔒 **Security Auditing** — catch vulnerabilities before production, with signature-preserving fixes
- 💥 **Change Impact Analysis** — see the blast radius before modifying a file
- 🏗️ **Architecture Documentation** — auto-generate system diagrams
- 📊 **Technical Debt Assessment** — measure codebase health over time
- 🧠 **Onboarding Tool** — help new developers understand unfamiliar codebases instantly

---

## 🧠 What I Learned

- Building an end-to-end **GraphRAG** system: AST chunking, embeddings, vector search and graph-based context expansion
- Using **Tree-sitter** to chunk code by semantic units instead of arbitrary text windows
- Designing a local, file-backed vector store with **Vectra** and SHA-256 incremental caching
- Combining vector similarity with dependency-graph traversal for richer, more accurate retrieval
- Running private, offline LLM inference with **Ollama**, including model fallback and request cancellation
- Implementing SAST (Static Analysis Security Testing) rules from scratch and reducing false positives
- Building interactive physics-based dependency graph visualizations and keeping them performant with React memoization

---

## 📄 License

This project is for educational and personal use.
