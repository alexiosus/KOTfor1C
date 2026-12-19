import { collectGherkinExecutableLines } from './gherkinAnnotations';
import { parseExportScenarios } from './exportScenarioParser';
import { extractExportScenarioQuotedValues } from './exportScenarioCreator';
import { scanFeatureStructure } from './featureEditorActions';
import { resolveProjectInvocation } from './projectDefinitionMatcher';
import { createProjectDefinitionView, type ProjectDefinitionView } from './projectDefinition';
import { scanCompilerLines } from './scenarioCompilerSyntax';
import type { VanessaResultSourceMap, VanessaResultStepSource } from './vanessaControlStepResults';

/** Capture saved export bodies, without changing the feature sent to Vanessa. */
export async function prepareVanessaResultSources(source: string, definitions: ProjectDefinitionView,
    readText: (uri: string) => Promise<string>, signal?: AbortSignal): Promise<VanessaResultSourceMap | undefined> {
    const exports = definitions.all.filter(item => item.kind === 'exportScenario');
    if (signal?.aborted || !exports.length) { return undefined; }
    const files = new Map<string, Promise<string>>();
    const read = (uri: string) => {
        let pending = files.get(uri);
        if (!pending) { pending = readText(uri); files.set(uri, pending); }
        return pending;
    };
    // Only library expansion consumes the recursion budget. A long compiled feature
    // may have tens of thousands of ordinary steps before its first export.
    const exportView = exports.length === definitions.all.length ? definitions : createProjectDefinitionView('exports', exports);
    let expanded = false; let remaining = 10_000; let processed = 0;
    type Leaf = Omit<VanessaResultStepSource, 'lineNumber'>;
    const calls = new Map<string, readonly Leaf[]>();
    const expand = async (text: string, seen: ReadonlySet<string>, origin?: Leaf['origin']): Promise<readonly Leaf[] | undefined> => {
        if (signal?.aborted || (origin && --remaining < 0)) { return undefined; }
        // A long sequence of cached lookups otherwise starves the editor's Stop command.
        if (signal && ++processed % 64 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve));
            if (signal.aborted) { return undefined; }
        }
        const cached = !origin && calls.get(text);
        if (cached) {
            if (cached.length > remaining) { return undefined; }
            remaining -= cached.length;
            return cached;
        }
        const candidate = resolveProjectInvocation(exportView, text);
        if (candidate.kind !== 'unique') { return [origin ? { text, origin } : { text }]; }
        const resolution = exportView === definitions ? candidate : resolveProjectInvocation(definitions, text);
        if (resolution.kind !== 'unique' || resolution.match.definition.kind !== 'exportScenario') { return [origin ? { text, origin } : { text }]; }
        const { definition, arguments: arguments_ } = resolution.match;
        const location = definition.definitionLocation;
        if (!location || seen.has(definition.id) || seen.size >= 16 || definition.parameters.some(parameter => parameter.source !== 'quoted')) { return undefined; }
        try {
            const saved = await read(location.uri);
            const language = definition.language ?? 'en';
            const parsed = parseExportScenarios(saved, { sourceUri: location.uri, workspaceFolderUri: '', profileId: '',
                libraryRootUri: '', sourceLabel: '', defaultLanguage: language });
            const declaration = parsed.scenarios.find(item => item.titleRange.start.line === location.range.start.line && item.exported && item.title === definition.template);
            const structure = scanFeatureStructure({ uri: location.uri, version: 0, text: saved, language: parsed.language });
            const section = structure.sections.find(item => item.line.number === location.range.start.line);
            if (!declaration || !section || section.kind !== 'scenario' || structure.unclosedDocString ||
                structure.sections.some(item => ['background', 'variables', 'rule'].includes(item.kind))) { return undefined; }
            const body = saved.slice(section.line.fullEnd, section.end);
            // Dynamic branches/loops do not have a statically provable result sequence.
            if (scanCompilerLines(body.split(/\r\n|\r|\n/u)).some(line => line.block)) { return undefined; }
            const prefix = parsed.language === 'ru' ? '# language: ru\nФункционал: Export\nСценарий: Export\n'
                : '# language: en\nFeature: Export\nScenario: Export\n';
            const children = collectGherkinExecutableLines({ text: prefix + body, uri: location.uri, language: parsed.language });
            if (!children.length || children.some(child => child.text.startsWith('*'))) { return undefined; }
            const next = new Set(seen); next.add(definition.id);
            const result: Leaf[] = [];
            const offset = section.line.number + 1 - (prefix.split('\n').length - 1);
            for (const child of children) {
                let substituted = child.text;
                for (const value of [...extractExportScenarioQuotedValues(child.text)].reverse()) {
                    const argument = arguments_.find(item => item.parameter.name === value.value);
                    if (argument) { substituted = substituted.slice(0, value.start) + argument.value + substituted.slice(value.end); }
                }
                const leaves = await expand(substituted, next, { uri: location.uri, lineNumber: offset + child.lineNumber });
                if (!leaves) { return undefined; }
                result.push(...leaves);
            }
            expanded = true;
            if (!origin) { calls.set(text, result); }
            return result;
        } catch { return undefined; }
    };
    const steps: VanessaResultStepSource[] = [];
    for (const line of collectGherkinExecutableLines({ text: source, uri: 'file:///runtime.feature', language: 'en' })) {
        const leaves = await expand(line.text, new Set());
        if (signal?.aborted) { return undefined; }
        for (const leaf of leaves ?? [{ text: line.text }]) { steps.push({ lineNumber: line.lineNumber, ...leaf }); }
    }
    if (!expanded) { return undefined; }
    return { steps, isCurrent: async () => {
        try { return (await Promise.all([...files].map(async ([uri, saved]) => await readText(uri) === await saved))).every(Boolean); }
        catch { return false; }
    } };
}
