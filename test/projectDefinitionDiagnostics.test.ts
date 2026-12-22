import { nativeInteraction } from './helpers/kotInteraction';
import * as diagnosticUpdates from '../src/diagnosticUpdates';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as realBlockParser from '../src/blockKeywordParser';
import * as compilerSyntax from '../src/scenarioCompilerSyntax';
import * as scenarioParameterUtils from '../src/scenarioParameterUtils';
import { AGENT_REPAIR_DIFF_SCHEME_PREFIX } from '../src/agentRepair';
import { ProjectDefinitionIndexService } from '../src/projectDefinitionIndexService';
import { ProjectDefinitionResolver } from '../src/projectDefinitionResolver';
import { buildScenarioCatalog } from '../src/scenarioCatalog';
import { localFileUri } from './helpers/filePaths';

type DefinitionKind = 'builtInStep' | 'userStep' | 'exportScenario' | 'nestedScenario';

interface Definition {
    id: string;
    kind: DefinitionKind;
    template: string;
    normalizedTemplate: string;
    parameters: readonly unknown[];
    sourceLabel: string;
    definitionLocation?: {
        uri: string;
        range: {
            start: { line: number; character: number };
            end: { line: number; character: number };
        };
    };
}

class Position {
    public constructor(public line: number, public character: number) {}
}

class Range {
    public readonly start: Position;
    public readonly end: Position;

    public constructor(
        startOrLine: Position | number,
        startCharacterOrEnd: Position | number,
        endLine?: number,
        endCharacter?: number
    ) {
        if (startOrLine instanceof Position && startCharacterOrEnd instanceof Position) {
            this.start = startOrLine;
            this.end = startCharacterOrEnd;
            return;
        }
        this.start = new Position(startOrLine as number, startCharacterOrEnd as number);
        this.end = new Position(endLine as number, endCharacter as number);
    }
}

class Diagnostic {
    public source?: string;
    public code?: string;
    public relatedInformation?: unknown[];

    public constructor(
        public range: Range,
        public message: string,
        public severity: number
    ) {}
}

class CodeAction {
    public command?: { command: string; title: string; arguments?: unknown[] };
    public edit?: WorkspaceEdit;
    public diagnostics?: Diagnostic[];
    public isPreferred?: boolean;

    public constructor(public title: string, public kind: string) {}
}

class WorkspaceEdit {
    public readonly replacements: unknown[] = [];
    public readonly insertions: unknown[] = [];

    public replace(uri: unknown, range: unknown, value: string): void {
        this.replacements.push({ uri, range, value });
    }

    public insert(uri: unknown, position: unknown, value: string): void {
        this.insertions.push({ uri, position, value });
    }
}

