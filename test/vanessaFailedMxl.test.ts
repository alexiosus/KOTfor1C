import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';
import * as failedMxl from '../src/vanessaFailedMxl';
import * as wizardFiles from '../src/mxlComparisonWizardFiles';
import * as lease from '../src/vanessaControlLease';
import { nativeInteraction } from './helpers/kotInteraction';

test('recognizes RU and EN spreadsheet comparisons, including compiled rows and area checks', () => {
    for (const line of [
        'И Табличный документ "SpreadsheetDocument" равен макету "Reference" по шаблону',
        'Тогда Табличный документ формы с именем "SpreadsheetDocument" стал равен макету с именем "Reference"',
        'Given "SpreadsheetDocument" spreadsheet document is equal to "Reference" by template',
        'And spreadsheet document "SpreadsheetDocument" contains rows only from the template "Reference" by template',
        'And "SpreadsheetDocument" spreadsheet document contains "Reference" template lines by template'
    ]) { assert.deepEqual(failedMxl.parseFailedMxlStep(line), { element: 'SpreadsheetDocument', reference: 'Reference' }, line); }
    assert.deepEqual(failedMxl.parseFailedMxlStep('And "R1C1:R10C4" area of "SpreadsheetDocument" spreadsheet document is equal to "Reference" template by template'),
        { element: 'SpreadsheetDocument', reference: 'Reference', area: 'R1C1:R10C4' });
    assert.deepEqual(failedMxl.parseFailedMxlStep('И Табличный документ "$Element$" равен макету "$КаталогПроекта$\\Файлы\\Ref.mxl"'),
        { element: '$Element$', reference: '$КаталогПроекта$\\Файлы\\Ref.mxl' });
    for (const line of ['# And "Sheet" spreadsheet document is equal to "Reference"', 'And I save spreadsheet document "Sheet" to "Reference"', 'Then tabular document "Sheet" contains values:']) {
        assert.equal(failedMxl.parseFailedMxlStep(line), undefined, line);
    }
});

test('runtime MXL arguments require a confirmed scoped variable and preserve absolute paths', () => {
    const vars = [{ scope: 'local' as const, name: 'File', representation: 'expected.MXL' }, { scope: 'global' as const, name: 'File', representation: 'other.mxl' }];
    assert.equal(failedMxl.resolveMxlStepArgument('$КаталогПроекта$\\$File$', 'C:\\project', vars), 'C:\\project\\expected.MXL');
    assert.equal(failedMxl.resolveMxlStepArgument('$$File$$', undefined, vars), 'other.mxl');
    assert.equal(failedMxl.resolveMxlStepArgument('$Unknown$', undefined, vars), undefined);
    assert.equal(failedMxl.resolveMxlStepArgument('$File$', undefined, [{ scope: 'local', name: 'File', representation: '*****' }]), undefined);
});

async function fixture(t: TestContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-failed-mxl-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const featurePath = path.join(root, 'Check.feature');
    const compiled = path.join(root, 'Check', 'Файлы');
    await fs.mkdir(compiled, { recursive: true });
    const expected = path.join(compiled, 'Reference.mxl');
    await fs.writeFile(expected, 'reference');
    const stepText = 'And "SpreadsheetDocument" spreadsheet document is equal to "Reference" by template';
    await fs.writeFile(featurePath, stepText);
    return { root, featurePath, expected: await fs.realpath(expected), stepText };
}

test('reference search finds compiled attachments and preserves ambiguity instead of using unrelated files', async t => {
    const f = await fixture(t);
    const runtime = { featurePath: f.featurePath, projectDirectory: f.root, allureDirectories: [] };
    assert.deepEqual(await failedMxl.findFailedMxlReferences('Reference', runtime), [f.expected]);
    const other = path.join(f.root, 'Reference.mxl'); await fs.writeFile(other, 'other');
    assert.deepEqual(new Set(await failedMxl.findFailedMxlReferences('Reference', runtime)), new Set([f.expected, await fs.realpath(other)]));
    assert.deepEqual(await failedMxl.findFailedMxlReferences(f.expected, runtime), [f.expected]);
    assert.deepEqual(await failedMxl.findFailedMxlReferences('missing.json', runtime), []);
});

async function makeReport(f: Awaited<ReturnType<typeof fixture>>) {
    const directory = path.join(f.root, 'allure'); await fs.mkdir(directory);
    const expected = path.join(directory, 'expected-attachment.mxl');
    const actual = path.join(directory, 'actual-attachment.mxl');
    await fs.writeFile(expected, 'expected at failure'); await fs.writeFile(actual, 'actual at failure');
    const start = Date.now() - 1_000; const stop = start + 500;
    const report = { name: 'Check', status: 'failed', start, stop, steps: [{ name: f.stepText, status: 'failed', attachments: [
        { name: 'ЭталонноеЗначениеМакета', source: path.basename(expected) }, { name: 'ТекущееЗначениеМакета', source: path.basename(actual) }
    ] }] };
    const resultPath = path.join(directory, 'check-result.json'); await fs.writeFile(resultPath, JSON.stringify(report));
    const runtime = { featurePath: f.featurePath, projectDirectory: f.root, scenarioName: 'Check', startedAt: new Date(start).toISOString(), finishedAt: new Date(stop).toISOString(), allureDirectories: [directory] };
    return { runtime, expected: await fs.realpath(expected), actual: await fs.realpath(actual), report, resultPath };
}

