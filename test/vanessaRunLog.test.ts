import assert from 'node:assert/strict';
import test from 'node:test';
import {
    areScenarioNamesEqual,
    extractFailedStepDetails,
    extractFailedStep,
    extractFailedStepLocation,
    extractFailedSummaryFromLogLine,
    extractFeatureLineNumberFromRunLogLine,
    extractFeaturePathFromRunLogLine,
    extractLastStepLocation,
    extractScenarioNameFromRunLogLine,
    isRunLogStepCompatibleWithFeatureLine
} from '../src/vanessaRunLog';

test('run-log metadata parser accepts Russian and English markers with Windows and Unix paths', () => {
    assert.equal(
        extractFeaturePathFromRunLogLine('  Фича: "C:\\build\\features\\sale.feature"  '),
        'C:\\build\\features\\sale.feature'
    );
    assert.equal(
        extractFeaturePathFromRunLogLine('FullPathToFeature: \'/tmp/build/sale.feature\''),
        '/tmp/build/sale.feature'
    );
    assert.equal(extractScenarioNameFromRunLogLine('ScenarioName: "Create sale"'), 'Create sale');
    assert.equal(extractScenarioNameFromRunLogLine('ordinary log line'), undefined);
    assert.equal(areScenarioNamesEqual(' "Create sale" ', 'create SALE'), true);
});

test('failure location retains the failed scenario when a later scenario passes and totals follow', () => {
    const content = [
        'Feature: /tmp/features/checkout.feature',
        'Scenario: Declined payment',
        '(8). Step: Then payment is accepted',
        'Step (Then payment is accepted) failed',
        '    Payment was declined',
        'ErrorFileJson: /tmp/error.json',
        'Scenario: Cash payment',
        '(15). Step: Then checkout succeeds',
        'PASSED: 1',
        'FAILED: 1'
    ].join('\n');

    assert.deepEqual(extractFailedStepLocation(content), {
        featurePath: '/tmp/features/checkout.feature', featureLineNumber: 8
    });
    assert.deepEqual(extractFailedStep(content), {
        details: {
            failureSummary: 'Step (Then payment is accepted) failed',
            failureDetails: 'Payment was declined\nErrorFileJson: /tmp/error.json',
            failureStepDescription: 'Then payment is accepted'
        },
        location: { featurePath: '/tmp/features/checkout.feature', featureLineNumber: 8 }
    });
    assert.equal(extractFailedStepLocation(content, { scenarioName: 'Cash payment' }), null);
});

test('failure location selects the latest explicit failure and supports scenario filtering', () => {
    const content = [
        'Фича: /tmp/features/first.feature',
        'Сценарий: Первый',
        '(5). Шаг: И первый шаг',
        'Шаг (И первый шаг) не выполнен',
        'ErrorFileJson: /tmp/first.json',
        'Feature: /tmp/features/second.feature',
        'Scenario: Second',
        '(12). Step: Then second step',
        'Step (Then second step) failed',
        'ErrorFileJson: /tmp/second.json',
        '(14). Step: Then cleanup succeeds',
        'FAILED: 2'
    ].join('\n');
    assert.deepEqual(extractFailedStepLocation(content), {
        featurePath: '/tmp/features/second.feature', featureLineNumber: 12
    });
    assert.deepEqual(extractFailedStepLocation(content, { scenarioName: 'Первый' }), {
        featurePath: '/tmp/features/first.feature', featureLineNumber: 5
    });
});

test('failure location never borrows a coordinate from a prior scenario or a summary-only report', () => {
    assert.equal(extractFailedStepLocation('Feature: /tmp/test.feature\n(5). Step: Then pass\nFAILED: 1'), null);
    assert.equal(extractFailedStepLocation([
        'Feature: /tmp/test.feature', 'Scenario: Earlier', '(5). Step: Then pass',
        'Scenario: Failing startup', 'Step (Given startup) failed'
    ].join('\n')), null);
    assert.deepEqual(extractFailedStepLocation([
        'Feature: /tmp/test.feature', '(5). Step: Then fails', 'Step (Then fails) failed'
    ].join('\n'), { scenarioName: 'Unmarked scenario' }), {
        featurePath: '/tmp/test.feature', featureLineNumber: 5
    });
});

