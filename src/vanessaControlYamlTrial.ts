import { collectGherkinSyntaxErrors } from './gherkinSyntaxValidator';
import { resolveProjectInvocation } from './projectDefinitionMatcher';
import type { ProjectDefinitionView } from './projectDefinition';
import { collectCompilerParameterReferences, compilerParameterReferenceOccurrences, getCompilerScenarioBody, parseCompilerParameterBinding, scanCompilerLines, validateCompilerBlocks } from './scenarioCompilerSyntax';
import { parseScenarioParameterDefinitions } from './scenarioParameterUtils';
import { ScenarioYamlDocument } from './scenarioYamlDocument';
import { nativeDocumentTextMatchesFileText } from './scenarioNativeDocumentSnapshot';
import type { VanessaFeatureDocument } from './vanessaControlFeature';

export interface VanessaYamlTrial {
    readonly source: VanessaFeatureDocument;
    readonly featureText: string;
    readonly lineNumber: number;
    /** Zero-based source lines for runtime lines starting at sourceMapStart or lineNumber. */
    readonly sourceLines: readonly number[];
    readonly sourceMapStart?: number;
    readonly executableRuntimeLines?: readonly number[];
    readonly nextSourceLine?: number;
}

function indentationColumns(text: string): number {
    let columns = 0;
    for (const char of /^[ \t]*/u.exec(text)![0]) { columns += char === '\t' ? 4 - columns % 4 : 1; }
    return columns;
}

/** Remove indentation, preserving tabs in values and the remainder of a docstring. */
function withoutIndentation(text: string, columns: number): string {
    let index = 0; let consumed = 0;
    while (index < text.length && consumed < columns && /[ \t]/u.test(text[index])) {
        consumed += text[index++] === '\t' ? 4 - consumed % 4 : 1;
    }
    return ' '.repeat(Math.max(0, consumed - columns)) + text.slice(index);
}

