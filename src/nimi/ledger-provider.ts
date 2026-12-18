import {
    getNimiShell,
    waitForNimiShell,
    type NimiAppScope,
    type NimiShellElement,
} from '@nimiplatform/app-shell';
import {
    getLocalIntegrationProvider,
    type NimiAppIntegrationProvider,
    type NimiIntegrationProviderOperation,
} from '@nimiplatform/sdk/app';

export const EZBOOKKEEPING_LEDGER_INTEGRATION_ID = 'io.github.nimiplatform.ezbookkeeping.ledger.v1';
export const EZBOOKKEEPING_LEDGER_DISPLAY_NAME = 'ezBookkeeping · Personal Ledger';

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
    readonly sourceApp?: string;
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
}

export interface LedgerProviderBackend {
    readonly listAccounts: () => Promise<readonly LedgerAccountInfo[]>;
    readonly recordTransaction: (
        input: RecordLedgerTransactionInput,
    ) => Promise<RecordLedgerTransactionOutput>;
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
        comment: { type: 'string', maxLength: 256 },
        date: { type: 'string', maxLength: 32 },
        accountId: { type: 'string', maxLength: 64 },
        sourceApp: { type: 'string', maxLength: 128 },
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

function parseRecordInput(raw: unknown): RecordLedgerTransactionInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('LEDGER_INVALID_INPUT');
    }
    const obj = raw as Record<string, unknown>;
    const type = obj.type === 'income' ? 'income' : obj.type === 'expense' ? 'expense' : null;
    if (!type) throw new Error('LEDGER_INVALID_TYPE');
    const amount = Number(obj.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) {
        throw new Error('LEDGER_INVALID_AMOUNT');
    }
    const currency = typeof obj.currency === 'string' && obj.currency.trim()
        ? obj.currency.trim().toUpperCase().slice(0, 16)
        : '';
    if (!currency) throw new Error('LEDGER_INVALID_CURRENCY');
    const comment = typeof obj.comment === 'string' && obj.comment.trim()
        ? obj.comment.trim().slice(0, 256)
        : '';
    if (!comment) throw new Error('LEDGER_INVALID_COMMENT');

    const date = typeof obj.date === 'string' && obj.date.trim()
        ? obj.date.trim().slice(0, 32)
        : undefined;
    const accountId = typeof obj.accountId === 'string' && obj.accountId.trim()
        ? obj.accountId.trim().slice(0, 64)
        : undefined;
    const sourceApp = typeof obj.sourceApp === 'string' && obj.sourceApp.trim()
        ? obj.sourceApp.trim().slice(0, 128)
        : undefined;

    return { type, amount, currency, comment, date, accountId, sourceApp };
}

export async function dispatchLedgerOperation(
    backend: LedgerProviderBackend,
    operation: string,
    inputJson: string,
): Promise<unknown> {
    const parsedInput = inputJson ? (JSON.parse(inputJson) as unknown) : {};
    if (operation === 'ledger.list_accounts') {
        const accounts = await backend.listAccounts();
        return { accounts };
    }
    if (operation === 'ledger.record_transaction') {
        const input = parseRecordInput(parsedInput);
        return await backend.recordTransaction(input);
    }
    throw new Error('LEDGER_UNSUPPORTED_OPERATION');
}

export async function serveLedgerIntegrationScope(
    provider: NimiAppIntegrationProvider,
    backend: LedgerProviderBackend,
    signal: AbortSignal,
): Promise<void> {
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
            for (const call of batch.calls) {
                if (signal.aborted) return;
                let resultJson = '';
                let errorCode = '';
                try {
                    if (call.targetRef !== target.targetRef) {
                        throw new Error('LEDGER_TARGET_MISMATCH');
                    }
                    const payload = await dispatchLedgerOperation(backend, call.operation, call.inputJson);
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

/**
 * Passively attaches to `<nimi-shell>` and registers ezBookkeeping as a local
 * `integration.provide` provider whenever the Runtime scope is connected.
 * Never opens Nimi Center or interrupts guest/local-only usage.
 */
export function attachEzBookkeepingIntegrationProvider(
    backend: LedgerProviderBackend,
    options: { readonly shell?: NimiShellElement | null } = {},
): () => void {
    let disposed = false;
    let activeController: AbortController | null = null;
    let activeScopeRef: NimiAppScope | null = null;
    let boundShell: NimiShellElement | null = null;

    const stopCurrent = (): void => {
        activeController?.abort();
        activeController = null;
        activeScopeRef = null;
    };

    const startForScope = (scope: NimiAppScope | null | undefined): void => {
        if (disposed) return;
        if (!scope || scope.signal.aborted) {
            stopCurrent();
            return;
        }
        if (activeScopeRef === scope) return;
        stopCurrent();

        const provider = getLocalIntegrationProvider(scope.client);
        if (!provider) return;

        const controller = new AbortController();
        activeController = controller;
        activeScopeRef = scope;

        const onScopeAbort = () => controller.abort();
        scope.signal.addEventListener('abort', onScopeAbort, { once: true });

        void serveLedgerIntegrationScope(provider, backend, controller.signal)
            .catch(() => {
                // Provider unavailable or integration.provide not active on this session.
            })
            .finally(() => {
                scope.signal.removeEventListener('abort', onScopeAbort);
                if (activeController === controller) {
                    activeController = null;
                    activeScopeRef = null;
                }
            });
    };

    const onScopeChange = (event: Event): void => {
        const detail = (event as CustomEvent<{ scope?: NimiAppScope | null }>).detail;
        startForScope(detail?.scope ?? null);
    };

    const onRevoked = (): void => {
        stopCurrent();
    };

    const bind = (shell: NimiShellElement): void => {
        if (disposed || boundShell === shell) return;
        boundShell = shell;
        shell.addEventListener('nimi:scope-change', onScopeChange);
        shell.addEventListener('nimi:revoked', onRevoked);
        startForScope(shell.scope);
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
            boundShell.removeEventListener('nimi:revoked', onRevoked);
            boundShell = null;
        }
    };
}
