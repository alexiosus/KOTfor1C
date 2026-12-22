import { createHash } from 'node:crypto';
import type * as vscode from 'vscode';
import type { TestInfo } from './types';
import {
    createProjectDefinitionView,
    normalizeProjectDefinitionTemplate,
    type ProjectDefinition,
    type ProjectDefinitionMatch,
    type ProjectDefinitionParameter,
    type ProjectDefinitionResolution,
    type ProjectDefinitionSnapshot,
    type ProjectDefinitionView
} from './projectDefinition';
import { projectInvocationBody, resolveProjectInvocation } from './projectDefinitionMatcher';
import type {
    CancellationTokenLike,
    DisposableLike,
    ProjectDefinitionIndexProvider,
    ProjectDefinitionSnapshotChangeEvent
} from './projectDefinitionIndexService';
import type { ScenarioCatalog, ScenarioCatalogProvider } from './scenarioCatalog';
import {
    executableStepDefinitions,
    type BuiltInStepDefinition,
    type ResolvedStepCatalog,
    type StepTextVariant
} from './stepCatalog';
import type { StepCatalogChangeEvent } from './stepCatalogService';

export interface ProjectDefinitionViewChangeEvent {
    readonly workspaceFolderUri?: string;
    readonly reason: 'local' | 'scenario' | 'builtIn';
}

export interface ProjectDefinitionStepCatalogProvider {
    getCatalog(documentUri?: vscode.Uri): Promise<ResolvedStepCatalog>;
    readonly onDidChangeCatalog: vscode.Event<StepCatalogChangeEvent>;
}

export interface ProjectDefinitionResolverDependencies {
    readonly local: ProjectDefinitionIndexProvider;
    readonly scenarios: ScenarioCatalogProvider;
    readonly steps: ProjectDefinitionStepCatalogProvider;
}

class SimpleEmitter<T> implements DisposableLike {
    readonly #listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void): DisposableLike => {
        this.#listeners.add(listener);
        return { dispose: () => this.#listeners.delete(listener) };
    };

