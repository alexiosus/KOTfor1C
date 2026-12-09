import { kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import path from 'node:path';
import type { VanessaControlSession } from './vanessaControlSession';
import { VanessaSettingsReport } from './vanessaControlSettingsReport';
import { applyVanessaGlobals, emptyVanessaSettingsReply, previewVanessaGlobals, splitVanessaSettingsImport } from './vanessaControlSettingsImport';
import type { VanessaSetting } from './vanessaControlSettings';
import { supportsVanessaVariableValue, type VanessaVariableValue } from './vanessaControlVariables';
import type { VanessaParameterDefinition } from './vanessaParameterParser';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

/** A snapshot of the selected profile's Additional tab, prepared by the parameters editor. */
export interface VanessaSettingsProfileSource {
    readonly profileName: string;
    readonly parameters: string;
    readonly basePath: string;
}

interface SessionSetting {
    scope: 'parameter' | 'global';
    key: string;
    label: string;
    jsonKey?: string;
    hint?: string;
    transferHint?: string;
    profileKey?: string;
    value: string;
    valueKind: string;
    choices?: string[];
    editable: boolean;
    transferable: boolean;
    source?: VanessaSetting;
}

function runtimeSettingHint(item: VanessaSetting, launchKey?: string): string | undefined {
    if (launchKey && (item.kind === 'service' || item.kind === 'action_only')) {
        return vscode.l10n.t('Parameter read when Vanessa Automation starts.');
    }
    const hint = typeof item.hint === 'string' ? item.hint.trim() : '';
    if (hint) { return hint; }
    switch (item.kind) {
        case 'service': return vscode.l10n.t('Internal field of the current Vanessa Automation session.');
        case 'read_only': return vscode.l10n.t('Read-only field in the current Vanessa Automation session.');
        case 'launch_only': return vscode.l10n.t('Parameter read when Vanessa Automation starts.');
        case 'action_only': return vscode.l10n.t('Field controlled by Vanessa Automation commands.');
        case 'legacy': return vscode.l10n.t('Legacy Vanessa Automation parameter.');
        case 'out_of_scope': return vscode.l10n.t('Managed separately in Vanessa Automation.');
        default: return undefined;
    }
}

function normalizeSessionNumber(value: string): string | undefined {
    const text = value.trim();
    const grouped = /^[+-]?\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d+)?$/u.test(text);
    const decimal = grouped ? text.replace(/[ \u00A0\u202F]/gu, '') : text;
    // A single comma before three digits can be a decimal separator or digit grouping.
    if (!grouped && /^[+-]?[1-9]\d{0,2},\d{3}$/u.test(decimal)) { return; }
    if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/iu.test(decimal)) { return; }
    const parsed = Number(decimal.replace(',', '.'));
    return Number.isFinite(parsed) ? String(parsed) : undefined;
}

/** Ties the inline editor to the session and revision from which the rows were read. */
export class VanessaParametersSession {
    private captured?: { generation: number; revision: number; rows: SessionSetting[]; globalWrite: boolean };
    private readonly report: VanessaSettingsReport;
    constructor(context: vscode.ExtensionContext, private readonly session: VanessaControlSession, private readonly connect: () => Promise<boolean>, owner?: vscode.WebviewPanel) {
        this.report = new VanessaSettingsReport(context, session, owner);
    }
    dispose(): void { this.captured = undefined; this.report.dispose(); }

