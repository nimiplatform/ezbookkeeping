import {
    getNimiShell,
    waitForNimiShell,
    type NimiAppScope,
    type NimiAppSessionSnapshot,
    type NimiShellElement,
} from '@nimiplatform/app-shell';
import {
    getLocalIntegrationProvider,
    type NimiAppIntegrationProvider,
    type NimiIntegrationProviderOperation,
} from '@nimiplatform/sdk/app';
import {
    createNimiShellLifecycleTracker,
    type NimiShellLifecycleState,
    type NimiShellScopeChangeDetail,
} from './shell-lifecycle.ts';

export const EZBOOKKEEPING_LEDGER_INTEGRATION_ID = 'io.github.nimiplatform.ezbookkeeping.ledger.v1';
export const EZBOOKKEEPING_LEDGER_DISPLAY_NAME = 'ezBookkeeping · Personal Ledger';

export type LedgerScopeMode = 'personal' | 'sample';
export type LedgerDataOrigin = 'real' | 'sample';

export interface LedgerAccountInfo {
    readonly id: string;
    readonly name: string;
    readonly currency: string;
    readonly balanceMinor: number;
}

export interface RecordLedgerTransactionInput {
    readonly type: 'expense' | 'income';
    readonly amount: number;
    readonly currency: string;
    readonly comment: string;
    readonly date?: string;
    readonly accountId?: string;
    readonly categoryId?: string;
    readonly sourceApp?: string;
    readonly idempotencyKey?: string;
    readonly dataOrigin?: LedgerDataOrigin;
}

export interface RecordLedgerTransactionOutput {
    readonly ok: true;
    readonly recordedAt: string;
    readonly type: 'expense' | 'income';
    readonly amount: number;
    readonly currency: string;
    readonly accountId: string;
    readonly accountName: string;
    readonly categoryName: string;
    readonly comment: string;
    readonly transactionId?: string;
}

export interface LedgerProviderBackend {
    readonly listAccounts: () => Promise<readonly LedgerAccountInfo[]>;
    readonly recordTransaction: (
        input: RecordLedgerTransactionInput,
    ) => Promise<RecordLedgerTransactionOutput>;
}

export interface LedgerIdempotencyStore {
    execute(
        key: string | undefined,
        run: () => Promise<RecordLedgerTransactionOutput>,
    ): Promise<RecordLedgerTransactionOutput>;
    hasCompleted(key: string): boolean;
    getCompleted(key: string): RecordLedgerTransactionOutput | undefined;
    size(): number;
    clear(): void;
}

export interface DispatchLedgerOperationContext {
    readonly callId?: string;
    readonly signal?: AbortSignal;
    readonly idempotencyStore?: LedgerIdempotencyStore;
    readonly ledgerMode?: LedgerScopeMode;
}

export interface ServeLedgerIntegrationScopeOptions {
    readonly idempotencyStore?: LedgerIdempotencyStore;
    readonly ledgerMode?: LedgerScopeMode;
}

const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 500;

export function createLedgerIdempotencyStore(
    options: { readonly maxEntries?: number } = {},
): LedgerIdempotencyStore {
    const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
    const inFlight = new Map<string, Promise<RecordLedgerTransactionOutput>>();
    const completed = new Map<string, RecordLedgerTransactionOutput>();

    const recordCompleted = (key: string, output: RecordLedgerTransactionOutput): void => {
        if (completed.has(key)) {
            completed.delete(key);
        }
        completed.set(key, Object.freeze({ ...output }));
        while (completed.size > maxEntries) {
            const oldestKey = completed.keys().next().value;
            if (oldestKey === undefined) break;
            completed.delete(oldestKey);
        }
    };

    return {
        async execute(
            key: string | undefined,
            run: () => Promise<RecordLedgerTransactionOutput>,
        ): Promise<RecordLedgerTransactionOutput> {
            const normalizedKey = typeof key === 'string' && key.trim() ? key.trim() : undefined;
            if (!normalizedKey) {
                return await run();
            }

            const existing = completed.get(normalizedKey);
            if (existing) {
                return existing;
            }

            const pending = inFlight.get(normalizedKey);
            if (pending) {
                return await pending;
            }

            const promise = (async () => {
                try {
                    const result = await run();
                    recordCompleted(normalizedKey, result);
                    return completed.get(normalizedKey) ?? result;
                } finally {
                    inFlight.delete(normalizedKey);
                }
            })();

            inFlight.set(normalizedKey, promise);
            return await promise;
        },
        hasCompleted: (key: string) => completed.has(key.trim()),
        getCompleted: (key: string) => completed.get(key.trim()),
        size: () => completed.size,
        clear: () => {
            inFlight.clear();
            completed.clear();
        },
    };
}

