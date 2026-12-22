import { describe, expect, it } from 'vitest';
import type { NimiAppScope, NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import {
    ledgerSessionState,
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
        webView: null,
        pendingRevocation: false,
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
        revoked: false,
        view: { viewKey: scope.viewKey, scope },
        ...overrides,
    };
}

describe('Ledger provider admission', () => {
    it('uses the initially admitted Desktop view with no Web projection', () => {
        const { scope } = makeScope('connection-1');
        expect(ledgerSessionState(makeSignedInConnectedSnapshot(scope))).toEqual({
            scope, viewKey: scope.viewKey, retained: false, revocationLatched: false,
        });
    });

    it('keeps the admitted key but cannot issue ledger operations while disconnected', () => {
        const { scope } = makeScope('connection-1');
        const view = { viewKey: 'web-a', scope: null };
        const paused = makeSignedInConnectedSnapshot(scope, { runtime: { status: 'recovering' }, view, webView: view });
        expect(ledgerSessionState(paused)).toEqual({
            scope: null, viewKey: 'web-a', retained: true, revocationLatched: false,
        });
        expect(ledgerSessionState({ ...paused, view: null, webView: null }).revocationLatched).toBe(false);
    });

    it('refuses a revoked startup snapshot even if runtime cleanup is unfinished', () => {
        const { scope } = makeScope('connection-1');
        const snapshot = makeSignedInConnectedSnapshot(scope, { revoked: true, view: null });
        expect(ledgerSessionState(snapshot)).toEqual({
            scope: null, viewKey: null, retained: false, revocationLatched: true,
        });
    });
});
