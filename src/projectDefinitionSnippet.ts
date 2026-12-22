import type { ProjectDefinition } from './projectDefinition';
import { parseBlockKeyword } from './blockKeywordParser';
import { isMultilineScalarDefault } from './scenarioParameterUtils';

const STEP_TEMPLATE_PLACEHOLDER_REGEX = /%(\d+)\s+([^"'\r\n]+)/g;
const GHERKIN_KEYWORD_CAPTURE_REGEX = /^(?:\*\s*)?(and|but|then|when|given|if|и|тогда|когда|если|допустим|дано|к тому же|но)\s+/i;

export interface ProjectDefinitionSnippetData {
    readonly displayText: string;
    readonly snippetText: string;
    readonly hasPlaceholders: boolean;
}

export interface ProjectDefinitionInsertionOptions {
    readonly preferredText?: string;
    readonly typedKeyword?: string;
    readonly fallbackKeyword: string;
    readonly indentation?: string;
    readonly language: 'ru' | 'en';
    readonly documentFormat?: 'yaml' | 'feature';
    readonly parameterDefaults?: Readonly<Record<string, string>>;
}

function applyBaseIndentation(
    data: ProjectDefinitionSnippetData,
    indentation: string | undefined
): ProjectDefinitionSnippetData {
    if (!indentation) {
        return data;
    }
    const indent = (value: string): string =>
        `${indentation}${value.replace(/\n/gu, `\n${indentation}`)}`;
    return {
        displayText: indent(data.displayText),
        snippetText: indent(data.snippetText),
        hasPlaceholders: data.hasPlaceholders
    };
}

export function buildCallableDefinitionText(
    preferredText: string,
    typedKeyword: string,
    fallbackKeyword: string
): string {
    const normalizedText = preferredText.trim();
    const match = GHERKIN_KEYWORD_CAPTURE_REGEX.exec(normalizedText);
    const body = match ? normalizedText.slice(match[0].length) : normalizedText;
    const keyword = typedKeyword.trim() || match?.[1] || fallbackKeyword;
    return body ? `${keyword} ${body}` : keyword;
}

function escapeStepSnippetText(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/\$/g, '\\$')
        .replace(/\}/g, '\\}');
}

function buildStepTemplateSnippetData(stepText: string): ProjectDefinitionSnippetData {
    if (!stepText) {
        return {
            displayText: '',
            snippetText: '',
            hasPlaceholders: false
        };
    }

    let displayText = '';
    let snippetText = '';
    let lastIndex = 0;
    let hasPlaceholders = false;
    STEP_TEMPLATE_PLACEHOLDER_REGEX.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = STEP_TEMPLATE_PLACEHOLDER_REGEX.exec(stepText)) !== null) {
        const matchStart = match.index;
        const matchEnd = matchStart + match[0].length;
        const placeholderIndex = Number.parseInt(match[1], 10);
        if (!Number.isFinite(placeholderIndex) || placeholderIndex <= 0) {
            continue;
        }

        const staticText = stepText.slice(lastIndex, matchStart);
        displayText += staticText;
        snippetText += escapeStepSnippetText(staticText);
        snippetText += `\${${placeholderIndex}}`;
        hasPlaceholders = true;
        lastIndex = matchEnd;
    }

    const trailingText = stepText.slice(lastIndex);
    displayText += trailingText;
    snippetText += escapeStepSnippetText(trailingText);

    return {
        displayText,
        snippetText,
        hasPlaceholders
    };
}

function escapeSnippetPlaceholderDefault(value: string): string {
    return escapeStepSnippetText(value);
}

