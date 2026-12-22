import { describe, expect, it, vi } from 'vitest';
import {
    createElectronSessionLifecycle,
    type ElectronBackendLike,
    type ElectronWindowLike,
} from '../../src-electron/session-lifecycle.ts';

function createMockWindow(): ElectronWindowLike & {
    destroyed: boolean;
    reloadCount: number;
} {
    const win = {
        destroyed: false,
        reloadCount: 0,
        isDestroyed() {
            return win.destroyed;
        },
        destroy() {
            win.destroyed = true;
        },
        reload() {
            win.reloadCount += 1;
        },
    };
    return win;
}

describe('Electron desktop session invalidation lifecycle', () => {
    it('unconditionally stops backend, clears session, and resets windows even when cause.retryable is true', async () => {
        const stopCalls: string[] = [];
        let backendSeq = 0;
        const windows: Array<ReturnType<typeof createMockWindow>> = [createMockWindow()];

        let resolveClear!: () => void;
        let resettingDuringClear = false;
        const clearSessionData = vi.fn(async () => {
            resettingDuringClear = lifecycle.isResettingRenderer();
            await new Promise<void>((resolve) => {
                resolveClear = resolve;
            });
        });

        const createMainWindow = vi.fn(async () => {
            windows.push(createMockWindow());
        });

        const lifecycle = createElectronSessionLifecycle<ElectronBackendLike & { readonly id: string }>({
            createBackend: () => {
                const id = `backend-${++backendSeq}`;
                return {
                    id,
                    waitForPort: async () => 45000 + backendSeq,
                    stop: () => {
                        stopCalls.push(id);
                    },
                };
            },
            getAllWindows: () => windows.filter((w) => !w.isDestroyed()),
            createMainWindow,
            clearSessionData,
            onError: vi.fn(),
        });

        const initial = lifecycle.startBackend();
        expect(initial?.id).toBe('backend-1');

        // Trigger invalidation with retryable: true — MUST NOT retain backend or session!
        const resetPromise = lifecycle.handleSessionInvalidated({
            reasonCode: 'runtime-unavailable',
            retryable: true,
        });

        expect(stopCalls).toEqual(['backend-1']);
        expect(lifecycle.getBackend()).toBeUndefined();
        expect(windows[0]!.destroyed).toBe(true);
        expect(lifecycle.isResettingRenderer()).toBe(true);
        expect(clearSessionData).toHaveBeenCalledTimes(1);
        expect(resettingDuringClear).toBe(true);

        resolveClear();
        await resetPromise;

        expect(lifecycle.isResettingRenderer()).toBe(false);
        expect(createMainWindow).toHaveBeenCalledTimes(1);
        // Backend remains stopped until a fresh session is ready.
        expect(lifecycle.getBackend()).toBeUndefined();

        // Subsequent onSessionReady starts a fresh backend and reloads the replacement window.
        await lifecycle.handleSessionReady();
        expect(lifecycle.getBackend()?.id).toBe('backend-2');
        expect(windows[1]!.reloadCount).toBe(1);
    });

    it('still stops backend and clears session on invalidation when zero windows are open', async () => {
        const stop = vi.fn();
        const clearSessionData = vi.fn(async () => undefined);
        const createMainWindow = vi.fn(async () => undefined);

        const lifecycle = createElectronSessionLifecycle({
            createBackend: () => ({
                waitForPort: async () => 45100,
                stop,
            }),
            getAllWindows: () => [],
            createMainWindow,
            clearSessionData,
            onError: vi.fn(),
        });

        lifecycle.startBackend();
        await lifecycle.handleSessionInvalidated({
            reasonCode: 'session-invalid',
            retryable: false,
        });

        expect(stop).toHaveBeenCalledTimes(1);
        expect(lifecycle.getBackend()).toBeUndefined();
        expect(clearSessionData).toHaveBeenCalledTimes(1);
        expect(createMainWindow).not.toHaveBeenCalled();
    });

    it('fences stale concurrent invalidation and stops backend cleanly on before-quit', async () => {
        const windows: Array<ReturnType<typeof createMockWindow>> = [createMockWindow()];
        const resolvers: Array<() => void> = [];
        const clearSessionData = vi.fn(
            () => new Promise<void>((resolve) => {
                resolvers.push(resolve);
            }),
        );
        const createMainWindow = vi.fn(async () => {
            windows.push(createMockWindow());
        });
        const stop = vi.fn();

        const lifecycle = createElectronSessionLifecycle({
            createBackend: () => ({
                waitForPort: async () => 45200,
                stop,
            }),
            getAllWindows: () => windows.filter((w) => !w.isDestroyed()),
            createMainWindow,
            clearSessionData,
            onError: vi.fn(),
        });

        lifecycle.startBackend();

        const firstReset = lifecycle.handleSessionInvalidated({ reasonCode: 'runtime-unavailable', retryable: true });
        // Second invalidation supersedes the first before first clearSessionData resolves.
        const secondReset = lifecycle.handleSessionInvalidated({ reasonCode: 'session-invalid', retryable: false });

        resolvers[0]!();
        await firstReset;
        // Stale first reset must NOT recreate a window!
        expect(createMainWindow).not.toHaveBeenCalled();

        lifecycle.handleBeforeQuit();
        expect(lifecycle.isQuitting()).toBe(true);
        resolvers[1]!();
        await secondReset;
        expect(createMainWindow).not.toHaveBeenCalled();
        expect(stop).toHaveBeenCalledTimes(1);
    });
});