/**
 * Derives a deterministic, ASCII-safe `clientSessionId` for ezBookkeeping's backend
 * duplicate-submission checker from an external handoff idempotency key.
 */
export function deriveHandoffClientSessionId(idempotencyKey: string): string {
    const normalized = idempotencyKey.trim();
    // Two independent 32-bit FNV-1a lanes with distinct seeds give a stable 16-hex-char digest
    // synchronously in both Node and browser environments without external dependencies.
    let h1 = 0x811c9dc5;
    let h2 = 0x050c5d1f;
    for (let i = 0; i < normalized.length; i += 1) {
        const code = normalized.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (code + (i & 0xff)) & 0xffff;
        h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
    const digest = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
    const safePrefix = normalized
        .replace(/[^A-Za-z0-9._:-]+/gu, '_')
        .slice(0, 32);
    return `nimi-handoff-${digest}-${safePrefix || 'entry'}`;
}

const LIST_ACCOUNTS_INPUT_SCHEMA = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    properties: {},
});

const LIST_ACCOUNTS_OUTPUT_SCHEMA = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    properties: {
        accounts: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    currency: { type: 'string' },
                    balanceMinor: { type: 'number' },
                },
            },
        },
    },
    required: ['accounts'],
});

const RECORD_TRANSACTION_INPUT_SCHEMA = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    properties: {
        type: { type: 'string', enum: ['expense', 'income'] },
        amount: { type: 'number', minimum: 0.01 },
        currency: { type: 'string', maxLength: 16 },
        comment: { type: 'string', maxLength: 255 },
        date: { type: 'string', maxLength: 32 },
        accountId: { type: 'string', maxLength: 64 },
        categoryId: { type: 'string', maxLength: 64 },
        sourceApp: { type: 'string', maxLength: 128 },
        idempotencyKey: { type: 'string', maxLength: 128 },
        dataOrigin: { type: 'string', enum: ['real', 'sample'] },
    },
    required: ['type', 'amount', 'currency', 'comment'],
});

const RECORD_TRANSACTION_OUTPUT_SCHEMA = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    properties: {
        ok: { type: 'boolean' },
        recordedAt: { type: 'string' },
        type: { type: 'string', enum: ['expense', 'income'] },
        amount: { type: 'number' },
        currency: { type: 'string' },
        accountId: { type: 'string' },
        accountName: { type: 'string' },
        categoryName: { type: 'string' },
        comment: { type: 'string' },
        transactionId: { type: 'string' },
    },
    required: ['ok', 'recordedAt', 'type', 'amount', 'currency', 'accountId', 'accountName', 'categoryName', 'comment'],
});

export const EZBOOKKEEPING_LEDGER_OPERATIONS: readonly NimiIntegrationProviderOperation[] = Object.freeze([
    {
        name: 'ledger.list_accounts',
        displayName: 'List personal bookkeeping accounts',
        description: 'Read the user\'s active personal bookkeeping accounts and currencies in ezBookkeeping.',
        inputSchemaJson: LIST_ACCOUNTS_INPUT_SCHEMA,
        outputSchemaJson: LIST_ACCOUNTS_OUTPUT_SCHEMA,
        effect: 'read',
        supportsCancel: false,
        retryPolicy: 'none',
    },
    {
        name: 'ledger.record_transaction',
        displayName: 'Record a personal expense or income',
        description: 'Record a reviewed personal expense or reimbursement entry directly into the local ezBookkeeping SQLite ledger.',
        inputSchemaJson: RECORD_TRANSACTION_INPUT_SCHEMA,
        outputSchemaJson: RECORD_TRANSACTION_OUTPUT_SCHEMA,
        effect: 'write',
        supportsCancel: false,
        retryPolicy: 'none',
    },
]);

