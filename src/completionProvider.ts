import * as vscode from 'vscode';
import { getTranslator } from './localization';
import { parseScenarioParameterDefaults } from './scenarioParameterUtils';
import { findCompilerScenarioCall, getCompilerScenarioBody, parseCompilerParameterBinding, scanCompilerLines } from './scenarioCompilerSyntax';
import { ScenarioLanguage, getScenarioCallKeyword, getScenarioLanguageForDocument } from './gherkinLanguage';
import { getBlockClosingKeyword, parseBlockKeyword } from './blockKeywordParser';
import { normalizeMultilineStepInsertText } from './gherkinTableUtils';
import { loadLiveFormExplorerElement, loadLiveFormExplorerSnapshot } from './formExplorerLiveSnapshot';
import {
    FormExplorerElementInfo,
    FormExplorerSnapshot,
} from './formExplorerTypes';
import { PreparedStepStateCache } from './preparedStepStateCache';
import { isUserStepAvailable, type ProjectDefinition, type ProjectDefinitionView } from './projectDefinition';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';
import {
    buildCallableDefinitionText,
    buildProjectDefinitionInsertion,
    buildProjectDefinitionSnippetData,
    buildYamlLoopSnippet,
    preserveTypedStepArguments
} from './projectDefinitionSnippet';
import { conditionalBranchContext, getGherkinInsertionContext } from './gherkinInsertionContext';

const VARIABLE_REFERENCE_PREFIX_REGEX = /^[A-Za-zА-Яа-яЁё0-9_]*$/;
const SCENARIO_BRACKET_PARAMETER_PREFIX_REGEX = /(^|[^\\])\[([A-Za-zА-Яа-яЁё0-9_-]*)$/;
const SEMANTIC_STEP_PREFIX = '!';
const FORM_EXPLORER_INITIAL_SUGGEST_COMMAND = 'editor.action.triggerSuggest';
const FORM_EXPLORER_ADVANCE_ARGUMENT_COMMAND = 'kotTestToolkit.completion.advanceFormExplorerArgument';
const CONDITIONAL_BRANCHES = [
    { en: 'Else', ru: 'Иначе', preprocessor: '#Иначе', descriptionEn: 'Alternative branch of an If block.', descriptionRu: 'Альтернативная ветка блока Если.' },
    { en: 'ElseIf', ru: 'ИначеЕсли', preprocessor: '#ИначеЕсли', descriptionEn: 'Additional condition of an If block.', descriptionRu: 'Дополнительное условие блока Если.' }
] as const;
const CONTROL_FLOW_COMPLETIONS = [
    { en: 'Try', ru: 'Попытка', descriptionEn: 'Begin a block with exception handling.', descriptionRu: 'Начать блок с обработкой исключений.' },
    { en: 'Except', ru: 'Исключение', descriptionEn: 'Handle an exception from a Try block.', descriptionRu: 'Обработать исключение из блока Попытка.' },
    { en: 'EndIf', ru: 'КонецЕсли', yamlOnly: true, descriptionEn: 'Close an If block in YAML scenario text.', descriptionRu: 'Закрыть блок Если в тексте YAML-сценария.' },
    { en: 'EndTry', ru: 'КонецПопытки', yamlOnly: true, descriptionEn: 'Close a Try block in YAML scenario text.', descriptionRu: 'Закрыть блок Попытка в тексте YAML-сценария.' },
    { en: 'EndDo', ru: 'КонецЦикла', yamlOnly: true, descriptionEn: 'Close a loop in YAML scenario text.', descriptionRu: 'Закрыть цикл в тексте YAML-сценария.' }
] as const;
const GHERKIN_KEYWORD_PREFIX_REGEX = /^(?:\*\s*)?(?:and|but|then|when|given|if|и|тогда|когда|если|допустим|дано|к тому же|но)\s+/i;
const OPTIONAL_GHERKIN_PREFIX_FRAGMENT = String.raw`(?:(?:\*\s*)?(?:And|But|Then|When|Given|If|И|Тогда|Затем|То|Когда|Если|Допустим|Дано|Пусть|К тому же|Также|Но|А|Иначе)\s+)?`;
const VARIABLE_ASSIGNMENT_VERB_FRAGMENT = String.raw`(?:save|store|remember|read|create|determine|define|generate|wait|execute|put|retrieve|get|copy|запоминаю|сохраняю|читаю|создаю|определяю|генерирую|ожидаю|выполняю|вставляю|получаю|копирую)`;
const OPTIONAL_TRAILING_ANNOTATION_FRAGMENT = String.raw`(?:\s+\([^)]*\))?\s*$`;
const SEMANTIC_SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
    ['нажать', 'нажатие', 'нажатия', 'нажат', 'кликнуть', 'клик', 'щелкнуть', 'щелчок', 'click', 'clicking', 'press', 'pressing', 'tap'],
    ['кнопка', 'button'],
    ['окно', 'форма', 'window', 'form'],
    ['поле', 'реквизит', 'атрибут', 'field', 'attribute'],
    ['ввести', 'ввод', 'input', 'enter', 'type'],
    ['проверить', 'проверка', 'check', 'verify', 'assert'],
    ['открыть', 'открывается', 'open', 'opened'],
    ['закрыть', 'закрывается', 'close', 'closed'],
    ['выбрать', 'выбор', 'select', 'choose', 'pick'],
    ['таблица', 'список', 'table', 'list', 'grid'],
    ['команда', 'действие', 'command', 'action'],
    ['перейти', 'открыть', 'go', 'move', 'navigate'],
    ['сохранить', 'запомнить', 'save', 'store', 'remember'],
    ['значение', 'параметр', 'value', 'parameter', 'argument']
];
const SAVE_VARIABLE_STEP_REGEX_EN_VALUE_TO = new RegExp(String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}I\s+save\s+(.+?)\s+value\s+to\s+(?:"([^"]+)"|'([^']+)')\s+variable(?:\s+globally)?\s*$`, 'i');
const SAVE_VARIABLE_STEP_REGEX_RU_VALUE_TO = new RegExp(String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}Я\s+запоминаю\s+в\s+переменную\s+(?:"([^"]+)"|'([^']+)')\s+значение\s+(.+?)\s*$`, 'i');
const EXECUTE_AND_PUT_TO_VARIABLE_REGEX = new RegExp(String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}(?:I\s+execute\s+code\s+and\s+put\s+to\s+varible|Я\s+выполняю\s+код\s+и\s+вставляю\s+в\s+переменную)\s+(?:"([^"]+)"|'([^']+)')\s+(?:"([^"]+)"|'([^']+)')\s*$`, 'i');
const VARIABLE_ASSIGNMENT_TO_THE_VARIABLE_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}.*\b${VARIABLE_ASSIGNMENT_VERB_FRAGMENT}\s+(.+?)\s+(?:to|into|in)\s+the\s+variable\s+(?:"([^"]+)"|'([^']+)')(?:\s+UI\s+Automation)?${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_TO_VARIABLE_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}.*\b${VARIABLE_ASSIGNMENT_VERB_FRAGMENT}\s+(.+?)\s*(?:to|in)\s+(?:the\s+)?(?:"([^"]+)"|'([^']+)')\s+variable(?:\s+globally)?${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_FIND_OR_CREATE_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}(?:I\s+find\s+or\s+create|И\s+я\s+нахожу\s+или\s+создаю)\s+(.+?)\s+(?:named|с\s+именем)\s+(?:"([^"]+)"|'([^']+)')(?:\s+.+?)?${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_COPY_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}(?:I\s+copy\s+the\s+variable|И\s+я\s+копирую\s+переменную)\s+(?:"([^"]+)"|'([^']+)')\s+(?:to|в)\s+(?:"([^"]+)"|'([^']+)')${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_AS_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}.*\b${VARIABLE_ASSIGNMENT_VERB_FRAGMENT}\s+(.+?)\s+(?:as|как)\s+(?:"([^"]+)"|'([^']+)')(?:\s+variable(?:\s+of\s+[^()]*)?)?(?:\s+(?:globally|глобально))?${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_INTO_RU_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}.*\b${VARIABLE_ASSIGNMENT_VERB_FRAGMENT}\s+(.+?)\s+в\s+переменную\s+(?:"([^"]+)"|'([^']+)')(?:\s+глобально)?(?:\s+UI\s+Automation)?${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);
const VARIABLE_ASSIGNMENT_IN_SHORT_RU_REGEX = new RegExp(
    String.raw`^\s*${OPTIONAL_GHERKIN_PREFIX_FRAGMENT}.*\b${VARIABLE_ASSIGNMENT_VERB_FRAGMENT}\s+(.+?)\s+в\s+(?:"([^"]+)"|'([^']+)')${OPTIONAL_TRAILING_ANNOTATION_FRAGMENT}`,
    'i'
);

export type VariableCompletionMode = 'all' | 'globalOnly';
export type VariableCompletionSource = 'saved' | 'global';

export interface VariableReferenceContext {
    startCharacter: number;
    typedPrefix: string;
    mode: VariableCompletionMode;
}

export interface ScenarioBracketParameterContext {
    startCharacter: number;
    typedPrefix: string;
}

interface QuotedTextReferenceContext {
    value: string;
    beforeQuote: string;
    afterQuote: string;
    argumentIndex: number;
}

interface QuotedTextCompletionContext {
    startCharacter: number;
    endCharacter: number;
    typedPrefix: string;
    quoteCharacter: '"' | "'";
    argumentIndex: number;
    quotedValuesBefore: string[];
    quotedValuesAfter: string[];
    otherQuotedReferences: QuotedTextReferenceContext[];
    linePrefixBeforeQuote: string;
}

interface FormExplorerElementCompletionCandidate {
    path: string;
    name: string;
    title: string;
    kind: string;
    valuePreview: string;
    valueKnown: boolean;
    boundAttributePath: string;
}

interface FormExplorerTableCompletionCandidate {
    path: string;
    name: string;
    title: string;
    columns: string[];
    rows: string[][];
}

export interface SavedVariableDefinition {
    name: string;
    value: string;
    source: VariableCompletionSource;
    runtime?: boolean;
}

export interface VariableReferenceToken {
    name: string;
    source: VariableCompletionSource;
    startCharacter: number;
    endCharacter: number;
}

interface SavedVariableStepPattern {
    regex: RegExp;
    createDefinition: (match: RegExpMatchArray, source: VariableCompletionSource) => SavedVariableDefinition | null;
}

export function parseVariableReferenceContext(linePrefix: string): VariableReferenceContext | null {
    const match = linePrefix.match(/(\${1,2})([A-Za-zА-Яа-яЁё0-9_]*)$/);
    if (!match) {
        return null;
    }

    const prefixWithDollars = match[0];
    const dollarPrefix = match[1];
    const typedPrefix = match[2];
    const startCharacter = linePrefix.length - prefixWithDollars.length;

    if (startCharacter > 0 && linePrefix[startCharacter - 1] === '$') {
        return null;
    }

    if (!VARIABLE_REFERENCE_PREFIX_REGEX.test(typedPrefix)) {
        return null;
    }

    return {
        startCharacter,
        typedPrefix,
        mode: dollarPrefix === '$$' ? 'globalOnly' : 'all'
    };
}

export function parseScenarioBracketParameterContext(linePrefix: string): ScenarioBracketParameterContext | null {
    const match = linePrefix.match(SCENARIO_BRACKET_PARAMETER_PREFIX_REGEX);
    if (!match) {
        return null;
    }

    const typedPrefix = match[2] || '';
    const startCharacter = linePrefix.length - typedPrefix.length - 1;
    if (startCharacter < 0 || linePrefix[startCharacter] !== '[') {
        return null;
    }

    return {
        startCharacter,
        typedPrefix
    };
}

function parseQuotedTextCompletionContext(
    lineText: string,
    character: number
): QuotedTextCompletionContext | null {
    const safeCharacter = Math.max(0, Math.min(character, lineText.length));
    const quotedSegments: Array<{
        startCharacter: number;
        endCharacter: number;
        quoteCharacter: '"' | "'";
        value: string;
        beforeQuote: string;
        afterQuote: string;
    }> = [];

    let activeQuote: '"' | "'" | null = null;
    let activeQuoteStart = -1;
    for (let index = 0; index < lineText.length; index++) {
        const symbol = lineText[index];
        if (symbol !== '"' && symbol !== '\'') {
            continue;
        }

        if (!activeQuote) {
            activeQuote = symbol;
            activeQuoteStart = index;
            continue;
        }

        if (symbol !== activeQuote || activeQuoteStart < 0) {
            continue;
        }

        quotedSegments.push({
            startCharacter: activeQuoteStart,
            endCharacter: index,
            quoteCharacter: activeQuote,
            value: lineText.slice(activeQuoteStart + 1, index),
            beforeQuote: lineText.slice(0, activeQuoteStart),
            afterQuote: lineText.slice(index + 1)
        });
        activeQuote = null;
        activeQuoteStart = -1;
    }

    if (activeQuote && activeQuoteStart >= 0) {
        quotedSegments.push({
            startCharacter: activeQuoteStart,
            endCharacter: lineText.length,
            quoteCharacter: activeQuote,
            value: lineText.slice(activeQuoteStart + 1),
            beforeQuote: lineText.slice(0, activeQuoteStart),
            afterQuote: ''
        });
    }

    const activeSegmentIndex = quotedSegments.findIndex(segment =>
        safeCharacter >= segment.startCharacter + 1 && safeCharacter <= segment.endCharacter
    );
    if (activeSegmentIndex < 0) {
        return null;
    }

    const activeSegment = quotedSegments[activeSegmentIndex];
    const typedPrefixEndCharacter = Math.min(safeCharacter, activeSegment.endCharacter);
    const quotedValuesBefore = quotedSegments
        .slice(0, activeSegmentIndex)
        .map(segment => segment.value);
    const quotedValuesAfter = quotedSegments
        .slice(activeSegmentIndex + 1)
        .map(segment => segment.value);
    const otherQuotedReferences = quotedSegments
        .map((segment, index) => ({
            value: segment.value,
            beforeQuote: segment.beforeQuote,
            afterQuote: segment.afterQuote,
            argumentIndex: index
        }))
        .filter(reference => reference.argumentIndex !== activeSegmentIndex);

    return {
        startCharacter: activeSegment.startCharacter + 1,
        endCharacter: activeSegment.endCharacter,
        typedPrefix: lineText.slice(activeSegment.startCharacter + 1, typedPrefixEndCharacter),
        quoteCharacter: activeSegment.quoteCharacter,
        argumentIndex: activeSegmentIndex,
        quotedValuesBefore,
        quotedValuesAfter,
        otherQuotedReferences,
        linePrefixBeforeQuote: activeSegment.beforeQuote
    };
}

export function buildVariableReferenceText(
    variableName: string,
    source: VariableCompletionSource
): string {
    return source === 'global'
        ? `$$${variableName}$$`
        : `$${variableName}$`;
}

