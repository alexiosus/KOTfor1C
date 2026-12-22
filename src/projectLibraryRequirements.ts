import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFeatureStructure } from './featureEditorActions';
import { collectGherkinExecutableLines } from './gherkinAnnotations';
import type { ProjectDefinition, ProjectDefinitionView } from './projectDefinition';
import { resolveProjectInvocation } from './projectDefinitionMatcher';
import { extractExportScenarioQuotedValues } from './exportScenarioCreator';

export interface LibrarySource {
    readonly uri: string;
    readonly text: string;
    readonly selectedLines?: readonly number[];
    readonly mode?: 'oneStep' | 'runFromLine' | 'runScenario';
    readonly lineNumber?: number;
}

export async function collectLibraryRequirements(sources: readonly LibrarySource[], view: ProjectDefinitionView,
    readText: (uri: string) => Promise<string>,
    onUse?: (definition: ProjectDefinition, line: number) => void): Promise<ProjectDefinition[]> {
    const required = new Map<string, ProjectDefinition>();
    const visited = new Set<string>();
    const files = new Map<string, Promise<string>>();
    let budget = 20_000;
    const scan = async (source: LibrarySource, depth = 0, sectionLine?: number, substitute = (text: string) => text,
        caller?: number): Promise<void> => {
        const language = /^\s*#\s*language\s*:\s*ru\b/imu.test(source.text) || /^\s*Функционал\s*:/imu.test(source.text) ? 'ru' : 'en';
        const lines = source.text.split(/\r\n|\n|\r/u);
        const structure = sectionLine === undefined && !source.selectedLines && source.mode !== 'runFromLine' ? undefined
            : scanFeatureStructure({ ...source, version: 0, language });
        const sections = structure?.sections ?? [];
        const selection = source.selectedLines && new Set(source.selectedLines);
        const background = sections.filter(section => section.kind === 'background');
        const target = sections.find(section => section.line.number === sectionLine);
        const inSection = (line: number, section: typeof target) => !!section && section.line.number < line - 1 &&
            (structure?.lines[line - 1]?.start ?? Infinity) < section.end;
        const start = source.lineNumber ?? 1;
        const current = sections.find(section => inSection(start, section));
        const example = current?.kind === 'outline' && /^\s*\|/u.test(lines[start - 1]);
        let first = true;
        const fragment = /\/scen\.feature$/iu.test(source.uri) && !/^\s*(?:Feature|Функционал)\s*:/imu.test(source.text);
        const input = fragment ? { ...source, text: 'Feature: KOT\nScenario: KOT\n' + source.text } : source;
        for (const row of collectGherkinExecutableLines({ ...input, language })) {
            const step = fragment ? { ...row, lineNumber: row.lineNumber - 2 } : row;
            if (--budget < 0) { return; }
            if (step.text.startsWith('*') || ((selection || sectionLine !== undefined) && !selection?.has(step.lineNumber) &&
                !inSection(step.lineNumber, target) && !background.some(section => inSection(step.lineNumber, section)))) { continue; }
            if (source.mode === 'oneStep') {
                if (step.lineNumber < start) { continue; }
                if (!first || step.lineNumber !== start && !/^\s*\*/u.test(lines[start - 1])) { break; }
                first = false;
            }
            if (source.mode === 'runFromLine' && (!example && step.lineNumber < start ||
                current && !inSection(step.lineNumber, current))) { continue; }
            const invocation = substitute(step.text);
            const hasDocString = /^\s*(?:"""|```)/u.test(lines[step.lineNumber] ?? '');
            const resolution = resolveProjectInvocation(view, invocation, hasDocString);
            if (resolution.kind !== 'unique') { continue; }
            const { definition, arguments: args } = resolution.match;
            if (definition.kind !== 'exportScenario' && definition.kind !== 'userStep') { continue; }
            required.set(definition.id, definition);
            const origin = caller ?? step.lineNumber;
            onUse?.(definition, origin);
            const location = definition.definitionLocation;
            const key = JSON.stringify([definition.id, args.map(arg => arg.value), onUse && origin]);
            if (definition.kind !== 'exportScenario' || !location || depth >= 16 || visited.has(key)) { continue; }
            visited.add(key);
            let saved = files.get(location.uri);
            if (!saved) { saved = readText(location.uri); files.set(location.uri, saved); }
            const text = await saved.catch(() => undefined);
            if (text === undefined) { continue; }
            await scan({ uri: location.uri, text }, depth + 1, location.range.start.line, child => {
                for (const token of [...extractExportScenarioQuotedValues(child)].reverse()) {
                    const arg = args.find(argument => argument.parameter.name === token.value);
                    if (arg) { child = child.slice(0, token.start) + arg.value + child.slice(token.end); }
                }
                return child;
            }, origin);
        }
    };
    for (const source of sources) { await scan(source); }
    return [...required.values()];
}

export function findUnavailableLibraries(definitions: readonly ProjectDefinition[], roots: readonly string[] | undefined) {
    const missingFolders = new Set<string>();
    const missingBinaries = new Set<string>();
    for (const definition of definitions) {
        const uri = definition.definitionLocation?.uri;
        const library = definition.userStepLibrary;
        if (definition.kind === 'userStep' && library?.status !== 'ready') {
            missingBinaries.add(definition.template);
            continue;
        }
        const file = library?.targetEpfPath ?? (uri?.startsWith('file:') ? fileURLToPath(uri) : undefined);
        if (!file || !roots) { continue; }
        if (!roots.some(root => {
            const relative = path.relative(root, file);
            return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
        })) { missingFolders.add(path.dirname(file)); }
    }
    return { folders: [...missingFolders], binaries: [...missingBinaries] };
}
