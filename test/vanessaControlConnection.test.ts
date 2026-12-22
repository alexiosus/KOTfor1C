import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { assessVanessaControlCapabilities, normalizeVanessaControlEndpoint, sameVanessaFeaturePath } from '../src/vanessaControlProtocol';
import { discoverVanessaControlEndpoints, localOneCListener } from '../src/vanessaControlDiscovery';
import { VanessaManagedRun, type VanessaManagedRunSettings } from '../src/vanessaControlManagedRun';
import { VanessaControlSession } from '../src/vanessaControlSession';
import * as controlLease from '../src/vanessaControlLease';
import * as runtimeSettings from '../src/vanessaControlSettings';
import * as settingsImport from '../src/vanessaControlSettingsImport';
import { VanessaRuntimeVariables } from '../src/vanessaControlVariables';
import * as redaction from '../src/vanessaControlRedaction';
import * as runClients from '../src/vanessaRunClients';
import * as infobaseConnection from '../src/oneCInfobaseConnection';
import { prepareVanessaClientProfile, type VanessaClientProfile, type VanessaRuntimeClients } from '../src/vanessaControlClients';

function harness(live: readonly string[], candidatePorts = [6000, 7000], autoAttach = true,
    startupOptions: { autoStart?: boolean; canAutoStart?: boolean; trusted?: boolean; recoveredLog?: string; useCurrent?: boolean;
        useTestJson?: boolean; supportsTestJson?: boolean; confirmSettings?: boolean; editAfterRun?: boolean; skippedSetting?: string;
        unchangedWithWarnings?: boolean; afterPreview?: () => void; spprChoice?: 'current' | 'configured' | 'apply' | 'prepare' | 'cancel';
        clients?: Pick<VanessaRuntimeClients, 'list' | 'close' | 'apply'>; confirmPreparation?: string; allowNew?: boolean;
        settingsSelection?: { settings: boolean; globals: boolean }; failVariable?: string; typedVariables?: boolean; changedCollection?: boolean;
        componentRestart?: boolean;
        legacyRun?: { file: string; text: string; readClients(): Promise<void>; calls: Array<{ name: string; args: Record<string, unknown> }> } } = {}) {
    const legacy = startupOptions.legacyRun;
    const liveVersion = legacy ? '1.2.043.45' : startupOptions.supportsTestJson || startupOptions.useTestJson ? '1.2.043.47' : undefined;
    const tools = liveVersion ? JSON.parse(fs.readFileSync(`test/fixtures/vanessa-control/${liveVersion}/tools.live.json`, 'utf8')).tools
        : [{ name: 'get_vanessa_automation_state', inputSchema: { type: 'object', properties: {} } },
        { name: 'get_editor_state', inputSchema: { type: 'object', properties: { includeContent: { type: 'boolean' } } } }];
    if (startupOptions.typedVariables) {
        tools.find((tool: { name: string }) => tool.name === 'manage_variables').inputSchema.properties.value.type = ['string', 'number', 'boolean'];
    }
    const commands = new Map<string, () => Promise<unknown>>(); const inspected: string[] = []; const attached: string[] = [];
    const state = new Map<string, unknown>(); const prompts: unknown[][] = []; const errors: string[] = [];
    const contexts = new Map<string, unknown>();
    const tracked: Array<{ file: string; log?: string }> = [];
    const progressTitles: string[] = [];
    const focused: string[] = []; const clipboard: string[] = [];
    const timers: Array<{ callback(): void; delay: number; active: boolean; unref(): void }> = [];
    const listeners: Array<(snapshot: unknown) => void> = [];
    const subscriptions: Array<{ dispose(): void }> = []; let launches = 0; let trusted = startupOptions.trusted !== false; let informationPrompts = 0;
    const settingsCalls: Record<string, unknown>[] = [];
    const variableWrites: Record<string, unknown>[] = [];
    const restoreWarnings: Array<{ message: string; detail?: string }> = [];
    const warningMessages: string[] = [];
    const runEvents: string[] = [];
    const sessionChoices: string[][] = [];
    const reportColumns: Array<number | undefined> = [];
    const settingsReports: runtimeSettings.VanessaSettingsReply[] = [];
    const globalsReports: Array<settingsImport.VanessaGlobalsReview | undefined> = [];
    const globalValues = new Map<string, string>();
    const globalsAtRun: Array<Record<string, string>> = [];
    const settingPath = startupOptions.componentRestart ? 'ИспользоватьКомпонентуVanessaExt' : 'RunningScripts.stoponerror';
    let settingValue = 'false'; let revision = 1;
    const restoreOffers: Array<{ message: string; choose(answer: string): void }> = [];
    class TextTabInput {
        readonly uri: { scheme: 'file'; fsPath: string };
        constructor(fsPath: string) { this.uri = { scheme: 'file', fsPath }; }
    }
    const tab = (file: string) => ({ input: new TextTabInput(file) });
    let openTabs: ReturnType<typeof tab>[][] = [];
    let tabsChanged: (event: { closed: ReturnType<typeof tab>[] }) => void;
    let menuChoice: string | undefined;
    const status: any = { show() {}, hide() {}, dispose() {} };
    let resolvePorts: () => Promise<readonly number[]> = async () => candidatePorts;
    let initial!: () => void;
    const noop = () => ({ dispose() {} });
    class Session {
        busy = false;
        snapshot: any = { generation: 0, status: 'detached' };
        onDidChange(listener: typeof listeners[number]) { listeners.push(listener); return noop(); }
        async attach(_transport: unknown, endpoint: string) {
            attached.push(endpoint); this.snapshot = { generation: this.snapshot.generation + 1, status: 'ready', endpoint, capabilities: assessVanessaControlCapabilities(tools) };
            for (const notify of listeners) { notify(this.snapshot); }
        }
        async detach() { this.snapshot = { generation: this.snapshot.generation + 1, status: 'detached' }; for (const notify of listeners) { notify(this.snapshot); } }
        async refreshState() {}
        async readLibraryCatalogs() { return { ok: true, errors: [], revision }; }
        async withTestClientControl<T>(work: (clients: typeof startupOptions.clients) => Promise<T>) { return work(startupOptions.clients); }
        ownedBreakpointsForSource() { return []; }
        async run() {
            runEvents.push(`run with ${settingValue}`);
            globalsAtRun.push(Object.fromEntries(globalValues));
            if (startupOptions.editAfterRun) { settingValue = 'newer value'; }
            this.snapshot.execution = { status: 'passed' };
        }
        async withSettingsControl<T>(work: (settings: runtimeSettings.VanessaRuntimeSettings) => Promise<T>, current: () => boolean) {
            assert.equal(this.busy, false);
            return work(new runtimeSettings.VanessaRuntimeSettings(async (_name, args) => {
                assert.ok(current());
                settingsCalls.push(args);
                const action = String(args.action); const dryRun = args.dry_run === true;
                if (action === 'set') { assert.equal(args.expected_current_value, settingValue); settingValue = String(args.value); revision++; }
                if (action === 'apply' && !dryRun && !startupOptions.unchangedWithWarnings) { settingValue = 'true'; revision++; }
                const changed = action === 'list' || startupOptions.unchangedWithWarnings ? [] : [settingPath];
                if (action === 'apply' && startupOptions.changedCollection) { changed.push('Libraries'); }
                const parameters = action === 'apply' ? JSON.parse(String(args.parameters_json)) : {};
                const skipped = startupOptions.skippedSetting;
                const ignored = skipped && Object.hasOwn(parameters, skipped) ? [{ key: skipped, message: 'Enabling setting is disabled.' }] : [];
                const warnings = startupOptions.unchangedWithWarnings ? ['Restart required for VanessaExt'] : [];
                return { content: [{ type: 'text', text: JSON.stringify({ ok: true, revision, errors: [], warnings, ignored,
                    out_of_scope: Object.hasOwn(parameters, 'GlobalVars') ? ['GlobalVars'] : [], changed, applied: action === 'apply' ? [settingPath] : changed, dry_run: dryRun,
                    items: [{ key: startupOptions.componentRestart ? 'ИспользоватьКомпонентуVanessaExt' : 'stoponerror', path: settingPath,
                        synonym: startupOptions.componentRestart ? 'Use VanessaExt add-in' : 'Stop on error',
                        current: settingValue, current_present: true, settable: true, type: 'boolean', requires_restart: startupOptions.componentRestart === true },
                        { key: 'Libraries', path: 'Libraries', synonym: 'Library directories', current: settingValue === 'true' ? 'new' : 'old',
                            current_present: true, settable: true, type: 'array' }] }) }] };
            }));
        }
        async withVariableControl<T>(work: (variables: VanessaRuntimeVariables) => Promise<T>, current: () => boolean) {
            return work(new VanessaRuntimeVariables({ isCurrent: current, valueTypes: this.snapshot.capabilities?.variablesWrite.valueTypes, request: async args => {
                if (args.action === 'set') {
                    assert.equal(args.is_global, true);
                    if (args.name === startupOptions.failVariable) { throw new Error('Rejected variable'); }
                    variableWrites.push({ ...args });
                    const value = args.value === false ? 'Нет' : String(args.value);
                    globalValues.set(String(args.name), value);
                    return { content: [{ type: 'text', text: `# Переменная установлена\n\n- Имя: ${args.name}\n- Значение: ${value}` }] };
                }
                const rows = [...globalValues].map(([name, value]) => `- \`${name}\` = ${value}`);
                const text = ['# Переменные контекста', '## Сохраняемый контекст ($$var$$)', ...(rows.length ? rows : ['Переменных нет.'])].join('\n');
                return { content: [{ type: 'text', text }] };
            } }));
        }
    }
    class Transport {
        endpoint = '';
        private opened = false;
        async initialize(endpoint: string) {
            inspected.push(endpoint); this.endpoint = endpoint;
            if (!live.includes(endpoint)) { throw new Error('closed'); }
            return legacy ? { name: 'Vanessa Automation', version: '1.2.043.45' } : undefined;
        }
        async listTools() { return tools; }
        async dispose() {}
        async callTool(name: string, args: Record<string, unknown>) {
            assert.ok(legacy);
            legacy.calls.push({ name, args });
            const reply = (text: string) => ({ content: [{ type: 'text', text }] });
            if (name === 'get_vanessa_automation_state') {
                return reply(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/state-running.ru.md', 'utf8').replace('Выполнение сценариев: да', 'Выполнение сценариев: нет'));
            }
            if (name === 'manage_test_client_profiles') {
                await legacy.readClients();
                return reply("# Список профилей клиентов тестирования\n\nПрофили не настроены. Добавьте профиль на вкладке 'Клиенты тестирования' в настройках VA.");
            }
            if (name === 'open_feature_file') { this.opened = true; }
            if (name === 'get_editor_state' && this.opened) {
                return reply(`# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${legacy.file}\n\n## Активный документ\n- Строка: 1\n\n### Содержимое\n\`\`\`gherkin\n${legacy.text}\n\`\`\``);
            }
            if (name === 'run_scenario') { return reply(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/run-passed.live.ru.md', 'utf8')); }
            return reply('');
        }
    }
    const module = { exports: {} as Record<string, unknown> };
    const ts = require('typescript') as typeof import('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlConnection.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
    { module, exports: module.exports, AbortController, URL, Error,
        setTimeout: (callback: () => void, delay: number) => { if (delay === 500) { initial = callback; } const timer = { callback, delay, active: true, unref() {} }; timers.push(timer); return timer; },
        clearTimeout: (timer?: { active: boolean }) => { if (timer) { timer.active = false; } },
        setInterval: () => ({ unref() {} }), clearInterval() {},
        require: (name: string) => {
            if (name === 'node:fs/promises' && legacy) { return { ...fs.promises, readFile: async (file: string) => {
                assert.equal(file, legacy.file);
                return legacy.text;
            } }; }
            if (name === './kotInteraction') { return nativeInteraction; }
            if (name === 'vscode') { return { l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/gu, (_token, index) => String(args[Number(index)])) }, StatusBarAlignment: { Left: 1 }, ProgressLocation: { Notification: 1 }, TabInputText: TextTabInput,
                ViewColumn: { One: 1, Two: 2 },
                workspace: { get isTrusted() { return trusted; }, getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'autoAttach' ? autoAttach : key === 'autoStart' ? startupOptions.autoStart ?? false : fallback }) },
                env: { clipboard: { writeText: async (value: string) => { clipboard.push(value); } } },
                window: { createStatusBarItem: () => status,
                    tabGroups: { get all() { return openTabs.map(tabs => ({ tabs })); },
                        onDidChangeTabs: (listener: typeof tabsChanged) => { tabsChanged = listener; return noop(); } },
                    showQuickPick: async (items: Array<{ label?: string; action?: string }>) => {
                        prompts.push(items);
                        if (startupOptions.spprChoice && items.some(item => item.action === 'configured')) {
                            return items.find(item => item.action === startupOptions.spprChoice);
                        }
                        return menuChoice === undefined ? items[1] : items.find(item => item.label === menuChoice);
                    },
                    showInputBox: async () => { throw new Error('Unexpected endpoint input'); }, showErrorMessage: (error: string) => errors.push(error),
                    showInformationMessage: async (message: string, options: unknown, ...actions: string[]) => {
                        informationPrompts++;
                        if (options === 'Restore previous settings') {
                            runEvents.push('offer restore');
                            return new Promise(resolve => { restoreOffers.push({ message, choose: resolve }); });
                        }
                        if (typeof options === 'object') { sessionChoices.push(actions); }
                        if (startupOptions.useTestJson && actions.includes('Apply test JSON to this session…')) { return 'Apply test JSON to this session…'; }
                        return startupOptions.useCurrent && actions.includes('Run with current session settings') ? 'Run with current session settings' : undefined;
                    },
                    showWarningMessage: (message: string, options?: string | { detail: string }, ...actions: string[]) => {
                        warningMessages.push(message);
                        if (options === 'Details') { restoreWarnings.push({ message }); return options; }
                        if (typeof options === 'object') { restoreWarnings.push({ message, detail: options.detail }); }
                        if (startupOptions.confirmPreparation && actions.includes(startupOptions.confirmPreparation)) { return startupOptions.confirmPreparation; }
                        if (startupOptions.allowNew && actions.includes('Start a new Vanessa MCP session')) { return 'Start a new Vanessa MCP session'; }
                        return undefined;
                    },
                    withProgress: async (options: { title: string }, work: (progress: unknown, token: unknown) => Promise<unknown>) => { progressTitles.push(options.title); return work({}, { onCancellationRequested: noop, isCancellationRequested: false }); } },
                commands: { registerCommand: (name: string, handler: () => Promise<unknown>) => { commands.set(name, handler); return noop(); },
                    executeCommand: async (command: string, key: string, value: unknown) => { if (command === 'setContext') { contexts.set(key, value); } } } }; }
            if (name === './vanessaControlSession') { return { VanessaControlSession: legacy ? VanessaControlSession : Session }; }
            if (name === './vanessaControlTransport') { return { VanessaControlHttpTransport: Transport }; }
            if (name === './vanessaControlProtocol') { return { assessVanessaControlCapabilities, normalizeVanessaControlEndpoint, sameVanessaFeaturePath }; }
            if (name === './vanessaControlRedaction') { return redaction; }
            if (name === './vanessaControlReadiness') { return { awaitVanessaControlReady: async (attach: () => Promise<unknown>) => attach() }; }
            if (name === './vanessaControlLease') { return controlLease; }
            if (name === 'node:net') { return { createServer: () => ({ once() {}, listen(_port: number, _host: string, ready: () => void) { ready(); }, address: () => ({ port: 8888 }), close(done: () => void) { done(); } }) }; }
            if (name === './vanessaControlManagedRun') { return { VanessaManagedRun }; }
            if (name === './vanessaRunClients') { return runClients; }
            if (name === './oneCInfobaseConnection') { return infobaseConnection; }
            if (name === './vanessaControlSettings') { return runtimeSettings; }
            if (name === './vanessaControlSettingsImport') { return settingsImport; }
            if (name === './vanessaControlSettingsReport') { return { VanessaSettingsReport: class {
                async select(preview: runtimeSettings.VanessaSettingsReply, _items: unknown, _current: unknown,
                    options: { settings: boolean; globals?: settingsImport.VanessaGlobalsReview }, _label: unknown, column?: number) {
                    settingsReports.push(preview); globalsReports.push(options.globals);
                    reportColumns.push(column); runEvents.push('confirm preview');
                    if (startupOptions.confirmSettings === false) { return; }
                    startupOptions.afterPreview?.();
                    return startupOptions.settingsSelection ?? { settings: options.settings, globals: !!options.globals?.changed.length };
                }
                show(result: runtimeSettings.VanessaSettingsReply, _items: unknown, _phase: unknown, _label: unknown, _column: unknown,
                    options?: { globals?: settingsImport.VanessaGlobalsReview }) {
                    settingsReports.push(result); globalsReports.push(options?.globals);
                }
                unconfirmed() { runEvents.push('unconfirmed'); }
                dispose() {}
            } }; }
            if (name === './vanessaControlDiscovery') {
                return { discoverVanessaControlEndpoints, localOneCListener,
                    localOneCListeners: async () => (await resolvePorts()).map(port => ({ host: '127.0.0.1', port, pid: port + 1, title: 'Vanessa Automation' })),
                    canShowLocalVanessaWindow: (endpoint: string) => new URL(endpoint).hostname === '127.0.0.1',
                    showLocalVanessaWindow: async (endpoint: string) => { focused.push(endpoint); return true; } };
            }
            return require(name);
        } });
    const register = module.exports.registerVanessaControl as (...args: unknown[]) => { ensureConnected(): Promise<boolean>; ensureAgentConnected(): Promise<boolean>;
        manager(action: 'list' | 'connect' | 'start', endpoint?: string): Promise<unknown>;
        runLogPath(): string | undefined; session: Session; runFeature(request: Parameters<VanessaManagedRun['run']>[0]): ReturnType<VanessaManagedRun['run']>;
        applyCompiledSettings(source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string): Promise<void>;
        prepareCompiledRunSettings(source: VanessaManagedRunSettings, isCurrent: () => boolean, filePath: string, sourceColumn?: number):
            Promise<{ proceed: boolean; applied?: boolean; offerRestore?: () => void }> };
    const control = register({ subscriptions, workspaceState: { get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
        update: async (key: string, value: unknown) => { state.set(key, value); } }, secrets: { get: async () => undefined } },
    { managedRunLog: (port: number) => port === 8888 ? '/own/manager.log' : undefined,
        attachedRunLog: async () => startupOptions.recoveredLog, trackRun: (file: string, log?: string) => { tracked.push({ file, log }); return async () => {}; },
        launch: async () => { launches++; return true; }, canAutoStart: () => startupOptions.canAutoStart !== false });
    return { ...control, prompts, inspected, attached, errors, state, contexts, commands, status, tracked, progressTitles,
        settingsCalls, variableWrites, runEvents, sessionChoices, reportColumns, settingsReports, globalsReports, globalValues, globalsAtRun, restoreOffers, restoreWarnings, warningMessages, focused, clipboard,
        chooseRestore: () => restoreOffers.at(-1)!.choose('Restore previous settings'),
        closeTab: (closed: string, remaining: string[][] = []) => {
            openTabs = remaining.map(group => group.map(tab));
            tabsChanged({ closed: [tab(closed)] });
        },
        chooseMenuItem: async (label: string) => {
            menuChoice = label;
            try { await commands.get('kotTestToolkit.vanessaControl')!(); } finally { menuChoice = undefined; }
        },
        setting: () => settingValue, reviseSettings: () => { revision++; },
        expireHealthCheck: () => { const timer = timers.find(timer => timer.active && timer.delay === 3_000); assert.ok(timer); timer.callback(); },
        notify: (snapshot: unknown) => { for (const listener of listeners) { listener(snapshot); } }, setPorts: (value: typeof resolvePorts) => { resolvePorts = value; },
        launches: () => launches, informationPrompts: () => informationPrompts, trust: (value: boolean) => { trusted = value; },
        dispose: () => { for (const disposable of subscriptions) { disposable.dispose(); } },
        startup: async () => { initial(); for (let n = 0; n < 20; n++) { await new Promise<void>(resolve => setImmediate(resolve)); } } };
}

