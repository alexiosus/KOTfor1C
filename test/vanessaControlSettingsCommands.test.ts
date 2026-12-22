import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { VanessaRuntimeSettings, type VanessaSetting } from '../src/vanessaControlSettings';
import * as settingsImport from '../src/vanessaControlSettingsImport';
import * as runtimeVariables from '../src/vanessaControlVariables';
import type { VanessaRuntimeVariables, VanessaVariableValue, VanessaVariableValueType } from '../src/vanessaControlVariables';
import type { VanessaSettingsProfileSource } from '../src/vanessaControlSettingsCommands';
import { applyAdditionalVanessaParameters } from '../src/vanessaLaunchJson';
import { VANESSA_PARAMETER_CATALOG } from '../src/vanessaParameterCatalog.generated';

function harness(action: string, options: { cancel?: boolean; changeSession?: boolean; previewError?: boolean; legacy?: boolean; readOnly?: boolean;
    items?: readonly VanessaSetting[]; fileText?: string; liveGlobals?: boolean; globalsOnly?: boolean; valueTypes?: readonly VanessaVariableValueType[];
    busyAfterPreview?: boolean; reviseWhileBusy?: boolean; editGlobalAfterPreview?: boolean } = {}) {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const reports: unknown[] = []; const errors: string[] = []; const commands: unknown[][] = []; const menus: any[][] = [];
    const globalWrites: Array<[string, VanessaVariableValue, string | undefined]> = [];
    let confirms = 0; let fileDialogs = 0; let revision = 7;
    function backgroundRead(changeRevision = false) {
        session.busy = true;
        setImmediate(() => { if (changeRevision) { revision++; } session.busy = false; });
    }
    const snapshot = { generation: 1, status: 'ready', capabilities: {
        settingsRead: { supported: !options.legacy }, settingsWrite: { supported: !options.readOnly },
        variablesRead: { supported: !!options.liveGlobals }, variablesWrite: { supported: !!options.liveGlobals, valueTypes: options.valueTypes }
    } };
    const settings = new VanessaRuntimeSettings(async (tool, args) => {
        calls.push({ tool, args });
        if (args.dry_run) { revision = 8; }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: !options.previewError || !args.dry_run,
            revision, errors: options.previewError && args.dry_run ? ['Unsupported value'] : [], warnings: [],
            out_of_scope: ['GlobalVars'], ignored: [], changed: [], applied: args.action === 'set' ? ['Logging.Enabled'] : [], dry_run: args.dry_run,
            items: options.items ?? [
                { key: 'Enabled', path: 'Logging.Enabled', synonym: 'Logging', json_key: 'LogEnabled', hint: 'Write a log', current: 'Истина', type: 'boolean', current_present: true, settable: true, apply_supported: true },
                { key: 'Password', path: 'Auth.Password', current: 'hidden', type: 'string', current_present: true, editable: true, settable: true }
            ] }) }] };
    });
    let run!: (source?: VanessaSettingsProfileSource) => Promise<void>;
    const vscode = {
        l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/gu, (_, index) => String(args[Number(index)])) },
        workspace: {
            openTextDocument: async () => { assert.fail('Settings reports must not open JSON documents'); },
            fs: { readFile: async () => Buffer.from(options.fileText ?? '{"filtertags":["Smoke"]}') }
        },
        window: {
            showTextDocument: async () => {},
            showQuickPick: async (items: any[]) => { menus.push(items); return items.find(item => item.action === action); },
            showOpenDialog: async () => { fileDialogs++; return [{ fsPath: path.resolve('project/params/VAParams.json') }]; },
            showInformationMessage: async (_message: string, modal?: { modal: boolean }, apply?: string, cancel?: string) => {
                if (modal) { confirms++; assert.equal(modal.modal, false, 'the report must stay readable before confirmation'); assert.equal(cancel, 'Cancel'); if (options.changeSession) { snapshot.generation++; } }
                return options.cancel ? undefined : apply;
            },
            showErrorMessage: (message: string) => { errors.push(message); }
        },
        commands: {
            registerCommand: (_name: string, handler: typeof run) => { run = handler; return { dispose() {} }; },
            executeCommand: async (...args: unknown[]) => { commands.push(args); }
        }
    };
    const module = { exports: {} as any };
    const ts = require('typescript') as typeof import('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlSettingsCommands.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, { module, exports: module.exports, TextDecoder, require: (name: string) => {
            if (name === './kotInteraction') { return nativeInteraction; }
        if (name === 'vscode') { return vscode; }
        if (name === './vanessaControlVariables') { return runtimeVariables; }
        if (name === './vanessaControlSettingsImport') { return settingsImport; }
        if (name === './vanessaControlSettingsReport') { return { VanessaSettingsReport: class {
            show(report: any) { reports.push(report); }
            async confirm(report: any, _items: unknown, current: () => boolean) {
                this.show(report);
                if (!report.ok || report.errors.length || !current()) { return false; }
                confirms++; if (options.changeSession) { snapshot.generation++; }
                if (options.busyAfterPreview) { backgroundRead(options.reviseWhileBusy); }
                return !options.cancel && current();
            }
            async select(report: any, items: unknown, current: () => boolean, choices: { settings: boolean; globals?: settingsImport.VanessaGlobalsReview }) {
                if (!await this.confirm(report, items, current)) { return; }
                return { settings: choices.settings && !options.globalsOnly, globals: !!choices.globals?.changed.length };
            }
            unconfirmed() {} dispose() {}
        } }; }
        return require(name);
    } });
    const session = { snapshot, busy: false,
        withSettingsControl: (work: (settings: VanessaRuntimeSettings) => Promise<unknown>, current: () => boolean) => {
            assert.equal(session.busy, false);
            assert.ok(current()); return work(settings);
        },
        withVariableControl: (work: (variables: Pick<VanessaRuntimeVariables, 'list' | 'set'>) => Promise<unknown>, current: () => boolean) => {
            assert.equal(session.busy, false);
            assert.ok(current()); return work({ list: async () => options.editGlobalAfterPreview && confirms
                ? [{ scope: 'global', name: 'Customer', representation: 'Edited' }] : [], set: async (scope, name, value, expected) => {
                assert.equal(scope, 'global'); globalWrites.push([name, value, expected]);
            } });
        } };
    module.exports.registerVanessaSettingsCommands({ subscriptions: [] }, session, async () => true);
    const inline = new module.exports.VanessaParametersSession({ subscriptions: [] }, session, async () => true);
    return { run, calls, reports, errors, menus, commands, confirms: () => confirms, fileDialogs: () => fileDialogs, inline, snapshot, globalWrites, backgroundRead };
}

