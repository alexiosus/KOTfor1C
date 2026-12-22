import * as path from 'node:path';
import * as vscode from 'vscode';
import { getCompilerScenarioBody, scanCompilerLines } from './scenarioCompilerSyntax';
import {
    collectTreeWithConcurrencyLimit,
    ConcurrencyCancelledError,
    runWithConcurrencyLimit
} from './boundedConcurrency';
import type {
    ProjectDefinition,
    ProjectDefinitionLocation,
    ProjectDefinitionMatch,
    ProjectDefinitionView
} from './projectDefinition';
import { sameProjectDefinitionSource } from './projectDefinition';
import { isVanessaRunFeatureCopy } from './vanessaRunFeatureCopy';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';

const CALLABLE_LINE = /^\s*(?:\*\s*)?(?:К\s+тому\s+же|Затем|Пусть|То|А|Также|Иначе|Допустим|Given|When|Then|And|But|Если|Когда|Тогда|Но|И|If|Дано|Do|Цикл)\s+.+/iu;
const IGNORED_DIRECTORIES = new Set(['.git', '.svn', 'node_modules']);

export interface ProjectDefinitionReferenceSearchRoot {
    readonly path: string;
    readonly extensions: readonly string[];
}

export interface ProjectDefinitionReferenceDirectoryEntry {
    readonly name: string;
    readonly type: 'file' | 'directory';
}

export interface ProjectDefinitionReferenceFileSystem {
    realpath(filePath: string): Promise<string>;
    readDirectory(directoryPath: string): Promise<readonly ProjectDefinitionReferenceDirectoryEntry[]>;
    stat(filePath: string): Promise<{ readonly size: number; readonly mtimeMs: number }>;
    readFile(filePath: string): Promise<string>;
    toUri(filePath: string): string;
}

interface OpenDocumentLike {
    readonly uri: vscode.Uri;
    readonly fileName: string;
    readonly version: number;
    readonly isUntitled: boolean;
    readonly isDirty?: boolean;
    getText(): string;
}

export interface ProjectDefinitionReferenceServiceOptions {
    readonly resolver: ProjectDefinitionResolver;
    readonly loadSearchRoots: (
        resource?: vscode.Uri
    ) => Promise<readonly ProjectDefinitionReferenceSearchRoot[]>;
    readonly fileSystem: ProjectDefinitionReferenceFileSystem;
    readonly getOpenDocuments?: () => readonly OpenDocumentLike[];
    readonly directoryConcurrency?: number;
    readonly readConcurrency?: number;
    readonly yieldEvery?: number;
    readonly yieldControl?: () => Promise<void>;
    readonly log?: (message: string) => void;
}

export interface ProjectDefinitionReferenceOptions {
    readonly includeDeclaration: boolean;
    /** Mutating refactors require a complete scan of saved sources. */
    readonly failOnScanError?: boolean;
}

interface ResolvedSearchRoot {
    /** Canonical path used only for filesystem traversal and reads. */
    readonly path: string;
    /** Workspace-facing path used to construct locations returned to VS Code. */
    readonly uriPath: string;
    readonly extensions: ReadonlySet<string>;
}

interface ReferenceSource {
    readonly filePath: string;
    readonly uri: string;
    readonly openDocument?: OpenDocumentLike;
}

interface SerializedRange {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
}

interface CachedReferenceFile {
    readonly fingerprint: string;
    readonly byDefinitionId: ReadonlyMap<string, readonly SerializedRange[]>;
}

function normalizeExtension(value: string): string {
    const normalized = value.trim().toLocaleLowerCase();
    return normalized.startsWith('.') ? normalized : `.${normalized}`;
}

function pathKey(value: string): string {
    const normalized = path.normalize(value);
    return path.sep === '\\' ? normalized.toLocaleLowerCase() : normalized;
}

