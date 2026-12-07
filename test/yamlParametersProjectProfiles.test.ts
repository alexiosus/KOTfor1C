import * as nativeRedaction from '../src/vanessaControlRedaction';
import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import * as activeProfiles from '../src/activeYamlParametersProfile';
import * as defaults from '../src/yamlParameterDefaults';
import * as compilerParameters from '../src/compilerBuildParameters';
import * as driveLaunchVariables from '../src/driveLaunchVariables';
import * as compilerValueValidation from '../src/compilerBuildValueValidation';
import * as parameterPaths from '../src/yamlParameterPaths';
import * as vanessaCatalog from '../src/vanessaParameterCatalog';
import * as standaloneFeatureLaunch from '../src/standaloneFeatureLaunch';
import * as settingsModel from '../src/kotSettingsModel';
import * as settingsSession from '../src/kotSettingsSession';
import { readKotProfileSettings } from '../src/kotProfileConfiguration';
import type { YamlParametersManager, YamlParametersProfilesSummary } from '../src/yamlParametersManager';

const legacyKey = 'kotTestToolkit.yamlParameters';
const ts = require('typescript') as typeof import('typescript');
const compiled = ts.transpileModule(fs.readFileSync('src/yamlParametersManager.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function harness(root: string | undefined, secrets = new Map<string, string>(), uri?: string, sharedPath?: () => string | undefined,
    sharedLibraries?: () => string[]) {
    const module = { exports: {} as { YamlParametersManager: { getInstance(context: unknown): YamlParametersManager } } };
    const folder = root ? { name: path.basename(root), uri: { fsPath: root, toString: () => uri ?? `file://${root}` } } : undefined;
    const writes: string[] = [];
    const warnings: string[] = [];
    const picks: Array<unknown> = [];
    const shownItems: Array<Array<{ action: string; label: string }>> = [];
    const dependencies: Record<string, unknown> = {
        vscode: {
            EventEmitter: class { event = () => ({ dispose() {} }); fire() {} },
            workspace: { isTrusted: true, workspaceFolders: folder ? [folder] : undefined, getConfiguration: () => ({
                inspect: () => ({ workspaceValue: sharedPath?.() }),
                get: (key: string, fallback?: unknown) => key === 'runVanessa.vanessaEpfPath' ? sharedPath?.() ?? fallback
                    : key === 'runVanessa.libraryDirectories' ? sharedLibraries?.() ?? fallback : fallback
            }) },
            Uri: { joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: path.join(base.fsPath, ...parts), toString: () => path.join(base.fsPath, ...parts) }) },
            env: { language: 'en' },
            commands: { executeCommand: async () => undefined },
            QuickPickItemKind: { Separator: -1 },
            window: { showWarningMessage: (message: string) => { warnings.push(message); },
                showQuickPick: async (items: Array<{ action: string; label: string }>) => { shownItems.push(items); return picks.shift(); },
                showInputBox: async () => 'Copied' },
            l10n: { t: (message: string) => message }
        },
        './appContext': { getExtensionUri: () => ({ fsPath: process.cwd() }) },
        './scenarioScanRoot': { getScenarioScanRootPath: () => 'tests/', updateScenarioScanRoot: async () => false, updateProcessScanRoot: async () => false },
        './etalonBases': { getDefaultModelDbSettingsValue: () => 'model.yaml' },
        './yamlParameterDefaults': defaults, './compilerBuildParameters': compilerParameters,
        './compilerBuildValueValidation': compilerValueValidation, './activeYamlParametersProfile': activeProfiles,
        './driveLaunchVariables.js': driveLaunchVariables,
        './vanessaParameterCatalog.js': vanessaCatalog, './standaloneFeatureLaunch.js': standaloneFeatureLaunch,
        './kotSettingsModel.js': settingsModel, './kotSettingsSession.js': settingsSession
    };
    (dependencies.vscode as { workspace: object }).workspace = {
        ...(dependencies.vscode as { workspace: object }).workspace,
        fs: { readFile: async (uri: { fsPath: string }) => fs.promises.readFile(uri.fsPath) }
    };
    vm.runInNewContext(compiled, { module, exports: module.exports, Buffer, console, process,
        require: (specifier: string) => specifier === './vanessaControlRedaction' ? nativeRedaction : (specifier === './kotInteraction' ? nativeInteraction : (specifier === './yamlParameterPaths' ? parameterPaths : dependencies[specifier] ?? require(specifier))) });
    const manager = module.exports.YamlParametersManager.getInstance({ subscriptions: [], secrets: {
        get: async (key: string) => secrets.get(key),
        store: async (key: string, value: string) => { secrets.set(key, value); writes.push(key); },
        delete: async (key: string) => { secrets.delete(key); writes.push(key); }
    } });
    return { manager, writes, secrets, warnings, picks, shownItems };
}

