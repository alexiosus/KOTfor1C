import { getVanessaFormTools, validateVanessaFormToolArguments, type VanessaFormToolDescriptor } from './vanessaControlFormTools';
import { VanessaRuntimeSettings } from './vanessaControlSettings';
import { VanessaAuthoringError, VanessaRuntimeAuthoring, parseVanessaRecordingStatus } from './vanessaControlAuthoring';
import { assessVanessaControlCapabilities, normalizeVanessaControlEndpoint, parseVanessaControlReply, sameVanessaFeaturePath, VanessaEditorSourceMismatchError,
    readVanessaStructuredReply, type VanessaControlCapabilities, type VanessaControlReply } from './vanessaControlProtocol';
import { VanessaControlTransportError, type VanessaControlProgress, type VanessaControlTransport } from './vanessaControlTransport';
import { VanessaAttachError, type VanessaAttachStage } from './vanessaControlReadiness';
import { createHash } from 'node:crypto';
import { VanessaBreakpointReconciler, VanessaBreakpointUnavailableError, VanessaBreakpointConfirmationError, type VanessaBreakpointPorts } from './vanessaControlBreakpoints';
import { nativeDocumentTextMatchesFileText } from './scenarioNativeDocumentSnapshot';
import { VanessaRuntimeClients, VanessaClientControlError, parseVanessaClientProfiles } from './vanessaControlClients';
import { VanessaRuntimeVariables, VanessaVariableControlError } from './vanessaControlVariables';
import { VanessaRuntimeForms, VanessaFormControlError, vanessaFormReplyText } from './vanessaControlForms';
import { VanessaDiagnosticError, VanessaRuntimeDiagnostics, type VanessaDiagnosticTool } from './vanessaControlDiagnostics';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { buildVanessaMxlStep, readMxlOpeningResult } from './mxlOpening';
import type { FailedMxlRuntimeContext } from './vanessaFailedMxl';
import { mapVanessaStepResults, observedExportCall, type VanessaExecutionLine, type VanessaResultSourceMap, type VanessaResultStepSource } from './vanessaControlStepResults';
import { VanessaControlBusyError } from './vanessaControlLease';
import { resolveVanessaStepLine } from './vanessaControlFeature';
import { planTrimmedRunFromLine, type TrimmedRunFromLine } from './vanessaControlTrimmedFeature';
import { adjacentVanessaRunFeaturePath, isVanessaRunFeatureCopy } from './vanessaRunFeatureCopy';
import { compareVanessaVersions, normalizeVanessaVersion } from './vanessaVersion';

export interface VanessaControlExecution {
    readonly filePath: string;
    readonly lineNumber: number;
    readonly currentLineNumber?: number;
    /** Next editor selection reported by Vanessa, not an inferred executor position. */
    readonly nextLineNumber?: number;
    readonly stopReason?: 'breakpoint';
    readonly mode: 'oneStep' | 'runFromLine' | 'runFeature' | 'runScenario' | 'resume';
    readonly status: 'running' | 'passed' | 'failed' | 'stopped' | 'unknown';
    readonly external?: true;
    readonly runId?: string;
    readonly progress?: VanessaControlProgress;
    readonly steps?: readonly VanessaExecutionLine[];
}

export interface VanessaControlSnapshot {
    readonly generation: number;
    readonly status: 'detached' | 'connecting' | 'ready' | 'running' | 'stopping' | 'unknown';
    /** The owned run is still pending, even if its latest state poll failed. */
    readonly runActive?: boolean;
    readonly endpoint?: string;
    readonly server?: Readonly<{ name: string; version: string }>;
    readonly capabilities?: VanessaControlCapabilities;
    readonly observed?: Extract<VanessaControlReply, { kind: 'state' }>;
    readonly error?: 'connection' | 'request' | 'tool' | 'format';
    readonly execution?: VanessaControlExecution;
    readonly request?: Readonly<{ tool: string; count: number; background?: boolean }>;
    readonly breakpoints?: Readonly<{ filePath: string; lines: readonly number[]; ownedLines: readonly number[] }>;
}

