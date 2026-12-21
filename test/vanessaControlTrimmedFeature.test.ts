import assert from 'node:assert/strict';
import test from 'node:test';
import { planTrimmedRunFromLine } from '../src/vanessaControlTrimmedFeature';

test('trims preceding steps in a flat scenario and preserves exact bidirectional line mapping', () => {
    const prefix = Array.from({ length: 20 }, (_, i) => `    And Step ${i + 1}`);
    const source = ['# language: en', '@Tag', 'Feature: Large', 'Scenario: Main', ...prefix, '    And Target step', '    And Final step', ''].join('\n');
    const plan = planTrimmedRunFromLine(source, 25);
    assert.ok(plan);
    assert.equal(plan.removedContentLines, 20);
    assert.equal(plan.text, ['# language: en', '@Tag', 'Feature: Large', 'Scenario: Main', '    And Target step', '    And Final step', ''].join('\n'));
    assert.equal(plan.startLineNumber, 5);
    assert.equal(plan.toOriginalLine(5), 25);
    assert.equal(plan.toOriginalLine(6), 26);
    assert.equal(plan.toRuntimeLine(25), 5);
    assert.equal(plan.toRuntimeLine(26), 6);
    assert.equal(plan.toRuntimeLine(10), undefined);
});

test('keeps report directives and comments preceding feature tags in the temporary copy', () => {
    const header = ['# language: en', '#report.feature=Sales', '#report.story=Orders', '', '@tree', 'Feature: Large'];
    const source = [...header, 'Scenario: Main', ...Array.from({ length: 12 }, (_, i) => `    And Step ${i}`), '    And Target'].join('\n');
    const plan = planTrimmedRunFromLine(source, 20);
    assert.ok(plan);
    assert.equal(plan.text, [...header, 'Scenario: Main', '    And Target'].join('\n'));
    assert.equal(plan.toOriginalLine(plan.startLineNumber), 20);
});

test('trims steps using feature-directory service variables without modifying the paths', () => {
    for (const variable of ['$КаталогФичи$', '$FeaturePath$']) {
        const source = ['# language: en', 'Feature: Files', 'Scenario: Main',
            ...Array.from({ length: 12 }, (_, i) => `    And Step ${i}`), `    And I save "${variable}\\files\\input.json" in "Input" variable`].join('\n');
        const plan = planTrimmedRunFromLine(source, 16);
        assert.ok(plan, variable);
        assert.ok(plan.text.includes(`${variable}\\files\\input.json`));
        assert.equal(plan.toOriginalLine(plan.startLineNumber), 16);
    }
});

test('preserves enclosing @tree * groups and drops sibling groups and earlier steps', () => {
    const source = [
        '# language: ru',
        '@tree',
        'Функциональность: Большой тест',
        'Сценарий: Продажа',
        '    * Подготовка',
        '        И шаг 1',
        '        И шаг 2',
        '    * Документы',
        '        * Прошлый документ',
        '            И шаг 3',
        '        @screenshot',
        '        * Текущий документ',
        '            И шаг 4',
        '            @recordvideo',
        '            И целевой шаг',
        '            И шаг после',
        '    * Завершение',
        '        И финал',
        ''
    ].join('\n');
    const plan = planTrimmedRunFromLine(source, 15, 1);
    assert.ok(plan);
    assert.equal(plan.text, [
        '# language: ru',
        '@tree',
        'Функциональность: Большой тест',
        'Сценарий: Продажа',
        '    * Документы',
        '        @screenshot',
        '        * Текущий документ',
        '            @recordvideo',
        '            И целевой шаг',
        '            И шаг после',
        '    * Завершение',
        '        И финал',
        ''
    ].join('\n'));
    assert.equal(plan.startLineNumber, 9);
    assert.equal(plan.toOriginalLine(9), 15);
    assert.equal(plan.toOriginalLine(10), 16);
    assert.equal(plan.toOriginalLine(12), 18);
});

