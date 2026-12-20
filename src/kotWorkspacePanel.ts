import { kotWorkspace, kotWindow } from './kotInteraction';
import { projectFormat, type ProjectFormat } from './projectFormat';
import { transitionProjectFormat3 } from './projectFormatTransition';
import * as vscode from 'vscode';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canProfileSetting, isSharedProjectSetting, loadKotSettingsModel, type KotSettingsModel } from './kotSettingsModel';
import { createWorkspaceSettingsSession } from './kotWorkspaceConfiguration';
import { SettingsApplyError, type SettingsChange, type SettingsDraftSession, type SettingsScope } from './kotSettingsSession';
import { portableSettingPath } from './kotSettingsPaths';
import { parseKotWorkspaceRequest, workspaceActions, type KotWorkspaceRequest } from './kotWorkspaceProtocol';
import { applySetupFiles, inspectSetupProject, planNewProject, suggestSetupRoots, validateSetupSourceRoot, assertPrimarySetupFolder, selectSetupExample, type SetupFile, type SetupInspection } from './kotProjectSetup';
import { completeProjectSetup, deferProjectSetup, isProjectSetupPending, preserveSourceDuringProjectTransition } from './projectSetupGate';
import { getCompilerBuildParameterValue } from './compilerBuildParameters';
import { setupProfileParameters } from './kotSetupProfile';
import { extractVanessaVersionFromChangelog } from './vanessaVersion';
import { YamlParametersManager } from './yamlParametersManager';
import { detectInstalledOneCPlatforms, getConfiguredOneCPlatforms, saveConfiguredOneCPlatforms } from './oneCPlatform';
import type { ProjectFileProgress } from './projectLibraryStore';
import type { StepCatalogService } from './stepCatalogService';
import type { LocalStepCatalogProgress } from './localStepCatalog';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

