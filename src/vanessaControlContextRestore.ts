import { scanFeatureStructure } from './featureEditorActions';
import { scanCompilerLines } from './scenarioCompilerSyntax';
import { parseStandaloneFeatureSource } from './standaloneFeatureModel';
import { supportsVanessaVariableValue, validVanessaVariableName, type VanessaRuntimeVariable, type VanessaRuntimeVariables, type VanessaVariableScope, type VanessaVariableValueType } from './vanessaControlVariables';

export interface ContextRestoreInput {
    readonly filePath: string;
    readonly sourceText: string;
    /** 1-based line number of the target step; only lines strictly above it are scanned. */
    readonly targetLineNumber: number;
    /** Live runtime variables currently present in the attached Vanessa session. */
    readonly runtimeVariables: readonly VanessaRuntimeVariable[];
    readonly canExecuteAssignmentStep?: boolean;
    readonly variableValueTypes?: readonly VanessaVariableValueType[];
}

export interface ContextRestoreItem {
    readonly id: string;
    readonly scope: VanessaVariableScope;
    readonly name: string;
    readonly value: string;
    readonly currentValue?: string;
    readonly lineNumber: number;
    readonly stepText: string;
    readonly applyMode: 'variable' | 'step';
    readonly typedValue?: number | boolean;
    readonly expectedNativeValue?: string;
    readonly category: 'create' | 'overwrite' | 'unchanged' | 'uncertain';
    readonly conditionContext?: { readonly lineNumber: number; readonly text: string };
}

export interface ContextRestoreSkipped {
    readonly name: string;
    readonly scope: VanessaVariableScope;
    readonly lineNumber: number;
    readonly stepText: string;
    readonly reason: 'ui' | 'script' | 'unresolved' | 'unsupported';
}

export interface ContextRestorePlan {
    readonly filePath: string;
    readonly targetLineNumber: number;
    readonly items: readonly ContextRestoreItem[];
    readonly skipped: readonly ContextRestoreSkipped[];
    readonly evaluatedConditions: number;
    readonly uncertainConditions: number;
}

export interface ContextRestoreOutcome {
    readonly applied: readonly ContextRestoreItem[];
    readonly errors: readonly { readonly item: ContextRestoreItem; readonly message: string }[];
}

/** Apply the exact preview to a single leased session, stopping on the first unconfirmed write. */
export async function applyVanessaContextRestore(items: readonly ContextRestoreItem[], previewVariables: readonly VanessaRuntimeVariable[],
    variables: Pick<VanessaRuntimeVariables, 'list' | 'set'>, executeStep: (stepText: string) => Promise<void>, current: () => boolean): Promise<ContextRestoreOutcome> {
    const applied: ContextRestoreItem[] = [];
    const errors: ContextRestoreOutcome['errors'][number][] = [];
    const snapshot = (rows: readonly VanessaRuntimeVariable[]) => new Map(rows.map(row => [varKey(row.scope, row.name), row.representation]));
    const expected = snapshot(previewVariables);
    const keys = new Set(items.map(item => varKey(item.scope, item.name)));
    let failure: string | undefined;
    try {
        if (keys.size !== items.length) { throw new Error('Choose only one assignment for each context variable.'); }
        const live = snapshot(await variables.list());
        if (!current() || live.size !== expected.size || [...live].some(([key, value]) => expected.get(key) !== value)) {
            throw new Error('The Vanessa variables changed after preview. Restore context again.');
        }
    } catch (error) {
        failure = error instanceof Error ? error.message : 'Context restoration was not confirmed';
    }
    for (const item of items) {
        if (!failure) {
            try {
                if (!current()) { throw new Error('The Vanessa connection or feature changed'); }
                if (item.applyMode === 'step') {
                    const before = snapshot(await variables.list());
                    const key = varKey(item.scope, item.name);
                    if (before.get(key) !== item.currentValue) { throw new Error('The Vanessa variables changed after preview. Restore context again.'); }
                    await executeStep(item.stepText);
                    const after = snapshot(await variables.list());
                    const actual = after.get(key);
                    if (actual === undefined || item.expectedNativeValue !== undefined && actual !== item.expectedNativeValue) {
                        throw new Error('The Vanessa variable operation was not confirmed. Refresh the variables.');
                    }
                    before.delete(key);
                    after.delete(key);
                    if (before.size !== after.size || [...before].some(([name, value]) => after.get(name) !== value)) {
                        throw new Error('Other Vanessa variables changed while executing the assignment. Restore context again.');
                    }
                    applied.push({ ...item, value: actual });
                } else {
                    await variables.set(item.scope, item.name, item.typedValue ?? item.value, item.currentValue);
                    if (item.typedValue !== undefined) {
                        const actual = snapshot(await variables.list()).get(varKey(item.scope, item.name));
                        if (actual === undefined) { throw new Error('The Vanessa variable operation was not confirmed. Refresh the variables.'); }
                        applied.push({ ...item, value: actual });
                    } else { applied.push(item); }
                }
                continue;
            } catch (error) {
                failure = error instanceof Error ? error.message : 'Failed to set variable.';
            }
        }
        errors.push({ item, message: failure });
        failure = 'Skipped after context restoration could not be confirmed.';
    }
    return { applied, errors };
}

interface VirtualVar {
    value?: string;
    known: boolean;
}

interface ControlFrame {
    readonly width: number;
    readonly kind: 'if' | 'loop' | 'try';
    state: 'active' | 'inactive' | 'uncertain';
    anyTaken: boolean;
    anyUncertain: boolean;
    conditionLine: number;
    conditionText: string;
}

const GHERKIN_PREFIX = String.raw`(?:\*\s*)?(?:К\s+тому\s+же|Допустим|Given|When|Then|And|But|Дано|Затем|Пусть|Когда|Тогда|Если|То|И|Но|А|Также|Иначе)\s+`;

