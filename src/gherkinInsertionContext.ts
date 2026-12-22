import type * as vscode from 'vscode';
import { type CompilerBlock, getCompilerScenarioBody, scanCompilerLines } from './scenarioCompilerSyntax';

export interface GherkinInsertionContext {
    readonly supported: boolean;
    readonly language: 'ru' | 'en';
    readonly fallbackKeyword: string;
    readonly typedKeyword: string;
    readonly indentation: string;
}

type InsertionDocument = Pick<
    vscode.TextDocument,
    'uri' | 'languageId' | 'lineAt' | 'getText'
>;

const STEP_KEYWORD_REGEX = /^(?:\s*)(?:\*\s*)?(and|but|then|when|given|if|и|тогда|когда|если|допустим|дано|к тому же|но)(?=\s|$)/i;
const FEATURE_SECTION_REGEX = /^(?:Feature|Functionality|Business Need|Ability|Функциональность|Функционал|Функция|Rule|Правило|Examples|Примеры|Scenarios|Сценарии|Variables|Hyperlinks|Links|Переменные|Гиперссылки|Ссылки)\s*:?/i;
const SCENARIO_SECTION_REGEX = /^(?:Scenario Outline|Scenario Template|Scenario|Структура сценария|Шаблон сценария|Сценарий|Background|Предыстория|Контекст)\s*:/i;
const FEATURE_NON_STEP_REGEX = /^(?:Feature|Functionality|Business Need|Ability|Функциональность|Функционал|Функция|Rule|Правило|Scenario Outline|Scenario Template|Scenario|Структура сценария|Шаблон сценария|Сценарий|Background|Предыстория|Контекст|Examples|Примеры|Scenarios|Сценарии|Variables|Hyperlinks|Links|Переменные|Гиперссылки|Ссылки)\s*:/i;
const YAML_SCENARIO_BLOCK_REGEX = /^(\s*)ТекстСценария\s*:\s*[|>][^\r\n]*$/i;
const LANGUAGE_TAG_REGEX = /^#\s*language\s*:\s*(en|ru)\b/i;

