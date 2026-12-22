import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as lease from '../src/vanessaControlLease';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { findUnavailableLibraries } from '../src/projectLibraryRequirements';
import * as catalogs from '../src/vanessaLibraryCatalogs';
import { appendLibraryPaths, libraryKey, librarySnapshot, parseLibraryPaths } from '../src/vanessaLibraryCatalogs';
import type { VanessaRuntimeSettings, VanessaSettingsReply } from '../src/vanessaControlSettings';

test('1C library value lists retain commas inside paths, UNC paths and duplicate entries', () => {
    const paths = ['c:\\one, two', 'c:\\one, two', '\\\\server\\shared library'];
    assert.deepEqual(parseLibraryPaths('[' + paths.join(', ') + ']'), paths);
    assert.deepEqual(parseLibraryPaths(JSON.stringify(paths)), paths);
    assert.deepEqual(parseLibraryPaths('[]'), []);
    for (const invalid of ['not a list', '[relative]', '["relative"]', '[123]', '[{ "value": "/a" }]']) {
        assert.equal(parseLibraryPaths(invalid), undefined);
    }
});

const root = path.resolve('existing');
const addition = path.resolve('new');
function response(paths: string[], revision = 7): VanessaSettingsReply {
    return { ok: true, revision, changed: [], ignored: [], applied: [], errors: [], warnings: [], out_of_scope: [],
        item: { key: libraryKey, current: '[' + paths.join(', ') + ']', synonym: '', path: libraryKey, settable: false, apply_supported: true } };
}

test('live F11 checks honor cancellation, scope skipped paths to a session revision and invalidate on reconnect', async () => {
    let answer: string | undefined;
    let reconnect = false;
    let revision = 1;
    let policy = 'ask';
    let roots: string[] = [];
    let refresh = 0;
    const prompts: string[][] = [];
    const sub = () => ({ dispose() {} });
    const supported = { supported: true };
    const snapshot = { status: 'ready', generation: 1,
        capabilities: { settingsRead: supported, settingsWrite: supported, settingsPreserveCi: supported } };
    const session = { snapshot, onDidChange: sub, readLibraryCatalogs: async () => response(roots, revision),
        withSettingsControl: () => assert.fail('unexpected write'), refreshLibrarySteps: async () => { refresh++; } };
    const vscode = { Uri: { parse: (uri: string) => ({ fsPath: uri }) }, l10n: { t: (text: string) => text },
        workspace: { getWorkspaceFolder: () => undefined, getConfiguration: () => ({ get: () => policy }),
            onDidChangeTextDocument: sub, onDidChangeConfiguration: sub },
        commands: { registerCommand: sub }, languages: { createDiagnosticCollection: sub, registerCodeActionsProvider: sub },
        window: { onDidChangeVisibleTextEditors: sub, showWarningMessage: async (_title: string, _opts: unknown, ...choices: string[]) => {
            prompts.push(choices);
            if (reconnect) { snapshot.generation++; }
            return answer;
        } } };
    const ts = require('typescript') as typeof import('typescript');
    const module = { exports: {} as typeof import('../src/liveProjectLibraries') };
    const script = ts.transpileModule(fs.readFileSync('src/liveProjectLibraries.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    const mocks: Record<string, unknown> = {
        './vanessaControlLease': lease,
        vscode, './kotInteraction': { kotWindow: () => vscode.window }, './vanessaLibraryCatalogs': catalogs,
        './projectLibraryRequirements': { findUnavailableLibraries, collectLibraryRequirements: async () =>
            [{ kind: 'exportScenario', template: 'Export', definitionLocation: { uri: pathToFileURL(path.join(root, 'Export.feature')).href } }] }
    };
    vm.runInNewContext(script.outputText, { module, exports: module.exports, setTimeout: sub, setInterval: sub, clearTimeout() {}, clearInterval() {},
        require: (name: string) => mocks[name] ?? {} });
    const live = new module.exports.LiveProjectLibraries({ ensureReady: async () => ({}), onDidChangeView: sub } as any, session as any);
    const check = (mode: 'oneStep' | 'runFromLine' = 'oneStep') =>
        live.check({ mode, lineNumber: 4, uri: 'file:///main.feature', text: '' }, () => true);
    assert.equal(await check(), false);
    assert.deepEqual(prompts[0], ['Add and continue', 'Continue without adding']);
    answer = 'Continue without adding';
    assert.equal(await check(), true);
    assert.equal(await check(), true);
    assert.equal(prompts.length, 2);
    assert.equal(await check('runFromLine'), true);
    assert.equal(prompts.length, 3);
    revision++;
    policy = 'warn';
    assert.equal(await check(), true);
    assert.deepEqual(prompts[3], ['Continue without adding']);
    snapshot.generation++;
    reconnect = true;
    policy = 'ask';
    answer = 'Add and continue';
    assert.equal(await check(), false);
    assert.equal(refresh, 0);
    roots = [root];
    assert.equal(await check(), true);
    assert.equal(await check(), true);
    assert.equal(refresh, 1);
    live.dispose();
});

test('session-only append uses dry run, preserves CI settings and reads back the complete list', async () => {
    const original = response([root, root]);
    const baseline = librarySnapshot(original, true)!;
    assert.equal(baseline.method, 'apply');
    assert.equal(librarySnapshot(original, false)?.method, undefined);
    for (const failure of ['revision', 'paths', 'reset', 'ignored', 'other', 'readback', 'none']) {
        let writes = 0;
        const settings = {
            get: async (key: string) => {
                assert.equal(key, libraryKey);
                return writes === 2 ? response(failure === 'readback' ? [addition] : [root, root, addition], 8)
                    : failure === 'revision' ? response([root, root], 8) : failure === 'paths' ? response([]) : original;
            },
            apply: async (parameters: string, base: string, revision: number, dryRun: boolean, ci: boolean) => {
                assert.deepEqual(JSON.parse(parameters), { [libraryKey]: [root, root, addition] });
                assert.equal(base, root);
                assert.equal(revision, 7);
                assert.equal(dryRun, writes++ === 0);
                assert.equal(ci, true);
                return { ...original, dry_run: dryRun, changed: [libraryKey], applied: dryRun ? [] : [libraryKey],
                    reset_keys: failure === 'reset' ? ['CI'] : [], ignored: failure === 'ignored' ? [libraryKey] : [],
                    would_apply: failure === 'other' ? ['other'] : [libraryKey] };
            }
        } as VanessaRuntimeSettings;
        const after = await appendLibraryPaths(settings, baseline, [addition], root);
        assert.equal(writes, ['revision', 'paths'].includes(failure) ? 0 : ['readback', 'none'].includes(failure) ? 2 : 1);
        assert.deepEqual(after?.roots, failure === 'none' ? [root, root, addition] : undefined);
    }
});