const vscode = {
    CodeAction,
    CodeActionKind: { QuickFix: 'quickfix' },
    Diagnostic,
    DiagnosticRelatedInformation: class {
        public constructor(public location: unknown, public message: string) {}
    },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
    Location: class {
        public constructor(public uri: unknown, public range: unknown) {}
    },
    Position,
    Range,
    Uri: {
        parse: (value: string) => ({ toString: () => value, fsPath: value.replace(/^file:\/\//, '') })
    },
    WorkspaceEdit,
    l10n: {
        t: (message: string, ...args: string[]) =>
            message.replace(/\{(\d+)\}/g, (_match: string, index: string) => args[Number(index)] ?? '')
    }
};

function similarity(left: string, right: string): number {
    if (left === right) {
        return 1;
    }
    const rows = Array.from({ length: left.length + 1 }, (_, row) => {
        const values = Array<number>(right.length + 1).fill(0);
        values[0] = row;
        return values;
    });
    for (let column = 0; column <= right.length; column++) {
        rows[0][column] = column;
    }
    for (let row = 1; row <= left.length; row++) {
        for (let column = 1; column <= right.length; column++) {
            rows[row][column] = Math.min(
                rows[row - 1][column] + 1,
                rows[row][column - 1] + 1,
                rows[row - 1][column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1)
            );
        }
    }
    return 1 - rows[left.length][right.length] / Math.max(left.length, right.length, 1);
}

function loadDiagnosticsModule(ignoredDiagnosticCodes: readonly string[] = [], nativeMetadata?: string): Record<string, unknown> {
    const ts = require(path.join(process.cwd(), 'node_modules', 'typescript')) as typeof import('typescript');
    const source = fs.readFileSync(path.join(process.cwd(), 'src', 'scenarioDiagnostics.ts'), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };

    const vscodeApi = {
        ...vscode,
        workspace: {
            getConfiguration: () => ({
                get: <T>(key: string, fallback: T): T => key === 'diagnostics.ignoredCodes'
                    ? [...ignoredDiagnosticCodes] as T
                    : fallback
            })
        }
    };

    vm.runInNewContext(compiled, {
        module: moduleObject,
        exports: moduleObject.exports,
        require: (specifier: string) => {
            if (specifier === './kotInteraction') { return nativeInteraction; }
            if (specifier === './diagnosticUpdates') { return diagnosticUpdates; }
            if (specifier === './agentRepair') { return { AGENT_REPAIR_DIFF_SCHEME_PREFIX }; }
            if (specifier === 'vscode') {
                return vscodeApi;
            }
            if (specifier === 'path') {
                return path;
            }
            if (specifier === './yamlValidator') {
                return { isScenarioYamlFile: () => true, isCompilerYamlFile: () => true, collectYamlIndentationTabs: () => [], collectCompilerFormatDiagnostics: () => [] };
            }
            if (specifier === './scenarioParameterUtils') {
                return scenarioParameterUtils;
            }
            if (specifier === './gherkinLanguage') {
                return {
                    getScenarioCallKeyword: () => 'And',
                    getScenarioLanguageForDocument: () => 'en'
                };
            }
            if (specifier === './blockKeywordParser') {
                return realBlockParser;
            }
            if (specifier === './scenarioCompilerSyntax') { return compilerSyntax; }
            if (specifier === './scenarioScanRoot') {
                return { getScenarioScanRootPath: () => undefined };
            }
            if (specifier === './scenarioCatalog') {
                return {
                    resolveScenarioByName: (_catalog: unknown, name: string) => ({ kind: 'missing', name })
                };
            }
            if (specifier === './scenarioValidationPolicy') {
                return {
                    createDocumentValidationCancellation: (
                        document: { version: number },
                        token?: { isCancellationRequested: boolean }
                    ) => {
                        const version = document.version;
                        return () => document.version !== version || token?.isCancellationRequested === true;
                    },
                    getScenarioValidationOptions: () => ({ includeSuggestions: true, includeStepChecks: true })
                };
            }
            if (specifier === './stringSimilarity') {
                return { calculateLevenshteinSimilarity: similarity };
            }
            if (specifier === './exportScenarioParser') {
                return { validateGherkinSyntax: () => [] };
            }
            if (specifier === './spprScenarioFiles.js') {
                return { readNativeScenarioMetadata: async () => nativeMetadata === undefined ? undefined : { text: nativeMetadata },
                    resolveScenarioSourceUris: async () => nativeMetadata === undefined ? undefined : { format: 'native' } };
            }
            return {};
        },
        console: { error: () => undefined, log: () => undefined },
        clearTimeout,
        setImmediate,
        setTimeout
    });
    return moduleObject.exports;
}

function definition(kind: DefinitionKind, id = kind, sourceLabel = kind): Definition {
    return {
        id,
        kind,
        template: 'And project definition',
        normalizedTemplate: 'And project definition',
        parameters: [],
        sourceLabel
    };
}

function match(item: Definition) {
    return { definition: item, invocationRange: { start: 0, end: item.template.length }, arguments: [] };
}

function documentWithLine(invocation: string) {
    const lines = ['ТекстСценария: |', ...invocation.split('\n').map(line => `    ${line}`)];
    const uri = { scheme: 'file', fsPath: '/repo/scenario.yaml', toString: () => 'file:///repo/scenario.yaml' };
    return {
        fileName: '/repo/scenario.yaml',
        isUntitled: false,
        languageId: 'yaml',
        lineCount: lines.length,
        uri,
        version: 1,
        getText: () => lines.join('\n'),
        lineAt: (line: number) => {
            const text = lines[line];
            return {
                text,
                firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
                range: new Range(line, 0, line, text.length)
            };
        }
    };
}

function featureDocumentWithLine(invocation: string) {
    const lines = [
        '# language: en',
        'Feature: Project feature',
        'Scenario: Project scenario',
        ...invocation.split('\n').map(line => `    ${line}`)
    ];
    const uri = { scheme: 'file', fsPath: '/repo/project.feature', toString: () => 'file:///repo/project.feature' };
    return {
        fileName: '/repo/project.feature',
        isUntitled: false,
        languageId: 'feature',
        lineCount: lines.length,
        uri,
        version: 1,
        getText: () => lines.join('\n'),
        lineAt: (line: number) => {
            const text = lines[line];
            return {
                text,
                firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
                range: new Range(line, 0, line, text.length)
            };
        }
    };
}

const messages = {
    fixAll: 'Fix scenario issues',
    unknownStep: 'Unknown Gherkin step.',
    unknownScenario: 'Unknown nested scenario call.',
    ambiguousScenario: 'Definition resolves to multiple sources:',
    maybeDidYouMeanHeader: 'Maybe you meant:',
    extraScenarioParameter: 'Extra parameter: {0}.',
    missingScenarioParameters: 'Missing parameters:',
    paramValueShouldBeQuoted: 'Parameter value should be quoted.',
    sectionIncomplete: 'Section is incomplete.',
    unmatchedIf: 'Unmatched If.',
    extraEndIf: 'Extra EndIf.',
    unmatchedDo: 'Unmatched Do.',
    extraEndDo: 'Extra EndDo.',
    unmatchedTry: 'Unmatched Try.',
    extraEndTry: 'Extra EndTry.',
    unmatchedQuote: 'Unmatched quote.',
    missingQuotesLikely: 'Likely missing quotes.',
    defaultDescription: 'Default description.',
    duplicateScenarioCode: 'Duplicate code.'
};

function diagnosticCollection() {
    type Resource = { toString(): string };
    type Change = [Resource, Diagnostic[] | undefined];
    const published = new Map<string, Diagnostic[]>();
    const batches: Change[][] = [];
    const collection = {
        [Symbol.iterator]: () => published.entries(),
        get: (uri: Resource) => published.get(uri.toString()),
        delete: (uri: Resource) => published.delete(uri.toString()),
        set(uri: Resource | Change[], diagnostics?: Diagnostic[]) {
            const changes: Change[] = Array.isArray(uri) ? uri : [[uri, diagnostics]];
            batches.push(changes);
            for (const [target, values] of changes) {
                if (values) { published.set(target.toString(), values); }
                else { published.delete(target.toString()); }
            }
        }
    };
    return { published, batches, collection };
}

function createProvider(resolver: object, ignoredDiagnosticCodes: readonly string[] = [], nativeMetadata?: string) {
    const exports = loadDiagnosticsModule(ignoredDiagnosticCodes, nativeMetadata);
    const Provider = exports.ScenarioDiagnosticsProvider as { prototype: object };
    const { collection, published, batches } = diagnosticCollection();
    const duplicates = diagnosticCollection();
    const provider = Object.create(Provider.prototype) as {
        diagnostics: typeof collection;
        duplicateCodeDiagnostics: typeof collection;
        runningValidations: Map<string, symbol>;
        validationTimers: Map<string, NodeJS.Timeout>;
        relatedValidationTimers: Map<string, NodeJS.Timeout>;
        catalogGeneration: number;
        cancelPendingValidations(): void;
        rebuildDuplicateScenarioCodeDiagnosticsFromCache(): void;
        messages: typeof messages;
        phaseSwitcherProvider: object;
        definitionResolver: object;
        rawDiagnosticsByUri: Map<string, { uri: unknown; diagnostics: Diagnostic[] }>;
        validateDocument: (
            document: ReturnType<typeof documentWithLine>,
            options: object,
            shouldCancel?: () => boolean
        ) => Promise<void>;
        republishDiagnostics: () => void;
        provideCodeActions: (...args: any[]) => Promise<CodeAction[]>;
    };
    provider.diagnostics = collection;
    provider.duplicateCodeDiagnostics = duplicates.collection;
    provider.runningValidations = new Map();
    provider.validationTimers = new Map();
    provider.relatedValidationTimers = new Map();
    provider.catalogGeneration = 0;
    provider.messages = messages;
    provider.rawDiagnosticsByUri = new Map();
    provider.phaseSwitcherProvider = {
        ensureFreshScenarioCatalog: async () => ({ all: [], byName: new Map() }),
        getScenarioCatalog: () => ({ all: [], byName: new Map() })
    };
    provider.definitionResolver = resolver;
    return { provider, published, batches, duplicates };
}

const fullValidation = {
    includeSuggestions: true,
    includeStepChecks: true,
    includeStepSuggestions: true,
    includeScenarioSuggestions: true
};

test('duplicate warnings survive a pending refresh and only changed files are published together', () => {
    const { provider, duplicates } = createProvider({});
    const all = Array.from({ length: 256 }, (_, i) => ({
        name: 'Scenario' + i, yamlFileUri: 'file:///s' + i, scenarioCode: String(Math.floor(i / 2))
    }));
    const refresh = (catalog: { all: typeof all } | null) => {
        provider.phaseSwitcherProvider = { getScenarioCatalog: () => catalog };
        provider.rebuildDuplicateScenarioCodeDiagnosticsFromCache();
    };
    refresh({ all });
    refresh(null);
    refresh({ all });
    assert.equal(duplicates.published.size, 256);
    assert.deepEqual(duplicates.batches.map(batch => batch.length), [256]);
    all[0].scenarioCode = 'unique';
    all[2].name = 'Renamed';
    refresh({ all });
    assert.equal(duplicates.published.size, 254);
    assert.deepEqual(duplicates.batches.map(batch => batch.length), [256, 3]);
    assert.equal(duplicates.published.has('file:///s0'), false);
    assert.match(duplicates.published.get('file:///s3')![0].message, /Renamed/u);
    refresh({ all: [] });
    assert.equal(duplicates.published.size, 0);
    assert.deepEqual(duplicates.batches.map(batch => batch.length), [256, 3, 254]);
});

test('a checkout cancels queued and in-flight checks without clearing existing document diagnostics', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const first = new Promise<void>(resolve => { started = resolve; });
    let checks = 0;
    const { provider, published, batches } = createProvider({
        getView: async () => ({ all: [] }),
        resolve: async () => {
            if (++checks === 1) { return { kind: 'missing' }; }
            started();
            await pending;
            return { kind: 'unique', match: match(definition('builtInStep')) };
        }
    });
    const doc = featureDocumentWithLine('And missing');
    const key = doc.uri.toString();
    await provider.validateDocument(doc, fullValidation);
    const validation = provider.validateDocument(doc, fullValidation);
    await first;
    provider.validationTimers.set(key, setTimeout(() => assert.fail('stale document timer'), 1000));
    provider.relatedValidationTimers.set(key, setTimeout(() => assert.fail('stale related timer'), 1000));
    provider.cancelPendingValidations();
    release();
    await validation;
    assert.equal(provider.validationTimers.size + provider.relatedValidationTimers.size, 0);
    assert.equal(published.get(key)?.length, 1);
    assert.equal(batches.length, 1);
    await provider.validateDocument(doc, fullValidation);
    assert.equal(published.get(key)?.length, 0);
});

test('an older validation cannot overwrite a newer result for the same document version', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const first = new Promise<void>(resolve => { started = resolve; });
    let checks = 0;
    const { provider, published, batches } = createProvider({
        getView: async () => ({ all: [] }),
        resolve: async () => {
            if (++checks === 1) { started(); await pending; return { kind: 'missing' }; }
            return { kind: 'unique', match: match(definition('builtInStep')) };
        }
    });
    const document = featureDocumentWithLine('And something');
    const older = provider.validateDocument(document, fullValidation);
    await first;
    await provider.validateDocument(document, fullValidation);
    release();
    await older;
    await provider.validateDocument(document, fullValidation);
    assert.equal(published.get(document.uri.toString())?.length, 0);
    assert.equal(batches.length, 1);
});

test('startup validation waits for local definitions before reporting unknown Feature or YAML calls', async () => {
    for (const document of [featureDocumentWithLine('And I refill TestClient connections table'), documentWithLine('And I refill TestClient connections table')]) {
        let complete!: (view: object) => void;
        let started!: () => void;
        const indexingStarted = new Promise<void>(resolve => { started = resolve; });
        const ready = new Promise<object>(resolve => { complete = resolve; });
        const item = definition('exportScenario');
        let partialViews = 0;
        const { provider, published } = createProvider({
            getView: async () => { partialViews++; return { all: [] }; },
            ensureReady: () => { started(); return ready; },
            resolve: async () => ({ kind: 'unique', match: match(item) })
        });
        const validation = provider.validateDocument(document, fullValidation);
        await indexingStarted;
        assert.equal(published.has(document.uri.toString()), false);
        complete({ all: [item] });
        await validation;
        assert.equal(partialViews, 0);
        assert.equal((published.get(document.uri.toString()) ?? []).some(item => item.code === 'kotTestToolkit.unknownStep'), false);
    }
});

test('a temporary KOT draft resolves a parameterized project export and still flags a missing step', async t => {
    const root = path.resolve('/project');
    const library = path.join(root, 'Libraries');
    const local = new ProjectDefinitionIndexService({
        parserVersion: 'test',
        loadConfigurations: async () => [{ identity: 'project', profileId: 'active', workspaceFolderPath: root,
            workspaceFolderUri: localFileUri(root), libraryRootPaths: [library], warnings: [] }],
        fileSystem: {
            readDirectory: async () => [{ name: 'TechnicalSteps.feature', type: 'file' }],
            readFile: async () => '@ExportScenarios\nFeature: Drive\nScenario: "WindowName" window is opened and ready for input\n    And Delay 0',
            stat: async () => ({ size: 123, mtimeMs: 1 }),
            realpath: async file => file
        }
    });
    const subscribe = () => ({ dispose() {} });
    const scenarios = buildScenarioCatalog([]);
    const resolver = new ProjectDefinitionResolver({
        local, scenarios: { getScenarioCatalog: () => scenarios, ensureFreshScenarioCatalog: async () => scenarios, onDidUpdateScenarioCatalog: subscribe },
        steps: { getCatalog: async () => ({ identity: 'empty', source: 'local', catalogVersion: 'test', steps: [] }), onDidChangeCatalog: subscribe }
    });
    t.after(() => { resolver.dispose(); local.dispose(); });
    const { provider, published } = createProvider(resolver);
    const step = 'Then "Cash registers" window is opened and ready for input';
    const doc = featureDocumentWithLine(step + '\nAnd nonexistent draft step');
    doc.fileName = path.join(os.tmpdir(), 'kot-vanessa-draft-Abc123', 'draft.feature');
    const uri = localFileUri(doc.fileName).replace(/^(file:\/\/\/[a-z]):(?=\/)/iu, '$1%3A');
    doc.uri = { scheme: 'file', fsPath: doc.fileName, toString: () => uri };
    await provider.validateDocument(doc, { ...fullValidation, includeStepSuggestions: false });
    const diagnostics = published.get(uri)!;
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'kotTestToolkit.unknownStep');
    assert.equal(diagnostics[0].range.start.line, 4);
    const view = await resolver.getView(doc.uri as any);
    assert.equal(view.all[0].kind, 'exportScenario');
    assert.equal((await resolver.resolve(undefined, step, view)).kind, 'unique');
});

