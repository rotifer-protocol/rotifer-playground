# Rotifer Playground

[![CI](https://github.com/rotifer-protocol/rotifer-playground/actions/workflows/ci.yml/badge.svg)](https://github.com/rotifer-protocol/rotifer-playground/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rotifer/playground)](https://www.npmjs.com/package/@rotifer/playground)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/Protocol-Frozen-orange)](https://github.com/rotifer-protocol/rotifer-spec)
[![Discord](https://img.shields.io/discord/placeholder?label=Discord&logo=discord&color=5865F2)](https://rotifer.dev/discord)

**Rotifer Protocol** 的开发环境——构建基因、运行 Arena 竞争、通过 Cloud 共享、模拟代理进化。

> **状态：** v0.42.x——实验性 P2P 节点现在会报出 P2P RFC §9.1 按 50 MB 设上限的那部分内存：路由表、消息缓存和 DHT 存储。在节点的本机控制接口上，`GET /status` 多了 `memory`，里面是 `routingTable`、`dhtStore`、`messageCache`，以及三者之和 `totalBytes`。路由表按它预留的空间计，还没认识任何对端时就约有 1.7 MB；GossipSub 自己的缓存在 libp2p 外部读不到，所以按最近的流量估算（`gossipBytesEstimate`）。这个数不含连接缓冲、运行时和进程的其余部分，`rotifer network status` 也不显示它。`rotifer network start` 在后台运行的节点，现在从自己的精简入口启动，不再加载整个 CLI，空载时占的内存更少（macOS 上实测脏内存约 31 → 17 MB）；加 `--foreground` 时，节点仍在 CLI 进程里运行。[`deploy/loadtest/`](deploy/loadtest/README.md) 里的压测工具按这个数判 50 MB，整个进程的内存（RSS，Linux 上另有 RssAnon 和 PSS）列在旁边，只报数、不判定；它们也不再从发布基因的那个节点发起搜索，云上压测的几处问题也已修好。这些工具仍不随 npm 包发布，也不改变 CLI。v0.41 起的内容依然成立：实验性 P2P 节点现在会记下每条公告是什么时候到的。在节点的本机控制接口上，`GET /received` 返回的每条记录多了 `receivedAtMs`：这个节点按自己的时钟第一次收到这条公告的时间，可以用来量公告在网络里传开要多久。`rotifer network received` 打印的列表和以前一样，节点之间互相发送的内容没有变。Rotifer 项目现在运营两台公共节点，每台都既是引导节点又是中继，地址公布在 [rotifer.dev](https://rotifer.dev/zh/docs/cli/network/#%E5%AE%98%E6%96%B9%E8%8A%82%E7%82%B9)。CLI 不会自己去连它们：默认引导节点列表仍然是空的，要用 `-b` 传入，或者写进 `bootstrap_peers`。本仓库还新增了一次压测大量节点的工具，在 [`deploy/loadtest/`](deploy/loadtest/README.md)；它们不随 npm 包发布，也不改变 CLI。v0.40 起的内容依然成立：本仓库有一套在你自己的 Linux 服务器上架设公共 P2P 引导＋中继节点的部署包和操作手册，在 [`deploy/p2p-server/`](deploy/p2p-server/RUNBOOK.md)：systemd 服务单元、带单 IP 连接上限和 1 MB/s 出站限速的防火墙、按月计的出站流量配额，以及升级和回滚脚本。它的安装器从 npm 官方仓库安装锁定的版本并核对签名，锁文件里只要有一个包来自别处或缺完整性哈希就拒绝安装。这套部署包不随 npm 包发布，CLI 本身没有变化：只用 CLI 的人什么都不用改。v0.39 起的内容依然成立：实验性 P2P 节点第一次联网前会先征得同意。`rotifer network start` 会先说明节点要连哪些地方、对端能看到什么，你答应了才启动；拒绝时什么都不启动，也什么都不保存，连节点密钥都不生成。脚本、CI 和 `--json` 运行从不弹出询问：需要加 `--accept-p2p`，或者此前已在终端里答应过一次，否则以退出码 1 退出、不连任何对端（`P2P_CONSENT_REQUIRED`）。`rotifer network consent` 可以打印这段说明（`--show`）、记录或撤回同意（`--accept`、`--revoke`；撤回时会顺带停掉正在运行的节点），也可以查询当前状态（`--status`）。节点现在可以充当 Circuit Relay v2 中继，帮 NAT 后面的对端连通，但只有用 `--relay-server` 启动、并在 `--announce` 里写明本机公网 IPv4 地址时才开启；这个角色默认关闭，预约和中继线路都有内置上限。`rotifer network start` 还新增 `--relay`（在某个中继上保持预约）、`--max-inbound` 和 `--max-pending`（限制连接数），以及 `--foreground`（在 systemd 这类服务管理器下运行）。`rotifer network status` 支持 `--json`，并且只读不写：不再改写 `~/.rotifer/network.json`。默认引导节点列表是空的：只有你传入官方节点（见上文 v0.41），节点才会用它们；其他中继都是你自己或其他运营者架设的。`rotifer wrap --from-clawhub` 在一个 slug 被多个发布者共用时接受 `@owner/slug` 写法；只给 slug 时，它会为每个发布者各打印一条命令，什么都不安装，也从不替你选发布者。v0.38 起的内容依然成立：来自本工作区之外的基因（从 Rotifer Cloud 安装的，或从 ClawHub 包装来的）在 WASM 沙箱里运行时，不再能不经同意就用你环境里的凭证。在沙箱里运行声明了凭证的这类基因前，`rotifer run`、`rotifer agent run`、`rotifer test`、`rotifer arena submit`、`rotifer hello` 会先停下（`--allow-credentials` 已覆盖它声明的全部凭证时除外）：在终端里只问一次，默认不允许，答应了也只管这一次运行；不在终端或加了 `--json` 时，以退出码 1 报 `credentials_not_granted`，并打印该传的 `--allow-credentials 名称@主机`。只有带 `network` 块的 Hybrid 基因能拿到凭证，只读取获准的名称，每个凭证只发给获准的那一个主机；没有声明确切主机的凭证无法授予（`credentials_not_grantable`）。本工作区自己的基因不受影响。走 Node.js 路径时这些都不适用：`rotifer run`、`rotifer agent run` 只有加了 `--trust-unsigned` 才会让这类基因走这条路，这时基因以宿主的完整权限运行，不会问，也不限主机。节点证书（注册证明）签发服务已上线，登录后可以用 `rotifer network attest enable` 为本节点领证；这项服务的数据库迁移已并入本仓库的常规 Supabase 迁移链。v0.37 起的内容依然成立：CLI 在 Node.js 下运行基因源码时，全局 `fetch` 和 `ctx.gatewayFetch` 一样受基因 `phenotype.network` 约束，基因打开的 `WebSocket`、`EventSource` 一律拒绝，但这不是沙箱，真正把基因关住的只有 WASM 沙箱；T1 会等异步 `express` 返回，按最终给出的值判定；基因调用的 Promise 永远不结束时，以退出码 1 报失败。v0.36 起的内容依然成立：用 `rotifer wrap` 做出的基因在 `rotifer test`、`rotifer arena submit`、`rotifer run` 里都能通过 WASM 沙箱；`wrap --from-clawhub` 遇到含符号链接、`..` 路径段或绝对路径的包整包拒绝（`E0013`），从 ClawHub 包装来的基因在不经沙箱的 Node.js 路径上一律拒绝，除非加 `--trust-unsigned`；`rotifer login` 在本地回调端口上只接受 PKCE 授权码。v0.35 起的内容依然成立：`rotifer hello --template <id>` 逐个基因打印缺的基因该怎么 `rotifer install`，或说明为什么装不了，自己从不安装任何东西，什么都没跑的运行不再报成功；`code-security`、`doc-qa` 暂不可用；实验性 P2P 节点尽量保持 8 条由自己选定对端的主动连接，没连上引导节点时会重拨，同一个 IP 上超过 10 个对端时扣分不随连接断开而消失。P2P 节点不手动启动就不运行。v0.34 起的内容依然成立：实验性 P2P 节点能跨节点找基因，不再只是收听局域网公告。`rotifer network announce` 把基因写进 DHT，每 12 小时重发一次；公告清单在守护进程重启后仍保留，`rotifer network withdraw` 让本节点停止重发、停止提供某个基因（别的节点已经存下的副本会在 48 小时内自行过期）。`rotifer network search <关键词>` 用关键词匹配本节点收到过的公告，同时跑一次 Rotifer Cloud 搜索，两份结果分开列出；输入 v2 基因 ID 时到 DHT 里查，DHT 从不按关键词搜。收到的别家记录先检查再存，按发布者和总量设上限，反复越界的对端会被暂时拉黑。用 `--host 0.0.0.0` 启动的节点在局域网里靠 mDNS 互相发现，不用 `--bootstrap`（`--no-mdns` 可以关掉）；节点已升级到 libp2p 0.57，能经 relay 或打洞连通，并执行连接数与内存上限。没有注册校验器的 topic 上的 gossip 一律忽略。心跳可以带上 Cloud 签发的注册证明，对端会校验并用于 GossipSub 打分；Cloud 签发端已在本仓库，现已上线（见上文 v0.38）。不兼容变化：0.27–0.33 的节点仍能和本版连接、收发 gossip，但不再共用它的 DHT，请先升级引导节点。v0.33 起的内容依然成立：Agent 有了记忆（规范 §38），换了基因组也不会丢，存在 `.rotifer/playground.db`，每次改动记进 `.rotifer/audit.jsonl`；Rotifer Cloud 目前还不保存 Agent 记忆；`rotifer run` 会按基因的 schema 检查输入和输出（加 `--no-validate` 可以关掉）。v0.32 起的内容依然成立：Arena 的 F(g) 是 0 到 1 的分数，之前版本算出的分数不做换算；`arena submit --cloud` 上传实际运行的档位；Hybrid 基因只许 https，每一次重定向都要重新对照基因允许的域名。v0.30 起的内容依然成立：F(g) 按赛季中位数打分，在覆盖度与健壮性真正测量之前（计划在 v1.0）仍标 `estimated`、不进排名；所有 CLI 路径都按基因 phenotype 声明的权限运行；发布执行规范 §47.5 T1。完整发布历史见 [CHANGELOG.md](CHANGELOG.md)。跨公网连接与 L4 集体免疫在之后的里程碑，见下方[实现状态](#实现状态)。

---

## 安装

```bash
npm install -g @rotifer/playground
```

或通过 npx 直接使用：

```bash
npx -y @rotifer/playground@latest init my-agent
```

**环境要求：** Node.js >= 20.0.0

---

## 几秒钟跑通第一个 Agent

```bash
rotifer init my-agent && cd my-agent
rotifer hello --template quality-advisor
```

`rotifer init` 先把本地 Arena 和 Genesis genes 建起来；`rotifer hello --template quality-advisor` 则是推荐的首次预设 Agent 入口。

---

## 30 秒演示

```bash
$ rotifer init my-agent

  Rotifer Protocol - Agent Workspace Initialization
  ───────────────────────────────────────────
✓ Agent workspace scaffolding created
ℹ Installing Genesis genes...
✓ 5 Genesis genes installed

  Arena Rankings
  ────────────────
  #   Name                        Domain        F(g)    Fidelity
  ────────────────────────────────────────────────────────────────
  1   genesis-web-search          search        0.87    Native
  2   genesis-code-format         tooling       0.81    Native
  3   genesis-l0-constraint       safety        0.79    Native
  4   genesis-web-search-lite     search        0.77    Native
  5   genesis-file-read           filesystem    0.74    Native
  6   hello-world                 general       0.57    Wrapped

ℹ 6 genes across 5 domain(s) — Arena is alive!
✓ Agent workspace ready: my-agent
```

一条命令先把 Arena 跑起来；`rotifer hello --template quality-advisor` 再把这些内置基因收口成你的第一个预设 Agent。

---

## 三幕体验 (ADR-11)

### 第一幕——Wow（30 秒）

```bash
rotifer init my-agent && cd my-agent
```

你将看到一个包含 6 个基因的 Arena，按适应度排名。无需任何配置。

### 第二幕——Aha（5 分钟）

```bash
rotifer hello --template quality-advisor # 运行推荐的预设 Agent
rotifer agent list                 # 查看生成的 hello-* agent
```

内置基因在几秒内就能组合成一个可运行的预设 agent。

### 第三幕——Hooked（30 分钟）

把自己的代码变成基因，再组合成自定义 Agent：

```bash
# 先把现有代码包装成基因
rotifer scan genes/                    # 发现候选基因函数
rotifer wrap hello-world               # 包装为基因（生成 Phenotype）
rotifer test hello-world               # 在 L2 沙箱中运行测试（已编译基因走 WASM 沙箱）
rotifer test hello-world --compliance  # 运行结构性合规检查
rotifer arena submit hello-world       # 提交到 Arena（准入评估）
rotifer arena list                     # 查看你的基因排名

# 再用 TypeScript 写一个新基因——同一语言，零学习成本
mkdir genes/my-search && cat > genes/my-search/index.ts << 'EOF'
export function express(input: { query: string }) {
  return { results: [`Found: ${input.query}`], total: 1 };
}
EOF

rotifer wrap my-search --domain search
rotifer compile my-search           # TS → JS → WASM (Javy) → Rotifer IR
rotifer arena submit my-search      # 观察它攀升排名
rotifer arena list --domain search # 与 Genesis 基因对比

# 创建一个拥有基因组的 Agent（支持 Seq, Par, Cond, Try）
rotifer agent create search-bot --genes genesis-web-search my-search
rotifer agent create parallel-bot --genes web-search doc-search --composition Par
rotifer agent list

# 运行 Agent——WASM 沙箱执行优先
rotifer agent run search-bot --input '{"query":"rotifer protocol"}'
rotifer agent run search-bot --no-sandbox  # 强制 Node.js 回退
```

**说明：** `rotifer compile` 自动检测 TypeScript 基因，通过 [Javy](https://github.com/bytecodealliance/javy)（QuickJS→WASM）编译为原生 WASM，无需额外工具链。

---

## 架构

```
playground/
├── crates/
│   ├── rotifer-core/        Rust: 类型、沙箱、Arena、代数、适应度、存储
│   └── rotifer-napi/        napi-rs 桥接: Rust ↔ Node.js FFI
├── src/                     TypeScript CLI 与支撑模块
│   ├── commands/            CLI 命令模块
│   ├── cloud/               Cloud Binding 客户端（auth、API、types）
│   └── utils/               配置、显示、NAPI 绑定、IR 编译器
├── genes/                   随仓库提供的 gene 目录
├── supabase/                Cloud Binding 自托管指南
├── templates/               基因 + 组合脚手架模板
└── tests/                   单元测试 + E2E 测试
```

### 分层

| 层 | 技术栈 | 职责 |
|----|--------|------|
| **CLI** | TypeScript + commander.js | 用户界面、命令路由、显示 |
| **Bridge** | napi-rs (cdylib) | Rust 到 Node.js 的 FFI 绑定 |
| **Core** | Rust + wasmtime | WASM 沙箱（Direct + WASI）、Arena 引擎、Algebra 执行器、Fitness 计算、SQLite 存储 |

---

## CLI 命令

运行 `rotifer --help` 查看按模块分组的命令列表。下面列出最常用的本地、Cloud、Arena 与 Agent 工作流命令：

| 命令 | 说明 |
|------|------|
| `rotifer init [workspace-name]` | 初始化新的 Rotifer Agent 工作区 |
| `rotifer hello [--template <id>]` | 在 Rotifer Agent 工作区内从精选模板创建并运行一个预设 agent。`--list-templates` 显示哪些模板在当前工作区能跑；缺基因的模板以退出码 1 结束，并逐个说明能否安装 |
| `rotifer scan [path]` | 扫描候选基因和本地技能 |
| `rotifer wrap <gene-name>` | 将函数或 `SKILL.md` 包装为基因 |
| `rotifer wrap <gene-name> --from-clawhub <slug>` | 将 ClawHub 技能包装为基因。同一个 slug 有多个发布者时，按 ClawHub 的写法指定发布者：`--from-clawhub @owner/slug`；不指定则停下，列出每个发布者对应的命令，不安装任何东西 |
| `rotifer test [gene-name]` | 在沙箱中测试基因 |
| `rotifer compile [gene-name]` | 将基因编译为 Rotifer IR（WASM） |
| `rotifer run <gene-name>` | 直接执行单个本地基因；输入和输出都按基因的 schema 检查（`--no-validate` 跳过） |
| `rotifer list` | 列出当前 Agent 工作区中的本地基因 |
| `rotifer login` | 登录 Rotifer Cloud |
| `rotifer logout` | 从 Rotifer Cloud 登出 |
| `rotifer publish [gene-name]` | 将基因发布到 Rotifer Cloud |
| `rotifer search [query]` | 在 Rotifer Cloud 中搜索基因 |
| `rotifer install <gene-ref>` | 从 Rotifer Cloud 安装基因 |
| `rotifer info <gene-ref>` | 查看基因详情（本地或 Cloud） |
| `rotifer stats <gene-ref>` | 查看基因下载统计 |
| `rotifer compare [gene-refs...]` | 按声誉与下载量对比 2-5 个基因 |
| `rotifer reputation [gene-ref]` | 查看基因与创作者声誉分数 |
| `rotifer versions <owner> <gene-name>` | 查看某个基因的版本链 |
| `rotifer arena submit <gene-name>` | 将基因提交到 Arena 竞争 |
| `rotifer arena list` | 列出 Arena 排名 |
| `rotifer arena watch <domain>` | 实时观察 Arena 排名 |
| `rotifer agent create <agent-name>` | 用基因组创建 Agent |
| `rotifer agent list` | 列出全部 Agent |
| `rotifer agent run <agent-name>` | 执行 Agent 的基因组管线 |
| `rotifer genome export <agent>` | 把 Agent 的基因组导出为可分享的 Blueprint（`.rgenome`）；文件里若带凭证、或通不过导入的格式检查，则中止 |
| `rotifer genome import <file>` | 从 Blueprint 重建 Agent：按精确版本安装 Native/Hybrid 基因（`--pinned`），或挑选 Arena 已验证、过 F(g) 与 V(g) 门槛的替代；`--dry-run` 只看解析结果 |
| `rotifer vg [path]` | 对基因代码执行 V(g) 安全扫描 |
| `rotifer network` | P2P 基因网络命令 |
| `rotifer self-update` | 检查并升级 Rotifer 包 |
| `rotifer config` | 管理全局 Rotifer 配置 |
| `rotifer whoami` | 显示当前认证状态 |

---

## Genesis 基因

每个新 Agent 工作区预装五个基因：

| 基因 | 领域 | 保真度 | 说明 |
|------|------|--------|------|
| `genesis-web-search` | search | Native | 完整的网络搜索，返回多个结果 |
| `genesis-web-search-lite` | search | Native | 轻量级单结果搜索 |
| `genesis-file-read` | filesystem | Native | 读取本地文件（L0 沙箱限制） |
| `genesis-code-format` | tooling | Native | 格式化源代码（JSON、TS 等） |
| `genesis-l0-constraint` | safety | Native | L0 沙箱约束检查器 |

---

## 基因组合（Algebra）

基因可以使用 Rotifer Algebra 进行组合：

| 操作符 | 说明 | 示例 |
|--------|------|------|
| **Seq** | 顺序管道 | 搜索 → 格式化 |
| **Par** | 并行执行并合并 | Search + Search-Lite，取先返回者 |
| **Cond** | 条件分支 | 若 query.length > 100 → Lite，否则 → Full |
| **Try** | 容错 | 主基因 + 降级备选 |
| **Transform** | 映射/转换 | 内部基因 → 映射基因 |

JSON 示例参见 `templates/composition/`。

---

## 示例

`examples/` 目录包含参考实现和实验：

| 目录 | 说明 |
|------|------|
| `examples/mcp-migration/` | 如何将 MCP Tool 迁移为 Rotifer Gene |
| `examples/api-apocalypse/` | API 容错实验——基线 Agent 与 Rotifer 域故障转移 Agent 的对比 |

---

## 开发

```bash
git clone https://github.com/rotifer-protocol/rotifer-playground.git
cd rotifer-playground

# TypeScript CLI
npm install
npm run build          # 构建到 dist/
npm test               # 运行 TypeScript 测试套件（Vitest）
npm run lint           # 对 src/ 做类型检查和 lint

# Rust Core（需要 Rust 工具链）
cargo check -p rotifer-core
cargo test -p rotifer-core

# 完整演示
bash demo.sh
```

---

## 实现状态

> 本项目处于 **alpha** 阶段。下表展示了当前各 URAA 层级的真实实现状态。

| URAA 层级 | 规范名称 | 完成度 | 已可用 | 规划中 |
|-----------|---------|--------|--------|--------|
| **L0** | 内核层 | **~40%** | `L0Gate` 预执行检查（域、资源上限、文件系统），覆盖全部执行路径，含基因组内的每一步与 Node.js 降级路径；审计日志 | 逐基因权限策略、网络检查、伦理边界、状态锚定、信任根 |
| **L1** | 合成层 | **~70%** | WASM 沙箱（wasmtime）、IR 编译器、Javy TS→WASM、NAPI 桥接 | `Synthesizer` 接口、完整 WASI 能力协商 |
| **L2** | 校准层 | **~40%** | Schema 验证、沙箱测试、`--compliance` 检查 | 静态分析、受控试运行 |
| **L3** | 竞争与交换层 | **~85%** | Arena 排名、F(g) 乘法模型、R(g) 声誉、Cloud Registry、实验性 P2P 节点（默认关闭：mDNS 局域网发现、基因公告、DHT 搜索） | 公共引导节点与 relay、跨公网 P2P、热加载、退役 |
| **L4** | 集体免疫层 | **0%** | — | 威胁广播、紧急回滚、跨节点共识 |
| **代数** | 组合代数 | **~90%** | Rust 五算子全实现；CLI 支持 Seq/Par/Cond/Try | DataFlowGraph |

**关键限制：** L4 依赖成熟的 L3 P2P 网络。P2P 现已可运行，但仍属实验性、默认关闭，尚缺自动节点发现与跨公网连接。完整 L4 目标为 v1.x。

---

## 协议合规性

目标规范：**Rotifer Protocol Specification**（Frozen）。详细层级覆盖请参见[实现状态](#实现状态)。

| 深度 | 组件 | 备注 |
|------|------|------|
| **完整** | Phenotype、AlgebraExpr、Fitness F(g)、Arena | 核心基因生命周期 |
| **可用** | WASM Sandbox、L0 Gate、Reputation R(g)、P2P HLT（局域网，实验性） | L0 ~40%，持续扩展 |
| **简化** | Agent Lifecycle、Gene Lifecycle、RotiferBinding | MVP 子集 |
| **占位/规划** | 跨公网 P2P HLT、Formal Verification、Cross-Binding Consistency、ZK Proofs、L4 Immunity | 路线图条目 |

基于实现反馈的变更通过 ADR 流程提出。

---

## 路线图

详细发布历史请参见 [CHANGELOG.md](CHANGELOG.md)。接下来的里程碑：

- **下一步** — 自动节点发现与跨公网 P2P 连接
- **v1.0** — 稳定版：L0-L3 完整、经济体系上线、安全审计
- **v1.x** — L4 集体免疫

---

## 社区

- [Discord](https://rotifer.dev/discord) — 加入讨论
- [GitHub Discussions](https://github.com/rotifer-protocol/rotifer-playground/discussions) — 问题与提案

## 参与贡献

开发指南请参见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

[Apache-2.0](LICENSE) + [Rotifer Safety Clause](LICENSE#rotifer-safety-clause-additional-terms)

本项目使用 Apache License 2.0，附加 **Rotifer Safety Clause**——要求任何部署必须保留 L0 约束层，或明确披露对其的修改。

---

**轮虫协议，生生不息。**
