import assert from 'node:assert/strict';
import test from 'node:test';
import type * as vscode from 'vscode';
import type { TestInfo } from '../src/types';
import type { ResolvedStepCatalog } from '../src/stepCatalog';
import { buildScenarioCatalog, type ScenarioCatalog } from '../src/scenarioCatalog';
import { buildProjectDefinitionInsertion } from '../src/projectDefinitionSnippet';
import type {
    ProjectDefinition,
    ProjectDefinitionSnapshot
} from '../src/projectDefinition';
import { buildProjectDefinitionSnapshot } from '../src/projectDefinitionIndex';
import {
    ProjectDefinitionResolver,
    type ProjectDefinitionViewChangeEvent
} from '../src/projectDefinitionResolver';

class EventHub<T> {
    readonly listeners = new Set<(event: T) => void>();
    readonly event = (listener: (event: T) => void) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    };
    fire(event: T): void {
        for (const listener of this.listeners) {
            listener(event);
        }
    }
}

test('changing a parameter default or type refreshes callable snippets and view identity', async () => {
    const nested = scenario('ProcessRows', 'file:///workspace-a/nested/scen.yaml', 'nested', ['Rows']);
    const harness = createHarness({ scenarios: buildScenarioCatalog([{ ...nested, parameterDefaults: { Rows: '"old"' } }]) });
    const before = await harness.resolver.getView(uri('file:///workspace-a/scen.yaml'));
    harness.setScenarios(buildScenarioCatalog([{ ...nested, parameterDefaults: { Rows: '| Name |\n| A |' }, parameterTypes: { Rows: 'table' } }]));
    const after = await harness.resolver.getView(uri('file:///workspace-a/scen.yaml'));
    assert.notEqual(after.identity, before.identity);
    const definition = after.all.find(item => item.kind === 'nestedScenario')!;
    assert.equal(buildProjectDefinitionInsertion(definition, { fallbackKeyword: 'And', language: 'en', documentFormat: 'yaml' }).displayText,
        'And ProcessRows\n    Rows =\n        | Name |\n        | A |');
});

function uri(value: string): vscode.Uri {
    return { toString: () => value } as vscode.Uri;
}

function scenario(
    name: string,
    target: string,
    relativePath: string,
    parameters: string[] = [],
    scenarioCategory?: string
): TestInfo {
    return {
        name,
        yamlFileUri: uri(target),
        relativePath,
        scenarioDescription: `Description of ${name}`,
        parameters,
        scenarioCategory
    };
}

function localDefinition(
    id: string,
    kind: 'userStep' | 'exportScenario',
    template: string,
    sourceUri: string
): ProjectDefinition {
    return {
        id,
        kind,
        template,
        normalizedTemplate: template,
        parameters: [],
        sourceLabel: kind === 'userStep' ? 'User steps (Library)' : 'Project exports (Library)',
        workspaceFolderUri: 'file:///workspace-a',
        profileId: 'active',
        libraryRootUri: 'file:///workspace-a/lib',
        definitionLocation: {
            uri: sourceUri,
            range: {
                start: { line: 1, character: 0 },
                end: { line: 1, character: template.length }
            }
        }
    };
}

function localSnapshot(definitions: readonly ProjectDefinition[]): ProjectDefinitionSnapshot {
    return buildProjectDefinitionSnapshot({
        configurationIdentity: 'local-configuration',
        workspaceFolderUri: 'file:///workspace-a',
        profileId: 'active',
        generation: 1,
        parserVersion: 'parser-v1',
        files: definitions.map((definition, index) => ({
            uri: definition.definitionLocation?.uri ?? `file:///source-${index}`,
            size: 10,
            mtimeMs: index + 1,
            parserVersion: 'parser-v1',
            definitions: [definition],
            warnings: []
        }))
    });
}

function catalog(identity: string, pattern: string): ResolvedStepCatalog {
    return {
        identity,
        catalogVersion: identity,
        source: 'versioned-cache',
        steps: [{
            id: `${identity}-step`,
            ru: { pattern, description: `RU ${pattern}` },
            en: { pattern: `And ${pattern}`, description: `EN ${pattern}` }
        }]
    };
}

