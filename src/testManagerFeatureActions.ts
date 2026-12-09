import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { kotWindow } from './kotInteraction';
import { readFeatureScenarioRows } from './featurePropertiesModel';
import { sameVanessaFeaturePath } from './vanessaControlProtocol';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;
const actions = ['listFeatureScenarios', 'runFeatureScenario', 'openFeatureScenario', 'revealFeatureFolder', 'loadFeatureInVanessa', 'deleteFeature'] as const;
type FeatureAction = typeof actions[number];
export type TestManagerFeatureRequest = { action: FeatureAction; line?: number; featureRevision?: string };

export function parseTestManagerFeatureRequest(value: Record<string, unknown>): TestManagerFeatureRequest | undefined {
    const action = actions.find(action => action === value.action);
    if (!action) { return; }
    if (action === 'runFeatureScenario' || action === 'openFeatureScenario') {
        if (!Number.isSafeInteger(value.line) || (value.line as number) < 0 || typeof value.featureRevision !== 'string'
            || !/^[a-f0-9]{64}$/u.test(value.featureRevision)) { return; }
        return { action, line: value.line as number, featureRevision: value.featureRevision };
    }
    return { action };
}

/** The caller resolves the resource from the current catalog or build, never from a webview path. */
export async function runTestManagerFeatureAction(uri: vscode.Uri, request: TestManagerFeatureRequest,
    isCurrent: () => boolean) {
    const changed = () => new Error(vscode.l10n.t('The feature changed. Run the action again.'));
    if (uri.scheme !== 'file' || !/\.feature$/iu.test(uri.fsPath) || !isCurrent()) { throw changed(); }
    if (request.action === 'revealFeatureFolder') {
        await vscode.commands.executeCommand('revealFileInOS', uri); return;
    }
    if (request.action === 'loadFeatureInVanessa') {
        await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.loadFeature', uri, isCurrent); return;
    }
    if (request.action === 'deleteFeature') {
        const before = await lstat(uri.fsPath);
        if (!before.isFile() || !isCurrent()) { throw changed(); }
        const remove = vscode.l10n.t('Move to Trash');
        const choice = await kotUi.showWarningMessage(vscode.l10n.t('Move this feature to the trash?'), { modal: true, detail: uri.fsPath }, remove);
        if (choice !== remove) { return; }
        const after = await lstat(uri.fsPath);
        const dirty = vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file'
            && sameVanessaFeaturePath(document.uri.fsPath, uri.fsPath));
        if (dirty || !isCurrent() || !after.isFile() || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) { throw changed(); }
        await vscode.workspace.fs.delete(uri, { useTrash: true });
        return { deleted: true } as const;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const text = document.getText();
    const revision = createHash('sha256').update(uri.toString()).update('\0').update(text).digest('hex');
    const scenarios = readFeatureScenarioRows({ uri: uri.toString(), text, version: document.version });
    if (!isCurrent()) { throw changed(); }
    if (request.action === 'listFeatureScenarios') { return { uri: uri.toString(), revision, scenarios }; }
    if (request.featureRevision !== revision || !scenarios.some(scenario => scenario.line === request.line)) { throw changed(); }
    const line = request.line!;
    if (request.action === 'runFeatureScenario') {
        await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.runScenario', uri, { line, version: document.version, isCurrent });
    } else {
        await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(line, 0, line, 0) });
    }
}