test('keeps enclosing indentation-scoped If/Else, Try/Except, and loop blocks intact while trimming above them', () => {
    const ifSource = [
        '# language: en',
        '@tree',
        'Feature: Control',
        'Scenario: Branches',
        '    * Section',
        '        And Before 1',
        '        And Before 2',
        '        If Ready Then',
        '            And True branch',
        '        Else',
        '            And Target inside else',
        '        And After',
        ''
    ].join('\n');
    const ifPlan = planTrimmedRunFromLine(ifSource, 11, 1);
    assert.ok(ifPlan);
    assert.match(ifPlan.text, /If Ready Then\n            And True branch\n        Else\n            And Target inside else\n        And After/u);
    assert.doesNotMatch(ifPlan.text, /And Before 1/u);
    assert.equal(ifPlan.toOriginalLine(ifPlan.startLineNumber), 11);

    const trySource = [
        '# language: ru',
        '@tree',
        'Функциональность: Попытка',
        'Сценарий: Исключение',
        '    И до 1',
        '    И до 2',
        '    Попытка',
        '        И шаг внутри',
        '    Исключение',
        '        И целевой обработчик',
        '    И после',
        ''
    ].join('\n');
    const tryPlan = planTrimmedRunFromLine(trySource, 10, 1);
    assert.ok(tryPlan);
    assert.match(tryPlan.text, /Попытка\n        И шаг внутри\n    Исключение\n        И целевой обработчик/u);
    assert.doesNotMatch(tryPlan.text, /И до 1/u);
    assert.equal(tryPlan.toOriginalLine(tryPlan.startLineNumber), 10);

    const loopSource = [
        '# language: ru',
        '@tree',
        'Функциональность: Цикл',
        'Сценарий: Повтор',
        '    И до 1',
        '    И до 2',
        '    И я делаю "3" раз',
        '        И первый шаг итерации',
        '        И второй шаг итерации',
        '    И после цикла',
        ''
    ].join('\n');
    const loopPlan = planTrimmedRunFromLine(loopSource, 9, 1);
    assert.ok(loopPlan);
    assert.match(loopPlan.text, /И я делаю "3" раз\n        И первый шаг итерации\n        И второй шаг итерации/u);
    assert.doesNotMatch(loopPlan.text, /И до 1/u);
    assert.equal(loopPlan.toOriginalLine(loopPlan.startLineNumber), 9);
});

