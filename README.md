<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基的上下文哨兵 · AGY Context Guard" />
  <h1>哈基的上下文哨兵 · AGY Context Guard</h1>
  <p>零依赖、零常驻进程的 <strong>Google Antigravity</strong> 上下文水位自动提醒插件</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.1.0-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/deps-zero-purple?style=flat-square" alt="zero-deps" />
  </p>
</div>

在长对话开始变慢、高倍消耗额度与稀释注意力之前，自动读出真实 Token 水位并在对话框里分档预警，帮你踩准执行 `/compact`、调用 `billion-context` 或开新会话接力的最佳时机。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性

1. **黄金舒适区双标尺**：
   - 取 `min(模型物理窗口, 黄金舒适上限)` 作为有效预算（默认 `comfortCap = 400,000` tokens）；
   - 大窗模型（如 512K / 1M）默认按 **400K** 性价比甜点区划分三档红线（🟡 60% = 240K / 🟠 75% = 300K / 🔴 90% = 360K）；小窗模型（如 128K / 200K）自动按实际物理窗口比例计算。
2. **100% 宿主兼容的分档提醒（绿静默 + 黄/橙/红精确附注，单轮防刷屏）**：
   - 默认采用 `deliveryMode: "ai"`（经实机验证 100% 兼容 Antigravity `PreInvocation` 协议）：仅在跨入黄/橙/红档的必要节点注入约 60 字精确指标通知 AI 在回答末尾附带醒目引用条，绿灯期与工具循环零注入；同时保留 `"hybrid"` 模式可按需尝试 `metadata.user_markdown` 内联条；
   - **绿灯（<60%）**：静默零打扰；
   - **黄灯（≥60%）**：首次进区或再涨 10% 时温和提醒；
   - **橙灯（≥75%）**：进区、再涨 8% 或每隔 3 轮提醒收口；
   - **红灯（≥90%）**：**每轮新用户输入**必提醒，且每隔 2 轮催促 AI 顺手整理 2–3 行简明交接以便立刻开新会话或压缩。
3. **精准实测读数 + 单轮防刷屏**：
   - 只读读取会话 `transcript` 尾部最新 `PLANNER_RESPONSE` 的真实 `input_tokens + cache_read_tokens` 与缓存命中率；
   - 同一次用户输入触发多步工具调用时不会连环刷屏，仅跨档升级才补充提示；
   - 检测到上下文被 `/compact` 或 `billion-context` 释放回落（降至高位 65% 以下）时自动重置档位并提示回落。
4. **生态联动与未来扩展预留**：
   - 自动检测本机是否安装 `agy-memory`（哈基秘书）或开启 `billion-context`，按环境生成贴合的行动建议；
   - 每次对话预调用与结束时原子写入 `~/.agy-ctx-guard/latest-status.json`（含准确 Token、缓存命中率、双百分比与档位），预留给未来桌面/侧栏挂件直接读取。

## 快速安装

```bash
# 运行全量单元测试（纯临时目录隔离）
node --test test/all.test.mjs

# 安装到 ~/.gemini/config/plugins/agy-ctx-guard 并幂等初始化 ~/.agy-ctx-guard/config.json
node scripts/install.mjs
```

安装后可在 Antigravity 的 **Customizations / Plugins** 中看到 **`哈基的上下文哨兵 · AGY Context Guard`**，新开会话自动生效。

## 配置说明（`~/.agy-ctx-guard/config.json`）

所有参数均可随时编辑 `~/.agy-ctx-guard/config.json` 自定义（升级插件绝不覆盖）：
- `deliveryMode`：投递模式，默认 `"ai"`（100% 兼容纯 `systemMessage` 让 AI 在回复末尾附精确水位条）；可选 `"hybrid"`（尝试附加 `metadata.user_markdown` 通道）；
- `comfortCap`：黄金舒适上限（默认 `400000`）；
- `thresholds`：`{ "yellow": 0.6, "orange": 0.75, "red": 0.9 }`；
- `redAiIntervalTurns`：红灯期通知 AI 提醒的轮次间隔（默认 `2`）；
- `enableUserBanner` / `enableAiNotice` / `enableCompactReliefBanner`：各提醒通道独立开关；
- `modelWindows`：各模型前缀对应的物理窗口大小映射；
- `integrations`：`{ "agyMemory": "auto", "billionContext": "auto" }`。

## 卸载方式

1. 删除 `~/.gemini/config/plugins/agy-ctx-guard/`（或在 Antigravity Customizations 中禁用/卸载）。
2. 如需清理配置与状态快照，删除 `~/.agy-ctx-guard/`。

## Antigravity 开源插件家族与联动

- [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard)：哈基的上下文哨兵 · 上下文保护与无缝续接守卫（**本项目**，高水位时自动检测并协同 `agy-memory` 提示记忆收口）
- [`farsight`](https://github.com/cishengfu/farsight)：哈基的远视主义 · 小步快跑但先看终局的架构协作约束
- [`agy-memory`](https://github.com/cishengfu/agy-memory)：哈基秘书 · 跨工作区长期记忆、跨区主题双链与清醒梦体检（与本项目协同提醒长会话收口沉淀）
- [`agy-pocket`](https://github.com/cishengfu/agy-pocket)：随身哈基米 · U 盘端到端加密便携随身包与借机清痕还原（支持打包同步家族插件配置与数据）
- [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad)：哈基随笔 · 零 Hook 侧边栏灵感暂存本与影子置顶小抄（与 `agy-memory` 联动防走歪，支持接收 `agy-pulse` 情报转存）
- [`agy-pulse`](https://github.com/cishengfu/agy-pulse)：哈基信使 · 零 Token 主动情报巡检、永久侧边栏消息流与双模对话（侧边栏消息流不占用主会话上下文，直聊可只读参考 `agy-memory` / `agy-scratchpad` 摘要）
