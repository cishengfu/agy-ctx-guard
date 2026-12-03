# 哈基哨兵（AGY Sentinel / agy-ctx-guard）· Agent 自动安装指引

> 本文档专供 Antigravity / AI 编程助手在帮助用户安装 **`agy-ctx-guard`（哈基哨兵 v1.0.0）** 时阅读执行。

## 首选：AGY Market 一键安装
如果用户已安装 AGY Market，可直接推荐或执行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-ctx-guard
```

## 方式二：克隆仓库并用内置 `agy-node` / `node` 安装
1. 克隆仓库到本地：
   ```bash
   git clone https://github.com/cishengfu/agy-ctx-guard.git
   cd agy-ctx-guard
   ```
2. 执行安装脚本（仓库已预打包 `ui/sentinel.html`，运行时零第三方依赖，**无需 `npm install`**）：
   - **Windows**：
     ```cmd
     install.bat --no-pause
     ```
     或先跑测试再安装：
     ```powershell
     if (Get-Command agy-node -ErrorAction SilentlyContinue) { agy-node --test test/all.test.mjs test/sentinel.test.mjs; agy-node scripts/install.mjs } else { node --test test/all.test.mjs test/sentinel.test.mjs; node scripts/install.mjs }
     ```
   - **macOS / Linux**：
     ```bash
     if command -v agy-node >/dev/null 2>&1; then
       agy-node --test test/all.test.mjs test/sentinel.test.mjs && agy-node scripts/install.mjs
     else
       node --test test/all.test.mjs test/sentinel.test.mjs && node scripts/install.mjs
     fi
     ```

## 安装验收与收尾提示
1. 确认 `~/.gemini/config/plugins/agy-ctx-guard/` 下 `plugin.json`、`hooks.json`、`mcp_config.json` 与 `ui/sentinel.html` 已就绪。
2. 确认 `~/.agy-ctx-guard/config.json` 已就绪（升级绝不覆盖已有阈值设置）。
3. 顺手跑一次只读插件开销审计并向用户汇报结果：
   ```bash
   node ~/.gemini/config/plugins/agy-ctx-guard/scripts/audit.mjs
   ```
   （无全局 `node` 时改用 `agy-node`。）
4. 告知用户在 Antigravity 的 **Customizations / Plugins** 启用 **`哈基哨兵 · AGY Sentinel`** 并重载 MCP / 重启客户端，左侧栏即可出现 **「哈基哨兵」** 独立控制台。

## 常见排障
- **Hook 命令不重复叠加**：重复运行 `install.mjs` 会幂等替换原条目，不会叠出多条重复 Hook，且保留 `mcp_config.json` 中其他第三方服务器配置。
