import { vanessaFormReplyText } from './vanessaControlForms';
import { findObjectKeyByAlias, getVanessaParameterAliases } from './vanessaLaunchJson';

export interface VanessaSetting {
    readonly key: string; readonly path: string; readonly synonym: string; readonly current: string;
    readonly kind?: string; readonly hint?: string; readonly editable?: boolean; readonly settable: boolean; readonly password_mode?: boolean;
    readonly json_key?: string; readonly apply_supported?: boolean;
    readonly allowed_values?: readonly unknown[];
    readonly type?: string; readonly current_present?: boolean; readonly requires_restart?: boolean;
}
export interface VanessaSettingsReply {
    readonly ok: boolean; readonly revision: number; readonly items?: readonly VanessaSetting[]; readonly item?: VanessaSetting;
    readonly errors: readonly unknown[]; readonly warnings: readonly unknown[]; readonly out_of_scope: readonly unknown[];
    readonly ignored: readonly unknown[]; readonly changed: readonly unknown[]; readonly applied: readonly unknown[];
    readonly dry_run?: boolean;
    readonly reset_keys?: readonly unknown[]; readonly would_apply?: readonly unknown[];
}

/** Changing this flag through MCP does not execute the native add-in loading handler. */
export function vanessaExtRestartRequired(items: readonly VanessaSetting[], preview: VanessaSettingsReply): boolean {
    const aliases = new Set(getVanessaParameterAliases('ИспользоватьКомпонентуVanessaExt').map(key => key.toLowerCase()));
    return items.some(item => item.requires_restart === true && preview.changed.includes(item.path)
        && (aliases.has(item.key.toLowerCase()) || aliases.has(item.path.toLowerCase())));
}

export function parseVanessaSettings(reply: unknown): VanessaSettingsReply {
    const data: unknown = JSON.parse(vanessaFormReplyText(reply));
    if (!data || typeof data !== 'object') { throw new Error('Unconfirmed Vanessa settings response.'); }
    const row = data as VanessaSettingsReply;
    if (typeof row.ok !== 'boolean' || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
        ['errors', 'warnings', 'out_of_scope', 'ignored', 'changed', 'applied'].some(key => !Array.isArray((row as unknown as Record<string, unknown>)[key]))) {
        throw new Error('Unconfirmed Vanessa settings response.');
    }
    return row;
}
export class VanessaRuntimeSettings {
    constructor(private readonly request: (name: 'get_va_settings' | 'manage_va_settings', args: Record<string, unknown>) => Promise<unknown>) {}
    async list(query = '', includeAllowedValues = false): Promise<VanessaSettingsReply> {
        return parseVanessaSettings(await this.request('get_va_settings', { action: 'list', query, limit: 0, format: 'json',
            ...(includeAllowedValues ? { include_allowed_values: true } : {}) }));
    }
    async get(key: string): Promise<VanessaSettingsReply> {
        return parseVanessaSettings(await this.request('get_va_settings', { action: 'get', key, format: 'json' }));
    }
    async set(key: string, value: string, revision: number, current: string): Promise<VanessaSettingsReply> {
        return parseVanessaSettings(await this.request('manage_va_settings', { action: 'set', key, value,
            expected_revision: revision, expected_current_value: current, format: 'json' }));
    }
    async apply(parameters: string, basePath: string, revision: number, dryRun: boolean, preserveCiFlags = false): Promise<VanessaSettingsReply> {
        const parsed: unknown = JSON.parse(parameters);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { throw new Error('VAParams must be a JSON object.'); }
        return parseVanessaSettings(await this.request('manage_va_settings', { action: 'apply', parameters_json: parameters,
            base_path: basePath, expected_revision: revision, dry_run: dryRun, format: 'json',
            ...(preserveCiFlags ? { preserve_ci_flags: true } : {}) }));
    }
}

const sessionKeys = new Set([
    'ExecuteScenarios', 'CloseSystemOnComplete', 'ЗавершитьРаботуСистемыПослеВыполненияВсехСценариев',
    'CloseTestClientAfterScenarioRun', 'logtotext', 'logstepstotext', 'textlogname'
].flatMap(getVanessaParameterAliases).map(key => key.toLowerCase()));

const spprMetadataKeys = new Set([
    'СценарийНаименование', 'НастройкиСценарияНаименование', 'ИмяТеста',
    'КодНастройкиСценария', 'ИмяНастройкиСценария', 'КодНастройкиПроцесса', 'ИмяНастройкиПроцесса',
    'КодСценария', 'ИмяСценария', 'КодПроцесса', 'ИмяПроцесса', 'ЭтоСценарий', 'БазаID',
    'ПрофильПользователяНастройкаТеста', 'ПрофильПользователяСценарий', 'Ответственный',
    'КоличествоСценариевВОдномФайле', 'НесколькоСценариевВОдномФайле'
].map(key => key.toLowerCase()));
const launchInfobaseKeys = new Set(getVanessaParameterAliases('PathToInfobase').map(key => key.toLowerCase()));
const runningSectionKeys = new Set(getVanessaParameterAliases('RunningScripts').map(key => key.toLowerCase()));
const asyncStepKey = 'ВыполнятьШагиАсинхронно';

