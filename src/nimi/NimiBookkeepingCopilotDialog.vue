<template>
    <v-dialog width="680" :persistent="running || ocrRunning || saving" v-model="showState">
        <v-card class="nimi-copilot-card">
            <v-card-title class="d-flex align-center justify-space-between pa-4 pb-2 flex-wrap gap-2">
                <div class="d-flex align-center gap-2">
                    <v-icon color="primary" :icon="mdiAutoFix" size="22" />
                    <span class="text-title-medium font-weight-medium">AI Bookkeeping Copilot</span>
                </div>
                <div class="d-flex align-center gap-2">
                    <nimi-model-pill slot-id="advisor"></nimi-model-pill>
                    <v-btn icon variant="text" density="compact" :disabled="running || ocrRunning || saving"
                           aria-label="Close" @click="closeDialog">
                        <v-icon :icon="mdiClose" size="20" />
                    </v-btn>
                </div>
            </v-card-title>

            <v-divider />

            <v-card-text class="pa-4">
                <div class="d-flex align-center justify-space-between flex-wrap gap-2 mb-3">
                    <v-btn-toggle v-model="mode" mandatory density="compact" color="primary" variant="outlined"
                                  :disabled="running || ocrRunning || saving">
                        <v-btn value="entry" size="small">Quick Entry</v-btn>
                        <v-btn value="insights" size="small">Monthly Insights</v-btn>
                    </v-btn-toggle>

                    <v-btn v-if="mode === 'entry'" variant="tonal" size="small" color="primary"
                           :loading="ocrRunning" :disabled="running || saving"
                           @click="openReceiptPicker">
                        <v-icon start :icon="mdiCameraOutline" size="18" />
                        Scan Receipt
                    </v-btn>
                </div>

                <v-textarea
                    data-testid="nimi-bk-prompt"
                    v-model="promptText"
                    :label="mode === 'entry' ? 'Describe a transaction or paste receipt text' : 'Ask about your accounts, categories, or monthly spending'"
                    :placeholder="mode === 'entry' ? 'Spent $28.50 on groceries at Trader Joe\'s' : 'Summarize my recent spending and highlight top categories'"
                    rows="3"
                    auto-grow
                    variant="outlined"
                    density="comfortable"
                    :disabled="running || ocrRunning || saving"
                    hide-details="auto"
                    @keydown.ctrl.enter.prevent="runCopilot"
                    @keydown.meta.enter.prevent="runCopilot"
                />

                <div class="d-flex flex-wrap gap-2 mt-2 mb-3">
                    <v-chip
                        v-for="example in activeExamples"
                        :key="example"
                        size="small"
                        variant="tonal"
                        :disabled="running || ocrRunning || saving"
                        @click="promptText = example"
                    >
                        {{ example }}
                    </v-chip>
                </div>

                <div class="d-flex align-center gap-2 mb-3">
                    <v-btn
                        data-testid="nimi-bk-run-btn"
                        color="primary"
                        variant="flat"
                        :loading="running"
                        :disabled="ocrRunning || saving || (!promptText.trim() && mode === 'entry')"
                        @click="runCopilot"
                    >
                        {{ mode === 'entry' ? 'Parse Transaction' : 'Generate Insights' }}
                    </v-btn>

                    <v-btn
                        v-if="running || ocrRunning"
                        color="error"
                        variant="outlined"
                        @click="cancelActiveRequest"
                    >
                        Stop
                    </v-btn>
                </div>

                <v-alert v-if="errorMessage" type="error" variant="tonal" density="compact" class="mb-3" closable
                         @click:close="errorMessage = ''">
                    {{ errorMessage }}
                </v-alert>

                <div
                    v-if="outputText || running"
                    data-testid="nimi-bk-output"
                    class="nimi-copilot-output pa-3 rounded border mb-3"
                >
                    <div class="text-body-medium" style="white-space: pre-wrap">{{ outputText || 'Thinking...' }}</div>
                </div>

                <v-sheet v-if="mode === 'entry' && editableDraft" border rounded class="pa-3">
                    <div class="text-subtitle-2 font-weight-medium mb-3">Review Transaction Draft</div>
                    <v-alert
                        v-if="editableDraft.fromExamplePrompt"
                        type="warning"
                        variant="tonal"
                        density="compact"
                        class="mb-3"
                    >
                        Sample prompt example — update the amount, date, or memo to your real transaction before saving to your personal ledger.
                    </v-alert>
                    <v-row dense>
                        <v-col cols="12" sm="4">
                            <v-select
                                v-model="editableDraft.type"
                                label="Type"
                                :items="draftTypeItems"
                                item-title="label"
                                item-value="value"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                                @update:model-value="onDraftTypeChanged"
                            />
                        </v-col>
                        <v-col cols="12" sm="4">
                            <v-text-field
                                v-model.number="editableDraft.amount"
                                label="Amount"
                                type="number"
                                step="0.01"
                                min="0.01"
                                :suffix="editableDraft.currency"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                        <v-col cols="12" sm="4">
                            <v-text-field
                                v-model="editableDraft.date"
                                label="Date"
                                type="date"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                        <v-col cols="12" sm="6">
                            <v-select
                                v-model="editableDraft.categoryId"
                                label="Category"
                                :items="matchingCategoriesForDraft"
                                item-title="label"
                                item-value="id"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                        <v-col cols="12" sm="6">
                            <v-select
                                v-model="editableDraft.accountId"
                                label="Account"
                                :items="accountSelectItems"
                                item-title="label"
                                item-value="id"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                        <v-col v-if="editableDraft.type === 'transfer'" cols="12" sm="6">
                            <v-select
                                v-model="destinationAccountId"
                                label="Destination Account"
                                :items="accountSelectItems"
                                item-title="label"
                                item-value="id"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                        <v-col cols="12">
                            <v-text-field
                                v-model="editableDraft.comment"
                                label="Description / Memo"
                                density="compact"
                                variant="outlined"
                                hide-details="auto"
                                :disabled="saving"
                            />
                        </v-col>
                    </v-row>

                    <div class="d-flex justify-end mt-3">
                        <v-btn
                            data-testid="nimi-bk-apply-btn"
                            color="primary"
                            variant="flat"
                            :loading="saving"
                            :disabled="!canApplyDraft"
                            @click="applyDraftToLedger"
                        >
                            Save to Ledger
                        </v-btn>
                    </div>
                </v-sheet>
            </v-card-text>
        </v-card>

        <input
            ref="receiptInputRef"
            type="file"
            style="display: none"
            accept="image/png,image/jpeg,image/webp"
            @change="onReceiptFileSelected"
        />
    </v-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { mdiAutoFix, mdiCameraOutline, mdiClose } from '@mdi/js';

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
import services from '@/lib/services.ts';

