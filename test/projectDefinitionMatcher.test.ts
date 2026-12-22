import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createLocalDefinitionId,
    createProjectDefinitionView,
    normalizeProjectDefinitionTemplate,
    type ProjectDefinition,
    type ProjectDefinitionParameter
} from '../src/projectDefinition';
import {
    compileProjectDefinitionMatcher,
    resolveProjectInvocation
} from '../src/projectDefinitionMatcher';

function makeDefinition(options: {
    id?: string;
    kind?: ProjectDefinition['kind'];
    template: string;
    parameters?: readonly ProjectDefinitionParameter[];
    sourceLabel?: string;
}): ProjectDefinition {
    return {
        id: options.id ?? 'definition-1',
        kind: options.kind ?? 'userStep',
        template: options.template,
        normalizedTemplate: normalizeProjectDefinitionTemplate(options.template),
        parameters: options.parameters ?? [],
        sourceLabel: options.sourceLabel ?? 'Library A'
    };
}

test('Turkish dotted capitals in quoted values preserve following literals and source offsets', () => {
    const matcher = compileProjectDefinitionMatcher(makeDefinition({ kind: 'builtInStep',
        template: 'And I select from the drop-down list named "%1 Name" by "%2 Text" string',
        parameters: [{ name: 'Name', index: 0, source: 'quoted' }, { name: 'Text', index: 1, source: 'quoted' }] }));
    for (const value of ['DİİB ve Geçici Kabul', '3065 s. İhraç', '4760 s. ÖTV İhraç']) {
        const line = `    And I select from the drop-down list named "TaxExemptionReason" by "${value}" string`;
        const argument = matcher.match(line)?.arguments[1];
        assert.ok(argument);
        assert.equal(argument.value, value);
        assert.equal(line.slice(argument.start, argument.end), value);
        assert.equal(matcher.match(line + ' extra'), null);
    }
});

test('recognizes a single catalog parameter supplied as the step docstring', () => {
    const clipboard = makeDefinition({ kind: 'builtInStep', template: 'And I place "%1 Line" text to the clipboard',
        parameters: [{ name: 'Line', index: 0, source: 'quoted' }] });
    const input = makeDefinition({ id: 'input', kind: 'builtInStep', template: 'And I input "%1 Value" in "%2 Field"',
        parameters: [{ name: 'Value', index: 0, source: 'quoted' }, { name: 'Field', index: 1, source: 'quoted' }] });
    const view = createProjectDefinitionView('multiline', [clipboard, input]);
    const line = 'And I place text to the clipboard';
    assert.equal(resolveProjectInvocation(view, line).kind, 'missing');
    const matched = resolveProjectInvocation(view, line, true);
    assert.equal(matched.kind, 'unique');
    if (matched.kind === 'unique') { assert.equal(matched.match.definition, clipboard); assert.deepEqual(matched.match.arguments, []); }
    assert.equal(resolveProjectInvocation(view, 'And I input in', true).kind, 'missing');
});

test('Russian keywords are interchangeable when a library definition starts with Затем', () => {
    const definition = makeDefinition({ template: 'Затем я рисую стрелку от "Картинка1" до "$Координаты$"', parameters: [
        { name: 'Картинка1', index: 0, source: 'snippet' }, { name: 'Координаты', index: 1, source: 'snippet' }
    ] });
    const matcher = compileProjectDefinitionMatcher(definition);
    for (const keyword of ['Дано', 'Допустим', 'Когда', 'Тогда', 'Затем', 'Пусть', 'То', 'И', 'А', 'Но', 'Также', 'Иначе', 'Given', 'When', 'Then', 'And', 'But']) {
        assert.ok(matcher.match(`${keyword} я рисую стрелку от "МояКартинка" до "$Точка$"`), keyword);
    }
    assert.equal(matcher.match('Дано я рисую другую стрелку от "Картинка" до "$Точка$"'), null);
});

test('normalizes line breaks and whitespace without changing the display template', () => {
    const template = '  И первая\r\n\tвторая   строка  ';
    const definition = makeDefinition({ template });

    assert.equal(definition.template, template);
    assert.equal(definition.normalizedTemplate, 'И первая вторая строка');
});

