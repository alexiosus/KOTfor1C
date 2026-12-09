import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import type { VanessaSettingsReply } from '../src/vanessaControlSettings';
import * as redaction from '../src/vanessaControlRedaction';

const preview: VanessaSettingsReply = { ok: true, revision: 8, errors: [], warnings: [], ignored: [], out_of_scope: ['GlobalVars'],
    changed: ['useaddin'], applied: ['useaddin', 'filtertags'], dry_run: true };
function harness(owner?: { viewColumn: number; reveal(): void }, translations: Record<string, string> = {}) {
    let receive!: (message: unknown) => void; let close!: () => void; let connection!: () => void; let creates = 0;
    let disposed = 0; let column: number;
    const panel = { reveal(target?: number) { column = target ?? column; }, dispose: () => { disposed++; close(); }, onDidDispose: (callback: typeof close) => { close = callback; return { dispose() {} }; },
        webview: { html: '', cspSource: 'vscode-resource:', asWebviewUri: (uri: unknown) => String(uri),
            onDidReceiveMessage: (callback: typeof receive) => { receive = callback; return { dispose() {} }; } } };
    const vscode = { l10n: { t: (text: string, ...args: string[]) => (translations[text] ?? text).replace(/\{(\d+)\}/gu, (_, index) => args[Number(index)]) },
        ViewColumn: { One: 1 }, Uri: { joinPath: (_base: unknown, ...parts: string[]) => parts.join('/') },
        window: { createWebviewPanel: (_type: string, _title: string, target: number) => { creates++; column = target; return panel; } } };
    const ts = require('typescript') as typeof import('typescript'); const module = { exports: {} as any };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlSettingsReport.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText, { module, exports: module.exports, require: (name: string) => name === './kotInteraction' ? nativeInteraction :
        name === './vanessaControlRedaction' ? redaction : name === 'vscode' ? vscode : require(name) });
    const view = new module.exports.VanessaSettingsReport({ extensionUri: 'extension' }, { onDidChange: (callback: typeof connection) => { connection = callback; return { dispose() {} }; } }, owner);
    const pageId = () => /pageId:\s*'([^']+)'/u.exec(panel.webview.html)![1];
    return { view, panel, close: () => close(), changed: () => connection(), creates: () => creates, disposed: () => disposed, column: () => column,
        send: (action: string, id = pageId(), selection?: { settings: boolean; globals: boolean }) => receive({ action, pageId: id, ...selection }),
        pageId, html: module.exports.settingsReportHtml };
}

test('human-readable preview applies once and updates the same page with a confirmed outcome', async () => {
    const h = harness();
    const pending = h.view.confirm(preview, [{ key: 'useaddin', path: 'useaddin', synonym: 'Use VanessaExt' }], () => true);
    assert.match(h.panel.webview.html, /Review Vanessa settings/u);
    assert.match(h.panel.webview.html, /Use VanessaExt/u);
    assert.match(h.panel.webview.html, /Already match the requested values/u);
    assert.match(h.panel.webview.html, /Managed separately/u);
    const oldPage = h.pageId(); h.send('apply'); h.send('apply', oldPage);
    assert.equal(await pending, true); assert.match(h.panel.webview.html, /Applying Vanessa settings/u);
    h.view.show({ ...preview, dry_run: false }, [], 'result');
    assert.equal(h.creates(), 1); assert.match(h.panel.webview.html, /Vanessa settings applied/u);
    assert.match(h.panel.webview.html, /id="close">Close report/u);
    assert.ok(!h.panel.webview.html.includes('id="apply"')); assert.ok(!h.panel.webview.html.includes('"revision"'));
});

