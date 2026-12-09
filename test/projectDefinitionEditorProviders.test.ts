import { nativeInteraction } from './helpers/kotInteraction';
import * as projectDefinition from '../src/projectDefinition';
import * as parameterUtils from '../src/scenarioParameterUtils';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as projectDefinitionSnippet from '../src/projectDefinitionSnippet';
import * as compilerSyntax from '../src/scenarioCompilerSyntax';
import * as definitionMatcher from '../src/projectDefinitionMatcher';

interface Definition {
    id: string;
    kind: 'builtInStep' | 'userStep' | 'exportScenario' | 'nestedScenario';
    template: string;
    normalizedTemplate: string;
    language?: 'ru' | 'en';
    parameters: readonly unknown[];
    description?: string;
    category?: string;
    usageExample?: string;
    sourceLabel: string;
    userStepLibrary?: { status: 'ready'; sourceDirectory: string };
    definitionLocation?: {
        uri: string;
        range: {
            start: { line: number; character: number };
            end: { line: number; character: number };
        };
    };
}

function transpileModule(fileName: string): string {
    const ts = require(path.join(process.cwd(), 'node_modules', 'typescript')) as typeof import('typescript');
    return ts.transpileModule(
        fs.readFileSync(path.join(process.cwd(), 'src', fileName), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
    ).outputText;
}

class MarkdownString {
    public value = '';
    public isTrusted = false;
    public supportThemeIcons = false;

    public appendMarkdown(value: string): this {
        this.value += value;
        return this;
    }

    public appendText(value: string): this {
        this.value += value;
        return this;
    }

    public appendCodeblock(value: string, language = ''): this {
        this.value += `\n\`\`\`${language}\n${value}\n\`\`\`\n`;
        return this;
    }
}

class SnippetString {
    public constructor(public value = '') {}
}

class Range {
    public constructor(
        public startLine: number,
        public startCharacter: number,
        public endLine: number,
        public endCharacter: number
    ) {}
}

const vscode = {
    CompletionItem: class {
        public documentation?: MarkdownString;
        public detail?: string;
        public insertText?: string | SnippetString;
        public filterText?: string;
        public range?: unknown;
        public command?: unknown;
        public sortText?: string;

        public constructor(public label: string | { label: string; description?: string }, public kind: number) {}
    },
    CompletionItemKind: { Snippet: 1, Function: 2 },
    CompletionList: class {
        public constructor(public items: unknown[] = [], public isIncomplete = false) {}
    },
    Hover: class {
        public constructor(public contents: MarkdownString, public range?: unknown) {}
    },
    MarkdownString,
    Range,
    SnippetString,
    l10n: { t: (message: string, ...args: string[]) =>
        message.replace(/\{(\d+)\}/g, (_match: string, index: string) => args[Number(index)] ?? '') },
    workspace: {
        getConfiguration: () => ({ get: () => 'System' })
    }
};

function loadProvider(fileName: string, api = vscode): Record<string, unknown> {
    const moduleObject = { exports: {} as Record<string, unknown> };
    vm.runInNewContext(transpileModule(fileName), {
        module: moduleObject,
        exports: moduleObject.exports,
        process,
        require: (specifier: string) => {
            if (specifier === './kotInteraction') { return nativeInteraction; }
            if (specifier === './projectDefinition') { return projectDefinition; }
            if (specifier === './spprScenarioFiles.js') { return { readNativeScenarioMetadata: async () => ({ uri: { toString: () => 'file:///repo/meta.yaml' }, text: 'ТипФайла: Сценарий\nПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: Amount\n        Значение: 42\n' }) }; }
            if (specifier === './scenarioParameterUtils') { return parameterUtils; }
            if (specifier === './scenarioCompilerSyntax') { return compilerSyntax; }
            if (specifier === './projectDefinitionMatcher') { return definitionMatcher; }
            if (specifier === 'vscode') {
                return api;
            }
            if (specifier === 'path') {
                return path;
            }
            if (specifier === './gherkinLanguage') {
                return {
                    getScenarioLanguageForDocument: () => 'en',
                    getScenarioCallKeyword: () => 'And'
                };
            }
            if (specifier === './blockKeywordParser') {
                return { parseBlockKeyword: () => null, getBlockClosingKeyword: () => null };
            }
            if (specifier === './gherkinTableUtils') {
                return { normalizeMultilineStepInsertText: (value: string) => value };
            }
            if (specifier === './projectDefinitionSnippet') {
                return projectDefinitionSnippet;
            }
            if (specifier === './gherkinInsertionContext') {
                return { getGherkinInsertionContext: () => ({ supported: true }) };
            }
            if (specifier === './yamlValidator.js') {
                return { isScenarioYamlFile: () => true };
            }
            if (specifier === './stepSuggestionIndex') {
                return { StepSuggestionIndex: class { public getSuggestions(): string[] { return []; } } };
            }
            if (specifier === './localization') {
                return { getTranslator: async () => (message: string) => message };
            }
            return {};
        },
        console: { log: () => undefined, error: () => undefined },
        setImmediate
    });
    return moduleObject.exports;
}

function definition(overrides: Partial<Definition> & Pick<Definition, 'id' | 'kind' | 'template' | 'sourceLabel'>): Definition {
    return {
        normalizedTemplate: overrides.template.replace(/\s+/g, ' ').trim(),
        ...(overrides.kind === 'userStep' ? { userStepLibrary: { status: 'ready' as const, sourceDirectory: '/src' } } : {}),
        parameters: [],
        ...overrides
    };
}

test('scenario hover uses shared descriptions immediately after Git changes instead of legacy source text', async () => {
    const exports = loadProvider('hoverProvider.ts');
    const Provider = exports.DriveHoverProvider as { prototype: object };
    const provider = Object.create(Provider.prototype);
    provider.scenarioHoverCache = new Map();
    provider.scenarioHoverCacheTtlMs = 8000;
    let reads = 0;
    provider.countFilesInScenarioFilesFolder = async () => { reads++; return 2; };
    provider.getScenarioDescriptionInfo = async () => { throw new Error('Legacy description must not override project metadata'); };
    const info = { yamlFileUri: { toString: () => 'file:///repo/scen.yaml' }, scenarioDescription: 'Shared description' };
    assert.equal((await provider.getScenarioHoverCachedData(info)).descriptionInfo.description, 'Shared description');
    assert.equal((await provider.getScenarioHoverCachedData(info)).descriptionInfo.description, 'Shared description');
    assert.equal(reads, 1);
    assert.equal((await provider.getScenarioHoverCachedData({ ...info, scenarioDescription: 'Git updated description' })).descriptionInfo.description, 'Git updated description');
    assert.equal(reads, 2);
    assert.equal((await provider.getScenarioHoverCachedData({ ...info, scenarioDescription: '' })).descriptionInfo.description, '');
});

test('completion includes project definitions, preserves duplicate sources, and ranks them before built-ins', async () => {
    const exports = loadProvider('completionProvider.ts');
    const Provider = exports.DriveCompletionProvider as { prototype: object };
    const definitions = [
        definition({
            id: 'built:shared', kind: 'builtInStep', template: 'And shared step',
            sourceLabel: 'Vanessa 1.2 (EN)', language: 'en'
        }),
        definition({
            id: 'user:shared', kind: 'userStep', template: 'And shared step',
            sourceLabel: 'User library /steps/common.feature', language: 'en'
        }),
        definition({
            id: 'export:login', kind: 'exportScenario', template: 'And export login',
            sourceLabel: 'Export scenario /features/login.feature', language: 'en'
        })
    ];
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        getView: async () => ({
            identity: 'view:project-and-builtins',
            all: definitions,
            byId: new Map(definitions.map(item => [item.id, item])),
            byNormalizedTemplate: new Map()
        })
    };
    provider.preparedGherkinStates = { getOrCreate: (_identity: string, factory: () => unknown) => factory() };

    provider.isInScenarioTextBlock = () => true;
    provider.fuzzyMatch = () => ({ matched: true, score: 1 });
    provider.getScenarioParameterDefaults = () => new Map();

    const document = {
        fileName: 'test.feature',
        uri: { toString: () => 'file:///test.feature' },
        lineAt: () => ({ text: 'And ' })
    };
    const result = await provider.provideCompletionItems(
        document,
        { line: 0, character: 4 },
        { isCancellationRequested: false },
        {}
    );
    const items = result.items as Array<{
        label: string | { label: string; description?: string };
        sortText: string;
    }>;
    assert.equal(items.length, 3);

    const shared = items.filter(item => (typeof item.label === 'string' ? item.label : item.label.label) === 'And shared step');
    assert.equal(shared.length, 2);
    assert.deepEqual(
        shared.map(item => typeof item.label === 'string' ? '' : item.label.description).sort(),
        ['User library /steps/common.feature', 'Vanessa 1.2 (EN)']
    );
    const user = shared.find(item => typeof item.label !== 'string' && item.label.description?.startsWith('User'));
    const builtIn = shared.find(item => typeof item.label !== 'string' && item.label.description?.startsWith('Vanessa'));
    assert.ok(user && builtIn);
    assert.ok(user.sortText < builtIn.sortText);
    assert.ok(items.some(item => (typeof item.label === 'string' ? item.label : item.label.label) === 'And export login'));
});