test('startup validation discards results when the document changes during indexing', async () => {
    let complete!: (view: object) => void;
    let started!: () => void;
    const indexingStarted = new Promise<void>(resolve => { started = resolve; });
    const ready = new Promise<object>(resolve => { complete = resolve; });
    const { provider, published } = createProvider({
        ensureReady: () => { started(); return ready; },
        getView: async () => ({ all: [] }),
        resolve: async () => ({ kind: 'missing' })
    });
    const document = featureDocumentWithLine('And missing');
    const version = document.version;
    const validation = provider.validateDocument(document, fullValidation, () => document.version !== version);
    await indexingStarted;
    document.version++;
    complete({ all: [] });
    await validation;
    assert.equal(published.has(document.uri.toString()), false);
});

test('native SPPR scripts validate missing call parameters, extra bindings and compiler blocks at feature lines', async () => {
    const nested = { ...definition('nestedScenario'), template: 'Child', parameters: [{ name: 'Required' }] };
    const { provider, published } = createProvider({ getView: async () => ({ all: [nested] }),
        resolve: async (_uri: unknown, line: string) => line.trim() === 'And Child' ? { kind: 'unique', match: match(nested) } : { kind: 'none' }
    }, [], 'ТипФайла: Сценарий\nДанныеСценария:\n    Имя: Parent\n');
    const doc = featureDocumentWithLine('And Child\n        Extra = "value"\n    If known Then');
    doc.fileName = '/repo/scen.feature';
    await provider.validateDocument(doc as ReturnType<typeof documentWithLine>, fullValidation);
    const items = published.get(doc.uri.toString()) ?? [];
    const line = doc.getText().split('\n').findIndex(text => text.trim() === 'And Child');
    assert.equal(items.find(item => item.code === 'kotTestToolkit.missingScenarioParameter')?.range.start.line, line);
    assert.equal(items.find(item => item.code === 'kotTestToolkit.extraScenarioParameter')?.range.start.line, line + 1);
    assert.ok(items.some(item => item.code === 'kotTestToolkit.unclosedIf'));

    const scheme = AGENT_REPAIR_DIFF_SCHEME_PREFIX + 'preview';
    const snapshot = { ...doc, fileName: '/0/scen.feature', uri: { ...doc.uri, scheme,
        fsPath: '/0/scen.feature', toString: () => `${scheme}:/0/scen.feature?after` } };
    await provider.validateDocument(snapshot as ReturnType<typeof documentWithLine>, fullValidation);
    assert.equal(published.has(snapshot.uri.toString()), false);
    assert.equal((await provider.provideCodeActions(snapshot, new Range(0, 0, 0, 0), { diagnostics: items }, { isCancellationRequested: false })).length, 0);
});

