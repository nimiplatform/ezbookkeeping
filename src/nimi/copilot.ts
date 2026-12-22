import {
    isNimiConnectionRequiredResult,
    requireNimiRuntime,
    type NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import type {
    NimiDocumentOcr,
    NimiLocalAppArtifactUploadMime,
    NimiLocalAppTextMessage,
} from '@nimiplatform/sdk';

export type CopilotMode = 'entry' | 'insights';
export type DraftTransactionKind = 'expense' | 'income' | 'transfer';

export interface LedgerAccountContext {
    readonly id: string;
    readonly name: string;
    readonly currency: string;
    readonly balanceMinor: number;
}

export interface LedgerCategoryContext {
    readonly id: string;
    readonly name: string;
    readonly parentName?: string;
    readonly type: DraftTransactionKind;
}

export interface LedgerRecentTransactionContext {
    readonly date: string;
    readonly type: DraftTransactionKind;
    readonly amountMinor: number;
    readonly currency: string;
    readonly categoryName: string;
    readonly accountName: string;
    readonly comment: string;
}

export interface LedgerContextSnapshot {
    readonly defaultCurrency: string;
    readonly todayIso: string;
    readonly accounts: readonly LedgerAccountContext[];
    readonly categories: readonly LedgerCategoryContext[];
    readonly recentTransactions: readonly LedgerRecentTransactionContext[];
}

export interface ParsedTransactionDraft {
    readonly type: DraftTransactionKind;
    readonly amount: number;
    readonly currency: string;
    readonly categoryId: string;
    readonly categoryName: string;
    readonly accountId: string;
    readonly accountName: string;
    readonly date: string;
    readonly comment: string;
}

export type CopilotStreamRunResult =
    | {
        readonly status: 'completed';
        readonly text: string;
        readonly draft: ParsedTransactionDraft | null;
    }
    | {
        readonly status: 'canceled';
        readonly text: string;
    }
    | {
        readonly status: 'connection-required';
        readonly blocked: NimiRequireRuntimeBlockedResult;
    }
    | {
        readonly status: 'failed';
        readonly message: string;
        readonly text: string;
    };

export type ReceiptOcrRunResult =
    | {
        readonly status: 'completed';
        readonly text: string;
    }
    | {
        readonly status: 'canceled';
    }
    | {
        readonly status: 'connection-required';
        readonly blocked: NimiRequireRuntimeBlockedResult;
    }
    | {
        readonly status: 'failed';
        readonly message: string;
    };

export const ADVISOR_SLOT_ID = 'advisor';
export const OCR_SLOT_ID = 'ocr';

function formatMinorAmount(minor: number, currency: string): string {
    return `${(minor / 100).toFixed(2)} ${currency}`;
}

export function buildTransactionParseMessages(
    promptText: string,
    ledger: LedgerContextSnapshot,
): NimiLocalAppTextMessage[] {
    const accountLines = ledger.accounts.length > 0
        ? ledger.accounts.map((a) => `- ${a.name} (${a.currency}, id=${a.id})`).join('\n')
        : '- (No accounts available yet)';

    const categoryLines = ledger.categories.length > 0
        ? ledger.categories
            .map((c) => `- [${c.type}] ${c.parentName ? `${c.parentName} > ` : ''}${c.name} (id=${c.id})`)
            .join('\n')
        : '- (No categories available yet)';

    const systemText = [
        'You are the ezBookkeeping AI Bookkeeping Copilot.',
        'Convert the user\'s bookkeeping note or receipt text into a single structured transaction draft grounded in their real accounts and categories.',
        `Today's date is ${ledger.todayIso}. Default currency is ${ledger.defaultCurrency}.`,
        '',
        'Available Accounts:',
        accountLines,
        '',
        'Available Categories:',
        categoryLines,
        '',
        'Respond with ONE concise confirmation sentence followed by a fenced ```json block with this exact schema:',
        '{',
        '  "type": "expense" | "income" | "transfer",',
        '  "amount": 28.50,',
        '  "currency": "USD",',
        '  "categoryName": "Groceries",',
        '  "categoryId": "<matching id from Available Categories or empty string>",',
        '  "accountName": "Personal Wallet",',
        '  "accountId": "<matching id from Available Accounts or empty string>",',
        '  "date": "YYYY-MM-DD",',
        '  "comment": "Trader Joe\'s groceries"',
        '}',
        'Always use a positive decimal number for "amount". Match the most accurate category and account from the lists above.',
    ].join('\n');

    return [
        { role: 'system', text: systemText },
        { role: 'user', text: promptText.trim() },
    ];
}

export function buildInsightsMessages(
    promptText: string,
    ledger: LedgerContextSnapshot,
): NimiLocalAppTextMessage[] {
    const accountSummary = ledger.accounts.length > 0
        ? ledger.accounts.map((a) => `- ${a.name}: ${formatMinorAmount(a.balanceMinor, a.currency)}`).join('\n')
        : '- No accounts recorded yet';

    const categoryTotals = new Map<string, number>();
    let totalExpenseMinor = 0;
    let totalIncomeMinor = 0;

    for (const tx of ledger.recentTransactions) {
        if (tx.type === 'expense') {
            totalExpenseMinor += tx.amountMinor;
            categoryTotals.set(tx.categoryName, (categoryTotals.get(tx.categoryName) ?? 0) + tx.amountMinor);
        } else if (tx.type === 'income') {
            totalIncomeMinor += tx.amountMinor;
        }
    }

    const topCategories = [...categoryTotals.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, minor]) => `- ${name}: ${formatMinorAmount(minor, ledger.defaultCurrency)}`)
        .join('\n') || '- No recent expense transactions';

    const recentLines = ledger.recentTransactions
        .slice(0, 20)
        .map((tx) => `- ${tx.date} | ${tx.type} | ${formatMinorAmount(tx.amountMinor, tx.currency)} | ${tx.categoryName} | ${tx.accountName}${tx.comment ? ` | ${tx.comment}` : ''}`)
        .join('\n') || '- No recent transactions yet';

    const systemText = [
        'You are the ezBookkeeping AI Bookkeeping Copilot providing personal financial insights grounded strictly in the user\'s local ledger snapshot below.',
        `Today is ${ledger.todayIso}. Default currency is ${ledger.defaultCurrency}.`,
        'Give concise, practical observations, category breakdowns, and actionable saving ideas. Do not invent transactions that are not in the snapshot.',
        '',
        'Accounts:',
        accountSummary,
        '',
        `Recent Totals: Income ${formatMinorAmount(totalIncomeMinor, ledger.defaultCurrency)}, Expense ${formatMinorAmount(totalExpenseMinor, ledger.defaultCurrency)}, Net ${formatMinorAmount(totalIncomeMinor - totalExpenseMinor, ledger.defaultCurrency)}`,
        '',
        'Top Expense Categories:',
        topCategories,
        '',
        'Recent Ledger Entries:',
        recentLines,
    ].join('\n');

    const question = promptText.trim() || 'Summarize my recent spending patterns and suggest two practical ways to save money this month.';

    return [
        { role: 'system', text: systemText },
        { role: 'user', text: question },
    ];
}

