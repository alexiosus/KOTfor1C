import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseExportScenarios } from '../src/exportScenarioParser';
import { createProjectDefinitionView, normalizeProjectDefinitionTemplate, type ProjectDefinition } from '../src/projectDefinition';
import { collectLibraryRequirements, findUnavailableLibraries } from '../src/projectLibraryRequirements';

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
});
