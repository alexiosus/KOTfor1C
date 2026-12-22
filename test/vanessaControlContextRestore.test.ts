import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as path from 'node:path';
import { applyVanessaContextRestore, evaluatePureVanessaCondition, planVanessaContextRestore } from '../src/vanessaControlContextRestore';
import type { VanessaRuntimeVariable } from '../src/vanessaControlVariables';
import * as redaction from '../src/vanessaControlRedaction';

test('evaluates pure non-UI conditions accurately and refuses UI or unknown conditions', () => {
    const env = new Map([
        ['local:mode', { value: 'Standard', known: true }],
        ['global:region', { value: 'TR', known: true }],
        ['local:count', { value: '5', known: true }],
        ['local:empty', { value: '', known: true }],
        ['local:tainted', { known: false }]
    ]);

    assert.equal(evaluatePureVanessaCondition('    If "$Mode$" is equal to "Standard" Then', env), true);
    assert.equal(evaluatePureVanessaCondition('    If "$Mode$" is not equal to "Standard" Then', env), false);
    assert.equal(evaluatePureVanessaCondition('    Если "$Count$" больше "3" Тогда', env), true);
    assert.equal(evaluatePureVanessaCondition('    Если "$Mode$" содержит "and" Тогда', env), true);
    assert.equal(evaluatePureVanessaCondition('    If variable "Mode" is defined Then', env), true);
    assert.equal(evaluatePureVanessaCondition('    If variable "Missing" is defined Then', env), false);
    assert.equal(evaluatePureVanessaCondition('    Если переменная "Empty" заполнена Тогда', env), false);
    assert.equal(evaluatePureVanessaCondition('    If "$$Region$$ = ""TR"" And $Count$ >= 5" 1C:Enterprise script is True Then', env), true);
    assert.equal(evaluatePureVanessaCondition('    Если "$Mode$ = ""Other"" Или $Count$ = 5" выполняется скрипт встроенного языка Тогда', env), true);

    // Must never guess on UI, database, tainted variables, or arbitrary BSL calls.
    assert.equal(evaluatePureVanessaCondition('    If number of "List" table lines is "больше" "0" Then', env), undefined);
    assert.equal(evaluatePureVanessaCondition('    If "Customers" window is opened Then', env), undefined);
    assert.equal(evaluatePureVanessaCondition('    If "$Tainted$" = "A" Then', env), undefined);
    assert.equal(evaluatePureVanessaCondition('    If "ТекущаяДата() > Дата(2026,1,1)" 1C:Enterprise script is True Then', env), undefined);
});

test('plans context restoration across Background, preceding globals, pure conditions, uncertain UI branches, and skipped UI steps', () => {
    const source = [
        '# language: en',
        '@tree',
        'Feature: Context',
        'Background:',
        '    And I save "Admin" in "User" variable',
        'Scenario: Earlier',
        '    And I save "LocalOnly" in "IgnoredLocal" variable',
        '    And I save "TR" in "Region" variable globally',
        'Scenario: Current',
        '    And I save "Standard" in "Mode" variable',
        '    And I save "SameValue" in "UnchangedVar" variable',
        '    And I save "OldDefault" in "DocNum" variable',
        '    And I save the value of the field named "Number" as "DocNum"',
        '    If "$$Region$$ = ""TR"" And $Mode$ = ""Standard""" 1C:Enterprise script is True Then',
        '        And I save "TRY" in "Currency" variable',
        '    Else',
        '        And I save "USD" in "Currency" variable',
        '    If "Sales" window is opened Then',
        '        And I save "FromUiBranch" in "BranchVar" variable',
        '    And I save "Hello $User$" in "Greeting" variable',
        '    And I save "{1+1}" in "Computed" variable',
        '    And Target step where cursor is placed',
        '    And I save "AfterCursor" in "TooLate" variable',
        ''
    ].join('\n');

    const plan = planVanessaContextRestore({
        filePath: 'C:\\Tests\\context.feature',
        sourceText: source,
        targetLineNumber: 22,
        runtimeVariables: [
            { scope: 'local', name: 'Mode', representation: 'OldMode' },
            { scope: 'local', name: 'UnchangedVar', representation: 'SameValue' },
            { scope: 'local', name: 'DocNum', representation: '00001' }
        ]
    });

    assert.equal(plan.evaluatedConditions, 1);
    assert.equal(plan.uncertainConditions, 1);

    const byName = new Map(plan.items.map(item => [item.name, item]));
    // Preceding scenario local variable must not leak; global must survive.
    assert.equal(byName.has('IgnoredLocal'), false);
    assert.equal(byName.get('Region')?.scope, 'global');
    assert.equal(byName.get('Region')?.value, 'TR');
    assert.equal(byName.get('Region')?.category, 'create');

    // Existing variable with different value -> overwrite; same value -> unchanged.
    assert.equal(byName.get('Mode')?.category, 'overwrite');
    assert.equal(byName.get('Mode')?.currentValue, 'OldMode');
    assert.equal(byName.get('Mode')?.value, 'Standard');
    assert.equal(byName.get('UnchangedVar')?.category, 'unchanged');

    // Pure true branch taken; false Else branch skipped.
    assert.equal(byName.get('Currency')?.value, 'TRY');
    assert.equal(byName.get('Currency')?.category, 'create');

    // Variable substitution resolved sequentially from Background.
    assert.equal(byName.get('Greeting')?.value, 'Hello Admin');
    assert.equal(byName.get('Greeting')?.applyMode, 'variable');

    // Vanessa computed expression uses step execution mode.
    assert.equal(byName.get('Computed')?.applyMode, 'step');

    // UI condition branch goes to uncertain (unchecked by default).
    assert.equal(byName.get('BranchVar')?.category, 'uncertain');
    assert.equal(byName.get('BranchVar')?.conditionContext?.lineNumber, 18);

    // Later UI field read supersedes earlier literal default for DocNum so live value is not clobbered.
    assert.equal(byName.has('DocNum'), false);
    assert.equal(plan.skipped.some(entry => entry.name === 'DocNum' && entry.reason === 'ui'), true);

    // Assignment after cursor line is ignored.
    assert.equal(byName.has('TooLate'), false);
});

