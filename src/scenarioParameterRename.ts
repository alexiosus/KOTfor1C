import type * as vscode from 'vscode';
import * as path from 'node:path';
import type { ScenarioCatalog } from './scenarioCatalog';
import { sameProjectDefinitionSource, type ProjectDefinitionView } from './projectDefinition';
import { compileProjectDefinitionMatcher, resolveProjectInvocation } from './projectDefinitionMatcher';
import { getCompilerScenarioBody, parseCompilerParameterBinding, scanCompilerLines } from './scenarioCompilerSyntax';
import type { SourceEdit } from './scenarioYamlDocument';

export interface ParameterCaller {
    readonly document: vscode.TextDocument;
    readonly version: number;
    readonly text: string;
    readonly edits: readonly SourceEdit[];
}
export interface ParameterRenamePlan {
    readonly calls: number;
    readonly conflicts: number;
    readonly callers: readonly ParameterCaller[];
}
export type ParameterCallerSearch = (source: vscode.Uri, from: string, to: string) => Promise<ParameterRenamePlan>;

export function dirtyScenarioSources(documents: readonly vscode.TextDocument[], catalog: ScenarioCatalog,
    scanRoot: string | undefined): vscode.Uri[] {
    const sources: vscode.Uri[] = [];
    for (const document of documents) {
        const uri = document.uri;
        if (!document.isDirty || uri.scheme !== 'file') { continue; }
        const native = path.basename(uri.fsPath) === 'scen.feature';
        if (!native && (!/\.ya?ml$/iu.test(uri.fsPath) || path.basename(uri.fsPath) === 'meta.yaml')) { continue; }
        const metadata = native ? uri.with({ path: path.posix.join(path.posix.dirname(uri.path), 'meta.yaml') }) : uri;
        const known = catalog.byUri.get(metadata.toString());
        if (known) {
            if (known.kind !== 'process') { sources.push(known.yamlFileUri); }
        } else if (scanRoot) {
            const relative = path.relative(scanRoot, metadata.fsPath);
            if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) { sources.push(metadata); }
        }
    }
    return sources;
}

/** Relationships identify candidate files. Check the actual invocation and its
 * arguments in the current buffer before replacing just the identifier. */
export function parameterBindingEdits(text: string, native: boolean,
    view: ProjectDefinitionView, definitionId: string, from: string, to: string) {
    const body = native ? { startLine: 0, lines: text.split(/\r\n|\r|\n/u) } : getCompilerScenarioBody(text);
    const edits: SourceEdit[] = [];
    let calls = 0; let conflicts = 0;
    if (!body) { return { edits, calls, conflicts }; }
    const definition = view.byId.get(definitionId);
    if (!definition) { return { edits, calls, conflicts: 1 }; }
    const matcher = compileProjectDefinitionMatcher(definition);
    const scanned = scanCompilerLines(body.lines);
    const offsets = [0];
    for (const match of text.matchAll(/\r\n|\r|\n/gu)) { offsets.push(match.index + match[0].length); }
    const oldKey = from.toLowerCase(); const newKey = to.toLowerCase();
    for (const [index, line] of body.lines.entries()) {
        if (scanned[index].kind !== 'code' || scanned[index].block || !matcher.match(line)) { continue; }
        const candidates: SourceEdit[] = [];
        let collision = false;
        let table = false;
        for (let i = index + 1; i < body.lines.length; i++) {
            const raw = body.lines[i];
            if (!raw.trim() || scanned[i].kind === 'comment' || (table && scanned[i].kind === 'table')) { continue; }
            const binding = scanned[i].kind === 'code' ? parseCompilerParameterBinding(raw) : null;
            if (!binding) { break; }
            table = binding.kind === 'table';
            const key = binding.name.toLowerCase();
            if (key !== oldKey) { if (key === newKey) { collision = true; } continue; }
            const prefix = binding.kind === 'return' ? /^\s*(?:Return|Возврат)\s+/iu : /^\s*/u;
            const start = offsets[body.startLine + i] + prefix.exec(raw)![0].length;
            candidates.push({ range: { start, end: start + binding.name.length }, text: to });
        }
        if (!candidates.length) { continue; }
        const resolution = resolveProjectInvocation(view, line);
        if (collision || resolution.kind !== 'unique' || resolution.match.definition.id !== definitionId) {
            conflicts++; continue;
        }
        calls++;
        edits.push(...candidates);
    }
    return { edits: edits.sort((a, b) => b.range.start - a.range.start), calls, conflicts };
}

export async function findParameterCallers(source: vscode.Uri, from: string, to: string, view: ProjectDefinitionView,
    directCallers: readonly vscode.Uri[], dirtyScenarios: readonly vscode.Uri[],
    openCaller: (uri: vscode.Uri) => Promise<vscode.TextDocument | undefined>): Promise<ParameterRenamePlan> {
    const key = source.toString();
    const definition = view.byId.get(key) ?? view.all.find(item => item.kind === 'nestedScenario'
        && sameProjectDefinitionSource(item.definitionLocation?.uri, key));
    if (definition?.kind !== 'nestedScenario') { return { calls: 0, conflicts: 0, callers: [] }; }
    // New invocations in unsaved scripts have no edge in the catalog yet.
    const sources = new Map([...directCallers, ...dirtyScenarios].map(uri => [uri.toString(), uri]));
    const callers: ParameterCaller[] = [];
    let calls = 0; let conflicts = 0;
    for (const uri of sources.values()) {
        if (sameProjectDefinitionSource(uri.toString(), key)) { continue; }
        const document = await openCaller(uri);
        if (!document) { continue; }
        const text = document.getText();
        const result = parameterBindingEdits(text, /\.feature$/iu.test(document.uri.fsPath), view, definition.id, from, to);
        conflicts += result.conflicts;
        if (!result.calls) { continue; }
        calls += result.calls;
        callers.push({ document, version: document.version, text, edits: result.edits });
    }
    return { calls, conflicts, callers };
}