import {
    runBookkeepingCopilotStream,
    runReceiptOcr,
    type CopilotMode,
    type DraftTransactionKind,
    type LedgerAccountContext,
    type LedgerCategoryContext,
    type LedgerContextSnapshot,
    type LedgerRecentTransactionContext,
} from './copilot.ts';

interface EditableDraftState {
    confirmationId: string;
    fromExamplePrompt: boolean;
    type: DraftTransactionKind;
    amount: number;
    currency: string;
    categoryId: string;
    accountId: string;
    date: string;
    comment: string;
}

const props = defineProps<{
    show: boolean;
}>();

const emit = defineEmits<{
    (e: 'update:show', value: boolean): void;
    (e: 'applied'): void;
}>();

const userStore = useUserStore();
const accountsStore = useAccountsStore();
const categoriesStore = useTransactionCategoriesStore();
const transactionsStore = useTransactionsStore();
const overviewStore = useOverviewStore();
const desktopPageStore = useDesktopPageStore();

const mode = ref<CopilotMode>('entry');
const promptText = ref<string>('');
const outputText = ref<string>('');
const errorMessage = ref<string>('');
const running = ref<boolean>(false);
const ocrRunning = ref<boolean>(false);
const saving = ref<boolean>(false);
const editableDraft = ref<EditableDraftState | null>(null);
const destinationAccountId = ref<string>('');
const receiptInputRef = ref<HTMLInputElement | null>(null);