function parseRecordInput(
    raw: unknown,
    ledgerMode: LedgerScopeMode = 'personal',
): RecordLedgerTransactionInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('LEDGER_INVALID_INPUT');
    }
    const obj = raw as Record<string, unknown>;

    const rawDataOrigin = obj['dataOrigin'];
    if (rawDataOrigin !== undefined && rawDataOrigin !== 'real' && rawDataOrigin !== 'sample') {
        throw new Error('LEDGER_INVALID_DATA_ORIGIN');
    }

    const flaggedAsSample = rawDataOrigin === 'sample'
        || obj['isSample'] === true
        || obj['sample'] === true
        || obj['demo'] === true;

    if (ledgerMode === 'personal' && flaggedAsSample) {
        throw new Error('LEDGER_SAMPLE_DATA_REJECTED');
    }
    if (ledgerMode === 'sample' && !flaggedAsSample) {
        throw new Error('LEDGER_REAL_DATA_REJECTED');
    }

    const rawType = obj['type'];
    const type = rawType === 'income' ? 'income' : rawType === 'expense' ? 'expense' : null;
    if (!type) throw new Error('LEDGER_INVALID_TYPE');

    const amount = Number(obj['amount']);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) {
        throw new Error('LEDGER_INVALID_AMOUNT');
    }

    const rawCurrency = obj['currency'];
    const currency = typeof rawCurrency === 'string' && rawCurrency.trim()
        ? rawCurrency.trim().toUpperCase().slice(0, 16)
        : '';
    if (!currency) throw new Error('LEDGER_INVALID_CURRENCY');

    const rawComment = obj['comment'];
    const comment = typeof rawComment === 'string' && rawComment.trim()
        ? rawComment.trim().slice(0, 255)
        : '';
    if (!comment) throw new Error('LEDGER_INVALID_COMMENT');

    const rawDate = obj['date'];
    const date = typeof rawDate === 'string' && rawDate.trim()
        ? rawDate.trim().slice(0, 32)
        : undefined;

    const rawAccountId = obj['accountId'];
    const accountId = typeof rawAccountId === 'string' && rawAccountId.trim()
        ? rawAccountId.trim().slice(0, 64)
        : undefined;

    const rawCategoryId = obj['categoryId'];
    const categoryId = typeof rawCategoryId === 'string' && rawCategoryId.trim()
        ? rawCategoryId.trim().slice(0, 64)
        : undefined;

    const rawSourceApp = obj['sourceApp'];
    const sourceApp = typeof rawSourceApp === 'string' && rawSourceApp.trim()
        ? rawSourceApp.trim().slice(0, 128)
        : undefined;

    const rawIdempotencyKey = obj['idempotencyKey'];
    const idempotencyKey = typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim()
        ? rawIdempotencyKey.trim().slice(0, 128)
        : undefined;

    const dataOrigin: LedgerDataOrigin = flaggedAsSample ? 'sample' : 'real';

    return {
        type,
        amount,
        currency,
        comment,
        date,
        accountId,
        categoryId,
        sourceApp,
        idempotencyKey,
        dataOrigin,
    };
}