function createHarness(options: {
    local?: ProjectDefinitionSnapshot | null;
    snapshotLookupUnavailable?: boolean;
    scenarios?: ScenarioCatalog;
    catalogs?: ReadonlyMap<string, ResolvedStepCatalog>;
    resolveResource?: (resource?: vscode.Uri) => vscode.Uri | undefined;
} = {}) {
    let local = options.local ?? null;
    let scenarios = options.scenarios ?? buildScenarioCatalog([]);
    const localEvents = new EventHub<{
        current: ProjectDefinitionSnapshot;
        previous: ProjectDefinitionSnapshot | null;
        reason: 'scan';
    }>();
    const scenarioEvents = new EventHub<ScenarioCatalog | null>();
    const catalogEvents = new EventHub<{
        workspaceFolderUri?: vscode.Uri;
        oldIdentity?: string;
        newIdentity: string;
    }>();
    const defaultCatalog = catalog('default-catalog', 'И встроенный шаг');
    const catalogs = options.catalogs ?? new Map([['default', defaultCatalog]]);
    const catalogResources: Array<string | undefined> = [];
    const snapshotResources: Array<string | undefined> = [];

    const resolver = new ProjectDefinitionResolver({
        resolveResource: options.resolveResource,
        local: {
            getSnapshot: resource => { snapshotResources.push(resource?.toString()); return options.snapshotLookupUnavailable ? null : local; },
            ensureReady: async resource => {
                snapshotResources.push(resource?.toString());
                if (!local) {
                    throw new Error('not ready');
                }
                return local;
            },
            onDidChangeSnapshot: localEvents.event
        },
        scenarios: {
            getScenarioCatalog: () => scenarios,
            ensureFreshScenarioCatalog: async () => scenarios,
            onDidUpdateScenarioCatalog: scenarioEvents.event
        },
        steps: {
            getCatalog: async resource => {
                catalogResources.push(resource?.toString());
                const key = resource?.toString().includes('workspace-b') ? 'b' : 'a';
                return catalogs.get(key) ?? catalogs.get('default') ?? defaultCatalog;
            },
            onDidChangeCatalog: catalogEvents.event
        }
    });

    return {
        resolver,
        catalogResources,
        snapshotResources,
        localEvents,
        scenarioEvents,
        catalogEvents,
        setLocal(value: ProjectDefinitionSnapshot) {
            const previous = local;
            local = value;
            localEvents.fire({ current: value, previous, reason: 'scan' });
        },
        setScenarios(value: ScenarioCatalog) {
            scenarios = value;
            scenarioEvents.fire(value);
        }
    };
}



test('ensureReady retains the physically routed local snapshot when its URI alias cannot be looked up synchronously', async () => {
    const exportDefinition = localDefinition(
        'export',
        'exportScenario',
        'Window is ready',
        'file:///physical/libraries/exports.feature'
    );
    const { resolver } = createHarness({
        local: localSnapshot([exportDefinition]),
        snapshotLookupUnavailable: true
    });

    const view = await resolver.ensureReady(uri('file:///alias/libraries/exports.feature'));

    assert.equal(view.all.some(item => item.id === 'export'), true);
});

test('ensureReady resolves the built-in catalog in the routed workspace', async () => {
    const { resolver, catalogResources } = createHarness({
        local: localSnapshot([]),
        snapshotLookupUnavailable: true
    });

    await resolver.ensureReady(uri('file:///external-alias/libraries/exports.feature'));

    assert.deepEqual(catalogResources, ['file:///workspace-a']);
});

