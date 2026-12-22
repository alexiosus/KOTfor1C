import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import os from 'node:os';
import * as feature from '../src/vanessaControlFeature';
import * as yaml from '../src/vanessaControlYaml';
import * as lease from '../src/vanessaControlLease';
import * as sourceSnapshot from '../src/scenarioNativeDocumentSnapshot';

test('running from a mapped YAML step applies the compiled settings and keeps its source while the report has focus', async () => {
    const uri = { fsPath: '/own/scen.yaml', toString: () => 'file:///own/scen.yaml' };
    const text = 'ТекстСценария: |\n    And Delay 1\n';
    const source = { uri: uri.toString(), filePath: uri.fsPath, text, dirty: false, version: 1, line: 1 };
    const editor = { document: { uri, version: 1, isDirty: false, getText: () => text, lineCount: 3 },
        viewColumn: 1, selection: { active: { line: 1 } }, setDecorations() {} };
    const noop = () => ({ dispose() {} });
    const vscode = { Uri: { file: (fsPath: string) => ({ fsPath }) }, l10n: { t: (value: string) => value },
        DecorationRangeBehavior: { ClosedClosed: 1 }, OverviewRulerLane: { Left: 1 }, ThemeColor: class {},
        ProgressLocation: { Notification: 1 }, debug: {}, workspace: { onDidChangeTextDocument: noop },
        window: { activeTextEditor: editor as typeof editor | undefined, visibleTextEditors: [editor],
            createTextEditorDecorationType: noop, onDidChangeVisibleTextEditors: noop, withProgress: async (_options: unknown, work: () => Promise<void>) => work() } };
    const module = { exports: {} as any }; const ts = require('typescript');
    const deps: Record<string, unknown> = { vscode, './kotInteraction': nativeInteraction, './scenarioNativeDocumentSnapshot': sourceSnapshot,
        './vanessaControlLease': lease,
        './vanessaControlYaml': { VanessaYamlControl: class { constructor(readonly ports: yaml.VanessaYamlControlPorts) {} } },
        './vanessaControlSession': { sameVanessaFeaturePath: (a: string, b: string) => a === b },
        './vanessaControlSourceMapping': {}, './vanessaControlHighlighting': { VanessaExecutionHighlighter: class { render() {} } } };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlYamlCommands.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, { module, exports: module.exports, require: (name: string) => deps[name] ?? require(name) });
    const events: string[] = []; let proceed = true;
    const target = { source, filePath: '/own/built.feature', featureText: 'Feature: Own', location: { feature: 'built.feature', lineNumber: 4 }, build: { sources: [source] } };
    const control = module.exports.createVanessaYamlControl({ subscriptions: [], asAbsolutePath: (value: string) => value, workspaceState: { get: () => true } },
        { snapshot: { generation: 1 }, onDidChange: noop, run: async (mode: string, _file: string, line: number, _text: string, current: () => boolean) => {
            assert.equal(current(), true); events.push(mode + ':' + line);
        } }, async () => undefined, undefined, {
            read: async (file: { fsPath: string }) => {
                assert.equal(file.fsPath, target.filePath);
                return { sourceText: target.featureText, settings: {}, isCurrent: () => true };
            },
            prepareCompiledRunSettings: async (_settings: unknown, current: () => boolean, _file: string, column: number) => {
                assert.equal(column, 1); vscode.window.activeTextEditor = undefined; assert.equal(current(), true);
                events.push('prepare');
                return { proceed, offerRestore: proceed ? () => events.push('restore') : undefined };
            }
        }, undefined, (file: string) => {
            assert.equal(file, target.filePath);
            events.push('track');
            return async () => { events.push('finish'); };
        });
    await control.ports.perform('runFromLine', target);
    vscode.window.activeTextEditor = editor; proceed = false;
    await control.ports.perform('runFromLine', target);
    assert.deepEqual(events, ['prepare', 'track', 'runFromLine:4', 'finish', 'restore', 'prepare']);
});