function isSameOrNestedPath(candidate: string, root: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function toRange(range: SerializedRange): vscode.Range {
    return new vscode.Range(
        new vscode.Position(range.start.line, range.start.character),
        new vscode.Position(range.end.line, range.end.character)
    );
}

function serializeMatchRange(line: number, match: ProjectDefinitionMatch): SerializedRange {
    return {
        start: { line, character: match.invocationRange.start },
        end: { line, character: match.invocationRange.end }
    };
}

function locationRange(location: ProjectDefinitionLocation): vscode.Range {
    return new vscode.Range(
        new vscode.Position(location.range.start.line, location.range.start.character),
        new vscode.Position(location.range.end.line, location.range.end.character)
    );
}

function referenceKey(location: vscode.Location): string {
    return [
        location.uri.toString(),
        location.range.start.line,
        location.range.start.character,
        location.range.end.line,
        location.range.end.character
    ].join(':');
}

function compareLocations(left: vscode.Location, right: vscode.Location): number {
    return left.uri.toString().localeCompare(right.uri.toString(), undefined, { sensitivity: 'base' })
        || left.range.start.line - right.range.start.line
        || left.range.start.character - right.range.start.character
        || left.range.end.line - right.range.end.line
        || left.range.end.character - right.range.end.character;
}

export class ProjectDefinitionReferenceService {
    readonly #options: ProjectDefinitionReferenceServiceOptions;
    readonly #cache = new Map<string, CachedReferenceFile>();

    constructor(options: ProjectDefinitionReferenceServiceOptions) {
        this.#options = options;
    }

    dispose(): void {
        this.#cache.clear();
    }

    async findReferences(
        definitionId: string,
        resource: vscode.Uri | undefined,
        options: ProjectDefinitionReferenceOptions,
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>
    ): Promise<vscode.Location[]> {
        const references = await this.findReferencesForDefinitions(
            [definitionId],
            resource,
            options,
            token
        );
        return [...(references.get(definitionId) ?? [])];
    }

    async findReferencesForDefinitions(
        definitionIds: readonly string[],
        resource: vscode.Uri | undefined,
        options: ProjectDefinitionReferenceOptions,
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>
    ): Promise<ReadonlyMap<string, readonly vscode.Location[]>> {
        const requestedIds = [...new Set(definitionIds.filter(Boolean))];
        const emptyResult = () => new Map(
            requestedIds.map(id => [id, Object.freeze([]) as readonly vscode.Location[]])
        );
        if (token.isCancellationRequested) {
            return emptyResult();
        }

        try {
            const [view, roots] = await Promise.all([
                this.#options.resolver.getView(resource, { includeMainScenarios: true }),
                this.#resolveSearchRoots(resource, token, options.failOnScanError)
            ]);
            if (token.isCancellationRequested) {
                return emptyResult();
            }
            const availableIds = requestedIds.filter(id => view.byId.has(id));
            const sources = await this.#enumerateSources(roots, token, options.failOnScanError);
            if (token.isCancellationRequested) {
                return emptyResult();
            }
            this.#mergeOpenDocuments(sources, roots);

            const sourceList = Array.from(sources.values());
            const records = await runWithConcurrencyLimit(
                sourceList,
                this.#options.readConcurrency ?? 4,
                source => this.#readReferenceFile(source, view, token, options.failOnScanError),
                {
                    shouldCancel: () => token.isCancellationRequested,
                    yieldEvery: this.#options.yieldEvery ?? 24,
                    yieldControl: this.#options.yieldControl
                }
            );
            if (token.isCancellationRequested) {
                return emptyResult();
            }

            const activeUris = new Set(sources.keys());
            for (const cachedUri of this.#cache.keys()) {
                if (!activeUris.has(cachedUri)) {
                    this.#cache.delete(cachedUri);
                }
            }

            const referencesById = new Map<string, vscode.Location[]>(
                requestedIds.map(id => [id, []])
            );
            for (const definitionId of availableIds) {
                const references = referencesById.get(definitionId)!;
                for (let index = 0; index < records.length; index++) {
                    const ranges = records[index]?.byDefinitionId.get(definitionId) ?? [];
                    const source = sourceList[index];
                    for (const range of ranges) {
                        references.push(new vscode.Location(vscode.Uri.parse(source.uri), toRange(range)));
                    }
                }

                if (options.includeDeclaration) {
                    const definition = view.byId.get(definitionId);
                    const declaration = definition?.definitionLocation ?? definition?.implementationLocation;
                    if (declaration) {
                        references.push(new vscode.Location(
                            vscode.Uri.parse(declaration.uri),
                            locationRange(declaration)
                        ));
                    }
                }
            }

            const result = new Map<string, readonly vscode.Location[]>();
            for (const definitionId of requestedIds) {
                const unique = new Map<string, vscode.Location>();
                for (const location of referencesById.get(definitionId) ?? []) {
                    unique.set(referenceKey(location), location);
                }
                result.set(
                    definitionId,
                    Object.freeze(Array.from(unique.values()).sort(compareLocations))
                );
            }
            return result;
        } catch (error) {
            if (options.failOnScanError) { throw error; }
            if (error instanceof ConcurrencyCancelledError || token.isCancellationRequested) {
                return emptyResult();
            }
            this.#options.log?.(`Project definition reference scan failed: ${String(error)}`);
            return emptyResult();
        }
    }

    async #resolveSearchRoots(
        resource: vscode.Uri | undefined,
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>,
        failOnScanError = false
    ): Promise<ResolvedSearchRoot[]> {
        const configured = await this.#options.loadSearchRoots(resource);
        const merged = new Map<string, {
            path: string;
            uriPath: string;
            extensions: Set<string>;
        }>();
        for (const item of configured) {
            if (token.isCancellationRequested) {
                throw new ConcurrencyCancelledError();
            }
            try {
                const resolvedPath = await this.#options.fileSystem.realpath(item.path);
                const key = pathKey(resolvedPath);
                const current = merged.get(key) ?? {
                    path: resolvedPath,
                    uriPath: path.resolve(item.path),
                    extensions: new Set<string>()
                };
                item.extensions.forEach(extension => current.extensions.add(normalizeExtension(extension)));
                merged.set(key, current);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; } // An uncreated output/library root contains no references.
                if (failOnScanError) { throw error; }
                this.#options.log?.(`Cannot resolve reference search root ${item.path}: ${String(error)}`);
            }
        }
        return Array.from(merged.values()).map(item => ({
            path: item.path,
            uriPath: item.uriPath,
            extensions: item.extensions
        }));
    }

    async #enumerateSources(
        roots: readonly ResolvedSearchRoot[],
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>,
        failOnScanError = false
    ): Promise<Map<string, ReferenceSource>> {
        const sources = new Map<string, ReferenceSource>();
        for (const root of roots) {
            if (token.isCancellationRequested) {
                throw new ConcurrencyCancelledError();
            }
            const files = await collectTreeWithConcurrencyLimit(
                root.path,
                this.#options.directoryConcurrency ?? 4,
                async directoryPath => {
                    try {
                        const entries = await this.#options.fileSystem.readDirectory(directoryPath);
                        const children: string[] = [];
                        const values: string[] = [];
                        for (const entry of entries) {
                            const childPath = path.join(directoryPath, entry.name);
                            if (entry.type === 'directory') {
                                if (!IGNORED_DIRECTORIES.has(entry.name.toLocaleLowerCase())) {
                                    children.push(childPath);
                                }
                            } else if (root.extensions.has(path.extname(entry.name).toLocaleLowerCase()) && !isVanessaRunFeatureCopy(entry.name)) {
                                values.push(childPath);
                            }
                        }
                        return { children, values };
                    } catch (error) {
                        if (failOnScanError) { throw error; }
                        this.#options.log?.(`Cannot enumerate reference directory ${directoryPath}: ${String(error)}`);
                        return { children: [], values: [] };
                    }
                },
                () => token.isCancellationRequested
            );
            for (const filePath of files) {
                const relativePath = path.relative(root.path, filePath);
                const uriPath = relativePath
                    ? path.join(root.uriPath, relativePath)
                    : root.uriPath;
                const uri = this.#options.fileSystem.toUri(uriPath);
                sources.set(uri, { filePath, uri });
            }
        }
        return sources;
    }

    #mergeOpenDocuments(
        sources: Map<string, ReferenceSource>,
        roots: readonly ResolvedSearchRoot[]
    ): void {
        for (const document of this.#options.getOpenDocuments?.() ?? []) {
            if (document.isUntitled || document.uri.scheme !== 'file' || isVanessaRunFeatureCopy(document.fileName)) {
                continue;
            }
            const extension = path.extname(document.fileName).toLocaleLowerCase();
            const included = roots.some(root =>
                root.extensions.has(extension)
                && (
                    isSameOrNestedPath(document.fileName, root.uriPath)
                    || isSameOrNestedPath(document.fileName, root.path)
                )
            );
            if (!included) {
                continue;
            }
            const uri = document.uri.toString();
            sources.set(uri, {
                filePath: document.fileName,
                uri,
                openDocument: document
            });
        }
    }

    async #readReferenceFile(
        source: ReferenceSource,
        view: ProjectDefinitionView,
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>,
        failOnScanError = false
    ): Promise<CachedReferenceFile | null> {
        if (token.isCancellationRequested) {
            throw new ConcurrencyCancelledError();
        }

        let fingerprint: string;
        let text: string;
        if (source.openDocument && !(failOnScanError && source.openDocument.isDirty)) {
            fingerprint = `${view.identity}\0open:${source.openDocument.version}`;
            const cached = this.#cache.get(source.uri);
            if (cached?.fingerprint === fingerprint) {
                return cached;
            }
            text = source.openDocument.getText();
        } else {
            try {
                const stat = await this.#options.fileSystem.stat(source.filePath);
                fingerprint = `${view.identity}\0disk:${stat.size}:${stat.mtimeMs}`;
                const cached = this.#cache.get(source.uri);
                if (cached?.fingerprint === fingerprint) {
                    return cached;
                }
                text = await this.#options.fileSystem.readFile(source.filePath);
            } catch (error) {
                if (failOnScanError) { throw error; }
                this.#options.log?.(`Cannot read reference source ${source.filePath}: ${String(error)}`);
                this.#cache.delete(source.uri);
                return null;
            }
        }

        if (token.isCancellationRequested) {
            throw new ConcurrencyCancelledError();
        }
        const byDefinitionId = new Map<string, SerializedRange[]>();
        const lines = text.split(/\r?\n/u);
        const body = source.filePath.toLowerCase().endsWith('.feature') ? null : getCompilerScenarioBody(text);
        const scanned = scanCompilerLines(body?.lines ?? lines);
        for (let line = 0; line < lines.length; line++) {
            if (token.isCancellationRequested) {
                throw new ConcurrencyCancelledError();
            }
            const invocation = lines[line];
            const info = scanned[body ? line - body.startLine : line];
            if (!info || info.kind !== 'code') { continue; }
            if (!CALLABLE_LINE.test(invocation)) {
                continue;
            }
            const resolution = await this.#options.resolver.resolve(
                vscode.Uri.parse(source.uri),
                invocation,
                view
            );
            if (resolution.kind === 'missing') {
                continue;
            }
            const matches = resolution.kind === 'unique' ? [resolution.match] : resolution.matches;
            for (const match of matches) {
                const ranges = byDefinitionId.get(match.definition.id) ?? [];
                ranges.push(serializeMatchRange(line, match));
                byDefinitionId.set(match.definition.id, ranges);
            }
        }

        const record: CachedReferenceFile = {
            fingerprint,
            byDefinitionId
        };
        this.#cache.set(source.uri, record);
        return record;
    }
}