interface RunRequest {
    readonly generation: number;
    readonly controller: AbortController;
    stopRequested: boolean;
    confirmedStop: boolean;
    confirmedFailure?: boolean;
    beforeRunId?: string;
    observedRunId?: string;
    collectedAtLine?: number;
    loggedLines?: ReadonlySet<number>;
    lastLogLine?: number;
    executing?: boolean;
}
export interface VanessaControlFailure {
    readonly generation: number; readonly filePath: string; readonly lineNumber: number; readonly message: string;
    readonly scenarioName?: string; readonly details?: string; readonly stepDescription?: string;
}
/** An ancillary MCP error must still reject the command without erasing its confirmed failure. */
class VanessaCommandRejectedError extends Error {}
class VanessaConfirmedRunFailureError extends VanessaCommandRejectedError {}
class VanessaLaunchCancelled extends Error {}
type RuntimeState = Extract<VanessaControlReply, { kind: 'state' }>;
type RuntimeFeatureProjection = {
    readonly filePath: string;
    readonly text: string;
    readonly lineNumber: number;
    readonly toOriginalLine: (runtimeLineNumber: number) => number | undefined;
    readonly toRuntimeLine: (originalLineNumber: number) => number | undefined;
    readonly runtimeSteps?: readonly VanessaResultStepSource[];
};
type ExecutionSource = { generation: number; filePath: string; text: string; resultMap?: VanessaResultSourceMap; runtime?: RuntimeFeatureProjection };
type TemporarySettingChange = { key: string; path: string; current: string };
type ToolReply = Awaited<ReturnType<VanessaControlTransport['callTool']>>;
const compatibleSyntaxChecks = [
    { key: 'MCPCheckSpaceBeforeStarInWindowTitle', error: /перед последним символом \* не должно быть пробела|(?:space|whitespace)[^\r\n]*before (?:the )?(?:last|final|trailing) (?:\*|asterisk)/iu },
    { key: 'MCPCheckEmptyStepGroups', error: /обнаружена пустая группа шагов|пустых групп быть не должно|empty (?:step groups?|groups? of steps)/iu }
];
function syntaxReplyText(result: ToolReply): string {
    return result.content?.filter(block => block.type === 'text').map(block => 'text' in block ? block.text : '').join('\n').replace(/\r\n/gu, '\n') ?? '';
}
function isSyntaxRunRejection(result: ToolReply): boolean {
    return !!result.isError && /^ACTION_FAILED:\s*##\s*(?:Обнаружены ошибки проверки синтаксиса|[^\r\n]*(?:syntax[^\r\n]*errors?|errors?[^\r\n]*syntax))/iu.test(syntaxReplyText(result));
}
function isFeatureTreeRejection(error: unknown): boolean {
    return error instanceof VanessaCommandRejectedError &&
        /дерево фич не соответствует активной вкладке|дерево фич пустое|feature tree[^\r\n]*(?:active tab|is empty)/iu.test(error.message);
}
function syntaxDiagnostic(result: ToolReply): { valid: boolean; message: string } | undefined {
    let text = syntaxReplyText(result);
    if (result.isError) { return { valid: false, message: text }; }
    if (text.startsWith('{')) {
        try {
            const envelope = JSON.parse(text);
            if (typeof envelope?.message === 'string' && typeof envelope.completedAt === 'string') {
                text = envelope.message.replace(/\r\n/gu, '\n');
            }
        } catch { return undefined; }
    }
    if (!/^# (?:Проверка синтаксиса Gherkin|Gherkin syntax check|Gherkin syntax validation)\b/iu.test(text)) { return undefined; }
    const validity = /^- (?:Синтаксис корректен|Syntax (?:is )?(?:valid|correct)): (да|нет|yes|no|true|false)$/imu.exec(text);
    if (!validity) { return undefined; }
    return { valid: /^(?:да|yes|true)$/iu.test(validity[1]), message: text };
}
function firstExecutionLine(execution: VanessaControlExecution): number {
    return execution.mode === 'runFeature' || execution.mode === 'runScenario' ? 1 : execution.lineNumber;
}
function safeFailureText(value: string, maxLength = 8_000): string {
    return value.slice(0, maxLength).replace(/\b(Pwd|Password|Пароль)\s*=\s*(?:"[^"]*"|'[^']*'|[^;\s]+)/giu, '$1=***')
        .replace(/\/P(?:"[^"]*"|[^\s]+)/giu, '/P***').replace(/Bearer\s+[^\s]+/giu, 'Bearer ***').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '');
}
function commandFailureText(result: Awaited<ReturnType<VanessaControlTransport['callTool']>>): string | undefined {
    const text = result.content?.filter(item => item.type === 'text').map(item => 'text' in item ? item.text : '').join('\n').replace(/\r\n/gu, '\n');
    // The one-step failure reply starts with the short error, then appends live UI data.
    return text?.split(/\n(?:Заголовок активного окна:|## |(?:Технические данные|Technical data):)/u)[0].trim() || undefined;
}

function isUserStop(message: string | undefined): boolean {
    return !!message && /^(?:ACTION_FAILED:\s*)?(?:Выполнение остановлено пользователем|Execution (?:was )?stopped by (?:the )?user)(?:[.!]|$)/iu.test(message.trim());
}

/** Owns the connection, never the attached 1C process. Credentials stay in the transport. */
export class VanessaControlSession {
    private readonly requests = new Map<symbol, { tool: string; background: boolean }>();
    private value: VanessaControlSnapshot = Object.freeze({ generation: 0, status: 'detached' });
    private wire?: VanessaControlTransport;
    private advertisedFormTools: readonly VanessaFormToolDescriptor[] = Object.freeze([]);
    get formTools(): readonly VanessaFormToolDescriptor[] { return this.advertisedFormTools; }
    private lifetime?: AbortController;
    private mutation = false;
    private refresh?: Promise<void>;
    private toolsRefresh?: Promise<void>;
    private toolsChanged = false;
    private runRequest?: RunRequest;
    private readonly breakpointSync = new VanessaBreakpointReconciler();
    private readonly runningLines = new Set<number>();
    private failureValue?: VanessaControlFailure;
    private resumeSource?: { generation: number; filePath: string; lineNumber: number; hash: string; runtime?: RuntimeFeatureProjection };
    private executionSource?: ExecutionSource;
    private readonly trimmedFiles = new Set<string>();
    private latestRunId?: string;
    private runtimeVersion?: string;
    get vanessaVersion(): string | undefined { return this.runtimeVersion?.trim().replace(/^ver\s+/iu, ''); }
    get supportsExactRunLines(): boolean {
        return this.atLeastVanessa52 && this.value.capabilities?.oneStepExact.supported === true;
    }
    get supportsContextRestoreSteps(): boolean {
        const capabilities = this.value.capabilities;
        return !!capabilities?.mxlOpen.supported || this.supportsExactRunLines && this.isLocalEndpoint() &&
            !!capabilities?.editorContent.supported && !!capabilities.editorTabControl.supported;
    }
    private get atLeastVanessa52(): boolean {
        const version = normalizeVanessaVersion(this.vanessaVersion ?? '');
        return !!version && compareVanessaVersions(version, '1.2.043.52') >= 0;
    }
    get supportsStandaloneHyperlink(): boolean {
        const action = this.formTools.find(tool => tool.name === 'manage_form_elements')?.inputSchema.properties?.action;
        return this.atLeastVanessa52 && action?.type === 'string' && (!action.enum || action.enum.includes('click_hyperlink'));
    }
    private externalRun?: { filePath: string; runId?: string; source?: ExecutionSource | null; steps: Map<number, VanessaExecutionLine>; resultRetries: number };
    private resultSourceResolver?: (filePath: string, text: string, signal: AbortSignal) => Promise<VanessaResultSourceMap | undefined>;
    useResultSourceResolver(resolve: NonNullable<VanessaControlSession['resultSourceResolver']>): { dispose(): void } {
        this.resultSourceResolver = resolve;
        return { dispose: () => { if (this.resultSourceResolver === resolve) { this.resultSourceResolver = undefined; } } };
    }
    private observedScenarioName?: string;
    private breakpointSource?: { generation: number; filePath: string; text: string };
    private isLocalEndpoint(): boolean {
        try {
            return !!this.value.endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(this.value.endpoint).hostname);
        } catch { return false; }
    }
    /** True when runFromLine will execute a trimmed local temporary copy instead of loading the full feature. */
    willTrimRunFromLine(sourceText: string | undefined, lineNumber: number): boolean {
        return sourceText !== undefined && this.isLocalEndpoint() && !!planTrimmedRunFromLine(sourceText, lineNumber);
    }
    /** Map a trimmed run-from-step log path and line back to the full feature open in VS Code. */
    resolveRunLogLocation(expectedFeaturePath: string, loggedFeaturePath: string | undefined, lineNumber?: number):
        { readonly featurePath: string; readonly lineNumber?: number } | undefined {
        const source = this.executionSource;
        const runtime = source?.runtime;
        if (!source || !runtime || source.generation !== this.value.generation || !sameVanessaFeaturePath(expectedFeaturePath, source.filePath)) {
            return undefined;
        }
        if (loggedFeaturePath && !sameVanessaFeaturePath(loggedFeaturePath, runtime.filePath)) {
            return undefined;
        }
        return {
            featurePath: source.filePath,
            ...(lineNumber !== undefined ? { lineNumber: runtime.toOriginalLine(lineNumber) } : {})
        };
    }
    private async removeTrimmedFeature(filePath: string): Promise<void> {
        if (!this.trimmedFiles.has(filePath)) { return; }
        try {
            await fs.rm(filePath, { force: true });
            this.trimmedFiles.delete(filePath);
        } catch { /* Retry a locked file when the next run starts or the session detaches. */ }
    }
    private async cleanupTrimmedFeatures(preserve?: string): Promise<void> {
        await Promise.all([...this.trimmedFiles].filter(filePath => filePath !== preserve)
            .map(filePath => this.removeTrimmedFeature(filePath)));
    }
    private async materializeTrimmedFeature(originalFilePath: string, trimmed: TrimmedRunFromLine, generation: number): Promise<string | undefined> {
        if (!path.isAbsolute(originalFilePath)) { return undefined; }
        const filePath = adjacentVanessaRunFeaturePath(originalFilePath);
        let handle: Awaited<ReturnType<typeof fs.open>>;
        try { handle = await fs.open(filePath, 'wx', 0o600); }
        catch { return undefined; }
        this.trimmedFiles.add(filePath);
        try {
            await handle.writeFile(trimmed.text, 'utf8');
            await handle.close();
        } catch {
            await handle.close().catch(() => undefined);
            await this.removeTrimmedFeature(filePath);
            return undefined;
        }
        if (generation !== this.value.generation) {
            await this.removeTrimmedFeature(filePath);
            this.checkGeneration(generation);
        }
        return filePath;
    }
    /** Details are local to explicit editor control, excluded from public Test Manager state/logs. */
    get failure(): VanessaControlFailure | undefined { return this.failureValue; }
    get failedSourceLine(): string | undefined {
        const source = this.executionSource; const failure = this.failureValue;
        return source && failure && source.generation === failure.generation && sameVanessaFeaturePath(source.filePath, failure.filePath)
            ? source.text.split(/\r\n|\r|\n/u)[failure.lineNumber - 1] : undefined;
    }
    executionMatchesSource(filePath: string, text: string): boolean {
        const source = this.executionSource;
        return !!source && source.generation === this.value.generation && sameVanessaFeaturePath(filePath, source.filePath) &&
            (source.text === text || nativeDocumentTextMatchesFileText(text, source.text));
    }
    /** Resolve a library line against this run's saved source map, never the editor's current selection. */
    logExportCall(filePath: string, lineNumber: number, name?: string, previousChild?: VanessaResultStepSource, previousCallerLine?: number) {
        const source = this.executionSource; const execution = this.value.execution;
        if (!source?.resultMap || !execution || source.generation !== this.value.generation || !sameVanessaFeaturePath(filePath, source.filePath)) { return undefined; }
        return this.resolveExecutionExportCall(source, execution, lineNumber, { name }, previousChild, previousCallerLine);
    }
    private resolveExecutionExportCall(source: ExecutionSource, execution: VanessaControlExecution, lineNumber: number, current: unknown,
        previousChild?: VanessaResultStepSource, previousCallerLine?: number) {
        const steps = source.resultMap?.steps;
        if (!steps) { return undefined; }
        const runtime = source.runtime;
        if (!runtime?.runtimeSteps) {
            return observedExportCall(steps, firstExecutionLine(execution), lineNumber, current, previousChild, previousCallerLine, source.filePath);
        }
        const priorIndex = previousChild ? steps.indexOf(previousChild) : -1;
        const call = observedExportCall(runtime.runtimeSteps, runtime.lineNumber, lineNumber, current,
            priorIndex < 0 ? undefined : runtime.runtimeSteps[priorIndex],
            previousCallerLine === undefined ? undefined : runtime.toRuntimeLine(previousCallerLine), runtime.filePath);
        if (!call) { return undefined; }
        return {
            ...call,
            lineNumber: call.lineNumber === undefined ? undefined : runtime.toOriginalLine(call.lineNumber),
            child: call.child ? steps[runtime.runtimeSteps.indexOf(call.child)] : undefined
        };
    }
    async logExportSourcesCurrent(): Promise<boolean> {
        const source = this.executionSource;
        return !!source?.resultMap && await source.resultMap.isCurrent() && this.executionSource === source && source.generation === this.value.generation;
    }
    /** Publish only the last position of a log batch. The log records starts, not success. */
    followRunLog(filePath: string, lineNumber: number, completed: ReadonlySet<number>): void {
        const request = this.runRequest; const execution = this.value.execution;
        if (!request?.executing || !execution || execution.status !== 'running' || execution.mode === 'oneStep' ||
            !sameVanessaFeaturePath(filePath, execution.filePath) || lineNumber < firstExecutionLine(execution)) { return; }
        request.loggedLines = completed;
        request.lastLogLine = lineNumber;
        this.runningLines.add(lineNumber);
        if (execution.currentLineNumber === lineNumber) { return; }
        request.collectedAtLine = undefined;
        const steps = execution.steps?.filter(step => step.lineNumber !== lineNumber);
        this.set({ ...this.value, execution: Object.freeze({ ...execution, currentLineNumber: lineNumber, steps }) });
    }
    ownedBreakpointsForSource(filePath: string, text: string): readonly number[] {
        const source = this.breakpointSource; const points = this.value.breakpoints;
        return source?.generation === this.value.generation && points && sameVanessaFeaturePath(filePath, source.filePath) &&
            (source.text === text || nativeDocumentTextMatchesFileText(text, source.text)) ? points.ownedLines : [];
    }
    private readonly listeners = new Set<(snapshot: VanessaControlSnapshot) => void>();
    constructor(private readonly readSavedFeature?: (file: string) => Promise<string>) {}
    get busy(): boolean { return this.mutation || this.value.status === 'running' || this.value.status === 'stopping'; }
    get snapshot(): VanessaControlSnapshot { return this.value; }
    readonly onDidChange = (listener: (snapshot: VanessaControlSnapshot) => void): { dispose(): void } => {
        this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) };
    };

    async attach(wire: VanessaControlTransport, endpoint: string, allowRemote = false): Promise<void> {
        const normalized = normalizeVanessaControlEndpoint(endpoint, allowRemote);
        const closing = this.detach();
        const generation = this.value.generation;
        await closing;
        this.checkGeneration(generation);
        this.wire = wire; this.lifetime = new AbortController();
        this.set({ generation, status: 'connecting', endpoint: normalized });
        let stage: VanessaAttachStage = 'initialize';
        try {
            const server = await wire.initialize(normalized, this.lifetime.signal, () => {
                if (generation !== this.value.generation || this.wire !== wire) { return; }
                this.toolsChanged = true;
                if (this.value.server) { void this.refreshTools().catch(() => undefined); }
            });
            this.checkGeneration(generation);
            stage = 'tools/list';
            await this.refreshTools();
            this.checkGeneration(generation);
            this.set({ ...this.value, server: Object.freeze({ ...server }), status: 'unknown' });
            stage = 'get_vanessa_automation_state';
            if (this.value.capabilities?.state.supported) { await this.refreshState(); }
        } catch (error) {
            if (this.value.generation === generation) {
                this.advertisedFormTools = Object.freeze([]);
                this.set({ generation, endpoint: normalized, status: 'unknown', error: 'connection' });
                this.lifetime?.abort(); this.wire = undefined;
                await wire.dispose().catch(() => undefined);
            }
            throw new VanessaAttachError(stage, error instanceof VanessaControlTransportError ? error.code : 'failed');
        }
    }

    async detach(): Promise<void> {
        this.requests.clear();
        this.advertisedFormTools = Object.freeze([]);
        const old = this.wire;
        this.wire = undefined; this.lifetime?.abort(); this.lifetime = undefined;
        this.mutation = false; this.refresh = undefined;
        this.toolsRefresh = undefined; this.toolsChanged = false;
        this.runRequest = undefined;
        this.breakpointSync.reset();
        this.runningLines.clear();
        this.failureValue = undefined;
        this.resumeSource = undefined;
        this.executionSource = undefined; this.breakpointSource = undefined;
        this.latestRunId = undefined; this.externalRun = undefined;
        this.runtimeVersion = undefined;
        this.set({ generation: this.value.generation + 1, status: 'detached' });
        await Promise.all([
            old?.dispose().catch(() => undefined),
            this.cleanupTrimmedFeatures()
        ]);
    }

    async openMxlFile(filePath: string, resultPath: string): Promise<void> {
        this.require('mxlOpen');
        await this.mutate(async generation => {
            const result = await this.invoke('execute_step_from_text', { stepText: buildVanessaMxlStep(filePath, resultPath) }, generation);
            if (result.isError) { throw new VanessaCommandRejectedError(safeFailureText(commandFailureText(result) ?? '1C could not open the MXL file.')); }
            readMxlOpeningResult(await fs.readFile(resultPath, 'utf8').catch(() => '{"opened":false}'));
        }, false);
    }

    /** Explicit form actions use only this attachment's advertised schemas. Results stay local. */
    async runFormTool(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
        const tool = this.advertisedFormTools.find(item => item.name === name);
        if (!tool) { throw new VanessaFormControlError('This form tool is not available in the attached Vanessa session.'); }
        const validated = validateVanessaFormToolArguments(tool, args);
        let result: unknown;
        await this.mutate(async generation => {
            try { result = await this.invoke(tool.name, validated, generation); this.checkGeneration(generation); }
            catch { throw new VanessaFormControlError('The Vanessa form tool request could not be confirmed. Refresh the connection before retrying.'); }
        }, false);
        return result;
    }

    /** Obtain the current failed run's project and report context without selecting or executing another step. */
    async readFailedMxlContext(failure: VanessaControlFailure): Promise<FailedMxlRuntimeContext> {
        let result!: FailedMxlRuntimeContext;
        const assertFailure = () => {
            if (this.failureValue !== failure || this.value.generation !== failure.generation || this.value.execution?.status !== 'failed') {
                throw new VanessaFormControlError('The confirmed failed Vanessa step has changed.');
            }
        };
        await this.mutate(async generation => {
            assertFailure(); this.require('state');
            const reply = await this.invoke('get_vanessa_automation_state', this.value.capabilities?.stateJson?.supported ? { format: 'json' } : {}, generation);
            const observed = parseVanessaControlReply('get_vanessa_automation_state', reply);
            if (observed.kind !== 'state' || observed.state !== 'idle') { throw new VanessaFormControlError('Vanessa must be idle to compare a failed step.'); }
            const runtimeFeature = this.executionSource?.runtime?.filePath;
            if (observed.featurePath && !sameVanessaFeaturePath(observed.featurePath, failure.filePath) &&
                (!runtimeFeature || !sameVanessaFeaturePath(observed.featurePath, runtimeFeature))) {
                throw new VanessaFormControlError('The confirmed failed Vanessa step has changed.');
            }
            const structured = readVanessaStructuredReply(reply);
            if (structured?.runId && this.latestRunId && structured.runId !== this.latestRunId) { throw new VanessaFormControlError('The confirmed failed Vanessa step has changed.'); }
            const latest = await this.readResults(generation);
            const latestFailure = latest?.parsed.kind === 'failureResult' && sameVanessaFeaturePath(latest.parsed.featurePath, failure.filePath) && latest.parsed.lineNumber === failure.lineNumber;
            const matchingStep = latest?.parsed.kind === 'runtimeResult' && latest.parsed.status === 'failed' &&
                latest.steps.some(step => step.status === 'failed' && step.lineNumber === failure.lineNumber) &&
                (!latest.featurePath || sameVanessaFeaturePath(latest.featurePath, failure.filePath));
            if ((!latestFailure && !matchingStep) || (structured?.runId && latest?.runId && structured.runId !== latest.runId)) {
                throw new VanessaFormControlError('The confirmed failed Vanessa step has changed.');
            }
            const scenario = structured?.currentScenario as { name?: unknown; scenarioName?: unknown; index?: unknown; startedAt?: unknown; finishedAt?: unknown; failedStep?: { name?: unknown } } | undefined;
            const string = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
            const allureDirectories: string[] = [];
            let projectDirectory = string(structured?.projectDirectory);
            if (this.value.capabilities?.settingsRead?.supported) {
                const settings = this.runtimeSettings(generation);
                const read = async (key: string) => {
                    const value = await settings.get(key).catch(() => undefined);
                    return value?.ok ? string(value.item?.current) : undefined;
                };
                projectDirectory ??= await read('КаталогПроекта');
                for (const key of ['КаталогВыгрузкиAllure', 'КаталогВыгрузкиAllureБазовый']) {
                    const directory = await read(key); if (directory) { allureDirectories.push(directory); }
                }
            }
            assertFailure();
            result = { featurePath: failure.filePath, stepText: string(scenario?.failedStep?.name) ?? latest?.presentation.stepDescription ?? failure.stepDescription,
                projectDirectory, scenarioName: string(scenario?.scenarioName) ?? string(scenario?.name) ?? failure.scenarioName,
                scenarioIndex: typeof scenario?.index === 'number' ? scenario.index : undefined,
                testClientProfile: structured?.testClientConnected === true ? string(structured.testClientProfile) : undefined,
                runId: string(structured?.runId) ?? latest?.runId,
                startedAt: string(scenario?.startedAt), finishedAt: string(scenario?.finishedAt), allureDirectories };
        }, false);
        assertFailure(); return result;
    }

    async withTestClientControl<T>(work: (clients: VanessaRuntimeClients) => Promise<T>, isCurrent?: () => boolean): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            const current = () => this.value.generation === generation && (!isCurrent || isCurrent());
            const clients = new VanessaRuntimeClients({ isCurrent: current, supportsPort: this.value.capabilities?.clientProfilePort?.supported, request: async (operation, fields = {}) => {
                const capability = ({ list: 'clientProfilesRead', get: 'clientProfileGet', add: 'clientProfilesWrite', edit: 'clientProfilesWrite',
                    delete: 'clientProfileDelete', connect: 'clientConnect', disconnect: 'clientDisconnect', close: 'clientClose' } as const)[operation];
                this.require(capability);
                if (operation === 'close') { return this.invoke('close_test_client', { profileName: fields.name }, generation); }
                if (operation === 'connect' || operation === 'disconnect') {
                    return this.invoke('manage_test_client', { action: operation, ...(operation === 'connect' ? { profileName: fields.name } : {}) }, generation);
                }
                return this.invoke('manage_test_client_profiles', { ...fields, action: operation === 'list' ? 'get_list' : operation }, generation);
            } });
            result = await work(clients);
            this.checkGeneration(generation);
        });
        return result;
    }

    async readLibraryCatalogs() {
        return this.runtimeSettings(this.value.generation).get('КаталогиБиблиотек');
    }

    async withSettingsControl<T>(work: (settings: VanessaRuntimeSettings) => Promise<T>, isCurrent?: () => boolean): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            result = await work(this.runtimeSettings(generation, isCurrent)); this.checkGeneration(generation);
        }, false);
        return result;
    }

    private runtimeSettings(generation: number, isCurrent?: () => boolean): VanessaRuntimeSettings {
        return new VanessaRuntimeSettings(async (name, args) => {
            this.checkGeneration(generation);
            if (isCurrent && !isCurrent()) { throw new Error('Vanessa session changed.'); }
            this.require(name === 'get_va_settings' ? 'settingsRead' : 'settingsWrite');
            return this.invoke(name, args, generation);
        });
    }

    private async disableFeatureSetting(key: string, generation: number, changed: TemporarySettingChange[],
        assertCurrent: () => Promise<void>): Promise<boolean> {
        if (!this.supportsExactRunLines || !this.value.capabilities?.settingsRead?.supported ||
            !this.value.capabilities.settingsWrite?.supported || changed.some(item => item.key === key)) { return false; }
        const settings = this.runtimeSettings(generation);
        await assertCurrent();
        const baseline = await settings.get(key);
        const original = baseline.item;
        if (!baseline.ok || !original?.settable || original.requires_restart === true || !/^(?:true|да|yes)$/iu.test(original.current)) { return false; }
        await assertCurrent();
        changed.push({ key, path: original.path, current: original.current });
        const disabled = await settings.set(key, 'false', baseline.revision, original.current);
        return disabled.ok && !disabled.errors.length && disabled.applied.includes(original.path);
    }

    private async disableCompatibleSyntaxChecks(message: string, generation: number, changed: TemporarySettingChange[],
        assertCurrent: () => Promise<void>): Promise<boolean> {
        let disabledAny = false;
        for (const { key, error } of compatibleSyntaxChecks) {
            if (error.test(message) && await this.disableFeatureSetting(key, generation, changed, assertCurrent)) { disabledAny = true; }
        }
        return disabledAny;
    }

    private async restoreTemporaryFeatureSettings(generation: number, changed: TemporarySettingChange[]): Promise<void> {
        const settings = this.runtimeSettings(generation);
        for (const original of changed.reverse()) {
            try {
                const latest = await settings.get(original.key);
                const current = latest.item;
                if (!latest.ok || current?.path !== original.path) { throw new Error('Unconfirmed setting restoration'); }
                if (/^(?:false|нет|no)$/iu.test(current.current)) {
                    const restored = await settings.set(original.key, original.current, latest.revision, current.current);
                    if (!restored.ok || restored.errors.length || !restored.applied.includes(original.path)) { throw new Error('Unconfirmed setting restoration'); }
                }
            } catch {
                console.warn('[Vanessa] Could not restore the feature preparation setting after the run:', original.key);
            }
        }
    }

    private async retryCompatibleSyntaxChecks(result: ToolReply, generation: number, changed: TemporarySettingChange[],
        beforeRetry: () => Promise<void>, retry: () => Promise<ToolReply>): Promise<ToolReply> {
        while (isSyntaxRunRejection(result) &&
            await this.disableCompatibleSyntaxChecks(syntaxReplyText(result), generation, changed, beforeRetry)) {
            await beforeRetry();
            result = await retry();
        }
        return result;
    }

    private async prepareFeatureTree(filePath: string, generation: number, changed: TemporarySettingChange[],
        assertCurrent: () => Promise<void>, source?: { filePath: string; text: string }): Promise<void> {
        if (!this.value.capabilities?.runtimeSyntax.supported) {
            throw new VanessaCommandRejectedError('Vanessa could not build the feature tree. Reload the feature in Vanessa.');
        }
        for (;;) {
            await assertCurrent();
            const result = await this.invoke('check_syntax', { filePath }, generation);
            const diagnostic = syntaxDiagnostic(result);
            if (!diagnostic) { throw new VanessaCommandRejectedError('Vanessa did not confirm syntax validation.'); }
            if (diagnostic.valid) {
                await assertCurrent();
                const editor = await this.readEditor(generation, source);
                if (!editor || editor.dirty || !sameVanessaFeaturePath(filePath, editor.featurePath)) { throw new VanessaEditorSourceMismatchError(); }
                if (editor.scenarioCount === 0) {
                    throw new VanessaCommandRejectedError('Vanessa could not build the feature tree. Reload the feature in Vanessa.');
                }
                return;
            }
            if (await this.disableCompatibleSyntaxChecks(diagnostic.message, generation, changed, assertCurrent)) { continue; }
            const details = diagnostic.message.split(/\n## (?:Найденные проблемы|Found problems|Detected problems)\n/u).at(-1)?.trim() ?? '';
            if (/в feature файле нет сценариев/iu.test(details)) {
                throw new VanessaCommandRejectedError('Vanessa не смогла построить дерево фич. Проверка синтаксиса вернула: ' + safeFailureText(details));
            }
            if (/no scenarios? (?:in|found in) (?:the )?feature/iu.test(details)) {
                throw new VanessaCommandRejectedError('Vanessa could not build the feature tree. Syntax validation: ' + safeFailureText(details));
            }
            throw new VanessaCommandRejectedError(safeFailureText(details || 'Vanessa could not build the feature tree. Reload the feature in Vanessa.'));
        }
    }

    private async selectPreparedStep(filePath: string, lineNumber: number, generation: number, changed: TemporarySettingChange[],
        assertCurrent: () => Promise<void>, source?: { filePath: string; text: string }, afterReload?: () => Promise<void>): Promise<void> {
        await assertCurrent();
        try { await this.invokeChecked('select_step', { lineNumber }, generation); }
        catch (error) {
            if (!isFeatureTreeRejection(error) || !this.value.capabilities?.runtimeSyntax.supported) { throw error; }
            await this.prepareFeatureTree(filePath, generation, changed, assertCurrent, source);
            await afterReload?.();
            await assertCurrent();
            await this.invokeChecked('select_step', { lineNumber }, generation);
        }
    }

    async withVariableControl<T>(work: (variables: VanessaRuntimeVariables, executeTextStep: (stepText: string) => Promise<void>) => Promise<T>, isCurrent?: () => boolean,
        assignmentBatch?: { readonly language: 'ru' | 'en'; readonly steps: readonly string[] }): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            const variables = new VanessaRuntimeVariables({
                valueTypes: this.value.capabilities?.variablesWrite.valueTypes,
                isCurrent: () => this.value.generation === generation && (!isCurrent || isCurrent()),
                request: async args => {
                    this.require(args.action === 'get' ? 'variablesRead' : 'variablesWrite');
                    return this.invoke('manage_variables', { ...args }, generation);
                }
            });
            const assertCurrent = () => {
                this.checkGeneration(generation);
                if (isCurrent && !isCurrent()) { throw new VanessaVariableControlError('The Vanessa session changed. Refresh the variables.'); }
            };
            let source: { directory: string; filePath: string; text: string; previousFile?: string; attempted: boolean; opened: boolean } | undefined;
            try {
                result = await work(variables, async stepText => {
                    assertCurrent();
                    if (this.value.capabilities?.mxlOpen.supported) {
                        await this.invokeChecked('execute_step_from_text', { stepText }, generation);
                    } else {
                        if (!this.supportsContextRestoreSteps || !assignmentBatch || !assignmentBatch.steps.includes(stepText)) {
                            throw new VanessaVariableControlError('This Vanessa session cannot execute context assignment steps.');
                        }
                        if (!source) {
                            const previousFile = (await this.readEditor(generation))?.featurePath;
                            const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'kot-context-restore-'));
                            const filePath = adjacentVanessaRunFeaturePath(path.join(directory, 'context.feature'));
                            const headings = assignmentBatch.language === 'ru'
                                ? ['# language: ru', 'Функционал: Восстановление контекста', 'Сценарий: Присваивания']
                                : ['# language: en', 'Feature: Restore context', 'Scenario: Assignments'];
                            const text = [...headings, ...assignmentBatch.steps.map(step => `    ${step}`), ''].join('\n');
                            source = { directory, filePath, text, previousFile, attempted: false, opened: false };
                            await fs.writeFile(filePath, text, { encoding: 'utf8', flag: 'wx' });
                        }
                        if (!nativeDocumentTextMatchesFileText(source.text, await fs.readFile(source.filePath, 'utf8'))) { throw new VanessaEditorSourceMismatchError(); }
                        if (source.attempted) {
                            const editor = await this.readEditor(generation, source);
                            if (!editor || !sameVanessaFeaturePath(editor.featurePath, source.filePath)) { throw new VanessaEditorSourceMismatchError(); }
                        } else {
                            // The exact single-step command starts a new step result. Do not retain a previous failed run.
                            this.failureValue = undefined;
                            this.executionSource = undefined;
                            this.resumeSource = undefined;
                            this.externalRun = undefined;
                            this.runningLines.clear();
                            this.set({ ...this.value, execution: undefined });
                        }
                        assertCurrent();
                        source.attempted = true;
                        const lineNumber = assignmentBatch.steps.indexOf(stepText) + 4;
                        const reply = await this.invoke('execute_feature_step', { filePath: source.filePath, lineNumber, details: true, reload: false }, generation);
                        const parsed = parseVanessaControlReply('execute_feature_step', reply);
                        if (reply.isError || parsed.kind !== 'detailedStepResult' || parsed.requestedLine !== lineNumber || parsed.executedLine !== lineNumber ||
                            !sameVanessaFeaturePath(parsed.featurePath, source.filePath)) {
                            throw new VanessaCommandRejectedError(safeFailureText(commandFailureText(reply) ?? 'The Vanessa variable operation was not confirmed. Refresh the variables.'));
                        }
                        source.opened = true;
                    }
                    assertCurrent();
                });
                this.checkGeneration(generation);
            } finally {
                if (source) {
                    if (source.attempted && this.value.generation === generation) {
                        const editor = await this.readEditor(generation);
                        if (editor?.dirtyTabs?.some(tab => sameVanessaFeaturePath(tab, source!.filePath)) ||
                            editor?.dirty && sameVanessaFeaturePath(editor.featurePath, source.filePath)) { throw new VanessaEditorSourceMismatchError(); }
                        const activeTrial = !!editor && sameVanessaFeaturePath(editor.featurePath, source.filePath);
                        if (source.previousFile && activeTrial) {
                            await this.invokeChecked('manage_editor', { action: 'activate_tab', filePath: source.previousFile }, generation);
                        }
                        try { await this.invokeChecked('manage_editor', { action: 'close_tab', filePath: source.filePath, saveChanges: false }, generation); }
                        catch (error) {
                            // A failed initial request can leave no temporary tab to close.
                            if (activeTrial || source.opened || !editor) { throw error; }
                        }
                        // Consume the internal single-step result while the session mutation is still held.
                        await this.refresh?.catch(() => undefined);
                        await this.refreshState().catch(() => undefined);
                    }
                    await fs.unlink(source.filePath).catch(() => undefined);
                    await fs.rmdir(source.directory).catch(() => undefined);
                }
            }
        });
        return result;
    }

    async withAuthoringControl<T>(work: (authoring: VanessaRuntimeAuthoring) => Promise<T>, isCurrent?: () => boolean): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            const current = () => this.value.generation === generation && (!isCurrent || isCurrent());
            const client = async () => {
                this.require('clientProfilesRead');
                const connected = parseVanessaClientProfiles(await this.invoke('manage_test_client_profiles', { action: 'get_list' }, generation)).filter(profile => profile.connected);
                if (connected.length !== 1) { throw new VanessaAuthoringError('Connect one test client before recording or reading form steps.'); }
                return createHash('sha256').update(JSON.stringify([generation, connected[0]])).digest('hex');
            };
            result = await work(new VanessaRuntimeAuthoring({ generation, isCurrent: current, client, supportsRecordingResult: this.value.capabilities?.recordingResult?.supported,
                formIdentity: async () => {
                    this.require('formWindow'); const owner = await client();
                    const title = vanessaFormReplyText(await this.invoke('get_active_window_data', { type: 'window_caption' }, generation));
                    const form = vanessaFormReplyText(await this.invoke('get_active_window_data', { type: 'form_name' }, generation));
                    if (!title || !form || /[\r\n\u0000]/u.test(title + form)) { throw new VanessaAuthoringError('The current client form was not confirmed.'); }
                    return JSON.stringify([owner, title, form]);
                }, request: (tool, args) => {
                    this.require(tool === 'get_form_element_steps' ? 'elementSteps' : tool === 'user_actions_recording' ? 'recording' : tool === 'get_vanessa_automation_state' ? 'state' : args.format === 'gherkin' ? 'formChecks' : 'formSuggestions');
                    return this.invoke(tool, args, generation);
                } }));
            this.checkGeneration(generation);
        }, false);
        return result;
    }

    async withDiagnosticControl<T>(work: (diagnostics: VanessaRuntimeDiagnostics) => Promise<T>): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            const capabilities: Record<VanessaDiagnosticTool, keyof VanessaControlCapabilities> = {
                get_vanessa_automation_state: 'state', get_environment_data: 'environment', manage_test_client_profiles: 'clientProfilesRead',
                get_test_results: 'results', get_event_log_manager: 'managerLog', get_event_log_test_client: 'clientLog',
                search_for_steps_by_keywords: 'runtimeSearch', check_syntax: 'runtimeSyntax', get_window_list_os: 'screenshotWindows', get_window_screenshot_os: 'screenshot'
            };
            result = await work(new VanessaRuntimeDiagnostics({ isCurrent: () => this.value.generation === generation,
                supportsDesktop: this.value.capabilities?.screenshotDesktop?.supported,
                supportsMcpTrace: this.value.capabilities?.mcpTrace?.supported,
                supported: tool => !!this.value.capabilities?.[capabilities[tool]].supported,
                request: (tool, args, signal) => {
                    this.require(tool === 'get_window_screenshot_os' && args.mode === 'desktop' ? 'screenshotDesktop' : capabilities[tool]);
                    return this.invoke(tool, args, generation, signal);
                },
                screenshotFile: this.value.endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(this.value.endpoint).hostname) ? async capture => {
                    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-vanessa-screenshot-'));
                    const file = path.join(directory, 'capture.png');
                    try {
                        const inline = await capture(file); this.checkGeneration(generation);
                        if (inline) { return inline; }
                        const stat = await fs.lstat(file);
                        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 24_000_000) { throw new VanessaDiagnosticError('Vanessa did not return a supported PNG screenshot.'); }
                        const data = await fs.readFile(file); this.checkGeneration(generation); return data;
                    } finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined); }
                } : undefined
            }));
            this.checkGeneration(generation);
        }, false);
        return result;
    }

    async withFormControl<T>(work: (forms: VanessaRuntimeForms) => Promise<T>, isCurrent?: () => boolean,
        expected?: { profile?: string; runId?: string }): Promise<T> {
        let result!: T;
        await this.mutate(async generation => {
            for (const capability of ['formTree', 'formWindow', 'clientProfilesRead'] as const) { this.require(capability); }
            const forms = new VanessaRuntimeForms({
                supportsElementSteps: this.value.capabilities?.elementSteps?.supported,
                supportsActiveElement: this.value.capabilities?.activeFormElement?.supported,
                treeIncludesEffectiveVisibility: this.atLeastVanessa52,
                supportsFormMenus: this.atLeastVanessa52 && this.formTools.find(tool => tool.name === 'get_form_analysis')?.inputSchema.properties?.include_menus?.type === 'boolean',
                isCurrent: () => this.value.generation === generation && (!isCurrent || isCurrent()),
                identity: async () => {
                    const profiles = parseVanessaClientProfiles(await this.invoke('manage_test_client_profiles', { action: 'get_list' }, generation));
                    let connected = profiles.filter(profile => profile.connected);
                    if (expected?.profile || expected?.runId) {
                        const state = readVanessaStructuredReply(await this.invoke('get_vanessa_automation_state', { format: 'json' }, generation));
                        if (!state || state.isRunning !== false || expected.runId && state.runId !== expected.runId ||
                            expected.profile && (state.testClientConnected !== true || state.testClientProfile !== expected.profile)) {
                            throw new VanessaFormControlError('The active Vanessa test client changed.');
                        }
                        if (expected.profile) { connected = connected.filter(profile => profile.name === expected.profile || profile.synonym === expected.profile); }
                    }
                    if (connected.length !== 1) { throw new VanessaFormControlError('Form Explorer needs one connected test client. Select a client in Vanessa, then refresh.'); }
                    const read = async (type: string) => {
                        const value = vanessaFormReplyText(await this.invoke('get_active_window_data', { type }, generation));
                        if (!value || value.length > 4_096 || /[\r\n\u0000]/u.test(value)) { throw new VanessaFormControlError('The active Vanessa window was not confirmed. Refresh the form.'); }
                        return value;
                    };
                    return { client: createHash('sha256').update(JSON.stringify([generation, connected[0]])).digest('hex'),
                        windowTitle: await read('window_caption'), formName: await read('form_name') };
                },
                request: (tool, args) => {
                    if (tool === 'manage_form_elements' || tool === 'save_table_document_to_file') {
                        const advertised = this.formTools.find(item => item.name === tool);
                        if (!advertised) { throw new VanessaFormControlError('This form tool is not available in the attached Vanessa session.'); }
                        validateVanessaFormToolArguments(advertised, args);
                    } else { this.require(tool === 'get_form_element_steps' ? 'elementSteps' : tool === 'get_active_form_element' ? 'activeFormElement' : tool === 'get_form_analysis' ? 'formTree' : tool === 'get_form_element_data' ? 'formElement' : tool === 'get_window_list_testclient' ? 'formWindows' : 'formActivateWindow'); }
                    return this.invoke(tool, { ...args }, generation);
                }
            });
            result = await work(forms); this.checkGeneration(generation);
        }, false);
        return result;
    }

    async refreshTools(): Promise<void> {
        if (this.toolsRefresh) { return this.toolsRefresh; }
        const wire = this.wire;
        if (!wire) { throw new Error('Vanessa MCP is not connected.'); }
        const generation = this.value.generation;
        const signal = this.lifetime?.signal;
        const operation = (async () => {
            do {
                this.toolsChanged = false;
                const tools = await wire.listTools(signal);
                this.checkGeneration(generation);
                const capabilities = assessVanessaControlCapabilities(tools);
                this.advertisedFormTools = getVanessaFormTools(tools);
                const stateUnavailable = !capabilities.state.supported && this.value.status !== 'connecting';
                this.set({ ...this.value, capabilities, ...(stateUnavailable ? {
                    observed: undefined, status: this.mutation ? this.value.status : 'unknown' as const
                } : {}) });
            } while (this.toolsChanged);
        })();
        this.toolsRefresh = operation;
        try { await operation; } finally { if (this.toolsRefresh === operation) { this.toolsRefresh = undefined; } }
    }

    async refreshState(): Promise<void> {
        if (this.refresh) { return this.refresh; }
        this.require('state');
        const generation = this.value.generation;
        const observedRun = this.runRequest?.executing ? this.runRequest : undefined;
        const wasMutating = this.mutation;
        const operation = (async () => {
            try {
                const result = await this.invoke('get_vanessa_automation_state', this.value.capabilities?.stateJson?.supported ? { format: 'json' } : {}, generation);
                let rawObserved = parseVanessaControlReply('get_vanessa_automation_state', result);
                if (rawObserved.kind === 'state' && this.value.capabilities?.recordingResult?.supported) {
                    try {
                        const status = parseVanessaRecordingStatus(vanessaFormReplyText(await this.invoke('user_actions_recording', { action: 'status' }, generation)));
                        rawObserved = { ...rawObserved, recording: status.recording };
                    } catch { this.checkGeneration(generation); }
                }
                if (!this.value.capabilities?.state.supported) { return; }
                if (rawObserved.kind === 'state') {
                    const text = result.content?.filter(item => item.type === 'text').map(item => 'text' in item ? item.text : '').join('\n').replace(/\r\n/gu, '\n') ?? '';
                    const scenario = /\n## (?:Текущий сценарий|Current scenario)\n([\s\S]*?)(?=\n## |$)/u.exec(text)?.[1] ?? '';
                    const names = [...scenario.matchAll(/^- name: (.+)$/gmu)];
                    const structured = readVanessaStructuredReply(result);
                    if (typeof structured?.vaVersion === 'string' && structured.vaVersion.trim()) { this.runtimeVersion = structured.vaVersion; }
                    const runId = typeof structured?.runId === 'string' ? structured.runId : undefined;
                    const previousRunId = this.latestRunId;
                    this.latestRunId = runId;
                    const structuredScenario = structured?.currentScenario as { name?: unknown } | undefined;
                    this.observedScenarioName = typeof structuredScenario?.name === 'string' ? structuredScenario.name : names.length === 1 ? names[0][1].trim() : undefined;
                    const execution = this.value.execution;
                    let confirmed = execution;
                    let stoppedInVanessa = false;
                    const runtime = this.executionSource?.runtime;
                    const expanded = this.executionSource?.resultMap?.steps;
                    const matchesRuntime = !!(observedRun && execution && rawObserved.featurePath &&
                        sameVanessaFeaturePath(runtime?.filePath ?? execution.filePath, rawObserved.featurePath));
                    const call = matchesRuntime && this.executionSource && rawObserved.lineNumber
                        ? this.resolveExecutionExportCall(this.executionSource, execution, rawObserved.lineNumber, structured?.currentStep) : undefined;
                    const stepFile = (structured?.currentStep as { stepFile?: unknown } | undefined)?.stepFile;
                    const foreignStep = typeof stepFile === 'string' && stepFile.trim().length > 0 &&
                        !sameVanessaFeaturePath(runtime?.filePath ?? execution?.filePath ?? '', stepFile);
                    const mappedLine = call ? call.lineNumber : matchesRuntime && runtime && rawObserved.lineNumber !== undefined
                        ? (foreignStep ? undefined : runtime.toOriginalLine(rawObserved.lineNumber)) : rawObserved.lineNumber;
                    const observed = matchesRuntime ? { ...rawObserved, featurePath: execution.filePath, lineNumber: mappedLine } : rawObserved;
                    if (observedRun && observedRun === this.runRequest && execution && observed.featurePath &&
                        sameVanessaFeaturePath(execution.filePath, observed.featurePath) && observed.lineNumber &&
                        (execution.mode === 'oneStep' || !runId || runId !== observedRun.beforeRunId) &&
                        (!observedRun.observedRunId || runId === observedRun.observedRunId)) {
                        if ((observed.state === 'running' || observedRun.stopRequested && observed.stepStatus === 'stopped') &&
                            observedRun.beforeRunId !== undefined && runId && runId !== observedRun.beforeRunId) {
                            observedRun.observedRunId = runId;
                        }
                        const stalePosition = observedRun.loggedLines?.has(observed.lineNumber) && observedRun.lastLogLine !== observed.lineNumber;
                        if (observed.state === 'running' && observed.stepStatus === 'running') {
                            // A slow state reply must not move the cursor back over completed log entries.
                            const activeLine = stalePosition && observedRun.lastLogLine ? observedRun.lastLogLine : observed.lineNumber;
                            this.runningLines.add(activeLine);
                            // A loop may have already completed this line on a previous visit.
                            const steps = execution.steps?.some(step => step.lineNumber === activeLine)
                                ? Object.freeze(execution.steps.filter(step => step.lineNumber !== activeLine)) : execution.steps;
                            confirmed = Object.freeze({ ...execution, currentLineNumber: activeLine, steps });
                            // Collect on return from an export, or once on a long-running step.
                            const changed = execution.currentLineNumber !== activeLine;
                            const returned = changed && expanded?.some(step => step.origin && step.lineNumber === execution.currentLineNumber);
                            if (changed) { observedRun.collectedAtLine = undefined; }
                            if ((!changed || returned) && observedRun.collectedAtLine !== activeLine && !observedRun.stopRequested &&
                                observedRun.observedRunId && execution.mode !== 'oneStep' && this.executionSource && this.value.capabilities.resultsJson.supported) {
                                observedRun.collectedAtLine = activeLine;
                                confirmed = await this.withPassedSteps(confirmed, observedRun.observedRunId, generation);
                                if (this.runRequest !== observedRun || this.value.execution?.currentLineNumber !== execution.currentLineNumber) { return; }
                            }
                        }
                        // The Stop button in Vanessa does not issue a stop_scenario request through KOT.
                        stoppedInVanessa = (observedRun.stopRequested || execution.mode !== 'oneStep') &&
                            observed.state === 'idle' && observed.stepStatus === 'stopped' &&
                            !!runId && observedRun.observedRunId === runId;
                        if ((this.runningLines.has(observed.lineNumber) || stoppedInVanessa) && ['failed', 'stopped'].includes(observed.stepStatus ?? '') &&
                            (execution.mode !== 'oneStep' || execution.lineNumber === observed.lineNumber)) {
                            confirmed = Object.freeze({ ...execution, currentLineNumber: observed.lineNumber, status: observed.stepStatus as 'failed' | 'stopped' });
                        }
                        if (call && observed.stepStatus === 'passed' && observed.state === 'idle') {
                            confirmed = Object.freeze({ ...execution, currentLineNumber: observed.lineNumber });
                        }
                        if (!(call && observed.stepStatus === 'passed') && ['passed', 'failed', 'stopped'].includes(observed.stepStatus ?? '') &&
                            (execution.mode !== 'oneStep' || execution.lineNumber === observed.lineNumber)) {
                            confirmed = Object.freeze({ ...confirmed!, steps: Object.freeze([...(confirmed?.steps ?? []).filter(step => step.lineNumber !== observed.lineNumber),
                                { lineNumber: observed.lineNumber, status: observed.stepStatus as 'passed' | 'failed' | 'stopped' }]) });
                        }
                        if (observed.state === 'idle' && observed.stepStatus === 'failed' &&
                            observedRun.observedRunId && observedRun.observedRunId === structured?.runId && execution.mode !== 'oneStep') {
                            const finished = await this.readResults(generation);
                            if (observedRun === this.runRequest && finished?.runId === observedRun.observedRunId && finished.parsed.kind === 'failureResult' &&
                                sameVanessaFeaturePath(execution.filePath, finished.parsed.featurePath) && finished.parsed.lineNumber === observed.lineNumber) {
                                if (isUserStop(finished.message)) {
                                    stoppedInVanessa = true;
                                    confirmed = this.stoppedExecution(confirmed!, observed.lineNumber);
                                } else {
                                    confirmed = Object.freeze({ ...confirmed!, status: 'failed', currentLineNumber: observed.lineNumber, ...(finished.steps.length ? { steps: Object.freeze(finished.steps) } : {}) });
                                    this.failureValue = Object.freeze({ generation, filePath: execution.filePath, lineNumber: observed.lineNumber,
                                        message: safeFailureText(finished.message ?? 'Vanessa confirmed a failed step.'), ...finished.presentation });
                                    observedRun.confirmedFailure = true;
                                }
                            }
                        }
                    }
                    this.set({ ...this.value, observed: Object.freeze(rawObserved), error: undefined,
                        execution: confirmed,
                        status: this.mutation ? this.value.status : observed.state === 'running' ? 'running' : 'ready' });
                    const request = this.runRequest;
                    // .47 can publish a complete failure without answering run_scenario.
                    if (request?.generation === generation && request.confirmedFailure) { request.controller.abort(); }
                    if (request?.generation === generation && request === observedRun && (request.stopRequested || stoppedInVanessa)
                        && confirmed?.status === 'stopped' && observed.state === 'idle') {
                        // Some versions leave run_scenario unanswered after Stop. Only a
                        // confirmed terminal step from this run permits cancelling that POST.
                        request.confirmedStop = true;
                        request.controller.abort();
                    }
                    if (!wasMutating && !this.mutation && !request) {
                        await this.observeExternalRun(observed, generation, runId, previousRunId, structured?.currentStep);
                    }
                } else {
                    this.set({ ...this.value, observed: undefined, status: this.mutation ? this.value.status : 'unknown', error: rawObserved.kind === 'toolError' ? 'tool' : 'format' });
                }
            } catch {
                if (this.value.generation === generation) { this.set({ ...this.value, observed: undefined, status: 'unknown', error: 'request' }); }
                throw new Error('Could not read Vanessa state.');
            }
        })();
        this.refresh = operation;
        try { await operation; } finally { if (this.refresh === operation) { this.refresh = undefined; } }
    }

    private async observeExternalRun(observed: RuntimeState, generation: number, runId: string | undefined,
        previousRunId: string | undefined, currentStep: unknown): Promise<void> {
        if (!this.value.capabilities?.editorContent.supported || observed.featurePath && isVanessaRunFeatureCopy(observed.featurePath)) { return; }
        const running = observed.state === 'running';
        const newRun = !!runId && previousRunId !== undefined && runId !== previousRunId;
        let run = this.externalRun;
        if (run && (run.runId !== runId || observed.featurePath && !sameVanessaFeaturePath(run.filePath, observed.featurePath))) {
            this.externalRun = run = undefined;
            this.executionSource = undefined;
            this.set({ ...this.value, execution: undefined });
        }
        if (!run && (running || newRun) && observed.featurePath && /\.feature$/iu.test(observed.featurePath)) {
            this.resumeSource = undefined;
            this.failureValue = undefined;
            this.executionSource = undefined;
            this.set({ ...this.value, execution: undefined });
            run = this.externalRun = { filePath: observed.featurePath, runId, steps: new Map(), resultRetries: 0 };
        }
        if (!run) { return; }
        const current = () => this.value.generation === generation && !this.mutation && this.externalRun === run;
        const readSource = async () => {
            const editor = parseVanessaControlReply('get_editor_state', await this.invoke('get_editor_state', { includeContent: true }, generation));
            if (editor.kind === 'editor' && !editor.dirty && editor.content !== undefined && sameVanessaFeaturePath(run.filePath, editor.featurePath)) {
                return { generation, filePath: run.filePath, text: editor.content };
            }
        };
        let finished = !running;
        try {
            if (running) { run.resultRetries = 0; }
            const source = running && run.source !== undefined ? run.source : await readSource();
            if (!current()) { return; }
            if (running && !source) { run.source = null; return; }
            if (!source || run.source && !nativeDocumentTextMatchesFileText(run.source.text, source.text)) {
                if (!running) { this.executionSource = undefined; this.set({ ...this.value, execution: undefined }); }
                return;
            }
            run.source = source;
            const stepFile = (currentStep as { stepFile?: unknown } | undefined)?.stepFile;
            const line = observed.featurePath && (typeof stepFile !== 'string' || !stepFile || sameVanessaFeaturePath(stepFile, run.filePath))
                ? observed.lineNumber : undefined;
            const step = observed.stepStatus;
            if (line && step === 'running') { run.steps.delete(line); }
            if (line && step && step !== 'running' && step !== 'pending') { run.steps.set(line, { lineNumber: line, status: step }); }
            const execution: VanessaControlExecution = { mode: 'runFeature', external: true, runId, filePath: run.filePath, lineNumber: line ?? 1,
                status: running ? 'running' : 'unknown', currentLineNumber: line };
            const result = !running && this.value.capabilities.results.supported ? await this.readResults(generation, source, execution) : undefined;
            if (!current()) { return; }
            // .45 may report idle between scenarios while the result tool still reports a running test.
            if (!running && result?.parsed.kind === 'toolError' && run.resultRetries++ < 3) { finished = false; return; }
            let status = execution.status;
            if (result && (!runId || result.runId === runId) &&
                (!result.featurePath || sameVanessaFeaturePath(run.filePath, result.featurePath)) &&
                (result.parsed.kind !== 'failureResult' || sameVanessaFeaturePath(run.filePath, result.parsed.featurePath))) {
                if (runId && result.parsed.kind === 'failureResult') { status = 'failed'; }
                if (runId && result.parsed.kind === 'runtimeResult' && result.parsed.status !== 'pending') {
                    status = result.parsed.status;
                }
                for (const item of result.steps) { run.steps.set(item.lineNumber, item); }
                const failed = result.steps.find(item => item.status === 'failed');
                if (failed && result.message) {
                    this.failureValue = Object.freeze({ generation, filePath: run.filePath, lineNumber: failed.lineNumber,
                        message: safeFailureText(result.message), ...result.presentation });
                }
            }
            const steps = [...run.steps.values()];
            this.executionSource = source;
            this.set({ ...this.value, execution: Object.freeze({ ...execution, status, steps: Object.freeze(steps) }) });
        } catch {
            this.checkGeneration(generation);
            if (!running && current()) { this.executionSource = undefined; this.set({ ...this.value, execution: undefined }); }
        }
        finally { if (finished && current()) { this.externalRun = undefined; } }
    }

    async select(filePath: string, lineNumber: number): Promise<void> {
        this.validateStep(filePath, lineNumber); this.require('openFeature'); this.require('selectStep');
        await this.mutate(async generation => {
            this.runningLines.clear();
            await this.invokeChecked('open_feature_file', { filePath }, generation);
            await this.invokeChecked('select_step', { lineNumber }, generation);
        });
    }

    async refreshLibrarySteps(filePath: string, text: string, isCurrent: () => boolean): Promise<void> {
        await this.mutate(async generation => {
            if (!isCurrent() || !nativeDocumentTextMatchesFileText(text, await fs.readFile(filePath, 'utf8'))) {
                throw new Error('The feature source changed. Run the command again.');
            }
            await this.reloadSavedFeature(generation, { filePath, text }, isCurrent);
        }, false);
    }

    async loadSavedFeature(filePath: string, text: string, isCurrent: () => boolean): Promise<void> {
        this.require('editor'); this.require('loadFeature');
        await this.mutate(async generation => {
            if (!isCurrent() || !nativeDocumentTextMatchesFileText(text, await fs.readFile(filePath, 'utf8'))) {
                throw new Error('The feature source changed. Run the command again.');
            }
            const editor = await this.readEditor(generation);
            if (editor && (editor.dirty && sameVanessaFeaturePath(filePath, editor.featurePath) ||
                editor.dirtyTabs?.some(tab => sameVanessaFeaturePath(filePath, tab)))) { throw new VanessaEditorSourceMismatchError(); }
            if (!isCurrent()) { throw new Error('The feature source changed. Run the command again.'); }
            await this.invokeChecked('load_features', { path: filePath }, generation);
        }, false);
    }

    async run(mode: VanessaControlExecution['mode'], filePath: string, lineNumber: number, sourceText?: string, isCurrent?: () => boolean,
        scenarioLines: readonly number[] = [lineNumber]): Promise<void> {
        this.validateStep(filePath, lineNumber);
        if (mode === 'resume') {
            const previous = this.value.execution;
            if (previous?.status !== 'stopped' || previous.stopReason !== 'breakpoint' || previous.currentLineNumber !== lineNumber ||
                !sameVanessaFeaturePath(previous.filePath, filePath)) { throw new Error('Continue requires a confirmed breakpoint stop in this feature.'); }
            if (!sourceText || this.resumeSource?.generation !== this.value.generation || this.resumeSource.lineNumber !== lineNumber ||
                !sameVanessaFeaturePath(this.resumeSource.filePath, filePath) || this.resumeSource.hash !== createHash('sha256').update(sourceText).digest('hex')) {
                throw new Error('The feature source changed since the breakpoint stop. Start a new run explicitly.');
            }
        }
        this.require(mode === 'resume' ? 'runCurrent' : mode);
        const selectedScenario = mode === 'runScenario';
        const exactLines = this.supportsExactRunLines;
        const plannedTrim = mode === 'runFromLine' && sourceText !== undefined && this.isLocalEndpoint()
            ? planTrimmedRunFromLine(sourceText, lineNumber) : undefined;
        const resumedRuntime = mode === 'resume' ? this.resumeSource?.runtime : undefined;
        if (selectedScenario) {
            if (sourceText === undefined) { throw new Error('Open a saved feature.'); }
            this.require('loadFeature');
            this.require('selectStep');
        }
        if (sourceText !== undefined) { this.require('editorContent'); this.require('openFeature'); }
        if (sourceText !== undefined && mode === 'runFromLine') { this.require('selectStep'); this.require('runCurrent'); }
        if (sourceText !== undefined && mode === 'runFeature') { this.require('runAll'); }
        await this.mutate(async generation => {
            const request: RunRequest = { generation, controller: new AbortController(), stopRequested: false, confirmedStop: false };
            const syntaxChanges: TemporarySettingChange[] = [];
            const assertLaunch = () => {
                this.checkGeneration(generation);
                if (request.stopRequested) { throw new VanessaLaunchCancelled(); }
            };
            const assertSource = () => {
                assertLaunch();
                if (isCurrent && !isCurrent()) { throw new Error('The active feature changed.'); }
            };
            const assertSaved = async () => {
                if (sourceText !== undefined && this.readSavedFeature &&
                    !nativeDocumentTextMatchesFileText(sourceText.replace(/^\uFEFF/u, ''), await this.readSavedFeature(filePath))) {
                    throw new VanessaCommandRejectedError('The saved feature changed on disk. Reopen it before executing a command.');
                }
                this.checkGeneration(generation);
                assertSource();
            };
            await assertSaved();
            const previousSteps = mode === 'oneStep' && sourceText !== undefined && this.executionMatchesSource(filePath, sourceText)
                ? this.value.execution?.steps?.filter(step => step.lineNumber !== lineNumber) : undefined;
            this.runningLines.clear();
            this.externalRun = undefined;
            this.failureValue = undefined;
            this.resumeSource = undefined;
            let runtime: RuntimeFeatureProjection | undefined = resumedRuntime;
            this.executionSource = sourceText === undefined ? undefined : { generation, filePath, text: sourceText, ...(runtime ? { runtime } : {}) };
            const tool = mode === 'oneStep' ? 'execute_feature_step' : 'run_scenario';
            this.runRequest = request;
            try {
                this.set({ ...this.value, status: 'running', error: undefined,
                    execution: Object.freeze({ filePath, lineNumber, mode, status: 'running', ...(previousSteps?.length ? { steps: previousSteps } : {}) }) });
                assertLaunch();
                await this.cleanupTrimmedFeatures(runtime?.filePath);
                assertSource();
                if (plannedTrim && sourceText !== undefined) {
                    const runtimeFilePath = await this.materializeTrimmedFeature(filePath, plannedTrim, generation);
                    assertSource();
                    if (runtimeFilePath) {
                        runtime = {
                            filePath: runtimeFilePath,
                            text: plannedTrim.text,
                            lineNumber: plannedTrim.startLineNumber,
                            toOriginalLine: plannedTrim.toOriginalLine,
                            toRuntimeLine: plannedTrim.toRuntimeLine
                        };
                        this.executionSource = { generation, filePath, text: sourceText, runtime };
                    } else {
                        // The editor command may have skipped loading the full feature to probe breakpoints.
                        const caps = this.value.capabilities;
                        if (caps?.breakpoints.supported && caps.loadFeature.supported && caps.editor.supported && caps.runCurrent.supported) {
                            await this.synchronizeBreakpointsInSession(generation, filePath, undefined, () => {
                                assertSource(); return true;
                            }, sourceText);
                        }
                    }
                }
                const knownBreakpoints = this.value.breakpoints && sameVanessaFeaturePath(filePath, this.value.breakpoints.filePath)
                    ? this.value.breakpoints.lines : this.breakpointSync.ownedLines({ generation, filePath });
                const runtimeDesiredPoints = runtime && mode === 'runFromLine'
                    ? knownBreakpoints.map(line => runtime!.toRuntimeLine(line)).filter((line): line is number => line !== undefined) : [];
                const withBreakpoints = (selectedScenario || mode === 'runFromLine' || mode === 'runFeature') && (runtime
                    ? runtimeDesiredPoints.length > 0
                    : !!this.value.breakpoints?.lines.length && sameVanessaFeaturePath(filePath, this.value.breakpoints.filePath));
                // The legacy combined reload can lose its completion callback. Load only the requested file before running the tree.
                const loadBeforeRun = !withBreakpoints && (selectedScenario || mode === 'runFeature' && sourceText !== undefined &&
                    this.value.capabilities?.loadFeature.supported && !this.value.capabilities.runAsync.supported);
                if (withBreakpoints) {
                    for (const capability of ['loadFeature', 'openFeature', 'editor', 'selectStep'] as const) { this.require(capability); }
                    if (!selectedScenario) { this.require('runCurrent'); }
                }
                if (withBreakpoints && mode === 'runFeature') { this.require('runAll'); }
                if (sourceText !== undefined && mode !== 'oneStep' && this.resultSourceResolver) {
                    const rawResultMap = await this.resultSourceResolver(filePath, runtime ? runtime.text : sourceText, request.controller.signal).catch(() => undefined);
                    assertSource();
                    let resultMap = rawResultMap;
                    if (runtime && rawResultMap) {
                        // Keep the original and temporary maps aligned for consecutive export steps.
                        const runtimeSteps: VanessaResultStepSource[] = [];
                        const originalSteps: VanessaResultStepSource[] = [];
                        for (const step of rawResultMap.steps) {
                            const mapped = runtime.toOriginalLine(step.lineNumber);
                            if (mapped === undefined) { continue; }
                            runtimeSteps.push(step);
                            originalSteps.push({ ...step, lineNumber: mapped });
                        }
                        resultMap = { steps: originalSteps, isCurrent: rawResultMap.isCurrent };
                        runtime = { ...runtime, runtimeSteps };
                    }
                    this.executionSource = { generation, filePath, text: sourceText, resultMap, ...(runtime ? { runtime } : {}) };
                }
                const before = this.value.capabilities?.results.supported ? await this.readResults(generation) : undefined;
                request.beforeRunId = before?.runId;
                assertSource();
                const source = sourceText === undefined ? undefined : { filePath, text: sourceText };
                const targetFilePath = runtime?.filePath ?? filePath;
                const targetLineNumber = runtime?.lineNumber ?? lineNumber;
                const targetSource = runtime ? { filePath: runtime.filePath, text: runtime.text } : source;
                const toOriginal = (line: number | undefined) => line === undefined ? undefined : runtime ? runtime.toOriginalLine(line) : line;
                const expectedLine = exactLines && mode === 'oneStep' && source
                    ? resolveVanessaStepLine({ ...source, uri: 'file:///runtime.feature', line: lineNumber - 1, version: 0, dirty: false },
                        lineNumber - 1, 'runFromLine') + 1 : lineNumber;
                let stepFilePath = targetFilePath;
                if (targetSource && !withBreakpoints) {
                    const loadForRun = selectedScenario || mode === 'runFeature' || mode === 'runFromLine';
                    if (loadForRun && (exactLines || loadBeforeRun)) {
                        const editor = await this.readEditor(generation);
                        if (editor && (editor.dirty && (sameVanessaFeaturePath(filePath, editor.featurePath) || sameVanessaFeaturePath(targetFilePath, editor.featurePath)) ||
                            editor.dirtyTabs?.some(tab => sameVanessaFeaturePath(filePath, tab) || sameVanessaFeaturePath(targetFilePath, tab)))) { throw new VanessaEditorSourceMismatchError(); }
                        assertSource();
                    }
                    if (loadBeforeRun) {
                        assertSource();
                        await this.invokeChecked('load_features', { path: targetFilePath }, generation);
                    }
                    assertLaunch();
                    if (loadForRun && !(exactLines && loadBeforeRun)) { await this.invokeChecked('open_feature_file', { filePath: targetFilePath }, generation); }
                    assertLaunch();
                    let editor;
                    try { editor = await this.readEditor(generation, targetSource, !loadForRun); }
                    catch (error) {
                        if (!(error instanceof VanessaEditorSourceMismatchError) || mode === 'resume') { throw error; }
                        editor = await this.reloadSavedFeature(generation, targetSource, isCurrent);
                    }
                    if (!editor || !sameVanessaFeaturePath(targetFilePath, editor.featurePath)) {
                        if (mode === 'resume') { throw new VanessaEditorSourceMismatchError(); }
                        await this.invokeChecked('open_feature_file', { filePath: targetFilePath }, generation);
                        editor = await this.readEditor(generation, targetSource);
                    }
                    if (!editor || !sameVanessaFeaturePath(targetFilePath, editor.featurePath)) { throw new VanessaEditorSourceMismatchError(); }
                    if (loadForRun && editor.scenarioCount === 0) {
                        await this.prepareFeatureTree(targetFilePath, generation, syntaxChanges, assertSaved, targetSource);
                    }
                    // Vanessa identifies tabs by the literal path. Its own normalized
                    // Windows spelling can differ from VS Code's (for example c: / C:).
                    if (mode === 'oneStep') { stepFilePath = editor.featurePath; }
                    if (mode === 'resume' && editor.lineNumber !== targetLineNumber) { throw new Error('Vanessa moved away from the confirmed breakpoint. Select a step explicitly.'); }
                    assertLaunch();
                    if (mode === 'runFromLine') {
                        await this.selectPreparedStep(targetFilePath, targetLineNumber, generation, syntaxChanges, assertSaved, targetSource);
                        assertLaunch();
                        const selected = await this.readEditor(generation, targetSource);
                        if (!selected || selected.dirty || !sameVanessaFeaturePath(targetFilePath, selected.featurePath) || selected.lineNumber !== targetLineNumber) {
                            throw new Error('Vanessa did not select the requested feature step.');
                        }
                    }
                }
                if (mode === 'resume' && !targetSource) { throw new Error('Continue requires the current saved feature content.'); }
                let points: readonly number[] = [];
                let ownedPoints: readonly number[] = [];
                let selectedRunLine: number | undefined;
                const runtimeBreakpoints = runtime ? new VanessaBreakpointReconciler() : undefined;
                const restoreRunPoints = async () => {
                    if (!withBreakpoints) { return; }
                    if (runtime && runtimeBreakpoints) {
                        points = await runtimeBreakpoints.reconcile({ generation, filePath: targetFilePath }, runtimeDesiredPoints,
                            this.breakpointPorts(generation, undefined, targetSource));
                        return;
                    }
                    points = await this.breakpointSync.restore({ generation, filePath }, points, ownedPoints, this.breakpointPorts(generation, undefined, source));
                    this.publishBreakpoints(filePath, points, generation);
                };
                if (mode === 'resume') {
                    if (runtime && runtimeBreakpoints) {
                        points = await runtimeBreakpoints.reconcile({ generation, filePath: targetFilePath }, undefined,
                            this.breakpointPorts(generation, isCurrent, targetSource));
                    } else {
                        points = await this.breakpointSync.reconcile({ generation, filePath }, undefined, this.breakpointPorts(generation, isCurrent, source));
                        this.publishBreakpoints(filePath, points, generation);
                    }
                }
                if (withBreakpoints) {
                    const ports = this.breakpointPorts(generation, isCurrent, targetSource);
                    if (runtime) {
                        assertSource();
                        await this.invokeChecked('load_features', { path: targetFilePath }, generation);
                        await this.invokeChecked('open_feature_file', { filePath: targetFilePath }, generation);
                        const loaded = await this.readEditor(generation, targetSource);
                        if (loaded?.scenarioCount === 0) { await this.prepareFeatureTree(targetFilePath, generation, syntaxChanges, assertSaved, targetSource); }
                        await this.selectPreparedStep(targetFilePath, targetLineNumber, generation, syntaxChanges, assertSaved, targetSource);
                        await restoreRunPoints();
                    } else {
                        const active = await ports.editor();
                        if (!active || !sameVanessaFeaturePath(filePath, active.featurePath)) { await this.invokeChecked('open_feature_file', { filePath }, generation); }
                        const target = { generation, filePath };
                        points = await this.breakpointSync.reconcile(target, undefined, ports);
                        ownedPoints = this.breakpointSync.ownedLines(target);
                        assertSource();
                        try {
                            await this.invokeChecked('load_features', { path: filePath }, generation);
                            await this.invokeChecked('open_feature_file', { filePath }, generation);
                            const loaded = await this.readEditor(generation, source);
                            if (loaded?.scenarioCount === 0) { await this.prepareFeatureTree(filePath, generation, syntaxChanges, assertSaved, source); }
                            if (mode === 'runFromLine') { await this.selectPreparedStep(filePath, lineNumber, generation, syntaxChanges, assertSaved, source); }
                        } finally {
                            // Reload clears foreign points too. Restore the captured same-file state even
                            // if the local source tab switched meanwhile; the final guard still blocks execution.
                            await restoreRunPoints();
                        }
                    }
                    const selected = await ports.editor();
                    if (!selected || selected.dirty || !sameVanessaFeaturePath(targetFilePath, selected.featurePath) || mode === 'runFromLine' && selected.lineNumber !== targetLineNumber) {
                        throw new Error('Vanessa did not select the requested feature step.');
                    }
                }
                if (selectedScenario) {
                    let selection: number | undefined;
                    for (const candidate of scenarioLines) {
                        assertSource();
                        try { await this.selectPreparedStep(filePath, candidate, generation, syntaxChanges, assertSaved, source, restoreRunPoints); }
                        catch (error) {
                            // Older Vanessa classifies exported calls and some blocks as non-selectable rows.
                            if (error instanceof VanessaCommandRejectedError && /нет шага, который можно выполнить|no (?:executable )?step (?:that can be executed|to execute)/iu.test(error.message)) { continue; }
                            throw error;
                        }
                        selection = candidate;
                        break;
                    }
                    if (selection === undefined) { throw new VanessaCommandRejectedError('Vanessa needs a selectable step inside this scenario.'); }
                    selectedRunLine = selection;
                    const editor = await this.readEditor(generation, source);
                    if (!editor || editor.dirty || !sameVanessaFeaturePath(filePath, editor.featurePath) || editor.lineNumber !== selection) {
                        throw new VanessaEditorSourceMismatchError();
                    }
                }
                assertSource();
                const args = selectedScenario ? { mode: 'selected' }
                    : mode === 'resume' ? { mode: 'fromCurrentStep' }
                    : withBreakpoints || loadBeforeRun ? { mode: mode === 'runFeature' ? 'all' : 'fromCurrentStep' }
                        : targetSource && mode === 'runFromLine' && exactLines ? { mode: 'fromCurrentStep' }
                        : targetSource && (mode === 'runFeature' || mode === 'runFromLine') ? { filePath: targetFilePath, ...(mode === 'runFromLine' ? { lineNumber: targetLineNumber } : {}), mode: mode === 'runFeature' ? 'reloadAndRun' : 'reloadAndRunFromLine' }
                        : mode === 'runFeature' ? { filePath: targetFilePath, mode: 'reloadAndRun' }
                            : { filePath: mode === 'oneStep' ? stepFilePath : targetFilePath, lineNumber: targetLineNumber,
                                ...(mode === 'oneStep' && exactLines ? { details: true, reload: false } : {}),
                                ...(mode === 'runFromLine' ? { mode: 'reloadAndRunFromLine' } : {}) };
                // .45's one-step tool loads the feature internally, which can erase its
                // breakpoints. Capture the actual same-file list, including foreign points.
                let stepPoints: readonly number[] | undefined;
                let stepOwned: readonly number[] = [];
                const target = { generation, filePath };
                if (mode === 'oneStep' && (source || this.value.breakpoints && sameVanessaFeaturePath(filePath, this.value.breakpoints.filePath)) &&
                    this.value.capabilities?.breakpoints.supported && this.value.capabilities.editor.supported) {
                    stepPoints = await this.breakpointSync.reconcile(target, undefined, this.breakpointPorts(generation, isCurrent, source));
                    stepOwned = this.breakpointSync.ownedLines(target);
                    this.publishBreakpoints(filePath, stepPoints, generation);
                }
                await assertSaved();
                assertLaunch();
                let result: Awaited<ReturnType<VanessaControlTransport['callTool']>>;
                try {
                    request.executing = true;
                    result = await this.invoke(tool, args, generation, request.controller.signal);
                    if (tool === 'run_scenario' && mode !== 'resume' && !request.stopRequested && !request.confirmedFailure) {
                        result = await this.retryCompatibleSyntaxChecks(result, generation, syntaxChanges, async () => {
                            request.executing = false;
                            await assertSaved();
                            assertLaunch();
                        }, async () => {
                            if (targetSource && this.value.capabilities?.runtimeSyntax.supported &&
                                (args.mode === 'selected' || args.mode === 'all' || args.mode === 'fromCurrentStep')) {
                                await this.prepareFeatureTree(targetFilePath, generation, syntaxChanges, assertSaved, targetSource);
                                await restoreRunPoints();
                                const retryLine = selectedRunLine ?? (mode === 'runFromLine' ? targetLineNumber : undefined);
                                if (retryLine !== undefined) {
                                    await this.selectPreparedStep(targetFilePath, retryLine, generation, syntaxChanges, assertSaved, targetSource, restoreRunPoints);
                                }
                            }
                            await assertSaved();
                            assertLaunch();
                            request.executing = true;
                            return this.invoke(tool, args, generation, request.controller.signal);
                        });
                    }
                } finally {
                    if (stepPoints?.length && this.value.generation === generation) {
                        try {
                            // A local tab change must not strand points erased by the reload.
                            // The ports still verify the remote tab and its saved content.
                            const restored = await this.breakpointSync.restore(target, stepPoints, stepOwned, this.breakpointPorts(generation, undefined, source));
                            this.publishBreakpoints(filePath, restored, generation);
                        } catch (error) {
                            this.set({ ...this.value, breakpoints: undefined });
                            throw error;
                        }
                    }
                }
                const parsed = parseVanessaControlReply(tool, result);
                if (parsed.kind === 'detailedStepResult' && (parsed.requestedLine !== lineNumber ||
                    parsed.executedLine !== expectedLine || !sameVanessaFeaturePath(filePath, parsed.featurePath))) {
                    throw new VanessaCommandRejectedError('Vanessa did not select the requested feature step.');
                }
                const executedLine = parsed.kind === 'detailedStepResult' ? parsed.executedLine : undefined;
                let status: VanessaControlExecution['status'] = ['failed', 'stopped'].includes(this.value.execution!.status) ? this.value.execution!.status
                    : parsed.kind === 'runFailure' ? 'failed' : executedLine !== undefined ? 'passed'
                        : parsed.kind === 'stepResult' || parsed.kind === 'runResult' ? parsed.status : 'unknown';
                // .45 can acknowledge an unknown/Pending step as successful. Read actual
                // post-command state and results even when execute_feature_step says success.
                // A background poll issued before the command may still describe its predecessor.
                // Drain it, then require an observation requested after this command completed.
                const previousObservation = this.refresh;
                if (previousObservation) { await previousObservation.catch(() => undefined); }
                this.checkGeneration(generation);
                let stateError: unknown;
                try { await this.refreshState(); }
                catch (error) { this.checkGeneration(generation); stateError = error; }
                // VA .54 can answer a failed single-step command before clearing its running flag.
                // Wait for that same failed step to become idle before reading its terminal result.
                const failedOneStepStillRunning = () => {
                    const current = this.value.observed;
                    return mode === 'oneStep' && result.isError && current?.state === 'running' && current.stepStatus === 'failed' &&
                        current.lineNumber === targetLineNumber && !!current.featurePath && sameVanessaFeaturePath(targetFilePath, current.featurePath);
                };
                if (!stateError && failedOneStepStillRunning()) {
                    const runId = this.latestRunId;
                    const deadline = Date.now() + 10_000;
                    while (Date.now() < deadline && !request.confirmedStop && this.latestRunId === runId && failedOneStepStillRunning()) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        this.checkGeneration(generation);
                        try { await this.refreshState(); }
                        catch (error) { this.checkGeneration(generation); stateError = error; break; }
                    }
                }
                if (request.confirmedStop) { return; }
                const observed = this.value.observed;
                const matches = observed?.featurePath && sameVanessaFeaturePath(targetFilePath, observed.featurePath) &&
                    (mode !== 'oneStep' || observed.lineNumber === (executedLine ?? targetLineNumber));
                const observedLine = observed?.lineNumber !== undefined ? toOriginal(observed.lineNumber) : undefined;
                // Some VA versions return ACTION_FAILED on the outstanding run instead of a Broken step.
                const observedOwnRun = matches && request.observedRunId && request.observedRunId === this.latestRunId;
                if ((request.stopRequested || observedOwnRun) && !request.confirmedFailure && !stateError && observed?.state === 'idle' &&
                    (result.isError && isUserStop(commandFailureText(result)) || parsed.kind === 'runFailure' && isUserStop(parsed.message))) {
                    const execution = this.value.execution!;
                    this.set({ ...this.value, execution: this.stoppedExecution(execution, execution.currentLineNumber ?? execution.lineNumber) });
                    return;
                }
                const after = this.value.capabilities?.results.supported ? await this.readResults(generation) : undefined;
                if ((selectedScenario || mode === 'runFeature' || mode === 'runFromLine') && before?.runId !== undefined && (!after?.runId || after.runId === before.runId)) {
                    this.failureValue = undefined;
                    this.set({ ...this.value, execution: Object.freeze({ ...this.value.execution!, status: 'unknown', steps: undefined, currentLineNumber: undefined }) });
                    throw new VanessaCommandRejectedError(safeFailureText(commandFailureText(result) ?? 'Vanessa did not confirm a new run. Refresh state before retrying.'));
                }
                if (matches && ['failed', 'pending'].includes(observed.stepStatus ?? '')) { status = 'failed'; }
                if (after && matches && after.parsed.kind === 'runtimeResult' && after.parsed.status !== 'passed' &&
                    (after.hash !== before?.hash || ['failed', 'pending'].includes(observed.stepStatus ?? ''))) {
                    status = 'failed';
                    if (after.parsed.message) { this.failureValue = Object.freeze({ generation, filePath, lineNumber: observedLine ?? lineNumber, message: safeFailureText(after.parsed.message), ...after.presentation }); }
                }
                if (before && after && after.hash !== before.hash && after.parsed.kind === 'failureResult' && sameVanessaFeaturePath(filePath, after.parsed.featurePath) &&
                    (mode !== 'oneStep' || lineNumber === after.parsed.lineNumber)) {
                    status = 'failed';
                    this.failureValue = Object.freeze({ generation, filePath, lineNumber: after.parsed.lineNumber,
                        message: safeFailureText(after.message ?? 'Vanessa reported a failed step without an error description.'), ...after.presentation });
                }
                if (status === 'failed' && !this.failureValue) {
                    const message = (parsed.kind === 'runFailure' ? parsed.message : undefined)
                        ?? after?.message ?? (parsed.kind !== 'stepResult' && parsed.kind !== 'runResult' && parsed.kind !== 'runFailure' ? commandFailureText(result) : undefined)
                        ?? 'Vanessa reported a failed step without an error description.';
                    const failedLine = parsed.kind === 'runFailure' ? toOriginal(parsed.lineNumber) ?? lineNumber : matches ? observedLine ?? lineNumber : lineNumber;
                    this.failureValue = Object.freeze({ generation, filePath, lineNumber: failedLine, message: safeFailureText(message), ...(parsed.kind !== 'runFailure' ? after?.presentation : {}) });
                }
                if (stateError && status !== 'failed') { throw stateError; }
                let stopLine: number | undefined;
                let runtimeStopLine: number | undefined;
                if (status === 'unknown' && !result.isError && points.length && this.runningLines.size) {
                    await this.refreshState();
                    const observed = this.value.observed;
                    const editor = await this.breakpointPorts(generation).editor();
                    if (observed?.state === 'idle' && observed.featurePath && sameVanessaFeaturePath(targetFilePath, observed.featurePath) &&
                        observed.lineNumber && !observed.stepStatus && points.includes(observed.lineNumber) && editor && !editor.dirty &&
                        sameVanessaFeaturePath(targetFilePath, editor.featurePath) && editor.lineNumber === observed.lineNumber) {
                        const mappedStop = toOriginal(observed.lineNumber);
                        if (mappedStop !== undefined) { status = 'stopped'; stopLine = mappedStop; runtimeStopLine = observed.lineNumber; }
                    }
                }
                let nextLineNumber: number | undefined;
                if (status === 'passed' && mode === 'oneStep' && this.value.capabilities?.editor.supported) {
                    try {
                        const editor = await this.readEditor(generation, source);
                        if (editor && !editor.dirty && sameVanessaFeaturePath(filePath, editor.featurePath)) { nextLineNumber = editor.lineNumber; }
                    } catch { this.checkGeneration(generation); }
                }
                const completed = new Map(this.value.execution?.steps?.map(step => [step.lineNumber, step]));
                if (after && (after.hash !== before?.hash || parsed.kind === 'runResult' && parsed.status === 'passed')) {
                    for (const step of after.steps) { completed.set(step.lineNumber, step); }
                }
                if (mode === 'oneStep') { completed.set(executedLine ?? lineNumber, { lineNumber: executedLine ?? lineNumber, status }); }
                this.set({ ...this.value, execution: Object.freeze({ ...this.value.execution!, status, steps: Object.freeze([...completed.values()].sort((a, b) => a.lineNumber - b.lineNumber)), ...(nextLineNumber ? { nextLineNumber } : {}),
                    ...(status === 'failed' && this.failureValue ? { currentLineNumber: this.failureValue.lineNumber } : {}),
                    ...(status === 'passed' && executedLine ? { currentLineNumber: executedLine } : {}),
                    ...(stopLine ? { currentLineNumber: stopLine, stopReason: 'breakpoint' as const } : {}) }) });
                if (stopLine && sourceText !== undefined) {
                    this.resumeSource = {
                        generation, filePath, lineNumber: stopLine,
                        hash: createHash('sha256').update(sourceText).digest('hex'),
                        ...(runtime && runtimeStopLine ? { runtime: { ...runtime, lineNumber: runtimeStopLine } } : {})
                    };
                }
                if (stateError || result.isError) {
                    if (status === 'failed') { throw new VanessaConfirmedRunFailureError(this.failureValue?.message ?? 'The failed execution was confirmed, but a Vanessa MCP request failed.'); }
                    throw new VanessaCommandRejectedError(safeFailureText(commandFailureText(result) ?? 'Vanessa reported a tool error.'));
                }
            } catch (error) {
                if (error instanceof VanessaLaunchCancelled && this.runRequest === request && this.value.generation === generation) {
                    this.set({ ...this.value, execution: Object.freeze({ ...this.value.execution!, status: 'stopped' }) });
                    return;
                }
                if ((!request.confirmedStop && !request.confirmedFailure) || this.value.generation !== generation) { throw error; }
            } finally {
                try {
                    const execution = this.value.execution;
                    if (this.runRequest === request && request.executing && request.observedRunId && execution?.status === 'stopped' &&
                        execution.mode !== 'oneStep' && this.executionSource && this.value.capabilities?.resultsJson.supported) {
                        const stopped = await this.withPassedSteps(execution, request.observedRunId, generation);
                        if (this.runRequest === request && stopped !== execution) { this.set({ ...this.value, execution: stopped }); }
                    }
                } finally {
                    // If the run was dispatched but the result is unknown, Vanessa can still be using the copy.
                    const unconfirmedRuntime = request.executing &&
                        (this.value.execution?.status === 'running' || this.value.execution?.status === 'unknown') ? runtime?.filePath : undefined;
                    try {
                        request.executing = false;
                        await this.restoreTemporaryFeatureSettings(generation, syntaxChanges);
                    } finally {
                        if (this.runRequest === request) {
                            this.runRequest = undefined;
                            if (generation === this.value.generation) {
                                await this.cleanupTrimmedFeatures(this.resumeSource?.runtime?.filePath ?? unconfirmedRuntime);
                            }
                        }
                    }
                }
            }
        });
    }

    private async withPassedSteps(execution: VanessaControlExecution, runId: string, generation: number): Promise<VanessaControlExecution> {
        const result = await this.readResults(generation, this.executionSource, execution, runId);
        if (result?.runId !== runId || !result.steps.length) { return execution; }
        const steps = new Map(execution.steps?.map(step => [step.lineNumber, step]));
        for (const step of result.steps) {
            // The active/stopped visit wins over a previous successful iteration of the same line.
            if (step.status === 'passed' && step.lineNumber !== execution.currentLineNumber && !steps.has(step.lineNumber)) {
                steps.set(step.lineNumber, step);
            }
        }
        if (steps.size === (execution.steps?.length ?? 0)) { return execution; }
        return Object.freeze({ ...execution, steps: Object.freeze([...steps.values()].sort((a, b) => a.lineNumber - b.lineNumber)) });
    }

    private stoppedExecution(execution: VanessaControlExecution, lineNumber: number): VanessaControlExecution {
        const steps = (execution.steps ?? []).filter(step => step.lineNumber !== lineNumber);
        steps.push({ lineNumber, status: 'stopped' });
        return Object.freeze({ ...execution, status: 'stopped', currentLineNumber: lineNumber, steps: Object.freeze(steps) });
    }

    async stop(): Promise<void> {
        this.require('stop');
        const generation = this.value.generation;
        const request = this.runRequest;
        if (request) { request.stopRequested = true; }
        this.set({ ...this.value, status: 'stopping' });
        // Preparation has not dispatched a run. A remote Stop here could target the next run.
        if (request && !request.executing) { request.controller.abort(); return; }
        try { await this.invokeChecked('stop_scenario', {}, generation); }
        catch {
            if (request && (request.confirmedStop || request !== this.runRequest) && generation === this.value.generation) { return; }
            if (generation === this.value.generation) {
                this.set({ ...this.value, status: 'unknown', error: 'request',
                    execution: this.value.execution ? Object.freeze({ ...this.value.execution, status: 'unknown' }) : undefined });
            }
            throw new Error('Could not confirm the Vanessa stop request. Refresh state before retrying.');
        }
        // An acknowledgement is not evidence of a paused/stopped executor.
        if (!this.mutation) { await this.refreshState(); }
    }

    /** Undefined desired lines reads only. Selection changes share the mutation lock with runs. */
    async synchronizeBreakpoints(filePath: string, desired?: readonly number[], isCurrent?: () => boolean, sourceText?: string,
        openIfAbsent = true): Promise<readonly number[]> {
        this.validateStep(filePath, 1); this.require('breakpoints'); this.require('editor'); this.require('openFeature');
        if (sourceText !== undefined) { this.require('editorContent'); }
        let confirmed: readonly number[] = [];
        await this.mutate(async generation => {
            confirmed = await this.synchronizeBreakpointsInSession(generation, filePath, desired, isCurrent, sourceText, openIfAbsent);
        }, false);
        return confirmed;
    }

    private async synchronizeBreakpointsInSession(generation: number, filePath: string, desired?: readonly number[],
        isCurrent?: () => boolean, sourceText?: string, openIfAbsent = true): Promise<readonly number[]> {
        const ports = this.breakpointPorts(generation, isCurrent, sourceText === undefined ? undefined : { filePath, text: sourceText });
        ports.assertCurrent();
        if (!openIfAbsent && desired === undefined) {
            const currentTab = await this.readEditor(generation);
            ports.assertCurrent();
            if (currentTab?.dirtyTabs?.some(tab => sameVanessaFeaturePath(filePath, tab))) { throw new VanessaEditorSourceMismatchError(); }
            if (!currentTab || !sameVanessaFeaturePath(filePath, currentTab.featurePath)) {
                // Avoid opening a large feature just to probe breakpoints before a trimmed runFromLine.
                return this.value.breakpoints && sameVanessaFeaturePath(filePath, this.value.breakpoints.filePath)
                    ? this.value.breakpoints.lines
                    : this.breakpointSync.ownedLines({ generation, filePath });
            }
        }
        let active;
        try { active = await ports.editor(); }
        catch (error) {
            if (!(error instanceof VanessaEditorSourceMismatchError) || sourceText === undefined) { throw error; }
            active = await this.reloadSavedFeature(generation, { filePath, text: sourceText }, isCurrent);
        }
        ports.assertCurrent();
        if (!active || !sameVanessaFeaturePath(filePath, active.featurePath)) { await this.invokeChecked('open_feature_file', { filePath }, generation); }
        ports.assertCurrent();
        const confirmed = await this.breakpointSync.reconcile({ generation, filePath }, desired, ports);
        this.breakpointSource = sourceText === undefined ? undefined : { generation, filePath, text: sourceText };
        this.publishBreakpoints(filePath, confirmed, generation);
        return confirmed;
    }

    private async readEditor(generation: number, source?: { filePath: string; text: string }, allowAbsent = false) {
        const parsed = parseVanessaControlReply('get_editor_state', await this.invoke('get_editor_state', { includeContent: !!source }, generation));
        if (allowAbsent && parsed.kind !== 'editor') { return undefined; }
        if (source && (parsed.kind !== 'editor' || sameVanessaFeaturePath(source.filePath, parsed.featurePath) &&
            (parsed.dirty || parsed.content === undefined || !nativeDocumentTextMatchesFileText(source.text.replace(/^\uFEFF/u, ''), parsed.content)) ||
            parsed.dirtyTabs?.some(tab => sameVanessaFeaturePath(source.filePath, tab)))) {
            throw new VanessaEditorSourceMismatchError();
        }
        return parsed.kind === 'editor' ? parsed : undefined;
    }

    /** Explicit execution/breakpoint commands may reload a clean stale copy, never a dirty Vanessa editor. */
    private async reloadSavedFeature(generation: number, source: { filePath: string; text: string }, isCurrent?: () => boolean) {
        const assertCurrent = () => { this.checkGeneration(generation); if (isCurrent && !isCurrent()) { throw new Error('The active feature changed.'); } };
        assertCurrent();
        const active = parseVanessaControlReply('get_editor_state', await this.invoke('get_editor_state', { includeContent: true }, generation));
        const matching = active.kind === 'editor' && sameVanessaFeaturePath(source.filePath, active.featurePath);
        if (active.kind === 'editor' && (matching && (active.dirty || active.content === undefined) ||
            active.dirtyTabs?.some(tab => sameVanessaFeaturePath(source.filePath, tab)))) { throw new VanessaEditorSourceMismatchError(); }
        const target = { generation, filePath: source.filePath };
        let points: readonly number[] = [];
        const owned = this.breakpointSync.ownedLines(target);
        if (matching && this.value.capabilities?.breakpoints.supported) {
            const reply = parseVanessaControlReply('manage_breakpoints', await this.invoke('manage_breakpoints', { action: 'list' }, generation));
            if (reply.kind !== 'breakpoints') { throw new VanessaBreakpointUnavailableError(); }
            const after = parseVanessaControlReply('get_editor_state', await this.invoke('get_editor_state', { includeContent: true }, generation));
            if (after.kind !== 'editor' || after.dirty || !sameVanessaFeaturePath(source.filePath, after.featurePath) || after.content !== active.content) {
                throw new VanessaEditorSourceMismatchError();
            }
            points = reply.lines;
        }
        assertCurrent(); await this.invokeChecked('open_feature_file', { filePath: source.filePath }, generation);
        const loaded = await this.readEditor(generation, source);
        if (!loaded || !sameVanessaFeaturePath(source.filePath, loaded.featurePath)) { throw new VanessaEditorSourceMismatchError(); }
        if (points.length) {
            const restored = await this.breakpointSync.restore(target, points, owned, this.breakpointPorts(generation, undefined, source));
            this.publishBreakpoints(source.filePath, restored, generation);
        }
        assertCurrent(); return loaded;
    }

    private breakpointPorts(generation: number, isCurrent?: () => boolean, source?: { filePath: string; text: string }): VanessaBreakpointPorts {
        return {
            assertCurrent: () => {
                this.checkGeneration(generation);
                if (isCurrent && !isCurrent()) { throw new Error('The active feature changed.'); }
            }, editor: () => this.readEditor(generation, source), list: async () => {
                const parsed = parseVanessaControlReply('manage_breakpoints', await this.invoke('manage_breakpoints', { action: 'list' }, generation));
                if (parsed.kind === 'breakpointsUnavailable') { throw new VanessaBreakpointUnavailableError(); }
                if (parsed.kind !== 'breakpoints') { throw new Error('Unknown Vanessa breakpoint response.'); }
                return parsed.lines;
            }, toggle: async line => { await this.invokeChecked('manage_breakpoints', { action: 'toggle', line }, generation); }
        };
    }
    private publishBreakpoints(filePath: string, lines: readonly number[], generation: number): void {
        this.set({ ...this.value, breakpoints: Object.freeze({ filePath, lines,
            ownedLines: Object.freeze(this.breakpointSync.ownedLines({ generation, filePath }).filter(line => lines.includes(line))) }) });
    }

    private async mutate(work: (generation: number) => Promise<void>, invalidateExecutionOnError = true): Promise<void> {
        if (this.busy) { throw new VanessaControlBusyError(); }
        if (this.value.status !== 'ready') { throw new Error('Refresh Vanessa state before executing a command.'); }
        const generation = this.value.generation;
        this.mutation = true;
        try { await work(generation); }
        catch (error) {
            if (generation === this.value.generation && invalidateExecutionOnError && !(error instanceof VanessaConfirmedRunFailureError)) {
                this.set({ ...this.value, status: 'unknown', error: 'request',
                    execution: this.value.execution ? Object.freeze({ ...this.value.execution, status: 'unknown' }) : undefined });
            }
            if (error instanceof VanessaCommandRejectedError || error instanceof VanessaBreakpointUnavailableError || error instanceof VanessaBreakpointConfirmationError || error instanceof VanessaEditorSourceMismatchError || error instanceof VanessaClientControlError || error instanceof VanessaVariableControlError || error instanceof VanessaFormControlError || error instanceof VanessaAuthoringError || error instanceof VanessaDiagnosticError) { throw error; }
            throw new Error('Vanessa command was not confirmed. Refresh state before retrying.');
        } finally {
            if (generation === this.value.generation) {
                this.mutation = false;
                await this.refreshState().catch(() => undefined);
            }
        }
    }

    private require(capability: keyof VanessaControlCapabilities): void {
        if (!this.wire || !this.value.capabilities?.[capability].supported) { throw new Error(`Vanessa MCP capability unavailable: ${capability}.`); }
    }
    private validateStep(filePath: string, lineNumber: number): void {
        if (!filePath.trim() || !Number.isSafeInteger(lineNumber) || lineNumber < 1) { throw new Error('A saved feature and positive line number are required.'); }
    }
    private checkGeneration(generation: number): void {
        if (this.value.generation !== generation) { throw new Error('Vanessa session changed.'); }
    }
    private async invoke(name: string, args: Record<string, unknown>, generation: number, operationSignal?: AbortSignal) {
        this.checkGeneration(generation);
        const signal = operationSignal ? AbortSignal.any([operationSignal, this.lifetime!.signal]) : this.lifetime?.signal;
        const background = name === 'get_vanessa_automation_state' || !!this.externalRun && !this.mutation && ['get_editor_state', 'get_test_results'].includes(name)
            || name === 'get_va_settings' && args.key === 'КаталогиБиблиотек'
            || name === 'manage_test_client_profiles' && args.action === 'get_list'
            || name === 'user_actions_recording' && args.action === 'status';
        const request = Symbol(); this.requests.set(request, { tool: name, background }); this.publishRequests();
        try {
        const result = await this.wire!.callTool(name, args, signal,
            ['run_scenario', 'execute_feature_step'].includes(name) ? progress => {
                if (!signal?.aborted && this.value.generation === generation && this.mutation && this.value.execution) {
                    this.set({ ...this.value, execution: Object.freeze({ ...this.value.execution, progress }) });
                }
            } : undefined);
        this.checkGeneration(generation); return result;
        } catch (error) {
            if (error instanceof VanessaControlTransportError) { throw new VanessaCommandRejectedError(`${error.message} Tool: ${name}.`); }
            throw error;
        } finally { this.requests.delete(request); if (this.value.generation === generation) { this.publishRequests(); } }
    }
    private publishRequests(): void {
        const requests = [...this.requests.values()];
        const foreground = requests.filter(request => !request.background);
        const candidates = foreground.length ? foreground : requests;
        const selected = candidates.find(request => ['get_form_analysis', 'user_actions_recording', 'execute_feature_step', 'run_scenario'].includes(request.tool)) ?? candidates[0];
        this.set({ ...this.value, request: selected ? Object.freeze({ ...selected, count: requests.length }) : undefined });
    }
    private async invokeChecked(name: string, args: Record<string, unknown>, generation: number): Promise<void> {
        const result = await this.invoke(name, args, generation);
        if (result.isError) { throw new VanessaCommandRejectedError(safeFailureText(commandFailureText(result) ?? 'Vanessa reported a tool error.')); }
    }
    private async readResults(generation: number, source = this.executionSource, execution = this.value.execution, partialRunId?: string) {
        try {
            const result = await this.invoke('get_test_results', this.value.capabilities?.resultsJson?.supported ? { format: 'json' } : {}, generation);
            let parsed = parseVanessaControlReply('get_test_results', result);
            const text = result.content?.filter(item => item.type === 'text').map(item => 'text' in item ? item.text : '').join('\n').replace(/\r\n/gu, '\n') ?? '';
            const structured = readVanessaStructuredReply(result);
            const structuredError = structured?.error as { message?: unknown } | undefined;
            const message = parsed.kind === 'failureResult' || parsed.kind === 'runtimeResult' && parsed.status !== 'passed'
                ? typeof structuredError?.message === 'string' ? structuredError.message : /^- (?:Ошибка|Error): ([^\r\n]+)$/mu.exec(text)?.[1] : undefined;
            const technical = parsed.kind === 'failureResult' ? /\n\n((?:Технические данные|Technical data):\n[\s\S]*?)(?=\n## (?:Шаги|Steps) \()/u.exec(text)?.[1] : undefined;
            const scenarioName = technical ? /^        ИмяСценария: (.+)$/mu.exec(technical)?.[1].trim() : undefined;
            const failedSteps = parsed.kind === 'failureResult' || parsed.kind === 'runtimeResult' && parsed.status === 'failed'
                ? [...text.matchAll(/^\d+\. ([^\n]+) → \*\*Failed\*\*/gmu)] : [];
            const structuredStep = structured?.failedStep as { name?: unknown } | undefined;
            const stepDescription = typeof structuredStep?.name === 'string' ? structuredStep.name : failedSteps.length === 1 ? failedSteps[0][1] : undefined;
            const presentation = { ...(scenarioName ? { scenarioName: safeFailureText(scenarioName) } : {}),
                ...(technical ? { details: safeFailureText(technical.trim(), 20_000) } : {}),
                ...(stepDescription ? { stepDescription: safeFailureText(stepDescription) } : {}) };
            const expanded = source?.resultMap && await source.resultMap.isCurrent() ? source.resultMap.steps : undefined;
            this.checkGeneration(generation);
            const runtime = source?.runtime;
            const resultsFilePath = runtime?.filePath ?? source?.filePath;
            const resultsText = runtime?.text ?? source?.text;
            const firstLine = execution ? (runtime ? runtime.lineNumber : firstExecutionLine(execution)) : 1;
            const runtimeExpanded = expanded && runtime
                ? (runtime.runtimeSteps ?? expanded.flatMap(step => {
                    const mapped = runtime.toRuntimeLine(step.lineNumber);
                    return mapped ? [{ ...step, lineNumber: mapped }] : [];
                }))
                : expanded;
            const rawSteps = source && resultsText !== undefined && execution ? mapVanessaStepResults(result, resultsText,
                firstLine, this.observedScenarioName, runtimeExpanded, resultsFilePath, partialRunId) : [];
            const steps = (runtime ? rawSteps.flatMap(step => {
                const mapped = runtime.toOriginalLine(step.lineNumber);
                return mapped ? [{ ...step, lineNumber: mapped }] : [];
            }) : rawSteps).filter(step => execution!.mode !== 'oneStep' || step.lineNumber === execution!.lineNumber);
            if (parsed.kind === 'failureResult') {
                const call = runtimeExpanded ? observedExportCall(runtimeExpanded, firstLine, parsed.lineNumber, structured?.failedStep,
                    undefined, undefined, resultsFilePath) : undefined;
                const callLine = call?.lineNumber === undefined ? undefined : runtime ? runtime.toOriginalLine(call.lineNumber) : call.lineNumber;
                if (callLine && steps.some(step => step.lineNumber === callLine && step.status === 'failed')) {
                    parsed = { ...parsed, featurePath: source?.filePath ?? parsed.featurePath, lineNumber: callLine };
                } else if (runtime && source && sameVanessaFeaturePath(runtime.filePath, parsed.featurePath)) {
                    const mapped = runtime.toOriginalLine(parsed.lineNumber);
                    if (mapped !== undefined) {
                        parsed = { ...parsed, featurePath: source.filePath, lineNumber: mapped };
                    }
                }
            }
            const rawFeaturePath = typeof structured?.featurePath === 'string' ? structured.featurePath : undefined;
            const featurePath = rawFeaturePath && runtime && source && sameVanessaFeaturePath(runtime.filePath, rawFeaturePath)
                ? source.filePath : rawFeaturePath;
            return { hash: createHash('sha256').update(JSON.stringify(result)).digest('hex'), parsed, message, presentation, steps,
                featurePath,
                runId: typeof structured?.runId === 'string' ? structured.runId : undefined };
        } catch {
            this.checkGeneration(generation);
            return undefined;
        }
    }
    private set(value: VanessaControlSnapshot): void {
        this.value = Object.freeze({ ...value, runActive: this.runRequest?.generation === value.generation });
        for (const listener of this.listeners) { listener(this.value); }
    }
}

export { sameVanessaFeaturePath } from './vanessaControlProtocol';