test('disconnected full SPPR run prepares and attaches the project MCP manager before running once', async () => {
    const h = harness([], [], false, { supportsTestJson: true });
    try {
        const ports: number[] = [];
        const result = await h.runFeature({ filePath: 'sales.feature', sourceText: 'sales', spprTestName: 'Sales',
            configurationKey: 'sales', isCurrent: () => true, launch: async port => {
                assert.equal(h.runEvents.length, 0);
                ports.push(port); return true;
            } });
        assert.equal(result, 'passed');
        assert.deepEqual(ports, [8888]);
        assert.deepEqual(h.attached, ['http://127.0.0.1:8888/mcp']);
        assert.equal(h.runEvents.length, 1);
        assert.equal(h.prompts.length, 0);
    } finally { h.dispose(); }
});

test('full SPPR preparation remains available with accepted JSON and cancellation preserves the manager', async () => {
    for (const spprChoice of ['current', 'configured', 'cancel'] as const) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { supportsTestJson: true, spprChoice });
        try {
            await h.ensureConnected();
            const settings = { parameters: '{"stoponerror":true}', basePath: '/own', configurationKey: 'own' };
            await h.applyCompiledSettings(settings, () => true, 'own.feature');
            const ports: number[] = [];
            const result = await h.runFeature({ filePath: 'own.feature', sourceText: 'own', spprTestName: 'Own',
                configurationKey: 'own', settings, isCurrent: () => true, launch: async port => { ports.push(port); return true; } });
            assert.equal(result, spprChoice === 'cancel' ? 'cancelled' : 'passed');
            assert.deepEqual(Array.from(h.prompts.at(-1)!, (item: any) => item.action), ['prepare', 'configured', 'current']);
            assert.deepEqual(ports, spprChoice === 'configured' ? [8888] : []);
            assert.equal(h.attached.length, spprChoice === 'configured' ? 2 : 1);
            assert.equal(h.tracked.length, spprChoice === 'cancel' ? 0 : 1);
        } finally { h.dispose(); }
    }
});