test('native diagnostics read parameter declarations from adjacent metadata and ignore references in comments', async () => {
    const metadata = 'ТипФайла: Сценарий\nДанныеСценария:\n    Имя: "Parent"\nПараметрыСценария:\n    - ПараметрыСценария1:\n        Имя: "Existing"\n        Значение: "value"\n';
    const { provider, published } = createProvider({ getView: async () => ({ all: [] }), resolve: async () => ({ kind: 'unique', match: match(definition('builtInStep')) }) }, [], metadata);
    const doc = featureDocumentWithLine('And use "[existing]" and "[Missing]"\n    # [NotAParameter]'); doc.fileName = '/repo/scen.feature';
    await provider.validateDocument(doc as ReturnType<typeof documentWithLine>, fullValidation);
    const incomplete = (published.get(doc.uri.toString()) ?? []).find(item => item.code === 'kotTestToolkit.incompleteBlock');
    assert.match(incomplete?.message ?? '', /Missing ScenarioParameters entries: Missing/u);
    assert.doesNotMatch(incomplete?.message ?? '', /Existing|NotAParameter/iu);
});

test('compiler diagnostics reject crossed blocks, mixed delimiters and orphan branches', async () => {
    for (const body of [
        'If known Then\nDo known\nEndIf\nEndDo',
        'Do known\nКонецЦикла',
        '#Если Истина Тогда\nEndIf',
        'Else', 'Except', 'If known Then\nElse\nElse\nEndIf'
    ]) {
        const known = definition('builtInStep');
        const { provider, published } = createProvider({
            resolve: async () => ({ kind: 'unique', match: match(known) }),
            getView: async () => ({ identity: 'known', all: [known], byId: new Map(), byNormalizedTemplate: new Map() })
        });
        const document = documentWithLine(body);
        await provider.validateDocument(document, fullValidation);
        assert.ok((published.get(document.uri.toString()) ?? []).some(item => item.severity === 0), body);
    }
});

