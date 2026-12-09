import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { AGENT_REPAIR_DIFF_SCHEME_PREFIX } from './agentRepair';
import type { AgentRecord } from './agentStore';

const escape = (value: string) => value.replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export function showAgentRepairReview(record: AgentRecord, decide: (selected: readonly number[]) => Promise<unknown>): vscode.WebviewPanel {
    const t = (message: string) => escape(vscode.l10n.t(message));
    const files = (record.request.changes as readonly { path: string; expectedSha256: string | null }[]).map((change, index) => {
        const suffix = `${index}-${path.basename(change.path)}`;
        const before = record.artifacts.find(artifact => artifact.name === `before-${suffix}`);
        const after = record.artifacts.find(artifact => artifact.name === `after-${suffix}`);
        return { before, after, label: vscode.workspace.asRelativePath(vscode.Uri.file(change.path), true), isNew: change.expectedSha256 === null };
    });
    const reviewable = files.some(file => file.before && file.after);
    const panel = vscode.window.createWebviewPanel('kotAgentRepairReview', vscode.l10n.t('Review agent repair'), vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [] });
    const nonce = randomBytes(16).toString('hex');
    const scheme = AGENT_REPAIR_DIFF_SCHEME_PREFIX + nonce;
    const provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
        provideTextDocumentContent: async uri => {
            const file = files[Number(uri.path.split('/')[1])];
            const artifact = uri.query === 'before' ? file?.before : uri.query === 'after' ? file?.after : undefined;
            return artifact ? fs.readFile(artifact.file, 'utf8') : '';
        }
    });
    panel.onDidDispose(() => provider.dispose());
    panel.webview.html = `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">body{margin:20px;max-width:920px;font:var(--vscode-font-size)/1.5 var(--vscode-font-family)}
h1{font-size:1.35em}p,li{overflow-wrap:anywhere}p{white-space:pre-wrap}ul{padding:0;list-style:none}li{display:flex;align-items:center;gap:8px;padding:4px 0}
button{cursor:pointer;font:inherit;padding:4px 10px;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid transparent}
button:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground)}button:disabled{opacity:.5;cursor:default}footer{display:flex;gap:8px;margin-top:18px}.file{max-width:100%;text-align:left;overflow-wrap:anywhere}</style></head>
<body><h1>${t('Review agent repair')}</h1><p>${escape(String(record.request.reason ?? ''))}</p>
<p>${t('Select the files to approve. Unchecked files will be rejected.')}</p>
<ul>${files.map((file, index) => `<li><input type="checkbox" data-change="${index}" ${file.before && file.after ? 'checked' : 'disabled'}
    aria-label="${escape(vscode.l10n.t('Approve changes in {0}', file.label))}">
    <button class="file" data-file="${index}" ${file.before && file.after ? '' : 'disabled'}>${escape(file.label)}</button>${file.isNew ? `<span>${t('New file')}</span>` : ''}</li>`).join('')}</ul>
${files.every(file => file.before && file.after) ? '' : `<p role="alert">${t('Some repair changes are missing their comparison files.')}</p>`}
<footer><button data-decision="approve" ${reviewable ? '' : 'disabled'}>${t('Approve and apply repair')}</button><button data-decision="reject">${t('Reject all changes')}</button></footer>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const choices = [...document.querySelectorAll('[data-change]:not(:disabled)')];
const approve = document.querySelector('[data-decision="approve"]');
const reject = document.querySelector('[data-decision="reject"]');
function setBusy(busy) {
    for (const choice of choices) { choice.disabled = busy; }
    approve.disabled = busy || !choices.some(choice => choice.checked);
    reject.disabled = busy;
}
for (const choice of choices) { choice.addEventListener('change', () => setBusy(false)); }
document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) { return; }
    if (button.dataset.file !== undefined) { vscode.postMessage({file: Number(button.dataset.file)}); return; }
    const decision = button.dataset.decision;
    if (!decision) { return; }
    const selected = choices.filter(choice => choice.checked).map(choice => Number(choice.dataset.change));
    setBusy(true);
    vscode.postMessage({decision, selected});
});
window.addEventListener('message', event => { if (event.data?.decisionFailed) { setBusy(false); } });
</script></body></html>`;
    let deciding = false;
    panel.webview.onDidReceiveMessage(async message => {
        if (!message || deciding) { return; }
        try {
            if (Number.isSafeInteger(message.file)) {
                const file = files[message.file];
                if (file?.before && file.after) {
                    const name = path.basename(file.label);
                    const original = vscode.Uri.from({ scheme, path: `/${message.file}/${name}`, query: 'before' });
                    const proposed = original.with({ query: 'after' });
                    await vscode.commands.executeCommand('vscode.diff', original, proposed,
                        file.label, { preview: false, viewColumn: vscode.ViewColumn.Beside });
                }
                return;
            }
            if (message.decision === 'approve' || message.decision === 'reject') {
                const selected = message.decision === 'reject' ? [] : message.selected;
                if (message.decision === 'approve' && (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
                    selected.some((index: unknown) => typeof index !== 'number' || !Number.isSafeInteger(index) || !files[index]?.before || !files[index]?.after))) { return; }
                deciding = true;
                await decide(selected);
                panel.dispose();
            }
        } catch (error) {
            const failedDecision = deciding;
            deciding = false;
            if (failedDecision) { void panel.webview.postMessage({ decisionFailed: true }); }
            void vscode.window.showErrorMessage(error instanceof Error ? vscode.l10n.t(error.message) : vscode.l10n.t('Could not review the repair.'));
        }
    });
    return panel;
}