test('preparing an SPPR database in the current manager confirms clients, applies settings and verifies the target', async t => {
    for (const mode of ['success', 'cancel', 'reset cancelled', 'preview cancelled', 'unconfirmed', 'fallback', 'strings only', 'full JSON', 'stale']) {
        await t.test(mode, async () => {
            const events: string[] = [];
            let row: VanessaClientProfile = { name: 'Demo', synonym: '', connection: 'File="C:/Old";', pid: 21, windowHandle: '42',
                connected: true, clientType: 'Тонкий', computerName: 'localhost', port: 48000, additionalParameters: '/N"Old"' };
            const parameters = JSON.stringify({ БазаID: 'Etalon', stoponerror: true, GlobalVars: { Company: 'Own', Count: 3 },
                КлиентыТестирования: [{ Имя: 'Demo', ПутьКИнфобазе: row.connection, ДопПараметры: '/N"New" /P"fixture-secret"',
                    ИмяКомпьютера: 'localhost', ТипКлиента: 'Тонкий', ПортЗапускаТестКлиента: '48000' }] });
            const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, {
                spprChoice: 'prepare', supportsTestJson: true, typedVariables: !['strings only', 'full JSON'].includes(mode),
                confirmSettings: mode !== 'preview cancelled', allowNew: mode === 'fallback',
                confirmPreparation: mode === 'cancel' ? undefined : mode === 'strings only' ? 'Run with supported variables'
                    : mode === 'full JSON' ? 'Use full JSON in a new session' : 'Prepare and run',
                afterPreview: () => { if (mode === 'stale') { row = { ...row, pid: 22 }; } },
                clients: {
                    async list() { return [row]; },
                    async close(name, expected) {
                        assert.equal(name, row.name); assert.equal(expected?.pid, 21);
                        events.push('close'); row = { ...row, connected: false };
                    },
                    async apply(client, _ignore, previous) {
                        assert.equal(previous?.connection, row.connection);
                        assert.equal(client.infobase, 'C:/New');
                        assert.equal(client.password, 'fixture-secret');
                        assert.equal(h.setting(), 'true');
                        assert.equal(h.globalValues.get('Company'), 'Own');
                        events.push('edit');
                        const fields = prepareVanessaClientProfile(client, true).fields;
                        if (!['unconfirmed', 'fallback'].includes(mode)) {
                            row = { ...row, connection: fields.infobase_path, additionalParameters: fields.additional_parameters };
                        }
                        return { applied: true, unsupportedFields: [] };
                    }
                }
            });
            try {
                await h.ensureConnected();
                const outcome = await h.runFeature({ filePath: 'own.feature', spprTestName: 'Sales', configurationKey: 'own',
                    sourceText: 'own', settings: { parameters, basePath: '/own', configurationKey: 'own' }, isCurrent: () => true,
                    planInfobase: async () => ({ target: 'C:/New', changesDatabase: true,
                        confirm: async () => mode !== 'reset cancelled', prepare: async () => { events.push('prepare'); } }),
                    launch: async (port, prepared) => { assert.equal(port, 8888); events.push(prepared ?? 'fresh'); return true; }
                });
                const accepted = ['success', 'strings only', 'fallback', 'full JSON'].includes(mode);
                assert.equal(outcome, accepted ? 'passed' : 'cancelled', JSON.stringify(h.restoreWarnings));
                assert.equal(h.tracked.length, accepted ? 1 : 0);
                assert.equal(h.attached.length, ['fallback', 'full JSON'].includes(mode) ? 2 : 1);
                assert.doesNotMatch(JSON.stringify([h.restoreWarnings, h.settingsCalls]), /fixture-secret|КлиентыТестирования/u);
                if (mode === 'full JSON') { assert.deepEqual(events, ['fresh']); }
                else if (['cancel', 'reset cancelled', 'preview cancelled', 'stale'].includes(mode)) {
                    assert.deepEqual(events, []); assert.equal(h.setting(), 'false');
                } else {
                    assert.deepEqual(events, ['close', 'prepare', 'edit', ...(mode === 'fallback' ? ['C:/New'] : [])]);
                    assert.equal(h.globalValues.get('Count'), mode === 'strings only' ? undefined : '3');
                }
            } finally { h.dispose(); }
        });
    }
});

