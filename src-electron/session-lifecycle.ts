export interface ElectronSessionInvalidationCause {
  readonly reasonCode?: string;
  readonly retryable?: boolean;
}

export interface ElectronWindowLike {
  isDestroyed(): boolean;
  destroy(): void;
  reload(): void;
}

export interface ElectronBackendLike {
  waitForPort(): Promise<number>;
  stop(): void;
}

export interface ElectronSessionLifecycleDeps<TBackend extends ElectronBackendLike> {
  readonly createBackend: () => TBackend;
  readonly getAllWindows: () => readonly ElectronWindowLike[];
  readonly createMainWindow: () => Promise<void>;
  readonly clearSessionData: () => Promise<void>;
  readonly onError?: (tag: string, error: unknown) => void;
}

export interface ElectronSessionLifecycle<TBackend extends ElectronBackendLike> {
  getBackend(): TBackend | undefined;
  isResettingRenderer(): boolean;
  isQuitting(): boolean;
  startBackend(): TBackend | undefined;
  stopBackend(): void;
  handleSessionInvalidated(cause?: ElectronSessionInvalidationCause): Promise<void>;
  handleSessionReady(): Promise<void>;
  handleBeforeQuit(): void;
}

/**
 * Coordinates Electron Host backend process and renderer window lifecycle across
 * Nimi protected session invalidation, rebind, and shutdown.
 *
 * Security invariant: `handleSessionInvalidated` ALWAYS tears down unconditionally
 * with zero retention on `cause.retryable`.
 */
export function createElectronSessionLifecycle<TBackend extends ElectronBackendLike>(
  deps: ElectronSessionLifecycleDeps<TBackend>,
): ElectronSessionLifecycle<TBackend> {
  let backend: TBackend | undefined;
  let quitting = false;
  let activeResets = 0;
  let sessionEpoch = 0;
  let needsBackendReloadOnReady = false;

  const reportError = (tag: string, error: unknown): void => {
    if (deps.onError) {
      deps.onError(tag, error);
      return;
    }
    process.stderr.write(`[${tag}] ${error instanceof Error ? error.message : String(error)}\n`);
  };

  const stopBackend = (): void => {
    const current = backend;
    backend = undefined;
    if (current) {
      try {
        current.stop();
      } catch (error) {
        reportError('ezbookkeeping-backend-stop', error);
      }
    }
  };

  const startBackend = (): TBackend | undefined => {
    if (quitting) {
      return undefined;
    }
    if (!backend) {
      const created = deps.createBackend();
      backend = created;
      void created.waitForPort().catch((error: unknown) => {
        if (backend === created && !quitting) {
          reportError('ezbookkeeping-backend', error);
        }
      });
    }
    return backend;
  };

  const handleSessionInvalidated = async (_cause?: ElectronSessionInvalidationCause): Promise<void> => {
    // Unconditional reset/teardown: never retain backend, windows, or session storage
    // regardless of cause.retryable.
    const epoch = ++sessionEpoch;
    needsBackendReloadOnReady = true;
    stopBackend();

    const windows = deps.getAllWindows();
    const hadWindows = windows.length > 0;
    activeResets += 1;

    try {
      for (const win of windows) {
        if (!win.isDestroyed()) {
          win.destroy();
        }
      }

      try {
        await deps.clearSessionData();
      } catch (error) {
        reportError('nimi-app-session-clear', error);
      }

      if (!quitting && hadWindows && epoch === sessionEpoch) {
        try {
          await deps.createMainWindow();
        } catch (error) {
          reportError('nimi-app-session-reset', error);
        }
      }
    } finally {
      activeResets = Math.max(0, activeResets - 1);
    }
  };

  const handleSessionReady = async (): Promise<void> => {
    if (quitting) {
      return;
    }
    const epoch = sessionEpoch;
    const activeBackend = startBackend();
    if (!needsBackendReloadOnReady) {
      return;
    }
    needsBackendReloadOnReady = false;

    if (activeBackend) {
      try {
        await activeBackend.waitForPort();
      } catch (error) {
        reportError('ezbookkeeping-backend-ready', error);
        return;
      }
    }

    if (quitting || epoch !== sessionEpoch) {
      return;
    }

    for (const win of deps.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.reload();
      }
    }
  };

  const handleBeforeQuit = (): void => {
    quitting = true;
    sessionEpoch += 1;
    needsBackendReloadOnReady = false;
    stopBackend();
  };

  return {
    getBackend: () => backend,
    isResettingRenderer: () => activeResets > 0,
    isQuitting: () => quitting,
    startBackend,
    stopBackend,
    handleSessionInvalidated,
    handleSessionReady,
    handleBeforeQuit,
  };
}
