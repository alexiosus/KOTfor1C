import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test, { type TestContext } from 'node:test';
import * as references from '../src/scenarioFileReferences';
import * as boundedConcurrency from '../src/boundedConcurrency';

test('file references preserve exact quoted and table ranges and exclude comments, code blocks, variables and URLs', () => {
    const source = ['Feature: file references', '# "ignored.mxl"', 'Scenario: example',
        '  And I compare "Отчет с пробелами.mxl" with \'other.csv\'', '  | Fixtures/input.json | "other.csv" |',
        '  And run code', '  """', '  "hidden.mxl"', '  """', '  And open "$Unknown$" and "https://example.com/file.mxl"'].join('\n');
    const result = references.collectScenarioFileReferences(source, false);
    assert.deepEqual(result.map(row => row.text), ['Отчет с пробелами.mxl', 'other.csv', 'Fixtures/input.json', 'other.csv']);
    for (const row of result) { assert.equal(source.split('\n')[row.line].slice(row.start, row.end), row.text); }
    const yaml = 'Имя: "not-a-reference.mxl"\nТекстСценария: |\n  И открыть "file.mxl"\nПараметрыСценария:\n  Value: "also-not-a-reference.mxl"';
    assert.deepEqual(references.collectScenarioFileReferences(yaml, true).map(row => [row.line, row.text]), [[2, 'file.mxl']]);
});

test('file names can omit the extension while explicit extensions and subdirectories remain significant', () => {
    assert.equal(references.matchesFileReference('Отчет с пробелами', 'Fixtures/Отчет с пробелами.mxl'), true);
    assert.equal(references.matchesFileReference('data.csv', 'data.mxl'), false);
    assert.equal(references.matchesFileReference('data.csv', 'data.csv.mxl'), false);
    assert.equal(references.matchesFileReference('Report.2024', 'Report.2024.mxl'), true);
    assert.equal(references.matchesFileReference('Other/data.csv', 'Fixtures/data.csv'), false);
    assert.equal(references.matchesFileReference('files/Fixtures/data.csv', 'Fixtures/data.csv'), true);
    assert.equal(references.matchesFileReference('Fixtures\\data.csv', 'Fixtures/data.csv'), true);
});

