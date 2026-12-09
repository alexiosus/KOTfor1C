import * as vscode from 'vscode';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { kotWindow } from './kotInteraction';
import { getConfiguredScenarioLanguage } from './gherkinLanguage';
import { getCompilerScenarioBody, parseCompilerParameterBinding, scanCompilerLines, stepHasDocString } from './scenarioCompilerSyntax';
import { readNativeScenarioMetadata } from './spprScenarioFiles';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';
import { capturedLocation, sameProjectDefinitionSource, type ProjectDefinition, type ProjectDefinitionLocation } from './projectDefinition';
import { translateVanessaFormSteps } from './vanessaControlFormLanguage';
import type { StepCatalogService } from './stepCatalogService';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

export function registerScenarioEditorStepCommands(context: vscode.ExtensionContext, catalogs: Pick<StepCatalogService, 'getCatalog'>): void {
    context.subscriptions.push(vscode.commands.registerCommand('kotTestToolkit.newTemporaryScenario', async () => {
        const language = getConfiguredScenarioLanguage();
        const body = language === 'ru' ? ['Функциональность: Черновик', 'Сценарий: Проверка шагов', '    И Пауза 0']
            : ['Feature: Draft', 'Scenario: Try steps', '    And Delay 0'];
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-vanessa-draft-'));
        const file = path.join(directory, 'draft.feature');
        await fs.writeFile(file, [`# language: ${language}`, ...body, ''].join('\n'), { flag: 'wx', mode: 0o600 });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)),
            { preview: false, selection: new vscode.Range(3, 0, 3, 0) });
    }), vscode.commands.registerCommand('kotTestToolkit.translateScenarioSteps', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.selections.length !== 1) { return; }
        const document = editor.document;
        const version = document.version;
        const selected = editor.selection;
        const source = document.getText();
        const compilerBody = /\.ya?ml$/iu.test(document.fileName) ? getCompilerScenarioBody(source) : undefined;
        if (!compilerBody && !/\.feature$/iu.test(document.fileName)) { return; }
        const offset = compilerBody?.startLine ?? 0;
        const end = compilerBody ? offset + compilerBody.lines.length - 1 : document.lineCount - 1;
        const startLine = Math.max(offset, selected.start.line);
        const endLine = Math.min(end, selected.end.line - (!selected.isEmpty && selected.end.character === 0 ? 1 : 0));
        if (startLine > endLine) { return; }
        const language = await kotUi.showQuickPick([{ label: vscode.l10n.t('Russian'), id: 'ru' as const }, { label: vscode.l10n.t('English'), id: 'en' as const }],
            { title: vscode.l10n.t('Translate Vanessa steps') });
        if (!language) { return; }
        const { steps } = await catalogs.getCatalog(document.uri);
        if (vscode.window.activeTextEditor !== editor || document.version !== version || !editor.selection.isEqual(selected)) {
            void kotUi.showWarningMessage(vscode.l10n.t('The selected source changed. Select the steps again.')); return;
        }
        const first = startLine - offset; const last = endLine - offset;
        const result = translateVanessaFormSteps(compilerBody ? compilerBody.lines.join('\n') : source, steps, language.id, { start: first, end: last });
        const range = new vscode.Range(document.lineAt(startLine).range.start, document.lineAt(endLine).range.end);
        const replacement = result.text.split(/\r\n|\r|\n/u).slice(first, last + 1).join(document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
        if (replacement !== document.getText(range) && !await editor.edit(edit => edit.replace(range, replacement))) {
            void kotUi.showWarningMessage(vscode.l10n.t('The selected source changed. Select the steps again.')); return;
        }
        if (result.untranslated) { void kotUi.showInformationMessage(vscode.l10n.t('Kept {0} steps with no unambiguous catalog translation.', result.untranslated)); }
    }));
}