export async function dispatchLedgerOperation(
    backend: LedgerProviderBackend,
    operation: string,
    inputJson: string,
    context: DispatchLedgerOperationContext = {},
): Promise<unknown> {
    if (context.signal?.aborted) {
        throw new Error('LEDGER_CALL_CANCELED');
    }

    let parsedInput: unknown;
    try {
        parsedInput = inputJson ? (JSON.parse(inputJson) as unknown) : {};
    } catch {
        throw new Error('LEDGER_INVALID_INPUT');
    }

    if (operation === 'ledger.list_accounts') {
        const accounts = await backend.listAccounts();
        return { accounts };
    }
    if (operation === 'ledger.record_transaction') {
        const ledgerMode = context.ledgerMode ?? 'personal';
        const input = parseRecordInput(parsedInput, ledgerMode);
        const effectiveKey = input.idempotencyKey
            ?? (context.callId && context.callId.trim() ? `call:${context.callId.trim()}` : undefined);
        const enrichedInput: RecordLedgerTransactionInput = effectiveKey && !input.idempotencyKey
            ? { ...input, idempotencyKey: effectiveKey }
            : input;

        const runWrite = async (): Promise<RecordLedgerTransactionOutput> => {
            if (context.signal?.aborted) {
                throw new Error('LEDGER_CALL_CANCELED');
            }
            return await backend.recordTransaction(enrichedInput);
        };

        if (context.idempotencyStore) {
            return await context.idempotencyStore.execute(effectiveKey, runWrite);
        }
        return await runWrite();
    }
    throw new Error('LEDGER_UNSUPPORTED_OPERATION');
}

export async function serveLedgerIntegrationScope(
    provider: NimiAppIntegrationProvider,
    backend: LedgerProviderBackend,
    signal: AbortSignal,
    options: ServeLedgerIntegrationScopeOptions = {},
): Promise<void> {
    const idempotencyStore = options.idempotencyStore ?? createLedgerIdempotencyStore();
    const ledgerMode = options.ledgerMode ?? 'personal';
    const canceledCallIds = new Set<string>();

    const target = await provider.registerProvider({
        integrationId: EZBOOKKEEPING_LEDGER_INTEGRATION_ID,
        displayName: EZBOOKKEEPING_LEDGER_DISPLAY_NAME,
        skill: 'List personal bookkeeping accounts and record reviewed personal expenses or reimbursements directly into the local ezBookkeeping SQLite ledger.',
        operations: [...EZBOOKKEEPING_LEDGER_OPERATIONS],
    });

    try {
        while (!signal.aborted) {
            let batch;
            try {
                batch = await provider.pollProvider({ waitMs: 25000 });
            } catch {
                if (signal.aborted) break;
                await new Promise((resolve) => setTimeout(resolve, 1500));
                continue;
            }
            for (const canceledId of batch.canceledCallIds ?? []) {
                if (canceledId) {
                    canceledCallIds.add(canceledId);
                }
            }
            for (const call of batch.calls) {
                if (signal.aborted) return;
                if (canceledCallIds.has(call.callId)) {
                    continue;
                }
                let resultJson = '';
                let errorCode = '';
                try {
                    if (call.targetRef !== target.targetRef) {
                        throw new Error('LEDGER_TARGET_MISMATCH');
                    }
                    const payload = await dispatchLedgerOperation(
                        backend,
                        call.operation,
                        call.inputJson,
                        {
                            callId: call.callId,
                            signal,
                            idempotencyStore,
                            ledgerMode,
                        },
                    );
                    resultJson = JSON.stringify(payload);
                } catch (cause) {
                    resultJson = '';
                    errorCode = cause instanceof Error && /^LEDGER_[A-Z_]+$/.test(cause.message)
                        ? cause.message
                        : 'LEDGER_OPERATION_FAILED';
                }
                if (!signal.aborted) {
                    await provider.completeProvider({
                        callId: call.callId,
                        resultJson,
                        errorCode,
                    }).catch(() => undefined);
                }
            }
        }
    } finally {
        await provider.unregisterProvider({ targetRef: target.targetRef }).catch(() => undefined);
    }
}

export interface AttachEzBookkeepingIntegrationProviderOptions {
    readonly shell?: NimiShellElement | null;
    readonly idempotencyStore?: LedgerIdempotencyStore;
    readonly ledgerMode?: LedgerScopeMode;
    readonly onLifecycleChange?: (state: NimiShellLifecycleState) => void;
}