function documentPath(document: InsertionDocument): string {
    const uri = document.uri as vscode.Uri & { readonly path?: string; readonly fsPath?: string };
    return (uri.fsPath || uri.path || uri.toString()).split(/[?#]/u, 1)[0].toLowerCase();
}

export function getGherkinDocumentFormat(document: InsertionDocument): 'yaml' | 'feature' | null {
    const path = documentPath(document);
    if (path.endsWith('.feature')) {
        return 'feature';
    }
    return document.languageId === 'yaml' || path.endsWith('.yaml') || path.endsWith('.yml')
        ? 'yaml'
        : null;
}

function leadingWhitespace(value: string): string {
    return /^\s*/u.exec(value)?.[0] ?? '';
}

/** SPPR has explicit closing keywords. Standalone Vanessa scenarios use indentation. */
export function conditionalBranchContext(
    lines: readonly string[], line: number, standalone: boolean, scanned = scanCompilerLines(lines)
): { dialect: CompilerBlock['dialect']; indentation: string; allowElse: boolean } | undefined {
    const stack: Array<{ block: CompilerBlock; indentation: string; terminal?: boolean }> = [];
    for (let index = 0; index < line; index++) {
        const { kind, block } = scanned[index];
        const text = lines[index].trim();
        if (kind !== 'code' || !text || (standalone && text.startsWith('#'))) { continue; }
        const indentation = leadingWhitespace(lines[index]);
        if (standalone) {
            if (SCENARIO_SECTION_REGEX.test(text)) { stack.length = 0; continue; }
            while (stack.length) {
                const depth = stack.at(-1)!.indentation.length;
                if (depth < indentation.length || (depth === indentation.length && block?.phase === 'branch')) { break; }
                stack.pop();
            }
        }
        if (!block) { continue; }
        if (block.phase === 'open') {
            stack.push({ block, indentation });
            continue;
        }
        const open = stack.at(-1);
        if (open?.block.family !== block.family || open.block.dialect !== block.dialect) { continue; }
        if (block.phase === 'close') { stack.pop(); }
        else if (block.terminalBranch) { open.terminal = true; }
    }
    const currentIndent = leadingWhitespace(lines[line]);
    if (standalone && currentIndent) {
        while (stack.length && stack.at(-1)!.indentation.length > currentIndent.length) { stack.pop(); }
    }
    const open = stack.at(-1);
    if (open?.block.family !== 'if' || open.terminal) { return undefined; }

    // Before an existing branch only another ElseIf can be inserted.
    let depth = 0;
    for (let index = line + 1; index < lines.length; index++) {
        const { kind, block } = scanned[index];
        if (kind !== 'code' || !lines[index].trim()) { continue; }
        if (standalone) {
            if (lines[index].trimStart().startsWith('#')) { continue; }
            const indent = leadingWhitespace(lines[index]).length;
            if (indent > open.indentation.length) { continue; }
            if (indent < open.indentation.length) { break; }
        } else {
            if (!block) { continue; }
            if (block.phase === 'open') { depth++; continue; }
            if (block.phase === 'close' && depth > 0) { depth--; continue; }
            if (depth > 0) { continue; }
        }
        const nextBranch = block?.phase === 'branch' && block.family === 'if' && block.dialect === open.block.dialect;
        return { dialect: open.block.dialect, indentation: open.indentation, allowElse: !nextBranch };
    }
    return { dialect: open.block.dialect, indentation: open.indentation, allowElse: true };
}

function typedKeyword(line: string, character: number): string {
    return STEP_KEYWORD_REGEX.exec(line.slice(0, character))?.[1] ?? '';
}

function keywordLanguage(keyword: string): 'ru' | 'en' | null {
    if (!keyword) {
        return null;
    }
    return /[А-Яа-яЁё]/u.test(keyword) ? 'ru' : 'en';
}

function explicitLanguage(lines: readonly string[]): 'ru' | 'en' | null {
    for (const rawLine of lines) {
        const match = rawLine.replace(/^\uFEFF/u, '').trim().match(LANGUAGE_TAG_REGEX);
        if (match?.[1]) {
            return match[1].toLowerCase() === 'ru' ? 'ru' : 'en';
        }
    }
    return null;
}

function nearbyLanguage(lines: readonly string[], positionLine: number): 'ru' | 'en' {
    for (let line = positionLine; line >= 0; line -= 1) {
        const keyword = STEP_KEYWORD_REGEX.exec(lines[line])?.[1] ?? '';
        const language = keywordLanguage(keyword);
        if (language) {
            return language;
        }
        if (/^(?:Функциональность|Функционал|Функция|Правило|Сценарий|Структура сценария|Шаблон сценария|Предыстория|Контекст)\b/iu.test(lines[line].trim())) {
            return 'ru';
        }
        if (/^(?:Feature|Functionality|Rule|Scenario|Scenario Outline|Background)\b/iu.test(lines[line].trim())) {
            return 'en';
        }
    }
    return 'en';
}

function featureContext(
    lines: readonly string[],
    lineIndex: number
): { readonly supported: true; readonly indentation: string } | null {
    let docStringDelimiter = '';
    const docStringLines = new Set<number>();
    for (let line = 0; line <= lineIndex; line += 1) {
        const marker = /^\s*("""|```)/u.exec(lines[line])?.[1];
        const inDocString = !!docStringDelimiter || !!marker;
        if (inDocString) { docStringLines.add(line); }
        if (marker && (!docStringDelimiter || marker === docStringDelimiter)) {
            docStringDelimiter = docStringDelimiter ? '' : marker;
        }
        if (line === lineIndex && inDocString) { return null; }
    }
    const currentLine = lines[lineIndex];
    const trimmed = currentLine.trim();
    if (
        trimmed.startsWith('#')
        || trimmed.startsWith('@')
        || trimmed.startsWith('|')
        || trimmed.startsWith('"""')
        || FEATURE_NON_STEP_REGEX.test(trimmed)
    ) {
        return null;
    }

    let scenarioLine = -1;
    for (let line = lineIndex; line >= 0; line -= 1) {
        if (docStringLines.has(line)) { continue; }
        const candidate = lines[line].trim();
        if (!candidate || candidate.startsWith('#') || candidate.startsWith('@')) {
            continue;
        }
        if (SCENARIO_SECTION_REGEX.test(candidate)) {
            scenarioLine = line;
            break;
        }
        if (FEATURE_SECTION_REGEX.test(candidate)) {
            return null;
        }
    }
    if (scenarioLine < 0) {
        return null;
    }

    let indentation = leadingWhitespace(currentLine);
    if (!trimmed && indentation.length === 0) {
        for (let line = lineIndex - 1; line > scenarioLine; line -= 1) {
            if (lines[line].trim()) {
                indentation = leadingWhitespace(lines[line]);
                break;
            }
        }
        if (!indentation) {
            indentation = `${leadingWhitespace(lines[scenarioLine])}    `;
        }
    }
    return { supported: true, indentation };
}

function yamlScenarioBlockContext(
    lines: readonly string[],
    lineIndex: number,
    blockLine: number
): { readonly supported: true; readonly indentation: string } | null {
    const headerIndent = lines[blockLine]?.match(YAML_SCENARIO_BLOCK_REGEX)?.[1] ?? '';
    if (blockLine < 0 || lineIndex <= blockLine) {
        return null;
    }

    for (let line = blockLine + 1; line <= lineIndex; line += 1) {
        const value = lines[line];
        if (!value.trim()) {
            continue;
        }
        if (leadingWhitespace(value).length <= headerIndent.length) {
            return null;
        }
    }

    const currentLine = lines[lineIndex];
    const scanned = scanCompilerLines(lines.slice(blockLine + 1, lineIndex + 1));
    const kind = scanned.at(-1)?.kind;
    // Allow a partial preprocessor keyword while it is being typed.
    const partialDirective = /^\s*#(?:Е|И|К|$)/iu.test(currentLine)
        && scanCompilerLines([...lines.slice(blockLine + 1, lineIndex), '']).at(-1)?.kind === 'code';
    if (kind !== 'code' && !partialDirective) { return null; }
    let indentation = leadingWhitespace(currentLine);
    if (!currentLine.trim() && indentation.length <= headerIndent.length) {
        indentation = '';
        for (let line = lineIndex - 1; line > blockLine; line -= 1) {
            const candidate = lines[line];
            if (candidate.trim()) {
                indentation = leadingWhitespace(candidate);
                break;
            }
        }
        if (!indentation) {
            indentation = `${headerIndent}    `;
        }
    }
    return { supported: true, indentation };
}

function isScenarioYaml(text: string): boolean {
    return /^(?:\uFEFF)?\s*ТипФайла\s*:\s*(?:["']?Сценарий["']?)\s*$/imu.test(text);
}

export function getGherkinInsertionContext(
    document: InsertionDocument,
    position: vscode.Position,
    nativeSppr = false
): GherkinInsertionContext | null {
    if (
        !Number.isInteger(position.line)
        || !Number.isInteger(position.character)
        || position.line < 0
        || position.character < 0
    ) {
        return null;
    }

    const text = document.getText();
    const lines = text.split(/\r\n|\r|\n/u);
    if (position.line >= lines.length || position.character > lines[position.line].length) {
        return null;
    }
    try {
        if (document.lineAt(position.line).text !== lines[position.line]) {
            return null;
        }
    } catch {
        return null;
    }

    const format = getGherkinDocumentFormat(document);
    let support: { readonly supported: true; readonly indentation: string } | null = null;
    if (format === 'feature') {
        if (nativeSppr) {
            const embedded = yamlScenarioBlockContext(['ТекстСценария: |', ...lines.map(line => '    ' + line)], position.line + 1, 0);
            support = embedded ? { supported: true, indentation: embedded.indentation.slice(4) } : null;
        } else { support = featureContext(lines, position.line); }
    } else if (format === 'yaml' && isScenarioYaml(text)) {
        const body = getCompilerScenarioBody(text);
        if (body && position.line >= body.startLine && position.line < body.startLine + body.lines.length) {
            support = yamlScenarioBlockContext(lines, position.line, body.startLine - 1);
        }
    }
    if (!support) {
        return null;
    }

    const currentKeyword = typedKeyword(lines[position.line], position.character);
    const language = explicitLanguage(lines)
        ?? keywordLanguage(currentKeyword)
        ?? nearbyLanguage(lines, position.line);
    return {
        supported: true,
        language,
        fallbackKeyword: language === 'ru' ? 'И' : 'And',
        typedKeyword: currentKeyword,
        indentation: support.indentation
    };
}