test('SPPR preparation allows shared ports of disconnected profiles and identifies connected conflicts', async t => {
    for (const mode of ['disconnected', 'connected', 'connects during preview', 'connects during preparation', 'connects after edit', 'connects before run']) {
        await t.test(mode, async () => {
            let row: VanessaClientProfile = { name: 'Administrator', synonym: '', connection: 'File="C:/Old";',
                port: 1538, connected: false, clientType: 'Тонкий', computerName: 'localhost', windowHandle: '', additionalParameters: '' };
            const previous = { ...row, name: 'KOT-Previous-Administrator', connection: 'File="C:/Other";', port: 48000, connected: mode === 'connected' };
            const parameters = JSON.stringify({ stoponerror: true, КлиентыТестирования: [{ Имя: row.name,
                ПутьКИнфобазе: row.connection, ДопПараметры: '/N"Admin" /P"fixture-secret"',
                ИмяКомпьютера: 'localhost', ТипКлиента: 'Тонкий', ПортЗапускаТестКлиента: 48000 }] });
            const events: string[] = [];
            let readsAfterEdit = 0;
            const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, {
                spprChoice: 'prepare', supportsTestJson: true, confirmPreparation: 'Prepare and run',
                afterPreview: () => { if (mode === 'connects during preview') { previous.connected = true; } },
                clients: {
                    async list() {
                        if (events.includes('edit') && ++readsAfterEdit === 2 && mode === 'connects before run') { previous.connected = true; }
                        return [row, previous];
                    },
                    async close() { assert.fail('Unexpected client closure'); },
                    async apply(client, _ignore, expected) {
                        assert.equal(expected?.name, row.name);
                        events.push('edit');
                        const fields = prepareVanessaClientProfile(client, true).fields;
                        row = { ...row, port: client.port, connection: fields.infobase_path, additionalParameters: fields.additional_parameters };
                        if (mode === 'connects after edit') { previous.connected = true; }
                        return { applied: true, unsupportedFields: [] };
                    }
                }
            });
            try {
                await h.ensureConnected();
                const result = await h.runFeature({ filePath: 'own.feature', spprTestName: 'Sales', configurationKey: 'own', sourceText: 'own',
                    settings: { parameters, basePath: '/own', configurationKey: 'own' }, isCurrent: () => true,
                    planInfobase: async () => ({ target: 'C:/New', changesDatabase: true, confirm: async () => true,
                        prepare: async () => {
                            events.push('prepare');
                            if (mode === 'connects during preparation') { previous.connected = true; }
                        } }), launch: async () => assert.fail('Unexpected new manager') });
                assert.equal(result, mode === 'disconnected' ? 'passed' : 'cancelled');
                assert.equal(h.tracked.length, mode === 'disconnected' ? 1 : 0);
                const message = 'Port 48000 for test client "Administrator" is also assigned to connected Vanessa client "KOT-Previous-Administrator". Close that client or choose another port.';
                assert.equal(h.warningMessages.includes(message), mode !== 'disconnected');
                assert.doesNotMatch(JSON.stringify(h.warningMessages), /fixture-secret/u);
                if (['connected', 'connects during preview'].includes(mode)) {
                    assert.deepEqual(events, []);
                    assert.equal(h.setting(), 'false');
                } else { assert.deepEqual(events, mode === 'connects during preparation' ? ['prepare'] : ['prepare', 'edit']); }
            } finally { h.dispose(); }
        });
    }
});