test('completion still returns built-ins when the local definition snapshot is unavailable', async () => {
    const exports = loadProvider('completionProvider.ts');
    const Provider = exports.DriveCompletionProvider as { prototype: object };
    const builtIn = definition({
        id: 'built:only', kind: 'builtInStep', template: 'And built-in only',
        sourceLabel: 'Vanessa 1.2 (EN)', language: 'en'
    });
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        getView: async () => ({
            identity: 'view:local-unavailable', all: [builtIn],
            byId: new Map([[builtIn.id, builtIn]]), byNormalizedTemplate: new Map()
        })
    };
    provider.preparedGherkinStates = { getOrCreate: (_identity: string, factory: () => unknown) => factory() };
    provider.isInScenarioTextBlock = () => true;
    provider.fuzzyMatch = () => ({ matched: true, score: 1 });
    provider.getScenarioParameterDefaults = () => new Map();

    const result = await provider.provideCompletionItems(
        {
            fileName: 'test.feature', uri: { toString: () => 'file:///test.feature' },
            lineAt: () => ({ text: 'And built' })
        },
        { line: 0, character: 9 },
        { isCancellationRequested: false },
        {}
    );
    assert.equal(result.items.length, 1);
});

test('completion treats Дано as a Russian Gherkin keyword when filtering step kinds', async () => {
    const exports = loadProvider('completionProvider.ts');
    const Provider = exports.DriveCompletionProvider as { prototype: object };
    const definitions = [
        definition({
            id: 'built:given', kind: 'builtInStep', template: 'Дано открыта форма',
            sourceLabel: 'Vanessa RU', language: 'ru'
        }),
        definition({
            id: 'built:then', kind: 'builtInStep', template: 'Тогда форма открыта',
            sourceLabel: 'Vanessa RU', language: 'ru'
        })
    ];
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        getView: async () => ({
            identity: 'view:russian-given', all: definitions,
            byId: new Map(definitions.map(item => [item.id, item])),
            byNormalizedTemplate: new Map()
        })
    };
    provider.preparedGherkinStates = {
        getOrCreate: (_identity: string, factory: () => unknown) => factory()
    };
    provider.fuzzyMatch = () => ({ matched: true, score: 1 });
    provider.getScenarioParameterDefaults = () => new Map();

    const result = await provider.provideCompletionItems(
        {
            fileName: 'test.feature', languageId: 'gherkin',
            uri: { toString: () => 'file:///test.feature' },
            lineAt: () => ({ text: 'Тогда ' })
        },
        { line: 0, character: 6 },
        { isCancellationRequested: false },
        {}
    );
    const labels = result.items.map((item: { label: string | { label: string } }) =>
        typeof item.label === 'string' ? item.label : item.label.label
    );

    assert.deepEqual(labels, ['Тогда форма открыта']);
});

