import * as vscode from 'vscode';
import { applyDiagnosticSnapshot } from './diagnosticUpdates';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { kotWindow } from './kotInteraction';
import type { ProjectDefinition } from './projectDefinition';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';
import { collectLibraryRequirements, findUnavailableLibraries, type LibrarySource } from './projectLibraryRequirements';
import { resolveVanessaLibraryCatalogs } from './projectLibraryRoots';
import { launchLibraryCatalogs } from './standaloneFeatureLaunch';
import type { VanessaManagedRunSettings } from './vanessaControlManagedRun';
import type { VanessaControlSession } from './vanessaControlSession';
import { withVanessaCommand } from './vanessaControlLease';
import { appendLibraryPaths, librarySnapshot, type LibrarySnapshot } from './vanessaLibraryCatalogs';

const ui = kotWindow(vscode.window);
const fix = 'kotTestToolkit.vanessaControl.addLibrary';
const mode = () => vscode.workspace.getConfiguration('kotTestToolkit.vanessaControl').get<'ask' | 'auto' | 'warn'>('libraryMode', 'ask');
const readText = async (uri: string) => Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri))).toString('utf8');
type Source = LibrarySource & { projectUri?: string };
export type CheckLiveLibraries = (source: Source, isCurrent: () => boolean, configured?: VanessaManagedRunSettings) => Promise<boolean>;

async function mayAutoAdd(endpoint: string | undefined, workspace: vscode.Uri | undefined, folders: readonly string[]) {
    if (!vscode.workspace.isTrusted || workspace?.scheme !== 'file' || !endpoint ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint).hostname)) { return false; }
    try {
        const root = await realpath(workspace.fsPath);
        const resolved = await Promise.all(folders.map(folder => realpath(folder)));
        return resolved.every(folder => {
            const relative = path.relative(root, folder);
            return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
        });
    } catch { return false; }
}

function describeMissing(required: ProjectDefinition[], roots?: readonly string[]) {
    const folders = new Map<string, Set<string>>();
    for (const definition of required) {
        for (const folder of findUnavailableLibraries([definition], roots).folders) {
            const steps = folders.get(folder) ?? new Set<string>();
            steps.add(definition.template);
            folders.set(folder, steps);
        }
    }
    return folders;
}

export class LiveProjectLibraries implements vscode.Disposable {
    private readonly diagnostics = vscode.languages.createDiagnosticCollection('kotVanessaLibraries');
    private readonly subscriptions: vscode.Disposable[];
    private timer?: NodeJS.Timeout;
    private sequence = 0;
    private ignored = new Set<string>();
    private revision?: string;
    private refreshed = new Set<string>();
    private catalog?: string;