/** Match the already typed parts of a step against its snippet parameters. */
export function preserveTypedStepArguments(snippet: string, typedStep: string): string | undefined {
    const firstLine = snippet.split('\n')[0];
    const parameters = [...firstLine.matchAll(/(["'])\$\{\d+(?::(?:\\.|[^}\\])*)?\}\1|(?<!\\)\$\{\d+(?::(?:\\.|[^}\\])*)?\}/gu)];
    const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
    const unescape = (value: string) => value.replace(/\\([\\$}])/gu, '$1');
    const argumentPattern = /^(?:"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.|'')*'|\[[\p{L}\p{N}_-]+\]|[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?=\s|$))/u;
    let remaining = typedStep.replace(GHERKIN_KEYWORD_CAPTURE_REGEX, '');
    let result = '';
    let snippetEnd = 0;
    let filled = 0;
    for (const [index, parameter] of parameters.entries()) {
        const literal = snippet.slice(snippetEnd, parameter.index);
        let expected = unescape(literal);
        if (index === 0) { expected = expected.replace(GHERKIN_KEYWORD_CAPTURE_REGEX, ''); }
        if (normalize(expected).startsWith(normalize(remaining))) {
            return filled ? result + snippet.slice(snippetEnd) : undefined;
        }
        const prefix = expected.replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
        const match = new RegExp('^' + prefix, 'iu').exec(remaining);
        if (!match) { return undefined; }
        remaining = remaining.slice(match[0].length);
        const argument = argumentPattern.exec(remaining);
        if (!argument) { return undefined; }
        result += literal + escapeStepSnippetText(argument[0]);
        remaining = remaining.slice(argument[0].length);
        snippetEnd = parameter.index + parameter[0].length;
        filled++;
    }
    if (!filled || !normalize(unescape(firstLine.slice(snippetEnd))).startsWith(normalize(remaining))) { return undefined; }
    return result + snippet.slice(snippetEnd);
}

export function buildProjectDefinitionSnippetData(
    definition: ProjectDefinition,
    options: Pick<ProjectDefinitionInsertionOptions, 'preferredText'> = {}
): ProjectDefinitionSnippetData {
    const preferredText = options.preferredText ?? definition.template;
    const catalogSnippet = buildStepTemplateSnippetData(preferredText);
    if (catalogSnippet.hasPlaceholders || definition.parameters.length === 0) {
        return catalogSnippet;
    }

    const replacements: Array<{ start: number; end: number; index: number; name: string }> = [];
    let quoteSearchStart = 0;
    for (const parameter of [...definition.parameters].sort((left, right) => left.index - right.index)) {
        if (parameter.source === 'outline') {
            const marker = `<${parameter.name}>`;
            const start = preferredText.indexOf(marker);
            if (start >= 0) {
                replacements.push({
                    start,
                    end: start + marker.length,
                    index: parameter.index + 1,
                    name: parameter.name
                });
            }
            continue;
        }

        let opening = -1;
        let closing = -1;
        for (let index = quoteSearchStart; index < preferredText.length; index++) {
            const quote = preferredText[index];
            if (quote !== '"' && quote !== "'") {
                continue;
            }
            const end = preferredText.indexOf(quote, index + 1);
            if (end >= 0) {
                opening = index;
                closing = end;
                quoteSearchStart = end + 1;
            }
            break;
        }
        if (opening >= 0 && closing > opening) {
            replacements.push({
                start: opening + 1,
                end: closing,
                index: parameter.index + 1,
                name: parameter.name
            });
        }
    }

    if (replacements.length === 0) {
        return catalogSnippet;
    }
    replacements.sort((left, right) => left.start - right.start);
    let snippetText = '';
    let cursor = 0;
    for (const replacement of replacements) {
        snippetText += escapeStepSnippetText(preferredText.slice(cursor, replacement.start));
        snippetText += `\${${replacement.index}:${escapeSnippetPlaceholderDefault(replacement.name)}}`;
        cursor = replacement.end;
    }
    snippetText += escapeStepSnippetText(preferredText.slice(cursor));
    return {
        displayText: preferredText,
        snippetText,
        hasPlaceholders: true
    };
}

export function buildYamlLoopSnippet(
    data: ProjectDefinitionSnippetData,
    language: 'ru' | 'en'
): ProjectDefinitionSnippetData {
    if (parseBlockKeyword(data.snippetText) !== 'Do') {
        return data;
    }

    const explicitOpening = /^(do|цикл)(?:\s|$)/i.exec(
        data.snippetText.replace(GHERKIN_KEYWORD_CAPTURE_REGEX, '')
    );
    const loopLanguage = explicitOpening
        ? explicitOpening[1].toLowerCase() === 'do' ? 'en' : 'ru'
        : language;
    const opening = loopLanguage === 'ru' ? 'Цикл' : 'Do';
    const closing = loopLanguage === 'ru' ? 'КонецЦикла' : 'EndDo';
    const adaptOpening = (value: string): string => {
        const body = value.replace(GHERKIN_KEYWORD_CAPTURE_REGEX, '');
        return /^(?:do|цикл)(?:\s|$)/i.test(body) ? body : `${opening} ${body}`;
    };

    // The YAML compiler recognizes loop delimiters rather than Vanessa step wording.
    return {
        displayText: `${adaptOpening(data.displayText)}\n    \n${closing}`,
        snippetText: `${adaptOpening(data.snippetText)}\n    $0\n${closing}`,
        hasPlaceholders: true
    };
}

export function buildProjectDefinitionInsertion(
    definition: ProjectDefinition,
    options: ProjectDefinitionInsertionOptions
): ProjectDefinitionSnippetData {
    const preferredText = options.preferredText
        ?? definition.usageExample
        ?? definition.template;
    const callableText = buildCallableDefinitionText(
        preferredText,
        options.typedKeyword ?? '',
        options.fallbackKeyword
    );
    if (definition.kind !== 'nestedScenario') {
        const snippet = buildProjectDefinitionSnippetData(definition, { preferredText: callableText });
        return applyBaseIndentation(
            options.documentFormat === 'yaml' && definition.kind === 'builtInStep'
                ? buildYamlLoopSnippet(snippet, options.language)
                : snippet,
            options.indentation
        );
    }

    if (definition.parameters.length === 0) {
        return applyBaseIndentation(
            buildProjectDefinitionSnippetData(definition, { preferredText: callableText }),
            options.indentation
        );
    }

    const ordered = [...definition.parameters]
        .filter(parameter => !isMultilineScalarDefault(parameter.defaultValue, parameter.type))
        .sort((left, right) => left.index - right.index);
    const maxNameLength = ordered.reduce((maximum, parameter) =>
        Math.max(maximum, parameter.name.length), 0);
    let displayText = callableText;
    let snippetText = escapeStepSnippetText(callableText);
    ordered.forEach((parameter, index) => {
        const defaultValue = parameter.defaultValue
            ?? (isMultilineScalarDefault(options.parameterDefaults?.[parameter.name], parameter.type) ? `[${parameter.name}]` : undefined)
            ?? options.parameterDefaults?.[parameter.name]
            ?? `"${parameter.name}"`;
        const table = parameter.type === 'table';
        const prefix = `\n    ${parameter.name.padEnd(maxNameLength, ' ')} =${table ? '\n' : ' '}`;
        const renderedValue = table
            ? defaultValue.trimEnd().split(/\r\n|\r|\n/u).map(line => `        ${line}`).join('\n')
            : defaultValue;
        displayText += `${prefix}${renderedValue}`;
        snippetText += `${escapeStepSnippetText(prefix)}\${${index + 1}:${escapeSnippetPlaceholderDefault(renderedValue)}}`;
    });
    return applyBaseIndentation({
        displayText,
        snippetText,
        hasPlaceholders: ordered.length > 0
    }, options.indentation);
}