test('failure location ignores exported step coordinates that do not match the authored source', () => {
    const featureContent = 'Feature: Test\nScenario: Run\n And call helper';
    const content = [
        'Feature: /tmp/test.feature', 'Scenario: Run', '(3). Step: And call helper',
        '(1). Step: Then nested assertion', 'Step (Then nested assertion) failed', 'FAILED: 1'
    ].join('\n');
    assert.deepEqual(extractFailedStepLocation(content, { featureContent }), {
        featurePath: '/tmp/test.feature', featureLineNumber: 3
    });
});

test('run-log line parser recognizes current Russian and English step location formats', () => {
    assert.equal(extractFeatureLineNumberFromRunLogLine('14/09/2026 10:20:30 (42). Шаг: И нажимаю'), 42);
    assert.equal(extractFeatureLineNumberFromRunLogLine('FeatureLineNumber: 17'), 17);
    assert.equal(extractFeatureLineNumberFromRunLogLine('(9) Given I open the application'), 9);
    assert.equal(extractFeatureLineNumberFromRunLogLine('8) Step: Then I close the application'), 8);
    assert.equal(extractFeatureLineNumberFromRunLogLine('FeatureLineNumber: 0'), undefined);
});

test('failure diagnostics cannot replace the active source location with a library line', () => {
    for (const details of [
        'Технические данные:\n        ИмяСценария: Other\n        НомерСтрокиФичи: 11\n        ПолныйПутьКФиче: /lib.feature',
        'Technical data:\n        ScenarioName: Other\n        FeatureLineNumber: 11\n        FullPathToFeature: /lib.feature'
    ]) {
        const log = 'Feature: /draft.feature\nScenario: Try\n(7). Step: Then call\nStep (Then call) failed\n' + details;
        const expected = { featurePath: '/draft.feature', featureLineNumber: 7 };
        assert.deepEqual(extractLastStepLocation(log), expected);
        assert.deepEqual(extractFailedStepLocation(log), expected);
        assert.deepEqual(extractLastStepLocation(log + '\nErrorFileJson: error.json\nFeatureLineNumber: 8'), { ...expected, featureLineNumber: 8 });
        assert.deepEqual(extractLastStepLocation(log + '\n(9). Step: And continue', { scenarioName: 'Try' }),
            { ...expected, featureLineNumber: 9 });
    }
});

test('failure parser selects the latest failed-step block for the requested scenario', () => {
    const content = [
        'Сценарий: Other scenario',
        'Failed: 4',
        'Сценарий: "Target scenario"',
        '14/09/2026 10:20:30 (42). Шаг: И нажимаю кнопку',
        'Шаг (И нажимаю кнопку) не выполнен',
        '    Ошибка выполнения',
        '    Детали ошибки',
        'ErrorFileJson: /tmp/error.json',
        'Scenario: Later scenario',
        'Failed: 2'
    ].join('\n');

    assert.deepEqual(extractFailedStepDetails(content, { scenarioName: 'target SCENARIO' }), {
        failureSummary: 'Шаг (И нажимаю кнопку) не выполнен',
        failureDetails: 'Ошибка выполнения\n    Детали ошибки\nErrorFileJson: /tmp/error.json',
        failureStepDescription: 'И нажимаю кнопку'
    });
});

test('failure parser preserves a summary-only failure and supports logs without scenario markers', () => {
    assert.deepEqual(extractFailedStepDetails('Failed: 2\n', { scenarioName: 'Missing marker' }), {
        failureSummary: 'Failed: 2',
        failureDetails: undefined,
        failureStepDescription: undefined
    });
    assert.deepEqual(extractFailedSummaryFromLogLine(' Failed: 0 '), {
        failedCount: 0,
        summaryLine: 'Failed: 0'
    });
});

test('last-step parser keeps the feature belonging to the requested scenario', () => {
    const content = [
        'Feature: "C:\\features\\other.feature"',
        'Scenario: Other scenario',
        '(11). Step: Given other step',
        'ПолныйПутьКФиче: \'/tmp/features/target.feature\'',
        'ИмяСценария: Target scenario',
        '14/09/2026 10:20:30 (27). Шаг: И выполняю шаг'
    ].join('\n');

    assert.deepEqual(extractLastStepLocation(content, { scenarioName: 'Target scenario' }), {
        featurePath: '/tmp/features/target.feature',
        featureLineNumber: 27
    });
});