test('inline settings write against the captured revision and copy only transferable values', async () => {
    const h = harness('edit');
    const current = await h.inline.read();
    assert.equal(current.rows.length, 1);
    assert.equal(current.rows[0].valueKind, 'boolean');
    assert.equal(current.rows[0].value, 'true');
    assert.equal(current.rows[0].editable, true);
    assert.equal(current.rows[0].hint, 'Write a log');
    assert.equal(current.rows[0].jsonKey, 'LogEnabled');
    assert.equal(h.calls[0].args.include_allowed_values, true);
    const values = h.inline.copy(current.generation, current.revision, ['parameter:Logging.Enabled', 'parameter:Auth.Password']);
    assert.deepEqual(JSON.parse(JSON.stringify(values.additionalVanessaParameters)),
        [{ key: 'Logging.Enabled', value: 'true', valueKind: 'boolean', overrideExisting: true }]);
    await h.inline.set(current.generation, current.revision, 'parameter:Logging.Enabled', 'false');
    assert.equal(h.calls.at(-1)?.args.key, 'Logging.Enabled');
    assert.equal(h.calls.at(-1)?.args.expected_revision, current.revision);
    assert.equal(h.calls.at(-1)?.args.expected_current_value, 'Истина');
    h.snapshot.generation++;
    await assert.rejects(h.inline.set(current.generation, current.revision, 'parameter:Logging.Enabled', 'false'), /session changed/u);
});

test('inline settings wait for local reads, then reject a stale revision or a closed editor without writing', async () => {
    for (const change of ['none', 'revision', 'dispose']) {
        const h = harness('edit');
        const current = await h.inline.read();
        h.backgroundRead(change === 'revision');
        const write = h.inline.set(current.generation, current.revision, 'parameter:Logging.Enabled', 'false');
        if (change === 'dispose') { h.inline.dispose(); }
        if (change === 'none') { await write; } else { await assert.rejects(write, /changed/u); }
        assert.equal(h.calls.filter(c => c.args.action === 'set').length, change === 'none' ? 1 : 0);
    }
});

test('a queued JSON import checks the preview revision before applying settings or globals', async () => {
    for (const reviseWhileBusy of [true, false]) {
        const h = harness('apply', { busyAfterPreview: true, reviseWhileBusy, liveGlobals: true,
            fileText: '{"filtertags":["Smoke"],"GlobalVars":{"Customer":"Test"}}' });
        await h.run();
        assert.equal(h.confirms(), 1);
        assert.deepEqual(h.calls.map(c => c.args.action), reviseWhileBusy ? ['list', 'apply', 'list'] : ['list', 'apply', 'list', 'apply']);
        assert.equal(h.globalWrites.length, reviseWhileBusy ? 0 : 1);
        assert.deepEqual(h.errors, reviseWhileBusy ? ['Vanessa settings changed. Refresh them and try again.'] : []);
    }
});