    async read(connect = false, launchParameters: readonly VanessaParameterDefinition[] = []) {
        if (connect && !await this.connect()) { return; }
        const { generation, capabilities, status } = this.session.snapshot;
        if (!capabilities || status !== 'ready') { this.captured = undefined; return; }
        const current = () => this.session.snapshot.generation === generation;
        const list = capabilities.settingsRead?.supported ? await this.session.withSettingsControl(settings => settings.list('', true), current) : undefined;
        if (list && (!list.ok || list.errors.length || !Array.isArray(list.items))) { throw new Error('Unconfirmed Vanessa settings response.'); }
        const globals = capabilities.variablesRead.supported ? await this.session.withVariableControl(variables => variables.list(), current).catch(() => undefined) : undefined;
        const globalWrite = !!(globals && capabilities.variablesWrite.supported);
        const rows: SessionSetting[] = [];
        const launchKeys = new Map<string, string>();
        for (const parameter of launchParameters) {
            for (const key of [parameter.key, ...parameter.aliases]) {
                const normalized = key.toLowerCase();
                if (!launchKeys.has(normalized)) { launchKeys.set(normalized, parameter.key); }
                else if (launchKeys.get(normalized) !== parameter.key) { launchKeys.set(normalized, ''); }
            }
        }
        for (const item of list?.items ?? []) {
            if (typeof item.key !== 'string' || typeof item.current !== 'string' || !item.key
                || item.password_mode || /password|парол|secret|token|(?:^|[./])pwd$/iu.test(`${item.path} ${item.key}`)) { continue; }
            const value = this.settingValue(item);
            const choices = Array.isArray(item.allowed_values) ? item.allowed_values
                .filter(value => ['string', 'number', 'boolean'].includes(typeof value)).map(String) : [];
            const valueKind = item.type === 'path' ? 'string' : item.type || 'unknown';
            const key = typeof item.path === 'string' && item.path ? item.path : item.key;
            const jsonKey = typeof item.json_key === 'string' ? item.json_key : undefined;
            // Vanessa exports this runtime flag as ВыполнитьСценарии in VAParams.json.
            const launchKey = key.toLowerCase() === 'выполнитьсценариипослезагрузкифич' ? launchKeys.get('выполнитьсценарии')
                : launchKeys.get(key.toLowerCase()) || (jsonKey && !key.includes('.') ? launchKeys.get(jsonKey.toLowerCase()) : undefined);
            const ordinarySetting = item.apply_supported !== false && (!item.kind || item.kind === 'setting');
            const profileKey = item.kind === 'out_of_scope' ? undefined : launchKey || (ordinarySetting ? key : undefined);
            const hasValue = item.current_present !== false;
            const transferable = !!profileKey && hasValue && value !== undefined;
            const transferHint = !hasValue ? vscode.l10n.t('Copying requires a current value from Vanessa Automation.')
                : !profileKey ? vscode.l10n.t('Copying to the profile is available for VAParams.json parameters.')
                : value === undefined ? vscode.l10n.t('Copying requires a value that can be written to VAParams.json.')
                : item.apply_supported === false ? vscode.l10n.t('This value can be copied to future launches.') : undefined;
            rows.push({ scope: 'parameter', key, label: item.synonym || item.key,
                jsonKey, hint: runtimeSettingHint(item, launchKey), transferHint, profileKey, value: value ?? item.current, valueKind, choices, source: item,
                editable: !!(capabilities.settingsWrite?.supported && item.settable && item.editable !== false && item.current_present !== false),
                transferable });
        }
        for (const item of globals ?? []) {
            if (item.scope !== 'global') { continue; }
            rows.push({ scope: 'global', key: item.name, label: item.name, value: item.representation, valueKind: 'string', editable: globalWrite, transferable: true });
        }
        if (!current()) { return; }
        this.captured = { generation, revision: list?.revision ?? 0, rows, globalWrite };
        return { ...this.captured, version: this.session.vanessaVersion, rows: rows.map(({ source: _source, profileKey: _profileKey, ...row }) => row) };
    }

    private requireSnapshot(generation: unknown, revision: unknown) {
        const snapshot = this.captured;
        if (!snapshot || generation !== snapshot.generation || revision !== snapshot.revision
            || this.session.snapshot.generation !== snapshot.generation) { throw new Error('Vanessa session changed.'); }
        return snapshot;
    }

    async set(generation: unknown, revision: unknown, key: unknown, value: unknown): Promise<void> {
        const snapshot = this.requireSnapshot(generation, revision);
        const row = snapshot.rows.find(row => `${row.scope}:${row.key}` === key);
        if (!row?.editable || typeof value !== 'string' || value.length > 100_000) { throw new Error('Invalid Vanessa setting.'); }
        if (row.value === value) { return; }
        const current = () => this.session.snapshot.generation === snapshot.generation;
        if (row.scope === 'global') {
            await this.session.withVariableControl(variables => variables.set('global', row.key, value, row.value), current);
        } else {
            const result = await this.session.withSettingsControl(settings => settings.set(row.key, value, snapshot.revision, row.source!.current), current);
            const confirmed = result.ok && !result.errors.length && result.applied.includes(row.key);
            if (!confirmed || result.warnings.length) { this.report.show(result, [row.source!], 'result'); }
            if (!confirmed) { throw new Error('Unconfirmed Vanessa settings response.'); }
        }
    }

    async addGlobal(generation: unknown, revision: unknown): Promise<void> {
        const snapshot = this.requireSnapshot(generation, revision);
        if (!snapshot.globalWrite) { throw new Error('Vanessa global variables are read-only.'); }
        const name = await kotUi.showInputBox({ title: vscode.l10n.t('Variable name'), ignoreFocusOut: true });
        if (!name) { return; }
        const value = await kotUi.showInputBox({ title: vscode.l10n.t('Set string value: {0}', name), ignoreFocusOut: true });
        if (value === undefined) { return; }
        await this.session.withVariableControl(variables => variables.set('global', name.trim(), value, undefined),
            () => this.session.snapshot.generation === snapshot.generation);
    }