export async function revealEditorStepInLibrary(resolver: ProjectDefinitionResolver, open: (uri: vscode.Uri, id: string, location?: ProjectDefinitionLocation) => Promise<void>, target?: unknown): Promise<void> {
    const argument = Array.isArray(target) ? target[0] : target;
    const fromHover = !!argument && typeof argument === 'object' && 'uri' in argument && typeof argument.uri === 'string' && 'line' in argument;
    const preferredId = fromHover && 'definitionId' in argument && typeof argument.definitionId === 'string' ? argument.definitionId : undefined;
    const rawResource = fromHover ? argument.uri as string
        : argument && typeof argument === 'object' && 'scheme' in argument && typeof argument.scheme === 'string' && 'path' in argument && typeof argument.path === 'string'
            ? (String(argument) === '[object Object]' ? vscode.Uri.from({ scheme: argument.scheme, path: argument.path,
                authority: 'authority' in argument && typeof argument.authority === 'string' ? argument.authority : undefined }).toString() : String(argument))
            : undefined;
    const uriKey = (value: string) => process.platform === 'win32' && value.startsWith('file:') ? value.toLowerCase() : value;
    const resource = rawResource && uriKey(rawResource);
    const reveal = (uri: vscode.Uri, definition: ProjectDefinition) => definition.definitionLocation && /Scenario$/u.test(definition.kind)
        ? open(uri, definition.id, definition.definitionLocation) : open(uri, definition.id);
    if (resource && preferredId) {
        const uri = vscode.workspace.textDocuments.find(item => uriKey(item.uri.toString()) === resource)?.uri ?? vscode.Uri.parse(rawResource!);
        const view = await resolver.ensureReady(uri);
        const definition = view.byId.get(preferredId);
        if (definition) { await reveal(uri, definition); return; }
        const location = 'location' in argument ? capturedLocation(argument.location) : undefined;
        if (location || preferredId.startsWith('mainScenario:')) { await open(uri, preferredId, location); return; }
    }
    const activeEditor = vscode.window.activeTextEditor;
    const visible = (vscode.window.visibleTextEditors ?? []).filter(editor => /\.(?:feature|ya?ml)$/iu.test(editor.document.fileName));
    const editor = resource ? [activeEditor, ...visible].find(item => item && uriKey(item.document.uri.toString()) === resource)
        : activeEditor && /\.(?:feature|ya?ml)$/iu.test(activeEditor.document.fileName) ? activeEditor
            : visible.length <= 1 ? visible[0]
                : (await kotUi.showQuickPick(visible.map(editor => ({
                    label: vscode.workspace.asRelativePath(editor.document.uri, true), editor
                })), { title: vscode.l10n.t('Select scenario') }))?.editor;
    if (!resource && visible.length > 1 && !editor) { return; }
    const document = editor?.document ?? (resource ? vscode.workspace.textDocuments.find(item => uriKey(item.uri.toString()) === resource) : undefined);
    const selectedLine = fromHover ? argument.line : editor?.selection.active?.line;
    if (!document) {
        void kotUi.showInformationMessage(vscode.l10n.t('Open the scenario and place the cursor on a step.')); return;
    }
    const version = document.version;
    const current = () => !document.isClosed && document.version === version && (fromHover ||
        !!editor && (vscode.window.activeTextEditor === editor || vscode.window.visibleTextEditors?.includes(editor)) &&
        editor.selection.active?.line === selectedLine || !editor && !!resource);
    const view = await resolver.ensureReady(document.uri);
    if (!current()) { return; }
    const text = document.getText();
    const body = /\.ya?ml$/iu.test(document.fileName) ? getCompilerScenarioBody(text) : undefined;
    const nativeMetadata = /(?:^|[\\/])scen\.feature$/iu.test(document.fileName) ? await readNativeScenarioMetadata(document.uri) : undefined;
    if (!current()) { return; }
    const source = (nativeMetadata?.uri ?? document.uri).toString();
    const ownScenario = () => view.all?.find(definition => definition.kind === 'nestedScenario'
        && sameProjectDefinitionSource(definition.definitionLocation?.uri, source));
    const lines = body?.lines ?? text.split(/\r\n|\r|\n/u);
    const scanned = scanCompilerLines(lines);
    let line = typeof selectedLine === 'number' && Number.isSafeInteger(selectedLine) ? selectedLine - (body?.startLine ?? 0) : -1;
    if (scanned[line]?.kind === 'table' || scanned[line]?.kind === 'docString' || (lines[line] && parseCompilerParameterBinding(lines[line]))) {
        while (line > 0 && (scanned[line].kind !== 'code' || !lines[line].trim() || parseCompilerParameterBinding(lines[line]))) { line--; }
    }
    const invocation = lines[line];
    if (!invocation?.trim() || scanned[line]?.kind !== 'code') {
        const definition = ownScenario();
        if (definition) { await reveal(document.uri, definition); return; }
        void kotUi.showInformationMessage(vscode.l10n.t('Open the scenario and place the cursor on a step.')); return;
    }
    const compilerScenario = !!(body || nativeMetadata);
    const result = await resolver.resolve(document.uri, invocation, view, { compilerScenario, hasDocString: stepHasDocString(lines, scanned, line) });
    if (!current()) { return; }
    if (result.kind === 'missing') {
        void kotUi.showInformationMessage(vscode.l10n.t('No library definition matches this step.')); return;
    }
    const definition = result.kind === 'unique' ? result.match.definition : (await kotUi.showQuickPick(result.matches.map(({ definition }) => ({
        label: definition.template.split(/\r?\n/u, 1)[0], description: definition.sourceLabel, definition
    })), { title: vscode.l10n.t('Choose project definition') }))?.definition;
    if (definition && current()) { await reveal(document.uri, definition); }
}