test('nested scenario completion preserves the call keyword and parameter block', async () => {
    const exports = loadProvider('completionProvider.ts');
    const Provider = exports.DriveCompletionProvider as { prototype: object };
    const nested = definition({
        id: 'nested:login', kind: 'nestedScenario', template: 'Login as administrator',
        sourceLabel: 'Nested scenario (auth/login)',
        parameters: [
            { name: 'User', index: 0, source: 'snippet' },
            { name: 'Role', index: 1, source: 'snippet' }
        ]
    });
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        getView: async () => ({
            identity: 'view:nested', all: [nested],
            byId: new Map([[nested.id, nested]]), byNormalizedTemplate: new Map()
        })
    };
    provider.preparedGherkinStates = { getOrCreate: (_identity: string, factory: () => unknown) => factory() };
    provider.isInScenarioTextBlock = () => true;
    provider.fuzzyMatch = () => ({ matched: true, score: 1 });
    provider.getScenarioParameterDefaults = () => new Map();

    const result = await provider.provideCompletionItems(
        {
            fileName: 'test.yaml', languageId: 'yaml', version: 1,
            uri: { toString: () => 'file:///test.yaml' },
            lineAt: () => ({ text: '    Log' }),
            getText: () => 'ТекстСценария: |\n    Log'
        },
        { line: 0, character: 7 },
        { isCancellationRequested: false },
        {}
    );
    assert.equal(result.items.length, 1);
    const item = result.items[0] as { label: string | { label: string }; insertText: SnippetString };
    assert.equal(typeof item.label === 'string' ? item.label : item.label.label, 'And Login as administrator');
    assert.match(item.insertText.value, /^And Login as administrator\n/);
    assert.match(item.insertText.value, /User\s+= \$\{1:/);
    assert.match(item.insertText.value, /Role\s+= \$\{2:/);
});

test('export scenario completion preserves a typed keyword instead of its usage example keyword', async () => {
    const exports = loadProvider('completionProvider.ts');
    const Provider = exports.DriveCompletionProvider as { prototype: object };
    const exported = definition({
        id: 'export:window-ready',
        kind: 'exportScenario',
        template: '"WindowName" window is opened and ready for input',
        usageExample: 'Then "Add indicator" window is opened and ready for input',
        sourceLabel: 'Project exports (Libraries)',
        language: 'en',
        parameters: [{ name: 'WindowName', index: 0, source: 'quoted' }]
    });
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        getView: async () => ({
            identity: 'view:export', all: [exported],
            byId: new Map([[exported.id, exported]]), byNormalizedTemplate: new Map()
        })
    };
    provider.preparedGherkinStates = { getOrCreate: (_identity: string, factory: () => unknown) => factory() };
    provider.isInScenarioTextBlock = () => true;
    provider.fuzzyMatch = () => ({ matched: true, score: 1 });
    provider.getScenarioParameterDefaults = () => new Map();

    const result = await provider.provideCompletionItems(
        {
            fileName: 'test.feature', languageId: 'gherkin',
            uri: { toString: () => 'file:///test.feature' },
            lineAt: () => ({ text: 'And window' })
        },
        { line: 0, character: 10 },
        { isCancellationRequested: false },
        {}
    );

    assert.equal(result.items.length, 1);
    const item = result.items[0] as { label: string | { label: string }; insertText: SnippetString };
    assert.equal(
        typeof item.label === 'string' ? item.label : item.label.label,
        'And "Add indicator" window is opened and ready for input'
    );
    assert.equal(
        item.insertText.value,
        'And "${1:WindowName}" window is opened and ready for input'
    );

    const withoutTypedKeyword = await provider.provideCompletionItems(
        {
            fileName: 'test.feature', languageId: 'gherkin',
            uri: { toString: () => 'file:///test.feature' },
            lineAt: () => ({ text: 'window' })
        },
        { line: 0, character: 6 },
        { isCancellationRequested: false },
        {}
    );
    const preferredItem = withoutTypedKeyword.items[0] as {
        label: string | { label: string };
        insertText: SnippetString;
    };
    assert.equal(
        typeof preferredItem.label === 'string' ? preferredItem.label : preferredItem.label.label,
        'Then "Add indicator" window is opened and ready for input'
    );
    assert.match(preferredItem.insertText.value, /^Then /u);
});

