import assert from 'node:assert/strict';
import * as path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseExportScenarios } from '../src/exportScenarioParser';
import { createProjectDefinitionView, normalizeProjectDefinitionTemplate, type ProjectDefinition } from '../src/projectDefinition';
import { collectLibraryRequirements, findUnavailableLibraries } from '../src/projectLibraryRequirements';

test('library preflight accepts a parent catalog and leaves cancellation to the native modal', async () => {
    const root = path.resolve('tools/vanessa/features/Libraries');
    const file = pathToFileURL(path.join(root, 'Drive/TechnicalSteps.feature')).href;
    const prompts: unknown[][] = [];
    const vscode = { Uri: { parse: (uri: string) => uri }, l10n: { t: (text: string) => text },
        window: { showWarningMessage: async (...args: unknown[]) => { prompts.push(args); return undefined; } } };
    const ts = require('typescript') as typeof import('typescript');
    const module = { exports: {} as typeof import('../src/projectLibraryPreflight') };
    const script = ts.transpileModule(fs.readFileSync('src/projectLibraryPreflight.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    vm.runInNewContext(script.outputText, { module, exports: module.exports,
        require: (name: string) => name === 'vscode' ? vscode : name === './projectLibraryRequirements'
            ? { findUnavailableLibraries, collectLibraryRequirements: async () => [{ kind: 'exportScenario', definitionLocation: { uri: file } }] } : {} });
    const check = module.exports.createProjectLibraryPreflight({ ensureReady: async () => ({}) } as any);
    const sources = [{ uri: 'file:///main.feature', text: '' }];
    assert.equal(await check(sources, [root]), true);
    assert.equal(prompts.length, 0);
    assert.equal(await check(sources, []), false);
    assert.equal(prompts.length, 1);
    assert.equal((prompts[0][1] as { modal: boolean }).modal, true);
    assert.deepEqual(prompts[0].slice(2), ['Continue anyway']);
});

test('preflight follows the selected scenario and its exported dependencies', async () => {
    const root = path.resolve('sample-project');
    const exportsFolder = path.join(root, 'exports');
    const exportUri = pathToFileURL(path.join(exportsFolder, 'helpers.feature')).href;
    const featureUri = pathToFileURL(path.join(root, 'tests.feature')).href;
    const exported = [
        '# language: en', '@ExportScenarios', 'Feature: Helpers',
        'Scenario: Authorize', '  Given Ready custom step',
        'Scenario: Another scenario', '  Given Uncompiled custom step'
    ].join('\n');
    const makeStep = (template: string, status: 'ready' | 'uncompiled'): ProjectDefinition => ({
        id: template, kind: 'userStep', template, normalizedTemplate: normalizeProjectDefinitionTemplate(template),
        parameters: [], sourceLabel: 'Custom steps', userStepLibrary: {
            status, sourceDirectory: path.join(root, 'BSL'), targetEpfPath: path.join(root, 'plugins', 'Steps.epf')
        }
    });
    const view = createProjectDefinitionView('test', [
        ...parseExportScenarios(exported, { sourceUri: exportUri, workspaceFolderUri: pathToFileURL(root).href,
            profileId: 'test', libraryRootUri: pathToFileURL(exportsFolder).href, sourceLabel: 'Helpers', defaultLanguage: 'en' }).definitions,
        makeStep('Ready custom step', 'ready'), makeStep('Uncompiled custom step', 'uncompiled')
    ]);
    const text = 'Feature: Test\nScenario: Selected\n  Given Authorize\nScenario: Unselected\n  Given Uncompiled custom step\n';
    const read = async (uri: string) => { assert.equal(uri, exportUri); return exported; };
    const selected = await collectLibraryRequirements([{ text, uri: featureUri, selectedLines: [3] }], view, read);
    assert.deepEqual(selected.map(item => item.template), ['Authorize', 'Ready custom step']);
    assert.deepEqual(findUnavailableLibraries(selected, []), { folders: [exportsFolder, path.join(root, 'plugins')], binaries: [] });
    assert.deepEqual(findUnavailableLibraries(selected, [root]), { folders: [], binaries: [] });
    const full = await collectLibraryRequirements([{ text, uri: featureUri }], view, read);
    assert.deepEqual(findUnavailableLibraries(full, [root]), { folders: [], binaries: ['Uncompiled custom step'] });
    const mixed = ['Feature: Demo', 'Background:', '  Given Uncompiled custom step', 'Scenario: Main',
        '  Given Uncompiled custom step', '  * group', '    Given Authorize', '  Given Authorize',
        'Scenario: Unrelated', '  Given Uncompiled custom step'].join('\n');
    for (const mode of ['oneStep', 'runFromLine'] as const) {
        const uses: number[] = [];
        const result = await collectLibraryRequirements([{ text: mixed, uri: featureUri, mode, lineNumber: 6 }], view, read,
            (_definition, line) => uses.push(line));
        assert.deepEqual(result.map(item => item.template), ['Authorize', 'Ready custom step']);
        assert.deepEqual(uses, mode === 'oneStep' ? [7, 7] : [7, 7, 8, 8]);
    }
    const scenario = await collectLibraryRequirements([{ text: mixed, uri: featureUri, selectedLines: [7, 8] }], view, read);
    assert.deepEqual(scenario.map(item => item.template), ['Uncompiled custom step', 'Authorize', 'Ready custom step']);
    const fragment = await collectLibraryRequirements([{ text: 'And Authorize\nAnd Uncompiled custom step',
        uri: 'file:///scen.feature', mode: 'oneStep', lineNumber: 1 }], view, read);
    assert.deepEqual(fragment.map(item => item.template), ['Authorize', 'Ready custom step']);
});