test('the Russian settings report names disabled dependencies and explains where to manage separate settings', () => {
    const h = harness(undefined, JSON.parse(fs.readFileSync('l10n/bundle.l10n.ru.json', 'utf8')));
    h.view.show({ ...preview, ignored: [
        ...['ИмяСборки', 'ОтчетСППР.КаталогВыгрузкиСППР', 'ОтчетCucumber.КаталогВыгрузкиCucumberJson']
            .map(key => ({ key, reason: 'DEPENDENCY_DISABLED', message: 'Generic dependency message' })),
        { key: 'createsubfolderforbuild', reason: 'SERVICE', message: 'Generic service message' },
        { key: 'NewVanessaSetting', reason: 'UNKNOWN', message: 'Original Vanessa diagnostic' }
    ], out_of_scope: [
        { key: 'КаталогФич', reason: 'READ_ONLY', message: 'use open_feature_file/load_features with filePath, or run_scenario with filePath' },
        { key: 'КлиентыТестирования', reason: 'OUT_OF_SCOPE', message: 'use manage_test_client_profiles or manage_test_client' },
        { key: 'GlobalVars', reason: 'OUT_OF_SCOPE', message: 'GlobalVars не применяются: используйте manage_variables.' }
    ] }, [
        { key: 'ДобавлятьКИмениСценарияУсловияВыгрузки', synonym: 'Добавлять к имени сценария условия выгрузки' },
        { key: 'ДелатьОтчетВФорматеСППР', synonym: 'Делать отчет в формате СППР' },
        { key: 'ДелатьОтчетВФорматеCucumberJson', synonym: 'Делать отчет в формате cucumber json' },
        { key: 'GlobalVars', synonym: 'GlobalVars' }
    ]);
    const html = h.panel.webview.html;
    assert.match(html, /«Добавлять к имени сценария условия выгрузки» выключена/u);
    assert.match(html, /«Делать отчет в формате СППР» выключена/u);
    assert.match(html, /«Делать отчет в формате cucumber json» выключена/u);
    assert.match(html, /Этот устаревший параметр Allure задаётся при запуске/u);
    assert.match(html, /Откройте фичу в Vanessa/u);
    assert.match(html, /Клиенты тестирования и сохранённые подключения/u);
    assert.match(html, /Используйте панель «Переменные Vanessa»/u);
    assert.match(html, /Original Vanessa diagnostic/u);
    assert.doesNotMatch(html, /open_feature_file|manage_test_client|manage_variables|Generic (?:service|dependency) message/u);
});

test('a preview can reuse the report panel in a group separate from its source editor', async () => {
    const h = harness();
    h.view.show(preview);
    assert.equal(h.column(), 1);
    const pending = h.view.confirm(preview, [], () => true, 'Apply and run', 2);
    assert.equal(h.column(), 2);
    assert.equal(h.creates(), 1);
    h.send('apply');
    assert.equal(await pending, true);
});

test('both available groups are checked and the report accepts a globals-only selection', async () => {
    const h = harness();
    const pending = h.view.select(preview, [], () => true, { settings: true, globals: { changed: ['Example'], unchanged: [], skipped: [] } });
    assert.match(h.panel.webview.html, /id="apply-settings" checked/u);
    assert.match(h.panel.webview.html, /id="apply-globals" checked/u);
    assert.match(h.panel.webview.html, /<li>Example<\/li>/u);
    const id = h.pageId();
    h.send('apply', id, { settings: false, globals: false });
    assert.equal(h.pageId(), id);
    h.send('apply', id, { settings: false, globals: true });
    assert.equal(JSON.stringify(await pending), '{"settings":false,"globals":true}');
});

test('the globals checkbox stays unavailable when the session cannot write variables', async () => {
    const h = harness();
    const pending = h.view.select(preview, [], () => true, { settings: true,
        globals: { changed: [], unchanged: [], skipped: [], unavailable: 'unsupported' } });
    assert.match(h.panel.webview.html, /id="apply-globals" disabled/u);
    const id = h.pageId();
    h.send('apply', id, { settings: true, globals: true });
    assert.equal(h.pageId(), id);
    h.send('apply', id, { settings: true, globals: false });
    assert.equal(JSON.stringify(await pending), '{"settings":true,"globals":false}');
});