/**
 * Passively attaches to `<nimi-shell>` and registers ezBookkeeping as a local
 * `integration.provide` provider whenever the Runtime scope is connected and
 * not revocation-latched. Never opens Nimi Center or interrupts guest/local-only usage.
 */
export function attachEzBookkeepingIntegrationProvider(
    backend: LedgerProviderBackend,
    options: AttachEzBookkeepingIntegrationProviderOptions = {},
): () => void {
    let disposed = false;
    let activeController: AbortController | null = null;
    let activeScopeRef: NimiAppScope | null = null;
    let activeViewKey: string | null = null;
    let boundShell: NimiShellElement | null = null;

    const idempotencyStore = options.idempotencyStore ?? createLedgerIdempotencyStore();
    const ledgerMode = options.ledgerMode ?? 'personal';
    const lifecycle = createNimiShellLifecycleTracker();

    const stopCurrent = (): void => {
        activeController?.abort();
        activeController = null;
        activeScopeRef = null;
        activeViewKey = null;
    };

    const syncWithLifecycle = (state: NimiShellLifecycleState): void => {
        if (disposed) return;
        options.onLifecycleChange?.(state);

        if (state.revocationLatched || !state.scope || state.scope.signal.aborted) {
            stopCurrent();
            return;
        }

        if (activeScopeRef === state.scope && activeViewKey === state.viewKey) {
            return;
        }

        stopCurrent();

        const scope = state.scope;
        const provider = getLocalIntegrationProvider(scope.client);
        if (!provider) return;

        const controller = new AbortController();
        activeController = controller;
        activeScopeRef = scope;
        activeViewKey = state.viewKey;

        const onScopeAbort = () => controller.abort();
        scope.signal.addEventListener('abort', onScopeAbort, { once: true });

        void serveLedgerIntegrationScope(provider, backend, controller.signal, {
            idempotencyStore,
            ledgerMode,
        })
            .catch(() => {
                // Provider unavailable or integration.provide not active on this session.
            })
            .finally(() => {
                scope.signal.removeEventListener('abort', onScopeAbort);
                if (activeController === controller) {
                    activeController = null;
                    activeScopeRef = null;
                    activeViewKey = null;
                }
            });
    };

    const readShellSnapshot = (): NimiAppSessionSnapshot | null => {
        return boundShell?.snapshot ?? null;
    };

    const onScopeChange = (event: Event): void => {
        const detail = (event as CustomEvent<NimiShellScopeChangeDetail>).detail;
        syncWithLifecycle(lifecycle.applyScopeChange(detail, readShellSnapshot()));
    };

    const onStateChange = (event: Event): void => {
        const detail = (event as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail;
        syncWithLifecycle(lifecycle.applyStateChange(detail?.snapshot ?? readShellSnapshot()));
    };

    const onRevoked = (event: Event): void => {
        const detail = (event as CustomEvent<{ readonly reasonCode?: string }>).detail;
        syncWithLifecycle(lifecycle.applyRevoked(detail?.reasonCode));
    };

    const bind = (shell: NimiShellElement): void => {
        if (disposed || boundShell === shell) return;
        boundShell = shell;
        shell.addEventListener('nimi:scope-change', onScopeChange);
        shell.addEventListener('nimi:state-change', onStateChange);
        shell.addEventListener('nimi:revoked', onRevoked);
        syncWithLifecycle(lifecycle.applyInitial(shell.scope, shell.snapshot));
    };

    const immediate = options.shell ?? getNimiShell();
    if (immediate) {
        bind(immediate);
    } else if (typeof document !== 'undefined') {
        void waitForNimiShell({ timeoutMs: 15_000 })
            .then((shell) => bind(shell))
            .catch(() => undefined);
    }

    return () => {
        disposed = true;
        stopCurrent();
        if (boundShell) {
            boundShell.removeEventListener('nimi:scope-change', onScopeChange);
            boundShell.removeEventListener('nimi:state-change', onStateChange);
            boundShell.removeEventListener('nimi:revoked', onRevoked);
            boundShell = null;
        }
    };
}