test('Accounting saves to the selected profile and preserves its other global variables', async () => {
    const h = harness('/drive-profile');
    const view = await h.manager.apiProfiles('read') as { revision: string };
    await h.manager.apiProfiles('update', { expectedRevision: view.revision,
        globalVanessaVariables: [{ key: 'DriveTradeVariable', value: '"Yes"', jsonValue: true, overrideExisting: true }] });
    const before = await h.manager.loadActiveProfileSnapshot();
    const saved = await h.manager.saveDriveLaunchVariables(before.id, { accounting: '1' });
    const reloaded = await h.manager.loadActiveProfileSnapshot();
    assert.equal(JSON.stringify(saved.globalVanessaVariables), JSON.stringify(reloaded.globalVanessaVariables));
    assert.deepEqual(driveLaunchVariables.getDriveLaunchModes(reloaded.globalVanessaVariables), { accounting: '1', trade: 'Yes' });
    const updatedView = await h.manager.apiProfiles('read') as { revision: string };
    await h.manager.apiProfiles('update', { expectedRevision: updatedView.revision,
        globalVanessaVariables: [{ key: 'RecordGLAccountsVariableFromPipeline', value: '2', jsonValue: true }] });
    const globals = await h.manager.loadGlobalVanessaVariables();
    assert.equal(globals.find(row => row.key === 'RecordGLAccountEntriesVariable')?.value, '"No"');
    assert.equal(globals.find(row => row.key === 'UseAccountingTemplatesVariable')?.value, '"Yes"');
    const stored = JSON.parse(h.secrets.get(h.writes.at(-1)!)!) as { activeProfileId: string; profiles: Array<{ id: string; globalVanessaVariables: typeof globals }> };
    assert.equal(JSON.stringify(stored.profiles.find(row => row.id === stored.activeProfileId)!.globalVanessaVariables), JSON.stringify(globals));
    await assert.rejects(h.manager.saveDriveLaunchVariables('inactive', { trade: 'No' }), /active profile changed/u);
});

test('sidebar profile selection keeps edited parameters and team catalogs use project scope', async () => {
    const h = harness('/drive-profile');
    const defaultProfile = await h.manager.loadActiveProfileSnapshot();
    const revision = (await h.manager.apiProfiles('read') as { revision: string }).revision;
    await h.manager.apiProfiles('create', { expectedRevision: revision, name: 'Drive' });
    const current = await h.manager.loadActiveProfileSnapshot();
    const posted: unknown[] = [];
    const panel = { webview: { postMessage: async (message: unknown) => { posted.push(message); } } } as Parameters<YamlParametersManager['manageProfiles']>[0];
    await h.manager.manageProfiles(panel, {
        targetProfileId: defaultProfile.id,
        globalVanessaVariables: [{ key: 'Region', value: '"QA"', jsonValue: true, overrideExisting: true }]
    });
    assert.equal((await h.manager.loadActiveProfileSnapshot()).id, defaultProfile.id);
    assert.equal((await h.manager.loadProfileSnapshot(current.id))!.globalVanessaVariables[0]?.key, 'Region');
    assert.equal((posted[0] as { activeProfileId: string }).activeProfileId, defaultProfile.id);
    assert.deepEqual(h.shownItems, []);
    const model = await settingsModel.loadKotSettingsModel(process.cwd(), false);
    const projects = model.settings.find(item => item.key === 'kotTestToolkit.catalogs.projects')!;
    assert.equal(projects.editor, 'string-list');
    assert.equal(settingsModel.isSharedProjectSetting(projects.key), true);
    assert.equal(settingsModel.canProfileSetting(projects), false);
});