    constructor(private readonly resolver: ProjectDefinitionResolver, private readonly session: VanessaControlSession) {
        let state = '';
        const changed = () => this.schedule();
        const poll = setInterval(() => this.schedule(true), 10000);
        this.subscriptions = [this.diagnostics, { dispose: () => clearInterval(poll) },
            session.onDidChange(snapshot => {
                const next = [snapshot.generation, snapshot.status, snapshot.capabilities?.settingsRead.supported].join('/');
                if (state !== next) { state = next; this.schedule(); }
            }),
            vscode.window.onDidChangeVisibleTextEditors(changed),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (event.contentChanges.length && vscode.window.visibleTextEditors.some(editor => editor.document === event.document)) { changed(); }
            }),
            resolver.onDidChangeView(changed),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration('kotTestToolkit.vanessaControl.libraryMode')) { changed(); }
            }),
            vscode.commands.registerCommand(fix, async (uri: string, version: number, line: number, generation: number) => {
                const document = vscode.workspace.textDocuments.find(item => item.uri.toString() === uri);
                if (!document) { return; }
                const valid = () => !document.isClosed && document.version === version && generation === session.snapshot.generation;
                if (!valid() || mode() === 'warn') { return; }
                try {
                    await this.check({ uri: document.uri.toString(), text: document.getText(), mode: 'oneStep', lineNumber: line }, valid, undefined, true);
                } catch (error) { void ui.showErrorMessage(error instanceof Error ? error.message : vscode.l10n.t('Vanessa MCP command failed.')); }
            }),
            vscode.languages.registerCodeActionsProvider({ scheme: 'file', pattern: '**/*.{feature,yaml,yml}' }, {
                provideCodeActions: (document, _range, context) => {
                    const diagnostic = context.diagnostics.find(item => item.code === fix);
                    if (!diagnostic || mode() === 'warn') { return []; }
                    const action = new vscode.CodeAction(vscode.l10n.t('Add library to the current Vanessa session'), vscode.CodeActionKind.QuickFix);
                    action.diagnostics = [diagnostic];
                    action.command = { title: action.title, command: fix,
                        arguments: [document.uri.toString(), document.version, diagnostic.range.start.line + 1, session.snapshot.generation] };
                    return [action];
                }
            })];
        changed();
    }

    dispose() {
        this.sequence++;
        clearTimeout(this.timer);
        this.subscriptions.forEach(subscription => subscription.dispose());
    }

    private async snapshot() {
        const { capabilities, generation } = this.session.snapshot;
        if (!capabilities?.settingsRead.supported) { return undefined; }
        const reply = await this.session.readLibraryCatalogs().catch(() => undefined);
        if (!reply || this.session.snapshot.generation !== generation) { return undefined; }
        return librarySnapshot(reply, capabilities.settingsPreserveCi.supported);
    }

    private canWrite(snapshot?: LibrarySnapshot) {
        return !!(snapshot?.method && this.session.snapshot.capabilities?.settingsWrite.supported && mode() !== 'warn');
    }

    private lastChecked?: string;
    private schedule(poll = false) {
        const { status, capabilities } = this.session.snapshot;
        if (poll && (this.timer || this.session.busy || status !== 'ready' || !capabilities?.settingsRead.supported)) { return; }
        clearTimeout(this.timer);
        const id = ++this.sequence;
        if (!poll) { this.lastChecked = undefined; }
        if (!capabilities?.settingsRead.supported || status === 'detached' || status === 'connecting') {
            this.diagnostics.clear();
            return;
        }
        if (status !== 'ready') { return; }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.updateDiagnostics(id).catch(() => { if (id === this.sequence) { this.diagnostics.clear(); } });
        }, 450);
    }

    private async updateDiagnostics(id: number) {
        const documents = new Set(vscode.window.visibleTextEditors.map(editor => editor.document)
            .filter(document => document.uri.scheme === 'file' && /\.(?:feature|ya?ml)$/iu.test(document.fileName)));
        if (!documents.size) { this.diagnostics.clear(); return; }
        if (this.session.busy) { return; }
        const snapshot = await this.snapshot();
        if (id !== this.sequence) { return; }
        if (!snapshot) { this.lastChecked = undefined; this.diagnostics.clear(); return; }
        if (this.lastChecked === snapshot.current) { return; }
        const entries: [vscode.Uri, vscode.Diagnostic[]][] = [];
        for (const document of documents) {
            const view = await this.resolver.ensureReady(document.uri);
            if (id !== this.sequence) { return; }
            const warnings = new Map<number, Set<string>>();
            await collectLibraryRequirements([{ uri: document.uri.toString(), text: document.getText() }], view, readText, (definition, line) => {
                for (const folder of findUnavailableLibraries([definition], snapshot.roots).folders) {
                    const paths = warnings.get(line) ?? new Set<string>();
                    paths.add(folder);
                    warnings.set(line, paths);
                }
            });
            if (id !== this.sequence || document.isClosed) { return; }
            entries.push([document.uri, [...warnings].map(([line, paths]) => {
                const row = document.lineAt(line - 1);
                const diagnostic = new vscode.Diagnostic(row.range.with({ start: row.range.start.with({ character: row.firstNonWhitespaceCharacterIndex }) }),
                    vscode.l10n.t('The current Vanessa session does not list these library folders: {0}', [...paths].join(', ')),
                    vscode.DiagnosticSeverity.Warning);
                diagnostic.source = 'KOT · Vanessa';
                if (this.canWrite(snapshot)) { diagnostic.code = fix; }
                return diagnostic;
            })]);
        }
        this.lastChecked = snapshot.current;
        applyDiagnosticSnapshot(this.diagnostics, entries);
    }

    private observe(snapshot: LibrarySnapshot, generation: number) {
        const catalog = JSON.stringify([generation, snapshot.current]);
        if (this.catalog !== catalog) {
            this.catalog = catalog;
            this.refreshed.clear();
            this.schedule();
        }
        const revision = JSON.stringify([catalog, snapshot.revision]);
        if (this.revision !== revision) { this.revision = revision; this.ignored.clear(); }
    }

    async check(source: Source, isCurrent: () => boolean, configured?: VanessaManagedRunSettings, quickFix = false): Promise<boolean> {
        const generation = this.session.snapshot.generation;
        const valid = () => generation === this.session.snapshot.generation && isCurrent();
        if (!valid()) { return false; }
        const resource = vscode.Uri.parse(source.projectUri ?? source.uri);
        const workspace = vscode.workspace.getWorkspaceFolder(resource)?.uri;
        const view = await this.resolver.ensureReady(resource);
        const required = await collectLibraryRequirements([source], view, readText);
        if (!required.length || !valid()) { return valid(); }
        let snapshot = await this.snapshot();
        if (!valid()) { return false; }
        if (snapshot) { this.observe(snapshot, generation); }
        const fallback = !snapshot && configured && launchLibraryCatalogs(JSON.parse(configured.parameters));
        const roots = snapshot?.roots ?? (fallback && configured ? resolveVanessaLibraryCatalogs(fallback.owner[fallback.key], configured.basePath) : undefined);
        const missing = describeMissing(required, roots);
        const { binaries } = findUnavailableLibraries(required, roots);
        const single = source.mode === 'oneStep';
        const folders = [...missing.keys()].filter(folder => quickFix || !single || !snapshot || !this.ignored.has(folder));
        const writable = this.canWrite(snapshot) && folders.length > 0;
        if (quickFix && !writable) { this.schedule(); return false; }
        const details = [
            !roots ? vscode.l10n.t('KOT could not read the library folders of the current Vanessa session.') : '',
            ...folders.map(folder => folder + '\n    ' + [...missing.get(folder)!].join(', ')),
            binaries.length ? vscode.l10n.t('Custom steps with no up-to-date EPF: {0}', binaries.join(', ')) : ''
        ].filter(Boolean);
        if (details.length) {
            const add = quickFix ? vscode.l10n.t('Add library to the current Vanessa session') : vscode.l10n.t('Add and continue');
            const skip = vscode.l10n.t('Continue without adding');
            const auto = writable && !quickFix && !binaries.length && mode() === 'auto' &&
                await mayAutoAdd(this.session.snapshot.endpoint, workspace, folders);
            if (!valid()) { return false; }
            const choices = writable ? [add] : [];
            if (!quickFix) { choices.push(skip); }
            const answer = auto ? add : await ui.showWarningMessage(
                vscode.l10n.t('Check the libraries required by these steps in the current Vanessa session.'),
                { modal: true, detail: details.join('\n\n') }, ...choices);
            if (!valid()) { return false; }
            if (answer === add && snapshot && writable) {
                const before = snapshot;
                snapshot = await withVanessaCommand(this.session, valid, () => this.session.withSettingsControl(settings =>
                    appendLibraryPaths(settings, before, folders, workspace?.fsPath ?? path.dirname(resource.fsPath)), valid));
                this.schedule();
                if (!snapshot) { throw new Error(vscode.l10n.t('Vanessa did not confirm the library folder update.')); }
                if (!valid()) { return false; }
                this.observe(snapshot, generation);
            } else if (answer === skip && !quickFix) {
                if (snapshot && single) { folders.forEach(folder => this.ignored.add(folder)); }
                return true;
            } else { return false; }
        }
        // A changed catalog does not update the loaded step tree. Full runs and loads
        // already rebuild it. F11 normally reuses the tree, including after a quick fix.
        if (!quickFix && single && snapshot && !this.refreshed.has(source.uri) && (!missing.size || folders.length > 0)) {
            await withVanessaCommand(this.session, valid, () => this.session.refreshLibrarySteps(vscode.Uri.parse(source.uri).fsPath, source.text, valid));
            if (valid()) { this.refreshed.add(source.uri); }
        }
        return valid();
    }
}