async function fixture(t: TestContext) {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'kot-file-links-'));
    assert.ok(path.basename(root).startsWith('kot-file-links-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    class Uri {
        readonly scheme: string; readonly path: string; readonly fsPath: string;
        constructor(private readonly value: string) { const parsed = new URL(value); this.scheme = parsed.protocol.slice(0, -1); this.path = decodeURIComponent(parsed.pathname); this.fsPath = this.scheme === 'file' ? fileURLToPath(parsed) : ''; }
        toString() { return this.value; }
        static file(file: string) { return new Uri(pathToFileURL(file).toString()); }
        static parse(value: string) { return new Uri(value); }
    }
    const folder = { uri: Uri.file(root) }; const commands = new Map<string, Function>(); const opened: string[] = []; const notifications: string[] = [];
    const searchPatterns: string[] = [];
    let linkProvider: any;
    let picked: any[] = []; let cancelPick = false; let scans = 0; let snapshotLoads = 0; let directoryReads = 0;
    let cached = false; let content = 'And I open "document"';
    const source = Uri.file(path.join(root, 'Scenario', 'scen.feature'));
    const document = { uri: source, version: 1, get lineCount() { return content.split('\n').length; },
        getText(range?: any) { return range ? content.split('\n')[range.start.line].slice(range.start.character, range.end.character) : content; },
        lineAt(line: number) { return { text: content.split('\n')[line] }; } };
    const active = { document, selection: { isEmpty: true, active: { line: 0, character: 18 } } };
    const items: any[] = []; const projectFiles: any[] = []; const invalidate: Function[] = []; const snapshotInvalidated: Function[] = [];
    const vscode: any = { Uri, FileType: { File: 1, Directory: 2, SymbolicLink: 64 }, l10n: { t: (value: string) => value },
        Range: class { start: any; end: any; constructor(line: number, start: number, endLine: number, end: number) { this.start = { line, character: start }; this.end = { line: endLine, character: end }; } },
        DocumentLink: class { constructor(readonly range: any, readonly target: any) {} },
        RelativePattern: class { constructor(readonly base: any, readonly pattern: string) {} },
        workspace: { workspaceFolders: [folder], getWorkspaceFolder: (uri: Uri) => uri.fsPath.startsWith(root + path.sep) || uri.fsPath === root ? folder : undefined,
            fs: { stat: async (uri: Uri) => ({ type: (await fs.stat(uri.fsPath)).isFile() ? 1 : 2 }),
                readDirectory: async (uri: Uri) => {
                    directoryReads++;
                    return (await fs.readdir(uri.fsPath, { withFileTypes: true })).map(entry => [entry.name, entry.isSymbolicLink() ? 64 : entry.isDirectory() ? 2 : 1]);
                } },
            findFiles: async (pattern: any) => {
                scans++;
                const glob: string = pattern.pattern ?? pattern;
                searchPatterns.push(glob);
                const attachmentGlob = '**/{files,Файлы}/';
                if (glob === attachmentGlob + '**/*') { return projectFiles; }
                if (glob.startsWith(attachmentGlob)) {
                    const relative = glob.slice(attachmentGlob.length);
                    return projectFiles.filter(uri => {
                        const value = uri.fsPath.replace(/\\/gu, '/');
                        return value.endsWith('/files/' + relative) || value.endsWith('/Файлы/' + relative);
                    });
                }
                return projectFiles.filter(uri => path.basename(uri.fsPath).startsWith(glob.slice(3).replace(/\.\*$/u, '')));
            },
            onDidChangeWorkspaceFolders: () => ({ dispose() {} }), openTextDocument: async () => document,
            createFileSystemWatcher: () => ({ dispose() {}, onDidCreate: (callback: Function) => { invalidate.push(callback); return { dispose() {} }; }, onDidDelete: () => ({ dispose() {} }) }) },
        window: { activeTextEditor: active, showInformationMessage: (message: string) => { notifications.push(message); }, showErrorMessage: (message: string) => { notifications.push(message); },
            showQuickPick: async (rows: any[]) => { picked = rows; return cancelPick ? undefined : rows.at(-1); } },
        env: { openExternal: async (uri: Uri) => { opened.push(uri.fsPath); return true; } },
        commands: { registerCommand: (name: string, action: Function) => { commands.set(name, action); return { dispose() {} }; }, executeCommand: async () => undefined },
        languages: { registerDocumentLinkProvider: (_selector: unknown, provider: any) => { linkProvider = provider; return { dispose() {} }; } } };
    const module = { exports: {} as any }; const ts = require('typescript') as typeof import('typescript');
    vm.runInNewContext(ts.transpileModule(await fs.readFile('src/scenarioFileNavigation.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, { module, exports: module.exports, process, require: (name: string) => name === './kotInteraction' ? nativeInteraction
        : name === './boundedConcurrency' ? boundedConcurrency : (name === 'vscode' ? vscode : name === './scenarioFileReferences' ? references : require(name)) });
    const snapshots = { ensureReady: async () => { snapshotLoads++; cached = true; return { items }; },
        getCurrent: () => cached ? { items } : null,
        onDidInvalidate: (callback: Function) => { snapshotInvalidated.push(callback); return { dispose() {} }; } };
    const files = { resolveAttachmentUri: async (item: any, relative: string) => Uri.file(path.join(item.root, relative)) };
    const called = new Map<string, Uri>();
    const definitions = { getView: async () => ({}), resolve: async (_resource: Uri, invocation: string) => {
        const source = called.get(invocation.trim());
        return source ? { kind: 'unique', match: { definition: { kind: 'nestedScenario', definitionLocation: { uri: source.toString() } } } }
            : { kind: 'missing' };
    } };
    const navigation = new module.exports.ScenarioFileNavigation(snapshots, files, definitions); t.after(() => navigation.dispose());
    const create = async (relative: string, text = 'fixture') => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); return Uri.file(file); };
    return { root, source, document, active, items, projectFiles, navigation, create, opened, commands, notifications, searchPatterns, called,
        scans: () => scans, snapshotLoads: () => snapshotLoads, directoryReads: () => directoryReads,
        cache: () => { cached = true; }, picked: () => picked, cancel: () => { cancelPick = true; },
        text: (value: string) => { content = value; document.version++; }, invalidate: () => invalidate.forEach(callback => callback()),
        branchChanged: () => { cached = false; snapshotInvalidated.forEach(callback => callback()); },
        register: () => {
            const subscriptions: any[] = [];
            module.exports.registerScenarioFileNavigation({ subscriptions }, snapshots, files, definitions);
            t.after(() => subscriptions.forEach(item => item.dispose()));
            return linkProvider;
        } };
}

