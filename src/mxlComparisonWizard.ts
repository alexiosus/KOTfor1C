import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { kotWindow } from './kotInteraction';
import type { MxlFileComparer } from './mxlFileOpener';
import { MxlComparisonWizardFiles, resolveMxlWizardFile } from './mxlComparisonWizardFiles';
import type { MxlProjectFile } from './mxlComparisonProjectFiles';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;
const t = (message: string): string => vscode.l10n.t(message);

function wizardLabels() {
    return {
        title: t('Compare MXL files'), first: t('First MXL file'), second: t('Second MXL file'),
        project: t('Choose from project'), source: t('Test sources'), compiled: t('Compiled scenarios'), standalone: t('Standalone features'),
        search: t('Search MXL files in the project'), path: t('Path to MXL file'), browse: t('Browse…'),
        drop: t('Hold Shift while dropping an MXL file here'), loading: t('Searching for MXL files…'), empty: t('No matching MXL files'),
        close: t('Close'), compare: t('Compare'), compared: t('MXL comparison opened in 1C.'),
        projectError: t('Could not load the project MXL files.'),
        uploading: t('Reading dropped MXL…'), comparing: t('Opening MXL comparison in 1C…'),
        invalid: t('Select an existing MXL file.'), limited: t('Showing the first 200 matches. Refine the search.')
    };
}

function wizardHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
    const nonce = randomUUID().replace(/-/gu, '');
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name)).toString();
    const labels = wizardLabels();
    const escape = (value: string) => value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
    const picker = (side: 'first' | 'second') => `<section id="${side}-panel" class="picker" aria-labelledby="${side}-title">
<h2 id="${side}-title">${escape(labels[side])}</h2>
<label for="${side}-group">${escape(labels.project)}</label><select id="${side}-group"></select>
<input id="${side}-search" type="search" spellcheck="false"><div id="${side}-files" class="files" role="listbox" aria-labelledby="${side}-title"></div>
<p id="${side}-results" class="results-info" role="status">${escape(labels.loading)}</p>
<label for="${side}-path">${escape(labels.path)}</label><div class="path-row"><input id="${side}-path" type="text" spellcheck="false"><button id="${side}-browse" class="secondary">${escape(labels.browse)}</button></div>
<div id="${side}-drop" class="drop-zone">${escape(labels.drop)}</div>
</section>`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('mxlComparisonWizard.css')}"></head><body>
<main id="wizard" aria-busy="true"><header><h1>${escape(labels.title)}</h1></header>
<div class="pickers">${picker('first')}${picker('second')}</div><p id="message" role="status" aria-live="polite"></p>
<footer><button id="close" class="secondary">${escape(labels.close)}</button><span class="spacer"></span><button id="compare">${escape(labels.compare)}</button></footer></main>
<script nonce="${nonce}" src="${asset('mxlComparisonWizard.js')}"></script></body></html>`;
}

export function createMxlComparisonWizard(context: vscode.ExtensionContext, compare: MxlFileComparer,
    loadProjectFiles: (token: vscode.CancellationToken) => Promise<MxlProjectFile[]>): (initial?: vscode.Uri) => Promise<boolean> {
    let currentPanel: vscode.WebviewPanel | undefined;
    context.subscriptions.push({ dispose: () => currentPanel?.dispose() });
    return async initial => {
        if (!vscode.workspace.isTrusted) {
            void kotUi.showErrorMessage(t('Trust the workspace before opening MXL files with 1C.'));
            return false;
        }
        if (currentPanel) { currentPanel.reveal(vscode.ViewColumn.Active); return true; }
        const panel = vscode.window.createWebviewPanel('kotMxlComparison', t('Compare MXL files'), vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] });
        currentPanel = panel;
        const files = new MxlComparisonWizardFiles();
        const cancellation = new vscode.CancellationTokenSource();
        const labels = wizardLabels();
        let closed = false;
        let busy = false;
        let activeComparisons = 0;
        const validFile = async (value: unknown): Promise<string> => {
            const result = await resolveMxlWizardFile(value);
            if (!result) { throw new Error(labels.invalid); }
            return result;
        };
        const respond = (id: number, result: object) => {
            if (!closed) { void panel.webview.postMessage({ id, ...result }); }
        };
        const cleanup = async () => { if (closed && !busy && activeComparisons === 0) { await files.dispose(); } };
        const receive = panel.webview.onDidReceiveMessage(async (message: Record<string, unknown>) => {
            if (closed || !message || !Number.isSafeInteger(message.id)) { return; }
            const id = message.id as number;
            if (busy) { respond(id, { error: t('Wait for the current MXL operation.') }); return; }
            busy = true;
            try {
                let result: object = {};
                switch (message.action) {
                    case 'ready': {
                        const firstPath = initial?.scheme === 'file' ? await resolveMxlWizardFile(initial.fsPath) ?? '' : '';
                        const project = await loadProjectFiles(cancellation.token).then(projectFiles => ({ projectFiles }), () => ({ projectFiles: [], projectError: true }));
                        result = { labels, ...project, firstPath };
                        break;
                    }
                    case 'browse': {
                        if (message.side !== 'first' && message.side !== 'second') { break; }
                        const current = await resolveMxlWizardFile(message.path);
                        const picked = (await kotUi.showOpenDialog({ title: labels[message.side], canSelectFiles: true,
                            canSelectFolders: false, canSelectMany: false, filters: { MXL: ['mxl'] },
                            defaultUri: current ? vscode.Uri.file(path.dirname(current)) : vscode.workspace.workspaceFolders?.[0]?.uri }))?.[0];
                        if (picked?.scheme === 'file') { result = { path: await validFile(picked.fsPath) }; }
                        break;
                    }
                    case 'dropPath': result = { path: await validFile(message.path) }; break;
                    case 'dropBegin': await files.cancelUpload(); await files.begin(message.name, message.size); break;
                    case 'dropChunk': await files.append(message.offset, message.base64); break;
                    case 'dropFinish': result = { path: await files.finish() }; break;
                    case 'compare': {
                        const firstPath = await validFile(message.firstPath);
                        const secondPath = await validFile(message.secondPath);
                        if (firstPath.toLowerCase() === secondPath.toLowerCase()) { throw new Error(t('Choose a different MXL file for comparison.')); }
                        if (closed) { return; }
                        activeComparisons++;
                        let released = false;
                        const release = async () => {
                            if (released) { return; }
                            released = true;
                            activeComparisons--;
                            await cleanup();
                        };
                        try {
                            const compared = await compare(vscode.Uri.file(firstPath), vscode.Uri.file(secondPath), release);
                            if (!compared) { await release(); }
                            result = { compared };
                        } catch (error) {
                            await release();
                            throw error;
                        }
                        break;
                    }
                    case 'cancel': panel.dispose(); break;
                    default: return;
                }
                respond(id, result);
            } catch (error) {
                if (typeof message.action === 'string' && message.action.startsWith('drop')) {
                    await files.cancelUpload();
                    respond(id, { error: t('Could not read the dropped MXL file.') });
                } else { respond(id, { error: error instanceof Error ? error.message : String(error) }); }
            } finally {
                busy = false;
                await cleanup();
            }
        });
        panel.onDidDispose(() => {
            closed = true;
            currentPanel = undefined;
            receive.dispose(); cancellation.cancel(); cancellation.dispose();
            void cleanup();
        });
        panel.webview.html = wizardHtml(panel.webview, context.extensionUri);
        return true;
    };
}