function normalizeText(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, ' ').trim();
}

const CATEGORY_KEYWORD_HINTS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
    [/grocer|supermarket|trader joe|whole foods|costco|market|菜|超市/iu, ['groceries', 'food', 'food & drink']],
    [/coffee|starbucks|cafe|latte|tea|snack|奶茶|咖啡/iu, ['coffee & snacks', 'drink', 'food & drink']],
    [/dinner|lunch|breakfast|restaurant|burger|pizza|sushi|meal|餐厅|外卖|饭/iu, ['dining', 'food', 'food & drink']],
    [/uber|lyft|taxi|grab|didi|打车/iu, ['ride share', 'transportation']],
    [/gas|fuel|petrol|shell|chevron|加油/iu, ['fuel', 'transportation']],
    [/subway|metro|bus|train|transit|bart|地铁|公交/iu, ['public transit', 'transportation']],
    [/rent|mortgage|房租|房贷/iu, ['rent & mortgage', 'housing & utilities']],
    [/electric|water|utility|utilities|gas bill|水电/iu, ['electricity & water', 'housing & utilities']],
    [/internet|wifi|broadband|phone bill|网费|话费/iu, ['internet', 'housing & utilities']],
    [/netflix|spotify|icloud|subscription|会员|订阅/iu, ['subscriptions', 'entertainment']],
    [/pharmacy|cvs|walgreens|medicine|药/iu, ['pharmacy', 'health & wellness']],
    [/doctor|hospital|clinic|dental|医院|看病/iu, ['medical', 'health & wellness']],
    [/gym|fitness|yoga|健身/iu, ['fitness', 'health & wellness']],
    [/salary|paycheck|payroll|wages|工资|薪水/iu, ['salary', 'occupational income']],
    [/bonus|奖金/iu, ['bonus', 'occupational income']],
    [/freelance|consulting|外包|兼职/iu, ['freelance', 'occupational income']],
    [/transfer|repay|credit card payment|转账|还款/iu, ['account transfer', 'card repayment', 'general transfer']],
];

