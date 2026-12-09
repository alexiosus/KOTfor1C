import path from 'node:path';
import { getCompilerScenarioBody, parseCompilerParameterBinding, scanCompilerLines } from './scenarioCompilerSyntax';
import { projectInvocationBody } from './projectDefinitionMatcher';

export interface ScenarioFileReference { text: string; line: number; start: number; end: number }
export interface ScenarioFilePath { path: string; projectRelative: boolean }

export function parseFileReference(value: string): ScenarioFilePath | undefined {
    let text = value.trim();
    if (/^(["']).*\1$/u.test(text)) { text = text.slice(1, -1); }
    const projectPrefix = /^\$КаталогПроекта\$[\\/]/iu.exec(text);
    if (projectPrefix) { text = text.slice(projectPrefix[0].length); }
    if (!text || text.length > 4096 || /[\r\n\0$<>]|^[a-z][a-z\d+.-]*:\/\//iu.test(text)) { return; }
    const filePath = text.normalize('NFC').replace(/\\/gu, '/').replace(/^\.\//u, '');
    if (!filePath || projectPrefix && (filePath.startsWith('/') || filePath.includes(':') ||
        filePath.split('/').some(segment => segment.trimEnd() === '..'))) { return; }
    return { path: projectPrefix ? path.posix.normalize(filePath) : filePath, projectRelative: !!projectPrefix };
}

export function fileReferenceAliases(value: string, caseInsensitive = process.platform === 'win32'): string[] {
    const parsed = parseFileReference(value);
    if (!parsed || parsed.projectRelative) { return []; }
    const full = caseInsensitive ? parsed.path.toLowerCase() : parsed.path;
    const name = path.posix.basename(full);
    const extension = path.posix.extname(name);
    const stem = extension ? name.slice(0, -extension.length) : name;
    const unqualified = extension && !/\.[\p{L}][\p{L}\d_-]{0,15}$/u.test(stem);
    return [...new Set([full, name, ...(unqualified ? [full.slice(0, -extension.length), stem] : [])])];
}

/** Preserve source ranges, including filenames with spaces, Cyrillic and dotted names. */
export function fileReferencesOnLine(text: string, line = 0): ScenarioFileReference[] {
    const references: ScenarioFileReference[] = [];
    const add = (start: number, end: number) => {
        const raw = text.slice(start, end); const leading = raw.length - raw.trimStart().length;
        start += leading; end -= raw.length - raw.trimEnd().length;
        const value = text.slice(start, end);
        if (parseFileReference(value)) { references.push({ text: value, line, start, end }); }
    };
    const quoted = [...text.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu)];
    for (const match of quoted) { add(match.index! + 1, match.index! + match[0].length - 1); }
    if (/^\s*\|/u.test(text)) {
        for (const match of text.matchAll(/\|((?:\\.|[^|\\])*)(?=\|)/gu)) {
            const start = match.index! + 1; const end = start + match[1].length;
            if (!references.some(ref => ref.start >= start && ref.end <= end)) { add(start, end); }
        }
    }
    for (const match of text.matchAll(/[^\s"'|=(),;]+\.[\p{L}][\p{L}\d_-]{0,15}/gu)) {
        const start = match.index!; const end = start + match[0].length;
        if (!quoted.some(match => start > match.index! && end < match.index! + match[0].length) &&
            !references.some(ref => start >= ref.start && end <= ref.end)) { add(start, end); }
    }
    return references.sort((a, b) => a.start - b.start);
}

function scenarioFileBody(source: string, yaml: boolean) {
    return yaml ? getCompilerScenarioBody(source) : { startLine: 0, lines: source.split(/\r\n|\r|\n/u) };
}

export function collectScenarioFileReferences(source: string, yaml: boolean): ScenarioFileReference[] {
    const body = scenarioFileBody(source, yaml);
    if (!body) { return []; }
    const scanned = scanCompilerLines(body.lines);
    return body.lines.flatMap((line, index) => ['code', 'table'].includes(scanned[index].kind)
        ? fileReferencesOnLine(line, body.startLine + index) : []);
}

export function collectScenarioFileInvocations(source: string, yaml: boolean): ReadonlyMap<number, string> {
    const invocations = new Map<number, string>();
    const body = scenarioFileBody(source, yaml);
    if (!body) { return invocations; }
    const scanned = scanCompilerLines(body.lines);
    let invocation: string | undefined;
    body.lines.forEach((text, index) => {
        const { kind, block } = scanned[index];
        if (kind === 'comment' || kind === 'docString' || !text.trim()) { return; }
        if (kind === 'code' && !parseCompilerParameterBinding(text)) {
            invocation = !block && projectInvocationBody(text) !== text.trim() ? text : undefined;
        }
        if (invocation) { invocations.set(body.startLine + index, invocation); }
    });
    return invocations;
}

/** A path reference must retain its directory; an explicit extension must retain its type. */
export function matchesFileReference(reference: string, relativePath: string): boolean {
    const parsed = parseFileReference(reference); if (!parsed || parsed.projectRelative) { return false; }
    const aliases = fileReferenceAliases(relativePath);
    const key = process.platform === 'win32' ? parsed.path.toLowerCase() : parsed.path;
    return aliases.includes(key) || key.startsWith('files/') && aliases.includes(key.slice(6));
}