test('compiler diagnostics ignore controls, quotes and missing steps in block comments and docstrings', async () => {
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing' }),
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('/*\nEndDo\nAnd missing "\n*/\n"""\nEndIf\nAnd missing "\n"""');
    await provider.validateDocument(document, fullValidation);
    assert.equal((published.get(document.uri.toString()) ?? []).length, 0);
});

test('compiler bindings ignore case and double quotes inside single-quoted arguments', async () => {
    const nested = { ...definition('nestedScenario'), template: 'Child', parameters: [{ name: 'fullName' }, { name: 'Размер' }] };
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'unique', match: match(nested) }),
        getView: async () => ({ all: [nested] })
    });
    const doc = documentWithLine(`And Child\n    FullName = '8"'\n    размер = '9"'\nAnd Child\n    Wrong = "unfinished`);
    await provider.validateDocument(doc, fullValidation);
    const diagnostics = published.get(doc.uri.toString()) ?? [];
    const lines = (name: string) => Array.from(diagnostics).filter(item => item.code === 'kotTestToolkit.' + name).map(item => item.range.start.line);
    const last = doc.getText().split('\n').findIndex(line => line.includes('Wrong'));
    assert.deepEqual(lines('unclosedQuote'), [last]);
    assert.deepEqual(lines('extraScenarioParameter'), [last]);
    assert.deepEqual(lines('missingScenarioParameter'), [last - 1]);
});