test('handles explicit-close blocks without being fooled by unrelated closed blocks below', () => {
    const source = [
        '# language: ru',
        'Функциональность: Блоки',
        'Сценарий: Препроцессор',
        '    #Если Старое Тогда',
        '        И старое действие',
        '    #КонецЕсли',
        '    И до',
        '    И целевой шаг',
        '    #Если Новое Тогда',
        '        И новое действие',
        '    #КонецЕсли',
        ''
    ].join('\n');
    const plan = planTrimmedRunFromLine(source, 8, 1);
    assert.ok(plan);
    assert.doesNotMatch(plan.text, /Старое/u);
    assert.equal(plan.toOriginalLine(plan.startLineNumber), 8);

    const openPreprocessor = [
        '# language: ru',
        'Функциональность: Блоки',
        'Сценарий: Препроцессор',
        '    И до',
        '    #Если Активно Тогда',
        '        И шаг внутри 1',
        '        И целевой шаг',
        '    #КонецЕсли',
        ''
    ].join('\n');
    const openPlan = planTrimmedRunFromLine(openPreprocessor, 7, 1);
    assert.ok(openPlan);
    assert.doesNotMatch(openPlan.text, /И до/u);
    assert.match(openPlan.text, /#Если Активно Тогда[\s\S]*#КонецЕсли/u);
    assert.equal(openPlan.toOriginalLine(openPlan.startLineNumber), 7);
});

test('preserves Variables and relative Import directives in the adjacent copy', () => {
    const withVars = [
        '# language: ru',
        'Функциональность: Переменные',
        'Переменные:',
        '    Имя = "Тест"',
        'Сценарий: Основной',
        '    И шаг 1',
        '    И шаг 2',
        '    И целевой шаг',
        ''
    ].join('\n');
    const plan = planTrimmedRunFromLine(withVars, 8, 1);
    assert.ok(plan);
    assert.match(plan.text, /Переменные:\n    Имя = "Тест"/u);
    assert.doesNotMatch(plan.text, /И шаг 1/u);
    assert.equal(plan.toOriginalLine(plan.startLineNumber), 8);

    const withImport = withVars.replace('    Имя = "Тест"', '    Импорт "vars.feature"');
    const importPlan = planTrimmedRunFromLine(withImport, 8, 1);
    assert.ok(importPlan);
    assert.match(importPlan.text, /Переменные:\n    Импорт "vars\.feature"/u);
    assert.equal(importPlan.toOriginalLine(importPlan.startLineNumber), 8);
});

test('omits Background when no subsequent scenario follows and keeps it when another scenario follows', () => {
    const single = [
        '# language: en',
        'Feature: Bg',
        'Background:',
        '    Given Setup',
        'Scenario: Only',
        '    And Step 1',
        '    And Step 2',
        '    And Target',
        ''
    ].join('\n');
    const singlePlan = planTrimmedRunFromLine(single, 8, 1);
    assert.ok(singlePlan);
    assert.doesNotMatch(singlePlan.text, /Background:/u);
    assert.equal(singlePlan.toOriginalLine(singlePlan.startLineNumber), 8);

    const multi = single + 'Scenario: Second\n    And Next\n';
    const multiPlan = planTrimmedRunFromLine(multi, 8, 1);
    assert.ok(multiPlan);
    assert.match(multiPlan.text, /Background:\n    Given Setup/u);
    assert.match(multiPlan.text, /Scenario: Second\n    And Next/u);
    assert.equal(multiPlan.toOriginalLine(multiPlan.startLineNumber), 8);
});

test('trims preceding scenarios before a Scenario Outline while keeping the outline intact', () => {
    const source = [
        '# language: en',
        'Feature: Outlines',
        'Scenario: Earlier',
        '    And Old 1',
        '    And Old 2',
        'Scenario Outline: Target',
        '    And Step <Value>',
        'Examples:',
        '    | Value |',
        '    | 1 |',
        ''
    ].join('\n');
    const plan = planTrimmedRunFromLine(source, 10, 1);
    assert.ok(plan);
    assert.doesNotMatch(plan.text, /Scenario: Earlier/u);
    assert.match(plan.text, /Scenario Outline: Target\n    And Step <Value>\nExamples:\n    \| Value \|\n    \| 1 \|/u);
    assert.equal(plan.toOriginalLine(plan.startLineNumber), 10);
});

test('skips trimming for @ExportScenarios features, docstrings with fake headings, and below content threshold', () => {
    const exported = '# language: en\n@ExportScenarios\nFeature: Lib\nScenario: Call\n' + '    And Step\n'.repeat(15);
    assert.equal(planTrimmedRunFromLine(exported, 19, 1), undefined);

    const mixed = ['# language: en', 'Feature: Mixed', '@ExportScenarios', 'Scenario: Shared action', '    And Library step',
        'Scenario: Test', ...Array.from({ length: 12 }, (_, i) => `    And Step ${i}`), '    And Shared action'].join('\n');
    assert.equal(planTrimmedRunFromLine(mixed, 19, 1), undefined);

    const paddedOnly = ['# language: en', 'Feature: Blank', 'Scenario: Blank', ...Array(25).fill(''), '    And Target', ''].join('\n');
    assert.equal(planTrimmedRunFromLine(paddedOnly, 29), undefined);

    const withDocstring = [
        '# language: en',
        'Feature: Docs',
        'Scenario: Main',
        '    And Doc',
        '        """',
        '        Scenario: Fake',
        '        If Fake Then',
        '        """',
        ...Array.from({ length: 10 }, (_, i) => `    And Step ${i}`),
        '    And Target',
        ''
    ].join('\n');
    const plan = planTrimmedRunFromLine(withDocstring, 19);
    assert.ok(plan);
    assert.doesNotMatch(plan.text, /Fake/u);
    assert.equal(plan.toOriginalLine(plan.startLineNumber), 19);
});
