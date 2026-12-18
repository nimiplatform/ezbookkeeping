import type { Pinia } from 'pinia';
import { useUserStore } from '@/stores/user.ts';
import { useAccountsStore } from '@/stores/account.ts';
import { useTransactionCategoriesStore } from '@/stores/transactionCategory.ts';
import { useTransactionsStore } from '@/stores/transaction.ts';
import { useOverviewStore } from '@/stores/overview.ts';
import { useDesktopPageStore } from '@/stores/desktopPage.ts';
import { CategoryType } from '@/core/category.ts';
import { TransactionType } from '@/core/transaction.ts';
import { Transaction } from '@/models/transaction.ts';
import { generateRandomUUID } from '@/lib/misc.ts';
import { getBrowserTimezoneName, getCurrentUnixTime, getTimezoneOffsetMinutes } from '@/lib/datetime.ts';
import { getTimeZone } from '@/lib/settings.ts';
import {
    attachEzBookkeepingIntegrationProvider,
    type LedgerAccountInfo,
    type LedgerProviderBackend,
    type RecordLedgerTransactionInput,
    type RecordLedgerTransactionOutput,
} from './ledger-provider.ts';

function parseDateToUnixSeconds(dateStr?: string): number {
    if (dateStr) {
        const ms = Date.parse(dateStr);
        if (Number.isFinite(ms)) {
            return Math.floor(ms / 1000);
        }
    }
    return getCurrentUnixTime();
}

export function startEzBookkeepingPiniaIntegrationProvider(pinia: Pinia): () => void {
    const backend: LedgerProviderBackend = {
        async listAccounts(): Promise<readonly LedgerAccountInfo[]> {
            const accountsStore = useAccountsStore(pinia);
            const userStore = useUserStore(pinia);
            await accountsStore.loadAllAccounts({ force: false }).catch(() => undefined);
            return accountsStore.allVisiblePlainAccounts.map((acct) => ({
                id: acct.id,
                name: acct.name,
                currency: acct.currency || userStore.currentUserDefaultCurrency || 'USD',
                balanceMinor: Number(acct.balance) || 0,
            }));
        },

        async recordTransaction(
            input: RecordLedgerTransactionInput,
        ): Promise<RecordLedgerTransactionOutput> {
            const accountsStore = useAccountsStore(pinia);
            const categoriesStore = useTransactionCategoriesStore(pinia);
            const transactionsStore = useTransactionsStore(pinia);
            const overviewStore = useOverviewStore(pinia);
            const userStore = useUserStore(pinia);
            const desktopPageStore = useDesktopPageStore(pinia);

            await Promise.all([
                accountsStore.loadAllAccounts({ force: false }).catch(() => undefined),
                categoriesStore.loadAllCategories({ force: false }).catch(() => undefined),
            ]);

            const accounts = accountsStore.allVisiblePlainAccounts;
            const chosenAccount =
                (input.accountId ? accounts.find((a) => a.id === input.accountId) : undefined)
                ?? accounts.find((a) => (a.currency || '').toUpperCase() === input.currency.toUpperCase())
                ?? accounts[0];
            if (!chosenAccount) {
                throw new Error('LEDGER_NO_ACCOUNT');
            }

            const catType = input.type === 'income' ? CategoryType.Income : CategoryType.Expense;
            const primaries = categoriesStore.allTransactionCategories[catType] ?? [];
            let chosenCategoryId = '';
            let chosenCategoryName = input.type === 'income' ? 'Income' : 'Expense';
            for (const primary of primaries) {
                if (primary.hidden) continue;
                const sub = primary.subCategories?.find((s) => !s.hidden);
                if (sub) {
                    chosenCategoryId = sub.id;
                    chosenCategoryName = `${primary.name} / ${sub.name}`;
                    break;
                }
            }
            if (!chosenCategoryId) {
                throw new Error('LEDGER_NO_CATEGORY');
            }

            const txType = input.type === 'income' ? TransactionType.Income : TransactionType.Expense;
            const txTime = parseDateToUnixSeconds(input.date);
            const tzName = getTimeZone() || getBrowserTimezoneName();
            const utcOffset = getTimezoneOffsetMinutes(txTime);
            const minorAmount = Math.round(input.amount * 100);

            const tx = Transaction.createNewTransaction(txType, txTime, tzName, utcOffset);
            tx.setCategoryId(chosenCategoryId);
            tx.sourceAccountId = chosenAccount.id;
            tx.sourceAmount = minorAmount;
            tx.comment = input.sourceApp
                ? `[${input.sourceApp}] ${input.comment}`
                : input.comment;

            await transactionsStore.saveTransaction({
                transaction: tx,
                defaultCurrency: userStore.currentUserDefaultCurrency || input.currency || 'USD',
                isEdit: false,
                clientSessionId: generateRandomUUID(),
            });

            await Promise.all([
                accountsStore.loadAllAccounts({ force: true }).catch(() => undefined),
                overviewStore.loadTransactionOverview({ force: true }).catch(() => undefined),
            ]);

            desktopPageStore.addToast(`Recorded ${input.currency} ${input.amount.toFixed(2)} (${input.comment})`);

            return {
                ok: true,
                recordedAt: new Date(txTime * 1000).toISOString(),
                type: input.type,
                amount: input.amount,
                currency: chosenAccount.currency || input.currency,
                accountId: chosenAccount.id,
                accountName: chosenAccount.name,
                categoryName: chosenCategoryName,
                comment: tx.comment,
            };
        },
    };

    return attachEzBookkeepingIntegrationProvider(backend);
}
