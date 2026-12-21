import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import * as wizardFiles from '../src/mxlComparisonWizardFiles';
import { collectMxlProjectFiles } from '../src/mxlComparisonProjectFiles';
import { nativeInteraction } from './helpers/kotInteraction';

async function fixture(t: TestContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-mxl-wizard-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    const outside = path.join(root, 'outside');
    await Promise.all([fs.mkdir(project), fs.mkdir(outside)]);
    const first = path.join(project, 'Макет 1.mxl');
    const second = path.join(project, 'Макет 2.MXL');
    const external = path.join(outside, 'Внешний макет.mxl');
    await Promise.all([first, second, external].map(file => fs.writeFile(file, path.basename(file))));
    return { project, outside, first: await fs.realpath(first), second: await fs.realpath(second), external: await fs.realpath(external) };
}

test('the MXL wizard accepts project and external file paths, quoted paths and file URIs', async t => {
    const f = await fixture(t);
    for (const input of [f.external, `"${f.external}"`, pathToFileURL(f.external).toString()]) {
        assert.equal(await wizardFiles.resolveMxlWizardFile(input), f.external);
    }
    assert.equal(await wizardFiles.resolveMxlWizardFile(f.second), f.second);
    for (const input of [undefined, 'relative.mxl', f.project, `${f.external}.txt`, `${f.external}\n${f.first}`]) {
        assert.equal(await wizardFiles.resolveMxlWizardFile(input), undefined);
    }
});

test('project MXL categories use only configured directories and never enumerate old agent imports', async t => {
    const f = await fixture(t);
    const source = path.join(f.project, 'tests');
    const standalone = path.join(source, 'standalone');
    const runtime = path.join(f.project, '.vscode', 'kot-runtime');
    const compiled = path.join(runtime, 'compiled');
    const agentImports = path.join(runtime, 'agent', 'operations', 'old', 'imports', 'archive');
    const files = [path.join(source, 'expected.mxl'), path.join(standalone, 'standalone.MXL'), path.join(compiled, 'actual.mxl'),
        path.join(agentImports, 'old.mxl'), path.join(f.project, 'unrelated.mxl')];
    for (const file of files) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'mxl'); }
    const results = await collectMxlProjectFiles([
        { directory: source, project: f.project, group: 'source' },
        { directory: compiled, project: f.project, group: 'compiled' },
        { directory: standalone, project: f.project, group: 'standalone' }
    ], [runtime]);
    assert.deepEqual(Object.fromEntries(results.map(file => [file.path, file.groups])), {
        [files[0]]: ['source'], [files[1]]: ['standalone'], [files[2]]: ['compiled']
    });
    const broad = await collectMxlProjectFiles([{ directory: f.project, project: f.project, group: 'source' },
        { directory: compiled, project: f.project, group: 'compiled' }], [runtime]);
    assert.equal(broad.some(file => file.path === files[3]), false);
    assert.deepEqual(broad.find(file => file.path === files[2])?.groups, ['compiled']);
    const shared = await collectMxlProjectFiles([{ directory: source, project: f.project, group: 'source' },
        { directory: source, project: f.project, group: 'standalone' }], [runtime]);
    assert.deepEqual(shared.find(file => file.path === files[0])?.groups, ['source', 'standalone']);
});

test('dropped MXL data is validated and preserved byte for byte in an owned temporary copy', async t => {
    const files = new wizardFiles.MxlComparisonWizardFiles();
    t.after(() => files.dispose());
    const firstChunk = Buffer.alloc(wizardFiles.MXL_DROP_CHUNK_BYTES, 91);
    const lastChunk = Buffer.from([0, 1, 2, 255]);
    await assert.rejects(files.begin('../file.mxl', 4));
    await files.begin('file.MXL', firstChunk.length + lastChunk.length);
    await assert.rejects(files.append(1, firstChunk.toString('base64')));
    await assert.rejects(files.append(0, 'invalid!'));
    await files.append(0, firstChunk.toString('base64'));
    await assert.rejects(files.finish());
    await files.append(firstChunk.length, lastChunk.toString('base64'));
    const copied = await files.finish();
    assert.deepEqual(await fs.readFile(copied), Buffer.concat([firstChunk, lastChunk]));
    await files.begin('cancel.mxl', 1);
    await files.cancelUpload();
    await assert.rejects(files.finish());
    await files.begin('file.MXL', 1);
    await files.append(0, Buffer.from([42]).toString('base64'));
    const another = await files.finish();
    assert.notEqual(another, copied);
    await files.dispose();
    await assert.rejects(fs.stat(copied));
    await assert.rejects(fs.stat(another));
});