function legacyPayload() {
    return JSON.stringify({ version: 5, activeProfileId: 'drive', profiles: [{ id: 'drive', name: '1cDrive',
        buildParameters: [{ key: 'Libraries', value: '/drive/libraries' }],
        additionalVanessaParameters: [{ key: 'КаталогиБиблиотек', value: '["/drive/libraries"]', overrideExisting: true }],
        globalVanessaVariables: [{ key: 'DriveMode', value: 'production', overrideExisting: true }] }] });
}

test('project libraries remain inherited after editing unrelated profile parameters', async () => {
    let libraries = ['tests/shared', 'steps'];
    const h = harness('/profile', undefined, undefined, undefined, () => libraries);
    const value = (rows: Awaited<ReturnType<YamlParametersManager['loadParameters']>>) => rows.find(row => row.key === 'Libraries')?.value;
    const snapshot = await h.manager.loadActiveProfileSnapshot();
    assert.equal(value(snapshot.buildParameters), 'tests/shared|steps');
    await h.manager.saveParameters([...snapshot.buildParameters, { key: 'ExtraParams', value: '/Lru' }], snapshot);
    libraries = ['new-shared'];
    assert.equal(value(await h.manager.loadParameters()), 'new-shared');
    await h.manager.saveParameters([{ key: 'Libraries', value: 'profile-only' }]);
    assert.equal(value((await h.manager.loadProfileSnapshot(snapshot.id))!.buildParameters), 'profile-only');
});

test('a configured shared Vanessa EPF controls build and launch with a stored profile fallback', async () => {
    let shared: string | undefined = 'tools/VA 52/custom.epf';
    const h = harness('/profile', undefined, undefined, () => shared);
    const editable = h.manager as unknown as { persistManagerStateFromMessage(message: unknown, options: unknown): Promise<unknown> };
    await editable.persistManagerStateFromMessage({ activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default',
        overrideVanessaFolder: false, buildParameters: [{ key: 'VanessaFolder', value: 'legacy/VA47' }]
    }] }, {});
    const snapshot = await h.manager.loadActiveProfileSnapshot();
    const folder = (rows: typeof snapshot.buildParameters) => rows.find(row => row.key === 'VanessaFolder')?.value;
    assert.equal(folder(await h.manager.loadParameters()), path.dirname(shared));
    assert.equal(folder(snapshot.buildParameters), path.dirname(shared));
    assert.equal(await h.manager.loadVanessaEpfPath(), shared);
    await h.manager.saveParameters([...snapshot.buildParameters, { key: 'Extraparams', value: '/Lru' }], snapshot);
    shared = undefined;
    assert.equal(folder(await h.manager.loadParameters()), 'legacy/VA47');
    assert.equal(await h.manager.loadVanessaEpfPath(), path.join('legacy/VA47', 'vanessa-automation.epf'));
});

test('a manual Vanessa folder and Libraries survive a subsequent shared settings change', async () => {
    let shared = 'tools/VA47/vanessa-automation.epf';
    const h = harness('/profile', undefined, undefined, () => shared);
    const libraries = 'tools/VA47/Features|project/Features';
    await h.manager.saveParameters([{ key: 'VanessaFolder', value: 'tools/VA47' }, { key: 'Libraries', value: libraries }]);
    const editable = h.manager as unknown as { persistManagerStateFromMessage(message: unknown, options: unknown): Promise<unknown> };
    await editable.persistManagerStateFromMessage({ activeProfileId: 'default', profiles: [{
        id: 'default', name: 'Default', overrideVanessaFolder: true, buildParameters: [
            { key: 'VanessaFolder', value: 'tools/VA52' }, { key: 'Libraries', value: libraries }
        ], additionalVanessaParameters: [], globalVanessaVariables: []
    }] }, {});
    shared = 'tools/VA54/vanessa-automation.epf';
    const snapshot = await h.manager.loadActiveProfileSnapshot();
    assert.equal(snapshot.buildParameters.find(row => row.key === 'VanessaFolder')?.value, 'tools/VA52');
    assert.equal(snapshot.buildParameters.find(row => row.key === 'Libraries')?.value, libraries);
    assert.equal(await h.manager.loadVanessaEpfPath(), path.join('tools/VA52', 'vanessa-automation.epf'));
});

