import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import type * as vscode from 'vscode';
import type { DriveCompletionProvider } from '../src/completionProvider';
import { ProjectDefinitionResolver } from '../src/projectDefinitionResolver';
import { buildScenarioCatalog } from '../src/scenarioCatalog';
import { createProjectDefinitionView, isUserStepAvailable, type ProjectDefinition } from '../src/projectDefinition';
import * as blockKeywordParser from '../src/blockKeywordParser';
import * as gherkinDefinitionKeywords from '../src/gherkinDefinitionKeywords';
import * as gherkinInsertionContext from '../src/gherkinInsertionContext';
import * as gherkinTableUtils from '../src/gherkinTableUtils';
import * as preparedStepStateCache from '../src/preparedStepStateCache';
import * as projectDefinitionSnippet from '../src/projectDefinitionSnippet';
import * as scenarioParameterUtils from '../src/scenarioParameterUtils';
import * as scenarioCompilerSyntax from '../src/scenarioCompilerSyntax';
import { renderFeatureTemplate } from '../src/featureTemplate';

class MarkdownString {
    public value = '';
    public constructor(value = '') { this.value = value; }
    public appendMarkdown(value: string): this { this.value += value; return this; }
    public appendCodeblock(value: string): this { this.value += value; return this; }
}

class SnippetString {
    public constructor(public value = '') {}
}

const host = {
    window: { activeTextEditor: undefined as vscode.TextEditor | undefined },
    CompletionItem: class {
        public constructor(public label: string | { label: string }, public kind: number) {}
    },
    CompletionItemKind: { Snippet: 1, Keyword: 14, Field: 5, Value: 12, Module: 8, Variable: 6 },
    CompletionList: class {
        public constructor(public items: unknown[] = [], public isIncomplete = false) {}
    },
    MarkdownString,
    SnippetString,
    Range: class {
        public constructor(
            public startLine: number, public startCharacter: number,
            public endLine: number, public endCharacter: number
        ) {}
    },
    l10n: { t: (message: string) => message },
    workspace: {
        getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
        onDidCloseTextDocument: () => ({ dispose: () => undefined })
    }
};

function loadModule(fileName: string, dependencies: Record<string, unknown>): Record<string, unknown> {
    const ts = require(path.join(process.cwd(), 'node_modules/typescript')) as typeof import('typescript');
    const moduleObject = { exports: {} as Record<string, unknown> };
    vm.runInNewContext(ts.transpileModule(
        fs.readFileSync(path.join(process.cwd(), 'src', fileName), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
    ).outputText, {
        module: moduleObject,
        exports: moduleObject.exports,
        require: (specifier: string) => specifier === './kotInteraction' ? nativeInteraction : (dependencies[specifier] ?? {}),
        console: { log: () => undefined, warn: () => undefined }
    });
    return moduleObject.exports;
}

const languageModule = loadModule('gherkinLanguage.ts', {
    vscode: host, './gherkinDefinitionKeywords': gherkinDefinitionKeywords
});
let liveFormSnapshot: any = null;
let snapshotReads = 0;
let elementReads: string[] = [];
let liveElementSnapshot: any;
const completionModule = loadModule('completionProvider.ts', {
    './projectDefinition': { isUserStepAvailable },
    './formExplorerLiveSnapshot': { loadLiveFormExplorerSnapshot: async () => { snapshotReads++; return liveFormSnapshot; },
        loadLiveFormExplorerElement: async (expected: any, path: string, isCurrent: () => boolean) => {
            if (expected.source?.adapter !== 'MCP') { return expected; }
            elementReads.push(path); return isCurrent() ? liveElementSnapshot : undefined;
        } },
    vscode: host,
    './gherkinLanguage': languageModule,
    './blockKeywordParser': blockKeywordParser,
    './gherkinInsertionContext': gherkinInsertionContext,
    './gherkinTableUtils': gherkinTableUtils,
    './preparedStepStateCache': preparedStepStateCache,
    './projectDefinitionSnippet': projectDefinitionSnippet,
    './scenarioParameterUtils': scenarioParameterUtils,
    './spprScenarioFiles.js': { readNativeScenarioMetadata: async () => ({ uri: { toString: () => 'file:///repo/meta.yaml' }, text: 'ТипФайла: Сценарий\nПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: Amount\n        Значение: 42\n' }) },
    './scenarioCompilerSyntax': scenarioCompilerSyntax
});
const Provider = completionModule.DriveCompletionProvider as new (
    context: vscode.ExtensionContext, resolver: ProjectDefinitionResolver,
    runtime?: (token: vscode.CancellationToken) => Promise<readonly import('../src/vanessaControlVariables').VanessaRuntimeVariable[]>
) => DriveCompletionProvider;

function definitions(language: 'ru' | 'en'): ProjectDefinition[] {
    const keyword = language === 'ru' ? 'И' : 'And';
    const shared = language === 'ru' ? 'общее' : 'shared';
    return [
        { id: `built:${language}`, kind: 'builtInStep', template: `${keyword} ${shared} built-in` },
        { id: `user:${language}`, kind: 'userStep', template: `${keyword} ${shared} user step`, userStepLibrary: { status: 'ready' as const, sourceDirectory: '/src' } },
        {
            id: `export:${language}`, kind: 'exportScenario', template: `${shared} export "WindowName"`,
            usageExample: `${language === 'ru' ? 'Тогда' : 'Then'} ${shared} export "Main"`,
            parameters: [{ name: 'WindowName', index: 0, source: 'quoted' as const }]
        },
        {
            id: `nested:${language}`, kind: 'nestedScenario', template: `${shared} YAML scenario`,
            parameters: [{ name: 'User', index: 0, source: 'snippet' as const }]
        }
    ].map(item => ({
        normalizedTemplate: item.template,
        parameters: [],
        language,
        sourceLabel: item.id,
        ...item
    }));
}

function createProvider(language: 'ru' | 'en', additional: ProjectDefinition[] = [],
    runtime?: (token: vscode.CancellationToken) => Promise<readonly import('../src/vanessaControlVariables').VanessaRuntimeVariable[]>): DriveCompletionProvider {
    const view = createProjectDefinitionView('shared-view', [...definitions(language), ...additional]);
    return new Provider({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
        getView: async () => view,
        onDidChangeView: () => ({ dispose: () => undefined })
    } as unknown as ProjectDefinitionResolver, runtime);
}

test('completion excludes user steps without a current build, including semantic search entries', () => {
    const ready = definitions('en').find(item => item.kind === 'userStep')!;
    const all = ['ready', 'sourceOnly', 'uncompiled', 'stale'].map(status => ({ ...ready,
        id: status, template: `And ${status}`, normalizedTemplate: `And ${status}`,
        userStepLibrary: { status, sourceDirectory: '/src' }
    })) as ProjectDefinition[];
    const state = (createProvider('en') as any).buildGherkinCompletionState(createProjectDefinitionView('builds', all), true);
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].label, 'And ready');
    assert.equal(state.semanticEntries.length, 1);
});

