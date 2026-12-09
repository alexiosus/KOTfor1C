import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as properties from '../src/featurePropertiesModel';
import * as protocol from '../src/vanessaControlProtocol';

const ts = require(path.join(process.cwd(), 'node_modules/typescript')) as typeof import('typescript');
const compiled = ts.transpileModule(fs.readFileSync('src/testManagerFeatureActions.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function harness() {
    const uri = { scheme: 'file', fsPath: 'C:/generated.feature', toString: () => 'file:///C:/generated.feature' };
    let text = 'Feature: Generated\nScenario: Duplicate\n  Given a step\n  """\n  Scenario: Text only\n  """\nScenario Outline: Duplicate\n  Given <a>\n  Examples:\n    | a |\n    | 1 |\n';
    let confirmed = false; let dirty = false;
    const calls: unknown[][] = []; const deleted: unknown[] = [];
    const module = { exports: {} };
    const vscode = { l10n: { t: (value: string) => value }, window: {
        showWarningMessage: async (_title: string, _options: unknown, button: string) => confirmed ? button : undefined
    }, workspace: {
        get textDocuments() { return [{ uri: { ...uri, fsPath: uri.fsPath.toLowerCase(), toString: () => uri.toString().toLowerCase() }, isDirty: dirty }]; },
        openTextDocument: async () => ({ version: 1, getText: () => text }),
        fs: { delete: async (target: unknown, options: unknown) => { deleted.push([target, options]); } }
    }, commands: { executeCommand: async (...args: unknown[]) => { calls.push(args); } } };
    const dependencies: Record<string, unknown> = { vscode, './kotInteraction': { kotWindow: (window: unknown) => window }, './featurePropertiesModel': properties,
        './vanessaControlProtocol': protocol,
        'node:fs/promises': { lstat: async () => ({ isFile: () => true, ino: 1, size: text.length, mtimeMs: 1 }) } };
    vm.runInNewContext(compiled, { exports: module.exports, require: (id: string) => dependencies[id] ?? require(id) });
    return { uri, api: module.exports as typeof import('../src/testManagerFeatureActions'), calls, deleted,
        changeText: () => { text = 'Feature: New\nScenario: Replacement\n'; },
        setConfirm: () => { confirmed = true; }, setDirty: (value: boolean) => { dirty = value; } };
}

test('test manager uses exact feature and line revisions for duplicate scenario titles', async () => {
    const h = harness(); const current = () => true;
    const result = await h.api.runTestManagerFeatureAction(h.uri as any, { action: 'listFeatureScenarios' }, current);
    assert.ok(result && 'scenarios' in result);
    assert.deepEqual(result.scenarios.map(row => [row.title, row.line]), [['Duplicate', 1], ['Duplicate', 6]]);
    const request = { action: 'runFeatureScenario', line: 6, featureRevision: result.revision } as const;
    await h.api.runTestManagerFeatureAction(h.uri as any, request, current);
    assert.equal(h.calls[0][0], 'kotTestToolkit.vanessaControl.runScenario');
    assert.equal((h.calls[0][2] as { line: number }).line, 6);
    const other = { ...h.uri, toString: () => 'file:///C:/other.feature' };
    await assert.rejects(h.api.runTestManagerFeatureAction(other as any, request, current), /feature changed/iu);
    h.changeText(); await assert.rejects(h.api.runTestManagerFeatureAction(h.uri as any, request, current), /feature changed/iu);
    assert.equal(h.calls.length, 1);
});

test('test manager moves the confirmed feature into the trash only when the binding is current and saved', async () => {
    const h = harness(); const request = { action: 'deleteFeature' } as const;
    await h.api.runTestManagerFeatureAction(h.uri as any, request, () => true);
    assert.equal(h.deleted.length, 0);
    h.setConfirm(); h.setDirty(true);
    await assert.rejects(h.api.runTestManagerFeatureAction(h.uri as any, request, () => true), /feature changed/iu);
    h.setDirty(false);
    let checks = 0;
    await assert.rejects(h.api.runTestManagerFeatureAction(h.uri as any, request, () => ++checks < 2), /feature changed/iu);
    await h.api.runTestManagerFeatureAction(h.uri as any, request, () => true);
    assert.deepEqual(JSON.parse(JSON.stringify(h.deleted[0]?.[1])), { useTrash: true });
});
