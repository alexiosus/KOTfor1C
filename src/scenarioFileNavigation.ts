import { kotWindow, assertKotPath } from './kotInteraction';
import * as vscode from 'vscode';
import path from 'node:path';
import { collectTreeWithConcurrencyLimit, yieldBackgroundWork } from './boundedConcurrency';
import type { StepLibrarySnapshotService } from './stepLibrarySnapshotService';
import type { StepLibraryItem } from './stepLibraryModel';
import type { ScenarioFilesService } from './scenarioFilesService';
import type { ProjectDefinitionView } from './projectDefinition';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';
import { collectScenarioFileInvocations, collectScenarioFileReferences, fileReferenceAliases, fileReferencesOnLine, matchesFileReference, parseFileReference,
    type ScenarioFilePath, type ScenarioFileReference } from './scenarioFileReferences';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;
type FileNavigationDefinitions = Pick<ProjectDefinitionResolver, 'getView' | 'resolve'>;

interface Candidate { relativePath: string; label: string; owner: string; item?: StepLibraryItem; uri?: vscode.Uri }
interface LinkRequest extends ScenarioFileReference { source: string }
const supported = (uri: vscode.Uri) => uri.scheme === 'file' && /\.(?:ya?ml|feature)$/iu.test(uri.path);
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const exclude = '**/{.git,.svn,node_modules}/**';
const attachmentPath = (value: string) => value.replace(/^(?:files|Файлы)\//iu, '');

/** Share the Library's attachment inventory and run broad searches only on explicit requests. */
export class ScenarioFileNavigation implements vscode.DocumentLinkProvider, vscode.Disposable {
    private workspaceFiles?: Promise<readonly Candidate[]>;
    private readonly localFiles = new Map<string, Promise<readonly Candidate[]>>();
    private readonly projectAttachments = new Map<string, Promise<readonly vscode.Uri[]>>();
    private disposed = false;
    private readonly subscriptions: vscode.Disposable[] = [];
    constructor(private readonly snapshots: Pick<StepLibrarySnapshotService, 'ensureReady' | 'getCurrent' | 'onDidInvalidate'>,
        private readonly files: Pick<ScenarioFilesService, 'resolveAttachmentUri'>,
        private readonly definitions: FileNavigationDefinitions) {
        const watcher = vscode.workspace.createFileSystemWatcher('**/{files,Файлы}/**/*', false, true, false);
        const invalidate = () => { this.workspaceFiles = undefined; this.localFiles.clear(); this.projectAttachments.clear(); };
        this.subscriptions.push(watcher, watcher.onDidCreate(invalidate), watcher.onDidDelete(invalidate),
            vscode.workspace.onDidChangeWorkspaceFolders(invalidate), snapshots.onDidInvalidate(invalidate));
    }
    dispose(): void {
        this.disposed = true; this.workspaceFiles = undefined; this.localFiles.clear(); this.projectAttachments.clear();
        this.subscriptions.forEach(item => item.dispose());
    }
    private localInventory(resource: vscode.Uri): Promise<readonly Candidate[]> {
        const directory = path.dirname(resource.fsPath);
        const root = vscode.Uri.file(path.join(directory, 'files'));
        const key = root.toString();
        let current = this.localFiles.get(key);
        if (!current) {
            current = collectTreeWithConcurrencyLimit<vscode.Uri, Candidate>(root, 2, async uri => {
                const entries = await vscode.workspace.fs.readDirectory(uri).then(value => value, () => []);
                const children: vscode.Uri[] = [];
                const values: Candidate[] = [];
                for (const [name, type] of entries) {
                    if (type & vscode.FileType.SymbolicLink) { continue; }
                    const target = vscode.Uri.file(path.join(uri.fsPath, name));
                    if (type & vscode.FileType.Directory) { children.push(target); }
                    else if (type & vscode.FileType.File) {
                        values.push({ uri: target, relativePath: path.relative(root.fsPath, target.fsPath).split(path.sep).join('/'),
                            label: target.fsPath, owner: directory });
                    }
                }
                return { children, values };
            }, () => this.disposed, { yieldEvery: 1, yieldControl: yieldBackgroundWork });
            this.localFiles.set(key, current);
        }
        return current;
    }
    private async inventory(resource: vscode.Uri, searchWorkspace = true): Promise<readonly Candidate[]> {
        const folder = vscode.workspace.getWorkspaceFolder(resource);
        if (searchWorkspace && !this.workspaceFiles) {
            const load = Promise.resolve(vscode.workspace.findFiles('**/{files,Файлы}/**/*', exclude)).then(uris => uris.map(uri => {
                const normalized = uri.fsPath.replace(/\\/gu, '/'); const marker = /\/(?:files|Файлы)\//iu.exec(normalized)!;
                return { uri, relativePath: normalized.slice(marker.index + marker[0].length), label: uri.fsPath, owner: normalized.slice(0, marker.index) };
            })).catch(() => { if (this.workspaceFiles === load) { this.workspaceFiles = undefined; } return []; });
            this.workspaceFiles = load;
        }
        const scope = folder?.uri ?? resource;
        const [snapshot, workspaceFiles, localFiles] = await Promise.all([
            searchWorkspace ? this.snapshots.ensureReady(scope).catch(() => undefined)
                : Promise.resolve(this.snapshots.getCurrent(resource) ?? this.snapshots.getCurrent(scope)),
            this.workspaceFiles ?? [],
            searchWorkspace ? [] : this.localInventory(resource)
        ]);
        const attachments = (snapshot?.items ?? []).flatMap(item => (item.attachmentPaths ?? []).map(relativePath => ({
            item, relativePath, label: `${item.displayText} — ${relativePath}`,
            owner: item.capturedLocation?.uri ? path.dirname(vscode.Uri.parse(item.capturedLocation.uri).fsPath) : ''
        })));
        return [...attachments, ...workspaceFiles, ...localFiles];
    }
    private rank(candidate: Candidate, document: vscode.TextDocument): number {
        if (candidate.item?.compiledFeatureUri === document.uri.toString() || samePath(candidate.owner.replace(/\\/gu, '/'), path.dirname(document.uri.fsPath).replace(/\\/gu, '/'))) { return 0; }
        const called = candidate.item?.template;
        if (called && document.getText().split(/\r\n|\r|\n/u).some(line => line.trim().replace(/^(?:\*\s*)?(?:К тому же|Допустим|Затем|Пусть|Также|Given|When|Then|And|But|Дано|Когда|Тогда|И|Но|А)\s+/iu, '') === called)) { return 1; }
        const uri = candidate.uri ?? (candidate.item?.capturedLocation?.uri ? vscode.Uri.parse(candidate.item.capturedLocation.uri) : undefined);
        return uri && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() ? 2 : 3;
    }
    private async direct(resource: vscode.Uri, reference: ScenarioFilePath): Promise<Candidate[]> {
        const { path: value, projectRelative } = reference;
        const directory = path.dirname(resource.fsPath);
        const folder = vscode.workspace.getWorkspaceFolder(resource);
        const workspacePaths = folder ? [path.resolve(folder.uri.fsPath, value)] : [];
        const attachment = attachmentPath(value);
        const paths = projectRelative ? [path.resolve(directory, value), path.resolve(directory, 'files', attachment),
            path.resolve(directory, 'Файлы', attachment)]
            : path.isAbsolute(value) ? [value] : [path.resolve(directory, 'files', value), path.resolve(directory, value), ...workspacePaths];
        const result: Candidate[] = [];
        for (const file of new Set(paths)) {
            const uri = vscode.Uri.file(file);
            if (await vscode.workspace.fs.stat(uri).then(stat => (stat.type & vscode.FileType.File) !== 0, () => false)) {
                result.push({ uri, label: file, owner: directory, relativePath: value });
                break;
            }
        }
        return result;
    }
    private findProjectAttachments(resource: vscode.Uri, value: string): Promise<readonly vscode.Uri[]> {
        const folder = vscode.workspace.getWorkspaceFolder(resource);
        const relative = attachmentPath(value);
        if (!folder || !relative || /[?*\[\]{}]/u.test(relative)) { return Promise.resolve([]); }
        const key = folder.uri.toString() + '\0' + relative;
        const cached = this.projectAttachments.get(key);
        if (cached) { return cached; }
        const pattern = new vscode.RelativePattern(folder, `**/{files,Файлы}/${relative}`);
        const load = Promise.resolve(vscode.workspace.findFiles(pattern, exclude)).catch(() => {
            if (this.projectAttachments.get(key) === load) { this.projectAttachments.delete(key); }
            return [];
        });
        this.projectAttachments.set(key, load);
        return load;
    }
    private async projectCandidates(resource: vscode.Uri, reference: ScenarioFilePath, invocation?: string,
        getView?: () => Promise<ProjectDefinitionView>): Promise<Candidate[]> {
        const local = await this.direct(resource, reference);
        if (local.length) { return local; }
        if (invocation) {
            const resolution = await (getView?.() ?? Promise.resolve(undefined))
                .then(view => this.definitions.resolve(resource, invocation, view, { compilerScenario: true })).catch(() => undefined);
            const matches = !resolution || resolution.kind === 'missing' ? []
                : resolution.kind === 'unique' ? [resolution.match] : resolution.matches;
            const sources = new Set(matches.flatMap(({ definition }) =>
                (definition.kind === 'nestedScenario' || definition.kind === 'exportScenario') && definition.definitionLocation?.uri.startsWith('file:')
                    ? [definition.definitionLocation.uri] : []));
            const called = (await Promise.all([...sources].map(uri => this.direct(vscode.Uri.parse(uri), reference)))).flat();
            if (called.length) { return called; }
        }
        const candidate = (uri: vscode.Uri): Candidate => ({ uri, relativePath: reference.path, label: uri.fsPath, owner: '' });
        const folder = vscode.workspace.getWorkspaceFolder(resource);
        if (folder) {
            const exact = candidate(vscode.Uri.file(path.resolve(folder.uri.fsPath, reference.path)));
            if (await this.resolve(exact)) { return [exact]; }
        }
        return (await this.findProjectAttachments(resource, reference.path)).map(candidate);
    }
    async provideDocumentLinks(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.DocumentLink[]> {
        if (!supported(document.uri) || document.getText().length > 2_000_000) { return []; }
        const version = document.version;
        const sourceText = document.getText();
        const yaml = /\.ya?ml$/iu.test(document.uri.path);
        const references = collectScenarioFileReferences(sourceText, yaml);
        if (!references.length || token.isCancellationRequested) { return []; }
        const inventory = await this.inventory(document.uri, false);
        const knownNames = new Set(inventory.flatMap(candidate => fileReferenceAliases(candidate.relativePath)));
        const links: vscode.DocumentLink[] = [];
        const matches = new Map<string, boolean>();
        let invocations: ReadonlyMap<number, string> | undefined;
        let view: Promise<ProjectDefinitionView> | undefined;
        const getView = () => view ??= this.definitions.getView(document.uri);
        for (const ref of references) {
            if (token.isCancellationRequested || this.disposed || document.version !== version) { return []; }
            const parsed = parseFileReference(ref.text)!;
            const invocation = parsed.projectRelative ? (invocations ??= collectScenarioFileInvocations(sourceText, yaml)).get(ref.line) : undefined;
            const cacheKey = invocation ? invocation + '\0' + ref.text : ref.text;
            let exists = matches.get(cacheKey);
            if (exists === undefined) {
                if (parsed.projectRelative) {
                    exists = (await this.projectCandidates(document.uri, parsed, invocation, getView)).length > 0;
                } else {
                    const key = process.platform === 'win32' ? parsed.path.toLowerCase() : parsed.path;
                    exists = knownNames.has(key) || key.startsWith('files/') && knownNames.has(key.slice(6));
                    if (!exists && /\.[\p{L}][\p{L}\d_-]{0,15}$/u.test(ref.text)) {
                        exists = (await this.direct(document.uri, parsed)).length > 0;
                    }
                }
                matches.set(cacheKey, exists);
            }
            if (!exists) { continue; }
            const request: LinkRequest = { ...ref, source: document.uri.toString() };
            const target = vscode.Uri.parse(`command:kotTestToolkit.openFile?${encodeURIComponent(JSON.stringify([request]))}`);
            const link = new vscode.DocumentLink(new vscode.Range(ref.line, ref.start, ref.line, ref.end), target);
            link.tooltip = vscode.l10n.t('Open file in external application'); links.push(link);
        }
        return token.isCancellationRequested || document.version !== version || this.disposed ? [] : links;
    }
    private async resolve(candidate: Candidate): Promise<vscode.Uri | undefined> {
        const uri = candidate.uri ?? (candidate.item ? await this.files.resolveAttachmentUri(candidate.item, candidate.relativePath) as vscode.Uri | undefined : undefined);
        return uri?.scheme === 'file' && await vscode.workspace.fs.stat(uri).then(stat => (stat.type & vscode.FileType.File) !== 0, () => false) ? uri : undefined;
    }
    async find(document: vscode.TextDocument, references: readonly string[], line?: number): Promise<vscode.Uri | undefined> {
        const requests = [...new Set(references)].map(text => ({ text, parsed: parseFileReference(text) }));
        const inventory = requests.some(({ parsed }) => parsed && !parsed.projectRelative) ? await this.inventory(document.uri) : [];
        const known: Array<{ candidate: Candidate; rank: number }> = [];
        for (const { text, parsed } of requests) {
            if (!parsed) { continue; }
            if (parsed.projectRelative) {
                const invocation = line === undefined ? undefined
                    : collectScenarioFileInvocations(document.getText(), /\.ya?ml$/iu.test(document.uri.path)).get(line);
                const candidates = await this.projectCandidates(document.uri, parsed, invocation);
                known.push(...candidates.map(candidate => ({ candidate, rank: 2 })));
                continue;
            }
            const direct = await this.direct(document.uri, parsed);
            known.push(...direct.map(candidate => ({ candidate, rank: -1 })));
            known.push(...inventory.filter(candidate => matchesFileReference(text, candidate.relativePath)).map(candidate => ({ candidate, rank: this.rank(candidate, document) })));
        }
        const resolved = new Map<string, { uri: vscode.Uri; label: string; rank: number }>();
        for (const { candidate, rank } of known) {
            const uri = await this.resolve(candidate); if (!uri) { continue; }
            const key = process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
            if (!resolved.has(key) || rank < resolved.get(key)!.rank) { resolved.set(key, { uri, label: candidate.label, rank }); }
        }
        if (!resolved.size) {
            for (const { parsed } of requests) {
                if (!parsed || parsed.projectRelative || /[?*\[\]{}]/u.test(parsed.path)) { continue; }
                const value = parsed.path;
                const name = path.posix.basename(value);
                const pattern = `**/${name}${path.posix.extname(name) ? '' : '.*'}`;
                const folder = vscode.workspace.getWorkspaceFolder(document.uri);
                for (const uri of await vscode.workspace.findFiles(folder ? new vscode.RelativePattern(folder, pattern) : pattern, exclude)) {
                    if (value.includes('/') && !samePath(uri.fsPath.replace(/\\/gu, '/').slice(-value.length - 1), '/' + value)) { continue; }
                    if (await this.resolve({ uri, label: uri.fsPath, relativePath: name, owner: '' })) { resolved.set(uri.toString(), { uri, label: uri.fsPath, rank: 4 }); }
                }
            }
        }
        if (!resolved.size) { void kotUi.showInformationMessage(vscode.l10n.t('No matching file was found. Place the cursor in a file name or select it.')); return; }
        const rank = Math.min(...[...resolved.values()].map(row => row.rank));
        const candidates = [...resolved.values()].filter(row => row.rank === rank).sort((a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath));
        if (candidates.length === 1) { return candidates[0].uri; }
        return (await kotUi.showQuickPick(candidates.map(row => ({ ...row, label: path.basename(row.uri.fsPath), description: row.label, detail: row.uri.fsPath })),
            { title: vscode.l10n.t('Choose a file to open'), matchOnDescription: true, ignoreFocusOut: true }))?.uri;
    }
    async fromEditor(argument?: unknown): Promise<vscode.Uri | undefined> {
        if (argument && typeof argument === 'object' && 'source' in argument) {
            const ref = argument as LinkRequest;
            if (typeof ref.source !== 'string' || typeof ref.text !== 'string' || ![ref.line, ref.start, ref.end].every(value => Number.isSafeInteger(value) && value >= 0) || ref.start >= ref.end) { return; }
            const uri = vscode.Uri.parse(ref.source); if (!supported(uri)) { return; }
            const document = await vscode.workspace.openTextDocument(uri);
            if (ref.line >= document.lineCount || document.lineAt(ref.line).text.slice(ref.start, ref.end) !== ref.text) { return; }
            return this.find(document, [ref.text], ref.line);
        }
        const editor = vscode.window.activeTextEditor;
        if (!editor || !supported(editor.document.uri)) { return; }
        if (!editor.selection.isEmpty) { return this.find(editor.document, [editor.document.getText(editor.selection)], editor.selection.start.line); }
        const line = editor.selection.active.line; const character = editor.selection.active.character;
        const references = fileReferencesOnLine(editor.document.lineAt(line).text, line);
        const selected = references.find(ref => character >= ref.start && character <= ref.end);
        return selected ? this.find(editor.document, [selected.text], line) : undefined;
    }
}

export function registerScenarioFileNavigation(context: vscode.ExtensionContext, snapshots: Pick<StepLibrarySnapshotService, 'ensureReady' | 'getCurrent' | 'onDidInvalidate'>, files: Pick<ScenarioFilesService, 'resolveAttachmentUri'>,
    definitions: FileNavigationDefinitions,
    openExternal: (uri: vscode.Uri) => PromiseLike<boolean> = uri => vscode.env.openExternal(uri)): void {
    const navigation = new ScenarioFileNavigation(snapshots, files, definitions);
    const run = (action: 'open' | 'reveal' | 'os', argument?: unknown) => Promise.resolve().then(async () => {
        const uri = await navigation.fromEditor(argument); if (!uri) { return; }
        await assertKotPath(uri.fsPath);
        if (action === 'open') {
            await openExternal(uri);
        } else { await vscode.commands.executeCommand(action === 'reveal' ? 'revealInExplorer' : 'revealFileInOS', uri); }
    }).catch(error => { void kotUi.showErrorMessage(vscode.l10n.t('Could not open the file: {0}', error instanceof Error ? error.message : String(error))); });
    context.subscriptions.push(navigation,
        vscode.languages.registerDocumentLinkProvider([{ scheme: 'file', pattern: '**/*.feature' }, { scheme: 'file', pattern: '**/*.yaml' }, { scheme: 'file', pattern: '**/*.yml' }], navigation),
        vscode.commands.registerCommand('kotTestToolkit.openFile', argument => run('open', argument)),
        vscode.commands.registerCommand('kotTestToolkit.openMxlFile', argument => run('open', argument)),
        vscode.commands.registerCommand('kotTestToolkit.editorMenu.openMxlFile', argument => run('open', argument)),
        vscode.commands.registerCommand('kotTestToolkit.revealFileInExplorer', () => run('reveal')),
        vscode.commands.registerCommand('kotTestToolkit.revealFileInOS', () => run('os')));
}