test('the shared EPF updates inherited build and standalone launch profiles without rewriting Libraries', async () => {
    let shared = 'tools/VA47/vanessa-automation.epf';
    const h = harness('/profile', undefined, undefined, () => shared);
    const buildParameters = [
        { key: 'VanessaFolder', value: 'tools/VA47' },
        { key: 'Libraries', value: '#SourcesPath/tools/VA47/Features/Libraries|project/Features' }
    ];
    await h.manager.saveParameters(buildParameters);
    shared = 'tools/VA52/vanessa-automation.epf';
    const editable = h.manager as unknown as { persistManagerStateFromMessage(message: unknown, options: unknown): Promise<unknown> };
    await editable.persistManagerStateFromMessage({ activeProfileId: 'default', profiles: [{
        id: 'default', name: 'Default', overrideVanessaFolder: false, buildParameters, additionalVanessaParameters: [], globalVanessaVariables: []
    }] }, {});
    const effective = await h.manager.loadParameters();
    assert.equal(effective.find(row => row.key === 'VanessaFolder')?.value, 'tools/VA52');
    assert.equal(effective.find(row => row.key === 'Libraries')?.value, buildParameters[1].value);
    assert.equal((await h.manager.loadProfileSnapshot('default'))?.buildParameters.find(row => row.key === 'VanessaFolder')?.value, 'tools/VA52');
});

test('a previous profile without inheritance metadata keeps a custom Vanessa folder', async () => {
    const h = harness('/profile', undefined, undefined, () => 'tools/current/vanessa-automation.epf');
    await h.manager.saveParameters([{ key: 'VanessaFolder', value: 'vendor/custom' }]);
    const [key, payload] = [...h.secrets][0];
    const stored = JSON.parse(payload);
    delete stored.profiles[0].overrideVanessaFolder;
    h.secrets.set(key, JSON.stringify(stored));
    assert.equal((await h.manager.loadParameters()).find(row => row.key === 'VanessaFolder')?.value, 'vendor/custom');
});

test('agent profiles use native storage, preserve omitted secrets and reject stale revisions and deleting the last profile', async () => {
    const h = harness('/agent-profile-crud');
    type View = { revision: string; activeProfileId: string; profiles: Array<{ id: string; name: string; buildParameters: Array<{ key: string; value?: string; hasSecret?: boolean }> }> };
    const read = () => h.manager.apiProfiles('read') as Promise<View>;
    let view = await read(); const originalId = view.activeProfileId;
    await assert.rejects(h.manager.apiProfiles('delete', { expectedRevision: view.revision }), /one profile/);
    view = await h.manager.apiProfiles('create', { expectedRevision: view.revision, name: 'Isolated tests' }) as View;
    const createdId = view.activeProfileId; assert.notEqual(createdId, originalId);
    const stale = view.revision;
    view = await h.manager.apiProfiles('update', { expectedRevision: view.revision,
        buildParameters: [{ key: 'Password', value: 'private-profile-password' }, { key: 'Extraparams', value: '/Len /VLen' }] }) as View;
    assert.doesNotMatch(JSON.stringify(view), /private-profile-password/);
    assert.equal(view.profiles.find(profile => profile.id === createdId)?.buildParameters.find(row => row.key === 'Password')?.hasSecret, true);
    await assert.rejects(h.manager.apiProfiles('rename', { expectedRevision: stale, name: 'Stale' }), /Profiles changed/);
    view = await h.manager.apiProfiles('update', { expectedRevision: view.revision, buildParameters: [{ key: 'Extraparams', value: '/Len /VLen_US' }] }) as View;
    assert.equal((await h.manager.loadActiveProfileSnapshot()).buildParameters.find(row => row.key === 'Password')?.value, 'private-profile-password');
    view = await h.manager.apiProfiles('duplicate', { expectedRevision: view.revision, name: 'Copy' }) as View;
    assert.equal((await h.manager.loadActiveProfileSnapshot()).buildParameters.find(row => row.key === 'Password')?.value, 'private-profile-password');
    view = await h.manager.apiProfiles('select', { expectedRevision: view.revision, profileId: originalId }) as View;
    view = await h.manager.apiProfiles('rename', { expectedRevision: view.revision, profileId: createdId, name: 'Renamed' }) as View;
    assert.equal(view.profiles.find(profile => profile.id === createdId)?.name, 'Renamed');
    view = await h.manager.apiProfiles('delete', { expectedRevision: view.revision, profileId: createdId }) as View;
    assert.equal(view.activeProfileId, originalId); assert.equal(view.profiles.some(profile => profile.id === createdId), false);
});