test('return mappings and parameters after a table are validated without requiring quoted results', async () => {
    const nested = { ...definition('nestedScenario'), template: 'Child', parameters: [{ name: 'Rows' }, { name: 'Output' }] };
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'unique', match: match(nested) }),
        getView: async () => ({ identity: 'child', all: [nested], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And Child\n    Rows =\n        | Name |\n        | A |\n    Output = CallerOutput\n    Return Output as Result');
    await provider.validateDocument(document, fullValidation);
    assert.equal((published.get(document.uri.toString()) ?? []).some(item => item.code === 'kotTestToolkit.missingQuotes'), false);
    const invalid = documentWithLine('And Child\n    Rows =\n        | Name |\n        | A |\n    Unknown = CallerOutput\n    Return Missing as Result');
    await provider.validateDocument(invalid, fullValidation);
    assert.equal((published.get(invalid.uri.toString()) ?? []).filter(item => item.code === 'kotTestToolkit.extraScenarioParameter').length, 2);
});

test('bindings need a nested scenario owner and cannot belong to a built-in step', async () => {
    const known = definition('builtInStep');
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'unique', match: match(known) }),
        getView: async () => ({ identity: 'known', all: [known], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    for (const body of ['Return Result', 'Rows =', 'Result = Saved', 'And known\n    Return Result']) {
        const document = documentWithLine(body);
        await provider.validateDocument(document, fullValidation);
        assert.ok((published.get(document.uri.toString()) ?? []).some(item => item.code === 'kotTestToolkit.compilerSyntax'), body);
    }
});

test('all compiler Gherkin prefixes can own nested scenario arguments', async () => {
    const nested = { ...definition('nestedScenario'), template: 'Child', parameters: [{ name: 'Value' }] };
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'unique', match: match(nested) }),
        getView: async () => ({ identity: 'child', all: [nested], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    for (const prefix of ['Given', 'When', 'Then', 'And', 'But', 'И', 'Когда', 'Тогда', 'Затем', 'Дано', 'Допустим', 'Пусть', 'То', 'К тому же', 'Также', 'Но', 'А']) {
        const document = documentWithLine(`${prefix} Child\n    Value = 'Completed'`);
        await provider.validateDocument(document, fullValidation);
        assert.equal((published.get(document.uri.toString()) ?? []).some(item => item.code === 'kotTestToolkit.compilerSyntax'), false, prefix);
    }
});

test('multiline scalar child defaults remain implicit and are not diagnosed as missing assignments', async () => {
    const nested = { ...definition('nestedScenario'), template: 'Child',
        parameters: [{ name: 'Text', defaultValue: '"hello\nworld"' }, { name: 'Amount', defaultValue: '"100"' }] };
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'unique', match: match(nested) }),
        getView: async () => ({ identity: 'child', all: [nested], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And Child\n    Amount = "100"');
    await provider.validateDocument(document, fullValidation);
    assert.equal((published.get(document.uri.toString()) ?? []).some(item => item.code === 'kotTestToolkit.missingScenarioParameter'), false);
});

test('Gherkin diagnostics use the .feature extension instead of a stale language mode', () => {
    const exports = loadDiagnosticsModule();
    const isGherkinFeatureDocument = exports.isGherkinFeatureDocument as (
        document: { fileName: string; languageId: string }
    ) => boolean;

    assert.equal(typeof isGherkinFeatureDocument, 'function');
    assert.equal(isGherkinFeatureDocument({
        fileName: '/repo/test.yaml',
        languageId: 'feature'
    }), false);
    assert.equal(isGherkinFeatureDocument({
        fileName: '/repo/export.feature',
        languageId: 'plaintext'
    }), true);
});

for (const kind of ['builtInStep', 'userStep', 'exportScenario', 'nestedScenario'] as const) {
    test(`unified diagnostics recognize ${kind}`, async () => {
        const item = definition(kind);
        const { provider, published } = createProvider({
            resolve: async () => ({ kind: 'unique', match: match(item) }),
            getView: async () => ({ identity: kind, all: [item], byId: new Map(), byNormalizedTemplate: new Map() })
        });
        const document = documentWithLine('And project definition');

        await provider.validateDocument(document, fullValidation);

        const diagnostics = published.get(document.uri.toString()) ?? [];
        assert.equal(diagnostics.some(item => item.code === 'kotTestToolkit.unknownStep'), false);
        assert.equal(diagnostics.some(item => item.code === 'kotTestToolkit.unknownScenario'), false);
    });
}

