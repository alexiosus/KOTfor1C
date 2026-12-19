import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectDefinitionView, normalizeProjectDefinitionTemplate, type ProjectDefinition } from '../src/projectDefinition';
import { prepareVanessaScenarioTrial, prepareVanessaYamlTrial, VanessaYamlTrialControl } from '../src/vanessaControlYamlTrial';
import type { VanessaFeatureDocument } from '../src/vanessaControlFeature';

const definitions = (kind: ProjectDefinition['kind'] = 'builtInStep', template = 'And Delay "%1 seconds"') => createProjectDefinitionView('trial', [{
    id: 'delay', kind, template, normalizedTemplate: normalizeProjectDefinitionTemplate(template), language: 'en',
    sourceLabel: 'Vanessa fixture', parameters: template.includes('%1') ? [{ name: 'seconds', index: 0, source: 'quoted' }] : []
}]);
const source = (body: string, line = 3): VanessaFeatureDocument => ({ uri: 'file:///KOT/scen.yaml', filePath: '/KOT/scen.yaml',
    text: `Имя: Safe\nТекстСценария: |\n    #language: en\n${body}\n`, line, dirty: false, version: 1 });

test('a plain YAML step becomes one exact runtime step without copying surrounding calls', () => {
    const value = source('    And Delay 1\n    And Delay 2');
    const trial = prepareVanessaYamlTrial(value, definitions());
    assert.equal(trial.featureText, '# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n    And Delay 1\n');
    assert.equal(trial.lineNumber, 4);
    assert.deepEqual(trial.sourceLines, [3]);
});

test('VA .52 preview retains source line numbers, normalizes conditional depth, and skips calls in either SPPR format', () => {
    const script = 'And Delay 0\nIf "Flag" variable is equal to "Yes" Then\nAnd Delay [Wait]\nAnd a nested call\n    Flag = "Yes"\nElse\nAnd Delay 2\nEndIf\nAnd Delay 3';
    const metadata = 'ПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: Wait\n        Значение: "1"\n';
    for (const native of [false, true]) {
        const doc = native ? { ...source(''), uri: 'file:///KOT/scen.feature', text: script, line: 2 }
            : { ...source(script.split('\n').map(line => '    ' + line).join('\n'), 5), text: source(script.split('\n').map(line => '    ' + line).join('\n'), 5).text + metadata };
        const trial = prepareVanessaScenarioTrial(doc, definitions(), 'en', native ? metadata : doc.text);
        const runtime = trial.featureText.split('\n');
        assert.equal(trial.lineNumber, native ? 6 : 7);
        assert.equal(trial.sourceLines[trial.lineNumber - trial.sourceMapStart!], doc.line);
        assert.equal(runtime[trial.lineNumber - 1], '\t\tAnd Delay 1');
        assert.match(trial.featureText, /\tIf .+ Then\n\t\tAnd Delay 1\n\n\n\tElse\n\t\tAnd Delay 2\n\n\tAnd Delay 3/u);
        assert.equal(trial.nextSourceLine, undefined);
        assert.equal(prepareVanessaScenarioTrial({ ...doc, line: doc.line + 4 }, definitions(), 'en', native ? metadata : doc.text).featureText, trial.featureText);
        assert.throws(() => prepareVanessaScenarioTrial({ ...doc, line: doc.line + 1 }, definitions(), 'en', metadata), /ordinary Vanessa step/u);
        assert.throws(() => prepareVanessaScenarioTrial(doc, definitions(), 'en', ''), /Parameter substitution/u);
    }
});