test('a cold .45 compiled run waits for the client refresh before loading and starts the feature once', async () => {
    const file = 'C:\\Own\\test.feature';
    const text = 'Функционал: Фича\nСценарий: Проба\n    И Пауза 0';
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let reading!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness(['http://127.0.0.1:8888/mcp'], [], false, { legacyRun: { file, text, calls,
        readClients: () => { reading(); return gate; } } });
    const session = h.session as unknown as VanessaControlSession;
    let refresh: Promise<unknown> | undefined;
    const subscription = session.onDidChange(snapshot => {
        if (snapshot.status === 'ready') {
            subscription.dispose();
            refresh = session.withTestClientControl(clients => clients.list());
        }
    });
    try {
        const run = h.runFeature({ filePath: file, sourceText: text, isCurrent: () => true, configurationKey: 'compiled',
            launch: async port => { assert.equal(port, 8888); return true; } }).then(result => ({ result }), error => ({ error: String(error) }));
        await Promise.race([started, run.then(result => assert.fail(JSON.stringify(result)))]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(calls.some(call => call.name === 'open_feature_file'), false);
        release();
        assert.deepEqual(await run, { result: 'passed' });
        assert.deepEqual(calls.filter(call => ['load_features', 'open_feature_file', 'run_scenario'].includes(call.name)), [
            { name: 'load_features', args: { path: file } },
            { name: 'open_feature_file', args: { filePath: file } },
            { name: 'run_scenario', args: { mode: 'all' } }
        ]);
    } finally { release(); await refresh; subscription.dispose(); h.dispose(); }
});

test('a compiled test applies its JSON in .47 and can restore confirmed values after the run', async () => {
    for (const editAfterRun of [false, true]) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, editAfterRun });
        try {
            assert.equal(await h.ensureConnected(), true);
            const result = await h.runFeature({ filePath: 'own.feature', sourceText: 'own', isCurrent: () => true, configurationKey: 'own',
                settings: { parameters: '{"RunningScripts":{"stoponerror":true,"CloseSystemOnComplete":true},"textlogname":"different.log"}', basePath: '/own' },
                launch: async () => { throw new Error('Unexpected new process'); } });
            assert.equal(result, 'passed');
            assert.deepEqual(h.runEvents, ['confirm preview', 'run with true', 'offer restore']);
            const applies = h.settingsCalls.filter(call => call.action === 'apply');
            assert.equal(applies.length, 2);
            assert.deepEqual(applies.map(call => [call.dry_run, call.preserve_ci_flags, call.expected_revision]), [[true, true, 1], [false, true, 1]]);
            assert.equal(applies[1].parameters_json, '{"RunningScripts":{"stoponerror":true}}');
            h.chooseRestore();
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(h.setting(), editAfterRun ? 'newer value' : 'false');
            assert.equal(h.settingsCalls.some(call => call.action === 'set'), !editAfterRun);
            if (editAfterRun) { assert.match(h.restoreWarnings[1].detail!, /Stop on error — The value changed after the test settings were applied/u); }
        } finally { h.dispose(); }
    }
});

test('manual and managed JSON imports wait both before preview and after confirmation without replaying the import', async () => {
    for (const mode of ['manual', 'managed', 'stale']) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, afterPreview: () => {
            h.session.busy = true;
            setImmediate(() => { if (mode === 'stale') { h.reviseSettings(); } h.session.busy = false; });
        } });
        try {
            await h.ensureConnected();
            h.session.busy = true;
            setImmediate(() => { h.session.busy = false; });
            const settings = { parameters: '{"stoponerror":true}', basePath: '/own', configurationKey: 'own' };
            if (mode === 'manual') { await h.applyCompiledSettings(settings, () => true, 'own.feature'); }
            else {
                const outcome = await h.runFeature({ filePath: 'own.feature', sourceText: 'own', isCurrent: () => true,
                    configurationKey: 'own', settings, launch: async () => false });
                assert.equal(outcome, mode === 'stale' ? 'cancelled' : 'passed');
            }
            assert.deepEqual(h.settingsCalls.filter(call => call.action === 'apply').map(call => call.dry_run),
                mode === 'stale' ? [true] : [true, false]);
            assert.equal(h.runEvents.filter(e => e === 'confirm preview').length, 1);
            assert.equal(h.runEvents.filter(e => e.startsWith('run with')).length, mode === 'managed' ? 1 : 0);
            assert.equal(h.setting(), mode === 'stale' ? 'false' : 'true');
        } finally { h.dispose(); }
    }
});

test('compiled settings cannot enable VanessaExt after the manager has been launched without it', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, componentRestart: true });
    try {
        await h.ensureConnected();
        const settings = { parameters: '{"ИспользоватьКомпонентуVanessaExt":true}', basePath: '/own', configurationKey: 'component' };
        assert.equal((await h.prepareCompiledRunSettings(settings, () => true, 'own.feature')).proceed, false);
        await h.applyCompiledSettings(settings, () => true, 'own.feature');
        const applies = h.settingsCalls.filter(call => call.action === 'apply');
        assert.deepEqual(applies.map(call => call.dry_run), [true, true]);
        assert.equal(h.setting(), 'false');
        assert.equal(h.settingsReports.at(-1)?.ok, false);
        assert.match(String(h.settingsReports.at(-1)?.errors[0]), /requires restarting Vanessa/u);
        assert.ok(!h.runEvents.some(event => event.startsWith('run with')));
    } finally { h.dispose(); }
});

test('compiled settings can be applied to the existing session without running a feature', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, skippedSetting: 'КаталогВыгрузкиСППР' });
    try {
        const vaParams = { stoponerror: true, ИмяСборки: 'Example', КаталогВыгрузкиСППР: './results',
            СоздаватьПодкаталогВКаталогеAllureДляЭтойСборки: true,
            КлиентыТестирования: [{ ПутьКИнфобазе: 'client base' }] };
        const source = { parameters: JSON.stringify({ ...vaParams, СценарийНаименование: 'Scenario', кодпроцесса: '42',
            НастройкиСценарияНаименование: 'Test settings', БазаID: 'base-id', Ответственный: 'Owner',
            НесколькоСценариевВОдномФайле: true, ПутьКИнфобазе: 'manager base', ExecuteScenarios: true,
            ВыполнятьШагиАсинхронно: 'Ложь', GlobalVars: { Ответственный: 'Variable', NumberValue: 5 } }), basePath: 'C:/Own' };
        await h.applyCompiledSettings(source, () => true, 'own.feature');
        assert.equal(h.settingsCalls.length, 0);
        assert.equal(await h.ensureConnected(), true);
        await h.applyCompiledSettings(source, () => true, 'own.feature');
        assert.deepEqual(h.runEvents, ['confirm preview']);
        const applies = h.settingsCalls.filter(call => call.action === 'apply');
        const expectedParameters = { ...vaParams, ВыполнятьШагиАсинхронно: 'Ложь' };
        assert.deepEqual(applies.map(call => [call.dry_run, call.preserve_ci_flags, JSON.parse(String(call.parameters_json))]),
            [[true, true, expectedParameters], [false, true, expectedParameters]]);
        assert.equal(h.settingsReports.length, 2);
        for (const report of h.settingsReports) {
            assert.deepEqual(report.ignored, [{ key: 'КаталогВыгрузкиСППР', message: 'Enabling setting is disabled.' }]);
            assert.deepEqual(Array.from(report.out_of_scope), ['ПутьКИнфобазе', 'ExecuteScenarios']);
        }
        assert.deepEqual(h.globalsReports.map(report => report?.changed), [['Ответственный'], ['Ответственный']]);
        assert.deepEqual(h.globalsReports.map(report => report?.skipped), [['NumberValue'], ['NumberValue']]);
        assert.deepEqual(Object.fromEntries(h.globalValues), { Ответственный: 'Variable' });
        assert.equal(h.setting(), 'true');
    } finally { h.dispose(); }
});

test('partial restoration names the setting skipped during snapshot capture', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, changedCollection: true });
    try {
        await h.ensureConnected();
        assert.equal(await h.runFeature({ filePath: 'own.feature', sourceText: 'own', isCurrent: () => true,
            settings: { parameters: '{"stoponerror":true,"Libraries":["test"]}', basePath: '/own' }, launch: async () => false }), 'passed');
        h.chooseRestore();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.restoreWarnings[0].message, 'Restored 1 of 2 changed Vanessa settings.');
        assert.match(h.restoreWarnings[1].detail!, /Library directories — KOT cannot restore this type of setting through MCP/u);
        assert.doesNotMatch(h.restoreWarnings[1].detail!, /Stop on error|\bold\b|\bnew\b/u);
    } finally { h.dispose(); }
});

test('compiled settings use the advertised typed variable schema and write matching display values with their JSON types', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, typedVariables: true });
    try {
        await h.ensureConnected();
        h.globalValues.set('Count', '2');
        h.globalValues.set('Text', '2');
        await h.applyCompiledSettings({ parameters: '{"GlobalVars":{"Count":2,"Flag":false,"Text":"2","Unsafe":9007199254740993,"Array":[]}}', basePath: '/own' },
            () => true, 'own.feature');
        assert.deepEqual(h.variableWrites.map(row => [row.name, row.value]), [['Count', 2], ['Flag', false], ['Text', '2']]);
        assert.deepEqual(h.globalsReports.map(report => report?.changed), [['Count', 'Flag', 'Text'], ['Count', 'Flag', 'Text']]);
        assert.deepEqual(h.globalsReports.map(report => report?.skipped), [['Unsafe', 'Array'], ['Unsafe', 'Array']]);
    } finally { h.dispose(); }
});

