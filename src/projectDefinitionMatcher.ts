import {
    normalizeProjectDefinitionTemplate,
    type ProjectDefinition,
    type ProjectDefinitionMatch,
    type ProjectDefinitionParameter,
    type ProjectDefinitionResolution,
    type ProjectDefinitionView
} from './projectDefinition';

const GHERKIN_PREFIX = /^(?:\s*)(?:\*\s*)?(?:К\s+тому\s+же|Допустим|Given|When|Then|And|But|Если|Когда|Тогда|Затем|Пусть|То|Но|И|If|Дано|А|Также|Иначе)\s+/iu;
const BRACKET_PARAMETER_NAME = /^[A-Za-zА-Яа-яЁё0-9_-]+$/u;
const UNQUOTED_NUMERIC_LITERAL = /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/u;

interface NormalizedText {
    readonly value: string;
    readonly starts: readonly number[];
    readonly ends: readonly number[];
}

interface CompiledPlaceholder {
    readonly parameter: ProjectDefinitionParameter;
    readonly quote: string | null;
}

export interface CompiledProjectDefinitionMatcher {
    readonly definitionId: string;
    match(invocation: string): ProjectDefinitionMatch | null;
}

interface PreparedProjectInvocation {
    readonly source: string;
    readonly bodyRange: { readonly start: number; readonly end: number };
    readonly normalized: NormalizedText;
    readonly folded: string;
}

interface InternalCompiledProjectDefinitionMatcher extends CompiledProjectDefinitionMatcher {
    matchPrepared(invocation: PreparedProjectInvocation): ProjectDefinitionMatch | null;
    readonly docStringAlias?: string;
    readonly definition: ProjectDefinition;
}

const compiledViews = new WeakMap<ProjectDefinitionView, readonly InternalCompiledProjectDefinitionMatcher[]>();

function stripGherkinPrefix(value: string, stripCompilerLoop = false): { start: number; end: number } {
    const loopPrefix = stripCompilerLoop ? /^\s*(?:Do|Цикл)\s+/iu.exec(value) : null;
    let start = loopPrefix?.[0].length ?? 0;
    const prefix = GHERKIN_PREFIX.exec(value.slice(start));
    start += prefix?.[0].length ?? 0;
    while (start < value.length && /\s/u.test(value[start])) {
        start += 1;
    }

    let end = value.length;
    while (end > start && /\s/u.test(value[end - 1])) {
        end -= 1;
    }
    return { start, end };
}

function normalizeWithOffsets(value: string, start: number, end: number): NormalizedText {
    let normalized = '';
    const starts: number[] = [];
    const ends: number[] = [];
    let index = start;

    while (index < end) {
        if (/\s/u.test(value[index])) {
            const whitespaceStart = index;
            while (index < end && /\s/u.test(value[index])) {
                index += 1;
            }
            if (normalized && index < end) {
                normalized += ' ';
                starts.push(whitespaceStart);
                ends.push(index);
            }
            continue;
        }

        normalized += value[index];
        starts.push(index);
        ends.push(index + 1);
        index += 1;
    }

    return { value: normalized, starts, ends };
}

function fold(value: string): string {
    // Offsets into the folded string also index the original text. Full lowercase
    // expands U+0130 to "i" plus a combining dot, shifting every following token.
    return value.replace(/İ/gu, 'i').toLocaleLowerCase('en');
}

function prepareProjectInvocation(invocation: string): PreparedProjectInvocation {
    const bodyRange = stripGherkinPrefix(invocation, true);
    const normalized = normalizeWithOffsets(invocation, bodyRange.start, bodyRange.end);
    return {
        source: invocation,
        bodyRange,
        normalized,
        folded: fold(normalized.value)
    };
}

export function projectInvocationBody(invocation: string): string {
    const { start, end } = stripGherkinPrefix(invocation, true);
    return invocation.slice(start, end);
}

function findQuotedToken(value: string, from: number): { start: number; end: number; quote: string } | null {
    for (let index = from; index < value.length; index++) {
        const quote = value[index];
        if (quote !== '"' && quote !== "'") {
            continue;
        }
        for (let end = index + 1; end < value.length; end++) {
            if (value[end] === quote) {
                return { start: index, end: end + 1, quote };
            }
        }
        return null;
    }
    return null;
}