// Pure literal / expression save steps without UI or database dependencies.
const PURE_SAVE_EN_VALUE_TO = new RegExp(
    String.raw`^\s*${GHERKIN_PREFIX}I\s+save\s+(?:(the\s+value|value|the\s+string|string)\s+)?(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')\s+(?:value\s+)?(?:in|to|into|as)\s+(?:the\s+)?(?:(global)\s+)?(?:variable\s+)?(?:"([^"]+)"|'([^']+)')(?:\s+variable)?(?:\s+(globally))?\s*$`,
    'iu'
);
const PURE_SAVE_RU_VALUE_TO = new RegExp(
    String.raw`^\s*${GHERKIN_PREFIX}(?:Я\s+)?(?:запоминаю|сохраняю)\s+(?:(значение\s+выражения|значение|строку)\s+)?(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')\s+(?:в\s+(?:(глобальную|сохраняемую)\s+)?переменную|в|как)\s+(?:"([^"]+)"|'([^']+)')(?:\s+(глобально))?\s*$`,
    'iu'
);
const PURE_SAVE_RU_VAR_FIRST = new RegExp(
    String.raw`^\s*${GHERKIN_PREFIX}(?:Я\s+)?(?:запоминаю|сохраняю)\s+в\s+(?:(глобальную|сохраняемую)\s+)?переменную\s+(?:"([^"]+)"|'([^']+)')\s+значение\s+(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')(?:\s+(глобально))?\s*$`,
    'iu'
);
const PURE_COPY_STEP = new RegExp(
    String.raw`^\s*${GHERKIN_PREFIX}(?:I\s+copy\s+the\s+variable|(?:Я\s+)?копирую\s+переменную)\s+(?:"([^"]+)"|'([^']+)')\s+(?:to|в)\s+(?:"([^"]+)"|'([^']+)')(?:\s+(globally|глобально))?\s*$`,
    'iu'
);
const PURE_SAVE_FROM_VAR_STEP = new RegExp(
    String.raw`^\s*${GHERKIN_PREFIX}(?:I\s+save\s+(?:the\s+)?value\s+of\s+(?:the\s+)?variable|(?:Я\s+)?(?:запоминаю|сохраняю)\s+значение\s+переменной)\s+(?:"([^"]+)"|'([^']+)')\s+(?:in|to|as|в(?:\s+переменную)?)\s+(?:"([^"]+)"|'([^']+)')(?:\s+variable)?(?:\s+(globally|глобально))?\s*$`,
    'iu'
);

const UI_OR_DB_KEYWORDS = /(?:^|[^\p{L}\p{N}_])(?:window|form|field|table|line|row|column|button|element|command|menu|tree|page|tab|hyperlink|file|directory|folder|dialog|message|alert|client|server|query|database|spreadsheet|mxl|attribute|clipboard|find\s+or\s+create|окно|окна|окне|форм\p{L}*|поле|поля|полей|таблиц\p{L}*|строк\p{L}*|колонк\p{L}*|кнопк\p{L}*|элемент\p{L}*|команд\p{L}*|меню|дерев\p{L}*|страниц\p{L}*|вкладк\p{L}*|гиперссылк\p{L}*|файл\p{L}*|каталог\p{L}*|папк\p{L}*|диалог\p{L}*|сообщен\p{L}*|клиент\p{L}*|сервер\p{L}*|запрос\p{L}*|баз\p{L}*|макет\p{L}*|реквизит\p{L}*|буфер\p{L}*|нахожу\s+или\s+создаю)(?=$|[^\p{L}\p{N}_])/iu;

const SCRIPT_SAVE_STEP = /(?:execute\s+(?:1c:enterprise\s+)?(?:script|code)|выполняю\s+(?:код|скрипт)|значение\s+выражения)/iu;

