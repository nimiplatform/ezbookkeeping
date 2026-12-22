import { describe, expect, it, vi } from 'vitest';
import type { NimiAppScope, NimiAppSessionSnapshot, NimiShellElement } from '@nimiplatform/app-shell';
import type {
    NimiAppIntegrationProvider,
    NimiIntegrationProviderPoll,
} from '@nimiplatform/sdk/app';
import {
    EZBOOKKEEPING_LEDGER_INTEGRATION_ID,
    attachEzBookkeepingIntegrationProvider,
    createLedgerIdempotencyStore,
    deriveHandoffClientSessionId,
    dispatchLedgerOperation,
    serveLedgerIntegrationScope,
    type LedgerProviderBackend,
} from '../ledger-provider.ts';
import type { NimiShellLifecycleState } from '../shell-lifecycle.ts';

function createFakeShellElement(): {
    shell: NimiShellElement;
    setScope: (scope: NimiAppScope | null) => void;
    setSnapshot: (snapshot: NimiAppSessionSnapshot) => void;
    dispatch: (type: string, detail: unknown) => void;
} {
    const target = new EventTarget();
    let currentScope: NimiAppScope | null = null;
    let currentSnapshot: NimiAppSessionSnapshot = {
        webView: null,
        pendingRevocation: false,
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
    };

    const shell = {
        get scope() {
            return currentScope;
        },
        get snapshot() {
            return currentSnapshot;
        },
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        dispatchEvent: target.dispatchEvent.bind(target),
    } as unknown as NimiShellElement;

    return {
        shell,
        setScope: (scope) => {
            currentScope = scope;
        },
        setSnapshot: (snapshot) => {
            currentSnapshot = snapshot;
        },
        dispatch: (type, detail) => {
            target.dispatchEvent(new CustomEvent(type, { detail }));
        },
    };
}