for (const name of ['own.feature', 'scen.feature']) {
test(`${name} control keeps the visible native source when Properties has focus and honors an explicit context-menu URI`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-context-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, name); const text = 'Feature: Own\nScenario: Own\n    And Delay 1\nScenario: Other\n    And Delay 2\n';
    fs.writeFileSync(file, text);
    const uri = { scheme: 'file', toString: () => new URL(`file://${file}`).toString(), fsPath: file };
    const editor = { document: { uri, version: 1, isDirty: false, lineCount: 6, getText: () => text }, selection: { active: { line: 2 } } };
    const other = { ...editor, document: { ...editor.document, uri: { scheme: 'file', toString: () => 'file:///other.yaml', fsPath: '/other.yaml' } } };
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>(); const calls: unknown[][] = []; const errors: string[] = [];
    const settingsEvents: string[] = []; let proceed = true;
    const noop = () => ({ dispose() {} });
    const vscode = { l10n: { t: (value: string) => value }, ProgressLocation: { Notification: 1 }, Uri: { file: () => uri },
        Selection: class { active: { line: number }; constructor(line: number) { this.active = { line }; } },
        window: { activeTextEditor: editor as typeof editor | undefined, visibleTextEditors: [editor, other],
            onDidChangeActiveTextEditor: noop, onDidChangeTextEditorSelection: noop, onDidChangeVisibleTextEditors: noop,
            showErrorMessage: (value: string) => { errors.push(value); }, showInformationMessage: noop,
            showTextDocument: async (document: unknown) => { assert.equal(document, editor.document); vscode.window.activeTextEditor = editor; return editor; },
            withProgress: async (_options: unknown, work: (progress: unknown) => Promise<unknown>) => work({ report() {} }) },
        workspace: { onDidChangeTextDocument: noop, openTextDocument: async () => editor.document }, debug: { onDidStartDebugSession: noop, onDidTerminateDebugSession: noop },
        commands: { registerCommand: (name: string, handler: (...args: unknown[]) => Promise<void>) => { handlers.set(name, handler); return noop(); }, executeCommand: noop } };
    const module = { exports: {} as any }; const ts = require('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlCommands.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
        { module, exports: module.exports, Error, require: (name: string) => name === './kotInteraction' ? nativeInteraction : (name === 'vscode' ? vscode : name.endsWith('Highlighting')
            ? { VanessaExecutionHighlighter: class { render() {} } } : name.endsWith('Feature') ? feature : name.endsWith('Yaml') ? yaml
                : name.endsWith('Lease') ? lease : name.endsWith('DocumentSnapshot') ? sourceSnapshot : require(name)) });
    let contend = false;
    const sequence: string[] = [];
    const backgroundRead = () => {
        session.busy = true;
        setImmediate(() => { session.busy = false; sequence.push('read finished'); });
    };
    const session = { busy: false, snapshot: { status: 'ready', capabilities: { oneStep: { supported: true }, editorContent: { supported: true }, openFeature: { supported: true },
        breakpoints: { supported: false }, loadFeature: { supported: true }, editor: { supported: true }, runCurrent: { supported: true } } },
        onDidChange: noop, synchronizeBreakpoints: async () => {
            if (session.busy) { throw new lease.VanessaControlBusyError(); }
            sequence.push('breakpoints'); backgroundRead();
        },
        run: async (...args: unknown[]) => {
            if (session.busy) { throw new lease.VanessaControlBusyError(); }
            if (contend) { sequence.push('run'); }
            calls.push(args.slice(0, 3));
        } };
    const settings = { parameters: '{"stoponerror":true}', basePath: root };
    const compiled = name === 'own.feature' ? {
        read: async (_target: typeof uri, explicit: boolean) => {
            settingsEvents.push(explicit ? 'read explicit' : 'read for run');
            return { sourceText: text, settings, isCurrent: () => true };
        },
        prepareCompiledRunSettings: async (resolved: typeof settings, isCurrent: () => boolean) => {
            assert.equal(resolved, settings); assert.equal(isCurrent(), true);
            settingsEvents.push('prepare');
            if (contend && proceed) { sequence.push('apply'); backgroundRead(); }
            return { proceed, ...(proceed ? { offerRestore: () => settingsEvents.push('restore') } : {}) };
        },
        applyCompiledSettings: async (resolved: typeof settings, isCurrent: () => boolean) => {
            assert.equal(resolved, settings); assert.equal(isCurrent(), true); settingsEvents.push('apply only');
        }
    } : undefined;
    const runs: string[] = [];
    module.exports.registerVanessaControlCommands({ subscriptions: [], workspaceState: { get: () => true } }, session, undefined, undefined,
        (target: string) => { runs.push(target); return async () => { runs.push('finish'); }; }, undefined, undefined, compiled);
    vscode.window.activeTextEditor = undefined;
    await handlers.get('kotTestToolkit.vanessaControl.oneStep')!();
    assert.deepEqual(errors, []); assert.deepEqual(calls, [['oneStep', file, 3]]);
    vscode.window.activeTextEditor = other;
    await handlers.get('kotTestToolkit.vanessaControl.oneStep')!(uri);
    assert.deepEqual(errors, []); assert.deepEqual(calls, [['oneStep', file, 3], ['oneStep', file, 3]]);
    assert.deepEqual(runs, []);
    editor.selection.active.line = 1;
    const runScenario = handlers.get('kotTestToolkit.vanessaControl.runScenario')!;
    await runScenario();
    assert.deepEqual(errors, []); assert.deepEqual(calls.at(-1), ['runScenario', file, 3]);
    await runScenario(uri, { line: 3, version: editor.document.version });
    assert.deepEqual(errors, []); assert.deepEqual(calls.at(-1), ['runScenario', file, 5]);
    assert.equal(calls.length, 4);
    if (compiled) { assert.deepEqual(settingsEvents, ['read for run', 'prepare', 'restore', 'read for run', 'prepare', 'restore']); }
    editor.document.version++;
    await runScenario(uri, { line: 1, version: editor.document.version - 1 });
    assert.match(errors[0], /feature changed/u);
    assert.equal(calls.length, 4);
    if (compiled) {
        editor.selection.active.line = 2;
        const fromLine = handlers.get('kotTestToolkit.vanessaControl.runFromLine')!;
        contend = session.snapshot.capabilities.breakpoints.supported = true;
        await fromLine(uri);
        assert.deepEqual(sequence, ['apply', 'read finished', 'breakpoints', 'read finished', 'run']);
        assert.equal(errors.length, 1, 'the earlier stale-source error must be the only error');
        assert.deepEqual(calls.at(-1), ['runFromLine', file, 3]);
        assert.deepEqual(settingsEvents.slice(-3), ['read for run', 'prepare', 'restore']);
        proceed = false;
        await fromLine(uri);
        await runScenario(uri, { line: 3, version: editor.document.version });
        assert.deepEqual(settingsEvents.slice(-4), ['read for run', 'prepare', 'read for run', 'prepare']);
        assert.equal(calls.length, 5);
        assert.deepEqual(runs, [file, 'finish', file, 'finish', file, 'finish']);
        await handlers.get('kotTestToolkit.vanessaControl.applyCompiledSettings')!(uri, editor.document.version);
        assert.deepEqual(settingsEvents.slice(-2), ['read explicit', 'apply only']);
        assert.equal(calls.length, 5);
        editor.selection.active.line = 2;
        backgroundRead();
        await handlers.get('kotTestToolkit.vanessaControl.oneStep')!(uri);
        assert.equal(errors.length, 1);
        assert.deepEqual(sequence.slice(-2), ['read finished', 'run']);
        assert.equal(calls.length, 6);
    }
});
}

