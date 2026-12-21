import { kotWorkspace, kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import net from 'node:net';
import { VanessaControlSession, type VanessaControlSnapshot } from './vanessaControlSession';
import { VanessaControlHttpTransport } from './vanessaControlTransport';
import { normalizeVanessaControlEndpoint, assessVanessaControlCapabilities, sameVanessaFeaturePath } from './vanessaControlProtocol';
import { awaitVanessaControlReady } from './vanessaControlReadiness';
import { acquireVanessaControl, withVanessaCommand } from './vanessaControlLease';
import { VanessaManagedRun, type PreparedVanessaSession, type VanessaManagedRunRequest, type VanessaManagedRunResult, type VanessaManagedRunSettings } from './vanessaControlManagedRun';
import type { VanessaRuntimeClients } from './vanessaControlClients';
import { applyRunClients, assertRunClientPortsAvailable, closeRunClients, planRunClients, readRunClients, VanessaRunClientPortConflictError, verifyRunClients } from './vanessaRunClients';
import { describeInfobaseConnection } from './oneCInfobaseConnection';
import { prepareVanessaRunSettings, restoreVanessaRunSettings, vanessaExtRestartRequired, vanessaSettingsToRestore, type VanessaSettingRestore, type VanessaSettingRestoreIssue, type VanessaSettingsReply } from './vanessaControlSettings';
import { VanessaSettingsReport } from './vanessaControlSettingsReport';
import { applyVanessaGlobals, emptyVanessaSettingsReply, previewVanessaGlobals, splitVanessaSettingsImport,
    vanessaSettingsFailureMessage, withConfirmedVanessaSettings, withVanessaSettings } from './vanessaControlSettingsImport';
import { redactVanessaDiagnosticText } from './vanessaControlRedaction';
import fs from 'node:fs/promises';
import type { CheckLiveLibraries } from './liveProjectLibraries';
import { canShowLocalVanessaWindow, discoverVanessaControlEndpoints, localOneCListener, localOneCListeners, showLocalVanessaWindow,
    type LocalOneCListener } from './vanessaControlDiscovery';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

const ENDPOINTS = 'kotTestToolkit.vanessaControl.endpoints';
const tokenKey = (endpoint: string) => `kotTestToolkit.vanessaControl.token.${endpoint}`;

interface PendingVanessaSettingsRestore {
    readonly filePath: string;
    readonly generation: number;
    readonly changes: readonly VanessaSettingRestore[];
    readonly skipped: readonly VanessaSettingRestoreIssue[];
    readonly total: number;
    finished: boolean;
    restoring?: boolean;
    reminder?: 'run' | 'close';
}

/** Native connection UI, shared by the palette, status bar, and Test Manager. */
export function registerVanessaControl(context: vscode.ExtensionContext, options: {
    launch(port: number): Promise<boolean>;
    canAutoStart?(): boolean | Promise<boolean>;
    autoLaunch?(port: number): Promise<boolean>;
    managedRunLog?(port: number): string | undefined;
    attachedRunLog?(endpoint: string): Promise<string | undefined>;
    trackRun?(filePath: string, sessionRunLogPath?: string, partialSession?: VanessaControlSession): (passed: boolean) => Promise<void>;
    checkProjectLibraries?: CheckLiveLibraries;
}): { session: VanessaControlSession; ensureConnected(startWhenAbsent?: boolean): Promise<boolean>; ensureAgentConnected(): Promise<boolean>;
    manager(action: 'list' | 'connect' | 'start', endpoint?: string): Promise<unknown>;
    runLogPath(): string | undefined; runFeature(request: VanessaManagedRunRequest): Promise<VanessaManagedRunResult>;
    prepareCompiledRunSettings(source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string, sourceColumn?: vscode.ViewColumn):
        Promise<{ proceed: boolean; applied?: boolean; offerRestore?: () => void }>;
    applyCompiledSettings(source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string): Promise<void> } {
    const session = new VanessaControlSession(file => fs.readFile(file, 'utf8'));
    let managedLog: { generation: number; path: string } | undefined;
    let unlinkedLogWarningGeneration: number | undefined;
    const runLogPath = () => managedLog?.generation === session.snapshot.generation ? managedLog.path : undefined;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 19);
    status.command = 'kotTestToolkit.vanessaControl';
    let launching = false;
    let disposed = false;
    let refreshing = false;
    let launchCancellation: AbortController | undefined;
    let discoveryCancellation: AbortController | undefined;
    let discovery: Promise<readonly string[]> | undefined;
    let localListeners: readonly LocalOneCListener[] = [];
    let automaticAttachment: Promise<void> | undefined;
    let connectionAttempt: Promise<boolean> | undefined;
    let activationAttempted = false;
    const trusted = () => vscode.workspace.isTrusted !== false;
    const tabGroups = vscode.window.tabGroups;
    const matchesFeatureTab = (tab: vscode.Tab, filePath: string) => tab.input instanceof vscode.TabInputText &&
        tab.input.uri.scheme === 'file' && sameVanessaFeaturePath(tab.input.uri.fsPath, filePath);
    const isFeatureOpen = (filePath: string) => tabGroups.all.some(group => group.tabs.some(tab => matchesFeatureTab(tab, filePath)));
    let pendingSettingsRestore: PendingVanessaSettingsRestore | undefined;
    const isCurrentRestore = (pending: PendingVanessaSettingsRestore) =>
        !disposed && trusted() && pendingSettingsRestore === pending && session.snapshot.generation === pending.generation;
    const canRestore = (pending: PendingVanessaSettingsRestore) =>
        isCurrentRestore(pending) && pending.finished && !pending.restoring && !session.snapshot.runActive &&
        session.snapshot.status === 'ready' && session.snapshot.execution?.stopReason !== 'breakpoint';
    const showRestoreIssues = (message: string, issues: readonly VanessaSettingRestoreIssue[]) => {
        const details = vscode.l10n.t('Details');
        void Promise.resolve(kotUi.showWarningMessage(message, details)).then(choice => {
            if (disposed || choice !== details) { return; }
            const t = vscode.l10n.t;
            const reasons: Record<VanessaSettingRestoreIssue['reason'], string> = {
                snapshot: t('KOT could not verify the values before and after applying the test settings.'),
                password: t('Vanessa does not expose the previous password.'),
                restart: t('Changing this setting requires restarting Vanessa.'),
                type: t('KOT cannot restore this type of setting through MCP.'),
                unavailable: t('This setting is unavailable or read-only.'),
                modified: t('The value changed after the test settings were applied.'),
                revision: t('Vanessa settings changed during restoration.'),
                value: t('Vanessa rejected the previous value for this setting.'),
                rejected: t('Vanessa rejected the restoration request.'),
                unconfirmed: t('Vanessa did not confirm the previous value was restored.')
            };
            const detail = issues.map(({ label, reason }) =>
                `• ${label ? redactVanessaDiagnosticText(label) : t('Unknown Vanessa setting')} — ${reasons[reason]}`).join('\n');
            return kotUi.showWarningMessage(message, { modal: true, detail });
        }).catch(() => undefined);
    };
    const restoreSettings = async (pending: PendingVanessaSettingsRestore) => {
        if (!isCurrentRestore(pending) || pending.restoring) { return; }
        if (!canRestore(pending)) {
            void kotUi.showWarningMessage(vscode.l10n.t('Vanessa must be idle to restore its settings.'));
            return;
        }
        pending.restoring = true;
        managed.forgetAcceptedSettings();
        try {
            const result = await withVanessaSettings(session, () => isCurrentRestore(pending) && session.snapshot.execution?.stopReason !== 'breakpoint',
                settings => restoreVanessaRunSettings(settings, pending.changes));
            if (!isCurrentRestore(pending)) { return; }
            if (!result.interrupted) { pendingSettingsRestore = undefined; }
            if (result.restored === pending.total) { void kotUi.showInformationMessage(vscode.l10n.t('Previous Vanessa settings restored.')); }
            else {
                showRestoreIssues(vscode.l10n.t('Restored {0} of {1} changed Vanessa settings.', result.restored, pending.total), [...pending.skipped, ...result.skipped]);
            }
        } catch {
            if (isCurrentRestore(pending)) {
                showRestoreIssues(vscode.l10n.t('Vanessa did not confirm the settings restoration. Review the active session settings.'),
                    [...pending.skipped, ...pending.changes.map(({ label }) => ({ label, reason: 'unconfirmed' as const }))]);
            }
        } finally { pending.restoring = false; }
    };
    const showRestoreReminder = () => {
        const pending = pendingSettingsRestore;
        if (!pending?.reminder || !canRestore(pending)) { return; }
        const reminder = pending.reminder;
        pending.reminder = undefined;
        const restore = vscode.l10n.t('Restore previous settings');
        const keep = vscode.l10n.t('Keep applied settings');
        const message = reminder === 'close'
            ? vscode.l10n.t('The compiled feature was closed. Restore the previous Vanessa settings?')
            : pending.changes.length === pending.total
                ? vscode.l10n.t('Restore the Vanessa settings that were active before the test?')
                : vscode.l10n.t('KOT can restore {0} of {1} changed Vanessa settings.', pending.changes.length, pending.total);
        void Promise.resolve(kotUi.showInformationMessage(message, restore, keep))
            .then(selected => selected === restore ? restoreSettings(pending) : undefined)
            .catch(() => undefined);
    };
    const labels: Record<VanessaControlSnapshot['status'], string> = {
        detached: vscode.l10n.t('Disconnected'), connecting: vscode.l10n.t('Connecting…'), ready: vscode.l10n.t('Ready'),
        running: vscode.l10n.t('Running'), stopping: vscode.l10n.t('Stopping…'), unknown: vscode.l10n.t('State unavailable')
    };
    const changed = (snapshot: VanessaControlSnapshot) => {
        if (pendingSettingsRestore && snapshot.generation !== pendingSettingsRestore.generation) {
            pendingSettingsRestore = undefined;
        }
        showRestoreReminder();
        const requests: Record<string, string> = {
            get_form_analysis: vscode.l10n.t('Reading form…'), user_actions_recording: vscode.l10n.t('Updating recording…'),
            get_vanessa_automation_state: vscode.l10n.t('Checking state…'), get_editor_state: vscode.l10n.t('Reading editor…'),
            run_scenario: vscode.l10n.t('Running'), execute_feature_step: vscode.l10n.t('Executing step…'),
            manage_variables: vscode.l10n.t('Reading or updating variables…'), get_form_element_data: vscode.l10n.t('Reading element…'),
            manage_test_client_profiles: vscode.l10n.t('Reading or updating clients…'), get_test_results: vscode.l10n.t('Reading results…'),
            open_feature_file: vscode.l10n.t('Opening feature…')
        };
        // Idle polling is continuous housekeeping, not an operation the user is waiting for.
        const active = snapshot.request && !snapshot.request.background && snapshot.request.tool !== 'get_vanessa_automation_state' ? snapshot.request : undefined;
        const label = vscode.l10n.t('Vanessa: {0}', active ? requests[active.tool] ?? vscode.l10n.t('Request in progress…') : labels[snapshot.status]);
        status.text = `${active ? '$(loading~spin)' : '$(plug)'} ${label}`;
        status.tooltip = [vscode.l10n.t('Vanessa MCP connection and controls'), snapshot.endpoint].filter(Boolean).join('\n');
        if (snapshot.status === 'detached') { status.hide(); } else { status.show(); }
        void vscode.commands.executeCommand('setContext', 'kotTestToolkit.vanessaControlConnected', !!snapshot.capabilities);
        void vscode.commands.executeCommand('setContext', 'kotTestToolkit.vanessaControlExecuting', !!snapshot.runActive || snapshot.status === 'running' || snapshot.status === 'stopping');
        void vscode.commands.executeCommand('setContext', 'kotTestToolkit.vanessaControlCanStop', !!snapshot.capabilities?.stop.supported && snapshot.status !== 'stopping');
    };
    const report = async (work: () => Promise<unknown>) => {
        try { await work(); } catch (error) {
            if (!disposed) { void kotUi.showErrorMessage(error instanceof Error ? error.message : vscode.l10n.t('Vanessa MCP command failed.')); }
        }
    };
    const saved = () => context.workspaceState.get<string[]>(ENDPOINTS, []).filter(value => {
        try { return normalizeVanessaControlEndpoint(value, true) === value; } catch { return false; }
    });
    const remember = async (endpoint: string) => context.workspaceState.update(ENDPOINTS, [endpoint, ...saved().filter(value => value !== endpoint)].slice(0, 10));
    const attach = async (endpoint: string) => {
        const bearerToken = await context.secrets.get(tokenKey(endpoint));
        const allowRemote = true; // Only endpoints explicitly entered/selected in this UI are accepted.
        if (bearerToken && new URL(endpoint).protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) {
            throw new Error(vscode.l10n.t('Use HTTPS for a remote authenticated Vanessa endpoint.'));
        }
        const runTimeoutMinutes = workspaceSettings.getConfiguration('kotTestToolkit.agent').get<number>('runTimeoutMinutes', 120);
        const timeoutMs = Number.isFinite(runTimeoutMinutes) ? Math.max(15, Math.min(720, runTimeoutMinutes)) * 60_000 : 900_000;
        await session.attach(new VanessaControlHttpTransport({ allowRemote, bearerToken, initializeTimeoutMs: 3_000, timeoutMs }), endpoint, allowRemote);
        const generation = session.snapshot.generation;
        const address = new URL(endpoint);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
        const log = local ? options.managedRunLog?.(Number(address.port)) ?? await options.attachedRunLog?.(endpoint).catch(() => undefined) : undefined;
        if (session.snapshot.generation === generation) { managedLog = log ? { generation, path: log } : undefined; }
        await remember(endpoint);
    };
    const cancelDiscovery = () => { discoveryCancellation?.abort(); };
    const describeEndpoint = (endpoint: string) => {
        const listener = localOneCListener(endpoint, localListeners);
        const connected = session.snapshot.capabilities && session.snapshot.endpoint === endpoint;
        const description = [connected ? vscode.l10n.t('Connected') : undefined,
            listener ? vscode.l10n.t('Process ID {0}', listener.pid) : undefined].filter(Boolean).join(' · ');
        return { label: endpoint, endpoint, description, detail: listener?.title || undefined };
    };
    const find = (): Promise<readonly string[]> => {
        if (discovery) { return discovery; }
        const cancellation = new AbortController(); discoveryCancellation = cancellation;
        discovery = (async () => {
            localListeners = await localOneCListeners();
            return discoverVanessaControlEndpoints({
                saved: saved(), ports: [...new Set(localListeners.map(listener => listener.port))],
                inspect: async (endpoint, signal) => {
                    signal.throwIfAborted();
                    const transport = new VanessaControlHttpTransport({ initializeTimeoutMs: 1_500,
                        bearerToken: await context.secrets.get(tokenKey(endpoint)) });
                    try {
                        await transport.initialize(endpoint, signal);
                        const capabilities = assessVanessaControlCapabilities(await transport.listTools(signal));
                        return capabilities.state.supported && capabilities.editor.supported;
                    } finally { await transport.dispose(); }
                }
            }, cancellation.signal);
        })().finally(() => {
            discovery = undefined; if (discoveryCancellation === cancellation) { discoveryCancellation = undefined; }
        });
        return discovery;
    };
    const autoAttachEnabled = () => workspaceSettings.getConfiguration('kotTestToolkit.vanessaControl').get<boolean>('autoAttach', true);
    const autoStartEnabled = () => workspaceSettings.getConfiguration('kotTestToolkit.vanessaControl').get<boolean>('autoStart', false);
    const autoConnect = async (interactive: boolean): Promise<'attached' | 'none' | 'cancelled'> => {
        if (session.snapshot.capabilities) {
            if (session.snapshot.status !== 'unknown' && (!interactive || session.busy)) { return 'attached'; }
            if (session.busy || launching || disposed) { return 'cancelled'; }
            const previous = session.snapshot.generation;
            // A closed manager can leave a background POST pending. An explicit
            // Connect must not wait for its normal (30 second) request timeout.
            let deadline: ReturnType<typeof setTimeout> | undefined;
            let refreshed: boolean;
            try {
                refreshed = await Promise.race([
                    session.refreshState().then(() => true, () => false),
                    new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), 3_000); deadline.unref(); })
                ]);
            } finally { clearTimeout(deadline); }
            if (disposed || session.snapshot.generation !== previous) { return 'cancelled'; }
            if (session.busy) { return 'cancelled'; }
            if (refreshed && session.snapshot.status !== 'unknown') { return 'attached'; }
            const closing = session.detach(); const detachedGeneration = session.snapshot.generation;
            await closing;
            if (disposed || session.snapshot.generation !== detachedGeneration) { return 'cancelled'; }
        }
        if (!interactive && !autoAttachEnabled() && !autoStartEnabled() || launching || disposed) { return 'none'; }
        const generation = session.snapshot.generation;
        let live: readonly string[];
        try { live = await find(); } catch { return 'cancelled'; }
        if (automaticAttachment) { await automaticAttachment; return 'attached'; }
        if (session.snapshot.capabilities) { return 'attached'; }
        if (disposed || launching || session.snapshot.generation !== generation) { return 'cancelled'; }
        let endpoint = live[0];
        if (live.length > 1) {
            if (!interactive) { return 'cancelled'; }
            const chosen = await kotUi.showQuickPick(live.map(describeEndpoint),
                { title: vscode.l10n.t('Several Vanessa MCP sessions found. Choose the session.'), ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true });
            if (!chosen) { return 'cancelled'; }
            endpoint = chosen.endpoint;
        }
        if (!endpoint) { return 'none'; }
        if (disposed || launching || session.snapshot.generation !== generation || !interactive && !trusted()) { return 'cancelled'; }
        automaticAttachment = attach(endpoint);
        try { await automaticAttachment; return 'attached'; } finally { automaticAttachment = undefined; }
    };
    const attachPicker = async () => {
        if (launching || session.busy) { return; }
        const automatic = session.snapshot.capabilities && session.snapshot.status !== 'unknown' ? 'none' : await autoConnect(true);
        if (automatic !== 'none') { return; }
        const generation = session.snapshot.generation;
        const live = session.snapshot.capabilities ? await find() : [];
        const entries = [...new Set([...live, ...saved()])];
        const selected = await kotUi.showQuickPick([
            ...entries.map(describeEndpoint),
            { label: vscode.l10n.t('Enter MCP endpoint…'), endpoint: '' }
        ], { title: vscode.l10n.t('Attach to Vanessa'), ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true });
        if (!selected) { return; }
        let endpoint = selected.endpoint;
        if (!endpoint) {
            const entered = await kotUi.showInputBox({ title: vscode.l10n.t('Vanessa MCP endpoint'),
                value: 'http://127.0.0.1:9876/mcp', ignoreFocusOut: true,
                validateInput: value => { try { normalizeVanessaControlEndpoint(value, true); return undefined; } catch { return vscode.l10n.t('Enter an HTTP(S) endpoint without credentials or query parameters.'); } } });
            if (!entered) { return; }
            endpoint = normalizeVanessaControlEndpoint(entered, true);
        }
        if (session.busy || launching || disposed || session.snapshot.generation !== generation ||
            session.snapshot.capabilities && session.snapshot.endpoint === endpoint && session.snapshot.status !== 'unknown') { return; }
        await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Connecting to Vanessa…') }, () => attach(endpoint));
    };
    const startConfigured = async (launch: (port: number) => Promise<boolean>): Promise<boolean> => {
        if (disposed || !trusted()) { return false; }
        if (launching || session.busy || ['connecting', 'running', 'stopping'].includes(session.snapshot.status)) { throw new Error(vscode.l10n.t('Vanessa is busy. Wait for the current command.')); }
        cancelDiscovery(); launching = true; launchCancellation = new AbortController();
        const cancellation = launchCancellation;
        try {
            // Reserve a loopback port for this launch; an externally running Vanessa is never reused implicitly.
            const port = await new Promise<number>((resolve, reject) => {
                const server = net.createServer(); server.once('error', reject);
                server.listen(0, '127.0.0.1', () => {
                    const address = server.address(); const number = address && typeof address !== 'string' ? address.port : 0;
                    server.close(error => error ? reject(error) : resolve(number));
                });
            });
            if (disposed || cancellation.signal.aborted || !trusted()) { return false; }
            if (!await launch(port) || disposed || cancellation.signal.aborted) { return false; }
            const endpoint = `http://127.0.0.1:${port}/mcp`;
            await remember(endpoint);
            await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true,
                title: vscode.l10n.t('Waiting for Vanessa MCP…') }, async (_progress, token) => {
                const subscription = token.onCancellationRequested(() => { cancellation.abort(); void session.detach(); });
                if (token.isCancellationRequested) { cancellation.abort(); }
                try {
                    await awaitVanessaControlReady(() => attach(endpoint), cancellation.signal);
                } finally { subscription.dispose(); }
            });
            if (!cancellation.signal.aborted) {
                const path = options.managedRunLog?.(port);
                managedLog = path ? { generation: session.snapshot.generation, path } : undefined;
            }
            return !cancellation.signal.aborted;
        } catch (error) {
            if (!cancellation.signal.aborted) { throw error; }
            await session.detach();
            return false;
        } finally { launching = false; if (launchCancellation === cancellation) { launchCancellation = undefined; } }
    };
    const start = () => startConfigured(options.launch);
    const startForAgent = () => startConfigured(options.autoLaunch ?? options.launch);
    const ensureConnected = async (startWhenAbsent = false): Promise<boolean> => {
        const outcome = await autoConnect(true);
        if (outcome === 'attached') { return true; }
        if (outcome === 'cancelled') { return false; }
        if (startWhenAbsent) { return start(); }
        const startLabel = vscode.l10n.t('Start managed Vanessa'); const enter = vscode.l10n.t('Enter MCP endpoint…');
        const selected = await kotUi.showInformationMessage(vscode.l10n.t('No running Vanessa MCP session found.'), startLabel, enter);
        if (selected === startLabel) { return start(); }
        if (selected === enter) { await attachPicker(); return !!session.snapshot.capabilities; }
        return false;
    };
    const agentManagers = async () => Promise.all((await find()).map(async endpoint => ({ endpoint,
        workspaceManaged: !!(options.managedRunLog?.(Number(new URL(endpoint).port)) ?? await options.attachedRunLog?.(endpoint).catch(() => undefined)),
        connected: session.snapshot.endpoint === endpoint && !!session.snapshot.capabilities })));
    const ensureAgentConnected = async () => {
        if (!trusted()) { throw new Error('Trust this workspace before controlling Vanessa.'); }
        if (session.snapshot.capabilities && session.snapshot.status !== 'unknown') { return true; }
        const live = await agentManagers(); const owned = live.filter(item => item.workspaceManaged);
        const selected = owned.length === 1 ? owned[0] : live.length === 1 ? live[0] : undefined;
        if (selected) { await attach(selected.endpoint); return true; }
        if (live.length) { throw new Error('Several Vanessa managers are available. Select one explicitly with kot_manager before running.'); }
        return startForAgent();
    };
    const manager = async (action: 'list' | 'connect' | 'start', endpoint?: string) => {
        if (!trusted()) { throw new Error('Trust this workspace before controlling Vanessa.'); }
        if (action === 'list') { return { managers: await agentManagers(), current: session.snapshot.endpoint }; }
        if (session.busy || launching) { throw new Error('Wait for the active Vanessa operation.'); }
        if (action === 'start') { return { started: await startForAgent(), endpoint: session.snapshot.endpoint }; }
        if (!(await find()).includes(endpoint ?? '')) { throw new Error('Choose an available local endpoint from kot_manager.'); }
        await attach(endpoint!); return { connected: session.snapshot.endpoint };
    };
    const connect = (): Promise<boolean> => {
        if (!connectionAttempt) {
            connectionAttempt = Promise.resolve(kotUi.withProgress({ location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Connecting to Vanessa…') }, () => ensureConnected(true)))
                .finally(() => { connectionAttempt = undefined; });
        }
        return connectionAttempt;
    };
    let settingsReport: VanessaSettingsReport | undefined;
    const canApplySettings = () => {
        const capabilities = session.snapshot.capabilities;
        return !!(capabilities?.settingsRead.supported && capabilities.settingsWrite.supported && capabilities.settingsPreserveCi.supported);
    };
    const applySettings = async (source: VanessaManagedRunSettings, generation: number, isCurrent: () => boolean, filePath: string,
        runAfterApply = true, reportColumn?: vscode.ViewColumn, beforeApply?: (skippedGlobals: number) => Promise<boolean>) => {
        const featureWasOpen = isFeatureOpen(filePath);
        if (!settingsReport) {
            settingsReport = new VanessaSettingsReport(context, session);
            context.subscriptions.push(settingsReport);
        }
        const view = settingsReport;
        const connected = () => !disposed && trusted() && session.snapshot.generation === generation;
        const current = () => connected() && isCurrent();
        try {
            const input = splitVanessaSettingsImport(source.parameters);
            const { parameters, retained } = prepareVanessaRunSettings(input.parameters);
            const hasSettings = parameters !== '{}';
            const report = (result: VanessaSettingsReply): VanessaSettingsReply => ({
                ...result, out_of_scope: [...result.out_of_scope, ...retained]
            });
            const empty = emptyVanessaSettingsReply();
            const { list, preview } = hasSettings ? await withVanessaSettings(session, current, async settings => {
                const list = await settings.list();
                if (list.ok && !list.items) { throw new Error('Unconfirmed Vanessa settings response.'); }
                return { list, preview: list.ok && !list.errors.length
                    ? await settings.apply(parameters, source.basePath, list.revision, true, true) : list };
            }) : { list: empty, preview: empty };
            const globalsPlan = await previewVanessaGlobals(session, input.globals, current);
            if (beforeApply && (!preview.ok || preview.errors.length || globalsPlan?.review.unavailable)) {
                throw new Error('Unconfirmed Vanessa settings response.');
            }
            if (beforeApply && !hasSettings && !globalsPlan?.updates.length) {
                const applied = await beforeApply(globalsPlan?.review.skipped.length ?? 0);
                return { applied, settingsApplied: false };
            }
            const label = beforeApply ? vscode.l10n.t('Continue to infobase preparation')
                : runAfterApply ? vscode.l10n.t('Apply settings and run test') : vscode.l10n.t('Apply settings');
            const selection = await view.select(report(preview), list.items ?? [], current,
                { settings: hasSettings, globals: globalsPlan?.review }, label, reportColumn);
            if (!selection || !current()) { return { applied: false }; }
            if (selection.settings && vanessaExtRestartRequired(list.items ?? [], preview)) {
                const message = vscode.l10n.t('Changing VanessaExt requires restarting Vanessa. Start a new session with the required component setting before applying these test settings.');
                view.show({ ...report(preview), ok: false, errors: [...preview.errors, message] }, list.items, 'details');
                void kotUi.showWarningMessage(message);
                return { applied: false };
            }
            if (beforeApply) {
                if (hasSettings && !selection.settings || globalsPlan?.review.changed.length && !selection.globals) {
                    view.show(report(preview), list.items, 'details');
                    void kotUi.showWarningMessage(vscode.l10n.t('Select all available settings and global variables to prepare the test.'));
                    return { applied: false };
                }
                if (!await beforeApply(globalsPlan?.review.skipped.length ?? 0) || !current()) {
                    view.show(report(preview), list.items, 'details');
                    return { applied: false };
                }
            }
            managed.forgetAcceptedSettings();
            const result = selection.settings ? await withConfirmedVanessaSettings(session, connected, preview.revision, async (settings, before) => {
                if (!before.items || !current()) { throw new Error('The test artifact or Vanessa settings changed.'); }
                const applied = await settings.apply(parameters, source.basePath, preview.revision, false, true);
                if (!applied.changed.length) { return { applied, changes: [], skipped: [] }; }
                const after = await settings.list().catch(() => undefined);
                const confirmedAfter = after?.ok && !after.errors.length && after.revision === applied.revision ? after.items : undefined;
                return { applied, ...vanessaSettingsToRestore(before.items, confirmedAfter, applied.changed) };
            }) : { applied: empty, changes: [], skipped: [] };
            const settingsOk = result.applied.ok && !result.applied.errors.length;
            const globals = selection.globals && globalsPlan && settingsOk && current()
                ? await applyVanessaGlobals(session, globalsPlan, current) : undefined;
            const globalsFailed = selection.globals && settingsOk && !globals?.ok;
            const outcome = selection.settings ? report(result.applied) : result.applied;
            view.show(globalsFailed ? { ...outcome, ok: false, errors: [...outcome.errors,
                vscode.l10n.t('Could not confirm applying the selected global variables.')] } : outcome,
            list.items, 'result', undefined, reportColumn, { globals: globals?.review });
            const applied = settingsOk && !globalsFailed;
            const settingsApplied = selection.settings && settingsOk;
            // VA can report warnings and ignored keys even for a successful, unchanged import.
            const pendingGlobals = globalsPlan?.review.changed.length && !selection.globals;
            if (applied && settingsApplied && !pendingGlobals && !globalsPlan?.review.unavailable && !globalsPlan?.review.skipped.length && current()) {
                managed.acceptSettings(generation, source.configurationKey, result.applied.revision);
            }
            if (!result.applied.changed.length) { return { applied, settingsApplied }; }
            pendingSettingsRestore = undefined;
            if (!result.changes.length) {
                showRestoreIssues(vscode.l10n.t('KOT could not prepare the changed Vanessa settings for restoration.'), result.skipped);
                return { applied, settingsApplied };
            }
            const total = result.changes.length + result.skipped.length;
            const pending: PendingVanessaSettingsRestore = { filePath, generation, changes: result.changes, skipped: result.skipped, total, finished: !runAfterApply,
                reminder: featureWasOpen && !isFeatureOpen(filePath) ? 'close' : undefined };
            pendingSettingsRestore = pending;
            return { applied, settingsApplied, offerRestore: () => {
                pending.finished = true;
                pending.reminder ??= 'run';
                showRestoreReminder();
            } };
        } catch (error) {
            view.unconfirmed();
            if (beforeApply) { throw error; }
            void kotUi.showErrorMessage(vscode.l10n.t(vanessaSettingsFailureMessage(error)));
            return { applied: false };
        }
    };
    const applyCompiledSettings = async (source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string) => {
        if (!trusted() || session.snapshot.status !== 'ready' || session.snapshot.runActive || !canApplySettings()) {
            void kotUi.showWarningMessage(vscode.l10n.t('Connect to an idle Vanessa session that supports applying compiled test settings.'));
            return;
        }
        await applySettings(source, session.snapshot.generation, isCurrent, filePath, false);
    };
    const chooseTestSettings = async (canApply: boolean, canConfigure: boolean) => {
        const current = vscode.l10n.t('Run with current session settings');
        const configured = vscode.l10n.t('Prepare configured session');
        const apply = vscode.l10n.t('Apply test JSON to this session…');
        const selected = await kotUi.showInformationMessage(vscode.l10n.t('The connected Vanessa session has different or unverified parameters. Choose which settings to use for these test parameters while this session stays connected.'),
            { modal: true }, ...(canApply ? [apply] : []), current, ...(canConfigure ? [configured] : []));
        return selected === apply ? 'apply' : selected === current ? 'current' : selected === configured ? 'configured' : 'cancelled';
    };
    const prepareCompiledRunSettings = async (source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string,
        sourceColumn = vscode.window.activeTextEditor?.viewColumn) => {
        if (!canApplySettings()) { return { proceed: true }; }
        const reportColumn = sourceColumn === undefined || sourceColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
        const generation = session.snapshot.generation;
        const idle = () => trusted() && session.snapshot.generation === generation && session.snapshot.status === 'ready' &&
            !session.snapshot.runActive && canApplySettings();
        if (!idle()) { throw new Error(vscode.l10n.t('Connect to an idle Vanessa session that supports applying compiled test settings.')); }
        const accepted = await managed.acceptedSettings(generation, source.configurationKey);
        if (!isCurrent() || !idle()) { throw new Error(vscode.l10n.t('The test artifact or Vanessa settings changed.')); }
        if (accepted) { return { proceed: true, applied: accepted === 'applied' }; }
        const choice = await chooseTestSettings(true, false);
        if (choice === 'cancelled') { return { proceed: false }; }
        if (!isCurrent() || !idle()) { throw new Error(vscode.l10n.t('The test artifact or Vanessa settings changed.')); }
        if (choice === 'current') {
            managed.acceptSettings(generation, source.configurationKey);
            return { proceed: true };
        }
        const result = await applySettings(source, generation, isCurrent, filePath, true, reportColumn);
        return { proceed: result.applied, applied: result.settingsApplied, offerRestore: result.offerRestore };
    };
    const prepareSession = async (request: VanessaManagedRunRequest, generation: number): Promise<PreparedVanessaSession> => {
        const cancelled = { applied: false };
        const current = () => !disposed && trusted() && session.snapshot.generation === generation &&
            session.snapshot.status === 'ready' && !session.snapshot.runActive && request.isCurrent();
        if (!current() || !request.settings || !request.planInfobase) { return cancelled; }
        let preparedTarget: string | undefined;
        let offerRestore: (() => void) | undefined;
        const fallback = async (reason: string): Promise<PreparedVanessaSession> => {
            if (preparedTarget) { managed.forgetAcceptedSettings(); }
            if (!current()) { return { ...cancelled, offerRestore }; }
            const next = vscode.l10n.t('Start a new Vanessa MCP session');
            const detail = preparedTarget
                ? vscode.l10n.t('The infobase is ready. A new manager will use it without repeating preparation. Changes already made in this session remain.')
                : vscode.l10n.t('The test has not started. You can prepare a new manager using the project Vanessa.');
            const answer = await kotUi.showWarningMessage(reason, { modal: true, detail }, next);
            return { applied: false, startNew: answer === next && current(), preparedTarget, offerRestore };
        };
        const caps = session.snapshot.capabilities;
        const endpoint = session.snapshot.endpoint;
        if (!endpoint || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) {
            return fallback(vscode.l10n.t('Infobase preparation requires a local Vanessa manager.'));
        }
        if (!canApplySettings() || !caps?.clientProfilesRead.supported || !caps.clientProfilesWrite.supported || !caps.clientProfilePort.supported) {
            return fallback(vscode.l10n.t('This Vanessa cannot apply test settings and verify client profiles including ports.'));
        }
        const database = await request.planInfobase();
        if (!database || !current()) { return cancelled; }
        const control = <T>(work: (clients: VanessaRuntimeClients) => Promise<T>) =>
            withVanessaCommand(session, current, () => session.withTestClientControl(work, current));
        const clientFailureReason = (error: unknown, fallback: string) => error instanceof VanessaRunClientPortConflictError
            ? vscode.l10n.t('Port {1} for test client "{0}" is also assigned to connected Vanessa client "{2}". Close that client or choose another port.',
                error.clientName, error.port, error.profileName)
            : fallback;
        let reason = vscode.l10n.t('Check the test client names, ports and credentials. KOT cannot safely apply these profiles in the connected Vanessa.');
        let preparingDatabase = false;
        try {
            const { clients, parameters } = readRunClients(request.settings.parameters, database.target);
            const plan = planRunClients(clients, await control(api => api.list()), database.changesDatabase);
            if (plan.close.length && !caps.clientClose.supported) {
                return fallback(vscode.l10n.t('This Vanessa cannot close the test clients that need to be restarted.'));
            }
            const settingsError = vscode.l10n.t('Vanessa could not confirm the test settings or global variables.');
            const profileError = vscode.l10n.t('Vanessa could not confirm the test client profiles for the selected infobase.');
            reason = settingsError;
            let useNewManager = false;
            const result = await applySettings({ ...request.settings, parameters }, generation, current, request.filePath, true, undefined, async skipped => {
                const detail = [
                    vscode.l10n.t('Target infobase: {0}', describeInfobaseConnection(database.target)),
                    plan.close.length ? vscode.l10n.t('Clients to close: {0}. Unsaved data may be lost.', plan.close.map(row => row.name).join(', ')) : '',
                    plan.edits.length ? vscode.l10n.t('Profiles to add or update: {0}. These changes will remain in Vanessa.', plan.edits.map(row => row.client.name).join(', ')) : '',
                    skipped ? vscode.l10n.t('Unsupported global variables will be skipped: {0}.', String(skipped)) : ''
                ].filter(Boolean).join('\n');
                const proceed = skipped ? vscode.l10n.t('Run with supported variables') : vscode.l10n.t('Prepare and run');
                const full = vscode.l10n.t('Use full JSON in a new session');
                const answer = await kotUi.showWarningMessage(vscode.l10n.t('Prepare the infobase and run in the connected Vanessa?'),
                    { modal: true, detail }, proceed, ...(skipped ? [full] : []));
                if (skipped && answer === full) { useNewManager = true; return false; }
                if (answer !== proceed || !current()) { return false; }
                preparingDatabase = true;
                if (!await database.confirm() || !current()) { return false; }
                preparingDatabase = false;
                reason = vscode.l10n.t('The test clients changed or Vanessa could not confirm closing them.');
                // Keep other KOT client commands out of the gap between closing clients and restoring the database.
                const outcome = await control(async api => {
                    await closeRunClients(api, clients, plan, database.changesDatabase);
                    if (!current()) { return; }
                    managed.forgetAcceptedSettings();
                    try { await database.prepare(); }
                    catch (error) { return { error }; } // Preserve Designer errors outside the MCP lease.
                    preparedTarget = database.target;
                    return { ready: true };
                });
                if (!outcome) { return false; }
                if ('error' in outcome) { preparingDatabase = true; throw outcome.error; }
                reason = settingsError;
                return current();
            });
            if (useNewManager) { return { applied: false, startNew: true }; }
            offerRestore = result.offerRestore;
            if (!result.applied) { return preparedTarget ? fallback(settingsError) : cancelled; }
            reason = profileError;
            await control(async api => {
                assertRunClientPortsAvailable(clients, await api.list());
                await applyRunClients(api, plan);
            });
            const verified = async () => current() && await control(async api => {
                const profiles = await api.list();
                assertRunClientPortsAvailable(clients, profiles);
                return verifyRunClients(clients, profiles);
            });
            if (!await verified()) { return fallback(profileError); }
            return { applied: true, offerRestore, verify: async () => {
                let failure = profileError;
                try { if (await verified()) { return true; } }
                catch (error) { failure = clientFailureReason(error, failure); }
                managed.forgetAcceptedSettings();
                void kotUi.showWarningMessage(failure);
                return false;
            } };
        } catch (error) {
            if (preparingDatabase) { throw error; }
            return fallback(clientFailureReason(error, reason));
        }
    };
    const managed = new VanessaManagedRun({ start: startConfigured,
        currentGeneration: () => !disposed && session.snapshot.status === 'ready' && session.snapshot.capabilities ? session.snapshot.generation : undefined,
        settingsRevision: async () => {
            // A single get_va_settings item carries the revision of the entire session.
            const reply = await session.readLibraryCatalogs();
            return reply.ok && !reply.errors.length ? reply.revision : undefined;
        },
        canApplySettings,
        chooseSession: async (canApply, spprTestName, accepted) => {
            if (!spprTestName) { return chooseTestSettings(canApply, true); }
            const caps = session.snapshot.capabilities;
            const canRun = caps?.runFeature.supported && caps.runAll.supported;
            const choices = [...(canRun ? [{
                label: vscode.l10n.t('Prepare infobase and run in the connected Vanessa…'),
                detail: vscode.l10n.t('Choose the infobase, review JSON and update the test clients without restarting Vanessa.'),
                action: 'prepare' as const
            }] : []), {
                label: vscode.l10n.t('Prepare test infobase and start a new Vanessa MCP session…'),
                detail: vscode.l10n.t('Choose the infobase, restore an etalon DT or update the configuration. The current manager stays open.'),
                action: 'configured' as const
            }, ...(canRun && canApply && !accepted ? [{
                label: vscode.l10n.t('Apply test JSON to this session…'),
                detail: vscode.l10n.t('Review settings and run with the current test clients, without preparing an infobase.'),
                action: 'apply' as const
            }] : []), ...(canRun ? [{
                label: vscode.l10n.t('Run with current session settings'),
                detail: vscode.l10n.t('Use the connected Vanessa and its test clients without preparing an infobase.'),
                action: 'current' as const
            }] : [])];
            const selection = await kotUi.showQuickPick(choices, {
                title: vscode.l10n.t('Run complete SPPR test "{0}"', spprTestName),
                placeHolder: canRun ? vscode.l10n.t('Choose how to prepare the test infobase.')
                    : vscode.l10n.t('This session does not support running a complete feature.'),
                ignoreFocusOut: true
            });
            return selection?.action ?? 'cancelled';
        },
        prepareSession,
        applySettings,
        beforeRun: options.checkProjectLibraries ? (request, configured) => options.checkProjectLibraries!(
            { uri: vscode.Uri.file(request.filePath).toString(), text: request.sourceText }, request.isCurrent, configured) : undefined,
        run: async (filePath, sourceText, isCurrent, breakpointLines) => {
            const generation = session.snapshot.generation;
            // The client catalog can take the local lease as soon as a new session reports Ready.
            const acquire = <T>(work: () => Promise<T>) => acquireVanessaControl(() => {
                if (disposed || session.snapshot.generation !== generation) {
                    throw new Error(vscode.l10n.t('The Vanessa connection changed. Run the test again.'));
                }
                return work();
            }, () => session.snapshot.status !== 'ready' || !!session.snapshot.runActive);
            if (breakpointLines?.length) {
                await acquire(() => session.synchronizeBreakpoints(filePath, breakpointLines, isCurrent, sourceText));
            }
            const log = runLogPath();
            if (!log && options.trackRun && unlinkedLogWarningGeneration !== session.snapshot.generation) {
                unlinkedLogWarningGeneration = session.snapshot.generation;
                void kotUi.showWarningMessage(vscode.l10n.t('This Vanessa session has no linked execution log. For live step highlighting, select Execution log… in the Vanessa menu or start a managed session.'));
            }
            const finish = options.trackRun?.(filePath, log);
            let passed = false;
            try {
                await acquire(() => session.run('runFeature', filePath, 1, sourceText, isCurrent));
                const status = session.snapshot.execution?.status;
                passed = status === 'passed';
                return status === 'running' ? 'unknown' : status ?? 'unknown';
            } finally { await finish?.(passed); }
        }
    });
    const resume = async () => {
        const execution = session.snapshot.execution;
        if (!execution || execution.stopReason !== 'breakpoint' || execution.status !== 'stopped' || !execution.currentLineNumber) {
            throw new Error(vscode.l10n.t('Continue requires a confirmed breakpoint stop in this feature.'));
        }
        const source = await fs.readFile(execution.filePath, 'utf8'); const generation = session.snapshot.generation;
        const finish = options.trackRun?.(execution.filePath, runLogPath(), session);
        let passed = false;
        try {
            await session.run('resume', execution.filePath, execution.currentLineNumber, source, () => generation === session.snapshot.generation);
            passed = session.snapshot.execution?.status === 'passed';
        } finally { await finish?.(passed); }
    };
    const chooseRunLog = async () => {
        if (session.busy || session.snapshot.status !== 'ready') { throw new Error(vscode.l10n.t('Vanessa is busy. Wait for the current command.')); }
        const generation = session.snapshot.generation;
        const files = await kotUi.showOpenDialog({ title: vscode.l10n.t('Select the execution log used by the current Vanessa session'),
            canSelectMany: false, canSelectFolders: false, filters: { Log: ['log', 'txt'] } });
        const file = files?.[0]; if (!file) { return; }
        if (file.scheme !== 'file' || !(await fs.stat(file.fsPath)).isFile()) { throw new Error(vscode.l10n.t('Select a local Vanessa execution log file.')); }
        if (session.snapshot.generation !== generation || session.busy || session.snapshot.status !== 'ready') { throw new Error(vscode.l10n.t('The Vanessa connection changed. Run the test again.')); }
        managedLog = { generation, path: file.fsPath };
    };
    const menu = async (connectionOnly = false) => {
        const snapshot = session.snapshot;
        const pending = pendingSettingsRestore;
        const endpoint = snapshot.capabilities ? snapshot.endpoint : undefined;
        const picked = await kotUi.showQuickPick([
            { label: vscode.l10n.t('Start managed Vanessa'), detail: vscode.l10n.t('Prepares MCP in the KOT service infobase and opens manual debug.'), action: start },
            { label: vscode.l10n.t('Attach to running Vanessa…'), action: attachPicker },
            ...(connectionOnly ? [
                { label: vscode.l10n.t('Legacy process / Debug launch…'), action: () => vscode.commands.executeCommand('kotTestToolkit.openVanessa') },
                { label: vscode.l10n.t('Saved Debug launch clients…'), action: () => vscode.commands.executeCommand('kotTestToolkit.configureVanessaDebugClients') },
                { label: vscode.l10n.t('Advanced live client actions…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.legacyClients') }
            ] : []),
            ...(!connectionOnly ? [
            { label: vscode.l10n.t('Test clients and saved connections…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.clients') },
            ...(snapshot.capabilities?.variablesRead.supported ? [{ label: vscode.l10n.t('Vanessa variables…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.variables') }] : []),
            ...(snapshot.capabilities?.settingsRead?.supported ? [{ label: vscode.l10n.t('Vanessa session settings…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.settings') }] : []),
            ...(pending && canRestore(pending) ? [{ label: vscode.l10n.t('Restore previous settings'), action: () => restoreSettings(pending) }] : []),
            { label: vscode.l10n.t('Diagnostics…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.diagnostics') },
            ...(snapshot.capabilities?.runtimeSearch.supported ? [{ label: vscode.l10n.t('Search runtime steps…'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.searchRuntimeSteps') }] : []),
            ...(snapshot.capabilities?.runtimeSyntax.supported ? [{ label: vscode.l10n.t('Check feature syntax in Vanessa'), action: () => vscode.commands.executeCommand('kotTestToolkit.vanessaControl.checkRuntimeSyntax') }] : []),
            ] : []),
            ...(snapshot.capabilities ? [
                ...(endpoint ? [
                    { label: vscode.l10n.t('Copy current MCP address'), detail: endpoint, action: () => vscode.env.clipboard.writeText(endpoint) },
                    ...(canShowLocalVanessaWindow(endpoint) ? [{ label: vscode.l10n.t('Show Vanessa window'), detail: endpoint, action: async () => {
                        if (session.snapshot.generation !== snapshot.generation) { return; }
                        if (!await showLocalVanessaWindow(endpoint)) {
                            void kotUi.showWarningMessage(vscode.l10n.t('Could not bring the Vanessa window for {0} to the foreground.', endpoint));
                        }
                    } }] : [])
                ] : []),
                { label: vscode.l10n.t('Execution log…'), detail: runLogPath() ?? vscode.l10n.t('Select an existing execution log for live step highlighting. This does not change Vanessa settings.'), action: chooseRunLog },
                { label: vscode.l10n.t('Refresh Vanessa tools'), action: async () => {
                    if (session.snapshot.generation !== snapshot.generation) { return; }
                    await session.refreshTools();
                    if (session.snapshot.generation === snapshot.generation && session.snapshot.capabilities?.state.supported) { await session.refreshState(); }
                } },
                ...(!connectionOnly ? [
                ...(snapshot.capabilities.state.supported ? [{ label: vscode.l10n.t('Refresh state'), action: () => session.refreshState() }] : []),
                ...(snapshot.capabilities.stop.supported ? [{ label: vscode.l10n.t('Stop execution'), action: () => session.stop() }] : []),
                ...(snapshot.execution?.status === 'stopped' && snapshot.execution.stopReason === 'breakpoint'
                    ? [{ label: vscode.l10n.t('Continue from breakpoint'), action: resume }] : []),
                ] : []),
                { label: vscode.l10n.t('Connection capabilities'), action: async () => {
                    await kotUi.showQuickPick(Object.entries(snapshot.capabilities!).map(([name, value]) => ({
                        label: `${value.supported ? '$(check)' : '$(circle-slash)'} ${name}`, description: value.reason
                    })), { title: vscode.l10n.t('Vanessa capabilities'), placeHolder: `${snapshot.server?.name ?? ''} ${snapshot.server?.version ?? ''}` });
                } },
                { label: vscode.l10n.t('Detach (keep Vanessa open)'), action: () => session.detach() }
            ] : []),
            { label: vscode.l10n.t('Configure endpoint authentication…'), action: async () => {
                const endpoint = await kotUi.showQuickPick(saved(), { title: vscode.l10n.t('Choose endpoint') });
                if (!endpoint) { return; }
                const token = await kotUi.showInputBox({ title: vscode.l10n.t('Bearer token (stored securely)'), password: true,
                    prompt: vscode.l10n.t('Leave empty to remove saved authentication.'), ignoreFocusOut: true });
                if (token === undefined) { return; }
                if (token) { await context.secrets.store(tokenKey(endpoint), token); } else { await context.secrets.delete(tokenKey(endpoint)); }
            } },
            { label: vscode.l10n.t('Forget endpoint…'), action: async () => {
                const endpoint = await kotUi.showQuickPick(saved(), { title: vscode.l10n.t('Forget endpoint') });
                if (endpoint) { await context.workspaceState.update(ENDPOINTS, saved().filter(value => value !== endpoint)); await context.secrets.delete(tokenKey(endpoint)); }
            } }
        ], { title: vscode.l10n.t(connectionOnly ? 'Vanessa connection settings' : 'Control Vanessa'), placeHolder: labels[snapshot.status], matchOnDetail: true });
        await picked?.action();
    };
    context.subscriptions.push(status, session.onDidChange(changed),
        tabGroups.onDidChangeTabs(({ closed }) => {
            const pending = pendingSettingsRestore;
            if (!pending || !isCurrentRestore(pending) || !closed.some(tab => matchesFeatureTab(tab, pending.filePath)) || isFeatureOpen(pending.filePath)) { return; }
            pending.reminder = 'close';
            showRestoreReminder();
        }),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.connect', () => report(connect)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.connectionSettings', () => report(() => menu(true))),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl', () => report(menu)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.attach', () => report(attachPicker)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.start', () => report(start)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.stop', () => report(() => session.stop())),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.resume', () => report(resume)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.detach', () => report(() => { cancelDiscovery(); launchCancellation?.abort(); return session.detach(); })),
        { dispose: () => { disposed = true; pendingSettingsRestore = undefined; cancelDiscovery(); launchCancellation?.abort(); clearTimeout(initialDiscovery); clearInterval(timer); void session.detach(); } });
    const timer = setInterval(() => {
        if (disposed || refreshing || session.snapshot.status === 'connecting' || !session.snapshot.capabilities?.state.supported) { return; }
        refreshing = true;
        void session.refreshState().catch(() => undefined).finally(() => { refreshing = false; });
    }, 1_000);
    timer.unref(); changed(session.snapshot);
    const initialDiscovery = setTimeout(() => {
        if (activationAttempted || disposed || !trusted()) { return; }
        activationAttempted = true;
        const generation = session.snapshot.generation;
        void (async () => {
            const result = await autoConnect(false);
            const current = () => !disposed && !launching && trusted() &&
                session.snapshot.generation === generation && !session.snapshot.capabilities && autoStartEnabled();
            if (result === 'none' && current() && await options.canAutoStart?.() === true && current()) { await startConfigured(options.autoLaunch ?? options.launch); }
        })().catch(() => undefined);
    }, 500);
    initialDiscovery.unref();
    return { session, ensureConnected, ensureAgentConnected, manager, runLogPath, applyCompiledSettings, prepareCompiledRunSettings, runFeature: request => managed.run({ ...request,
        breakpointLines: Object.freeze([...session.ownedBreakpointsForSource(request.filePath, request.sourceText)]) }) };
}