test('hover renders every ambiguous definition with its source and open link', async () => {
    const exports = loadProvider('hoverProvider.ts');
    const Provider = exports.DriveHoverProvider as { prototype: object };
    const definitions = [
        definition({
            id: 'user:a', kind: 'userStep', template: 'And shared step',
            sourceLabel: 'User library /steps/a.feature', description: 'User step', category: 'Project',
            definitionLocation: {
                uri: 'file:///repo/steps/a.feature',
                range: { start: { line: 4, character: 0 }, end: { line: 4, character: 15 } }
            }
        }),
        definition({
            id: 'export:b', kind: 'exportScenario', template: 'And shared step',
            sourceLabel: 'Export scenario /features/b.feature', description: 'Exported scenario',
            category: 'Project.Shared', usageExample: 'Then shared step',
            definitionLocation: {
                uri: 'file:///repo/features/b.feature',
                range: { start: { line: 8, character: 0 }, end: { line: 8, character: 15 } }
            }
        })
    ];
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        resolve: async () => ({
            kind: 'ambiguous',
            matches: definitions.map(item => ({ definition: item, invocationRange: { start: 0, end: 15 }, arguments: [] }))
        })
    };
    provider.provideYamlFieldHover = async () => null;
    provider.isFeatureDocument = () => true;
    provider.isInScenarioTextBlock = () => true;
    provider.provideVariableHover = async () => null;
    provider.getHoverTranslator = async () => (message: string) => message;

    const hover = await provider.provideHover(
        {
            fileName: 'test.feature', languageId: 'gherkin', uri: { toString: () => 'file:///test.feature' }, version: 2,
            getText: () => 'And shared step',
            lineAt: () => ({ text: 'And shared step' })
        },
        { line: 0, character: 8 },
        { isCancellationRequested: false }
    );
    assert.ok(hover);
    const markdown = hover.contents.value as string;
    assert.match(markdown, /User library \/steps\/a\.feature/);
    assert.match(markdown, /Export scenario \/features\/b\.feature/);
    assert.match(markdown, /Project\.Shared/);
    assert.match(markdown, /Then shared step/);
    assert.equal((markdown.match(/command:kotTestToolkit\.openProjectDefinition/g) ?? []).length, 2);
    const libraryLink = /command:kotTestToolkit\.openEditorStepInLibrary\?([^)]*)/u.exec(markdown)?.[1];
    assert.ok(libraryLink);
    assert.deepEqual(JSON.parse(decodeURIComponent(libraryLink)), [{ uri: 'file:///test.feature', line: 0, version: 2 }]);
});

