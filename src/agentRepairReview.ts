import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import type { AgentRecord } from './agentStore';

const escape = (value: string) => value.replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export function showAgentRepairReview(record: AgentRecord, decide: (approved: boolean) => Promise<unknown>): vscode.WebviewPanel {
    const t = (message: string) => escape(vscode.l10n.t(message));
    const files = (record.request.changes as readonly { path: string; expectedSha256: string | null }[]).map((change, index) => {
        const suffix = `${index}-${path.basename(change.path)}`;
        const before = record.artifacts.find(artifact => artifact.name === `before-${suffix}`);
        const after = record.artifacts.find(artifact => artifact.name === `after-${suffix}`);
        return { before, after, label: vscode.workspace.asRelativePath(vscode.Uri.file(change.path), true), isNew: change.expectedSha256 === null };
    });
    const complete = files.length > 0 && files.every(file => file.before && file.after);
    const panel = vscode.window.createWebviewPanel('kotAgentRepairReview', vscode.l10n.t('Review agent repair'), vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [] });
    const nonce = randomBytes(16).toString('hex');
    const scheme = `kot-agent-repair-${nonce}`;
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
h1{font-size:1.35em}p,li{overflow-wrap:anywhere}p{white-space:pre-wrap}ul{padding-left:20px}li{padding:4px 0}
button{cursor:pointer;font:inherit;padding:4px 10px;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid transparent}
button:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground)}button:disabled{opacity:.5;cursor:default}footer{display:flex;gap:8px;margin-top:18px}.file{max-width:100%;text-align:left;overflow-wrap:anywhere}</style></head>
<body><h1>${t('Review agent repair')}</h1><p>${escape(String(record.request.reason ?? ''))}</p>
<ul>${files.map((file, index) => `<li><button class="file" data-file="${index}" ${file.before && file.after ? '' : 'disabled'}>${escape(file.label)}</button>${file.isNew ? ` · ${t('New file')}` : ''}</li>`).join('')}</ul>
${complete ? '' : `<p role="alert">${t('Some repair changes are missing their comparison files.')}</p>`}
<footer><button data-decision="approve" ${complete ? '' : 'disabled'}>${t('Approve repair')}</button><button data-decision="reject">${t('Reject repair')}</button></footer>
<script nonce="${nonce}">const vscode=acquireVsCodeApi();const actions=[...document.querySelectorAll('[data-decision]')];
document.addEventListener('click',e=>{const button=e.target.closest('button');if(!button||button.disabled)return;
if(button.dataset.file!==undefined){vscode.postMessage({file:Number(button.dataset.file)});return;}
if(button.dataset.decision){for(const action of actions){action.disabled=true;}vscode.postMessage({decision:button.dataset.decision});}});
window.addEventListener('message',e=>{if(e.data?.decisionFailed){for(const action of actions){action.disabled=action.dataset.decision==='approve'&&${!complete};}}});</script></body></html>`;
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
            } else if (message.decision === 'reject' || message.decision === 'approve' && complete) {
                deciding = true;
                await decide(message.decision === 'approve');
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