test('the selected groups control writes before starting the test', async () => {
    for (const settingsSelection of [{ settings: false, globals: true }, { settings: true, globals: false }]) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, settingsSelection });
        try {
            await h.ensureConnected();
            h.globalValues.set('Customer', 'previous');
            const outcome = await h.runFeature({ filePath: 'own.feature', sourceText: 'own', isCurrent: () => true, configurationKey: 'own',
                settings: { parameters: '{"stoponerror":true,"GlobalVars":{"Customer":"selected"}}', basePath: '/own' }, launch: async () => false });
            assert.equal(outcome, 'passed');
            assert.equal(h.settingsCalls.some(call => call.action === 'apply' && call.dry_run === false), settingsSelection.settings);
            assert.deepEqual(h.globalsAtRun, [{ Customer: settingsSelection.globals ? 'selected' : 'previous' }]);
        } finally { h.dispose(); }
    }
});

test('a failed variable write stops the run and retains the report of confirmed changes', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true, failVariable: 'Second' });
    try {
        await h.ensureConnected();
        const outcome = await h.runFeature({ filePath: 'own.feature', sourceText: 'own', isCurrent: () => true, configurationKey: 'own',
            settings: { parameters: '{"stoponerror":true,"GlobalVars":{"First":"one","Second":"two","Third":"three"}}', basePath: '/own' },
            launch: async () => false });
        assert.equal(outcome, 'cancelled');
        assert.deepEqual(h.globalsAtRun, []);
        assert.deepEqual(Object.fromEntries(h.globalValues), { First: 'one' });
        assert.deepEqual(h.globalsReports.at(-1)?.changed, ['First']);
        assert.equal(h.settingsReports.at(-1)?.ok, false);
        assert.equal(h.restoreOffers.length, 1);
        h.chooseRestore();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.setting(), 'false');
        assert.deepEqual(Object.fromEntries(h.globalValues), { First: 'one' });
    } finally { h.dispose(); }
});

test('explicit Vanessa async settings take precedence over the legacy SPPR spelling', () => {
    for (const vaParams of [{ makestepsasync: false }, { RunningScripts: { makestepsasync: false } },
        { ВыполнениеСценариев: { ВыполнятьШагиАсинхронно: false } }]) {
        const { parameters } = runtimeSettings.prepareVanessaRunSettings(JSON.stringify({ ВыполнятьШагиАссинхронно: 'Истина', ...vaParams }));
        assert.deepEqual(JSON.parse(parameters), vaParams);
    }
});

test('confirmed JSON with warnings and no changes is shared by editor and manager until the session settings change', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, {
        supportsTestJson: true, unchangedWithWarnings: true, skippedSetting: 'Allure'
    });
    try {
        await h.ensureConnected();
        const settings = { parameters: '{"stoponerror":false,"Allure":false}', basePath: '/own', configurationKey: 'own' };
        const filePath = 'own.feature';
        const isCurrent = () => true;
        await h.applyCompiledSettings(settings, isCurrent, filePath);
        assert.equal(h.settingsReports.at(-1)?.warnings.length, 1);
        assert.equal(h.settingsReports.at(-1)?.ignored.length, 1);
        assert.equal((await h.prepareCompiledRunSettings(settings, isCurrent, filePath)).applied, true);
        assert.equal(await h.runFeature({ filePath, sourceText: 'own', isCurrent, configurationKey: 'own', settings, launch: async () => false }), 'passed');
        assert.equal(h.sessionChoices.length, 0);
        assert.equal(h.settingsCalls.filter(call => call.action === 'apply' && !call.dry_run).length, 1);
        assert.equal((await h.prepareCompiledRunSettings({ ...settings, configurationKey: 'different' }, isCurrent, filePath)).proceed, false);
        h.session.readLibraryCatalogs = async () => ({ ok: true, errors: [], revision: 99 });
        assert.equal((await h.prepareCompiledRunSettings(settings, isCurrent, filePath)).proceed, false);
        assert.equal(h.sessionChoices.length, 2);
    } finally { h.dispose(); }
});

test('a managed apply covers subsequent runs from a step until restore, and an editor apply covers the next full run', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true });
    try {
        await h.ensureConnected();
        const settings = { parameters: '{"stoponerror":true}', basePath: '/own', configurationKey: 'own' };
        const request = { filePath: 'own.feature', sourceText: 'own', isCurrent: () => true, configurationKey: 'own', settings, launch: async () => false };
        const prepare = () => h.prepareCompiledRunSettings(settings, request.isCurrent, request.filePath);
        assert.equal(await h.runFeature(request), 'passed');
        assert.equal((await prepare()).applied, true);
        assert.equal(h.sessionChoices.length, 1);
        h.chooseRestore();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.setting(), 'false');
        assert.equal((await prepare()).applied, true);
        assert.equal(h.sessionChoices.length, 2);
        assert.equal(await h.runFeature(request), 'passed');
        assert.equal(h.sessionChoices.length, 2);
        h.session.readLibraryCatalogs = async () => { throw new Error('Unavailable'); };
        await prepare();
        assert.equal(h.sessionChoices.length, 3);
        await h.session.detach();
        await h.session.attach(undefined, 'http://127.0.0.1:6000/mcp');
        await prepare();
        assert.equal(h.sessionChoices.length, 4);
    } finally { h.dispose(); }
});

test('a partial compiled run can use, apply or cancel settings without starting a new session', async () => {
    for (const mode of ['current', 'apply', 'cancelPreview', 'cancel', 'unsupported'] as const) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, {
            supportsTestJson: mode !== 'unsupported', useCurrent: mode === 'current',
            useTestJson: mode === 'apply' || mode === 'cancelPreview', confirmSettings: mode !== 'cancelPreview'
        });
        try {
            assert.equal(await h.ensureConnected(), true);
            const source = { parameters: '{"stoponerror":true}', basePath: 'C:/Own' };
            const prepared = await h.prepareCompiledRunSettings(source, () => true, 'own.feature', 1);
            assert.equal(prepared.proceed, ['current', 'apply', 'unsupported'].includes(mode));
            assert.deepEqual(h.sessionChoices, mode === 'unsupported' ? [] : [['Apply test JSON to this session…', 'Run with current session settings']]);
            assert.equal(h.launches(), 0);
            assert.deepEqual(h.reportColumns, mode === 'apply' || mode === 'cancelPreview' ? [2] : []);
            assert.equal(h.setting(), mode === 'apply' ? 'true' : 'false');
            assert.equal(h.runEvents.some(event => event.startsWith('run with')), false);
            assert.equal(h.restoreOffers.length, 0);
            prepared.offerRestore?.();
            assert.equal(h.restoreOffers.length, mode === 'apply' ? 1 : 0);
        } finally { h.dispose(); }
    }
});

