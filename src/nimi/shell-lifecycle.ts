import type {
    NimiAppScope,
    NimiAppSessionSnapshot,
} from '@nimiplatform/app-shell';

export interface NimiShellLifecycleState {
    readonly scope: NimiAppScope | null;
    readonly viewKey: string | null;
    readonly revocationLatched: boolean;
    readonly retained: boolean;
}

/** A paused view keeps its workspace key but grants no ledger operations. */
export function ledgerSessionState(snapshot: NimiAppSessionSnapshot): NimiShellLifecycleState {
    const view = snapshot.revoked ? null : snapshot.view;
    return {
        scope: view?.scope ?? null,
        viewKey: view?.viewKey ?? null,
        retained: view !== null && !view.scope,
        revocationLatched: snapshot.revoked,
    };
}
