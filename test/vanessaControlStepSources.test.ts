import assert from 'node:assert/strict';
import test from 'node:test';
import { parseExportScenarios } from '../src/exportScenarioParser';
import { createProjectDefinitionView } from '../src/projectDefinition';
import { prepareVanessaResultSources } from '../src/vanessaControlStepSources';
import { mapVanessaStepResults, observedExportCall } from '../src/vanessaControlStepResults';

const uri = 'file:///KOT/library.feature';
const exports_ = (body: string) => '# language: en\n@ExportScenarios\nFeature: Library\n' + body;
const view = (text: string) => createProjectDefinitionView('exports', parseExportScenarios(text, {
    sourceUri: uri, workspaceFolderUri: 'file:///KOT', profileId: '', libraryRootUri: 'file:///KOT', sourceLabel: 'Library', defaultLanguage: 'en'
}).definitions);
const feature = (steps: string) => '# language: en\nFeature: Test\nScenario: Test\n' + steps;

test('saved export arguments map native child results back to the call and invalidate after a library edit', async () => {
    let saved = exports_('Scenario: I remember workshop message "Message"\n  And I save "Message" in "WorkshopMessage" variable\n');
    const source = feature('  And I remember workshop message "Native source is ready"\n');
    let reads = 0;
    const result = await prepareVanessaResultSources(source, view(saved), async () => { reads++; return saved; });
    assert.deepEqual(result?.steps, [{ lineNumber: 4, text: 'And I save "Native source is ready" in "WorkshopMessage" variable', origin: { uri, lineNumber: 5 } }]);
    assert.equal(reads, 1);
    assert.equal(await result?.isCurrent(), true);
    saved = saved.replace('WorkshopMessage', 'OtherVariable');
    assert.equal(await result?.isCurrent(), false);
});

test('ordinary compiled steps do not consume the export expansion budget', async () => {
    const saved = exports_('Scenario: remember "Message"\n  And save "Message"\n');
    const source = feature('  And remember "A"\n' + '  And ordinary\n'.repeat(10_001) + '  And remember "B"\n');
    const result = await prepareVanessaResultSources(source, view(saved), async () => saved);
    assert.deepEqual(result?.steps.filter(step => step.origin).map(step => step.lineNumber), [4, 10_006]);
});

test('identical calls require a direct predecessor or a contiguous export visit, never a conditional or a poll alone', async () => {
    const saved = exports_('Scenario: remember "Message"\n  And save "Message"\n  And verify "Message"\n');
    const source = feature('  And start\n  And remember "A"\n  And remember "A"\n  If enabled Then\n    And remember "A"\n  EndIf\n');
    const { steps } = (await prepareVanessaResultSources(source, view(saved), async () => saved))!;
    const row = { name: 'And save "A"' };
    assert.equal(observedExportCall(steps, 1, 5, row)?.lineNumber, undefined);
    assert.equal(observedExportCall(steps, 1, 5, row, undefined, 7)?.lineNumber, undefined);
    assert.equal(observedExportCall(steps, 5, 5, row, undefined, 4)?.lineNumber, undefined);
    const first = observedExportCall(steps, 1, 5, row, undefined, 4);
    assert.equal(first?.lineNumber, 5);
    assert.equal(first?.lastChild, false);
    const last = observedExportCall(steps, 1, 6, { name: 'And verify "A"' }, first?.child);
    assert.equal(last?.lastChild, true);
    assert.equal(observedExportCall(steps, 1, 5, row, last?.child)?.lineNumber, 6);
});

