import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as connections from '../src/oneCInfobaseConnection';
import { nativeInteraction } from './helpers/kotInteraction';

const translate = (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/gu, (placeholder, index) => args[Number(index)] ?? placeholder);
const manual = 'infobaseManager.manualEntries';
const metadata = 'infobaseManager.metadataByPath';
const launcher = path.resolve('fake-profile', 'AppData', 'Roaming', '1C', '1CEStart', 'ibases.v8i');
const contents = '\uFEFF' + Array.from({ length: 1000 }, (_, i) =>
    '[Private ' + i + ']\r\nConnect=File="C:\\Private\\base' + i + '";Usr=secret;Pwd=secret;\r\n').join('');

const compiled = new Map<string, string>();
function fixture() {
    const state = new Map<string, any>();
    const context = { workspaceState: { get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
        update: async (key: string, value: unknown) => { state.set(key, value); } } };
    const settings: Record<string, unknown> = {};
    const options = { agent: false, folder: '', denyBackup: false, failReplace: '', failRollback: '',

        cancel: false, approve: true, typed: '', enabledOnce: false, expectedPickCount: 1000 };
    const files = new Map([[launcher, Buffer.from(contents)]]);
    const access: string[] = [];
    const removed: string[] = [];
    const infoMessages: string[] = [];
    const pickedLists: any[][] = [];
    const configListeners: Array<(event: { affectsConfiguration: (section: string) => boolean }) => void> = [];
    const window = {
        showOpenDialog: async () => options.folder ? [{ fsPath: options.folder }] : undefined,
        showQuickPick: async (items: any[], settings: any) => {
            if (settings.canPickMany) {
                if (settings.title === 'Restore excluded infobases…') { return items.slice(0, 1); }
                pickedLists.push(items);
                assert.equal(items.length, options.expectedPickCount);
                assert.doesNotMatch(JSON.stringify(items), /secret/u);
                return options.cancel ? undefined : [items[1], items[999]].filter(Boolean);
            }
            return items.find(item => item.action === 'import' || item.allow === options.enabledOnce || item.backup === false);
        },
        showWarningMessage: async (_title: string, _opts: unknown, action: string) => options.approve ? action : undefined,
        showInputBox: async () => options.typed,
        showInformationMessage: async (title: string, _opts: unknown, action?: string) => {
            infoMessages.push(title);
            return options.approve ? action : undefined;
        },
        withProgress: async (_opts: unknown, work: any) => work({ report() {} }, { isCancellationRequested: false })
    };
    const io = {
        async readFile(file: string, encoding?: string) {
            access.push(file);
            const data = files.get(file);
            if (!data) { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }
            return encoding ? data.toString() : data;
        },
        async mkdir() {},
        async writeFile(file: string, data: Buffer) {
            if (options.denyBackup && file.endsWith('.bak')) { throw new Error('EACCES backup'); }
            files.set(file, data);
        },
        async access(file: string) { access.push(file); if (!files.has(file)) { throw new Error('missing'); } },
        async readdir() { return []; },
        async stat(file: string) { access.push(file); return { isDirectory: () => true }; },
        async lstat() { return { isFile: () => true, isSymbolicLink: () => false }; },
        async realpath(file: string) { return file; },
        async rename(file: string, dest: string) {
            if (dest === options.failReplace || dest === options.failRollback) { throw new Error('EACCES rename'); }
            if (!files.has(file)) { throw new Error('ENOENT rename'); }
            files.set(dest, files.get(file)!);
            files.delete(file);
        },
        async rm(file: string, opts: any) { if (opts.recursive) { removed.push(file); } files.delete(file); }
    };
    const commands: string[][] = [];
    const deps: Record<string, unknown> = {
        vscode: { window, Uri: { file: (value: string) => value }, commands: { executeCommand: (...args: string[]) => commands.push(args) }, ConfigurationTarget: { Global: 1 }, ProgressLocation: { Notification: 1 }, workspace: {
            onDidChangeConfiguration: (listener: (event: { affectsConfiguration: (section: string) => boolean }) => void) => {
                configListeners.push(listener);
                return { dispose() {} };
            },
            getConfiguration: () => ({ inspect: (key: string) => ({ workspaceValue: 'automatic', globalValue: settings[key] }),
                update: async (key: string, value: unknown) => { settings[key] = value; }, get: () => undefined })
        } },
        './kotInteraction': { ...nativeInteraction, hasKotInteraction: () => options.agent },
        './localization': { getTranslator: async () => translate },
        './oneCInfobaseConnection': connections, './formExplorerPaths': { getFormExplorerSnapshotPath: () => null },
        './formExplorerBuilder': { getFormExplorerBuilderPaths: () => null },
        './startupInfobase': { getSharedStartupInfobasePaths: () => null },
        './oneCPlatform': { ensureOneCPlatformsCatalogInitialized: async () => [], normalizeOneCClientExePath: (value: string) => value },
        './infobaseRuntimeTracker': { managedInfobaseRuntimeTracker: { onDidChange: () => ({ dispose() {} }), runningIdentities: () => new Set() } },
        'node:fs': { promises: io, constants: fs.constants, existsSync: (value: string) => files.has(value),
            statSync: (value: string) => ({ isDirectory: () => files.has(value) }) }, 'node:os': { homedir: () => 'fake-profile' }
    };
    function load(name: string) {
        if (!compiled.has(name)) {
            compiled.set(name, ts.transpileModule(fs.readFileSync('src/' + name + '.ts', 'utf8'),
                { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
        }
        const module = { exports: {} as any };
        vm.runInNewContext(compiled.get(name)!, {
            module, exports: module.exports, Buffer, process: { platform: 'win32', env: { USERPROFILE: 'fake-profile' } },
            require: (id: string) => deps[id] ?? (id.startsWith('node:') ? require(id) : {})
        });
        deps['./' + name] = module.exports;
        return module.exports;
    }
    const mode = load('infobaseMode');
    const picker = load('infobasePicker');
    const manager = load('infobaseManager');
    return { settings, commands, options, access, files, context, state, manager, picker, mode, removed, infoMessages, pickedLists, configListeners, load };
}

test('workspace setting and historical metadata cannot opt in to launcher discovery or writes', async () => {
    const h = fixture();
    h.state.set(metadata, { old: { infobasePath: 'C:\\Private\\base0', displayName: 'Old' } });
    assert.equal(h.mode.launcherEnabled(), false);
    assert.equal((await h.manager.collectManagedInfobases(h.context)).length, 0);
    assert.equal(await h.picker.resolveLauncherInfobaseNameByPath('C:\\Private\\base0'), null);
    assert.equal((await h.picker.registerInfobaseInLauncher('C:\\QA', 'QA')).status, 'unsupported');
    assert.equal((await h.picker.updateInfobaseInLauncher('C:\\QA')).status, 'unsupported');
    assert.equal((await h.picker.unregisterInfobaseFromLauncher('C:\\QA')).status, 'unsupported');
    h.options.agent = true;
    assert.equal((await h.picker.pickLauncherEntries(translate)).length, 0);
    assert.deepEqual(h.access, []);
    assert.equal(h.files.get(launcher)?.toString(), contents);
});

test('one-time import stores only two selected bases out of 1000 without probing other folders', async () => {
    const h = fixture();
    h.options.cancel = true;
    await h.manager.createOrAddInfobaseInteractive(h.context);
    assert.equal(h.state.size, 0);
    h.options.cancel = false;
    await h.manager.createOrAddInfobaseInteractive(h.context);
    assert.equal(h.state.get(manual).length, 2);
    assert.ok(h.access.every(file => file.endsWith('ibases.v8i')));
    h.access.length = 0;
    const records = await h.manager.collectManagedInfobases(h.context);
    assert.equal(records.length, 2);
    assert.ok(h.access.every(file => records.some((base: any) => file.startsWith(base.infobasePath))));
    await h.manager.runInfobaseBatch(h.context, records, 'forget', translate);
    assert.equal(h.state.get(manual).length, 0);
    assert.equal(JSON.stringify([...h.state]).includes('Private'), false);
    assert.equal(h.files.get(launcher)?.toString(), contents);
    assert.deepEqual(h.removed, []);
});

test('bulk unregister preserves local entries and unrelated bytes and creates one exact backup', async () => {
    const h = fixture();
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    const records = await h.picker.discoverLauncherInfobases();
    assert.equal(records.length, 1000);
    await h.manager.rememberManualInfobase(h.context, records[0].infobasePath);
    const selected = records.slice(0, 999).map((record: any) => ({ ...record, displayName: record.name }));
    h.access.length = 0;
    await h.manager.runInfobaseBatch(h.context, selected, 'unregister', translate);
    const backups = [...h.files.keys()].filter(file => file.endsWith('.bak'));
    assert.equal(backups.length, 1);
    assert.equal(h.files.get(backups[0])?.toString(), contents);
    assert.equal(h.files.get(launcher)?.toString(), '\uFEFF' + contents.slice(contents.lastIndexOf('[Private 999]')));
    assert.equal(h.access.filter(file => file === launcher).length, 1);
    assert.equal(h.state.get(manual).length, 999);
    assert.equal(h.state.get(manual)[0].infobasePath, records[0].infobasePath);
    assert.deepEqual(h.removed, []);
});

test('manual deletion rejects unsafe selections and needs the exact count before any file operation', async () => {
    const h = fixture();
    const base = { id: 'example', infobaseKind: 'file', infobasePath: path.resolve('sample'), exists: true, markerExists: true, roles: [] };
    const run = (records: any[]) => h.manager.runInfobaseBatch(h.context, records, 'delete', translate);
    await assert.rejects(run([{ ...base, infobaseKind: 'server' }]), /separate/u);
    await assert.rejects(run([{ ...base, markerExists: false }]), /separate/u);
    await assert.rejects(run([base, { ...base, infobasePath: path.join(base.infobasePath, 'child') }]), /separate/u);
    h.options.typed = '2';
    await run([base]);
    assert.deepEqual(h.access, []);
    assert.deepEqual(h.removed, []);
    h.options.typed = '1';
    await run([base]);
    assert.deepEqual(h.removed, [base.infobasePath]);
    assert.ok(!h.access.some(file => file.endsWith('ibases.v8i')));
});

test('bulk editing inverts only search results while keeping previously selected rows', () => {
    const script = fs.readFileSync('media/infobaseManager.js', 'utf8');
    const selectedIds = new Set(['outside', '1']);
    const change = vm.runInNewContext('(' + script.slice(script.indexOf('function changeSelection('), script.indexOf('function toggleEditing(')) + ')', {
        selectedIds, state: {}, checkResults: { checked: true }, refs: { infobaseList: { querySelectorAll: () => [] } },
        getVisibleInfobases: () => [{ id: 'outside' }, { id: '1' }, { id: '2' }],
        matchesSearch: (item: any) => item.id !== 'outside', updateSelection() {}
    });
    change('invert');
    assert.deepEqual([...selectedIds], ['outside', '2']);
    change('results');
    assert.equal(selectedIds.size, 3);
    change('clear');
    assert.equal(selectedIds.size, 0);
});

test('clearing historical data is optional and keeps manual bases and project references', async () => {
    const h = fixture();
    const key = connections.normalizeInfobaseConnectionIdentity('C:\\Keep');
    const scenarios = 'runVanessa.customInfobaseByScenario';
    h.state.set(scenarios, { saved: 'C:\\Linked' });
    await h.manager.rememberManualInfobase(h.context, 'C:\\Keep');
    h.state.set(metadata, { [key]: { infobasePath: 'C:\\Keep' }, old: { infobasePath: 'C:\\Private' } });
    h.state.set('infobaseManager.manualOrder', [key, 'old']);
    h.options.approve = false;
    await h.manager.clearPreviousInfobaseData(h.context, translate);
    assert.ok(h.state.get(metadata).old);
    h.options.approve = true;
    await h.manager.clearPreviousInfobaseData(h.context, translate);
    assert.deepEqual(Object.keys(h.state.get(metadata)), [key]);
    assert.deepEqual(h.state.get('infobaseManager.manualOrder'), [key]);
    assert.equal(h.state.get(scenarios).saved, 'C:\\Linked');
    assert.equal(h.state.get(manual).length, 1);
    assert.deepEqual(h.access, []);
});


test('manual mode allows independent registration on creation without automatic discovery', async () => {
    const h = fixture();
    h.settings['infobaseManager.registration'] = 'always';
    assert.equal(await h.mode.registrationConsent(translate, 'QA'), true);
    assert.equal(h.mode.launcherEnabled(), false);
    h.settings['infobaseManager.registration'] = 'never';
    assert.equal(await h.mode.registrationConsent(translate, 'QA'), false);
    assert.deepEqual(h.access, []);
});

test('automatic list deduplicates, persists exclusions across switches and restores without pinning', async () => {
    const h = fixture();
    const list = () => h.manager.collectManagedInfobases(h.context, null, 'ui');
    await h.manager.createOrAddInfobaseInteractive(h.context);
    assert.equal((await list()).length, 2);
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    const auto = await list();
    assert.equal(auto.length, 1000);
    const removed = auto.filter((row: any) => !row.sources.includes('imported')).slice(0, 10);
    await h.manager.runInfobaseBatch(h.context, removed, 'forget', translate);
    assert.equal((await list()).length, 990);
    h.settings['infobaseManager.launcherAccess'] = 'manual';
    h.access.length = 0;
    assert.equal((await list()).length, 2);
    assert.ok(!h.access.some(file => file.endsWith('ibases.v8i')));
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    assert.equal((await list()).length, 990);
    await h.manager.restoreExcludedInfobases(h.context, translate);
    assert.equal((await list()).length, 991);
    assert.equal(h.state.get(manual).length, 2);
    assert.equal(h.files.get(launcher)?.toString(), contents);
});

test('the agent only sees automatic entries on opt-in and never gets the launcher picker', async () => {
    const h = fixture();
    await h.manager.createOrAddInfobaseInteractive(h.context);
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    h.options.agent = true;
    h.access.length = 0;
    const list = () => h.manager.collectManagedInfobases(h.context, null, 'agent');
    assert.equal((await list()).length, 2);
    assert.ok(!h.access.some(file => file.endsWith('ibases.v8i')));
    h.settings['infobaseManager.allowAgentLauncher'] = true;
    assert.equal((await list()).length, 1000);
    h.access.length = 0;
    assert.equal((await h.picker.pickLauncherEntries(translate)).length, 0);
    assert.deepEqual(h.access, []);
});

test('manager opens user settings and supports repeated picker imports and removals in both modes', async () => {
    const h = fixture();
    const load = async (surface: string) => ({ infobases: await h.manager.collectManagedInfobases(h.context, null, surface) });
    const service = { ensureReady: load, refresh: load, onDidInvalidate: () => ({ dispose() {} }) };
    const panel = new (h.load('infobaseManagerPanel').InfobaseManagerPanel)(h.context, service);
    let view: any;
    panel.panel = { webview: { postMessage: async (message: any) => { view = message.state; } } };
    await panel.refreshState();
    assert.equal(view.infobases.length, 0);
    await panel.handleMessage({ command: 'configureLauncher' });
    assert.deepEqual(h.commands, [['kotTestToolkit.openSettings', 'infobases']]);
    assert.deepEqual(h.access, []);
    for (const mode of ['manual', 'automatic']) {
        h.settings['infobaseManager.launcherAccess'] = mode;
        for (const batch of [false, true]) {
            await panel.handleMessage({ command: 'create' });
            const saved = view.infobases.filter((base: any) => base.personal);
            assert.equal(saved.length, 2);
            h.state.set('runVanessa.customInfobaseByScenario', { linked: saved[0].infobasePath });
            if (batch) {
                await panel.handleMessage({ command: 'batch', operation: 'forget', ids: saved.map((item: any) => item.id) });
            } else {
                for (const base of saved) { await panel.handleMessage({ command: 'forgetManual', infobasePath: base.infobasePath }); }
            }
            assert.equal(view.infobases.length, mode === 'automatic' ? 998 : 0);
            assert.equal(h.state.get(manual).length, 0);
            assert.equal(h.state.get('runVanessa.customInfobaseByScenario').linked, saved[0].infobasePath);
        }
    }
    assert.equal(h.files.get(launcher)?.toString(), contents);
});

test('launcher picker hides infobases already added to KOT and notifies when none remain', async () => {
    const h = fixture();
    await h.manager.createOrAddInfobaseInteractive(h.context);
    const added = new Set<string>(h.state.get(manual).map((entry: any) => connections.normalizeInfobaseConnectionIdentity(entry.infobasePath)));
    assert.equal(added.size, 2);

    h.options.expectedPickCount = 998;
    h.options.cancel = true;
    await h.manager.createOrAddInfobaseInteractive(h.context);
    const secondList = h.pickedLists.at(-1)!;
    assert.equal(secondList.length, 998);
    assert.ok(secondList.every(item => !added.has(connections.normalizeInfobaseConnectionIdentity(item.entry.infobasePath))));
    assert.ok(secondList.every(item => item.detail === undefined));

    const allPersonal = new Set(Array.from({ length: 1000 }, (_, i) =>
        connections.normalizeInfobaseConnectionIdentity('C:\\Private\\base' + i)));
    const picksBefore = h.pickedLists.length;
    h.infoMessages.length = 0;
    const result = await h.picker.pickLauncherEntries(translate, { personal: allPersonal });
    assert.deepEqual([...result], []);
    assert.equal(h.pickedLists.length, picksBefore);
    assert.deepEqual(h.infoMessages, ['All 1C launcher infobases are already in KOT.']);
});

test('keeping launcher infobases in manual mode survives mode switch and notifies the panel', async () => {
    const h = fixture();
    h.load('infobaseSidebarModel');
    const { ManagedInfobaseService } = h.load('managedInfobaseService');
    const { InfobaseManagerPanel } = h.load('infobaseManagerPanel');
    const service = new ManagedInfobaseService({
        loadActiveProfile: async () => ({ id: 'p', name: 'p', buildParameters: [] }),
        onDidChangeActiveProfile: () => ({ dispose() {} }),
        workspaceRootPath: null,
        collectFor: async (surface: string, active: string | null) =>
            h.mode.launcherVisibleIn(surface) ? h.manager.collectManagedInfobases(h.context, active, surface) : undefined,
        collect: async (active: string | null) => h.manager.collectManagedInfobases(h.context, active)
    });
    h.configListeners.push(event => {
        if (event.affectsConfiguration('kotTestToolkit.infobaseManager')) { service.invalidate(); }
    });
    const panel = new InfobaseManagerPanel(h.context, service);
    let view: any;
    const messages: any[] = [];
    panel.panel = {
        webview: {
            postMessage: async (message: any) => {
                messages.push(message);
                if (message.command === 'renderState') { view = message.state; }
            }
        }
    };

    // Start with one manual base and clear the entire manual list.
    await h.manager.rememberManualInfobase(h.context, 'C:\\Private\\ManualOnly', 'ManualOnly');
    await panel.refreshState();
    assert.equal(view.infobases.length, 1);
    await panel.handleMessage({ command: 'batch', operation: 'forget', ids: [view.infobases[0].id] });
    assert.equal(view.infobases.length, 0);

    // Switch to automatic mode and keep two via batch (with a stale ID) plus one via single action.
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    for (const listener of h.configListeners) {
        listener({ affectsConfiguration: (section: string) => section === 'kotTestToolkit.infobaseManager' });
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(view.infobases.length, 1000);

    h.infoMessages.length = 0;
    const batchTargets = [view.infobases[0], view.infobases[1]];
    await panel.handleMessage({ command: 'batch', operation: 'import', ids: [batchTargets[0].id, 'stale-id', batchTargets[1].id] });
    assert.ok(messages.some(message => message.command === 'clearBatchSelection'));
    assert.ok(h.infoMessages.includes('Kept in manual mode: 2.'));

    const singleTarget = view.infobases[2];
    await panel.handleMessage({ command: 'importPersonal', infobasePath: singleTarget.infobasePath });
    assert.ok(h.infoMessages.includes('Kept in manual mode: 1.'));
    assert.equal(h.state.get(manual).length, 3);

    // Switch back to manual mode and confirm all three kept bases remain visible.
    h.settings['infobaseManager.launcherAccess'] = 'manual';
    for (const listener of h.configListeners) {
        listener({ affectsConfiguration: (section: string) => section === 'kotTestToolkit.infobaseManager' });
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const expectedIds = [batchTargets[0].id, batchTargets[1].id, singleTarget.id].sort();
    assert.deepEqual([...view.infobases.map((base: any) => base.id)].sort(), expectedIds);
    assert.ok(view.infobases.every((base: any) => base.personal));
});

test('removing imported bases in manual mode does not exclude them from automatic mode and unpin preserves metadata', async () => {
    const h = fixture();
    h.load('infobaseSidebarModel');
    const { ManagedInfobaseService } = h.load('managedInfobaseService');
    const { InfobaseManagerPanel } = h.load('infobaseManagerPanel');
    const service = new ManagedInfobaseService({
        loadActiveProfile: async () => ({ id: 'p', name: 'p', buildParameters: [] }),
        onDidChangeActiveProfile: () => ({ dispose() {} }),
        workspaceRootPath: null,
        collectFor: async (surface: string, active: string | null) =>
            h.mode.launcherVisibleIn(surface) ? h.manager.collectManagedInfobases(h.context, active, surface) : undefined,
        collect: async (active: string | null) => h.manager.collectManagedInfobases(h.context, active)
    });
    h.configListeners.push(event => {
        if (event.affectsConfiguration('kotTestToolkit.infobaseManager')) { service.invalidate(); }
    });
    const panel = new InfobaseManagerPanel(h.context, service);
    let view: any;
    const messages: any[] = [];
    panel.panel = {
        webview: {
            postMessage: async (message: any) => {
                messages.push(message);
                if (message.command === 'renderState') { view = message.state; }
            }
        }
    };
    const switchMode = async (mode: 'manual' | 'automatic') => {
        h.settings['infobaseManager.launcherAccess'] = mode;
        for (const listener of h.configListeners) {
            listener({ affectsConfiguration: (section: string) => section === 'kotTestToolkit.infobaseManager' });
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    };

    // 1. Import 2 launcher bases in manual mode, remove one single and one via batch.
    await panel.handleMessage({ command: 'create' });
    await panel.refreshState();
    assert.equal(view.infobases.length, 2);
    await panel.handleMessage({ command: 'forgetManual', infobasePath: view.infobases[0].infobasePath });
    await panel.handleMessage({ command: 'batch', operation: 'forget', ids: [view.infobases[0].id] });
    assert.equal(view.infobases.length, 0);
    assert.deepEqual(h.state.get('infobaseManager.excludedFromKot') ?? [], []);

    // Switch to automatic mode and confirm all 1000 launcher bases appear.
    await switchMode('automatic');
    assert.equal(view.infobases.length, 1000);

    // 2. Keep 3 launcher bases in manual mode, add 1 manual-only base, attach metadata to one pinned base.
    await h.manager.rememberManualInfobase(h.context, 'C:\\Private\\ManualOnly', 'ManualOnly');
    await panel.refreshState(true);
    const launcherBases = view.infobases.filter((base: any) => base.launcherRegistered).slice(0, 3);
    const manualOnly = view.infobases.find((base: any) => !base.launcherRegistered);
    assert.ok(manualOnly);
    await panel.handleMessage({ command: 'batch', operation: 'import', ids: launcherBases.map((base: any) => base.id) });
    const metaKey = connections.normalizeInfobaseConnectionIdentity(launcherBases[0].infobasePath);
    await h.manager.updateManagedInfobaseMetadata(h.context, launcherBases[0].infobasePath, { startupParameters: '/C test' });
    await panel.refreshState(true);
    assert.equal(h.state.get(manual).length, 4);

    // Unpin 2 launcher bases + include manual-only base in batch (manual-only must stay pinned).
    messages.length = 0;
    h.infoMessages.length = 0;
    await panel.handleMessage({ command: 'batch', operation: 'unpin', ids: [launcherBases[0].id, launcherBases[1].id, manualOnly.id] });
    assert.ok(messages.some(message => message.command === 'clearBatchSelection'));
    assert.ok(h.infoMessages.includes('Removed from manual mode: 2.'));

    // Unpin the 3rd launcher base via single action.
    await panel.handleMessage({ command: 'unpinPersonal', infobasePath: launcherBases[2].infobasePath });
    assert.ok(h.infoMessages.includes('Removed from manual mode: 1.'));

    // Automatic mode still has all 1000 launcher bases + 1 manual-only base, no exclusions, metadata preserved.
    assert.equal(view.infobases.length, 1001);
    assert.deepEqual(h.state.get('infobaseManager.excludedFromKot') ?? [], []);
    assert.equal(h.state.get(metadata)[metaKey]?.startupParameters, '/C test');
    assert.ok(launcherBases.every((target: any) => !view.infobases.find((base: any) => base.id === target.id)?.personal));
    assert.equal(view.infobases.find((base: any) => base.id === manualOnly.id)?.personal, true);

    // Switch back to manual mode: only the manual-only base remains, without touching ibases.v8i.
    h.access.length = 0;
    await switchMode('manual');
    assert.deepEqual([...view.infobases.map((base: any) => base.id)], [manualOnly.id]);
    assert.ok(!h.access.some(file => file.endsWith('ibases.v8i')));
});

test('renaming updates existing launcher entries in both modes with exact backup and CRLF preservation', async () => {
    const h = fixture();
    // Import 2 bases (Private 1 and Private 999) in manual mode.
    await h.manager.createOrAddInfobaseInteractive(h.context);
    const manualRecords = await h.manager.collectManagedInfobases(h.context, null, 'ui');
    assert.equal(manualRecords.length, 2);
    const target = manualRecords.find((base: any) => base.infobasePath.endsWith('base1'));
    assert.ok(target);

    // 1. Rename imported base in manual mode -> updates [Private 1] -> [Renamed Manual], keeps CRLF, Connect and 999 others intact.
    h.options.typed = 'Renamed Manual';
    const renamed = await h.manager.renameInfobaseInteractive(h.context, target);
    assert.equal(renamed, 'Renamed Manual');
    const backups = [...h.files.keys()].filter(file => file.endsWith('.bak'));
    assert.equal(backups.length, 1);
    assert.equal(h.files.get(backups[0])?.toString(), contents);
    const afterManualRename = h.files.get(launcher)!.toString();
    const expectedAfterManualRename = contents.replace('[Private 1]\r\n', '[Renamed Manual]\r\n');
    assert.equal(afterManualRename, expectedAfterManualRename);
    assert.equal((await h.manager.collectManagedInfobases(h.context, null, 'ui')).find((b: any) => b.id === target.id)?.displayName, 'Renamed Manual');

    // 2. Rename a KOT-only base -> does NOT touch ibases.v8i or create another backup.
    await h.manager.rememberManualInfobase(h.context, 'C:\\Private\\KotOnly', 'KotOnly');
    const kotOnly = (await h.manager.collectManagedInfobases(h.context, null, 'ui')).find((b: any) => b.infobasePath.endsWith('KotOnly'));
    assert.ok(kotOnly);
    h.access.length = 0;
    h.options.typed = 'KotOnly Renamed';
    await h.manager.renameInfobaseInteractive(h.context, kotOnly);
    assert.equal([...h.files.keys()].filter(file => file.endsWith('.bak')).length, 1);
    assert.equal(h.files.get(launcher)?.toString(), afterManualRename);
    assert.equal((await h.manager.collectManagedInfobases(h.context, null, 'ui')).find((b: any) => b.id === kotOnly.id)?.displayName, 'KotOnly Renamed');

    // 3. Automatic mode: rename works without syncChanges, and renaming back to launcherName updates local displayName.
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    const autoTarget = (await h.manager.collectManagedInfobases(h.context, null, 'ui')).find((b: any) => b.id === target.id);
    assert.equal(autoTarget?.launcherName, 'Renamed Manual');
    h.options.typed = 'Renamed Auto';
    await h.manager.renameInfobaseInteractive(h.context, autoTarget);
    const afterAutoRename = h.files.get(launcher)!.toString();
    assert.equal(afterAutoRename, expectedAfterManualRename.replace('[Renamed Manual]\r\n', '[Renamed Auto]\r\n'));

    // Simulate stale local displayName differing from launcherName -> renaming back to launcherName must NOT return early.
    await h.manager.updateManagedInfobaseMetadata(h.context, autoTarget.infobasePath, { displayName: 'Stale Local' });
    const desynced = { ...autoTarget, displayName: 'Stale Local', launcherName: 'Renamed Auto', launcherRegistered: true };
    h.options.typed = 'Renamed Auto';
    await h.manager.renameInfobaseInteractive(h.context, desynced);
    assert.equal(h.state.get(metadata)[desynced.id]?.displayName, 'Renamed Auto');

    // 4. AI agent without allowAgentLauncher must NOT read or modify ibases.v8i on rename.
    h.options.agent = true;
    const beforeAgent = h.files.get(launcher)!.toString();
    h.access.length = 0;
    h.options.typed = 'Agent Blocked';
    await h.manager.renameInfobaseInteractive(h.context, desynced);
    assert.equal(h.files.get(launcher)?.toString(), beforeAgent);
    assert.ok(!h.access.some(file => file.endsWith('ibases.v8i')));
});

function folderFixture() {
    const h = fixture();
    const parent = path.resolve('virtual');
    const source = path.join(parent, 'before');
    const target = path.join(parent, 'after $&');
    const registration = '[Original]\r\nConnect=File="' + source + '";Locale=ru;Usr=QA;\r\n';
    h.files.set(launcher, Buffer.from(registration));
    h.files.set(parent, Buffer.alloc(0));
    h.files.set(source, Buffer.from('database'));
    h.options.folder = parent;
    h.options.typed = path.basename(target);
    const record = { id: connections.normalizeInfobaseConnectionIdentity(source), infobasePath: source,
        infobaseKind: 'file', displayName: 'Local alias', exists: true, markerExists: true, roles: [] };
    const move = () => h.manager.moveInfobaseInteractive(h.context, record);
    const reassign = () => {
        h.options.folder = target;
        h.files.set(target, Buffer.alloc(0));
        h.files.set(path.join(target, '1Cv8.1CD'), Buffer.alloc(0));
        return h.manager.reassignInfobasePathInteractive(h.context, record);
    };
    return { ...h, source, target, record, registration, move, reassign };
}

test('folder move prepares backups first and reverses the move if replacing the launcher fails', async () => {
    for (const failure of ['backup', 'replace']) {
        const h = folderFixture();
        await h.manager.rememberManualInfobase(h.context, h.source, 'Local alias');
        if (failure === 'backup') { h.options.denyBackup = true; }
        else { h.options.failReplace = launcher; }
        await assert.rejects(h.move(), /EACCES/u);
        assert.equal(h.files.get(h.source)?.toString(), 'database');
        assert.equal(h.files.has(h.target), false);
        assert.equal(h.state.get(manual)[0].infobasePath, h.source);
        assert.equal(h.files.get(launcher)?.toString(), h.registration);
        assert.ok(![...h.files.keys()].some(file => file.endsWith('.tmp')));
    }
});

test('failed directory rollback keeps the moved base reachable and reports its actual path', async () => {
    const h = folderFixture();
    h.options.failReplace = launcher;
    h.options.failRollback = h.source;
    await assert.rejects(h.move(), (error: Error) => error.message.includes(h.target));
    assert.equal(h.files.get(h.target)?.toString(), 'database');
    assert.equal(h.state.get(manual)[0].infobasePath, h.target);
});

test('changing File preserves aliases, options, quotes, BOM, line endings and literal replacement characters', async () => {
    const h = folderFixture();
    const input = '\uFEFF[Original]\r\n  Connect = Note="text;File=other;""quoted"""; fIlE = "' + h.source
        + '" ;Locale=ru;Usr=QA;\r\nFolder=/QA\r\n[Other]\r\nConnect=File=other;\r\n';
    h.files.set(launcher, Buffer.from(input));
    await h.manager.rememberManualInfobase(h.context, h.source, 'Local alias');
    h.state.set('infobaseManager.manualOrder', [h.record.id]);
    h.state.set('runVanessa.customInfobaseByScenario', { linked: h.source });
    await h.move();
    assert.equal(h.files.get(launcher)?.toString(), input.replace(h.source, () => h.target));
    assert.equal(h.state.get(manual)[0].infobasePath, h.target);
    assert.equal(h.state.get('runVanessa.customInfobaseByScenario').linked, h.target);
    assert.equal(h.state.get('infobaseManager.manualOrder')[0], connections.normalizeInfobaseConnectionIdentity(h.target));
    const name = "Cost $& $$ $1 $' " + String.fromCharCode(96);
    h.options.typed = name;
    await h.manager.renameInfobaseInteractive(h.context, { ...h.record, infobasePath: h.target });
    assert.equal(h.files.get(launcher)?.toString(), input.replace(h.source, () => h.target).replace('[Original]', () => '[' + name + ']'));
});

test('reassignment checks excluded and personal destinations without rewriting either entry', async () => {
    const h = folderFixture();
    h.settings['infobaseManager.launcherAccess'] = 'automatic';
    const original = h.registration + '[Two]\r\nConnect=File="' + h.target + '";\r\n';
    h.files.set(launcher, Buffer.from(original));
    await h.manager.removeInfobasesFromKot(h.context, [{ infobasePath: h.target }]);
    await assert.rejects(h.reassign(), /already registered/u);
    assert.equal(h.files.get(launcher)?.toString(), original);
    const ui = () => h.manager.collectManagedInfobases(h.context, null, 'ui');
    assert.equal((await ui())[0].infobasePath, h.source);
    h.files.set(launcher, Buffer.from(h.registration));
    await h.reassign();
    assert.equal(h.files.get(launcher)?.toString(), h.registration.replace(h.source, () => h.target));
    assert.equal((await ui())[0].infobasePath, h.target);
    const other = folderFixture();
    await other.manager.rememberManualInfobase(other.context, other.target, 'Existing');
    await assert.rejects(other.reassign(), /already in KOT/u);
    assert.equal(other.files.get(launcher)?.toString(), other.registration);
});

test('a second launcher write failure restores the first list and does not overwrite concurrent edits', async () => {
    const h = folderFixture();
    const second = path.resolve(path.dirname(launcher), '..', '1cv8', 'ibases.v8i');
    h.files.set(second, Buffer.from(h.registration));
    h.options.failReplace = second;
    await assert.rejects(h.reassign(), /EACCES/u);
    assert.equal(h.files.get(launcher)?.toString(), h.registration);
    assert.equal(h.files.get(second)?.toString(), h.registration);
    const commit = await h.picker.prepareLauncherUpdate(h.source, { confirmedOnce: true, preferredName: 'New' });
    const external = h.registration + 'Folder=/Other\r\n';
    h.files.set(launcher, Buffer.from(external));
    await assert.rejects(commit(), /changed during/u);
    assert.equal(h.files.get(launcher)?.toString(), external);
});
