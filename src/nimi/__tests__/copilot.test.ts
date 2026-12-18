import { describe, expect, it, vi } from 'vitest';
import { NIMI_CONNECTION_REQUIRED_REASON_CODE } from '@nimiplatform/app-shell';

vi.hoisted(() => {
    if (typeof globalThis.window === 'undefined') {
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                location: { pathname: '/', origin: 'http://127.0.0.1:4425', href: 'http://127.0.0.1:4425/' },
            },
        });
    }
});

import {
    ADVISOR_SLOT_ID,
    OCR_SLOT_ID,
    buildInsightsMessages,
    buildTransactionParseMessages,
    formatDocumentOcrText,
    parseTransactionDraftFromOutput,
    runBookkeepingCopilotStream,
    runReceiptOcr,
    type LedgerContextSnapshot,
} from '../copilot.ts';
import { ensureLocalPersonalSession } from '../local-session.ts';

const SAMPLE_LEDGER: LedgerContextSnapshot = {
    defaultCurrency: 'USD',
    todayIso: '2026-12-18',
    accounts: [
        { id: 'acc-wallet', name: 'Personal Wallet', currency: 'USD', balanceMinor: 125000 },
        { id: 'acc-card', name: 'Sapphire Credit Card', currency: 'USD', balanceMinor: -34000 },
    ],
    categories: [
        { id: 'cat-groceries', name: 'Groceries', parentName: 'Food & Drink', type: 'expense' },
        { id: 'cat-coffee', name: 'Coffee & Snacks', parentName: 'Food & Drink', type: 'expense' },
        { id: 'cat-transit', name: 'Public Transit', parentName: 'Transportation', type: 'expense' },
        { id: 'cat-salary', name: 'Salary', parentName: 'Occupational Income', type: 'income' },
        { id: 'cat-transfer', name: 'Account Transfer', parentName: 'General Transfer', type: 'transfer' },
    ],
    recentTransactions: [
        {
            date: '2026-12-15',
            type: 'expense',
            amountMinor: 4250,
            currency: 'USD',
            categoryName: 'Food & Drink / Groceries',
            accountName: 'Personal Wallet',
            comment: 'Weekly market run',
        },
        {
            date: '2026-12-01',
            type: 'income',
            amountMinor: 320000,
            currency: 'USD',
            categoryName: 'Occupational Income / Salary',
            accountName: 'Personal Wallet',
            comment: 'Monthly paycheck',
        },
    ],
};

describe('Nimi AI Bookkeeping Copilot prompt grounding & parser', () => {
    it('grounds transaction parse prompts with real accounts, categories, currency, and date', () => {
        const messages = buildTransactionParseMessages(
            "Spent $28.50 on groceries at Trader Joe's",
            SAMPLE_LEDGER,
        );
        expect(messages).toHaveLength(2);
        expect(messages[0]?.role).toBe('system');
        expect(messages[0]?.text).toContain('Personal Wallet (USD, id=acc-wallet)');
        expect(messages[0]?.text).toContain('[expense] Food & Drink > Groceries (id=cat-groceries)');
        expect(messages[0]?.text).toContain('2026-12-18');
        expect(messages[1]).toEqual({
            role: 'user',
            text: "Spent $28.50 on groceries at Trader Joe's",
        });
    });

    it('grounds monthly insights prompts with account balances and computed category totals', () => {
        const messages = buildInsightsMessages('How is my spending this month?', SAMPLE_LEDGER);
        expect(messages[0]?.text).toContain('Personal Wallet: 1250.00 USD');
        expect(messages[0]?.text).toContain('Income 3200.00 USD, Expense 42.50 USD, Net 3157.50 USD');
        expect(messages[0]?.text).toContain('Food & Drink / Groceries: 42.50 USD');
        expect(messages[1]?.text).toBe('How is my spending this month?');
    });

    it('parses fenced JSON transaction draft and matches real account/category IDs', () => {
        const llmOutput = [
            "Recorded a $28.50 groceries expense at Trader Joe's.",
            '```json',
            JSON.stringify({
                type: 'expense',
                amount: 28.5,
                currency: 'USD',
                categoryName: 'Groceries',
                categoryId: 'cat-groceries',
                accountName: 'Personal Wallet',
                accountId: 'acc-wallet',
                date: '2026-12-18',
                comment: "Trader Joe's groceries",
            }),
            '```',
        ].join('\n');

        const draft = parseTransactionDraftFromOutput(llmOutput, SAMPLE_LEDGER);
        expect(draft).toEqual({
            type: 'expense',
            amount: 28.5,
            currency: 'USD',
            categoryId: 'cat-groceries',
            categoryName: 'Groceries',
            accountId: 'acc-wallet',
            accountName: 'Personal Wallet',
            date: '2026-12-18',
            comment: "Trader Joe's groceries",
        });
    });

    it('falls back deterministically when model response omits JSON block', () => {
        const draft = parseTransactionDraftFromOutput(
            'Sure, logging your coffee purchase.',
            SAMPLE_LEDGER,
            'Paid $6.75 for Starbucks latte',
        );
        expect(draft).not.toBeNull();
        expect(draft?.type).toBe('expense');
        expect(draft?.amount).toBe(6.75);
        expect(draft?.categoryId).toBe('cat-coffee');
        expect(draft?.accountId).toBe('acc-wallet');
    });

    it('parses income notes and returns null when no positive amount exists', () => {
        const incomeDraft = parseTransactionDraftFromOutput(
            'Got it.',
            SAMPLE_LEDGER,
            'Received $2400 salary deposit',
        );
        expect(incomeDraft?.type).toBe('income');
        expect(incomeDraft?.amount).toBe(2400);
        expect(incomeDraft?.categoryId).toBe('cat-salary');

        const missingAmount = parseTransactionDraftFromOutput('No numbers here', SAMPLE_LEDGER, 'hello');
        expect(missingAmount).toBeNull();
    });
});