test('nested exports aggregate every child and preserve repeated call occurrences', async () => {
    const saved = exports_('Scenario: remember "Message"\n  And store "Message"\n  And verify "Message"\n' +
        'Scenario: store "Value"\n  And save "Value"\n');
    const source = feature('  And remember "A"\n  And remember "A"\n');
    const result = await prepareVanessaResultSources(source, view(saved), async () => saved);
    assert.deepEqual(result?.steps, [
        { lineNumber: 4, text: 'And save "A"', origin: { uri, lineNumber: 8 } }, { lineNumber: 4, text: 'And verify "A"', origin: { uri, lineNumber: 6 } },
        { lineNumber: 5, text: 'And save "A"', origin: { uri, lineNumber: 8 } }, { lineNumber: 5, text: 'And verify "A"', origin: { uri, lineNumber: 6 } }
    ]);
    const reply = { content: [{ type: 'text', text: '# Результаты тестов\n\n## Шаги (4)\n' +
        ['And save "A"', 'And verify "A"', 'And save "A"', 'And verify "A"'].map((step, index) => `${index + 1}. ${step} → **Success**`).join('\n') }] };
    assert.deepEqual(mapVanessaStepResults(reply, source, 1, undefined, result?.steps), [
        { lineNumber: 4, status: 'passed' }, { lineNumber: 5, status: 'passed' }
    ]);
});

test('docstring contents are not executable export steps', async () => {
    const saved = exports_('Scenario: remember "Message"\n  And save "Message"\n    """\n    And imaginary step\n    """\n');
    const result = await prepareVanessaResultSources(feature('  And remember "A"\n'), view(saved), async () => saved);
    assert.deepEqual(result?.steps, [{ lineNumber: 4, text: 'And save "A"', origin: { uri, lineNumber: 5 } }]);
});

test('JSON result line numbers belong to the library, while run start and repeated calls belong to the caller', async () => {
    const saved = exports_('Scenario: remember "Message"\n  And save "Message"\n  And verify "Message"\n');
    const source = feature('\n\n  And remember "A"\n  And remember "A"\n');
    const result = await prepareVanessaResultSources(source, view(saved), async () => saved);
    const file = 'C:\\Tests\\draft.feature';
    const first = { lineNumber: 5, name: 'And save "A"', status: 'success' };
    const last = { lineNumber: 6, name: 'And verify "A"', status: 'success' };
    const map = (rows: object[], start = 7, complete = true) => mapVanessaStepResults({ content: [{ type: 'text',
        text: JSON.stringify({ schemaVersion: '1.1', ok: true, runId: 'own', isRunning: false, isComplete: complete,
            featurePath: file, steps: rows }) }] }, source, start, 'Test', result?.steps, file, 'own');
    assert.deepEqual(map([first, last]), [{ lineNumber: 7, status: 'passed' }]);
    assert.deepEqual(map([first], 7, false), []);
    assert.deepEqual(map([last]), []);
    assert.deepEqual(map([first, { ...last, lineNumber: 8 }]), []);
    assert.deepEqual(map([first, { ...last, stepFile: 'C:\\Other.feature' }]), []);
    assert.deepEqual(map([first, { ...last, name: 'And verify "Other"' }]), []);
    assert.deepEqual(map([{ ...first, status: 'failed' }]), [{ lineNumber: 7, status: 'failed' }]);
    assert.deepEqual(map([first, last], 6), []);
    assert.deepEqual(map([first, last, first, last], 6), [{ lineNumber: 6, status: 'passed' }, { lineNumber: 7, status: 'passed' }]);
});

test('cyclic, dynamic, stale or ambiguous export bodies cannot prove a passed call', async () => {
    for (const body of [
        'Scenario: remember "Message"\n  And remember "Message"\n',
        'Scenario: remember "Message"\n  If "condition" Then\n    And save "Message"\n  EndIf\n',
        'Scenario: remember "Message"\n  And save "Message"\nScenario: remember "Message"\n  And other\n'
    ]) {
        const saved = exports_(body);
        assert.equal(await prepareVanessaResultSources(feature('  And remember "A"\n'), view(saved), async () => saved), undefined);
    }
    const saved = exports_('Scenario: remember "Message"\n  And save "Message"\n');
    assert.equal(await prepareVanessaResultSources(feature('  And remember "A"\n'), view(saved), async () => saved.replace('Scenario: remember', 'Scenario: renamed')), undefined);
});