let activeAbortController: AbortController | null = null;
let savingInFlight = false;
const committedConfirmationIds = new Set<string>();

const showState = computed<boolean>({
    get: () => props.show,
    set: (value: boolean) => {
        if (!value) {
            cancelActiveRequest();
        }
        emit('update:show', value);
    },
});

const draftTypeItems = [
    { label: 'Expense', value: 'expense' as const },
    { label: 'Income', value: 'income' as const },
    { label: 'Transfer', value: 'transfer' as const },
];

const entryExamples = [
    "Spent $28.50 on groceries at Trader Joe's",
    'Paid $6.75 for iced latte at Blue Bottle',
    'Received $2400 salary deposit',
];

const insightExamples = [
    'Summarize my recent spending and highlight top categories',
    'Where can I trim discretionary expenses this month?',
];

const activeExamples = computed<readonly string[]>(() => (mode.value === 'entry' ? entryExamples : insightExamples));

function getTodayIso(): string {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function collectLedgerCategories(): LedgerCategoryContext[] {
    const result: LedgerCategoryContext[] = [];
    const mapping: ReadonlyArray<readonly [CategoryType, DraftTransactionKind]> = [
        [CategoryType.Expense, 'expense'],
        [CategoryType.Income, 'income'],
        [CategoryType.Transfer, 'transfer'],
    ];

    for (const [catType, kind] of mapping) {
        const primaries = categoriesStore.allTransactionCategories[catType] ?? [];
        for (const primary of primaries) {
            if (primary.hidden) continue;
            if (primary.subCategories && primary.subCategories.length > 0) {
                for (const sub of primary.subCategories) {
                    if (sub.hidden) continue;
                    result.push({
                        id: sub.id,
                        name: sub.name,
                        parentName: primary.name,
                        type: kind,
                    });
                }
            }
        }
    }

    return result;
}

function collectLedgerAccounts(): LedgerAccountContext[] {
    return accountsStore.allVisiblePlainAccounts.map((acct) => ({
        id: acct.id,
        name: acct.name,
        currency: acct.currency || userStore.currentUserDefaultCurrency || 'USD',
        balanceMinor: Number(acct.balance) || 0,
    }));
}

const allLedgerCategories = computed<LedgerCategoryContext[]>(() => collectLedgerCategories());

const matchingCategoriesForDraft = computed(() => {
    const targetType = editableDraft.value?.type ?? 'expense';
    return allLedgerCategories.value
        .filter((cat) => cat.type === targetType)
        .map((cat) => ({
            id: cat.id,
            label: cat.parentName ? `${cat.parentName} / ${cat.name}` : cat.name,
        }));
});

const accountSelectItems = computed(() => {
    return collectLedgerAccounts().map((acct) => ({
        id: acct.id,
        label: `${acct.name} (${acct.currency})`,
    }));
});

const canApplyDraft = computed<boolean>(() => {
    const draft = editableDraft.value;
    if (!draft || saving.value) return false;
    if (!Number.isFinite(draft.amount) || draft.amount <= 0) return false;
    if (!draft.categoryId || !draft.accountId) return false;
    if (draft.type === 'transfer' && !destinationAccountId.value) return false;
    return true;
});

watch(() => props.show, (opened) => {
    if (opened) {
        errorMessage.value = '';
        void ensureLedgerMetadataLoaded();
    }
});

watch(mode, () => {
    errorMessage.value = '';
    if (mode.value === 'insights') {
        editableDraft.value = null;
    }
});

async function ensureLedgerMetadataLoaded(): Promise<void> {
    await Promise.all([
        accountsStore.loadAllAccounts({ force: false }).catch(() => undefined),
        categoriesStore.loadAllCategories({ force: false }).catch(() => undefined),
    ]);
}

async function buildLedgerContextSnapshot(): Promise<LedgerContextSnapshot> {
    await ensureLedgerMetadataLoaded();

    const defaultCurrency = userStore.currentUserDefaultCurrency || 'USD';
    const accounts = collectLedgerAccounts();
    const categories = collectLedgerCategories();
    const accountNameById = new Map(accounts.map((a) => [a.id, a.name]));
    const categoryNameById = new Map(categories.map((c) => [c.id, c.parentName ? `${c.parentName} / ${c.name}` : c.name]));

    const recentTransactions: LedgerRecentTransactionContext[] = [];
    if (mode.value === 'insights') {
        try {
            const response = await services.getTransactions({
                count: 25,
                page: 1,
                withCount: false,
                type: 0,
                categoryIds: '',
                accountIds: '',
                tagFilter: '',
                amountFilter: '',
                keyword: '',
                matchMode: 0,
                maxTime: 0,
                minTime: 0,
            });
            const items = response.data?.result?.items ?? [];
            for (const item of items) {
                const kind: DraftTransactionKind = item.type === TransactionType.Income
                    ? 'income'
                    : item.type === TransactionType.Transfer
                        ? 'transfer'
                        : 'expense';
                const txDate = new Date(item.time * 1000).toISOString().slice(0, 10);
                recentTransactions.push({
                    date: txDate,
                    type: kind,
                    amountMinor: item.sourceAmount,
                    currency: defaultCurrency,
                    categoryName: categoryNameById.get(item.categoryId) || 'Uncategorized',
                    accountName: accountNameById.get(item.sourceAccountId) || 'Account',
                    comment: item.comment || '',
                });
            }
        } catch {
            // Keep snapshot grounded with accounts & categories even if recent list is empty.
        }
    }

    return {
        defaultCurrency,
        todayIso: getTodayIso(),
        accounts,
        categories,
        recentTransactions,
    };
}

function onDraftTypeChanged(nextType: DraftTransactionKind): void {
    if (!editableDraft.value) return;
    const validForType = allLedgerCategories.value.filter((c) => c.type === nextType);
    if (!validForType.some((c) => c.id === editableDraft.value?.categoryId)) {
        editableDraft.value.categoryId = validForType[0]?.id ?? '';
    }
    if (nextType === 'transfer' && !destinationAccountId.value) {
        const accounts = collectLedgerAccounts();
        const other = accounts.find((a) => a.id !== editableDraft.value?.accountId);
        destinationAccountId.value = other?.id ?? accounts[0]?.id ?? '';
    }
}

function cancelActiveRequest(): void {
    if (activeAbortController) {
        activeAbortController.abort();
        activeAbortController = null;
    }
    running.value = false;
    ocrRunning.value = false;
}

function closeDialog(): void {
    cancelActiveRequest();
    emit('update:show', false);
}

async function runCopilot(): Promise<void> {
    if (running.value || ocrRunning.value) return;
    const text = promptText.value.trim();
    if (mode.value === 'entry' && !text) return;

    errorMessage.value = '';
    outputText.value = '';
    editableDraft.value = null;
    running.value = true;

    const controller = new AbortController();
    activeAbortController = controller;

    try {
        const ledgerContext = await buildLedgerContextSnapshot();
        const result = await runBookkeepingCopilotStream({
            mode: mode.value,
            promptText: text,
            ledgerContext,
            signal: controller.signal,
            onDelta: (accumulated) => {
                outputText.value = accumulated;
            },
        });

        if (result.status === 'connection-required') {
            // <nimi-shell> drawer handles connection/slot guidance without redundant error toasts.
            return;
        }
        if (result.status === 'canceled') {
            return;
        }
        if (result.status === 'failed') {
            errorMessage.value = result.message;
            return;
        }

        outputText.value = result.text;
        if (mode.value === 'entry' && result.draft) {
            const isVerbatimExample = entryExamples.some((example) => example.trim() === text);
            editableDraft.value = {
                confirmationId: generateRandomUUID(),
                fromExamplePrompt: isVerbatimExample,
                type: result.draft.type,
                amount: result.draft.amount,
                currency: result.draft.currency,
                categoryId: result.draft.categoryId,
                accountId: result.draft.accountId,
                date: result.draft.date,
                comment: result.draft.comment,
            };
            if (result.draft.type === 'transfer') {
                const accounts = collectLedgerAccounts();
                const other = accounts.find((a) => a.id !== result.draft?.accountId);
                destinationAccountId.value = other?.id ?? accounts[0]?.id ?? '';
            }
        }
    } finally {
        if (activeAbortController === controller) {
            activeAbortController = null;
        }
        running.value = false;
    }
}

function openReceiptPicker(): void {
    receiptInputRef.value?.click();
}

async function onReceiptFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (input) {
        input.value = '';
    }
    if (!file) return;

    const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
    const mimeType = allowedMimes.has(file.type)
        ? (file.type as 'image/png' | 'image/jpeg' | 'image/webp')
        : 'image/jpeg';

    errorMessage.value = '';
    ocrRunning.value = true;
    const controller = new AbortController();
    activeAbortController = controller;

    try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const result = await runReceiptOcr({
            fileBytes: bytes,
            mimeType,
            signal: controller.signal,
        });

        if (result.status === 'connection-required' || result.status === 'canceled') {
            return;
        }
        if (result.status === 'failed') {
            errorMessage.value = result.message;
            return;
        }

        promptText.value = result.text;
        desktopPageStore.addToast('Receipt text extracted. Review and click Parse Transaction.');
    } finally {
        if (activeAbortController === controller) {
            activeAbortController = null;
        }
        ocrRunning.value = false;
    }
}