test('context restore webview HTML separates overwrites, new variables, uncertain conditions, and escapes untrusted values', () => {
    const vscode = {
        l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/gu, (_, i) => String(args[Number(i)])) }
    };
    const module = { exports: {} as any };
    const ts = require('typescript');
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/vanessaControlContextReport.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText, {
        module,
        exports: module.exports,
        require: (name: string) => name === 'vscode' ? vscode
            : name === 'node:path' ? path
                : name === './vanessaControlRedaction' ? redaction : require(name)
    });

    const plan = {
        filePath: 'C:\\Tests\\demo.feature',
        targetLineNumber: 25,
        evaluatedConditions: 2,
        uncertainConditions: 1,
        items: [
            { id: 'det:local:mode', scope: 'local', name: 'Mode', value: '<script>x</script>', currentValue: 'Old', lineNumber: 5, stepText: 'And I save ...', applyMode: 'variable', category: 'overwrite' },
            { id: 'det:global:region', scope: 'global', name: 'Region', value: 'TR', lineNumber: 8, stepText: 'And I save ...', applyMode: 'variable', category: 'create' },
            { id: 'uncertain:local:branch:12', scope: 'local', name: 'Branch', value: 'Maybe', lineNumber: 12, stepText: 'And I save ...', applyMode: 'variable', category: 'uncertain', conditionContext: { lineNumber: 11, text: 'If "Sales" window is opened Then' } }
        ],
        skipped: [
            { name: 'DocNum', scope: 'local', lineNumber: 9, stepText: 'And I save the value of field "Number" as "DocNum"', reason: 'ui' }
        ]
    };

    const html: string = module.exports.contextRestoreReportHtml(plan, 'preview', {
        style: 'vscode-webview://style.css', csp: 'vscode-webview:', nonce: 'nonce123'
    });
    assert.match(html, /Variables to overwrite/u);
    assert.match(html, /class="warnings"/u);
    assert.match(html, /class="overwrite"/u);
    assert.match(html, /Apply selected \(2\)/u);
    assert.match(html, /data-id="det:local:mode" data-default="1" checked/u);
    assert.match(html, /data-id="det:global:region" data-default="1" checked/u);
    assert.match(html, /data-id="uncertain:local:branch:12" data-default="0" >/u);
    assert.doesNotMatch(html, /<script>x<\/script>/u);
    assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/u);
    assert.doesNotMatch(html, /id="select-all"/u, 'uncertain branches require individual selection');
});

const planBeforeTarget = (body: string[], runtimeVariables: readonly VanessaRuntimeVariable[] = [], canExecuteAssignmentStep = true) => {
    const lines = ['# language: en', 'Feature: Context', ...body, '    And target step'];
    return planVanessaContextRestore({ filePath: 'context.feature', sourceText: lines.join('\n'), targetLineNumber: lines.length,
        runtimeVariables, canExecuteAssignmentStep });
};

test('earlier scenarios evaluate their own local assignments and Background before retaining globals', () => {
    const plan = planBeforeTarget([
        'Background:',
        '    And I save "from background" in "BackgroundValue" variable',
        'Scenario: Earlier',
        '    And I save "earlier" in "LocalValue" variable',
        '    And I save "$LocalValue$/$BackgroundValue$" in "Saved" variable globally',
        'Scenario: Current',
        '    And I save "$$Saved$$" in "Result" variable',
        '    And I save "$LocalValue$" in "Current" variable'
    ], [{ scope: 'local', name: 'LocalValue', representation: 'live' }]);
    const byName = new Map(plan.items.map(item => [item.name, item.value]));
    assert.equal(byName.get('Saved'), 'earlier/from background');
    assert.equal(byName.get('Result'), 'earlier/from background');
    assert.equal(byName.get('Current'), 'live');
    assert.equal(byName.has('LocalValue'), false);
});