    private settingValue(item: VanessaSetting): string | undefined {
        if (['string', 'path'].includes(item.type ?? '')) { return item.current; }
        if (item.type === 'number') { return normalizeSessionNumber(item.current); }
        if (item.type === 'boolean') {
            if (/^(?:true|yes|да|истина|1)$/iu.test(item.current.trim())) { return 'true'; }
            if (/^(?:false|no|нет|ложь|0)$/iu.test(item.current.trim())) { return 'false'; }
        }
        if (item.type === 'array' || item.type === 'object') {
            try {
                const value: unknown = JSON.parse(item.current);
                if (value && typeof value === 'object' && Array.isArray(value) === (item.type === 'array')) { return item.current; }
            } catch { /* Skip display strings that cannot be written as JSON. */ }
        }
        return undefined;
    }

    copy(generation: unknown, revision: unknown, keys: unknown) {
        const snapshot = this.requireSnapshot(generation, revision);
        if (!Array.isArray(keys) || keys.length > 10_000) { throw new Error('Invalid Vanessa setting selection.'); }
        const selected = new Set(keys);
        const rows = snapshot.rows.filter(row => row.transferable && selected.has(`${row.scope}:${row.key}`));
        return {
            additionalVanessaParameters: rows.filter(row => row.scope === 'parameter')
                .map(row => ({ key: row.profileKey ?? row.key, value: row.value, valueKind: row.valueKind, overrideExisting: true })),
            globalVanessaVariables: rows.filter(row => row.scope === 'global')
                .map(row => ({ key: row.key, value: JSON.stringify(row.value), jsonValue: true, overrideExisting: true }))
        };
    }

    async applyProfile(parameters: string, basePath: string, globals: Readonly<Record<string, unknown>>, isCurrent: () => boolean, preserveCiFlags = false): Promise<number> {
        if (!await this.connect() || !isCurrent()) { return 0; }
        const { generation, capabilities } = this.session.snapshot;
        const current = () => this.session.snapshot.generation === generation && isCurrent();
        const globalEntries = Object.entries(globals);
        const writableGlobals = capabilities?.variablesRead.supported && capabilities?.variablesWrite.supported
            ? globalEntries.filter((entry): entry is [string, VanessaVariableValue] => supportsVanessaVariableValue(entry[1], capabilities.variablesWrite.valueTypes)) : [];
        const skipped = globalEntries.length - writableGlobals.length;
        if (Object.keys(JSON.parse(parameters)).length) {
            const list = await this.session.withSettingsControl(settings => settings.list(), current);
            if (!list.ok || list.errors.length) { throw new Error('Unconfirmed Vanessa settings response.'); }
            const preview = await this.session.withSettingsControl(settings => settings.apply(parameters, basePath, list.revision, true, preserveCiFlags), current);
            if (!await this.report.confirm(preview, list.items ?? [], current) || !current()) { return 0; }
            const report = await this.session.withSettingsControl(settings => settings.apply(parameters, basePath, preview.revision, false, preserveCiFlags), current);
            this.report.show(report, list.items, 'result');
            if (!report.ok || report.errors.length) { throw new Error('Unconfirmed Vanessa settings response.'); }
        } else if (writableGlobals.length) {
            const apply = vscode.l10n.t('Apply');
            const answer = await kotUi.showWarningMessage(vscode.l10n.t('Apply global variables to the current Vanessa session?'), { modal: true }, apply);
            if (answer !== apply || !current()) { return 0; }
        }
        if (writableGlobals.length) {
            await this.session.withVariableControl(async variables => {
                const baseline = new Map((await variables.list()).filter(row => row.scope === 'global')
                    .map(row => [row.name.toLocaleLowerCase(), row.representation]));
                for (const [key, value] of writableGlobals) { await variables.set('global', key, value, baseline.get(key.toLocaleLowerCase())); }
            }, current);
        }
        return skipped;
    }
}