function positionWithinRange(position: vscode.Position, range: ProjectDefinitionLocation['range']): boolean {
    const afterStart = position.line > range.start.line
        || (position.line === range.start.line && position.character >= range.start.character);
    const beforeEnd = position.line < range.end.line
        || (position.line === range.end.line && position.character <= range.end.character);
    return afterStart && beforeEnd;
}

function definitionContainsPosition(
    definition: ProjectDefinition,
    documentUri: string,
    position: vscode.Position
): boolean {
    return [definition.definitionLocation, definition.implementationLocation].some(location =>
        !!location && sameProjectDefinitionSource(location.uri, documentUri) && positionWithinRange(position, location.range)
    );
}

export async function resolveProjectDefinitionIdsAtPosition(
    document: vscode.TextDocument,
    position: vscode.Position,
    resolver: ProjectDefinitionResolver,
    token: Pick<vscode.CancellationToken, 'isCancellationRequested'>
): Promise<string[]> {
    if (token.isCancellationRequested) {
        return [];
    }
    const view = await resolver.getView(document.uri, { includeMainScenarios: true });
    if (token.isCancellationRequested) {
        return [];
    }
    const documentUri = document.uri.toString();
    const declarations = view.all.filter(definition =>
        definitionContainsPosition(definition, documentUri, position)
    );
    if (declarations.length > 0) {
        return declarations.map(definition => definition.id);
    }

    const resolution = await resolver.resolve(document.uri, document.lineAt(position.line).text, view);
    if (token.isCancellationRequested) {
        return [];
    }
    if (resolution.kind === 'unique') {
        return [resolution.match.definition.id];
    }
    if (resolution.kind === 'ambiguous') {
        return resolution.matches.map(match => match.definition.id);
    }

    const sameFile = await resolveProjectDefinitionIdsForDocument(document, resolver, token);
    return sameFile.length === 1 ? sameFile : [];
}