export function findVariableReferenceAtPosition(
    lineText: string,
    character: number
): VariableReferenceToken | null {
    const variableRegex = /\$\$([A-Za-zА-Яа-яЁё0-9_]+)\$\$|\$([A-Za-zА-Яа-яЁё0-9_]+)\$/g;
    let match: RegExpExecArray | null;

    while ((match = variableRegex.exec(lineText)) !== null) {
        const fullMatch = match[0];
        const isGlobal = fullMatch.startsWith('$$');
        const variableName = match[1] || match[2];
        if (!variableName) {
            continue;
        }

        const startCharacter = match.index;
        const endCharacter = startCharacter + fullMatch.length;
        if (character < startCharacter || character > endCharacter) {
            continue;
        }

        return {
            name: variableName,
            source: isGlobal ? 'global' : 'saved',
            startCharacter,
            endCharacter
        };
    }

    return null;
}

function getFirstTrimmedMatch(match: RegExpMatchArray, indices: number[]): string {
    for (const index of indices) {
        const value = match[index];
        if (typeof value === 'string' && value.trim().length > 0) {
            return value.trim();
        }
    }
    return '';
}

function inferSavedVariableSourceFromLine(lineText: string): VariableCompletionSource {
    return /\b(?:globally|глобально)\b/i.test(lineText) ? 'global' : 'saved';
}

function createSavedVariableDefinition(
    variableName: string,
    value: string,
    source: VariableCompletionSource
): SavedVariableDefinition | null {
    const normalizedName = variableName.trim();
    if (!normalizedName) {
        return null;
    }

    return {
        name: normalizedName,
        value: value.trim(),
        source
    };
}

const SAVED_VARIABLE_STEP_PATTERNS: SavedVariableStepPattern[] = [
    {
        regex: SAVE_VARIABLE_STEP_REGEX_EN_VALUE_TO,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: SAVE_VARIABLE_STEP_REGEX_RU_VALUE_TO,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [1, 2]),
            getFirstTrimmedMatch(match, [3]),
            source
        )
    },
    {
        regex: EXECUTE_AND_PUT_TO_VARIABLE_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [3, 4]),
            getFirstTrimmedMatch(match, [1, 2]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_FIND_OR_CREATE_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_COPY_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [3, 4]),
            getFirstTrimmedMatch(match, [1, 2]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_TO_THE_VARIABLE_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_TO_VARIABLE_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_AS_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_INTO_RU_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    },
    {
        regex: VARIABLE_ASSIGNMENT_IN_SHORT_RU_REGEX,
        createDefinition: (match, source) => createSavedVariableDefinition(
            getFirstTrimmedMatch(match, [2, 3]),
            getFirstTrimmedMatch(match, [1]),
            source
        )
    }
];

export function extractSavedVariableFromStepLine(lineText: string): SavedVariableDefinition | null {
    const source = inferSavedVariableSourceFromLine(lineText);

    for (const pattern of SAVED_VARIABLE_STEP_PATTERNS) {
        const match = lineText.match(pattern.regex);
        if (!match) {
            continue;
        }

        const definition = pattern.createDefinition(match, source);
        if (definition) {
            return definition;
        }
    }

    return null;
}

export function buildVariableValuePreview(value: string, maxLength: number = 60): string {
    if (!value) {
        return '…';
    }
    const singleLine = value.replace(/\s+/g, ' ').trim();
    if (singleLine.length <= maxLength) {
        return singleLine;
    }
    return `${singleLine.slice(0, maxLength - 1)}…`;
}

export function formatVariableValueForDisplay(
    value: string,
    source: VariableCompletionSource
): string {
    if (source !== 'global') {
        return value;
    }

    const trimmed = value.trim();
    if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) {
        return value;
    }

    const isAlreadyQuoted =
        (trimmed.startsWith('\'') && trimmed.endsWith('\'')) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"'));
    if (isAlreadyQuoted) {
        return value;
    }

    if (!value.includes('\'')) {
        return `'${value}'`;
    }

    if (!value.includes('"')) {
        return `"${value}"`;
    }

    return `'${value.replace(/'/g, '\'\'')}'`;
}

function normalizeSemanticSynonymToken(value: string): string {
    return value.trim().toLocaleLowerCase().replace(/ё/g, 'е');
}

function buildSemanticSynonymIndex(
    groups: ReadonlyArray<ReadonlyArray<string>>
): Map<string, string[]> {
    const index = new Map<string, Set<string>>();

    groups.forEach(group => {
        const normalizedGroup = Array.from(new Set(
            group
                .map(token => normalizeSemanticSynonymToken(token))
                .filter(token => token.length >= 2)
        ));
        if (normalizedGroup.length < 2) {
            return;
        }

        normalizedGroup.forEach(token => {
            const bucket = index.get(token) || new Set<string>();
            normalizedGroup.forEach(value => bucket.add(value));
            index.set(token, bucket);
        });
    });

    const result = new Map<string, string[]>();
    index.forEach((values, key) => {
        result.set(key, Array.from(values.values()));
    });
    return result;
}

const SEMANTIC_SYNONYM_INDEX = buildSemanticSynonymIndex(SEMANTIC_SYNONYM_GROUPS);

interface SemanticStepEntry {
    item: vscode.CompletionItem;
    itemText: string;
    stepSearchText: string;
    descriptionSearchText: string;
    tokens: string[];
    tokenSet: Set<string>;
    semanticNorm: number;
    language: ScenarioLanguage;
    kindBucket: number;
}

interface GherkinCompletionState {
    readonly items: vscode.CompletionItem[];
    readonly semanticEntries: SemanticStepEntry[];
    readonly idfByTerm: Map<string, number>;
    readonly postingsByTerm: Map<string, number[]>;
    readonly termsByPrefix: Map<string, string[]>;
    readonly vectorScoreCache: Map<string, Map<number, number>>;
    readonly languageByItem: WeakMap<vscode.CompletionItem, ScenarioLanguage>;
    readonly kindBucketByItem: WeakMap<vscode.CompletionItem, number>;
    readonly definitionByItem: WeakMap<vscode.CompletionItem, ProjectDefinition>;
}

export class DriveCompletionProvider implements vscode.CompletionItemProvider {
    private readonly formDetails = new WeakMap<vscode.CompletionItem, { snapshot: FormExplorerSnapshot; path: string; documentation: string }>();
    private readonly preparedGherkinStates = new PreparedStepStateCache<GherkinCompletionState>();
    private scenarioDefaultsByDocument = new Map<string, { version: number; defaults: Map<string, string>; native?: boolean }>();
    private context: vscode.ExtensionContext;

    constructor(
        context: vscode.ExtensionContext,
        private readonly definitionResolver: ProjectDefinitionResolver,
        private readonly readRuntimeVariables?: (token: vscode.CancellationToken) => Promise<readonly import('./vanessaControlVariables').VanessaRuntimeVariable[]>
    ) {
        this.context = context;
        this.context.subscriptions.push(
            vscode.workspace.onDidCloseTextDocument(document => {
                this.scenarioDefaultsByDocument.delete(document.uri.toString());
            })
        );
        this.context.subscriptions.push(this.definitionResolver.onDidChangeView(() => {
            this.preparedGherkinStates.clear();
        }));
        console.log('[DriveCompletionProvider] Initialized with the unified project definition resolver.');
    }

    public async resolveCompletionItem(item: vscode.CompletionItem, token: vscode.CancellationToken): Promise<vscode.CompletionItem> {
        const context = this.formDetails.get(item);
        if (!context || token.isCancellationRequested) { return item; }
        try {
            const snapshot = await loadLiveFormExplorerElement(context.snapshot, context.path, () => !token.isCancellationRequested);
            if (token.isCancellationRequested) { return item; }
            if (!snapshot) { item.documentation = new vscode.MarkdownString(context.documentation); return item; }
            const element = this.collectFormExplorerElementCompletionCandidates(snapshot).find(candidate => candidate.path === context.path);
            if (!element?.valueKnown) { return item; }
            const documentation = new vscode.MarkdownString();
            documentation.appendMarkdown(context.documentation);
            this.appendVariableValueMarkdown(documentation, vscode.l10n.t('Value'), element.valuePreview || vscode.l10n.t('Empty value'));
            item.documentation = documentation;
        } catch { /* Optional live details never prevent completion or alter the inserted field name. */ }
        return item;
    }

    private buildGherkinCompletionState(
        view: ProjectDefinitionView,
        includeNestedScenarios: boolean
    ): GherkinCompletionState {
        const state: GherkinCompletionState = {
            items: [],
            semanticEntries: [],
            idfByTerm: new Map<string, number>(),
            postingsByTerm: new Map<string, number[]>(),
            termsByPrefix: new Map<string, string[]>(),
            vectorScoreCache: new Map<string, Map<number, number>>(),
            languageByItem: new WeakMap<vscode.CompletionItem, ScenarioLanguage>(),
            kindBucketByItem: new WeakMap<vscode.CompletionItem, number>(),
            definitionByItem: new WeakMap<vscode.CompletionItem, ProjectDefinition>()
        };

        const definitions = (includeNestedScenarios
            ? view.all
            : view.all.filter(definition => definition.kind !== 'nestedScenario')).filter(isUserStepAvailable);
        const builtInTranslations = new Map<string, ProjectDefinition[]>();
        const definitionCounts = new Map<string, number>();
        for (const definition of definitions) {
            definitionCounts.set(
                definition.normalizedTemplate,
                (definitionCounts.get(definition.normalizedTemplate) ?? 0) + 1
            );
            if (definition.kind === 'builtInStep') {
                const baseId = definition.id.replace(/:(?:ru|en)$/u, '');
                const translations = builtInTranslations.get(baseId) ?? [];
                translations.push(definition);
                builtInTranslations.set(baseId, translations);
            }
        }

        for (const definition of definitions) {
            const template = this.normalizeLineBreaks(definition.template);
            if (!template) {
                continue;
            }
            const completionTemplate = definition.kind === 'exportScenario' && definition.usageExample
                ? this.normalizeLineBreaks(definition.usageExample)
                : template;
            const snippet = buildProjectDefinitionSnippetData(definition, {
                preferredText: completionTemplate
            });
            const label: vscode.CompletionItemLabel | string = (definitionCounts.get(definition.normalizedTemplate) ?? 0) > 1
                ? { label: snippet.displayText, description: definition.sourceLabel }
                : snippet.displayText;
            const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Snippet);
            const language = definition.language ?? this.inferStepLanguageFromText(completionTemplate);
            const description = this.normalizeLineBreaks(definition.description ?? '');
            const documentation = new vscode.MarkdownString();
            documentation.appendMarkdown(language === 'ru' ? '**Описание:**\n\n' : '**Description:**\n\n');
            if (description) {
                documentation.appendMarkdown(`${description}\n\n`);
            }
            documentation.appendCodeblock(snippet.displayText, 'gherkin');

            const relatedTexts: string[] = [];
            if (definition.kind === 'builtInStep') {
                const baseId = definition.id.replace(/:(?:ru|en)$/u, '');
                for (const translation of builtInTranslations.get(baseId) ?? []) {
                    if (translation.id !== definition.id && translation.template !== definition.template) {
                        documentation.appendCodeblock(translation.template, 'gherkin');
                        relatedTexts.push(translation.template, translation.description ?? '');
                    }
                }
            }
            documentation.appendMarkdown(`\n**${language === 'ru' ? 'Источник' : 'Source'}:** ${definition.sourceLabel}`);
            if (definition.category) {
                documentation.appendMarkdown(`\n\n**${language === 'ru' ? 'Категория' : 'Category'}:** ${definition.category}`);
            }
            item.documentation = documentation;
            const kindLabel = definition.kind === 'builtInStep'
                ? 'Gherkin Step (1C)'
                : definition.kind === 'userStep'
                    ? 'User Step (1C)'
                    : definition.kind === 'exportScenario'
                        ? 'Export Scenario (1C)'
                        : definition.id.startsWith('mainScenario:') ? 'Main Scenario (1C)' : 'Nested Scenario (1C)';
            item.detail = `${kindLabel} - ${language === 'ru' ? 'Russian' : 'English'} · ${definition.sourceLabel}`;
            item.insertText = snippet.hasPlaceholders
                ? new vscode.SnippetString(snippet.snippetText)
                : snippet.displayText;
            item.filterText = `${snippet.displayText} ${definition.template} ${definition.sourceLabel}`;
            const kindBucket = definition.kind === 'builtInStep' ? 1 : 0;
            state.languageByItem.set(item, language);
            state.kindBucketByItem.set(item, kindBucket);
            state.definitionByItem.set(item, definition);
            state.items.push(item);
            state.semanticEntries.push(this.createSemanticStepEntry(
                item,
                snippet.displayText,
                description,
                relatedTexts,
                language,
                kindBucket
            ));
        }

