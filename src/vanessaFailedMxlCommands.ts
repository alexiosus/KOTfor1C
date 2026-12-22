import * as vscode from 'vscode';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { VanessaControlFailure, VanessaControlSession } from './vanessaControlSession';
import type { MxlFileComparer } from './mxlFileOpener';
import { kotWindow } from './kotInteraction';
import { withVanessaCommand } from './vanessaControlLease';
import { findFailedMxlAllurePair, findFailedMxlReferences, parseFailedMxlStep, resolveMxlStepArgument, type FailedMxlStep } from './vanessaFailedMxl';
import { resolveMxlWizardFile } from './mxlComparisonWizardFiles';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;
const command = 'kotTestToolkit.vanessaControl.compareFailedMxl';
const tokens = new WeakMap<VanessaControlFailure, string>();
const t = (message: string) => vscode.l10n.t(message);

function currentTarget(session: VanessaControlSession): FailedMxlStep | undefined {
    if (!session.failure || session.snapshot.execution?.status !== 'failed' || session.snapshot.status !== 'ready' || session.snapshot.runActive) { return; }
    return parseFailedMxlStep(session.failedSourceLine) ?? parseFailedMxlStep(session.failure.stepDescription);
}

export function failedMxlComparisonLink(session: VanessaControlSession): string | undefined {
    const failure = session.failure;
    if (!failure || !currentTarget(session)) { return; }
    let token = tokens.get(failure);
    if (!token) { token = randomUUID(); tokens.set(failure, token); }
    return `command:${command}?${encodeURIComponent(JSON.stringify([token]))}`;
}

export function registerFailedMxlComparison(context: vscode.ExtensionContext, session: VanessaControlSession, compare: MxlFileComparer,
    reportDirectories: (filePath: string) => Promise<readonly string[]> = async () => []): void {
    const onFailedEditorLine = () => {
        const editor = vscode.window.activeTextEditor;
        const failure = session.failure;
        return !!editor && !!failure && editor.selection.active.line === failure.lineNumber - 1 &&
            session.executionMatchesSource(editor.document.uri.fsPath, editor.document.getText()) && !!currentTarget(session);
    };
    let previousAvailable: boolean | undefined;
    const updateMenu = () => {
        const available = onFailedEditorLine();
        if (previousAvailable !== available) {
            previousAvailable = available;
            void vscode.commands.executeCommand('setContext', 'kotTestToolkit.canCompareFailedMxl', available);
        }
    };
    context.subscriptions.push(session.onDidChange(updateMenu), vscode.window.onDidChangeActiveTextEditor(updateMenu),
        vscode.window.onDidChangeTextEditorSelection(updateMenu), vscode.workspace.onDidChangeTextDocument(updateMenu));
    updateMenu();
    context.subscriptions.push(vscode.commands.registerCommand(command, async (token?: unknown) => {
        const failure = session.failure;
        const initial = currentTarget(session);
        const current = () => session.failure === failure && session.snapshot.generation === failure?.generation &&
            session.snapshot.execution?.status === 'failed' && session.snapshot.status === 'ready' && !session.snapshot.runActive;
        const assertCurrent = () => { if (!current()) { throw new Error(t('The confirmed failed Vanessa step has changed.')); } };
        if (!vscode.workspace.isTrusted || !failure || !initial || (typeof token === 'string' ? tokens.get(failure) !== token : !onFailedEditorLine())) {
            void kotUi.showErrorMessage(t('Select a confirmed failed spreadsheet comparison step.')); return;
        }
        let temporary: string | undefined;
        let opened = false;
        const cleanup = async () => { if (temporary) { await fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined); } };
        try {
            const liveContext = await withVanessaCommand(session, current, () => session.readFailedMxlContext(failure));
            assertCurrent();
            const configuredReports = await reportDirectories(liveContext.featurePath).catch(() => []);
            const runtime = { ...liveContext, allureDirectories: [...liveContext.allureDirectories, ...configuredReports] };
            const target = parseFailedMxlStep(runtime.stepText) ?? initial;
            const variables = /\$/u.test(target.element + target.reference) && session.snapshot.capabilities?.variablesRead?.supported
                ? await withVanessaCommand(session, current, () => session.withVariableControl(control => control.list(), current)).catch(() => { assertCurrent(); return []; }) : [];
            const element = resolveMxlStepArgument(target.element, runtime.projectDirectory, variables);
            const reference = resolveMxlStepArgument(target.reference, runtime.projectDirectory, variables);
            const resolved = element && reference ? { ...target, element, reference } : undefined;
            const report = await findFailedMxlAllurePair(runtime, resolved ? [target, resolved] : [target]);
            assertCurrent();
            if (report) {
                await compare(vscode.Uri.file(report[0]), vscode.Uri.file(report[1])); return;
            }
            if (!session.formTools.some(tool => tool.name === 'save_table_document_to_file')) {
                throw new Error(t('The attached Vanessa session cannot save a spreadsheet document through MCP.'));
            }
            if (!element) { throw new Error(t('The spreadsheet element from the failed step could not be resolved.')); }
            if (target.area) {
                const action = t('Compare the full document');
                if (await kotUi.showWarningMessage(t('This step compares an area. The current MCP export contains the full spreadsheet document.'), action) !== action) { return; }
                assertCurrent();
            }
            const candidates = reference ? await findFailedMxlReferences(reference, runtime) : [];
            assertCurrent();
            let expected: string | undefined = candidates[0];
            if (candidates.length > 1) {
                const chosen = await kotUi.showQuickPick(candidates.map(file => ({ label: path.basename(file), description: file, file })), { title: t('Select the reference MXL for the failed step') });
                expected = chosen?.file;
                if (!expected) { return; }
            } else if (!expected) {
                expected = (await kotUi.showOpenDialog({ title: t('Select the reference MXL for the failed step'), canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
                    filters: { MXL: ['mxl'] }, defaultUri: vscode.Uri.file(path.dirname(runtime.featurePath)) }))?.[0]?.fsPath;
                if (!expected) { return; }
            }
            expected = await resolveMxlWizardFile(expected);
            if (!expected) { throw new Error(t('Select an existing MXL file.')); }
            assertCurrent();
            temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-failed-mxl-'));
            const actual = path.join(temporary, 'actual.mxl');
            await vscode.window.withProgress({ title: t('Saving the current spreadsheet document…'), location: vscode.ProgressLocation.Notification }, () =>
                withVanessaCommand(session, current, () => session.withFormControl(forms => forms.saveTableDocument(element, actual), current,
                    { profile: runtime.testClientProfile, runId: runtime.runId })));
            assertCurrent();
            const stat = await fs.stat(actual).catch(() => undefined);
            if (!stat?.isFile() || stat.size === 0) { throw new Error(t('Vanessa did not save an MXL file accessible to KOT.')); }
            opened = await compare(vscode.Uri.file(expected), vscode.Uri.file(actual), cleanup);
        } catch (error) {
            void kotUi.showErrorMessage(vscode.l10n.t('Could not compare MXL files: {0}', t(error instanceof Error ? error.message : String(error))));
        } finally { if (!opened) { await cleanup(); } }
    }));
}