function findBestCategory(
    type: DraftTransactionKind,
    candidateId: string | undefined,
    candidateName: string | undefined,
    contextText: string,
    categories: readonly LedgerCategoryContext[],
): LedgerCategoryContext | null {
    const typed = categories.filter((c) => c.type === type);
    const pool = typed.length > 0 ? typed : categories;
    if (pool.length === 0) {
        return null;
    }

    if (candidateId) {
        const byId = pool.find((c) => c.id === candidateId);
        if (byId) return byId;
    }

    if (candidateName) {
        const needle = normalizeText(candidateName);
        const exact = pool.find((c) => normalizeText(c.name) === needle);
        if (exact) return exact;
        const partial = pool.find((c) => {
            const full = normalizeText(`${c.parentName ?? ''} ${c.name}`);
            return full.includes(needle) || needle.includes(normalizeText(c.name));
        });
        if (partial) return partial;
    }

    const combinedText = `${candidateName ?? ''} ${contextText}`;
    for (const [pattern, preferredNames] of CATEGORY_KEYWORD_HINTS) {
        if (!pattern.test(combinedText)) continue;
        for (const targetName of preferredNames) {
            const normalizedTarget = normalizeText(targetName);
            const matched = pool.find((c) => normalizeText(c.name) === normalizedTarget || normalizeText(c.parentName ?? '') === normalizedTarget);
            if (matched) return matched;
        }
    }

    return pool[0] ?? null;
}

function findBestAccount(
    candidateId: string | undefined,
    candidateName: string | undefined,
    accounts: readonly LedgerAccountContext[],
): LedgerAccountContext | null {
    if (accounts.length === 0) {
        return null;
    }
    if (candidateId) {
        const byId = accounts.find((a) => a.id === candidateId);
        if (byId) return byId;
    }
    if (candidateName) {
        const needle = normalizeText(candidateName);
        const exact = accounts.find((a) => normalizeText(a.name) === needle);
        if (exact) return exact;
        const partial = accounts.find((a) => {
            const normalized = normalizeText(a.name);
            return normalized.includes(needle) || needle.includes(normalized);
        });
        if (partial) return partial;
    }
    return accounts[0] ?? null;
}

function extractJsonObjectFromText(rawText: string): Record<string, unknown> | null {
    const fencedMatches = [...rawText.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)];
    for (const match of fencedMatches) {
        const body = match[1]?.trim();
        if (!body) continue;
        try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // Try next block.
        }
    }

    const firstBrace = rawText.indexOf('{');
    const lastBrace = rawText.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
            const parsed = JSON.parse(rawText.slice(firstBrace, lastBrace + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            return null;
        }
    }

    return null;
}

function normalizeDraftType(raw: unknown, hintText: string): DraftTransactionKind {
    if (typeof raw === 'string') {
        const lower = raw.trim().toLowerCase();
        if (lower === 'income') return 'income';
        if (lower === 'transfer') return 'transfer';
        if (lower === 'expense') return 'expense';
    }
    if (/\b(earned|received|salary|income|paycheck|bonus|dividend|refund|工资|收入|报销)\b/iu.test(hintText)) {
        return 'income';
    }
    if (/\b(transferred|transfer|repaid|repayment|转账|还款)\b/iu.test(hintText)) {
        return 'transfer';
    }
    return 'expense';
}

