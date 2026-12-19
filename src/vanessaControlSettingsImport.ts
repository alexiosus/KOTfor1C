import type { VanessaControlSession } from './vanessaControlSession';
import { VanessaControlBusyError, withVanessaCommand } from './vanessaControlLease';
import type { VanessaRuntimeSettings, VanessaSettingsReply } from './vanessaControlSettings';
import { supportsVanessaVariableValue, validVanessaVariableName, type VanessaRuntimeVariable, type VanessaRuntimeVariables, type VanessaVariableValue } from './vanessaControlVariables';

export function withVanessaSettings<T>(session: VanessaControlSession, current: () => boolean,
    work: (settings: VanessaRuntimeSettings) => Promise<T>): Promise<T> {
    return withVanessaCommand(session, current, () => session.withSettingsControl(work, current));
}

export function withVanessaGlobals<T>(session: VanessaControlSession, current: () => boolean,
    work: (variables: VanessaRuntimeVariables) => Promise<T>): Promise<T> {
    return withVanessaCommand(session, current, () => session.withVariableControl(work, current));
}

class VanessaSettingsChangedError extends Error {
    constructor() { super('Vanessa settings changed. Refresh them and try again.'); }
}

export function vanessaSettingsFailureMessage(error: unknown): string {
    if (error instanceof VanessaSettingsChangedError || error instanceof VanessaControlBusyError) { return error.message; }
    return 'The Vanessa settings operation was not confirmed. Refresh the connection and review the active settings.';
}

/** Recheck the preview under the same lock as the write. Keep expected_revision on the MCP request too. */
export async function withConfirmedVanessaSettings<T>(session: VanessaControlSession, current: () => boolean, revision: number,
    work: (settings: VanessaRuntimeSettings, before: VanessaSettingsReply) => Promise<T>): Promise<T> {
    const result = await withVanessaSettings(session, current, async settings => {
        const before = await settings.list();
        if (!before.ok || before.errors.length || !before.items) { throw new Error('Unconfirmed Vanessa settings response.'); }
        if (before.revision !== revision || !current()) { return; }
        return { value: await work(settings, before) };
    });
    if (!result) { throw new VanessaSettingsChangedError(); }
    return result.value;
}

const globalSectionKeys = new Set(['globalvars', 'глобальныепеременные', 'globalvariables', 'global_vars']);

export function splitVanessaSettingsImport(text: string): { parameters: string; globals?: Record<string, unknown> | null } {
    const parameters: unknown = JSON.parse(text);
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) { throw new Error('VAParams must be a JSON object.'); }
    const ordinary = parameters as Record<string, unknown>;
    const keys = Object.keys(ordinary).filter(key => globalSectionKeys.has(key.trim().toLowerCase()));
    const globals = ordinary[keys[0]];
    for (const key of keys) { delete ordinary[key]; }
    return {
        parameters: JSON.stringify(ordinary),
        globals: !keys.length ? undefined : keys.length === 1 && globals && typeof globals === 'object' && !Array.isArray(globals)
            ? globals as Record<string, unknown> : null
    };
}

export function emptyVanessaSettingsReply(revision = 0): VanessaSettingsReply {
    return { ok: true, revision, errors: [], warnings: [], out_of_scope: [], ignored: [], changed: [], applied: [] };
}

interface GlobalVariableUpdate {
    readonly name: string;
    readonly value: VanessaVariableValue;
    readonly expected?: string;
    readonly needsWrite: boolean;
}

export interface VanessaGlobalsReview {
    readonly changed: readonly string[];
    readonly unchanged: readonly string[];
    readonly skipped: readonly string[];
    readonly unavailable?: 'unsupported' | 'invalid' | 'unconfirmed';
}

interface VanessaGlobalsPlan {
    readonly review: VanessaGlobalsReview;
    readonly updates: readonly GlobalVariableUpdate[];
}

function globalValues(rows: readonly VanessaRuntimeVariable[]): Map<string, string> {
    return new Map(rows.filter(row => row.scope === 'global').map(row => [row.name.toLocaleLowerCase(), row.representation]));
}

export async function previewVanessaGlobals(session: VanessaControlSession, globals: Record<string, unknown> | null | undefined,
    current: () => boolean): Promise<VanessaGlobalsPlan | undefined> {
    if (globals === undefined) { return; }
    const entries = Object.entries(globals ?? {});
    if (!entries.length && globals !== null) { return; }
    const review: VanessaGlobalsReview = { changed: [], unchanged: [], skipped: [] };
    if (globals === null) { return { review: { ...review, unavailable: 'invalid' }, updates: [] }; }
    const capabilities = session.snapshot.capabilities;
    if (!capabilities?.variablesRead.supported || !capabilities.variablesWrite.supported) {
        return { review: { ...review, unavailable: 'unsupported' }, updates: [] };
    }
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const [name] of entries) {
        const key = name.toLocaleLowerCase();
        if (seen.has(key)) { duplicates.add(key); }
        seen.add(key);
    }
    const skipped: string[] = [];
    const types = capabilities.variablesWrite.valueTypes;
    const supported = entries.filter((entry): entry is [string, VanessaVariableValue] => {
        const [name, value] = entry;
        if (validVanessaVariableName(name) && !duplicates.has(name.toLocaleLowerCase()) && supportsVanessaVariableValue(value, types)) { return true; }
        skipped.push(name);
        return false;
    });
    if (!supported.length) { return { review: { ...review, skipped }, updates: [] }; }
    const baseline = await withVanessaGlobals(session, current, async variables => globalValues(await variables.list())).catch(() => undefined);
    if (!baseline) { return { review: { ...review, skipped, unavailable: 'unconfirmed' }, updates: [] }; }
    // Matching text can describe values of different types in a typed session.
    const typedWrites = types?.some(type => type !== 'string');
    const updates = supported.map(([name, value]) => {
        const expected = baseline.get(name.toLocaleLowerCase());
        return { name, value, expected, needsWrite: !!typedWrites || value !== expected };
    });
    return { updates, review: { skipped, changed: updates.filter(row => row.needsWrite).map(row => row.name),
        unchanged: updates.filter(row => !row.needsWrite).map(row => row.name) } };
}

export async function applyVanessaGlobals(session: VanessaControlSession, plan: VanessaGlobalsPlan, current: () => boolean):
    Promise<{ review: VanessaGlobalsReview; ok: boolean }> {
    const changed: string[] = [];
    const ok = await withVanessaGlobals(session, current, async variables => {
        const baseline = globalValues(await variables.list());
        if (plan.updates.some(row => row.expected !== baseline.get(row.name.toLocaleLowerCase()))) { return false; }
        for (const { name, value, expected, needsWrite } of plan.updates) {
            if (!needsWrite) { continue; }
            await variables.set('global', name, value, expected);
            changed.push(name);
        }
        return true;
    }).catch(() => false);
    return { ok, review: { ...plan.review, changed, unchanged: ok ? plan.review.unchanged : [] } };
}
