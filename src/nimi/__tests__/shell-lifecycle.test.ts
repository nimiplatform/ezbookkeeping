import { describe, expect, it } from 'vitest';
import type { NimiAppScope, NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import {
    NIMI_REVOCATION_REASON_CODES,
    createNimiShellLifecycleTracker,
    resolveUnifiedViewKey,
} from '../shell-lifecycle.ts';

function makeScope(viewKey: string): { scope: NimiAppScope; controller: AbortController } {
    const controller = new AbortController();
    const scope = {
        client: {} as NimiAppScope['client'],
        features: { modelSettings: true } as NimiAppScope['features'],
        signal: controller.signal,
        viewKey,
    };
    return { scope, controller };
}

function makeSignedInConnectedSnapshot(
    scope: NimiAppScope,
    overrides: Partial<NimiAppSessionSnapshot> = {},
): NimiAppSessionSnapshot {
    return {
        identity: {
            status: 'signed-in',
            user: { displayName: 'Alice', accountId: 'acct-1' },
            viewKey: 'identity-1',
            signal: new AbortController().signal,
        },
        runtime: {
            status: 'connected',
            scope,
        },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        webView: null,
        ...overrides,
    };
}

describe('@nimiplatform/app-shell@0.27.0 Desktop lifecycle tracker', () => {
    it('applies exact unified viewKey precedence without comparing scope.viewKey against webView.viewKey or identity.viewKey', () => {
        const { scope } = makeScope('connection-7');
        const desktopSnapshot = makeSignedInConnectedSnapshot(scope, { webView: null });
        const webSnapshot = makeSignedInConnectedSnapshot(scope, {
            webView: { viewKey: 'web-1-7', scope },
        });

        // 1. ev.detail.viewKey wins when present
        expect(resolveUnifiedViewKey('explicit-view', webSnapshot, scope)).toBe('explicit-view');
        // 2. snapshot.webView.viewKey wins over scope.viewKey when ev.detail.viewKey is nullish
        expect(resolveUnifiedViewKey(undefined, webSnapshot, scope)).toBe('web-1-7');
        // 3. scope.viewKey wins on Desktop where webView === null (never falls back to identity.viewKey!)
        expect(resolveUnifiedViewKey(undefined, desktopSnapshot, scope)).toBe('connection-7');
        // 4. null when none present (never returns identity-1)
        expect(resolveUnifiedViewKey(undefined, {
            ...desktopSnapshot,
            runtime: { status: 'disconnected' },
        }, null)).toBeNull();
    });

    it('keeps Desktop webView === null consistent across nimi:scope-change and same-tick nimi:state-change', () => {
        const tracker = createNimiShellLifecycleTracker();
        const { scope } = makeScope('connection-1');
        const desktopSnapshot = makeSignedInConnectedSnapshot(scope, { webView: null });

        const afterScope = tracker.applyScopeChange(
            {
                scope,
                viewKey: 'connection-1',
                retained: false,
                reason: 'connected',
            },
            desktopSnapshot,
        );
        const afterState = tracker.applyStateChange(desktopSnapshot);

        expect(afterScope).toEqual({
            scope,
            viewKey: 'connection-1',
            revocationLatched: false,
            retained: false,
        });
        expect(afterState).toEqual(afterScope);
        expect(afterState.scope).toBe(scope);
    });

    it('enforces revocation-first for pendingRevocation and all 6 canonical REVOCATION_REASON_CODES', () => {
        expect(NIMI_REVOCATION_REASON_CODES.size).toBe(6);

        for (const reasonCode of NIMI_REVOCATION_REASON_CODES) {
            const tracker = createNimiShellLifecycleTracker();
            const { scope } = makeScope('connection-1');
            tracker.applyStateChange(makeSignedInConnectedSnapshot(scope));

            const revokedState = tracker.applyStateChange(
                makeSignedInConnectedSnapshot(scope, {
                    issue: {
                        area: 'runtime',
                        message: 'Revoked',
                        reasonCode,
                    },
                }),
            );
            expect(revokedState.revocationLatched).toBe(true);
            expect(revokedState.scope).toBeNull();
            expect(revokedState.viewKey).toBeNull();
        }

        const pendingTracker = createNimiShellLifecycleTracker();
        const { scope } = makeScope('connection-2');
        pendingTracker.applyStateChange(makeSignedInConnectedSnapshot(scope));
        const pendingState = pendingTracker.applyStateChange(
            makeSignedInConnectedSnapshot(scope, { pendingRevocation: true }),
        );
        expect(pendingState.revocationLatched).toBe(true);
        expect(pendingState.scope).toBeNull();
    });

    it('preserves active revocationLatched on non-explicit signed-out and clears ONLY on explicit runtime.reason === signed-out', () => {
        const tracker = createNimiShellLifecycleTracker();
        const { scope } = makeScope('connection-1');
        tracker.applyStateChange(makeSignedInConnectedSnapshot(scope));

        // 1. Revocation latches
        const afterRevoked = tracker.applyRevoked('RUNTIME_CLIENT_SOURCE_PAUSED');
        expect(afterRevoked.revocationLatched).toBe(true);

        // 2. Same-tick non-explicit signed-out (runtime.reason !== 'signed-out') MUST preserve revocationLatched!
        const nonExplicitSignedOut: NimiAppSessionSnapshot = {
            identity: { status: 'signed-out' },
            runtime: { status: 'disconnected' },
            busy: 'none',
            issue: null,
            pendingRevocation: false,
            webView: null,
        };
        const afterScopeSignOut = tracker.applyScopeChange(
            { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
            nonExplicitSignedOut,
        );
        expect(afterScopeSignOut.revocationLatched).toBe(true);

        const afterStateSignOut = tracker.applyStateChange(nonExplicitSignedOut);
        expect(afterStateSignOut.revocationLatched).toBe(true);

        // 3. Explicit signed-out WITH pendingRevocation: true MUST NOT clear revocationLatched
        const explicitWithPending: NimiAppSessionSnapshot = {
            identity: { status: 'signed-out' },
            runtime: { status: 'disconnected', reason: 'signed-out' },
            busy: 'none',
            issue: null,
            pendingRevocation: true,
            webView: null,
        };
        expect(tracker.applyStateChange(explicitWithPending).revocationLatched).toBe(true);

        // 4. Explicit signed-out WITH revocation issue.reasonCode MUST NOT clear revocationLatched
        const explicitWithIssue: NimiAppSessionSnapshot = {
            identity: { status: 'signed-out' },
            runtime: { status: 'disconnected', reason: 'signed-out' },
            busy: 'none',
            issue: { area: 'runtime', message: 'Denied', reasonCode: 'SOURCE_NOT_ALLOWED' },
            pendingRevocation: false,
            webView: null,
        };
        expect(tracker.applyStateChange(explicitWithIssue).revocationLatched).toBe(true);

        // 5. Clean explicit runtime.reason === 'signed-out' (pendingRevocation: false, no revocation issue) CLEARS latch
        const cleanExplicitSignedOut: NimiAppSessionSnapshot = {
            identity: { status: 'signed-out' },
            runtime: { status: 'disconnected', reason: 'signed-out' },
            busy: 'none',
            issue: null,
            pendingRevocation: false,
            webView: null,
        };
        const afterCleanExplicit = tracker.applyStateChange(cleanExplicitSignedOut);
        expect(afterCleanExplicit.revocationLatched).toBe(false);
        expect(afterCleanExplicit.scope).toBeNull();
    });

    it('latches revocationLatched on direct unexpected non-explicit signed-out after a live session', () => {
        const tracker = createNimiShellLifecycleTracker();
        const { scope } = makeScope('connection-1');
        tracker.applyStateChange(makeSignedInConnectedSnapshot(scope));

        const unexpectedSignedOut: NimiAppSessionSnapshot = {
            identity: { status: 'signed-out' },
            runtime: { status: 'disconnected' },
            busy: 'none',
            issue: null,
            pendingRevocation: false,
            webView: null,
        };
        const next = tracker.applyStateChange(unexpectedSignedOut);
        expect(next.revocationLatched).toBe(true);
        expect(next.scope).toBeNull();
    });
});