async function wizardFixture(t: TestContext) {
    const f = await fixture(t);
    const uri = (file: string) => ({ scheme: 'file', fsPath: file, toString: () => pathToFileURL(file).toString() });
    let receive: (message: Record<string, unknown>) => Promise<void>;
    let onDispose: () => void;
    let closed = false;
    const replies: Array<Record<string, any>> = [];
    const picks: (ReturnType<typeof uri>[] | undefined)[] = [];
    const dialogs: any[] = [];
    const calls: { first: string; second: string; onClosed: () => Promise<void> }[] = [];
    const panel = {
        webview: { html: '', cspSource: 'test:', asWebviewUri: (value: unknown) => value,
            onDidReceiveMessage: (handler: typeof receive) => { receive = handler; return { dispose() {} }; },
            postMessage: async (reply: Record<string, any>) => { replies.push(reply); return true; } },
        onDidDispose: (handler: typeof onDispose) => { onDispose = handler; return { dispose() {} }; },
        dispose() { if (!closed) { closed = true; onDispose(); } }, reveal() {}
    };
    const vscode = {
        Uri: { file: uri, joinPath: (base: ReturnType<typeof uri>, ...parts: string[]) => uri(path.join(base.fsPath, ...parts)) },
        ViewColumn: { Active: 1 }, CancellationTokenSource: class { token = {}; cancel() {} dispose() {} },
        l10n: { t: (value: string) => value },
        workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(f.project) }] },
        window: { createWebviewPanel: () => panel, showOpenDialog: async (options: unknown) => { dialogs.push(options); return picks.shift(); } }
    };
    const ts = require('typescript') as typeof import('typescript');
    const module = { exports: {} as typeof import('../src/mxlComparisonWizard') };
    vm.runInNewContext(ts.transpileModule(await fs.readFile('src/mxlComparisonWizard.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, { module, exports: module.exports, require: (name: string) => {
        if (name === 'vscode') { return vscode; }
        if (name === './kotInteraction') { return nativeInteraction; }
        if (name === './mxlComparisonWizardFiles') { return wizardFiles; }
        return require(name);
    } });
    const show = module.exports.createMxlComparisonWizard({ extensionUri: uri(f.project), subscriptions: [] } as any, async (first, second, onClosed) => {
        calls.push({ first: first.fsPath, second: second.fsPath, onClosed: onClosed! });
        return true;
    }, async () => [{ path: f.first, label: path.basename(f.first), groups: ['source'] },
        { path: f.second, label: path.basename(f.second), groups: ['compiled'] }]);
    let id = 0;
    const send = async (action: string, fields = {}) => {
        const requestId = ++id;
        await receive({ action, id: requestId, ...fields });
        return replies.find(reply => reply.id === requestId);
    };
    t.after(async () => { panel.dispose(); await Promise.all(calls.map(call => call.onClosed())); });
    return { ...f, panel, uri, show, send, picks, dialogs, calls, isClosed: () => closed };
}

