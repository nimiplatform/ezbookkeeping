import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Pinia } from 'pinia';
import { CategoryType } from '@/core/category.ts';
import { deriveHandoffClientSessionId } from '../ledger-provider.ts';

const saveTransactionMock = vi.fn();
const loadAllAccountsMock = vi.fn(async () => undefined);
const loadAllCategoriesMock = vi.fn(async () => undefined);
const loadOverviewMock = vi.fn(async () => undefined);
const addToastMock = vi.fn();

const mockAccounts = [
    { id: 'acc-usd', name: 'Personal Wallet', currency: 'USD', balance: 50000 },
    { id: 'acc-eur', name: 'Travel Card', currency: 'EUR', balance: 12000 },
];

const mockCategories: Record<number, Array<{ id: string; name: string; hidden: boolean; subCategories: Array<{ id: string; name: string; hidden: boolean }> }>> = {
    [CategoryType.Income]: [
        {
            id: 'cat-inc-1',
            name: 'Occupational Income',
            hidden: false,
            subCategories: [{ id: 'cat-salary', name: 'Salary', hidden: false }],
        },
    ],
    [CategoryType.Expense]: [
        {
            id: 'cat-exp-1',
            name: 'Food & Drink',
            hidden: false,
            subCategories: [
                { id: 'cat-groceries', name: 'Groceries', hidden: false },
                { id: 'cat-dining', name: 'Dining', hidden: false },
            ],
        },
    ],
};

vi.mock('@/stores/user.ts', () => ({
    useUserStore: () => ({ currentUserDefaultCurrency: 'USD' }),
}));

vi.mock('@/stores/account.ts', () => ({
    useAccountsStore: () => ({
        loadAllAccounts: loadAllAccountsMock,
        allVisiblePlainAccounts: mockAccounts,
    }),
}));

vi.mock('@/stores/transactionCategory.ts', () => ({
    useTransactionCategoriesStore: () => ({
        loadAllCategories: loadAllCategoriesMock,
        allTransactionCategories: mockCategories,
    }),
}));

vi.mock('@/stores/transaction.ts', () => ({
    useTransactionsStore: () => ({
        saveTransaction: saveTransactionMock,
    }),
}));

vi.mock('@/stores/overview.ts', () => ({
    useOverviewStore: () => ({
        loadTransactionOverview: loadOverviewMock,
    }),
}));

vi.mock('@/stores/desktopPage.ts', () => ({
    useDesktopPageStore: () => ({
        addToast: addToastMock,
    }),
}));

vi.mock('@/lib/settings.ts', () => ({
    getTimeZone: () => 'UTC',
}));

vi.mock('@/lib/datetime.ts', () => ({
    getBrowserTimezoneName: () => 'UTC',
    getCurrentUnixTime: () => 1766000000,
    getTimezoneOffsetMinutes: () => 0,
}));

vi.mock('@/models/transaction.ts', () => ({
    Transaction: {
        createNewTransaction: (type: number, time: number, tzName: string, utcOffset: number) => ({
            type,
            time,
            tzName,
            utcOffset,
            categoryId: '',
            sourceAccountId: '',
            sourceAmount: 0,
            comment: '',
            setCategoryId(id: string) {
                this.categoryId = id;
            },
        }),
    },
}));

import { createEzBookkeepingPiniaLedgerBackend } from '../ledger-provider-bridge.ts';

describe('ezBookkeeping Pinia ledger provider bridge', () => {
    const fakePinia = {} as Pinia;

    beforeEach(() => {
        saveTransactionMock.mockReset();
        loadAllAccountsMock.mockClear();
        loadAllCategoriesMock.mockClear();
        loadOverviewMock.mockClear();
        addToastMock.mockClear();
    });

    it('passes deterministic clientSessionId derived from idempotencyKey, caps comment to 255 chars, and returns transactionId', async () => {
        saveTransactionMock.mockResolvedValue({ id: 'tx-saved-99' });
        const backend = createEzBookkeepingPiniaLedgerBackend(fakePinia);

        const longComment = 'A'.repeat(280);
        const result = await backend.recordTransaction({
            type: 'expense',
            amount: 18.25,
            currency: 'USD',
            comment: longComment,
            accountId: 'acc-usd',
            categoryId: 'cat-dining',
            sourceApp: 'Spliit',
            idempotencyKey: 'spliit:confirm-77',
            dataOrigin: 'real',
        });

        expect(saveTransactionMock).toHaveBeenCalledTimes(1);
        const callArg = saveTransactionMock.mock.calls[0]![0] as {
            transaction: { comment: string; categoryId: string; sourceAccountId: string; sourceAmount: number };
            clientSessionId: string;
        };
        expect(callArg.clientSessionId).toBe(deriveHandoffClientSessionId('spliit:confirm-77'));
        expect(callArg.transaction.categoryId).toBe('cat-dining');
        expect(callArg.transaction.sourceAccountId).toBe('acc-usd');
        expect(callArg.transaction.sourceAmount).toBe(1825);
        expect(callArg.transaction.comment.length).toBe(255);
        expect(result.transactionId).toBe('tx-saved-99');
        expect(result.categoryName).toBe('Food & Drink / Dining');
    });

    it('fails closed on sample data, missing explicit accountId, or missing explicit categoryId', async () => {
        const backend = createEzBookkeepingPiniaLedgerBackend(fakePinia);

        await expect(
            backend.recordTransaction({
                type: 'expense',
                amount: 10,
                currency: 'USD',
                comment: 'Sample expense',
                dataOrigin: 'sample',
            }),
        ).rejects.toThrow('LEDGER_SAMPLE_DATA_REJECTED');

        await expect(
            backend.recordTransaction({
                type: 'expense',
                amount: 10,
                currency: 'USD',
                comment: 'Wrong account',
                accountId: 'acc-does-not-exist',
            }),
        ).rejects.toThrow('LEDGER_ACCOUNT_NOT_FOUND');

        await expect(
            backend.recordTransaction({
                type: 'expense',
                amount: 10,
                currency: 'USD',
                comment: 'Wrong category',
                categoryId: 'cat-does-not-exist',
            }),
        ).rejects.toThrow('LEDGER_CATEGORY_NOT_FOUND');

        expect(saveTransactionMock).not.toHaveBeenCalled();
    });
});