    fire(event: T): void {
        for (const listener of [...this.#listeners]) {
            listener(event);
        }
    }

    dispose(): void {
        this.#listeners.clear();
    }
}

function templateParameters(template: string): readonly ProjectDefinitionParameter[] {
    const invocationLine = template.split(/\r\n|\r|\n/u, 1)[0] ?? template;
    return Object.freeze(Array.from(
        invocationLine.matchAll(/(["'])\s*%\d+\s+([^"']*?)\s*\1/gu)
    ).map((match, index) => {
        const catalogHint = match[2]?.trim();
        return Object.freeze({
            name: catalogHint || `Parameter${index + 1}`,
            index,
            source: 'quoted' as const
        });
    }));
}

function builtInVariant(
    catalog: ResolvedStepCatalog,
    step: BuiltInStepDefinition,
    language: 'ru' | 'en',
    variant: StepTextVariant
): ProjectDefinition {
    const categoryPath = step.categoryPath?.[language];
    return Object.freeze({
        id: `${step.id}:${language}`,
        familyId: step.id,
        kind: 'builtInStep',
        template: variant.pattern,
        normalizedTemplate: normalizeProjectDefinitionTemplate(variant.pattern),
        language,
        parameters: templateParameters(variant.pattern),
        description: variant.description || undefined,
        ...(categoryPath ? { categoryPath: Object.freeze([...categoryPath]) } : {}),
        sourceLabel: `Vanessa ${catalog.catalogVersion} (${language.toLocaleUpperCase()})`
    });
}

function builtInDefinitions(catalog: ResolvedStepCatalog): readonly ProjectDefinition[] {
    const result: ProjectDefinition[] = [];
    const aliases = new Set<string>();
    const append = (
        step: BuiltInStepDefinition,
        language: 'ru' | 'en',
        variant: StepTextVariant
    ): void => {
        const definition = builtInVariant(catalog, step, language, variant);
        const invocationLine = variant.pattern.split(/\r\n|\r|\n/u, 1)[0] ?? variant.pattern;
        const aliasKey = [
            language,
            normalizeProjectDefinitionTemplate(invocationLine).toLocaleLowerCase(),
            normalizeProjectDefinitionTemplate(variant.description || '').toLocaleLowerCase(),
            definition.parameters.map(parameter => parameter.source).join(',')
        ].join('\0');
        if (aliases.has(aliasKey)) {
            return;
        }
        aliases.add(aliasKey);
        result.push(definition);
    };
    for (const step of executableStepDefinitions(catalog.steps)) {
        if (step.ru) {
            append(step, 'ru', step.ru);
        }
        if (step.en) {
            append(step, 'en', step.en);
        }
    }
    return result;
}

function scenarioLocation(scenario: TestInfo) {
    const line = scenario.scenarioCodeLine ?? 0;
    const startCharacter = scenario.scenarioCodeLineStartCharacter ?? 0;
    const endCharacter = scenario.scenarioCodeLineEndCharacter ?? startCharacter;
    return Object.freeze({
        uri: scenario.yamlFileUri.toString(),
        range: Object.freeze({
            start: Object.freeze({ line, character: startCharacter }),
            end: Object.freeze({ line, character: endCharacter })
        })
    });
}

function nestedDefinition(scenario: TestInfo, callableMain = false): ProjectDefinition {
    const uri = scenario.yamlFileUri.toString();
    const parameters = (scenario.parameters ?? [])
        .map(name => name.trim())
        .filter(Boolean)
        .map((name, index) => Object.freeze({
            name,
            index,
            source: 'snippet' as const,
            defaultValue: scenario.parameterDefaults?.[name],
            ...(scenario.parameterTypes?.[name] ? { type: scenario.parameterTypes[name] } : {})
        }));
    return Object.freeze({
        id: callableMain ? `mainScenario:${uri}` : uri,
        kind: 'nestedScenario',
        template: scenario.name,
        normalizedTemplate: normalizeProjectDefinitionTemplate(scenario.name),
        parameters: Object.freeze(parameters),
        description: scenario.scenarioDescription || undefined,
        category: scenario.scenarioCategory || undefined,
        scenarioCode: scenario.scenarioCode || undefined,
        sourceLabel: `${callableMain ? 'Main scenario' : 'Nested scenario'} (${scenario.relativePath || scenario.name})`,
        definitionLocation: scenarioLocation(scenario)
    });
}

export function isCallableNestedScenario(
    scenario: Pick<TestInfo, 'tabName' | 'hasTestSettings' | 'kind'>
): boolean {
    return scenario.kind !== 'process' && !(scenario.hasTestSettings ?? !!scenario.tabName?.trim());
}

function callableNestedScenarios(catalog: ScenarioCatalog): readonly TestInfo[] {
    return catalog.all.filter(isCallableNestedScenario);
}

function isCompilerScenarioInvocation(resource: vscode.Uri | undefined, invocation: string, catalog: ScenarioCatalog | null): boolean {
    // The compiler marks expanded SPPR calls with *And, *И and their equivalents.
    if (/^\s*\*/u.test(invocation) && !projectInvocationBody(invocation).startsWith('*')) { return true; }
    const uri = resource?.toString();
    if (!uri || !catalog) { return false; }
    const metadataUri = uri.replace(/\/scen\.feature$/iu, '/meta.yaml');
    const scenario = catalog.byUri.get(metadataUri);
    return !!scenario && scenario.kind !== 'process';
}

function isMainScenarioDefinition(definition: ProjectDefinition): boolean {
    return definition.id.startsWith('mainScenario:');
}

function resolutionFromMatches(invocation: string, matches: readonly ProjectDefinitionMatch[]): ProjectDefinitionResolution {
    if (matches.length === 1) { return { kind: 'unique', match: matches[0] }; }
    return matches.length ? { kind: 'ambiguous', matches } : { kind: 'missing', invocation };
}

function scenarioIdentity(scenarios: readonly TestInfo[]): string {
    const hash = createHash('sha256');
    const signatures = scenarios.map(scenario => ({
        uri: scenario.yamlFileUri.toString(),
        name: scenario.name,
        parameters: scenario.parameters ?? [],
        parameterDefaults: scenario.parameterDefaults ?? {},
        parameterTypes: scenario.parameterTypes ?? {},
        description: scenario.scenarioDescription ?? '',
        category: scenario.scenarioCategory ?? '',
        code: scenario.scenarioCode ?? '',
        codeLine: scenario.scenarioCodeLine,
        codeStart: scenario.scenarioCodeLineStartCharacter,
        codeEnd: scenario.scenarioCodeLineEndCharacter
    })).sort((left, right) =>
        left.uri.localeCompare(right.uri)
        || left.name.localeCompare(right.name)
        || JSON.stringify(left.parameters).localeCompare(JSON.stringify(right.parameters))
    );
    hash.update(JSON.stringify(signatures), 'utf8');
    return `scenarios:${hash.digest('hex')}`;
}

function compositeIdentity(
    builtInIdentity: string,
    nestedIdentity: string,
    localIdentity: string
): string {
    return `project-view:${createHash('sha256')
        .update(`${builtInIdentity}\0${nestedIdentity}\0${localIdentity}`, 'utf8')
        .digest('hex')}`;
}

export class ProjectDefinitionResolver implements DisposableLike {
    readonly #dependencies: ProjectDefinitionResolverDependencies;
    readonly #emitter = new SimpleEmitter<ProjectDefinitionViewChangeEvent>();
    readonly #subscriptions: DisposableLike[];
    readonly #views = new Map<string, ProjectDefinitionView>();
    readonly #mainViews = new WeakMap<ScenarioCatalog, ProjectDefinitionView>();

    readonly onDidChangeView = this.#emitter.event;

    constructor(dependencies: ProjectDefinitionResolverDependencies) {
        this.#dependencies = dependencies;
        this.#subscriptions = [
            dependencies.local.onDidChangeSnapshot(event => this.#onLocalChange(event)),
            dependencies.scenarios.onDidUpdateScenarioCatalog(() => {
                this.#views.clear();
                this.#emitter.fire({ reason: 'scenario' });
            }),
            dependencies.steps.onDidChangeCatalog(event => {
                this.#views.clear();
                this.#emitter.fire({
                    workspaceFolderUri: event.workspaceFolderUri?.toString(),
                    reason: 'builtIn'
                });
            })
        ];
    }

    async getView(resource?: vscode.Uri, options?: { includeMainScenarios?: boolean }): Promise<ProjectDefinitionView> {
        return this.#buildView(resource, this.#dependencies.local.getSnapshot(resource), options?.includeMainScenarios);
    }

    #mainScenarioView(catalog: ScenarioCatalog): ProjectDefinitionView {
        const cached = this.#mainViews.get(catalog);
        if (cached) { return cached; }
        const scenarios = catalog.all.filter(scenario => scenario.kind !== 'process' && !isCallableNestedScenario(scenario));
        const view = createProjectDefinitionView(scenarioIdentity(scenarios), scenarios.map(scenario => nestedDefinition(scenario, true)));
        this.#mainViews.set(catalog, view);
        return view;
    }

    async #buildView(
        resource: vscode.Uri | undefined,
        local: ProjectDefinitionSnapshot | null,
        includeMainScenarios = false
    ): Promise<ProjectDefinitionView> {
        const currentScenarios = this.#dependencies.scenarios.getScenarioCatalog();
        const catalogResource = local
            ? { toString: () => local.workspaceFolderUri } as vscode.Uri
            : resource;
        const [steps, scenarios] = await Promise.all([
            this.#dependencies.steps.getCatalog(catalogResource),
            currentScenarios
                ? Promise.resolve(currentScenarios)
                : this.#dependencies.scenarios.ensureFreshScenarioCatalog()
        ]);
        const nestedScenarios = callableNestedScenarios(scenarios);
        const nestedIdentity = scenarioIdentity(nestedScenarios);
        const main = includeMainScenarios ? this.#mainScenarioView(scenarios) : undefined;
        const identity = compositeIdentity(
            steps.identity,
            main ? `${nestedIdentity}\0${main.identity}` : nestedIdentity,
            local?.identity ?? 'local:unavailable'
        );
        const cached = this.#views.get(identity);
        if (cached) {
            return cached;
        }
        const view = createProjectDefinitionView(identity, [
            ...builtInDefinitions(steps),
            ...(local?.definitions ?? []),
            ...nestedScenarios.map(scenario => nestedDefinition(scenario)),
            ...(main?.all ?? [])
        ]);
        this.#views.set(identity, view);
        return view;
    }

