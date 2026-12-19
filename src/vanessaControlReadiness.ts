import { setTimeout as delay } from 'node:timers/promises';
import type { VanessaControlTransportErrorCode } from './vanessaControlTransport';

export type VanessaAttachStage = 'initialize' | 'tools/list' | 'get_vanessa_automation_state';

export class VanessaAttachError extends Error {
    constructor(readonly stage: VanessaAttachStage, readonly reason: VanessaControlTransportErrorCode) {
        super(`Could not connect to Vanessa MCP (${stage}, ${reason}). Check the endpoint and compatible components.`);
    }
}

/** Wait only for transport readiness; cancellation never closes the external 1C process. */
export async function awaitVanessaControlReady(connect: () => Promise<void>, signal: AbortSignal, options: { timeoutMs?: number; retryMs?: number } = {}): Promise<void> {
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    let lastFailure: VanessaAttachError | undefined;
    while (Date.now() < deadline) {
        signal.throwIfAborted();
        try {
            await connect();
            signal.throwIfAborted();
            return;
        } catch (error) {
            signal.throwIfAborted();
            lastFailure = error instanceof VanessaAttachError ? error : undefined;
        }
        await delay(Math.min(options.retryMs ?? 750, Math.max(0, deadline - Date.now())), undefined, { signal });
    }
    signal.throwIfAborted();
    const detail = lastFailure ? ` (${lastFailure.stage}, ${lastFailure.reason})` : '';
    throw new Error(`Vanessa MCP did not become ready${detail}. Check the 1C window for component or extension messages, then attach again.`);
}