test('an agent launch update refuses a stale profile and a concurrent change queued before publication', async () => {
    const h = harness('/agent-launch-guard');
    await h.manager.saveParameters([{ key:'Extraparams', value:'/UC GodMode' }]);
    const stale = await h.manager.loadActiveProfileSnapshot();
    await h.manager.saveParameters([{ key:'Extraparams', value:'/Lru' }]);
    await assert.rejects(h.manager.saveParameters([{ key:'Extraparams', value:'/Len' }], stale), /active build profile changed/);
    const current = await h.manager.loadActiveProfileSnapshot();
    let release!: () => void;
    (h.manager as unknown as { parametersSaveQueue: Promise<void> }).parametersSaveQueue = new Promise(resolve => { release=resolve; });
    const saving = h.manager.saveParameters([{ key:'Extraparams', value:'/Len' }], current);
    await new Promise(resolve=>setImmediate(resolve));
    const key=h.writes[0]; const changed=JSON.parse(h.secrets.get(key)!);
    changed.profiles.push({id:'concurrent',name:'New profile',buildParameters:[],additionalVanessaParameters:[],globalVanessaVariables:[]});
    h.secrets.set(key,JSON.stringify(changed));release();
    await assert.rejects(saving,/Build profiles changed/);
    assert.equal(JSON.parse(h.secrets.get(key)!).profiles.some((profile:{id:string})=>profile.id==='concurrent'),true);
    assert.equal((await h.manager.loadActiveProfileSnapshot()).buildParameters.find(item=>item.key==='Extraparams')?.value,'/Lru');
});

test('a newly opened project never inherits the previous global profile or its three sections', async () => {
    const original = legacyPayload();
    const h = harness('/new-project', new Map([[legacyKey, original]]));
    const profile = await h.manager.loadActiveProfileSnapshot();
    assert.equal(profile.id, 'default');
    assert.equal(profile.buildParameters.find(row => row.key === 'Libraries')?.value, '');
    assert.equal(profile.additionalVanessaParameters.some(row => row.value.includes('/drive/')), false);
    assert.equal(profile.globalVanessaVariables.length, 0);
    assert.equal(h.secrets.get(legacyKey), original);
});

test('different project windows independently persist profiles and restore their active selections', async () => {
    const secrets = new Map<string, string>();
    const drive = harness('/drive', secrets);
    const demo = harness('/workshop', secrets);
    const driveId = await drive.manager.createSetupProfile('Drive', [{ key: 'Libraries', value: '/drive/libraries' }]);
    const demoId = await demo.manager.createSetupProfile('Workshop', [{ key: 'Libraries', value: 'libraries' }]);
    assert.equal((await harness('/drive', secrets).manager.loadActiveProfileSnapshot()).id, driveId);
    assert.equal((await harness('/workshop', secrets).manager.loadActiveProfileSnapshot()).id, demoId);
    assert.notEqual(drive.writes[0], demo.writes[0]);
    assert.equal(secrets.has(legacyKey), false);
    assert.equal((await drive.manager.getProfilesSummary()).profiles.some(profile => profile.id === demoId), false);
    await demo.manager.setActiveProfile('default');
    assert.equal((await harness('/workshop', secrets).manager.loadActiveProfileSnapshot()).id, 'default');
    assert.equal((await harness('/drive', secrets).manager.loadActiveProfileSnapshot()).id, driveId);
});

