import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    EzBookkeepingBackend,
    NIMI_READY_PREFIX,
    buildBackendIni,
    isSandboxProtectedBackendPath,
    parseReadyPortLine,
    shouldProxyToBackend,
} from '../../src-electron/backend.ts';
import { deriveHandoffClientSessionId } from '../../src/nimi/ledger-provider.ts';

interface LocalSessionPayload {
    success: boolean;
    result: { token: string };
}

interface AccountListPayload {
    success: boolean;
    result: Array<{ id: string; name: string; balance: number | string; currency: string }>;
}

interface CategoriesListPayload {
    success: boolean;
    result: Record<string, Array<{ name: string; subCategories?: Array<{ id: string; name: string }> }>>;
}

interface TransactionCreatePayload {
    success: boolean;
    result: { id: string; type: number; categoryId: string; sourceAccountId: string; sourceAmount: number; comment: string };
}

interface TransactionListPayload {
    success: boolean;
    result: {
        items: Array<{ id: string; type: number; categoryId: string; sourceAccountId: string; sourceAmount: number; comment: string }>;
    };
}

async function createAuthedHeaders(backend: EzBookkeepingBackend): Promise<Record<string, string>> {
    const sessionRes = await backend.proxyRequest(
        '/api/nimi/local_session.json',
        '',
        new Request('http://127.0.0.1:4425/api/nimi/local_session.json', { method: 'POST' }),
    );
    expect(sessionRes.status).toBe(200);
    const sessionPayload = (await sessionRes.json()) as LocalSessionPayload;
    expect(sessionPayload.success).toBe(true);
    expect(sessionPayload.result.token.length).toBeGreaterThan(16);
    return {
        authorization: `Bearer ${sessionPayload.result.token}`,
        'content-type': 'application/json',
        'x-timezone-offset': '0',
        'x-timezone-name': 'UTC',
    };
}