interface SetupDraft {
    route: 'new' | 'sppr' | 'vanessa' | 'legacy'; mode: 'sppr' | 'vanessa'; language: 'en' | 'ru'; format: 'native' | 'legacy';
    transition?: boolean; sources: string; libraries: string; run: boolean; platform: string; vanessa: string; compiler: string; profileId: string;
    catalogMode?: 'online' | 'offline';
    skipRuntimeCheck?: boolean;
    mxlOpeningMode?: 'fileWorkshop' | 'platform'; fileWorkshop?: string;
}
interface SetupReview {
    id: string; folder: string; draft: SetupDraft; projectFormat?: ProjectFormat; inspection: SetupInspection; files: SetupFile[];
    settings: SettingsChange[]; profileToken: string; filesApplied: boolean; profileApplied: boolean; settingsApplied: boolean; platformsToken: string; platformApplied: boolean;
}
const progressKey = (folder: string) => `kot.setup.v1:${folder}`;
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const inRoot = (root: string, file: string) => { const relative = path.relative(root, file); return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`); };

export class KotWorkspacePanel implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private parametersMount?: vscode.Disposable;
    private pageRevision = 0;
    private model?: KotSettingsModel;
    private session?: SettingsDraftSession;
    private view: 'settings' | 'setup' = 'settings';
    private selectedFolder = '';
    private review?: SetupReview;
    private prepareExecution?: () => Promise<boolean>;
    bindExecution(prepare: () => Promise<boolean>): void { this.prepareExecution = prepare; }
    private stepCatalogs?: Pick<StepCatalogService, 'getPreparationState' | 'onDidChangePreparation'>;
    bindStepCatalogs(service: NonNullable<KotWorkspacePanel['stepCatalogs']>): void {
        this.stepCatalogs = service;
        this.subscriptions.push(service.onDidChangePreparation(event => {
            const folder = event.workspaceFolderUri.toString();
            void this.panel?.webview.postMessage({ type: 'catalogProgress', folder, catalog: this.catalogSettings()[folder] });
        }));
    }
    private cancelled = false;
    private applying = false;
    private preparingExecution = false;
    private vanessaDownload?: { id: string; controller: AbortController };
    private drafts: SettingsChange[] = [];
    private readonly subscriptions: vscode.Disposable[] = [];
    constructor(private readonly context: vscode.ExtensionContext) {
        this.subscriptions.push(workspaceSettings.onDidChangeConfiguration(event => {
            if (this.panel && !this.applying && event.affectsConfiguration('kotTestToolkit')) { void this.panel.webview.postMessage({ type: 'configurationChanged', catalogSettings: this.catalogSettings() }); }
        }), vscode.workspace.onDidChangeWorkspaceFolders(() => { KotWorkspacePanel.initialize(this.context); if (this.panel) { void this.sendBoot(); } }));
    }
    dispose(): void { this.cancelled = true; this.vanessaDownload?.controller.abort(); this.panel?.dispose(); this.subscriptions.forEach(item => item.dispose()); }
    private t(message: string): string { return this.model?.strings[message] ?? message; }
    private folder(identity = this.selectedFolder): vscode.WorkspaceFolder {
        const folder = vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === identity && item.uri.scheme === 'file');
        if (!folder) { throw new Error(this.t('Open a local project folder first.')); } return folder;
    }
    private assertTrusted(): void { if (!vscode.workspace.isTrusted) { throw new Error(this.t('Trust the workspace before applying project changes.')); } }
    private catalogSettings(): Record<string, { mode: string; vanessa: string; sppr: boolean; progress?: LocalStepCatalogProgress }> {
        return Object.fromEntries((vscode.workspace.workspaceFolders ?? []).map(folder => {
            const config = workspaceSettings.getConfiguration('kotTestToolkit', folder.uri);
            return [folder.uri.toString(), { mode: config.get<string>('steps.catalogMode', 'online'), vanessa: config.get<string>('runVanessa.vanessaEpfPath', 'tools/vanessa/vanessa-automation.epf'),
                sppr: config.get('project.spprEnabled', true), progress: this.stepCatalogs?.getPreparationState(folder.uri) }];
        }));
    }
    private requestedSection?: 'infobases';

    async open(view: 'settings' | 'setup' = 'settings', section?: 'infobases'): Promise<void> {
        this.requestedSection = section;
        this.view = view;
        this.pageRevision++;
        const override = workspaceSettings.getConfiguration('kotTestToolkit.localization').get<string>('languageOverride', 'System');
        const russian = override === 'Русский' || override === 'System' && vscode.env.language.startsWith('ru');
        this.model = await loadKotSettingsModel(this.context.extensionPath, russian);
        const profileManager = YamlParametersManager.getInstance(this.context);
        this.session = createWorkspaceSettingsSession(this.model, (id, key, value) => profileManager.updateProfileSetting(id, key, value));
        if (this.panel) {
            this.panel.reveal();
            if (this.parametersMount) {
                this.parametersMount.dispose(); this.parametersMount = undefined;
                this.showWorkspace(this.panel, russian);
            } else { await this.sendBoot(); }
            return;
        }
        const active = vscode.window.activeTextEditor?.document.uri;
        this.selectedFolder = (active && vscode.workspace.getWorkspaceFolder(active)?.uri.toString()) || vscode.workspace.workspaceFolders?.[0]?.uri.toString() || '';
        this.panel = vscode.window.createWebviewPanel('kotTestToolkit.workspace', this.t('KOT settings'), vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'), vscode.Uri.joinPath(this.context.extensionUri, 'res')] });
        const panel = this.panel;
        this.showWorkspace(panel, russian);
        const receive = panel.webview.onDidReceiveMessage(message => { void this.receive(message, panel); });
        const close = panel.onDidDispose(() => {
            this.parametersMount?.dispose(); this.parametersMount = undefined;
            receive.dispose(); close.dispose(); this.panel = undefined; this.cancelled = true; this.vanessaDownload?.controller.abort();
            if (this.drafts.length) { void this.handleCloseDraft(); }
        });
    }
    private showWorkspace(panel: vscode.WebviewPanel, russian: boolean): void {
        const nonce = randomUUID().replace(/-/gu, '');
        const asset = (file: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, file)).toString();
        panel.webview.html = `<!doctype html><html lang="${russian ? 'ru' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${panel.webview.cspSource}; style-src ${panel.webview.cspSource}; font-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${asset('media/kotWorkspace.css')}"><link rel="stylesheet" href="${asset('media/codicon.css')}"></head><body><div class="workbench"><aside class="navigation"><button id="brand" class="brand"><span class="brand-icon" aria-hidden="true"></span><strong>KOT for 1C</strong></button><nav id="navigation" aria-label="KOT"></nav><div id="section-navigation"></div><select id="section-select" hidden></select><div id="navigation-actions" class="navigation-actions"></div><div id="workspace-profile" class="settings-profile" hidden></div></aside><div class="workspace-main"><main id="content" tabindex="-1"><p>…</p></main><div id="notice" role="status" aria-live="polite"></div></div></div><script nonce="${nonce}" src="${asset('media/kotWorkspace.js')}"></script></body></html>`;
    }
    async openParameters(tab: 'build' | 'additional' | 'launch' = 'build'): Promise<void> {
        try {
            if (!this.panel) { await this.open('settings'); }
            this.panel?.reveal();
            await this.showBuildProfiles(tab);
        } catch (error) {
            void kotUi.showErrorMessage(this.t('Error opening Compilation and run parameters: {0}').replace('{0}', String(error)));
        }
    }

    private async showBuildProfiles(tab: 'build' | 'additional' | 'launch' = 'launch'): Promise<void> {
        const panel = this.panel;
        if (!panel) { return; }
        if (this.parametersMount) { await panel.webview.postMessage({ command: 'selectTab', tab }); return; }
        const revision = ++this.pageRevision;
        const current = () => panel === this.panel && this.pageRevision === revision;
        const manager = YamlParametersManager.getInstance(this.context);
        const mounted = await manager.mountParameters(panel, tab, async action => {
            switch (action) {
                case 'setup': await this.open('setup'); return;
                case 'agent': await this.dispatch({ id: '', type: 'action', action }); return;
                case 'native': await this.dispatch({ id: '', type: 'openNative' }); return;
                case 'repository': await this.dispatch({ id: '', type: 'openRepository' }); return;
                case 'changelog': await this.dispatch({ id: '', type: 'openChangelog' }); return;
                default: await this.open('settings');
            }
        }, current, () => {
            this.assertTrusted();
            if (this.drafts.some(change => change.scope === 'profile')) { throw new Error(this.t('Apply or discard profile changes before switching profiles.')); }
        });
        if (current()) { this.parametersMount = mounted; } else { mounted.dispose(); }
    }
    private async handleCloseDraft(): Promise<void> {
        const closing = this.drafts; const session = this.session!;
        const apply = this.t('Apply'); const discard = this.t('Discard'); const keep = this.t('Keep draft');
        const answer = await kotUi.showWarningMessage(this.t('KOT settings have unapplied changes.'), apply, keep, discard);
        if (this.drafts !== closing) { return; }
        if (answer === discard) { this.drafts = []; }
        else if (answer === apply) {
            try { await session.apply(closing); this.drafts = []; }
            catch (error) {
                if (error instanceof SettingsApplyError) { this.drafts = closing.filter(change => !error.applied.includes(`${change.folder}:${change.scope}:${change.key}`)); }
                void kotUi.showErrorMessage(this.t(error instanceof Error ? error.message : String(error)));
            }
        }
    }
    private async sendBoot(): Promise<void> {
        if (!this.panel || !this.model) { return; }
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(item => item.uri.scheme === 'file').map(item => ({ id: item.uri.toString(), name: item.name, path: item.uri.fsPath, format: projectFormat(item.uri.fsPath).kind }));
        if (!folders.some(folder => folder.id === this.selectedFolder)) { this.selectedFolder = folders[0]?.id ?? ''; }
        const manager = YamlParametersManager.getInstance(this.context);
        const profiles = await manager.getProfilesSummary();
        const activeProfile = await manager.loadActiveProfileSnapshot();
        const section = this.requestedSection;
        this.requestedSection = undefined;
        await this.panel.webview.postMessage({ type: 'boot', section, model: this.model, view: this.view, folders, folder: this.selectedFolder,
            scope: this.selectedFolder ? 'profile' : 'user', supportsProfiles: true, trusted: vscode.workspace.isTrusted, platform: process.platform, primaryFolder: folders[0]?.id,
            profiles, catalogSettings: this.catalogSettings(), fileSettings: Object.fromEntries(folders.map(folder => {
                const config = workspaceSettings.getConfiguration('kotTestToolkit', vscode.Uri.parse(folder.id));
                return [folder.id, { mode: config.get('files.mxlOpeningMode', 'fileWorkshop'), fileWorkshop: config.get('paths.fileWorkshopExe', '') }];
            })), profilePaths: { sources: getCompilerBuildParameterValue(activeProfile.buildParameters, 'TestFolder', 'ScenarioFolder'), libraries: getCompilerBuildParameterValue(activeProfile.buildParameters, 'Libraries', 'VanessaLibraries') }, progress: this.context.workspaceState.get(progressKey(this.selectedFolder)), drafts: this.drafts,
            pendingSetup: this.selectedFolder ? isProjectSetupPending(this.folder().uri.fsPath) : false });
    }
    private async receive(raw: unknown, panel: vscode.WebviewPanel): Promise<void> {
        let request: KotWorkspaceRequest;
        try { request = parseKotWorkspaceRequest(raw, (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.toString())); }
        catch { return; }
        const respond = async (data: unknown, error?: string, applied?: readonly string[]) => {
            if (panel === this.panel) { await panel.webview.postMessage({ type: 'response', id: request.id, data, error, applied }); }
        };
        try { await respond(await this.dispatch(request)); }
        catch (error) { await respond(undefined, this.t(error instanceof Error ? error.message : String(error)), error instanceof SettingsApplyError ? error.applied : undefined); }
    }
    private async dispatch(request: KotWorkspaceRequest): Promise<unknown> {
        const session = this.session!; const model = this.model!;
        const identity = request.folder ?? this.selectedFolder;
        if (request.folder) { this.selectedFolder = request.folder; }
        switch (request.type) {
            case 'ready': await this.sendBoot(); return;
            case 'settings': {
                const scope = request.scope ?? 'folder';
                const shared = scope === 'profile' && identity ? new Map(session.snapshot(identity, 'folder').map(row => [row.key, row])) : undefined;
                return session.snapshot(identity, scope).map(row => {
                    const definition = model.settings.find(item => item.key === row.key)!;
                    const sharedRow = isSharedProjectSetting(row.key) ? shared?.get(row.key) : undefined;
                    if (sharedRow) { return { ...sharedRow, supported: true, editScope: 'folder' }; }
                    return { ...row, supported: definition.configScope === 'application' ? scope === 'user' : scope === 'profile' ? canProfileSetting(definition)
                        : scope !== 'folder' || !vscode.workspace.workspaceFile && vscode.workspace.workspaceFolders?.length === 1
                        || ['resource', 'language-overridable', 'machine-overridable'].includes(definition.configScope ?? 'window') };
                });
            }
            case 'profile': {
                this.assertTrusted();
                if (this.drafts.some(change => change.scope === 'profile')) { throw new Error(this.t('Apply or discard profile changes before switching profiles.')); }
                const manager = YamlParametersManager.getInstance(this.context);
                if (typeof request.value === 'string') { await manager.setActiveProfile(request.value); }
                else if (this.panel) { await manager.manageProfiles(this.panel, {}); }
                await this.open('settings');
                return;
            }
            case 'applySettings': {
                const changes = request.data;
                if (!Array.isArray(changes) || changes.length > 200 || changes.some(change => !change || typeof change !== 'object' || !['', ...(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.toString())].includes(change.folder))) { throw new Error('Invalid settings request'); }
                this.applying = true;
                try { const applied = await session.apply(changes); this.drafts = []; return { applied, catalogSettings: this.catalogSettings() }; } finally { this.applying = false; }
            }
            case 'draft': {
                if (!Array.isArray(request.data) || request.data.length > 200) { throw new Error('Invalid settings request'); }
                this.drafts = request.data as SettingsChange[]; return;
            }
            case 'openNative': {
                if (request.key && !model.settings.some(item => item.key === request.key)) { throw new Error('Unknown setting'); }
                await vscode.commands.executeCommand('workbench.action.openSettings', request.key ? `@id:${request.key}` : '@ext:AlexeyEremeev.kot-test-toolkit'); return;
            }
            case 'chooseFolder': await vscode.commands.executeCommand('vscode.openFolder'); return;
            case 'openRepository': await vscode.env.openExternal(vscode.Uri.parse('https://github.com/alexiosus/KOTfor1C')); return;
            case 'openFileWorkshopDownload': await vscode.env.openExternal(vscode.Uri.parse('https://v8.1c.ru/static/1s-predpriyatie-rabota-s-faylami/')); return;
            case 'openChangelog': {
                // VSIX packaging normalizes this filename to lowercase.
                for (const filename of ['CHANGELOG.md', 'changelog.md']) {
                    const uri = vscode.Uri.joinPath(this.context.extensionUri, filename);
                    try { await vscode.workspace.fs.stat(uri); } catch { continue; }
                    await vscode.commands.executeCommand('markdown.showPreview', uri); return;
                }
                throw new Error(this.t('The installed extension changelog could not be found.'));
            }
            case 'openProjectWindow': await vscode.commands.executeCommand('vscode.openFolder', this.folder(identity).uri, true); return;
            case 'loadProgress': return this.context.workspaceState.get(progressKey(identity));
            case 'retryExecution': return this.retryExecution(identity);
            case 'pickPath': return this.pickPath(request);
            case 'pickListEntry': {
                const setting = model.settings.find(item => item.key === request.key && item.editor === 'string-list');
                if (!setting) { throw new Error('Unknown setting'); }
                const value = await kotUi.showInputBox({ title: setting.label, prompt: this.t('Enter an item to add'),
                    validateInput: input => input.trim() ? undefined : this.t('Value cannot be empty') });
                return value?.trim() || undefined;
            }
            case 'suggestVanessaLibrary': return this.suggestVanessaLibrary(request);
            case 'downloadVanessa': return this.downloadVanessa(request);
            case 'exportSpprCompiler': {
                this.assertTrusted();
                if (typeof request.value !== 'string' || request.value.length > 4096 || request.value.includes('\0')) { throw new Error('Invalid compiler path'); }
                const { exportSpprCompilerFromInfobase } = await import('./spprCompilerExportCommands.js');
                return exportSpprCompilerFromInfobase(this.context, this.folder(identity), request.value);
            }
            case 'cancelVanessaDownload':
                if (request.value === this.vanessaDownload?.id) { this.vanessaDownload?.controller.abort(); }
                return;
            case 'scan': {
                this.cancelled = false; const inspection = await inspectSetupProject(this.folder(identity).uri.fsPath, { cancelled: () => this.cancelled });
                return { ...inspection, roots: { sppr: suggestSetupRoots(inspection, 'sppr'), vanessa: suggestSetupRoots(inspection, 'vanessa') } };
            }
            case 'checkRuntime': return this.checkRuntime(this.setupDraft(request.data), identity);
            case 'reviewSetup': return this.reviewSetup(this.setupDraft(request.data), identity);
            case 'applySetup': return this.applySetup(String(request.value ?? ''), request.id);
            case 'cancel': this.cancelled = true; return;
            case 'action': {
                if (request.action === 'agent' && identity !== vscode.workspace.workspaceFolders?.[0]?.uri.toString()) { throw new Error(this.t('Open this project in its own window before connecting AI.')); }
                if (['functions', 'numbering', 'parameters'].includes(request.action!)) { this.assertTrusted(); }
                if (request.action === 'parameters') { await this.showBuildProfiles(); return; }
                await vscode.commands.executeCommand(workspaceActions[request.action!]); return;
            }
            case 'openExample': return this.openExample(identity);
            case 'openWorkshop': return this.openWorkshop();
            case 'progress': {
                const data = request.data as { step?: unknown; draft?: unknown } | undefined;
                if (!data || !Number.isInteger(data.step) || Number(data.step) < 0 || Number(data.step) > 6) { throw new Error('Invalid setup progress'); }
                const draft = this.setupDraft(data.draft);
                const previous = this.context.workspaceState.get<{ complete?: boolean }>(progressKey(identity));
                await this.context.workspaceState.update(progressKey(identity), { step: data.step, draft, complete: previous?.complete ?? false }); return;
            }
        }
    }
    private async pickPath(request: KotWorkspaceRequest): Promise<unknown> {
        const folder = this.folder(request.folder);
        const definition = this.model!.settings.find(item => item.key === request.key);
        const setupPaths: Record<string, { pathKind: string; pathPolicy: 'relative' | 'absolute' | 'project' }> = {
            'setup.sources': { pathKind: 'directory', pathPolicy: 'project' }, 'setup.libraries': { pathKind: 'directory', pathPolicy: 'relative' },
            'setup.platform': { pathKind: 'exe', pathPolicy: 'absolute' }, 'setup.vanessa': { pathKind: 'epf', pathPolicy: 'relative' },
            'setup.compiler': { pathKind: 'epf', pathPolicy: 'project' }, 'setup.fileWorkshop': { pathKind: 'exe', pathPolicy: 'absolute' }
        };
        const picker = definition?.pathKind ? definition : setupPaths[request.key ?? ''];
        if (!picker) { throw new Error('Unknown path setting'); }
        const directory = picker.pathKind === 'directory' || picker.pathKind === 'directories';
        const extension = picker.pathKind === 'feature' ? 'feature' : picker.pathKind === 'exe' ? 'exe' : picker.pathKind === 'json' ? 'json' : 'epf';
        const selected = await kotUi.showOpenDialog({ defaultUri: folder.uri, canSelectFiles: !directory, canSelectFolders: directory,
            canSelectMany: false, openLabel: this.t('Select'), filters: directory ? undefined : { [extension.toUpperCase()]: [extension] } });
        return selected?.[0] ? portableSettingPath(folder.uri.fsPath, selected[0].fsPath, picker.pathPolicy ?? 'relative', request.scope ?? 'folder') : undefined;
    }
    private async suggestVanessaLibrary(request: KotWorkspaceRequest): Promise<string | undefined> {
        if (typeof request.value !== 'string' || request.value.length > 4096 || request.value.includes('\0')) { throw new Error('Invalid setup path'); }
        if (!request.value.trim() || path.extname(request.value).toLowerCase() !== '.epf') { return; }
        const root = await fs.realpath(this.folder(request.folder).uri.fsPath);
        const epf = await fs.realpath(path.resolve(root, request.value)).catch(() => undefined);
        if (!epf || !await fs.stat(epf).then(stat => stat.isFile(), () => false)) { return; }
        const directory = path.dirname(epf);
        const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
        const features = entries.find(entry => entry.isDirectory() && entry.name.toLowerCase() === 'features');
        return features ? portableSettingPath(root, path.join(directory, features.name), 'relative', 'folder') : undefined;
    }
    private async downloadVanessa(request: KotWorkspaceRequest): Promise<{ path: string; version: string } | undefined> {
        this.assertTrusted();
        const folder = this.folder(request.folder);
        if (this.vanessaDownload) { throw new Error(this.t('A Vanessa download is already in progress.')); }
        const job = { id: request.id, controller: new AbortController() }; this.vanessaDownload = job;
        const pickerCancellation = new vscode.CancellationTokenSource();
        const cancelPicker = () => pickerCancellation.cancel();
        job.controller.signal.addEventListener('abort', cancelPicker, { once: true });
        let lastProgress = 0;
        const showProgress = (label: string, completed?: number, total?: number) => {
            if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some(item => item.uri.toString() === folder.uri.toString())) { job.controller.abort(); }
            job.controller.signal.throwIfAborted();
            if (this.vanessaDownload === job) { void this.panel?.webview.postMessage({ type: 'vanessaDownloadProgress', id: request.id,
                folder: folder.uri.toString(), label, completed, total }); }
        };
        try {
            const { listVanessaReleasePage, installVanessaRelease } = await import('./vanessaReleaseDownload.js');
            return await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true,
                title: this.t('Download Vanessa Automation') }, async (progress, cancellation) => {
                const cancelled = cancellation.onCancellationRequested(() => job.controller.abort());
                if (cancellation.isCancellationRequested) { job.controller.abort(); }
                try {
                    const releases: Awaited<ReturnType<typeof listVanessaReleasePage>>['releases'] = [];
                    for (let page = 1; page <= 20; page++) {
                        const loading = this.t('Loading official Vanessa releases…'); showProgress(loading); progress.report({ message: loading });
                        const loaded = await listVanessaReleasePage(page, job.controller.signal); releases.push(...loaded.releases);
                        if (!releases.length && !loaded.more) { throw new Error(this.t('No full Vanessa distributions were found in the official releases.')); }
                        const chosen = await kotUi.showQuickPick([
                            ...releases.map(release => ({ label: release.version, description: `${(release.size / 1024 / 1024).toFixed(1)} MB`, release })),
                            ...(loaded.more ? [{ label: this.t('Load older releases…'), release: undefined }] : [])
                        ], { title: this.t('Choose a Vanessa Automation version'), placeHolder: this.t('Full distributions from Pr-Mex/vanessa-automation'), ignoreFocusOut: true }, pickerCancellation.token);
                        if (!chosen) { return; }
                        if (!chosen.release) { continue; }
                        job.controller.signal.throwIfAborted();
                        const projectRoot = await fs.realpath(folder.uri.fsPath);
                        let destinationFolder: string | undefined;
                        if (request.action === 'settings') {
                            const selected = await kotUi.showOpenDialog({ title: this.t('Choose a folder for Vanessa Automation.'),
                                canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vscode.Uri.file(projectRoot) });
                            if (selected?.[0]?.scheme !== 'file') { return; }
                            destinationFolder = selected[0].fsPath;
                            showProgress(this.t('Downloading Vanessa Automation…'));
                        }
                        const epf = await installVanessaRelease(projectRoot, chosen.release, { signal: job.controller.signal, progress: value => {
                            const now = Date.now();
                            if (value.phase === 'download' && now - lastProgress < 150 && value.completed !== value.total) { return; }
                            lastProgress = now;
                            const label = this.t(value.phase === 'download' ? 'Downloading Vanessa Automation…' : value.phase === 'extract' ? 'Extracting the Vanessa distribution…'
                                : value.phase === 'license' ? 'Saving the Vanessa license…' : 'Verifying the Vanessa download…');
                            showProgress(label, value.completed, value.total);
                            progress.report({ message: value.total ? `${label} ${Math.floor((value.completed ?? 0) / value.total * 100)}%` : label });
                        }, destinationFolder });
                        return { path: portableSettingPath(projectRoot, epf, 'relative', request.action === 'settings' ? request.scope ?? 'folder' : 'folder'), version: chosen.release.version };
                    }
                } finally { cancelled.dispose(); }
            });
        } catch (error) {
            if (job.controller.signal.aborted) { return; }
            throw new Error(`${this.t('Could not download Vanessa. You can select an existing distribution with Browse.')} ${this.t(error instanceof Error ? error.message : String(error))}`);
        } finally {
            job.controller.signal.removeEventListener('abort', cancelPicker); pickerCancellation.dispose();
            if (this.vanessaDownload === job) { this.vanessaDownload = undefined; }
        }
    }
    private setupDraft(value: unknown): SetupDraft {
        if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid setup draft'); }
        const draft = value as SetupDraft;
        if (draft.transition !== undefined && typeof draft.transition !== 'boolean' || !['new', 'sppr', 'vanessa', 'legacy'].includes(draft.route) || !['sppr', 'vanessa'].includes(draft.mode) || !['en', 'ru'].includes(draft.language) || !['native', 'legacy'].includes(draft.format) || typeof draft.run !== 'boolean') { throw new Error('Invalid setup draft'); }
        for (const key of ['sources', 'libraries', 'platform', 'vanessa', 'compiler', 'profileId'] as const) { if (typeof draft[key] !== 'string' || draft[key].length > 4096 || draft[key].includes('\0')) { throw new Error('Invalid setup path'); } }
        if (draft.catalogMode !== undefined && !['online', 'offline'].includes(draft.catalogMode)) { throw new Error('Invalid catalog mode'); }
        if (draft.skipRuntimeCheck !== undefined && typeof draft.skipRuntimeCheck !== 'boolean') { throw new Error('Invalid runtime check option'); }
        if (draft.mxlOpeningMode !== undefined && !['fileWorkshop', 'platform'].includes(draft.mxlOpeningMode)) { throw new Error('Invalid MXL opening mode'); }
        if (draft.fileWorkshop !== undefined && (typeof draft.fileWorkshop !== 'string' || draft.fileWorkshop.length > 4096 || draft.fileWorkshop.includes('\0'))) { throw new Error('Invalid setup path'); }
        return { ...draft, catalogMode: draft.catalogMode ?? workspaceSettings.getConfiguration('kotTestToolkit', this.folder().uri).get<'online' | 'offline'>('steps.catalogMode', 'online') };
    }
    private async checkRuntime(draft: SetupDraft, identity: string): Promise<unknown> {
        const root = this.folder(identity).uri.fsPath;
        const platforms = getConfiguredOneCPlatforms();
        if (!platforms.length && process.platform === 'win32') { platforms.push(...await detectInstalledOneCPlatforms()); }
        const checks: Array<{ label: string; ok: boolean; message: string }> = [];
        checks.push({ label: this.t('Local execution'), ok: process.platform === 'win32', message: this.t(process.platform === 'win32' ? 'Windows is available.' : 'Local 1C execution currently requires Windows. You can continue with the editor.') });
        for (const [label, file, ext] of [['1C platform', draft.platform || platforms[0]?.clientExePath || '', '.exe'], ['Vanessa Automation', draft.vanessa, '.epf'], ...(draft.mode === 'sppr' ? [['SPPR compiler', draft.compiler, '.epf']] : [])]) {
            const full = path.resolve(root, file);
            const ok = !!file && path.extname(full).toLowerCase() === ext && await fs.stat(full).then(stat => stat.isFile(), () => false);
            checks.push({ label: this.t(label), ok, message: ok ? full : this.t('Select an existing file.') });
        }
        const changelog = path.join(path.dirname(path.resolve(root, draft.vanessa)), 'docs/Changelog.md');
        const version = extractVanessaVersionFromChangelog(await fs.readFile(changelog, 'utf8').catch(() => ''));
        return { checks, platforms, version };
    }
    private async reviewSetup(draft: SetupDraft, identity: string): Promise<unknown> {
        this.assertTrusted(); this.cancelled = false;
        const folder = this.folder(identity); const root = folder.uri.fsPath;
        if (!draft.sources.trim()) { throw new Error(this.t('Choose the scenario folder.')); }
        portableSettingPath(root, path.resolve(root, draft.sources), 'project', 'folder');
        assertPrimarySetupFolder(identity, vscode.workspace.workspaceFolders?.[0]?.uri.toString());
        if (draft.mode === 'sppr' && draft.compiler) { portableSettingPath(root, path.resolve(root, draft.compiler), 'project', 'folder'); }
        const inspection = await inspectSetupProject(root, { cancelled: () => this.cancelled });
        if (inspection.truncated) { throw new Error(this.t('Project inspection reached its limit. Choose a smaller project folder before applying setup.')); }
        if (draft.route === 'new' && (inspection.sppr.length || inspection.features.length || inspection.processes.length)) { throw new Error(this.t('This folder already has tests. Choose an existing-project route.')); }
        if (draft.route !== 'new' && draft.profileId === 'new') { validateSetupSourceRoot(inspection, draft.mode, draft.sources); }
        if (draft.run && !draft.skipRuntimeCheck) {
            const runtime = await this.checkRuntime(draft, identity) as { checks: Array<{ ok: boolean }> };
            if (!draft.platform) { draft.platform = (runtime as unknown as { platforms: Array<{ clientExePath: string }> }).platforms[0]?.clientExePath ?? ''; }
            if (runtime.checks.some(check => !check.ok)) { throw new Error(this.t('Complete the environment checks or continue with the editor.')); }
        }
        const format = projectFormat(root);
        if (format.kind === 'invalid') { throw new Error(format.error); }
        if (draft.route !== 'new' && format.kind !== 'v3' && draft.transition !== true) { draft.format = 'legacy'; }
        const files = draft.route === 'new' ? planNewProject(draft.mode, draft.language, draft.format).map(file => ({ ...file, path: file.path.startsWith('tests/') ? path.posix.join(draft.sources.replace(/\\/gu, '/'), file.path.slice(6)) : file.path })) : [];
        const changes: SettingsChange[] = [];
        const stage = (key: string, value: unknown, scope: SettingsScope) => {
            const row = this.session!.snapshot(identity, scope).find(row => row.key === key)!; changes.push({ key, value, scope, folder: identity, token: row.token });
        };
        const target = (key: string): SettingsScope => !vscode.workspace.workspaceFile && vscode.workspace.workspaceFolders?.length === 1 || this.model!.settings.find(item => item.key === key)?.configScope === 'resource' ? 'folder' : 'workspace';
        stage('kotTestToolkit.editor.newScenarioLanguage', draft.language, target('kotTestToolkit.editor.newScenarioLanguage'));
        stage('kotTestToolkit.project.spprEnabled', draft.mode === 'sppr' || inspection.sppr.length > 0 || inspection.processes.length > 0, 'folder');
        if (draft.mode === 'sppr') { stage('kotTestToolkit.newScenarioDefaults.format', draft.format, target('kotTestToolkit.newScenarioDefaults.format')); }
        else if (draft.profileId === 'new') { stage('kotTestToolkit.paths.featureSourceDirectory', draft.sources, 'folder'); }
        if (draft.profileId === 'new' && draft.libraries.trim()) {
            stage('kotTestToolkit.runVanessa.libraryDirectories', draft.libraries.split('|').map(value => value.trim()).filter(Boolean), 'folder');
        }
        if (draft.run || draft.catalogMode === 'offline' || draft.vanessa.trim()) {
            stage('kotTestToolkit.runVanessa.vanessaEpfPath', draft.vanessa, target('kotTestToolkit.runVanessa.vanessaEpfPath'));
            if (draft.run && draft.mode === 'sppr') { stage('kotTestToolkit.paths.buildScenarioBddEpf', draft.compiler, target('kotTestToolkit.paths.buildScenarioBddEpf')); }
        }
        stage('kotTestToolkit.steps.catalogMode', draft.catalogMode ?? 'online', target('kotTestToolkit.steps.catalogMode'));
        if (draft.mxlOpeningMode !== undefined) { stage('kotTestToolkit.files.mxlOpeningMode', draft.mxlOpeningMode, target('kotTestToolkit.files.mxlOpeningMode')); }
        if (draft.mxlOpeningMode === 'fileWorkshop' && draft.fileWorkshop?.trim()) { stage('kotTestToolkit.paths.fileWorkshopExe', draft.fileWorkshop.trim(), 'user'); }
        const manager = YamlParametersManager.getInstance(this.context); const profile = await manager.loadActiveProfileSnapshot();
        this.review = { id: randomUUID(), folder: identity, draft, projectFormat: format, inspection, files, settings: changes, profileToken: fingerprint(profile), filesApplied: false, profileApplied: false, settingsApplied: false, platformsToken: fingerprint(getConfiguredOneCPlatforms()), platformApplied: false };
        return { id: this.review.id, files: files.map(file => file.path), settings: [...changes.map(change => ({ key: change.key, value: change.value, scope: change.scope })), ...(draft.run && draft.platform.trim() ? [{ key: 'kotTestToolkit.platforms.catalog', value: draft.platform, scope: 'workspace' }] : [])],
            migrate: draft.transition === true ? inspection.metadata : [], migrateLegacy: format.kind !== 'v3' && (draft.route === 'new' || draft.transition === true), transition: format.kind !== 'v3' && (draft.route === 'new' || draft.transition === true), profile: draft.profileId === 'new' ? this.t('Create a separate profile; existing profiles remain unchanged.') : this.t('Use the selected existing profile without editing it.'), run: draft.run, skipRuntimeCheck: draft.skipRuntimeCheck === true };
    }
    private async applySetup(id: string, requestId: string): Promise<unknown> {
        this.assertTrusted(); const review = this.review;
        if (!review || review.id !== id || this.applying) { throw new Error(this.t('Review the setup changes again.')); }
        const folder = this.folder(review.folder); const root = folder.uri.fsPath;
        this.applying = true;
        try {
            return await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: this.t('Applying project setup…') }, async progress => {
                let lastLabel = ''; let lastTime = 0;
                const report = (value: ProjectFileProgress) => {
                    const now = Date.now(); const changedStage = value.label !== lastLabel;
                    if (!changedStage && value.completed !== value.total && now - lastTime < 150) { return; }
                    lastTime = now;
                    if (changedStage) { console.info(`[KOT setup] ${value.label}`); lastLabel = value.label; }
                    const label = this.t(value.label);
                    progress.report({ message: label + (value.total ? ` ${value.completed ?? 0} / ${value.total}` : '') });
                    void this.panel?.webview.postMessage({ type: 'setupProgress', id: requestId, ...value, label });
                };
                report({ label: 'Checking the reviewed project setup…' });
                if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' && inRoot(root, document.uri.fsPath) && /\.(?:ya?ml|feature)$/iu.test(document.fileName))) { throw new Error(this.t('Save the modified scenario and metadata files before applying setup.')); }
                const manager = YamlParametersManager.getInstance(this.context);
                if (!review.profileApplied && fingerprint(await manager.loadActiveProfileSnapshot()) !== review.profileToken) { throw new Error(this.t('The active profile changed. Review setup again.')); }
                if (!review.filesApplied && (await inspectSetupProject(root)).token !== review.inspection.token) { throw new Error(this.t('The project changed. Review setup again.')); }
                report({ label: 'Creating project files…' });
                if (!review.filesApplied) { await applySetupFiles(root, review.files); review.filesApplied = true; }
                report({ label: 'Saving VS Code settings…' });
                if (!review.settingsApplied) {
                    try { await this.session!.apply(review.settings); review.settingsApplied = true; }
                    catch (error) { if (error instanceof SettingsApplyError) { review.settings = review.settings.filter(change => !error.applied.includes(`${change.folder}:${change.scope}:${change.key}`)); } throw error; }
                }
                if (!review.profileApplied) {
                    report({ label: 'Preparing the project parameter profile…' });
                    if (review.draft.profileId === 'new') {
                        const current = review.draft.route === 'new' ? manager.getDefaultParameters() : [...(await manager.loadActiveProfileSnapshot()).buildParameters];
                        await manager.createSetupProfile(`KOT · ${folder.name}`, setupProfileParameters(current, root, review.draft.sources, ''));
                    } else { await manager.setActiveProfile(review.draft.profileId); }
                    review.profileApplied = true;
                }
                if (review.draft.run && review.draft.platform?.trim() && !review.platformApplied) {
                    report({ label: 'Saving the 1C platform…' });
                    const platforms = getConfiguredOneCPlatforms();
                    if (fingerprint(platforms) !== review.platformsToken) { throw new Error(this.t('The platform catalog changed. Review setup again.')); }
                    await saveConfiguredOneCPlatforms([{ name: path.basename(path.dirname(path.dirname(review.draft.platform))), clientExePath: review.draft.platform },
                        ...platforms.filter(platform => platform.clientExePath.toLowerCase() !== review.draft.platform.toLowerCase())]);
                    review.platformApplied = true;
                }
                const scan = async () => {
                    completeProjectSetup(root);
                    await (await import('./workspaceScanner.js')).scanWorkspaceForScenarioCatalog(folder.uri, undefined, report);
                };
                const expectedFormat=review.projectFormat??projectFormat(root);
                if (review.draft.route === 'new' || review.draft.transition === true) {
                    const release=preserveSourceDuringProjectTransition(root);
                    try { await transitionProjectFormat3(root,expectedFormat,scan); }
                    catch(error){deferProjectSetup(root);throw error;} finally{release();}
                } else {
                    const currentFormat=projectFormat(root);
                    if(currentFormat.kind!==expectedFormat.kind||currentFormat.token!==expectedFormat.token){throw new Error(this.t('The project format changed. Review setup again.'));}
                    await scan();
                }
                report({ label: 'Refreshing the Test Manager and libraries…' });
                await vscode.commands.executeCommand('kotTestToolkit.refreshPhaseSwitcher');
                report({ label: 'Finishing project setup…' });
                const profile = await manager.loadActiveProfileSnapshot();
                const compilationIssues = review.draft.mode === 'sppr' ? manager.validateCompilerBuildParameters(profile.buildParameters) : [];
                const readiness = { complete: true, executionReady: false, executionError: '', compilationIssues, editorReady: true };
                await this.context.workspaceState.update(progressKey(review.folder), { complete: true, step: 6, draft: review.draft, readiness });
                return readiness;
            });
        } finally { this.applying = false; }
    }
    private async retryExecution(identity: string): Promise<{ executionReady: boolean }> {
        this.assertTrusted(); assertPrimarySetupFolder(identity, vscode.workspace.workspaceFolders?.[0]?.uri.toString());
        const progress = this.context.workspaceState.get<{ complete?: boolean; readiness?: object }>(progressKey(identity));
        if (!progress?.complete) { throw new Error(this.t('Review the setup changes again.')); }
        if (this.preparingExecution) { throw new Error(this.t('Vanessa preparation is already in progress.')); }
        this.preparingExecution = true;
        try { return await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: this.t('Preparing Vanessa…') }, async () => {
            try {
                const executionReady = await this.prepareExecution?.() ?? false;
                await this.context.workspaceState.update(progressKey(identity), { ...progress, readiness: { ...progress.readiness, executionReady, executionError: '' } });
                return { executionReady };
            } catch (error) {
                await this.context.workspaceState.update(progressKey(identity), { ...progress, readiness: { ...progress.readiness, executionReady: false, executionError: error instanceof Error ? error.message : String(error) } });
                throw error;
            }
        }); } finally { this.preparingExecution = false; }
    }
    private async openExample(identity: string): Promise<void> {
        const folder = this.folder(identity); const inspection = await inspectSetupProject(folder.uri.fsPath);
        const progress = this.context.workspaceState.get<{ draft?: SetupDraft }>(progressKey(identity));
        const file = selectSetupExample(inspection, progress?.draft?.mode ?? 'vanessa');
        if (!file) { await vscode.commands.executeCommand('kotTestToolkit.createFeature'); return; }
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(folder.uri.fsPath, file))));
    }
    private async openWorkshop(): Promise<void> {
        const parent = await kotUi.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: this.t('Choose a parent folder for the workshop') });
        if (!parent?.[0]) { return; }
        const target = path.join(parent[0].fsPath, 'KOT-workshop');
        if (await fs.lstat(target).then(() => true, () => false)) { throw new Error(this.t('The workshop folder already exists. Choose another parent folder.')); }
        await fs.cp(path.join(this.context.extensionPath, 'examples/kot-workshop'), target, { recursive: true, force: false, errorOnExist: true });
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), true);
    }
    static initialize(context: vscode.ExtensionContext): void {
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            if (folder.uri.scheme === 'file' && projectFormat(folder.uri.fsPath).kind !== 'v3' && !context.workspaceState.get<{ complete?: boolean }>(progressKey(folder.uri.toString()))?.complete) { deferProjectSetup(folder.uri.fsPath); }
        }
    }
    async offerWelcome(): Promise<void> {
        const folder = vscode.workspace.workspaceFolders?.find(folder => folder.uri.scheme === 'file');
        if (!folder || this.context.globalState.get('kot.setup.hideWelcome', false)) { return; }
        const key = `kot.setup.offered:${folder.uri.toString()}`;
        if (this.context.workspaceState.get(key, false)) { return; }
        await this.context.workspaceState.update(key, true);
        const override = workspaceSettings.getConfiguration('kotTestToolkit.localization').get<string>('languageOverride', 'System');
        const russian = override === 'Русский' || override === 'System' && vscode.env.language.startsWith('ru');
        const start = russian ? 'Настроить KOT' : 'Set up KOT'; const hide = russian ? 'Больше не предлагать' : 'Do not offer again';
        const answer = await kotUi.showInformationMessage(russian ? 'KOT: подготовим проект и покажем, где находятся основные инструменты?' : 'KOT: set up this project and find your way around the tools?', start, hide);
        if (answer === start) { await this.open('setup'); } else if (answer === hide) { await this.context.globalState.update('kot.setup.hideWelcome', true); }
    }
}