test('VA .52 preview keeps native indentation-only conditions intact', () => {
    const text = 'If "Flag" variable is equal to "Yes" Then\n\tAnd Delay 1\nElse\n\tAnd Delay 2\nAnd Delay 3';
    const source = { uri: 'file:///KOT/scen.feature', filePath: '/KOT/scen.feature', text, line: 1, version: 1, dirty: false };
    const trial = prepareVanessaScenarioTrial(source, definitions(), 'en');
    assert.equal(trial.lineNumber, 5);
    assert.match(trial.featureText, /\n\tIf .+ Then\n\t\tAnd Delay 1\n\tElse\n\t\tAnd Delay 2\n\tAnd Delay 3\n/u);
    const condition = prepareVanessaScenarioTrial({ ...source, line: 0 }, definitions(), 'en');
    assert.equal(condition.lineNumber, 4);
    assert.equal(condition.featureText, trial.featureText);
    assert.throws(() => prepareVanessaScenarioTrial({ ...source, line: 2 }, definitions(), 'en'), /ordinary Vanessa step/u);
});

test('an explicitly empty SPPR string default becomes an empty quoted step argument in a reusable preview', () => {
    const text = '#language: en\nAnd I save [FillByBaseDocument] in "FillByBaseDocument" variable\nAnd I save [FillByBaseDocument] in "Other" variable\n';
    const document = { ...source(''), uri: 'file:///KOT/scen.feature', text, line: 1 };
    const metadata = 'ПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: "FillByBaseDocument"\n        Значение: ""\n        ТипПараметра: "Строка"\n';
    const one = definitions('builtInStep', 'And I save "%1 Expression" in "%2 VariableName" variable').all[0];
    const view = createProjectDefinitionView('save-variable', [{ ...one, parameters: [
        { name: 'Expression', index: 0, source: 'quoted' }, { name: 'VariableName', index: 1, source: 'quoted' }
    ] }]);
    const trial = prepareVanessaScenarioTrial(document, view, 'en', metadata);
    assert.match(trial.featureText, /And I save "" in "FillByBaseDocument" variable\n\tAnd I save "" in "Other" variable/u);
    assert.equal(prepareVanessaScenarioTrial({ ...document, line: 2 }, view, 'en', metadata).featureText, trial.featureText);
});

test('a native SPPR fragment executes just the selected step and keeps its original payload line numbers', async () => {
    for (const payload of ['', '    | A | B |\n    | 1 | 2 |\n', '    """\n    literal text\n    """\n']) {
        const current = { ...source(''), uri: 'file:///KOT/scen.feature', filePath: '/KOT/scen.feature', line: 2,
            text: `#language: en\nAnd Delay 0\nAnd a payload\n${payload}And Delay 2\n`.replace(/\n/gu, '\r\n') };
        let executed = false;
        const control = new VanessaYamlTrialControl({ current: () => current, save: async () => true,
            readText: async () => current.text, getDefinitions: async () => definitions('builtInStep', 'And a payload'),
            materialize: async trial => {
                assert.equal(trial.source, current);
                assert.equal(trial.featureText, `# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n    And a payload\n${payload.split('\n').filter(Boolean).map(line => '    ' + line + '\n').join('')}`);
                assert.deepEqual(trial.sourceLines, payload ? payload.startsWith('    |') ? [2, 3, 4] : [2, 3, 4, 5] : [2]);
                return '/runtime/trial.feature';
            }, execute: async (_file, trial, guard) => { assert.equal(trial.lineNumber, 4); assert.equal(guard(), true); executed = true; } });
        await control.run(); assert.equal(executed, true);
    }
});