test('transferring one profile value keeps unrelated CI settings in the current session', async () => {
    const h = harness('applyProfile', { busyAfterPreview: true });
    await h.inline.applyProfile('{"Logging":{"Enabled":false}}', path.resolve('project'), {}, () => true, true);
    const requests = h.calls.filter(call => call.args.action === 'apply');
    assert.deepEqual(requests.map(call => call.args.preserve_ci_flags), [true, true]);
});

test('profile transfer does not overwrite a global created after preview', async () => {
    const h = harness('applyProfile', { liveGlobals: true, editGlobalAfterPreview: true, busyAfterPreview: true });
    await assert.rejects(h.inline.applyProfile('{"Logging":{"Enabled":false}}', path.resolve('project'), { Customer: 'Test' }, () => true), /Unconfirmed/u);
    assert.deepEqual(h.globalWrites, []);
});

test('profile transfer writes typed globals only when advertised by the session', async () => {
    for (const valueTypes of [['string'], ['string', 'number', 'boolean']] as const) {
        const h = harness('applyProfile', { liveGlobals: true, valueTypes });
        const skipped = await h.inline.applyProfile('{"Logging":{"Enabled":false}}', path.resolve('project'),
            { Count: 2, Flag: false, Text: '2' }, () => true);
        assert.equal(skipped, valueTypes.length === 1 ? 2 : 0);
        assert.deepEqual(h.globalWrites, valueTypes.length === 1 ? [['Text', '2', undefined]] :
            [['Count', 2, undefined], ['Flag', false, undefined], ['Text', '2', undefined]]);
    }
});

test('session settings explain fields using Vanessa classifications and preserve explicit hints', async () => {
    const item = (key: string, kind?: string, hint?: string): VanessaSetting => ({
        key, path: key, synonym: key, current: '', type: 'unknown', settable: false, apply_supported: false, kind, hint
    });
    const h = harness('edit', { items: [
        item('ЗначениеНаСервере', 'service'), item('ИдетВыполнениеСценариев', 'service', '   '),
        item('ЗакрытьФормуПослеВыполненияОбработки', 'launch_only'),
        item('КаталогФич', 'read_only', 'Use the feature tools.'), item('Unclassified')
    ] });
    const snapshot = await h.inline.read();
    assert.deepEqual(Array.from(snapshot.rows, (row: { hint?: string }) => row.hint), [
        'Internal field of the current Vanessa Automation session.', 'Internal field of the current Vanessa Automation session.',
        'Parameter read when Vanessa Automation starts.', 'Use the feature tools.', undefined
    ]);
});

test('localized Vanessa numbers can be copied as JSON numbers and retain the raw revision comparison value', async () => {
    const numeric = (key: string, current: string, fieldPath = key): VanessaSetting => ({
        key, path: fieldPath, synonym: key, current, type: 'number', settable: true, apply_supported: true
    });
    const interval = 'ВыполнениеСценариев.ИнтервалВыполненияШагаЗаданныйПользователем';
    const h = harness('edit', { items: [
        numeric('ПорогПоискаКартинки', '0,99'), numeric('ПортСервераMCP', '9 874'),
        numeric('ИнтервалВыполненияШагаЗаданныйПользователем', '0,1', interval),
        numeric('Grouped', '-1\u00A0234\u202F567,25'), numeric('Ambiguous', '1,234'), numeric('Malformed', '1 2')
    ] });
    const snapshot = await h.inline.read(false, VANESSA_PARAMETER_CATALOG);
    const rows = JSON.parse(JSON.stringify(snapshot.rows));
    assert.deepEqual(rows.map((row: { value: string; transferable: boolean }) => [row.value, row.transferable]),
        [['0.99', true], ['9874', true], ['0.1', true], ['-1234567.25', true], ['1,234', false], ['1 2', false]]);
    const keys = rows.map((row: { key: string }) => `parameter:${row.key}`);
    const values = h.inline.copy(snapshot.generation, snapshot.revision, keys);
    const launch = applyAdditionalVanessaParameters({}, values.additionalVanessaParameters);
    assert.deepEqual(launch.value, { ПорогПоискаКартинки: 0.99, ПортСервераMCP: 9874,
        ВыполнениеСценариев: { ИнтервалВыполненияШагаЗаданныйПользователем: 0.1 }, Grouped: -1234567.25 });
    await assert.rejects(h.inline.set(snapshot.generation, snapshot.revision, 'parameter:ПорогПоискаКартинки', '0.98'), /Unconfirmed/u);
    assert.equal(h.calls.at(-1)?.args.expected_current_value, '0,99');
});