test('later unverified assignments remove stale defaults and keep alternate branches unchecked', () => {
    const plan = planBeforeTarget([
        'Scenario: Current',
        '    And I save "default" in "Mode" variable',
        '    If "Sales" window is opened Then',
        '        And I save "first" in "Mode" variable',
        '    Else',
        '        And I save "second" in "Mode" variable',
        '    And I save "$Mode$" in "Dependent" variable',
        '    And I save "old" in "Doc" variable',
        '    If "Sales" window is opened Then',
        '        And I save the value of the field named "Number" as "Doc"'
    ]);
    assert.deepEqual(plan.items.map(item => [item.name, item.value, item.category]), [
        ['Mode', 'first', 'uncertain'], ['Mode', 'second', 'uncertain']
    ]);
    assert.ok(plan.skipped.some(item => item.name === 'Dependent' && item.reason === 'unresolved'));
    assert.ok(plan.skipped.some(item => item.name === 'Doc' && item.reason === 'ui'));
});

test('explicit variable scopes stay distinct and unknown or arbitrary expressions are never replayed', () => {
    const plan = planBeforeTarget([
        'Scenario: Current',
        '    And I copy the variable "$$Same$$" to "GlobalCopy"',
        '    And I save "$Same$" in "LocalCopy" variable',
        '    And I save "$Same$$$Same$$" in "Adjacent" variable',
        '    And I save "$$Same$" in "Malformed" variable',
        '    And I save "$GlobalOnly$" in "MissingLocal" variable',
        '    And I save "{SomeFunction()}" in "Script" variable',
        '    And I save "{1+1}" in "Arithmetic" variable'
    ], [
        { scope: 'global', name: 'Same', representation: 'global' },
        { scope: 'local', name: 'Same', representation: 'local' },
        { scope: 'global', name: 'GlobalOnly', representation: 'global only' }
    ], false);
    assert.deepEqual(plan.items.map(item => [item.name, item.value]), [['GlobalCopy', 'global'], ['LocalCopy', 'local'], ['Adjacent', 'localglobal']]);
    assert.deepEqual(plan.skipped.map(item => [item.name, item.reason]), [['Malformed', 'unresolved'], ['MissingLocal', 'unresolved'], ['Script', 'script'], ['Arithmetic', 'unsupported']]);
});

test('scenario outline placeholders and compiler conditions in source fragments are not treated as determined values', () => {
    const outline = planBeforeTarget(['Scenario Outline: Current', '    And I save "<Example>" in "Param" variable', '    And I save "constant" in "Value" variable']);
    assert.deepEqual(outline.items.map(item => [item.name, item.category]), [['Value', 'uncertain']]);
    assert.equal(outline.skipped[0].reason, 'unresolved');
    const fragment = planVanessaContextRestore({ filePath: 'scen.feature', targetLineNumber: 4, runtimeVariables: [],
        sourceText: '#Если [Mode] Тогда\n    И я запоминаю "value" в переменную "Choice"\n#КонецЕсли\nИ целевой шаг' });
    assert.equal(fragment.items[0].category, 'uncertain');
});

test('recognizes native Vanessa expression and string steps and preserves numeric assignments for native execution', () => {
    const english = planBeforeTarget(['Scenario: Current', '    And I save "1" in "Count" variable',
        '    If "Count" variable is equal to 1 Then', '        And I save "Yes" in "Choice" variable',
        '    And I save "1+1" in "Result" variable', '    And I save "Контекст.SomeValue + 1" in "Unknown" variable']);
    assert.deepEqual(english.items.map(item => [item.name, item.applyMode]), [['Count', 'step'], ['Choice', 'variable'], ['Result', 'step']]);
    assert.equal(english.skipped[0].reason, 'script');
    const russianLines = ['# language: ru', 'Функционал: Контекст', 'Сценарий: Текущий',
        '    И я запоминаю строку "001" в переменную "Текст"', '    И Я запоминаю значение выражения \'1 + 1\' в переменную "Число"',
        '    И Я запоминаю значение выражения \'"текст"\' в переменную "Выражение"',
        '    И Я запоминаю значение выражения \'ИмяПользователя()\' в переменную "Неизвестно"', '    И целевой шаг'];
    const russian = planVanessaContextRestore({ filePath: 'context.feature', sourceText: russianLines.join('\n'), targetLineNumber: russianLines.length,
        runtimeVariables: [] });
    assert.deepEqual(russian.items.map(item => [item.name, item.value, item.applyMode]), [
        ['Текст', '001', 'variable'], ['Число', '1 + 1', 'step'], ['Выражение', 'текст', 'variable']
    ]);
    assert.equal(russian.skipped[0].reason, 'script');
});