test('composes all four definition kinds and preserves localized built-in variants', async () => {
    const local = localSnapshot([
        localDefinition('user', 'userStep', 'И пользовательский шаг', 'file:///workspace-a/UserSteps.bsl'),
        localDefinition('export', 'exportScenario', 'Экспортный сценарий', 'file:///workspace-a/exports.feature')
    ]);
    const scenarios = buildScenarioCatalog([
        scenario('Вложенный сценарий', 'file:///workspace-a/nested/scen.yaml', 'nested', ['Пользователь'])
    ]);
    const { resolver } = createHarness({ local, scenarios });

    const view = await resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.deepEqual(new Set(view.all.map(item => item.kind)), new Set([
        'builtInStep',
        'userStep',
        'exportScenario',
        'nestedScenario'
    ]));
    assert.equal(view.all.filter(item => item.kind === 'builtInStep').length, 2);
    assert.equal(view.all.find(item => item.kind === 'nestedScenario')?.definitionLocation?.uri,
        'file:///workspace-a/nested/scen.yaml');
    assert.deepEqual(
        view.all.find(item => item.kind === 'nestedScenario')?.parameters.map(item => item.name),
        ['Пользователь']
    );
});

test('excludes tab-backed main scenarios from callable project definitions and identity', async () => {
    const nested = scenario(
        'Callable helper',
        'file:///workspace-a/nested/scen.yaml',
        'nested'
    );
    const main = {
        ...scenario('Main test', 'file:///workspace-a/main/scen.yaml', 'main'),
        tabName: 'Smoke'
    };
    const first = createHarness({ scenarios: buildScenarioCatalog([nested, main]) });
    const second = createHarness({ scenarios: buildScenarioCatalog([nested]) });

    const withMain = await first.resolver.getView(uri('file:///workspace-a/test.feature'));
    const withoutMain = await second.resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.deepEqual(
        withMain.all.filter(item => item.kind === 'nestedScenario').map(item => item.template),
        ['Callable helper']
    );
    assert.equal(withMain.identity, withoutMain.identity);
    assert.equal((await first.resolver.resolve(uri('file:///workspace-a/test.feature'), 'And Main test', withMain)).kind, 'missing');
    const compiler = await first.resolver.resolve(uri('file:///workspace-a/scen.yaml'), 'And Main test', withMain, { compilerScenario: true });
    assert.equal(compiler.kind, 'unique');
    if (compiler.kind === 'unique') { assert.equal(compiler.match.definition.id, 'mainScenario:file:///workspace-a/main/scen.yaml'); }
});

test('resolves calls to main scenarios in SPPR sources and expanded compiled features', async () => {
    const callee = { ...scenario('I_start_my_first_launch_templates', 'file:///workspace-a/main/meta.yaml', 'main'), hasTestSettings: true };
    const caller = { ...scenario('0084_Monkey_tests', 'file:///workspace-a/caller/meta.yaml', 'caller'), hasTestSettings: true };
    const legacy = scenario('Legacy caller', 'file:///workspace-a/legacy/scen.yaml', 'legacy');
    const process = { ...scenario('Process', 'file:///workspace-a/process/meta.yaml', 'process'), kind: 'process' as const };
    const harness = createHarness({ scenarios: buildScenarioCatalog([callee, caller, legacy, process]) });
    const resource = uri('file:///workspace-a/compiled.feature');
    const regular = await harness.resolver.getView(resource);
    const references = await harness.resolver.getView(resource, { includeMainScenarios: true });
    const id = `mainScenario:${callee.yamlFileUri.toString()}`;
    assert.equal(regular.byId.has(id), false);
    assert.equal(references.byId.get(id)?.template, callee.name);
    assert.equal(references.byId.has(`mainScenario:${process.yamlFileUri.toString()}`), false);
    for (const [source, invocation] of [
        ['file:///workspace-a/caller/scen.feature', `And ${callee.name}`],
        ['file:///workspace-a/legacy/scen.yaml', `And ${callee.name}`],
        ['file:///workspace-a/compiled.feature', `    *And ${callee.name}`],
        ['file:///workspace-a/compiled.feature', `    *И ${callee.name.toUpperCase()}`]
    ]) {
        for (const view of [regular, references]) {
            const result = await harness.resolver.resolve(uri(source), invocation, view);
            assert.equal(result.kind, 'unique');
            if (result.kind === 'unique') { assert.equal(result.match.definition.id, id); }
        }
    }
    for (const view of [regular, references]) {
        assert.equal((await harness.resolver.resolve(resource, `And ${callee.name}`, view)).kind, 'missing');
        assert.equal((await harness.resolver.resolve(resource, '*And missing scenario', view)).kind, 'missing');
    }
    harness.setScenarios(buildScenarioCatalog([{ ...callee, name: 'Renamed', scenarioCodeLine: 5 }, caller, legacy, process]));
    const updated = await harness.resolver.getView(resource, { includeMainScenarios: true });
    assert.notEqual(updated.identity, references.identity);
    assert.equal(updated.byId.get(id)?.template, 'Renamed');
    assert.equal((await harness.resolver.getView(resource)).identity, regular.identity);
});

