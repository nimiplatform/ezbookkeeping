# ezBookkeeping 个人记账本

ezBookkeeping 是一款轻量、本地优先的个人财务记账应用，已适配为 Nimi 桌面原生应用。它结合了 ezBookkeeping 的 Vue 3 记账界面与内置的单一 Go + SQLite 后端进程，所有账本数据私密保存在你的 Nimi 配置目录中。

## 核心功能

- **本地个人财务管理**：管理现金/银行/信用卡等多币种账户、收支分类、标签、周期交易模板、对账单以及丰富的收支统计图表。
- **自然语言快速记账**：点击顶部工具栏中的 **AI Bookkeeping Copilot（AI 记账助手）**，输入类似「在 Trader Joe's 买菜花了 28.50 美元」的自然语言描述，AI 会匹配你的账户与分类并生成可编辑的交易草稿，确认后一键写入本地 SQLite 账本。
- **月度消费洞察**：在助手中切换至 **Monthly Insights（月度洞察）**，基于你当前的真实账户余额、分类与近期流水生成消费分析与节流建议。
- **可选票据 OCR 识别**：在助手中上传小票图片，按需调用 OCR 模型提取商户、日期与金额文本，核对后再入账。
- **完整导入导出**：支持 CSV、TSV、OFX、QFX、QIF、IIF 等多种账单格式导入导出，数据完全由你掌控。

## 快速上手

1. 在 Nimi Home 中启动 **ezBookkeeping**。应用会自动在当前 Nimi 桌面配置目录中初始化个人 SQLite 账本、默认钱包账户与常用收支分类，无需手动配置数据库或注册账号。
2. 你可以直接手工记账、管理账户，或点击顶部栏的 **AI 记账助手** 按钮体验自然语言入账与分析。
3. 首次触发 AI 功能时，Nimi 会按需引导你连接 Runtime 或为 `advisor` 槽位选择文本模型。

## AI 模型槽位

- **`advisor`（`text.generate`，使用 AI 功能必填）**：用于自然语言交易解析、分类推荐和月度财务洞察。
- **`ocr`（`document.ocr`，可选）**：用于票据图片文字提取。不配置该槽位不影响手工记账与文本记账助手。

## 数据存储与隐私

- 全部账本数据库与附件保存在 Nimi 托管的本地应用配置目录（`ledger/ezbookkeeping.db` 与 `ledger/storage/`）。
- 内置 Go 后端仅监听本地回环随机端口（`127.0.0.1`），并通过每次启动生成的随机主机密钥与 Electron 主进程通信。
- 已关闭外部遥测与第三方云端直连密钥，仅在你主动触发 AI 操作时将当前提示词或所选账本摘要发送给你在 Nimi 中配置的模型。

## 使用说明与限制

- 桌面版采用单用户本地账本模式，默认停用多用户注册、邮件验证与 OAuth2 登录。
- AI 生成的记账草稿与财务分析仅供参考，入账前请人工核对金额与分类。

## 帮助与开源仓库

- 项目主页：https://github.com/nimiplatform/ezbookkeeping
- 问题反馈：https://github.com/nimiplatform/ezbookkeeping/issues
- 上游项目：https://github.com/mayswind/ezbookkeeping