test('typed variable MCP writes numeric and boolean literals without executing a step', async () => {
    const sourceText = '# language: en\nFeature: Context\nScenario: Current\n    And I save "20" in "Timeout" variable\n    And I save "False" in "Flag" variable\n    And I save "1+1" in "Calculated" variable\n    And target';
    const runtimeVariables = [{ scope: 'local' as const, name: 'Timeout', representation: '20' }];
    const plan = planVanessaContextRestore({ filePath: 'context.feature', sourceText, targetLineNumber: 7, runtimeVariables,
        canExecuteAssignmentStep: false, variableValueTypes: ['string', 'number', 'boolean'] });
    assert.deepEqual(plan.items.map(item => [item.name, item.typedValue, item.category]), [['Timeout', 20, 'overwrite'], ['Flag', false, 'create']]);
    assert.deepEqual(plan.skipped.map(item => [item.name, item.reason]), [['Calculated', 'unsupported']]);
    const writes: unknown[] = [];
    const live = [...runtimeVariables];
    const outcome = await applyVanessaContextRestore(plan.items, runtimeVariables, { list: async () => [...live], set: async (scope, name, value) => {
        writes.push(value);
        if (name === 'Flag') { live.push({ scope: 'local', name, representation: 'Нет' }); }
    } }, async () => { assert.fail('A typed value must not execute a step'); }, () => true);
    assert.deepEqual(writes, [20, false]);
    assert.deepEqual(outcome.applied.map(item => item.value), ['20', 'Нет']);
    assert.equal(outcome.errors.length, 0);
    const stringOnly = planVanessaContextRestore({ filePath: 'context.feature', sourceText, targetLineNumber: 7, runtimeVariables,
        canExecuteAssignmentStep: true, variableValueTypes: ['string'] });
    assert.deepEqual(stringOnly.items.map(item => [item.name, item.applyMode]), [['Timeout', 'step'], ['Flag', 'step'], ['Calculated', 'step']]);
});

test('application rejects a changed preview or conflicting alternatives before writing any variables', async () => {
    const preview = [{ scope: 'local' as const, name: 'Mode', representation: 'Before' }];
    const plan = planBeforeTarget(['Scenario: Current', '    And I save "New" in "Mode" variable'], preview);
    let writes = 0;
    const ports = { list: async () => [{ ...preview[0], representation: 'Changed' }], set: async () => { writes++; } };
    const execute = async () => { writes++; };
    const stale = await applyVanessaContextRestore(plan.items, preview, ports, execute, () => true);
    assert.equal(stale.applied.length, 0);
    assert.match(stale.errors[0].message, /changed after preview/u);
    const duplicate = await applyVanessaContextRestore([plan.items[0], { ...plan.items[0], id: 'another' }], preview, ports, execute, () => true);
    assert.match(duplicate.errors[0].message, /only one assignment/u);
    assert.equal(writes, 0);
});

test('application reports actual computed values and stops at the first unsuccessful write', async () => {
    const plan = planBeforeTarget(['Scenario: Current', '    And I save "{1+1}" in "Calculated" variable',
        '    And I save "value" in "Fail" variable', '    And I save "later" in "Skipped" variable']);
    const live: VanessaRuntimeVariable[] = [];
    const calls: string[] = [];
    const outcome = await applyVanessaContextRestore(plan.items, [], {
        list: async () => [...live],
        set: async (_scope, name) => { calls.push(name); throw new Error('unconfirmed'); }
    }, async () => { calls.push('Calculated'); live.push({ scope: 'local', name: 'Calculated', representation: '2' }); }, () => true);
    assert.deepEqual(calls, ['Calculated', 'Fail']);
    assert.deepEqual(outcome.applied.map(item => item.value), ['2']);
    assert.deepEqual(outcome.errors.map(error => error.item.name), ['Fail', 'Skipped']);
});

test('an incorrect native numeric result is not accepted and dependent assignments are not written', async () => {
    const plan = planBeforeTarget(['Scenario: Current', '    And I save "1" in "Number" variable',
        '    If "Number" variable is equal to 1 Then', '        And I save "Yes" in "Dependent" variable']);
    const live: VanessaRuntimeVariable[] = [];
    let writes = 0;
    const outcome = await applyVanessaContextRestore(plan.items, [], { list: async () => [...live], set: async () => { writes++; } }, async () => {
        live.push({ scope: 'local', name: 'Number', representation: '2' });
    }, () => true);
    assert.equal(outcome.applied.length, 0);
    assert.equal(outcome.errors.length, 2);
    assert.equal(writes, 0);
});