test('opening follows the current position and never guesses a different file elsewhere on the line', async t => {
    const h = await fixture(t); const first = await h.create('Scenario/files/first.csv'); const second = await h.create('Scenario/files/document.mxl');
    h.projectFiles.push(first, second); h.text('And I open "first.csv"\nAnd I open "document"'); h.register();
    h.active.selection.active = { line: 0, character: 15 };
    await h.commands.get('kotTestToolkit.openFile')!(); assert.deepEqual(h.opened, [first.fsPath]);
    h.active.selection.active = { line: 1, character: 15 };
    await h.commands.get('kotTestToolkit.openFile')!(); assert.deepEqual(h.opened, [first.fsPath, second.fsPath]);
    h.active.selection.active = { line: 1, character: 1 };
    await h.commands.get('kotTestToolkit.openFile')!(); assert.deepEqual(h.opened, [first.fsPath, second.fsPath]);
});

test('cursor opening and command links use the system association, prefer local files and retain the legacy command alias', async t => {
    const h = await fixture(t); const local = await h.create('Scenario/files/document.mxl'); const remote = await h.create('Other/files/document.csv');
    h.projectFiles.push(local, remote); h.register();
    const links = await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.equal(links.length, 1); assert.equal(links[0].target.scheme, 'command');
    await h.commands.get('kotTestToolkit.openFile')!(); assert.deepEqual(h.opened, [local.fsPath]);
    await h.commands.get('kotTestToolkit.openMxlFile')!(); assert.deepEqual(h.opened, [local.fsPath, local.fsPath]);
    const args = JSON.parse(decodeURIComponent(new URL(links[0].target.toString()).search.slice(1)));
    await h.commands.get('kotTestToolkit.openFile')!(args[0]); assert.equal(h.opened.length, 3);
    h.text('And I open "different"'); await h.commands.get('kotTestToolkit.openFile')!(args[0]); assert.equal(h.opened.length, 3);
});

test('duplicate names offer a choice; cancellation opens nothing; indexes refresh when attachments are added', async t => {
    const h = await fixture(t); const a = await h.create('A/files/document.csv'); const b = await h.create('B/files/document.mxl');
    h.projectFiles.push(a, b); h.register();
    await h.commands.get('kotTestToolkit.openFile')!(); assert.equal(h.picked().length, 2); assert.equal(h.opened.length, 1);
    h.cancel(); await h.commands.get('kotTestToolkit.openFile')!(); assert.equal(h.opened.length, 1);
    const count = h.scans(); await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    const once = h.scans(); await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false }); assert.equal(h.scans(), once);
    assert.equal(once, count); h.invalidate();
    await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false }); assert.equal(h.scans(), once);
    await h.commands.get('kotTestToolkit.openFile')!(); assert.ok(h.scans() > once);
});

test('automatic file links use local attachments without starting workspace or Library scans', async t => {
    const h = await fixture(t);
    await h.create('Scenario/files/Fixtures/document.mxl');
    await h.create('Elsewhere/files/unrelated.csv');
    const links = await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.equal(links.length, 1, 'Extensionless local references still receive links');
    assert.equal(h.scans(), 0);
    assert.equal(h.snapshotLoads(), 0);
    const reads = h.directoryReads();
    await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.equal(h.directoryReads(), reads, 'Repeated requests reuse the local inventory');
    h.invalidate();
    await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.ok(h.directoryReads() > reads);
    assert.equal(h.scans(), 0);
    assert.equal(h.snapshotLoads(), 0);
});