describe('Nimi AI Bookkeeping Copilot runtime guard, streaming, and cancel', () => {
    it('cancels cleanly with connection-required when runtime is not connected', async () => {
        const requireRuntime = vi.fn().mockResolvedValue({
            ok: false,
            reason: 'disconnected',
            reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
            prompted: true,
            slotId: ADVISOR_SLOT_ID,
        });

        const result = await runBookkeepingCopilotStream({
            mode: 'entry',
            promptText: 'Spent $12 on lunch',
            ledgerContext: SAMPLE_LEDGER,
            requireRuntime,
        });

        expect(requireRuntime).toHaveBeenCalledWith({
            feature: 'AI Bookkeeping Copilot',
            action: 'ai',
            slotId: ADVISOR_SLOT_ID,
        });
        expect(result.status).toBe('connection-required');
    });

    it('streams delta chunks and extracts structured draft on completion', async () => {
        const deltas: string[] = [];
        const cancelMock = vi.fn();
        const streamTurnMock = vi.fn().mockResolvedValue({
            cancel: cancelMock,
            async *[Symbol.asyncIterator]() {
                yield { type: 'delta', sequence: '1', traceId: 't1', itemIndex: 0, text: 'Parsed entry.\n```json\n' };
                yield {
                    type: 'delta',
                    sequence: '2',
                    traceId: 't1',
                    itemIndex: 0,
                    text: '{"type":"expense","amount":28.5,"categoryName":"Groceries","comment":"Trader Joe\'s"}\n```',
                };
                yield { type: 'completed', sequence: '3', traceId: 't1', finishReason: 'stop' };
            },
        });

        const scopeController = new AbortController();
        const requireRuntime = vi.fn().mockResolvedValue({
            ok: true,
            scope: {
                signal: scopeController.signal,
                client: { ai: { text: { streamTurn: streamTurnMock } } },
            },
        });

        const result = await runBookkeepingCopilotStream({
            mode: 'entry',
            promptText: "Spent $28.50 on groceries at Trader Joe's",
            ledgerContext: SAMPLE_LEDGER,
            onDelta: (text) => deltas.push(text),
            requireRuntime,
        });

        expect(streamTurnMock).toHaveBeenCalledWith(
            expect.objectContaining({
                selection: { slotId: ADVISOR_SLOT_ID },
            }),
        );
        expect(deltas.length).toBe(2);
        expect(result.status).toBe('completed');
        if (result.status === 'completed') {
            expect(result.draft?.amount).toBe(28.5);
            expect(result.draft?.categoryId).toBe('cat-groceries');
            expect(result.draft?.accountId).toBe('acc-wallet');
        }
        expect(cancelMock).not.toHaveBeenCalled();
    });

    it('invokes stream.cancel() immediately when caller AbortSignal aborts', async () => {
        const cancelMock = vi.fn();
        const abortController = new AbortController();
        const streamTurnMock = vi.fn().mockResolvedValue({
            cancel: cancelMock,
            async *[Symbol.asyncIterator]() {
                yield { type: 'delta', sequence: '1', traceId: 't2', itemIndex: 0, text: 'Partial...' };
                abortController.abort();
                yield { type: 'delta', sequence: '2', traceId: 't2', itemIndex: 0, text: 'Should not process' };
            },
        });

        const requireRuntime = vi.fn().mockResolvedValue({
            ok: true,
            scope: {
                signal: new AbortController().signal,
                client: { ai: { text: { streamTurn: streamTurnMock } } },
            },
        });

        const result = await runBookkeepingCopilotStream({
            mode: 'insights',
            promptText: 'Analyze my spending',
            ledgerContext: SAMPLE_LEDGER,
            signal: abortController.signal,
            requireRuntime,
        });

        expect(cancelMock).toHaveBeenCalledTimes(1);
        expect(result.status).toBe('canceled');
        if (result.status === 'canceled') {
            expect(result.text).toBe('Partial...');
        }
    });
});