for (const action of ['button', 'close', 'connection'] as const) {
    test(`${action} ends preview without applying settings`, async () => {
        const h = harness(); let current = true;
        const pending = h.view.confirm(preview, [], () => current);
        if (action === 'close') { h.close(); }
        else if (action === 'connection') { current = false; h.changed(); }
        else { h.send('close'); assert.equal(h.disposed(), 1); }
        assert.equal(await pending, false);
        if (action === 'connection') { assert.ok(!h.panel.webview.html.includes('id="apply"')); }
    });
}

test('messages from an older report cannot confirm a new preview and errors never offer Apply', async () => {
    const h = harness(); const first = h.view.confirm(preview, [], () => true); const oldPage = h.pageId();
    h.send('close'); assert.equal(await first, false);
    let applied = false; const next = h.view.confirm(preview, [], () => true).then((value: boolean) => { applied = value; return value; });
    h.send('apply', oldPage); h.send('close', oldPage);
    await Promise.resolve(); assert.equal(applied, false); assert.equal(h.disposed(), 1);
    h.send('close'); assert.equal(await next, false);
    assert.equal(await h.view.confirm({ ...preview, ok: false, errors: ['Rejected'] }, [], () => true), false);
    assert.ok(!h.panel.webview.html.includes('id="apply"'));
    assert.match(h.panel.webview.html, /id="close"/u);
});

test('the profile transfer report closes and reveals its original settings panel', async () => {
    let reveals = 0;
    const h = harness({ viewColumn: 2, reveal: () => { reveals++; } });
    const pending = h.view.confirm(preview, [], () => true);
    assert.equal(h.column(), 2);
    assert.match(h.panel.webview.html, /id="close">Back to settings/u);
    h.send('close');
    assert.equal(await pending, false);
    assert.equal(h.disposed(), 1);
    assert.equal(reveals, 1);
});

test('report values stay escaped, passwords stay masked and an uncertain write is never described as applied', async () => {
    const h = harness(); const attack = '</script><img src=x onerror=alert(1)>';
    h.view.show({ ...preview, item: { key: 'password', path: 'password', synonym: attack, current: 'private-password', settable: true, password_mode: true },
        errors: [{ key: attack, message: attack, hint: 'Try again' }], warnings: ['Warning'], ignored: [{ key: 'Flag', message: 'Not available in this version' }] });
    assert.ok(!h.panel.webview.html.includes('<img')); assert.ok(!h.panel.webview.html.includes('private-password'));
    assert.match(h.panel.webview.html, /&lt;img/u); assert.match(h.panel.webview.html, /Try again/u);
    h.view.unconfirmed(); assert.match(h.panel.webview.html, /Application was not confirmed/u);
    assert.ok(!h.panel.webview.html.includes('Vanessa settings applied'));
});

test('recognizes structured settings errors while retaining the original Vanessa detail', () => {
    const h = harness();
    h.view.show({ ...preview, ok: false, errors: [{ code: 'REVISION_MISMATCH', message: 'Expected 7, found 8.' }, { code: 'UNRECOGNIZED' }] });
    assert.match(h.panel.webview.html, /Vanessa settings changed\. Refresh them and try again\./u);
    assert.match(h.panel.webview.html, /Expected 7, found 8\./u);
    assert.match(h.panel.webview.html, /UNRECOGNIZED/u);
});

test('coverage credentials and embedded passwords are hidden in settings error details', () => {
    const h = harness();
    h.view.show({ ...preview, ok: false, errors: [
        { key: 'CodeCoverageAdminPassword', code: 'VALIDATION_ERROR', message: 'Rejected secret-value' },
        { key: 'Connection', code: 'VALIDATION_ERROR', message: 'Server returned Pwd=another-secret' }
    ] });
    assert.match(h.panel.webview.html, /CodeCoverageAdminPassword/u);
    assert.doesNotMatch(h.panel.webview.html, /secret-value|another-secret/u);
});