function document(language: 'ru' | 'en', kind: 'feature' | 'export' | 'yaml', semantic = false): vscode.TextDocument {
    const query = language === 'ru' ? 'общее' : 'shared';
    const keyword = language === 'ru' ? 'И' : 'And';
    const step = `    ${keyword} ${semantic ? '!' : ''}${query}`;
    const lines = kind === 'yaml'
        ? ['ТипФайла: "Сценарий"', `#language: ${language}`, 'ТекстСценария: |', step]
        : [
            `#language: ${language}`,
            ...(kind === 'export' ? ['@ExportScenarios'] : []),
            `${language === 'ru' ? 'Функционал' : 'Feature'}: Project`,
            `${language === 'ru' ? 'Сценарий' : 'Scenario'}: Caller`, step
        ];
    const fileName = `/repo/${kind === 'yaml' ? 'scen.yaml' : `${kind}.feature`}`;
    return {
        fileName,
        uri: { fsPath: fileName, toString: () => `file://${fileName}` },
        languageId: kind === 'yaml' ? 'yaml' : 'feature',
        version: 1,
        lineCount: lines.length,
        getText: () => lines.join('\n'),
        lineAt: (line: number) => ({ text: lines[line] })
    } as unknown as vscode.TextDocument;
}

async function complete(
    provider: DriveCompletionProvider, target: vscode.TextDocument, position?: vscode.Position
): Promise<vscode.CompletionItem[]> {
    const line = target.lineCount - 1;
    const result = await provider.provideCompletionItems(
        target, position ?? { line, character: target.lineAt(line).text.length } as vscode.Position,
        { isCancellationRequested: false } as vscode.CancellationToken, {} as vscode.CompletionContext
    );
    return Array.isArray(result) ? result : result.items;
}

function sourceKinds(items: readonly vscode.CompletionItem[]): string[] {
    return Array.from(items, item => item.detail?.split(' - ')[0] ?? '').sort();
}

function withScenarioText(
    language: 'ru' | 'en', kind: 'feature' | 'export' | 'yaml', text: string
): vscode.TextDocument {
    const original = document(language, kind);
    const lines = original.getText().split('\n').slice(0, -1).concat(text.split('\n'));
    return {
        ...original,
        lineCount: lines.length,
        getText: () => lines.join('\n'),
        lineAt: (index: number) => ({ text: lines[index] })
    } as unknown as vscode.TextDocument;
}

function keywordItems(items: readonly vscode.CompletionItem[]): vscode.CompletionItem[] {
    return items.filter(item => item.kind === host.CompletionItemKind.Keyword);
}

