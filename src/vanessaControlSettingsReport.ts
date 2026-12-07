import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { VanessaSetting, VanessaSettingsReply } from './vanessaControlSettings';
import type { VanessaControlSession } from './vanessaControlSession';
import { redactVanessaDiagnosticText } from './vanessaControlRedaction';

type Phase = 'preview' | 'applying' | 'result' | 'details' | 'stale' | 'unconfirmed';
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

/** Render server values as text only; the page never receives executable markup or arbitrary commands. */
export function settingsReportHtml(report: VanessaSettingsReply, items: readonly VanessaSetting[], phase: Phase, assets: { style: string; csp: string; nonce: string }, applyLabel = vscode.l10n.t('Apply settings'), closeLabel = vscode.l10n.t('Close report')): string {
    const t = vscode.l10n.t;
    const errorLabels = {
        REVISION_MISMATCH: t('Vanessa settings changed. Refresh them and try again.'),
        KEY_NOT_FOUND: t('Vanessa did not find this setting.'),
        AMBIGUOUS_KEY: t('More than one Vanessa setting matches this key.'),
        READ_ONLY: t('This Vanessa setting is read-only.'),
        SETTING_NOT_AVAILABLE: t('This setting is unavailable in the current Vanessa session.'),
        VALIDATION_ERROR: t('Vanessa rejected the requested settings value or parameters.'),
        TYPE_MISMATCH: t('The value has the wrong type for this Vanessa setting.')
    };
    const names = new Map(items.flatMap(item => [[item.key, item.synonym || item.key], [item.path, item.synonym || item.path]] as const));
    const passwordKeys = new Set(items.filter(item => item.password_mode).flatMap(item => [item.key, item.path]));
    const isPassword = (key: unknown) => typeof key === 'string' && (passwordKeys.has(key) || /password|пароль|(?:^|\.)pwd$/iu.test(key));
    const name = (key: unknown) => names.get(String(key)) ?? (key === 'GlobalVars' ? t('Global variables') : String(key ?? ''));
    const entry = (value: unknown): string => {
        if (!value || typeof value !== 'object') { return `<li>${escape(redactVanessaDiagnosticText(name(value)))}</li>`; }
        const row = value as Record<string, unknown>;
        const message = [row.message, row.hint].filter(value => typeof value === 'string' && value).join(' ');
        const label = typeof row.code === 'string' && Object.hasOwn(errorLabels, row.code) ? errorLabels[row.code as keyof typeof errorLabels] : '';
        const detail = isPassword(row.key) ? '' : redactVanessaDiagnosticText(message ||
            (typeof row.reason === 'string' ? row.reason : !label && typeof row.code === 'string' ? row.code : ''));
        return `<li>${row.key ? `<strong>${escape(name(row.key))}</strong>` : ''}${label ? `<p>${escape(label)}</p>` : ''}${detail ? `<p>${escape(detail)}</p>` : ''}</li>`;
    };
    const section = (title: string, values: readonly unknown[], className = '') => values.length
        ? `<section class="${className}"><h2>${escape(title)} <span class="count">${values.length}</span></h2><ul>${values.map(entry).join('')}</ul></section>` : '';
    const preview = phase === 'preview';
    const failed = !report.ok || report.errors.length > 0;
    const applied = report.changed.length > 0 || report.applied.length > 0;
    const title = phase === 'applying' ? t('Applying Vanessa settings…')
        : phase === 'stale' ? t('The Vanessa connection changed') : phase === 'unconfirmed' ? t('Application was not confirmed')
            : preview ? t('Review Vanessa settings') : phase === 'result' && !failed && applied ? t('Vanessa settings applied') : t('Vanessa settings report');
    const summary = phase === 'stale' ? t('Open the settings command again to check the current session.')
        : phase === 'unconfirmed' ? t('Refresh the connection and check the current settings before trying again.')
            : phase === 'applying' ? t('Waiting for Vanessa to confirm the changes.')
                : failed ? t('Some settings could not be processed. Review the errors below.')
                    : preview ? t('Check the proposed changes, then apply them to the running Vanessa session.')
                        : phase === 'result' ? t('Vanessa confirmed the result shown below.') : '';
    const changed = new Set(report.changed.filter(value => typeof value === 'string'));
    const equal = report.applied.filter(value => typeof value === 'string' && !changed.has(value));
    const item = report.item;
    const details = item ? `<section><h2>${escape(item.synonym || item.key)}</h2><p>${escape(redactVanessaDiagnosticText(item.hint ?? ''))}</p><dl><dt>${escape(t('Current value'))}</dt><dd>${escape(item.password_mode || isPassword(item.key) ? '••••' : redactVanessaDiagnosticText(item.current))}</dd></dl></section>` : '';
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${assets.csp}; script-src 'nonce-${assets.nonce}';"><link rel="stylesheet" href="${escape(assets.style)}"></head><body>
        <header><p class="eyebrow">Vanessa Automation</p><h1>${escape(title)}</h1><p role="status">${escape(summary)}</p></header><main>
        ${section(t('Errors'), report.errors, 'errors')}${section(t('Warnings'), report.warnings, 'warnings')}
        ${details}${section(phase === 'result' ? t('Settings changed') : t('Proposed changes'), report.changed)}
        ${section(t('Already match the requested values'), equal)}${section(t('Skipped settings'), report.ignored)}
        ${section(t('Managed separately'), report.out_of_scope)}
        ${!details && !report.changed.length && !equal.length && !report.ignored.length && !report.out_of_scope.length && !failed ? `<p>${escape(t('No settings need to be changed.'))}</p>` : ''}
        </main>${phase !== 'applying' ? `<footer>${preview && !failed ? `<button type="button" id="apply" class="primary">${escape(applyLabel)}</button>` : ''}<button type="button" id="close">${escape(closeLabel)}</button></footer>` : ''}
        <script nonce="${assets.nonce}">const api=acquireVsCodeApi();for(const action of ['apply','close'])document.getElementById(action)?.addEventListener('click',()=>{for(const button of document.querySelectorAll('button'))button.disabled=true;api.postMessage({action,pageId:'${assets.nonce}'});});</script></body></html>`;
}

/** One page for preview and outcome; closing or changing sessions cancels a pending confirmation. */
export class VanessaSettingsReport implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private report?: VanessaSettingsReply;
    private items: readonly VanessaSetting[] = [];
    private confirmation?: { current(): boolean; resolve(value: boolean): void };
    private applyLabel?: string;
    private pageId = '';
    private readonly connection: vscode.Disposable;
    constructor(private readonly context: vscode.ExtensionContext, session: VanessaControlSession, private readonly owner?: vscode.WebviewPanel) {
        this.connection = session.onDidChange(() => {
            if (this.confirmation && !this.confirmation.current()) { this.finish(false, 'stale'); }
        });
    }
    show(report: VanessaSettingsReply, items: readonly VanessaSetting[] = [], phase: Phase = 'details', applyLabel?: string): void {
        this.finish(false);
        this.report = report; this.items = items;
        this.applyLabel = applyLabel;
        if (!this.panel) {
            const panel = vscode.window.createWebviewPanel('kotTestToolkit.vanessaSettingsReport', vscode.l10n.t('Vanessa settings report'), this.owner?.viewColumn ?? vscode.ViewColumn.One,
                { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] });
            this.panel = panel;
            const receive = panel.webview.onDidReceiveMessage(message => {
                if (message?.pageId !== this.pageId) { return; }
                if (message?.action === 'close') { panel.dispose(); this.owner?.reveal(); return; }
                if (message?.action === 'apply' && this.confirmation) {
                    const current = this.confirmation.current();
                    this.finish(current, current ? 'applying' : 'stale');
                }
            });
            const close = panel.onDidDispose(() => { this.panel = undefined; this.finish(false); receive.dispose(); close.dispose(); });
        }
        this.render(phase); this.panel.reveal();
    }
    async confirm(report: VanessaSettingsReply, items: readonly VanessaSetting[], current: () => boolean, applyLabel?: string): Promise<boolean> {
        this.show(report, items, current() ? 'preview' : 'stale', applyLabel);
        if (!current() || !report.ok || report.errors.length) { return false; }
        return new Promise(resolve => { this.confirmation = { current, resolve }; });
    }
    unconfirmed(): void { if (this.panel) { this.finish(false, 'unconfirmed'); } }
    private finish(value: boolean, phase?: Phase): void {
        const pending = this.confirmation; this.confirmation = undefined;
        if (phase) { this.render(phase); }
        pending?.resolve(value);
    }
    private render(phase: Phase): void {
        if (!this.panel || !this.report) { return; }
        this.pageId = randomUUID().replace(/-/gu, '');
        this.panel.webview.html = settingsReportHtml(this.report, this.items, phase, {
            style: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vanessaSettingsReport.css')).toString(),
            csp: this.panel.webview.cspSource, nonce: this.pageId
        }, this.applyLabel, this.owner ? vscode.l10n.t('Back to settings') : undefined);
    }
    dispose(): void { this.connection.dispose(); this.finish(false); this.panel?.dispose(); }
}