const LOOP_STEP = /^\s*(?:\*\s*)?(?:(?:Do|Цикл)(?:\s|$)|(?:Given|When|Then|And|But|Дано|Затем|Пусть|Когда|Тогда|То|И|Но|А|Также|Допустим|К\s+тому\s+же)\s+(?:I\s+repeat\s+|While\s+|for\s+(?:each\s+line\s+of\s+|(?:"[^"]*"|'[^']*')\s+seconds\s+)|(?:я\s+)?делаю\s+(?:"[^"]*"|'[^']*')\s+раз|Пока\s+|для\s+каждой\s+строки\s+|в\s+течение\s+))/iu;

function indentWidth(line: string): number {
    return /^[ \t]*/u.exec(line.replace(/^\uFEFF/u, ''))![0].replace(/\t/gu, '    ').length;
}

function unescapeQuoted(raw: string, quote: '"' | '\''): string {
    const doubled = quote === '"' ? /""/gu : /''/gu;
    return raw.replace(doubled, quote).replace(/\\(["'\\])/gu, '$1');
}

function varKey(scope: VanessaVariableScope, name: string): string {
    return `${scope}:${name.toLocaleLowerCase()}`;
}

function lookupVirtual(env: ReadonlyMap<string, VirtualVar>, name: string, scopeHint?: VanessaVariableScope): VirtualVar | undefined {
    const normalized = normalizeScopeFromName(name, scopeHint === 'global');
    return env.get(varKey(scopeHint ?? normalized.scope, normalized.name));
}

function stripQuotedText(line: string): string {
    return line.replace(/"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.|'')*'/gu, ' "" ');
}

/** Substitute $var$ and $$var$$ using known virtual values. Reports whether every referenced variable was known. */
function substituteVariables(value: string, env: ReadonlyMap<string, VirtualVar>): { text: string; resolved: boolean } {
    let resolved = true;
    let previousEnd = -1;
    const text = value.replace(/(?<!\\)(\$\$?)([^$\r\n]+)\1/gu, (match, marker: string, name: string, offset: number) => {
        // Adjacent references are valid, but do not interpret half of a malformed global reference as local.
        const malformed = offset > 0 && value[offset - 1] === '$' && offset !== previousEnd;
        previousEnd = offset + match.length;
        if (malformed || !validVanessaVariableName(name)) { resolved = false; return match; }
        const entry = lookupVirtual(env, name, marker === '$$' ? 'global' : 'local');
        if (!entry?.known || entry.value === undefined) {
            resolved = false;
            return match;
        }
        return entry.value;
    });
    return { text, resolved };
}

function normalizeScopeFromName(rawName: string, explicitGlobal: boolean): { scope: VanessaVariableScope; name: string } {
    const trimmed = rawName.trim();
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
        return { scope: 'global', name: trimmed.slice(2, -2) };
    }
    if (trimmed.startsWith('$') && trimmed.endsWith('$') && trimmed.length > 2) {
        return { scope: explicitGlobal ? 'global' : 'local', name: trimmed.slice(1, -1) };
    }
    return { scope: explicitGlobal ? 'global' : 'local', name: trimmed };
}

type ParsedAssignment =
    | { kind: 'pureValue'; scope: VanessaVariableScope; name: string; rawValue: string; expression: boolean }
    | { kind: 'pureCopy'; scope: VanessaVariableScope; name: string; sourceName: string; sourceScope: VanessaVariableScope }
    | { kind: 'skipped'; scope: VanessaVariableScope; name: string; reason: 'ui' | 'script' };

const FALLBACK_SAVE_PATTERNS: readonly RegExp[] = [
    new RegExp(String.raw`^\s*${GHERKIN_PREFIX}(?:I\s+execute\s+(?:1c:enterprise\s+)?(?:code|script)\s+and\s+(?:put|save)\s+(?:result\s+)?to\s+(?:the\s+)?var(?:i)?ble|Я\s+выполняю\s+код\s+и\s+(?:вставляю|сохраняю)\s+в\s+переменную)\s+(?:"[^"]*"|'[^']*')\s+(?:"([^"]+)"|'([^']+)')`, 'iu'),
    new RegExp(String.raw`^\s*${GHERKIN_PREFIX}.*(?:save|remember|store|запоминаю|сохраняю).+?(?:(?:to|into|in)\s+(?:the\s+)?(?:global\s+)?variable|as|в\s+(?:глобальную\s+|сохраняемую\s+)?переменную|как)\s+(?:"([^"]+)"|'([^']+)')`, 'iu'),
    new RegExp(String.raw`^\s*${GHERKIN_PREFIX}.*(?:save|remember|store|запоминаю|сохраняю).+?(?:to|in)\s+(?:the\s+)?(?:"([^"]+)"|'([^']+)')\s+variable`, 'iu'),
    new RegExp(String.raw`^\s*${GHERKIN_PREFIX}(?:I\s+find\s+or\s+create|(?:Я\s+)?нахожу\s+или\s+создаю).+?(?:named|с\s+именем)\s+(?:"([^"]+)"|'([^']+)')`, 'iu')
];

function extractFallbackSavedVariable(trimmed: string): { scope: VanessaVariableScope; name: string } | undefined {
    for (const pattern of FALLBACK_SAVE_PATTERNS) {
        const match = pattern.exec(trimmed);
        if (!match) { continue; }
        const rawName = match[1] ?? match[2] ?? '';
        const explicitGlobal = /\b(?:globally|global\s+variable)\b|глобально|глобальную\s+переменную|сохраняемую\s+переменную/iu.test(stripQuotedText(trimmed));
        const normalized = normalizeScopeFromName(rawName, explicitGlobal);
        if (validVanessaVariableName(normalized.name)) { return normalized; }
    }
    return undefined;
}

function parseAssignmentStep(lineText: string): ParsedAssignment | undefined {
    const trimmed = lineText.trim();
    if (!trimmed) { return undefined; }

    let match = PURE_SAVE_EN_VALUE_TO.exec(trimmed);
    if (match) {
        const rawValue = match[2] !== undefined ? unescapeQuoted(match[2], '"') : unescapeQuoted(match[3] ?? '', '\'');
        const rawName = match[5] ?? match[6] ?? '';
        const { scope, name } = normalizeScopeFromName(rawName, Boolean(match[4] || match[7]));
        if (validVanessaVariableName(name)) { return { kind: 'pureValue', scope, name, rawValue, expression: !/string/iu.test(match[1] ?? '') }; }
    }

    match = PURE_SAVE_RU_VALUE_TO.exec(trimmed);
    if (match) {
        const rawValue = match[2] !== undefined ? unescapeQuoted(match[2], '"') : unescapeQuoted(match[3] ?? '', '\'');
        const rawName = match[5] ?? match[6] ?? '';
        const { scope, name } = normalizeScopeFromName(rawName, Boolean(match[4] || match[7]));
        if (validVanessaVariableName(name)) { return { kind: 'pureValue', scope, name, rawValue, expression: /выражения/iu.test(match[1] ?? '') }; }
    }

    match = PURE_SAVE_RU_VAR_FIRST.exec(trimmed);
    if (match) {
        const rawName = match[2] ?? match[3] ?? '';
        const rawValue = match[4] !== undefined ? unescapeQuoted(match[4], '"') : unescapeQuoted(match[5] ?? '', '\'');
        const { scope, name } = normalizeScopeFromName(rawName, Boolean(match[1] || match[6]));
        if (validVanessaVariableName(name)) { return { kind: 'pureValue', scope, name, rawValue, expression: false }; }
    }

    match = PURE_COPY_STEP.exec(trimmed) ?? PURE_SAVE_FROM_VAR_STEP.exec(trimmed);
    if (match) {
        const source = normalizeScopeFromName(match[1] ?? match[2] ?? '', false);
        const { scope, name } = normalizeScopeFromName(match[3] ?? match[4] ?? '', Boolean(match[5]));
        if (validVanessaVariableName(source.name) && validVanessaVariableName(name)) {
            return { kind: 'pureCopy', scope, name, sourceName: source.name, sourceScope: source.scope };
        }
    }

    // Fallback: detect any other variable-saving step (UI field/table read, DB find-or-create, BSL script)
    // so we report it as skipped and mark the variable tainted in our virtual environment.
    const fallback = extractFallbackSavedVariable(trimmed);
    if (fallback) {
        const reason: 'ui' | 'script' = SCRIPT_SAVE_STEP.test(trimmed) ? 'script' : 'ui';
        return { kind: 'skipped', scope: fallback.scope, name: fallback.name, reason };
    }
    return undefined;
}

type ExprToken =
    | { kind: 'string'; value: string }
    | { kind: 'number'; value: number }
    | { kind: 'boolean'; value: boolean }
    | { kind: 'op'; value: '=' | '<>' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | 'not' }
    | { kind: 'lparen' }
    | { kind: 'rparen' };

function tokenizePureExpression(expression: string, env: ReadonlyMap<string, VirtualVar>): ExprToken[] | undefined {
    const tokens: ExprToken[] = [];
    let index = 0;
    while (index < expression.length) {
        const char = expression[index];
        if (/\s/u.test(char)) { index++; continue; }
        if (char === '(') { tokens.push({ kind: 'lparen' }); index++; continue; }
        if (char === ')') { tokens.push({ kind: 'rparen' }); index++; continue; }
        if (char === '"' || char === '\'') {
            const quote = char;
            index++;
            let raw = '';
            let closed = false;
            while (index < expression.length) {
                if (expression[index] === '\\' && index + 1 < expression.length) {
                    raw += expression[index + 1];
                    index += 2;
                    continue;
                }
                if (expression[index] === quote) {
                    if (expression[index + 1] === quote) {
                        raw += quote;
                        index += 2;
                        continue;
                    }
                    index++;
                    closed = true;
                    break;
                }
                raw += expression[index++];
            }
            if (!closed) { return undefined; }
            const substituted = substituteVariables(raw, env);
            if (!substituted.resolved) { return undefined; }
            tokens.push({ kind: 'string', value: substituted.text });
            continue;
        }
        if (char === '$') {
            const match = /^(\$\$?)([\p{L}_][\p{L}\p{N}_]*)\1/u.exec(expression.slice(index));
            if (!match) { return undefined; }
            const entry = lookupVirtual(env, match[2], match[1] === '$$' ? 'global' : 'local');
            if (!entry?.known || entry.value === undefined) { return undefined; }
            tokens.push(coerceScalarToken(entry.value));
            index += match[0].length;
            continue;
        }
        const twoChar = expression.slice(index, index + 2);
        if (twoChar === '<>' || twoChar === '!=') { tokens.push({ kind: 'op', value: '<>' }); index += 2; continue; }
        if (twoChar === '<=' || twoChar === '>=') { tokens.push({ kind: 'op', value: twoChar }); index += 2; continue; }
        if (twoChar === '==') { tokens.push({ kind: 'op', value: '=' }); index += 2; continue; }
        if (char === '=' || char === '<' || char === '>') { tokens.push({ kind: 'op', value: char }); index++; continue; }
        if (char === '!') { tokens.push({ kind: 'op', value: 'not' }); index++; continue; }
        const num = /^-?\d+(?:\.\d+)?(?![\p{L}_])/u.exec(expression.slice(index));
        if (num && (char !== '-' || !tokens.length || tokens.at(-1)!.kind === 'op' || tokens.at(-1)!.kind === 'lparen')) {
            tokens.push({ kind: 'number', value: Number(num[0]) });
            index += num[0].length;
            continue;
        }
        const word = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(expression.slice(index));
        if (word) {
            const lower = word[0].toLocaleLowerCase();
            index += word[0].length;
            if (lower === 'true' || lower === 'истина') { tokens.push({ kind: 'boolean', value: true }); continue; }
            if (lower === 'false' || lower === 'ложь') { tokens.push({ kind: 'boolean', value: false }); continue; }
            if (lower === 'and' || lower === 'и') { tokens.push({ kind: 'op', value: 'and' }); continue; }
            if (lower === 'or' || lower === 'или') { tokens.push({ kind: 'op', value: 'or' }); continue; }
            if (lower === 'not' || lower === 'не') { tokens.push({ kind: 'op', value: 'not' }); continue; }
            return undefined;
        }
        return undefined;
    }
    return tokens;
}

function coerceScalarToken(raw: string): ExprToken {
    const trimmed = raw.trim();
    if (/^(?:true|истина)$/iu.test(trimmed)) { return { kind: 'boolean', value: true }; }
    if (/^(?:false|ложь)$/iu.test(trimmed)) { return { kind: 'boolean', value: false }; }
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed) && String(Number(trimmed)) === raw && Math.abs(Number(trimmed)) <= Number.MAX_SAFE_INTEGER) {
        return { kind: 'number', value: Number(trimmed) };
    }
    return { kind: 'string', value: raw };
}

type ScalarValue = string | number | boolean;

function compareScalars(left: ScalarValue, op: '=' | '<>' | '<' | '<=' | '>' | '>=', right: ScalarValue): boolean | undefined {
    const toNumber = (value: ScalarValue): number | undefined => {
        if (typeof value === 'number') { return value; }
        if (typeof value === 'string' && /^-?\d+(?:[.,]\d+)?$/u.test(value.trim())) {
            const parsed = Number(value.trim().replace(',', '.'));
            return Number.isFinite(parsed) && Math.abs(parsed) <= Number.MAX_SAFE_INTEGER && String(parsed) === value.trim().replace(',', '.') ? parsed : undefined;
        }
        return undefined;
    };
    const toBool = (value: ScalarValue): boolean | undefined => {
        if (typeof value === 'boolean') { return value; }
        if (typeof value === 'string') {
            if (/^(?:true|истина)$/iu.test(value.trim())) { return true; }
            if (/^(?:false|ложь)$/iu.test(value.trim())) { return false; }
        }
        return undefined;
    };
    if (op === '=' || op === '<>') {
        let equal: boolean;
        if (typeof left === typeof right) {
            equal = left === right;
        } else {
            const lb = toBool(left); const rb = toBool(right);
            const ln = toNumber(left); const rn = toNumber(right);
            if (lb !== undefined && rb !== undefined) { equal = lb === rb; }
            else if (ln !== undefined && rn !== undefined && String(left) === String(right)) { equal = true; }
            else { return undefined; }
        }
        return op === '=' ? equal : !equal;
    }
    const ln = toNumber(left); const rn = toNumber(right);
    if (ln !== undefined && rn !== undefined) {
        return op === '<' ? ln < rn : op === '<=' ? ln <= rn : op === '>' ? ln > rn : ln >= rn;
    }
    // A locale-dependent string ordering is not statically provable from MCP representations.
    return undefined;
}

/** Evaluate a pure boolean/comparison expression without arbitrary code execution. */
function evaluatePureExpression(expression: string, env: ReadonlyMap<string, VirtualVar>): boolean | undefined {
    const tokens = tokenizePureExpression(expression, env);
    if (!tokens?.length) { return undefined; }
    let cursor = 0;
    const peek = () => tokens[cursor];
    const parseOr = (): ScalarValue | undefined => {
        let left = parseAnd();
        if (left === undefined) { return undefined; }
        while (peek()?.kind === 'op' && (peek() as { value: string }).value === 'or') {
            cursor++;
            const right = parseAnd();
            if (typeof left !== 'boolean' || typeof right !== 'boolean') { return undefined; }
            left = left || right;
        }
        return left;
    };
    const parseAnd = (): ScalarValue | undefined => {
        let left = parseNot();
        if (left === undefined) { return undefined; }
        while (peek()?.kind === 'op' && (peek() as { value: string }).value === 'and') {
            cursor++;
            const right = parseNot();
            if (typeof left !== 'boolean' || typeof right !== 'boolean') { return undefined; }
            left = left && right;
        }
        return left;
    };
    const parseNot = (): ScalarValue | undefined => {
        if (peek()?.kind === 'op' && (peek() as { value: string }).value === 'not') {
            cursor++;
            const operand = parseNot();
            return typeof operand === 'boolean' ? !operand : undefined;
        }
        return parseComparison();
    };
    const parseComparison = (): ScalarValue | undefined => {
        const left = parsePrimary();
        if (left === undefined) { return undefined; }
        const next = peek();
        if (next?.kind === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(next.value)) {
            cursor++;
            const right = parsePrimary();
            if (right === undefined) { return undefined; }
            return compareScalars(left, next.value as '=' | '<>' | '<' | '<=' | '>' | '>=', right);
        }
        return left;
    };
    const parsePrimary = (): ScalarValue | undefined => {
        const token = peek();
        if (!token) { return undefined; }
        if (token.kind === 'string' || token.kind === 'number' || token.kind === 'boolean') { cursor++; return token.value; }
        if (token.kind === 'lparen') {
            cursor++;
            const inner = parseOr();
            if (peek()?.kind !== 'rparen') { return undefined; }
            cursor++;
            return inner;
        }
        return undefined;
    };
    const result = parseOr();
    return cursor === tokens.length && typeof result === 'boolean' ? result : undefined;
}

/**
 * Evaluate a non-UI Vanessa conditional step (`If ... Then` / `Если ... Тогда`).
 * Returns `true` or `false` only when the outcome is statically provable from known variables/literals.
 */
export function evaluatePureVanessaCondition(lineText: string, env: ReadonlyMap<string, VirtualVar>): boolean | undefined {
    const outer = /^\s*(?:\*\s*)?(?:If|ElseIf|Если|ИначеЕсли)\s+(.+?)\s+(?:Then|Тогда)\s*$/iu.exec(lineText);
    if (!outer) { return undefined; }
    const body = outer[1].trim();
    if (!body || UI_OR_DB_KEYWORDS.test(stripQuotedText(body))) { return undefined; }

    // 1. Variable existence / filledness checks.
    const existsEn = /^(?:the\s+)?variable\s+(?:"([^"]+)"|'([^']+)')\s+is\s+(not\s+)?(?:defined|exists|set|filled|empty)$/iu.exec(body);
    if (existsEn) {
        const name = existsEn[1] ?? existsEn[2] ?? '';
        const negated = Boolean(existsEn[3]);
        const entry = lookupVirtual(env, name);
        if (entry && !entry.known) { return undefined; }
        const verb = body.split(/\s+/u).at(-1)!.toLocaleLowerCase();
        const present = Boolean(entry?.known && entry.value !== undefined);
        const raw = verb === 'filled' ? present && entry!.value!.trim().length > 0
            : verb === 'empty' ? !present || entry!.value!.trim().length === 0
                : present;
        return negated ? !raw : raw;
    }
    const existsRu = /^переменная\s+(?:"([^"]+)"|'([^']+)')\s+(не\s+)?(существует|заполнена|пуста|пустая)$/iu.exec(body);
    if (existsRu) {
        const name = existsRu[1] ?? existsRu[2] ?? '';
        const negated = Boolean(existsRu[3]);
        const verb = existsRu[4].toLocaleLowerCase();
        const entry = lookupVirtual(env, name);
        if (entry && !entry.known) { return undefined; }
        const present = Boolean(entry?.known && entry.value !== undefined);
        const raw = verb === 'заполнена' ? present && entry!.value!.trim().length > 0
            : verb === 'пуста' || verb === 'пустая' ? !present || entry!.value!.trim().length === 0
                : present;
        return negated ? !raw : raw;
    }

    // Vanessa's English variable comparison step (the name is not a $...$ substitution).
    const namedComparison = /^(?:"([^"]+)"|'([^']+)')\s+variable\s+is\s+(not\s+)?equal\s+to\s+(.+)$/iu.exec(body);
    if (namedComparison) {
        const entry = lookupVirtual(env, namedComparison[1] ?? namedComparison[2] ?? '');
        const operand = tokenizePureExpression(namedComparison[4], env);
        const right = operand?.length === 1 ? operand[0] : undefined;
        if (!entry?.known || entry.value === undefined || !right || !('value' in right) || right.kind === 'op') { return undefined; }
        const left = coerceScalarToken(entry.value);
        if (!('value' in left) || left.kind === 'op') { return undefined; }
        return compareScalars(left.value, namedComparison[3] ? '<>' : '=', right.value);
    }

    // 2. Quoted-operand comparisons: If "$Var$" is equal to "value" Then / Если "$Var$" равно "value" Тогда.
    const comparison = /^(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')\s+(?:is\s+)?(not\s+equal\s+to|equal\s+to|greater\s+than\s+or\s+equal\s+to|less\s+than\s+or\s+equal\s+to|greater\s+than|less\s+than|does\s+not\s+contain|contains|не\s+равно|равно|больше\s+или\s+равно|меньше\s+или\s+равно|больше|меньше|не\s+содержит|содержит|<>|!=|<=|>=|==|=|<|>)\s+(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')$/iu.exec(body);
    if (comparison) {
        const leftRaw = comparison[1] !== undefined ? unescapeQuoted(comparison[1], '"') : unescapeQuoted(comparison[2] ?? '', '\'');
        const rightRaw = comparison[4] !== undefined ? unescapeQuoted(comparison[4], '"') : unescapeQuoted(comparison[5] ?? '', '\'');
        const left = substituteVariables(leftRaw, env);
        const right = substituteVariables(rightRaw, env);
        if (!left.resolved || !right.resolved) { return undefined; }
        const op = comparison[3].toLocaleLowerCase().replace(/\s+/gu, ' ');
        if (op === 'contains' || op === 'содержит') { return left.text.includes(right.text); }
        if (op === 'does not contain' || op === 'не содержит') { return !left.text.includes(right.text); }
        const mappedOp: Record<string, '=' | '<>' | '<' | '<=' | '>' | '>='> = {
            '=': '=', '==': '=', 'equal to': '=', 'равно': '=',
            '<>': '<>', '!=': '<>', 'not equal to': '<>', 'не равно': '<>',
            '>': '>', 'greater than': '>', 'больше': '>',
            '<': '<', 'less than': '<', 'меньше': '<',
            '>=': '>=', 'greater than or equal to': '>=', 'больше или равно': '>=',
            '<=': '<=', 'less than or equal to': '<=', 'меньше или равно': '<='
        };
        const symbol = mappedOp[op];
        return symbol ? compareScalars(left.text, symbol, right.text) : undefined;
    }

    // 3. Pure 1C script boolean expression: If "<expr>" 1C:Enterprise script is True Then / Если "<expr>" выполняется скрипт встроенного языка Тогда.
    const scriptEn = /^(?:1c:enterprise\s+script\s+)?(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')\s+(?:1c:enterprise\s+script\s+)?is\s+(true|false)$/iu.exec(body);
    if (scriptEn) {
        const expr = scriptEn[1] !== undefined ? unescapeQuoted(scriptEn[1], '"') : unescapeQuoted(scriptEn[2] ?? '', '\'');
        if (UI_OR_DB_KEYWORDS.test(stripQuotedText(expr))) { return undefined; }
        const value = evaluatePureExpression(expr, env);
        if (value === undefined) { return undefined; }
        return scriptEn[3].toLocaleLowerCase() === 'true' ? value : !value;
    }
    const scriptRu = /^(?:скрипт\s+встроенного\s+языка\s+)?(?:"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)')\s+(?:выполняется\s+скрипт\s+встроенного\s+языка|равен\s+(истина|ложь))$/iu.exec(body);
    if (scriptRu) {
        const expr = scriptRu[1] !== undefined ? unescapeQuoted(scriptRu[1], '"') : unescapeQuoted(scriptRu[2] ?? '', '\'');
        if (UI_OR_DB_KEYWORDS.test(stripQuotedText(expr))) { return undefined; }
        const value = evaluatePureExpression(expr, env);
        if (value === undefined) { return undefined; }
        return scriptRu[3]?.toLocaleLowerCase() === 'ложь' ? !value : value;
    }

    // 4. Direct bare expression: If "$Mode$" = "A" Then / Если $Флаг$ = Истина Тогда.
    return evaluatePureExpression(body, env);
}

/**
 * Scan the feature from the beginning up to `targetLineNumber` (exclusive) and collect
 * variable restorations, evaluating pure non-UI conditions along the way.
 */
export function planVanessaContextRestore(input: ContextRestoreInput): ContextRestorePlan {
    const sourceText = input.sourceText.replace(/\r\n?|\n/gu, '\n');
    const rawLines = sourceText.split('\n');
    const language = parseStandaloneFeatureSource(sourceText, '').language;
    const structure = scanFeatureStructure({ uri: 'file:///runtime.feature', version: 0, text: sourceText, language });
    const { lines, sections } = structure;
    const scanned = scanCompilerLines(rawLines);

    const runtimeMap = new Map<string, VanessaRuntimeVariable>();
    const virtualEnv = new Map<string, VirtualVar>();
    for (const variable of input.runtimeVariables) {
        const key = varKey(variable.scope, variable.name);
        runtimeMap.set(key, variable);
        virtualEnv.set(key, { value: variable.representation, known: true });
    }

    const targetIndex = Math.max(0, Math.min(input.targetLineNumber - 1, rawLines.length));
    const targetOffset = lines[targetIndex]?.start ?? sourceText.length;
    const targetSection = sections.find(section =>
        (section.kind === 'scenario' || section.kind === 'outline') &&
        targetOffset >= section.line.start &&
        targetOffset < section.end
    );

    // Collect line ranges to walk in execution order:
    // 1) Preceding scenarios (only global $$ variables survive across scenarios)
    // 2) Feature-level Background (and enclosing Rule Background)
    // 3) Target scenario strictly before targetLineNumber
    const scanRanges: Array<{ from: number; toExclusive: number; resetLocals?: 'empty' | 'live'; outline?: { lineNumber: number; text: string } }> = [];
    const sectionEndLine = (section: typeof sections[number]) => lines.find(line => line.start >= section.end)?.number ?? rawLines.length;
    if (targetSection) {
        const firstRule = sections.find(section => section.kind === 'rule');
        for (const scenario of sections.filter(section => (section.kind === 'scenario' || section.kind === 'outline') && section.line.number <= targetSection.line.number)) {
            const preceding = scenario !== targetSection;
            const enclosingRule = sections.filter(section => section.kind === 'rule' && section.line.number < scenario.line.number).at(-1);
            const backgrounds = sections.filter(section => section.kind === 'background' && section.line.number < scenario.line.number &&
                (!firstRule || section.line.number < firstRule.line.number || !!enclosingRule && section.line.number > enclosingRule.line.number));
            const outline = scenario.kind === 'outline' ? { lineNumber: scenario.line.number + 1, text: scenario.line.text.trim() } : undefined;
            const ranges = backgrounds.concat(scenario);
            for (const [index, section] of ranges.entries()) {
                const examples = sections.find(example => example.kind === 'examples' && example.line.number > section.line.number && example.line.number < sectionEndLine(section));
                scanRanges.push({ from: section.line.number + 1,
                    toExclusive: Math.min(examples?.line.number ?? sectionEndLine(section), preceding ? rawLines.length : targetIndex),
                    ...(index === 0 ? { resetLocals: preceding ? 'empty' : 'live' } : {}), outline });
            }
        }
    } else {
        // A standalone fragment or Background can also be inspected on its own.
        const background = sections.find(section => section.kind === 'background' && targetOffset >= section.line.start && targetOffset < section.end);
        scanRanges.push({ from: background ? background.line.number + 1 : 0, toExclusive: targetIndex });
    }

    const deterministic = new Map<string, Omit<ContextRestoreItem, 'category' | 'currentValue'>>();
    const uncertain = new Map<string, Omit<ContextRestoreItem, 'category' | 'currentValue'>>();
    const skipped = new Map<string, ContextRestoreSkipped>();
    let evaluatedConditions = 0;
    let uncertainConditions = 0;

    for (const range of scanRanges) {
        if (range.resetLocals) {
            // Evaluate local assignments in earlier scenarios too: their values can feed a global
            // assignment, but only the resulting global context survives the scenario boundary.
            for (const map of [virtualEnv, deterministic, uncertain, skipped]) {
                for (const key of map.keys()) { if (key.startsWith('local:')) { map.delete(key); } }
            }
            if (range.resetLocals === 'live') {
                for (const [key, variable] of runtimeMap) {
                    if (variable.scope === 'local') { virtualEnv.set(key, { value: variable.representation, known: true }); }
                }
            }
        }
        const frames: ControlFrame[] = [];
        for (let index = range.from; index < range.toExclusive; index++) {
            const text = rawLines[index];
            const info = scanned[index];
            if (!text.trim() || info.kind !== 'code' || /^\s*(?:@|#\[autodoc\.)/iu.test(text)) { continue; }
            const width = indentWidth(text);
            const block = info.block;

            // Unwind indentation-scoped frames that have ended before this line.
            if (block?.phase === 'branch') {
                while (frames.length && frames.at(-1)!.width > width) { frames.pop(); }
            } else {
                while (frames.length && frames.at(-1)!.width >= width) { frames.pop(); }
            }

            const parentInactive = frames.some(frame => frame.state === 'inactive');
            const parentUncertain = frames.some(frame => frame.state === 'uncertain') || !!range.outline;

            if (block) {
                if (block.phase === 'open' && block.family === 'if') {
                    if (parentInactive) {
                        frames.push({ width, kind: 'if', state: 'inactive', anyTaken: false, anyUncertain: false, conditionLine: index + 1, conditionText: text.trim() });
                    } else if (parentUncertain) {
                        uncertainConditions++;
                        frames.push({ width, kind: 'if', state: 'uncertain', anyTaken: false, anyUncertain: true, conditionLine: index + 1, conditionText: text.trim() });
                    } else {
                        const verdict = evaluatePureVanessaCondition(text, virtualEnv);
                        if (verdict === undefined) { uncertainConditions++; } else { evaluatedConditions++; }
                        frames.push({
                            width,
                            kind: 'if',
                            state: verdict === true ? 'active' : verdict === false ? 'inactive' : 'uncertain',
                            anyTaken: verdict === true,
                            anyUncertain: verdict === undefined,
                            conditionLine: index + 1,
                            conditionText: text.trim()
                        });
                    }
                    continue;
                }
                if (block.phase === 'branch' && block.family === 'if') {
                    const current = frames.at(-1);
                    if (current?.kind === 'if' && current.width === width) {
                        const outerInactive = frames.slice(0, -1).some(frame => frame.state === 'inactive');
                        const outerUncertain = frames.slice(0, -1).some(frame => frame.state === 'uncertain');
                        current.conditionLine = index + 1;
                        current.conditionText = text.trim();
                        if (outerInactive || current.anyTaken) {
                            current.state = 'inactive';
                        } else if (block.terminalBranch) {
                            current.state = outerUncertain || current.anyUncertain ? 'uncertain' : 'active';
                            if (current.state === 'active') { current.anyTaken = true; }
                        } else if (outerUncertain) {
                            uncertainConditions++;
                            current.state = 'uncertain';
                            current.anyUncertain = true;
                        } else {
                            const verdict = evaluatePureVanessaCondition(text, virtualEnv);
                            if (verdict === undefined) { uncertainConditions++; } else { evaluatedConditions++; }
                            if (verdict === false) {
                                current.state = 'inactive';
                            } else if (verdict === true && !current.anyUncertain) {
                                current.state = 'active';
                                current.anyTaken = true;
                            } else {
                                current.state = 'uncertain';
                                current.anyUncertain = true;
                            }
                        }
                    }
                    continue;
                }
                if (block.phase === 'open' && (block.family === 'try' || block.family === 'loop')) {
                    uncertainConditions++;
                    frames.push({
                        width,
                        kind: block.family,
                        state: parentInactive ? 'inactive' : 'uncertain',
                        anyTaken: false,
                        anyUncertain: true,
                        conditionLine: index + 1,
                        conditionText: text.trim()
                    });
                    continue;
                }
                if (block.phase === 'branch' && block.family === 'try') {
                    const current = frames.at(-1);
                    if (current?.kind === 'try' && current.width === width) {
                        current.conditionLine = index + 1;
                        current.conditionText = text.trim();
                        current.state = frames.slice(0, -1).some(frame => frame.state === 'inactive') ? 'inactive' : 'uncertain';
                    }
                    continue;
                }
            }

            if (LOOP_STEP.test(text)) {
                uncertainConditions++;
                frames.push({
                    width,
                    kind: 'loop',
                    state: parentInactive ? 'inactive' : 'uncertain',
                    anyTaken: false,
                    anyUncertain: true,
                    conditionLine: index + 1,
                    conditionText: text.trim()
                });
                continue;
            }

            if (parentInactive) { continue; }
            if (/^\s*\*/u.test(text)) { continue; }

            const assignment = parseAssignmentStep(text);
            if (!assignment) { continue; }
            const key = varKey(assignment.scope, assignment.name);
            const uncertainFrame = frames.find(frame => frame.state === 'uncertain');
            const conditionContext = uncertainFrame ? { lineNumber: uncertainFrame.conditionLine, text: uncertainFrame.conditionText } : range.outline;

            const forgetAssignment = () => {
                virtualEnv.set(key, { known: false });
                deterministic.delete(key);
                if (!conditionContext) {
                    for (const uncertainKey of uncertain.keys()) {
                        if (uncertainKey.startsWith(`${key}:`)) { uncertain.delete(uncertainKey); }
                    }
                }
            };

            if (assignment.kind === 'skipped') {
                forgetAssignment();
                skipped.set(`${key}:${index + 1}`, {
                    name: assignment.name,
                    scope: assignment.scope,
                    lineNumber: index + 1,
                    stepText: text.trim(),
                    reason: assignment.reason
                });
                continue;
            }

            let resolvedValue: string;
            let applyMode: 'variable' | 'step' = 'variable';
            let typedValue: number | boolean | undefined;
            let knownValue = true;
            if (assignment.kind === 'pureCopy') {
                const src = lookupVirtual(virtualEnv, assignment.sourceName, assignment.sourceScope);
                if (src?.known && src.value !== undefined) {
                    resolvedValue = src.value;
                } else {
                    forgetAssignment();
                    skipped.set(`${key}:${index + 1}`, {
                        name: assignment.name,
                        scope: assignment.scope,
                        lineNumber: index + 1,
                        stepText: text.trim(),
                        reason: 'unresolved'
                    });
                    continue;
                }
            } else {
                const substituted = substituteVariables(assignment.rawValue, virtualEnv);
                const hasVanessaExpr = /[{}]/u.test(assignment.rawValue);
                // Only a self-contained arithmetic expression can safely be replayed after
                // collapsing repeated writes into the final values. Other expressions and
                // unresolved references may depend on a skipped step or arbitrary 1C code.
                const arithmetic = (value: string) => /^[\d+*/().\s-]+$/u.test(value) && /\d/u.test(value);
                const scalarExpression = (value: string) => arithmetic(value) || /^(?:True|False|Истина|Ложь)$/iu.test(value);
                const isStandaloneArithmetic = /^\{[\d+*/().\s-]+\}$/u.test(assignment.rawValue) && /\d/u.test(assignment.rawValue);
                const isStandaloneExpression = isStandaloneArithmetic || assignment.expression && scalarExpression(assignment.rawValue);
                const dependentExpression = assignment.expression && !isStandaloneExpression && scalarExpression(substituted.text);
                const stringExpression = assignment.expression ? /^"((?:[^"]|"")*)"$/u.exec(substituted.text) : undefined;
                const scriptExpression = assignment.expression && !stringExpression && /[\p{L}_][\p{L}\p{N}_]*\s*\(|(?:^|\s)[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)+(?:$|\s|[+*/=<>-])/u.test(substituted.text);
                const unresolvedParameter = !!range.outline && /<[^<>]+>/u.test(assignment.rawValue) ||
                    !targetSection && /\[[^\[\]]+\]/u.test(assignment.rawValue);
                if (!substituted.resolved || unresolvedParameter || dependentExpression || scriptExpression || hasVanessaExpr && !isStandaloneArithmetic) {
                    forgetAssignment();
                    skipped.set(`${key}:${index + 1}`, { name: assignment.name, scope: assignment.scope, lineNumber: index + 1,
                        stepText: text.trim(), reason: scriptExpression || hasVanessaExpr && !isStandaloneArithmetic ? 'script' : 'unresolved' });
                    continue;
                }
                if (isStandaloneExpression) {
                    resolvedValue = assignment.rawValue;
                    const raw = resolvedValue.trim();
                    const canonicalNumber = /^-?\d+(?:\.\d+)?$/u.test(raw) && String(Number(raw)) === raw;
                    const scalar = canonicalNumber ? Number(raw) : /^(?:True|Истина)$/iu.test(raw) ? true : /^(?:False|Ложь)$/iu.test(raw) ? false : undefined;
                    if (scalar !== undefined && supportsVanessaVariableValue(scalar, input.variableValueTypes)) {
                        typedValue = scalar;
                    } else if (input.canExecuteAssignmentStep === false) {
                        forgetAssignment();
                        skipped.set(`${key}:${index + 1}`, { name: assignment.name, scope: assignment.scope, lineNumber: index + 1,
                            stepText: text.trim(), reason: 'unsupported' });
                        continue;
                    } else { applyMode = 'step'; }
                    // An integer literal has a predictable representation; the actual value of
                    // other expressions is available only after Vanessa executes the step.
                    knownValue = /^-?\d+$/u.test(resolvedValue) && String(Number(resolvedValue)) === resolvedValue && Number.isSafeInteger(Number(resolvedValue));
                } else {
                    resolvedValue = stringExpression ? stringExpression[1].replace(/""/gu, '"') : substituted.text;
                }
            }

            if (conditionContext) {
                forgetAssignment();
                uncertain.set(`${key}:${index + 1}`, {
                    id: `uncertain:${key}:${index + 1}`,
                    scope: assignment.scope,
                    name: assignment.name,
                    value: resolvedValue,
                    lineNumber: index + 1,
                    stepText: text.trim(),
                    applyMode,
                    ...(typedValue !== undefined ? { typedValue } : {}),
                    ...(applyMode === 'step' && knownValue ? { expectedNativeValue: resolvedValue } : {}),
                    conditionContext
                });
            } else {
                if (knownValue) {
                    virtualEnv.set(key, { value: resolvedValue, known: true });
                } else {
                    virtualEnv.set(key, { known: false });
                }
                for (const uncertainKey of [...uncertain.keys()]) {
                    if (uncertainKey.startsWith(`${key}:`)) { uncertain.delete(uncertainKey); }
                }
                deterministic.set(key, {
                    id: `det:${key}`,
                    scope: assignment.scope,
                    name: assignment.name,
                    value: resolvedValue,
                    lineNumber: index + 1,
                    stepText: text.trim(),
                    applyMode,
                    ...(typedValue !== undefined ? { typedValue } : {}),
                    ...(applyMode === 'step' && knownValue ? { expectedNativeValue: resolvedValue } : {})
                });
            }
        }
    }

    const items: ContextRestoreItem[] = [];
    for (const entry of deterministic.values()) {
        const live = runtimeMap.get(varKey(entry.scope, entry.name));
        const category: ContextRestoreItem['category'] = !live ? 'create'
            : entry.applyMode === 'variable' && entry.typedValue === undefined && live.representation === entry.value ? 'unchanged'
                : 'overwrite';
        items.push(Object.freeze({
            ...entry,
            ...(live ? { currentValue: live.representation } : {}),
            category
        }));
    }
    for (const entry of uncertain.values()) {
        const live = runtimeMap.get(varKey(entry.scope, entry.name));
        items.push(Object.freeze({
            ...entry,
            ...(live ? { currentValue: live.representation } : {}),
            category: 'uncertain'
        }));
    }

    items.sort((a, b) => a.lineNumber - b.lineNumber || a.name.localeCompare(b.name));
    const skippedList = [...skipped.values()].sort((a, b) => a.lineNumber - b.lineNumber);

    return Object.freeze({
        filePath: input.filePath,
        targetLineNumber: input.targetLineNumber,
        items: Object.freeze(items),
        skipped: Object.freeze(skippedList),
        evaluatedConditions,
        uncertainConditions
    });
}
