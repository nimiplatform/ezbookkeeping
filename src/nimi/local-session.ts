import type { AuthResponse } from '@/models/auth_response.ts';
import {
    isUserLogined,
    updateCurrentToken,
    updateCurrentUserInfo,
} from '@/lib/userstate.ts';

export interface LocalSessionResult {
    readonly ready: boolean;
    readonly provisioned: boolean;
}

interface LocalSessionApiPayload {
    readonly success?: boolean;
    readonly result?: AuthResponse;
}

/**
 * Ensures the embedded single-user personal ledger has an active ezBookkeeping
 * session token on cold launch without showing a login wall.
 */
export async function ensureLocalPersonalSession(
    fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LocalSessionResult> {
    if (isUserLogined()) {
        return { ready: true, provisioned: false };
    }

    if (typeof fetchImpl !== 'function') {
        return { ready: false, provisioned: false };
    }

    try {
        const response = await fetchImpl('/api/nimi/local_session.json', {
            method: 'POST',
            headers: {
                Accept: 'application/json',
            },
        });
        if (!response.ok) {
            return { ready: false, provisioned: false };
        }
        const payload = (await response.json()) as LocalSessionApiPayload;
        const result = payload?.result;
        if (!payload?.success || !result?.token) {
            return { ready: false, provisioned: false };
        }

        updateCurrentToken(result.token);
        if (result.user) {
            updateCurrentUserInfo(result.user);
        }
        return { ready: true, provisioned: true };
    } catch {
        return { ready: false, provisioned: false };
    }
}
