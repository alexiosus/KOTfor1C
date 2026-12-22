import assert from 'node:assert/strict';
import test from 'node:test';
import type * as vscode from 'vscode';
import { createProjectDefinitionView, normalizeProjectDefinitionTemplate, type ProjectDefinition } from '../src/projectDefinition';
import { dirtyScenarioSources, findParameterCallers, parameterBindingEdits } from '../src/scenarioParameterRename';
import { ScenarioRelationshipIndex } from '../src/scenarioRelationshipIndex';
import { buildScenarioCatalog } from '../src/scenarioCatalog';

const template = 'I create requsition order';
const source = 'file:///project/Purchase/meta.yaml';
const point = { line: 0, character: 0 };
const definition: ProjectDefinition = { id: source, kind: 'nestedScenario', template,
    normalizedTemplate: normalizeProjectDefinitionTemplate(template), parameters: [], sourceLabel: 'Purchase',
    definitionLocation: { uri: source, range: { start: point, end: point } } };
const view = createProjectDefinitionView('test', [definition]);
const call = 'And ' + template;

test('updates only named bindings of the selected nested scenario, counts calls, preserves values and aliases', () => {
    const text = [call, "    Department  = 'Main department'", '    Other = [Department]', 'And another scenario',
        '    Department = "other"', call, '    // Department = skipped', '    Rows =', '    | [Department] |',
        '    department =', '    | "Department" |', '    Return Department as Department', 'И ' + template, '    Возврат Department как Другое',
        '"""', call, '    Department = text', '"""'].join('\r\n');
    const result = parameterBindingEdits(text, true, view, source, 'Department', 'Department1');
    assert.equal(result.calls, 3);
    assert.equal(result.conflicts, 0);
    const updated = result.edits.reduce((s, change) => s.slice(0, change.range.start) + change.text + s.slice(change.range.end), text);
    assert.equal(updated, text.replace('Department  =', 'Department1  =').replace('department =', 'Department1 =')
        .replace('Return Department as', 'Return Department1 as').replace('Возврат Department как', 'Возврат Department1 как'));
});

test('ambiguous definitions, stale calls and duplicate new arguments cannot be bulk rewritten', () => {
    const ambiguous = createProjectDefinitionView('ambiguous', [definition, { ...definition, id: 'other' }]);
    const text = call + '\n    Department = "x"';
    for (const result of [
        parameterBindingEdits(text, true, ambiguous, source, 'Department', 'Department1'),
        parameterBindingEdits(text, true, view, 'other', 'Department', 'Department1'),
        parameterBindingEdits(text + '\n    DEPARTMENT1 = "x"', true, view, source, 'Department', 'Department1')
    ]) {
        assert.equal(result.conflicts, 1);
        assert.equal(result.edits.length, 0);
    }
});

function uri(file: string): vscode.Uri {
    return { scheme: 'file', path: file, fsPath: file, toString: () => 'file://' + file,
        with: (change: { path: string }) => uri(change.path) } as vscode.Uri;
}

test('only direct callers and unsaved SPPR scripts are read, with one edit per binding', async () => {
    const scenario = (name: string, file: string, ...nestedScenarioNames: string[]) =>
        ({ name, relativePath: file, yamlFileUri: uri('/project/' + file), nestedScenarioNames });
    const target = scenario(template, 'Purchase/meta.yaml');
    const catalog = buildScenarioCatalog([
        target, scenario('Parent', 'parent/meta.yaml', template), scenario('Grandparent', 'grand/scen.yaml', 'Parent'),
        scenario('Stale', 'stale/scen.yaml', template), scenario('Draft', 'draft/scen.yaml'),
        ...Array.from({ length: 1000 }, (_, i) => scenario('Other' + i, i + '/meta.yaml'))
    ]);
    const index = ScenarioRelationshipIndex.fromCatalog(catalog);
    const direct = index.getDirectCallers(source).map(scenario => scenario.yamlFileUri);
    const doc = (file: string, text = '', isDirty = true) =>
        ({ uri: uri(file), version: 3, isDirty, getText: () => text } as vscode.TextDocument);
    const parent = doc('/project/parent/scen.feature', call + '\n    Department = "x"\n' + call + '\n    Other = "no"');
    const draft = doc('/project/draft/scen.yaml', 'ТекстСценария: |\n    ' + call + '\n        Department = [X]\n    ' + call + '\n        Department = "z"\n');
    const stale = doc('/project/stale/scen.yaml', 'ТекстСценария: |\n    And Other\n        Department = "other"');
    const dirty = dirtyScenarioSources([parent, draft, stale, doc('/project/generated.feature'), doc('/elsewhere/scen.feature'),
        doc('/project/grand/scen.yaml', '', false), doc('/project/unrelated/meta.yaml')], catalog, '/project');
    const opened: string[] = [];
    const plan = await findParameterCallers(target.yamlFileUri, 'Department', 'Department1', view, direct, dirty, async file => {
        opened.push(file.fsPath);
        if (file.fsPath === '/project/parent/meta.yaml') { return parent; }
        return file.fsPath === draft.uri.fsPath ? draft : stale;
    });
    assert.deepEqual(opened.sort(), ['/project/draft/scen.yaml', '/project/parent/meta.yaml', '/project/stale/scen.yaml']);
    assert.equal(plan.calls, 3);
    assert.deepEqual(plan.callers.map(caller => caller.edits.length), [1, 2]);
    assert.equal(plan.conflicts, 0);
});

test('no callers requires no file reads', async () => {
    const plan = await findParameterCallers(uri('/project/Purchase/meta.yaml'), 'Department', 'Department1', view,
        [], [], async () => assert.fail('unexpected document read'));
    assert.deepEqual(plan, { calls: 0, conflicts: 0, callers: [] });
});