describe('Nimi Receipt OCR integration', () => {
    it('reconstructs ordered receipt lines from DocumentOcr words', () => {
        const text = formatDocumentOcrText({
            imageArtifactId: 'art-1',
            width: 800,
            height: 1200,
            words: [
                { text: '28.50', blockIndex: 1, lineIndex: 1, box: { x1: 200, y1: 100, x2: 260, y2: 120 } },
                { text: 'TOTAL', blockIndex: 1, lineIndex: 1, box: { x1: 20, y1: 100, x2: 90, y2: 120 } },
                { text: "JOE'S", blockIndex: 0, lineIndex: 0, box: { x1: 100, y1: 10, x2: 180, y2: 30 } },
                { text: 'TRADER', blockIndex: 0, lineIndex: 0, box: { x1: 10, y1: 10, x2: 90, y2: 30 } },
            ],
        });
        expect(text).toBe("TRADER JOE'S\nTOTAL 28.50");
    });

    it('uploads artifact, submits document-ocr job on ocr slot, and returns extracted text', async () => {
        const uploadStream = vi.fn().mockResolvedValue({ artifactId: 'art-receipt-1', sizeBytes: 4, mimeType: 'image/png' });
        const submit = vi.fn().mockResolvedValue({ job: { jobId: 'job-ocr-1', status: 'submitted' } });
        const subscribe = vi.fn().mockResolvedValue({
            cancel: vi.fn(),
            async *[Symbol.asyncIterator]() {
                yield { eventType: 'running', sequence: '1', traceId: 't3', timestamp: null };
                yield { eventType: 'completed', sequence: '2', traceId: 't3', timestamp: null };
            },
        });
        const get = vi.fn().mockResolvedValue({
            job: { jobId: 'job-ocr-1', status: 'completed' },
            documentOcr: {
                imageArtifactId: 'art-receipt-1',
                width: 400,
                height: 600,
                words: [
                    { text: 'BLUE', blockIndex: 0, lineIndex: 0, box: { x1: 10, y1: 10, x2: 50, y2: 30 } },
                    { text: 'BOTTLE', blockIndex: 0, lineIndex: 0, box: { x1: 60, y1: 10, x2: 120, y2: 30 } },
                    { text: '$6.75', blockIndex: 0, lineIndex: 1, box: { x1: 10, y1: 50, x2: 70, y2: 70 } },
                ],
            },
        });

        const requireRuntime = vi.fn().mockResolvedValue({
            ok: true,
            scope: {
                signal: new AbortController().signal,
                client: {
                    ai: {
                        artifacts: { uploadStream },
                        scenarioJobs: { submit, subscribe, get, cancel: vi.fn() },
                    },
                },
            },
        });

        const result = await runReceiptOcr({
            fileBytes: new Uint8Array([137, 80, 78, 71]),
            mimeType: 'image/png',
            requireRuntime,
        });

        expect(requireRuntime).toHaveBeenCalledWith({
            feature: 'Receipt OCR Extractor',
            action: 'ai',
            slotId: OCR_SLOT_ID,
        });
        expect(submit).toHaveBeenCalledWith(
            { type: 'document-ocr', imageArtifactId: 'art-receipt-1', languages: ['en', 'zh'] },
            { selection: { slotId: OCR_SLOT_ID } },
        );
        expect(result).toEqual({
            status: 'completed',
            text: 'BLUE BOTTLE\n$6.75',
        });
    });
});

describe('Local personal ledger session provisioning', () => {
    it('provisions token and user info into localStorage on cold launch', async () => {
        const storage = new Map<string, string>();
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, val: string) => { storage.set(key, val); },
                removeItem: (key: string) => { storage.delete(key); },
            },
        });

        const mockFetch = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    success: true,
                    result: {
                        token: 'ebk-tk-local-session-123456',
                        need2FA: false,
                        user: {
                            username: 'personal',
                            email: 'personal@local.ezbookkeeping',
                            nickname: 'Personal Ledger',
                            defaultCurrency: 'USD',
                        },
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        ) as unknown as typeof fetch;

        const first = await ensureLocalPersonalSession(mockFetch);
        expect(first).toEqual({ ready: true, provisioned: true });
        expect(storage.get('ebk_user_token')).toBe('ebk-tk-local-session-123456');

        // Second call sees existing token and skips network
        const second = await ensureLocalPersonalSession(mockFetch);
        expect(second).toEqual({ ready: true, provisioned: false });
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });
});