for (const native of [false, true]) {
test(`${native ? 'native SPPR feature' : 'YAML'} F11 uses a direct step trial even when a compiled map exists; compiled execution is explicit`, async () => {
    const handlers = new Map<string, () => Promise<void>>(); const invoked: string[] = []; const compiled: string[] = []; const contexts: unknown[][] = [];
    const text = native ? '#language: en\nAnd Delay "1"\n' : 'ТипФайла: "Сценарий"\nТекстСценария: |\n    And Delay "1"\n';
    const file = native ? '/scen.feature' : '/scen.yaml';
    const editor = { document: { uri: { toString: () => 'file://' + file, fsPath: file }, version: 1, isDirty: false,
        lineCount: text.split('\n').length, getText: () => text }, selection: { active: { line: native ? 1 : 2 } } };
    const noop = () => ({ dispose() {} });
    const module = { exports: {} as Record<string, unknown> };
    const vscode = { l10n: { t: (text: string) => text }, ProgressLocation: { Notification: 1 },
        window: { activeTextEditor: editor, visibleTextEditors: [editor], onDidChangeActiveTextEditor: noop, onDidChangeTextEditorSelection: noop,
            onDidChangeVisibleTextEditors: noop, showErrorMessage: (error: string) => { throw new Error(error); } },
        workspace: { onDidChangeTextDocument: noop },
        debug: { onDidStartDebugSession: noop, onDidTerminateDebugSession: noop },
        commands: { registerCommand: (name: string, handler: () => Promise<void>) => { handlers.set(name, handler); return noop(); },
            executeCommand: async (name: string, ...args: unknown[]) => { if (name === 'setContext') { contexts.push(args); } else { invoked.push(name); } } } };
    const ts = require('typescript') as typeof import('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join('src', 'vanessaControlCommands.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
    { module, exports: module.exports, Error, require: (name: string) => {
            if (name === './kotInteraction') { return nativeInteraction; }
        if (name === 'vscode') { return vscode; }
        if (name === './vanessaControlFeature') { return feature; }
        if (name === './vanessaControlYaml') { return yaml; }
        if (name === './vanessaControlLease') { return lease; }
        if (name === './scenarioNativeDocumentSnapshot') { return sourceSnapshot; }
        if (name === './vanessaControlHighlighting') { return { VanessaExecutionHighlighter: class { render() {} } }; }
        return require(name);
    } });
    const register = module.exports.registerVanessaControlCommands as (...args: unknown[]) => void;
    register({ subscriptions: [] }, { snapshot: { status: 'ready', capabilities: { oneStep: { supported: true },
        editorContent: { supported: true }, openFeature: { supported: true } } }, onDidChange: noop },
    { run: async (mode: string) => { compiled.push(mode); } });
    assert.deepEqual(contexts, [['kotTestToolkit.vanessaControlCanStep', true]]);
    await handlers.get('kotTestToolkit.vanessaControl.oneStep')!();
    assert.deepEqual(invoked, ['kotTestToolkit.vanessaControl.tryYamlStep']); assert.deepEqual(compiled, []);
    if (!native) {
        const explicit = handlers.get('kotTestToolkit.vanessaControl.oneCompiledStep'); assert.ok(explicit);
        await explicit(); assert.deepEqual(compiled, ['oneStep']);
    }
});
}

