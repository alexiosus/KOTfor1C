import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { VanessaControlSession } from './vanessaControlSession';
import type { ContextRestoreItem, ContextRestoreOutcome, ContextRestorePlan, ContextRestoreSkipped } from './vanessaControlContextRestore';
import { redactVanessaDiagnosticText } from './vanessaControlRedaction';

export type ContextRestorePhase = 'preview' | 'applying' | 'result' | 'stale' | 'unconfirmed';

const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const formatVarName = (scope: 'local' | 'global', name: string) => scope === 'global' ? `$$${name}$$` : `$${name}$`;

/** Render context restore preview and outcome as safe static HTML with strict CSP. */
export function contextRestoreReportHtml(plan: ContextRestorePlan, phase: ContextRestorePhase,
    assets: { style: string; csp: string; nonce: string }, outcome?: ContextRestoreOutcome): string {
    const t = vscode.l10n.t;
    const preview = phase === 'preview';
    const overwrite = plan.items.filter(item => item.category === 'overwrite');
    const create = plan.items.filter(item => item.category === 'create');
    const uncertain = plan.items.filter(item => item.category === 'uncertain');
    const unchanged = plan.items.filter(item => item.category === 'unchanged');
    const selectable = [...overwrite, ...create, ...uncertain];
    const defaultCheckedCount = overwrite.length + create.length;
    const fileLabel = path.basename(plan.filePath);

    const safeValue = (value: string) => escape(redactVanessaDiagnosticText(value));
    const renderValue = (item: ContextRestoreItem) => item.currentValue !== undefined
        ? `<span class="context-diff"><span class="context-old">${safeValue(item.currentValue)}</span> → <strong>${safeValue(item.value)}</strong></span>`
        : `<span class="context-diff">${safeValue(item.value)}</span>`;

    const renderSelectableRow = (item: ContextRestoreItem, checked: boolean) => {
        const metaParts = [t('Line {0}', item.lineNumber)];
        if (item.applyMode === 'step') { metaParts.push(t('via Vanessa step')); }
        if (item.conditionContext) {
            metaParts.push(t('Inside condition on line {0}: {1}', item.conditionContext.lineNumber, redactVanessaDiagnosticText(item.conditionContext.text)));
        }
        const rowClass = item.currentValue !== undefined ? ' class="overwrite"' : '';
        return `<li${rowClass}><label class="context-item"><input type="checkbox" class="ctx-check" data-key="${escape(formatVarName(item.scope, item.name.toLocaleLowerCase()))}" data-id="${escape(item.id)}" data-default="${checked ? '1' : '0'}" ${checked ? 'checked' : ''}><span><strong>${escape(formatVarName(item.scope, item.name))}</strong> = ${renderValue(item)}<p class="context-meta">${escape(metaParts.join(' · '))}</p></span></label></li>`;
    };

    const selectableSection = (title: string, items: readonly ContextRestoreItem[], checked: boolean, className = '', note = '') => items.length
        ? `<section class="${className}"><h2>${escape(title)} <span class="count">${items.length}</span></h2>${note ? `<p>${escape(note)}</p>` : ''}<ul class="context-list">${items.map(item => renderSelectableRow(item, checked)).join('')}</ul></section>` : '';

    const unchangedSection = unchanged.length
        ? `<section><h2>${escape(t('Already match current values'))} <span class="count">${unchanged.length}</span></h2><ul>${unchanged.map(item =>
            `<li><strong>${escape(formatVarName(item.scope, item.name))}</strong> = <span class="context-diff">${safeValue(item.value)}</span><p class="context-meta">${escape(t('Line {0}', item.lineNumber))}</p></li>`).join('')}</ul></section>` : '';

    const reasonLabel = (reason: ContextRestoreSkipped['reason']) => reason === 'ui'
        ? t('Depends on UI form or database state')
        : reason === 'script'
            ? t('1C script step is not executed automatically')
            : reason === 'unsupported' ? t('This Vanessa session cannot execute context assignment steps.') : t('Depends on an unknown variable');

    const skippedSection = plan.skipped.length
        ? `<section><h2>${escape(t('Skipped assignments'))} <span class="count">${plan.skipped.length}</span></h2><ul>${plan.skipped.map(item =>
            `<li><strong>${escape(formatVarName(item.scope, item.name))}</strong><p>${escape(t('Line {0}', item.lineNumber))} · ${escape(reasonLabel(item.reason))}</p><p class="context-meta">${safeValue(item.stepText)}</p></li>`).join('')}</ul></section>` : '';

    const resultSections = outcome ? [
        outcome.errors.length
            ? `<section class="errors"><h2>${escape(t('Errors'))} <span class="count">${outcome.errors.length}</span></h2><ul>${outcome.errors.map(err =>
                `<li><strong>${escape(formatVarName(err.item.scope, err.item.name))}</strong><p>${escape(redactVanessaDiagnosticText(t(err.message)))}</p></li>`).join('')}</ul></section>` : '',
        outcome.applied.length
            ? `<section><h2>${escape(t('Applied variables'))} <span class="count">${outcome.applied.length}</span></h2><ul>${outcome.applied.map(item =>
                `<li><strong>${escape(formatVarName(item.scope, item.name))}</strong> = <span class="context-diff">${safeValue(item.value)}</span><p class="context-meta">${escape(t('Line {0}', item.lineNumber))}</p></li>`).join('')}</ul></section>` : ''
    ].join('') : '';

    const failed = !!outcome?.errors.length;
    const title = phase === 'applying' ? t('Restoring context variables…')
        : phase === 'stale' ? t('The Vanessa connection or feature changed')
            : phase === 'unconfirmed' ? t('Context restoration was not confirmed')
                : preview ? t('Restore context variables')
                    : failed ? t('Context restored with errors') : t('Context variables restored');

    const summary = phase === 'stale' ? t('Run the restore context command again to inspect the current state.')
        : phase === 'unconfirmed' ? t('Refresh the Vanessa connection and check the variables view before trying again.')
            : phase === 'applying' ? t('Applying selected variables to the running Vanessa session.')
                : preview ? t('Collected from {0} before line {1}. Review and select the variables to apply without starting the test.', fileLabel, plan.targetLineNumber)
                    : failed ? t('Some variables could not be applied. Review the errors below.')
                        : t('Applied {0} variable(s) to the current Vanessa session.', outcome?.applied.length ?? 0);

    const conditionSummary = preview && (plan.evaluatedConditions > 0 || plan.uncertainConditions > 0)
        ? `<p class="context-meta">${escape(t('Conditions checked: {0} evaluated, {1} unverified.', plan.evaluatedConditions, plan.uncertainConditions))}</p>` : '';

    const toolbar = preview && selectable.length
        ? `<div class="context-toolbar"><button type="button" id="select-default">${escape(t('Select default'))}</button><button type="button" id="clear-all">${escape(t('Clear selection'))}</button></div>` : '';

    const emptyNotice = preview && !selectable.length && !unchanged.length && !plan.skipped.length
        ? `<p>${escape(t('No variable assignments were found before line {0}.', plan.targetLineNumber))}</p>` : '';

    const body = phase === 'result' ? resultSections : [
        conditionSummary,
        preview && selectable.some(item => item.applyMode === 'step') ? `<p>${escape(t('Assignments marked as Vanessa steps are executed individually and may replace the last recorded step result.'))}</p>` : '',
        toolbar,
        selectableSection(t('Variables to overwrite'), overwrite, true, 'warnings',
            t('These variables already exist in the current Vanessa session with different values and will be overwritten.')),
        selectableSection(t('New variables'), create, true),
        selectableSection(t('From unverified conditions or loops'), uncertain, false, '',
            t('These assignments are inside unverified conditions, loops, Try blocks or scenario outlines. Select them manually when applicable.')),
        unchangedSection,
        skippedSection,
        emptyNotice
    ].join('');

    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${assets.csp}; script-src 'nonce-${assets.nonce}';"><link rel="stylesheet" href="${escape(assets.style)}"></head><body>
        <header><p class="eyebrow">Vanessa Automation</p><h1>${escape(title)}</h1><p role="status">${escape(summary)}</p></header>
        <main>${body}</main>
        ${phase !== 'applying' ? `<footer>${preview && selectable.length ? `<button type="button" id="apply" class="primary" ${defaultCheckedCount === 0 ? 'disabled' : ''}>${escape(t('Apply selected ({0})', defaultCheckedCount))}</button>` : ''}<button type="button" id="close">${escape(t('Close'))}</button></footer>` : ''}
        <script nonce="${assets.nonce}">
        const api = acquireVsCodeApi();
        const apply = document.getElementById('apply');
        const checks = [...document.querySelectorAll('.ctx-check')];
        const applyLabelTemplate = ${JSON.stringify(t('Apply selected ({0})', '__COUNT__'))};
        const sync = () => {
            if (!apply) return;
            const count = checks.filter(input => input.checked).length;
            apply.disabled = count === 0;
            apply.textContent = applyLabelTemplate.replace('__COUNT__', String(count));
        };
        for (const input of checks) input.addEventListener('change', () => {
            if (input.checked) checks.forEach(other => { if (other !== input && other.dataset.key === input.dataset.key) other.checked = false; });
            sync();
        });
        document.getElementById('select-default')?.addEventListener('click', () => { checks.forEach(input => { input.checked = input.dataset.default === '1'; }); sync(); });
        document.getElementById('clear-all')?.addEventListener('click', () => { checks.forEach(input => { input.checked = false; }); sync(); });
        document.getElementById('apply')?.addEventListener('click', () => {
            const ids = checks.filter(input => input.checked).map(input => input.dataset.id).filter(Boolean);
            if (!ids.length) return;
            for (const button of document.querySelectorAll('button')) button.disabled = true;
            api.postMessage({ action: 'apply', pageId: '${assets.nonce}', ids });
        });
        document.getElementById('close')?.addEventListener('click', () => {
            api.postMessage({ action: 'close', pageId: '${assets.nonce}' });
        });
        </script></body></html>`;
}

/** Preview and confirmation panel for restoring context variables before a step. */
export class VanessaContextRestoreReport implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private plan?: ContextRestorePlan;
    private outcome?: ContextRestoreOutcome;
    private confirmation?: { current(): boolean; allowed: ReadonlySet<string>; resolve(ids: readonly string[] | undefined): void };
    private pageId = '';
    private readonly connection: vscode.Disposable;

    constructor(private readonly context: vscode.ExtensionContext, session: VanessaControlSession) {
        this.connection = session.onDidChange(() => {
            if (this.confirmation && !this.confirmation.current()) { this.finish(undefined, 'stale'); }
        });
    }

    async select(plan: ContextRestorePlan, current: () => boolean, column?: vscode.ViewColumn): Promise<readonly string[] | undefined> {
        this.finish();
        this.plan = plan;
        this.outcome = undefined;
        const allowed = new Set(plan.items.filter(item => item.category !== 'unchanged').map(item => item.id));
        this.open(current() ? 'preview' : 'stale', column);
        if (!current() || !allowed.size) { return undefined; }
        return new Promise(resolve => { this.confirmation = { current, allowed, resolve }; });
    }

    showResult(plan: ContextRestorePlan, outcome: ContextRestoreOutcome, column?: vscode.ViewColumn): void {
        this.finish();
        this.plan = plan;
        this.outcome = outcome;
        this.open('result', column);
    }

    unconfirmed(): void {
        if (this.panel) { this.finish(undefined, 'unconfirmed'); }
    }

    private open(phase: ContextRestorePhase, column?: vscode.ViewColumn): void {
        if (!this.panel) {
            const panel = vscode.window.createWebviewPanel('kotTestToolkit.vanessaContextRestore', vscode.l10n.t('Restore context variables'),
                column ?? vscode.ViewColumn.Beside,
                { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] });
            this.panel = panel;
            const receive = panel.webview.onDidReceiveMessage(message => {
                if (message?.pageId !== this.pageId) { return; }
                if (message?.action === 'close') { panel.dispose(); return; }
                if (message?.action === 'apply' && this.confirmation) {
                    if (!this.confirmation.current()) { this.finish(undefined, 'stale'); return; }
                    if (!Array.isArray(message.ids)) { return; }
                    const selected = [...new Set((message.ids as unknown[]).filter((id): id is string => typeof id === 'string' && this.confirmation!.allowed.has(id)))];
                    if (!selected.length) { return; }
                    this.finish(selected, 'applying');
                }
            });
            const close = panel.onDidDispose(() => { this.panel = undefined; this.finish(); receive.dispose(); close.dispose(); });
        }
        this.render(phase);
        this.panel.reveal(column ?? this.panel.viewColumn);
    }

    private finish(ids?: readonly string[], phase?: ContextRestorePhase): void {
        const pending = this.confirmation;
        this.confirmation = undefined;
        if (phase) { this.render(phase); }
        pending?.resolve(ids);
    }

    private render(phase: ContextRestorePhase): void {
        if (!this.panel || !this.plan) { return; }
        this.pageId = randomUUID().replace(/-/gu, '');
        this.panel.webview.html = contextRestoreReportHtml(this.plan, phase, {
            style: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vanessaSettingsReport.css')).toString(),
            csp: this.panel.webview.cspSource,
            nonce: this.pageId
        }, this.outcome);
    }

    dispose(): void {
        this.connection.dispose();
        this.finish();
        this.panel?.dispose();
    }
}