test('hover open command captures the nested scenario location', async () => {
    const exports = loadProvider('hoverProvider.ts');
    const Provider = exports.DriveHoverProvider as { prototype: object };
    const targetLocation = {
        uri: 'file:///repo/tests/CRM/000014181/scen.yaml',
        range: { start: { line: 2, character: 8 }, end: { line: 2, character: 54 } }
    };
    const nested = definition({
        id: targetLocation.uri,
        kind: 'nestedScenario',
        template: 'I create indicator widget for business pulse',
        sourceLabel: 'Nested scenario (CRM/000014181)',
        definitionLocation: targetLocation
    });
    const provider = Object.create(Provider.prototype);
    provider.definitionResolver = {
        resolve: async () => ({
            kind: 'unique',
            match: { definition: nested, invocationRange: { start: 4, end: 48 }, arguments: [] }
        })
    };
    provider.provideYamlFieldHover = async () => null;
    provider.isFeatureDocument = () => true;
    provider.isInScenarioTextBlock = () => true;
    provider.provideVariableHover = async () => null;
    provider.getHoverTranslator = async () => (message: string) => message;

    const hover = await provider.provideHover(
        {
            fileName: 'caller.feature', languageId: 'gherkin',
            uri: { toString: () => 'file:///repo/tests/caller.feature' }, version: 1,
            getText: () => 'And I create indicator widget for business pulse',
            lineAt: () => ({ text: 'And I create indicator widget for business pulse' })
        },
        { line: 0, character: 12 },
        { isCancellationRequested: false }
    );
    assert.ok(hover);
    const encodedArguments = /command:kotTestToolkit\.openProjectDefinition\?([^)]*)/u.exec(
        hover.contents.value as string
    )?.[1];
    assert.ok(encodedArguments);
    const [argument] = JSON.parse(decodeURIComponent(encodedArguments)) as Array<{
        definitionId: string;
        resourceUri: string;
        location?: Definition['definitionLocation'];
    }>;

    assert.equal(argument.definitionId, targetLocation.uri);
    assert.equal(argument.resourceUri, 'file:///repo/tests/caller.feature');
    assert.deepEqual(argument.location, targetLocation);

    const libraryLink = /command:kotTestToolkit\.openEditorStepInLibrary\?([^)]*)/u.exec(hover.contents.value)?.[1];
    assert.ok(libraryLink);
    const targets = JSON.parse(decodeURIComponent(libraryLink));
    const api = { ...vscode, workspace: { ...vscode.workspace, textDocuments: [] },
        Uri: { parse: (value: string) => ({ toString: () => value }) } };
    const reveal = loadProvider('scenarioEditorStepCommands.ts', api).revealEditorStepInLibrary as (...args: any[]) => Promise<void>;
    const opened: unknown[][] = [];
    await reveal({ ensureReady: async () => ({ byId: new Map() }) }, (...args: unknown[]) => opened.push(args), targets);
    assert.deepEqual(opened.map(([, id, location]) => ({ id, location })), [{ id: targetLocation.uri, location: targetLocation }]);
});