describe('ezBookkeeping Electron companion backend helpers', () => {
    it('builds isolated local-only SQLite INI with ephemeral loopback port and no external telemetry/AI', () => {
        const ini = buildBackendIni({
            dbPath: 'C:\\Users\\demo\\ledger\\data\\ezbookkeeping.db',
            storageDir: 'C:\\Users\\demo\\ledger\\storage',
            logPath: 'C:\\Users\\demo\\ledger\\log\\ezbookkeeping.log',
            staticRootPath: 'C:\\Users\\demo\\ledger\\public',
            secretKey: 'a'.repeat(64),
        });

        expect(ini).toContain('http_addr = 127.0.0.1');
        expect(ini).toContain('http_port = 0');
        expect(ini).toContain('type = sqlite3');
        expect(ini).toContain('db_path = C:/Users/demo/ledger/data/ezbookkeeping.db');
        expect(ini).toContain('enable_oauth2_auth = false');
        expect(ini).toContain('enable_mcp = false');
        expect(ini).toContain('enable_register = false');
        expect(ini).toContain('transaction_from_ai_text_recognition = false');
        expect(ini).toContain('data_source = user_custom');
    });

    it('parses valid ready port lines and ignores non-ready log lines', () => {
        expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":43120}`)).toBe(43120);
        expect(parseReadyPortLine('INFO starting server')).toBeNull();
        expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":0}`)).toBeNull();
        expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":70000}`)).toBeNull();
        expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{not-json}`)).toBeNull();
    });

    it('routes only explicit backend paths and keeps server_settings.js executable', () => {
        expect(shouldProxyToBackend('/api/v1/accounts/list.json')).toBe(true);
        expect(shouldProxyToBackend('/api/nimi/local_session.json')).toBe(true);
        expect(shouldProxyToBackend('/server_settings.js')).toBe(true);
        expect(shouldProxyToBackend('/pictures/receipt.jpg')).toBe(true);
        expect(shouldProxyToBackend('/index.html')).toBe(false);
        expect(shouldProxyToBackend('/js/index-abc.js')).toBe(false);

        expect(isSandboxProtectedBackendPath('/api/v1/transactions/add.json')).toBe(true);
        expect(isSandboxProtectedBackendPath('/server_settings.js')).toBe(false);
    });

    it('spawns compiled Go companion in an isolated test ledger, records income & expense with categories/balances, deduplicates idempotent submissions, persists across reopen, and isolates profiles', async () => {
        const repoRoot = process.cwd();
        const exeName = process.platform === 'win32' ? 'ezbookkeeping.exe' : 'ezbookkeeping';
        const binaryPath = path.join(repoRoot, '.nimi', 'local', 'backend', exeName);
        if (!existsSync(binaryPath)) {
            throw new Error(`Expected compiled Go companion binary at ${binaryPath}`);
        }

        const testProfileDir = mkdtempSync(path.join(os.tmpdir(), 'ezbookkeeping-vitest-ledger-'));
        const separateProfileDir = mkdtempSync(path.join(os.tmpdir(), 'ezbookkeeping-vitest-isolated-'));
        let backend: EzBookkeepingBackend | undefined = new EzBookkeepingBackend(repoRoot, testProfileDir, false);
        let reopenedBackend: EzBookkeepingBackend | undefined;
        let separateBackend: EzBookkeepingBackend | undefined;

        try {
            const port = await backend.waitForPort();
            expect(port).toBeGreaterThan(0);

            // Direct unauthenticated localhost access without X-Nimi-Host-Key must fail closed (403).
            const directRes = await fetch(`http://127.0.0.1:${port}/api/nimi/local_session.json`, { method: 'POST' });
            expect(directRes.status).toBe(403);

            const authHeaders = await createAuthedHeaders(backend);

            // Initial starter wallet has 0 balance and zero sample transactions.
            const initialAccountsRes = await backend.proxyRequest(
                '/api/v1/accounts/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/accounts/list.json', { headers: authHeaders }),
            );
            const initialAccounts = (await initialAccountsRes.json()) as AccountListPayload;
            expect(initialAccounts.success).toBe(true);
            expect(initialAccounts.result.length).toBeGreaterThanOrEqual(1);
            const walletId = initialAccounts.result[0]!.id;
            expect(Number(initialAccounts.result[0]!.balance)).toBe(0);

            const categoriesRes = await backend.proxyRequest(
                '/api/v1/transaction/categories/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transaction/categories/list.json', { headers: authHeaders }),
            );
            const categoriesJson = (await categoriesRes.json()) as CategoriesListPayload;
            expect(categoriesJson.success).toBe(true);

            // CategoryType.Income = 1, CategoryType.Expense = 2
            const incomeGroups = categoriesJson.result['1'] ?? [];
            const salaryCat = incomeGroups
                .flatMap((g) => g.subCategories ?? [])
                .find((c) => c.name === 'Salary');
            expect(salaryCat?.id).toBeTruthy();

            const expenseGroups = categoriesJson.result['2'] ?? [];
            const groceriesCat = expenseGroups
                .flatMap((g) => g.subCategories ?? [])
                .find((c) => c.name === 'Groceries');
            expect(groceriesCat?.id).toBeTruthy();

            const nowSec = Math.floor(Date.now() / 1000);

            // 1. Record test INCOME transaction (+2500.00 -> +250000 minor)
            const incomeRes = await backend.proxyRequest(
                '/api/v1/transactions/add.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transactions/add.json', {
                    method: 'POST',
                    headers: authHeaders,
                    body: JSON.stringify({
                        type: 2, // TransactionType.Income
                        categoryId: salaryCat!.id,
                        time: nowSec - 60,
                        utcOffset: 0,
                        sourceAccountId: walletId,
                        destinationAccountId: '0',
                        sourceAmount: 250000,
                        destinationAmount: 0,
                        hideAmount: false,
                        tagIds: [],
                        pictureIds: [],
                        comment: 'Test salary deposit',
                        clientSessionId: deriveHandoffClientSessionId('test-income-salary-1'),
                    }),
                }),
            );
            expect(incomeRes.status).toBe(200);
            const incomeJson = (await incomeRes.json()) as TransactionCreatePayload;
            expect(incomeJson.success).toBe(true);
            expect(incomeJson.result.categoryId).toBe(salaryCat!.id);
            expect(incomeJson.result.sourceAmount).toBe(250000);

            // 2. Record test EXPENSE transaction (-28.50 -> -2850 minor) with deterministic idempotency key
            const expenseClientSessionId = deriveHandoffClientSessionId('spliit:test-expense-groceries-1');
            const expenseBody = JSON.stringify({
                type: 3, // TransactionType.Expense
                categoryId: groceriesCat!.id,
                time: nowSec,
                utcOffset: 0,
                sourceAccountId: walletId,
                destinationAccountId: '0',
                sourceAmount: 2850,
                destinationAmount: 0,
                hideAmount: false,
                tagIds: [],
                pictureIds: [],
                comment: "Trader Joe's groceries",
                clientSessionId: expenseClientSessionId,
            });

            const firstExpenseRes = await backend.proxyRequest(
                '/api/v1/transactions/add.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transactions/add.json', {
                    method: 'POST',
                    headers: authHeaders,
                    body: expenseBody,
                }),
            );
            expect(firstExpenseRes.status).toBe(200);
            const firstExpenseJson = (await firstExpenseRes.json()) as TransactionCreatePayload;
            expect(firstExpenseJson.success).toBe(true);
            expect(firstExpenseJson.result.categoryId).toBe(groceriesCat!.id);
            expect(firstExpenseJson.result.sourceAmount).toBe(2850);

            // 3. Re-submit the exact same deterministic clientSessionId — MUST produce strictly ONE entry!
            const duplicateExpenseRes = await backend.proxyRequest(
                '/api/v1/transactions/add.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transactions/add.json', {
                    method: 'POST',
                    headers: authHeaders,
                    body: expenseBody,
                }),
            );
            expect(duplicateExpenseRes.status).toBe(200);
            const duplicateExpenseJson = (await duplicateExpenseRes.json()) as TransactionCreatePayload;
            expect(duplicateExpenseJson.success).toBe(true);
            expect(duplicateExpenseJson.result.id).toBe(firstExpenseJson.result.id);

            // 4. Verify account balance = 0 + 250000 - 2850 = 247150 (NOT double-debited!)
            const updatedAccountsRes = await backend.proxyRequest(
                '/api/v1/accounts/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/accounts/list.json', { headers: authHeaders }),
            );
            const updatedAccounts = (await updatedAccountsRes.json()) as AccountListPayload;
            expect(Number(updatedAccounts.result.find((a) => a.id === walletId)?.balance)).toBe(247150);

            // Verify SQLite file exists exclusively inside the temp test profile directory.
            expect(existsSync(path.join(testProfileDir, 'ledger', 'data', 'ezbookkeeping.db'))).toBe(true);

            // 5. Close backend completely and REOPEN against the same temp profile to verify persistence!
            backend.stop();
            backend = undefined;
            await new Promise((resolve) => setTimeout(resolve, 400));

            reopenedBackend = new EzBookkeepingBackend(repoRoot, testProfileDir, false);
            await reopenedBackend.waitForPort();
            const reopenedHeaders = await createAuthedHeaders(reopenedBackend);

            const persistedAccountsRes = await reopenedBackend.proxyRequest(
                '/api/v1/accounts/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/accounts/list.json', { headers: reopenedHeaders }),
            );
            const persistedAccounts = (await persistedAccountsRes.json()) as AccountListPayload;
            expect(Number(persistedAccounts.result.find((a) => a.id === walletId)?.balance)).toBe(247150);

            const persistedTxRes = await reopenedBackend.proxyRequest(
                '/api/v1/transactions/list.json',
                '?count=20',
                new Request('http://127.0.0.1:4425/api/v1/transactions/list.json?count=20', { headers: reopenedHeaders }),
            );
            const persistedTx = (await persistedTxRes.json()) as TransactionListPayload;
            expect(persistedTx.success).toBe(true);
            expect(persistedTx.result.items).toHaveLength(2);

            const persistedIncome = persistedTx.result.items.find((tx) => tx.id === incomeJson.result.id);
            const persistedExpense = persistedTx.result.items.find((tx) => tx.id === firstExpenseJson.result.id);
            expect(persistedIncome).toMatchObject({
                type: 2,
                categoryId: salaryCat!.id,
                sourceAccountId: walletId,
                sourceAmount: 250000,
                comment: 'Test salary deposit',
            });
            expect(persistedExpense).toMatchObject({
                type: 3,
                categoryId: groceriesCat!.id,
                sourceAccountId: walletId,
                sourceAmount: 2850,
                comment: "Trader Joe's groceries",
            });

            // 6. Verify a separate profile directory is completely isolated (0 balance, 0 transactions)
            separateBackend = new EzBookkeepingBackend(repoRoot, separateProfileDir, false);
            await separateBackend.waitForPort();
            const separateHeaders = await createAuthedHeaders(separateBackend);

            const separateAccountsRes = await separateBackend.proxyRequest(
                '/api/v1/accounts/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/accounts/list.json', { headers: separateHeaders }),
            );
            const separateAccounts = (await separateAccountsRes.json()) as AccountListPayload;
            expect(Number(separateAccounts.result[0]!.balance)).toBe(0);

            const separateTxRes = await separateBackend.proxyRequest(
                '/api/v1/transactions/list.json',
                '?count=20',
                new Request('http://127.0.0.1:4425/api/v1/transactions/list.json?count=20', { headers: separateHeaders }),
            );
            const separateTx = (await separateTxRes.json()) as TransactionListPayload;
            expect(separateTx.result.items).toHaveLength(0);
        } finally {
            backend?.stop();
            reopenedBackend?.stop();
            separateBackend?.stop();
            await new Promise((resolve) => setTimeout(resolve, 400));
            rmSync(testProfileDir, { recursive: true, force: true });
            rmSync(separateProfileDir, { recursive: true, force: true });
        }
    }, 45_000);
});
