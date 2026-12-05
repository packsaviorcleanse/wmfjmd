> 📊 **free trading signals — daily picks** · [daily picks](https://194-242-56-10.sslip.io/m/gh)

<div align="center">

<img src="docs/assets/alphaloom-logo-primary.png" alt="AlphaLoom" width="292">

<p>
  <strong>English</strong>
  ·
  <a href="README.zh-CN.md">中文</a>
</p>

# AlphaLoom

### The graph is the agent.

**Design the blueprint. Compile the risk contract. Run paper-live. Replay the evidence.**

[![CI](https://github.com/ZhaoSH980/alphaloom/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhaoSH980/alphaloom/actions/workflows/ci.yml)
![Public Beta](https://img.shields.io/badge/Public_Beta-v0.2.1-2563eb?style=flat-square)
![37 node types](https://img.shields.io/badge/nodes-37-f59e0b?style=flat-square)
![Paper-live only](https://img.shields.io/badge/execution-paper--live_only-0f766e?style=flat-square)
![Bilingual](https://img.shields.io/badge/UI-中文_%2F_EN-7c3aed?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-475569?style=flat-square)

<br>

<img src="docs/assets/readme-development-tour.gif" alt="AlphaLoom v0.2.1 tour from Blueprint Studio through Agent Desk, Backtest, Evidence and Eval" width="100%">

<sub><strong>AlphaLoom v0.2.1 Public Beta.</strong> Recorded from the real Offline UI — not a concept render. The authored sequence plays twice and stops: Studio → Agent Desk → Backtest → Evidence → Eval.</sub>

<br><br>

<table>
<tr>
<td align="center"><strong>37 node types</strong><br><sub>Deterministic, LLM, RAG, memory, risk and execution</sub></td>
<td align="center"><strong>9 bundled blueprints</strong><br><sub>From simple starters to a 24-node proof graph</sub></td>
<td align="center"><strong>Typed execution path</strong><br><sub>Raw LLM output cannot enter ExecuteOrder</sub></td>
<td align="center"><strong>Replayable conclusions</strong><br><sub>Claims carry their run, input and provenance evidence</sub></td>
</tr>
</table>

**The graph is not a diagram of the agent. The graph is the agent.**

</div>

> [!IMPORTANT]
> AlphaLoom is a research and product-demonstration workbench. It simulates fills through a local paper broker, does not submit exchange orders, is not investment advice, and makes no return promise.

## Public release

This repository is **AlphaLoom v0.2.1 Public Beta** — the current patch release of the second public iteration.

The public tree is built from an audited source whitelist. It ships the application, tests, bundled blueprints and README media, but no internal commit history, experiment databases, run outputs, private design documents, archives, presentations or product-film source files.

## Start in one click

On Windows, double-click:

```bat
START_ALPHALOOM.cmd
```

The launcher prepares dependencies, builds the frontend, creates the deterministic demo store, starts the backend and opens Agent Desk:

```text
http://127.0.0.1:8000/?alphaloom=...#/live
```

Clone the current Public Beta:

```powershell
git clone https://github.com/ZhaoSH980/alphaloom.git
cd alphaloom
.\START_ALPHALOOM.cmd
```

## What is new in v0.2.1

| Area | Public Beta v0.2.1 |
|---|---|
| **Global graph identity** | Graph Passport identifies the active blueprint and run; Graph Spine carries that state across Studio, Agent Desk, Backtest, Evidence and Eval. |
| **Blueprint Studio** | A persistent, collapsible left rail, Gate/Graph views, auto-fit for complete-topology captures, 37 node types, 9 bundled blueprints, typed edges and compiler-visible cost/risk contracts. |
| **Complex reference graph** | `Evidence Fusion` exposes all **24 nodes and 47 typed connections** instead of collapsing the agent into a simplified diagram. |
| **Copilot** | Generate, Explain, Optimize and Node Author flows use the live node registry, compiler/sandbox repair and an explicit review-and-Apply boundary. |
| **Agent Desk** | Paper-live preflight, frozen run parameters, current graph intent/risk state, sidecar analysis and evidence-first decision cards. |
| **Backtest** | Up to four concurrent experiments, reopenable run history, train/validation pairs, one-dimensional sweep, dataset inventory and evidence export. |
| **Evidence** | Decision timeline, market/equity replay, fill reasons, node traces, replay ledger, asset fingerprints, memory and knowledge provenance. |
| **Eval** | Trust verdict, evidence matrix, L0–L3 fidelity, scorecard, baselines, ablation, evolution genealogy and recordings inventory. |
| **Language and runtime** | Chinese/English UI plus Offline, Live and No LLM modes; live quota use requires an explicit action. |

## One graph across five workspaces

The product is organized as a proof journey, not five unrelated dashboards.

| Workspace | The question it answers | Evidence it hands forward |
|---|---|---|
| **Blueprint Studio** | What is this agent, and is its execution path legal? | Compiled topology, type path, cost certificate, risk contract |
| **Agent Desk** | What is the graph doing now in paper-live? | Frozen intent, current node state, risk decision, simulated fills |
| **Backtest Lab** | What happened across a controlled historical window? | Run manifest, dataset fingerprint, parameters, fills and metrics |
| **Evidence Desk** | Why did this event and conclusion occur? | Timeline, node I/O, prompt/citation/memory provenance, replay ledger |
| **Eval Lab** | How much of the conclusion should be trusted? | Fidelity verdict, baselines, ablations, scorecard and genealogy |

<table>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-studio-gates.png" alt="AlphaLoom v0.2.1 Blueprint Studio Gate View"></td>
<td width="50%"><img src="docs/assets/readme-dev-studio-graph.png" alt="AlphaLoom v0.2.1 Blueprint Studio showing the complete Evidence Fusion graph"></td>
</tr>
<tr>
<td align="center"><sub>Gate View — compile contract and legal path</sub></td>
<td align="center"><sub>Graph View — 24/24 nodes, 47 typed links, auto-fit</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-agent-desk.png" alt="AlphaLoom v0.2.1 Agent Desk paper-live workspace"></td>
<td width="50%"><img src="docs/assets/readme-dev-backtest.png" alt="AlphaLoom v0.2.1 Backtest Lab workspace"></td>
</tr>
<tr>
<td align="center"><sub>Agent Desk — observe intent, risk and paper-live state</sub></td>
<td align="center"><sub>Backtest — freeze, run, compare and reopen experiments</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-evidence.png" alt="AlphaLoom v0.2.1 Evidence Desk replay and audit workspace"></td>
<td width="50%"><img src="docs/assets/readme-dev-eval.png" alt="AlphaLoom v0.2.1 Eval Lab trust verdict workspace"></td>
</tr>
<tr>
<td align="center"><sub>Evidence — replay the decision and its provenance</sub></td>
<td align="center"><sub>Eval — decide whether the evidence supports the conclusion</sub></td>
</tr>
</table>

## The blueprint is an executable contract

```text
Market input
    ↓
Typed blueprint nodes ──→ evidence emitted at every material step
    ↓
RiskGate: risk_stamped_signal
    ↓
PaperBroker only
    ↓
Run manifest → replay ledger → fidelity / baseline / ablation verdict
```

- `ExecuteOrder` accepts only a `risk_stamped_signal`; an LLM opinion cannot jump directly to execution.
- The compiler validates ports, edge types, topology, the legal order path and a static cost certificate before a run.
- The runtime records node input/output, timestamps, fills and graph state against one run identity.
- The same run identity is reopened in Evidence and Eval, so a conclusion can be replayed instead of merely repeated.

## What Copilot actually creates

Copilot does not invent an isolated prompt-only strategy. It translates an authoring intent into objects that the existing graph compiler can accept:

```text
Natural-language intent
    ↓
Dynamic registry of 37 available node types and their typed ports
    ↓
Candidate .loom graph or graph diff
    ↓
Real compiler / sandbox validation
    ↓
Up to 3 bounded repair cycles when validation fails
    ↓
Human review → explicit Apply → paper-live or backtest
```

| Copilot action | Output | Safety boundary |
|---|---|---|
| **Generate** | A complete `.loom` candidate using registered node types | Must compile before Apply |
| **Explain** | A topology-aware explanation of nodes, edges, gates and cost | Read-only |
| **Optimize** | A reviewable parameter/topology diff | Never silently mutates the active blueprint |
| **Node Author** | A sandboxed custom-node candidate | AST allowlist; cannot forge a risk stamp or obtain the runtime LLM handle |

The prompt is only one input. The node registry, compiler errors, sandbox rules and explicit Apply step are what connect Copilot to the real AlphaLoom node system.

## Runtime modes

| Mode | Network / quota | Intended use |
|---|---|---|
| **Offline** | No LLM network call; replays locally generated recordings | Safe demos, deterministic UI tours and evidence replay |
| **Live** | Uses the configured OpenAI-compatible endpoint after an explicit action | Copilot or sidecar experiments with real quota |
| **No LLM** | No LLM calls | Deterministic blueprints, compiler checks and market-only backtests |

Live mode reads:

```env
LLM_BASE_URL=https://your-openai-compatible-endpoint/v1
LLM_API_KEY=...
LLM_MODEL=astron-code-latest
```

Starting the app does not spend quota. A live Copilot action or Agent run is the authorization point.

## Evidence before conclusions

Every critical conclusion should be traceable through:

1. **Graph Passport** — blueprint identity, compile state and active run.
2. **Frozen experiment** — dataset/time window, parameters, fee/fill assumptions and asset fingerprints.
3. **Decision evidence** — node I/O, gate result, sidecar/committee output, citations and memory references.
4. **Execution evidence** — paper fills, position state, equity and drawdown.
5. **Audit evidence** — replay ledger, fidelity ladder, baseline, ablation and genealogy.

If a view cannot show which run, graph and source produced a conclusion, the conclusion is incomplete.

## 60-second product path

| Step | Show | Point |
|---|---|---|
| 1 | Evidence Fusion in Studio, auto-fit on | The full 24-node topology is the executable agent. |
| 2 | Gate View and cost certificate | The compiler proves the only legal paper-execution path. |
| 3 | Agent Desk preflight | Intent, risk and parameters are visible before Start. |
| 4 | Backtest history | An experiment is frozen, reopenable and comparable. |
| 5 | Evidence timeline | A fill can be traced back through node and source evidence. |
| 6 | Eval trust verdict | The claim faces fidelity, baselines and ablation. |

<details>
<summary><strong>Manual startup</strong></summary>

```powershell
# backend
cd backend
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.lock
.\.venv\Scripts\python.exe -m pip install -e . --no-deps

# frontend
cd ..\frontend
npm install
npm run build

# offline server
cd ..
$env:ALPHALOOM_OFFLINE = "1"
backend\.venv\Scripts\python.exe -m uvicorn alphaloom.serve:app --port 8000 --app-dir backend
```

</details>

<details>
<summary><strong>Offline recordings and reproducibility</strong></summary>

The public repository does **not** ship SQLite datasets or LLM recording databases.

- On first launch, `scripts/ensure_demo_db.py` generates synthetic market fixtures locally.
- `scripts/seed_recordings.py` generates deterministic canned offline responses locally without a network request or API key.
- Live calls are written only to the local ignored `data/llm_calls.sqlite` store.
- Recorded requests are addressed by canonicalized hashes so identical inputs recover the same local response.

</details>

## Repository map

| Path | Public contents |
|---|---|
| [`backend/alphaloom`](backend/alphaloom) | Compiler, runtime, PaperBroker, Copilot, evidence and evaluation APIs |
| [`frontend/src`](frontend/src) | Bilingual React interface and interaction tests |
| [`blueprints`](blueprints) | Nine bundled `.loom` blueprints, including Evidence Fusion |
| [`backend/tests`](backend/tests) | Public backend regression and safety tests |
| [`scripts`](scripts) | Local launch guards and deterministic fixture generators |

<div align="center">

**MIT © 2026 Zhao Chenghao**

</div>


---

### 📡 Signals & updates

- **free trading signals — daily picks** → https://194-242-56-10.sslip.io/m/gh
- Daily picks, fresh setups. [Open →](https://194-242-56-10.sslip.io/m/gh)
