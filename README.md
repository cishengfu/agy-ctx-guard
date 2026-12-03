<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基哨兵 · AGY Sentinel" />
  <h1>哈基哨兵 · AGY Sentinel</h1>
  <p>零侵入、零运行时依赖的 <strong>Google Antigravity</strong> 独立左侧栏运行时哨戒控制台</p>
  <p>
    <img src="https://img.shields.io/badge/version-v1.0.0-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/runtime--deps-zero-purple?style=flat-square" alt="zero-runtime-deps" />
  </p>
</div>

由 `agy-ctx-guard` 原地升级为独立左侧栏 MCP App **「哈基哨兵 · AGY Sentinel」**，在不修改官方二进制、`config.json` 或 `AGENTS.md`、零 `rules/` 与零 `agents/`（保持 1 倍原价）的前提下，统一提供实时上下文水位守护、只读 SQLite 多会话监控、客观退出码交付回执（`ReceiptV1`）及插件常驻开销审计。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性（三大哨戒模块）

1. **黄金舒适区水位预警与可视调参**：
   - 取 `min(模型物理窗口, 黄金舒适上限)` 作为有效预算（默认 `comfortCap = 400,000` tokens），支持在左侧栏面板直接可视化调整阈值、投递模式（默认 100% 宿主兼容 `"ai"`）与停滞时间；
   - 绿灯静默零打扰，黄/橙/红三档按轮次防刷屏附带提示，释放回落自动重置；每次 `PreInvocation` / `Stop` 原子刷新 `~/.agy-ctx-guard/latest-status.json`。
2. **只读 SQLite（`immutable=1`）多会话哨戒与待决策收件箱**：
   - 无活跃 `-wal`/`-shm` 时强制通过 `?immutable=1` 只读打开，活跃 WAL 库设 `busy_timeout = 150` 并配 `size:mtimeMs` 指纹缓存，绝不残留锁或 sidecar；
   - 聚合等待审批（`status=8`）、提问（`ask_question`）、锁冲突与停滞会话（显式排除 `schedule` 定时任务与 `isDaemon: true`），子代理冒泡 `+2`，并对命令预览自动密钥脱敏；连续 2 次合约异常自动切换 `safeMode` 只读降级。
3. **客观退出码交付回执（`ReceiptV1`）**：
   - 流式只读 `transcript_full.jsonl`（严格白名单投影，绝不触碰 `thinking`/`rawThinking`），拦截 `||`、无 `set -o pipefail` 的管道 `|`、后接命令的 `;` 与后台 `&` 掩码，并将测后编辑或磁盘 `mtimeMs` 晚于校验时间的交付标为 `unverified_after_edit`；
   - 可选附带 `--no-optional-locks` + `GIT_OPTIONAL_LOCKS=0` 的只读 Git 摘要，一键复制 Markdown 验收单。
4. **插件常驻开销与 4 倍扣额风险审计**：
   - 只读扫描 `~/.gemini/config/plugins/`，统计 `rules/*.md` 估算 Token、MCP 数量（绝不读取 env 凭据）、Hooks、Skills 与 `agents/`（4 倍扣额预警），支持面板浏览与 CLI `node scripts/audit.mjs --json`。

## MCP 工具暴露策略（极省上下文）

- **Eager 工具（仅 2 个）**：`sentinel_open`（打开左侧栏/分屏面板）与 `sentinel_inspect`（`action: status | inbox | receipt | audit`）；
- **App-Only 工具（对模型完全隐身，`visibility: ["app"]`）**：`sentinel_ui_snapshot`、`sentinel_ui_receipt`、`sentinel_ui_config_save`。

## 快速安装与验证

```bash
# 运行全量单元测试（纯临时目录隔离）
node --test test/all.test.mjs test/sentinel.test.mjs

# 如需修改前端源码后重新打包单文件 UI（开发依赖）
# Windows PowerShell 请用 cmd /c npm install 安装 devDependencies
node scripts/build-ui.mjs

# 零依赖安装到 ~/.gemini/config/plugins/agy-ctx-guard 并初始化 ~/.agy-ctx-guard/config.json
node scripts/install.mjs

# 运行只读插件开销审计
node scripts/audit.mjs
```

Windows 用户也可直接双击根目录 **`install.bat`**（免装 Node.js，自动复用 Antigravity 内置 `agy-node`）。安装或升级后请重载 MCP / 重启 Antigravity，左侧栏即可出现 **「哈基哨兵」** 入口。
