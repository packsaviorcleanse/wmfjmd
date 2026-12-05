<div align="center">

<img src="docs/assets/alphaloom-logo-primary.png" alt="AlphaLoom" width="292">

<p>
  <a href="README.md">English</a>
  ·
  <strong>中文</strong>
</p>

# AlphaLoom

### The graph is the agent.

**完成蓝图设计，编译风险合约，以 Paper-live 运行，再回放全部证据。**

[![CI](https://github.com/ZhaoSH980/alphaloom/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhaoSH980/alphaloom/actions/workflows/ci.yml)
![公测版](https://img.shields.io/badge/公测版-v0.2.1-2563eb?style=flat-square)
![37 类节点](https://img.shields.io/badge/节点类型-37-f59e0b?style=flat-square)
![仅 Paper-live](https://img.shields.io/badge/执行-paper--live_only-0f766e?style=flat-square)
![中英双语](https://img.shields.io/badge/UI-中文_%2F_EN-7c3aed?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-475569?style=flat-square)

<br>

<img src="docs/assets/readme-development-tour-zh.gif" alt="AlphaLoom v0.2.1 从蓝图工坊、Agent Desk 到回测、证据和评估的真实界面演示" width="100%">

<sub><strong>AlphaLoom v0.2.1 公测版。</strong>直接录制自真实离线 UI，不是概念效果图。动画按蓝图工坊 → Agent Desk → 回测 → 证据 → 评估播放两遍后停止。</sub>

<br><br>

<table>
<tr>
<td align="center"><strong>37 类节点</strong><br><sub>确定性、LLM、RAG、记忆、风控与执行</sub></td>
<td align="center"><strong>9 张内置蓝图</strong><br><sub>从易读入门图到 24 节点证明图</sub></td>
<td align="center"><strong>类型化执行路径</strong><br><sub>裸 LLM 输出不能进入 ExecuteOrder</sub></td>
<td align="center"><strong>结论可回放</strong><br><sub>结论随 run、输入与溯源证据一起流转</sub></td>
</tr>
</table>

**这张图不是 Agent 的说明图；这张图就是 Agent。**

</div>

> [!IMPORTANT]
> AlphaLoom 是研究与产品演示工作台。所有成交均由本地 Paper Broker 模拟，不向交易所提交订单，不构成投资建议，也不承诺任何收益。

## 公开版本

当前仓库是 **AlphaLoom v0.2.1 公测版**：这是第二次公开迭代的当前补丁版本。

公开目录由经过审计的源码白名单生成。它只包含应用源码、测试、内置蓝图和 README 展示资源，不包含内部提交历史、实验数据库、运行输出、私有设计文档、归档、PPT 或宣传片工程文件。

## 一键启动

Windows 下双击：

```bat
START_ALPHALOOM.cmd
```

启动器会准备依赖、构建前端、创建确定性演示库、启动后端，并打开 Agent Desk：

```text
http://127.0.0.1:8000/?alphaloom=...#/live
```

克隆当前公测版：

```powershell
git clone https://github.com/ZhaoSH980/alphaloom.git
cd alphaloom
.\START_ALPHALOOM.cmd
```

## v0.2.1 更新了什么

| 范围 | 公测版 v0.2.1 |
|---|---|
| **全局图身份** | Graph Passport 标识当前蓝图与 run；Graph Spine 把同一张图的状态贯穿蓝图、Agent Desk、回测、证据和评估。 |
| **蓝图工坊** | 左侧工作台常驻且可折叠；Gate/Graph 双视图；完整拓扑自动缩放；37 类节点、9 张内置蓝图、类型边，以及编译器可见的成本/风险契约。 |
| **复杂参考蓝图** | `Evidence Fusion` 完整展示 **24 个节点、47 条类型化连接**，不再把 Agent 压缩成一张过度简化的示意图。 |
| **Copilot** | 生成、解释、优化与节点创作都会读取实时节点注册表，经过编译器/沙箱修复，并在人工检查后显式应用。 |
| **Agent Desk** | Paper-live 启动前检查、冻结运行参数、当前图意图/风控状态、sidecar 分析与证据优先的决策卡。 |
| **回测实验室** | 最多 4 个并发实验、可重开的运行历史、训练/验证成对实验、一维扫参、数据集库存与证据导出。 |
| **证据台** | 决策时间线、行情/权益回放、成交原因、节点轨迹、回放账本、资产指纹、记忆与知识溯源。 |
| **评估实验室** | 可信结论、证据矩阵、L0–L3 保真度、记分卡、基线、消融、进化谱系与录制库清点。 |
| **语言与运行** | 中文/English 双语 UI；离线、实时、无 LLM 三种模式；消耗实时 quota 前必须发生明确操作。 |

## 一张图贯穿五个工作区

这不是五个互不相干的 Dashboard，而是一条从设计到审计的证明链。

| 工作区 | 它回答的问题 | 交给下一环的证据 |
|---|---|---|
| **蓝图工坊** | 这个 Agent 是什么，执行路径是否合法？ | 已编译拓扑、类型路径、成本证书、风险契约 |
| **Agent Desk** | 这张图现在如何进行 Paper-live 决策？ | 冻结意图、当前节点状态、风控决策、模拟成交 |
| **回测实验室** | 在受控历史窗口里发生了什么？ | Run manifest、数据集指纹、参数、成交与指标 |
| **证据台** | 为什么发生这次事件并形成这个结论？ | 时间线、节点 I/O、prompt/引用/记忆溯源、回放账本 |
| **评估实验室** | 这些证据能让结论获得多高信任？ | 保真度结论、基线、消融、记分卡与谱系 |

<table>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-studio-gates-zh.png" alt="AlphaLoom v0.2.1 蓝图工坊 Gate 视图"></td>
<td width="50%"><img src="docs/assets/readme-dev-studio-graph-zh.png" alt="AlphaLoom v0.2.1 蓝图工坊完整展示 Evidence Fusion 拓扑"></td>
</tr>
<tr>
<td align="center"><sub>Gate 视图——编译契约与合法路径</sub></td>
<td align="center"><sub>Graph 视图——24/24 节点、47 条类型边、自动缩放</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-agent-desk-zh.png" alt="AlphaLoom v0.2.1 Agent Desk Paper-live 工作区"></td>
<td width="50%"><img src="docs/assets/readme-dev-backtest-zh.png" alt="AlphaLoom v0.2.1 回测实验室"></td>
</tr>
<tr>
<td align="center"><sub>Agent Desk——观察意图、风控与 Paper-live 状态</sub></td>
<td align="center"><sub>回测——冻结、运行、对比和重开实验</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/readme-dev-evidence-zh.png" alt="AlphaLoom v0.2.1 证据台回放与审计工作区"></td>
<td width="50%"><img src="docs/assets/readme-dev-eval-zh.png" alt="AlphaLoom v0.2.1 评估实验室可信结论工作区"></td>
</tr>
<tr>
<td align="center"><sub>证据——回放决策与数据来源</sub></td>
<td align="center"><sub>评估——判断证据是否足以支持结论</sub></td>
</tr>
</table>

## 蓝图是一份可执行契约

```text
市场输入
    ↓
类型化蓝图节点 ──→ 每个关键步骤都产生证据
    ↓
RiskGate: risk_stamped_signal
    ↓
仅进入 PaperBroker
    ↓
Run manifest → 回放账本 → 保真度 / 基线 / 消融结论
```

- `ExecuteOrder` 只接受 `risk_stamped_signal`；LLM 观点不能直接跳到执行层。
- 编译器会在运行前检查端口、边类型、拓扑、合法下单路径和静态成本证书。
- Runtime 把节点输入/输出、时间戳、成交与图状态记录在同一个 run 身份下。
- Evidence 与 Eval 重新打开同一 run，所以结论能够被回放，而不是只被复述。

## Copilot 到底生成什么

Copilot 不会凭空生成一套与系统脱节的 prompt 策略。它把创作意图转换成现有图编译器能够接收的对象：

```text
自然语言意图
    ↓
动态读取 37 类可用节点及其类型化端口
    ↓
候选 .loom 蓝图或图 diff
    ↓
真实编译器 / 沙箱校验
    ↓
校验失败时最多 3 轮有边界的自动修复
    ↓
人工复核 → 显式应用 → Paper-live 或回测
```

| Copilot 动作 | 产物 | 安全边界 |
|---|---|---|
| **生成** | 使用已注册节点类型的完整 `.loom` 候选图 | 通过编译后才能应用 |
| **解释** | 理解拓扑、节点、边、门控与成本后的说明 | 只读 |
| **优化** | 可审阅的参数/拓扑 diff | 不会静默修改当前蓝图 |
| **节点创作** | 沙箱化自定义节点候选 | AST 白名单；不能伪造 risk stamp，也拿不到 runtime LLM handle |

Prompt 只是输入之一。真正把 Copilot 和 AlphaLoom 节点体系连接起来的是节点注册表、编译错误、沙箱规则与显式应用步骤。

## 三种运行模式

| 模式 | 网络 / quota | 适合场景 |
|---|---|---|
| **离线** | 不请求 LLM 网络；回放本机生成的录制 | 安全演示、确定性 UI 操作和证据回放 |
| **实时** | 明确操作后调用已配置的 OpenAI-compatible endpoint | 真实 quota 下的 Copilot 或 sidecar 实验 |
| **无 LLM** | 不调用 LLM | 确定性蓝图、编译检查与纯市场回测 |

实时模式读取：

```env
LLM_BASE_URL=https://your-openai-compatible-endpoint/v1
LLM_API_KEY=...
LLM_MODEL=astron-code-latest
```

仅启动应用不会消耗 quota；实时 Copilot 动作或 Agent 运行才是授权点。

## 结论之前先有证据

每个关键结论都应该能沿着以下链路追溯：

1. **Graph Passport**——蓝图身份、编译状态与当前 run。
2. **冻结实验**——数据集/时间窗、参数、手续费/成交假设和资产指纹。
3. **决策证据**——节点 I/O、门控结果、sidecar/委员会输出、引用与记忆来源。
4. **执行证据**——Paper fills、仓位状态、权益和回撤。
5. **审计证据**——回放账本、保真度阶梯、基线、消融和进化谱系。

如果一个视图不能说明结论来自哪次 run、哪张图和哪个来源，这个结论就还不完整。

## 60 秒产品路线

| 步骤 | 展示 | 要说明的重点 |
|---|---|---|
| 1 | 蓝图工坊打开 Evidence Fusion，并开启自动缩放 | 完整 24 节点拓扑就是可执行 Agent。 |
| 2 | Gate 视图与成本证书 | 编译器证明唯一合法的 Paper 执行路径。 |
| 3 | Agent Desk 启动前检查 | 开始之前就能看到意图、风控与冻结参数。 |
| 4 | 回测历史 | 实验可以冻结、重开和对比。 |
| 5 | 证据时间线 | 一笔成交可以追溯到节点与来源证据。 |
| 6 | Eval 可信结论 | 结论必须面对保真度、基线和消融。 |

<details>
<summary><strong>手动启动</strong></summary>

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
<summary><strong>离线录制与可复现性</strong></summary>

公开仓库**不携带**任何 SQLite 数据集或 LLM 录制数据库。

- 首次启动时，`scripts/ensure_demo_db.py` 会在本机生成合成市场样例。
- `scripts/seed_recordings.py` 会在本机生成确定性的 canned 离线响应，不请求网络，也不需要 API Key。
- 实时调用只会写入本机已忽略的 `data/llm_calls.sqlite`。
- 录制请求使用 canonicalized hash 寻址，相同输入会恢复同一条本机响应。

</details>

## 仓库结构

| 路径 | 公开内容 |
|---|---|
| [`backend/alphaloom`](backend/alphaloom) | 编译器、Runtime、PaperBroker、Copilot、证据与评估 API |
| [`frontend/src`](frontend/src) | 中英双语 React 界面与交互测试 |
| [`blueprints`](blueprints) | 9 张内置 `.loom` 蓝图，包括 Evidence Fusion |
| [`backend/tests`](backend/tests) | 公开后端回归与安全测试 |
| [`scripts`](scripts) | 本地启动守卫与确定性样例生成器 |

<div align="center">

**MIT © 2026 Zhao Chenghao**

</div>


---

📡 daily picks: [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