export function prepareVanessaRunSettings(parameters: string): { parameters: string; retained: string[] } {
    const parsed: unknown = JSON.parse(parameters);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { throw new Error('VAParams must be a JSON object.'); }
    const retained: string[] = [];
    const filterSettings = (section: Record<string, unknown>, prefix = '') => {
        for (const [key, value] of Object.entries(section)) {
            const normalizedKey = key.trim().toLowerCase();
            if (!prefix && spprMetadataKeys.has(normalizedKey)) {
                delete section[key];
            } else if (!prefix && normalizedKey === 'выполнятьшагиассинхронно') {
                // Preserve any explicitly supplied VAParams spelling over the legacy SPPR field.
                if (!findObjectKeyByAlias(section, asyncStepKey) && !Object.entries(section).some(([group, settings]) =>
                    runningSectionKeys.has(group.trim().toLowerCase()) && findObjectKeyByAlias(settings, asyncStepKey))) {
                    section[asyncStepKey] = value;
                }
                delete section[key];
            } else if (sessionKeys.has(normalizedKey) || (!prefix && launchInfobaseKeys.has(normalizedKey))) {
                delete section[key];
                retained.push(prefix + key);
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                filterSettings(value as Record<string, unknown>, `${prefix}${key}.`);
            }
        }
    };
    filterSettings(parsed as Record<string, unknown>);
    return { parameters: JSON.stringify(parsed), retained };
}

export interface VanessaSettingRestore {
    readonly path: string;
    readonly label: string;
    readonly before: string;
    readonly after: string;
}

export interface VanessaSettingRestoreIssue {
    readonly label?: string;
    readonly reason: 'snapshot' | 'password' | 'restart' | 'type' | 'unavailable' | 'modified' | 'revision' | 'value' | 'rejected' | 'unconfirmed';
}

export function vanessaSettingsToRestore(before: readonly VanessaSetting[], after: readonly VanessaSetting[] | undefined, changed: readonly unknown[]):
    { changes: VanessaSettingRestore[]; skipped: VanessaSettingRestoreIssue[] } {
    const beforeByPath = new Map(before.map(item => [item.path, item]));
    const afterByPath = new Map(after?.map(item => [item.path, item]));
    const changes: VanessaSettingRestore[] = [];
    const skipped: VanessaSettingRestoreIssue[] = [];
    for (const path of new Set(changed)) {
        if (typeof path !== 'string') { skipped.push({ reason: 'snapshot' }); continue; }
        const original = beforeByPath.get(path);
        const applied = afterByPath.get(path);
        const label = original?.synonym || applied?.synonym || path;
        // VA renders collections for display, so only round-trip confirmed scalar values.
        if (original?.password_mode || applied?.password_mode) { skipped.push({ label, reason: 'password' }); }
        else if (original?.requires_restart) { skipped.push({ label, reason: 'restart' }); }
        else if (!original?.current_present || !applied?.current_present || typeof original.current !== 'string' ||
            typeof applied.current !== 'string' || original.current === applied.current) { skipped.push({ label, reason: 'snapshot' }); }
        else if (!original.settable) { skipped.push({ label, reason: 'unavailable' }); }
        else if (!['boolean', 'number', 'string', 'path'].includes(original.type ?? '')) { skipped.push({ label, reason: 'type' }); }
        else { changes.push({ path, label, before: original.current, after: applied.current }); }
    }
    return { changes: changes.reverse(), skipped };
}

export async function restoreVanessaRunSettings(settings: VanessaRuntimeSettings, changes: readonly VanessaSettingRestore[]):
    Promise<{ restored: number; skipped: VanessaSettingRestoreIssue[]; interrupted: boolean }> {
    const live = await settings.list();
    if (!live.ok || live.errors.length || !live.items) { throw new Error('Unconfirmed Vanessa settings response.'); }
    const currentByPath = new Map(live.items.map(item => [item.path, item]));
    let revision = live.revision;
    let restored = 0;
    let interrupted = false;
    const skipped: VanessaSettingRestoreIssue[] = [];
    for (const change of changes) {
        const current = currentByPath.get(change.path);
        const { label } = change;
        if (interrupted) { skipped.push({ label, reason: 'unconfirmed' }); continue; }
        if (!current?.current_present || current.password_mode) { skipped.push({ label, reason: 'unavailable' }); continue; }
        if (current.current === change.before) { restored++; continue; }
        if (current.current !== change.after) { skipped.push({ label, reason: 'modified' }); continue; }
        if (!current.settable) { skipped.push({ label, reason: 'unavailable' }); continue; }
        const result = await settings.set(change.path, change.before, revision, change.after).catch(() => undefined);
        if (!result) { interrupted = true; skipped.push({ label, reason: 'unconfirmed' }); continue; }
        revision = result.revision;
        if (result.ok && !result.errors.length && result.applied.includes(change.path)) { restored++; }
        else {
            const codes = result.errors.map(error => error && typeof error === 'object' && 'code' in error ? error.code : undefined);
            const reason = codes.includes('REVISION_MISMATCH') ? 'revision'
                : codes.some(code => code === 'KEY_NOT_FOUND' || code === 'READ_ONLY' || code === 'SETTING_NOT_AVAILABLE') ? 'unavailable'
                    : codes.some(code => code === 'TYPE_MISMATCH' || code === 'VALIDATION_ERROR') ? 'value'
                        : result.errors.length ? 'rejected' : 'unconfirmed';
            skipped.push({ label, reason });
        }
    }
    return { restored, skipped, interrupted };
}