    async ensureReady(
        resource?: vscode.Uri,
        token?: CancellationTokenLike
    ): Promise<ProjectDefinitionView> {
        const local = await this.#dependencies.local.ensureReady(resource, token);
        return this.#buildView(resource, local);
    }

    async resolve(
        resource: vscode.Uri | undefined,
        invocation: string,
        view?: ProjectDefinitionView,
        options?: { hasDocString?: boolean; compilerScenario?: boolean }
    ): Promise<ProjectDefinitionResolution> {
        const resolved = resolveProjectInvocation(view ?? await this.getView(resource), invocation, options?.hasDocString);
        const matches = resolved.kind === 'missing' ? [] : resolved.kind === 'unique' ? [resolved.match] : resolved.matches;
        const ordinary = matches.filter(match => !isMainScenarioDefinition(match.definition));
        if (ordinary.length) { return ordinary.length === matches.length ? resolved : resolutionFromMatches(invocation, ordinary); }
        const catalog = this.#dependencies.scenarios.getScenarioCatalog();
        if (!options?.compilerScenario && !isCompilerScenarioInvocation(resource, invocation, catalog)) {
            return { kind: 'missing', invocation };
        }
        if (matches.length) { return resolved; }
        return catalog ? resolveProjectInvocation(this.#mainScenarioView(catalog), invocation) : resolved;
    }

    dispose(): void {
        for (const subscription of this.#subscriptions) {
            subscription.dispose();
        }
        this.#views.clear();
        this.#emitter.dispose();
    }

    #onLocalChange(event: ProjectDefinitionSnapshotChangeEvent): void {
        this.#views.clear();
        this.#emitter.fire({
            workspaceFolderUri: event.current.workspaceFolderUri,
            reason: 'local'
        });
    }
}