        this.rebuildSemanticVectorIndex(state);
        console.log(
            `[DriveCompletionProvider] Prepared ${state.items.length} Gherkin completion items `
            + `and ${state.semanticEntries.length} semantic entries.`
        );
        return state;
    }

    private buildNestedScenarioCompletionInsertText(
        definition: ProjectDefinition,
        scenarioCallKeyword: string,
        defaults: ReadonlyMap<string, string> = new Map()
    ): string | vscode.SnippetString {
        const insertion = buildProjectDefinitionInsertion(definition, {
            preferredText: definition.template,
            typedKeyword: scenarioCallKeyword,
            fallbackKeyword: scenarioCallKeyword,
            language: definition.language ?? this.inferStepLanguageFromText(definition.template),
            parameterDefaults: Object.fromEntries(defaults)
        });
        return insertion.hasPlaceholders
            ? new vscode.SnippetString(insertion.snippetText)
            : insertion.displayText;
    }

    /**
     * Основной метод, предоставляющий автодополнение
     */
    public async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        context: vscode.CompletionContext
    ): Promise<vscode.CompletionItem[] | vscode.CompletionList> {

        console.log("[DriveCompletionProvider:provideCompletionItems] Triggered.");

        const nativeCandidate = /(?:^|[\\/])scen\.feature$/u.test(document.fileName);
        const nativeMetadata = nativeCandidate
            ? await (await import('./spprScenarioFiles.js')).readNativeScenarioMetadata(document.uri) : undefined;
        const isFeatureDocument = this.isFeatureDocument(document) && !nativeMetadata;
        if (nativeMetadata) { this.scenarioDefaultsByDocument.set(document.uri.toString(), { version: document.version, defaults: parseScenarioParameterDefaults(nativeMetadata.text), native: true }); }
        else if (nativeCandidate && this.scenarioDefaultsByDocument.get(document.uri.toString())?.native) { this.scenarioDefaultsByDocument.delete(document.uri.toString()); }
        const body = nativeMetadata ? { lines: document.getText().split(/\r\n|\r|\n/u), startLine: 0 }
            : !isFeatureDocument ? getCompilerScenarioBody(document.getText()) : null;
        const bodyIndex = body ? position.line - body.startLine : -1;
        const compiler = body && bodyIndex >= 0 && bodyIndex < body.lines.length
            ? { lines: body.lines, line: bodyIndex, scanned: scanCompilerLines(body.lines) } : undefined;
        if (compiler && compiler.scanned[bodyIndex].kind !== 'comment') {
            const bracket = this.getScenarioBracketParameterContext(document.lineAt(position.line).text.slice(0, position.character));
            if (bracket) { return this.buildScenarioParameterCompletionList(document, position, bracket); }
        }

        const insertionContext = getGherkinInsertionContext(document, position, !!nativeMetadata);
        if (!insertionContext) {
            const structureCompletions = nativeMetadata ? null : this.buildFeatureStructureCompletions(document, position);
            if (structureCompletions) {
                return structureCompletions;
            }
            console.log("[DriveCompletionProvider:provideCompletionItems] Not in scenario text block. Returning empty.");
            return [];
        }
        // Получаем текст текущей строки до позиции курсора
        const lineText = document.lineAt(position.line).text;
        const linePrefix = lineText.substring(0, position.character); // Текст строки до курсора

        const variableReferenceContext = this.getVariableReferenceContext(linePrefix);
        if (variableReferenceContext) {
            return await this.buildSavedVariableCompletionList(document, position, variableReferenceContext, token);
        }

        const scenarioBracketParameterContext = !isFeatureDocument
            ? this.getScenarioBracketParameterContext(linePrefix)
            : null;
        if (scenarioBracketParameterContext) {
            return this.buildScenarioParameterCompletionList(document, position, scenarioBracketParameterContext);
        }

        const quotedTextCompletionContext = parseQuotedTextCompletionContext(lineText, position.character);
        if (quotedTextCompletionContext) {
            const editor = vscode.window?.activeTextEditor;
            const selection = editor?.selections.length === 1 ? editor.selections[0] : undefined;
            if (editor?.document === document && selection && !selection.isEmpty
                && selection.start.line === position.line && selection.end.line === position.line
                && selection.start.character === quotedTextCompletionContext.startCharacter
                && selection.end.character === quotedTextCompletionContext.endCharacter) {
                // A selected snippet default is about to be replaced, not a query to filter by.
                quotedTextCompletionContext.typedPrefix = '';
            }
            const formExplorerQuotedCompletionList = await this.buildFormExplorerQuotedArgumentCompletionList(
                lineText,
                position,
                quotedTextCompletionContext,
                token
            );
            if (formExplorerQuotedCompletionList) {
                return formExplorerQuotedCompletionList;
            }
            // Argument values are completed only by their dedicated providers.
            // Falling through here would replace a finished or partially typed argument with a step.
            return new vscode.CompletionList([], false);
        }

        const completionList = new vscode.CompletionList();
        completionList.items.push(...this.buildControlFlowCompletions(document, position, insertionContext, compiler));
        if (/^\s*#/u.test(linePrefix)) { return completionList; }
        const resolvedCatalog = await this.definitionResolver.getView(document.uri, { includeMainScenarios: !!compiler });
        if (!isFeatureDocument && body && bodyIndex >= 0) {
            const bindingCompletions = this.buildCompilerParameterCompletions(document, position, body.lines, bodyIndex, resolvedCatalog);
            if (bindingCompletions) { return bindingCompletions; }
        }
        const gherkinState = this.preparedGherkinStates.getOrCreate(
            `${resolvedCatalog.identity}:${isFeatureDocument ? 'feature' : 'yaml'}`,
            () => this.buildGherkinCompletionState(resolvedCatalog, !isFeatureDocument)
        );

        // Ищем отступы и ключевые слова в начале строки (регистронезависимо)
        const lineStartPattern = /^(\s*)(?:\*\s*)?(and|but|then|when|given|if|и|тогда|когда|если|допустим|дано|к тому же|но)?\s*/i;
        const lineStartMatch = linePrefix.match(lineStartPattern);

        if (!lineStartMatch) {
            // Этого не должно произойти, если isInScenarioTextBlock вернуло true и строка не пустая,
            // но на всякий случай.
            console.log("[DriveCompletionProvider:provideCompletionItems] Line prefix does not match Gherkin start pattern. Returning empty.");
            return completionList;
        }

        const indentation = lineStartMatch[1] || ''; // Отступы в начале строки
        const typedKeywordInLine = lineStartMatch[2] || '';
        const keywordInLine = typedKeywordInLine.toLowerCase(); // Найденное ключевое слово Gherkin (или пусто, если его нет)
        const gherkinPrefixInLine = lineStartMatch[0]; // Полный префикс с отступом и ключевым словом, например "    And "

        // Текст, который пользователь ввел ПОСЛЕ отступов (и возможно, ключевого слова Gherkin)
        const userTextAfterIndentation = linePrefix.substring(indentation.length);
        // Текст, который пользователь ввел ПОСЛЕ ключевого слова (если оно было)
        const userTextAfterKeyword = linePrefix.substring(gherkinPrefixInLine.length);
        const rawTextToMatch = keywordInLine ? userTextAfterKeyword : userTextAfterIndentation;
        const textToMatchAgainst = rawTextToMatch.replace(/^\*\s*/, '');
        const typedStep = linePrefix.slice(indentation.length);
        const hasTypedArguments = /"[^"]*"|'[^']*'|\[[\p{L}\p{N}_-]+\]|(?:^|\s)[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?=\s|$)/u.test(typedStep);
        const scenarioLanguage = getScenarioLanguageForDocument(document);
        const scenarioCallKeyword = getScenarioCallKeyword(scenarioLanguage);
        const semanticQuery = this.extractSemanticStepQuery(textToMatchAgainst);
        if (semanticQuery !== null) {
            return this.buildSemanticStepCompletionList(
                gherkinState,
                position,
                indentation,
                semanticQuery,
                textToMatchAgainst,
                scenarioLanguage,
                typedKeywordInLine,
                !isFeatureDocument
            );
        }

        console.log(`[DriveCompletionProvider:provideCompletionItems] Indent: '${indentation}', KeywordInLine: '${keywordInLine}', UserTextAfterKeyword: '${userTextAfterKeyword}', UserTextAfterIndentation: '${userTextAfterIndentation}'`);

        // Добавляем Gherkin шаги
        gherkinState.items.forEach(baseItem => {
            const itemFullText = typeof baseItem.label === 'string' ? baseItem.label : baseItem.label.label; // Полный текст элемента автодополнения

            // Извлекаем ключевое слово из самого шага Gherkin, если оно там есть
            const itemStartPatternGherkin = /^(And|But|Then|When|Given|If|Но|Тогда|Затем|То|Когда|Если|И|К тому же|Также|Допустим|Дано|Пусть|А|Иначе)\s+/i;
            const itemKeywordMatch = itemFullText.match(itemStartPatternGherkin);
            const itemKeywordFromStep = itemKeywordMatch ? itemKeywordMatch[0].trim().toLowerCase() : ''; // Ключевое слово из элемента
            const itemTextAfterKeywordInItem = itemKeywordMatch ? itemFullText.substring(itemKeywordMatch[0].length) : itemFullText; // Текст элемента после ключевого слова
            const definition = gherkinState.definitionByItem.get(baseItem);
            const isCallableScenario = definition?.kind === 'nestedScenario'
                || definition?.kind === 'exportScenario';

            // Фильтруем по совпадению ключевого слова, если оно есть в строке пользователя
            // Если в строке пользователя нет ключевого слова, то itemKeywordFromStep должен быть пустым (или мы должны предлагать все типы шагов)
            // Для простоты: если пользователь ввел ключевое слово, оно должно совпадать с ключевым словом шага.
            // Если пользователь не ввел ключевое слово, предлагаем все шаги, но matching будет по тексту после ключевого слова шага.
            if (keywordInLine && itemKeywordFromStep && keywordInLine !== itemKeywordFromStep && !isCallableScenario) {
                return;
            }

            // Текст для нечеткого сопоставления:
            // Если пользователь ввел ключевое слово, сопоставляем то, что после него.
            // Если не ввел, сопоставляем весь введенный текст после отступа с текстом шага после его ключевого слова.
            const itemTextForMatching = itemTextAfterKeywordInItem;

            const preservesArguments = hasTypedArguments && baseItem.insertText instanceof vscode.SnippetString
                && preserveTypedStepArguments(baseItem.insertText.value, typedStep) !== undefined;
            const literalPrefix = typeof baseItem.insertText === 'string' && itemTextForMatching.toLocaleLowerCase().startsWith(textToMatchAgainst.toLocaleLowerCase());
            if (hasTypedArguments && ((!preservesArguments && !literalPrefix) || lineText.slice(position.character).trim())) { return; }
            const matchResult = preservesArguments ? { matched: true, score: 1 } : this.fuzzyMatch(itemTextForMatching, textToMatchAgainst);
            if (matchResult.matched) {
                const completionText = isCallableScenario
                    ? buildCallableDefinitionText(itemFullText, typedKeywordInLine, scenarioCallKeyword)
                    : itemFullText;
                const completionLabel: vscode.CompletionItemLabel | string = typeof baseItem.label === 'string'
                    ? completionText
                    : { ...baseItem.label, label: completionText };
                const completionItem = new vscode.CompletionItem(completionLabel, baseItem.kind);
                completionItem.documentation = baseItem.documentation;
                completionItem.detail = baseItem.detail;

                // Заменяем всю строку, начиная с отступа
                const replacementRange = new vscode.Range(
                    position.line,
                    indentation.length, // Начало текста после отступа
                    position.line,
                    position.character // Заменяем только то, что пользователь ввел после отступа
                );
                completionItem.range = replacementRange;
                const itemLanguage = this.getStepLanguageForItem(gherkinState, baseItem);
                completionItem.insertText = definition?.kind === 'nestedScenario'
                    ? this.buildNestedScenarioCompletionInsertText(
                        definition,
                        typedKeywordInLine || scenarioCallKeyword,
                        this.getScenarioParameterDefaults(document)
                    )
                    : definition?.kind === 'exportScenario'
                        ? this.buildExportScenarioCompletionInsertText(
                            definition,
                            completionText,
                            indentation,
                            itemLanguage,
                            !isFeatureDocument
                        )
                        : definition
                            ? this.buildStepCompletionInsertText(
                                definition,
                                itemFullText,
                                indentation,
                                itemLanguage,
                                baseItem.insertText,
                                !isFeatureDocument
                            )
                            : this.cloneCompletionInsertText(baseItem.insertText, itemFullText);
                if (preservesArguments) {
                    if (!(completionItem.insertText instanceof vscode.SnippetString)) { return; }
                    const preserved = preserveTypedStepArguments(completionItem.insertText.value, typedStep);
                    if (preserved === undefined) { return; }
                    completionItem.insertText = new vscode.SnippetString(preserved);
                    completionItem.filterText = typedStep;
                }
                if (completionItem.insertText instanceof vscode.SnippetString) {
                    completionItem.command = {
                        title: vscode.l10n.t('Suggest'),
                        command: FORM_EXPLORER_INITIAL_SUGGEST_COMMAND
                    };
                }
                // Сортировка по релевантности
                const languageBucket = itemLanguage && itemLanguage !== scenarioLanguage ? '1' : '0';
                const kindBucket = gherkinState.kindBucketByItem.get(baseItem) ?? 1;
                completionItem.sortText = `0${languageBucket}${(1 - matchResult.score).toFixed(3)}${kindBucket}${completionText}`;
                completionList.items.push(completionItem);
            }
        });

        console.log(`[DriveCompletionProvider:provideCompletionItems] Total definitions: ${gherkinState.items.length}, proposed items: ${completionList.items.length}`);
        return completionList;
    }

    private getVariableReferenceContext(
        linePrefix: string
    ): VariableReferenceContext | null {
        return parseVariableReferenceContext(linePrefix);
    }

    private getScenarioBracketParameterContext(
        linePrefix: string
    ): ScenarioBracketParameterContext | null {
        return parseScenarioBracketParameterContext(linePrefix);
    }

    private buildScenarioParameterCompletionList(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: ScenarioBracketParameterContext
    ): vscode.CompletionList {
        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], false);
        const scenarioParameters = Array.from(this.getScenarioParameterDefaults(document).entries());
        if (scenarioParameters.length === 0) {
            return completionList;
        }
        const lineText = document.lineAt(position.line).text;
        const replacementEndCharacter = this.resolveScenarioBracketParameterReplacementEndCharacter(
            lineText,
            position.character
        );

        const typedPrefixLower = context.typedPrefix.toLocaleLowerCase();
        const candidates = scenarioParameters
            .map(([name, defaultValue], index) => ({
                name,
                defaultValue,
                index,
                matchResult: this.fuzzyMatch(name, context.typedPrefix)
            }))
            .filter(candidate => candidate.matchResult.matched)
            .sort((left, right) => {
                const leftStartsWithPrefix = typedPrefixLower.length > 0 && left.name.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                const rightStartsWithPrefix = typedPrefixLower.length > 0 && right.name.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                return leftStartsWithPrefix - rightStartsWithPrefix
                    || right.matchResult.score - left.matchResult.score
                    || left.index - right.index;
            });

        candidates.forEach(candidate => {
            const insertedValue = `[${candidate.name}]`;
            const preview = buildVariableValuePreview(candidate.defaultValue);
            const completionItem = new vscode.CompletionItem({
                label: insertedValue,
                description: preview
            }, vscode.CompletionItemKind.Variable);

            completionItem.detail = vscode.l10n.t('Scenario parameter');
            completionItem.documentation = this.buildScenarioParameterCompletionDocumentation(
                candidate.name,
                candidate.defaultValue
            );
            completionItem.insertText = insertedValue;
            completionItem.filterText = `${candidate.name} ${insertedValue}`;
            completionItem.sortText = `${(1 - candidate.matchResult.score).toFixed(4)}_${candidate.index.toString().padStart(3, '0')}`;
            completionItem.range = new vscode.Range(
                position.line,
                context.startCharacter,
                position.line,
                replacementEndCharacter
            );
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    private resolveScenarioBracketParameterReplacementEndCharacter(
        lineText: string,
        cursorCharacter: number
    ): number {
        if (cursorCharacter < lineText.length && lineText[cursorCharacter] === ']') {
            return cursorCharacter + 1;
        }

        return cursorCharacter;
    }

    private normalizeFormExplorerLookupValue(value: string | undefined): string {
        return String(value || '')
            .trim()
            .toLocaleLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[\s._-]+/g, '');
    }

    private normalizeFormExplorerValueLookupValue(value: string | undefined): string {
        return String(value || '')
            .trim()
            .toLocaleLowerCase()
            .replace(/ё/g, 'е')
            .replace(/\s+/g, ' ');
    }

    private collectFormExplorerElementCompletionCandidates(
        snapshot: FormExplorerSnapshot
    ): FormExplorerElementCompletionCandidate[] {
        const result: FormExplorerElementCompletionCandidate[] = [];
        const appendCandidates = (elements: FormExplorerElementInfo[]): void => {
            for (const element of elements) {
                result.push({
                    path: element.path || '',
                    name: (element.name || '').trim(),
                    title: (element.title || element.synonym || '').trim(),
                    kind: (element.kind || element.type || '').trim(),
                    valuePreview: element.valuePreview || '',
                    valueKnown: typeof element.valuePreview === 'string',
                    boundAttributePath: (element.boundAttributePath || '').trim()
                });
                appendCandidates(element.children || []);
            }
        };

        appendCandidates(snapshot.elements || []);
        return result.filter(candidate => Boolean(candidate.path || candidate.name || candidate.title));
    }

    private collectFormExplorerTableCompletionCandidates(
        snapshot: FormExplorerSnapshot
    ): FormExplorerTableCompletionCandidate[] {
        const result: FormExplorerTableCompletionCandidate[] = (snapshot.tables || []).map(table => ({
            path: (table.path || table.elementPath || '').trim(),
            name: (table.name || '').trim(),
            title: (table.title || '').trim(),
            columns: Array.isArray(table.tableData?.columns)
                ? table.tableData.columns.map(column => String(column || '').trim())
                : [],
            rows: Array.isArray(table.tableData?.rows)
                ? table.tableData.rows.map(row => Array.isArray(row) ? row.map(cell => String(cell || '').trim()) : [])
                : []
        })).filter(candidate => Boolean(candidate.path || candidate.name || candidate.title));
        const append = (elements: FormExplorerElementInfo[]): void => {
            for (const element of elements) {
                if (/(table|таблиц|dynamiclist|динамическийспис)/iu.test(element.kind || element.type || '') &&
                    !result.some(table => table.path === element.path || !!element.name && table.name === element.name)) {
                    const columns: string[] = [];
                    const collect = (children: FormExplorerElementInfo[]): void => {
                        for (const child of children) {
                            const kind = child.kind || child.type || '';
                            if (/(field|поле|column|колонк)/iu.test(kind)) { columns.push(...[child.name, child.title].filter((value): value is string => !!value)); }
                            else if (/(group|групп)/iu.test(kind)) { collect(child.children || []); }
                        }
                    };
                    collect(element.children || []);
                    result.push({ path: element.path, name: element.name || '', title: element.title || '', columns: [...new Set(columns)], rows: [] });
                }
                append(element.children || []);
            }
        };
        append(snapshot.elements || []);
        return result;
    }

    private isFormExplorerTableLikeLine(lineText: string): boolean {
        return /\b(table|таблиц|grid|spreadsheet\s+document|табличн(?:ый|ого)?\s+документ)\b/i.test(lineText);
    }

    private isFormExplorerVariableNameSlot(linePrefixBeforeQuote: string): boolean {
        return /(как|as|переменн(?:ую|ой|ая|ые)?|variable)\s*$/i.test(linePrefixBeforeQuote);
    }

    private isWindowOrFormReferenceQuotedContext(beforeQuote: string, afterQuote: string): boolean {
        // Explicit "named"/"titled": "window named "X"", "форма с именем "X""
        if (/(window|form|окн(?:о|а|у|е|ом)|форм(?:а|у|е|ой)?)\s+(?:with\s+(?:title|name)|named|titled|с\s+(?:именем|заголовком|наименованием))\s*$/i.test(beforeQuote)) {
            return true;
        }
        // Keyword directly before the quote: "close the "X" window" → "окно """, "форма """
        if (/(window|form|окн(?:о|а|у|е|ом)|форм(?:а|у|е|ой)?)\s*$/i.test(beforeQuote)) {
            return true;
        }
        // Keyword starts the afterQuote: "" window is opened", "" форма открылась"
        // Use negative lookahead instead of \b so Cyrillic boundaries work correctly.
        if (/^\s*(window|form|окн(?:о|а|у|е|ом)|форм(?:а|у|е|ой)?)(?![а-яА-ЯёЁa-zA-Z0-9])/i.test(afterQuote)) {
            return true;
        }
        return false;
    }

    private isMatchingFormExplorerTableCandidate(
        candidate: FormExplorerTableCompletionCandidate,
        rawReference: string
    ): boolean {
        const normalizedReference = this.normalizeFormExplorerLookupValue(rawReference);
        if (!normalizedReference) {
            return false;
        }

        return [candidate.title, candidate.name, candidate.path]
            .some(value => this.normalizeFormExplorerLookupValue(value) === normalizedReference);
    }

    private findMatchingFormExplorerElementCandidateFromReferences(
        candidates: FormExplorerElementCompletionCandidate[],
        rawReferences: string[]
    ): FormExplorerElementCompletionCandidate | null {
        for (let index = rawReferences.length - 1; index >= 0; index -= 1) {
            const rawReference = rawReferences[index];
            const matchedCandidate = this.findMatchingFormExplorerElementCandidate(candidates, rawReference);
            if (matchedCandidate) {
                return matchedCandidate;
            }
        }

        return null;
    }

    private findMatchingFormExplorerTableCandidateFromReferences(
        candidates: FormExplorerTableCompletionCandidate[],
        rawReferences: string[]
    ): FormExplorerTableCompletionCandidate | null {
        for (let index = rawReferences.length - 1; index >= 0; index -= 1) {
            const rawReference = rawReferences[index];
            const matchedCandidate = this.findMatchingFormExplorerTableCandidate(candidates, rawReference);
            if (matchedCandidate) {
                return matchedCandidate;
            }
        }

        return null;
    }

    private findMatchingFormExplorerTableColumn(
        tableCandidate: FormExplorerTableCompletionCandidate,
        rawColumnReference: string
    ): string | null {
        const normalizedReference = this.normalizeFormExplorerLookupValue(rawColumnReference);
        if (!normalizedReference || tableCandidate.columns.length === 0) {
            return null;
        }

        const exactColumn = tableCandidate.columns.find(column =>
            this.normalizeFormExplorerLookupValue(column) === normalizedReference
        );
        if (exactColumn) {
            return exactColumn;
        }

        return tableCandidate.columns.find(column =>
            this.normalizeFormExplorerLookupValue(column).includes(normalizedReference)
        ) || null;
    }

    private findMatchingFormExplorerTableColumnFromReferences(
        tableCandidate: FormExplorerTableCompletionCandidate,
        rawReferences: string[]
    ): string | null {
        for (let index = rawReferences.length - 1; index >= 0; index -= 1) {
            const rawReference = rawReferences[index];
            if (this.isMatchingFormExplorerTableCandidate(tableCandidate, rawReference)) {
                continue;
            }

            const matchedColumn = this.findMatchingFormExplorerTableColumn(tableCandidate, rawReference);
            if (matchedColumn) {
                return matchedColumn;
            }
        }

        return null;
    }

    private getFormExplorerQuotedArgumentSurroundings(
        lineText: string,
        context: QuotedTextCompletionContext
    ): { beforeQuote: string; afterQuote: string; combined: string } {
        const afterQuote = context.endCharacter < lineText.length && lineText[context.endCharacter] === context.quoteCharacter
            ? lineText.slice(context.endCharacter + 1)
            : lineText.slice(context.endCharacter);
        const stripValues = (text: string) => text.replace(/"[^"\r\n]*"|'[^'\r\n]*'/gu, '""');
        const beforeQuote = stripValues(context.linePrefixBeforeQuote);
        const suffix = stripValues(afterQuote);
        return { beforeQuote, afterQuote: suffix, combined: `${beforeQuote} ${suffix}` };
    }

    private isFormExplorerRelevantQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        return this.isTableReferenceQuotedContext(beforeQuote, afterQuote)
            || this.isFieldReferenceQuotedContext(beforeQuote, afterQuote)
            || this.isButtonReferenceQuotedContext(beforeQuote, afterQuote)
            || this.isElementReferenceQuotedContext(beforeQuote, afterQuote)
            || this.isValueReferenceQuotedContext(beforeQuote, afterQuote)
            || this.isWindowOrFormReferenceQuotedContext(beforeQuote, afterQuote);
    }

    private isNamedFieldReferenceQuotedContext(beforeQuote: string): boolean {
        return /(field|поле|attribute|атрибут|реквизит|element|элемент(?:\s+формы)?|checkbox|флаг|group|групп|drop-?down(?:\s+list)?|выпадающ(?:ий)?\s+список|html\s+(?:document\s+)?field|form\s+item\s+addition|дополнени(?:е|я)\s+формы)\s+(?:with\s+name|named|с\s+именем)\s*$/i.test(beforeQuote);
    }

    private isNamedButtonReferenceQuotedContext(beforeQuote: string): boolean {
        return /(button|кнопк(?:а|у|и|е|ой)?|hyperlink|гиперссылк(?:а|у|и|е|ой)?|submenu|подменю)\s+(?:with\s+name|named|с\s+именем)\s*$/i.test(beforeQuote);
    }

    private isTableReferenceQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        return /(в\s+таблице|таблица(?:\s+формы)?(?:\s+с\s+именем)?|form\s+table(?:\s+named)?|table\s+named)\s*$/i.test(beforeQuote)
            || /(?:^|\s)(?:in\s+(?:the\s+)?)?(?:form\s+)?table(?:\s+(?:named|with\s+name))?\s*$/iu.test(beforeQuote)
            || /^\s*table\b/i.test(afterQuote);
    }

    private isButtonReferenceQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        if (this.isNamedFieldReferenceQuotedContext(beforeQuote)) {
            return false;
        }

        return this.isNamedButtonReferenceQuotedContext(beforeQuote)
            || /^\s*(button|кнопк(?:а|у|и|е|ой)?|hyperlink|link|гиперссылк(?:а|у|и|е|ой)?|submenu|подменю)(?![\p{L}\p{N}_])/iu.test(afterQuote);
    }

    private isFieldReferenceQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        if (this.isTableReferenceQuotedContext(beforeQuote, afterQuote) || this.isNamedButtonReferenceQuotedContext(beforeQuote)) {
            return false;
        }

        return this.isNamedFieldReferenceQuotedContext(beforeQuote)
            || /(field|поле|attribute|атрибут|реквизит|element|элемент(?:\s+формы)?|checkbox|флаг|group|групп|drop-?down(?:\s+list)?|выпадающ(?:ий)?\s+список|html\s+(?:document\s+)?field|form\s+item\s+addition|дополнени(?:е|я)\s+формы)\s*$/i.test(beforeQuote)
            || /^\s*(field|поле|attribute|атрибут|реквизит|form\s+attribute|form\s+element|элемент(?:\s+формы)?|checkbox|флаг|group|групп|html\s+(?:document\s+)?field|form\s+item\s+addition|дополнени(?:е|я)\s+формы)(?![\p{L}\p{N}_])/iu.test(afterQuote);
    }

    private isElementReferenceQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        if (this.isTableReferenceQuotedContext(beforeQuote, afterQuote) || this.isButtonReferenceQuotedContext(beforeQuote, afterQuote)) {
            return false;
        }

        return /(element|элемент|attribute|атрибут|form\s+attribute|form\s+element|элемент(?:\s+формы)?|group|групп)\s*$/i.test(beforeQuote)
            || /^\s*(element|элемент|attribute|атрибут|form\s+attribute|form\s+element|элемент(?:\s+формы)?|group|групп)(?![\p{L}\p{N}_])/iu.test(afterQuote);
    }

    private isValueReferenceQuotedContext(
        beforeQuote: string,
        afterQuote: string
    ): boolean {
        const beforeTail = beforeQuote.slice(-120);
        return /(?:equal(?:s| to)?|became(?:\s+equal(?:\s+to)?)?|имеет\s+значение|стал(?:а|о|и)?\s+рав(?:ен|на|но|ны)|рав(?:ен|на|но|ны)|жду\s+значени[ея]|wait(?:ing)?(?:\s+for)?\s+value|input(?:\s+text)?|ввожу(?:\s+текст)?|text|текст|template|шаблон|contains?|contain|tooltip|header|appearance|by)\s*$/iu.test(beforeTail)
            || /^\s*(?:(?:exact|точное)\s+)?(?:value|значени[ея]|text|текст|template|шаблон)(?![\p{L}\p{N}_])/iu.test(afterQuote);
    }

    private isTableLikeFormExplorerCandidate(candidate: FormExplorerElementCompletionCandidate): boolean {
        return /(table|таблиц|dynamiclist|динамическийспис)/i.test(candidate.kind);
    }

    private isFieldLikeFormExplorerCandidate(candidate: FormExplorerElementCompletionCandidate): boolean {
        return /(field|поле|checkbox|флаж|radio|переключат|combobox)/i.test(candidate.kind)
            || Boolean(candidate.boundAttributePath);
    }

    private isButtonLikeFormExplorerCandidate(candidate: FormExplorerElementCompletionCandidate): boolean {
        return /(button|кнопк|hyperlink|гиперссыл)/i.test(candidate.kind);
    }

    private findMatchingFormExplorerElementCandidate(
        candidates: FormExplorerElementCompletionCandidate[],
        rawReference: string
    ): FormExplorerElementCompletionCandidate | null {
        const normalizedReference = this.normalizeFormExplorerLookupValue(rawReference);
        if (!normalizedReference) {
            return null;
        }

        const exactCandidate = candidates.find(candidate =>
            [
                candidate.title,
                candidate.name,
                candidate.path,
                candidate.boundAttributePath
            ].some(value => this.normalizeFormExplorerLookupValue(value) === normalizedReference)
        );
        if (exactCandidate) {
            return exactCandidate;
        }

        return candidates.find(candidate =>
            [
                candidate.title,
                candidate.name,
                candidate.path,
                candidate.boundAttributePath
            ].some(value => this.normalizeFormExplorerLookupValue(value).includes(normalizedReference))
        ) || null;
    }

    private findMatchingFormExplorerTableCandidate(
        candidates: FormExplorerTableCompletionCandidate[],
        rawReference: string
    ): FormExplorerTableCompletionCandidate | null {
        const normalizedReference = this.normalizeFormExplorerLookupValue(rawReference);
        if (!normalizedReference) {
            return null;
        }

        const exactCandidate = candidates.find(candidate =>
            [candidate.title, candidate.name, candidate.path]
                .some(value => this.normalizeFormExplorerLookupValue(value) === normalizedReference)
        );
        if (exactCandidate) {
            return exactCandidate;
        }

        return candidates.find(candidate =>
            [candidate.title, candidate.name, candidate.path]
                .some(value => this.normalizeFormExplorerLookupValue(value).includes(normalizedReference))
        ) || null;
    }

    private buildFormExplorerElementValueCandidates(
        snapshot: FormExplorerSnapshot,
        elementCandidate: FormExplorerElementCompletionCandidate
    ): string[] {
        const values = new Set<string>();
        if (elementCandidate.valuePreview) {
            values.add(elementCandidate.valuePreview);
        }

        if (elementCandidate.boundAttributePath) {
            const linkedAttribute = snapshot.attributes.find(attribute =>
                this.normalizeFormExplorerLookupValue(attribute.path) === this.normalizeFormExplorerLookupValue(elementCandidate.boundAttributePath)
            );
            if (linkedAttribute?.valuePreview?.trim()) {
                values.add(linkedAttribute.valuePreview.trim());
            }
        }

        return Array.from(values.values());
    }

    private doesFormExplorerValueMatchReference(
        candidateValue: string,
        rawReference: string
    ): boolean {
        const normalizedCandidate = this.normalizeFormExplorerValueLookupValue(candidateValue);
        const normalizedReference = this.normalizeFormExplorerValueLookupValue(rawReference);
        if (!normalizedCandidate || !normalizedReference) {
            return false;
        }

        return normalizedCandidate === normalizedReference || normalizedCandidate.includes(normalizedReference);
    }

    private filterFormExplorerElementCandidatesByValueReferences(
        snapshot: FormExplorerSnapshot,
        candidates: FormExplorerElementCompletionCandidate[],
        rawReferences: string[]
    ): FormExplorerElementCompletionCandidate[] {
        const meaningfulReferences = rawReferences
            .map(reference => String(reference || '').trim())
            .filter(Boolean);
        if (meaningfulReferences.length === 0 || candidates.length === 0) {
            return candidates;
        }

        const filteredCandidates = candidates.filter(candidate => {
            const candidateValues = this.buildFormExplorerElementValueCandidates(snapshot, candidate);
            if (candidateValues.length === 0) {
                return false;
            }

            return meaningfulReferences.some(reference =>
                candidateValues.some(candidateValue => this.doesFormExplorerValueMatchReference(candidateValue, reference))
            );
        });

        return filteredCandidates.length > 0 ? filteredCandidates : candidates;
    }

    private filterFormExplorerTableColumnsByValueReferences(
        tableCandidate: FormExplorerTableCompletionCandidate,
        rawReferences: string[]
    ): string[] {
        const meaningfulReferences = rawReferences
            .map(reference => String(reference || '').trim())
            .filter(Boolean);
        if (meaningfulReferences.length === 0 || tableCandidate.columns.length === 0) {
            return tableCandidate.columns;
        }

        const matchingColumns = tableCandidate.columns.filter(column => {
            const columnValues = this.buildFormExplorerTableColumnValueCandidates(tableCandidate, column);
            return meaningfulReferences.some(reference =>
                columnValues.some(candidateValue => this.doesFormExplorerValueMatchReference(candidateValue, reference))
            );
        });

        return matchingColumns.length > 0 ? matchingColumns : tableCandidate.columns;
    }

    private buildFormExplorerTableColumnValueCandidates(
        tableCandidate: FormExplorerTableCompletionCandidate,
        rawColumnReference: string
    ): string[] {
        const normalizedReference = this.normalizeFormExplorerLookupValue(rawColumnReference);
        if (!normalizedReference || tableCandidate.columns.length === 0) {
            return [];
        }

        let matchedColumnIndex = tableCandidate.columns.findIndex(column =>
            this.normalizeFormExplorerLookupValue(column) === normalizedReference
        );
        if (matchedColumnIndex < 0) {
            matchedColumnIndex = tableCandidate.columns.findIndex(column =>
                this.normalizeFormExplorerLookupValue(column).includes(normalizedReference)
            );
        }
        if (matchedColumnIndex < 0) {
            return [];
        }

        const uniqueValues = new Set<string>();
        for (const row of tableCandidate.rows) {
            const cellValue = String(row[matchedColumnIndex] || '').trim();
            if (cellValue) {
                uniqueValues.add(cellValue);
            }
        }

        return Array.from(uniqueValues.values());
    }

    private buildFormExplorerSimpleValueCompletionList(
        position: vscode.Position,
        context: QuotedTextCompletionContext,
        values: string[],
        detail: string,
        itemKind: vscode.CompletionItemKind
    ): vscode.CompletionList | null {
        const uniqueValues = Array.from(new Set(
            values
                .map(value => String(value || '').trim())
                .filter(Boolean)
        ));
        if (uniqueValues.length === 0) {
            return null;
        }

        const candidates = uniqueValues
            .map((value, index) => ({
                value,
                index,
                matchResult: this.fuzzyMatch(value, context.typedPrefix)
            }))
            .filter(candidate => candidate.matchResult.matched)
            .sort((left, right) => right.matchResult.score - left.matchResult.score || left.index - right.index);

        if (candidates.length === 0) {
            return null;
        }

        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], false);
        candidates.forEach(candidate => {
            const completionItem = new vscode.CompletionItem({
                label: candidate.value,
                description: detail
            }, itemKind);
            completionItem.insertText = candidate.value;
            completionItem.sortText = `${(1 - candidate.matchResult.score).toFixed(4)}_${candidate.index.toString().padStart(3, '0')}`;
            completionItem.range = new vscode.Range(
                position.line,
                context.startCharacter,
                position.line,
                context.endCharacter
            );
            completionItem.command = {
                title: vscode.l10n.t('Continue with next argument'),
                command: FORM_EXPLORER_ADVANCE_ARGUMENT_COMMAND
            };
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    private buildFormExplorerElementReferenceCompletionList(
        position: vscode.Position,
        context: QuotedTextCompletionContext,
        candidates: FormExplorerElementCompletionCandidate[],
        preferTechnicalName: boolean,
        detailLabel: string,
        snapshot: FormExplorerSnapshot
    ): vscode.CompletionList | null {
        const typedPrefixLower = context.typedPrefix.toLocaleLowerCase();
        const filteredCandidates = candidates
            .map((candidate, index) => {
                const insertedValue = (preferTechnicalName ? candidate.name : candidate.title) || candidate.name || candidate.title;
                return {
                    candidate,
                    insertedValue,
                    index,
                    matchResult: this.fuzzyMatch(
                        [
                            insertedValue,
                            candidate.title,
                            candidate.name,
                            candidate.path,
                            candidate.boundAttributePath,
                            candidate.valuePreview
                        ].filter(Boolean).join(' '),
                        context.typedPrefix
                    )
                };
            })
            .filter(candidate => candidate.insertedValue && candidate.matchResult.matched)
            .sort((left, right) => {
                const leftStartsWithPrefix = typedPrefixLower.length > 0
                    && left.insertedValue.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                const rightStartsWithPrefix = typedPrefixLower.length > 0
                    && right.insertedValue.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                return leftStartsWithPrefix - rightStartsWithPrefix
                    || right.matchResult.score - left.matchResult.score
                    || left.index - right.index;
            });

        if (filteredCandidates.length === 0) {
            return null;
        }

        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], false);
        filteredCandidates.forEach(candidate => {
            const completionItem = new vscode.CompletionItem({
                label: candidate.insertedValue
            }, vscode.CompletionItemKind.Field);
            completionItem.detail = `${detailLabel}${candidate.candidate.name && candidate.candidate.name !== candidate.insertedValue ? ` • ${candidate.candidate.name}` : ''}`;
            completionItem.insertText = candidate.insertedValue;
            completionItem.filterText = [
                candidate.insertedValue,
                candidate.candidate.title,
                candidate.candidate.name,
                candidate.candidate.path,
                candidate.candidate.boundAttributePath
            ].filter(Boolean).join(' ');
            completionItem.sortText = `${(1 - candidate.matchResult.score).toFixed(4)}_${candidate.index.toString().padStart(3, '0')}`;
            completionItem.range = new vscode.Range(
                position.line,
                context.startCharacter,
                position.line,
                context.endCharacter
            );
            completionItem.command = {
                title: vscode.l10n.t('Continue with next argument'),
                command: FORM_EXPLORER_ADVANCE_ARGUMENT_COMMAND
            };

            const documentation = new vscode.MarkdownString();
            documentation.appendMarkdown(`**${detailLabel}:** \`${candidate.insertedValue}\`\n\n`);
            if (candidate.candidate.title && candidate.candidate.title !== candidate.insertedValue) {
                documentation.appendMarkdown(`**${vscode.l10n.t('Title')}:** ${candidate.candidate.title}\n\n`);
            }
            if (candidate.candidate.name && candidate.candidate.name !== candidate.insertedValue) {
                documentation.appendMarkdown(`**${vscode.l10n.t('Name')}:** ${candidate.candidate.name}\n\n`);
            }
            if (candidate.candidate.boundAttributePath) {
                documentation.appendMarkdown(`**${vscode.l10n.t('Bound attribute')}:** \`${candidate.candidate.boundAttributePath}\`\n\n`);
            }
            if (snapshot.source?.adapter === 'MCP' && this.isFieldLikeFormExplorerCandidate(candidate.candidate)) {
                this.formDetails.set(completionItem, { snapshot, path: candidate.candidate.path, documentation: documentation.value });
            }
            if (candidate.candidate.valueKnown) {
                this.appendVariableValueMarkdown(documentation, vscode.l10n.t('Value'), candidate.candidate.valuePreview || vscode.l10n.t('Empty value'));
            }
            completionItem.documentation = documentation;
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    private buildFormExplorerTableReferenceCompletionList(
        position: vscode.Position,
        context: QuotedTextCompletionContext,
        candidates: FormExplorerTableCompletionCandidate[]
    ): vscode.CompletionList | null {
        const typedPrefixLower = context.typedPrefix.toLocaleLowerCase();
        const filteredCandidates = candidates
            .map((candidate, index) => {
                const insertedValue = candidate.title || candidate.name || candidate.path;
                return {
                    candidate,
                    insertedValue,
                    index,
                    matchResult: this.fuzzyMatch(
                        [candidate.title, candidate.name, candidate.path].filter(Boolean).join(' '),
                        context.typedPrefix
                    )
                };
            })
            .filter(candidate => candidate.insertedValue && candidate.matchResult.matched)
            .sort((left, right) => {
                const leftStartsWithPrefix = typedPrefixLower.length > 0
                    && left.insertedValue.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                const rightStartsWithPrefix = typedPrefixLower.length > 0
                    && right.insertedValue.toLocaleLowerCase().startsWith(typedPrefixLower) ? 0 : 1;
                return leftStartsWithPrefix - rightStartsWithPrefix
                    || right.matchResult.score - left.matchResult.score
                    || left.index - right.index;
            });

        if (filteredCandidates.length === 0) {
            return null;
        }

        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], false);
        filteredCandidates.forEach(candidate => {
            const completionItem = new vscode.CompletionItem({
                label: candidate.insertedValue,
                description: `${candidate.candidate.columns.length}`
            }, vscode.CompletionItemKind.Struct);
            completionItem.detail = vscode.l10n.t('Form table');
            completionItem.insertText = candidate.insertedValue;
            completionItem.filterText = [candidate.candidate.title, candidate.candidate.name, candidate.candidate.path]
                .filter(Boolean)
                .join(' ');
            completionItem.sortText = `${(1 - candidate.matchResult.score).toFixed(4)}_${candidate.index.toString().padStart(3, '0')}`;
            completionItem.range = new vscode.Range(
                position.line,
                context.startCharacter,
                position.line,
                context.endCharacter
            );
            completionItem.command = {
                title: vscode.l10n.t('Continue with next argument'),
                command: FORM_EXPLORER_ADVANCE_ARGUMENT_COMMAND
            };
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    private async buildFormExplorerQuotedArgumentCompletionList(
        lineText: string,
        position: vscode.Position,
        context: QuotedTextCompletionContext,
        token: vscode.CancellationToken
    ): Promise<vscode.CompletionList | null> {
        const { beforeQuote, afterQuote, combined } = this.getFormExplorerQuotedArgumentSurroundings(lineText, context);
        if (!this.isFormExplorerRelevantQuotedContext(beforeQuote, afterQuote) || this.isFormExplorerVariableNameSlot(beforeQuote)) {
            return null;
        }
        const liveSnapshot = await loadLiveFormExplorerSnapshot();
        if (!liveSnapshot) { return null; }
        const snapshot = liveSnapshot.snapshot;

        const preferTechnicalName = /(с именем|with name|named)\s*$/i.test(beforeQuote);
        const elementCandidates = this.collectFormExplorerElementCompletionCandidates(snapshot);
        const tableCandidates = this.collectFormExplorerTableCompletionCandidates(snapshot);
        const nonTableElementCandidates = elementCandidates.filter(candidate => !this.isTableLikeFormExplorerCandidate(candidate));
        const otherTableReferenceValues = context.otherQuotedReferences
            .filter(reference => this.isTableReferenceQuotedContext(reference.beforeQuote, reference.afterQuote))
            .map(reference => String(reference.value || '').trim())
            .filter(Boolean);
        const otherFieldReferenceValues = context.otherQuotedReferences
            .filter(reference => this.isFieldReferenceQuotedContext(reference.beforeQuote, reference.afterQuote))
            .map(reference => String(reference.value || '').trim())
            .filter(Boolean);
        const otherElementReferenceValues = context.otherQuotedReferences
            .filter(reference =>
                this.isFieldReferenceQuotedContext(reference.beforeQuote, reference.afterQuote)
                || this.isElementReferenceQuotedContext(reference.beforeQuote, reference.afterQuote)
                || this.isButtonReferenceQuotedContext(reference.beforeQuote, reference.afterQuote)
            )
            .map(reference => String(reference.value || '').trim())
            .filter(Boolean);
        const otherValueReferenceValues = context.otherQuotedReferences
            .filter(reference =>
                !this.isFormExplorerVariableNameSlot(reference.beforeQuote)
                && this.isValueReferenceQuotedContext(reference.beforeQuote, reference.afterQuote)
            )
            .map(reference => String(reference.value || '').trim())
            .filter(Boolean);
        const referencedTableCandidate = this.findMatchingFormExplorerTableCandidateFromReferences(
            tableCandidates,
            otherTableReferenceValues
        );
        const referencedElementCandidate = this.findMatchingFormExplorerElementCandidateFromReferences(
            nonTableElementCandidates,
            otherElementReferenceValues
        );

        if (this.isTableReferenceQuotedContext(beforeQuote, afterQuote)) {
            return this.buildFormExplorerTableReferenceCompletionList(position, context, tableCandidates);
        }

        if (
            referencedTableCandidate
            && this.isFormExplorerTableLikeLine(combined)
            && this.isFieldReferenceQuotedContext(beforeQuote, afterQuote)
        ) {
            return this.buildFormExplorerSimpleValueCompletionList(
                position,
                context,
                this.filterFormExplorerTableColumnsByValueReferences(referencedTableCandidate, otherValueReferenceValues),
                vscode.l10n.t('Table column'),
                vscode.CompletionItemKind.Field
            );
        }

        if (
            !this.isFormExplorerVariableNameSlot(beforeQuote)
            && !this.isNamedFieldReferenceQuotedContext(beforeQuote)
            && !this.isNamedButtonReferenceQuotedContext(beforeQuote)
            && this.isValueReferenceQuotedContext(beforeQuote, afterQuote)
        ) {
            if (referencedTableCandidate) {
                const matchedColumn = this.findMatchingFormExplorerTableColumnFromReferences(
                    referencedTableCandidate,
                    otherFieldReferenceValues
                );
                if (matchedColumn) {
                    const columnValues = this.buildFormExplorerTableColumnValueCandidates(
                        referencedTableCandidate,
                        matchedColumn
                    );
                    const tableValueCompletionList = this.buildFormExplorerSimpleValueCompletionList(
                        position,
                        context,
                        columnValues,
                        vscode.l10n.t('Table value'),
                        vscode.CompletionItemKind.Value
                    );
                    if (tableValueCompletionList) {
                        return tableValueCompletionList;
                    }
                }
            }

            if (referencedElementCandidate) {
                const inspected = await loadLiveFormExplorerElement(snapshot, referencedElementCandidate.path, () => !token.isCancellationRequested);
                if (token.isCancellationRequested || snapshot.source?.adapter === 'MCP' && !inspected) { return null; }
                const currentElement = inspected && this.collectFormExplorerElementCompletionCandidates(inspected).find(candidate => candidate.path === referencedElementCandidate.path);
                const elementValueCompletionList = this.buildFormExplorerSimpleValueCompletionList(
                    position,
                    context,
                    this.buildFormExplorerElementValueCandidates(inspected ?? snapshot, currentElement ?? referencedElementCandidate),
                    vscode.l10n.t('Current form value'),
                    vscode.CompletionItemKind.Value
                );
                if (elementValueCompletionList) {
                    return elementValueCompletionList;
                }
            }

            return null;
        }

        if (this.isWindowOrFormReferenceQuotedContext(beforeQuote, afterQuote)) {
            const formTitles = [
                snapshot.form?.title,
                snapshot.form?.windowTitle,
                snapshot.form?.name
            ].filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
            return this.buildFormExplorerSimpleValueCompletionList(
                position,
                context,
                formTitles,
                vscode.l10n.t('Form'),
                vscode.CompletionItemKind.Module
            ) ?? new vscode.CompletionList([], false);
        }

        if (this.isButtonReferenceQuotedContext(beforeQuote, afterQuote)) {
            return this.buildFormExplorerElementReferenceCompletionList(
                position,
                context,
                elementCandidates.filter(candidate => this.isButtonLikeFormExplorerCandidate(candidate)),
                preferTechnicalName,
                vscode.l10n.t('Form button'),
                snapshot
            );
        }

        if (this.isFieldReferenceQuotedContext(beforeQuote, afterQuote)) {
            if (referencedTableCandidate && this.isFormExplorerTableLikeLine(combined)) {
                const tableColumnCompletionList = this.buildFormExplorerSimpleValueCompletionList(
                    position,
                    context,
                    this.filterFormExplorerTableColumnsByValueReferences(referencedTableCandidate, otherValueReferenceValues),
                    vscode.l10n.t('Table column'),
                    vscode.CompletionItemKind.Field
                );
                if (tableColumnCompletionList) {
                    return tableColumnCompletionList;
                }
            }

            return this.buildFormExplorerElementReferenceCompletionList(
                position,
                context,
                this.filterFormExplorerElementCandidatesByValueReferences(
                    snapshot,
                    nonTableElementCandidates.filter(candidate => this.isFieldLikeFormExplorerCandidate(candidate)),
                    otherValueReferenceValues
                ),
                preferTechnicalName,
                vscode.l10n.t('Form field'),
                snapshot
            );
        }

        if (this.isElementReferenceQuotedContext(beforeQuote, afterQuote)) {
            return this.buildFormExplorerElementReferenceCompletionList(
                position,
                context,
                this.filterFormExplorerElementCandidatesByValueReferences(
                    snapshot,
                    nonTableElementCandidates,
                    otherValueReferenceValues
                ),
                preferTechnicalName,
                vscode.l10n.t('Form element'),
                snapshot
            );
        }

        return null;
    }

    private async buildSavedVariableCompletionList(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: VariableReferenceContext,
        token?: vscode.CancellationToken
    ): Promise<vscode.CompletionList> {
        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], false);
        const scenarioLocalVariables = this.collectScenarioVariableDefinitionsBeforeLine(document, position.line, 'saved');
        const scenarioGlobalVariables = this.collectScenarioVariableDefinitionsBeforeLine(document, position.line, 'global');
        const [managerGlobalVariables, runtimeRows] = await Promise.all([
            this.collectGlobalVariableDefinitions(),
            token && this.readRuntimeVariables ? this.readRuntimeVariables(token).catch(() => []) : []
        ]);
        if (token?.isCancellationRequested) { return completionList; }
        const runtimeVariables: SavedVariableDefinition[] = runtimeRows.map(row => ({
            name: row.name, value: row.representation, source: row.scope === 'global' ? 'global' : 'saved', runtime: true
        }));
        const globalVariables = this.mergeVariableDefinitions(runtimeVariables.filter(row => row.source === 'global'),
            this.mergeVariableDefinitions(scenarioGlobalVariables, managerGlobalVariables));
        const allVariables = context.mode === 'globalOnly'
            ? globalVariables
            : this.mergeVariableDefinitions(
                this.mergeVariableDefinitions(runtimeVariables.filter(row => row.source === 'saved'), scenarioLocalVariables),
                globalVariables
            );

        if (allVariables.length === 0) {
            return completionList;
        }

        const typedPrefixLower = context.typedPrefix.toLocaleLowerCase();
        const filteredVariables = allVariables.filter(variable => {
            if (!typedPrefixLower) {
                return true;
            }

            const normalizedName = variable.name.toLocaleLowerCase();
            return normalizedName.startsWith(typedPrefixLower) || normalizedName.includes(typedPrefixLower);
        });

        if (filteredVariables.length === 0) {
            return completionList;
        }

        filteredVariables.forEach((variable, index) => {
            const variableName = variable.name;
            const variableReference = buildVariableReferenceText(variableName, variable.source);
            const completionItem = new vscode.CompletionItem(variableName, vscode.CompletionItemKind.Variable);
            const displayValue = variable.runtime ? variable.value : formatVariableValueForDisplay(variable.value, variable.source);
            const preview = buildVariableValuePreview(displayValue);
            completionItem.detail = variable.runtime ? vscode.l10n.t('Current Vanessa context')
                : variable.source === 'global'
                ? vscode.l10n.t('Global variable')
                : vscode.l10n.t('Saved variable');
            completionItem.insertText = variableReference;
            completionItem.filterText = `${variableReference} ${variableName}`;
            completionItem.documentation = this.buildVariableCompletionDocumentation(variable, variableReference, displayValue);
            completionItem.label = {
                label: variableName,
                detail: `  ${variableReference}`,
                description: preview
            };
            completionItem.sortText = `${index.toString().padStart(3, '0')}_${variableName.toLocaleLowerCase()}`;
            completionItem.range = new vscode.Range(
                position.line,
                context.startCharacter,
                position.line,
                position.character
            );
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    private collectScenarioVariableDefinitionsBeforeLine(
        document: vscode.TextDocument,
        lineExclusive: number,
        sourceFilter?: VariableCompletionSource
    ): SavedVariableDefinition[] {
        const variables: SavedVariableDefinition[] = [];
        const seen = new Set<string>();
        const body = /(?:^|[\\/])scen\.feature$/u.test(document.fileName) && this.scenarioDefaultsByDocument.get(document.uri.toString())?.native
            ? { lines: document.getText().split(/\r\n|\r|\n/u), startLine: 0 } : getCompilerScenarioBody(document.getText());
        const scanned = body ? scanCompilerLines(body.lines) : null;

        for (let line = lineExclusive - 1; line >= 0; line--) {
            const lineText = document.lineAt(line).text;
            const bodyLine = body ? line - body.startLine : -1;
            if (scanned && (bodyLine < 0 || scanned[bodyLine]?.kind !== 'code')) { continue; }
            const binding = body ? parseCompilerParameterBinding(lineText) : null;
            const returnedName = binding?.kind === 'return' ? binding.alias ?? binding.name
                : binding?.kind === 'output' && /^[\wА-Яа-яЁё-]+$/u.test(binding.value) ? binding.value : null;
            const variable = returnedName
                ? { name: returnedName, value: '', source: 'saved' as const }
                : extractSavedVariableFromStepLine(lineText);
            if (!variable) {
                continue;
            }

            if (sourceFilter && variable.source !== sourceFilter) {
                continue;
            }

            const normalized = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalized)) {
                continue;
            }
            seen.add(normalized);
            variables.push(variable);
        }

        return variables;
    }

    private async collectGlobalVariableDefinitions(): Promise<SavedVariableDefinition[]> {
        try {
            const { YamlParametersManager } = await import('./yamlParametersManager.js');
            const manager = YamlParametersManager.getInstance(this.context);
            const globalVariables = await manager.loadGlobalVanessaVariables();
            return globalVariables
                .map(variable => ({
                    name: (variable.key || '').trim(),
                    value: typeof variable.value === 'string' ? variable.value : String(variable.value ?? ''),
                    source: 'global' as const
                }))
                .filter(variable => variable.name.length > 0);
        } catch (error) {
            console.warn('[DriveCompletionProvider] Failed to load GlobalVars for variable completion:', error);
            return [];
        }
    }

    private mergeVariableDefinitions(
        firstVariables: SavedVariableDefinition[],
        secondVariables: SavedVariableDefinition[]
    ): SavedVariableDefinition[] {
        const merged: SavedVariableDefinition[] = [];
        const seen = new Set<string>();

        firstVariables.forEach(variable => {
            const normalized = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalized)) {
                return;
            }
            seen.add(normalized);
            merged.push(variable);
        });

        secondVariables.forEach(variable => {
            const normalized = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalized)) {
                return;
            }
            seen.add(normalized);
            merged.push(variable);
        });

        return merged;
    }

    private buildVariableCompletionDocumentation(
        variable: SavedVariableDefinition,
        variableReference: string,
        displayValue: string
    ): vscode.MarkdownString {
        const content = new vscode.MarkdownString();
        const title = variable.source === 'global'
            ? vscode.l10n.t('Global variable')
            : vscode.l10n.t('Saved variable');
        const value = displayValue || ' ';

        content.appendMarkdown(`**${title}:** \`${variableReference}\`\n\n`);
        this.appendVariableValueMarkdown(content, vscode.l10n.t('Value'), value);
        return content;
    }

    private buildScenarioParameterCompletionDocumentation(
        parameterName: string,
        defaultValue: string
    ): vscode.MarkdownString {
        const content = new vscode.MarkdownString();
        content.appendMarkdown(`**${vscode.l10n.t('Scenario parameter')}:** \`[${parameterName}]\`\n\n`);
        this.appendVariableValueMarkdown(content, vscode.l10n.t('Parameter value'), defaultValue);
        return content;
    }

    private appendVariableValueMarkdown(
        markdown: vscode.MarkdownString,
        label: string,
        value: string
    ): void {
        if (!value.includes('\n') && !value.includes('\r')) {
            markdown.appendMarkdown(`**${label}:** \`${value}\``);
            return;
        }

        markdown.appendMarkdown(`**${label}:**\n\n`);
        markdown.appendCodeblock(value);
    }

    private createSemanticStepEntry(
        item: vscode.CompletionItem,
        stepText: string,
        primaryDescription: string,
        relatedTexts: string[] = [],
        language: ScenarioLanguage = 'en',
        kindBucket = 1
    ): SemanticStepEntry {
        const normalizedStepText = this.normalizeSemanticSearchText(stepText);
        const normalizedDescriptionText = this.normalizeSemanticSearchText(
            [primaryDescription, ...relatedTexts].filter(Boolean).join(' ')
        );
        const tokens = Array.from(new Set(
            this.extractSemanticSearchTokens(`${normalizedStepText} ${normalizedDescriptionText}`)
        ));

        return {
            item,
            itemText: stepText,
            stepSearchText: normalizedStepText,
            descriptionSearchText: normalizedDescriptionText,
            tokens,
            tokenSet: new Set(tokens),
            semanticNorm: 0,
            language,
            kindBucket
        };
    }

    private getStepLanguageForItem(
        state: GherkinCompletionState,
        item: vscode.CompletionItem
    ): ScenarioLanguage | null {
        return state.languageByItem.get(item) || null;
    }

    private buildStepCompletionInsertText(
        definition: ProjectDefinition,
        stepText: string,
        _indentation: string,
        language: ScenarioLanguage | null,
        baseInsertText?: string | vscode.SnippetString,
        includeClosingKeyword = true
    ): string | vscode.SnippetString {
        const resolvedInsertText = this.cloneCompletionInsertText(baseInsertText, stepText);
        const isAlreadySnippet = resolvedInsertText instanceof vscode.SnippetString;
        const normalizedInsertText = normalizeMultilineStepInsertText(
            isAlreadySnippet
                ? resolvedInsertText.value
                : resolvedInsertText
        );
        const templateSnippet = isAlreadySnippet
            ? {
                displayText: stepText,
                snippetText: normalizedInsertText,
                hasPlaceholders: true
            }
            : buildProjectDefinitionSnippetData(definition, {
                preferredText: normalizedInsertText
            });

        const openingBlockKeyword = parseBlockKeyword(normalizedInsertText);
        if (definition.kind === 'builtInStep' && openingBlockKeyword === 'Do' && includeClosingKeyword) {
            return new vscode.SnippetString(buildYamlLoopSnippet(
                templateSnippet,
                language ?? this.inferStepLanguageFromText(stepText)
            ).snippetText);
        }
        const closingKeyword = getBlockClosingKeyword(
            openingBlockKeyword,
            language ?? this.inferStepLanguageFromText(stepText)
        );
        if (!closingKeyword || !includeClosingKeyword) {
            return templateSnippet.hasPlaceholders
                ? new vscode.SnippetString(templateSnippet.snippetText)
                : templateSnippet.displayText;
        }

        // VS Code keeps the base indentation of the insertion line for snippet newlines,
        // so only the relative block indent should be added here.
        const innerIndent = '    ';
        const escapedClosingKeyword = buildProjectDefinitionSnippetData({
            ...definition,
            template: closingKeyword,
            parameters: []
        }).snippetText;
        return new vscode.SnippetString(
            `${templateSnippet.snippetText}\n${innerIndent}$0\n${escapedClosingKeyword}`
        );
    }

    private buildExportScenarioCompletionInsertText(
        definition: ProjectDefinition,
        completionText: string,
        indentation: string,
        language: ScenarioLanguage | null,
        includeClosingKeyword = true
    ): string | vscode.SnippetString {
        const resolvedLanguage = language ?? this.inferStepLanguageFromText(completionText);
        const snippet = buildProjectDefinitionInsertion(definition, {
            preferredText: completionText,
            fallbackKeyword: getScenarioCallKeyword(resolvedLanguage),
            language: resolvedLanguage
        });
        const baseInsertText = snippet.hasPlaceholders
            ? new vscode.SnippetString(snippet.snippetText)
            : snippet.displayText;
        return this.buildStepCompletionInsertText(
            definition,
            completionText,
            indentation,
            language,
            baseInsertText,
            includeClosingKeyword
        );
    }

    private cloneCompletionInsertText(
        insertText: string | vscode.SnippetString | undefined,
        fallbackText: string
    ): string | vscode.SnippetString {
        if (insertText instanceof vscode.SnippetString) {
            return new vscode.SnippetString(insertText.value);
        }

        if (typeof insertText === 'string') {
            return insertText;
        }

        return fallbackText;
    }

    private inferStepLanguageFromText(stepText: string): ScenarioLanguage {
        return /[А-Яа-яЁё]/.test(stepText) ? 'ru' : 'en';
    }

    private rebuildSemanticVectorIndex(state: GherkinCompletionState): void {
        state.idfByTerm.clear();
        state.postingsByTerm.clear();
        state.termsByPrefix.clear();
        state.vectorScoreCache.clear();

        const totalDocuments = state.semanticEntries.length;
        if (totalDocuments === 0) {
            return;
        }

        const documentFrequencyByTerm = new Map<string, number>();
        state.semanticEntries.forEach(entry => {
            const uniqueTerms = new Set(entry.tokens);
            uniqueTerms.forEach(term => {
                documentFrequencyByTerm.set(term, (documentFrequencyByTerm.get(term) || 0) + 1);
            });
        });

        documentFrequencyByTerm.forEach((documentFrequency, term) => {
            const idf = Math.log((1 + totalDocuments) / (1 + documentFrequency)) + 1;
            state.idfByTerm.set(term, idf);
        });

        const prefixBuckets = new Map<string, Set<string>>();
        state.idfByTerm.forEach((_idf, term) => {
            const maxPrefixLength = Math.min(6, term.length);
            for (let prefixLength = 2; prefixLength <= maxPrefixLength; prefixLength++) {
                const prefix = term.slice(0, prefixLength);
                const bucket = prefixBuckets.get(prefix) || new Set<string>();
                bucket.add(term);
                prefixBuckets.set(prefix, bucket);
            }
        });
        prefixBuckets.forEach((bucket, prefix) => {
            state.termsByPrefix.set(prefix, Array.from(bucket.values()));
        });

        state.semanticEntries.forEach((entry, entryIndex) => {
            const uniqueTerms = new Set(entry.tokens);
            let normSquared = 0;

            uniqueTerms.forEach(term => {
                const idf = state.idfByTerm.get(term);
                if (!idf) {
                    return;
                }

                normSquared += idf * idf;

                const postings = state.postingsByTerm.get(term) || [];
                postings.push(entryIndex);
                state.postingsByTerm.set(term, postings);
            });

            entry.semanticNorm = normSquared > 0 ? Math.sqrt(normSquared) : 0;
        });
    }

    private normalizeSemanticSearchText(text: string): string {
        return text
            .replace(/\r\n|\r/g, '\n')
            .replace(/"%\d+\s+[^"]*"|'%\d+\s+[^']*'/g, ' ')
            .replace(/\[[^\]]+\]/g, ' ')
            .replace(/[_:;,.!?(){}[\]"'`~@#$%^&*+=\\/|-]/g, ' ')
            .replace(GHERKIN_KEYWORD_PREFIX_REGEX, '')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/ё/g, 'е')
            .toLocaleLowerCase();
    }

    private stemSemanticToken(token: string): string {
        let stem = token.toLocaleLowerCase().replace(/ё/g, 'е');
        if (stem.length < 4) {
            return stem;
        }

        // Lightweight EN stemming.
        const englishSuffixes = ['ings', 'ing', 'edly', 'ed', 'ies', 'es', 's'];
        for (const suffix of englishSuffixes) {
            if (stem.length > suffix.length + 2 && stem.endsWith(suffix)) {
                stem = stem.slice(0, -suffix.length);
                break;
            }
        }

        // Lightweight RU stemming for frequent inflection endings.
        const russianLongSuffixes = [
            'иями', 'ями', 'ами', 'ого', 'ему', 'ому', 'ыми', 'ими', 'ого', 'его',
            'аться', 'яться', 'иться', 'ться', 'ется', 'ится', 'лась', 'лись', 'лся'
        ];
        for (const suffix of russianLongSuffixes) {
            if (stem.length > suffix.length + 2 && stem.endsWith(suffix)) {
                stem = stem.slice(0, -suffix.length);
                return stem;
            }
        }

        const russianShortSuffixes = [
            'ов', 'ев', 'ом', 'ем', 'ам', 'ям', 'ах', 'ях',
            'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
            'ых', 'их', 'ую', 'юю', 'а', 'я', 'ы', 'и', 'о', 'е', 'у', 'ю'
        ];
        for (const suffix of russianShortSuffixes) {
            if (stem.length > suffix.length + 2 && stem.endsWith(suffix)) {
                stem = stem.slice(0, -suffix.length);
                break;
            }
        }

        return stem;
    }

    private extractSemanticSearchTokens(text: string): string[] {
        const tokens = this.normalizeSemanticSearchText(text)
            .split(/\s+/)
            .map(token => token.trim())
            .filter(token => token.length >= 2);

        const result = new Set<string>();
        for (const token of tokens) {
            result.add(token);
            const stem = this.stemSemanticToken(token);
            if (stem && stem.length >= 2) {
                result.add(stem);
            }
            this.appendSemanticSynonyms(result, token);
            if (stem && stem.length >= 2) {
                this.appendSemanticSynonyms(result, stem);
            }
        }

        return Array.from(result.values());
    }

    private appendSemanticSynonyms(target: Set<string>, token: string): void {
        const normalizedToken = normalizeSemanticSynonymToken(token);
        if (!normalizedToken || normalizedToken.length < 2) {
            return;
        }

        const synonyms = SEMANTIC_SYNONYM_INDEX.get(normalizedToken);
        if (!synonyms || synonyms.length === 0) {
            return;
        }

        synonyms.forEach(value => {
            if (!value || value.length < 2) {
                return;
            }
            target.add(value);
            const stem = this.stemSemanticToken(value);
            if (stem && stem.length >= 2) {
                target.add(stem);
            }
        });
    }

    private extractSemanticStepQuery(input: string): string | null {
        const trimmed = input.trimStart();
        if (!trimmed.startsWith(SEMANTIC_STEP_PREFIX)) {
            return null;
        }
        return trimmed.substring(SEMANTIC_STEP_PREFIX.length).trim();
    }

    private calculateSemanticVectorScores(
        state: GherkinCompletionState,
        queryTokens: string[]
    ): Map<number, number> {
        const cacheKey = queryTokens.join(' ');
        const cached = state.vectorScoreCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const scoresByEntry = new Map<number, number>();
        if (queryTokens.length === 0 || state.semanticEntries.length === 0 || state.idfByTerm.size === 0) {
            return scoresByEntry;
        }

        const weightedQueryTerms = new Map<string, number>();
        const uniqueQueryTerms = Array.from(new Set(queryTokens));

        uniqueQueryTerms.forEach(term => {
            if (!term || term.length < 2) {
                return;
            }

            const hasExactTerm = state.idfByTerm.has(term);
            if (state.idfByTerm.has(term)) {
                weightedQueryTerms.set(term, Math.max(weightedQueryTerms.get(term) || 0, 1));
            }

            if (term.length >= 3) {
                const prefixKey = term.slice(0, Math.min(6, term.length));
                const prefixCandidates = state.termsByPrefix.get(prefixKey) || [];
                let added = 0;
                for (const candidate of prefixCandidates) {
                    if (!candidate.startsWith(term) || candidate === term) {
                        continue;
                    }
                    const expansionWeight = hasExactTerm ? 0.35 : 0.6;
                    weightedQueryTerms.set(candidate, Math.max(weightedQueryTerms.get(candidate) || 0, expansionWeight));
                    added++;
                    if (added >= 24) {
                        break;
                    }
                }
            }
        });

        if (weightedQueryTerms.size === 0) {
            return scoresByEntry;
        }

        let queryNormSquared = 0;
        weightedQueryTerms.forEach((queryWeight, term) => {
            const idf = state.idfByTerm.get(term) || 0;
            if (idf <= 0 || queryWeight <= 0) {
                return;
            }

            const queryTermWeight = queryWeight * idf;
            queryNormSquared += queryTermWeight * queryTermWeight;

            const dotContribution = queryTermWeight * idf;
            const postings = state.postingsByTerm.get(term) || [];
            for (const entryIndex of postings) {
                scoresByEntry.set(entryIndex, (scoresByEntry.get(entryIndex) || 0) + dotContribution);
            }
        });

        if (queryNormSquared <= 0) {
            return new Map<number, number>();
        }

        const queryNorm = Math.sqrt(queryNormSquared);
        const cosineScores = new Map<number, number>();

        scoresByEntry.forEach((dotProduct, entryIndex) => {
            const entryNorm = state.semanticEntries[entryIndex]?.semanticNorm || 0;
            if (entryNorm <= 0) {
                return;
            }
            const cosineScore = dotProduct / (queryNorm * entryNorm);
            if (cosineScore > 0) {
                cosineScores.set(entryIndex, Math.min(1, cosineScore));
            }
        });

        state.vectorScoreCache.set(cacheKey, cosineScores);
        if (state.vectorScoreCache.size > 300) {
            const firstKey = state.vectorScoreCache.keys().next().value;
            if (typeof firstKey === 'string') {
                state.vectorScoreCache.delete(firstKey);
            }
        }

        return cosineScores;
    }

    private getSemanticStepScore(
        state: GherkinCompletionState,
        entry: SemanticStepEntry,
        normalizedQuery: string,
        queryTokens: string[],
        vectorScore: number
    ): number {
        if (!normalizedQuery) {
            return 0.2;
        }

        const stepMatch = this.fuzzyMatch(entry.stepSearchText, normalizedQuery);
        const descriptionMatch = this.fuzzyMatch(entry.descriptionSearchText, normalizedQuery);
        const bestFuzzy = Math.max(stepMatch.score, descriptionMatch.score * 1.15);

        let tokenScore = 0;
        if (queryTokens.length > 0 && entry.tokenSet.size > 0) {
            const uniqueQueryTerms = new Set(queryTokens.filter(term => term.length >= 2));
            const matchableQueryTerms = new Set<string>();
            uniqueQueryTerms.forEach(term => {
                if (entry.tokenSet.has(term) || state.idfByTerm.has(term)) {
                    matchableQueryTerms.add(term);
                    return;
                }

                if (term.length < 3) {
                    return;
                }
                const prefixKey = term.slice(0, Math.min(6, term.length));
                const prefixCandidates = state.termsByPrefix.get(prefixKey) || [];
                if (prefixCandidates.some(candidate => candidate.startsWith(term) && candidate !== term)) {
                    matchableQueryTerms.add(term);
                }
            });

            const denominator = matchableQueryTerms.size > 0 ? matchableQueryTerms.size : uniqueQueryTerms.size;
            let matchedTokens = 0;
            uniqueQueryTerms.forEach(term => {
                if (entry.tokenSet.has(term)) {
                    matchedTokens++;
                }
            });
            tokenScore = denominator > 0 ? matchedTokens / denominator : 0;
        }

        const containsPhrase =
            entry.stepSearchText.includes(normalizedQuery) ||
            entry.descriptionSearchText.includes(normalizedQuery);

        let score = bestFuzzy * 0.4 + tokenScore * 0.35 + vectorScore * 0.75;
        if (containsPhrase) {
            score += 0.1;
        }

        return Math.min(1, score);
    }

    private buildSemanticStepCompletionList(
        state: GherkinCompletionState,
        position: vscode.Position,
        indentation: string,
        semanticQuery: string,
        typedSemanticInput: string,
        preferredLanguage: ScenarioLanguage,
        typedKeyword: string,
        includeClosingKeyword = true
    ): vscode.CompletionList {
        // Re-query semantic results as user types so relevance does not depend on
        // whether a trailing space/trigger character was entered.
        const completionList = new vscode.CompletionList<vscode.CompletionItem>([], true);
        if (state.semanticEntries.length === 0) {
            return completionList;
        }

        const normalizedQuery = this.normalizeSemanticSearchText(semanticQuery);
        const queryTokens = this.extractSemanticSearchTokens(normalizedQuery);
        const vectorScores = this.calculateSemanticVectorScores(state, queryTokens);
        const rawFilterKey = (typedSemanticInput || '').trim();
        const normalizedFilterKey = this.normalizeSemanticSearchText(rawFilterKey);

        const candidateIndices = new Set<number>();
        if (!normalizedQuery) {
            for (let index = 0; index < Math.min(60, state.semanticEntries.length); index++) {
                candidateIndices.add(index);
            }
        } else {
            vectorScores.forEach((_score, entryIndex) => {
                candidateIndices.add(entryIndex);
            });

            if (candidateIndices.size === 0) {
                state.semanticEntries.forEach((entry, entryIndex) => {
                    if (entry.stepSearchText.includes(normalizedQuery) || entry.descriptionSearchText.includes(normalizedQuery)) {
                        candidateIndices.add(entryIndex);
                    }
                });
            }

            if (candidateIndices.size === 0) {
                for (let index = 0; index < Math.min(120, state.semanticEntries.length); index++) {
                    candidateIndices.add(index);
                }
            }
        }

        const ranked = Array.from(candidateIndices.values())
            .map(entryIndex => {
                const entry = state.semanticEntries[entryIndex];
                return {
                    entryIndex,
                    entry,
                    languageBucket: entry.language === preferredLanguage ? 0 : 1,
                    score: this.getSemanticStepScore(
                        state,
                        entry,
                        normalizedQuery,
                        queryTokens,
                        vectorScores.get(entryIndex) || 0
                    )
                };
            })
            .filter(item => item.languageBucket === 0)
            .filter(item => normalizedQuery.length === 0 || item.score >= 0.2)
            .sort((left, right) => {
                return right.score - left.score || left.entry.kindBucket - right.entry.kindBucket;
            })
            .slice(0, 20);

        ranked.forEach((result, index) => {
            const baseItem = result.entry.item;
            const itemFullText = result.entry.itemText;
            const definition = state.definitionByItem.get(baseItem);
            const scenarioCallKeyword = getScenarioCallKeyword(preferredLanguage);
            const isCallableScenario = definition?.kind === 'nestedScenario'
                || definition?.kind === 'exportScenario';
            const completionText = isCallableScenario
                ? buildCallableDefinitionText(itemFullText, typedKeyword, scenarioCallKeyword)
                : itemFullText;
            const completionLabel: vscode.CompletionItemLabel | string = typeof baseItem.label === 'string'
                ? completionText
                : { ...baseItem.label, label: completionText };
            const completionItem = new vscode.CompletionItem(completionLabel, baseItem.kind);
            completionItem.documentation = baseItem.documentation;
            completionItem.detail = baseItem.detail
                ? `${baseItem.detail} · ${vscode.l10n.t('semantic match')}`
                : vscode.l10n.t('semantic match');

            const replacementRange = new vscode.Range(
                position.line,
                indentation.length,
                position.line,
                position.character
            );
            completionItem.range = replacementRange;
            completionItem.insertText = definition?.kind === 'nestedScenario'
                ? this.buildNestedScenarioCompletionInsertText(
                    definition,
                    typedKeyword || scenarioCallKeyword
                )
                : definition?.kind === 'exportScenario'
                    ? this.buildExportScenarioCompletionInsertText(
                        definition,
                        completionText,
                        indentation,
                        result.entry.language,
                        includeClosingKeyword
                    )
                    : definition
                        ? this.buildStepCompletionInsertText(
                            definition,
                            itemFullText,
                            indentation,
                            result.entry.language,
                            baseItem.insertText,
                            includeClosingKeyword
                        )
                        : this.cloneCompletionInsertText(baseItem.insertText, itemFullText);
            if (completionItem.insertText instanceof vscode.SnippetString) {
                completionItem.command = {
                    title: vscode.l10n.t('Suggest'),
                    command: FORM_EXPLORER_INITIAL_SUGGEST_COMMAND
                };
            }
            completionItem.filterText = [
                rawFilterKey,
                normalizedFilterKey,
                normalizedQuery,
                result.entry.stepSearchText,
                result.entry.descriptionSearchText,
                completionText
            ].filter(Boolean).join(' ');
            completionItem.sortText = `0${result.languageBucket}${(1 - result.score).toFixed(4)}${result.entry.kindBucket}_${index.toString().padStart(2, '0')}`;
            completionList.items.push(completionItem);
        });

        return completionList;
    }

    /**
     * Выполняет нечеткое сопоставление шаблона и введенного текста
     * @param pattern Шаблон для сравнения
     * @param input Введенный пользователем текст
     * @returns Объект с флагом соответствия и оценкой совпадения (0-1)
     */
    private fuzzyMatch(pattern: string, input: string): { matched: boolean, score: number } {
        const patternLower = pattern.toLowerCase();
        const inputLower = input.toLowerCase();

        if (!inputLower) {
            return { matched: true, score: 0.1 };
        }

        // 1. Точное совпадение начала строки
        if (patternLower.startsWith(inputLower)) {
            // Чем длиннее совпадение относительно общей длины шаблона, тем выше оценка
            return { matched: true, score: 0.8 + (inputLower.length / patternLower.length) * 0.2 }; // Score 0.8 to 1.0
        }

        // 2. Ввод является подстрокой шаблона (не обязательно с начала)
        if (patternLower.includes(inputLower)) {
            const startIndex = patternLower.indexOf(inputLower);
            // Оценка выше, если подстрока длиннее и ближе к началу
            return { matched: true, score: 0.6 + (inputLower.length / patternLower.length) * 0.1 - (startIndex / patternLower.length) * 0.1 }; // Score ~0.5 to ~0.7
        }

        // 3. Сопоставление по словам
        const patternWords = patternLower.split(/\s+/).filter(w => w.length > 0);
        const inputWords = inputLower.split(/\s+/).filter(w => w.length > 0);

        if (inputWords.length === 0) { // Если ввод есть, но не разделяется на слова (например, одно слово без пробелов)
             for (const pWord of patternWords) {
                 if (pWord.startsWith(inputLower)) {
                     return {matched: true, score: 0.55}; // Если одно из слов шаблона начинается с введенного текста
                 }
             }
             return { matched: false, score: 0 }; // Если одиночное слово ввода не найдено как начало ни одного слова шаблона
        }

        let matchedWordCount = 0;
        let firstMatchInPatternIndex = -1;
        let lastMatchInPatternIndex = -1;
        let orderMaintained = true;
        let currentPatternWordIndex = -1;

        for (let i = 0; i < inputWords.length; i++) {
            const inputWord = inputWords[i];
            let foundThisWord = false;
            for (let j = currentPatternWordIndex + 1; j < patternWords.length; j++) {
                const patternWord = patternWords[j];
                if (patternWord.startsWith(inputWord)) {
                    matchedWordCount++;
                    if (firstMatchInPatternIndex === -1) {
                        firstMatchInPatternIndex = j;
                    }
                    lastMatchInPatternIndex = j;
                    currentPatternWordIndex = j; // Для проверки порядка
                    foundThisWord = true;
                    break;
                }
            }
            if (!foundThisWord && i > 0) { // Если не первое слово ввода не найдено, порядок нарушен
                orderMaintained = false;
            }
        }

        if (matchedWordCount > 0) {
            const matchRatio = matchedWordCount / inputWords.length; // Насколько полно совпали слова ввода
            let score = 0.3 + (matchRatio * 0.2); // Базовая оценка за совпадение слов (0.3 до 0.5)

            if (orderMaintained && matchedWordCount === inputWords.length) {
                score += 0.1; // Бонус за полный порядок
                if (firstMatchInPatternIndex === 0) {
                    score += 0.05; // Небольшой бонус, если совпадение началось с первого слова шаблона
                }
            }
            // Учитываем "плотность" совпавших слов в шаблоне
            if (lastMatchInPatternIndex !== -1 && firstMatchInPatternIndex !== -1 && matchedWordCount > 1) {
                const spread = lastMatchInPatternIndex - firstMatchInPatternIndex + 1;
                score += (matchedWordCount / spread) * 0.05; // Бонус за "кучность"
            }

            return { matched: true, score: Math.min(score, 0.65) }; // Ограничиваем максимальную оценку для этого типа совпадения
        }

        return { matched: false, score: 0 };
    }

    private isFeatureDocument(document: vscode.TextDocument): boolean {
        return document.fileName.toLowerCase().endsWith('.feature');
    }

    private buildControlFlowCompletions(
        document: vscode.TextDocument,
        position: vscode.Position,
        insertionContext: NonNullable<ReturnType<typeof getGherkinInsertionContext>>,
        compiler?: { lines: string[]; line: number; scanned: ReturnType<typeof scanCompilerLines> }
    ): vscode.CompletionItem[] {
        const line = document.lineAt(position.line).text;
        const match = /^([ \t]*)(#?[A-Za-zА-Яа-яЁё]*)$/u.exec(line.slice(0, position.character));
        if (!match || (!match[2] && line.trim())) {
            return [];
        }

        const prefix = match[2].toLowerCase();
        const suffixLength = /^[A-Za-zА-Яа-яЁё]*/u.exec(line.slice(position.character))?.[0].length ?? 0;
        const range = new vscode.Range(position.line, match[1].length, position.line, position.character + suffixLength);
        const missingIndent = !line.trim() ? insertionContext.indentation.slice(match[1].length) : '';
        const items: vscode.CompletionItem[] = [];
        const directive = prefix.startsWith('#');
        const candidates = CONDITIONAL_BRANCHES.filter(entry => (directive ? [entry.preprocessor] : [entry.en, entry.ru])
            .some(label => label.toLowerCase().startsWith(prefix)));
        if (candidates.length) {
            const branch = compiler
                ? conditionalBranchContext(compiler.lines, compiler.line, false, compiler.scanned)
                : conditionalBranchContext(document.getText().split(/\r\n|\r|\n/u), position.line, true);
            if (branch && directive === (branch.dialect === 'preprocessor')) {
                // Auto-indentation normally puts the cursor one level deeper than the If.
                const realign = branch.indentation !== match[1];
                const indent = realign ? branch.indentation : '';
                const english = branch.dialect === 'en';
                for (const entry of candidates) {
                    const label = entry[branch.dialect];
                    if (!label.toLowerCase().startsWith(prefix) || (entry.en === 'Else' && !branch.allowElse)) { continue; }
                    const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Keyword);
                    item.range = realign ? new vscode.Range(position.line, 0, position.line, position.character + suffixLength) : range;
                    item.sortText = `00!${label}`;
                    item.documentation = directive
                        ? vscode.l10n.t('Build-time preprocessor directive. The condition is evaluated by the 1C compiler.')
                        : english ? entry.descriptionEn : entry.descriptionRu;
                    item.insertText = entry.en === 'ElseIf'
                        ? new vscode.SnippetString(`${indent}${label} \${1:${english ? 'condition' : 'условие'}} ${english ? 'Then' : 'Тогда'}`)
                        : `${indent}${label}`;
                    items.push(item);
                }
            }
        }
        if (compiler) {
            const labels = directive ? ['#Если', '#КонецЕсли'] : ['Return', 'Возврат'];
            for (const label of labels) {
                if (!label.toLowerCase().startsWith(prefix)) { continue; }
                const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Keyword);
                item.range = range;
                item.sortText = `000${label}`;
                item.documentation = vscode.l10n.t(label.startsWith('#')
                    ? 'Build-time preprocessor directive. The condition is evaluated by the 1C compiler.'
                    : 'Set the output variable name for a parameter of the preceding nested scenario.');
                item.insertText = label === '#Если'
                    ? new vscode.SnippetString('#Если ${1:условие} Тогда\n    $0\n#КонецЕсли')
                    : directive ? label : new vscode.SnippetString(`${missingIndent}${label} \${1:Parameter}`);
                items.push(item);
            }
        }
        for (const entry of CONTROL_FLOW_COMPLETIONS) {
            if ('yamlOnly' in entry && !compiler) {
                continue;
            }
            for (const language of ['en', 'ru'] as const) {
                const label = entry[language];
                if (!label.toLowerCase().startsWith(prefix)) {
                    continue;
                }
                const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Keyword);
                item.range = range;
                item.documentation = language === 'ru' ? entry.descriptionRu : entry.descriptionEn;
                item.sortText = `00${language === insertionContext.language ? '0' : '1'}${label}`;
                if (entry.en === 'Try' && compiler) {
                    const branch = language === 'ru' ? 'Исключение' : 'Except';
                    const closing = getBlockClosingKeyword('Try', language);
                    item.insertText = new vscode.SnippetString(
                        `${missingIndent}${label}\n${missingIndent}    $1\n${missingIndent}${branch}\n${missingIndent}    $0\n${missingIndent}${closing}`
                    );
                } else {
                    item.insertText = `${missingIndent}${label}`;
                }
                items.push(item);
            }
        }
        return items;
    }

    private buildCompilerParameterCompletions(
        document: vscode.TextDocument, position: vscode.Position, lines: readonly string[], line: number,
        view: ProjectDefinitionView
    ): vscode.CompletionList | null {
        const prefix = document.lineAt(position.line).text.slice(0, position.character);
        const returned = /^\s*(?:Return|Возврат)\s+([\wА-Яа-яЁё-]*)$/iu.exec(prefix);
        const aliased = /^\s*(?:Return|Возврат)\s+[\wА-Яа-яЁё-]+\s+(?:as|как)\s+([\wА-Яа-яЁё-]*)$/iu.exec(prefix);
        const output = /^\s*[\wА-Яа-яЁё-]+\s*=\s*([\wА-Яа-яЁё-]*)$/u.exec(prefix);
        if (!returned && !aliased && !output) { return null; }
        const call = findCompilerScenarioCall(lines, line);
        const definition = view.all.find(item => item.kind === 'nestedScenario' && item.template.toLowerCase() === call?.toLowerCase());
        if (!definition) { return null; }
        const typed = (returned ?? aliased ?? output)![1];
        const names = returned ? definition.parameters.map(parameter => parameter.name)
            : this.collectScenarioVariableDefinitionsBeforeLine(document, position.line, 'saved').map(variable => variable.name);
        const items = names.filter(name => name.toLowerCase().startsWith(typed.toLowerCase())).map(name => {
            const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Variable);
            item.range = new vscode.Range(position.line, position.character - typed.length, position.line, position.character);
            item.insertText = name;
            item.documentation = vscode.l10n.t(returned ? 'Returned scenario parameter' : 'Saved variable');
            return item;
        });
        return new vscode.CompletionList(items, false);
    }

    private buildFeatureStructureCompletions(
        document: vscode.TextDocument,
        position: vscode.Position
    ): vscode.CompletionList | null {
        if (!this.isFeatureDocument(document)) {
            return null;
        }

        const language = getScenarioLanguageForDocument(document);
        const sourceBeforeCursor = Array.from({ length: position.line }, (_, line) =>
            document.lineAt(line).text
        ).join('\n');
        const hasFeature = /^\s*(?:Feature|Functionality|Функциональность|Функционал|Функция)\s*:/imu.test(sourceBeforeCursor);
        const hasBackground = /^\s*(?:Background|Предыстория|Контекст)\s*:/imu.test(sourceBeforeCursor);
        const isOutline = /^\s*(?:Scenario Outline|Scenario Template|Структура сценария|Шаблон сценария)\s*:/imu
            .test(sourceBeforeCursor);
        const definitions = language === 'ru'
            ? [
                ...(!hasFeature ? [{ label: 'Функциональность', snippet: 'Функциональность: ${1:Название}\n\n${0}' }] : []),
                ...(hasFeature ? [
                    { label: 'Сценарий', snippet: 'Сценарий: ${1:Название}\n    ${0}' },
                    { label: 'Структура сценария', snippet: 'Структура сценария: ${1:Название}\n    ${0}' },
                    ...(!hasBackground ? [{ label: 'Предыстория', snippet: 'Предыстория:\n    ${0}' }] : []),
                    ...(isOutline ? [{ label: 'Примеры', snippet: 'Примеры:\n    | ${1:Параметр} |\n    | ${0} |' }] : [])
                ] : [])
            ]
            : [
                ...(!hasFeature ? [{ label: 'Feature', snippet: 'Feature: ${1:Name}\n\n${0}' }] : []),
                ...(hasFeature ? [
                    { label: 'Scenario', snippet: 'Scenario: ${1:Name}\n    ${0}' },
                    { label: 'Scenario Outline', snippet: 'Scenario Outline: ${1:Name}\n    ${0}' },
                    ...(!hasBackground ? [{ label: 'Background', snippet: 'Background:\n    ${0}' }] : []),
                    ...(isOutline ? [{ label: 'Examples', snippet: 'Examples:\n    | ${1:Parameter} |\n    | ${0} |' }] : [])
                ] : [])
            ];
        if (definitions.length === 0) {
            return null;
        }

        const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
        const startCharacter = linePrefix.search(/\S/u);
        const range = new vscode.Range(
            position.line,
            startCharacter < 0 ? position.character : startCharacter,
            position.line,
            position.character
        );
        const items = definitions.map(({ label, snippet }, index) => {
            const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Keyword);
            item.insertText = new vscode.SnippetString(snippet);
            item.range = range;
            item.sortText = `0${String(index).padStart(2, '0')}${label}`;
            return item;
        });
        return new vscode.CompletionList(items, false);
    }

    /**
     * Нормализует переносы строк, удаляя лишние пустые строки
     */
    private normalizeLineBreaks(text: string): string {
        return text.replace(/\n\s*\n/g, '\n').trim();
    }

    private getScenarioParameterDefaults(document: vscode.TextDocument): Map<string, string> {
        const key = document.uri.toString();
        const cached = this.scenarioDefaultsByDocument.get(key);
        if (cached && cached.version === document.version) {
            return cached.defaults;
        }

        const defaults = parseScenarioParameterDefaults(document.getText());
        this.scenarioDefaultsByDocument.set(key, {
            version: document.version,
            defaults
        });
        return defaults;
    }

}