function findOutlineToken(
    value: string,
    parameter: ProjectDefinitionParameter,
    from: number
): { start: number; end: number; quote: null } | null {
    const expected = `<${parameter.name}>`;
    const exact = fold(value).indexOf(fold(expected), from);
    if (exact >= 0) {
        return { start: exact, end: exact + expected.length, quote: null };
    }

    const start = value.indexOf('<', from);
    const end = start >= 0 ? value.indexOf('>', start + 1) : -1;
    return start >= 0 && end >= 0
        ? { start, end: end + 1, quote: null }
        : null;
}

function isEscaped(value: string, index: number): boolean {
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor--) {
        backslashes++;
    }
    return backslashes % 2 === 1;
}

function findClosingQuote(value: string, quote: string, from: number): number {
    for (let index = from; index < value.length; index++) {
        if (value[index] === quote && !isEscaped(value, index)) {
            return index;
        }
    }
    return -1;
}

function originalRange(
    normalized: NormalizedText,
    normalizedStart: number,
    normalizedEnd: number
): { start: number; end: number } {
    if (normalizedStart >= normalizedEnd) {
        const position = normalized.starts[normalizedStart]
            ?? normalized.ends[normalizedStart - 1]
            ?? 0;
        return { start: position, end: position };
    }
    return {
        start: normalized.starts[normalizedStart],
        end: normalized.ends[normalizedEnd - 1]
    };
}

function compileProjectDefinitionMatcherInternal(
    definition: ProjectDefinition
): InternalCompiledProjectDefinitionMatcher {
    const matchingTemplate = definition.kind === 'builtInStep'
        ? (definition.template.split(/\r\n|\r|\n/u, 1)[0] ?? definition.template)
        : definition.template;
    const templateRange = stripGherkinPrefix(matchingTemplate, definition.kind === 'builtInStep');
    const template = normalizeProjectDefinitionTemplate(
        matchingTemplate.slice(templateRange.start, templateRange.end)
    );
    // Nested-scenario parameters live on the following assignment lines, not inside
    // the scenario name matched on the current line.
    const orderedParameters = definition.kind === 'nestedScenario'
        ? []
        : Array.from(definition.parameters).sort((left, right) => left.index - right.index);
    const literals: string[] = [];
    const placeholders: CompiledPlaceholder[] = [];
    let cursor = 0;
    let valid = true;

    for (const parameter of orderedParameters) {
        const token = parameter.source === 'outline'
            ? findOutlineToken(template, parameter, cursor)
            : findQuotedToken(template, cursor);
        if (!token || token.start < cursor) {
            valid = false;
            break;
        }
        literals.push(template.slice(cursor, token.start));
        placeholders.push({ parameter, quote: token.quote });
        cursor = token.end;
    }
    literals.push(template.slice(cursor));
    const foldedLiterals = literals.map(fold);
    const docStringAlias = valid && definition.kind === 'builtInStep' && placeholders.length === 1 && placeholders[0].quote
        ? fold(normalizeProjectDefinitionTemplate(literals.join(''))) : undefined;

    const matchPrepared = (invocation: PreparedProjectInvocation): ProjectDefinitionMatch | null => {
        if (!valid) {
            return null;
        }

        const normalized = invocation.normalized;
        const normalizedFolded = invocation.folded;
        let position = 0;
        const argumentsFound: ProjectDefinitionMatch['arguments'][number][] = [];

        for (let index = 0; index < placeholders.length; index++) {
            const literal = foldedLiterals[index];
            if (!normalizedFolded.startsWith(literal, position)) {
                return null;
            }
            position += literal.length;

            const placeholder = placeholders[index];
            let argumentStart = position;
            let argumentEnd = position;
            let acceptsEmpty = false;
            if (placeholder.quote) {
                const quote = normalized.value[position];
                if (quote === '"' || quote === "'") {
                    acceptsEmpty = true;
                    argumentStart = position + 1;
                    const closingQuote = findClosingQuote(normalized.value, quote, argumentStart);
                    if (closingQuote < 0) {
                        return null;
                    }
                    argumentEnd = closingQuote;
                    position = closingQuote + 1;
                } else if (quote === '[') {
                    argumentStart = position + 1;
                    const closingBracket = normalized.value.indexOf(']', argumentStart);
                    if (closingBracket < 0) {
                        return null;
                    }
                    const parameterName = normalized.value.slice(argumentStart, closingBracket);
                    if (!BRACKET_PARAMETER_NAME.test(parameterName)) {
                        return null;
                    }
                    argumentEnd = closingBracket;
                    position = closingBracket + 1;
                } else {
                    const nextLiteral = foldedLiterals[index + 1];
                    argumentEnd = nextLiteral
                        ? normalizedFolded.indexOf(nextLiteral, position)
                        : normalized.value.length;
                    if (argumentEnd < position) {
                        return null;
                    }
                    const candidate = normalized.value.slice(position, argumentEnd);
                    if (!UNQUOTED_NUMERIC_LITERAL.test(candidate)) {
                        return null;
                    }
                    position = argumentEnd;
                }
            } else {
                const nextLiteral = foldedLiterals[index + 1];
                if (nextLiteral) {
                    argumentEnd = normalizedFolded.indexOf(nextLiteral, position);
                    if (argumentEnd < 0) {
                        return null;
                    }
                } else {
                    argumentEnd = normalized.value.length;
                }
                position = argumentEnd;
            }

            if (argumentEnd < argumentStart || (!acceptsEmpty && argumentEnd === argumentStart)) {
                return null;
            }
            const range = originalRange(normalized, argumentStart, argumentEnd);
            argumentsFound.push({
                parameter: placeholder.parameter,
                value: invocation.source.slice(range.start, range.end),
                start: range.start,
                end: range.end
            });
        }

        const finalLiteral = foldedLiterals[foldedLiterals.length - 1];
        if (!normalizedFolded.startsWith(finalLiteral, position)) {
            return null;
        }
        position += finalLiteral.length;
        if (position !== normalized.value.length) {
            return null;
        }

        const invocationRange = normalized.value.length > 0
            ? originalRange(normalized, 0, normalized.value.length)
            : { start: invocation.bodyRange.start, end: invocation.bodyRange.start };
        return {
            definition,
            invocationRange,
            arguments: Object.freeze(argumentsFound)
        };
    };

    return {
        definitionId: definition.id,
        match(invocation: string): ProjectDefinitionMatch | null {
            return matchPrepared(prepareProjectInvocation(invocation));
        },
        matchPrepared, docStringAlias, definition
    };
}

