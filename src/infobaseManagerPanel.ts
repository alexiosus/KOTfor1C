import { kotWorkspace, kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import { launcherAvailable, infobaseModeSetting, launcherEnabled } from './infobaseMode';
import { createHash } from 'node:crypto';
import {
    addInfobaseToLauncherInteractive,
    clearPreviousInfobaseData,
    INFOBASE_MANAGER_MANUAL_ORDER_KEY,
    importLauncherRows,
    unpinLauncherRows,
    restoreExcludedInfobases,
    runInfobaseBatch,
    configureInfobaseStartupParametersInteractive,
    copyInfobaseInteractive,
    createOrAddInfobaseInteractive,
    exportInfobaseConfigurationToCfInteractive,
    editInfobaseInteractive,
    exportInfobaseToDtInteractive,
    ManagedInfobaseRecord,
    openInfobaseInDesigner,
    openInfobaseInEnterprise,
    recreateInfobaseInteractive,
    removeInfobasesFromKot,
    removeInfobaseFromLauncherInteractive,
    restoreInfobaseFromDtInteractive,
    revealInfobaseInOs,
    setManagedInfobaseHidden,
    setManagedInfobasePreferredPlatformClientExePath,
    showInfobaseLogsInteractive,
    updateInfobaseConfigurationInteractive
} from './infobaseManager';
import type { ManagedInfobaseService } from './managedInfobaseService';
import { VanessaInfobaseClientError, type VanessaInfobaseClients, type VanessaInfobaseClientsView } from './vanessaInfobaseClients';
import { formatVanessaClientError } from './vanessaControlClients';
import { managedInfobaseRuntimeTracker } from './infobaseRuntimeTracker';
import { getTranslator } from './localization';
import { normalizeInfobaseConnectionIdentity } from './oneCInfobaseConnection';
import { type ConfiguredOneCPlatform, ensureOneCPlatformsCatalogInitialized } from './oneCPlatform';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

type InfobaseManagerSortMode = 'alphabetical' | 'lastOpened' | 'manual';

const INFOBASE_MANAGER_SORT_MODE_KEY = 'infobaseManager.sortMode';
const INFOBASE_MANAGER_SHOW_HIDDEN_KEY = 'infobaseManager.showHidden';
const TEST_CLIENT_ORDER_KEY = 'infobaseManager.testClientOrder';

interface InfobaseManagerWebviewState {
    launcherAvailable: boolean;
    registrationKnown: boolean;
    vanessaClients: VanessaInfobaseClientsView | null;
    clientFocusRequest: number;
    testClientOrder: readonly string[];
    infobases: Array<ManagedInfobaseRecord & { personal: boolean; running: boolean; operation: string | null; runtimeModes: string[]; runtimeClients: string[];
        clientView?: VanessaInfobaseClientsView }>;
    platforms: ConfiguredOneCPlatform[];
    selectedInfobasePath: string | null;
    pendingAction: string | null;
    lastError: string | null;
    sortMode: InfobaseManagerSortMode;
    showHidden: boolean;
}

export interface InfobaseManagerClientBinding {
    service: VanessaInfobaseClients;
    handle(infobase: string, message: unknown): Promise<boolean>;
}

interface InfobaseManagerWebviewMessage {
    command?: string;
    operation?: string;
    ids?: string[];
    infobasePath?: string;
    platformClientExePath?: string | null;
    sortMode?: string;
    showHidden?: boolean;
    movedInfobasePath?: string;
    targetInfobasePath?: string;
    dropPlacement?: string;
    testClientOrder?: unknown;
}

function getNonce(): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let index = 0; index < 32; index += 1) {
        result += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
    }
    return result;
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export class InfobaseManagerPanel implements vscode.Disposable {
    async apiPreferences(input?: { expectedRevision: string; sortMode?: InfobaseManagerSortMode; showHidden?: boolean; manualIds?: string[] }): Promise<unknown> {
        const personal = [...(await this.managedInfobaseService.refresh('agent')).infobases];
        const ids = new Map(personal.map(base => [this.normalizePathForCompare(base.infobasePath), base.id]));
        const values = { sortMode: this.getSortMode(), showHidden: this.getShowHidden(), manualIds: this.buildReconciledManualOrder(personal).map(key => ids.get(key)!) };
        const revision = createHash('sha256').update(JSON.stringify(values)).digest('hex');
        if (!input) { return { revision, ...values }; }
        if (input.expectedRevision !== revision) { throw new Error('Infobase preferences changed. Read preferences again.'); }
        if (input.sortMode !== undefined && !['alphabetical', 'lastOpened', 'manual'].includes(input.sortMode)) { throw new Error('Invalid infobase sort mode.'); }
        if (input.manualIds && (input.manualIds.length !== ids.size || new Set(input.manualIds).size !== ids.size || input.manualIds.some(id => !values.manualIds.includes(id)))) { throw new Error('The manual order must contain every current infobase ID once.'); }
        if (input.showHidden !== undefined) { await this.setShowHidden(input.showHidden); }
        if (input.sortMode) { await this.setSortMode(input.sortMode, personal); }
        if (input.manualIds) {
            const paths = new Map(personal.map(base => [base.id, base.infobasePath]));
            await this.setStoredManualOrder(input.manualIds.map(id => paths.get(id)!));
        }
        return this.apiPreferences();
    }
    public static readonly panelType = 'kotTestToolkit.infobaseManagerPanel';

    private refreshGeneration = 0;
    private requestingRefresh = false;
    private panel: vscode.WebviewPanel | null = null;
    private readonly disposables: vscode.Disposable[] = [];
    private panelDisposables: vscode.Disposable[] = [];
    private infobases: ManagedInfobaseRecord[] = [];
    private platforms: ConfiguredOneCPlatform[] = [];
    private selectedInfobasePath: string | null = null;
    private pendingAction: string | null = null;
    private pendingInfobasePath: string | null = null;
    private lastError: string | null = null;
    private clientPoll: ReturnType<typeof setInterval> | undefined;
    private clientFocusRequest = 0;
    private clientTranslate = (message: string) => message;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly managedInfobaseService: ManagedInfobaseService,
        private readonly clients?: InfobaseManagerClientBinding
    ) {
        this.disposables.push(
            managedInfobaseRuntimeTracker.onDidChange(() => { void this.postState(); }),
            workspaceSettings.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(infobaseModeSetting)) {
                    this.resetList();
                    if (this.panel) { void this.refreshState(); }
                }
                if (event.affectsConfiguration('kotTestToolkit.platforms.catalog')) {
                    void this.refreshState();
                }
            }),
            this.managedInfobaseService.onDidInvalidate(() => {
                if (this.panel && !this.requestingRefresh) {
                    void this.refreshState();
                }
            })
        );
        if (clients) { this.disposables.push(clients.service.onDidChange(() => { void this.postState(); })); }
    }

    public dispose(): void {
        this.stopClientPoll();
        this.panelDisposables.forEach(disposable => disposable.dispose());
        this.disposables.forEach(disposable => disposable.dispose());
        this.panel?.dispose();
        this.panel = null;
    }

    public async open(preferredInfobasePath?: string | null, focusClients = false): Promise<void> {
        const t = await getTranslator(this.context.extensionUri);
        this.clientTranslate = t;
        if (focusClients) { this.clientFocusRequest++; }
        if (preferredInfobasePath?.trim()) {
            this.selectedInfobasePath = preferredInfobasePath.trim();
        }

        if (this.panel) {
            this.panel.title = t('KOT Infobase Manager');
            this.panel.reveal(vscode.ViewColumn.One);
            await this.refreshState();
            return;
        }

        this.panel = vscode.window.createWebviewPanel(
            InfobaseManagerPanel.panelType,
            t('KOT Infobase Manager'),
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this.context.extensionUri, 'media')
                ]
            }
        );

        this.panel.webview.html = await this.getWebviewHtml(this.panel.webview);
        const receivingPanel = this.panel;
        this.panelDisposables = [
            this.panel.onDidDispose(() => {
                this.stopClientPoll();
                this.resetList();
                this.panelDisposables.forEach(disposable => disposable.dispose());
                this.panelDisposables = [];
                this.panel = null;
            }),
            this.panel.onDidChangeViewState(() => this.updateClientPoll()),
            this.panel.webview.onDidReceiveMessage(message => {
                void this.handleMessage(message as InfobaseManagerWebviewMessage, receivingPanel);
            })
        ];

        await this.refreshState();
        this.updateClientPoll();
    }

    private resetList(): void {
        this.refreshGeneration++;
        this.infobases = [];
        this.selectedInfobasePath = null;
        this.lastError = null;
    }

    private stopClientPoll(): void { clearInterval(this.clientPoll); this.clientPoll = undefined; }

    private updateClientPoll(): void {
        this.stopClientPoll();
        if (!this.panel?.visible || !this.clients) { return; }
        void this.clients.service.refresh();
        this.clientPoll = setInterval(() => { void this.clients?.service.refresh(); }, 5000);
    }

    private async refreshState(forceInfobaseRefresh = false): Promise<void> {
        const generation = ++this.refreshGeneration;
        // refresh() synchronously invalidates all subscribers, including this panel.
        this.requestingRefresh = forceInfobaseRefresh;
        const pending = forceInfobaseRefresh ? this.managedInfobaseService.refresh('ui') : this.managedInfobaseService.ensureReady('ui');
        this.requestingRefresh = false;
        const [snapshot, platforms] = await Promise.all([pending, ensureOneCPlatformsCatalogInitialized()]);
        if (generation !== this.refreshGeneration) { return; }
        const sorted = await this.sortInfobasesForDisplay([...snapshot.infobases]);
        if (generation !== this.refreshGeneration) { return; }
        this.infobases = sorted;
        this.platforms = platforms;
        const visibleInfobases = this.getVisibleInfobases();
        if (this.selectedInfobasePath) {
            const selectedKey = this.normalizePathForCompare(this.selectedInfobasePath);
            const hasSelected = visibleInfobases.some(infobase => this.normalizePathForCompare(infobase.infobasePath) === selectedKey);
            if (!hasSelected) {
                this.selectedInfobasePath = null;
            }
        }

        if (!this.selectedInfobasePath && visibleInfobases.length > 0) {
            this.selectedInfobasePath = visibleInfobases[0].infobasePath;
        }

        await this.postState();
    }

    private async postState(): Promise<void> {
        if (!this.panel) {
            return;
        }

        await this.panel.webview.postMessage({
            command: 'renderState',
            state: this.buildState()
        });
    }

    private buildState(): InfobaseManagerWebviewState {
        const running = managedInfobaseRuntimeTracker.runningIdentities();
        const clients = this.selectedInfobasePath && this.clients ? this.clients.service.stateFor(this.selectedInfobasePath) : null;
        return {
            launcherAvailable: launcherAvailable(),
            registrationKnown: launcherEnabled(),
            vanessaClients: clients ? { ...clients, error: clients.error ? formatVanessaClientError({ message: clients.error, details: clients.errorDetails }, this.clientTranslate) : null } : null,
            testClientOrder: this.context.workspaceState.get<string[]>(TEST_CLIENT_ORDER_KEY, []),
            clientFocusRequest: this.clientFocusRequest,
            infobases: this.infobases.map(infobase => {
                const view = this.clients?.service.stateFor(infobase.infobasePath);
                return { ...infobase, personal: infobase.sources.includes('manual') || infobase.sources.includes('imported'),
                    runtimeModes: [...(managedInfobaseRuntimeTracker.runningModes?.(infobase.infobasePath) ?? []), ...(view?.runtimeClients?.length ? ['vanessa'] : [])],
                    runtimeClients: view?.runtimeClients?.map(row => row.name) ?? [],
                    clientView: view ? { ...view, error: view.error ? formatVanessaClientError({ message: view.error, details: view.errorDetails }, this.clientTranslate) : null } : undefined,
                    running: running.has(this.normalizePathForCompare(infobase.infobasePath)),
                    operation: this.pendingInfobasePath && this.normalizePathForCompare(this.pendingInfobasePath) === this.normalizePathForCompare(infobase.infobasePath) ? this.pendingAction : null };
            }),
            platforms: this.platforms,
            selectedInfobasePath: this.selectedInfobasePath,
            pendingAction: this.pendingAction,
            lastError: this.lastError,
            sortMode: this.getSortMode(),
            showHidden: this.getShowHidden()
        };
    }

    private getSortMode(): InfobaseManagerSortMode {
        const storedValue = this.context.workspaceState.get<string>(INFOBASE_MANAGER_SORT_MODE_KEY);
        return storedValue === 'alphabetical' || storedValue === 'lastOpened' || storedValue === 'manual'
            ? storedValue
            : 'lastOpened';
    }

    private getShowHidden(): boolean {
        return Boolean(this.context.workspaceState.get<boolean>(INFOBASE_MANAGER_SHOW_HIDDEN_KEY, false));
    }

    private async setShowHidden(showHidden: boolean): Promise<void> {
        await this.context.workspaceState.update(INFOBASE_MANAGER_SHOW_HIDDEN_KEY, showHidden);
    }

    private getVisibleInfobases(): ManagedInfobaseRecord[] {
        if (this.getShowHidden()) {
            return this.infobases;
        }

        return this.infobases.filter(record => !record.hidden);
    }

    private async setSortMode(sortMode: InfobaseManagerSortMode, records = this.infobases): Promise<void> {
        if (sortMode === 'manual') {
            await this.setStoredManualOrder(this.buildReconciledManualOrder(records));
        }

        await this.context.workspaceState.update(INFOBASE_MANAGER_SORT_MODE_KEY, sortMode);
    }

    private getStoredManualOrder(): string[] {
        const storedValue = this.context.workspaceState.get<unknown>(INFOBASE_MANAGER_MANUAL_ORDER_KEY);
        if (!Array.isArray(storedValue)) {
            return [];
        }

        return storedValue
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map(entry => this.normalizePathForCompare(entry));
    }

    private async setStoredManualOrder(paths: string[]): Promise<void> {
        const normalizedPaths = paths.map(item => this.normalizePathForCompare(item));
        await this.context.workspaceState.update(INFOBASE_MANAGER_MANUAL_ORDER_KEY, normalizedPaths);
    }

    private buildReconciledManualOrder(records: ManagedInfobaseRecord[]): string[] {
        const knownPaths = records.map(record => this.normalizePathForCompare(record.infobasePath));
        const knownPathSet = new Set(knownPaths);
        const storedPaths = this.getStoredManualOrder().filter(pathValue => knownPathSet.has(pathValue));
        const storedSet = new Set(storedPaths);
        const missingPaths = knownPaths.filter(pathValue => !storedSet.has(pathValue));
        return [...storedPaths, ...missingPaths];
    }

    private async sortInfobasesForDisplay(records: ManagedInfobaseRecord[]): Promise<ManagedInfobaseRecord[]> {
        const sortMode = this.getSortMode();
        if (sortMode === 'manual') {
            const manualOrder = this.buildReconciledManualOrder(records);
            const rankByPath = new Map<string, number>();
            manualOrder.forEach((item, index) => rankByPath.set(item, index));
            return records.slice().sort((left, right) => {
                const leftRank = rankByPath.get(this.normalizePathForCompare(left.infobasePath)) ?? Number.MAX_SAFE_INTEGER;
                const rightRank = rankByPath.get(this.normalizePathForCompare(right.infobasePath)) ?? Number.MAX_SAFE_INTEGER;
                if (leftRank !== rightRank) {
                    return leftRank - rightRank;
                }

                return left.displayName.localeCompare(right.displayName, undefined, { sensitivity: 'base' });
            });
        }

        if (sortMode === 'alphabetical') {
            return records.slice().sort((left, right) => {
                const byName = left.displayName.localeCompare(right.displayName, undefined, { sensitivity: 'base' });
                if (byName !== 0) {
                    return byName;
                }

                return left.infobasePath.localeCompare(right.infobasePath, undefined, { sensitivity: 'base' });
            });
        }

        return records.slice().sort((left, right) => {
            const leftTimestamp = left.lastLaunchAt ? Date.parse(left.lastLaunchAt) : 0;
            const rightTimestamp = right.lastLaunchAt ? Date.parse(right.lastLaunchAt) : 0;
            if (leftTimestamp !== rightTimestamp) {
                return rightTimestamp - leftTimestamp;
            }

            const byName = left.displayName.localeCompare(right.displayName, undefined, { sensitivity: 'base' });
            if (byName !== 0) {
                return byName;
            }

            return left.infobasePath.localeCompare(right.infobasePath, undefined, { sensitivity: 'base' });
        });
    }

    private async reorderManualInfobases(
        movedInfobasePath?: string,
        targetInfobasePath?: string,
        dropPlacement?: string
    ): Promise<void> {
        const movedKey = movedInfobasePath ? this.normalizePathForCompare(movedInfobasePath) : '';
        const targetKey = targetInfobasePath ? this.normalizePathForCompare(targetInfobasePath) : '';
        if (!movedKey || !targetKey || movedKey === targetKey) {
            return;
        }

        const currentOrder = this.buildReconciledManualOrder(this.infobases);
        const movedIndex = currentOrder.indexOf(movedKey);
        const targetIndex = currentOrder.indexOf(targetKey);
        if (movedIndex < 0 || targetIndex < 0) {
            return;
        }

        currentOrder.splice(movedIndex, 1);
        const insertionIndex = currentOrder.indexOf(targetKey);
        const normalizedPlacement = dropPlacement === 'after' ? 'after' : 'before';
        currentOrder.splice(insertionIndex + (normalizedPlacement === 'after' ? 1 : 0), 0, movedKey);
        await this.setStoredManualOrder(currentOrder);
    }

    private normalizePathForCompare(value: string): string {
        const normalized = value.trim();
        if (!normalized) {
            return normalized;
        }

        return normalizeInfobaseConnectionIdentity(normalized);
    }

    private findInfobaseRecord(targetPath?: string | null): ManagedInfobaseRecord | null {
        const effectivePath = targetPath?.trim() || this.selectedInfobasePath || '';
        if (!effectivePath) {
            return null;
        }

        const normalizedTarget = this.normalizePathForCompare(effectivePath);
        return this.infobases.find(infobase =>
            this.normalizePathForCompare(infobase.infobasePath) === normalizedTarget
        ) || null;
    }

    private async executePanelAction(
        pendingActionLabel: string,
        action: () => Promise<void>,
        infobasePath: string | null = this.selectedInfobasePath
    ): Promise<void> {
        this.pendingAction = pendingActionLabel;
        this.pendingInfobasePath = infobasePath;
        this.lastError = null;
        await this.postState();

        try {
            await action();
        } catch (error: unknown) {
            const message = (await getTranslator(this.context.extensionUri))(error instanceof Error ? error.message : String(error));
            this.lastError = message;
            kotUi.showErrorMessage(message);
        } finally {
            this.pendingAction = null;
            this.pendingInfobasePath = null;
            await this.refreshState(true);
        }
    }

    private async handleMessage(message: InfobaseManagerWebviewMessage, originatingPanel = this.panel): Promise<void> {
        const t = await getTranslator(this.context.extensionUri);
        if (typeof message?.command === 'string' && message.command.startsWith('client')) {
            if (originatingPanel !== this.panel) { return; }
            let failed = false;
            try {
                const record = typeof message.infobasePath === 'string' && message.infobasePath.trim() && message.infobasePath.length <= 8192
                    ? this.findInfobaseRecord(message.infobasePath) : null;
                if (!record || !this.clients) { throw new VanessaInfobaseClientError('Select an infobase first.'); }
                this.lastError = null;
                if (message.command === 'clientEdit') {
                    const packet = message as unknown as Record<string, unknown>;
                    if (typeof packet.clientId !== 'string' || typeof packet.requestId !== 'string') { throw new VanessaInfobaseClientError('The saved client action is invalid. Refresh the list.'); }
                    const draft = await this.clients.service.editorFor(record.infobasePath, packet.clientId);
                    if (this.panel === originatingPanel) { await originatingPanel?.webview.postMessage({ command: 'clientEditor', infobasePath: record.infobasePath,
                        clientId: packet.clientId, requestId: packet.requestId, draft }); }
                } else if (message.command === 'clientConnectionSettings') {
                    await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.connectionSettings');
                } else { await this.clients.handle(record.infobasePath, message); }
            } catch (error) {
                failed = true;
                this.lastError = error instanceof VanessaInfobaseClientError ? formatVanessaClientError(error, t) : t('The saved client action could not be completed. Refresh the list.');
            } finally {
                await this.postState();
                if (message.command === 'clientSave' && this.panel === originatingPanel) {
                    const packet = message as unknown as Record<string, unknown>;
                    await this.panel?.webview.postMessage({ command: 'clientSaveResult', infobasePath: message.infobasePath,
                        requestId: packet.requestId, success: !failed });
                }
            }
            return;
        }
        if (originatingPanel !== this.panel || this.pendingAction) { return; }
        switch (message.command) {
            case 'configureLauncher':
                await vscode.commands.executeCommand('kotTestToolkit.openSettings', 'infobases');
                return;
            case 'restoreExcluded':
                await this.executePanelAction(t('Updating infobase list…'), () => restoreExcludedInfobases(this.context, t), null);
                return;
            case 'clearHistory':
                await this.executePanelAction(t('Clear history'), () => clearPreviousInfobaseData(this.context, t), null);
                return;
            case 'batch': {
                const { ids, operation } = message;
                if (originatingPanel !== this.panel || this.pendingAction || !Array.isArray(ids) || !ids.length
                    || ids.length > this.infobases.length || (operation !== 'import' && operation !== 'unpin' && operation !== 'forget' && operation !== 'unregister' && operation !== 'delete')) { return; }
                const selected = new Set(ids);
                const records = this.getVisibleInfobases().filter(record => selected.has(record.id));
                if (operation === 'import' || operation === 'unpin') {
                    if (!records.length || !launcherEnabled()) { return; }
                } else if (records.length !== selected.size) {
                    return;
                }
                if (operation === 'delete' && records.some(record => this.clients?.service.stateFor(record.infobasePath).runtimeClients?.length)) {
                    void kotUi.showWarningMessage(t('Disconnect running test clients before deleting infobases.'));
                    return;
                }
                await this.executePanelAction(t('Updating infobase list…'), async () => {
                    if (operation === 'import') {
                        const added = await importLauncherRows(this.context, records);
                        if (added > 0) {
                            void kotUi.showInformationMessage(t('Kept in manual mode: {0}.', String(added)));
                        }
                        return;
                    }
                    if (operation === 'unpin') {
                        const removed = await unpinLauncherRows(this.context, records);
                        if (removed > 0) {
                            void kotUi.showInformationMessage(t('Removed from manual mode: {0}.', String(removed)));
                        }
                        return;
                    }
                    await runInfobaseBatch(this.context, records, operation, t);
                }, null);
                if ((operation === 'import' || operation === 'unpin') && originatingPanel === this.panel) {
                    await this.panel?.webview.postMessage({ command: 'clearBatchSelection' });
                }
                return;
            }
            case 'refresh':
                await this.executePanelAction(t('Refreshing infobases...'), async () => {
                    // State refresh happens in finally.
                }, null);
                return;
            case 'manageEtalonBases':
                await vscode.commands.executeCommand('kotTestToolkit.manageEtalonBases');
                return;
            case 'select':
                this.selectedInfobasePath = message.infobasePath?.trim() || null;
                await this.postState();
                return;
            case 'create':
                await this.executePanelAction(t('Creating infobase...'), async () => {
                    const createdInfobasePath = await createOrAddInfobaseInteractive(this.context);
                    if (createdInfobasePath?.trim()) {
                        this.selectedInfobasePath = createdInfobasePath.trim();
                    }
                }, null);
                return;
            case 'setSortMode': {
                const nextSortMode = message.sortMode === 'alphabetical' || message.sortMode === 'lastOpened' || message.sortMode === 'manual'
                    ? message.sortMode
                    : null;
                if (!nextSortMode) {
                    return;
                }

                await this.setSortMode(nextSortMode);
                await this.refreshState();
                return;
            }
            case 'setShowHidden':
                await this.setShowHidden(Boolean(message.showHidden));
                await this.refreshState();
                return;
            case 'setTestClientOrder': {
                const order = message.testClientOrder;
                if (originatingPanel !== this.panel || !Array.isArray(order) || order.length > 10000 || !this.clients) { return; }
                const known = new Set(this.infobases.flatMap(base => this.clients!.service.stateFor(base.infobasePath).rows
                    .map(row => JSON.stringify([base.infobasePath, row.id]))));
                await this.context.workspaceState.update(TEST_CLIENT_ORDER_KEY, [...new Set(order.filter(id => known.has(id)))]);
                return;
            }
            case 'reorderManual':
                await this.executePanelAction(t('Updating infobase order...'), async () => {
                    await this.reorderManualInfobases(message.movedInfobasePath, message.targetInfobasePath, message.dropPlacement);
                });
                return;
            case 'setPreferredPlatform':
                await this.executePanelAction(t('Updating launch platform...'), async () => {
                    const selectedInfobase = this.findInfobaseRecord(message.infobasePath);
                    if (!selectedInfobase) {
                        throw new Error(t('Select an infobase first.'));
                    }

                    await setManagedInfobasePreferredPlatformClientExePath(
                        this.context,
                        selectedInfobase.infobasePath,
                        message.platformClientExePath || null
                    );
                });
                return;
            default:
                break;
        }

        const selectedInfobase = this.findInfobaseRecord(message.infobasePath);
        if (!selectedInfobase) {
            this.lastError = t('Select an infobase first.');
            await this.postState();
            return;
        }

        switch (message.command) {
            case 'openEnterprise':
                await this.executePanelAction(t('Opening infobase in 1C:Enterprise...'), async () => {
                    await openInfobaseInEnterprise(this.context, selectedInfobase, {
                        preferredOneCClientExePath: message.platformClientExePath || null
                    });
                });
                return;
            case 'openDesigner':
                await this.executePanelAction(t('Opening infobase in Designer...'), async () => {
                    await openInfobaseInDesigner(this.context, selectedInfobase, {
                        preferredOneCClientExePath: message.platformClientExePath || null
                    });
                });
                return;
            case 'startVanessa':
                await vscode.commands.executeCommand('kotTestToolkit.openVanessaForInfobase', selectedInfobase.infobasePath);
                return;
            case 'startFormExplorer':
                await this.executePanelAction(t('Opening Form Explorer for infobase...'), async () => {
                    await vscode.commands.executeCommand(
                        'kotTestToolkit.openFormExplorerForInfobase',
                        {
                            preferredInfobasePath: selectedInfobase.infobasePath,
                            oneCClientExePath: message.platformClientExePath || null
                        }
                    );
                });
                return;
            case 'restoreDt':
                await this.executePanelAction(t('Restoring infobase from DT...'), async () => {
                    await restoreInfobaseFromDtInteractive(this.context, selectedInfobase);
                });
                return;
            case 'restoreFromTemplate':
                await this.executePanelAction(t('Restoring infobase from installed template...'), async () => {
                    await restoreInfobaseFromDtInteractive(this.context, selectedInfobase, 'template');
                });
                return;
            case 'exportDt':
                await this.executePanelAction(t('Exporting infobase to DT...'), async () => {
                    await exportInfobaseToDtInteractive(this.context, selectedInfobase.infobasePath);
                });
                return;
            case 'saveCf':
                await this.executePanelAction(t('Saving infobase configuration to CF...'), async () => {
                    await exportInfobaseConfigurationToCfInteractive(this.context, selectedInfobase.infobasePath);
                });
                return;
            case 'updateConfig':
                await this.executePanelAction(t('Updating infobase configuration...'), async () => {
                    await updateInfobaseConfigurationInteractive(this.context, selectedInfobase);
                });
                return;
            case 'updateFromTemplate':
                await this.executePanelAction(t('Updating infobase configuration...'), async () => {
                    await updateInfobaseConfigurationInteractive(this.context, selectedInfobase, 'template');
                });
                return;
            case 'configureLaunchKeys':
                await this.executePanelAction(t('Editing infobase launch keys...'), async () => {
                    await configureInfobaseStartupParametersInteractive(this.context, selectedInfobase);
                });
                return;
            case 'recreate':
                await this.executePanelAction(t('Recreating infobase...'), async () => {
                    await recreateInfobaseInteractive(this.context, selectedInfobase);
                });
                return;
            case 'editBase':
                await this.executePanelAction(t('Editing infobase...'), async () => {
                    const updatedInfobasePath = await editInfobaseInteractive(this.context, selectedInfobase);
                    if (updatedInfobasePath?.trim()) {
                        this.selectedInfobasePath = updatedInfobasePath.trim();
                    }
                });
                return;
            case 'revealFolder':
                await this.executePanelAction(t('Opening infobase folder...'), async () => {
                    await revealInfobaseInOs(selectedInfobase);
                });
                return;
            case 'copyBase':
                await this.executePanelAction(t('Copying infobase...'), async () => {
                    const copiedInfobasePath = await copyInfobaseInteractive(this.context, selectedInfobase);
                    if (copiedInfobasePath?.trim()) {
                        this.selectedInfobasePath = copiedInfobasePath.trim();
                    }
                });
                return;
            case 'showLogs':
                await this.executePanelAction(t('Opening infobase logs...'), async () => {
                    await showInfobaseLogsInteractive(selectedInfobase);
                });
                return;
            case 'addToLauncher':
                await this.executePanelAction(t('Adding infobase to launcher...'), async () => {
                    await addInfobaseToLauncherInteractive(this.context, selectedInfobase);
                });
                return;
            case 'removeFromLauncher':
                await this.executePanelAction(t('Removing infobase from launcher...'), async () => {
                    await removeInfobaseFromLauncherInteractive(selectedInfobase, this.context);
                });
                return;
            case 'importPersonal':
                if (!launcherEnabled() || !selectedInfobase.launcherRegistered) { return; }
                await this.executePanelAction(t('Updating infobase list…'), async () => {
                    const added = await importLauncherRows(this.context, [selectedInfobase]);
                    if (added > 0) {
                        void kotUi.showInformationMessage(t('Kept in manual mode: {0}.', String(added)));
                    }
                });
                return;
            case 'unpinPersonal':
                if (!launcherEnabled() || !selectedInfobase.launcherRegistered) { return; }
                await this.executePanelAction(t('Updating infobase list…'), async () => {
                    const removed = await unpinLauncherRows(this.context, [selectedInfobase]);
                    if (removed > 0) {
                        void kotUi.showInformationMessage(t('Removed from manual mode: {0}.', String(removed)));
                    }
                });
                return;
            case 'forgetManual':
                await this.executePanelAction(t('Removing infobase from KOT list…'), async () => {
                    await removeInfobasesFromKot(this.context, [selectedInfobase]);
                    if (this.selectedInfobasePath === selectedInfobase.infobasePath) { this.selectedInfobasePath = null; }
                    void kotUi.showInformationMessage(t('Infobase removed from the KOT list.'));
                });
                return;
            case 'toggleHidden':
                await this.executePanelAction(
                    selectedInfobase.hidden
                        ? t('Unhiding infobase...')
                        : t('Hiding infobase...'),
                    async () => {
                        await setManagedInfobaseHidden(this.context, selectedInfobase.infobasePath, !selectedInfobase.hidden);
                    }
                );
                return;
            default:
                return;
        }
    }

    private async getWebviewHtml(webview: vscode.Webview): Promise<string> {
        const t = await getTranslator(this.context.extensionUri);
        const nonce = getNonce();
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'codicon.css'));
        const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'infobaseManager.css'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'infobaseManager.js'));
        const clientsScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'infobaseVanessaClients.js'));
        const textScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'kotWebviewText.js'));
        const splitScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'kotWebviewSplit.js'));

        const loc = {
            hidden: t('Hidden'),
            allTestClients: t('Test clients by infobase'),
            noTestClients: t('No test clients found for the listed infobases.'),
            searchTestClients: t('Search test clients'),
            noClientMatches: t('No matching test clients'),
            infobaseDetails: t('Infobase details'),
            clientColumn: t('Test client'),
            groupedClients: t('Group by infobase'), flatClients: t('Single table'), clientViewMode: t('Test client view'),
            manualClientOrder: t('Manual order'),
            baseColumn: t('Infobase'),
            clientConnected: t('Connected'),
            vanessaClients: {
                title: t('Vanessa test clients'), connectManager: t('Connect Vanessa'), settings: t('Connection settings'), refresh: t('Refresh'),
                hint: t('Select saved users to add or connect them in the current Vanessa session.'), all: t('All users'), new: t('Add user'),
                liveOnly: t('Vanessa only'), saveToKot: t('Save to KOT'), deleteProfile: t('Delete from Vanessa'), outdated: t('Settings differ from saved'), updateConnect: t('Apply and connect'), passwordLabel: t('Password'), keysLabel: t('Launch keys'), emptyShort: t('Add a test client to open this infobase in Vanessa.'),
                currentPort: t('Port in Vanessa: {0}'),
                maskedPasswordNote: t('Vanessa hides this password from KOT. To clear it, edit the client profile in Vanessa.'),
                working: t('Updating clients…'), loading: t('Reading clients…'), ready: t('Vanessa connected'), detached: t('Vanessa not connected'),
                add: t('Add to Vanessa'), connect: t('Connect'), disconnect: t('Disconnect'), select: t('Select client'),
                empty: t('No saved users for this infobase. Add a user or leave its name empty for the default user.'),
                defaultUser: t('Default user'), local: t('Saved locally'), added: t('Added to Vanessa'), connected: t('Connected'),
                conflict: t('Profile conflict'), unsupported: t('Unsupported profile'), unknown: t('Not checked'), active: t('Active'),
                baseColumn: t('Infobase'), dragToReorder: t('Drag to reorder'),
                edit: t('Edit client'), password: t('Set password'), keys: t('Edit launch keys'), replace: t('Replace Vanessa profile'), remove: t('Delete from KOT'),
                username: t('Infobase user (optional)'), name: t('Client name'), type: t('Client type'), thin: t('Thin'), thick: t('Thick'),
                details: t('Connection details'), synonym: t('Synonym'), computer: t('Computer'), port: t('Saved port'), save: t('Save'), cancel: t('Cancel'),
                portNote: t('MCP cannot apply or verify saved client ports. The displayed ports are local settings; managed launches can apply the complete set.')
            },
            enterpriseMode: t('Enterprise'), designerMode: t('Designer'), vanessaMode: t('Vanessa'),
            title: t('KOT Infobase Manager'),
            infobases: t('Infobases'),
            resizePanels: t('Resize panels'),
            status: t('Status'),
            refresh: t('Refresh'),
            createInfobase: t('Add infobase'),
            manageEtalonBases: t('Reference infobases'),
            clearHistory: t('Clear history'), restoreExcluded: t('Restore excluded infobases…'),
            importPersonal: t('Keep in manual mode'), unpinPersonal: t('Remove from manual mode'), inManualMode: t('In manual mode'), configureLauncher: t('Infobase settings'), unchecked: t('Not checked'),
            manualList: t('Manual mode'), automaticList: t('Automatic mode'),
            editList: t('Edit list'), done: t('Done'), selectResults: t('Select all results'), invert: t('Invert selection'),
            clearSelection: t('Clear selection'), selectedCount: t('Selected'), deleteAll: t('Delete permanently…'),
            searchPlaceholder: t('Search bases'),
            sortLabel: t('Sort'),
            sortAlphabetical: t('Alphabetical'),
            sortLastOpened: t('Last opened'),
            sortManual: t('Manual order'),
            showHidden: t('Show hidden'),
            noInfobases: t('No infobases discovered yet.'),
            noInfobasesHint: t('Create a new infobase or add an existing one manually to start managing it here.'),
            noSelection: t('Select an infobase to inspect it and run operations.'),
            noSelectionHint: t('Use + to add an infobase or select entries from the 1C launcher.'),
            state: t('State'),
            lastLaunch: t('Last launch'),
            lastRunLog: t('Last run log'),
            startupKeys: t('Launch keys'),
            startupKeysWorkspaceDefault: t('Using workspace default launch keys'),
            technicalDetails: t('Technical details'),
            launcher: t('Launcher'),
            roles: t('Roles'),
            sources: t('Sources'),
            lastSnapshot: t('Last snapshot'),
            exists: t('Directory'),
            markerFile: t('1Cv8.1CD'),
            present: t('Present'),
            absent: t('Absent'),
            none: t('None'),
            launcherRegistered: t('Registered in 1C launcher'),
            launcherNotRegistered: t('Not registered in 1C launcher'),
            openEnterprise: t('Open in 1C'),
            openDesigner: t('Open in Designer'),
            openWithFormExplorer: t('Open with Form Explorer'),
            restoreDt: t('Restore from DT'),
            restoreFromTemplate: t('Restore from installed template'),
            exportDt: t('Export DT'),
            saveCf: t('Save CF'),
            updateConfig: t('Update configuration'),
            recreate: t('Recreate'),
            editBase: t('Edit base'),
            launchPlatform: t('Platform'),
            defaultLabel: t('Default'),
            listActions: t('List and launcher'),
            actionsLaunch: t('Launch'),
            actionsData: t('Infobase data'),
            actionsConfiguration: t('Configuration'),
            updateFromTemplate: t('Update from installed template'),
            runningFromKot: t('Running from KOT'),
            actionsManagement: t('Management'),
            copyBase: t('Copy infobase'),
            revealFolder: t('Open folder'),
            showLogs: t('Show logs'),
            addToLauncher: t('Add to launcher'),
            removeFromLauncher: t('Remove from launcher'),
            forgetManual: t('Remove from KOT'),
            hideInfobase: t('Hide infobase'),
            unhideInfobase: t('Unhide infobase'),
            lastError: t('Last error'),
            ready: t('Ready'),
            empty: t('Empty'),
            dirty: t('Dirty'),
            missing: t('Missing'),
            startup: t('Startup'),
            vanessa: t('Vanessa'),
            formExplorer: t('Form Explorer'),
            snapshot: t('Snapshot'),
            runtime: t('Runtime'),
            manual: t('Manual'),
            imported: t('Imported from 1C'),
            workspaceState: t('Workspace state'),
            lastActivity: t('Last activity'),
            noLaunchKeys: t('No launch keys'),
            workspaceDefaults: t('Use workspace defaults'),
            stateReadyHint: t('The infobase directory exists and looks ready to use.'),
            stateEmptyHint: t('The directory exists but the infobase is empty and needs preparation.'),
            stateDirtyHint: t('The directory exists but does not look like a ready file infobase.'),
            stateMissingHint: t('The infobase path is known, but the directory is currently missing.'),
            openMenu: t('Open menu')
        };

        const category = (key: string, title: string, common: string[][], other: string[][]) => {
            const buttons = (items: string[][], cls: string) => items.map(([command, icon, label]) => `<button class="${cls}${command === 'startVanessa' ? ' hidden' : ''}" type="button" data-command="${command}" data-requires-selection="true"><span class="codicon codicon-${icon}" aria-hidden="true"></span><span>${escapeHtml(label)}</span></button>`).join('');
            return `<section class="action-category" data-category="${key}"><h3 class="action-category-title">${escapeHtml(title)}</h3><div class="action-category-buttons">${buttons(common, 'toolbar-btn')}<details class="action-category-menu"><summary class="toolbar-btn" aria-label="${escapeHtml(t('More actions'))}" title="${escapeHtml(t('More actions'))}"><span class="codicon codicon-ellipsis" aria-hidden="true"></span></summary><div class="action-category-popover" role="menu">${buttons(other, 'menu-item')}</div></details></div></section>`;
        };
        const initialStateJson = JSON.stringify(this.buildState()).replace(/</gu, '\\u003c');
        const locJson = JSON.stringify(loc).replace(/</gu, '\\u003c');

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(loc.title)}</title>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
    <link href="${codiconsUri}" rel="stylesheet">
    <link href="${stylesUri}" rel="stylesheet">
