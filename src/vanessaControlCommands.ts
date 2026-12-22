import { kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import fs from 'node:fs/promises';
import { VanessaFeatureControl, isExecutableFeatureLine, isExecutableVanessaFragmentLine, type VanessaFeatureDocument, type VanessaFeatureRunMode } from './vanessaControlFeature';
import type { VanessaControlFailure, VanessaControlSession } from './vanessaControlSession';
import { withVanessaCommand } from './vanessaControlLease';
import { isExecutableYamlControlLine, type VanessaYamlControl } from './vanessaControlYaml';
import { VanessaExecutionHighlighter } from './vanessaControlHighlighting';
import type { CheckLiveLibraries } from './liveProjectLibraries';
import type { VanessaManagedRunSettings } from './vanessaControlManagedRun';
import type { registerVanessaControl } from './vanessaControlConnection';
import { nativeDocumentTextMatchesFileText } from './scenarioNativeDocumentSnapshot';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;
export type CompiledSettingsCommands = Pick<ReturnType<typeof registerVanessaControl>, 'applyCompiledSettings' | 'prepareCompiledRunSettings'> & {
    read(uri: vscode.Uri, explicit?: boolean): Promise<{ sourceText: string; settings: VanessaManagedRunSettings; isCurrent(): boolean } | undefined>;
};

/** Manual feature commands share the attached session; ordinary F5/debug launches stay independent. */
export function registerVanessaControlCommands(context: vscode.ExtensionContext, session: VanessaControlSession, yamlControl?: VanessaYamlControl,
    ensureConnected: () => Promise<boolean> = async () => true,
    trackRun?: (filePath: string) => (passed: boolean) => Promise<void>,
    failureHover?: (failure: VanessaControlFailure, document: vscode.TextDocument) => vscode.MarkdownString | undefined,
    checkProjectLibraries?: CheckLiveLibraries, compiledSettings?: CompiledSettingsCommands): void {
    const decoration = new VanessaExecutionHighlighter();
    let reportedFailure: unknown;
    const texts = new WeakMap<vscode.TextDocument, { version: number; text: string }>();
    const decorated = new WeakMap<vscode.TextEditor, string>();
    let executable: { uri: string; version: number; line: number; text: string; exact: boolean; value: boolean } | undefined;
    let previousCanStep: boolean | undefined;
    let lastEditor = vscode.window.activeTextEditor;
    const currentEditor = () => {
        const active = vscode.window.activeTextEditor;
        if (active) { lastEditor = active; return active; }
        return lastEditor && vscode.window.visibleTextEditors.includes(lastEditor) ? lastEditor : undefined;
    };
    const textOf = (document: vscode.TextDocument) => {
        let cached = texts.get(document);
        if (cached?.version !== document.version) {
            cached = { version: document.version, text: document.getText() }; texts.set(document, cached);
        }
        return cached.text;
    };
    const labels = { running: vscode.l10n.t('Executing step…'), passed: vscode.l10n.t('Step passed'),
        failed: vscode.l10n.t('Step failed'), skipped: vscode.l10n.t('Step skipped'), stopped: vscode.l10n.t('Execution stopped'), unknown: vscode.l10n.t('Result not confirmed') };
    const current = (): VanessaFeatureDocument | undefined => {
        const editor = currentEditor();
        if (!editor) { return undefined; }
        const document = editor.document;
        return { uri: document.uri.toString(), filePath: document.uri.fsPath, version: document.version,
            text: textOf(document), dirty: document.isDirty, line: editor.selection.active.line };
    };
    const update = () => {
        const source = current();
        const snapshot = session.snapshot;
        const exact = session.supportsExactRunLines === true;
        if (source && (executable?.uri !== source.uri || executable.version !== source.version || executable.line !== source.line || executable.text !== source.text || executable.exact !== exact)) {
            executable = { uri: source.uri, version: source.version, line: source.line, text: source.text,
                exact, value: isExecutableFeatureLine(source, source.line, exact) || !!yamlControl &&
                    (isExecutableYamlControlLine(source) || isExecutableVanessaFragmentLine(source) && !isExecutableFeatureLine(source, source.line)) };
        }
        const available = snapshot.status === 'detached' || snapshot.status === 'ready' && !!snapshot.capabilities?.oneStep.supported &&
            !!snapshot.capabilities.editorContent.supported && !!snapshot.capabilities.openFeature.supported;
        const canStep = !!source && available && !!executable?.value;
        if (canStep !== previousCanStep) {
            previousCanStep = canStep;
            void vscode.commands.executeCommand('setContext', 'kotTestToolkit.vanessaControlCanStep', canStep);
        }
        const execution = snapshot.execution;
        if (session.failure && session.failure !== reportedFailure && !execution?.external) {
            reportedFailure = session.failure;
            void kotUi.showErrorMessage(vscode.l10n.t('Step failed: {0}', session.failure.message));
        }
        for (const editor of vscode.window.visibleTextEditors) {
            const matches = execution && (!execution.external || !editor.document.isDirty) && session.executionMatchesSource(editor.document.uri.fsPath, textOf(editor.document));
            const line = execution ? (execution.currentLineNumber ?? execution.lineNumber) - 1 : -1;
            const lines = new Map(execution?.steps?.map(step => [step.lineNumber - 1, step.status]));
            // The run can still be active after Vanessa has confirmed this step.
            // A successful scenario alone cannot confirm a particular source line.
            if (execution && execution.status !== 'passed' && !lines.has(line) &&
                (execution.status !== 'running' || execution.currentLineNumber !== undefined || execution.mode === 'oneStep') && (!execution.external ||
                execution.status === 'running' && execution.currentLineNumber !== undefined)) { lines.set(line, execution.status); }
            const confirmedLine = (execution?.status === 'running' || execution?.status === 'stopped' || execution?.status === 'passed') &&
                execution.currentLineNumber !== undefined ? line : -1;
            const key = matches ? `${editor.document.version}:${JSON.stringify([...lines])}:${confirmedLine}:${execution?.stopReason ?? ''}:${snapshot.status}:${snapshot.runActive ?? false}:${JSON.stringify(session.failure ?? '')}` : '';
            if (decorated.get(editor) === key) { continue; }
            decorated.set(editor, key);
            if (!key || !execution) { decoration.render(editor); continue; }
            decoration.renderMany(editor, [...lines].filter(([number]) => number >= 0 && number < editor.document.lineCount).map(([number, status]) => ({ range: editor.document.lineAt(number).range, status,
                confirmedCurrent: number === confirmedLine,
                label: execution.stopReason === 'breakpoint' && number === line ? vscode.l10n.t('Stopped before this step') : labels[status],
                detail: status === 'failed' && session.failure?.lineNumber === number + 1 ? session.failure.message : undefined,
                hoverMessage: status === 'failed' && session.failure?.lineNumber === number + 1 ? failureHover?.(session.failure, editor.document) : undefined })));
        }
    };
    const control = new VanessaFeatureControl({ current,
        supportsExactRunLines: () => session.supportsExactRunLines,
        exists: async filePath => { try { return (await fs.stat(filePath)).isFile(); } catch { return false; } },
        readText: filePath => fs.readFile(filePath, 'utf8'),
        save: async () => !!await currentEditor()?.document.save(),
        selectLine: line => {
            const editor = currentEditor();
            if (!editor) { return; }
            editor.selection = new vscode.Selection(line, 0, line, 0);
            editor.revealRange(editor.document.lineAt(line).range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        },
        execute: async (mode, filePath, line, scenarioLines) => {
            if (vscode.debug.activeDebugSession) { throw new Error(vscode.l10n.t('Stop the active debugger before controlling Vanessa manually.')); }
            if (mode !== 'runScenario' && !context.workspaceState.get('kotTestToolkit.vanessaControl.preparationNotice', false)) {
                void kotUi.showInformationMessage(vscode.l10n.t('Manual execution skips preceding steps and preparation. Existing Vanessa variables and test clients are reused.'));
                void context.workspaceState.update('kotTestToolkit.vanessaControl.preparationNotice', true);
            }
            const source = current();
            const generation = session.snapshot.generation;
            const title = mode === 'runScenario' ? vscode.l10n.t('Vanessa: run scenario from the start')
                : mode === 'oneStep' ? vscode.l10n.t('Vanessa: execute one step') : vscode.l10n.t('Vanessa: run from this step');
            return kotUi.withProgress({ location: vscode.ProgressLocation.Notification,
                title }, async progress => {
                let subscription: { dispose(): void } | undefined;
                let finish: ((passed: boolean) => Promise<void>) | undefined;
                let offerRestore: (() => void) | undefined;
                let passed = false;
                try {
                    const compiled = mode !== 'oneStep' && compiledSettings ? await compiledSettings.read(vscode.Uri.file(filePath)) : undefined;
                    const sameArtifact = !compiled || !!source && nativeDocumentTextMatchesFileText(source.text, compiled.sourceText);
                    const isCurrent = () => {
                        const active = current();
                        return sameArtifact && !vscode.debug.activeDebugSession && session.snapshot.generation === generation && !!source && active?.uri === source.uri &&
                            active.text === source.text && !active.dirty && active.line === source.line && (!compiled || compiled.isCurrent());
                    };
                    if (!isCurrent()) { throw new Error('The active feature changed. Run the command again.'); }
                    const acquire = <T>(work: () => Promise<T>) => withVanessaCommand(session, isCurrent, work);
                    const preparation = compiled && await acquire(() =>
                        compiledSettings!.prepareCompiledRunSettings(compiled.settings, isCurrent, filePath, currentEditor()?.viewColumn));
                    offerRestore = preparation?.offerRestore;
                    if (preparation?.proceed === false) { return; }
                    if (source && checkProjectLibraries && !await checkProjectLibraries({
                        uri: source.uri, text: source.text, mode, lineNumber: line, selectedLines: scenarioLines
                    }, isCurrent, preparation?.applied ? compiled?.settings : undefined)) { return; }
                    if (!isCurrent()) { throw new Error('The test artifact or Vanessa settings changed.'); }
                    const capabilities = session.snapshot.capabilities;
                    if (mode !== 'oneStep' && capabilities?.breakpoints.supported && capabilities.loadFeature.supported &&
                        capabilities.editor.supported && (mode === 'runScenario' ? capabilities.runScenario.supported : capabilities.runCurrent.supported)) {
                        await acquire(() => session.synchronizeBreakpoints(filePath, undefined, isCurrent, source?.text,
                            mode !== 'runFromLine' || !session.willTrimRunFromLine?.(source?.text, line)));
                    }
                    let previousMessage: string | undefined;
                    subscription = session.onDidChange(snapshot => {
                        const counts = snapshot.execution?.progress;
                        const message = counts ? counts.total === undefined ? String(counts.completed) : `${counts.completed} / ${counts.total}` : undefined;
                        if (message && message !== previousMessage) { previousMessage = message; progress.report({ message }); }
                    });
                    await acquire(() => {
                        if (mode !== 'oneStep') { finish = trackRun?.(filePath); }
                        return session.run(mode, filePath, line, source?.text, isCurrent, scenarioLines);
                    });
                    const execution = session.snapshot.execution;
                    passed = execution?.status === 'passed';
                    if (execution?.status === 'passed' && execution.nextLineNumber && execution.nextLineNumber < line) {
                        void kotUi.showInformationMessage(vscode.l10n.t('Vanessa selected an earlier line. Automatic loop traversal is unavailable for this runtime; select the next step manually.'));
                    }
                    return execution?.status === 'passed' && !vscode.debug.activeDebugSession ? execution.nextLineNumber : undefined;
                } finally {
                    try { await finish?.(passed); }
                    finally { subscription?.dispose(); offerRestore?.(); update(); }
                }
            });
        }
    });
    type ScenarioLocation = Pick<VanessaFeatureDocument, 'line' | 'version'> & { isCurrent?: () => boolean };
    const run = async (mode: VanessaFeatureRunMode, compiled = false, target?: vscode.Uri,
        scenarioLocation?: ScenarioLocation) => {
        try {
            if (target?.scheme) {
                const editor = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === target.toString())
                    ?? (scenarioLocation ? await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target), { preview: false }) : undefined);
                if (!editor) { throw new Error('Open the requested source in a visible text editor.'); }
                if (vscode.window.activeTextEditor !== editor) {
                    await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
                }
                if (scenarioLocation) {
                    const active = currentEditor();
                    const { line, version } = scenarioLocation;
                    if (scenarioLocation.isCurrent?.() === false || active?.document !== editor.document || active.document.version !== version ||
                        !Number.isInteger(line) || line < 0 || line >= active.document.lineCount) {
                        throw new Error('The feature changed. Run the action again.');
                    }
                    active.selection = new vscode.Selection(line, 0, line, 0);
                }
            }
            const requested = current();
            if (mode === 'runScenario' && (!requested?.uri.startsWith('file:') || !/\.feature$/iu.test(requested.uri))) {
                throw new Error('Open a saved feature.');
            }
            if (!await ensureConnected()) { return; }
            const active = current();
            if (scenarioLocation?.isCurrent?.() === false || !requested || active?.uri !== requested.uri || active.text !== requested.text || active.line !== requested.line) {
                throw new Error('The active source or selection changed while connecting to Vanessa. Run the command again.');
            }
            if (mode === 'oneStep' && !compiled && isExecutableVanessaFragmentLine(active) && !isExecutableFeatureLine(active, active.line)) {
                await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.tryYamlStep');
            }
            else if (mode !== 'runScenario' && yamlControl && /\.yaml$/iu.test(active.uri)) {
                if (mode === 'oneStep' && !compiled) { await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.tryYamlStep'); }
                else { await yamlControl.run(mode); }
            }
            else { await control.run(mode); }
        }
        catch (error) { void kotUi.showErrorMessage(error instanceof Error ? vscode.l10n.t(error.message) : vscode.l10n.t('Vanessa MCP command failed.')); }
    };
    const loadFeature = async (target = currentEditor()?.document.uri, stillCurrent?: () => boolean) => {
        try {
            if (target?.scheme !== 'file' || !/\.feature$/iu.test(target.fsPath)) { throw new Error('Open a saved feature.'); }
            const document = await vscode.workspace.openTextDocument(target);
            const version = document.version;
            const isCurrent = () => stillCurrent?.() !== false && !document.isClosed && !document.isDirty && document.version === version;
            if (!isCurrent()) { throw new Error('Save the feature before loading it in Vanessa.'); }
            if (!await ensureConnected()) { return; }
            const generation = session.snapshot.generation;
            const valid = () => isCurrent() && generation === session.snapshot.generation;
            if (checkProjectLibraries && !await checkProjectLibraries({ uri: target.toString(), text: document.getText() }, valid)) { return; }
            await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Load feature in Vanessa') },
                () => withVanessaCommand(session, valid, () => session.loadSavedFeature(target.fsPath, document.getText(), valid)));
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Vanessa MCP command failed.';
            const timeout = /^Vanessa MCP request timeout\. Tool: (\w+)\.$/u.exec(message);
            void kotUi.showErrorMessage(timeout ? vscode.l10n.t('Vanessa MCP request timeout. Tool: {0}.', timeout[1]) : vscode.l10n.t(message));
        }
    };
    const applyCompiledSettings = async (target = currentEditor()?.document.uri, expectedVersion?: number) => {
        try {
            if (!compiledSettings || target?.scheme !== 'file' || !/\.feature$/iu.test(target.fsPath)) { throw new Error('Open a saved feature.'); }
            const document = await vscode.workspace.openTextDocument(target);
            const version = expectedVersion ?? document.version;
            const isCurrent = () => !vscode.debug.activeDebugSession && !document.isClosed && !document.isDirty && document.version === version;
            if (!isCurrent()) { throw new Error('Save the feature before applying its Vanessa settings.'); }
            const compiled = await compiledSettings.read(target, true);
            if (!compiled) { throw new Error('The test has no Vanessa launch JSON. Build it or choose launch settings first.'); }
            if (!isCurrent() || !nativeDocumentTextMatchesFileText(document.getText(), compiled.sourceText)) {
                throw new Error('The feature changed. Run the action again.');
            }
            await compiledSettings.applyCompiledSettings(compiled.settings, () => isCurrent() && compiled.isCurrent(), target.fsPath);
        } catch (error) { void kotUi.showErrorMessage(error instanceof Error ? vscode.l10n.t(error.message) : vscode.l10n.t('Vanessa MCP command failed.')); }
    };
    context.subscriptions.push(decoration,
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.loadFeature', loadFeature),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.applyCompiledSettings', applyCompiledSettings),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.oneStep', (target?: vscode.Uri) => run('oneStep', false, target)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.oneCompiledStep', (target?: vscode.Uri) => run('oneStep', true, target)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.runFromLine', (target?: vscode.Uri) => run('runFromLine', false, target)),
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.runScenario',
            (target?: vscode.Uri, location?: ScenarioLocation) => run('runScenario', false, target, location)),
        session.onDidChange(update), vscode.window.onDidChangeActiveTextEditor(update),
        vscode.window.onDidChangeTextEditorSelection(update), vscode.window.onDidChangeVisibleTextEditors(update),
        vscode.workspace.onDidChangeTextDocument(update), vscode.debug.onDidStartDebugSession(update), vscode.debug.onDidTerminateDebugSession(update));
    update();
}