function createConnectedScopeWithProvider(
    viewKey: string,
    provider: NimiAppIntegrationProvider,
): { scope: NimiAppScope; controller: AbortController } {
    const controller = new AbortController();
    const scope = {
        client: {
            auth: {},
            integration: provider,
        } as unknown as NimiAppScope['client'],
        features: { modelSettings: true } as NimiAppScope['features'],
        signal: controller.signal,
        viewKey,
    };
    return { scope, controller };
}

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

    it('enforces idempotent external handoff across concurrent double-clicks, retries, and duplicate callIds', async () => {
        const idempotencyStore = createLedgerIdempotencyStore();
        let writeCount = 0;
        let releaseWrite!: () => void;

        const backend: LedgerProviderBackend = {
            listAccounts: async () => [],
            recordTransaction: vi.fn(async (input) => {
                writeCount += 1;
                const txSeq = writeCount;
                await new Promise<void>((resolve) => {
                    releaseWrite = resolve;
                });
                return {
                    ok: true as const,
                    recordedAt: '2026-12-20T09:00:00.000Z',
                    type: input.type,
                    amount: input.amount,
                    currency: input.currency,
                    accountId: 'acc-wallet',
                    accountName: 'Personal Wallet',
                    categoryName: 'Food & Drink / Dining',
                    comment: input.comment,
                    transactionId: `tx-${txSeq}`,
                };
            }),
        };

        const payload = JSON.stringify({
            type: 'expense',
            amount: 36.5,
            currency: 'USD',
            comment: 'Spliit dinner settlement',
            sourceApp: 'Spliit',
            idempotencyKey: 'spliit:group-1:settlement-42',
        });

        // Concurrent double-click with the same idempotencyKey
        const firstPromise = dispatchLedgerOperation(backend, 'ledger.record_transaction', payload, {
            callId: 'call-a',
            idempotencyStore,
        });
        const secondPromise = dispatchLedgerOperation(backend, 'ledger.record_transaction', payload, {
            callId: 'call-b',
            idempotencyStore,
        });

        await Promise.resolve();
        releaseWrite();

        const [first, second] = await Promise.all([firstPromise, secondPromise]);
        expect(writeCount).toBe(1);
        expect(first).toEqual(second);
        expect(first).toMatchObject({ transactionId: 'tx-1' });

        // Sequential retry with a new callId but the same idempotencyKey MUST still produce strictly ONE entry
        const third = await dispatchLedgerOperation(backend, 'ledger.record_transaction', payload, {
            callId: 'call-c-retry',
            idempotencyStore,
        });
        expect(writeCount).toBe(1);
        expect(third).toEqual(first);

        // Deterministic clientSessionId derivation is stable for the same key and distinct across keys
        const sidA = deriveHandoffClientSessionId('spliit:group-1:settlement-42');
        const sidB = deriveHandoffClientSessionId('spliit:group-1:settlement-42');
        const sidC = deriveHandoffClientSessionId('spliit:group-1:settlement-43');
        expect(sidA).toBe(sidB);
        expect(sidA).not.toBe(sidC);
    });

    it('never writes canceled external handoff calls to the ledger', async () => {
        const abortController = new AbortController();
        const recordTransaction = vi.fn(async (input) => ({
            ok: true as const,
            recordedAt: '2026-12-20T10:00:00.000Z',
            type: input.type,
            amount: input.amount,
            currency: input.currency,
            accountId: 'acc-1',
            accountName: 'Wallet',
            categoryName: 'Dining',
            comment: input.comment,
        }));
        const backend: LedgerProviderBackend = {
            listAccounts: async () => [],
            recordTransaction,
        };

        // Direct aborted signal before dispatch produces ZERO writes
        const aborted = new AbortController();
        aborted.abort();
        await expect(
            dispatchLedgerOperation(
                backend,
                'ledger.record_transaction',
                JSON.stringify({ type: 'expense', amount: 15, currency: 'USD', comment: 'Canceled lunch' }),
                { signal: aborted.signal },
            ),
        ).rejects.toThrow('LEDGER_CALL_CANCELED');
        expect(recordTransaction).not.toHaveBeenCalled();

        // Call present in batch.canceledCallIds produces ZERO writes
        let polls = 0;
        const provider: NimiAppIntegrationProvider = {
            registerProvider: vi.fn(async (input) => ({
                targetRef: 'target-1',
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
                polls += 1;
                if (polls === 1) {
                    return {
                        calls: [
                            {
                                callId: 'call-canceled-1',
                                targetRef: 'target-1',
                                operation: 'ledger.record_transaction',
                                inputJson: JSON.stringify({
                                    type: 'expense',
                                    amount: 99,
                                    currency: 'USD',
                                    comment: 'Canceled external expense',
                                }),
                                consumerDisplayName: 'Spliit',
                                consumerRef: 'consumer-1',
                                inputAssets: [],
                            },
                        ],
                        canceledCallIds: ['call-canceled-1'],
                    };
                }
                abortController.abort();
                return { calls: [], canceledCallIds: [] };
            }),
            completeProvider: vi.fn(async () => ({ accepted: true })),
            unregisterProvider: vi.fn(async () => ({ removed: true })),
        };

        await serveLedgerIntegrationScope(provider, backend, abortController.signal);
        expect(recordTransaction).not.toHaveBeenCalled();
        expect(provider.completeProvider).not.toHaveBeenCalled();
    });

    it('strictly separates sample/demo data from real personal ledger writes', async () => {
        const recordTransaction = vi.fn(async (input) => ({
            ok: true as const,
            recordedAt: '2026-12-20T11:00:00.000Z',
            type: input.type,
            amount: input.amount,
            currency: input.currency,
            accountId: 'acc-1',
            accountName: 'Wallet',
            categoryName: 'Food',
            comment: input.comment,
        }));
        const backend: LedgerProviderBackend = {
            listAccounts: async () => [],
            recordTransaction,
        };

        // Sample/demo payloads targeting the real personal ledger MUST be rejected
        for (const badPayload of [
            { type: 'expense', amount: 12, currency: 'USD', comment: 'Sample coffee', dataOrigin: 'sample' },
            { type: 'expense', amount: 12, currency: 'USD', comment: 'Sample coffee', isSample: true },
            { type: 'expense', amount: 12, currency: 'USD', comment: 'Demo coffee', demo: true },
            { type: 'expense', amount: 12, currency: 'USD', comment: 'Sample flag', sample: true },
        ]) {
            await expect(
                dispatchLedgerOperation(backend, 'ledger.record_transaction', JSON.stringify(badPayload), {
                    ledgerMode: 'personal',
                }),
            ).rejects.toThrow('LEDGER_SAMPLE_DATA_REJECTED');
        }
        expect(recordTransaction).not.toHaveBeenCalled();

        // Conversely, real payloads MUST NOT write into a sample-mode ledger
        await expect(
            dispatchLedgerOperation(
                backend,
                'ledger.record_transaction',
                JSON.stringify({ type: 'expense', amount: 25, currency: 'USD', comment: 'Real rent', dataOrigin: 'real' }),
                { ledgerMode: 'sample' },
            ),
        ).rejects.toThrow('LEDGER_REAL_DATA_REJECTED');
        expect(recordTransaction).not.toHaveBeenCalled();
    });

    it('records an idempotent ledger write once across a Desktop reconnect and stops on revocation', async () => {
        const fakeShell = createFakeShellElement();
        const observedStates: NimiShellLifecycleState[] = [];
        let recordCalls = 0;

        const backend: LedgerProviderBackend = {
            listAccounts: async () => [],
            recordTransaction: vi.fn(async (input) => {
                recordCalls += 1;
                return {
                    ok: true as const,
                    recordedAt: '2026-12-20T12:00:00.000Z',
                    type: input.type,
                    amount: input.amount,
                    currency: input.currency,
                    accountId: 'acc-1',
                    accountName: 'Wallet',
                    categoryName: 'Groceries',
                    comment: input.comment,
                    transactionId: `tx-${recordCalls}`,
                };
            }),
        };

        let registerCount = 0;
        let pollDeliveries = 0;
        const makeProvider = (): NimiAppIntegrationProvider => {
            let localPolls = 0;
            return {
                registerProvider: vi.fn(async (input) => {
                    registerCount += 1;
                    return {
                        targetRef: `target-${registerCount}`,
                        integrationId: input.integrationId,
                        displayName: input.displayName,
                        accountLabel: '',
                        kind: 'app',
                        available: true,
                        operations: input.operations,
                        skill: input.skill,
                        permittedOperations: [],
                    };
                }),
                pollProvider: vi.fn(async (): Promise<NimiIntegrationProviderPoll> => {
                    localPolls += 1;
                    if (localPolls === 1) {
                        pollDeliveries += 1;
                        return {
                            calls: [
                                {
                                    callId: `call-delivery-${pollDeliveries}`,
                                    targetRef: `target-${registerCount}`,
                                    operation: 'ledger.record_transaction',
                                    inputJson: JSON.stringify({
                                        type: 'expense',
                                        amount: 19.99,
                                        currency: 'USD',
                                        comment: 'Retry after reconnect',
                                        idempotencyKey: 'handoff-reconnect-key-1',
                                    }),
                                    consumerDisplayName: 'Spliit',
                                    consumerRef: 'consumer-spliit',
                                    inputAssets: [],
                                },
                            ],
                            canceledCallIds: [],
                        };
                    }
                    // Wait indefinitely until aborted by disconnect/dispose
                    return await new Promise<NimiIntegrationProviderPoll>(() => undefined);
                }),
                completeProvider: vi.fn(async () => ({ accepted: true })),
                unregisterProvider: vi.fn(async () => ({ removed: true })),
            };
        };

        const detach = attachEzBookkeepingIntegrationProvider(backend, {
            shell: fakeShell.shell,
            onLifecycleChange: (state) => observedStates.push(state),
        });

        try {
            // 1. Desktop connect: nimi:scope-change + same-tick nimi:state-change with webView === null
            const conn1 = createConnectedScopeWithProvider('connection-1', makeProvider());
            const snap1: NimiAppSessionSnapshot = {
                webView: null,
                pendingRevocation: false,
                identity: {
                    status: 'signed-in',
                    user: { displayName: 'Alice', accountId: 'acct-1' },
                    viewKey: 'identity-1',
                    signal: new AbortController().signal,
                },
                runtime: { status: 'connected', scope: conn1.scope },
                busy: 'none',
                issue: null,
                revoked: false,
                view: { viewKey: conn1.scope.viewKey, scope: conn1.scope },
            };
            fakeShell.setScope(conn1.scope);
            fakeShell.setSnapshot(snap1);
            fakeShell.dispatch('nimi:scope-change', {
                scope: conn1.scope,
                viewKey: 'connection-1',
                retained: false,
                reason: 'connected',
            });
            fakeShell.dispatch('nimi:state-change', { snapshot: snap1 });

            await new Promise((resolve) => setTimeout(resolve, 30));
            // Same-tick state-change with webView === null must NOT re-register!
            expect(registerCount).toBe(1);
            expect(recordCalls).toBe(1);

            // 2. Transient disconnect followed by reconnect replaying the same idempotencyKey
            conn1.controller.abort();
            const transientSnap: NimiAppSessionSnapshot = {
                webView: null,
                pendingRevocation: false,
                identity: snap1.identity,
                runtime: { status: 'recovering' },
                busy: 'none',
                issue: null,
                revoked: false,
                view: null,
            };
            fakeShell.setScope(null);
            fakeShell.setSnapshot(transientSnap);
            fakeShell.dispatch('nimi:scope-change', {
                scope: null,
                viewKey: null,
                retained: false,
                reason: 'transient-disconnect',
            });
            fakeShell.dispatch('nimi:state-change', { snapshot: transientSnap });

            const conn2 = createConnectedScopeWithProvider('connection-2', makeProvider());
            const snap2: NimiAppSessionSnapshot = {
                ...snap1,
                runtime: { status: 'connected', scope: conn2.scope },
                view: { viewKey: conn2.scope.viewKey, scope: conn2.scope },
            };
            fakeShell.setScope(conn2.scope);
            fakeShell.setSnapshot(snap2);
            fakeShell.dispatch('nimi:scope-change', {
                scope: conn2.scope,
                viewKey: 'connection-2',
                retained: false,
                reason: 'connected',
            });
            fakeShell.dispatch('nimi:state-change', { snapshot: snap2 });

            await new Promise((resolve) => setTimeout(resolve, 30));
            expect(registerCount).toBe(2);
            expect(pollDeliveries).toBe(2);
            // Despite two poll deliveries across reconnect, strictly ONE ledger entry was written!
            expect(recordCalls).toBe(1);

            // 3. Revocation + same-tick non-explicit signed-out MUST preserve revocationLatched
            conn2.controller.abort();
            const nonExplicitSignedOut: NimiAppSessionSnapshot = {
                webView: null,
                pendingRevocation: false,
                identity: { status: 'signed-out' },
                runtime: { status: 'disconnected' },
                busy: 'none',
                issue: null,
                revoked: true,
                view: null,
            };
            fakeShell.setScope(null);
            fakeShell.setSnapshot(nonExplicitSignedOut);
            fakeShell.dispatch('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
            fakeShell.dispatch('nimi:state-change', { snapshot: nonExplicitSignedOut });
            expect(observedStates.at(-1)?.revocationLatched).toBe(true);

            // 4. Explicit signed-out clears revocationLatched
            const explicitSignedOut: NimiAppSessionSnapshot = {
                webView: null,
                pendingRevocation: false,
                identity: { status: 'signed-out' },
                runtime: { status: 'disconnected', reason: 'signed-out' },
                busy: 'none',
                issue: null,
                revoked: false,
                view: null,
            };
            fakeShell.setSnapshot(explicitSignedOut);
            fakeShell.dispatch('nimi:state-change', { snapshot: explicitSignedOut });
            expect(observedStates.at(-1)?.revocationLatched).toBe(false);
        } finally {
            detach();
        }
    });
});