test('creates stable local ids from definition identity inputs', () => {
    const input = {
        kind: 'userStep' as const,
        sourceUri: 'file:///C:/project/steps.bsl',
        range: {
            start: { line: 4, character: 2 },
            end: { line: 8, character: 5 }
        },
        signature: 'И пользовательский шаг'
    };

    const first = createLocalDefinitionId(input);
    const second = createLocalDefinitionId({ ...input, sourceUri: 'file:\\\\C:\\project\\steps.bsl' });
    const moved = createLocalDefinitionId({
        ...input,
        range: { ...input.range, start: { line: 5, character: 2 } }
    });

    assert.match(first, /^userStep:[a-f0-9]{64}$/);
    assert.equal(second, first);
    assert.notEqual(moved, first);
});

test('matches exact nested scenarios after supported Russian and English keywords', () => {
    const definition = makeDefinition({
        kind: 'nestedScenario',
        template: 'Open form (v2.0) [admin]?',
        parameters: [
            { name: 'Entity', index: 0, source: 'snippet' },
            { name: 'Role', index: 1, source: 'snippet' }
        ]
    });
    const view = createProjectDefinitionView('view-1', [definition]);

    for (const keyword of ['And', 'Given', 'When', 'Then', 'But', 'If', 'И', 'Допустим', 'Когда', 'Тогда', 'Но', 'Если']) {
        const result = resolveProjectInvocation(view, `  * ${keyword} ${definition.template}  `);
        assert.equal(result.kind, 'unique', keyword);
        if (result.kind === 'unique') {
            assert.deepEqual(result.match.arguments, []);
        }
    }

    assert.equal(resolveProjectInvocation(view, `And ${definition.template} extra`).kind, 'missing');
    assert.equal(resolveProjectInvocation(view, `And ${definition.template} # comment`).kind, 'missing');
});

test('matches quoted parameters and preserves argument ranges in the original invocation', () => {
    const definition = makeDefinition({
        template: 'я ввожу "Имя" в поле "Значение"',
        parameters: [
            { name: 'Имя', index: 0, source: 'quoted' },
            { name: 'Значение', index: 1, source: 'quoted' }
        ]
    });
    const invocation = '  И  я ввожу "Логин"  в поле "Администратор"  ';
    const result = resolveProjectInvocation(
        createProjectDefinitionView('view-1', [definition]),
        invocation
    );

    assert.equal(result.kind, 'unique');
    if (result.kind !== 'unique') {
        return;
    }
    assert.deepEqual(result.match.arguments.map(item => item.value), ['Логин', 'Администратор']);
    assert.deepEqual(
        result.match.arguments.map(item => invocation.slice(item.start, item.end)),
        ['Логин', 'Администратор']
    );
});

test('matches Vanessa positional placeholders and outline placeholders in order', () => {
    const positional = makeDefinition({
        id: 'positional',
        template: 'И я выбираю "%1 Поле" со значением "%2 Значение"',
        parameters: [
            { name: 'Поле', index: 0, source: 'snippet' },
            { name: 'Значение', index: 1, source: 'snippet' }
        ]
    });
    const outline = makeDefinition({
        id: 'outline',
        kind: 'exportScenario',
        template: 'Открываю карточку <Имя> для <Роль>',
        parameters: [
            { name: 'Имя', index: 0, source: 'outline' },
            { name: 'Роль', index: 1, source: 'outline' }
        ]
    });

    const positionalResult = compileProjectDefinitionMatcher(positional)
        .match('Тогда я выбираю "Статус" со значением "Активен"');
    const outlineResult = compileProjectDefinitionMatcher(outline)
        .match('И Открываю карточку Контрагент для Администратор');

    assert.deepEqual(positionalResult?.arguments.map(item => item.value), ['Статус', 'Активен']);
    assert.deepEqual(outlineResult?.arguments.map(item => item.value), ['Контрагент', 'Администратор']);
});