test('the library command from a hover uses the hovered document and works without an active editor', async () => {
    const uri = { toString: () => 'file:///repo/test.feature' };
    const document = { uri, version: 3, lineCount: 3, fileName: 'test.feature', getText: () => 'Given other step\nshared step\n | value |' };
    const api = { ...vscode, window: { activeTextEditor: undefined, showInformationMessage: () => assert.fail('The hover target should resolve') },
        Uri: { parse: (value: string) => ({ toString: () => value }) },
        workspace: { ...vscode.workspace, textDocuments: [document] } };
    const reveal = loadProvider('scenarioEditorStepCommands.ts', api).revealEditorStepInLibrary as (...args: any[]) => Promise<void>;
    const item = definition({ id: 'builtin:shared', kind: 'builtInStep', template: 'And shared step', sourceLabel: 'Vanessa' });
    const view = {};
    const opened: unknown[][] = [];
    await reveal({ ensureReady: async () => view, resolve: async (resource: unknown, invocation: string, prepared: unknown) => {
        assert.equal(resource, uri); assert.equal(invocation, 'shared step'); assert.equal(prepared, view);
        return { kind: 'unique', match: { definition: item } };
    } }, (...args: unknown[]) => opened.push(args), { uri: uri.toString(), line: 2, version: 3 });
    assert.deepEqual(opened, [[uri, item.id]]);
    await reveal({ ensureReady: async () => ({ byId: new Map([[item.id, item]]) }), resolve: () => assert.fail('The hover definition is already identified') },
        (...args: unknown[]) => opened.push(args), { uri: uri.toString(), line: 2, version: 2, definitionId: item.id });
    assert.deepEqual(opened.at(-1), [uri, item.id]);
    api.workspace.textDocuments.length = 0;
    await reveal({ ensureReady: async () => ({ byId: new Map([[item.id, item]]) }), resolve: () => assert.fail('The hover definition is already identified') },
        (...args: unknown[]) => opened.push(args), [{ uri: uri.toString(), line: 2, version: 2, definitionId: item.id }]);
    assert.equal((opened.at(-1)?.[0] as { toString(): string }).toString(), uri.toString());
    assert.equal(opened.at(-1)?.[1], item.id);
    await reveal({ ensureReady: async () => ({ byId: new Map() }), resolve: () => assert.fail('The main scenario ID already identifies the card') },
        (...args: unknown[]) => opened.push(args), { uri: uri.toString(), line: 2, definitionId: 'mainScenario:file:///repo/scen.yaml' });
    assert.equal(opened.at(-1)?.[1], 'mainScenario:file:///repo/scen.yaml');
});

test('the editor menu opens the nested scenario itself or resolves a call from its argument block', async () => {
    const uriText = 'file:///repo/tests/nested/scen.yaml';
    const uri = { scheme: 'file', path: '/repo/tests/nested/scen.yaml', toString: () => uriText };
    const document = { uri, version: 4, lineCount: 8, fileName: 'nested/scen.yaml', getText: () =>
        'ТипФайла: Сценарий\nДанныеСценария:\n    Имя: Nested\n    Описание: |\n        """\nТекстСценария: |\n    And Child\n        Amount = "42"' };
    const editor = { document, selection: { active: { line: 2 } } };
    const api = { ...vscode, Uri: { from: () => uri }, window: { activeTextEditor: editor, visibleTextEditors: [editor],
        showInformationMessage: () => assert.fail('The nested scenario or its call should resolve') },
        workspace: { ...vscode.workspace, textDocuments: [document] } };
    const reveal = loadProvider('scenarioEditorStepCommands.ts', api).revealEditorStepInLibrary as (...args: any[]) => Promise<void>;
    const own = definition({ id: uriText, kind: 'nestedScenario', template: 'Nested', sourceLabel: 'Nested scenario',
        definitionLocation: { uri: uriText, range: { start: { line: 2, character: 9 }, end: { line: 2, character: 15 } } } });
    const child = definition({ id: 'child', kind: 'nestedScenario', template: 'Child', sourceLabel: 'Nested scenario' });
    const resolver = { ensureReady: async () => ({ all: [own] }), resolve: async (_uri: unknown, invocation: string, _view: unknown, options: { compilerScenario: boolean }) => {
        assert.equal(invocation.trim(), 'And Child'); assert.equal(options.compilerScenario, true);
        return { kind: 'unique', match: { definition: child } };
    } };
    const opened: string[] = [];
    const open = (_uri: unknown, id: string) => opened.push(id);
    const commandUri = { scheme: 'file', path: '/repo/tests/nested/scen.yaml' };
    await reveal(resolver, open, commandUri);
    editor.selection.active.line = 7;
    await reveal(resolver, open, commandUri);
    assert.deepEqual(opened, [uriText, child.id]);
});