export function compileProjectDefinitionMatcher(
    definition: ProjectDefinition
): CompiledProjectDefinitionMatcher {
    return compileProjectDefinitionMatcherInternal(definition);
}

function compareMatches(left: ProjectDefinitionMatch, right: ProjectDefinitionMatch): number {
    return left.definition.kind.localeCompare(right.definition.kind)
        || left.definition.sourceLabel.localeCompare(right.definition.sourceLabel, undefined, { sensitivity: 'base' })
        || left.definition.id.localeCompare(right.definition.id);
}

export function resolveProjectInvocation(
    view: ProjectDefinitionView,
    invocation: string,
    hasDocString = false
): ProjectDefinitionResolution {
    let matchers = compiledViews.get(view);
    if (!matchers) {
        matchers = Object.freeze(view.all.map(compileProjectDefinitionMatcherInternal));
        compiledViews.set(view, matchers);
    }

    const preparedInvocation = prepareProjectInvocation(invocation);
    const matches: ProjectDefinitionMatch[] = [];
    for (const matcher of matchers) {
        const match = matcher.matchPrepared(preparedInvocation);
        if (match) {
            matches.push(match);
        }
    }
    if (!matches.length && hasDocString && preparedInvocation.folded) {
        for (const matcher of matchers) {
            if (matcher.docStringAlias === preparedInvocation.folded) {
                matches.push({ definition: matcher.definition, invocationRange: preparedInvocation.bodyRange, arguments: [] });
            }
        }
    }
    matches.sort(compareMatches);

    if (matches.length === 0) {
        return { kind: 'missing', invocation };
    }
    if (matches.length === 1) {
        return { kind: 'unique', match: matches[0] };
    }
    return { kind: 'ambiguous', matches: Object.freeze(matches) };
}