test('Vanessa project paths link both SPPR spellings to the source attachment', async t => {
    const h = await fixture(t);
    const file = await h.create('Scenario/files/1.Demo.xml');
    await h.create('Scenario/files/Fixtures/Отчет с пробелами.xml');
    const nested = await h.create('Scenario/files/files/1.Demo.xml');
    h.projectFiles.push(nested);
    const first = '$КаталогПроекта$\\Файлы\\1.Demo.xml';
    const second = '$КаталогПроекта$\\1.Demo.xml';
    const third = '$КаталогПроекта$/files/Fixtures/Отчет с пробелами.xml';
    const text = ['And I import from file', "    Path = '" + first + "'", "    Path1 = '" + second + "'",
        '    Path2 = "' + third + '"', "    Missing = '$КаталогПроекта$\\Файлы\\missing.xml'",
        "    Other = '$Unknown$\\Файлы\\1.Demo.xml'"].join('\n');
    h.text(text); h.register();
    const links = await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.deepEqual(Array.from(links, link => h.document.getText(link.range)), [first, second, third]);
    for (const link of links.slice(0, 2)) {
        const args = JSON.parse(decodeURIComponent(new URL(link.target.toString()).search.slice(1)));
        await h.commands.get('kotTestToolkit.openFile')!(args[0]);
    }
    assert.deepEqual(h.opened, [file.fsPath, file.fsPath]);
    const missing = h.document.lineAt(4).text.indexOf('missing.xml');
    h.active.selection.active = { line: 4, character: missing };
    assert.equal(await h.navigation.fromEditor(), undefined);
    assert.deepEqual(h.searchPatterns, ['**/{files,Файлы}/missing.xml']);
    assert.equal(h.snapshotLoads(), 0);
});

test('Vanessa project paths find attachments of other scenarios without loading the Library', async t => {
    const h = await fixture(t);
    const account = await h.create('Accounting/000012075/files/000012075_01.mxl');
    const bank = await h.create('Company/000009022/files/000009022_1.xlsx');
    h.projectFiles.push(account, bank);
    const navigation = h.register();
    h.text([
        'And I import chart of accounts from a file',
        "    Path = '$КаталогПроекта$\\Файлы\\000012075_01.mxl'",
        "    Path1 = '$КаталогПроекта$\\000012075_01.mxl'",
        'And I import bank accounts from a file',
        "    Path = '$КаталогПроекта$\\Файлы\\000009022_1.xlsx'",
        "    Path1 = '$КаталогПроекта$\\000009022_1.xlsx'"
    ].join('\n'));
    const links = await navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.deepEqual(Array.from(links, (link: any) => link.range.start.line), [1, 2, 4, 5]);
    for (const link of links) {
        const args = JSON.parse(decodeURIComponent(new URL(link.target.toString()).search.slice(1)));
        await h.commands.get('kotTestToolkit.openFile')!(args[0]);
    }
    assert.deepEqual(h.opened, [account.fsPath, account.fsPath, bank.fsPath, bank.fsPath]);
    assert.deepEqual(h.searchPatterns, ['**/{files,Файлы}/000012075_01.mxl', '**/{files,Файлы}/000009022_1.xlsx']);
    assert.equal(h.snapshotLoads(), 0);
});

test('only the requested attachment directory matches and duplicate project paths offer a choice', async t => {
    const h = await fixture(t);
    const first = await h.create('First/files/Fixtures/report.mxl');
    const second = await h.create('Second/files/Fixtures/report.mxl');
    const unrelated = await h.create('Third/files/Other/report.mxl');
    h.projectFiles.push(first, second, unrelated);
    h.cancel();
    assert.equal(await h.navigation.find(h.document, ['$КаталогПроекта$\\Файлы\\Fixtures\\report.mxl']), undefined);
    assert.deepEqual(Array.from(h.picked(), row => row.uri.fsPath).sort(), [first.fsPath, second.fsPath].sort());
    assert.deepEqual(h.opened, []);
    h.projectFiles.splice(1, 1);
    h.invalidate();
    assert.equal((await h.navigation.find(h.document, ['$КаталогПроекта$\\Файлы\\Fixtures\\report.mxl']))?.fsPath, first.fsPath);
    assert.deepEqual(h.searchPatterns, ['**/{files,Файлы}/Fixtures/report.mxl', '**/{files,Файлы}/Fixtures/report.mxl']);
});

test('project file links prefer the current scenario, then the specific call, then project attachments', async t => {
    const h = await fixture(t);
    const first = await h.create('First/files/common.mxl');
    const second = await h.create('Second/files/common.mxl');
    const project = await h.create('Other/files/common.mxl');
    h.called.set('And use first scenario', await h.create('First/meta.yaml'));
    h.called.set('And use second scenario', await h.create('Second/meta.yaml'));
    h.projectFiles.push(project);
    const value = '$КаталогПроекта$\\Файлы\\common.mxl';
    h.text(['And use first scenario', "    Path = '" + value + "'", 'And use second scenario', '    Path =',
        "        | '" + value + "' |"].join('\n'));
    const navigation = h.register();
    const links = await navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.deepEqual(Array.from(links, (link: any) => link.range.start.line), [1, 4]);
    const open = async (index: number) => {
        const args = JSON.parse(decodeURIComponent(new URL(links[index].target.toString()).search.slice(1)));
        await h.commands.get('kotTestToolkit.openFile')!(args[0]);
    };
    const local = await h.create('Scenario/files/common.mxl');
    await open(0);
    await fs.unlink(local.fsPath);
    await open(0);
    await open(1);
    assert.deepEqual(h.opened, [local.fsPath, first.fsPath, second.fsPath]);
    assert.deepEqual(h.searchPatterns, []);
    await fs.unlink(first.fsPath);
    await open(0);
    assert.equal(h.opened.at(-1), project.fsPath);
    assert.deepEqual(h.searchPatterns, ['**/{files,Файлы}/common.mxl']);
});

