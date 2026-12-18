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

    it('spawns compiled Go companion, enforces host key, auto-provisions ledger, and persists transactions', async () => {
        const repoRoot = process.cwd();
        const exeName = process.platform === 'win32' ? 'ezbookkeeping.exe' : 'ezbookkeeping';
        const binaryPath = path.join(repoRoot, '.nimi', 'local', 'backend', exeName);
        if (!existsSync(binaryPath)) {
            throw new Error(`Expected compiled Go companion binary at ${binaryPath}`);
        }

        const tempProfile = mkdtempSync(path.join(os.tmpdir(), 'ezbookkeeping-vitest-'));
        const backend = new EzBookkeepingBackend(repoRoot, tempProfile, false);
        try {
            const port = await backend.waitForPort();
            expect(port).toBeGreaterThan(0);

            // Direct unauthenticated localhost access without X-Nimi-Host-Key must fail closed (403).
            const directRes = await fetch(`http://127.0.0.1:${port}/api/nimi/local_session.json`, { method: 'POST' });
            expect(directRes.status).toBe(403);

            // Proxied local session auto-provisions personal ledger, starter wallet, and preset categories.
            const sessionRes = await backend.proxyRequest(
                '/api/nimi/local_session.json',
                '',
                new Request('http://127.0.0.1:4425/api/nimi/local_session.json', { method: 'POST' }),
            );
            expect(sessionRes.status).toBe(200);
            const sessionPayload = (await sessionRes.json()) as { success: boolean; result: { token: string } };
            expect(sessionPayload.success).toBe(true);
            const token = sessionPayload.result.token;
            expect(token.length).toBeGreaterThan(16);

            const authHeaders = {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-timezone-offset': '0',
                'x-timezone-name': 'UTC',
            };

            const accountsRes = await backend.proxyRequest(
                '/api/v1/accounts/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/accounts/list.json', { headers: authHeaders }),
            );
            const accountsJson = (await accountsRes.json()) as {
                success: boolean;
                result: Array<{ id: string; name: string }>;
            };
            expect(accountsJson.success).toBe(true);
            expect(accountsJson.result.length).toBeGreaterThanOrEqual(1);
            const walletId = accountsJson.result[0]!.id;

            const categoriesRes = await backend.proxyRequest(
                '/api/v1/transaction/categories/list.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transaction/categories/list.json', { headers: authHeaders }),
            );
            const categoriesJson = (await categoriesRes.json()) as {
                success: boolean;
                result: Record<string, Array<{ name: string; subCategories?: Array<{ id: string; name: string }> }>>;
            };
            expect(categoriesJson.success).toBe(true);
            const expenseGroups = categoriesJson.result['2'] ?? [];
            const groceriesCat = expenseGroups
                .flatMap((g) => g.subCategories ?? [])
                .find((c) => c.name === 'Groceries');
            expect(groceriesCat?.id).toBeTruthy();

            // Persist a real expense transaction into SQLite and confirm readback.
            const addRes = await backend.proxyRequest(
                '/api/v1/transactions/add.json',
                '',
                new Request('http://127.0.0.1:4425/api/v1/transactions/add.json', {
                    method: 'POST',
                    headers: authHeaders,
                    body: JSON.stringify({
                        type: 3,
                        categoryId: groceriesCat!.id,
                        time: Math.floor(Date.now() / 1000),
                        utcOffset: 0,
                        sourceAccountId: walletId,
                        destinationAccountId: '0',
                        sourceAmount: 2850,
                        destinationAmount: 0,
                        hideAmount: false,
                        tagIds: [],
                        pictureIds: [],
                        comment: "Trader Joe's groceries",
                        clientSessionId: 'vitest-session-1',
                    }),
                }),
            );
            expect(addRes.status).toBe(200);
            const addJson = (await addRes.json()) as { success: boolean; result: { id: string; sourceAmount: number; comment: string } };
            expect(addJson.success).toBe(true);
            expect(addJson.result.sourceAmount).toBe(2850);
            expect(addJson.result.comment).toBe("Trader Joe's groceries");

            // Verify SQLite file exists exclusively inside the temp Nimi profile directory.
            expect(existsSync(path.join(tempProfile, 'ledger', 'data', 'ezbookkeeping.db'))).toBe(true);
        } finally {
            backend.stop();
            await new Promise((resolve) => setTimeout(resolve, 400));
            rmSync(tempProfile, { recursive: true, force: true });
        }
    }, 30_000);
});