/** A literal ordinary step only; compiler semantics must go through a certified build. */
export function prepareVanessaYamlTrial(source: VanessaFeatureDocument, definitions: ProjectDefinitionView, defaultLanguage: 'en' | 'ru' = 'en'): VanessaYamlTrial {
    const native = /\/scen\.feature$/iu.test(source.uri);
    const body = native ? { startLine: 0, lines: source.text.split(/\r\n|\r|\n/u) } : getCompilerScenarioBody(source.text);
    const line = body ? source.line - body.startLine : -1;
    const header = body ? source.text.split(/\r\n|\r|\n/u)[body.startLine - 1] : '';
    if (!source.uri.startsWith('file:') || !body || !Number.isSafeInteger(line) || line < 0 || line >= body.lines.length ||
        !native && (!/\.yaml$/iu.test(source.uri) || ScenarioYamlDocument.parse(source.text).errors.length || !/:\s*\|[+-]?\s*(?:#.*)?$/u.test(header))) {
        throw new Error('Select a step in a saved YAML literal scenario text block.');
    }
    const scanned = scanCompilerLines(body.lines);
    if (scanned[line].kind !== 'code' || scanned[line].block || !body.lines[line].trim() || parseCompilerParameterBinding(body.lines[line])) {
        throw new Error('Select an ordinary Vanessa step. Compiler constructs require a build.');
    }
    let depth = 0;
    for (let index = 0; index < line; index++) {
        const block = scanned[index].block;
        if (block?.phase === 'open') { depth++; }
        else if (block?.phase === 'close') { depth--; }
    }
    if (depth !== 0) { throw new Error('Steps inside compiler control-flow blocks require a build.'); }
    const languageTags = body.lines.flatMap((text, index) => scanned[index].kind === 'comment'
        ? [...text.trim().matchAll(/^#\s*language\s*:\s*(\S+)\s*$/giu)].map(match => match[1].toLowerCase()) : []);
    const language = languageTags[0] ?? defaultLanguage;
    if (!['en', 'ru'].includes(language) || languageTags.some(value => value !== language)) { throw new Error('The scenario language must be unambiguously en or ru for a step trial.'); }
    const step = body.lines[line].trim();
    const prefix = language === 'en' ? /^(?:And|Given|When|Then|But)\s+\S/iu : /^(?:И|Дано|Затем|Пусть|То|А|Также|Иначе|Допустим|Когда|Тогда|Но|К тому же)\s+\S/iu;
    if (!prefix.test(step)) { throw new Error('The selected step does not match the scenario language.'); }
    let end = line + 1;
    while (end < body.lines.length && ['docString', 'table'].includes(scanned[end].kind)) { end++; }
    const lines = body.lines.slice(line, end);
    if (collectCompilerParameterReferences(lines).length || lines.some(text => /<[^<>\r\n]+>/u.test(text))) {
        throw new Error('Parameter substitution requires a compiler build before a step trial.');
    }
    if (!definitions.all.some(definition => definition.kind === 'builtInStep')) {
        throw new Error('The Vanessa step catalog is unavailable. Check the configured Vanessa version and refresh its step catalog before trying a step.');
    }
    const resolution = resolveProjectInvocation(definitions, step, lines.slice(1).some(line => /^\s*(?:"""|```)/u.test(line)));
    const definition = resolution.kind === 'unique' ? resolution.match.definition : undefined;
    if (resolution.kind !== 'unique' || !(definition?.kind === 'builtInStep' ||
        definition?.kind === 'exportScenario' && definition.definitionLocation?.uri.startsWith('file:') ||
        definition?.kind === 'userStep' && definition.userStepLibrary?.status === 'ready')) {
        throw new Error('This is not a uniquely resolved ordinary Vanessa step. Compile nested, exported or user-defined calls first.');
    }
    const argumentText = [...resolution.match.arguments.map(argument => argument.value), ...lines.slice(1).filter(text => !/^\s*(?:"""|```)/u.test(text))];
    const numericDate = /^\s*\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s+[AP]M)?)?\s*$/iu;
    // A runtime fragment has a different directory. Never silently reinterpret a file reference.
    if (/(?:\b(?:files?|folder|directory|path|attachment|image|picture)\b|файл|каталог|путь|папк|вложени|картин|изображени)/iu.test(resolution.match.definition.template) ||
        argumentText.some(value => !numericDate.test(value) && /[/\\]|(?:^|[\s"'|])[^\s"'|]+\.[a-zа-я][a-zа-я0-9]{0,11}(?=$|[\s"'|])/iu.test(value))) {
        throw new Error('File and attachment arguments require a compiler build before a step trial.');
    }
    const indentation = indentationColumns(body.lines[line]);
    if (lines.some(text => text.trim() && indentationColumns(text) < indentation)) { throw new Error('Fix the step payload indentation before a step trial.'); }
    const payload = lines.map(text => text ? `    ${withoutIndentation(text, indentation)}` : '').join('\n');
    const featureText = language === 'ru'
        ? `# language: ru\nФункционал: KOT step trial\nСценарий: KOT step trial\n${payload}\n`
        : `# language: en\nFeature: KOT step trial\nScenario: KOT step trial\n${payload}\n`;
    if (collectGherkinSyntaxErrors(featureText).length) { throw new Error('Fix the step or its table/docstring syntax before a step trial.'); }
    return Object.freeze({ source, featureText, lineNumber: 4, sourceLines: Object.freeze(lines.map((_text, offset) => source.line + offset)) });
}

/** A reusable preview of the source, with only individually runnable steps and their syntax. */
export function prepareVanessaScenarioTrial(source: VanessaFeatureDocument, definitions: ProjectDefinitionView,
    defaultLanguage: 'en' | 'ru', metadata = source.text): VanessaYamlTrial {
    const native = /\/scen\.feature$/iu.test(source.uri);
    const sourceLines = source.text.split(/\r\n|\r|\n/u);
    const body = native ? { startLine: 0, lines: sourceLines } : getCompilerScenarioBody(source.text);
    const selected = source.line - (body?.startLine ?? 0);
    if (!source.uri.startsWith('file:') || !body || selected < 0 || selected >= body.lines.length ||
        !native && (ScenarioYamlDocument.parse(source.text).errors.length || !/:\s*\|[+-]?\s*(?:#.*)?$/u.test(sourceLines[body.startLine - 1]))) {
        throw new Error('Select a step in a saved YAML literal scenario text block.');
    }
    const scanned = scanCompilerLines(body.lines);
    const languageTags = body.lines.flatMap((line, index) => scanned[index].kind === 'comment'
        ? [...line.trim().matchAll(/^#\s*language\s*:\s*(\S+)\s*$/giu)].map(match => match[1].toLowerCase()) : []);
    const language = languageTags[0] ?? defaultLanguage;
    if (language !== 'en' && language !== 'ru' || languageTags.some(tag => tag !== language)) {
        throw new Error('The scenario language must be unambiguously en or ru for a step trial.');
    }
    const issues = validateCompilerBlocks(body.lines, scanned);
    // Native Gherkin can express If/Else with indentation alone. Explicit SPPR blocks use EndIf.
    const nativeIndentation = native && issues.length > 0 && issues.every(issue => issue.family === 'if' && (issue.kind === 'unclosed' || issue.kind === 'order')) &&
        scanned.every(line => !line.block || line.block.family === 'if' && line.block.dialect === language && line.block.phase !== 'close');
    if (issues.length && !nativeIndentation) { throw new Error('Fix the step or its table/docstring syntax before a step trial.'); }
    const parameters = parseScenarioParameterDefinitions(metadata);
    const substitute = (lines: string[]) => {
        for (const reference of compilerParameterReferenceOccurrences(lines).reverse()) {
            const parameter = parameters.get(reference.name);
            if (!parameter || parameter.type !== 'scalar' || parameter.outgoing || !parameter.rawDefaultValue ||
                /[\r\n"'\\|<>\[\];$]/u.test(parameter.value)) {
                throw new Error('Parameter substitution requires a compiler build before a step trial.');
            }
            const text = lines[reference.line];
            const before = text.slice(0, reference.start);
            const after = text.slice(reference.start + reference.length);
            const standalone = reference.line === 0 && /\s$/u.test(before) && /^(?:\s|$)/u.test(after);
            const value = standalone && !/^[+-]?\d+(?:[.,]\d+)?$/u.test(parameter.value)
                ? `"${parameter.value}"` : parameter.value;
            lines[reference.line] = before + value + after;
        }
        return lines;
    };
    const payload = body.lines.map(() => '');
    const steps: number[] = [];
    const blocks: boolean[] = [];
    const indentation = nativeIndentation ? body.lines.reduce((min, line, index) =>
        scanned[index].kind === 'code' && line.trim() ? Math.min(min, indentationColumns(line)) : min, Infinity) : 0;
    const prefix = (index: number, depth: number) => nativeIndentation
        ? '\t' + withoutIndentation(/^[ \t]*/u.exec(body.lines[index])![0], indentation)
        : '\t'.repeat(depth + 1);
    for (let index = 0; index < body.lines.length; index++) {
        const info = scanned[index];
        const text = body.lines[index].trim();
        if (info.block) {
            if (nativeIndentation) {
                payload[index] = prefix(index, 0) + substitute([text])[0];
                if (info.block.phase === 'open') { steps.push(index); }
                continue;
            }
            const { block } = info;
            if (block.phase === 'close') { blocks.pop(); continue; }
            const depth = blocks.length - (block.phase === 'branch' ? 1 : 0);
            const supported = !blocks.slice(0, depth).includes(false) && block.family === 'if' && block.dialect === language;
            let projected = '';
            if (supported) {
                try { projected = '\t'.repeat(depth + 1) + substitute([text])[0]; } catch { /* Needs the compiler. */ }
            }
            if (block.phase === 'open') { blocks.push(!!projected); }
            else if (blocks.at(-1) && !projected) { blocks[depth] = false; }
            if (blocks.at(-1)) {
                payload[index] = projected;
                if (block.phase === 'open') { steps.push(index); }
            }
            continue;
        }
        if (!text || info.kind !== 'code' || parseCompilerParameterBinding(text)) { continue; }
        let end = index + 1;
        while (end < body.lines.length && ['docString', 'table'].includes(scanned[end].kind)) { end++; }
        try {
            if (blocks.includes(false)) { throw new Error('Steps inside compiler control-flow blocks require a build.'); }
            const step = substitute(body.lines.slice(index, end));
            const stepIndentation = indentationColumns(step[0]);
            if (step.some(line => line.trim() && indentationColumns(line) < stepIndentation)) { throw new Error('Fix the step payload indentation before a step trial.'); }
            const isolated = prepareVanessaYamlTrial({ ...source, uri: 'file:///scen.feature', line: 0,
                text: step.map(line => withoutIndentation(line, stepIndentation)).join('\n') }, definitions, language);
            const lines = isolated.featureText.split('\n').slice(3, -1);
            lines.forEach((line, offset) => { payload[index + offset] = prefix(index, blocks.length) + line.slice(4); });
            steps.push(index);
        } catch (error) {
            if (index === selected) { throw error; }
        }
        index = end - 1;
    }
    if (!steps.includes(selected)) { throw new Error('Select an ordinary Vanessa step. Compiler constructs require a build.'); }
    const header = language === 'ru' ? ['# language: ru', 'Функционал: KOT step trial', 'Сценарий: KOT step trial']
        : ['# language: en', 'Feature: KOT step trial', 'Scenario: KOT step trial'];
    const featureText = [...header, ...payload, ''].join('\n');
    if (collectGherkinSyntaxErrors(featureText).length) { throw new Error('Fix the step or its table/docstring syntax before a step trial.'); }
    const next = steps.find(index => index > selected);
    const crossesBranch = next !== undefined && scanned.slice(selected + 1, next).some(line => line.block?.phase === 'branch');
    return Object.freeze({ source, featureText, lineNumber: 4 + selected, sourceMapStart: 4,
        sourceLines: Object.freeze(body.lines.map((_line, index) => body.startLine + index)),
        executableRuntimeLines: Object.freeze(steps.map(index => 4 + index)),
        ...(next !== undefined && !crossesBranch ? { nextSourceLine: body.startLine + next } : {}) });
}

export interface VanessaYamlTrialPorts {
    current(): VanessaFeatureDocument | undefined;
    save(): Promise<boolean>;
    readText(file: string): Promise<string>;
    getDefinitions(source: VanessaFeatureDocument): Promise<ProjectDefinitionView>;
    defaultLanguage?(): 'en' | 'ru';
    contextual?(): boolean;
    readMetadata?(source: VanessaFeatureDocument): Promise<string | undefined>;
    materialize(trial: VanessaYamlTrial): Promise<string>;
    execute(file: string, trial: VanessaYamlTrial, isCurrent: () => boolean): Promise<void>;
}

export class VanessaYamlTrialControl {
    private busy = false;
    constructor(private readonly ports: VanessaYamlTrialPorts) {}
    async run(): Promise<void> {
        if (this.busy) { throw new Error('Vanessa is busy. Wait for the current command.'); }
        const source = this.ports.current();
        if (!source) { throw new Error('Select a step in a saved scenario.'); }
        this.busy = true;
        const isCurrent = () => { const active = this.ports.current(); return active?.uri === source.uri && active.text === source.text && !active.dirty && active.line === source.line; };
        const assertCurrent = () => { if (!isCurrent()) { throw new Error('The active scenario source or selection changed. Run the command again.'); } };
        try {
            if (source.dirty && !await this.ports.save()) { throw new Error('Save the scenario source before trying a step.'); }
            if (!nativeDocumentTextMatchesFileText(source.text, await this.ports.readText(source.filePath))) { throw new Error('The scenario source changed on disk. Reopen it before trying a step.'); }
            assertCurrent();
            const definitions = await this.ports.getDefinitions(source); assertCurrent();
            const language = this.ports.defaultLanguage?.() ?? 'en';
            const metadata = await this.ports.readMetadata?.(source);
            const trial = this.ports.contextual?.() ? prepareVanessaScenarioTrial(source, definitions, language, metadata)
                : prepareVanessaYamlTrial(source, definitions, language);
            const file = await this.ports.materialize(trial); assertCurrent();
            await this.ports.execute(file, trial, isCurrent);
        } finally { this.busy = false; }
    }
}
