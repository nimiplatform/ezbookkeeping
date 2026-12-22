import type {
    NimiAppScope,
    NimiAppSessionSnapshot,
    NimiScopeChangeReason,
} from '@nimiplatform/app-shell';

/**
 * Canonical revocation reason codes from `@nimiplatform/app-shell@0.27.0`.
 */
export const NIMI_REVOCATION_REASON_CODES: ReadonlySet<string> = new Set([
    'RUNTIME_CLIENT_SOURCE_PAUSED',
    'RUNTIME_CLIENT_NOT_ADMITTED',
    'SOURCE_NOT_ALLOWED',
    'RUNTIME_CLIENT_CONTEXT_INVALID',
    'PRIMARY_RUNTIME_BINDING_CHANGED',
    'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

export interface NimiShellScopeChangeDetail {
    readonly scope?: NimiAppScope | null;
    readonly viewKey?: string | null;
    readonly retained?: boolean;
    readonly reason?: NimiScopeChangeReason;
}

export interface NimiShellLifecycleState {
    readonly scope: NimiAppScope | null;
    readonly viewKey: string | null;
    readonly revocationLatched: boolean;
    readonly retained: boolean;
}

export interface NimiShellLifecycleTracker {
    getState(): NimiShellLifecycleState;
    applyInitial(
        scope: NimiAppScope | null | undefined,
        snapshot?: NimiAppSessionSnapshot | null,
    ): NimiShellLifecycleState;
    applyScopeChange(
        detail: NimiShellScopeChangeDetail | null | undefined,
        snapshot?: NimiAppSessionSnapshot | null,
    ): NimiShellLifecycleState;
    applyStateChange(snapshot: NimiAppSessionSnapshot | null | undefined): NimiShellLifecycleState;
    applyRevoked(reasonCode?: string | null): NimiShellLifecycleState;
}

export function isNimiRevocationReasonCode(reasonCode: string | null | undefined): boolean {
    return typeof reasonCode === 'string' && NIMI_REVOCATION_REASON_CODES.has(reasonCode);
}

/**
 * Unified `viewKey` precedence matching `@nimiplatform/app-shell@0.27.0`.
 * Never reads or compares `identity.viewKey` (`identity-*`) against
 * `scope.viewKey` (`connection-*`) or `webView.viewKey`.
 */
export function resolveUnifiedViewKey(
    eventViewKey: string | null | undefined,
    snapshot: NimiAppSessionSnapshot | null | undefined,
    scope: NimiAppScope | null | undefined,
): string | null {
    return eventViewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null;
}

function hasSnapshotRevocationSignal(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
    if (!snapshot) {
        return false;
    }
    return Boolean(snapshot.pendingRevocation || isNimiRevocationReasonCode(snapshot.issue?.reasonCode));
}

function isExplicitSignOutSnapshot(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
    if (!snapshot) {
        return false;
    }
    return (
        snapshot.identity.status === 'signed-out'
        && snapshot.runtime.status === 'disconnected'
        && snapshot.runtime.reason === 'signed-out'
        && !hasSnapshotRevocationSignal(snapshot)
    );
}

function isLiveScope(scope: NimiAppScope | null | undefined): scope is NimiAppScope {
    return Boolean(scope && !scope.signal.aborted);
}

function extractConnectedScope(snapshot: NimiAppSessionSnapshot): NimiAppScope | null {
    if (snapshot.runtime.status === 'connected' && isLiveScope(snapshot.runtime.scope)) {
        return snapshot.runtime.scope;
    }
    return null;
}

/**
 * Pure `@nimiplatform/app-shell@0.27.0` lifecycle tracker for Desktop and Web shells.
 *
 * Guarantees:
 * - Unified `viewKey` precedence (`ev.detail.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null`).
 * - Revocation-first (`snapshot.pendingRevocation` + all 6 canonical `NIMI_REVOCATION_REASON_CODES`).
 * - Preserves active `revocationLatched` on non-explicit `identity: signed-out` (including same-tick
 *   unexpected sign-out where `runtime.reason !== 'signed-out'`).
 * - Clears `revocationLatched` ONLY on explicit `runtime.reason === 'signed-out'` (with
 *   `pendingRevocation === false` and no revocation `issue.reasonCode`) or fresh valid connected sign-in.
 * - Consistent Desktop `webView === null` behavior across `nimi:scope-change` and same-tick `nimi:state-change`.
 */
export function createNimiShellLifecycleTracker(): NimiShellLifecycleTracker {
    let scope: NimiAppScope | null = null;
    let viewKey: string | null = null;
    let revocationLatched = false;
    let retained = false;
    let hadPrivateSession = false;

    const getState = (): NimiShellLifecycleState => Object.freeze({
        scope,
        viewKey,
        revocationLatched,
        retained,
    });

    const latchRevocation = (): NimiShellLifecycleState => {
        revocationLatched = true;
        hadPrivateSession = false;
        scope = null;
        viewKey = null;
        retained = false;
        return getState();
    };

    const handleSignedOut = (snapshot: NimiAppSessionSnapshot | null | undefined): NimiShellLifecycleState => {
        if (hasSnapshotRevocationSignal(snapshot)) {
            return latchRevocation();
        }
        if (isExplicitSignOutSnapshot(snapshot)) {
            revocationLatched = false;
        } else if (hadPrivateSession) {
            revocationLatched = true;
        }
        hadPrivateSession = false;
        scope = null;
        viewKey = null;
        retained = false;
        return getState();
    };

    const applyStateChange = (snapshot: NimiAppSessionSnapshot | null | undefined): NimiShellLifecycleState => {
        if (!snapshot) {
            return getState();
        }

        if (hasSnapshotRevocationSignal(snapshot)) {
            return latchRevocation();
        }

        if (snapshot.identity.status === 'signed-out') {
            return handleSignedOut(snapshot);
        }

        const connectedScope = extractConnectedScope(snapshot);
        if (snapshot.identity.status === 'signed-in' && connectedScope) {
            revocationLatched = false;
            hadPrivateSession = true;
            scope = connectedScope;
            viewKey = resolveUnifiedViewKey(undefined, snapshot, connectedScope);
            retained = false;
            return getState();
        }

        if (revocationLatched) {
            scope = null;
            viewKey = null;
            retained = false;
            return getState();
        }

        const webViewScope = isLiveScope(snapshot.webView?.scope) ? snapshot.webView?.scope ?? null : null;
        const isManualDisconnect = snapshot.runtime.status === 'disconnected'
            && snapshot.runtime.reason === 'manual-disconnect';
        const isRetainedView = Boolean(snapshot.webView)
            && snapshot.runtime.status !== 'unavailable'
            && !isManualDisconnect;

        scope = webViewScope;
        retained = isRetainedView;
        viewKey = isRetainedView
            ? resolveUnifiedViewKey(undefined, snapshot, webViewScope)
            : resolveUnifiedViewKey(undefined, null, webViewScope);
        return getState();
    };

    const applyScopeChange = (
        detail: NimiShellScopeChangeDetail | null | undefined,
        snapshot?: NimiAppSessionSnapshot | null,
    ): NimiShellLifecycleState => {
        const reason = detail?.reason;

        if (reason === 'revoked' || hasSnapshotRevocationSignal(snapshot)) {
            return latchRevocation();
        }

        if (reason === 'signed-out' || snapshot?.identity.status === 'signed-out') {
            return handleSignedOut(snapshot);
        }

        const candidateScope = isLiveScope(detail?.scope) ? detail?.scope ?? null : null;
        if (candidateScope) {
            if (snapshot && snapshot.identity.status !== 'signed-in') {
                scope = null;
                viewKey = null;
                retained = false;
                return getState();
            }
            revocationLatched = false;
            hadPrivateSession = true;
            scope = candidateScope;
            viewKey = resolveUnifiedViewKey(detail?.viewKey, snapshot, candidateScope);
            retained = false;
            return getState();
        }

        scope = null;
        retained = Boolean(detail?.retained) && !revocationLatched;
        viewKey = retained ? resolveUnifiedViewKey(detail?.viewKey, snapshot, null) : null;
        return getState();
    };

    const applyInitial = (
        initialScope: NimiAppScope | null | undefined,
        snapshot?: NimiAppSessionSnapshot | null,
    ): NimiShellLifecycleState => {
        if (snapshot) {
            const next = applyStateChange(snapshot);
            if (!next.revocationLatched && !next.scope && isLiveScope(initialScope) && snapshot.identity.status === 'signed-in') {
                hadPrivateSession = true;
                scope = initialScope;
                viewKey = resolveUnifiedViewKey(undefined, snapshot, initialScope);
                retained = false;
                return getState();
            }
            return next;
        }

        if (isLiveScope(initialScope)) {
            revocationLatched = false;
            hadPrivateSession = true;
            scope = initialScope;
            viewKey = resolveUnifiedViewKey(undefined, null, initialScope);
            retained = false;
        }
        return getState();
    };

    const applyRevoked = (): NimiShellLifecycleState => {
        return latchRevocation();
    };

    return {
        getState,
        applyInitial,
        applyScopeChange,
        applyStateChange,
        applyRevoked,
    };
}