for (const kind of ['feature', 'export', 'yaml'] as const) {
    test(`${kind} omits branches and directives outside conditions on a blank scenario line`, async () => {
        const items = keywordItems(await complete(createProvider('en'), withScenarioText('en', kind, '    ')));
        const labels = items.map(item => item.label);
        assert.ok(!labels.some(label => /^(?:#|Else|Иначе)/u.test(String(label))));
        for (const label of ['Try', 'Except']) {
            assert.ok(labels.includes(label), `${label} should be offered`);
        }
        for (const label of ['EndIf', 'EndTry', 'EndDo', 'КонецЕсли', 'КонецПопытки', 'КонецЦикла']) {
            assert.equal(labels.includes(label), kind === 'yaml', `${label} is YAML only`);
        }
    });
}

for (const [prefix, expected] of [
    ['el', ['Else', 'ElseIf']], ['tR', ['Try']], ['ex', ['Except']],
    ['Ина', ['Иначе', 'ИначеЕсли']], ['Поп', ['Попытка']], ['Иск', ['Исключение']]
] as const) {
    test(`control completion filters the keyword prefix ${prefix} without adding a Gherkin step prefix`, async () => {
        const opening = prefix === 'Ина' ? 'Если готово Тогда' : 'If ready Then';
        const items = keywordItems(await complete(createProvider('en'), withScenarioText('en', 'feature', `\t\t${opening}\n\t\t${prefix}`)));
        assert.deepEqual(Array.from(items, item => item.label).sort(), [...expected].sort());
        for (const item of items) {
            const value = typeof item.insertText === 'string' ? item.insertText : (item.insertText as SnippetString).value;
            assert.ok(value.startsWith(String(item.label)));
            assert.doesNotMatch(value, /^(?:And|И)\s/u);
            assert.equal((item.range as unknown as { startCharacter: number }).startCharacter, 2);
        }
    });
}

test('ElseIf inserts an editable condition and Then without disturbing the existing indentation', async () => {
    const items = keywordItems(await complete(createProvider('en'), withScenarioText('en', 'yaml', '        If ready Then\n        ElseI')));
    const item = items.find(candidate => candidate.label === 'ElseIf');
    assert.ok(item);
    assert.equal((item.insertText as SnippetString).value, 'ElseIf ${1:condition} Then');
    assert.equal((item.range as unknown as { startCharacter: number }).startCharacter, 8);
});

test('Russian control snippets keep their native spelling and editable condition', async () => {
    const items = keywordItems(await complete(createProvider('ru'), withScenarioText('ru', 'yaml', '    Если готово Тогда\n    ИначеЕ')));
    assert.equal(items.length, 1);
    assert.equal(items[0].label, 'ИначеЕсли');
    assert.equal((items[0].insertText as SnippetString).value, 'ИначеЕсли ${1:условие} Тогда');
});

test('control completion replaces the entire partial word when the cursor is inside it', async () => {
    const target = withScenarioText('en', 'feature', '        If ready Then\n        Else');
    const items = keywordItems(await complete(createProvider('en'), target, { line: 4, character: 10 } as vscode.Position));
    const item = items.find(candidate => candidate.label === 'Else');
    assert.ok(item);
    const range = item.range as unknown as { startCharacter: number; endCharacter: number };
    const original = target.lineAt(4).text;
    assert.equal(original.slice(0, range.startCharacter) + item.insertText + original.slice(range.endCharacter), '        Else');
});

for (const kind of ['feature', 'yaml'] as const) {
    test(`${kind} infers scenario indentation when inserting a control keyword on an empty line`, async () => {
        const target = withScenarioText('en', kind, '        Given ready\n');
        const items = keywordItems(await complete(createProvider('en'), target));
        const insert = items.find(item => item.label === 'Try')?.insertText;
        if (kind === 'feature') { assert.equal(insert, '        Try'); }
        else { assert.equal((insert as SnippetString).value, '        Try\n            $1\n        Except\n            $0\n        EndTry'); }
    });

    test(`${kind} does not replace an existing step keyword when completion is invoked before it`, async () => {
        const target = withScenarioText('en', kind, '    And ready');
        const items = keywordItems(await complete(createProvider('en'), target, {
            line: target.lineCount - 1, character: 4
        } as vscode.Position));
        assert.equal(items.some(item => item.label === 'Try'), false);
    });

    test(`${kind} resumes control completion after a closed docstring`, async () => {
        const target = withScenarioText('en', kind, '    Given ready\n    """\n    Try\n    """\n    Tr');
        const items = keywordItems(await complete(createProvider('en'), target));
        assert.deepEqual(Array.from(items, item => item.label), ['Try']);
    });
}

test('control completion stays out of YAML settings and fields after the scenario block', async () => {
    const target = withScenarioText('en', 'yaml', '    Given ready\nПараметрыСценария:\n    Tr');
    assert.equal(keywordItems(await complete(createProvider('en'), target)).length, 0);
    const text = 'ТипФайла: НастройкаТеста\nТекстСценария: |\n    Tr';
    const lines = text.split('\n');
    const setting = { ...target, lineCount: lines.length, getText: () => text, lineAt: (index: number) => ({ text: lines[index] }) } as unknown as vscode.TextDocument;
    assert.equal(keywordItems(await complete(createProvider('en'), setting)).length, 0);
});

test('YAML closing constructs complete their prefix and are absent from feature files', async () => {
    for (const kind of ['yaml', 'feature', 'export'] as const) {
        const items = keywordItems(await complete(createProvider('en'), withScenarioText('en', kind, '    End')));
        assert.deepEqual(Array.from(items, item => item.label).sort(), kind === 'yaml' ? ['EndDo', 'EndIf', 'EndTry'] : []);
    }
});

test('YAML preprocessor completion uses Russian compiler directives and stays out of feature files', async () => {
    const items = keywordItems(await complete(createProvider('en'), withScenarioText('en', 'yaml', '    #')));
    assert.deepEqual(Array.from(items, item => item.label).sort(), ['#Если', '#КонецЕсли']);
    const conditional = items.find(item => item.label === '#Если')!;
    assert.equal((conditional.insertText as SnippetString).value, '#Если ${1:условие} Тогда\n    $0\n#КонецЕсли');
    assert.equal(items.find(item => item.label === '#КонецЕсли')!.insertText, '#КонецЕсли');
    assert.equal(keywordItems(await complete(createProvider('en'), withScenarioText('en', 'feature', '    #И'))).some(item => String(item.label).startsWith('#')), false);
    assert.equal(keywordItems(await complete(createProvider('en'), withScenarioText('en', 'yaml', '    /*\n    #И'))).length, 0);
});

function branchLabels(items: vscode.CompletionItem[]): string[] {
    return Array.from(keywordItems(items), item => String(item.label)).filter(label => /^#?(?:Else|Иначе)/u.test(label)).sort();
}

for (const kind of ['native', 'yaml', 'feature', 'export'] as const) {
    function scenario(text: string): vscode.TextDocument {
        if (kind !== 'native') { return withScenarioText('en', kind, text); }
        const lines = text.split('\n');
        return { ...document('en', 'feature'), fileName: '/repo/scen.feature',
            uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
            getText: () => text, lineCount: lines.length, lineAt: (index: number) => ({ text: lines[index] }) } as vscode.TextDocument;
    }

    test(`${kind} offers only branches matching the innermost condition and aligns them with its opening`, async () => {
        const provider = createProvider('en');
        const opening = '    If it is Web client Then\n        Если готово Тогда\n            ';
        const items = await complete(provider, scenario(opening));
        assert.deepEqual(branchLabels(items), ['Иначе', 'ИначеЕсли']);
        assert.ok(!items.some(item => String(item.label).startsWith('#')));
        const branch = items.find(item => item.label === 'ИначеЕсли')!;
        assert.equal((branch.range as unknown as { startCharacter: number }).startCharacter, 0);
        assert.equal((branch.insertText as SnippetString).value, '        ИначеЕсли ${1:условие} Тогда');
        assert.deepEqual(branchLabels(await complete(provider, scenario(opening + 'El'))), []);
        const closed = kind === 'native' || kind === 'yaml' ? '        КонецЕсли' : '        And next';
        const outer = scenario(opening + 'И шаг\n' + closed + '\n    El');
        assert.deepEqual(branchLabels(await complete(provider, outer)), ['Else', 'ElseIf']);
    });

    test(`${kind} suppresses duplicate Else and allows ElseIf before a later branch`, async () => {
        const provider = createProvider('en');
        const text = '    If ready Then\n    ElseIf pending Then\n        And step\n        ';
        const target = scenario(text + '\n    Else\n        ');
        assert.deepEqual(branchLabels(await complete(provider, target)), []);
        const before = { line: target.lineCount - 3, character: 8 } as vscode.Position;
        assert.deepEqual(branchLabels(await complete(provider, target, before)), ['ElseIf']);
        assert.deepEqual(branchLabels(await complete(provider, scenario(text))), ['Else', 'ElseIf']);
    });

    if (kind === 'native' || kind === 'yaml') {
        test(`${kind} gates preprocessor branches on # even in a nested English condition`, async () => {
            const provider = createProvider('en');
            const opening = '    If ready Then\n        #Если Истина Тогда\n            ';
            const blank = await complete(provider, scenario(opening));
            assert.ok(!blank.some(item => String(item.label).startsWith('#')));
            assert.deepEqual(branchLabels(blank), []);
            const items = await complete(provider, scenario(opening + '#'));
            assert.deepEqual(branchLabels(items), ['#Иначе', '#ИначеЕсли']);
            assert.ok(items.every(item => String(item.label).startsWith('#')));
            const partial = await complete(provider, scenario(opening + '#иначее'));
            assert.equal(partial.length, 1);
            assert.equal((partial[0].insertText as SnippetString).value, '        #ИначеЕсли ${1:условие} Тогда');
            assert.deepEqual(branchLabels(await complete(provider, scenario(opening + 'And step\n        #Иначе\n            #'))), []);
            assert.deepEqual(branchLabels(await complete(provider, scenario(opening + 'And step\n        #КонецЕсли\n        '))), ['Else', 'ElseIf']);
            const closed = scenario('    If ready Then\n    EndIf\n    """\n    If ignored Then\n    """\n    ');
            assert.deepEqual(branchLabels(await complete(provider, closed)), []);
        });
    }
}

test('returned parameter completion uses the child parameter and saved variable aliases', async () => {
    const child: ProjectDefinition = {
        id: 'child', kind: 'nestedScenario', template: 'Child', normalizedTemplate: 'Child', sourceLabel: 'YAML',
        parameters: [{ name: 'Result', index: 0, source: 'snippet' }]
    };
    const target = withScenarioText('en', 'yaml', '    And Child\n        Rows =\n            | Name |\n        Return Re');
    const items = await complete(createProvider('en', [child]), target);
    assert.deepEqual(Array.from(items, item => item.label), ['Result']);
    assert.equal(items[0].insertText, 'Result');
    const aliasSource = 'ПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: "SameHeaderParameter"\n        Значение: ""\n';
    const alias = withScenarioText('en', 'yaml', '    And I save "1" in "Saved" variable\n    And Child\n        Return Result as Sa');
    const text = alias.getText().replace('ТекстСценария:', `${aliasSource}ТекстСценария:`);
    const lines = text.split('\n');
    const local = { ...alias, getText: () => text, lineCount: lines.length, lineAt: (line: number) => ({ text: lines[line] }) } as unknown as vscode.TextDocument;
    assert.deepEqual(Array.from(await complete(createProvider('en', [child]), local), item => item.label), ['Saved']);
});

test('returned aliases complete as Vanessa variables after the call without a YAML header parameter', async () => {
    for (const binding of ['Return Result as Saved', 'Возврат Result как Saved', 'Result = Saved']) {
        const target = withScenarioText('en', 'yaml', `    /*\n    Return Result as Ignored\n    */\n    And Child\n        ${binding}\n    And I input "$Sa`);
        const items = await complete(createProvider('en'), target);
        assert.ok(items.some(item => item.insertText === '$Saved$'), binding);
        assert.ok(!items.some(item => item.insertText === '$Ignored$'), binding);
    }
});

test('table and docstring parameter substitutions still complete while step suggestions are excluded', async () => {
    for (const body of ['    | [Te', '    """\n    [Te']) {
        const target = withScenarioText('en', 'yaml', body);
        const text = target.getText().replace('ТекстСценария:', 'ПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: "Text"\n        Значение: "x"\nТекстСценария:');
        const lines = text.split('\n');
        const local = { ...target, getText: () => text, lineCount: lines.length, lineAt: (line: number) => ({ text: lines[line] }) } as unknown as vscode.TextDocument;
        assert.ok((await complete(createProvider('en'), local)).some(item => typeof item.label === 'object' && item.label.label === '[Text]'), body);
    }
});

for (const semantic of [false, true]) {
    test(`${semantic ? 'semantic' : 'direct'} conditional step snippets add EndIf only in YAML`, async () => {
        const conditional: ProjectDefinition = {
            id: 'condition', kind: 'builtInStep', language: 'en',
            template: 'If I check "value" Then', normalizedTemplate: 'If I check "value" Then',
            parameters: [], sourceLabel: 'Vanessa'
        };
        for (const kind of ['feature', 'export', 'yaml'] as const) {
            const target = withScenarioText('en', kind, `    ${semantic ? '!check' : 'If I check'}`);
            const items = await complete(createProvider('en', [conditional]), target);
            const item = items.find(candidate => candidate.label === 'If I check "value" Then');
            assert.ok(item, kind);
            const value = typeof item.insertText === 'string' ? item.insertText : (item.insertText as SnippetString).value;
            assert.equal(value.includes('EndIf'), kind === 'yaml', kind);
        }
    });
}

for (const kind of ['feature', 'yaml'] as const) {
    for (const text of ['    And El', '    # Try', '    @Try', '    | Try |', '    // Try', '    """\n    Tr', '    ```\n    Tr']) {
        test(`${kind} does not suggest control constructs inside step text, comments, tags, tables or doc strings: ${JSON.stringify(text)}`, async () => {
            assert.equal(keywordItems(await complete(createProvider('en'), withScenarioText('en', kind, text)))
                .some(item => item.label === 'Try' || item.label === 'Else'), false);
        });
    }
}

const featureSources = ['Export Scenario (1C)', 'Gherkin Step (1C)', 'User Step (1C)'];

for (const semantic of [false, true]) {
    for (const [language, template, query, yamlSnippet] of [
        ['en', 'And I repeat "%1 Count" times', 'And I repeat', 'Do I repeat "${1}" times\n    $0\nEndDo'],
        ['en', 'And While "%1 Condition" 1C:Enterprise script is True I do', 'And While', 'Do While "${1}" 1C:Enterprise script is True I do\n    $0\nEndDo'],
        ['ru', 'И я делаю "%1 Количество" раз', 'И я делаю', 'Цикл я делаю "${1}" раз\n    $0\nКонецЦикла']
    ] as const) {
        test(`${semantic ? 'semantic' : 'direct'} completion adapts ${template} only in YAML`, async () => {
            const loop: ProjectDefinition = {
                id: 'loop', kind: 'builtInStep', language, template, normalizedTemplate: template,
                parameters: [], sourceLabel: 'Vanessa'
            };
            for (const kind of ['yaml', 'feature', 'export'] as const) {
                const text = semantic ? `!${query.replace(/^(?:And|И) /u, '')}` : query;
                const target = withScenarioText(language, kind, `    ${text}`);
                const items = await complete(createProvider(language, [loop]), target);
                const item = items.find(candidate => candidate.detail?.includes('· Vanessa'));
                assert.ok(item, kind);
                const value = typeof item.insertText === 'string' ? item.insertText : (item.insertText as SnippetString).value;
                const nativeSnippet = language === 'ru'
                    ? 'И я делаю "${1}" раз'
                    : query === 'And While'
                        ? 'And While "${1}" 1C:Enterprise script is True I do'
                        : 'And I repeat "${1}" times';
                assert.equal(value, kind === 'yaml' ? yamlSnippet : nativeSnippet, kind);
            }
        });
    }
}

const yamlSources = ['Export Scenario (1C)', 'Gherkin Step (1C)', 'Nested Scenario (1C)', 'User Step (1C)'];

test('generated English Functionality declaration enables scenario and background structure completion', async () => {
    const source = renderFeatureTemplate({ language: 'en', featureTitle: 'Order validation', scenarioTitle: 'Create order' });
    const lines = source.split('\n');
    const line = lines.findIndex(value => value.startsWith('Functionality:')) + 1;
    const target = {
        ...document('en', 'feature'),
        lineCount: lines.length,
        getText: () => source,
        lineAt: (index: number) => ({ text: lines[index] })
    } as unknown as vscode.TextDocument;
    const result = await createProvider('en').provideCompletionItems(
        target, { line, character: 0 } as vscode.Position,
        { isCancellationRequested: false } as vscode.CancellationToken, {} as vscode.CompletionContext
    );
    const items = Array.isArray(result) ? result : result.items;
    assert.deepEqual(Array.from(items, item => item.label), ['Scenario', 'Scenario Outline', 'Background']);
});

for (const language of ['en', 'ru'] as const) {
    for (const kind of ['feature', 'export'] as const) {
        for (const semantic of [false, true]) {
            test(`${language} ${kind} ${semantic ? 'semantic' : 'direct'} completion excludes YAML scenarios and retains Vanessa, user and export steps`, async () => {
                const items = await complete(createProvider(language), document(language, kind, semantic));
                assert.deepEqual(sourceKinds(items), featureSources);
                const exported = items.find(item => item.detail?.startsWith('Export Scenario'));
                assert.ok(exported);
                assert.match((exported.insertText as SnippetString).value, /"\$\{1:WindowName\}"/u);
            });
        }
    }
}

for (const semantic of [false, true]) {
    for (const first of ['feature', 'yaml'] as const) {
        test(`${semantic ? 'semantic' : 'direct'} completion keeps document source rules when shared cache is populated by ${first}`, async () => {
            const provider = createProvider('en');
            const order = first === 'feature' ? ['feature', 'yaml', 'export', 'yaml'] as const
                : ['yaml', 'feature', 'yaml', 'export'] as const;
            for (const kind of order) {
                const items = await complete(provider, document('en', kind, semantic));
                assert.deepEqual(sourceKinds(items), kind === 'yaml' ? yamlSources : featureSources, kind);
                if (kind === 'yaml') {
                    const nested = items.find(item => item.detail?.startsWith('Nested Scenario'));
                    assert.ok(nested);
                    assert.match((nested.insertText as SnippetString).value, /^And shared YAML scenario\n\s+User\s+= \$\{1:/u);
                }
            }
        });
    }
}

function argumentTarget(text: string, kind: 'feature' | 'yaml' = 'feature') {
    const character = text.indexOf('|'); const line = '    ' + text.replace('|', '');
    const source = withScenarioText('en', kind, line);
    return { source, position: { line: source.lineCount - 1, character: character + 4 } as vscode.Position };
}

test('step completion preserves a filled argument and suggests the remaining arguments', async () => {
    const template = 'And I enter "%1 Value" into field "%2 Field"';
    const provider = createProvider('en', [{ id: 'input', kind: 'builtInStep', template, normalizedTemplate: template,
        language: 'en', sourceLabel: 'Catalog', parameters: [] }]);
    for (const kind of ['feature', 'yaml'] as const) {
        for (const [input, expected] of [
            ['"Customer $Name$"', '"Customer \\$Name\\$"'],
            ["'Text with \"quotes\"'", "'Text with \"quotes\"'"],
            ['12', '12'],
            ['[Customer]', '[Customer]']
        ]) {
            const target = argumentTarget(`And I enter ${input} into f|`, kind);
            const items = await complete(provider, target.source, target.position);
            const item = items.find(candidate => typeof candidate.label === 'string' && candidate.label.includes('I enter'));
            assert.ok(item, input);
            assert.equal((item.insertText as SnippetString).value, 'And I enter ' + expected + ' into field "${2}"');
        }
    }
});

test('variable completion includes the connected Vanessa context and respects the dollar scope', async () => {
    let reads = 0;
    const provider = createProvider('en', [], async () => {
        reads++;
        return [{ scope: 'local', name: 'Current', representation: 'local' },
            { scope: 'global', name: 'Current', representation: 'global' }];
    });
    const local = argumentTarget('And I enter "$Cur|"');
    const both = await complete(provider, local.source, local.position);
    assert.deepEqual(Array.from(both, item => item.insertText), ['$Current$', '$$Current$$']);
    const global = argumentTarget('And I enter "$$Cur|"');
    const onlyGlobal = await complete(provider, global.source, global.position);
    assert.deepEqual(Array.from(onlyGlobal, item => item.insertText), ['$$Current$$']);
    const step = argumentTarget('And shared|');
    await complete(provider, step.source, step.position);
    assert.equal(reads, 2);
});
const formSnapshot = { snapshot: { form: { title: 'Primary chart of accounts' }, elements: [
    { path: 'Description', name: 'Description', title: 'Description', kind: 'InputField', valuePreview: 'Revenue', children: [] },
    { path: 'Unrelated', name: 'Unrelated', title: 'Unrelated', kind: 'InputField', valuePreview: 'Irrelevant', children: [] },
    { path: 'FormCreate', name: 'FormCreate', title: 'Create', kind: 'Button', children: [] }], tables: [{ name: 'Items', tableData: { columns: ['Quantity'], rows: [['10']] } }], attributes: [] } };

test('live field suggestions resolve only the selected value without changing its label, ordering or insertion', async () => {
    const snapshot = { ...formSnapshot.snapshot, source: { adapter: 'MCP' }, elements: formSnapshot.snapshot.elements.map(row => ({ ...row, valuePreview: undefined })) };
    liveFormSnapshot = { snapshot }; elementReads = [];
    liveElementSnapshot = { ...snapshot, elements: snapshot.elements.map(row => ({ ...row, valuePreview: row.path === 'Description' ? 'Christopher Montana' : undefined })) };
    try {
        const provider = createProvider('en');
        const target = argumentTarget('Then form element named "Description|" became equal to "" by template');
        const items = await complete(provider, target.source, target.position);
        assert.deepEqual(elementReads, [], 'building the list never reads values for every field');
        const item = items.find(item => typeof item.label !== 'string' && item.label.label === 'Description')!;
        assert.ok(item); assert.equal((item.label as any).description, undefined);
        const label = item.label, insertText = item.insertText, range = item.range, sortText = item.sortText;
        await provider.resolveCompletionItem(item, { isCancellationRequested: false } as vscode.CancellationToken);
        assert.deepEqual(elementReads, ['Description']);
        assert.equal(item.detail, 'Form field', 'the card heading must not duplicate the value');
        assert.match((item.documentation as MarkdownString).value, /Christopher Montana/u);
        assert.equal(item.label, label); assert.equal(item.insertText, insertText); assert.equal(item.range, range); assert.equal(item.sortText, sortText);
        await provider.resolveCompletionItem(item, { isCancellationRequested: true } as vscode.CancellationToken);
        assert.equal(elementReads.length, 1, 'canceled selection never requests another field value');
        liveElementSnapshot.elements[0].valuePreview = '';
        await provider.resolveCompletionItem(item, { isCancellationRequested: false } as vscode.CancellationToken);
        assert.match((item.documentation as MarkdownString).value, /Empty value/u);
    } finally { liveFormSnapshot = null; liveElementSnapshot = undefined; }
});

test('cached field values stay in the documentation and are not duplicated in the suggestion row or heading', async () => {
    const snapshot = { ...formSnapshot.snapshot, source: { adapter: 'MCP' } };
    liveFormSnapshot = { snapshot }; elementReads = [];
    liveElementSnapshot = { ...snapshot, elements: snapshot.elements.map(row => ({ ...row, valuePreview: row.path === 'Description' ? 'New\nvalue' : row.valuePreview })) };
    try {
        const provider = createProvider('en');
        const target = argumentTarget('Then form element named "|" became equal to "" by template');
        const items = await complete(provider, target.source, target.position);
        const item = items.find(item => typeof item.label !== 'string' && item.label.label === 'Description')!;
        assert.ok(item); assert.equal((item.label as any).description, undefined);
        assert.equal(item.detail, 'Form field');
        assert.match((item.documentation as MarkdownString).value, /Revenue/u);
        await provider.resolveCompletionItem(item, { isCancellationRequested: false } as vscode.CancellationToken);
        assert.equal((item.label as any).description, undefined);
        assert.equal(item.detail, 'Form field');
        assert.match((item.documentation as MarkdownString).value, /New\nvalue/u);
        assert.doesNotMatch((item.documentation as MarkdownString).value, /Revenue/u);
        assert.equal((item.documentation as MarkdownString).value.split('New\nvalue').length, 2, 'the value appears only once');
    } finally { liveFormSnapshot = null; liveElementSnapshot = undefined; }
});

test('the value argument reads only its referenced live field and suggests its current value', async () => {
    const snapshot = { ...formSnapshot.snapshot, source: { adapter: 'MCP' } };
    liveFormSnapshot = { snapshot }; elementReads = [];
    liveElementSnapshot = { ...snapshot, elements: snapshot.elements.map(row => ({ ...row, valuePreview: row.path === 'Description' ? 'Current value' : row.valuePreview })) };
    try {
        const target = argumentTarget('And I input "|" text in the field named "Description"');
        const items = await complete(createProvider('en'), target.source, target.position);
        assert.deepEqual(elementReads, ['Description']);
        assert.ok(items.some(item => typeof item.label === 'string' ? item.label === 'Current value' : item.label.label === 'Current value'));
        assert.ok(!items.some(item => typeof item.label === 'string' ? item.label === 'Revenue' : item.label.label === 'Revenue'));
        liveElementSnapshot = undefined;
        assert.equal((await complete(createProvider('en'), target.source, target.position)).length, 0, 'a rejected live read must not suggest a previous client value');
    } finally { liveFormSnapshot = null; liveElementSnapshot = undefined; }
});

test('quoted argument completion never falls through to step suggestions, including final or unclosed arguments', async () => {
    for (const kind of ['feature', 'yaml'] as const) {
        for (const text of ['And "sh|ared"', 'And "sh|ared', 'And I wait "10|" seconds']) {
            const { source, position } = argumentTarget(text, kind);
            const provider = createProvider('en'); let catalogReads = 0;
            const resolver = (provider as any).definitionResolver; const getView = resolver.getView;
            resolver.getView = async (...args: any[]) => { catalogReads++; return getView(...args); };
            assert.equal((await complete(provider, source, position)).length, 0, text);
            assert.equal(catalogReads, 0, 'argument completion must not query the step catalog');
        }
    }
});

test('Form Explorer suggests only values for an explicitly identified argument', async () => {
    liveFormSnapshot = formSnapshot;
    try {
        for (const kind of ['feature', 'yaml'] as const) {
            for (const text of [
                'And I wait "Primary chart of accounts" window opening in "|" seconds',
                'And Delay "|"', 'And I select "Revenue" value from the field named "Description" within "|" seconds',
                'And custom step "|" and "Description" field', 'And custom field step "Description" and "|"',
                'And I input "|" text in the field named "Missing"'
            ]) {
                const { source, position } = argumentTarget(text, kind);
                assert.equal((await complete(createProvider('en'), source, position)).length, 0, `${kind}: ${text}`);
            }
            for (const [text, expected, excluded] of [
                ['And I wait "|" window opening in "10" seconds', 'Primary chart of accounts', 'Revenue'],
                ['And I input "|" text in the field named "Description"', 'Revenue', 'Irrelevant'],
                ['And I click the button named "|"', 'FormCreate', 'Description'],
                ['И я жду открытия окна "|"', 'Primary chart of accounts', 'Revenue'],
                ['И я ввожу "|" текст в поле с именем "Description"', 'Revenue', 'Irrelevant'],
                ['И я нажимаю на "|" кнопку', 'Create', 'Description'],
                ['Then "|" реквизит формы', 'Description', 'FormCreate'],
                ['And in the table "|" I go to first row', 'Items', 'Revenue'],
                ['Then in table "Items" field named "Quantity" became equal to "|"', '10', 'Irrelevant']
            ]) {
                const { source, position } = argumentTarget(text, kind); const items = await complete(createProvider('en'), source, position);
                const values = items.map((item: any) => typeof item.label === 'string' ? item.label : item.label.label);
                assert.ok(values.includes(expected), text); assert.ok(!values.includes(excluded), text);
            }
        }
        snapshotReads = 0; const timeout = argumentTarget('And I wait "Name" window opening in "|" seconds');
        await complete(createProvider('en'), timeout.source, timeout.position); assert.equal(snapshotReads, 0, 'unrelated arguments do not read the form snapshot');
    } finally { liveFormSnapshot = null; }
});

test('MCP form hierarchy supplies table and column references even without captured UI table rows', async () => {
    liveFormSnapshot = { snapshot: { ...formSnapshot.snapshot, tables: [], elements: [{ path: 'Form.Group', name: 'Group', kind: 'group', children: [
        { path: 'Form.Group.Lines', name: 'Lines', title: 'Order lines', kind: 'table', children: [
            { path: 'Form.Group.Lines.Qty', name: 'Qty', title: 'Quantity', kind: 'field', children: [] }
        ] }, { path: 'Form.Group.Accepted', name: 'Accepted', title: 'Accepted', kind: 'checkbox', children: [] }
    ] }] } };
    try {
        for (const [text, expected] of [
            ['And in the table "|" I go to first row', 'Order lines'],
            ['And in table "Lines" field named "|" became equal to "10"', 'Qty'],
            ['And I set checkbox named "|"', 'Accepted']
        ]) {
            const { source, position } = argumentTarget(text); const items = await complete(createProvider('en'), source, position);
            const values = items.map((item: any) => typeof item.label === 'string' ? item.label : item.label.label);
            assert.ok(values.includes(expected), text);
        }
    } finally { liveFormSnapshot = null; }
});


test('native SPPR fragments offer compiler scenarios, exports and Vanessa steps without a Feature header', async () => {
    const base = document('en', 'feature'); const lines = ['And shared'];
    const target = { ...base, fileName: '/repo/scen.feature', uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
        getText: () => lines.join('\n'), lineCount: lines.length, lineAt: (index: number) => ({ text: lines[index] }) } as vscode.TextDocument;
    const items = await complete(createProvider('en'), target);
    assert.ok(items.some(item => String(typeof item.label === 'string' ? item.label : item.label.label).includes('YAML scenario')));
    assert.ok(items.some(item => item.detail?.includes('built'))); assert.ok(items.some(item => item.detail?.includes('export')));
});

test('SPPR completion offers main scenarios with parameter snippets and return names only in compiler sources', async t => {
    const name = 'I_start_my_first_launch_templates';
    const mainUri = { toString: () => 'file:///repo/main/meta.yaml' } as vscode.Uri;
    const scenarios = buildScenarioCatalog([
        { name, yamlFileUri: mainUri, relativePath: 'main', hasTestSettings: true, parameters: ['Amount', 'Result'],
            parameterDefaults: { Amount: '42', Result: '"Result"' } },
        { name: `${name}_process`, kind: 'process', yamlFileUri: { toString: () => 'file:///repo/process/meta.yaml' } as vscode.Uri,
            relativePath: 'process', hasTestSettings: true }
    ]);
    const subscribe = () => ({ dispose() {} });
    const resolver = new ProjectDefinitionResolver({
        local: { getSnapshot: () => null, ensureReady: async () => { throw new Error('No local definitions'); }, onDidChangeSnapshot: subscribe },
        scenarios: { getScenarioCatalog: () => scenarios, ensureFreshScenarioCatalog: async () => scenarios, onDidUpdateScenarioCatalog: subscribe },
        steps: { getCatalog: async () => ({ identity: 'empty', source: 'local', catalogVersion: 'test', steps: [] }), onDidChangeCatalog: subscribe }
    });
    t.after(() => resolver.dispose());
    const provider = new Provider({ subscriptions: [] } as unknown as vscode.ExtensionContext, resolver);
    const mainItems = (items: readonly vscode.CompletionItem[]) => items.filter(item => item.detail?.startsWith('Main Scenario (1C)'));
    for (const query of ['And I_start_my_first', 'And !launch templates']) {
        const target = withScenarioText('en', 'yaml', `    ${query}`);
        const native = { ...target, fileName: '/repo/scen.feature', uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
            getText: () => query, lineCount: 1, lineAt: () => ({ text: query }) } as unknown as vscode.TextDocument;
        for (const source of [target, native]) {
            const items = mainItems(await complete(provider, source));
            assert.equal(items.length, 1, query);
            assert.match((items[0].insertText as SnippetString).value, /^And I_start_my_first_launch_templates\n    Amount = \$\{1:42\}\n    Result = \$\{2:"Result"\}$/u);
        }
        for (const kind of ['feature', 'export'] as const) {
            assert.equal(mainItems(await complete(provider, withScenarioText('en', kind, `    ${query}`))).length, 0);
        }
    }
    const returned = await complete(provider, withScenarioText('en', 'yaml', `    And ${name}\n        Return Res`));
    assert.deepEqual(Array.from(returned, item => item.label), ['Result']);
});


test('native SPPR completes Попытка with both branches and the compiler delimiter', async () => {
    const line = '    Поп';
    const target = { ...document('ru', 'feature'), fileName: '/repo/scen.feature',
        uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
        getText: () => line, lineCount: 1, lineAt: () => ({ text: line }) } as vscode.TextDocument;
    const items = keywordItems(await complete(createProvider('ru'), target));
    assert.equal((items.find(item => item.label === 'Попытка')?.insertText as SnippetString).value,
        'Попытка\n    $1\nИсключение\n    $0\nКонецПопытки');
});

test('native SPPR bracket completions read parameter defaults from meta.yaml', async () => {
    const base = document('en', 'feature'); const line = 'And I use "[A';
    const target = { ...base, fileName: '/repo/scen.feature', uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
        getText: () => line, lineCount: 1, lineAt: () => ({ text: line }) } as vscode.TextDocument;
    const items = await complete(createProvider('en'), target);
    assert.ok(items.some(item => (typeof item.label === 'string' ? item.label : item.label.label).includes('Amount')));
});

for (const kind of ['feature', 'native', 'yaml'] as const) {
    test(`selected quoted snippet placeholder offers form arguments in ${kind}`, async () => {
        liveFormSnapshot = formSnapshot;
        const target = argumentTarget('And I click "ButtonName|" button', kind === 'yaml' ? 'yaml' : 'feature');
        const source = kind === 'native' ? { ...target.source, fileName: '/repo/scen.feature',
            uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' } } as vscode.TextDocument : target.source;
        const start = { line: target.position.line, character: '    And I click "'.length };
        host.window.activeTextEditor = { document: source, selections: [{ start, end: target.position, active: target.position, isEmpty: false }] } as unknown as vscode.TextEditor;
        try {
            const items = await complete(createProvider('en'), source, target.position);
            assert.ok(items.some(item => typeof item.label !== 'string' && item.label.label === 'Create'));
            start.character++;
            assert.equal((await complete(createProvider('en'), source, target.position)).length, 0, 'a partial selection must retain the argument query');
            start.character--;
            const other = { ...source, uri: { toString: () => 'file:///repo/other.feature' } } as vscode.TextDocument;
            assert.equal((await complete(createProvider('en'), other, target.position)).length, 0, 'another editor selection must not erase the typed query');
        } finally { liveFormSnapshot = null; host.window.activeTextEditor = undefined; }
    });
}