function toTransactionUnixSeconds(isoDate: string): number {
    if (/^\d{4}-\d{2}-\d{2}$/u.test(isoDate)) {
        const now = new Date();
        const [yearStr, monthStr, dayStr] = isoDate.split('-');
        const parsed = new Date(
            Number(yearStr),
            Number(monthStr) - 1,
            Number(dayStr),
            now.getHours(),
            now.getMinutes(),
            now.getSeconds(),
        );
        if (!Number.isNaN(parsed.getTime())) {
            return Math.floor(parsed.getTime() / 1000);
        }
    }
    return getCurrentUnixTime();
}

async function applyDraftToLedger(): Promise<void> {
    const draft = editableDraft.value;
    if (!draft || !canApplyDraft.value || savingInFlight) return;
    if (committedConfirmationIds.has(draft.confirmationId)) return;

    savingInFlight = true;
    saving.value = true;
    errorMessage.value = '';

    try {
        const txType = draft.type === 'income'
            ? TransactionType.Income
            : draft.type === 'transfer'
                ? TransactionType.Transfer
                : TransactionType.Expense;
        const txTime = toTransactionUnixSeconds(draft.date);
        const tzName = getTimeZone() || getBrowserTimezoneName();
        const utcOffset = getTimezoneOffsetMinutes(txTime);
        const minorAmount = Math.round(draft.amount * 100);

        const tx = Transaction.createNewTransaction(txType, txTime, tzName, utcOffset);
        tx.setCategoryId(draft.categoryId);
        tx.sourceAccountId = draft.accountId;
        tx.sourceAmount = minorAmount;
        tx.comment = draft.comment.trim().slice(0, 255);

        if (txType === TransactionType.Transfer) {
            tx.destinationAccountId = destinationAccountId.value || draft.accountId;
            tx.destinationAmount = minorAmount;
        }

        await transactionsStore.saveTransaction({
            transaction: tx,
            defaultCurrency: userStore.currentUserDefaultCurrency || draft.currency || 'USD',
            isEdit: false,
            clientSessionId: draft.confirmationId,
        });

        committedConfirmationIds.add(draft.confirmationId);
        editableDraft.value = null;

        await Promise.all([
            accountsStore.loadAllAccounts({ force: true }).catch(() => undefined),
            overviewStore.loadTransactionOverview({ force: true }).catch(() => undefined),
        ]);

        desktopPageStore.addToast('Transaction saved to ledger');
        emit('applied');
        closeDialog();
    } catch (error) {
        if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
            errorMessage.value = error.message;
        } else {
            errorMessage.value = 'Unable to save transaction to ledger.';
        }
    } finally {
        savingInFlight = false;
        saving.value = false;
    }
}

onBeforeUnmount(() => {
    cancelActiveRequest();
});
</script>

<style scoped>
.nimi-copilot-output {
    max-height: 220px;
    overflow-y: auto;
    background-color: rgba(var(--v-theme-surface-variant), 0.16);
}
</style>
