import { kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { VanessaControlSession } from './vanessaControlSession';
import { withVanessaCommand } from './vanessaControlLease';
import { applyVanessaContextRestore, planVanessaContextRestore, type ContextRestoreOutcome } from './vanessaControlContextRestore';
import { VanessaContextRestoreReport } from './vanessaControlContextReport';
import { mapYamlLineToFeatures } from './vanessaControlSourceMapping';
import type { VanessaYamlBuild } from './vanessaControlYaml';
import { nativeDocumentTextMatchesFileText } from './scenarioNativeDocumentSnapshot';
import { isExecutableFeatureLine, isExecutableVanessaFragmentLine } from './vanessaControlFeature';
import { parseStandaloneFeatureSource } from './standaloneFeatureModel';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

export function registerVanessaContextRestoreCommand(
    context: vscode.ExtensionContext,
    session: VanessaControlSession,
    ensureConnected: () => Promise<boolean> = async () => true,
    loadYamlBuild?: () => Promise<VanessaYamlBuild | undefined>
): void {
    const report = new VanessaContextRestoreReport(context, session);
    let busy = false;

    const resolveFeatureTarget = async (editor: vscode.TextEditor): Promise<{ filePath: string; sourceText: string; targetLineNumber: number } | undefined> => {
        const doc = editor.document;
        if (doc.uri.scheme !== 'file') { throw new Error('Open a saved feature or compiled YAML scenario.'); }
        if (doc.isDirty) { throw new Error('Save the feature before executing a step.'); }
        const cursorLine = editor.selection.active.line;
        if (/\.feature$/iu.test(doc.uri.fsPath)) {
            const source = { uri: doc.uri.toString(), filePath: doc.uri.fsPath, text: doc.getText(), dirty: doc.isDirty, version: doc.version, line: cursorLine };
            if (!isExecutableFeatureLine(source, cursorLine, true) && !isExecutableVanessaFragmentLine(source)) {
                throw new Error('Place the cursor on an executable step before restoring context.');
            }
            return { filePath: doc.uri.fsPath, sourceText: source.text, targetLineNumber: cursorLine + 1 };
        }
        if (/\.yaml$/iu.test(doc.uri.fsPath) && loadYamlBuild) {
            const build = await loadYamlBuild();
            if (!build) { throw new Error('Compile this test before restoring context from YAML.'); }
            const saved = build.sources.find(item => item.uri === doc.uri.toString());
            if (!saved || !nativeDocumentTextMatchesFileText(doc.getText(), saved.text)) {
                throw new Error('Compile this test again: the YAML source or build changed.');
            }
            const mapped = mapYamlLineToFeatures(build, doc.uri.toString(), cursorLine);
            if (mapped.kind === 'stale') { throw new Error('Compile this test again: the YAML source or build changed.'); }
            if (mapped.kind === 'unmapped') { throw new Error('Place the cursor on a compiled step line in the YAML scenario.'); }
            let location = mapped.kind === 'unique' ? mapped.location : undefined;
            if (mapped.kind === 'ambiguous') {
                const picked = await kotUi.showQuickPick(
                    mapped.locations.map(candidate => ({
                        location: candidate,
                        label: `${candidate.feature}:${candidate.lineNumber}`,
                        description: vscode.l10n.t('Build part {0}', candidate.worker)
                    })),
                    {
                        title: vscode.l10n.t('Choose compiled invocation'),
                        placeHolder: vscode.l10n.t('This YAML step occurs more than once in the compiled tests.')
                    }
                );
                if (!picked) { return undefined; }
                location = picked.location;
            }
            const artifact = location && build.artifacts.find(item => item.worker === location.worker && item.feature === location.feature);
            if (!artifact || !location) { throw new Error('The selected invocation is not in the compiler map.'); }
            return {
                filePath: path.join(build.outputRoot, ...location.feature.split('/')),
                sourceText: artifact.featureContent,
                targetLineNumber: location.lineNumber
            };
        }
        throw new Error('Open a saved feature or compiled YAML scenario.');
    };

    const run = async (targetUri?: vscode.Uri) => {
        if (busy) {
            void kotUi.showErrorMessage(vscode.l10n.t('Vanessa is busy. Wait for the current command.'));
            return;
        }
        busy = true;
        try {
            if (vscode.debug.activeDebugSession) {
                throw new Error('Stop the active debugger before controlling Vanessa manually.');
            }
            let editor = vscode.window.activeTextEditor;
            if (targetUri?.scheme === 'file' && editor?.document.uri.toString() !== targetUri.toString()) {
                editor = vscode.window.visibleTextEditors.find(item => item.document.uri.toString() === targetUri.toString());
            }
            if (!editor) { throw new Error('Open a saved feature or compiled YAML scenario.'); }
            const initialDocUri = editor.document.uri.toString();
            const initialVersion = editor.document.version;
            const initialLine = editor.selection.active.line;
            const target = await resolveFeatureTarget(editor);
            if (!target) { return; }
            const editorText = editor.document.getText();
            const editorPath = editor.document.uri.fsPath;
            const targetSaved = async () => nativeDocumentTextMatchesFileText(target.sourceText, await fs.readFile(target.filePath, 'utf8')) &&
                (target.filePath === editorPath || nativeDocumentTextMatchesFileText(editorText, await fs.readFile(editorPath, 'utf8')));
            if (!await targetSaved()) { throw new Error('The saved feature changed on disk. Reopen it before executing a command.'); }

            if (!await ensureConnected()) { return; }
            const capabilities = session.snapshot.capabilities;
            if (!capabilities?.variablesRead.supported || !capabilities.variablesWrite.supported) {
                throw new Error('This Vanessa session does not support reading and writing variables.');
            }
            const generation = session.snapshot.generation;
            const isCurrent = () => !vscode.debug.activeDebugSession && session.snapshot.generation === generation &&
                !session.snapshot.runActive && !editor.document.isClosed && !editor.document.isDirty && editor.document.uri.toString() === initialDocUri &&
                editor.document.version === initialVersion && editor.selection.active.line === initialLine;
            if (!isCurrent()) { throw new Error('The active feature changed. Run the command again.'); }

            const runtimeVariables = await withVanessaCommand(session, isCurrent, () =>
                session.withVariableControl(variables => variables.list(), isCurrent)
            );
            if (!isCurrent()) { throw new Error('The active feature changed. Run the command again.'); }

            const plan = planVanessaContextRestore({
                filePath: target.filePath,
                sourceText: target.sourceText,
                targetLineNumber: target.targetLineNumber,
                runtimeVariables,
                canExecuteAssignmentStep: session.supportsContextRestoreSteps,
                variableValueTypes: capabilities.variablesWrite.valueTypes
            });

            const execution = () => JSON.stringify([session.snapshot.execution?.runId, session.snapshot.execution?.filePath,
                session.snapshot.execution?.status, session.snapshot.execution?.currentLineNumber, session.snapshot.observed?.featurePath, session.snapshot.observed?.lineNumber]);
            const previewExecution = execution();
            const previewCurrent = () => isCurrent() && session.snapshot.status === 'ready' && execution() === previewExecution;
            const selectedIds = await report.select(plan, previewCurrent, vscode.ViewColumn.Beside);
            if (!selectedIds?.length) { return; }

            const chosen = plan.items.filter(item => selectedIds.includes(item.id));
            const assignmentBatch = { language: parseStandaloneFeatureSource(target.sourceText, '').language,
                steps: chosen.filter(item => item.applyMode === 'step').map(item => item.stepText) };

            await kotUi.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Restoring context variables…')
            }, async () => {
                let outcome: ContextRestoreOutcome | undefined;
                try {
                    if (!await targetSaved()) { throw new Error('The saved feature changed on disk. Reopen it before executing a command.'); }
                    await withVanessaCommand(session, previewCurrent, () =>
                        session.withVariableControl(async (variables, executeStep) => {
                            outcome = await applyVanessaContextRestore(chosen, runtimeVariables, variables, executeStep, isCurrent);
                        }, isCurrent, assignmentBatch));
                } catch (error) {
                    if (!outcome) { report.unconfirmed(); }
                    void kotUi.showErrorMessage(error instanceof Error ? vscode.l10n.t(error.message) : vscode.l10n.t('Vanessa MCP command failed.'));
                }
                if (outcome) {
                    report.showResult(plan, outcome);
                    if (outcome.errors.length) { await session.refreshState().catch(() => undefined); }
                }
                void vscode.commands.executeCommand('kotTestToolkit.vanessaControl.variables.refresh');
            });
        } catch (error) {
            void kotUi.showErrorMessage(error instanceof Error ? vscode.l10n.t(error.message) : vscode.l10n.t('Vanessa MCP command failed.'));
        } finally {
            busy = false;
        }
    };

    context.subscriptions.push(
        report,
        vscode.commands.registerCommand('kotTestToolkit.vanessaControl.restoreContext', (target?: vscode.Uri) => run(target))
    );
}
