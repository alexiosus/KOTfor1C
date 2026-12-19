import type { VanessaControlSession } from './vanessaControlSession';

export class VanessaControlBusyError extends Error {
    constructor() { super('Vanessa is busy. Stop or wait for the current operation.'); }
}

/** Wait before starting a UI action, never rerun its settings, tracking or MCP calls. */
export function withVanessaCommand<T>(session: Pick<VanessaControlSession, 'snapshot' | 'busy'>,
    isCurrent: () => boolean, work: () => Promise<T>): Promise<T> {
    const generation = session.snapshot.generation;
    const running = () => !!session.snapshot.runActive || session.snapshot.status === 'running' || session.snapshot.status === 'stopping';
    return acquireVanessaControl(entered => {
        if (session.snapshot.generation !== generation) { throw new Error('The Vanessa connection changed. Run the test again.'); }
        if (session.busy || running()) { throw new VanessaControlBusyError(); }
        if (!isCurrent()) { throw new Error('The active scenario source or selection changed. Run the command again.'); }
        entered();
        return work();
    }, () => session.snapshot.status !== 'ready' || running());
}

/** Wait only for a local lease. Once its callback starts, an action is never replayed. */
export async function acquireVanessaControl<T>(acquire: (entered: () => void) => Promise<T>, cannotWait: () => boolean, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        let entered = false;
        try { return await acquire(() => { entered = true; }); }
        catch (error) {
            const remaining = deadline - Date.now();
            if (entered || !(error instanceof VanessaControlBusyError) || cannotWait() || remaining <= 0) { throw error; }
            await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
            if (Date.now() >= deadline) { throw error; }
        }
    }
}