test('last-step parser returns the latest location when scenario markers are absent', () => {
    const content = [
        'Feature: /tmp/features/no-marker.feature',
        '(3) Given first step',
        '(5) Then last step'
    ].join('\n');

    assert.deepEqual(extractLastStepLocation(content, { scenarioName: 'Expected scenario' }), {
        featurePath: '/tmp/features/no-marker.feature',
        featureLineNumber: 5
    });
});

test('live-step parser ignores exported-scenario coordinates and counts repeated loop visits', () => {
    const featureContent = [
        'Feature: Production',
        'Scenario: 004_Production',
        '    And I prepare production data',
        '    And While "$LineNumber$ < $ItemsCount$" 1C:Enterprise script is True Then',
        '        And I save "$LineNumber$+1" in "LineNumber" variable'
    ].join('\n');
    const content = [
        'Feature: /tmp/features/004_Production.feature',
        'Scenario: 004_Production',
        '10/1/2026 2:50:03 PM (3). Step: And I prepare production data',
        '10/1/2026 2:50:04 PM (1). Step: Then "Product (create)" window is opened',
        '10/1/2026 2:50:04 PM (2). Step: And Delay "0.3"',
        '10/1/2026 2:50:05 PM (4). Step: And While "$LineNumber$ < $ItemsCount$" 1C:Enterprise script is True Then',
        '10/1/2026 2:50:06 PM (5). Step: And I save "$LineNumber$+1" in "LineNumber" variable',
        '10/1/2026 2:50:07 PM (4). Step: And While "$LineNumber$ < $ItemsCount$" 1C:Enterprise script is True Then'
    ].join('\n');

    assert.equal(
        isRunLogStepCompatibleWithFeatureLine(
            '10/1/2026 2:50:04 PM (1). Step: Then "Product (create)" window is opened',
            'Feature: Production'
        ),
        false
    );
    assert.equal(
        isRunLogStepCompatibleWithFeatureLine(
            '10/1/2026 2:50:07 PM (4). Step: And While "$LineNumber$ < $ItemsCount$" 1C:Enterprise script is True Then',
            '    And While "$LineNumber$ < $ItemsCount$" 1C:Enterprise script is True Then'
        ),
        true
    );
    assert.deepEqual(extractLastStepLocation(content, {
        scenarioName: '004_Production',
        featureContent
    }), {
        featurePath: '/tmp/features/004_Production.feature',
        featureLineNumber: 4,
        iteration: 2
    });
});

test('run-log compatibility accepts English and Russian conditional and control-flow steps', () => {
    const cases: Array<[string, string]> = [
        [
            '12/21/2026 4:25:00 PM (12). Step: If number of "List" table lines is "больше" "0" Then',
            '    If number of "List" table lines is "больше" "0" Then'
        ],
        [
            '12/21/2026 4:25:01 PM (15). Шаг: Если количество строк таблицы "Список" "больше" "0" Тогда',
            '    Если количество строк таблицы "Список" "больше" "0" Тогда'
        ],
        [
            '12/21/2026 4:25:02 PM (18). Step: ElseIf flag Then',
            '    ElseIf flag Then'
        ],
        [
            '12/21/2026 4:25:03 PM (20). Step: Try',
            '    Try'
        ],
        [
            '12/21/2026 4:25:04 PM (22). Шаг: И я нажимаю кнопку "ОК"',
            '    И я нажимаю кнопку "ОК"'
        ]
    ];
    for (const [logLine, featureLine] of cases) {
        assert.equal(isRunLogStepCompatibleWithFeatureLine(logLine, featureLine), true, featureLine);
    }
    assert.equal(extractFeatureLineNumberFromRunLogLine('(12) If number of "List" table lines is "больше" "0" Then'), 12);
    assert.equal(extractFeatureLineNumberFromRunLogLine('(15) Если условие Тогда'), 15);
    assert.equal(extractFeatureLineNumberFromRunLogLine('(22) И я нажимаю кнопку "ОК"'), 22);
});