test('both wizard panels can compare and replace either file independently', async t => {
    const h = await wizardFixture(t);
    await h.show(h.uri(h.first) as any);
    const ready = await h.send('ready');
    assert.equal(ready?.firstPath, h.first);
    assert.deepEqual(Array.from(ready?.projectFiles, (value: any) => value.path), [h.first, h.second]);
    assert.equal((await h.send('compare', { firstPath: 'missing.mxl', secondPath: h.second }))?.error, 'Select an existing MXL file.');
    h.picks.push(undefined);
    assert.equal((await h.send('browse', { side: 'first', path: h.first }))?.path, undefined);
    h.picks.push([h.uri(h.external)]);
    assert.equal((await h.send('browse', { side: 'first', path: h.first }))?.path, h.external);
    assert.equal(h.dialogs[1].title, 'First MXL file');
    h.picks.push([h.uri(h.second)]);
    assert.equal((await h.send('browse', { side: 'second' }))?.path, h.second);
    assert.equal(h.dialogs[2].title, 'Second MXL file');
    assert.match((await h.send('compare', { firstPath: h.first, secondPath: h.first }))?.error, /different MXL/u);
    assert.equal(h.calls.length, 0);
    assert.equal(h.isClosed(), false);
    const dropped = await h.send('dropPath', { path: pathToFileURL(h.external).toString() });
    assert.equal(dropped?.path, h.external);
    assert.equal((await h.send('compare', { firstPath: h.first, secondPath: dropped?.path }))?.compared, true);
    assert.equal(h.isClosed(), false);
    assert.equal(h.calls[0].first, h.first);
    assert.equal(h.calls[0].second, h.external);
    await h.calls[0].onClosed();
    assert.equal((await h.send('compare', { firstPath: h.second, secondPath: h.first }))?.compared, true);
    assert.equal(h.calls[1].first, h.second);
    assert.equal(h.calls[1].second, h.first);
    assert.equal(await fs.readFile(h.external, 'utf8'), path.basename(h.external));
});

test('a wizard launched without context accepts an external first file and dropped bytes for the second', async t => {
    const h = await wizardFixture(t);
    await h.show();
    assert.equal((await h.send('ready'))?.firstPath, '');
    const data = Buffer.from([0, 42, 255]);
    await h.send('dropBegin', { name: 'another.mxl', size: data.length });
    await h.send('dropChunk', { offset: 0, base64: data.toString('base64') });
    const dropped = await h.send('dropFinish');
    const copied = dropped?.path;
    assert.deepEqual(await fs.readFile(copied), data);
    await h.send('compare', { firstPath: `"${h.external}"`, secondPath: copied });
    assert.equal(h.calls[0].first, h.external);
    assert.equal(h.calls[0].second, await fs.realpath(copied));
    assert.equal(h.isClosed(), false);
    assert.deepEqual(await fs.readFile(copied), data);
    await h.send('compare', { firstPath: copied, secondPath: h.first });
    await h.send('cancel');
    assert.deepEqual(await fs.readFile(copied), data);
    await h.calls[0].onClosed();
    assert.deepEqual(await fs.readFile(copied), data, 'the second native comparison still owns the copy');
    await h.calls[1].onClosed();
    await assert.rejects(fs.stat(copied));
    assert.equal(await fs.readFile(h.external, 'utf8'), path.basename(h.external));
});

test('cancelling the wizard removes dropped copies and starts no comparison', async t => {
    const h = await wizardFixture(t);
    await h.show(); await h.send('ready');
    await h.send('dropBegin', { name: 'drop.mxl', size: 1 });
    await h.send('dropChunk', { offset: 0, base64: 'AQ==' });
    const copied = (await h.send('dropFinish'))?.path;
    await h.send('cancel');
    assert.equal(h.isClosed(), true);
    assert.equal(h.calls.length, 0);
    await assert.rejects(fs.stat(copied));
});

