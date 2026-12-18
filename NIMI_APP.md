# ezBookkeeping

ezBookkeeping is a lightweight, local-first personal bookkeeping application adapted for Nimi Desktop. It pairs ezBookkeeping's Vue 3 financial workspace with an embedded single-binary Go and SQLite backend running privately inside your Nimi profile.

## What You Can Do

- **Track everyday finances locally**: Manage accounts, multi-currency balances, expense and income categories, tags, recurring templates, reconciliation statements, and visual reports.
- **Record entries in plain language**: Open the **AI Bookkeeping Copilot** from the top toolbar to type notes such as `Spent $28.50 on groceries at Trader Joe's`, review the structured transaction draft, adjust account or category if needed, and save directly into your SQLite ledger.
- **Analyze monthly spending**: Switch the Copilot to **Monthly Insights** to review grounded summaries of your accounts, categories, and recent spending trends.
- **Optional receipt OCR**: Upload a receipt image inside the Copilot to extract merchant, date, and totals using a configured OCR model before confirming the entry.
- **Import and export freely**: Import bank statements (CSV, TSV, OFX, QFX, QIF, IIF, Beancount, Firefly III, and more) and export your records whenever you need.

## First Steps

1. Launch **ezBookkeeping** from Nimi Home. Your personal local SQLite ledger, starter wallet account, and preset categories are provisioned automatically with no external server or database setup required.
2. Add accounts or transactions directly using the toolbar controls, or click the **AI Bookkeeping Copilot** button in the top bar.
3. The first time you run an AI action, Nimi will prompt you to connect or choose a model for the **AI Bookkeeping Copilot** (`advisor`) slot.

## AI Model Slots

- **`advisor` (`text.generate`, required for AI features)**: Powers natural-language transaction parsing, categorization suggestions, and monthly spending insights.
- **`ocr` (`document.ocr`, optional)**: Powers local receipt text extraction inside the Copilot dialog. You can use all core bookkeeping and text Copilot features without configuring an OCR model.

## Data Storage & Privacy

- All ledger data is stored locally on your machine inside your Nimi-managed Electron profile directory (`ledger/ezbookkeeping.db` and `ledger/storage/`).
- The local Go backend binds exclusively to an ephemeral loopback port (`127.0.0.1`) authenticated with a per-session host key.
- No third-party telemetry, external update checks, or upstream cloud AI keys are used. Only the text or receipt image you explicitly submit to the Copilot is sent to the model configured in Nimi.

## Limitations

- Single-user local desktop profile mode is enabled by default; multi-user remote hosting, SMTP email verification, and OAuth2 login are disabled in the desktop package.
- AI-generated transaction drafts and financial summaries are suggestions for review and do not constitute professional financial or tax advice.

## Help & Source

- Project repository: https://github.com/nimiplatform/ezbookkeeping
- Issue tracker: https://github.com/nimiplatform/ezbookkeeping/issues
- Upstream project: https://github.com/mayswind/ezbookkeeping