function parsePositiveAmount(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return Math.round(raw * 100) / 100;
    }
    if (typeof raw === 'string') {
        const cleaned = raw.replace(/[^0-9.,-]/gu, '').replace(/,/gu, '');
        const parsed = Number.parseFloat(cleaned);
        if (Number.isFinite(parsed) && parsed > 0) {
            return Math.round(parsed * 100) / 100;
        }
    }
    return null;
}

function extractAmountFromFreeText(text: string): number | null {
    const currencyMatch = text.match(/(?:[$€£¥]|USD|EUR|GBP|CNY|RMB)\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/iu);
    if (currencyMatch?.[1]) {
        return parsePositiveAmount(currencyMatch[1]);
    }
    const suffixMatch = text.match(/([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*(?:dollars?|usd|eur|gbp|cny|rmb|元|块)/iu);
    if (suffixMatch?.[1]) {
        return parsePositiveAmount(suffixMatch[1]);
    }
    const decimalMatch = text.match(/\b([0-9]+\.[0-9]{1,2})\b/u);
    if (decimalMatch?.[1]) {
        return parsePositiveAmount(decimalMatch[1]);
    }
    return null;
}

function normalizeIsoDate(raw: unknown, fallbackIso: string): string {
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(raw.trim())) {
        return raw.trim();
    }
    return fallbackIso;
}

export function parseTransactionDraftFromOutput(
    rawOutput: string,
    ledger: LedgerContextSnapshot,
    fallbackPrompt = '',
): ParsedTransactionDraft | null {
    const parsedJson = extractJsonObjectFromText(rawOutput);
    const contextText = `${fallbackPrompt} ${rawOutput}`;

    if (parsedJson) {
        const amount = parsePositiveAmount(parsedJson['amount']) ?? extractAmountFromFreeText(contextText);
        if (amount === null) {
            return null;
        }

        const type = normalizeDraftType(parsedJson['type'], contextText);
        const matchedCategory = findBestCategory(
            type,
            typeof parsedJson['categoryId'] === 'string' ? parsedJson['categoryId'] : undefined,
            typeof parsedJson['categoryName'] === 'string' ? parsedJson['categoryName'] : undefined,
            contextText,
            ledger.categories,
        );
        const matchedAccount = findBestAccount(
            typeof parsedJson['accountId'] === 'string' ? parsedJson['accountId'] : undefined,
            typeof parsedJson['accountName'] === 'string' ? parsedJson['accountName'] : undefined,
            ledger.accounts,
        );
        const comment = typeof parsedJson['comment'] === 'string' && parsedJson['comment'].trim()
            ? parsedJson['comment'].trim().slice(0, 255)
            : fallbackPrompt.trim().slice(0, 255);
        const currency = typeof parsedJson['currency'] === 'string' && /^[A-Z]{3}$/u.test(parsedJson['currency'].trim().toUpperCase())
            ? parsedJson['currency'].trim().toUpperCase()
            : (matchedAccount?.currency || ledger.defaultCurrency);

        return {
            type,
            amount,
            currency,
            categoryId: matchedCategory?.id ?? '',
            categoryName: matchedCategory?.name ?? (typeof parsedJson['categoryName'] === 'string' ? parsedJson['categoryName'] : ''),
            accountId: matchedAccount?.id ?? '',
            accountName: matchedAccount?.name ?? (typeof parsedJson['accountName'] === 'string' ? parsedJson['accountName'] : ''),
            date: normalizeIsoDate(parsedJson['date'], ledger.todayIso),
            comment,
        };
    }

    const fallbackAmount = extractAmountFromFreeText(fallbackPrompt || rawOutput);
    if (fallbackAmount === null) {
        return null;
    }

    const type = normalizeDraftType(undefined, contextText);
    const matchedCategory = findBestCategory(type, undefined, undefined, contextText, ledger.categories);
    const matchedAccount = findBestAccount(undefined, undefined, ledger.accounts);

    return {
        type,
        amount: fallbackAmount,
        currency: matchedAccount?.currency || ledger.defaultCurrency,
        categoryId: matchedCategory?.id ?? '',
        categoryName: matchedCategory?.name ?? '',
        accountId: matchedAccount?.id ?? '',
        accountName: matchedAccount?.name ?? '',
        date: ledger.todayIso,
        comment: (fallbackPrompt || rawOutput).trim().slice(0, 255),
    };
}

export function formatDocumentOcrText(ocr: NimiDocumentOcr | undefined): string {
    if (!ocr || !Array.isArray(ocr.words) || ocr.words.length === 0) {
        return '';
    }

    const sorted = [...ocr.words].sort((a, b) => {
        if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
        if (a.lineIndex !== b.lineIndex) return a.lineIndex - b.lineIndex;
        return a.box.x1 - b.box.x1;
    });

    const lines: string[] = [];
    let currentKey = '';
    let currentTokens: string[] = [];

    for (const word of sorted) {
        const key = `${word.blockIndex}:${word.lineIndex}`;
        const token = word.text.trim();
        if (!token) continue;
        if (key !== currentKey) {
            if (currentTokens.length > 0) {
                lines.push(currentTokens.join(' '));
            }
            currentKey = key;
            currentTokens = [token];
        } else {
            currentTokens.push(token);
        }
    }

    if (currentTokens.length > 0) {
        lines.push(currentTokens.join(' '));
    }

    return lines.join('\n').trim();
}

export interface RunBookkeepingCopilotStreamOptions {
    readonly mode: CopilotMode;
    readonly promptText: string;
    readonly ledgerContext: LedgerContextSnapshot;
    readonly signal?: AbortSignal;
    readonly onDelta?: (accumulatedText: string) => void;
    readonly requireRuntime?: typeof requireNimiRuntime;
}

export async function runBookkeepingCopilotStream(
    options: RunBookkeepingCopilotStreamOptions,
): Promise<CopilotStreamRunResult> {
    const requireRuntime = options.requireRuntime ?? requireNimiRuntime;
    const runtimeResult = await requireRuntime({
        feature: 'AI Bookkeeping Copilot',
        action: 'ai',
        slotId: ADVISOR_SLOT_ID,
    });

    if (isNimiConnectionRequiredResult(runtimeResult)) {
        return {
            status: 'connection-required',
            blocked: runtimeResult,
        };
    }

    if (!runtimeResult.ok) {
        return {
            status: 'failed',
            message: 'Nimi Runtime is unavailable.',
            text: '',
        };
    }

    const { scope } = runtimeResult;
    const messages = options.mode === 'entry'
        ? buildTransactionParseMessages(options.promptText, options.ledgerContext)
        : buildInsightsMessages(options.promptText, options.ledgerContext);

    if (options.signal?.aborted || scope.signal.aborted) {
        return { status: 'canceled', text: '' };
    }

    const stream = await scope.client.ai.text.streamTurn({
        selection: { slotId: ADVISOR_SLOT_ID },
        messages,
        temperature: options.mode === 'entry' ? 0.15 : 0.4,
        maxTokens: 1200,
    });

    let accumulated = '';
    let canceled = false;

    const cancelStream = (): void => {
        if (canceled) return;
        canceled = true;
        void Promise.resolve(stream.cancel()).catch(() => undefined);
    };

    options.signal?.addEventListener('abort', cancelStream, { once: true });
    scope.signal.addEventListener('abort', cancelStream, { once: true });

    try {
        for await (const event of stream) {
            if (canceled || options.signal?.aborted || scope.signal.aborted) {
                cancelStream();
                return { status: 'canceled', text: accumulated };
            }

            if (event.type === 'delta') {
                accumulated += event.text;
                options.onDelta?.(accumulated);
            } else if (event.type === 'failed') {
                return {
                    status: 'failed',
                    message: event.actionHint || event.reasonCode || 'AI generation failed.',
                    text: accumulated,
                };
            } else if (event.type === 'completed') {
                break;
            }
        }

        if (canceled || options.signal?.aborted || scope.signal.aborted) {
            return { status: 'canceled', text: accumulated };
        }

        const draft = options.mode === 'entry'
            ? parseTransactionDraftFromOutput(accumulated, options.ledgerContext, options.promptText)
            : null;

        return {
            status: 'completed',
            text: accumulated,
            draft,
        };
    } catch (error) {
        if (canceled || options.signal?.aborted || scope.signal.aborted) {
            return { status: 'canceled', text: accumulated };
        }
        return {
            status: 'failed',
            message: error instanceof Error ? error.message : 'AI request failed.',
            text: accumulated,
        };
    } finally {
        options.signal?.removeEventListener('abort', cancelStream);
        scope.signal.removeEventListener('abort', cancelStream);
    }
}

export interface RunReceiptOcrOptions {
    readonly fileBytes: Uint8Array;
    readonly mimeType: Extract<NimiLocalAppArtifactUploadMime, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'>;
    readonly signal?: AbortSignal;
    readonly requireRuntime?: typeof requireNimiRuntime;
}

export async function runReceiptOcr(options: RunReceiptOcrOptions): Promise<ReceiptOcrRunResult> {
    const requireRuntime = options.requireRuntime ?? requireNimiRuntime;
    const runtimeResult = await requireRuntime({
        feature: 'Receipt OCR Extractor',
        action: 'ai',
        slotId: OCR_SLOT_ID,
    });

    if (isNimiConnectionRequiredResult(runtimeResult)) {
        return {
            status: 'connection-required',
            blocked: runtimeResult,
        };
    }

    if (!runtimeResult.ok) {
        return {
            status: 'failed',
            message: 'Nimi Runtime is unavailable.',
        };
    }

    const { scope } = runtimeResult;
    if (options.signal?.aborted || scope.signal.aborted) {
        return { status: 'canceled' };
    }

    let activeJobId: string | null = null;
    let canceled = false;

    const handleAbort = (): void => {
        canceled = true;
        if (activeJobId) {
            void scope.client.ai.scenarioJobs.cancel(activeJobId, 'user-canceled').catch(() => undefined);
        }
    };

    options.signal?.addEventListener('abort', handleAbort, { once: true });
    scope.signal.addEventListener('abort', handleAbort, { once: true });

    try {
        const uploaded = await scope.client.ai.artifacts.uploadStream({
            body: options.fileBytes,
            mimeType: options.mimeType,
            signal: options.signal,
        });

        if (canceled || options.signal?.aborted || scope.signal.aborted) {
            return { status: 'canceled' };
        }

        const submitted = await scope.client.ai.scenarioJobs.submit(
            {
                type: 'document-ocr',
                imageArtifactId: uploaded.artifactId,
                languages: ['en', 'zh'],
            },
            {
                selection: { slotId: OCR_SLOT_ID },
            },
        );
        activeJobId = submitted.job.jobId;

        const subscription = await scope.client.ai.scenarioJobs.subscribe(activeJobId);
        const cancelSubscription = (): void => {
            void Promise.resolve(subscription.cancel()).catch(() => undefined);
        };
        options.signal?.addEventListener('abort', cancelSubscription, { once: true });
        scope.signal.addEventListener('abort', cancelSubscription, { once: true });

        try {
            for await (const event of subscription) {
                if (canceled || options.signal?.aborted || scope.signal.aborted) {
                    return { status: 'canceled' };
                }
                if (event.eventType === 'completed') {
                    break;
                }
                if (event.eventType === 'failed' || event.eventType === 'canceled' || event.eventType === 'timeout') {
                    return event.eventType === 'canceled'
                        ? { status: 'canceled' }
                        : { status: 'failed', message: `Receipt OCR ${event.eventType}.` };
                }
            }
        } finally {
            options.signal?.removeEventListener('abort', cancelSubscription);
            scope.signal.removeEventListener('abort', cancelSubscription);
        }

        if (canceled || options.signal?.aborted || scope.signal.aborted) {
            return { status: 'canceled' };
        }

        const jobResult = await scope.client.ai.scenarioJobs.get(activeJobId);
        const extractedText = formatDocumentOcrText(jobResult.documentOcr);
        if (!extractedText) {
            return {
                status: 'failed',
                message: 'No readable text was detected in the receipt image.',
            };
        }

        return {
            status: 'completed',
            text: extractedText,
        };
    } catch (error) {
        if (canceled || options.signal?.aborted || scope.signal.aborted) {
            return { status: 'canceled' };
        }
        return {
            status: 'failed',
            message: error instanceof Error ? error.message : 'Receipt OCR failed.',
        };
    } finally {
        options.signal?.removeEventListener('abort', handleAbort);
        scope.signal.removeEventListener('abort', handleAbort);
    }
}
