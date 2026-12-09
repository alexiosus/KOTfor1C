import { kotWorkspace } from './kotInteraction';
﻿import * as vscode from 'vscode';
import { getTranslator } from './localization';
import * as path from 'path';
import { TestInfo } from './types';
import {
    resolveScenarioByName,
    type ScenarioCatalogProvider
} from './scenarioCatalog';
import {
    buildVariableReferenceText,
    extractSavedVariableFromStepLine,
    formatVariableValueForDisplay,
    findVariableReferenceAtPosition,
    SavedVariableDefinition
} from './completionProvider';
import {
    extractScenarioParameterNameFromText,
    parseScenarioParameterDefinitions
} from './scenarioParameterUtils';
import { StepSuggestionIndex } from './stepSuggestionIndex';
import { scanCompilerLines, stepHasDocString } from './scenarioCompilerSyntax';
import { PreparedStepStateCache } from './preparedStepStateCache';
import type {
    ProjectDefinition,
    ProjectDefinitionMatch,
    ProjectDefinitionResolution
} from './projectDefinition';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

// Интерфейс для хранения определений шагов и их описаний
interface StepDefinition {
    pattern: string;      // Оригинальный шаблон с плейсхолдерами
    firstLine: string;    // Только первая строка шаблона
    segments: string[];   // Шаблон, разбитый на сегменты между плейсхолдерами
    description: string;  // Описание шага
    startsWithPlaceholder: boolean;
    // Новые поля для мультиязычности
    russianPattern?: string;      // Русский шаблон
    russianFirstLine?: string;    // Первая строка русского шаблона
    russianSegments?: string[];   // Сегменты русского шаблона
    russianDescription?: string;  // Русское описание
    russianStartsWithPlaceholder?: boolean;
}

const PLACEHOLDER_REGEX = /"%\d+\s+[^"]*"|'%\d+\s+[^']*'/g;
const STEP_LITERAL_REGEX = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[[A-Za-zА-Яа-яЁё0-9_-]+\]/g;

interface ScenarioCacheProvider extends ScenarioCatalogProvider {
    isFailedFeatureLine?(documentUri: vscode.Uri, lineIndex: number): boolean;
}

interface ScenarioDescriptionInfo {
    hasKotMetadata: boolean;
    description: string;
}

interface ScenarioHoverCachedData {
    filesCount: number;
    descriptionInfo: ScenarioDescriptionInfo;
    expiresAt: number;
}

interface HoverStepState {
    readonly definitions: readonly StepDefinition[];
    readonly suggestions: StepSuggestionIndex;
    readonly regexByTemplate: Map<string, RegExp>;
}

export class DriveHoverProvider implements vscode.HoverProvider {
    private readonly preparedStepStates = new PreparedStepStateCache<HoverStepState>();
    private readonly stepStateRequestsByDocument = new Map<string, Promise<HoverStepState>>();
    private context: vscode.ExtensionContext;
    private readonly scenarioHoverCache = new Map<string, ScenarioHoverCachedData>();
    private readonly scenarioHoverCacheTtlMs = 8000;
    private hoverTranslator: ((message: string, ...args: string[]) => string) | null = null;
    private hoverTranslatorLanguageOverride: string | null = null;