test('the MXL wizard webview filters categories independently and handles drops on either panel', async () => {
    class Element {
        value = '';
        textContent = '';
        disabled = false;
        hidden = false;
        children: Element[] = [];
        attributes = new Map<string, string>();
        handlers = new Map<string, (event: any) => void>();
        classList = { add() {}, remove() {}, toggle() {} };
        setAttribute(key: string, value: string) { this.attributes.set(key, value); }
        addEventListener(type: string, handler: (event: any) => void) { this.handlers.set(type, handler); }
        replaceChildren(...children: Element[]) { this.children = children; }
        querySelectorAll() { return this.children; }
        focus() {}
        fire(type: string, event: object = {}) { this.handlers.get(type)?.(event); }
    }
    const elements = new Map<string, Element>();
    const element = (id: string) => {
        if (!elements.has(id)) { elements.set(id, new Element()); }
        return elements.get(id)!;
    };
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    const requests: Record<string, any>[] = [];
    let receive: (reply: { data: object }) => void;
    const labels = Object.fromEntries('title first second search path browse drop empty close compare compared uploading comparing invalid limited source compiled standalone'.split(' ').map(key => [key, key]));
    const projectFiles = [{ path: 'C:\\project\\Alpha.mxl', label: 'Alpha.mxl', groups: ['source'] },
        { path: 'C:\\project\\Beta.MXL', label: 'Beta.MXL', groups: ['compiled'] },
        { path: 'C:\\project\\Gamma.MXL', label: 'Gamma.MXL', groups: ['standalone'] }];
    const postMessage = (request: Record<string, any>) => {
        requests.push(request);
        let response: object = {};
        if (request.action === 'ready') { response = { labels, projectFiles, firstPath: '' }; }
        if (request.action === 'dropPath') { response = { path: 'C:\\outside\\File.mxl' }; }
        if (request.action === 'dropFinish') { response = { path: 'C:\\temp\\Dropped.mxl' }; }
        if (request.action === 'compare') { response = { compared: true }; }
        queueMicrotask(() => receive({ data: { id: request.id, ...response } }));
    };
    vm.runInNewContext(await fs.readFile('media/mxlComparisonWizard.js', 'utf8'), {
        acquireVsCodeApi: () => ({ postMessage }),
        document: { getElementById: element, createElement: () => new Element() },
        window: { addEventListener: (_event: string, handler: typeof receive) => { receive = handler; } },
        requestAnimationFrame: (callback: () => void) => callback(), btoa
    });
    await settle();
    assert.deepEqual(element('first-files').children.map(file => file.textContent), ['Alpha.mxl']);
    assert.deepEqual(element('second-files').children.map(file => file.textContent), ['Beta.MXL']);
    element('first-group').value = 'standalone'; element('first-group').fire('change');
    element('first-search').value = 'gamma'; element('first-search').fire('input');
    assert.deepEqual(element('first-files').children.map(file => file.textContent), ['Gamma.MXL']);
    element('first-files').children[0].fire('click');
    element('second-files').children[0].fire('click');
    assert.equal(element('first-path').value, projectFiles[2].path);
    assert.equal(element('second-path').value, projectFiles[1].path);
    const drop = (side: string, transfer: object) => element(side + '-panel').fire('drop', { preventDefault() {}, stopPropagation() {}, dataTransfer: transfer, shiftKey: true });
    drop('first', { getData: (format: string) => format === 'text/uri-list' ? 'file:///C:/outside/File.mxl' : '', files: [] });
    await settle();
    assert.equal(requests.at(-1)?.action, 'dropPath');
    assert.equal(element('first-path').value, 'C:\\outside\\File.mxl');
    assert.equal(element('second-path').value, projectFiles[1].path);
    const data = Buffer.alloc(wizardFiles.MXL_DROP_CHUNK_BYTES + 3, 73);
    const file = { name: 'Dropped.mxl', size: data.length, slice: (start: number, end: number) => ({ arrayBuffer: async () => Uint8Array.from(data.subarray(start, end)).buffer }) };
    drop('second', { getData: () => '', files: [file] });
    await settle();
    const chunks = requests.filter(request => request.action === 'dropChunk');
    assert.deepEqual(chunks.map(chunk => chunk.offset), [0, wizardFiles.MXL_DROP_CHUNK_BYTES]);
    assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.base64, 'base64'))), data);
    assert.equal(element('second-path').value, 'C:\\temp\\Dropped.mxl');
    element('compare').fire('click'); await settle();
    assert.equal(requests.at(-1)?.action, 'compare');
    assert.equal(requests.at(-1)?.firstPath, 'C:\\outside\\File.mxl');
    assert.equal(requests.at(-1)?.secondPath, 'C:\\temp\\Dropped.mxl');
    assert.equal(element('compare').disabled, false);
});