test('main scenario resolution preserves ordinary definition priority and reports ambiguous main calls', async () => {
    const nested = scenario('Helper', 'file:///workspace-a/nested/scen.yaml', 'nested');
    const main = { ...scenario('Helper', 'file:///workspace-a/main/scen.yaml', 'main'), hasTestSettings: true };
    const duplicates = [main, { ...main, yamlFileUri: uri('file:///workspace-a/other/scen.yaml') }];
    const harness = createHarness({ scenarios: buildScenarioCatalog([nested, ...duplicates]) });
    const resource = uri('file:///workspace-a/compiled.feature');
    const full = await harness.resolver.getView(resource, { includeMainScenarios: true });
    const match = await harness.resolver.resolve(resource, '*And Helper', full);
    assert.equal(match.kind, 'unique');
    if (match.kind === 'unique') { assert.equal(match.match.definition.id, nested.yamlFileUri.toString()); }
    harness.setScenarios(buildScenarioCatalog(duplicates));
    for (const view of [await harness.resolver.getView(resource), await harness.resolver.getView(resource, { includeMainScenarios: true })]) {
        const result = await harness.resolver.resolve(resource, '*And Helper', view);
        assert.equal(result.kind, 'ambiguous');
        if (result.kind === 'ambiguous') { assert.equal(result.matches.length, 2); }
    }
});

test('pairs localized built-in variants into a family and selects their category path', async () => {
    const categorizedCatalog: ResolvedStepCatalog = {
        identity: 'categorized-catalog',
        catalogVersion: '1.2.3.4',
        source: 'remote-cache',
        steps: [{
            id: 'open-form',
            ru: { pattern: 'И открываю форму', description: 'Открывает форму.' },
            en: { pattern: 'And I open form', description: 'Opens a form.' },
            categoryPath: {
                ru: ['Интерфейс', 'Формы'],
                en: ['UI', 'Forms']
            }
        }]
    };
    const { resolver } = createHarness({
        catalogs: new Map([['a', categorizedCatalog]])
    });

    const view = await resolver.getView(uri('file:///workspace-a/test.feature'));
    const russian = view.byId.get('open-form:ru');
    const english = view.byId.get('open-form:en');

    assert.equal(russian?.familyId, 'open-form');
    assert.equal(english?.familyId, 'open-form');
    assert.deepEqual(russian?.categoryPath, ['Интерфейс', 'Формы']);
    assert.deepEqual(english?.categoryPath, ['UI', 'Forms']);
});

test('coalesces exact built-in translation aliases without hiding distinct localized definitions', async () => {
    const aliasCatalog: ResolvedStepCatalog = {
        identity: 'alias-catalog',
        catalogVersion: '1.2.043.42',
        source: 'versioned-cache',
        steps: [
            {
                id: 'close-present',
                ru: {
                    pattern: 'И я закрываю все окна клиентского приложения',
                    description: 'Закрывает все окна.'
                },
                en: {
                    pattern: 'And I close all client application windows',
                    description: 'Closes all current TestClient windows.'
                }
            },
            {
                id: 'close-past',
                ru: {
                    pattern: 'И я закрыл все окна клиентского приложения',
                    description: 'Закрывает все окна.'
                },
                en: {
                    pattern: 'And I close all client application windows',
                    description: 'Closes all current TestClient windows.'
                }
            }
        ]
    };
    const { resolver } = createHarness({ catalogs: new Map([['a', aliasCatalog]]) });
    const resource = uri('file:///workspace-a/test.feature');
    const view = await resolver.getView(resource);

    assert.equal(
        view.all.filter(item => item.kind === 'builtInStep' && item.language === 'en').length,
        1
    );
    assert.equal(
        view.all.filter(item => item.kind === 'builtInStep' && item.language === 'ru').length,
        2
    );
    assert.equal(
        (await resolver.resolve(resource, 'And I close all client application windows', view)).kind,
        'unique'
    );
});