export async function resolveProjectDefinitionIdsForDocument(
    document: Pick<vscode.TextDocument, 'uri'>,
    resolver: ProjectDefinitionResolver,
    token: Pick<vscode.CancellationToken, 'isCancellationRequested'>
): Promise<string[]> {
    if (token.isCancellationRequested) {
        return [];
    }
    const view = await resolver.getView(document.uri, { includeMainScenarios: true });
    if (token.isCancellationRequested) {
        return [];
    }
    const documentUri = document.uri.toString();
    const nativeSource = /(?:^|\/)scen\.feature$/u.test(documentUri)
        ? await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(document.uri) : undefined;
    if (token.isCancellationRequested) { return []; }
    const metadataUri = nativeSource?.format === 'native' ? nativeSource.metadataUri.toString() : undefined;
    return view.all
        .filter(definition =>
            [definition.definitionLocation, definition.implementationLocation].some(location =>
                sameProjectDefinitionSource(location?.uri, documentUri)
                || definition.kind === 'nestedScenario' && sameProjectDefinitionSource(location?.uri, metadataUri))
        )
        .map(definition => definition.id);
}

export class ProjectDefinitionReferenceProvider implements vscode.ReferenceProvider {
    constructor(
        private readonly service: ProjectDefinitionReferenceService,
        private readonly resolver: ProjectDefinitionResolver
    ) {}

    async provideReferences(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.ReferenceContext,
        token: vscode.CancellationToken
    ): Promise<vscode.Location[]> {
        const definitionIds = await resolveProjectDefinitionIdsAtPosition(
            document,
            position,
            this.resolver,
            token
        );
        const locations: vscode.Location[] = [];
        for (const definitionId of definitionIds) {
            if (token.isCancellationRequested) {
                return [];
            }
            locations.push(...await this.service.findReferences(
                definitionId,
                document.uri,
                { includeDeclaration: context.includeDeclaration },
                token
            ));
        }
        const unique = new Map<string, vscode.Location>();
        locations.forEach(location => unique.set(referenceKey(location), location));
        return Array.from(unique.values()).sort(compareLocations);
    }
}