test('a late failed-step error updates its hover without repainting unrelated failed lines with that error', () => {
    const noop = () => ({ dispose() {} }); const painted: any[][] = []; let update!: () => void;
    const text = 'Feature: Own\nScenario: Own\n  And Own\n  And Other\n';
    const editor = { document: { uri: { toString: () => 'file:///own.feature', fsPath: '/own.feature' }, version: 1,
        lineCount: 5, getText: () => text, lineAt: (line: number) => ({ range: line }) }, selection: { active: { line: 2 } } };
    const session: any = { snapshot: { status: 'ready', execution: { filePath: '/own.feature', lineNumber: 3, status: 'failed',
        steps: [{ lineNumber: 3, status: 'failed' }, { lineNumber: 4, status: 'failed' }] } },
        executionMatchesSource: () => true, onDidChange: (listener: () => void) => { update = listener; return noop(); } };
    const vscode = { l10n: { t: (value: string) => value }, window: { activeTextEditor: editor, visibleTextEditors: [editor],
        onDidChangeActiveTextEditor: noop, onDidChangeTextEditorSelection: noop, onDidChangeVisibleTextEditors: noop, showErrorMessage: noop },
        workspace: { onDidChangeTextDocument: noop }, debug: { onDidStartDebugSession: noop, onDidTerminateDebugSession: noop },
        commands: { registerCommand: noop, executeCommand: noop } };
    const module = { exports: {} as any }; const ts = require('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlCommands.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
        { module, exports: module.exports, require: (name: string) => name === './kotInteraction' ? nativeInteraction : (name === 'vscode' ? vscode : name.endsWith('Highlighting')
            ? { VanessaExecutionHighlighter: class { render() {} renderMany(_editor: unknown, lines: any[]) { painted.push(lines); } } }
            : name.endsWith('Feature') ? feature : name.endsWith('Lease') ? lease : name.endsWith('DocumentSnapshot') ? sourceSnapshot : yaml) });
    module.exports.registerVanessaControlCommands({ subscriptions: [] }, session, undefined, undefined, undefined,
        (failure: any) => ({ value: 'Rich failure: ' + failure.message + (failure.details ?? '') }));
    assert.equal(painted.length, 1);
    session.failure = { generation: 1, filePath: '/own.feature', lineNumber: 3, message: 'Own assertion failed' }; update();
    assert.equal(painted.length, 2);
    assert.equal(painted[1].find(line => line.range === 2).detail, 'Own assertion failed');
    assert.equal(painted[1].find(line => line.range === 2).hoverMessage.value, 'Rich failure: Own assertion failed');
    assert.equal(painted[1].find(line => line.range === 3).detail, undefined);
    assert.equal(painted[1].find(line => line.range === 3).hoverMessage, undefined);
    session.failure = { ...session.failure, details: '\nTechnical details' }; update();
    assert.equal(painted.length, 3);
    assert.match(painted[2].find(line => line.range === 2).hoverMessage.value, /Technical details/u);
    session.snapshot.execution = { filePath: '/own.feature', lineNumber: 3, currentLineNumber: 4, status: 'running',
        steps: [{ lineNumber: 4, status: 'passed' }] };
    update();
    assert.equal(painted.at(-1)![0].status, 'passed');
    assert.equal(painted.at(-1)![0].confirmedCurrent, true);
    session.snapshot.execution = { filePath: '/own.feature', lineNumber: 3, currentLineNumber: 4, status: 'passed',
        steps: [{ lineNumber: 3, status: 'passed' }] };
    update();
    assert.equal(painted.at(-1)!.length, 1);
    assert.equal(painted.at(-1)![0].range, 2);
    session.snapshot.execution = { filePath: '/own.feature', mode: 'runFromLine', lineNumber: 3, status: 'running' };
    update();
    assert.equal(painted.at(-1)!.length, 0, 'the requested starting line is not a confirmed active step');
});