test('closing the last tab for the compiled feature reoffers restoration and the Vanessa menu can restore it', async () => {
    const filePath = 'C:\\Own\\test.feature';
    const restore = 'Restore previous settings';
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true });
    try {
        await h.ensureConnected();
        await h.chooseMenuItem(restore);
        assert.equal((h.prompts.at(-1)! as Array<{ label: string }>).some(item => item.label === restore), false);
        assert.equal(await h.runFeature({ filePath, sourceText: 'own', isCurrent: () => true,
            settings: { parameters: '{"stoponerror":true}', basePath: 'C:/Own' }, launch: async () => false }), 'passed');
        h.restoreOffers[0].choose('Keep applied settings');
        h.closeTab('C:\\Own\\other.feature', [[filePath]]);
        h.closeTab(filePath, [[filePath]]);
        assert.equal(h.restoreOffers.length, 1);
        h.closeTab('c:/own/test.feature');
        assert.equal(h.restoreOffers.length, 2);
        assert.match(h.restoreOffers[1].message, /compiled feature was closed/u);
        await h.chooseMenuItem(restore);
        assert.equal(h.setting(), 'false');
        h.restoreOffers[1].choose(restore);
        h.closeTab(filePath);
        await h.chooseMenuItem(restore);
        assert.equal(h.restoreOffers.length, 2);
        assert.equal(h.settingsCalls.filter(call => call.action === 'set').length, 1);
        assert.equal((h.prompts.at(-1)! as Array<{ label: string }>).some(item => item.label === restore), false);
    } finally { h.dispose(); }
});

test('closing a feature during a run waits for completion, and reconnecting invalidates the reminder', async () => {
    const filePath = 'C:\\Own\\test.feature';
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson: true });
    try {
        await h.ensureConnected();
        const run = h.session.run.bind(h.session);
        h.session.run = async () => {
            h.session.busy = true;
            h.closeTab(filePath);
            assert.equal(h.restoreOffers.length, 0);
            await run();
            h.session.busy = false;
        };
        assert.equal(await h.runFeature({ filePath, sourceText: 'own', isCurrent: () => true,
            settings: { parameters: '{"stoponerror":true}', basePath: 'C:/Own' }, launch: async () => false }), 'passed');
        assert.deepEqual(h.restoreOffers.map(offer => offer.message), ['The compiled feature was closed. Restore the previous Vanessa settings?']);
        await h.session.attach({}, 'http://127.0.0.1:7000/mcp');
        h.chooseRestore();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.settingsCalls.some(call => call.action === 'set'), false);
    } finally { h.dispose(); }
});

test('cancelling the VAParams preview makes no runtime writes, and .45 only offers its existing choices', async () => {
    const request = { filePath: 'own.feature', sourceText: 'own', isCurrent: () => true,
        settings: { parameters: '{"stoponerror":true}', basePath: '/own' }, launch: async () => false };
    for (const useTestJson of [true, false]) {
        const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { useTestJson, confirmSettings: false });
        try {
            assert.equal(await h.ensureConnected(), true);
            assert.equal(await h.runFeature(request), 'cancelled');
            assert.deepEqual(h.sessionChoices[0].slice(-2), ['Run with current session settings', 'Prepare configured session']);
            assert.equal(h.sessionChoices[0].includes('Apply test JSON to this session…'), useTestJson);
            assert.equal(h.settingsCalls.filter(call => call.action === 'apply' && call.dry_run === false).length, 0);
            assert.deepEqual(h.runEvents, useTestJson ? ['confirm preview'] : []);
        } finally { h.dispose(); }
    }
});

test('editor execution controls reset after completion and disable repeated stop while stopping', () => {
    const h=harness([]);const executing=()=>h.contexts.get('kotTestToolkit.vanessaControlExecuting');
    const canStop=()=>h.contexts.get('kotTestToolkit.vanessaControlCanStop');
    assert.equal(executing(),false);assert.equal(canStop(),false);
    const capabilities={stop:{supported:true}};
    for(const status of ['running','stopping','ready','unknown','detached'] as const){
        h.notify({generation:1,status,...(status==='detached'?{}:{capabilities})});
        assert.equal(executing(),status==='running'||status==='stopping',status);
        assert.equal(canStop(),status!=='stopping'&&status!=='detached',status);
    }
    h.notify({generation:1,status:'running',capabilities:{stop:{supported:false}}});
    assert.equal(executing(),true);assert.equal(canStop(),false);
    h.dispose();
});

test('Stop remains visible when a state poll fails during an unfinished run', () => {
    const h=harness([]);const capabilities={stop:{supported:true}};
    h.notify({generation:1,status:'running',runActive:true,capabilities});
    h.notify({generation:1,status:'unknown',runActive:true,error:'request',capabilities});
    assert.equal(h.contexts.get('kotTestToolkit.vanessaControlExecuting'),true);
    assert.equal(h.contexts.get('kotTestToolkit.vanessaControlCanStop'),true);
    h.notify({generation:1,status:'ready',runActive:false,capabilities});
    assert.equal(h.contexts.get('kotTestToolkit.vanessaControlExecuting'),false);
    h.dispose();
});

test('explicit Connect starts a managed session when discovery finds none without a second confirmation', async () => {
    const h = harness([]);
    await h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    assert.equal(h.launches(), 1); assert.equal(h.informationPrompts(), 0);
    assert.deepEqual(h.attached, ['http://127.0.0.1:8888/mcp']); assert.deepEqual(h.errors, []);
});

test('explicit Connect shows progress immediately and recovers from a closed session with a stuck state poll', async () => {
    const live = ['http://127.0.0.1:6000/mcp']; const h = harness(live);
    await h.ensureConnected();
    // The UI still has the last successful Ready snapshot after the manager closes.
    h.session.refreshState = () => new Promise(() => {});
    live.length = 0;
    const first = h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    const repeated = h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    assert.deepEqual(h.progressTitles, ['Connecting to Vanessa…']);
    h.expireHealthCheck();
    await Promise.all([first, repeated]);
    assert.equal(h.launches(), 1);
    assert.deepEqual(h.attached, ['http://127.0.0.1:6000/mcp', 'http://127.0.0.1:8888/mcp']);
    assert.deepEqual(h.errors, []);
});

test('a delayed connection check cannot detach a newer attachment or interrupt a running operation', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']); await h.ensureConnected();
    h.session.refreshState = () => new Promise(() => {});
    const pending = h.ensureConnected();
    await h.session.attach({}, 'http://127.0.0.1:7000/mcp');
    h.expireHealthCheck(); assert.equal(await pending, false);
    assert.equal(h.session.snapshot.status, 'ready'); assert.equal(h.attached.length, 2);
    h.session.snapshot.status = 'running'; (h.session as any).busy = true;
    assert.equal(await h.ensureConnected(), true);
    assert.equal(h.launches(), 0); assert.equal(h.attached.length, 2);
});

test('startup launching is opt-in, checks readiness and trust, and discovers even when auto-attach is disabled', async () => {
    const off = harness([]); await off.startup(); assert.equal(off.launches(), 0);
    for (const options of [{ canAutoStart: false }, { trusted: false }]) {
        const h = harness([], [], true, { autoStart: true, ...options }); await h.startup(); assert.equal(h.launches(), 0);
    }
    const live = harness(['http://127.0.0.1:6000/mcp'], [6000], false, { autoStart: true });
    await live.startup(); assert.equal(live.launches(), 0); assert.equal(live.attached.length, 1);
    const empty = harness([], [], false, { autoStart: true }); await empty.startup();
    assert.equal(empty.launches(), 1); assert.equal(empty.informationPrompts(), 0);
    await empty.startup(); assert.equal(empty.launches(), 1, 'the activation attempt is never repeated');
});

test('multiple discovered sessions, disposal and trust revocation prevent automatic launch', async () => {
    const multiple = harness(['http://127.0.0.1:6000/mcp', 'http://127.0.0.1:7000/mcp'], undefined, true, { autoStart: true });
    await multiple.startup(); assert.equal(multiple.launches(), 0); assert.equal(multiple.prompts.length, 0);
    const disposed = harness([], [], true, { autoStart: true }); disposed.dispose(); await disposed.startup(); assert.equal(disposed.launches(), 0);
    const revoked = harness([], [], true, { autoStart: true });
    revoked.setPorts(async () => { revoked.trust(false); return []; }); await revoked.startup(); assert.equal(revoked.launches(), 0);
});