test('keeps uncategorized schema-v1 built-ins without a category path', async () => {
    const { resolver } = createHarness();
    const view = await resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.equal(
        view.all.find(item => item.kind === 'builtInStep')?.categoryPath,
        undefined
    );
});

test('keeps only positional placeholders as parameters of a multiline built-in step', async () => {
    const pattern = [
        'And I go to line in "%1 TableName" table',
        '| \'Name\' |',
        '| \'Item1\' |'
    ].join('\n');
    const multilineCatalog: ResolvedStepCatalog = {
        identity: 'multiline-catalog',
        catalogVersion: 'test',
        source: 'versioned-cache',
        steps: [{
            id: 'multiline-table-step',
            en: { pattern, description: 'Moves to the matching table line.' }
        }]
    };
    const { resolver } = createHarness({ catalogs: new Map([['a', multilineCatalog]]) });

    const view = await resolver.getView(uri('file:///workspace-a/test.feature'));
    const definition = view.all.find(item => item.id === 'multiline-table-step:en');

    assert.deepEqual(definition?.parameters.map(item => item.name), ['TableName']);
});

test('matches the invocation line of a multiline built-in step and retains its full template', async () => {
    const pattern = [
        'And I go to line in "%1 TableName" table',
        '| \'Name\' |',
        '| \'Item1\' |'
    ].join('\n');
    const multilineCatalog: ResolvedStepCatalog = {
        identity: 'multiline-catalog',
        catalogVersion: 'test',
        source: 'versioned-cache',
        steps: [{
            id: 'multiline-table-step',
            en: { pattern, description: 'Moves to the matching table line.' }
        }]
    };
    const { resolver } = createHarness({ catalogs: new Map([['a', multilineCatalog]]) });
    const resource = uri('file:///workspace-a/test.feature');

    const view = await resolver.getView(resource);
    const resolution = await resolver.resolve(resource, 'And I go to line in "List" table', view);

    assert.equal(resolution.kind, 'unique');
    assert.equal(view.all.find(item => item.id === 'multiline-table-step:en')?.template, pattern);
});

test('uses resource-specific built-in catalogs while local definitions are unavailable', async () => {
    const catalogs = new Map([
        ['a', catalog('catalog-a', 'A-only')],
        ['b', catalog('catalog-b', 'B-only')]
    ]);
    const { resolver } = createHarness({ catalogs, local: null });

    const first = await resolver.getView(uri('file:///workspace-a/test.feature'));
    const second = await resolver.getView(uri('file:///workspace-b/test.feature'));

    assert.equal(first.all.some(item => item.template.includes('A-only')), true);
    assert.equal(second.all.some(item => item.template.includes('B-only')), true);
    assert.equal(first.all.some(item => item.kind === 'userStep'), false);
    assert.notEqual(first.identity, second.identity);
});

test('retains nested duplicates and reports project versus built-in ambiguity', async () => {
    const duplicateTemplate = 'И общий шаг';
    const catalogs = new Map([['a', catalog('catalog-a', duplicateTemplate)]]);
    const local = localSnapshot([
        localDefinition('local-duplicate', 'userStep', duplicateTemplate, 'file:///workspace-a/UserSteps.bsl')
    ]);
    const scenarios = buildScenarioCatalog([
        scenario('Duplicate nested', 'file:///workspace-a/one/scen.yaml', 'one'),
        scenario('Duplicate nested', 'file:///workspace-a/two/scen.yaml', 'two')
    ]);
    const { resolver } = createHarness({ catalogs, local, scenarios });
    const view = await resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.equal(view.all.filter(item => item.kind === 'nestedScenario').length, 2);
    const resolution = await resolver.resolve(
        uri('file:///workspace-a/test.feature'),
        duplicateTemplate
    );
    assert.equal(resolution.kind, 'ambiguous');
    if (resolution.kind === 'ambiguous') {
        assert.deepEqual(new Set(resolution.matches.map(item => item.definition.kind)), new Set([
            'builtInStep',
            'userStep'
        ]));
    }
});