test('accepts scenario parameter references for quoted Vanessa placeholders', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'And I save "%1 Expression" in "%2 VariableName" variable',
        parameters: [
            { name: 'Expression', index: 0, source: 'quoted' },
            { name: 'VariableName', index: 1, source: 'quoted' }
        ]
    });
    const invocation = 'And I save [Filters] in "Filters" variable';

    const match = compileProjectDefinitionMatcher(definition).match(invocation);

    assert.deepEqual(match?.arguments.map(item => item.value), ['Filters', 'Filters']);
    assert.deepEqual(
        match?.arguments.map(item => invocation.slice(item.start, item.end)),
        ['Filters', 'Filters']
    );
});

test('matches an empty quoted value for a Vanessa placeholder', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'And I repeat "%1 10" times',
        parameters: [
            { name: '10', index: 0, source: 'quoted' }
        ]
    });
    const invocation = 'And I repeat "" times';

    const result = resolveProjectInvocation(
        createProjectDefinitionView('view-empty-quoted', [definition]),
        invocation
    );

    assert.equal(result.kind, 'unique');
    if (result.kind === 'unique') {
        assert.equal(result.match.arguments[0].value, '');
        assert.equal(
            invocation.slice(
                result.match.arguments[0].start,
                result.match.arguments[0].end
            ),
            ''
        );
    }
});

test('resolves compiler loop openings to Vanessa definitions with original source ranges', () => {
    for (const [template, invocation, body] of [
        ['And I repeat "%1 Count" times', '    Do I repeat "10" times  ', 'I repeat "10" times'],
        ['И я делаю "%1 Count" раз', '    Цикл я делаю "10" раз  ', 'я делаю "10" раз'],
        ['And I repeat "%1 Count" times', '    Do And I repeat "10" times', 'I repeat "10" times']
    ]) {
        const loop = makeDefinition({ kind: 'builtInStep', template,
            parameters: [{ name: 'Count', index: 0, source: 'quoted' }] });
        const result = resolveProjectInvocation(createProjectDefinitionView('loop', [loop]), invocation);
        assert.equal(result.kind, 'unique', invocation);
        if (result.kind !== 'unique') { continue; }
        assert.equal(result.match.arguments[0].value, '10');
        assert.equal(invocation.slice(result.match.arguments[0].start, result.match.arguments[0].end), '10');
        assert.equal(invocation.slice(result.match.invocationRange.start, result.match.invocationRange.end), body);
    }
});

test('preserves Do and Цикл as part of scenario and user-step definition names', () => {
    for (const kind of ['nestedScenario', 'exportScenario', 'userStep'] as const) {
        for (const [template, invocation] of [['Do cleanup', 'And Do cleanup'], ['Цикл продаж', 'И Цикл продаж']]) {
            const item = makeDefinition({ kind, template });
            const view = createProjectDefinitionView('name', [item]);
            assert.equal(resolveProjectInvocation(view, invocation).kind, 'unique', `${kind}: ${invocation}`);
            assert.ok(compileProjectDefinitionMatcher(item).match(invocation), `${kind}: ${invocation}`);
        }
    }
});

test('matches built-in templates that already contain a compiler loop opener', () => {
    for (const [template, invocation] of [
        ['Do I repeat "%1 Count" times', 'Do I repeat "10" times'],
        ['Цикл я делаю "%1 Count" раз', 'Цикл я делаю "10" раз']
    ]) {
        const loop = makeDefinition({ kind: 'builtInStep', template,
            parameters: [{ name: 'Count', index: 0, source: 'quoted' }] });
        const result = resolveProjectInvocation(createProjectDefinitionView('explicit-loop', [loop]), invocation);
        assert.equal(result.kind, 'unique', invocation);
        if (result.kind === 'unique') {
            assert.equal(result.match.arguments[0].value, '10');
        }
    }
});

test('accepts an unquoted numeric literal for a quoted Vanessa placeholder', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'And I wait "%1 WindowName" window closing in "%2 600" seconds',
        parameters: [
            { name: 'WindowName', index: 0, source: 'quoted' },
            { name: '600', index: 1, source: 'quoted' }
        ]
    });
    const invocation = 'And I wait "ASUS RT-AC1200 (Stock level control setting) \\*" window closing in 20 seconds';

    const match = compileProjectDefinitionMatcher(definition).match(invocation);

    assert.deepEqual(match?.arguments.map(item => item.value), [
        'ASUS RT-AC1200 (Stock level control setting) \\*',
        '20'
    ]);
});