test('the root URI scopes Windows projects without converting drive paths into UNC identities', async () => {
    const secrets = new Map<string, string>();
    const first = harness('C:\\Mac\\Home\\demo', secrets, 'file:///c%3A/Mac/Home/demo');
    const other = harness('C:\\Mac\\Home\\drive', secrets, 'file:///c%3A/Mac/Home/drive');
    await first.manager.saveParameters([{ key: 'Libraries', value: 'libraries' }]);
    assert.equal((await other.manager.loadActiveProfileSnapshot()).buildParameters.find(row => row.key === 'Libraries')?.value, '');
    assert.equal((await harness('C:\\Mac\\Home\\demo', secrets, 'file:///c%3A/Mac/Home/demo').manager.loadParameters()).find(row => row.key === 'Libraries')?.value, 'libraries');
});

test('the empty window has its own profile and cannot replace a project profile', async () => {
    const secrets = new Map<string, string>();
    const project = harness('/workshop', secrets);
    await project.manager.saveParameters([{ key: 'Libraries', value: 'libraries' }]);
    await harness(undefined, secrets).manager.saveParameters([{ key: 'Libraries', value: '/other' }]);
    assert.equal((await harness('/workshop', secrets).manager.loadParameters()).find(row => row.key === 'Libraries')?.value, 'libraries');
});

test('an explicit legacy import copies all sections while preserving the global original and other projects', async () => {
    const original = legacyPayload();
    const secrets = new Map([[legacyKey, original]]);
    const h = harness('/drive', secrets);
    const importProfile = (h.manager as YamlParametersManager & { importLegacyProfile(id: string): Promise<boolean> }).importLegacyProfile;
    assert.equal(typeof importProfile, 'function');
    assert.equal(await importProfile.call(h.manager, 'drive'), true);
    const profile = await h.manager.loadActiveProfileSnapshot();
    assert.notEqual(profile.id, 'drive');
    assert.equal(profile.name, '1cDrive');
    assert.equal(profile.buildParameters.find(row => row.key === 'Libraries')?.value, '/drive/libraries');
    assert.equal(profile.additionalVanessaParameters[0].value, '["/drive/libraries"]');
    assert.equal(profile.globalVanessaVariables[0].value, 'production');
    await h.manager.saveParameters([{ key: 'Libraries', value: '/edited' }]);
    assert.equal(secrets.get(legacyKey), original);
    assert.equal((await harness('/other', secrets).manager.loadActiveProfileSnapshot()).name, 'Default');
    const before = [...secrets];
    assert.equal(await importProfile.call(h.manager, 'missing'), false);
    assert.deepEqual([...secrets], before);
});

test('new setup profiles use clean Vanessa settings and GlobalVars, while explicit copying remains independent', async () => {
    const original = legacyPayload();
    const h = harness('/project', new Map([[legacyKey, original]]));
    await h.manager.importLegacyProfile('drive');
    await h.manager.createSetupProfile('New', [{ key: 'Libraries', value: 'libraries' }]);
    const profile = await h.manager.loadActiveProfileSnapshot();
    assert.equal(profile.additionalVanessaParameters.some(row => row.value.includes('/drive/')), false);
    assert.equal(profile.globalVanessaVariables.length, 0);
    assert.equal(profile.additionalVanessaParameters.find(row => row.key === 'ИспользоватьКомпонентуVanessaExt')?.value, 'true');
});