test('project and built-in ambiguity reports every source label', async () => {
    const definitions = [
        definition('userStep', 'user', 'User library /steps/common.feature'),
        definition('builtInStep', 'built', 'Vanessa 1.2 (EN)')
    ];
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'ambiguous', matches: definitions.map(match) }),
        getView: async () => ({ identity: 'ambiguous', all: definitions, byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And project definition');

    await provider.validateDocument(document, fullValidation);

    const diagnostic = (published.get(document.uri.toString()) ?? [])
        .find(item => item.code === 'kotTestToolkit.ambiguousDefinition');
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /User library \/steps\/common\.feature/);
    assert.match(diagnostic.message, /Vanessa 1\.2 \(EN\)/);
});

test('two local definitions remain ambiguous and retain both source labels', async () => {
    const definitions = [
        definition('userStep', 'local:a', 'User library /steps/a.feature'),
        definition('userStep', 'local:b', 'User library /steps/b.feature')
    ];
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'ambiguous', matches: definitions.map(match) }),
        getView: async () => ({ identity: 'local-duplicates', all: definitions, byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And project definition');

    await provider.validateDocument(document, fullValidation);

    const diagnostic = (published.get(document.uri.toString()) ?? [])
        .find(item => item.code === 'kotTestToolkit.ambiguousDefinition');
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /steps\/a\.feature/);
    assert.match(diagnostic.message, /steps\/b\.feature/);
});

test('missing project definition produces the existing unknown-step diagnostic', async () => {
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing', invocation: 'And missing "value"' }),
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And missing "value"');

    await provider.validateDocument(document, {
        includeSuggestions: false,
        includeStepChecks: true,
        includeStepSuggestions: false,
        includeScenarioSuggestions: false
    });

    const diagnostics = published.get(document.uri.toString()) ?? [];
    assert.ok(diagnostics.some(item => item.code === 'kotTestToolkit.unknownStep'));
});

test('unknown compiler loop steps receive diagnostics and fixes retain delimiters and arguments', async () => {
    for (const [invocation, template, expected] of [
        ['Do I repeet "10" times', 'And I repeat "%1 Count" times', 'Do I repeat "10" times'],
        ['Цикл я делаю "10" раа', 'И я делаю "%1 Count" раз', 'Цикл я делаю "10" раз']
    ]) {
        const candidate = { ...definition('builtInStep'), template, normalizedTemplate: template };
        const { provider, published } = createProvider({
            resolve: async () => ({ kind: 'missing', invocation }),
            getView: async () => ({ identity: 'loop', all: [candidate], byId: new Map(), byNormalizedTemplate: new Map() })
        });
        const document = documentWithLine(invocation);
        await provider.validateDocument(document, fullValidation);
        const diagnostic = (published.get(document.uri.toString()) ?? [])
            .find(item => item.code === 'kotTestToolkit.unknownStep');
        assert.ok(diagnostic, invocation);
        assert.ok(diagnostic.message.includes(expected), diagnostic.message);
        const actions = await provider.provideCodeActions(document, diagnostic.range, { diagnostics: [diagnostic] }, { isCancellationRequested: false });
        assert.ok(actions.some(action => action.edit?.replacements.some(replacement =>
            (replacement as { value: string }).value === `    ${expected}`)), expected);
    }
});

test('Feature diagnostics reuse project definitions for unknown steps', async () => {
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing', invocation: 'Given a missing project step' }),
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = featureDocumentWithLine('Given a missing project step');

    await provider.validateDocument(document as ReturnType<typeof documentWithLine>, {
        includeSuggestions: false,
        includeStepChecks: true,
        includeStepSuggestions: false,
        includeScenarioSuggestions: false
    });

    const diagnostics = published.get(document.uri.toString()) ?? [];
    assert.ok(diagnostics.some(item => item.code === 'kotTestToolkit.unknownStep'));
});

test('compiled SPPR calls to a main scenario are recognized while unknown calls still receive diagnostics', async t => {
    const target = localFileUri('/repo/start/meta.yaml');
    const scenarios = buildScenarioCatalog([{ name: 'I_start_my_first_launch_templates', yamlFileUri: vscode.Uri.parse(target) as any,
        relativePath: 'start', hasTestSettings: true }]);
    const subscribe = () => ({ dispose() {} });
    const resolver = new ProjectDefinitionResolver({
        local: { getSnapshot: () => null, ensureReady: async () => { throw new Error('No local definitions'); }, onDidChangeSnapshot: subscribe },
        scenarios: { getScenarioCatalog: () => scenarios, ensureFreshScenarioCatalog: async () => scenarios, onDidUpdateScenarioCatalog: subscribe },
        steps: { getCatalog: async () => ({ identity: 'empty', source: 'local', catalogVersion: 'test', steps: [] }), onDidChangeCatalog: subscribe }
    });
    t.after(() => resolver.dispose());
    const { provider, published } = createProvider(resolver);
    const doc = featureDocumentWithLine('*And I_start_my_first_launch_templates\n*And nonexistent scenario\nAnd I_start_my_first_launch_templates');
    await provider.validateDocument(doc, { ...fullValidation, includeStepSuggestions: false });
    const diagnostics = published.get(doc.uri.toString()) ?? [];
    assert.deepEqual(Array.from(diagnostics, item => [item.code, item.range.start.line]), [
        ['kotTestToolkit.unknownStep', 4], ['kotTestToolkit.unknownStep', 5]
    ]);
});