test('does not accept an unquoted non-numeric literal for a quoted Vanessa placeholder', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'And I wait "%1 WindowName" window closing in "%2 600" seconds',
        parameters: [
            { name: 'WindowName', index: 0, source: 'quoted' },
            { name: '600', index: 1, source: 'quoted' }
        ]
    });

    const match = compileProjectDefinitionMatcher(definition)
        .match('And I wait "Window" window closing in twenty seconds');

    assert.equal(match, null);
});

test('keeps escaped quotes inside a quoted Vanessa placeholder', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'Then I wait that in user messages the "%1 RequiredValue" substring will appear in "%2 30" seconds',
        parameters: [
            { name: 'RequiredValue', index: 0, source: 'quoted' },
            { name: '30', index: 1, source: 'quoted' }
        ]
    });
    const invocation = String.raw`Then I wait that in user messages the "\"Calculation method\" is required in row 1 of the \"Costs\" list." substring will appear in "5" seconds`;

    const match = compileProjectDefinitionMatcher(definition).match(invocation);

    assert.deepEqual(match?.arguments.map(item => item.value), [
        String.raw`\"Calculation method\" is required in row 1 of the \"Costs\" list.`,
        '5'
    ]);
});

test('rejects a quoted Vanessa placeholder without an unescaped closing quote', () => {
    const definition = makeDefinition({
        kind: 'builtInStep',
        template: 'And I enter "%1 Value"',
        parameters: [{ name: 'Value', index: 0, source: 'quoted' }]
    });

    const match = compileProjectDefinitionMatcher(definition)
        .match(String.raw`And I enter "unfinished\"`);

    assert.equal(match, null);
});

test('uses the next repeated literal as the boundary of each parameter', () => {
    const definition = makeDefinition({
        template: 'сравниваю <Лево> с <Право> с результатом',
        parameters: [
            { name: 'Лево', index: 0, source: 'outline' },
            { name: 'Право', index: 1, source: 'outline' }
        ]
    });

    const match = compileProjectDefinitionMatcher(definition)
        .match('И сравниваю один с два с результатом');

    assert.deepEqual(match?.arguments.map(item => item.value), ['один', 'два']);
});

test('does not collapse definitions with the same template and sorts ambiguity deterministically', () => {
    const result = resolveProjectInvocation(
        createProjectDefinitionView('view-1', [
            makeDefinition({ id: 'z', kind: 'userStep', template: 'And shared step', sourceLabel: 'Library Z' }),
            makeDefinition({ id: 'a', kind: 'builtInStep', template: 'And shared step', sourceLabel: 'Vanessa' }),
            makeDefinition({ id: 'b', kind: 'userStep', template: 'And shared step', sourceLabel: 'Library A' })
        ]),
        'And shared step'
    );

    assert.equal(result.kind, 'ambiguous');
    if (result.kind !== 'ambiguous') {
        return;
    }
    assert.deepEqual(result.matches.map(item => item.definition.id), ['a', 'b', 'z']);
});

test('normalizes an invocation once when resolving it against many definitions', () => {
    const definitions = Array.from({ length: 200 }, (_, index) => makeDefinition({
        id: `definition-${index}`,
        template: `And I execute action ${index}`
    }));
    const view = createProjectDefinitionView('large-view', definitions);

    // Populate the compiled-definition cache before observing invocation work.
    resolveProjectInvocation(view, 'And warm up matcher cache');

    const originalToLocaleLowerCase = String.prototype.toLocaleLowerCase;
    let lowercaseCalls = 0;
    String.prototype.toLocaleLowerCase = function (...args: Parameters<String['toLocaleLowerCase']>): string {
        lowercaseCalls += 1;
        return originalToLocaleLowerCase.apply(this, args);
    };
    try {
        assert.equal(
            resolveProjectInvocation(view, 'And completely unknown project step').kind,
            'missing'
        );
    } finally {
        String.prototype.toLocaleLowerCase = originalToLocaleLowerCase;
    }

    assert.equal(lowercaseCalls, 1);
});