test('native SPPR trials keep language and compiler restrictions', () => {
    const native = (text: string, line = 1) => ({ ...source(''), uri: 'file:///KOT/scen.feature', filePath: '/KOT/scen.feature', text, line });
    assert.match(prepareVanessaYamlTrial(native('#language: ru\nИ Пауза 1'), definitions('builtInStep', 'И Пауза "%1 seconds"')).featureText, /^# language: ru\nФункционал:/u);
    for (const value of [native('#language: en\nAnd Delay [Wait]'), native('#language: en\nAnd Delay <Wait>'),
        native('#language: en\nIf "x" = "y" Then\n    And Delay 1\nEndIf', 2),
        native('#language: en\nAnd Delay "sub/file"'), native('#language: en\nAnd Delay 1', 0),
        native('#language: en\nAnd a payload\n    | A |', 2)]) {
        assert.throws(() => prepareVanessaYamlTrial(value, definitions()));
    }
});

test('decimal numeric arguments remain literal numbers rather than being mistaken for attachments', () => {
    assert.match(prepareVanessaYamlTrial(source('    And Delay 1.5'), definitions()).featureText, /And Delay 1\.5\n$/u);
});

test('dates with slashes stay literal in both step trial modes', () => {
    const step = definitions('builtInStep', 'And I input "%1 Text" text in the field named "%2 FieldName"').all[0];
    const view = createProjectDefinitionView('input-date', [{ ...step, parameters: [
        { name: 'Text', index: 0, source: 'quoted' }, { name: 'FieldName', index: 1, source: 'quoted' }
    ] }]);
    for (const value of [' 1/ 1/2025 12:11:11 AM', '12/31/2025']) {
        const text = `And I input "${value}" text in the field named "Date"`;
        const yaml = source(`    ${text}`);
        const native = { ...yaml, uri: 'file:///KOT/scen.feature', filePath: '/KOT/scen.feature', text, line: 0 };
        for (const doc of [yaml, native]) {
            assert.equal(prepareVanessaYamlTrial(doc, view).featureText.split('\n')[3], `    ${text}`);
            const preview = prepareVanessaScenarioTrial(doc, view, 'en');
            assert.equal(preview.featureText.split('\n')[preview.lineNumber - 1], `\t${text}`);
        }
    }
    const file = source('    And I input "1/1/2025/report.xlsx" text in the field named "Date"');
    assert.throws(() => prepareVanessaYamlTrial(file, view), /File and attachment/u);
});

test('a missing Vanessa catalog explains the prerequisite instead of misclassifying a known step', () => {
    const view = createProjectDefinitionView('unavailable', definitions('nestedScenario').all);
    assert.throws(() => prepareVanessaYamlTrial(source('    And Delay 1'), view), /Vanessa step catalog is unavailable/u);
});

test('table and docstring payloads retain exact text and source line offsets, including CRLF', () => {
    for (const payload of ['      | A | B |\n      | 1 | 2 |', '      """text/plain\n      literal text\n      """']) {
        const value = source(`    And a payload\n${payload}\n    And Delay 2`);
        const trial = prepareVanessaYamlTrial({ ...value, text: value.text.replace(/\n/gu, '\r\n') }, definitions('builtInStep', 'And a payload'));
        assert.equal(trial.featureText, `# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n    And a payload\n${payload}\n`);
        assert.deepEqual(trial.sourceLines, payload.startsWith('      |') ? [3, 4, 5] : [3, 4, 5, 6]);
    }
});

test('Gherkin indentation tabs inside the YAML scalar are normalized without changing tabs in argument values', () => {
    const value = source('    \tAnd a payload\n    \t\t| A\tB |');
    const trial = prepareVanessaYamlTrial(value, definitions('builtInStep', 'And a payload'));
    assert.equal(trial.featureText, '# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n    And a payload\n    \t| A\tB |\n');
    assert.deepEqual(trial.sourceLines, [3, 4]);
});

test('Russian YAML steps use Russian headers; mismatched and unsupported language tags are rejected', () => {
    const value = source('    И Пауза 1');
    const view = definitions('builtInStep', 'И Пауза "%1 seconds"');
    const russian = { ...value, text: value.text.replace('#language: en', '#language: ru') };
    assert.match(prepareVanessaYamlTrial(russian, view).featureText, /^# language: ru\nФункционал:/u);
    assert.throws(() => prepareVanessaYamlTrial(value, view), /language/u);
    assert.throws(() => prepareVanessaYamlTrial({ ...value, text: value.text.replace('#language: en', '#language: fr') }, view), /language/u);
});

test('a resolved local exported scenario is runnable in a YAML trial', () => {
    const position = { line: 3, character: 0 };
    const view = createProjectDefinitionView('with-export', [...definitions().all,
        { ...definitions('exportScenario', 'And Prepare client').all[0], id: 'export',
            definitionLocation: { uri: 'file:///KOT/lib/export.feature', range: { start: position, end: position } } }]);
    assert.match(prepareVanessaYamlTrial(source('    And Prepare client'), view).featureText, /And Prepare client/u);
});

test('nested, unbacked exported/user, unknown and ambiguous invocations require a compiler build', () => {
    const value = source('    And Delay 1');
    for (const kind of ['nestedScenario', 'exportScenario', 'userStep'] as const) {
        const view = createProjectDefinitionView('with-catalog', [...definitions(kind).all,
            { ...definitions('builtInStep', 'And another built-in step').all[0], id: 'other-built-in' }]);
        assert.throws(() => prepareVanessaYamlTrial(value, view), /ordinary Vanessa step/u);
    }
    assert.throws(() => prepareVanessaYamlTrial(source('    And Unknown step'), definitions()), /ordinary Vanessa step/u);
    const base = definitions().all[0];
    assert.throws(() => prepareVanessaYamlTrial(value, createProjectDefinitionView('ambiguous', [base, { ...base, id: 'other' }])), /ordinary Vanessa step/u);
});

test('compiler substitutions, outline values, file arguments and enclosing compiler blocks cannot be tried approximately', () => {
    for (const text of ['    And Delay [Wait]', '    And Delay <Wait>', '    And Delay "document.xlsx"', '    And Delay "sub/file"',
        '    If "x" = "y" Then\n        And Delay 1\n    EndIf']) {
        assert.throws(() => prepareVanessaYamlTrial(source(text, text.includes('If ') ? 4 : 3), definitions()));
    }
    assert.throws(() => prepareVanessaYamlTrial(source('    And a payload\n      | [Wait] |'), definitions('builtInStep', 'And a payload')), /substitution/u);
});

test('file-oriented steps with extensionless paths are rejected before relocating the runtime fragment', () => {
    const view = definitions('builtInStep', 'And file exists "%1 file"');
    for (const file of ['README', '1/1/2025']) {
        assert.throws(() => prepareVanessaYamlTrial(source(`    And file exists "${file}"`), view), /File and attachment/u);
    }
});

test('headers, payload rows, unclosed docstrings and folded YAML scalars are not trial steps', () => {
    for (const value of [source('    And Delay 1', 0), source('    And a payload\n      | a |', 4),
        source('    And a payload\n      """\n      unclosed'), { ...source('    And Delay 1'), text: source('    And Delay 1').text.replace(': |', ': >') }]) {
        assert.throws(() => prepareVanessaYamlTrial(value, definitions('builtInStep', 'And a payload')));
    }
});

test('trial saves the native document, checks disk and selection after preparation, and rejects queued execution', async () => {
    let current = { ...source('    And Delay 1'), dirty: true }; let release!: () => void; let executions = 0;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const control = new VanessaYamlTrialControl({ current: () => current, save: async () => { current = { ...current, dirty: false }; return true; },
        readText: async () => current.text, getDefinitions: async () => definitions(),
        materialize: async () => { await pending; return '/runtime/trial.feature'; },
        execute: async () => { executions++; } });
    const first = control.run();
    await assert.rejects(control.run(), /busy/u);
    current = { ...current, line: 4 }; release();
    await assert.rejects(first, /source or selection changed/u); assert.equal(executions, 0);
});

test('a trial uses the existing one-step boundary with complete feature bytes and never advances the YAML cursor', async () => {
    const current = source('    And Delay 1'); const calls: unknown[] = [];
    const control = new VanessaYamlTrialControl({ current: () => current, save: async () => true,
        readText: async () => '\uFEFF' + current.text.replace(/\n/gu, '\r\n'), getDefinitions: async () => definitions(),
        materialize: async trial => { calls.push(trial.sourceLines); return '/runtime/trial.feature'; },
        execute: async (file, trial, guard) => { calls.push(file, trial.lineNumber, trial.featureText, guard()); } });
    await control.run();
    assert.deepEqual(calls, [[3], '/runtime/trial.feature', 4, '# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n    And Delay 1\n', true]);
});