test('probable missing step quotes use the missing-quotes diagnostic code', async () => {
    const candidate = {
        ...definition('builtInStep'),
        template: 'And I choose "%1 Value"',
        normalizedTemplate: 'And I choose "%1 Value"'
    };
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing', invocation: 'And I choose value' }),
        getView: async () => ({
            identity: 'quoted-candidate',
            all: [candidate],
            byId: new Map(),
            byNormalizedTemplate: new Map()
        })
    });
    const document = documentWithLine('And I choose value');

    await provider.validateDocument(document, fullValidation);

    const diagnostics = published.get(document.uri.toString()) ?? [];
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'kotTestToolkit.missingQuotes');
});

test('does not publish diagnostics whose codes are ignored in configuration', async () => {
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing', invocation: 'And missing "value"' }),
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    }, ['kotTestToolkit.unknownStep']);
    const document = documentWithLine('And missing "value"');

    await provider.validateDocument(document, {
        includeSuggestions: false,
        includeStepChecks: true,
        includeStepSuggestions: false,
        includeScenarioSuggestions: false
    });

    const diagnostics = published.get(document.uri.toString()) ?? [];
    assert.equal(diagnostics.some(item => item.code === 'kotTestToolkit.unknownStep'), false);
});

test('reapplies changed ignored diagnostic codes without validating the document again', async () => {
    const ignoredDiagnosticCodes: string[] = [];
    const { provider, published } = createProvider({
        resolve: async () => ({ kind: 'missing', invocation: 'And missing "value"' }),
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    }, ignoredDiagnosticCodes);
    const document = documentWithLine('And missing "value"');

    await provider.validateDocument(document, {
        includeSuggestions: false,
        includeStepChecks: true,
        includeStepSuggestions: false,
        includeScenarioSuggestions: false
    });
    assert.equal((published.get(document.uri.toString()) ?? []).length, 1);

    ignoredDiagnosticCodes.push('kotTestToolkit.unknownStep');
    provider.republishDiagnostics();
    assert.equal((published.get(document.uri.toString()) ?? []).length, 0);

    ignoredDiagnosticCodes.length = 0;
    provider.republishDiagnostics();
    assert.equal((published.get(document.uri.toString()) ?? []).length, 1);
});

test('similarity lookup stops when the request is cancelled', async () => {
    const token = { isCancellationRequested: false };
    const candidate = definition('builtInStep');
    const { provider } = createProvider({
        getView: async () => {
            token.isCancellationRequested = true;
            return { identity: 'cancelled', all: [candidate], byId: new Map(), byNormalizedTemplate: new Map() };
        }
    });
    const document = documentWithLine('And missing "value"');
    const diagnostic = new Diagnostic(new Range(1, 4, 1, 23), 'Unknown', 0);
    diagnostic.source = 'KOT for 1C';
    diagnostic.code = 'kotTestToolkit.unknownStep';

    const actions = await provider.provideCodeActions(
        document,
        diagnostic.range,
        { diagnostics: [diagnostic] },
        token
    );

    assert.equal(actions.length, 0);
});

test('unknown invocation offers both creation commands with a serializable seed', async () => {
    const { provider } = createProvider({
        getView: async () => ({ identity: 'empty', all: [], byId: new Map(), byNormalizedTemplate: new Map() })
    });
    const document = documentWithLine('And missing "value"');
    const diagnostic = new Diagnostic(new Range(1, 4, 1, 23), 'Unknown', 0);
    diagnostic.source = 'KOT for 1C';
    diagnostic.code = 'kotTestToolkit.unknownStep';

    const actions = await provider.provideCodeActions(
        document,
        diagnostic.range,
        { diagnostics: [diagnostic] },
        { isCancellationRequested: false }
    );
    const creationActions = actions.filter(action => action.command?.command.startsWith('kotTestToolkit.create'));

    assert.deepEqual(
        Array.from(creationActions, action => action.command?.command).sort(),
        ['kotTestToolkit.createExportScenario', 'kotTestToolkit.createUserStep']
    );
    for (const action of creationActions) {
        const seed = action.command?.arguments?.[0] as Record<string, unknown>;
        assert.equal(seed.invocation, 'And missing "value"');
        assert.equal(seed.language, 'en');
        assert.equal(seed.documentUri, 'file:///repo/scenario.yaml');
        assert.deepEqual(JSON.parse(JSON.stringify(seed.range)), {
            start: { line: 1, character: 4 },
            end: { line: 1, character: 23 }
        });
        assert.doesNotThrow(() => JSON.stringify(seed));
    }
});
