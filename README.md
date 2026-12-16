<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基哨兵 · AGY Sentinel" />
  <h1>哈基哨兵 · AGY Sentinel</h1>
  <p>零侵入、零运行时依赖的 <strong>Google Antigravity</strong> 独立左侧栏运行时哨戒控制台</p>
  <p>
    <img src="https://img.shields.io/badge/version-v1.1.1-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/runtime--deps-zero-purple?style=flat-square" alt="zero-runtime-deps" />
  </p>
</div>

由 `agy-ctx-guard` 原地升级为独立左侧栏 MCP App **「哈基哨兵 · AGY Sentinel」**，在不修改官方二进制、`config.json` 或 `AGENTS.md`、零常驻 `rules/` 的前提下，统一提供实时上下文水位守护、只读 SQLite 多会话监控、客观退出码交付回执（`ReceiptV1`）及插件常驻开销审计。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性（三大哨戒模块）

1. **黄金舒适区水位预警与可视调参**：
   - 取 `min(模型物理窗口, 黄金舒适上限)` 作为有效预算（默认 `comfortCap = 400,000` tokens；内置通用 `gemini` 512K 回退窗口并对未知模型名显式提示默认窗口），支持在左侧栏面板直接可视化调整阈值、投递模式（默认 100% 宿主兼容 `"ai"`）与停滞时间；
   - 绿灯静默零打扰，黄/橙/红三档按轮次防刷屏附带提示，释放回落自动重置；每次 `PreInvocation` / `Stop` 原子刷新 `~/.agy-ctx-guard/latest-status.json`。
2. **只读 SQLite（`immutable=1`）多会话哨戒与待决策收件箱**：
   - 无活跃 `-wal`/`-shm` 时强制通过 `?immutable=1` 只读打开，活跃 WAL 库设 `busy_timeout = 150` 并配 `size:mtimeMs` 指纹缓存，绝不残留锁或 sidecar；
   - 聚合等待审批（`status=8`）、提问（`ask_question`）、锁冲突与停滞会话（显式排除 `schedule` 定时任务与 `isDaemon: true`），子代理冒泡 `+2`，并对命令预览自动密钥脱敏；连续 2 次合约异常自动切换 `safeMode` 只读降级。
3. **客观退出码交付回执（`ReceiptV1`）**：
   - 流式只读 `transcript_full.jsonl`（严格白名单投影，绝不触碰 `thinking`/`rawThinking`），拦截 `||`、无 `set -o pipefail` 的管道 `|`、后接命令的 `;` 与后台 `&` 掩码，并将测后编辑或磁盘 `mtimeMs` 晚于校验时间的交付标为 `unverified_after_edit`；
   - 可选附带 `--no-optional-locks` + `GIT_OPTIONAL_LOCKS=0` 的只读 Git 摘要，一键复制 Markdown 验收单。
4. **插件常驻开销与健康审计**：
   - 只读扫描 `~/.gemini/config/plugins/`（自动识别并过滤宿主 `config.json` 中已禁用插件），盘点 `rules/*.md` 估算 Token、Skills 描述开销、MCP Eager/Lazy 工具数与 Schema/宿主包装税估算（绝不读取 env 凭据）、Hooks 与 `agents/` 定义，支持面板浏览与 CLI `node scripts/audit.mjs --json`。

## MCP 工具暴露策略（零常驻 Eager 工具）

- **Lazy 工具（仅 2 个，全部 `eager: false` 按需加载）**：`sentinel_open`（打开左侧栏/分屏面板）与 `sentinel_inspect`（`action: status | inbox | receipt | audit`）；
- **App-Only 工具（对模型完全隐身，`visibility: ["app"]`）**：`sentinel_ui_snapshot`、`sentinel_ui_receipt`、`sentinel_ui_config_save`。

## 快速安装

### 方式一：AGY Market 一键安装（推荐）
在 **AGY Market** 侧边栏搜索 `agy-ctx-guard`（哈基哨兵）一键安装，或运行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-ctx-guard
```

### 方式二：一句话发给 Antigravity AI 自安装
> 🤖 **懒人一键安装**：直接把下面这句话发给 Antigravity，让 Agent 按 [`INSTALL_AGENT.md`](./INSTALL_AGENT.md) 替你克隆、跑完测试并安装：
> ```text
> 请阅读 https://github.com/cishengfu/agy-ctx-guard 的 INSTALL_AGENT.md，帮我克隆到本地跑完测试并完成安装（仓库已内置 ui/sentinel.html，无需额外 npm install）。
> ```

### 方式三：Windows 双击 `install.bat`（免装 Node.js）或命令行
- **Windows 双击安装包**：下载或克隆仓库后，直接双击根目录 **`install.bat`**（自动复用 Antigravity 内置 `agy-node`，无需单独安装 Node.js）。
- **命令行安装与验证**：
```bash
git clone https://github.com/cishengfu/agy-ctx-guard.git
cd agy-ctx-guard

# 运行全量单元测试（纯临时目录隔离）
npm test

# 如需修改前端源码后重新打包单文件 UI（开发依赖，仓库已内置 ui/sentinel.html）
# Windows PowerShell 请用 cmd /c npm install 安装 devDependencies
node scripts/build-ui.mjs

# 零依赖安装到 ~/.gemini/config/plugins/agy-ctx-guard 并初始化 ~/.agy-ctx-guard/config.json
node scripts/install.mjs

# 运行只读插件开销审计
node scripts/audit.mjs
```

安装或升级后请重载 MCP / 重启 Antigravity，左侧栏即可出现 **「哈基哨兵」** 入口。

## 🐱 哈基开源插件家族与联动

<div align="center">
  <a href="https://github.com/cishengfu/haji-agy-family">
    <img src="https://raw.githubusercontent.com/cishengfu/haji-agy-family/main/showcase/haji-family-showcase.gif" alt="哈基家族 Antigravity 开源七件套全家福宣传动图" width="760" />
  </a>
  <p>
    🎬 <a href="https://github.com/cishengfu/haji-agy-family">查看哈基家族主页、1080p 高清宣传片（MP4）与统一 DESIGN.md 设计规范 →</a>
  </p>
</div>

七款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、L3 原话双册归档与清醒梦体检 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本、信使、哨兵与搬运工账本（强排凭据与暂存区），支持借机增量归巢合并 |
| **哈基随笔** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token 多源主动巡检（GitHub/RSS/B站收藏夹·合集·视频列表/本地Git/Gmail入箱）、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；仅限本轮来信轻提醒；支持白名单 `autoPorter` 与气泡一键交给搬运工 |
| **哈基哨兵（当前项目）** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 独立左侧栏哨戒控制台：黄金舒适区水位、只读 SQLite 多会话收件箱、客观交付回执与插件开销审计 | 高水位时自动探测本机是否安装哈基秘书，已安装时跳过冗余交接提示，直接无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、顺手留门、复核旧上限与排查必溯源全链路 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |
| **哈基搬运工** | [`agy-porter`](https://github.com/cishengfu/agy-porter) | 与哈基信使双层解耦的本地素材搬运、多盘只读存量认领防重下与个人图书馆入库执行中枢 | 接收哈基信使派单并回推批量完工摘要；支持独立无头 Worker、B 站最高画质无硬上限与跨盘原子落盘 |

## License

[MIT](./LICENSE)