export function registerVanessaSettingsCommands(context: vscode.ExtensionContext, session: VanessaControlSession, ensureConnected: () => Promise<boolean>): void {
    let working = false;
    const reportView = new VanessaSettingsReport(context, session);
    context.subscriptions.push(reportView);
    context.subscriptions.push(vscode.commands.registerCommand('kotTestToolkit.vanessaControl.settings', async (source?: VanessaSettingsProfileSource) => {
        if (working) { return; } working = true;
        try {
            if (!await ensureConnected()) { return; }
            if (!session.snapshot.capabilities?.settingsRead?.supported) {
                void kotUi.showInformationMessage(vscode.l10n.t('This Vanessa version does not expose runtime settings. Use project launch parameters or update Vanessa.')); return;
            }
            const generation = session.snapshot.generation;
            const current = () => generation === session.snapshot.generation;
            const action = await kotUi.showQuickPick([
                { label: vscode.l10n.t('Browse and edit Vanessa settings'), action: 'edit' },
                ...(session.snapshot.capabilities.settingsWrite?.supported ? [
                    ...(source ? [{ label: vscode.l10n.t('Apply additional parameters from profile "{0}"…', source.profileName), action: 'applyProfile' }] : []),
                    { label: vscode.l10n.t('Apply a VAParams JSON file to this session…'), action: 'apply' }
                ] : []),
                { label: vscode.l10n.t('Edit profile launch parameters…'), action: 'profile' }
            ], { title: vscode.l10n.t('Vanessa session settings') });
            if (!action || !current()) { return; }
            if (action.action === 'profile') {
                await vscode.commands.executeCommand('kotTestToolkit.openYamlParametersManager', 'additional'); return;
            }
            const list = await session.withSettingsControl(settings => settings.list(), current);
            if (!list.ok) { reportView.show(list); return; }
            if (action.action === 'apply' || action.action === 'applyProfile') {
                let parameters: string; let base: string;
                if (action.action === 'applyProfile') {
                    if (!source || typeof source.parameters !== 'string' || typeof source.basePath !== 'string' || !path.isAbsolute(source.basePath)) {
                        throw new Error('Invalid profile settings source.');
                    }
                    parameters = source.parameters; base = source.basePath;
                } else {
                    const files = await kotUi.showOpenDialog({ title: vscode.l10n.t('Select VAParams JSON'), canSelectMany: false, filters: { JSON: ['json'] } });
                    if (!files?.[0] || !current()) { return; }
                    parameters = new TextDecoder('utf-8', { fatal: true }).decode(await vscode.workspace.fs.readFile(files[0])).replace(/^\uFEFF/u, '');
                    base = path.dirname(files[0].fsPath);
                }
                const input = splitVanessaSettingsImport(parameters);
                const hasSettings = input.parameters !== '{}';
                const empty = emptyVanessaSettingsReply(list.revision);
                const preview = hasSettings
                    ? await session.withSettingsControl(settings => settings.apply(input.parameters, base, list.revision, true), current) : empty;
                const globalsPlan = await previewVanessaGlobals(session, input.globals, current);
                const selection = await reportView.select(preview, list.items ?? [], current, { settings: hasSettings, globals: globalsPlan?.review });
                if (!selection || !current()) { return; }
                const report = selection.settings
                    ? await session.withSettingsControl(settings => settings.apply(input.parameters, base, preview.revision, false), current) : empty;
                const settingsOk = report.ok && !report.errors.length;
                const globals = selection.globals && globalsPlan && settingsOk && current()
                    ? await applyVanessaGlobals(session, globalsPlan, current) : undefined;
                const outcome = selection.globals && settingsOk && !globals?.ok ? { ...report, ok: false, errors: [...report.errors,
                    vscode.l10n.t('Could not confirm applying the selected global variables.')] } : report;
                reportView.show(outcome, list.items, 'result', undefined, undefined, { globals: globals?.review }); return;
            }
            const selected = await kotUi.showQuickPick((list.items ?? []).filter(row => typeof row.key === 'string').map(row => ({
                label: row.synonym || row.key, description: row.password_mode ? '••••' : row.current,
                detail: `${row.key} — ${row.hint ?? ''}`, key: row.key
            })), { title: vscode.l10n.t('Vanessa settings'), matchOnDescription: true, matchOnDetail: true });
            if (!selected || !current()) { return; }
            const original = await session.withSettingsControl(settings => settings.get(selected.key), current);
            const item = original.item;
            if (!original.ok || !item || !item.settable || item.editable === false || !session.snapshot.capabilities?.settingsWrite?.supported) { reportView.show(original); return; }
            const value = await kotUi.showInputBox({ title: item.synonym || item.key, value: item.current,
                prompt: item.hint, password: item.password_mode, ignoreFocusOut: true });
            if (value === undefined || value === item.current || !current()) { return; }
            const report = await session.withSettingsControl(settings => settings.set(item.path || item.key, value, original.revision, item.current), current);
            if (!report.ok || report.errors.length || report.warnings.length) { reportView.show(report, list.items, 'result'); }
            else { void kotUi.showInformationMessage(vscode.l10n.t('Vanessa setting applied.')); }
        } catch { reportView.unconfirmed(); void kotUi.showErrorMessage(vscode.l10n.t('The Vanessa settings operation was not confirmed. Refresh the connection and review the active settings.')); }
        finally { working = false; }
    }));
}
