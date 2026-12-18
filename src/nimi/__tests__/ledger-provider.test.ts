import { describe, expect, it, vi } from 'vitest';
import type { NimiAppIntegrationProvider } from '@nimiplatform/sdk/app';
import {
    EZBOOKKEEPING_LEDGER_INTEGRATION_ID,
    dispatchLedgerOperation,
    serveLedgerIntegrationScope,
    type LedgerProviderBackend,
} from '../ledger-provider.ts';

describe('ezBookkeeping Nimi integration.provide ledger provider', () => {
    it('dispatches ledger.list_accounts and ledger.record_transaction cleanly', async () => {
        const backend: LedgerProviderBackend = {
            listAccounts: vi.fn(async () => [
                { id: 'acc-1', name: 'Wallet', currency: 'USD', balanceMinor: 12000 },
            ]),
            recordTransaction: vi.fn(async (input) => ({
                ok: true as const,
                recordedAt: '2026-12-18T12:00:00.000Z',
                type: input.type,
                amount: input.amount,
                currency: input.currency,
                accountId: 'acc-1',
                accountName: 'Wallet',
                categoryName: 'Food & Drink',
                comment: input.comment,
            })),
        };

        const accountsRes = await dispatchLedgerOperation(backend, 'ledger.list_accounts', '{}');
        expect(accountsRes).toEqual({
            accounts: [{ id: 'acc-1', name: 'Wallet', currency: 'USD', balanceMinor: 12000 }],
        });

        const recordRes = await dispatchLedgerOperation(
            backend,
            'ledger.record_transaction',
            JSON.stringify({
                type: 'expense',
                amount: 42.5,
                currency: 'usd',
                comment: 'Spliit settlement: Tokyo Trip',
                sourceApp: 'Spliit',
            }),
        );
        expect(recordRes).toEqual({
            ok: true,
            recordedAt: '2026-12-18T12:00:00.000Z',
            type: 'expense',
            amount: 42.5,
            currency: 'USD',
            accountId: 'acc-1',
            accountName: 'Wallet',
            categoryName: 'Food & Drink',
            comment: 'Spliit settlement: Tokyo Trip',
        });

        await expect(
            dispatchLedgerOperation(backend, 'ledger.record_transaction', JSON.stringify({ type: 'expense', amount: -5, currency: 'USD', comment: 'bad' })),
        ).rejects.toThrow('LEDGER_INVALID_AMOUNT');
    });

    it('registers provider, completes polled calls, and unregisters on abort', async () => {
        const abortController = new AbortController();
        const backend: LedgerProviderBackend = {
            listAccounts: async () => [{ id: 'acc-1', name: 'Cash', currency: 'JPY', balanceMinor: 50000 }],
            recordTransaction: async (input) => ({
                ok: true as const,
                recordedAt: '2026-12-18T12:00:00.000Z',
                type: input.type,
                amount: input.amount,
                currency: input.currency,
                accountId: 'acc-1',
                accountName: 'Cash',
                categoryName: 'Dining',
                comment: input.comment,
            }),
        };

        let pollCount = 0;
        const completed: Array<{ callId: string; resultJson: string; errorCode: string }> = [];
        const provider: NimiAppIntegrationProvider = {
            registerProvider: vi.fn(async (input) => ({
                targetRef: 'target-ledger-1',
                integrationId: input.integrationId,
                displayName: input.displayName,
                accountLabel: '',
                kind: 'app',
                available: true,
                operations: input.operations,
                skill: input.skill,
                permittedOperations: [],
            })),
            pollProvider: vi.fn(async () => {
                pollCount += 1;
                if (pollCount === 1) {
                    return {
                        calls: [
                            {
                                callId: 'call-1',
                                targetRef: 'target-ledger-1',
                                operation: 'ledger.record_transaction',
                                inputJson: JSON.stringify({
                                    type: 'expense',
                                    amount: 3100,
                                    currency: 'JPY',
                                    comment: 'Izakaya split share',
                                }),
                                consumerDisplayName: 'Spliit',
                                consumerRef: 'consumer-spliit',
                                inputAssets: [],
                            },
                        ],
                        canceledCallIds: [],
                    };
                }
                abortController.abort();
                return { calls: [], canceledCallIds: [] };
            }),
            completeProvider: vi.fn(async (input) => {
                completed.push({
                    callId: input.callId,
                    resultJson: input.resultJson,
                    errorCode: input.errorCode,
                });
                return { accepted: true };
            }),
            unregisterProvider: vi.fn(async () => ({ removed: true })),
        };

        await serveLedgerIntegrationScope(provider, backend, abortController.signal);

        expect(provider.registerProvider).toHaveBeenCalledWith(
            expect.objectContaining({
                integrationId: EZBOOKKEEPING_LEDGER_INTEGRATION_ID,
            }),
        );
        expect(completed).toHaveLength(1);
        expect(completed[0]!.errorCode).toBe('');
        expect(JSON.parse(completed[0]!.resultJson)).toMatchObject({
            ok: true,
            amount: 3100,
            currency: 'JPY',
            accountName: 'Cash',
        });
        expect(provider.unregisterProvider).toHaveBeenCalledWith({ targetRef: 'target-ledger-1' });
    });
});