test('the editor menu opens the nested scenario itself or resolves a call from its argument block', async () => {
    const uriText = 'file:///repo/tests/nested/scen.yaml';
    const uri = { scheme: 'file', path: '/repo/tests/nested/scen.yaml', toString: () => uriText };
    const document = { uri, version: 4, lineCount: 8, fileName: 'nested/scen.yaml', getText: () =>
        'ТипФайла: Сценарий\nДанныеСценария:\n    Имя: Nested\n    Описание: |\n        ` ` `\nТекстСценария: |\n    And Child\n        Amount = "42"' };
    const editor = { document, selection: { active: { line: 2 } } };
    const api = { ...vscode, Uri: { from: () => uri }, window: { activeTextEditor: editor, visibleTextEditors: [editor],
        showInformationMessage: () => assert.fail('The nested scenario or its call should resolve') },
        workspace: { ...vscode.workspace, textDocuments: [document] } };
    const reveal = loadProvider('scenarioEditorStepCommands.ts', api).revealEditorStepInLibrary as (...args: any[]) => Promise<void>;
    const own = definition({ id: uriText, kind: 'nestedScenario', template: 'Nested', sourceLabel: 'Nested scenario',
        definitionLocation: { uri: uriText, range: { start: { line: 2, character: 9 }, end: { line: 2, character: 15 } } } });
    const child = definition({ id: 'child', kind: 'nestedScenario', template: 'Child', sourceLabel: 'Nested scenario' });
    const resolver = { ensureReady: async () => ({ all: [own] }), resolve: async (_uri: unknown, invocation: string, _view: unknown, options: { compilerScenario: boolean }) => {
        assert.equal(invocation.trim(), 'And Child'); assert.equal(options.compilerScenario, true);
        return { kind: 'unique', match: { definition: child } };
    } };
    const opened: string[] = [];
    const open = (_uri: unknown, id: string) => opened.push(id);
    const commandUri = { scheme: 'file', path: '/repo/tests/nested/scen.yaml' };
    await reveal(resolver, open, commandUri);
    editor.selection.active.line = 7;
    await reveal(resolver, open, commandUri);
    assert.deepEqual(opened, [uriText, child.id]);
});


test('native fragment hover reads defaults and edits the paired meta.yaml rather than script coordinates', async () => {
    const exports = loadProvider('hoverProvider.ts'); const Provider = exports.DriveHoverProvider as { prototype: object };
    const provider = Object.create(Provider.prototype); provider.provideYamlFieldHover = async () => null;
    provider.provideVariableHover = async () => null; provider.getHoverTranslator = async () => (text: string) => text;
    for (const line of ['And I use "[Amount]"', '| [Amount] |']) {
        const hover = await provider.provideHover({ fileName: '/repo/scen.feature', languageId: 'feature',
            uri: { fsPath: '/repo/scen.feature', toString: () => 'file:///repo/scen.feature' },
            getText: () => line, lineCount: 1, lineAt: () => ({ text: line }) }, { line: 0, character: line.indexOf('Amount') + 2 }, { isCancellationRequested: false });
        assert.ok(hover); assert.match(hover.contents.value, /42/u);
        assert.match(decodeURIComponent(hover.contents.value), /file:\/\/\/repo\/meta\.yaml/u);
    }
});