async function manageProfiles(manager: YamlParametersManager): Promise<YamlParametersProfilesSummary> {
    const state = await manager.getProfilesSummary();
    const internal = manager as unknown as {
        manageProfiles(panel: unknown, message: unknown): Promise<void>;
        postProfilesStateUpdated: () => Promise<boolean>;
    };
    // The webview and artifact rebuild are external to the native profile picker.
    internal.postProfilesStateUpdated = async () => false;
    const profiles = await Promise.all(state.profiles.map(profile => manager.loadProfileSnapshot(profile.id)));
    await internal.manageProfiles({ webview: { postMessage: async () => true } }, { activeProfileId: state.activeProfileId, profiles });
    return manager.getProfilesSummary();
}

test('legacy import is discoverable in the native profile picker and cancellation keeps the current profile', async () => {
    const h = harness('/project', new Map([[legacyKey, legacyPayload()]]));
    h.picks.push({ action: 'importLegacy' }, undefined);
    assert.equal((await manageProfiles(h.manager)).activeProfileId, 'default');
    assert.ok(h.shownItems[0].some(item => item.action === 'importLegacy'));
    assert.equal(h.shownItems[1][0].label, '1cDrive');
    assert.equal((await h.manager.getProfilesSummary()).profiles.length, 1);
    h.picks.push({ action: 'importLegacy' }, { profileId: 'drive' });
    await manageProfiles(h.manager);
    assert.equal((await h.manager.loadActiveProfileSnapshot()).name, '1cDrive');
    assert.equal(h.secrets.get(legacyKey), legacyPayload());
});

test('explicit duplication retains all three sections and gives the copy an independent identity', async () => {
    const h = harness('/project', new Map([[legacyKey, legacyPayload()]]));
    await h.manager.importLegacyProfile('drive');
    const before = await h.manager.loadActiveProfileSnapshot();
    h.picks.push({ action: 'duplicate' });
    await manageProfiles(h.manager);
    const after = await h.manager.loadActiveProfileSnapshot();
    assert.notEqual(after.id, before.id);
    assert.equal(after.name, 'Copied');
    assert.deepEqual(after.buildParameters, before.buildParameters);
    assert.deepEqual(after.additionalVanessaParameters, before.additionalVanessaParameters);
    assert.deepEqual(after.globalVanessaVariables, before.globalVanessaVariables);
});

test('opening the shared profile manager from KOT settings preserves the current compilation and launch values', async () => {
    const h = harness('/project', new Map([[legacyKey, legacyPayload()]]));
    await h.manager.importLegacyProfile('drive');
    const before = await h.manager.loadActiveProfileSnapshot();
    h.picks.push(undefined);
    await h.manager.manageProfiles({ webview: { postMessage: async () => true } } as never, {});
    assert.deepEqual(await h.manager.loadActiveProfileSnapshot(), before);
});

test('the workshop starts with its own portable libraries, English generator and tutorial globals', async () => {
    const root = path.resolve('examples/kot-workshop');
    const h = harness(root, new Map([[legacyKey, legacyPayload()]]));
    const profile = await h.manager.loadActiveProfileSnapshot();
    assert.equal(profile.name, 'KOT Workshop');
    assert.equal(profile.buildParameters.find(row => row.key === 'Libraries')?.value, 'libraries');
    assert.equal(profile.buildParameters.find(row => row.key === 'CreateJson')?.value.toLowerCase(), 'false');
    assert.equal(profile.additionalVanessaParameters.find(row => row.key === 'КаталогиБиблиотек')?.value, '["libraries"]');
    assert.equal(profile.additionalVanessaParameters.find(row => row.key === 'ЯзыкГенератораGherkin')?.value, 'en');
    assert.ok(profile.globalVanessaVariables.length > 0);
    await h.manager.saveParameters([{ key: 'Libraries', value: 'my-library' }]);
    assert.equal((await harness(root, h.secrets).manager.loadParameters()).find(row => row.key === 'Libraries')?.value, 'my-library');
});