</head>
<body>
    <div class="app-shell">
        <header class="topbar">
            <div class="topbar-title-wrap">
                <h1 class="topbar-title">${escapeHtml(loc.title)}</h1>
            </div>
            <div class="toolbar">
                <div id="statusChip" class="meta-chip compact status-chip" data-state="idle">
                    <span class="meta-chip-label">${escapeHtml(loc.status)}</span>
                    <span id="statusValue" class="meta-chip-value">${escapeHtml(loc.ready)}</span>
                </div>
                <button id="manageEtalonBasesBtn" class="toolbar-btn" type="button">
                    <span class="codicon codicon-database" aria-hidden="true"></span>
                    <span>${escapeHtml(loc.manageEtalonBases)}</span>
                </button>
            </div>
        </header>

        <main class="workspace manager-workspace" data-kot-split="before">
            <aside class="panel sidebar-panel">
                <div class="sidebar-section-head">
                    <div class="infobase-list-title">
                        <p class="section-label">${escapeHtml(loc.infobases)}</p>
                        <span id="listMode"></span>
                    </div>
                    <span id="infobaseCountValue" class="count-pill">0</span>
                    <div class="library-heading-actions">
                    <button id="settingsBtn" class="toolbar-btn icon-only" type="button" title="${escapeHtml(loc.configureLauncher)}" aria-label="${escapeHtml(loc.configureLauncher)}">
                        <span class="codicon codicon-settings-gear" aria-hidden="true"></span>
                    </button>
                    <button id="editListBtn" class="toolbar-btn icon-only" type="button" title="${escapeHtml(loc.editList)}" aria-label="${escapeHtml(loc.editList)}" aria-pressed="false">
                        <span class="codicon codicon-edit" aria-hidden="true"></span>
                    </button>
                    <button id="refreshBtn" class="toolbar-btn icon-only" type="button" title="${escapeHtml(loc.refresh)}" aria-label="${escapeHtml(loc.refresh)}">
                        <span class="codicon codicon-refresh" aria-hidden="true"></span>
                    </button>
                    <button id="createBtn" class="toolbar-btn icon-only" type="button" title="${escapeHtml(loc.createInfobase)}" aria-label="${escapeHtml(loc.createInfobase)}">
                        <span class="codicon codicon-add" aria-hidden="true"></span>
                    </button>
                    </div>
                </div>
                <div class="sidebar-controls">
                    <div class="search-row">
                        <label class="search-frame search-frame-wide">
                            <span class="codicon codicon-search" aria-hidden="true"></span>
                            <input id="searchInput" type="text" class="search-input" placeholder="${escapeHtml(loc.searchPlaceholder)}">
                        </label>
                        <div class="menu-shell sort-shell-inline">
                            <button id="sortMenuBtn" class="toolbar-btn sort-trigger" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(loc.sortLabel)}" title="${escapeHtml(loc.sortLabel)}">
                                <span class="codicon codicon-list-selection" aria-hidden="true"></span>
                                <span id="sortMenuLabel">${escapeHtml(loc.sortLastOpened)}</span>
                                <span class="codicon codicon-chevron-down" aria-hidden="true"></span>
                            </button>
                            <div id="sortMenu" class="menu-popover sort-menu" role="menu" aria-label="${escapeHtml(loc.sortLabel)}">
                                <button class="menu-item sort-menu-item" type="button" data-sort-mode="lastOpened">
                                    <span class="codicon codicon-check sort-menu-check" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.sortLastOpened)}</span>
                                </button>
                                <button class="menu-item sort-menu-item" type="button" data-sort-mode="alphabetical">
                                    <span class="codicon codicon-check sort-menu-check" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.sortAlphabetical)}</span>
                                </button>
                                <button class="menu-item sort-menu-item" type="button" data-sort-mode="manual">
                                    <span class="codicon codicon-check sort-menu-check" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.sortManual)}</span>
                                </button>
                                <div class="dropdown-separator menu-separator" role="separator"></div>
                                <button class="menu-item" id="restoreExcluded" type="button">${escapeHtml(loc.restoreExcluded)}</button>
                                <button class="menu-item" id="clearHistory" type="button">${escapeHtml(loc.clearHistory)}</button>
                                <button class="menu-item sort-menu-item" type="button" data-toggle-show-hidden="true">
                                    <span class="codicon codicon-check sort-menu-check" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.showHidden)}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                    <div id="bulkTools" hidden>
                        <div class="ib-list-tools">
                            <label><input id="checkResults" type="checkbox"> ${escapeHtml(loc.selectResults)}</label>
                            <span id="selectedCount" aria-live="polite"></span>
                        </div>
                        <div class="ib-list-tools">
                            <button class="toolbar-btn" id="invertSelection" type="button">${escapeHtml(loc.invert)}</button>
                            <button class="toolbar-btn" id="clearSelection" type="button">${escapeHtml(loc.clearSelection)}</button>
                        </div>
                        <button class="toolbar-btn" type="button" data-batch="import">${escapeHtml(loc.importPersonal)}</button>
                        <button class="toolbar-btn" type="button" data-batch="unpin">${escapeHtml(loc.unpinPersonal)}</button>
                        <button class="toolbar-btn" type="button" data-batch="forget">${escapeHtml(loc.forgetManual)}</button>
                        <button class="toolbar-btn" type="button" data-batch="unregister">${escapeHtml(loc.removeFromLauncher)}</button>
                        <button class="toolbar-btn" type="button" data-batch="delete">${escapeHtml(loc.deleteAll)}</button>
                    </div>
                </div>
                <div id="infobaseList" class="infobase-list"></div>
            </aside>

            <div class="kot-pane-resizer" role="separator" aria-orientation="vertical" aria-label="${escapeHtml(loc.resizePanels)}" tabindex="0"></div>
            <section id="infobaseContent" class="panel content-panel">
                <nav class="infobase-content-tabs" aria-label="${escapeHtml(loc.title)}">
                    <button id="showDetailsBtn" type="button" class="toolbar-btn" aria-pressed="true">${escapeHtml(loc.infobaseDetails)}</button>
                    <button id="showClientsBtn" type="button" class="toolbar-btn" aria-pressed="false" aria-controls="clientOverview">${escapeHtml(loc.allTestClients)}</button>
                </nav>
                <section id="clientOverview" class="section-card hidden">
                    <div class="client-overview-tools">
                        <select id="clientOverviewMode" aria-label="${escapeHtml(loc.clientViewMode)}">
                            <option value="grouped">${escapeHtml(loc.groupedClients)}</option>
                            <option value="flat">${escapeHtml(loc.flatClients)}</option>
                        </select>
                        <button class="toolbar-btn" id="clientOrderMode" type="button" aria-pressed="false" hidden>${escapeHtml(loc.manualClientOrder)}</button>
                        <label class="search-frame client-search">
                            <span class="codicon codicon-search" aria-hidden="true"></span>
                            <input id="clientOverviewSearch" type="search" class="search-input" placeholder="${escapeHtml(loc.searchTestClients)}" aria-label="${escapeHtml(loc.searchTestClients)}">
                        </label>
                    </div>
                    <p id="clientOverviewNoMatches" role="status" hidden>${escapeHtml(loc.noClientMatches)}</p>
                    <div id="clientOverviewColumns" class="v-client-flat-columns" role="row" hidden>
                        ${[['baseName', loc.baseColumn], ['name', loc.clientColumn], ['state', loc.status]].map(([key, title]) => `<span role="columnheader" aria-sort="none"><button type="button" class="toolbar-btn" data-client-sort="${key}">${escapeHtml(title)} <span class="codicon codicon-arrow-swap" aria-hidden="true"></span></button></span>`).join('')}
                    </div>
                    <div id="clientOverviewGroups"><p id="clientOverviewEmpty">${escapeHtml(loc.noTestClients)}</p></div>
                    <div id="clientOverviewFlat" hidden></div>
                </section>
                <div id="emptyState" class="empty-state hidden">
                    <strong>${escapeHtml(loc.noSelection)}</strong>
                    <p>${escapeHtml(loc.noSelectionHint)}</p>
                </div>

                <div id="detailsContent" class="details-layout hidden">
                    <div class="details-hero">
                        <div class="details-copy">
                            <h2 id="infobaseTitle"></h2>
                            <p id="infobasePath" class="details-path"></p>
                        </div>
                        <div class="details-hero-controls">
                            <div class="details-status">
                                <div id="stateBadge" class="state-pill compact"></div>
                                <span id="activityBadge" class="state-pill compact" hidden></span>
                                <span id="launcherStatus" class="launcher-status"></span>
                            </div>
                            <div class="menu-shell details-hero-platform-shell">
                                <button
                                    id="launchPlatformBtn"
                                    class="toolbar-btn platform-selector-btn"
                                    type="button"
                                    aria-haspopup="menu"
                                    aria-expanded="false"
                                    aria-label="${escapeHtml(loc.launchPlatform)}"
                                    title="${escapeHtml(loc.launchPlatform)}"
                                    data-requires-selection="true"
                                >
                                    <span class="codicon codicon-versions" aria-hidden="true"></span>
                                    <span id="launchPlatformLabel" class="platform-selector-label">${escapeHtml(loc.launchPlatform)}</span>
                                    <span class="codicon codicon-chevron-down" aria-hidden="true"></span>
                                </button>
                                <div id="launchPlatformMenu" class="menu-popover platform-menu" role="menu" aria-label="${escapeHtml(loc.launchPlatform)}"></div>
                            </div>
                        </div>
                    </div>

                    <div class="action-grid">
                        ${category('launch', loc.actionsLaunch, [['openEnterprise', 'play', loc.openEnterprise], ['startVanessa', 'plug', t('Open with Vanessa')]], [['openDesigner', 'tools', loc.openDesigner], ['startFormExplorer', 'telescope', loc.openWithFormExplorer]])}
                        ${category('data', loc.actionsData, [['restoreDt', 'cloud-download', loc.restoreDt], ['exportDt', 'cloud-upload', t('Backup to DT')]], [['restoreFromTemplate', 'package', loc.restoreFromTemplate], ['copyBase', 'copy', loc.copyBase], ['recreate', 'discard', loc.recreate]])}
                        ${category('configuration', loc.actionsConfiguration, [['updateConfig', 'settings-gear', loc.updateConfig], ['saveCf', 'save', t('Backup to CF')]], [['updateFromTemplate', 'package', loc.updateFromTemplate]])}
                        <section class="action-category" data-category="management" aria-labelledby="actionsManagementTitle">
                            <h3 id="actionsManagementTitle" class="action-category-title">${escapeHtml(loc.actionsManagement)}</h3>
                            <div class="action-category-buttons">
                                <button class="toolbar-btn" type="button" data-command="editBase" data-requires-selection="true">
                                    <span class="codicon codicon-edit" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.editBase)}</span>
                                </button>
                                <button class="toolbar-btn" type="button" data-command="revealFolder" data-requires-selection="true">
                                    <span class="codicon codicon-folder-opened" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.revealFolder)}</span>
                                </button>
                                <button class="toolbar-btn" type="button" data-command="showLogs" data-requires-selection="true">
                                    <span class="codicon codicon-output" aria-hidden="true"></span>
                                    <span>${escapeHtml(loc.showLogs)}</span>
                                </button>
                                <div class="menu-shell">
                                    <button id="moreActionsBtn" class="toolbar-btn more-actions-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(loc.listActions)}">
                                        <span class="codicon codicon-ellipsis" aria-hidden="true"></span>
                                        <span>${escapeHtml(loc.listActions)}</span>
                                    </button>
                                    <div id="moreActionsMenu" class="menu-popover" role="menu" aria-label="${escapeHtml(loc.listActions)}">
                                        <button id="addToLauncherAction" class="menu-item" type="button" data-command="addToLauncher" data-requires-selection="true">
                                            <span class="codicon codicon-add" aria-hidden="true"></span>
                                            <span>${escapeHtml(loc.addToLauncher)}</span>
                                        </button>
                                        <button id="removeFromLauncherAction" class="menu-item" type="button" data-command="removeFromLauncher" data-requires-selection="true">
                                            <span class="codicon codicon-remove" aria-hidden="true"></span>
                                            <span>${escapeHtml(loc.removeFromLauncher)}</span>
                                        </button>
                                        <button id="importPersonalAction" class="menu-item hidden" type="button" data-command="importPersonal" data-requires-selection="true">
                                            <span class="codicon codicon-pin" aria-hidden="true"></span>
                                            <span>${escapeHtml(loc.importPersonal)}</span>
                                        </button>
                                        <button id="unpinPersonalAction" class="menu-item hidden" type="button" data-command="unpinPersonal" data-requires-selection="true">
                                            <span class="codicon codicon-pinned" aria-hidden="true"></span>
                                            <span>${escapeHtml(loc.unpinPersonal)}</span>
                                        </button>
                                        <button id="forgetManualAction" class="menu-item hidden" type="button" data-command="forgetManual" data-requires-selection="true">
                                            <span class="codicon codicon-close" aria-hidden="true"></span>
                                            <span>${escapeHtml(loc.forgetManual)}</span>
                                        </button>
                                        <button id="toggleHiddenAction" class="menu-item" type="button" data-command="toggleHidden" data-requires-selection="true">
                                            <span class="codicon codicon-eye-closed" aria-hidden="true"></span>
                                            <span id="toggleHiddenActionLabel">${escapeHtml(loc.hideInfobase)}</span>
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </section>
                    </div>

                    <div class="chip-row">
                        <div class="meta-chip wide">
                            <span class="meta-chip-label">${escapeHtml(loc.lastLaunch)}</span>
                            <span id="lastLaunchValue" class="meta-chip-value"></span>
                        </div>
                        <div class="meta-chip wide">
                            <span class="meta-chip-label">${escapeHtml(loc.lastRunLog)}</span>
                            <span id="lastRunLogValue" class="meta-chip-value"></span>
                        </div>
                        <button id="startupParametersChip" class="meta-chip wide interactive-chip" type="button" data-command="configureLaunchKeys" data-requires-selection="true">
                            <span class="meta-chip-label">${escapeHtml(loc.startupKeys)}</span>
                            <span id="startupParametersValue" class="meta-chip-value"></span>
                        </button>
                    </div>

                    <section id="vanessaClients" class="section-card v-clients hidden"></section>
                    <section class="section-card is-collapsible" data-section-key="technical">
                        <div class="section-toggle-row">
                            <button id="technicalToggle" class="section-toggle" type="button" aria-expanded="false">
                                <span id="technicalToggleIcon" class="codicon codicon-chevron-right section-toggle-icon" aria-hidden="true"></span>
                                <span class="section-toggle-text">${escapeHtml(loc.technicalDetails)}</span>
                            </button>
                        </div>
                        <div id="technicalBody" class="section-card-body is-collapsed">
                            <div class="section-card-inner">
                                <dl class="record-grid">
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.launcher)}</dt>
                                        <dd id="launcherValue"></dd>
                                    </div>
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.roles)}</dt>
                                        <dd id="rolesValue"></dd>
                                    </div>
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.sources)}</dt>
                                        <dd id="sourcesValue"></dd>
                                    </div>
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.lastSnapshot)}</dt>
                                        <dd id="lastSnapshotValue"></dd>
                                    </div>
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.exists)}</dt>
                                        <dd id="existsValue"></dd>
                                    </div>
                                    <div class="record-pair">
                                        <dt>${escapeHtml(loc.markerFile)}</dt>
                                        <dd id="markerValue"></dd>
                                    </div>
                                </dl>
                            </div>
                        </div>
                    </section>

                    <section id="errorPanel" class="section-card error-card hidden">
                        <div class="section-card-inner">
                            <div class="section-label">${escapeHtml(loc.lastError)}</div>
                            <div id="errorValue" class="error-copy"></div>
                        </div>
                    </section>
                </div>
            </section>
        </main>
    </div>

    <script nonce="${nonce}">
        window.__initialInfobaseManagerState = ${initialStateJson};
        window.__infobaseManagerLoc = ${locJson};
    </script>
    <script nonce="${nonce}" src="${textScriptUri}"></script>
    <script nonce="${nonce}" src="${splitScriptUri}"></script>
    <script nonce="${nonce}" src="${clientsScriptUri}"></script>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }
}