test('a single verified local Vanessa is attached without endpoint selection or entry', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']);
    assert.equal(await h.ensureConnected(), true);
    assert.deepEqual(h.attached, ['http://127.0.0.1:6000/mcp']); assert.deepEqual(h.prompts, []); assert.deepEqual(h.errors, []);
    const inspected = h.inspected.length;
    assert.equal(await h.ensureConnected(), true); assert.equal(h.inspected.length, inspected, 'attached F11 does not scan again');
});

test('disabling background auto-attach still allows explicit Connect discovery', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], false);
    await h.startup(); assert.deepEqual(h.attached, []);
    await h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    assert.deepEqual(h.attached, ['http://127.0.0.1:6000/mcp']); assert.deepEqual(h.prompts, []);
});

test('Connect Vanessa discovers only the manager and connection settings keeps legacy launch available', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']);
    assert.ok(h.commands.has('kotTestToolkit.vanessaControl.connect'));
    await h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    assert.deepEqual(h.attached, ['http://127.0.0.1:6000/mcp']);
    assert.deepEqual(h.prompts, []);
    await h.commands.get('kotTestToolkit.vanessaControl.connectionSettings')!();
    const items = h.prompts[0] as Array<{ label: string }>;
    assert.ok(items.some(row => row.label === 'Legacy process / Debug launch…'));
    assert.ok(!items.some(row => row.label === 'Stop execution'));
});

test('a stale unavailable session is rediscovered instead of treated as an already healthy connection', async () => {
    const live = ['http://127.0.0.1:6000/mcp']; const h = harness(live);
    await h.ensureConnected(); h.session.snapshot.status = 'unknown'; live[0] = 'http://127.0.0.1:7000/mcp';
    assert.equal(await h.ensureConnected(), true);
    assert.deepEqual(h.attached, ['http://127.0.0.1:6000/mcp', 'http://127.0.0.1:7000/mcp']);
});

test('an unavailable session that recovers after refresh is reused without scanning or reconnecting', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']); await h.ensureConnected(); const reads = h.inspected.length;
    h.session.snapshot.status = 'unknown'; h.session.refreshState = async () => { h.session.snapshot.status = 'ready'; };
    assert.equal(await h.ensureConnected(), true); assert.equal(h.session.snapshot.status, 'ready');
    assert.equal(h.inspected.length, reads); assert.equal(h.attached.length, 1);
});
test('automatic state polling keeps Ready stable while explicit long requests display progress', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']); await h.ensureConnected();
    const ready = h.status.text;
    for (const tool of ['get_vanessa_automation_state', 'manage_test_client_profiles', 'user_actions_recording']) {
        h.notify({ ...h.session.snapshot, request: { tool, count: 1, background: true } });
        assert.equal(h.status.text, ready, tool);
    }
    for (const [tool, message] of [['get_form_analysis', 'Reading form'], ['manage_test_client_profiles', 'Reading or updating clients'], ['user_actions_recording', 'Updating recording']]) {
        h.notify({ ...h.session.snapshot, request: { tool, count: 1, background: false } });
        assert.match(h.status.text, /loading~spin/u); assert.ok(h.status.text.includes(message), tool);
    }
    h.notify({ ...h.session.snapshot, status: 'unknown', error: 'request', request: { tool: 'user_actions_recording', count: 1, background: true } });
    assert.match(h.status.text, /State unavailable/u, 'background checks must not conceal a lost connection');
    h.notify(h.session.snapshot); assert.equal(h.status.text, ready);
});

test('startup does not choose between live sessions; an explicit action asks once', async () => {
    const live = ['http://127.0.0.1:6000/mcp', 'http://127.0.0.1:7000/mcp']; const h = harness(live);
    await h.startup(); assert.deepEqual(h.attached, []); assert.deepEqual(h.prompts, []);
    assert.equal(await h.ensureConnected(), true);
    assert.deepEqual(h.attached, [live[1]]);
    const items = Array.from(h.prompts[0] as Array<{ endpoint: string; description: string; detail: string }>);
    assert.deepEqual(items.map(item => [item.endpoint, item.description, item.detail]), [
        [live[0], 'Process ID 6001', 'Vanessa Automation'], [live[1], 'Process ID 7001', 'Vanessa Automation']
    ]);
    assert.ok(h.status.tooltip.includes(live[1]));
    await h.chooseMenuItem('Show Vanessa window');
    await h.chooseMenuItem('Copy current MCP address');
    assert.deepEqual(h.focused, [live[1]]);
    assert.deepEqual(h.clipboard, [live[1]]);
});

test('the attach picker finds other live managers even when a session is already connected', async () => {
    const live = ['http://127.0.0.1:6000/mcp'];
    const h = harness(live);
    try {
        assert.equal(await h.ensureConnected(), true);
        live.push('http://127.0.0.1:7000/mcp');
        await h.commands.get('kotTestToolkit.vanessaControl.attach')!();
        assert.deepEqual(h.attached, live);
        const items = Array.from(h.prompts[0] as Array<{ endpoint: string; description?: string }>);
        assert.deepEqual(items.slice(0, 2).map(item => [item.endpoint, item.description]), [
            [live[0], 'Connected · Process ID 6001'], [live[1], 'Process ID 7001']
        ]);
    } finally { h.dispose(); }
});

test('agent connections report ambiguity without opening a picker and accept an explicit discovered manager', async () => {
    const live = ['http://127.0.0.1:6000/mcp', 'http://127.0.0.1:7000/mcp']; const h = harness(live);
    await assert.rejects(h.ensureAgentConnected(), /kot_manager/); assert.deepEqual(h.prompts, []); assert.deepEqual(h.attached, []);
    await h.manager('connect', live[1]); assert.deepEqual(h.attached, [live[1]]);
    await assert.rejects(h.manager('connect', 'http://127.0.0.1:9999/mcp'), /available local endpoint/);
    h.dispose();
});

test('agent connections prefer the single manager associated with this workspace', async () => {
    const own = 'http://127.0.0.1:8888/mcp'; const h = harness(['http://127.0.0.1:6000/mcp', own], [6000, 8888]);
    assert.equal(await h.ensureAgentConnected(), true); assert.deepEqual(h.attached, [own]); assert.deepEqual(h.prompts, []);
    h.dispose();
});

test('detach cancels discovery and prevents a late result from attaching another session', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp']); let release!: (ports: number[]) => void;
    h.setPorts(() => new Promise(resolve => { release = resolve; }));
    const pending = h.ensureConnected(); await h.commands.get('kotTestToolkit.vanessaControl.detach')!(); release([6000]);
    assert.equal(await pending, false); assert.deepEqual(h.attached, []); assert.deepEqual(h.prompts, []);
});


test('a managed session log is available only for its confirmed attachment generation', async () => {
    const h = harness([]);
    assert.equal(h.runLogPath(), undefined);
    await h.commands.get('kotTestToolkit.vanessaControl.connect')!();
    assert.equal(h.runLogPath(), '/own/manager.log');
    await h.session.attach({}, 'http://127.0.0.1:8888/mcp');
    assert.equal(h.runLogPath(), undefined);
});

test('Run with current session settings keeps its recovered log for every feature without launching a manager', async () => {
    const h = harness(['http://127.0.0.1:6000/mcp'], [6000], true, { recoveredLog: '/current/session.log', useCurrent: true });
    assert.equal(await h.ensureConnected(), true); assert.equal(h.runLogPath(), '/current/session.log');
    for (const file of ['one.feature', 'two.feature']) {
        assert.equal(await h.runFeature({ filePath: file, sourceText: 'steps', isCurrent: () => true, configurationKey: file, launch: async () => assert.fail('Do not launch another manager') }), 'passed');
    }
    assert.deepEqual(h.tracked, [{ file: 'one.feature', log: '/current/session.log' }, { file: 'two.feature', log: '/current/session.log' }]);
    assert.equal(h.launches(), 0);
    await h.session.detach(); assert.equal(h.runLogPath(), undefined);
});