test('produces deterministic origin labels and identities for reordered nested catalogs', async () => {
    const one = scenario('One', 'file:///workspace-a/one/scen.yaml', 'one');
    const two = scenario('Two', 'file:///workspace-a/two/scen.yaml', 'two');
    const first = createHarness({ scenarios: buildScenarioCatalog([two, one]) });
    const second = createHarness({ scenarios: buildScenarioCatalog([one, two]) });

    const left = await first.resolver.getView(uri('file:///workspace-a/test.feature'));
    const right = await second.resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.equal(left.identity, right.identity);
    assert.deepEqual(
        left.all.filter(item => item.kind === 'nestedScenario').map(item => item.sourceLabel),
        ['Nested scenario (one)', 'Nested scenario (two)']
    );
    assert.equal(left.all.some(item => item.sourceLabel.includes('Vanessa')), true);
});

test('category-only scenario changes rebuild resolver identity and nested definition', async () => {
    const target = 'file:///workspace-a/nested/scen.yaml';
    const harness = createHarness({
        scenarios: buildScenarioCatalog([
            scenario('Create order', target, 'nested', [], 'Sales.Orders')
        ])
    });
    const resource = uri('file:///workspace-a/test.feature');
    const before = await harness.resolver.getView(resource);

    harness.setScenarios(buildScenarioCatalog([
        scenario('Create order', target, 'nested', [], 'Sales.Documents')
    ]));
    const after = await harness.resolver.getView(resource);

    assert.notEqual(after.identity, before.identity);
    assert.equal(
        after.all.find(item => item.kind === 'nestedScenario')?.category,
        'Sales.Documents'
    );
});

test('code-only scenario changes rebuild resolver identity and nested definition', async () => {
    const target = 'file:///workspace-a/nested/scen.yaml';
    const original = {
        ...scenario('Create order', target, 'nested'),
        scenarioCode: '000001'
    };
    const harness = createHarness({ scenarios: buildScenarioCatalog([original]) });
    const resource = uri('file:///workspace-a/test.feature');
    const before = await harness.resolver.getView(resource);

    harness.setScenarios(buildScenarioCatalog([{ ...original, scenarioCode: '000002' }]));
    const after = await harness.resolver.getView(resource);

    assert.notEqual(after.identity, before.identity);
    assert.equal(
        after.all.find(item => item.kind === 'nestedScenario')?.scenarioCode,
        '000002'
    );
});

test('emits view invalidation and rebuilds after a local snapshot change', async () => {
    const initial = localSnapshot([
        localDefinition('one', 'userStep', 'И первый', 'file:///workspace-a/one.bsl')
    ]);
    const next = localSnapshot([
        localDefinition('two', 'userStep', 'И второй', 'file:///workspace-a/two.bsl')
    ]);
    const harness = createHarness({ local: initial });
    const changes: ProjectDefinitionViewChangeEvent[] = [];
    harness.resolver.onDidChangeView(event => changes.push(event));
    await harness.resolver.getView(uri('file:///workspace-a/test.feature'));

    harness.setLocal(next);
    const view = await harness.resolver.getView(uri('file:///workspace-a/test.feature'));

    assert.equal(changes.at(-1)?.reason, 'local');
    assert.equal(changes.at(-1)?.workspaceFolderUri, 'file:///workspace-a');
    assert.equal(view.all.some(item => item.id === 'two'), true);
    assert.equal(view.all.some(item => item.id === 'one'), false);
});