    constructor(
        context: vscode.ExtensionContext,
        private readonly definitionResolver: ProjectDefinitionResolver,
        private readonly scenarioCacheProvider?: ScenarioCacheProvider,
        private readonly isRuntimeFailedLine?: (document: vscode.TextDocument, line: number) => boolean
    ) {
        this.context = context;

        this.context.subscriptions.push(
            this.definitionResolver.onDidChangeView(() => {
                this.preparedStepStates.clear();
                this.stepStateRequestsByDocument.clear();
            }),
            vscode.workspace.onDidSaveTextDocument(document => {
                const prefix = `${document.uri.toString()}\0`;
                for (const key of this.scenarioHoverCache.keys()) { if (key.startsWith(prefix)) { this.scenarioHoverCache.delete(key); } }
            }),
            vscode.workspace.onDidCreateFiles(() => {
                this.scenarioHoverCache.clear();
            }),
            vscode.workspace.onDidDeleteFiles(() => {
                this.scenarioHoverCache.clear();
            }),
            vscode.workspace.onDidRenameFiles(() => {
                this.scenarioHoverCache.clear();
            }),
            workspaceSettings.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration('kotTestToolkit.localization.languageOverride')) {
                    this.hoverTranslator = null;
                    this.hoverTranslatorLanguageOverride = null;
                }
            })
        );
    }

    /**
     * Проверяет, известен ли шаг по текущей библиотеке шагов.
     */
    public async isKnownStepLine(documentUri: vscode.Uri, lineText: string): Promise<boolean> {
        const trimmed = lineText.trim();
        if (!trimmed) {
            return false;
        }
        return (await this.definitionResolver.resolve(documentUri, trimmed)).kind !== 'missing';
    }

    /**
     * Подбирает ближайшие варианты шагов для текущей строки.
     */
    public async getStepSuggestions(
        documentUri: vscode.Uri,
        lineText: string,
        maxSuggestions: number = 3,
        shouldCancel: () => boolean = () => false
    ): Promise<string[]> {
        const state = await this.getStepState(documentUri);
        return state.suggestions.getSuggestions(lineText, maxSuggestions, shouldCancel);
    }

    private async getStepState(documentUri: vscode.Uri): Promise<HoverStepState> {
        const documentKey = documentUri.toString();
        const existing = this.stepStateRequestsByDocument.get(documentKey);
        if (existing) {
            return existing;
        }

        let request!: Promise<HoverStepState>;
        request = this.definitionResolver.getView(documentUri)
            .then(view => this.preparedStepStates.getOrCreate(
                view.identity,
                () => this.buildStepState(view.all)
            ))
            .finally(() => {
                setImmediate(() => {
                    if (this.stepStateRequestsByDocument.get(documentKey) === request) {
                        this.stepStateRequestsByDocument.delete(documentKey);
                    }
                });
            });
        this.stepStateRequestsByDocument.set(documentKey, request);
        return request;
    }

    private buildStepState(projectDefinitions: readonly ProjectDefinition[]): HoverStepState {
        const definitions: StepDefinition[] = [];
        for (const definition of projectDefinitions) {
            if (definition.template) {
                definitions.push(this.createStepDefinition(
                    definition.template,
                    definition.description ?? ''
                ));
            }
        }

        console.log(`[DriveHoverProvider] Prepared ${definitions.length} step definitions.`);
        return {
            definitions,
            suggestions: new StepSuggestionIndex(definitions),
            regexByTemplate: new Map<string, RegExp>()
        };
    }

    private createStepDefinition(pattern: string, description: string) {
        try {
            // Получаем только первую строку шаблона
            const lines = pattern.split(/\r?\n/);
            const firstLineOriginal = lines[0].trim();
            let cleanedPattern = pattern.replace(/\r?\n\s*/g, ' ').trim();
            
            const gherkinKeywords = /^(?:\*\s*)?(?:And|But|Then|When|Given|If|Но|Тогда|Затем|То|Когда|Если|И|К тому же|Также|Допустим|Дано|Пусть|А|Иначе)\s+/i;
            const firstLineWithoutKeywords = firstLineOriginal.replace(gherkinKeywords, '');

            const placeholderRegex = PLACEHOLDER_REGEX;
            
            // Заменяем каждый плейсхолдер уникальным маркером
            const markerPrefix = '__PLACEHOLDER_';
            let tempPattern = firstLineOriginal; // Используем оригинальную первую строку для сегментов
            let placeholderCount = 0; 
            
            // Проверяем, начинается ли строка (без Gherkin-ключевых слов) с плейсхолдера
            const startsWithPlaceholder = placeholderRegex.test(firstLineWithoutKeywords) && firstLineWithoutKeywords.match(placeholderRegex)!.index === 0;

            tempPattern = tempPattern.replace(placeholderRegex, () => {
                placeholderCount++;
                return `${markerPrefix}${placeholderCount}__`;
            });
            
            // Разбиваем шаблон по маркерам
            const segments = tempPattern.split(new RegExp(`${markerPrefix}\\d+__`));
            
            // Сохраняем сегменты шаблона для сопоставления
            return {
                pattern: cleanedPattern,
                firstLine: firstLineOriginal, // Сохраняем оригинальную первую строку
                segments,
                description,
                startsWithPlaceholder // Сохраняем флаг
            };
        } catch (error) {
            console.error(`[DriveHoverProvider] Ошибка обработки шаблона "${pattern}": ${error}`);
            return {
                pattern: pattern,
                firstLine: pattern,
                segments: [],
                description: description,
                startsWithPlaceholder: false
            };
        }
    }

    private createRussianStepDefinition(pattern: string, description: string) {
        try {
            const lines = pattern.split(/\r?\n/);
            const firstLineOriginal = lines[0].trim();
            let cleanedPattern = pattern.replace(/\r?\n\s*/g, ' ').trim();

            const gherkinKeywords = /^(?:\*\s*)?(?:And|But|Then|When|Given|If|Но|Тогда|Затем|То|Когда|Если|И|К тому же|Также|Допустим|Дано|Пусть|А|Иначе)\s+/i;
            const firstLineWithoutKeywords = firstLineOriginal.replace(gherkinKeywords, '');

            const placeholderRegex = PLACEHOLDER_REGEX;
            
            // Заменяем каждый плейсхолдер уникальным маркером
            const markerPrefix = '__PLACEHOLDER_';
            let tempPattern = firstLineOriginal; // Используем оригинальную первую строку для сегментов
            let placeholderCount = 0; 
            
            // Проверяем, начинается ли строка (без Gherkin-ключевых слов) с плейсхолдера
            const startsWithPlaceholder = placeholderRegex.test(firstLineWithoutKeywords) && firstLineWithoutKeywords.match(placeholderRegex)!.index === 0;

            tempPattern = tempPattern.replace(placeholderRegex, () => {
                placeholderCount++;
                return `${markerPrefix}${placeholderCount}__`;
            });
            
            // Разбиваем шаблон по маркерам
            const segments = tempPattern.split(new RegExp(`${markerPrefix}\\d+__`));
            
            return {
                russianPattern: cleanedPattern,
                russianFirstLine: firstLineOriginal,
                russianSegments: segments,
                russianDescription: description,
                russianStartsWithPlaceholder: startsWithPlaceholder
            };
        } catch (error) {
            console.error(`[DriveHoverProvider] Ошибка обработки русского шаблона "${pattern}": ${error}`);
            return {};
        }
    }

    private stripGherkinKeyword(text: string): string {
        const gherkinKeywords = /^(?:\*\s*)?(?:And|But|Then|When|Given|If|Но|Тогда|Затем|То|Когда|Если|И|К тому же|Также|Допустим|Дано|Пусть|А|Иначе)\s+/i;
        return text.trim().replace(gherkinKeywords, '').trim();
    }

    private escapeRegex(text: string): string {
        return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    private getTemplateRegex(template: string, regexByTemplate: Map<string, RegExp>): RegExp {
        const normalizedTemplate = this.stripGherkinKeyword(template);
        const cachedRegex = regexByTemplate.get(normalizedTemplate);
        if (cachedRegex) {
            return cachedRegex;
        }

        const placeholderToken = '__PLACEHOLDER_TOKEN__';
        const templateWithToken = normalizedTemplate.replace(PLACEHOLDER_REGEX, placeholderToken);
        const escapedTemplate = this.escapeRegex(templateWithToken);
        const regexPattern = escapedTemplate
            .replace(
                new RegExp(placeholderToken, 'g'),
                '(?:"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|\\[[A-Za-zА-Яа-яЁё0-9_-]+\\])'
            )
            .replace(/\s+/g, '\\s+');

        const regex = new RegExp(`^${regexPattern}$`, 'i');
        regexByTemplate.set(normalizedTemplate, regex);
        return regex;
    }

    private doesLineMatchTemplate(
        line: string,
        template: string,
        regexByTemplate: Map<string, RegExp>
    ): boolean {
        const normalizedLine = this.stripGherkinKeyword(line);
        if (!normalizedLine) {
            return false;
        }
        const regex = this.getTemplateRegex(template, regexByTemplate);
        return regex.test(normalizedLine);
    }

    private extractStepArgumentLiterals(line: string): string[] {
        const literals: string[] = [];
        let match: RegExpExecArray | null;
        const regex = new RegExp(STEP_LITERAL_REGEX.source, 'g');
        while ((match = regex.exec(line)) !== null) {
            literals.push(match[0]);
        }
        return literals;
    }

    private applyLineLiteralsToTemplate(template: string, literals: string[]): string {
        let literalIndex = 0;
        return template.replace(PLACEHOLDER_REGEX, (placeholder) => {
            if (literalIndex < literals.length) {
                return literals[literalIndex++];
            }
            return placeholder;
        });
    }
    
    private matchLineToPattern(
        line: string,
        stepDef: StepDefinition,
        regexByTemplate: Map<string, RegExp>
    ): boolean {
        if (this.doesLineMatchTemplate(line, stepDef.firstLine, regexByTemplate)) {
            return true;
        }
        if (
            stepDef.russianFirstLine
            && this.doesLineMatchTemplate(line, stepDef.russianFirstLine, regexByTemplate)
        ) {
            return true;
        }
        return false;
    }

    private parseScenarioCallNameFromLine(lineText: string): string | null {
        const match = lineText.match(/^\s*(?:\*\s*)?(And|И|Допустим)\s+(.+)$/i);
        if (!match || !match[2]) {
            return null;
        }

        // Strip inline comment tail (if any), then normalize.
        const rawName = match[2].replace(/\s+#.*$/, '').trim();
        if (!rawName || rawName.includes('"') || rawName.includes("'")) {
            return null;
        }

        return rawName;
    }

    private parseScenarioDescription(documentText: string): ScenarioDescriptionInfo {
        const lines = documentText.split(/\r\n|\r|\n/);
        let metadataStart = -1;

        for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
            const line = lines[lineIndex];
            if (line.trim() === 'KOTМетаданные:' && this.getIndent(line) === 0) {
                metadataStart = lineIndex;
                break;
            }
        }

        if (metadataStart === -1) {
            return { hasKotMetadata: false, description: '' };
        }

        let metadataEnd = lines.length;
        for (let lineIndex = metadataStart + 1; lineIndex < lines.length; lineIndex++) {
            const line = lines[lineIndex];
            const trimmed = line.trim();
            if (trimmed.length === 0 || trimmed.startsWith('#')) {
                continue;
            }
            if (this.getIndent(line) === 0 && /^[^:#][^:]*:\s*/.test(trimmed)) {
                metadataEnd = lineIndex;
                break;
            }
        }

        for (let lineIndex = metadataStart + 1; lineIndex < metadataEnd; lineIndex++) {
            const line = lines[lineIndex];
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
                continue;
            }

            const descriptionMatch = trimmed.match(/^Описание:\s*(.*)$/);
            if (!descriptionMatch) {
                continue;
            }

            const rawValue = (descriptionMatch[1] || '').trim();
            const descriptionIndent = this.getIndent(line);
            const descriptionContentIndent = descriptionIndent + 4;

            if (rawValue.startsWith('|') || rawValue.startsWith('>')) {
                const contentLines: string[] = [];
                for (let bodyLineIndex = lineIndex + 1; bodyLineIndex < metadataEnd; bodyLineIndex++) {
                    const bodyLine = lines[bodyLineIndex];
                    const bodyIndent = this.getIndent(bodyLine);
                    const bodyTrimmed = bodyLine.trim();

                    if (bodyTrimmed.length > 0 && bodyIndent <= descriptionIndent) {
                        break;
                    }

                    if (bodyTrimmed.length > 0 && bodyIndent < descriptionContentIndent) {
                        break;
                    }

                    const normalizedBodyLine = bodyLine.replace(/^\t+/, tabs => '    '.repeat(tabs.length));
                    if (normalizedBodyLine.length <= descriptionContentIndent) {
                        contentLines.push('');
                        continue;
                    }

                    const unindented = normalizedBodyLine.slice(descriptionContentIndent);
                    contentLines.push(unindented);
                }

                return {
                    hasKotMetadata: true,
                    description: this.normalizeKotDescriptionContent(contentLines.join('\n'))
                };
            }

            return {
                hasKotMetadata: true,
                description: this.normalizeKotDescriptionContent(this.parseInlineYamlScalar(rawValue))
            };
        }

        return { hasKotMetadata: true, description: '' };
    }

    private getIndent(line: string): number {
        const normalized = line.replace(/^\t+/, tabs => '    '.repeat(tabs.length));
        return (normalized.match(/^(\s*)/) || [''])[0].length;
    }

    private parseInlineYamlScalar(rawValue: string): string {
        const trimmed = rawValue.trim();
        if (!trimmed) {
            return '';
        }

        if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
            return trimmed.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\"/g, '"');
        }

        if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
            return trimmed.slice(1, -1).replace(/''/g, '\'');
        }

        return trimmed;
    }

    private normalizeKotDescriptionContent(rawValue: string): string {
        const trimmed = rawValue.trim();
        if (!trimmed) {
            return '';
        }

        const nonEmptyLines = trimmed
            .split(/\r\n|\r|\n/)
            .map(line => line.trim())
            .filter(line => line.length > 0);

        if (nonEmptyLines.length > 0 && nonEmptyLines.every(line => line === '-')) {
            return '';
        }

        return trimmed;
    }

    private async getScenarioDescriptionInfo(uri: vscode.Uri): Promise<ScenarioDescriptionInfo> {
        const openDoc = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
        if (openDoc) {
            return this.parseScenarioDescription(openDoc.getText());
        }

        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const text = Buffer.from(bytes).toString('utf-8');
            return this.parseScenarioDescription(text);
        } catch {
            return { hasKotMetadata: false, description: '' };
        }
    }

    private async countFilesInScenarioFilesFolder(uri: vscode.Uri): Promise<number> {
        const scenarioDirUri = vscode.Uri.file(path.dirname(uri.fsPath));
        const filesDirUri = vscode.Uri.joinPath(scenarioDirUri, 'files');

        try {
            await vscode.workspace.fs.stat(filesDirUri);
        } catch {
            return 0;
        }

        let count = 0;
        const stack: vscode.Uri[] = [filesDirUri];

        while (stack.length > 0) {
            const currentDir = stack.pop()!;
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(currentDir);
            } catch {
                continue;
            }

            for (const [name, type] of entries) {
                if (type === vscode.FileType.File) {
                    count++;
                    continue;
                }
                if (type === vscode.FileType.Directory) {
                    stack.push(vscode.Uri.joinPath(currentDir, name));
                }
            }
        }

        return count;
    }

    private async getScenarioHoverCachedData(testInfo: TestInfo): Promise<ScenarioHoverCachedData> {
        const key = `${testInfo.yamlFileUri.toString()}\0${testInfo.scenarioDescription ?? ''}`;
        const now = Date.now();
        const cached = this.scenarioHoverCache.get(key);
        if (cached && cached.expiresAt > now) {
            return cached;
        }

        const [descriptionInfo, filesCount] = await Promise.all([
            testInfo.scenarioDescription !== undefined
                ? Promise.resolve({ hasKotMetadata: true, description: testInfo.scenarioDescription })
                : this.getScenarioDescriptionInfo(testInfo.yamlFileUri),
            this.countFilesInScenarioFilesFolder(testInfo.yamlFileUri)
        ]);

        const refreshed: ScenarioHoverCachedData = {
            filesCount,
            descriptionInfo,
            expiresAt: now + this.scenarioHoverCacheTtlMs
        };
        this.scenarioHoverCache.set(key, refreshed);
        return refreshed;
    }

    private async getHoverTranslator(): Promise<(message: string, ...args: string[]) => string> {
        const languageOverride = workspaceSettings
            .getConfiguration('kotTestToolkit.localization')
            .get<string>('languageOverride') || 'System';

        if (!this.hoverTranslator || this.hoverTranslatorLanguageOverride !== languageOverride) {
            this.hoverTranslator = await getTranslator(this.context.extensionUri);
            this.hoverTranslatorLanguageOverride = languageOverride;
        }

        return this.hoverTranslator;
    }

    private async provideScenarioCallHover(lineText: string): Promise<vscode.Hover | null> {
        if (!this.scenarioCacheProvider) {
            return null;
        }

        const calledScenarioName = this.parseScenarioCallNameFromLine(lineText);
        if (!calledScenarioName) {
            return null;
        }

        const catalog = await this.scenarioCacheProvider.ensureFreshScenarioCatalog();
        const resolution = resolveScenarioByName(catalog, calledScenarioName);
        if (resolution.kind === 'missing') {
            return null;
        }

        const t = await this.getHoverTranslator();
        const nestedScenarioLabel = t('Nested scenario');
        const openScenarioLabel = t('Open scenario');
        const openScenarioCommandUri = `command:kotTestToolkit.openScenarioByName?${encodeURIComponent(JSON.stringify([calledScenarioName]))}`;

        if (resolution.kind === 'ambiguous') {
            const content = new vscode.MarkdownString();
            content.isTrusted = true;
            content.appendMarkdown(`**${nestedScenarioLabel}:** \`${calledScenarioName}\`\n\n`);
            content.appendMarkdown(`**${t('Multiple scenario definitions:')}**\n\n`);
            for (const scenario of resolution.scenarios) {
                content.appendMarkdown(`- \`${scenario.relativePath || scenario.yamlFileUri.fsPath}\`\n`);
            }
            content.appendMarkdown(`\n[${openScenarioLabel}](${openScenarioCommandUri})\n\n`);
            return new vscode.Hover(content);
        }

        const calledScenarioInfo = resolution.scenario;
        const hoverData = await this.getScenarioHoverCachedData(calledScenarioInfo);
        const parametersCount = calledScenarioInfo.parameters?.length ?? 0;
        const nestedScenariosCount = calledScenarioInfo.nestedScenarioNames?.length ?? 0;
        const filesValue = String(hoverData.filesCount);
        const paramsValue = String(parametersCount);
        const nestedValue = String(nestedScenariosCount);
        const attachedFilesLabel = t('Attached files');
        const parametersLabel = t('Parameters');
        const nestedScenariosLabel = t('Nested scenarios');
        const descriptionLabel = t('Description');
        const emptyLabel = t('Empty.');
        const missingKotMetadataLabel = t('KOT metadata block is missing.');
        const content = new vscode.MarkdownString();
        content.isTrusted = true;
        content.appendMarkdown(`**${nestedScenarioLabel}:** \`${calledScenarioName}\`\n\n`);
        content.appendMarkdown(`[${openScenarioLabel}](${openScenarioCommandUri})\n\n`);
        content.appendMarkdown(
            `**${attachedFilesLabel}:** \`${filesValue}\`  •  ` +
            `**${parametersLabel}:** \`${paramsValue}\`  •  ` +
            `**${nestedScenariosLabel}:** \`${nestedValue}\`\n\n`
        );

        if (!hoverData.descriptionInfo.hasKotMetadata) {
            content.appendMarkdown(`**${descriptionLabel}:** _${missingKotMetadataLabel}_\n\n`);
        } else if (!hoverData.descriptionInfo.description) {
            content.appendMarkdown(`**${descriptionLabel}:** _${emptyLabel}_\n\n`);
        } else {
            content.appendMarkdown(`**${descriptionLabel}:**\n\n`);
            this.appendCompactMultilineText(content, hoverData.descriptionInfo.description);
            content.appendMarkdown('\n\n');
        }

        return new vscode.Hover(content);
    }

    private collectScenarioVariableDefinitionsBeforeLine(
        document: vscode.TextDocument,
        lineExclusive: number,
        sourceFilter?: SavedVariableDefinition['source']
    ): SavedVariableDefinition[] {
        const variables: SavedVariableDefinition[] = [];
        const seen = new Set<string>();

        for (let line = lineExclusive - 1; line >= 0; line--) {
            const variable = extractSavedVariableFromStepLine(document.lineAt(line).text);
            if (!variable) {
                continue;
            }

            if (sourceFilter && variable.source !== sourceFilter) {
                continue;
            }

            const normalizedName = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalizedName)) {
                continue;
            }

            seen.add(normalizedName);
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
            console.warn('[DriveHoverProvider] Failed to load GlobalVars for hover:', error);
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
            const normalizedName = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalizedName)) {
                return;
            }
            seen.add(normalizedName);
            merged.push(variable);
        });

        secondVariables.forEach(variable => {
            const normalizedName = `${variable.source}:${variable.name.toLocaleLowerCase()}`;
            if (seen.has(normalizedName)) {
                return;
            }
            seen.add(normalizedName);
            merged.push(variable);
        });

        return merged;
    }

    private findScenarioBracketParameterAtPosition(
        lineText: string,
        character: number
    ): { name: string; startCharacter: number; endCharacter: number } | null {
        const parameterRegex = /\[[A-Za-zА-Яа-яЁё0-9_-]+\]/g;
        let match: RegExpExecArray | null;

        while ((match = parameterRegex.exec(lineText)) !== null) {
            const tokenText = match[0];
            const parameterName = extractScenarioParameterNameFromText(tokenText);
            if (!parameterName) {
                continue;
            }

            const startCharacter = match.index;
            const endCharacter = startCharacter + tokenText.length;
            if (character < startCharacter || character > endCharacter) {
                continue;
            }

            return {
                name: parameterName,
                startCharacter,
                endCharacter
            };
        }

        return null;
    }

    private async provideVariableHover(
        document: vscode.TextDocument,
        position: vscode.Position
    ): Promise<vscode.Hover | null> {
        const lineText = document.lineAt(position.line).text;
        const variableReference = findVariableReferenceAtPosition(lineText, position.character);
        if (!variableReference) {
            return null;
        }

        const scenarioLocalVariables = this.collectScenarioVariableDefinitionsBeforeLine(document, position.line, 'saved');
        const scenarioGlobalVariables = this.collectScenarioVariableDefinitionsBeforeLine(document, position.line, 'global');
        const managerGlobalVariables = await this.collectGlobalVariableDefinitions();
        const globalVariables = this.mergeVariableDefinitions(scenarioGlobalVariables, managerGlobalVariables);
        const availableVariables = variableReference.source === 'global'
            ? globalVariables
            : this.mergeVariableDefinitions(
                this.mergeVariableDefinitions(scenarioLocalVariables, scenarioGlobalVariables),
                globalVariables
            );
        const variable = availableVariables.find(candidate =>
            candidate.source === variableReference.source &&
            candidate.name.localeCompare(variableReference.name, undefined, { sensitivity: 'accent' }) === 0
        );

        if (!variable) {
            return null;
        }

        const t = await this.getHoverTranslator();
        const referenceText = buildVariableReferenceText(variable.name, variableReference.source);
        const title = variable.source === 'global'
            ? t('Global variable')
            : t('Saved variable');
        const content = new vscode.MarkdownString();
        const displayValue = formatVariableValueForDisplay(variable.value || ' ', variable.source);
        content.appendMarkdown(`**${title}:** \`${referenceText}\`\n\n`);
        this.appendVariableValueMarkdown(content, t('Value'), displayValue);

        return new vscode.Hover(
            content,
            new vscode.Range(
                position.line,
                variableReference.startCharacter,
                position.line,
                variableReference.endCharacter
            )
        );
    }

    private async provideScenarioParameterHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        metadata?: { uri: vscode.Uri; text: string }
    ): Promise<vscode.Hover | null> {
        const lineText = document.lineAt(position.line).text;
        const parameterReference = this.findScenarioBracketParameterAtPosition(lineText, position.character);
        if (!parameterReference) {
            return null;
        }

        const definitions = parseScenarioParameterDefinitions(metadata?.text ?? document.getText());
        const definition = definitions.get(parameterReference.name);
        if (!definition) {
            return null;
        }

        const t = await this.getHoverTranslator();
        const content = new vscode.MarkdownString();
        content.isTrusted = true;
        content.supportThemeIcons = true;
        content.appendMarkdown(`**${t('Scenario parameter')}:** \`[${definition.name}]\`\n\n`);

        if (definition.rawDefaultValue === null) {
            content.appendMarkdown(`**${t('Default value')}:** _${t('Default value is not defined in the parameter block.')}_`);
        } else if (!definition.rawDefaultValue.trim()) {
            content.appendMarkdown(`**${t('Default value')}:** _${t('Empty.')}_`);
        } else {
            this.appendVariableValueMarkdown(content, t('Default value'), definition.rawDefaultValue.trim());
        }

        if (definition.valueRange) {
            const editDefaultValueCommandUri = `command:kotTestToolkit.editScenarioParameterDefaultValue?${encodeURIComponent(JSON.stringify([
                (metadata?.uri ?? document.uri).toString(),
                definition.name
            ]))}`;
            content.appendMarkdown(`\n\n[$(edit) ${t('Edit default value')}](${editDefaultValueCommandUri})`);
        }

        return new vscode.Hover(
            content,
            new vscode.Range(
                position.line,
                parameterReference.startCharacter,
                position.line,
                parameterReference.endCharacter
            )
        );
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

    private parseYamlKeyLine(
        lineText: string
    ): { indent: number; key: string; keyStartCharacter: number; keyEndCharacter: number } | null {
        const match = lineText.match(/^(\s*)(-\s+)?([^:#][^:]*?):(?:\s.*)?$/);
        if (!match) {
            return null;
        }

        const key = match[3].trim();
        if (!key) {
            return null;
        }

        const baseIndent = match[1].replace(/\t/g, '    ').length;
        const listPrefix = match[2] || '';

        return {
            indent: baseIndent + listPrefix.length,
            key,
            keyStartCharacter: match[1].length + listPrefix.length,
            keyEndCharacter: match[1].length + listPrefix.length + match[3].length
        };
    }

    private getYamlKeyPathAtLine(
        document: vscode.TextDocument,
        lineIndex: number
    ): { path: string; range: vscode.Range } | null {
        const stack: Array<{ indent: number; key: string }> = [];
        let currentLineInfo: ReturnType<typeof this.parseYamlKeyLine> = null;

        for (let currentIndex = 0; currentIndex <= lineIndex; currentIndex++) {
            const lineInfo = this.parseYamlKeyLine(document.lineAt(currentIndex).text);
            if (!lineInfo) {
                continue;
            }

            while (stack.length > 0 && lineInfo.indent <= stack[stack.length - 1].indent) {
                stack.pop();
            }

            stack.push({ indent: lineInfo.indent, key: lineInfo.key });

            if (currentIndex === lineIndex) {
                currentLineInfo = lineInfo;
            }
        }

        if (!currentLineInfo || stack.length === 0) {
            return null;
        }

        return {
            path: stack.map(item => item.key).join('.'),
            range: new vscode.Range(
                lineIndex,
                currentLineInfo.keyStartCharacter,
                lineIndex,
                currentLineInfo.keyEndCharacter
            )
        };
    }

    private getYamlFieldHoverDescription(
        fieldPath: string,
        t: (message: string, ...args: string[]) => string
    ): string | null {
        const normalizedFieldPath = this.normalizeYamlFieldPath(fieldPath);

        switch (normalizedFieldPath) {
            case 'ТипФайла':
                return t('Identifies how the YAML file should be treated. `СборкаТекстовСценариев` uses this field to distinguish scenario files from test-setting files.');
            case 'ДанныеСценария':
                return t('Service header of the scenario. Stores the main metadata used by build, lookup and reporting.');
            case 'ДанныеСценария.UID':
                return t('Unique identifier of the scenario. Run settings and nested references are linked through this value.');
            case 'ДанныеСценария.Имя':
                return t('Human-readable scenario name. Used in snippets, diagnostics and scenario lookup.');
            case 'ДанныеСценария.Код':
                return t('Scenario code. Used in generated tags, JSON artifacts and some error messages.');
            case 'ДанныеСценария.Проект':
                return t('Project context of the scenario. In SPPR terms it corresponds to the owning project.');
            case 'ДанныеСценария.ФункцияСистемы':
                return t('Defines which system function the scenario belongs to. Used as semantic context for function scoping.');
            case 'ДанныеСценария.РазрешеноИспользоватьВДругихФункциях':
                return t('Controls whether the scenario may be called from scenarios belonging to another system function.');
            case 'ДанныеСценария.UIDФункцияСистемы':
                return t('GUID of the system function. `СборкаТекстовСценариев` uses it to restrict callable scenarios and templates to the same function.');
            case 'ДанныеСценария.ПрофильПользователя':
                return t('Default TestClient profile for the scenario. A test setting may override this value.');
            case 'ДанныеСценария.УровеньОтчета1':
                return t('Used for the generated `#report.feature` header in the assembled feature file.');
            case 'ДанныеСценария.УровеньОтчета2':
                return t('Used for the generated `#report.story` header in the assembled feature file.');
            case 'ПараметрыСценария':
                return t('Declares input and output parameters of the scenario.');
            case 'ПараметрыСценария.НомерСтроки':
                return t('Visual order of the scenario parameter in the header. Mainly used for stable editing and synchronization.');
            case 'ПараметрыСценария.Имя':
                return t('Scenario parameter name used in nested calls and substitutions like `[ParameterName]`.');
            case 'ПараметрыСценария.Значение':
                return t('Default parameter value used when the caller does not pass an explicit value.');
            case 'ПараметрыСценария.ТипПараметра':
                return t('Expected parameter type. KOT uses it in snippets and validations; SPPR stores it in the parameter table.');
            case 'ПараметрыСценария.ИсходящийПараметр':
                return t('Marks the parameter as output. Used when the scenario returns a value to the caller.');
            case 'ПараметрыСценария.НесколькоЗначений':
                return t('Marks that the parameter contains multiple values. SPPR can expand such values into several launch combinations.');
            case 'ВложенныеСценарии':
                return t('Stores references to called nested scenarios and their parameter mapping.');
            case 'ВложенныеСценарии.UIDВложенныйСценарий':
                return t('UID of the nested scenario referenced from this scenario header.');
            case 'ВложенныеСценарии.ИмяСценария':
                return t('Human-readable name of the nested scenario. Used by KOT for navigation and synchronization.');
            case 'ТекстСценария':
                return t('Main Gherkin body of the scenario.');
            case 'ДанныеТеста':
                return t('Service header of the test setting. Links the test configuration to a scenario and a target infobase.');
            case 'ДанныеТеста.UID':
                return t('Unique identifier of the test setting file.');
            case 'ДанныеТеста.Код':
                return t('Code of the test setting. Usually kept in sync with the main scenario code/name.');
            case 'ДанныеТеста.Имя':
                return t('Human-readable test setting name. Usually matches the main scenario name.');
            case 'ДанныеТеста.UIDСценария':
                return t('Links the test setting to the scenario by the scenario UID.');
            case 'ДанныеТеста.СценарийНаименование':
                return t('Stores the linked scenario name for convenience. KOT can synchronize it with `scen.yaml`.');
            case 'ДанныеТеста.ЭталоннаяБазаИмя':
                return t('Display name of the reference infobase. Useful for UI and manual reading, while SPPR lookup relies primarily on `ИдентификаторБазы`.');
            case 'ДанныеТеста.ИдентификаторБазы':
                return t('Identifier of the reference infobase in `bases.yaml`. SPPR uses it to resolve DT path, login and password for the selected profile.');
            case 'ДанныеТеста.ПрофильПользователя':
                return t('Overrides scenario `ПрофильПользователя` for this test setting. Has priority over the scenario value during build.');
            case 'ДанныеТеста.ПараметрыЗапуска':
                return t('Additional startup parameters for the test client. SPPR appends them to generated `ДопПараметры` in launch JSON.');
            case 'ПараметрыТеста':
                return t('Per-test parameter values and variations. They override or supplement `ПараметрыСценария` for this test setting.');
            case 'ПараметрыТеста.НомерСтроки':
                return t('Visual order of the test parameter row.');
            case 'ПараметрыТеста.Имя':
                return t('Name of the scenario parameter overridden by this test setting.');
            case 'ПараметрыТеста.Значение':
                return t('Concrete value or semicolon-separated set of values for this test run.');
            case 'ПараметрыТеста.ТипПараметра':
                return t('Declared parameter type for this test-specific value.');
            case 'ПараметрыТеста.ИсходящийПараметр':
                return t('Marks the test parameter as output if the scenario writes back into it.');
            case 'ПараметрыТеста.НесколькоЗначений':
                return t('Marks that this test parameter contains several values that should produce multiple combinations.');
            case 'KOTМетаданные':
                return t('KOT-specific metadata used by the extension UI. Not used by `СборкаТекстовСценариев`.');
            case 'KOTМетаданные.Описание':
                return t('Description shown by KOT in the UI and hovers. Not used by `СборкаТекстовСценариев`.');
            case 'KOTМетаданные.PhaseSwitcher':
                return t('Grouping metadata for Test Manager. Used by KOT, not by `СборкаТекстовСценариев`.');
            case 'KOTМетаданные.PhaseSwitcher.Tab':
                return t('Name of the Test Manager group for the main scenario.');
            case 'KOTМетаданные.PhaseSwitcher.OrderOnTab':
                return t('Sort order inside the Test Manager group.');
            case 'KOTМетаданные.PhaseSwitcher.Default':
                return t('Default checkbox value in Test Manager for this main scenario.');
            default:
                return null;
        }
    }

    private normalizeYamlFieldPath(fieldPath: string): string {
        const segments = fieldPath.split('.');
        if (segments.length < 2) {
            return fieldPath;
        }

        const collapseIndexedItemSegment = (
            rootName: string,
            knownChildFields: string[]
        ): string | null => {
            if (segments[0] !== rootName) {
                return null;
            }

            if (segments.length >= 3) {
                const secondSegment = segments[1];
                const thirdSegment = segments[2];
                if (knownChildFields.includes(thirdSegment) && !knownChildFields.includes(secondSegment)) {
                    return [rootName, ...segments.slice(2)].join('.');
                }
            }

            return fieldPath;
        };

        return collapseIndexedItemSegment('ПараметрыСценария', [
            'НомерСтроки',
            'Имя',
            'Значение',
            'ТипПараметра',
            'ИсходящийПараметр',
            'НесколькоЗначений'
        ]) ?? collapseIndexedItemSegment('ПараметрыТеста', [
            'НомерСтроки',
            'Имя',
            'Значение',
            'ТипПараметра',
            'ИсходящийПараметр',
            'НесколькоЗначений'
        ]) ?? collapseIndexedItemSegment('ВложенныеСценарии', [
            'UIDВложенныйСценарий',
            'ИмяСценария'
        ]) ?? fieldPath;
    }

    private async provideYamlFieldHover(
        document: vscode.TextDocument,
        position: vscode.Position
    ): Promise<vscode.Hover | null> {
        if (document.languageId !== 'yaml' && !document.fileName.toLowerCase().endsWith('.yaml')) {
            return null;
        }

        if (this.isInScenarioTextBlock(document, position)) {
            return null;
        }

        const keyPathInfo = this.getYamlKeyPathAtLine(document, position.line);
        if (!keyPathInfo) {
            return null;
        }

        const t = await this.getHoverTranslator();
        const normalizedPath = this.normalizeYamlFieldPath(keyPathInfo.path);
        const description = this.getYamlFieldHoverDescription(normalizedPath, t);
        if (!description) {
            return null;
        }

        const content = new vscode.MarkdownString();
        content.appendMarkdown(`**\`${normalizedPath}\`**\n\n`);
        content.appendMarkdown(description);

        return new vscode.Hover(content, keyPathInfo.range);
    }

    private getProjectDefinitionKindLabel(definition: ProjectDefinition): string {
        switch (definition.kind) {
            case 'userStep':
                return 'User step';
            case 'exportScenario':
                return 'Export scenario';
            case 'nestedScenario':
                return 'Nested scenario';
            default:
                return 'Built-in Vanessa step';
        }
    }

    private appendProjectDefinitionMatch(
        content: vscode.MarkdownString,
        match: ProjectDefinitionMatch,
        resourceUri: vscode.Uri,
        includeHeading: boolean
    ): boolean {
        const definition = match.definition;
        if (includeHeading) {
            content.appendMarkdown(`### ${this.getProjectDefinitionKindLabel(definition)}\n\n`);
        } else {
            content.appendMarkdown(`**${this.getProjectDefinitionKindLabel(definition)}**\n\n`);
        }
        content.appendMarkdown(`**Source:** \`${definition.sourceLabel}\`\n\n`);
        if (definition.category) {
            content.appendMarkdown(`**Category:** \`${definition.category}\`\n\n`);
        }
        if (definition.description) {
            content.appendMarkdown('**Description:**\n\n');
            this.appendCompactMultilineText(content, definition.description);
            content.appendMarkdown('\n\n');
        }
        if (definition.parameters.length > 0) {
            const valuesByIndex = new Map(match.arguments.map(argument => [argument.parameter.index, argument.value]));
            const parameters = definition.parameters.map(parameter => {
                const value = valuesByIndex.get(parameter.index);
                return value === undefined
                    ? `\`${parameter.name}\``
                    : `\`${parameter.name}\` = \`${value}\``;
            });
            content.appendMarkdown(`**Parameters:** ${parameters.join(', ')}\n\n`);
        }
        content.appendCodeblock(definition.usageExample ?? definition.template, 'gherkin');

        if (!definition.implementationLocation && !definition.definitionLocation) {
            return false;
        }
        const commandArgument = [{
            definitionId: definition.id,
            resourceUri: resourceUri.toString(),
            location: definition.implementationLocation ?? definition.definitionLocation
        }];
        const commandUri = `command:kotTestToolkit.openProjectDefinition?${encodeURIComponent(JSON.stringify(commandArgument))}`;
        content.appendMarkdown(`\n[Open definition](${commandUri})`);
        return true;
    }

    private renderProjectDefinitionHover(
        resolution: Exclude<ProjectDefinitionResolution, { kind: 'missing' }>,
        document: vscode.TextDocument,
        line: number,
        t: (message: string, ...args: string[]) => string
    ): vscode.Hover {
        const matches = resolution.kind === 'unique' ? [resolution.match] : resolution.matches;
        const content = new vscode.MarkdownString();
        if (resolution.kind === 'ambiguous') {
            content.appendMarkdown(`**Multiple project definitions (${matches.length})**\n\n`);
        }
        let hasCommandLink = false;
        matches.forEach((match, index) => {
            if (index > 0) {
                content.appendMarkdown('\n\n---\n\n');
            }
            hasCommandLink = this.appendProjectDefinitionMatch(
                content,
                match,
                document.uri,
                resolution.kind === 'ambiguous'
            ) || hasCommandLink;
        });
        const definition = resolution.kind === 'unique' ? resolution.match.definition : undefined;
        const link = encodeURIComponent(JSON.stringify([{ uri: document.uri.toString(), line, version: document.version,
            ...(definition ? { definitionId: definition.id,
                ...(/Scenario$/u.test(definition.kind) ? { location: definition.definitionLocation } : {}) } : {}) }]));
        content.appendMarkdown(`\n\n[${t('Open Step or Scenario in Library')}](command:kotTestToolkit.openEditorStepInLibrary?${link})`);
        content.isTrusted = { enabledCommands: ['kotTestToolkit.openEditorStepInLibrary', ...(hasCommandLink ? ['kotTestToolkit.openProjectDefinition'] : [])] };
        content.supportThemeIcons = true;
        return new vscode.Hover(content);
    }

    public async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Hover | null> {
        const yamlFieldHover = await this.provideYamlFieldHover(document, position);
        if (yamlFieldHover) {
            return yamlFieldHover;
        }

        const nativeMetadata = /(?:^|[\\/])scen\.feature$/u.test(document.fileName)
            ? await (await import('./spprScenarioFiles.js')).readNativeScenarioMetadata(document.uri) : undefined;
        const isFeatureDocument = this.isFeatureDocument(document) && !nativeMetadata;
        let isSupportedDocument = !!nativeMetadata || isFeatureDocument;
        if (!isSupportedDocument) {
            const { isScenarioYamlFile } = await import('./yamlValidator.js');
            isSupportedDocument = isScenarioYamlFile(document);
        }
        if (!isSupportedDocument) {
            return null;
        }

        // Показываем подсказки только в блоках текста сценария
        if (nativeMetadata ? scanCompilerLines(document.getText().split(/\r\n|\r|\n/u))[position.line]?.kind === 'comment' : !this.isInScenarioTextBlock(document, position)) {
            return null;
        }
        
        // Получаем текст строки
        const lineText = document.lineAt(position.line).text.trim();
        if (!lineText || lineText.startsWith('#') || lineText.startsWith('"""')) {
            return null;
        }

        const isTableRow = lineText.startsWith('|');

        if (!isTableRow && (isFeatureDocument && this.scenarioCacheProvider?.isFailedFeatureLine?.(document.uri, position.line)
            || this.isRuntimeFailedLine?.(document, position.line))) {
            return null;
        }

        const variableHover = await this.provideVariableHover(document, position);
        if (variableHover) {
            return variableHover;
        }

        if (!isFeatureDocument) {
            const scenarioParameterHover = await this.provideScenarioParameterHover(document, position, nativeMetadata);
            if (scenarioParameterHover) {
                return scenarioParameterHover;
            }
        }

        // Строки таблицы не содержат шагов — дальнейший поиск не нужен
        if (isTableRow) {
            return null;
        }

        const lines = document.getText().split(/\r\n|\r|\n/u);
        const scanned = scanCompilerLines(lines);
        if (scanned[position.line]?.kind !== 'code') { return null; }
        const resolution = await this.definitionResolver.resolve(document.uri, lineText, undefined, {
            compilerScenario: !isFeatureDocument, hasDocString: stepHasDocString(lines, scanned, position.line)
        });
        if (token.isCancellationRequested || resolution.kind === 'missing') {
            return null;
        }
        return this.renderProjectDefinitionHover(resolution, document, position.line, await this.getHoverTranslator());
    }

    private appendCompactMultilineText(markdown: vscode.MarkdownString, text: string): void {
        const normalized = text.replace(/\r\n|\r/g, '\n').trim();
        if (!normalized) {
            return;
        }

        const collapsedLines: string[] = [];
        let previousWasBlank = false;
        for (const rawLine of normalized.split('\n')) {
            const line = rawLine.replace(/\s+$/g, '');
            const isBlank = line.trim().length === 0;
            if (isBlank) {
                if (!previousWasBlank) {
                    collapsedLines.push('');
                }
                previousWasBlank = true;
                continue;
            }

            collapsedLines.push(line);
            previousWasBlank = false;
        }

        while (collapsedLines.length > 0 && collapsedLines[0] === '') {
            collapsedLines.shift();
        }
        while (collapsedLines.length > 0 && collapsedLines[collapsedLines.length - 1] === '') {
            collapsedLines.pop();
        }

        collapsedLines.forEach((line, index) => {
            if (line === '') {
                markdown.appendMarkdown('\n');
                return;
            }

            markdown.appendText(line);
            if (index < collapsedLines.length - 1) {
                markdown.appendMarkdown('  \n');
            }
        });
    }

    private isInScenarioTextBlock(document: vscode.TextDocument, position: vscode.Position): boolean {
        if (this.isFeatureDocument(document)) {
            return this.isInFeatureScenarioBlock(document, position.line);
        }

        if (!document.fileName.toLowerCase().endsWith('.yaml')) {
            return false;
        }
        const textUpToPosition = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
        const scenarioBlockStartRegex = /\nТекстСценария:\s*\|?\s*(\r\n|\r|\n)/m;
        let lastScenarioBlockStart = -1;
        let match;
        const globalRegex = new RegExp(scenarioBlockStartRegex.source, 'gm');
        while((match = globalRegex.exec(textUpToPosition)) !== null) {
            lastScenarioBlockStart = match.index + match[0].length;
        }
        return lastScenarioBlockStart !== -1;
    }

    private isFeatureDocument(document: vscode.TextDocument): boolean {
        return document.fileName.toLowerCase().endsWith('.feature');
    }

    private isInFeatureScenarioBlock(document: vscode.TextDocument, lineIndex: number): boolean {
        const currentLine = document.lineAt(lineIndex).text.trim();
        if (currentLine.startsWith('#')) {
            return false;
        }
        if (currentLine.startsWith('@') || currentLine.startsWith('|') || currentLine.startsWith('"""')) {
            return false;
        }
        if (/^(?:Feature|Функционал|Rule|Правило|Scenario|Сценарий|Scenario Outline|Структура сценария|Examples|Примеры|Scenarios|Сценарии)\s*:/i.test(currentLine)) {
            return false;
        }

        for (let line = lineIndex; line >= 0; line--) {
            const trimmed = document.lineAt(line).text.trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@')) {
                continue;
            }

            if (/^(?:Scenario|Сценарий|Scenario Outline|Структура сценария|Background|Предыстория)\s*:/i.test(trimmed)) {
                return true;
            }

            if (/^(?:Feature|Функционал|Rule|Правило|Examples|Примеры)\s*:?/i.test(trimmed)) {
                return false;
            }
        }

        return false;
    }

    private isRussianText(text: string): boolean {
        // Простая эвристика для определения русского текста
        // Ищем кириллические символы
        const russianRegex = /[а-яё]/i;
        return russianRegex.test(text);
    }

}