test('copying confirmed launch parameters does not require write permission in the current session', async () => {
    const parameter = (key: string, kind: string, current: string, type: string, currentPresent = true): VanessaSetting => ({
        key, path: key, synonym: key, current, type, current_present: currentPresent, kind, settable: false, apply_supported: false
    });
    const h = harness('edit', { readOnly: true, items: [
        parameter('КаталогФич', 'read_only', 'C:/tests', 'path'),
        parameter('ВыполнитьСценарииПослеЗагрузкиФич', 'service', 'false', 'boolean'),
        parameter('ВыполнитьСценарии', 'action_only', '', 'boolean', false),
        { ...parameter('ВыполнитьОбработкуПриОткрытии', 'service', 'false', 'boolean'), apply_supported: undefined },
        parameter('КлиентыТестирования', 'out_of_scope', '[]', 'array')
    ] });
    const snapshot = await h.inline.read(false, VANESSA_PARAMETER_CATALOG);
    const rows = JSON.parse(JSON.stringify(snapshot.rows));
    assert.deepEqual(rows.map((row: { editable: boolean; transferable: boolean }) => [row.editable, row.transferable]),
        [[false, true], [false, true], [false, false], [false, false], [false, false]]);
    assert.equal(rows[1].hint, 'Parameter read when Vanessa Automation starts.');
    assert.equal(rows[2].transferHint, 'Copying requires a current value from Vanessa Automation.');
    const values = h.inline.copy(snapshot.generation, snapshot.revision, rows.map((row: { key: string }) => `parameter:${row.key}`));
    assert.deepEqual(applyAdditionalVanessaParameters({}, values.additionalVanessaParameters).value,
        { КаталогФич: 'C:/tests', ВыполнитьСценарии: false });
});

const profile: VanessaSettingsProfileSource = {
    profileName: 'Selected profile', basePath: path.resolve('project'),
    parameters: '{"useaddin":false,"filtertags":["Smoke"],"CustomText":"0012"}'
};

test('Additional tab applies its captured profile parameters using the project root and confirmed preview revision', async () => {
    const h = harness('applyProfile'); await h.run(profile);
    const writes = h.calls.filter(call => call.tool === 'manage_va_settings');
    assert.equal(h.fileDialogs(), 0); assert.equal(h.confirms(), 1); assert.equal(h.reports.length, 2); assert.deepEqual(h.errors, []);
    assert.deepEqual(writes.map(call => [call.args.parameters_json, call.args.base_path, call.args.expected_revision, call.args.dry_run]), [
        [profile.parameters, profile.basePath, 7, true], [profile.parameters, profile.basePath, 8, false]
    ]);
    assert.ok(h.menus[0].some(item => item.label.includes('Selected profile')));
});

for (const options of [{ cancel: true }, { changeSession: true }, { previewError: true }]) {
    test(`profile apply does not write after canceled, stale or rejected preview: ${JSON.stringify(options)}`, async () => {
        const h = harness('applyProfile', options); await h.run(profile);
        assert.equal(h.calls.filter(call => call.tool === 'manage_va_settings').length, 1);
        assert.equal(h.calls.at(-1)?.args.dry_run, true);
    });
}

test('VAParams file apply keeps the file directory as its relative path base', async () => {
    const h = harness('apply'); await h.run(profile);
    assert.equal(h.fileDialogs(), 1);
    const writes = h.calls.filter(call => call.tool === 'manage_va_settings');
    assert.equal(writes.length, 2);
    assert.equal(writes[0].args.base_path, path.resolve('project/params'));
    assert.deepEqual(JSON.parse(String(writes[0].args.parameters_json)), { filtertags: ['Smoke'] });
});

test('VAParams file apply can write just the globals from the JSON without changing settings', async () => {
    const h = harness('apply', { fileText: '{"filtertags":["Smoke"],"GlobalVars":{"Customer":"Test"}}', liveGlobals: true, globalsOnly: true });
    await h.run();
    const vaCalls = h.calls.filter(call => call.tool === 'manage_va_settings');
    assert.equal(vaCalls.length, 1);
    assert.equal(vaCalls[0].args.dry_run, true);
    assert.deepEqual(JSON.parse(String(vaCalls[0].args.parameters_json)), { filtertags: ['Smoke'] });
    assert.deepEqual(h.globalWrites, [['Customer', 'Test', undefined]]);
});

test('returning to launch parameters opens the Additional tab without reading or changing the session', async () => {
    const h = harness('profile'); await h.run();
    assert.deepEqual(h.commands, [['kotTestToolkit.openYamlParametersManager', 'additional']]);
    assert.deepEqual(h.calls, []);
});

test('legacy and read-only Vanessa sessions do not offer unsupported profile application', async () => {
    const old = harness('applyProfile', { legacy: true }); await old.run(profile);
    assert.deepEqual(old.calls, []); assert.equal(old.menus.length, 0);
    const readOnly = harness('applyProfile', { readOnly: true }); await readOnly.run(profile);
    assert.ok(!readOnly.menus[0].some(item => item.action === 'applyProfile' || item.action === 'apply'));
    assert.deepEqual(readOnly.calls, []);
});