test('Allure MXL attachments must match the exact execution interval, scenario and failed step', async t => {
    const f = await fixture(t); const a = await makeReport(f);
    const target = failedMxl.parseFailedMxlStep(f.stepText)!;
    assert.deepEqual(await failedMxl.findFailedMxlAllurePair(a.runtime, [target]), [a.expected, a.actual]);
    assert.deepEqual(await failedMxl.findFailedMxlAllurePair(a.runtime, [{ ...target, reference: '$Reference$' }]), [a.expected, a.actual]);
    assert.equal(await failedMxl.findFailedMxlAllurePair({ ...a.runtime, startedAt: new Date(a.report.start - 60_000).toISOString() }, [target]), undefined);
    assert.equal(await failedMxl.findFailedMxlAllurePair({ ...a.runtime, scenarioName: 'Other scenario' }, [target]), undefined);
    assert.equal(await failedMxl.findFailedMxlAllurePair(a.runtime, [{ ...target, element: 'Other' }]), undefined);
    a.report.steps[0].attachments[0].source = '../Check/Файлы/Reference.mxl';
    await fs.writeFile(a.resultPath, JSON.stringify(a.report));
    assert.equal(await failedMxl.findFailedMxlAllurePair(a.runtime, [target]), undefined);
});

async function commandFixture(t: TestContext, withReport = false) {
    const f = await fixture(t);
    const report = withReport ? await makeReport(f) : undefined;
    const session = {
        failure: { generation: 1, lineNumber: 1, filePath: f.featurePath, message: 'Mismatch' },
        snapshot: { generation: 1, status: 'ready', execution: { status: 'failed' }, capabilities: { variablesRead: { supported: true } } },
        failedSourceLine: f.stepText, formTools: [{ name: 'save_table_document_to_file' }], busy: false,
        executionMatchesSource: () => true, onDidChange: () => ({ dispose() {} }),
        readFailedMxlContext: async () => report?.runtime ?? { stepText: f.stepText, featurePath: f.featurePath, projectDirectory: f.root, allureDirectories: [] },
        withFormControl: async (work: (forms: unknown) => Promise<void>) => work({ saveTableDocument: async (name: string, file: string) => {
            assert.equal(name, 'SpreadsheetDocument'); saves.push(file); await fs.writeFile(file, 'actual');
        } })
    };
    const saves: string[] = []; const messages: string[] = [];
    const comparisons: { expected: string; actual: string; close?: () => Promise<void> }[] = [];
    const commands: Record<string, (...args: any[]) => Promise<unknown>> = {};
    const subscribe = () => ({ dispose() {} });
    const uri = (file: string) => ({ fsPath: file, scheme: 'file' });
    const vscode = { Uri: { file: uri }, l10n: { t: (value: string) => value }, ProgressLocation: { Notification: 1 },
        workspace: { isTrusted: true, onDidChangeTextDocument: subscribe }, commands: { executeCommand: async () => undefined,
            registerCommand: (id: string, fn: (...args: any[]) => Promise<unknown>) => { commands[id] = fn; return subscribe(); } },
        window: { activeTextEditor: { selection: { active: { line: 0 } }, document: { uri: uri(f.featurePath), getText: () => f.stepText } },
            onDidChangeActiveTextEditor: subscribe, onDidChangeTextEditorSelection: subscribe,
            withProgress: (_options: unknown, work: () => Promise<void>) => work(), showErrorMessage: async (value: string) => { messages.push(value); } } };
    const ts = require('typescript') as typeof import('typescript'); const module = { exports: {} as any };
    vm.runInNewContext(ts.transpileModule(await fs.readFile('src/vanessaFailedMxlCommands.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, { module, exports: module.exports, require: (name: string) => {
        if (name === 'vscode') { return vscode; }
        if (name === './kotInteraction') { return nativeInteraction; }
        if (name === './vanessaFailedMxl') { return failedMxl; }
        if (name === './mxlComparisonWizardFiles') { return wizardFiles; }
        if (name === './vanessaControlLease') { return lease; }
        return require(name);
    } });
    module.exports.registerFailedMxlComparison({ subscriptions: [] }, session, async (expected: { fsPath: string }, actual: { fsPath: string }, close?: () => Promise<void>) => {
        comparisons.push({ expected: expected.fsPath, actual: actual.fsPath, close }); return true;
    });
    const token = JSON.parse(decodeURIComponent(module.exports.failedMxlComparisonLink(session).split('?')[1]))[0];
    t.after(async () => { await Promise.all(comparisons.map(row => row.close?.())); });
    return { ...f, session, saves, messages, comparisons, token, report, invoke: commands['kotTestToolkit.vanessaControl.compareFailedMxl'] };
}

test('failed-step command captures current MXL, keeps it until the comparison closes and rejects stale hover links', async t => {
    const h = await commandFixture(t);
    await h.invoke(h.token);
    assert.equal(h.messages.length, 0);
    assert.equal(h.saves.length, 1);
    assert.equal(h.comparisons[0].expected, h.expected);
    assert.equal(await fs.readFile(h.comparisons[0].actual, 'utf8'), 'actual');
    await h.comparisons[0].close?.();
    await assert.rejects(fs.stat(h.saves[0]));
    h.session.failure = { ...h.session.failure };
    await h.invoke(h.token);
    assert.equal(h.saves.length, 1);
    assert.equal(h.messages.length, 1);
});

test('failed-step command prefers an exact Allure pair without saving the changed live form', async t => {
    const h = await commandFixture(t, true);
    await h.invoke(h.token);
    assert.equal(h.messages.length, 0);
    assert.equal(h.saves.length, 0);
    assert.deepEqual(h.comparisons, [{ expected: h.report?.expected, actual: h.report?.actual, close: undefined }]);
});