test('the Vanessa project prefix only accepts relative local file paths', () => {
    const source = ["And I open '$КаталогПроекта$\\..\\outside.xml'",
        "And I open '$КаталогПроекта$\\.. \\outside.xml'",
        "And I open '$КаталогПроекта$\\C:\\outside.xml'",
        "And I open '$КаталогПроекта$\\$Filename$.xml'"].join('\n');
    assert.deepEqual(references.collectScenarioFileReferences(source, false), []);
});

test('automatic links reuse a ready Library snapshot and explicit opening retains global lookup', async t => {
    const h = await fixture(t);
    const linked = await h.create('Library/files/data.json');
    h.items.push({ displayText: 'Imported scenario', attachmentPaths: ['data.json'], root: path.dirname(linked.fsPath) });
    h.cache();
    h.text('And I open "data.json"');
    assert.equal((await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false })).length, 1);
    assert.equal(h.scans(), 0);
    assert.equal(h.snapshotLoads(), 0);
    h.projectFiles.push(linked);
    assert.equal((await h.navigation.find(h.document, ['data.json']))?.fsPath, linked.fsPath);
    assert.ok(h.scans() > 0);
    assert.equal(h.snapshotLoads(), 1);
});

test('ordinary quoted step arguments do not trigger project-wide discovery', async t => {
    const h = await fixture(t);
    h.text('And I select "Company" in "List"\nAnd I click "Save"');
    const links = await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false });
    assert.equal(links.length, 0);
    assert.equal(h.scans(), 0);
    assert.equal(h.snapshotLoads(), 0);
});

test('branch invalidation refreshes local and project file caches even when the scenario text is unchanged', async t => {
    const h = await fixture(t);
    const oldFile = await h.create('Scenario/files/document.mxl');
    h.projectFiles.push(oldFile);
    const version = h.document.version;
    assert.equal((await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false })).length, 1);
    assert.equal((await h.navigation.find(h.document, ['document']))?.fsPath, oldFile.fsPath);
    const scans = h.scans();
    const reads = h.directoryReads();
    await fs.unlink(oldFile.fsPath);
    const newFile = await h.create('Scenario/files/document.csv');
    h.projectFiles.splice(0, h.projectFiles.length, newFile);
    h.branchChanged();
    assert.equal(h.document.version, version);
    assert.equal((await h.navigation.provideDocumentLinks(h.document, { isCancellationRequested: false })).length, 1);
    assert.ok(h.directoryReads() > reads);
    assert.equal(h.scans(), scans, 'Branch invalidation does not turn automatic links into a global search');
    assert.equal((await h.navigation.find(h.document, ['document']))?.fsPath, newFile.fsPath);
    assert.ok(h.scans() > scans);
});

test('Library attachments outside the workspace resolve through its service; explicit paths never select a different directory', async t => {
    const h = await fixture(t); const linked = await h.create('Library/files/data.json');
    h.items.push({ displayText: 'Imported scenario', template: 'Imported scenario', attachmentPaths: ['data.json'], root: path.dirname(linked.fsPath) });
    h.text('And I open "data.json"'); h.active.selection.active.character = 16;
    assert.equal((await h.navigation.fromEditor())?.fsPath, linked.fsPath);
    h.projectFiles.push(linked); h.text('And I open "Missing/data.json"');
    assert.equal(await h.navigation.fromEditor(), undefined);
    const token = { isCancellationRequested: true };
    assert.equal((await h.navigation.provideDocumentLinks(h.document, token)).length, 0);
    await fs.unlink(linked.fsPath); h.text('And I open "data.json"'); assert.equal(await h.navigation.fromEditor(), undefined);
});
