# Changelog

All notable changes to `agy-ctx-guard` (哈基哨兵 · AGY Sentinel) are documented in this file.

## [1.1.2] - 2026-12-31

### Fixed
- **会话快照保护与真实回执校验**：限制快照裁剪归属并兼容旧格式；移除普通命令和孤立退出码兜底，按实际校验与当前会话生成 ReceiptV1 回执，切换会话时清空旧回执、工作区和复制状态。
- **脱敏、安装绑定与提醒精简**：补齐 Cookie 及带空格赋值脱敏，重装时沿用合法数据绑定，精简三档 AI 上下文提醒中的重复指标；同步构建单文件面板与定向回归测试。