test('invalid project seed falls back to clean defaults without importing or rewriting global settings', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-project-profile-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.kot'));
    fs.writeFileSync(path.join(root, '.kot/parameter-profiles.json'), '{invalid');
    const original = legacyPayload();
    const h = harness(root, new Map([[legacyKey, original]]));
    assert.equal((await h.manager.loadActiveProfileSnapshot()).id, 'default');
    assert.equal(h.secrets.get(legacyKey), original);
    assert.equal(h.writes.length, 0);
    assert.equal(h.warnings.length, 1);
});

test('project-supplied profile text stays data inside the manager webview bootstrap', async () => {
    const h = harness('/project');
    const text = '</script><section>profile</section>$&$`';
    const profile = { id: text, name: text, buildParameters: [{ key: 'Libraries', value: text }],
        additionalVanessaParameters: [{ key: 'Custom', value: text, overrideExisting: false }],
        globalVanessaVariables: [{ key: 'Value', value: text, overrideExisting: false }] };
    const manager = h.manager as unknown as { getWebviewContent(...args: unknown[]): Promise<string> };
    const html = await manager.getWebviewContent({ cspSource: 'vscode-webview:', asWebviewUri: (uri: unknown) => uri },
        profile.buildParameters, profile.additionalVanessaParameters, profile.globalVanessaVariables, profile.id, [profile]);
    const serialized = html.match(/window\.__profiles = (.+);/u)?.[1];
    assert.ok(serialized, 'render the actual manager bootstrap rather than its error fallback');
    assert.equal(html.includes(text), false, 'data must never terminate an inline script');
    assert.equal(JSON.parse(serialized)[0].name, text, 'escaping must retain the original profile data');
});

test('one profile preserves legacy compile and launch settings and accepts overrides from other KOT sections', async () => {
    const h = harness('/profile', undefined, undefined, () => 'common/vanessa-automation.epf');
    const save = h.manager as unknown as { persistManagerStateFromMessage(message: unknown, options: unknown): Promise<unknown> };
    await save.persistManagerStateFromMessage({ activeProfileId: 'legacy', profiles: [{ id: 'legacy', name: 'Legacy', overrideVanessaFolder: true,
        buildParameters: [{ key: 'VanessaFolder', value: 'va52' }, { key: 'Libraries', value: 'compiler/libs' }],
        additionalVanessaParameters: [{ key: 'КаталогиБиблиотек', value: '["run/libs"]', overrideExisting: true }] },
    { id: 'shared', name: 'Shared', buildParameters: [] }] }, {});
    await h.manager.initializeProfileSettings(await settingsModel.loadKotSettingsModel(process.cwd(), false));
    assert.deepEqual([...(readKotProfileSettings()?.values['runVanessa.libraryDirectories'] as string[])], ['run/libs']);
    assert.deepEqual(compilerParameters.getEffectiveCompilerLibraries(await h.manager.loadParameters()), ['compiler/libs']);
    assert.equal(await h.manager.loadVanessaEpfPath(), path.join('va52', 'vanessa-automation.epf'));
    await h.manager.updateProfileSetting('legacy', 'runVanessa.libraryDirectories', ['unified']);
    await h.manager.updateProfileSetting('legacy', 'editor.autoOpenTestProperties', false);
    await h.manager.updateProfileSetting('legacy', 'runVanessa.vanessaEpfPath', 'selected/custom.epf');
    const edited = await h.manager.loadActiveProfileSnapshot();
    assert.deepEqual(compilerParameters.getEffectiveCompilerLibraries(edited.buildParameters), ['unified']);
    assert.equal(edited.additionalVanessaParameters.some(row => row.key === 'КаталогиБиблиотек'), false);
    assert.equal(await h.manager.loadVanessaEpfPath(), 'selected/custom.epf');
    assert.equal(readKotProfileSettings()?.values['editor.autoOpenTestProperties'], false);
    await h.manager.setActiveProfile('shared');
    assert.equal(await h.manager.loadVanessaEpfPath(), 'common/vanessa-automation.epf');
    assert.equal(readKotProfileSettings()?.values['editor.autoOpenTestProperties'], undefined);
    await h.manager.setActiveProfile('legacy');
    assert.equal(readKotProfileSettings()?.values['editor.autoOpenTestProperties'], false);
});
